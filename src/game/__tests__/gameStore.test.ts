/**
 * The game store's turn flow, with every native service mocked out.
 *
 * The rules themselves are tested against the pure engine elsewhere; these pin
 * the store's sequencing — the two beats of a turn, the game-over delay, and
 * which actions land a pending beat first — where its bugs have actually lived.
 */
import { ANIMATION, GAME_CONFIG, SAVE_VERSION } from '../../constants/config';
import { parseSession, safeJsonParse } from '../../services/storage/schema';
import { useGameStore } from '../../stores/useGameStore';
import type { Board, PowerUpInventory, SavedSession, TraySlot } from '../../types';
import { createEmptyBoard } from '../engine/board';
import * as pieceGenerator from '../generators/pieceGenerator';
import { boardToAscii, makeBoard, makePiece } from './helpers';

const mockPlaySfx = jest.fn();
const mockPlayComboSfx = jest.fn();
const mockSaveSession = jest.fn();
const mockClearSession = jest.fn();
const mockCommitRun = jest.fn(() => ({
  coinsEarned: 0,
  isHighScore: false,
  previousHighScore: 0,
  leveledUp: false,
  newLevel: 1,
  achievements: [],
}));

jest.mock('../../services/analytics', () => ({ track: jest.fn() }));
jest.mock('../../services/audio', () => ({
  playSfx: (...args: unknown[]) => mockPlaySfx(...args),
  playComboSfx: (...args: unknown[]) => mockPlayComboSfx(...args),
  playClearSfx: jest.fn(),
  setMusicTension: jest.fn(),
}));
jest.mock('../../services/haptics', () => ({
  haptics: {
    light: jest.fn(),
    medium: jest.fn(),
    heavy: jest.fn(),
    selection: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    combo: jest.fn(),
  },
}));
jest.mock('../../services/storage/session', () => ({
  saveSession: (...args: unknown[]) => mockSaveSession(...args),
  clearSession: (...args: unknown[]) => mockClearSession(...args),
}));
jest.mock('../../stores/useMonetizationStore', () => ({
  useMonetizationStore: {
    getState: () => ({ beginRun: jest.fn(), registerGameCompleted: jest.fn() }),
  },
}));
jest.mock('../../stores/usePlayerStore', () => ({
  usePlayerStore: {
    getState: () => ({ commitRun: mockCommitRun, spendCoins: () => true }),
  },
}));

const NONE: PowerUpInventory = { bomb: 0, lightning: 0, shuffle: 0 };

/** 8x8 with every other cell filled: no line, no 2x2 hole, so a 3x3 fits nowhere. */
function checkerboard(): Board {
  const rows: string[] = [];
  for (let r = 0; r < GAME_CONFIG.rows; r += 1) {
    let row = '';
    for (let c = 0; c < GAME_CONFIG.columns; c += 1) row += (r + c) % 2 === 0 ? '#' : '.';
    rows.push(row);
  }
  return makeBoard(rows);
}

/** An 8x8 board starting with `top`, the rest empty. */
function rowBoard(...top: string[]): Board {
  const empty = '.'.repeat(GAME_CONFIG.columns);
  return makeBoard([...top, ...new Array<string>(GAME_CONFIG.rows - top.length).fill(empty)]);
}

const dot = () => makePiece(['#']);
const o3 = () => makePiece(['###', '###', '###']);

function setUp(state: {
  mode?: 'classic' | 'pulse';
  board: Board;
  tray: TraySlot[];
  powerUps?: PowerUpInventory;
  combo?: number;
}) {
  useGameStore.getState().startNewGame(state.mode ?? 'pulse');
  useGameStore.setState({
    board: state.board,
    tray: state.tray,
    powerUps: state.powerUps ?? NONE,
    combo: state.combo ?? 0,
  });
  jest.clearAllMocks();
}

const store = () => useGameStore.getState();
const powerPlays = () => mockPlaySfx.mock.calls.filter(([name]) => name === 'power').length;
const lastSaved = () =>
  mockSaveSession.mock.calls[mockSaveSession.mock.calls.length - 1]?.[0] as SavedSession;

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  store().clearGame();
  jest.useRealTimers();
});

