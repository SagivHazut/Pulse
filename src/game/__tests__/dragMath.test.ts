import { toOccupancyGrid } from '../engine/board';
import { findCompletedLines } from '../engine/lines';
import { canPlacePiece } from '../engine/placement';
import {
  canPlaceOnGrid,
  cellUnderPiece,
  cellUnderTap,
  clearFullLines,
  fingerInTray,
  shouldReleaseDragLayer,
  canClaimDrag,
  isOffBoard,
  liftForPiece,
  pieceCenterForCell,
  touchesBoard,
  type DragCell,
  type GridGeometry,
} from '../dragMath';
import { makeBoard, makePiece } from './helpers';

/**
 * Geometry measured from the running app at 375pt wide: an 8x8 board whose
 * cell (0,0) sits at (25, 132.5) with 38.5pt cells and a 3pt gap.
 */
const GRID: GridGeometry = { originX: 25, originY: 132.5, stride: 41.5 };
const CELL = 38.5;
const GAP = 3;

const sized = (w: number, h: number) => ({
  width: w * CELL + (w - 1) * GAP,
  height: h * CELL + (h - 1) * GAP,
});

describe('cellUnderPiece', () => {
  it('maps a piece centred on a cell to that cell', () => {
    const piece = sized(1, 1);
    const center = pieceCenterForCell(3, 5, piece, GRID);
    expect(cellUnderPiece(center.x, center.y, piece, GRID)).toEqual({ row: 3, col: 5 });
  });

  it('round-trips every cell of the board for pieces of every size', () => {
    for (let w = 1; w <= 5; w += 1) {
      for (let h = 1; h <= 5; h += 1) {
        const piece = sized(w, h);
        for (let row = 0; row <= 8 - h; row += 1) {
          for (let col = 0; col <= 8 - w; col += 1) {
            const center = pieceCenterForCell(row, col, piece, GRID);
            expect(cellUnderPiece(center.x, center.y, piece, GRID)).toEqual({ row, col });
          }
        }
      }
    }
  });

  it('snaps to the nearest cell rather than flooring', () => {
    const piece = sized(2, 2);
    const center = pieceCenterForCell(4, 4, piece, GRID);
    // Nearly half a cell off in each direction still resolves to (4,4).
    const nudge = GRID.stride * 0.45;
    expect(cellUnderPiece(center.x + nudge, center.y - nudge, piece, GRID)).toEqual({
      row: 4,
      col: 4,
    });
    expect(cellUnderPiece(center.x - nudge, center.y + nudge, piece, GRID)).toEqual({
      row: 4,
      col: 4,
    });
  });

  it('moves to the next cell once past the halfway point', () => {
    const piece = sized(1, 1);
    const center = pieceCenterForCell(2, 2, piece, GRID);
    expect(cellUnderPiece(center.x + GRID.stride * 0.6, center.y, piece, GRID).col).toBe(3);
    expect(cellUnderPiece(center.x, center.y - GRID.stride * 0.6, piece, GRID).row).toBe(1);
  });

  it('reports negative cells when the piece is dragged above or left of the board', () => {
    const piece = sized(1, 1);
    const target = cellUnderPiece(GRID.originX - 100, GRID.originY - 100, piece, GRID);
    expect(target.row).toBeLessThan(0);
    expect(target.col).toBeLessThan(0);
  });
});

describe('isOffBoard', () => {
  it('accepts cells on and just around the board', () => {
    expect(isOffBoard(0, 0, 8, 8)).toBe(false);
    expect(isOffBoard(7, 7, 8, 8)).toBe(false);
    expect(isOffBoard(-1, 4, 8, 8)).toBe(false);
  });

  it('rejects targets far from the board', () => {
    expect(isOffBoard(-6, 3, 8, 8)).toBe(true);
    expect(isOffBoard(3, 20, 8, 8)).toBe(true);
  });
});

