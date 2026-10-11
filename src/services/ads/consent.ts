import Constants from 'expo-constants';
import { AppState, Platform } from 'react-native';

import { track } from '../analytics';
import {
  cachedCanRequestAds,
  consentFormOwed,
  resolveCanRequestAds,
  resolvePrivacyOptionsRequired,
} from './consentRules';
import { foregroundDeadline } from './foregroundDeadline';
import { adsConsentAvailable } from './native';

/**
 * Ad consent: Google's User Messaging Platform (UMP) plus iOS App Tracking
 * Transparency.
 *
 * Two rules from the brief shape this file:
 *
 *  - **Ask before the ads SDK starts, not at the first ad.** `prepareConsent`
 *    only *reads* what is stored. `ensureConsentForAds` shows the form and the
 *    ATT prompt; the facade calls it as soon as the home screen is up and before
 *    the SDK initialises, on every platform, because initialising and preloading
 *    are already ad requests (and Apple requires the ATT prompt to come first).
 *    It was once deferred to the first "watch ad" tap: App Review rejected that
 *    iOS build for having no visible prompt, and on Android, where the deferral
 *    lasted longer, every session requested an ad before UMP was consulted.
 *  - **Never block gameplay.** Every path resolves, within a bound. A missing
 *    SDK, or UMP with nothing to say, degrades to "ads may run
 *    non-personalised", and the game is unaffected either way. Two things are
 *    never degraded. A verdict: when UMP says consent is required and the form
 *    could not be shown, ads wait for an answer rather than run without one.
 *    And silence: until UMP has answered this session, only its own cached
 *    verdict counts, so an offline launch is not read as "nothing to say".
 *
 * Written against the real `AdsConsent` surface of react-native-google-mobile-ads
 * (`requestInfoUpdate`, `loadAndShowConsentFormIfRequired`, `getConsentInfo`,
 * `showPrivacyOptionsForm`, `getPurposeConsents`), but still required lazily so
 * the bundle works in Expo Go and on web where the native module does not exist.
 */

export type ConsentState = {
  /**
   * True once UMP has answered this session and nothing more is owed. Left
   * false while UMP has not been reached, or while the form is owed, so the
   * next `ensureConsentForAds` asks again.
   */
  gathered: boolean;
  /**
   * UMP answered that consent is required, and the form has not been shown:
   * it failed, or the caller could not present it. Ads wait for it.
   */
  formOwed: boolean;
  /** UMP's verdict on whether ads may be requested at all. */
  canRequestAds: boolean;
  /** False means ads must be requested non-personalised. */
  personalized: boolean;
  /** True when the law requires an ongoing way to change consent (EEA/UK). */
  privacyOptionsRequired: boolean;
  /** iOS only: the App Tracking Transparency prompt has been answered. */
  trackingAsked: boolean;
  trackingAllowed: boolean;
};

const INITIAL: ConsentState = {
  gathered: false,
  formOwed: false,
  // Optimistic by design: with no consent framework present — most of the world,
  // and every build without the SDK — ads are allowed but non-personalised.
  canRequestAds: true,
  personalized: false,
  privacyOptionsRequired: false,
  trackingAsked: false,
  trackingAllowed: false,
};

let state: ConsentState = { ...INITIAL };
let inFlight: Promise<ConsentState> | null = null;
/** Gather runs still going, including any whose callers stopped waiting. */
const activeRuns = new Set<object>();

/**
 * How long UMP's info update may take before this session counts it as
 * unanswered. It is one small request, and offline it fails at once; past
 * this, only UMP's cached verdict is trusted and the next gather asks again.
 * An ad tap waits on it, so it is kept short.
 */
const INFO_UPDATE_TIMEOUT_MS = 15_000;

/**
 * How long, in foreground time, a caller waits for one gather.
 *
 * Every step ends on a native completion. One that never comes — a form
 * dismissed out from under UMP, say — used to leave `inFlight` pending for the
 * rest of the session, and every later ad tap waiting on it with its button
 * disabled. Generous, because the form and the ATT prompt stay up for as long
 * as the player reads them. Only the wait is abandoned: the run carries on, so
 * ATT still follows the form, and whatever the run learns still lands in
 * `state` when it ends.
 */
const GATHER_TIMEOUT_MS = 120_000;

type ConsentInfo = {
  canRequestAds?: boolean;
  privacyOptionsRequirementStatus?: string;
  isConsentFormAvailable?: boolean;
  status?: string;
};

/** Only the slice of `AdsConsentInfoOptions` this app has a use for. */
type ConsentOptions = { debugGeography?: number };

