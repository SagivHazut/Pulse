import {
  NEVER_ASKED,
  REVIEW_PROMPT,
  parseReviewPromptState,
  shouldAskForReview,
} from '../reviewPrompt';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 18);
const best = { isHighScore: true, score: 1200, totalGames: 5 };

describe('shouldAskForReview', () => {
  it('asks after a new best once the player has a few games behind them', () => {
    expect(shouldAskForReview(NEVER_ASKED, best, NOW)).toBe(true);
  });

  it('never asks after an ordinary run', () => {
    expect(shouldAskForReview(NEVER_ASKED, { ...best, isHighScore: false }, NOW)).toBe(false);
    expect(shouldAskForReview(NEVER_ASKED, { ...best, score: 0 }, NOW)).toBe(false);
  });

  it('waits out the first games, which always set a best', () => {
    for (let games = 0; games < REVIEW_PROMPT.minGames; games += 1) {
      expect(shouldAskForReview(NEVER_ASKED, { ...best, totalGames: games }, NOW)).toBe(false);
    }
  });

  it('keeps months between asks and stops for good after a few', () => {
    const asked = { lastAskedAt: NOW - 10 * DAY, timesAsked: 1 };
    expect(shouldAskForReview(asked, best, NOW)).toBe(false);
    expect(shouldAskForReview(asked, best, NOW + REVIEW_PROMPT.cooldownDays * DAY)).toBe(true);
    const done = { lastAskedAt: NOW - 400 * DAY, timesAsked: REVIEW_PROMPT.maxAsks };
    expect(shouldAskForReview(done, best, NOW)).toBe(false);
  });
});

describe('parseReviewPromptState', () => {
  it('treats anything malformed as never asked', () => {
    expect(parseReviewPromptState(undefined)).toEqual(NEVER_ASKED);
    expect(parseReviewPromptState('x')).toEqual(NEVER_ASKED);
    expect(parseReviewPromptState({ lastAskedAt: 'soon', timesAsked: -2 })).toEqual(NEVER_ASKED);
  });

  it('reads a stored state back', () => {
    expect(parseReviewPromptState({ lastAskedAt: 5, timesAsked: 2 })).toEqual({
      lastAskedAt: 5,
      timesAsked: 2,
    });
  });
});