describe('touchesBoard', () => {
  const dot: DragCell[] = [{ r: 0, c: 0, wild: 0 }];
  const tallBar: DragCell[] = [0, 1, 2].map((r) => ({ r, c: 0, wild: 0 }));

  it('is false for a piece released back over the tray, below the grid', () => {
    // The tray sits under the board, so a piece put back has its anchor on row
    // 8 or 9 — still inside isOffBoard's margin, but with no tile on the grid.
    expect(isOffBoard(8, 3, 8, 8)).toBe(false);
    expect(touchesBoard(dot, 8, 3, 8, 8)).toBe(false);
    expect(touchesBoard(dot, 9, 3, 8, 8)).toBe(false);
  });

  it('is true when any tile overlaps the grid, even with the anchor off it', () => {
    expect(touchesBoard(tallBar, -2, 0, 8, 8)).toBe(true);
    expect(touchesBoard(tallBar, -3, 0, 8, 8)).toBe(false);
    expect(touchesBoard(dot, 7, 7, 8, 8)).toBe(true);
    expect(touchesBoard(dot, 0, 8, 8, 8)).toBe(false);
  });
});

describe('liftForPiece', () => {
  it('keeps the bottom edge of every piece height clear of the finger', () => {
    for (let h = 1; h <= 5; h += 1) {
      const { height } = sized(1, h);
      const lift = liftForPiece(height, CELL);
      // Piece centre sits `lift` above the finger, so its bottom edge is at
      // lift - height / 2 above it.
      expect(lift - height / 2).toBeGreaterThanOrEqual(34);
    }
  });

  it('lifts a single block about as far as the old fixed lift did', () => {
    const { height } = sized(1, 1);
    expect(liftForPiece(height, CELL)).toBeGreaterThan(50);
    expect(liftForPiece(height, CELL)).toBeLessThan(60);
  });
});

describe('canPlaceOnGrid', () => {
  const board = makeBoard([
    '..##....',
    '..##....',
    '........',
    '....###.',
    '........',
    '........',
    '........',
    '.......#',
  ]);
  const grid = toOccupancyGrid(board);

  const toDragCells = (cells: { r: number; c: number; power: string | null }[]): DragCell[] =>
    cells.map((c) => ({ r: c.r, c: c.c, wild: c.power === 'rainbow' ? 1 : 0 }));

  /**
   * The worklet must never disagree with the engine — a preview that says "yes"
   * where `placePiece` throws would be a dropped piece and a lost turn.
   */
  it('agrees with the engine for every piece at every position', () => {
    const pieces = [
      makePiece(['#']),
      makePiece(['##']),
      makePiece(['###']),
      makePiece(['#', '#', '#']),
      makePiece(['##', '##']),
      makePiece(['###', '###', '###']),
      makePiece(['.#.', '###']),
      makePiece(['#R#']),
      makePiece(['R#']),
    ];

    for (const piece of pieces) {
      const cells = toDragCells(piece.cells);
      for (let row = -2; row < 10; row += 1) {
        for (let col = -2; col < 10; col += 1) {
          const fromWorklet = canPlaceOnGrid(grid, 8, 8, cells, row, col);
          const fromEngine = canPlacePiece(board, piece, row, col);
          expect({ row, col, shape: piece.shapeId, valid: fromWorklet }).toEqual({
            row,
            col,
            shape: piece.shapeId,
            valid: fromEngine,
          });
        }
      }
    }
  });

  it('honours the rainbow wildcard over an occupied cell', () => {
    const wild: DragCell[] = [{ r: 0, c: 0, wild: 1 }];
    const solid: DragCell[] = [{ r: 0, c: 0, wild: 0 }];
    expect(canPlaceOnGrid(grid, 8, 8, wild, 0, 2)).toBe(true);
    expect(canPlaceOnGrid(grid, 8, 8, solid, 0, 2)).toBe(false);
  });
});

/**
 * The inverse of the board's cell layout, used by power-up targeting.
 *
 * It had an off-by-one: `locationX` is relative to the targeting overlay, which
 * is already inset by the board padding, and the handler subtracted that padding
 * a second time. The whole hit grid sat 8dp up and to the left.
 */
