import { createEmptyBoard } from '../engine/board';
import {
  applyPowerUp,
  canStillAct,
  consumePowerUp,
  emptyInventory,
  grantPowerUp,
} from '../powerups/powerups';
import { boardToAscii, makeBoard } from './helpers';

describe('applyPowerUp', () => {
  it('bomb clears the 3x3 around the target', () => {
    const board = makeBoard(['####', '####', '####', '####']);
    const result = applyPowerUp(board, 'bomb', { row: 1, col: 1 });
    expect(boardToAscii(result.board)).toEqual(['...#', '...#', '...#', '####']);
    expect(result.clearedCells).toHaveLength(9);
  });

  it('bomb clips correctly at the board edge', () => {
    const board = makeBoard(['####', '####', '####', '####']);
    const result = applyPowerUp(board, 'bomb', { row: 0, col: 0 });
    expect(result.clearedCells).toHaveLength(4);
  });

  it('lightning clears the whole row and column', () => {
    const board = makeBoard(['####', '####', '####', '####']);
    const result = applyPowerUp(board, 'lightning', { row: 2, col: 1 });
    expect(boardToAscii(result.board)).toEqual(['#.##', '#.##', '....', '#.##']);
    expect(result.clearedCells).toHaveLength(7);
  });

  it('ignores already-empty cells', () => {
    const board = makeBoard(['....', '....', '....', '....']);
    const result = applyPowerUp(board, 'bomb', { row: 1, col: 1 });
    expect(result.clearedCells).toHaveLength(0);
  });

  it('does not mutate the input board', () => {
    const board = makeBoard(['####', '####', '####', '####']);
    applyPowerUp(board, 'lightning', { row: 0, col: 0 });
    expect(boardToAscii(board)).toEqual(['####', '####', '####', '####']);
  });

  // The toolbar used to null its area directly, so a power tile it hit vanished
  // unfired — no freeze charge, no Pulse fill, no chained blast, no bonus.
  it('fires power tiles caught in the blast, cascading like a line clear', () => {
    const board = makeBoard(['F#L#', '####', '####', '####']);
    const result = applyPowerUp(board, 'bomb', { row: 0, col: 1 });
    expect(result.triggers.map((t) => t.type)).toEqual(['freeze', 'lightning']);
    // The 3x3 (clipped to 6 cells), plus the rest of the bolt's row and column.
    expect(result.clearedCells).toHaveLength(9);
    expect(boardToAscii(result.board)).toEqual(['....', '...#', '##.#', '##.#']);
  });

  it('reports no triggers when the blast holds no power tiles', () => {
    const board = makeBoard(['####', '####', '####', '####']);
    expect(applyPowerUp(board, 'lightning', { row: 1, col: 1 }).triggers).toEqual([]);
  });
});

describe('canStillAct', () => {
  const board = makeBoard(['#...', '....', '....', '....']);

  it('is false with nothing held', () => {
    expect(canStillAct(emptyInventory(), board)).toBe(false);
  });

  it('counts a held Refresh on any board', () => {
    expect(canStillAct({ bomb: 0, lightning: 0, shuffle: 1 }, createEmptyBoard(4, 4))).toBe(true);
  });

  it('counts a Bomb or Bolt only when there is something to hit', () => {
    expect(canStillAct({ bomb: 1, lightning: 0, shuffle: 0 }, board)).toBe(true);
    expect(canStillAct({ bomb: 0, lightning: 1, shuffle: 0 }, board)).toBe(true);
    expect(canStillAct({ bomb: 1, lightning: 1, shuffle: 0 }, createEmptyBoard(4, 4))).toBe(false);
  });
});

describe('inventory', () => {
  it('grants and consumes', () => {
    const inv = grantPowerUp(emptyInventory(), 'bomb', 2);
    expect(inv.bomb).toBe(2);
    const after = consumePowerUp(inv, 'bomb');
    expect(after?.bomb).toBe(1);
  });

  it('refuses to consume what the player does not have', () => {
    expect(consumePowerUp(emptyInventory(), 'lightning')).toBeNull();
  });
});
