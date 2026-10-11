/**
 * The load side of one full-screen ad format: rewarded or interstitial.
 *
 * Kept free of React Native imports so it can be unit-tested on plain Node,
 * like consentRules.ts and adUnits.ts. The adapter supplies the SDK calls.
 *
 * Three rules, each from a real failure:
 *
 *  - **A failed load is retried, with backoff.** It used to only clear a flag.
 *    One no-fill, or a launch with no network, left every rewarded placement
 *    answering "Ad unavailable. Try again shortly." until the app was killed,
 *    and trying again never helped: nothing ever requested another ad.
 *  - **One request at a time.** A scheduled retry and a load started by a tap
 *    can overlap. The superseded request's LOADED must not mark the newer,
 *    still-loading ad as ready, or `show()` throws on an ad with nothing in it.
 *  - **A ready ad is never replaced.** Requesting over it throws away a filled
 *    ad and leaves the format not ready at exactly the moment the player taps.
 */

/** What the adapter wires the SDK's LOADED and ERROR events to. */
export type AdLoadHandlers = {
  loaded(): void;
  failed(payload?: unknown): void;
};

export type LoadableAd = { load(): void };

/** Backoff for consecutive failed loads: 15 s, 30 s, 1 min, ... capped at 5 min. */
export function loadRetryDelayMs(failures: number): number {
  return Math.min(300_000, 15_000 * 2 ** Math.max(0, failures - 1));
}

export class AdSlot<A extends LoadableAd> {
  private current: A | null = null;
  private loaded = false;
  private loading = false;
  private failures = 0;
  /** Bumped per request, so events from a superseded one are recognisable. */
  private request = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: {
      /** Build a fresh ad and wire its LOADED and ERROR events to `on`. Must not call `load()`. */
      create(on: AdLoadHandlers): A;
      /**
       * Whether a request may go out at all right now (UMP consent). Re-read on
       * every attempt, retries included, so a refusal stops the retry loop.
       */
      allowed(): boolean;
      onLoadError?(payload: unknown): void;
    },
  ) {}

  /** The most recently requested ad, loaded or not. */
  get ad(): A | null {
    return this.current;
  }

  get ready(): boolean {
    return this.loaded && this.current !== null;
  }

  /** Request an ad, unless one is ready, one is on its way, or consent forbids it. */
  load(): void {
    if (this.loading || this.ready || !this.options.allowed()) return;
    this.cancelRetry();

    const id = ++this.request;
    const isCurrent = () => id === this.request && this.loading;
    this.loading = true;
    this.loaded = false;

    const fail = (payload?: unknown) => {
      if (!isCurrent()) return;
      this.loading = false;
      this.options.onLoadError?.(payload);
      this.scheduleRetry();
    };

    try {
      const ad = this.options.create({
        loaded: () => {
          if (!isCurrent()) return;
          this.loading = false;
          this.loaded = true;
          this.failures = 0;
        },
        // `isCurrent` also requires a load in flight. The adapter's ERROR
        // listener stays attached after LOADED, so a *show-time* error on this
        // same ad lands here too; that one is settled by the adapter, which
        // requests the next ad itself, and must not also arm a retry.
        failed: fail,
      });
      this.current = ad;
      ad.load();
    } catch (error) {
      fail(error);
    }
  }

  /**
   * The ad was presented, or failed to present: either way it is spent. Only
   * the ad this slot still holds is marked; a newer request is left alone.
   */
  spent(ad: A): void {
    if (this.current === ad) this.loaded = false;
  }

  /**
   * Drop the ad this slot holds, loaded or still loading, so the next `load()`
   * builds a fresh request. For when consent narrows: request options are
   * fixed when an ad is created, so an ad asked for as personalised stays
   * personalised, and "a ready ad is never replaced" would otherwise show it
   * after the player withdrew. Never call it for an ad on screen; the adapter
   * keeps its own reference to that one, and `spent` then leaves the slot alone.
   */
  discard(): void {
    this.cancelRetry();
    // A LOADED or ERROR still to come from the dropped request fails isCurrent().
    this.request += 1;
    this.loading = false;
    this.loaded = false;
    this.current = null;
  }

  private scheduleRetry(): void {
    this.failures += 1;
    this.cancelRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.load();
    }, loadRetryDelayMs(this.failures));
  }

  private cancelRetry(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}