describe('cellUnderTap', () => {
  const STRIDE = 39.6; // cellSize 36.6 + CELL_GAP 3, a 330dp board
  const ROWS = 8;
  const COLUMNS = 8;

  const at = (x: number, y: number) => cellUnderTap(x, y, STRIDE, ROWS, COLUMNS);

  it('maps the centre of every cell to that cell', () => {
    for (let row = 0; row < ROWS; row += 1) {
      for (let col = 0; col < COLUMNS; col += 1) {
        expect(at(col * STRIDE + STRIDE / 2, row * STRIDE + STRIDE / 2)).toEqual({ row, col });
      }
    }
  });

  it('keeps the top-left corner of the grid inside cell 0,0', () => {
    // The regression: with the padding subtracted twice these were {-1,-1} and
    // the tap was swallowed, leaving the power-up armed and nothing happening.
    expect(at(0, 0)).toEqual({ row: 0, col: 0 });
    expect(at(7, 7)).toEqual({ row: 0, col: 0 });
  });

  it('does not bleed a tap into the previous cell', () => {
    // Just inside cell (1,1) — the old arithmetic resolved this to (0,0).
    expect(at(STRIDE + 4, STRIDE + 4)).toEqual({ row: 1, col: 1 });
    // The boundary itself belongs to the later cell.
    expect(at(STRIDE, STRIDE)).toEqual({ row: 1, col: 1 });
    expect(at(STRIDE - 0.01, STRIDE - 0.01)).toEqual({ row: 0, col: 0 });
  });

  it('rejects taps outside the grid', () => {
    expect(at(-1, 10)).toBeNull();
    expect(at(10, -1)).toBeNull();
    expect(at(COLUMNS * STRIDE, 10)).toBeNull();
    expect(at(10, ROWS * STRIDE)).toBeNull();
  });

  it('never divides by a zero stride', () => {
    expect(cellUnderTap(10, 10, 0, ROWS, COLUMNS)).toBeNull();
  });
});

/**
 * The fly-home handoff.
 *
 * A piece dropped without a placement animates back to its tray slot, and only
 * when that lands does the drag layer hand rendering back to the tray. Grabbing
 * the piece again mid-flight cancels that animation — and the cancelled
 * callback must not run the handoff, because a live drag now owns the layer.
 */
describe('shouldReleaseDragLayer', () => {
  it('releases when the piece finished flying home', () => {
    expect(shouldReleaseDragLayer(true, 1, 1)).toBe(true);
  });

  /**
   * The regression. `dragId` is per *piece*, and the new drag's `onBegin`
   * bumps it before the cancelled animation's callback reads it — so a session
   * check alone compares 4 against 4 and wrongly passes. Observed on device:
   *   onBegin  session=4 dragId=4
   *   flyHome cb finished=false session=4 dragId=4 guardPasses=true
   * which set `active = 0` and left the piece invisible for the whole drag.
   */
  it('does not release when the flight was cancelled by a re-grab of the same piece', () => {
    expect(shouldReleaseDragLayer(false, 4, 4)).toBe(false);
  });

  it('does not release when another piece has taken the layer', () => {
    expect(shouldReleaseDragLayer(true, 2, 1)).toBe(false);
    expect(shouldReleaseDragLayer(false, 2, 1)).toBe(false);
  });

  it('only ever releases for a flight that both finished and still owns the layer', () => {
    for (const finished of [true, false]) {
      for (const session of [1, 2]) {
        for (const dragId of [1, 2]) {
          expect(shouldReleaseDragLayer(finished, session, dragId)).toBe(
            finished && session === dragId,
          );
        }
      }
    }
  });
});

