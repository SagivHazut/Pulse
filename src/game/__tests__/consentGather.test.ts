import { Platform } from 'react-native';

import {
  __resetConsent,
  adsAllowed,
  consentState,
  ensureConsentForAds,
  openPrivacyOptions,
  prepareConsent,
} from '../../services/ads/consent';

/**
 * The consent gather, run against a fake UMP that keeps the real module's
 * shape (AdsConsent.ts, RNGoogleMobileAdsConsentModule.mm): the info update and
 * the form are separate native calls, the update rejects with
 * `consent-update-failed` when UMP cannot be reached, and `getConsentInfo` then
 * reports UNKNOWN with `canRequestAds` as of the previous session.
 *
 * Each case was a shipped or reviewed bug: an offline launch counted as settled
 * and allowed, an iOS form retried from sheets it could never present over,
 * and a lost native completion able to hold every later ad tap forever.
 */

type Info = {
  status?: string;
  canRequestAds?: boolean;
  isConsentFormAvailable?: boolean;
  privacyOptionsRequirementStatus?: string;
};

type Step<T> = () => Promise<T>;

const mockUmp = {
  update: (() => Promise.resolve({})) as Step<Info>,
  form: (() => Promise.resolve({})) as Step<Info>,
  stored: {} as Info,
  privacy: (() => Promise.resolve({})) as Step<Info>,
  purposes: '',
  gdprApplies: false,
  trackingGranted: false,
  calls: { update: 0, form: 0, tracking: 0 },
};
const mockPlatform = Platform as { OS: string };

// The platform is switched per test on the mocked module's own object.
jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
}));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: {} } } }));
jest.mock('../../services/ads/native', () => ({ adsConsentAvailable: () => true }));
jest.mock('react-native-google-mobile-ads', () => ({
  AdsConsent: {
    requestInfoUpdate: () => {
      mockUmp.calls.update += 1;
      return mockUmp.update();
    },
    loadAndShowConsentFormIfRequired: () => {
      mockUmp.calls.form += 1;
      return mockUmp.form();
    },
    getConsentInfo: () => Promise.resolve(mockUmp.stored),
    showPrivacyOptionsForm: () => mockUmp.privacy(),
    getPurposeConsents: () => Promise.resolve(mockUmp.purposes),
    // Like the native module: false when UMP never wrote the key.
    getGdprApplies: () => Promise.resolve(mockUmp.gdprApplies),
  },
}));
jest.mock('expo-tracking-transparency', () => ({
  requestTrackingPermissionsAsync: () => {
    mockUmp.calls.tracking += 1;
    return Promise.resolve({ granted: mockUmp.trackingGranted });
  },
}));

const runtime = globalThis as unknown as { __DEV__: boolean };

const offline = () => Promise.reject({ code: 'consent-update-failed' });
const never = <T>() => new Promise<T>(() => undefined);

/** What UMP stores on a first install, and reports until it is reached. */
const FIRST_INSTALL: Info = { status: 'UNKNOWN', canRequestAds: false, isConsentFormAvailable: false };
/** An EEA player UMP has reached, who has not answered the form yet. */
const EEA_UNANSWERED: Info = {
  status: 'REQUIRED',
  canRequestAds: false,
  isConsentFormAvailable: true,
  privacyOptionsRequirementStatus: 'REQUIRED',
};
const EEA_CONSENTED: Info = {
  status: 'OBTAINED',
  canRequestAds: true,
  isConsentFormAvailable: true,
  privacyOptionsRequirementStatus: 'REQUIRED',
};

