import type { RewardType } from '../../types';
import { track } from '../analytics';
import { duckMusic } from '../audio';
import {
  AD_FORMATS,
  AD_UNAVAILABLE_MESSAGE,
  AD_UNIT_IDS,
  CONSENT_NEEDED_HOME_MESSAGE,
  CONSENT_NEEDED_SETTINGS_MESSAGE,
  usingTestAdUnits,
  type AdService,
  type RewardResult,
} from './AdService';
import { AdMobAdService } from './AdMobAdService';
import {
  adsAllowed,
  consentGatherInFlight,
  consentState,
  ensureConsentForAds,
  formPresentsOverSheets,
  openPrivacyOptions as openConsentPrivacyOptions,
  prepareConsent,
  privacyOptionsAvailable,
} from './consent';
import { MockAdService } from './MockAdService';
import { NullAdService } from './NullAdService';

/**
 * Ad facade used by the rest of the app.
 *
 * Picks the best available provider at boot, records analytics around every
 * placement, ducks the music while an ad is on screen, and — critically —
 * guarantees a reward is granted at most once per ad session.
 */

/**
 * What to use when the real SDK is not usable.
 *
 * In development that is the mock, so every rewarded flow stays testable in
 * Expo Go. In a release build it is the null provider: a shipped app must never
 * present a placeholder ad or hand out a reward nobody paid for.
 */
function fallbackService(): AdService {
  return __DEV__ ? new MockAdService() : new NullAdService();
}

let service: AdService = fallbackService();
let ready = false;
/** Set once `initAds` has finished: its own consent attempt and the provider. */
let setUp = false;
/**
 * The latest `resumeConsent` asked for before setup finished. Home asks the
 * moment it mounts, which at launch is before `initAds` is done, and a Daily
 * sheet closed in that window was otherwise not asked about again until the
 * app next came to the foreground.
 */
let resumeWaiting: (() => boolean) | null = null;

/** Monotonic id for each rewarded presentation, used to de-duplicate grants. */
let adSessionId = 0;
const grantedSessions = new Set<number>();

export function currentAdProvider(): string {
  return service.name;
}

/**
 * Upper bound on how long an ad may hold the UI hostage.
 *
 * A presentation that never resolves leaves the offering button disabled with no
 * way back — the player cannot revive and cannot dismiss, only restart the app.
 * That is reachable from a hung SDK callback, and it happens routinely during
 * development when Fast Refresh replaces the provider mid-ad.
 *
 * Not applied to AdMob ads, rewarded or interstitial. The adapter bounds those
 * itself: it times out an ad that never appears, and once one is on screen it
 * waits for CLOSED, with a last resort that counts only foreground time and
 * still pays out a reward already earned. This timer ran across the whole view
 * instead, so a player still on the end card, or in the store, at 120 s was
 * told "Ad unavailable" over the ad and lost the reward they had earned. For
 * an interstitial it gave up without marking the ad spent, so one that failed
 * to show silently stayed "ready" and was retried, for 60 s, at every exit.
 */
const REWARDED_TIMEOUT_MS = 120_000;
const INTERSTITIAL_TIMEOUT_MS = 60_000;

/** Resolve with `onTimeout` if `promise` has not settled in time. */
async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function initAds(): Promise<void> {
  if (ready) return;
  ready = true;

  try {
    await prepareConsent();
  } catch {
    // Nothing stored could be read; the gather below decides.
  }

  /**
   * Consent (UMP, then the App Tracking Transparency prompt on iOS) is gathered
   * here, before the SDK initialises, on every platform — not at the first ad.
   *
   * Initialising and preloading are already ad requests, and Apple requires the
   * ATT prompt to come before any data that could be used for tracking leaves
   * the device. Deferring it to the first "watch ad" tap meant the SDK had
   * already been talking to Google, and a reviewer who never tapped one never
   * saw the prompt at all: build 4 was held under Guideline 2.1 for exactly that.
   *
   * Android used to be left out of this, on the assumption that
   * `prepareConsent` had read a stored answer. It had not: UMP reports UNKNOWN
   * until `requestInfoUpdate` has run in the session, which reads as "allowed".
   * So every Android session sent an ad request before UMP was consulted, and
   * the "Ad preferences" row stayed hidden until the first rewarded tap.
   */
  try {
    await ensureConsentForAds();
  } catch {
    // Never block ads, or the game, on a consent failure.
  }

  /**
   * Prefer the real SDK, but only if it genuinely works. In Expo Go the package
   * resolves in JS while the native module is missing, so `initialize()` throws —
   * and falling back to the mock keeps every rewarded flow testable there
   * instead of reporting "ad unavailable" for everything.
   */
  service = fallbackService();
  if (AdMobAdService.isAvailable()) {
    const admob = new AdMobAdService();
    try {
      await admob.initialize();
      service = admob;
    } catch {
      service = fallbackService();
    }
  }

  if (service.name !== 'admob') {
    try {
      await service.initialize();
    } catch {
      // The fallbacks cannot really fail, but never let ad setup break boot.
    }
  }

  if (__DEV__) {
    // The resolved unit ids, not just the formats: "no-fill" is impossible to
    // diagnose without knowing which unit was actually requested.
    console.log('[ads] provider', service.name, 'formats', AD_FORMATS, 'units', AD_UNIT_IDS);
  }

  if (__DEV__ && service.name === 'admob' && usingTestAdUnits()) {
    console.warn(
      '[ads] AdMob is live but still using Google test ad units. Set expo.extra.admob in app.json before release.',
    );
  }

  setUp = true;
  const waiting = resumeWaiting;
  resumeWaiting = null;
  if (waiting) void resumeConsent(waiting);
}

