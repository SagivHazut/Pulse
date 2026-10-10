import Constants from 'expo-constants';
import { AppState, Platform } from 'react-native';

import { track } from '../analytics';
import { resolveCanRequestAds, resolvePrivacyOptionsRequired } from './consentRules';
import { adsConsentAvailable } from './native';

/**
 * Ad consent: Google's User Messaging Platform (UMP) plus iOS App Tracking
 * Transparency.
 *
 * Two rules from the brief shape this file:
 *
 *  - **Ask before the ads SDK starts, not at the first ad.** `prepareConsent`
 *    only *reads* the stored status. `ensureConsentForAds` shows the form and the
 *    ATT prompt; on iOS the facade calls it as soon as the home screen is up and
 *    before the SDK initialises, because initialising and preloading are already
 *    ad requests and Apple requires the ATT prompt to come first. It was once
 *    deferred to the first "watch ad" tap, and App Review rejected that build
 *    for having no visible prompt. Elsewhere it still runs at the first ad.
 *  - **Never block gameplay.** Every path resolves. A missing SDK, a form that
 *    will not load, no network — all degrade to "ads may run non-personalised",
 *    and the game is unaffected either way.
 *
 * Written against the real `AdsConsent` surface of react-native-google-mobile-ads
 * (`gatherConsent`, `getConsentInfo`, `showPrivacyOptionsForm`,
 * `getPurposeConsents`), but still required lazily so the bundle works in Expo Go
 * and on web where the native module does not exist.
 */

export type ConsentState = {
  /** True once UMP has been consulted at least once this session. */
  gathered: boolean;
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

type ConsentInfo = {
  canRequestAds?: boolean;
  privacyOptionsRequirementStatus?: string;
  isConsentFormAvailable?: boolean;
  status?: string;
};

/** Only the slice of `AdsConsentInfoOptions` this app has a use for. */
type ConsentOptions = { debugGeography?: number };

type AdsConsentApi = {
  gatherConsent?: (options?: ConsentOptions) => Promise<ConsentInfo>;
  getConsentInfo?: () => Promise<ConsentInfo>;
  showPrivacyOptionsForm?: () => Promise<ConsentInfo>;
  getPurposeConsents?: () => Promise<string>;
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
 * UMP purpose 1 is "store and/or access information on a device". Without it
 * there is no legal basis for personalised ads, so we stay non-personalised even
 * when the SDK says ads can be requested.
 */
async function readPersonalisation(consent: AdsConsentApi): Promise<boolean> {
  try {
    const purposes = await consent.getPurposeConsents?.();
    if (typeof purposes !== 'string' || purposes.length === 0) return false;
    return purposes.startsWith('1');
  } catch {
    return false;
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
  state.privacyOptionsRequired = resolvePrivacyOptionsRequired(info, state.privacyOptionsRequired);
}

/** Read the stored consent status without showing anything. Safe at boot. */
export async function prepareConsent(): Promise<ConsentState> {
  const consent = loadAdsConsent();
  if (!consent?.getConsentInfo) return state;
  try {
    applyInfo(await consent.getConsentInfo());
    state.personalized = await readPersonalisation(consent);
  } catch {
    // Leave the optimistic defaults in place.
  }
  return state;
}

/**
 * Show the consent form and the ATT prompt if needed, once per session.
 *
 * On iOS the facade calls this at startup, before the ads SDK initialises;
 * elsewhere, immediately before the first ad. Later calls return the cached
 * result.
 */
export async function ensureConsentForAds(): Promise<ConsentState> {
  if (state.gathered) return state;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const consent = loadAdsConsent();

    if (consent?.gatherConsent) {
      try {
        // gatherConsent = requestInfoUpdate + show-the-form-if-required.
        applyInfo(await consent.gatherConsent(consentOptions()));
        state.personalized = await readPersonalisation(consent);
      } catch {
        // A form that will not load must not cost the player their reward.
      }
    }

    // ATT comes after UMP, per Google's guidance, and only on iOS.
    if (Platform.OS === 'ios' && !state.trackingAsked) {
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

    state.gathered = true;
    track('ad_consent_resolved', {
      personalized: state.personalized,
      can_request_ads: state.canRequestAds,
      tracking_allowed: state.trackingAllowed,
    });
    inFlight = null;
    return state;
  })();

  return inFlight;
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
    applyInfo(await consent.showPrivacyOptionsForm());
    state.personalized = await readPersonalisation(consent);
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
}