type AdsConsentApi = {
  requestInfoUpdate?: (options?: ConsentOptions) => Promise<ConsentInfo>;
  loadAndShowConsentFormIfRequired?: () => Promise<ConsentInfo>;
  getConsentInfo?: () => Promise<ConsentInfo>;
  showPrivacyOptionsForm?: () => Promise<ConsentInfo>;
  getPurposeConsents?: () => Promise<string>;
  getGdprApplies?: () => Promise<boolean>;
  reset?: () => void;
};

/** `AdsConsentDebugGeography.EEA`. Inlined so the SDK is not imported eagerly. */
const DEBUG_GEOGRAPHY_EEA = 1;

/**
 * Pretend this device is in the EEA, so the consent form can be seen at all.
 *
 * UMP only shows a message to users it geolocates inside the EEA, the UK or
 * Switzerland. Developing anywhere else means the consent path — the one that
 * gates European ad revenue, and the only one with a legal requirement attached
 * — can never be exercised, so a broken or unpublished message looks exactly
 * like a correctly configured one.
 *
 * Set `expo.extra.admob.forceEeaConsent` to true and rebuild. Honoured only in
 * development: gated on `__DEV__` exactly like `forceTestUnits`, so leaving the
 * flag in config cannot change what a release build does.
 */
function consentOptions(): ConsentOptions | undefined {
  if (!__DEV__) return undefined;
  const admob = Constants.expoConfig?.extra?.admob as Record<string, unknown> | undefined;
  if (admob?.forceEeaConsent !== true) return undefined;
  console.warn('[ads] forceEeaConsent is on — UMP is being told this device is in the EEA.');
  return { debugGeography: DEBUG_GEOGRAPHY_EEA };
}

/**
 * Clear the stored consent decision so the form can be shown again.
 *
 * Development only. Without it the form appears exactly once per install and
 * every later test run silently reuses the first answer.
 */
export function resetConsentForTesting(): void {
  if (!__DEV__) return;
  loadAdsConsent()?.reset?.();
  state = { ...INITIAL };
  inFlight = null;
  activeRuns.clear();
}

function loadAdsConsent(): AdsConsentApi | null {
  // Probe first — see native.ts. Importing the SDK without its native module
  // throws, and that throw is what produced a red overlay in Expo Go.
  if (!adsConsentAvailable()) return null;
  try {
    const mod = require('react-native-google-mobile-ads') as { AdsConsent?: AdsConsentApi };
    return mod?.AdsConsent ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolve once the app is in the foreground.
 *
 * iOS drops an ATT request made while the app is not active — no prompt, and
 * the status stays undetermined — so asking during a launch transition can
 * silently waste the one chance this session gets.
 */
function untilActive(): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve();
  return new Promise((resolve) => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      sub.remove();
      resolve();
    });
  });
}

