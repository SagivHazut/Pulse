/** The real player store: every path here moves coins. */
import { dayKey } from '../../game/dailyReward';
import { usePlayerStore } from '../usePlayerStore';

const mockPatch = jest.fn();

jest.mock('../../services/analytics', () => ({ track: jest.fn() }));
jest.mock('../../services/storage/playerData', () => ({
  getPlayerData: jest.fn(),
  patchPlayerData: (...args: unknown[]) => mockPatch(...args),
}));

const initial = usePlayerStore.getState();

beforeEach(() => {
  usePlayerStore.setState(initial, true);
  mockPatch.mockClear();
});

test('spendCoins refuses an overdraft and saves nothing', () => {
  usePlayerStore.setState({ totalCoins: 50 });

  expect(usePlayerStore.getState().spendCoins(51)).toBe(false);
  expect(usePlayerStore.getState().totalCoins).toBe(50);
  expect(mockPatch).not.toHaveBeenCalled();

  expect(usePlayerStore.getState().spendCoins(50)).toBe(true);
  expect(mockPatch).toHaveBeenCalledWith({ totalCoins: 0 });
});

test('claimDaily pays once a day, and the multiplier doubles it', () => {
  const single = usePlayerStore.getState().claimDaily(1);
  expect(single).toBeGreaterThan(0);
  expect(usePlayerStore.getState().totalCoins).toBe(single);
  expect(mockPatch).toHaveBeenCalledWith({
    lastDailyReward: dayKey(new Date()),
    currentStreak: 1,
    totalCoins: single,
  });

  // The rewarded "double" landing after a plain claim must pay nothing.
  expect(usePlayerStore.getState().claimDaily(2)).toBe(0);
  expect(usePlayerStore.getState().totalCoins).toBe(single);

  usePlayerStore.setState(initial, true);
  expect(usePlayerStore.getState().claimDaily(2)).toBe(single * 2);
});

test('purchaseTheme refuses a locked, unaffordable or owned theme', () => {
  const buy = () => usePlayerStore.getState().purchaseTheme('ocean');

  usePlayerStore.setState({ totalCoins: 10_000, level: 2 });
  expect(buy()).toBe(false);

  usePlayerStore.setState({ totalCoins: 399, level: 3 });
  expect(buy()).toBe(false);
  expect(mockPatch).not.toHaveBeenCalled();

  usePlayerStore.setState({ totalCoins: 400 });
  expect(buy()).toBe(true);
  expect(usePlayerStore.getState()).toMatchObject({ totalCoins: 0, selectedTheme: 'ocean' });

  usePlayerStore.setState({ totalCoins: 400 });
  expect(buy()).toBe(false);
  expect(usePlayerStore.getState().totalCoins).toBe(400);
});

test('commitRun banks a revived run only once', () => {
  const run = {
    mode: 'pulse' as const,
    score: 500,
    bestCombo: 2,
    hadPerfectClear: false,
    usedPowerBlock: false,
    clearedAnyLine: true,
    linesDelta: 4,
    xpDelta: 50,
    coinsEarned: 20,
    countGame: true,
  };
  const first = usePlayerStore.getState().commitRun(run);
  expect(first.isHighScore).toBe(true);
  const after = usePlayerStore.getState();
  expect(after.highScores).toEqual({ classic: 0, pulse: 500 });
  expect(after.totalCoins).toBe(first.coinsEarned);

  // The same run ending again after a revive, with nothing new to bank.
  const again = usePlayerStore
    .getState()
    .commitRun({ ...run, linesDelta: 0, xpDelta: 0, coinsEarned: 0, countGame: false });
  expect(again.coinsEarned).toBe(0);
  expect(usePlayerStore.getState()).toMatchObject({
    totalCoins: after.totalCoins,
    totalGames: 1,
    totalLinesCleared: 4,
    xp: after.xp,
  });
});
