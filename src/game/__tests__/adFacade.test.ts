import { Platform } from 'react-native';

import type { AdService, RewardResult } from '../../services/ads/AdService';
import {
  CONSENT_NEEDED_HOME_MESSAGE,
  CONSENT_NEEDED_SETTINGS_MESSAGE,
} from '../../services/ads/AdService';
import { __resetConsent, consentState, ensureConsentForAds } from '../../services/ads/consent';
import {
  __setAdService,
  openPrivacyOptions,
  resumeConsent,
  showRewarded,
} from '../../services/ads';

/**
 * The ad facade's consent paths, with the real consent module behind a fake
 * UMP (see consentGather.test.ts) and a recording provider in front.
 *
 * Every rewarded offer lives in a sheet, and on iOS the consent form cannot be
 * presented over one. An owed form used to be retried at every tap there —
 * a UMP round trip with the button disabled, then "Try again shortly", which
 * was never true — and nothing retried it from anywhere it could appear.
 */

type Info = {
  status?: string;
  canRequestAds?: boolean;
  isConsentFormAvailable?: boolean;
  privacyOptionsRequirementStatus?: string;
};

const mockUmp = {
  update: (() => Promise.resolve({})) as () => Promise<Info>,
  form: (() => Promise.resolve({})) as () => Promise<Info>,
  privacy: (() => Promise.resolve({})) as () => Promise<Info>,
  stored: {} as Info,
  purposes: '',
  calls: { update: 0, form: 0 },
};
const mockPlatform = Platform as { OS: string };

// Read at import by AdService.ts, so the platform is switched on this object.
jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
}));
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { extra: {} } },
}));
jest.mock('../../services/audio', () => ({ duckMusic: () => undefined }));
jest.mock('../../services/ads/native', () => ({
  adsConsentAvailable: () => true,
  googleMobileAdsAvailable: () => false,
}));
jest.mock('../../services/ads/AdService', () => {
  // AdService.ts and the facade read __DEV__ at import, and this is the first
  // of them to load.
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
  return {
    ...jest.requireActual('../../services/ads/AdService'),
    AD_FORMATS: { rewarded: true, interstitial: true },
  };
});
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
  },
}));
jest.mock('expo-tracking-transparency', () => ({
  requestTrackingPermissionsAsync: () => Promise.resolve({ granted: false }),
}));

const runtime = globalThis as unknown as { __DEV__: boolean };

const EEA_UNANSWERED: Info = {
  status: 'REQUIRED',
  canRequestAds: false,
  isConsentFormAvailable: true,
  privacyOptionsRequirementStatus: 'REQUIRED',
};
const EEA_CONSENTED: Info = { ...EEA_UNANSWERED, status: 'OBTAINED', canRequestAds: true };
const formFails = () => Promise.reject({ code: 'consent-form-error' });

/** Records what the facade asks of it; always has an ad ready. */
class RecordingService implements AdService {
  readonly name = 'admob';
  shows = 0;
  preloads = 0;
  discards = 0;
  initialize(): Promise<void> {
    return Promise.resolve();
  }
  showRewarded(): Promise<RewardResult> {
    this.shows += 1;
    return Promise.resolve({ earned: true });
  }
  showInterstitial(): Promise<boolean> {
    return Promise.resolve(true);
  }
  preloadRewarded(): Promise<void> {
    this.preloads += 1;
    return Promise.resolve();
  }
  preloadInterstitial(): Promise<void> {
    return Promise.resolve();
  }
  isRewardedReady(): boolean {
    return true;
  }
  isInterstitialReady(): boolean {
    return true;
  }
  discardUnshown(): void {
    this.discards += 1;
  }
}

let service: RecordingService;

/** Launch on a device where UMP answered "required" and the form failed. */
async function launchOwingForm(info: Info = EEA_UNANSWERED): Promise<void> {
  mockUmp.update = () => Promise.resolve(info);
  mockUmp.form = formFails;
  mockUmp.stored = info;
  await ensureConsentForAds();
  expect(consentState().formOwed).toBe(true);
  mockUmp.calls = { update: 0, form: 0 };
}

beforeEach(() => {
  runtime.__DEV__ = false;
  mockPlatform.OS = 'ios';
  mockUmp.update = () => Promise.resolve(EEA_CONSENTED);
  mockUmp.form = () => Promise.resolve(EEA_CONSENTED);
  mockUmp.privacy = () => Promise.resolve(EEA_CONSENTED);
  mockUmp.stored = EEA_CONSENTED;
  mockUmp.purposes = '';
  mockUmp.calls = { update: 0, form: 0 };
  __resetConsent();
  service = new RecordingService();
  __setAdService(service);
});