function loadTracking() {
  try {
    return require('expo-tracking-transparency') as {
      requestTrackingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
  } catch {
    return null;
  }
}

/**
 * May ads be personalised?
 *
 * Where GDPR applies, UMP writes a TCF string, and purpose 1 ("store and/or
 * access information on a device") decides: without it there is no legal basis,
 * whatever the SDK says about requesting ads at all.
 *
 * Everywhere else there is no TCF string. That used to mean non-personalised
 * for every player in the world outside the EEA and UK — including those who
 * tapped "Allow" on the iOS tracking prompt, which promises more relevant ads,
 * and against the privacy policy, which says only a refusal makes them less
 * relevant. No TCF string means "GDPR does not apply" only once UMP has resolved
 * this device (NOT_REQUIRED or OBTAINED), and only if UMP says so:
 * `getGdprApplies()` also reads false when the key was never written, as on a
 * fresh install before UMP has answered. On iOS, the tracking prompt decides
 * the rest — the same answer the policy promises.
 */
async function readPersonalisation(
  consent: AdsConsentApi,
  info: ConsentInfo | undefined,
): Promise<boolean> {
  try {
    const purposes = await consent.getPurposeConsents?.();
    if (typeof purposes === 'string' && purposes.length > 0) return purposes.startsWith('1');
    if (info?.status !== 'NOT_REQUIRED' && info?.status !== 'OBTAINED') return false;
    if ((await consent.getGdprApplies?.()) !== false) return false;
    return Platform.OS !== 'ios' || state.trackingAllowed;
  } catch {
    return false;
  }
}

/** Re-read personalisation against UMP's current stored info. */
async function refreshPersonalisation(consent: AdsConsentApi): Promise<void> {
  try {
    state.personalized = await readPersonalisation(consent, await consent.getConsentInfo?.());
  } catch {
    state.personalized = false;
  }
}

function applyInfo(info: ConsentInfo | undefined): void {
  if (__DEV__) {
    // The summary in `ad_consent_resolved` says *that* ads were refused, not why.
    // `status` and `isConsentFormAvailable` are what distinguish "consent required
    // and not given" from "no message published in the AdMob console".
    console.log('[ads] consent info', JSON.stringify(info ?? null));
  }
  if (!info) return;
  state.canRequestAds = resolveCanRequestAds(info, state.canRequestAds);
  state.privacyOptionsRequired = resolvePrivacyOptionsRequired(
    info,
    state.privacyOptionsRequired,
  );
}

/**
 * Read UMP's stored answer while it has not answered this session: at boot,
 * before the info update, or after the update failed.
 *
 * The consent status then reads UNKNOWN, which `applyInfo` would take for "no
 * message published" and allow. Only UMP's own `canRequestAds` counts here
 * (`cachedCanRequestAds`). What this does recover in full is the stored
 * purpose consents, and with them personalisation.
 */
async function applyCachedVerdict(consent: AdsConsentApi): Promise<void> {
  try {
    const info = await consent.getConsentInfo?.();
    if (__DEV__)
      console.log('[ads] UMP not answered yet; stored info', JSON.stringify(info ?? null));
    state.canRequestAds = cachedCanRequestAds(info);
    state.privacyOptionsRequired = resolvePrivacyOptionsRequired(
      info,
      state.privacyOptionsRequired,
    );
    state.personalized = await readPersonalisation(consent, info);
  } catch {
    state.canRequestAds = false;
  }
}

/** `promise`, or a rejection once `ms` has passed without it settling. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Whether the consent form can be presented while a sheet is open.
 *
 * Not on iOS. The native module presents the form from the window's root view
 * controller (RNGoogleMobileAdsConsentModule.mm), and while a sheet — an RN
 * <Modal> — is up, that controller is already presenting it, so UMP fails
 * every time. Android presents from the current Activity, over the sheet's
 * dialog. Every rewarded offer lives in a sheet.
 */
export function formPresentsOverSheets(): boolean {
  return Platform.OS !== 'ios';
}

/**
 * Read what is stored without showing anything. Safe at boot.
 *
 * This is not a substitute for `ensureConsentForAds`: UMP reports UNKNOWN for
 * the consent status, and false for `canRequestAds`, until `requestInfoUpdate`
 * has run in this session, so this mostly recovers personalisation.
 */
export async function prepareConsent(): Promise<ConsentState> {
  const consent = loadAdsConsent();
  if (!consent?.getConsentInfo) return state;
  await applyCachedVerdict(consent);
  return state;
}

export type GatherOptions = {
  /**
   * Asked just before the form would be shown. False skips the form, for a
   * caller that knows nothing can be presented right now: on iOS, any moment
   * a sheet is open (see `formPresentsOverSheets`). UMP's answer from the info
   * update still counts, so a player who owes no form is settled anyway, and
   * one who does is marked as owing it without a doomed attempt.
   */
  mayPresentForm?: () => boolean;
};

/** One pass at UMP and ATT. Only ever run through `ensureConsentForAds`. */
async function gather(options: GatherOptions): Promise<void> {
  const consent = loadAdsConsent();
  // With no UMP in the binary (Expo Go, web) there is nobody to ask, and the
  // optimistic defaults stand.
  let answered = !consent?.requestInfoUpdate;
  let formOwed = false;

  if (consent?.requestInfoUpdate) {
    /**
     * The two halves of the library's `gatherConsent`, called separately. It
     * rejects as a whole, so a failure could not say which half failed, and
     * the two mean opposite things:
     *
     *  - The update failed: UMP never answered (offline, unreachable, no
     *    Activity). Its status then reads UNKNOWN, which used to be taken for
     *    "no message published", so the session counted as settled and
     *    allowed; once the network came back, the load retries served ads to
     *    an EEA player who was never asked. Now only UMP's cached verdict
     *    counts, and `gathered` stays false so the next gather asks again.
     *  - Only the form failed: the update has already given UMP's verdict, and
     *    a refusal still wins. That used to be lost with the rejection too.
     */
    let info: ConsentInfo | undefined;
    try {
      info = await within(
        consent.requestInfoUpdate(consentOptions() ?? {}),
        INFO_UPDATE_TIMEOUT_MS,
      );
      answered = true;
      applyInfo(info);
    } catch {
      await applyCachedVerdict(consent);
    }

    if (answered) {
      const mayPresent = options.mayPresentForm?.() ?? true;
      if (mayPresent && consent.loadAndShowConsentFormIfRequired) {
        try {
          applyInfo(await consent.loadAndShowConsentFormIfRequired());
        } catch {
          // The form did not load or present. Read the verdict back in case
          // it moved since the update; failing that, the update's stands.
          try {
            const latest = await consent.getConsentInfo?.();
            if (latest) {
              info = latest;
              applyInfo(latest);
            }
          } catch {
            // Nothing more to learn.
          }
          formOwed = consentFormOwed(info);
        }
      } else {
        formOwed = consentFormOwed(info);
      }
    }
  }

  /**
   * ATT comes after UMP, per Google's guidance, and only on iOS. Not while
   * another run is still going: its callers stopped waiting (GATHER_TIMEOUT_MS)
   * but its form may still be on screen, and that run asks ATT itself once the
   * form closes.
   */
  if (Platform.OS === 'ios' && !state.trackingAsked && activeRuns.size === 1) {
    const tracking = loadTracking();
    if (tracking?.requestTrackingPermissionsAsync) {
      try {
        await untilActive();
        const result = await tracking.requestTrackingPermissionsAsync();
        state.trackingAllowed = result?.granted ?? false;
      } catch {
        state.trackingAllowed = false;
      }
    }
    state.trackingAsked = true;
  }

  // After ATT: on iOS its answer is part of whether ads may be personalised.
  if (consent?.getConsentInfo) await refreshPersonalisation(consent);

  // Unanswered or owed leaves this open, so the next gather asks again. ATT is
  // not repeated: `trackingAsked` already records that it was answered.
  state.formOwed = formOwed;
  state.gathered = answered && !formOwed;
  track('ad_consent_resolved', {
    personalized: state.personalized,
    can_request_ads: state.canRequestAds,
    tracking_allowed: state.trackingAllowed,
    ump_answered: answered,
    form_owed: formOwed,
  });
}

/**
 * Show the consent form and the ATT prompt if needed, once per session.
 *
 * The facade calls this at startup, before the ads SDK initialises, again
 * before each rewarded ad, and from Home while consent is still open. Once
 * UMP has answered and nothing is owed, it returns the cached result. Calls
 * while a gather is running share it, and its options (see
 * `consentGatherInFlight`).
 */
export function ensureConsentForAds(options: GatherOptions = {}): Promise<ConsentState> {
  if (state.gathered) return Promise.resolve(state);
  if (inFlight) return inFlight;

  const pending = new Promise<ConsentState>((resolve) => {
    let stopDeadline: () => void = () => undefined;
    const release = () => {
      stopDeadline();
      if (inFlight === pending) inFlight = null;
      resolve(state);
    };
    stopDeadline = foregroundDeadline(GATHER_TIMEOUT_MS, () => {
      if (__DEV__) console.warn('[ads] consent gather still pending; no longer waiting on it');
      release();
    });
    const run = {};
    activeRuns.add(run);
    void gather(options)
      .catch(() => undefined)
      .finally(() => {
        activeRuns.delete(run);
        release();
      });
  });
  inFlight = pending;
  return pending;
}

/**
 * Re-open the consent choices — the "Ad preferences" control in Settings.
 *
 * Where GDPR applies, offering an ongoing way to change consent is a
 * requirement, not a courtesy, which is why this exists even though the app
 * sells nothing. Returns false when UMP has no form to show, so the caller can
 * say something honest instead of opening nothing.
 */
export async function openPrivacyOptions(): Promise<boolean> {
  const consent = loadAdsConsent();
  if (!consent?.showPrivacyOptionsForm) return false;
  try {
    const info = await consent.showPrivacyOptionsForm();
    applyInfo(info);
    state.personalized = await readPersonalisation(consent, info);
    // This is a consent form too, and Settings is a screen, not a sheet, so it
    // presents on iOS where ad offers cannot. A player who owed the form and
    // has answered it here is settled.
    if (state.formOwed && !consentFormOwed(info)) {
      state.formOwed = false;
      state.gathered = true;
    }
    track('settings_changed', {
      setting: 'ad_preferences',
      value: state.personalized ? 'personalized' : 'non_personalized',
    });
    return true;
  } catch {
    return false;
  }
}

export function consentState(): ConsentState {
  return state;
}

/**
 * Whether a gather is running that callers are still waiting on. A caller
 * that would join it shares its options, which may not allow the form.
 */
export function consentGatherInFlight(): boolean {
  return inFlight !== null;
}

/** Whether Settings should offer the ad-preferences control at all. */
export function privacyOptionsAvailable(): boolean {
  return state.privacyOptionsRequired;
}

/** What the ad request should ask for. Defaults to the privacy-preserving option. */
export function shouldRequestNonPersonalizedAds(): boolean {
  return !state.personalized;
}

/** UMP can forbid ads entirely; respect that rather than requesting anyway. */
export function adsAllowed(): boolean {
  return state.canRequestAds;
}

/** Test seam. */
export function __resetConsent(): void {
  state = { ...INITIAL };
  inFlight = null;
  activeRuns.clear();
}