type ConsentSnapshot = { personalized: boolean; canRequestAds: boolean };

/** Copied, because `consentState()` is the live object a gather changes in place. */
function snapshotConsent(): ConsentSnapshot {
  const { personalized, canRequestAds } = consentState();
  return { personalized, canRequestAds };
}

/**
 * Throw away unshown ads when consent narrowed since `before`. Their request
 * options were fixed when they were requested, and a ready ad is never
 * replaced, so an ad asked for as personalised was otherwise shown after the
 * player withdrew. Only a narrowing: a non-personalised ad kept after a grant
 * is harmless. Settings is not the only place it narrows: a returning player
 * launched offline is served on UMP's stored answer, and the form the next
 * gather shows can take it back.
 */
function dropAdsIfConsentNarrowed(before: ConsentSnapshot): void {
  const now = consentState();
  if (
    (before.personalized && !now.personalized) ||
    (before.canRequestAds && !now.canRequestAds)
  ) {
    try {
      service.discardUnshown?.();
    } catch {
      // Nothing loaded to drop.
    }
  }
}

/**
 * Finish consent that launch left open, from a screen that can present the
 * form: Home, with no sheet open.
 *
 * Two things leave it open, and ads wait in both: UMP was never reached (an
 * offline launch), or it said consent is required and the form could not be
 * shown. Ad offers cannot be relied on to finish it — they all sit in sheets,
 * and on iOS the form cannot present over one — so there the form used to wait
 * for the next launch, and every rewarded ad failed until then.
 *
 * This is the form launch would have shown, not a new prompt between runs: it
 * appears only while consent is still open from launch, and once answered,
 * never again this session. `mayPresentForm` is asked again just before the
 * form would be shown, so a sheet opened while UMP was being asked skips the
 * form rather than failing it.
 */
export async function resumeConsent(mayPresentForm: () => boolean): Promise<void> {
  if (!setUp) {
    // Launch is still making its own attempt; ask once it has finished.
    resumeWaiting = mayPresentForm;
    return;
  }
  if (consentState().gathered) return;
  const before = snapshotConsent();
  try {
    /**
     * Joining a gather already running shares its options, and one started by
     * an ad offer never tries the form on iOS. Wait it out, then ask with
     * Home's own. Otherwise a player who left the offer's sheet while UMP was
     * being asked arrived Home to no form, and nothing asked again until the
     * next trigger.
     */
    if (consentGatherInFlight()) await ensureConsentForAds({ mayPresentForm });
    if (!consentState().gathered) await ensureConsentForAds({ mayPresentForm });
  } catch {
    return;
  }
  dropAdsIfConsentNarrowed(before);
  // Consent may only now allow ads, and the SDK starts on the first preload.
  if (adsAllowed()) preloadAds();
}

export function isRewardedReady(): boolean {
  try {
    return service.isRewardedReady();
  } catch {
    return false;
  }
}

export function isInterstitialReady(): boolean {
  try {
    return service.isInterstitialReady();
  } catch {
    return false;
  }
}

export type RewardOutcome = RewardResult & {
  /** Human-readable copy to show when `earned` is false. */
  message?: string;
};

/**
 * The outcome for an offer blocked by consent.
 *
 * On iOS an owed form cannot be answered from the offer's sheet, so "Try
 * again shortly" — what this always said — was never true: retrying cost a
 * UMP round trip with the button disabled and failed the same way every time.
 * There it says where the form can be answered instead.
 */
function consentBlocked(type: RewardType): RewardOutcome {
  const elsewhere = consentState().formOwed && !formPresentsOverSheets();
  const reason = elsewhere ? 'consent_needed' : 'no_consent';
  track('rewarded_ad_failed', { reward_type: type, reason });
  if (!elsewhere) return { earned: false, reason, message: AD_UNAVAILABLE_MESSAGE };
  return {
    earned: false,
    reason,
    message: privacyOptionsAvailable()
      ? CONSENT_NEEDED_SETTINGS_MESSAGE
      : CONSENT_NEEDED_HOME_MESSAGE,
  };
}

/**
 * Show a rewarded ad and report whether the reward was actually earned.
 *
 * The caller passes an `onReward` callback rather than acting on the boolean, so
 * the grant happens inside the idempotency guard: even if this is somehow called
 * twice for one presentation, the reward lands once.
 */
