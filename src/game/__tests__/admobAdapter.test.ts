import { AdMobAdService } from '../../services/ads/AdMobAdService';

/**
 * The AdMob adapter, run against a fake SDK that keeps the real one's rules
 * (MobileAd.ts, RewardedAd.ts): a rewarded ad refuses `AdEventType.LOADED`
 * listeners, `show()` throws on an ad that has not loaded, and listeners run in
 * the order they were added — so the load-time ERROR listener hears a
 * show-time error first.
 *
 * Nothing here runs on a device, and each rule was a shipped bug: a failed load
 * that was never retried, a timer that dropped an earned reward, the SDK
 * started before UMP was asked, and a content-rating cap only dev builds sent.
 */

type Listener = (payload?: unknown) => void;

/** One SDK ad object. The test emits its events, as the native side would. */
class MockSdkAd {
  loads = 0;
  loaded = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(
    readonly format: 'rewarded' | 'interstitial',
    readonly options?: object,
  ) {}

  addAdEventListener(type: string, listener: Listener): () => void {
    if (this.format === 'rewarded' && type === 'loaded') {
      throw new Error('RewardedAd: use RewardedAdEventType.LOADED');
    }
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
    return () => {
      set.delete(listener);
    };
  }

  load(): void {
    this.loads += 1;
  }

  show(): Promise<void> {
    if (!this.loaded) throw new Error('RewardedAd.show() before it loaded');
    // Android's show() resolves even when the show fails, with no event after.
    return Promise.resolve();
  }

  emit(type: string, payload?: unknown): void {
    if (type === 'loaded' || type === 'rewarded_loaded') this.loaded = true;
    if (type === 'closed' || type === 'error') this.loaded = false;
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(payload);
  }
}

const mockSdk = {
  ads: [] as MockSdkAd[],
  initialize: jest.fn(() => Promise.resolve()),
  setRequestConfiguration: jest.fn((_config: object) => Promise.resolve()),
};
let mockAdsAllowed = true;
let mockNonPersonalized = true;

jest.mock('react-native-google-mobile-ads', () => {
  const create = (format: 'rewarded' | 'interstitial') => (_unit: string, options?: object) => {
    const ad = new MockSdkAd(format, options);
    mockSdk.ads.push(ad);
    return ad;
  };
  return {
    default: () => ({
      initialize: mockSdk.initialize,
      setRequestConfiguration: mockSdk.setRequestConfiguration,
    }),
    RewardedAd: { createForAdRequest: create('rewarded') },
    InterstitialAd: { createForAdRequest: create('interstitial') },
    RewardedAdEventType: { LOADED: 'rewarded_loaded', EARNED_REWARD: 'rewarded_earned_reward' },
    AdEventType: { LOADED: 'loaded', OPENED: 'opened', CLOSED: 'closed', ERROR: 'error' },
  };
});
jest.mock('../../services/ads/native', () => ({ googleMobileAdsAvailable: () => true }));
jest.mock('../../services/ads/consent', () => ({
  adsAllowed: () => mockAdsAllowed,
  shouldRequestNonPersonalizedAds: () => mockNonPersonalized,
}));
// Rewarded only, like the shipped config: no interstitial unit.
jest.mock('../../services/ads/AdService', () => ({
  AD_UNIT_IDS: { rewarded: 'rewarded-unit', interstitial: null },
}));

const runtime = globalThis as unknown as { __DEV__: boolean };

/** Let the adapter's awaited preloads run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const rewardedAds = () => mockSdk.ads.filter((ad) => ad.format === 'rewarded');
const latestRewarded = () => rewardedAds()[rewardedAds().length - 1];
const interstitialAds = () => mockSdk.ads.filter((ad) => ad.format === 'interstitial');
const latestInterstitial = () => interstitialAds()[interstitialAds().length - 1];

/** Initialised, with its first rewarded ad loaded. */
async function readyService(): Promise<AdMobAdService> {
  const service = new AdMobAdService();
  await service.initialize();
  latestRewarded().emit('rewarded_loaded');
  return service;
}