describe('a rewarded offer while the consent form is owed', () => {
  it('on iOS, says where to answer it instead of retrying from the sheet', async () => {
    await launchOwingForm();
    const onReward = jest.fn();
    const outcome = await showRewarded('revive', onReward);

    expect(outcome).toEqual({
      earned: false,
      reason: 'consent_needed',
      message: CONSENT_NEEDED_SETTINGS_MESSAGE,
    });
    expect(mockUmp.calls).toEqual({ update: 0, form: 0 });
    expect(onReward).not.toHaveBeenCalled();
  });

  it('on iOS, points Home when Settings offers no ad preferences', async () => {
    await launchOwingForm({
      ...EEA_UNANSWERED,
      privacyOptionsRequirementStatus: 'NOT_REQUIRED',
    });
    const outcome = await showRewarded('daily_double', () => undefined);
    expect(outcome.message).toBe(CONSENT_NEEDED_HOME_MESSAGE);
  });

  it('on iOS, asks UMP but never tries the form from a sheet', async () => {
    // UMP was not reached at launch; it answers at the tap.
    mockUmp.update = () => Promise.reject({ code: 'consent-update-failed' });
    mockUmp.stored = { status: 'UNKNOWN', canRequestAds: false };
    await ensureConsentForAds();

    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    const outcome = await showRewarded('revive', () => undefined);
    expect(mockUmp.calls).toEqual({ update: 2, form: 0 });
    expect(outcome.reason).toBe('consent_needed');
  });

  it('on Android, presents it over the sheet and then shows the ad', async () => {
    mockPlatform.OS = 'android';
    await launchOwingForm();
    mockUmp.form = () => Promise.resolve(EEA_CONSENTED);

    const onReward = jest.fn();
    const outcome = await showRewarded('revive', onReward);
    expect(mockUmp.calls.form).toBe(1);
    expect(outcome).toEqual({ earned: true });
    expect(onReward).toHaveBeenCalledTimes(1);
  });
});

describe('resumeConsent', () => {
  it('shows the owed form from Home, then loads an ad', async () => {
    await launchOwingForm();
    mockUmp.form = () => Promise.resolve(EEA_CONSENTED);

    await resumeConsent(() => true);
    expect(mockUmp.calls.form).toBe(1);
    expect(consentState().gathered).toBe(true);
    expect(service.preloads).toBe(1);

    // Settled: later visits to Home ask nothing.
    await resumeConsent(() => true);
    expect(mockUmp.calls.update).toBe(1);
  });

  it('skips the form when a sheet opened while UMP was being asked', async () => {
    await launchOwingForm();
    await resumeConsent(() => false);
    expect(mockUmp.calls).toEqual({ update: 1, form: 0 });
    expect(consentState().formOwed).toBe(true);
    expect(service.preloads).toBe(0);
  });

  it("waits out an offer's gather, then asks with its own options", async () => {
    // Offline launch: UMP not reached, nothing owed yet.
    mockUmp.update = () => Promise.reject({ code: 'consent-update-failed' });
    mockUmp.stored = { status: 'UNKNOWN', canRequestAds: false };
    await ensureConsentForAds();

    // Back online. An offer asks UMP from its sheet, and the player is Home
    // before it answers.
    let answer: (info: Info) => void = () => undefined;
    mockUmp.update = () =>
      new Promise<Info>((resolve) => {
        answer = resolve;
      });
    const offer = showRewarded('daily_double', () => undefined);
    const home = resumeConsent(() => true);

    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    answer(EEA_UNANSWERED);
    expect((await offer).reason).toBe('consent_needed');

    await home;
    // Joining alone would have shared the offer's "no form" and stopped there.
    expect(mockUmp.calls.form).toBe(1);
    expect(consentState().gathered).toBe(true);
  });

  it('asks once launch has finished when Home asked first', async () => {
    await jest.isolateModulesAsync(async () => {
      // A fresh facade, so `initAds` really runs. Home mounts as launch starts.
      const facade =
        jest.requireActual<typeof import('../../services/ads')>('../../services/ads');
      const consent = jest.requireActual<typeof import('../../services/ads/consent')>(
        '../../services/ads/consent',
      );
      mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
      mockUmp.stored = EEA_UNANSWERED;
      // Launch's form fails (a sheet was up); Home's succeeds.
      mockUmp.form = () =>
        mockUmp.calls.form === 1 ? formFails() : Promise.resolve(EEA_CONSENTED);

      const launch = facade.initAds();
      await facade.resumeConsent(() => true);
      expect(mockUmp.calls.form).toBe(0);

      await launch;
      for (let i = 0; i < 5 && !consent.consentState().gathered; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(mockUmp.calls.form).toBe(2);
      expect(consent.consentState().gathered).toBe(true);
    });
  });
});

describe('a gather that narrows consent', () => {
  it('drops ads requested on the stored answer before the offer shows one', async () => {
    mockPlatform.OS = 'android';
    // A returning player who consented launches offline: UMP's stored answer
    // allows personalised ads, and they load once the network is back.
    mockUmp.update = () => Promise.reject({ code: 'consent-update-failed' });
    mockUmp.stored = { ...EEA_CONSENTED, status: 'UNKNOWN' };
    mockUmp.purposes = '1111';
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(true);

    // At the tap UMP wants the form again, and the player declines.
    mockUmp.update = () => Promise.resolve(EEA_UNANSWERED);
    mockUmp.form = () => {
      mockUmp.purposes = '0000';
      return Promise.resolve(EEA_CONSENTED);
    };
    await showRewarded('revive', () => undefined);
    expect(consentState().personalized).toBe(false);
    expect(service.discards).toBe(1);
  });
});

describe('openPrivacyOptions', () => {
  it('drops ads requested as personalised when the player withdraws', async () => {
    mockUmp.purposes = '1111';
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(true);

    mockUmp.purposes = '0000';
    await openPrivacyOptions();
    expect(service.discards).toBe(1);
    // A fresh, non-personalised one is asked for.
    expect(service.preloads).toBe(1);
  });

  it('keeps loaded ads when consent only widens', async () => {
    await ensureConsentForAds();
    expect(consentState().personalized).toBe(false);

    mockUmp.purposes = '1111';
    await openPrivacyOptions();
    expect(service.discards).toBe(0);
    expect(service.preloads).toBe(1);
  });
});
