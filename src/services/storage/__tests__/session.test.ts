/** Saved-run slots, and the one-time move of the old single slot. */
import { GAME_CONFIG, SAVE_VERSION, STORAGE_KEYS } from '../../../constants/config';
import { makePiece } from '../../../game/__tests__/helpers';
import { createEmptyBoard } from '../../../game/engine/board';
import type { SavedSession } from '../../../types';
import { clearSession, loadSession, saveSession } from '../session';

const mockStore = new Map<string, unknown>();

jest.mock('../index', () => ({
  registerPersistedKey: jest.fn(),
  getJson: (key: string) => mockStore.get(key),
  setJson: (key: string, value: unknown) => void mockStore.set(key, value),
  removeItem: (key: string) => void mockStore.delete(key),
}));

function session(mode: SavedSession['mode'], score: number): SavedSession {
  return {
    version: SAVE_VERSION,
    mode,
    board: createEmptyBoard(GAME_CONFIG.rows, GAME_CONFIG.columns),
    // A hand with no piece left is not resumed, so it needs one.
    tray: [makePiece(['##']), null, null],
    score,
    combo: 0,
    bestComboThisRun: 0,
    turnsSinceClear: 0,
    freezeCharges: 0,
    pulseMeter: 0,
    linesClearedThisRun: 0,
    revivesUsed: 0,
    powerUps: { bomb: 0, lightning: 0, shuffle: 0 },
    round: 1,
    savedAt: 1,
  };
}

beforeEach(() => mockStore.clear());

test('each mode keeps its own run', () => {
  saveSession(session('classic', 10));
  saveSession(session('pulse', 20));

  expect(loadSession('classic')?.score).toBe(10);
  clearSession('classic');
  expect(loadSession('classic')).toBeNull();
  expect(loadSession('pulse')?.score).toBe(20);
});

test('an old single-slot save moves to its own mode, whichever mode asks first', () => {
  mockStore.set(STORAGE_KEYS.session, session('pulse', 77));

  // Classic asks first. It must not take the Pulse run, and must not lose it.
  expect(loadSession('classic')).toBeNull();
  expect(mockStore.has(STORAGE_KEYS.session)).toBe(false);
  expect(loadSession('pulse')?.score).toBe(77);
});

test('a corrupt slot is dropped and reads as no run', () => {
  mockStore.set('pb.session.pulse.v1', { score: 'not a session' });

  expect(loadSession('pulse')).toBeNull();
  expect(mockStore.has('pb.session.pulse.v1')).toBe(false);
});
