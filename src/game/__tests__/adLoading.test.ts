import { AdSlot, loadRetryDelayMs, type AdLoadHandlers } from '../../services/ads/adSlot';
import { foregroundDeadline } from '../../services/ads/foregroundDeadline';

/**
 * The load and timing rules behind every rewarded placement.
 *
 * Both were found in the shipped AdMob adapter. One failed load (a no-fill, or a
 * launch with no network) was never retried, so revive, double coins, daily
 * double and the rescue offer all answered "Ad unavailable" until the app was
 * killed. And a fixed 120 s timer ran across the whole ad, so a player still on
 * the end card when it fired lost a reward they had already earned.
 */

/** Stands in for an SDK ad: the slot only ever calls `load()`. */
class FakeAd {
  loads = 0;
  constructor(readonly on: AdLoadHandlers) {}
  load(): void {
    this.loads += 1;
  }
}

function makeSlot(options: { allowed?: () => boolean; throwOnCreate?: () => boolean } = {}) {
  const ads: FakeAd[] = [];
  const errors: unknown[] = [];
  const slot = new AdSlot<FakeAd>({
    allowed: options.allowed ?? (() => true),
    create: (on) => {
      if (options.throwOnCreate?.()) throw new Error('bad request');
      const ad = new FakeAd(on);
      ads.push(ad);
      return ad;
    },
    onLoadError: (payload) => errors.push(payload),
  });
  const latest = () => ads[ads.length - 1];
  return { slot, ads, errors, latest };
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('loadRetryDelayMs', () => {
  it('backs off exponentially from 15 s and caps at 5 min', () => {
    expect([1, 2, 3, 4, 5].map(loadRetryDelayMs)).toEqual([
      15_000, 30_000, 60_000, 120_000, 240_000,
    ]);
    expect(loadRetryDelayMs(6)).toBe(300_000);
    expect(loadRetryDelayMs(40)).toBe(300_000);
  });
});

describe('AdSlot', () => {
  it('requests an ad and reports ready once it loads', () => {
    const { slot, ads, latest } = makeSlot();
    slot.load();
    expect(ads).toHaveLength(1);
    expect(latest().loads).toBe(1);
    expect(slot.ready).toBe(false);

    latest().on.loaded();
    expect(slot.ready).toBe(true);
    expect(slot.ad).toBe(latest());
  });

  it('makes one request at a time', () => {
    const { slot, ads } = makeSlot();
    slot.load();
    slot.load();
    slot.load();
    expect(ads).toHaveLength(1);
  });

  it('never replaces a ready ad', () => {
    const { slot, ads, latest } = makeSlot();
    slot.load();
    latest().on.loaded();

    slot.load();
    expect(ads).toHaveLength(1);
    expect(slot.ready).toBe(true);
  });

  it('retries a failed load with backoff instead of giving up for the session', () => {
    const { slot, ads, errors, latest } = makeSlot();
    slot.load();
    latest().on.failed('no fill');
    expect(errors).toEqual(['no fill']);
    expect(slot.ready).toBe(false);

    jest.advanceTimersByTime(14_999);
    expect(ads).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(ads).toHaveLength(2);

    // The second failure waits twice as long.
    latest().on.failed('no fill');
    jest.advanceTimersByTime(29_999);
    expect(ads).toHaveLength(2);
    jest.advanceTimersByTime(1);
    expect(ads).toHaveLength(3);

    latest().on.loaded();
    expect(slot.ready).toBe(true);
  });

  it('starts the backoff over after a successful load', () => {
    const { slot, ads, latest } = makeSlot();
    slot.load();
    latest().on.failed();
    jest.advanceTimersByTime(15_000);
    latest().on.failed();
    jest.advanceTimersByTime(30_000);
    latest().on.loaded();

    slot.spent(latest());
    slot.load();
    latest().on.failed();
    const before = ads.length;
    jest.advanceTimersByTime(15_000);
    expect(ads).toHaveLength(before + 1);
  });

  it('lets a load asked for by a tap go now, in place of a pending retry', () => {
    const { slot, ads, latest } = makeSlot();
    slot.load();
    latest().on.failed();

    slot.load();
    expect(ads).toHaveLength(2);
    // The retry it replaced does not fire on top of it.
    jest.advanceTimersByTime(15_000);
    expect(ads).toHaveLength(2);
  });

  it('ignores events from a superseded request', () => {
    const { slot, ads } = makeSlot();
    slot.load();
    const stale = ads[0];
    stale.on.failed();
    slot.load();
    const fresh = ads[1];

    // A late LOADED from the old request must not mark the new, empty ad
    // ready: show() would throw on it.
    stale.on.loaded();
    expect(slot.ready).toBe(false);

    // Nor may its late ERROR fail the request that replaced it.
    stale.on.failed();
    jest.advanceTimersByTime(300_000);
    expect(ads).toHaveLength(2);

    fresh.on.loaded();
    expect(slot.ready).toBe(true);
  });

  it('does not retry a show-time error, which the adapter settles itself', () => {
    // The ERROR listener wired at load time stays attached, so an error while
    // the ad is presenting reaches the slot too.
    const { slot, ads, errors, latest } = makeSlot();
    slot.load();
    latest().on.loaded();
    latest().on.failed('failed to present');

    jest.advanceTimersByTime(300_000);
    expect(ads).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('frees the slot for the next request once its ad is spent', () => {
    const { slot, ads, latest } = makeSlot();
    slot.load();
    const shown = latest();
    shown.on.loaded();

    slot.spent(shown);
    expect(slot.ready).toBe(false);
    slot.load();
    expect(ads).toHaveLength(2);

    latest().on.loaded();
    // A late report for the ad already shown leaves the new one alone.
    slot.spent(shown);
    expect(slot.ready).toBe(true);
  });

  it('requests nothing while consent forbids it, retries included', () => {
    let allowed = true;
    const { slot, ads, latest } = makeSlot({ allowed: () => allowed });
    slot.load();
    latest().on.failed();

    allowed = false;
    jest.advanceTimersByTime(300_000);
    expect(ads).toHaveLength(1);
    slot.load();
    expect(ads).toHaveLength(1);

    // A later grant gets an ad on the next ask.
    allowed = true;
    slot.load();
    expect(ads).toHaveLength(2);
  });

  it('drops a ready ad on discard, and requests a fresh one next', () => {
    // Consent narrowed: the ready ad was requested under the old options.
    const { slot, ads, latest } = makeSlot();
    slot.load();
    const stale = latest();
    stale.on.loaded();

    slot.discard();
    expect(slot.ready).toBe(false);
    expect(slot.ad).toBeNull();

    slot.load();
    expect(ads).toHaveLength(2);
    expect(latest()).not.toBe(stale);
  });

  it('ignores a load still in flight when it was discarded', () => {
    const { slot, ads, errors, latest } = makeSlot();
    slot.load();
    const stale = latest();
    slot.discard();

    // Its LOADED must not make the slot ready: it was asked for under the
    // consent just withdrawn.
    stale.on.loaded();
    expect(slot.ready).toBe(false);
    // Nor may its ERROR arm a retry.
    stale.on.failed('late');
    jest.advanceTimersByTime(300_000);
    expect(ads).toHaveLength(1);
    expect(errors).toEqual([]);

    slot.load();
    latest().on.loaded();
    expect(slot.ready).toBe(true);
  });

  it('cancels a pending retry on discard', () => {
    const { slot, ads, latest } = makeSlot();
    slot.load();
    latest().on.failed();
    slot.discard();
    jest.advanceTimersByTime(300_000);
    expect(ads).toHaveLength(1);
  });

  it('treats a request that throws as a failed load', () => {
    let throwing = true;
    const { slot, ads, errors } = makeSlot({ throwOnCreate: () => throwing });
    slot.load();
    expect(errors).toHaveLength(1);
    expect(slot.ready).toBe(false);

    throwing = false;
    jest.advanceTimersByTime(15_000);
    expect(ads).toHaveLength(1);
  });
});

describe('foregroundDeadline', () => {
  it('expires once the budget has passed with the app in the foreground', () => {
    const expire = jest.fn();
    foregroundDeadline(15_000, expire);

    jest.advanceTimersByTime(14_999);
    expect(expire).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(60_000);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it('does not count time in which timers did not run', () => {
    // What leaving the app mid-ad looks like: the clock moves on, no tick fires,
    // then one overdue tick fires on return. A wall-clock timer would expire
    // here and cut the view off.
    const expire = jest.fn();
    foregroundDeadline(15_000, expire);
    jest.advanceTimersByTime(5_000);

    jest.setSystemTime(Date.now() + 60 * 60_000);
    jest.advanceTimersByTime(5_000);
    expect(expire).not.toHaveBeenCalled();

    jest.advanceTimersByTime(5_000);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it('never fires once cancelled', () => {
    const expire = jest.fn();
    const cancel = foregroundDeadline(15_000, expire);
    jest.advanceTimersByTime(10_000);
    cancel();
    jest.advanceTimersByTime(60_000);
    expect(expire).not.toHaveBeenCalled();
  });
});