export async function showRewarded(
  type: RewardType,
  onReward: () => void,
): Promise<RewardOutcome> {
  adSessionId += 1;
  const session = adSessionId;

  track('rewarded_ad_offer', { reward_type: type, provider: service.name });

  /**
   * Consent is gathered at launch (initAds). This waits for that if the player
   * tapped first, and asks UMP again if it was not reached then, or if the form
   * is owed. Every offer lives in a sheet, so where the form cannot present
   * over one (iOS) it is not tried: an owed form is answered from Home or
   * Settings instead (resumeConsent, openPrivacyOptions).
   */
  if (consentState().formOwed && !formPresentsOverSheets() && !adsAllowed()) {
    return consentBlocked(type);
  }
  const before = snapshotConsent();
  await ensureConsentForAds({ mayPresentForm: formPresentsOverSheets });
  dropAdsIfConsentNarrowed(before);
  if (!adsAllowed()) return consentBlocked(type);

  if (!AD_FORMATS.rewarded || !isRewardedReady()) {
    // Nothing loaded: a no-fill, no network, or consent only just granted. Ask
    // for one now, so "Try again shortly" is true. This used to return without
    // requesting anything, and after one failed load nothing else ever did.
    if (AD_FORMATS.rewarded) void service.preloadRewarded().catch(() => undefined);
    track('rewarded_ad_failed', { reward_type: type, reason: 'unavailable' });
    return { earned: false, reason: 'unavailable', message: AD_UNAVAILABLE_MESSAGE };
  }

  track('rewarded_ad_started', { reward_type: type });
  duckMusic(true);

  let result: RewardResult;
  try {
    // See REWARDED_TIMEOUT_MS: the AdMob adapter bounds its own presentation.
    const provider = service;
    const presentation = provider.showRewarded(type);
    result =
      provider.name === 'admob'
        ? await presentation
        : await withTimeout(presentation, REWARDED_TIMEOUT_MS, {
            earned: false,
            reason: 'error',
          });
  } catch {
    result = { earned: false, reason: 'error' };
  } finally {
    duckMusic(false);
  }

  if (!result.earned) {
    track('rewarded_ad_failed', { reward_type: type, reason: result.reason ?? 'error' });
    return {
      ...result,
      message: result.reason === 'dismissed' ? undefined : AD_UNAVAILABLE_MESSAGE,
    };
  }

  if (grantedSessions.has(session)) {
    // Belt and braces: a duplicate completion callback never pays out twice.
    return result;
  }
  grantedSessions.add(session);
  if (grantedSessions.size > 50) {
    grantedSessions.clear();
    grantedSessions.add(session);
  }

  track('rewarded_ad_completed', { reward_type: type });
  try {
    onReward();
  } catch {
    // A failure inside the reward handler must not look like an ad failure.
  }
  return result;
}

export async function showInterstitial(): Promise<boolean> {
  // No configured unit means this build ships without interstitials — a supported
  // setup, not a failure. Nothing is requested.
  if (!AD_FORMATS.interstitial) return false;
  // Interstitials never gather consent themselves: they are not player-initiated,
  // and a form appearing between runs unprompted is exactly what the brief rules
  // out. If consent has not been gathered yet, this one is simply skipped.
  if (!consentState().gathered || !adsAllowed()) return false;
  if (!isInterstitialReady()) {
    // Same as rewarded: a skipped interstitial must not leave the format dead.
    void service.preloadInterstitial().catch(() => undefined);
    return false;
  }
  duckMusic(true);
  let shown = false;
  try {
    // See REWARDED_TIMEOUT_MS: the AdMob adapter bounds its own presentation.
    const provider = service;
    const presentation = provider.showInterstitial();
    shown =
      provider.name === 'admob'
        ? await presentation
        : await withTimeout(presentation, INTERSTITIAL_TIMEOUT_MS, false);
  } catch {
    shown = false;
  } finally {
    duckMusic(false);
  }
  if (shown) track('interstitial_shown', { provider: service.name });
  return shown;
}

/**
 * Ask every format for an ad. Safe to call at any time: no provider starts a
 * second load or replaces an ad that is ready, and the AdMob adapter requests
 * nothing while consent forbids it.
 */
export function preloadAds(): void {
  void service.preloadRewarded().catch(() => undefined);
  void service.preloadInterstitial().catch(() => undefined);
}

/**
 * The Settings "Ad preferences" control.
 *
 * Wrapped for both directions of a change. A player who grants consent here
 * gets an ad loaded: preloads are skipped while UMP refuses and nothing else
 * retries them, so the first offer tapped after granting would still answer
 * "Ad unavailable" while it asked for one. A player who withdraws it gets the
 * ads already loaded thrown away: their request options were fixed when they
 * were requested, so the next offer showed an ad asked for as personalised.
 */
export async function openPrivacyOptions(): Promise<boolean> {
  const before = snapshotConsent();
  const opened = await openConsentPrivacyOptions();
  dropAdsIfConsentNarrowed(before);
  if (opened && adsAllowed()) preloadAds();
  return opened;
}

/** Test/debug seam: force a specific provider. */
export function __setAdService(next: AdService): void {
  service = next;
  ready = true;
  setUp = true;
}

export { AD_FORMATS, AD_UNAVAILABLE_MESSAGE, usingTestAdUnits };
export { consentState, privacyOptionsAvailable };
export type { AdService, RewardResult };