describe('game over with power-ups held', () => {
  it('keeps the run open while a held Bomb could still open room', () => {
    const tray = [dot(), o3(), null];
    setUp({ board: checkerboard(), tray, powerUps: { ...NONE, bomb: 1 } });

    expect(store().placePieceAt(tray[0]!.id, 7, 6)).toBe(true);
    jest.advanceTimersByTime(1000);
    expect(store().status).toBe('playing');

    store().armPowerUp('bomb');
    expect(store().applyArmedPowerUp({ row: 2, col: 2 })).toBe(true);
    jest.advanceTimersByTime(ANIMATION.clearTotalMs);
    expect(store().status).toBe('playing');
    expect(store().placePieceAt(tray[1]!.id, 1, 1)).toBe(true);
  });

  it('ends the run once the last power-up is spent without opening room', () => {
    const tray = [dot(), o3(), null];
    setUp({ board: checkerboard(), tray, powerUps: { ...NONE, bomb: 1 } });
    store().placePieceAt(tray[0]!.id, 7, 6);

    store().armPowerUp('bomb');
    // A corner blast opens only a 2x2.
    expect(store().applyArmedPowerUp({ row: 0, col: 0 })).toBe(true);
    jest.advanceTimersByTime(ANIMATION.clearTotalMs);
    expect(store().status).toBe('clearing');
    jest.advanceTimersByTime(ANIMATION.gameOverDelayMs);
    expect(store().status).toBe('gameover');
  });

  // The burst that ends the run can be in flight with the shop already open.
  it('keeps the run going when a power-up is bought during the game-over delay', () => {
    const tray = [dot(), o3(), null];
    setUp({ board: checkerboard(), tray, powerUps: { ...NONE, bomb: 1 } });
    store().placePieceAt(tray[0]!.id, 7, 6);
    store().armPowerUp('bomb');
    store().applyArmedPowerUp({ row: 0, col: 0 });
    jest.advanceTimersByTime(ANIMATION.clearTotalMs);
    expect(store().status).toBe('clearing');

    expect(store().buyPowerUp('bomb', 1)).toBe(true);
    jest.advanceTimersByTime(ANIMATION.gameOverDelayMs);
    expect(store().status).toBe('playing');
    expect(store().powerUps.bomb).toBe(1);
    expect(mockCommitRun).not.toHaveBeenCalled();
    expect(lastSaved().powerUps.bomb).toBe(1);
  });

  it("lands a burst's Pulse award before a dead Refresh can end the run", () => {
    const board = checkerboard();
    board[7][7] = { colorId: 'aqua', power: 'pulse' };
    setUp({ board, tray: [o3(), null, null], powerUps: { ...NONE, bomb: 1, shuffle: 1 } });
    store().armPowerUp('bomb');
    // Hits the Pulse tile, which fills the meter; the award pays on the second beat.
    expect(store().applyArmedPowerUp({ row: 7, col: 7 })).toBe(true);

    const spy = jest.spyOn(pieceGenerator, 'generatePieces').mockImplementation(() => [o3()]);
    try {
      // Nothing held once this is spent — until the award lands.
      expect(store().shuffleHand()).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(store().status).toBe('clearing');

    jest.advanceTimersByTime(ANIMATION.clearTotalMs + ANIMATION.gameOverDelayMs);
    expect(store().status).toBe('playing');
    expect(Object.values(store().powerUps).reduce((a, b) => a + b, 0)).toBe(1);
    expect(mockCommitRun).not.toHaveBeenCalled();
  });

  it('ends a dead Classic run as before', () => {
    const tray = [dot(), o3(), null];
    setUp({ mode: 'classic', board: checkerboard(), tray });
    store().placePieceAt(tray[0]!.id, 7, 6);
    expect(store().status).toBe('clearing');
    jest.advanceTimersByTime(ANIMATION.gameOverDelayMs);
    expect(store().status).toBe('gameover');
  });
});

describe('Refresh', () => {
  it('keeps a live hand, and the charge, when every re-roll is dead', () => {
    const tray = [dot(), null, null];
    setUp({ board: checkerboard(), tray, powerUps: { ...NONE, shuffle: 1 } });
    const spy = jest.spyOn(pieceGenerator, 'generatePieces').mockImplementation(() => [o3()]);
    try {
      expect(store().shuffleHand()).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(store().status).toBe('playing');
    expect(store().tray[0]?.id).toBe(tray[0]!.id);
    expect(store().powerUps.shuffle).toBe(1);
  });

  it('ends a dead hand once nothing is left to rescue it', () => {
    setUp({ board: checkerboard(), tray: [o3(), null, null], powerUps: { ...NONE, shuffle: 1 } });
    const spy = jest.spyOn(pieceGenerator, 'generatePieces').mockImplementation(() => [o3()]);
    try {
      expect(store().shuffleHand()).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(store().powerUps.shuffle).toBe(0);
    jest.advanceTimersByTime(ANIMATION.gameOverDelayMs);
    expect(store().status).toBe('gameover');
  });

  it('lands a pending line clear instead of refusing', () => {
    const tray = [dot(), dot(), null];
    setUp({ board: rowBoard('#######.'), tray, powerUps: { ...NONE, shuffle: 2 } });
    store().placePieceAt(tray[0]!.id, 0, 7);
    expect(store().status).toBe('clearing');

    expect(store().shuffleHand()).toBe(true);
    expect(store().powerUps.shuffle).toBe(1);
    expect(store().clearingCells).toEqual([]);
  });

  it('does not re-roll a hand the player has not seen yet', () => {
    const tray = [dot(), null, null];
    setUp({ board: rowBoard('#######.'), tray, powerUps: { ...NONE, shuffle: 2 } });
    store().placePieceAt(tray[0]!.id, 0, 7);

    expect(store().shuffleHand()).toBe(false);
    expect(store().powerUps.shuffle).toBe(2);
  });
});

describe('toolbar Bomb and Bolt', () => {
  it('stays armed and uncharged on a miss', () => {
    setUp({ board: createEmptyBoard(), tray: [dot(), null, null], powerUps: { ...NONE, bomb: 1 } });
    store().armPowerUp('bomb');
    expect(store().applyArmedPowerUp({ row: 4, col: 4 })).toBe(false);
    expect(store().armedPowerUp).toBe('bomb');
    expect(store().powerUps.bomb).toBe(1);
  });

  it('lands a pending line clear first, and aims at the settled board', () => {
    const tray = [dot(), dot(), null];
    setUp({ board: rowBoard('#######.', '#.......'), tray, powerUps: { ...NONE, bomb: 1 } });
    store().placePieceAt(tray[0]!.id, 0, 7);
    store().armPowerUp('bomb');

    // Row 0 is still drawn mid-burst; only (1,0) survives the clear.
    expect(store().applyArmedPowerUp({ row: 1, col: 1 })).toBe(true);
    expect(store().board[1][0]).toBeNull();
    expect(store().powerUps.bomb).toBe(0);
  });

  it('fires the power tiles it hits, as a line clear would', () => {
    setUp({
      board: rowBoard('FP##....'),
      tray: [dot(), null, null],
      powerUps: { ...NONE, bomb: 1 },
    });
    const before = store();
    store().armPowerUp('bomb');
    expect(store().applyArmedPowerUp({ row: 0, col: 1 })).toBe(true);

    const after = store();
    expect(after.freezeCharges).toBe(before.freezeCharges + 1);
    expect(after.usedPowerBlock).toBe(true);
    expect(after.lastClear?.triggers.map((t) => t.type)).toEqual(['freeze', 'pulse']);
    expect(after.lastClear?.points).toBe(after.score - before.score);
    expect(after.lastClear?.points).toBeGreaterThan(0);

    // The Pulse tile filled the meter, which pays out on the second beat.
    jest.advanceTimersByTime(ANIMATION.clearTotalMs);
    const held = Object.values(store().powerUps).reduce((a, b) => a + b, 0);
    expect(held).toBe(1);
    expect(store().lastAward).not.toBeNull();
  });
});

describe('placing a piece', () => {
  it('publishes the post-clear grid for the drag check while the clear still draws', () => {
    const tray = [dot(), dot(), null];
    setUp({ board: rowBoard('#######.'), tray });
    store().placePieceAt(tray[0]!.id, 0, 7);

    expect(boardToAscii(store().board)[0]).toBe('########');
    expect(store().occupancyGrid.slice(0, GAME_CONFIG.columns)).toEqual(new Array(8).fill(0));
    // And the engine agrees: a drop on the bursting row is accepted.
    expect(store().placePieceAt(tray[1]!.id, 0, 0)).toBe(true);
  });

  it('plays its feedback after the landing frame, in a later task', () => {
    const tray = [dot(), null, null];
    setUp({ board: createEmptyBoard(), tray });
    store().placePieceAt(tray[0]!.id, 4, 4);
    expect(mockPlaySfx).not.toHaveBeenCalled();
    jest.advanceTimersByTime(0);
    expect(mockPlaySfx).toHaveBeenCalledWith('place');
  });

  it("plays 'power' once for several triggers", () => {
    const tray = [dot(), dot(), null];
    setUp({ board: rowBoard('#F#R###.'), tray });
    store().placePieceAt(tray[0]!.id, 0, 7);
    jest.advanceTimersByTime(0);
    expect(powerPlays()).toBe(1);
  });

  it("leaves 'power' to the combo layer from combo 5", () => {
    const tray = [dot(), dot(), null];
    setUp({ board: rowBoard('#F#R###.'), tray, combo: 4 });
    store().placePieceAt(tray[0]!.id, 0, 7);
    jest.advanceTimersByTime(0);
    expect(mockPlayComboSfx).toHaveBeenCalledWith(5);
    expect(powerPlays()).toBe(0);
  });

  it('keeps a power tile a Prism covers, from the very first frame', () => {
    // The row completes, so the landing frame stays up while the clear plays.
    const tray = [makePiece(['#R']), dot(), null];
    setUp({ board: rowBoard('##.B####'), tray });
    store().placePieceAt(tray[0]!.id, 0, 2);
    expect(store().status).toBe('clearing');
    expect(boardToAscii(store().board)[0]).toBe('###B####');
  });
});

describe('settleNow', () => {
  it('ends a run waiting out its game-over delay, once', () => {
    const tray = [dot(), o3(), null];
    setUp({ mode: 'classic', board: checkerboard(), tray });
    store().placePieceAt(tray[0]!.id, 7, 6);
    expect(store().status).toBe('clearing');

    store().settleNow();
    expect(store().status).toBe('gameover');
    expect(mockClearSession).toHaveBeenCalledWith('classic');
    jest.advanceTimersByTime(1000);
    expect(mockCommitRun).toHaveBeenCalledTimes(1);
  });

  it('lands a clear mid-burst and saves the settled board', () => {
    const tray = [dot(), dot(), null];
    setUp({ board: rowBoard('#######.'), tray });
    store().placePieceAt(tray[0]!.id, 0, 7);

    store().settleNow();
    expect(store().status).toBe('playing');
    expect(store().clearingCells).toEqual([]);
    expect(boardToAscii(lastSaved().board)[0]).toBe('........');
  });

  it('cannot let an old game-over timer end the next run', () => {
    const tray = [dot(), o3(), null];
    setUp({ mode: 'classic', board: checkerboard(), tray });
    store().placePieceAt(tray[0]!.id, 7, 6);
    store().startNewGame('pulse');
    useGameStore.setState({ status: 'clearing' });
    jest.advanceTimersByTime(1000);
    expect(store().status).toBe('clearing');
    expect(mockCommitRun).not.toHaveBeenCalled();
  });
});

describe('resume', () => {
  it('keeps the run flags and the power-tile cooldown through a save', () => {
    setUp({ board: createEmptyBoard(), tray: [dot(), null, null] });
    useGameStore.setState({ hadPerfectClear: true, usedPowerBlock: true, handsSincePower: 0 });
    store().persist();
    const restored = parseSession(
      safeJsonParse(JSON.stringify(lastSaved())),
      GAME_CONFIG.rows,
      GAME_CONFIG.columns,
    );
    expect(restored?.version).toBe(SAVE_VERSION);

    store().startNewGame('pulse');
    store().resumeFrom(restored!);
    expect(store().hadPerfectClear).toBe(true);
    expect(store().usedPowerBlock).toBe(true);
    expect(store().handsSincePower).toBe(0);
  });
});

describe('landPendingClear', () => {
  it('lands a plain line clear so the run is live again at once', () => {
    const tray = [dot(), dot(), null];
    setUp({ board: rowBoard('#######.'), tray });
    store().placePieceAt(tray[0]!.id, 0, 7);
    expect(store().status).toBe('clearing');

    store().landPendingClear();
    expect(store().status).toBe('playing');
    expect(store().clearingCells).toEqual([]);
  });

  it('leaves a pending game over to its own delay', () => {
    const tray = [dot(), o3(), null];
    setUp({ mode: 'classic', board: checkerboard(), tray });
    store().placePieceAt(tray[0]!.id, 7, 6);
    expect(store().status).toBe('clearing');

    store().landPendingClear();
    expect(store().status).toBe('clearing');
    expect(mockCommitRun).not.toHaveBeenCalled();
    jest.advanceTimersByTime(ANIMATION.gameOverDelayMs);
    expect(store().status).toBe('gameover');
  });
});

describe('Pulse awards', () => {
  it("survive the next drop's settle in the same task, and sound after the frame", () => {
    setUp({
      board: rowBoard('.P......'),
      tray: [dot(), dot(), null],
      powerUps: { ...NONE, bomb: 1 },
    });
    store().armPowerUp('bomb');
    expect(store().applyArmedPowerUp({ row: 0, col: 1 })).toBe(true);
    // The blast sounds in its own task, after the burst's frame.
    expect(mockPlaySfx.mock.calls.some(([name]) => name === 'bomb')).toBe(false);

    // A drop that clears nothing lands the burst (which pays the award) and then
    // settles itself straight away.
    expect(store().placePieceAt(store().tray[0]!.id, 7, 7)).toBe(true);
    expect(store().lastAward).not.toBeNull();
    expect(powerPlays()).toBe(0);

    jest.advanceTimersByTime(0);
    expect(powerPlays()).toBeGreaterThan(0);
  });
});

describe('reviveRun', () => {
  it('does nothing to a run that is not over', () => {
    const tray = [dot(), null, null];
    setUp({ board: rowBoard('###.....'), tray });
    const before = store().board;
    store().reviveRun();
    expect(store().board).toBe(before);
    expect(store().revivesUsed).toBe(0);
  });
});
