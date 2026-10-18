import * as StoreReview from 'expo-store-review';

import { parseReviewPromptState, shouldAskForReview } from '../../game/reviewPrompt';
import { getJson, registerPersistedKey, setJson } from '../storage';

/**
 * The system "rate this app" prompt (SKStoreReviewController on iOS, the Play
 * In-App Review flow on Android).
 *
 * The rule for *when* lives in `game/reviewPrompt.ts`. This file only persists
 * what was asked and talks to the native module — and never lets a failure
 * reach the game: the prompt is a nicety, and the stores may legally decline
 * to show it at all (TestFlight, quotas), so a "no" here is normal.
 */

const KEY = 'pb.reviewPrompt.v1';
registerPersistedKey(KEY);

export async function maybeAskForReview(run: {
  isHighScore: boolean;
  score: number;
  totalGames: number;
}): Promise<void> {
  try {
    const state = parseReviewPromptState(getJson<unknown>(KEY));
    const now = Date.now();
    if (!shouldAskForReview(state, run, now)) return;
    if (!(await StoreReview.isAvailableAsync())) return;
    // Counted before the call: the stores never say whether the prompt showed,
    // and a crash mid-request must not turn into asking again next game.
    setJson(KEY, { lastAskedAt: now, timesAsked: state.timesAsked + 1 });
    await StoreReview.requestReview();
  } catch {
    // Declined, unavailable or failed: nothing to tell the player.
  }
}
