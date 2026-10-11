import type { RewardType } from '../../types';
import { AD_UNIT_IDS, type AdService, type RewardResult } from './AdService';
import { AdSlot } from './adSlot';
import { adsAllowed, shouldRequestNonPersonalizedAds } from './consent';
import { foregroundDeadline } from './foregroundDeadline';
import { googleMobileAdsAvailable } from './native';

/**
 * Google AdMob adapter.
 *
 * `react-native-google-mobile-ads` is a native module that cannot run in Expo
 * Go, so it is required lazily and every entry point degrades gracefully when it
 * is absent. Install it and rebuild the dev client to activate this provider —
 * see "Ad configuration" in the README.
 *
 * Reward integrity: `earned` is set only from the SDK's own EARNED_REWARD event.
 * A user closing the ad early resolves as `dismissed`, never as earned.
 */

type AdEventListener = () => void;

type RewardedAdInstance = {
  load(): void;
  show(): Promise<void>;
  loaded: boolean;
  addAdEventListener(type: string, listener: (payload?: unknown) => void): AdEventListener;
};

type RequestConfiguration = {
  testDeviceIdentifiers?: string[];
  maxAdContentRating?: string;
  tagForChildDirectedTreatment?: boolean;
  tagForUnderAgeOfConsent?: boolean;
};

type MobileAdsModule = {
  default: () => {
    initialize(): Promise<unknown>;
    setRequestConfiguration?(config: RequestConfiguration): Promise<unknown>;
  };
  RewardedAd: {
    createForAdRequest(unitId: string, options?: object): RewardedAdInstance;
  };
  InterstitialAd: {
    createForAdRequest(unitId: string, options?: object): RewardedAdInstance;
  };
  RewardedAdEventType: { LOADED: string; EARNED_REWARD: string };
  AdEventType: { LOADED: string; OPENED: string; CLOSED: string; ERROR: string };
  MaxAdContentRating?: Record<string, string>;
};

/**
 * How long a full-screen ad may take to appear after `show()`.
 *
 * Only an ad that never appears is timed out. Android's adapter sends no event
 * at all when a show fails (its FullScreenContentCallback has no
 * onAdFailedToShowFullScreenContent, and `show()` resolves regardless), so
 * without this the presentation would never end.
 */
const PRESENT_TIMEOUT_MS = 15_000;

/**
 * Last-resort bound once a full-screen ad is on screen, in foreground time.
 *
 * Once OPENED has arrived, CLOSED is what ends the ad (the SDK sends it from
 * the dismiss callback), however long the player spends on the end card or in
 * the store. This only frees the UI if CLOSED is somehow lost. It cannot cut
 * off a real view: background time does not count (see foregroundDeadline),
 * and if the reward was already earned it is still paid out.
 */
const PRESENTED_LAST_RESORT_MS = 10 * 60_000;

function loadModule(): MobileAdsModule | null {
  // Probe the native side first: importing the SDK without it throws, and even a
  // caught throw shows a red error overlay in development. See native.ts.
  if (!googleMobileAdsAvailable()) return null;
  try {
    const mod = require('react-native-google-mobile-ads') as Partial<MobileAdsModule>;
    // Metro resolves this to an empty module when the SDK is not installed
    // (see metro.config.js), so check for a real export rather than truthiness.
    if (!mod || typeof mod.default !== 'function' || !mod.RewardedAd) return null;
    return mod as MobileAdsModule;
  } catch {
    return null;
  }
}