beforeEach(() => {
  jest.useFakeTimers();
  runtime.__DEV__ = false;
  mockPlatform.OS = 'android';
  mockUmp.update = () => Promise.resolve(EEA_CONSENTED);
  mockUmp.form = () => Promise.resolve(EEA_CONSENTED);
  mockUmp.privacy = () => Promise.resolve(EEA_CONSENTED);
  mockUmp.stored = FIRST_INSTALL;
  mockUmp.purposes = '';
  mockUmp.gdprApplies = false;
  mockUmp.trackingGranted = false;
  mockUmp.calls = { update: 0, form: 0, tracking: 0 };
  __resetConsent();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('an offline launch', () => {
  it('requests nothing for a first install, and leaves consent open', async () => {
    mockUmp.update = offline;
    await prepareConsent();
    await ensureConsentForAds();

    expect(adsAllowed()).toBe(false);
    expect(consentState().gathered).toBe(false);
    // Not owed: UMP never said consent was required. The form was not tried.
    expect(consentState().formOwed).toBe(false);
    expect(mockUmp.calls.form).toBe(0);
  });

  it('asks UMP again at the next gather, and shows the form once it answers', async () => {
    mockUmp.update = offline;
    await ensureConsentForAds();

    // Back online, still owing the form: the next ad tap asks first.
    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    mockUmp.form = () => Promise.resolve(EEA_CONSENTED);
    await ensureConsentForAds();

    expect(mockUmp.calls.update).toBe(2);
    expect(mockUmp.calls.form).toBe(1);
    expect(consentState().gathered).toBe(true);
    expect(adsAllowed()).toBe(true);
  });

  it("keeps a returning player's ads on UMP's stored verdict", async () => {
    mockUmp.update = offline;
    mockUmp.stored = { ...EEA_CONSENTED, status: 'UNKNOWN' };
    await ensureConsentForAds();

    expect(adsAllowed()).toBe(true);
    // Still open, so UMP is asked again once it can be reached.
    expect(consentState().gathered).toBe(false);
  });

  it('counts an update that never answers as unanswered', async () => {
    mockUmp.update = never;
    const pending = ensureConsentForAds();
    await jest.advanceTimersByTimeAsync(15_000);
    await pending;

    expect(adsAllowed()).toBe(false);
    expect(consentState().gathered).toBe(false);
  });
});

describe('a UMP that answered', () => {
  it('allows non-personalised ads when no message is published', async () => {
    // The payload a brand-new AdMob app gets: UNKNOWN, no form. Unchanged.
    mockUmp.update = () => Promise.resolve(FIRST_INSTALL);
    mockUmp.form = () => Promise.resolve(FIRST_INSTALL);
    await ensureConsentForAds();

    expect(adsAllowed()).toBe(true);
    expect(consentState().gathered).toBe(true);
    expect(consentState().personalized).toBe(false);
  });

  it('keeps a refusal, and owes the form, when only the form failed', async () => {
    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    mockUmp.form = () => Promise.reject({ code: 'consent-form-error' });
    mockUmp.stored = EEA_UNANSWERED;
    await ensureConsentForAds();

    expect(adsAllowed()).toBe(false);
    expect(consentState().gathered).toBe(false);
    expect(consentState().formOwed).toBe(true);
  });

  it('does not try a form the caller cannot present, but still settles on the answer', async () => {
    const cannot = { mayPresentForm: () => false };

    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    await ensureConsentForAds(cannot);
    expect(mockUmp.calls.form).toBe(0);
    expect(consentState().formOwed).toBe(true);
    expect(adsAllowed()).toBe(false);

    // Nothing owed (here: consent given in an earlier session): settled anyway.
    mockUmp.update = () => Promise.resolve(EEA_CONSENTED);
    await ensureConsentForAds(cannot);
    expect(mockUmp.calls.form).toBe(0);
    expect(consentState().gathered).toBe(true);
    expect(adsAllowed()).toBe(true);
  });

  it('settles an owed form answered from Settings > Ad preferences', async () => {
    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    await ensureConsentForAds({ mayPresentForm: () => false });
    expect(consentState().formOwed).toBe(true);

    mockUmp.privacy = () => Promise.resolve(EEA_CONSENTED);
    mockUmp.purposes = '1111';
    await expect(openPrivacyOptions()).resolves.toBe(true);

    expect(consentState().formOwed).toBe(false);
    expect(consentState().gathered).toBe(true);
    expect(adsAllowed()).toBe(true);
    expect(consentState().personalized).toBe(true);
  });
});

describe('the wait for a gather', () => {
  it('is bounded, and a later call starts afresh', async () => {
    // The form's completion is lost.
    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    mockUmp.form = never;
    const pending = ensureConsentForAds();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(true);
    // The update's refusal stands while the form is unanswered.
    expect(adsAllowed()).toBe(false);

    mockUmp.form = () => Promise.resolve(EEA_CONSENTED);
    await ensureConsentForAds();
    expect(mockUmp.calls.update).toBe(2);
    expect(consentState().gathered).toBe(true);
  });

  it('is shared by callers while a gather runs', async () => {
    const first = ensureConsentForAds();
    const second = ensureConsentForAds();
    expect(second).toBe(first);
    await first;
    expect(mockUmp.calls.update).toBe(1);
  });
});

describe('App Tracking Transparency', () => {
  beforeEach(() => {
    mockPlatform.OS = 'ios';
  });

  it('is asked once, after UMP, even when UMP was not reached', async () => {
    mockUmp.update = offline;
    await ensureConsentForAds();
    expect(mockUmp.calls.tracking).toBe(1);

    await ensureConsentForAds();
    expect(mockUmp.calls.tracking).toBe(1);
  });

  it('is not asked over a form an abandoned gather may still be showing', async () => {
    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    mockUmp.form = never;
    const abandoned = ensureConsentForAds();
    await jest.advanceTimersByTimeAsync(120_000);
    await abandoned;

    // A new gather while the first is still waiting on its form.
    mockUmp.form = () => Promise.reject({ code: 'consent-form-error' });
    await ensureConsentForAds();
    expect(mockUmp.calls.tracking).toBe(0);
    expect(consentState().trackingAsked).toBe(false);
  });
});

describe('personalisation', () => {
  /** A player outside the EEA/UK, once UMP has resolved the device. */
  const OUTSIDE_GDPR: Info = { status: 'NOT_REQUIRED', canRequestAds: true, isConsentFormAvailable: false };

  it('is on outside the EEA and UK once UMP has resolved the device', async () => {
    mockUmp.update = () => Promise.resolve(OUTSIDE_GDPR);
    mockUmp.stored = OUTSIDE_GDPR;
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(true);
  });

  it('follows the tracking prompt on iOS', async () => {
    mockPlatform.OS = 'ios';
    mockUmp.update = () => Promise.resolve(OUTSIDE_GDPR);
    mockUmp.stored = OUTSIDE_GDPR;
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(false);

    __resetConsent();
    mockUmp.trackingGranted = true;
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(true);
  });

  it('stays off before UMP has resolved the device, though gdprApplies reads false', async () => {
    mockUmp.update = offline;
    mockUmp.stored = FIRST_INSTALL;
    await prepareConsent();
    expect(consentState().personalized).toBe(false);
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(false);
  });

  it('stays off where GDPR applies and no TCF answer exists yet', async () => {
    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    mockUmp.form = () => Promise.reject({ code: 'consent-form-error' });
    mockUmp.stored = EEA_UNANSWERED;
    mockUmp.gdprApplies = true;
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(false);
  });

  it('follows purpose 1 wherever a TCF string exists', async () => {
    mockUmp.stored = EEA_CONSENTED;
    mockUmp.gdprApplies = true;
    mockUmp.purposes = '0111';
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(false);

    __resetConsent();
    mockUmp.purposes = '1111';
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(true);
  });
});