describe('fingerInTray', () => {
  const SLOT = 106;
  // Measured layout, 393pt wide Pulse: slot centre ~150pt below the grid's
  // bottom edge, 43.7pt stride, 40.7pt cells.
  const grid: GridGeometry = { originX: 0, originY: 0, stride: 43.7 };
  const slotCenterY = 8 * 43.7 - 3 + 150;

  it('treats a finger anywhere in the slot as over the tray', () => {
    expect(fingerInTray(0, SLOT)).toBe(true);
    expect(fingerInTray(-SLOT / 2, SLOT)).toBe(true);
    expect(fingerInTray(SLOT / 2, SLOT)).toBe(true);
    expect(fingerInTray(-SLOT / 2 - 1, SLOT)).toBe(false);
  });

  it('is what keeps tall pieces released over their slot from scoring as drops', () => {
    // 3-tall pieces reach the board on some layouts; 4 and 5 on every one measured.
    for (let h = 4; h <= 5; h += 1) {
      const piece = { width: 40.7, height: h * 40.7 + (h - 1) * 3 };
      const centerY = slotCenterY - liftForPiece(piece.height, 40.7);
      const { row } = cellUnderPiece(20, centerY, piece, grid);
      // With the finger at the slot centre, the top rows hang over the board...
      expect(row).toBeLessThan(8);
      // ...so only the finger's position can say this is a put-back.
      expect(fingerInTray(0, SLOT)).toBe(true);
    }
  });

  it('still lets a 5-bar reach the lowest anchor row with the finger above the tray', () => {
    const piece = { width: 40.7, height: 5 * 40.7 + 4 * 3 };
    const target = pieceCenterForCell(3, 0, piece, grid);
    const fingerDy = target.y + liftForPiece(piece.height, 40.7) - slotCenterY;
    expect(fingerInTray(fingerDy, SLOT)).toBe(false);
  });
});

describe('clearFullLines', () => {
  const lines = (rows: string[]) => {
    const board = makeBoard(rows);
    const grid = toOccupancyGrid(board);
    clearFullLines(grid, 8, 8);
    return grid;
  };

  it('clears a full row and a full column crossing it, found before either is cleared', () => {
    const grid = lines([
      '...#....',
      '...#....',
      '...#....',
      '########',
      '...#....',
      '...#....',
      '...#....',
      '...#....',
    ]);
    expect(grid.every((v) => v === 0)).toBe(true);
  });

  it('leaves a grid with no full line untouched', () => {
    const board = makeBoard([
      '#######.',
      '........',
      '........',
      '........',
      '........',
      '........',
      '........',
      '.......#',
    ]);
    const grid = toOccupancyGrid(board);
    clearFullLines(grid, 8, 8);
    expect(grid).toEqual(toOccupancyGrid(board));
  });

  it('agrees with the engine on which cells a placement clears', () => {
    // Pseudo-random boards, deterministic: every cell the mirror empties is in a
    // line the engine completes, and every cell in such a line is emptied.
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let trial = 0; trial < 300; trial += 1) {
      const density = 0.6 + next() * 0.4;
      const rows = Array.from({ length: 8 }, () =>
        Array.from({ length: 8 }, () => (next() < density ? '#' : '.')).join(''),
      );
      const board = makeBoard(rows);
      const before = toOccupancyGrid(board);
      const grid = before.slice();
      clearFullLines(grid, 8, 8);
      const done = findCompletedLines(board);
      for (let r = 0; r < 8; r += 1) {
        for (let c = 0; c < 8; c += 1) {
          const inLine = done.rows.includes(r) || done.cols.includes(c);
          expect(grid[r * 8 + c]).toBe(inLine ? 0 : before[r * 8 + c]);
        }
      }
    }
  });
});

describe('canClaimDrag', () => {
  it('lets a pan take a free drag', () => {
    expect(canClaimDrag(0, [], 'p1')).toBe(true);
    expect(canClaimDrag(0, [{ id: 'p2' }], 'p1')).toBe(true);
  });

  it('refuses while another finger holds the drag, and allows it once released', () => {
    expect(canClaimDrag(7, [], 'p1')).toBe(false);
    expect(canClaimDrag(0, [], 'p1')).toBe(true);
  });

  it('refuses a piece that is dropped and waiting for the store to place it', () => {
    expect(canClaimDrag(0, [{ id: 'p1' }], 'p1')).toBe(false);
  });
});