/** Best-effort readable form of the SDK's error payload, for development logs. */
function describeAdError(payload: unknown): string {
  if (payload == null) return 'unknown error';
  if (typeof payload === 'string') return payload;
  const err = payload as { code?: unknown; message?: unknown };
  const parts = [err.code, err.message].filter((v) => typeof v === 'string' && v.length > 0);
  if (parts.length > 0) return parts.join(' — ');
  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

export type AdMobOptions = {
  /** Null disables the format — no requests are made for it at all. */
  rewardedUnitId?: string | null;
  interstitialUnitId?: string | null;
};

export class AdMobAdService implements AdService {
  readonly name = 'admob';

  private mod: MobileAdsModule | null = null;
  /** Set once `initialize()` on the native SDK has been started. */
  private sdkStarted: Promise<boolean> | null = null;
  private options: { rewardedUnitId: string | null; interstitialUnitId: string | null };

  /**
   * Each format's load lifecycle: one request at a time, a ready ad never
   * replaced, a failed load retried with backoff. See adSlot.ts.
   */
  private readonly rewarded = new AdSlot<RewardedAdInstance>({
    allowed: adsAllowed,
    create: (on) => {
      const mod = this.requireModule();
      const ad = mod.RewardedAd.createForAdRequest(
        this.options.rewardedUnitId ?? '',
        this.requestOptions,
      );
      ad.addAdEventListener(mod.RewardedAdEventType.LOADED, on.loaded);
      ad.addAdEventListener(mod.AdEventType.ERROR, on.failed);
      return ad;
    },
    onLoadError: (payload) => {
      if (__DEV__) {
        // "unavailable" on its own is undiagnosable: no-fill, a wrong unit ID and
        // an unapproved app all look identical from the game's side.
        console.warn('[ads] rewarded load error', describeAdError(payload));
      }
    },
  });

  private readonly interstitial = new AdSlot<RewardedAdInstance>({
    allowed: adsAllowed,
    create: (on) => {
      const mod = this.requireModule();
      const ad = mod.InterstitialAd.createForAdRequest(
        this.options.interstitialUnitId ?? '',
        this.requestOptions,
      );
      ad.addAdEventListener(mod.AdEventType.LOADED, on.loaded);
      ad.addAdEventListener(mod.AdEventType.ERROR, on.failed);
      return ad;
    },
    onLoadError: (payload) => {
      if (__DEV__) {
        console.warn('[ads] interstitial load error', describeAdError(payload));
      }
    },
  });

  constructor(options: AdMobOptions = {}) {
    this.options = {
      rewardedUnitId: options.rewardedUnitId ?? AD_UNIT_IDS.rewarded,
      interstitialUnitId: options.interstitialUnitId ?? AD_UNIT_IDS.interstitial,
    };
  }

  private requireModule(): MobileAdsModule {
    if (!this.mod) throw new Error('Google Mobile Ads SDK is not initialised');
    return this.mod;
  }

  static isAvailable(): boolean {
    return loadModule() !== null;
  }

  /**
   * Read per request rather than captured in the constructor: consent can change
   * mid-session, and the privacy-preserving option must win until it does.
   */
  private get requestOptions() {
    return { requestNonPersonalizedAdsOnly: shouldRequestNonPersonalizedAds() };
  }

  /**
   * Throws when the native SDK is present in JS but not actually usable — which
   * is exactly the situation in Expo Go, where the package resolves but the
   * native module does not exist. The facade catches it and falls back to the
   * mock provider, so rewarded flows stay testable without a dev build.
   *
   * Preload failures are *not* fatal: no fill is a normal condition.
   */
  async initialize(): Promise<void> {
    this.mod = loadModule();
    if (!this.mod) throw new Error('Google Mobile Ads SDK is not installed');

    /**
     * Request configuration, set *before* initialising and in one call: Android
     * rebuilds the whole configuration on every call, so a second call would
     * reset any key it left out.
     *
     * The content rating and the audience tags apply to every build. They used
     * to be sent only alongside the dev-only test-device list, so release builds
     * sent no rating at all and anything up to MA could serve in a casual puzzle
     * game, while every ad seen in testing was capped. The privacy policy
     * promises teen-or-lower content, and this is the only code that enforces it.
     *
     * Only the test-device list is development-only. This build uses the real,
     * live ad unit IDs, so without it every request from a developer's
     * simulator or phone is a live request — and clicking a live ad in your own
     * app is the most common cause of an AdMob account suspension. `EMULATOR`
     * covers simulators and emulators; a physical test device has to be added
     * in the AdMob console as well. Test devices receive real ad creatives
     * labelled "Test Ad", so the flow is fully verifiable while no impression
     * or click is ever billed.
     */
    try {
      await this.mod.default().setRequestConfiguration?.({
        maxAdContentRating: 'T',
        tagForChildDirectedTreatment: false,
        tagForUnderAgeOfConsent: false,
        ...(__DEV__ ? { testDeviceIdentifiers: ['EMULATOR'] } : {}),
      });
    } catch {
      // Older SDKs may not expose this; fall through to a normal request.
    }

    /**
     * Start the SDK only when UMP allows ad requests. Initialising is already
     * traffic to Google, which is why the facade gathers consent first. When
     * UMP says no, nothing starts here: the first preload after consent is
     * granted starts the SDK instead (see `startSdk`).
     */
    if (!adsAllowed()) return;
    // Awaited directly, not through startSdk: a failure here must throw, so the
    // facade falls back instead of keeping a provider that cannot serve.
    await this.mod.default().initialize();
    this.sdkStarted = Promise.resolve(true);
    try {
      await Promise.all([this.preloadRewarded(), this.preloadInterstitial()]);
    } catch {
      // Nothing to fill right now; the formats simply report as not ready.
    }
  }

  /** Start the native SDK once, and only while consent allows ad requests. */
  private startSdk(): Promise<boolean> {
    const mod = this.mod;
    if (!mod || !adsAllowed()) return Promise.resolve(false);
    if (!this.sdkStarted) {
      this.sdkStarted = mod
        .default()
        .initialize()
        .then(
          () => true,
          () => {
            // Let the next preload try again rather than caching the failure.
            this.sdkStarted = null;
            return false;
          },
        );
    }
    return this.sdkStarted;
  }

  /**
   * Safe to call at any time: it never requests while consent forbids it,
   * never starts a second request, and never replaces an ad that is ready.
   */
  async preloadRewarded(): Promise<void> {
    if (!this.options.rewardedUnitId) return;
    if (!(await this.startSdk())) return;
    this.rewarded.load();
  }

  async preloadInterstitial(): Promise<void> {
    if (!this.options.interstitialUnitId) return;
    if (!(await this.startSdk())) return;
    this.interstitial.load();
  }

  isRewardedReady(): boolean {
    return this.options.rewardedUnitId !== null && this.rewarded.ready;
  }

  isInterstitialReady(): boolean {
    return this.options.interstitialUnitId !== null && this.interstitial.ready;
  }

  /**
   * Consent narrowed: drop both formats' unshown ads. Their request options
   * (`requestOptions`) were fixed when they were created, so a ready ad asked
   * for as personalised would otherwise be shown after the player withdrew.
   */
  discardUnshown(): void {
    this.rewarded.discard();
    this.interstitial.discard();
  }

  async showRewarded(_type: RewardType): Promise<RewardResult> {
    const mod = this.mod;
    const ad = this.rewarded.ad;
    if (!mod || !ad || !this.rewarded.ready) {
      void this.preloadRewarded();
      return { earned: false, reason: 'unavailable' };
    }

    return new Promise<RewardResult>((resolve) => {
      let earned = false;
      let presented = false;
      let settled = false;
      let stopDeadline: () => void = () => undefined;

      /**
       * What a presentation that ends without CLOSED resolves as. `earned` still
       * comes only from EARNED_REWARD, so a reward the player has already earned
       * is paid out rather than dropped.
       */
      const cutShort = (): RewardResult =>
        earned ? { earned: true } : { earned: false, reason: 'error' };

      const finish = (result: RewardResult) => {
        if (settled) return;
        settled = true;
        stopDeadline();
        unsubscribe();
        this.rewarded.spent(ad);
        void this.preloadRewarded();
        resolve(result);
      };

      /**
       * The ad is on screen. From here only CLOSED ends it. The 120 s timer that
       * used to sit in the facade ran across the whole view, so a player who
       * earned the reward and then stayed on the end card or in the store past
       * it got "Ad unavailable" over the ad, and the reward was lost on close.
       */
      const onPresented = () => {
        if (presented || settled) return;
        presented = true;
        stopDeadline();
        stopDeadline = foregroundDeadline(PRESENTED_LAST_RESORT_MS, () => finish(cutShort()));
      };

      const listeners: AdEventListener[] = [];
      const unsubscribe = () => {
        for (const off of listeners) {
          try {
            off();
          } catch {
            // listener already gone
          }
        }
      };

      stopDeadline = foregroundDeadline(PRESENT_TIMEOUT_MS, () => finish(cutShort()));

      try {
        listeners.push(
          ad.addAdEventListener(mod.AdEventType.OPENED, onPresented),
          ad.addAdEventListener(mod.RewardedAdEventType.EARNED_REWARD, () => {
            // The only place `earned` is ever set.
            earned = true;
            // A reward can only be earned from an ad that is showing.
            onPresented();
          }),
          ad.addAdEventListener(mod.AdEventType.CLOSED, () => {
            finish(earned ? { earned: true } : { earned: false, reason: 'dismissed' });
          }),
          ad.addAdEventListener(mod.AdEventType.ERROR, () => {
            finish(cutShort());
          }),
        );
        void ad.show().catch(() => finish(cutShort()));
      } catch {
        finish(cutShort());
      }
    });
  }

  async showInterstitial(): Promise<boolean> {
    const mod = this.mod;
    const ad = this.interstitial.ad;
    if (!mod || !ad || !this.interstitial.ready) {
      void this.preloadInterstitial();
      return false;
    }

    /**
     * Bounded like `showRewarded`. This waited only for CLOSED, ERROR or a
     * rejected `show()`, and on Android a failed show sends none of them: the
     * promise never settled, so the dead ad was never marked spent and stayed
     * "ready" for the session, every paced exit tried it again, and each one
     * held the game-over sheet's buttons until the facade's 60 s timer.
     */
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let presented = false;
      let stopDeadline: () => void = () => undefined;
      const listeners: AdEventListener[] = [];
      const finish = (shown: boolean) => {
        if (settled) return;
        settled = true;
        stopDeadline();
        for (const off of listeners) {
          try {
            off();
          } catch {
            // listener already gone
          }
        }
        // Spent whether or not it showed: an ad that failed silently is dead,
        // and this is what frees the slot for a fresh request.
        this.interstitial.spent(ad);
        void this.preloadInterstitial();
        resolve(shown);
      };

      // On screen: from here CLOSED ends it. The last resort only frees the UI
      // if CLOSED is lost, and counts as shown, so pacing still resets.
      const onPresented = () => {
        if (presented || settled) return;
        presented = true;
        stopDeadline();
        stopDeadline = foregroundDeadline(PRESENTED_LAST_RESORT_MS, () => finish(true));
      };

      stopDeadline = foregroundDeadline(PRESENT_TIMEOUT_MS, () => finish(false));

      try {
        listeners.push(
          ad.addAdEventListener(mod.AdEventType.OPENED, onPresented),
          ad.addAdEventListener(mod.AdEventType.CLOSED, () => finish(true)),
          // An error once the ad was up still counts as shown.
          ad.addAdEventListener(mod.AdEventType.ERROR, () => finish(presented)),
        );
        void ad.show().catch(() => finish(false));
      } catch {
        finish(false);
      }
    });
  }
}
