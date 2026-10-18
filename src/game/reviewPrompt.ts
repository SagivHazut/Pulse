/**
 * When to show the store's "rate this app" prompt.
 *
 * Only right after a new personal best — the happiest moment the game has, and
 * a finished interaction, as both stores ask — and never early, often or
 * forever. Apple caps the system prompt at three a year anyway and Google
 * throttles its own; staying well under both means the request we do make is
 * the one that actually shows. Pure, so the rule is pinned by tests.
 */

export const REVIEW_PROMPT = {
  /** Completed games before the first ask: the first runs always set a "best". */
  minGames: 3,
  /** Days between asks. */
  cooldownDays: 120,
  /** Asks, ever. */
  maxAsks: 3,
} as const;

export type ReviewPromptState = {
  /** Epoch ms of the last ask, or null if never asked. */
  lastAskedAt: number | null;
  timesAsked: number;
};

export const NEVER_ASKED: ReviewPromptState = { lastAskedAt: null, timesAsked: 0 };

const DAY_MS = 24 * 60 * 60 * 1000;

export function shouldAskForReview(
  state: ReviewPromptState,
  run: { isHighScore: boolean; score: number; totalGames: number },
  now: number,
): boolean {
  if (!run.isHighScore || run.score <= 0) return false;
  if (run.totalGames < REVIEW_PROMPT.minGames) return false;
  if (state.timesAsked >= REVIEW_PROMPT.maxAsks) return false;
  if (state.lastAskedAt === null) return true;
  return now - state.lastAskedAt >= REVIEW_PROMPT.cooldownDays * DAY_MS;
}

/** Reads a stored state defensively: anything malformed counts as never asked. */
export function parseReviewPromptState(raw: unknown): ReviewPromptState {
  if (!raw || typeof raw !== 'object') return NEVER_ASKED;
  const r = raw as Record<string, unknown>;
  const last = typeof r.lastAskedAt === 'number' && Number.isFinite(r.lastAskedAt) ? r.lastAskedAt : null;
  const times =
    typeof r.timesAsked === 'number' && Number.isFinite(r.timesAsked) && r.timesAsked >= 0
      ? Math.floor(r.timesAsked)
      : 0;
  return { lastAskedAt: last, timesAsked: times };
}