/** Whether `promise` has settled yet, without waiting for it to. */
function watch<T>(promise: Promise<T>): () => boolean {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  return () => settled;
}

beforeEach(() => {
  jest.useFakeTimers();
  runtime.__DEV__ = false;
  mockAdsAllowed = true;
  mockNonPersonalized = true;
  mockSdk.ads = [];
  mockSdk.initialize.mockClear();
  mockSdk.setRequestConfiguration.mockClear();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('AdMobAdService request configuration', () => {
  it('caps ad content at T in every build, and marks only dev builds as test devices', async () => {
    await new AdMobAdService().initialize();
    // One call: Android rebuilds the whole configuration on each one.
    expect(mockSdk.setRequestConfiguration).toHaveBeenCalledTimes(1);
    expect(mockSdk.setRequestConfiguration).toHaveBeenLastCalledWith({
      maxAdContentRating: 'T',
      tagForChildDirectedTreatment: false,
      tagForUnderAgeOfConsent: false,
    });

    runtime.__DEV__ = true;
    await new AdMobAdService().initialize();
    expect(mockSdk.setRequestConfiguration).toHaveBeenLastCalledWith({
      maxAdContentRating: 'T',
      tagForChildDirectedTreatment: false,
      tagForUnderAgeOfConsent: false,
      testDeviceIdentifiers: ['EMULATOR'],
    });
  });
});

describe('AdMobAdService consent', () => {
  it('starts nothing while UMP refuses ads, and loads once consent is granted', async () => {
    mockAdsAllowed = false;
    const service = new AdMobAdService();
    await service.initialize();
    await service.preloadRewarded();
    expect(mockSdk.initialize).not.toHaveBeenCalled();
    expect(mockSdk.ads).toHaveLength(0);

    mockAdsAllowed = true;
    await Promise.all([service.preloadRewarded(), service.preloadRewarded()]);
    expect(mockSdk.initialize).toHaveBeenCalledTimes(1);
    expect(rewardedAds()).toHaveLength(1);
    expect(latestRewarded().loads).toBe(1);
  });
});

describe('AdMobAdService loading', () => {
  it('retries a failed load and serves the ad the retry gets', async () => {
    const service = new AdMobAdService();
    await service.initialize();
    latestRewarded().emit('error', { code: 'no-fill' });
    expect(service.isRewardedReady()).toBe(false);

    jest.advanceTimersByTime(15_000);
    expect(rewardedAds()).toHaveLength(2);
    latestRewarded().emit('rewarded_loaded');
    expect(service.isRewardedReady()).toBe(true);
  });

  it('never replaces a ready ad', async () => {
    const service = await readyService();
    await service.preloadRewarded();
    expect(rewardedAds()).toHaveLength(1);
    expect(service.isRewardedReady()).toBe(true);
  });

  it('reloads once after a show-time error, without arming a retry as well', async () => {
    const service = await readyService();
    const pending = service.showRewarded('revive');
    latestRewarded().emit('error', { code: 'failed-to-present' });
    await expect(pending).resolves.toEqual({ earned: false, reason: 'error' });

    await flush();
    expect(rewardedAds()).toHaveLength(2);
    jest.advanceTimersByTime(300_000);
    expect(rewardedAds()).toHaveLength(2);
  });
});

describe('AdMobAdService presentation', () => {
  it('pays out a reward earned before a long stay on the end card', async () => {
    const service = await readyService();
    const ad = latestRewarded();
    const pending = service.showRewarded('revive');
    const settled = watch(pending);
    ad.emit('opened');
    ad.emit('rewarded_earned_reward');

    // Well past the 120 s that used to resolve this as an error.
    jest.advanceTimersByTime(5 * 60_000);
    await flush();
    expect(settled()).toBe(false);

    ad.emit('closed');
    await expect(pending).resolves.toEqual({ earned: true });
  });

  it('earns nothing when the viewer closes early', async () => {
    const service = await readyService();
    const ad = latestRewarded();
    const pending = service.showRewarded('double_coins');
    ad.emit('opened');
    ad.emit('closed');
    await expect(pending).resolves.toEqual({ earned: false, reason: 'dismissed' });
  });

  it('times out an ad that never appears, and asks for the next one', async () => {
    // Android sends no event at all when a show fails.
    const service = await readyService();
    const pending = service.showRewarded('revive');
    jest.advanceTimersByTime(15_000);
    await expect(pending).resolves.toEqual({ earned: false, reason: 'error' });

    await flush();
    expect(rewardedAds()).toHaveLength(2);
  });

  it('as a last resort frees the UI without dropping an earned reward', async () => {
    const service = await readyService();
    const ad = latestRewarded();
    const pending = service.showRewarded('revive');
    ad.emit('opened');
    ad.emit('rewarded_earned_reward');

    // CLOSED never arrives.
    jest.advanceTimersByTime(10 * 60_000);
    await expect(pending).resolves.toEqual({ earned: true });
  });
});

/**
 * Interstitials are bounded like rewarded ads. They used to wait only for
 * CLOSED, ERROR or a rejected show(), none of which Android sends when a show
 * fails: the dead ad stayed "ready" for the session and every paced exit
 * locked the game-over sheet for the facade's 60 s trying it again.
 */
describe('AdMobAdService interstitials', () => {
  /** Initialised with an interstitial unit, its first interstitial loaded. */
  async function readyInterstitial(): Promise<AdMobAdService> {
    const service = new AdMobAdService({ interstitialUnitId: 'interstitial-unit' });
    await service.initialize();
    latestInterstitial().emit('loaded');
    expect(service.isInterstitialReady()).toBe(true);
    return service;
  }

  it('times out a show that fails silently, drops the dead ad and asks for another', async () => {
    const service = await readyInterstitial();
    const pending = service.showInterstitial();
    jest.advanceTimersByTime(15_000);
    await expect(pending).resolves.toBe(false);

    expect(service.isInterstitialReady()).toBe(false);
    await flush();
    expect(interstitialAds()).toHaveLength(2);
  });

  it('waits for CLOSED once the ad is on screen, however long it stays up', async () => {
    const service = await readyInterstitial();
    const ad = latestInterstitial();
    const pending = service.showInterstitial();
    const settled = watch(pending);
    ad.emit('opened');

    jest.advanceTimersByTime(2 * 60_000);
    await flush();
    expect(settled()).toBe(false);

    ad.emit('closed');
    await expect(pending).resolves.toBe(true);
  });

  it('counts an ad that was up as shown even if CLOSED is lost', async () => {
    const service = await readyInterstitial();
    const ad = latestInterstitial();
    const pending = service.showInterstitial();
    ad.emit('opened');
    jest.advanceTimersByTime(10 * 60_000);
    await expect(pending).resolves.toBe(true);
  });

  it('reports a show-time error before the ad appeared as not shown', async () => {
    const service = await readyInterstitial();
    const pending = service.showInterstitial();
    latestInterstitial().emit('error', { code: 'failed-to-present' });
    await expect(pending).resolves.toBe(false);
  });
});

describe('AdMobAdService consent changes', () => {
  it('drops unshown ads so the next request uses the narrowed consent', async () => {
    mockNonPersonalized = false;
    const service = new AdMobAdService({ interstitialUnitId: 'interstitial-unit' });
    await service.initialize();
    const staleRewarded = latestRewarded();
    staleRewarded.emit('rewarded_loaded');
    expect(staleRewarded.options).toEqual({ requestNonPersonalizedAdsOnly: false });

    // Withdrawn in Settings > Ad preferences.
    mockNonPersonalized = true;
    service.discardUnshown();
    expect(service.isRewardedReady()).toBe(false);
    expect(service.isInterstitialReady()).toBe(false);

    // The interstitial was still loading: its late LOADED is ignored.
    latestInterstitial().emit('loaded');
    expect(service.isInterstitialReady()).toBe(false);

    await service.preloadRewarded();
    await service.preloadInterstitial();
    expect(latestRewarded()).not.toBe(staleRewarded);
    expect(latestRewarded().options).toEqual({ requestNonPersonalizedAdsOnly: true });
    expect(latestInterstitial().options).toEqual({ requestNonPersonalizedAdsOnly: true });
  });
});
