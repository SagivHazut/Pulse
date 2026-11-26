/**
 * Drag geometry and validity, shared between the gesture worklet and the tests.
 *
 * These run on the UI thread during a drag, which is exactly why they live here
 * as small pure functions: the coordinate conversion is the one part of the drag
 * that cannot be checked by looking at it, so it gets checked by tests instead.
 *
 * The `'worklet'` directive is a plain string literal to Node, so the same code
 * is testable without any React Native runtime.
 */

/** A piece tile reduced to what the worklet needs: position and wildcard flag. */
export type DragCell = { r: number; c: number; wild: number };

export type GridGeometry = {
  /** Screen position of the top-left corner of cell (0, 0). */
  originX: number;
  originY: number;
  /** Cell size plus gap. */
  stride: number;
};

export type PieceGeometry = {
  /** Rendered size of the piece at board scale, including internal gaps. */
  width: number;
  height: number;
};

/**
 * Which cell the piece's top-left tile is hovering, given the centre of the
 * dragged piece in screen coordinates. Rounding (not flooring) means the piece
 * snaps to the nearest cell, so a drop that is slightly off still lands where
 * the player meant.
 */
export function cellUnderPiece(
  centerX: number,
  centerY: number,
  piece: PieceGeometry,
  grid: GridGeometry,
): { row: number; col: number } {
  'worklet';
  return {
    row: Math.round((centerY - piece.height / 2 - grid.originY) / grid.stride),
    col: Math.round((centerX - piece.width / 2 - grid.originX) / grid.stride),
  };
}

/** Inverse of {@link cellUnderPiece}: where the piece centre must be to hit a cell. */
export function pieceCenterForCell(
  row: number,
  col: number,
  piece: PieceGeometry,
  grid: GridGeometry,
): { x: number; y: number } {
  'worklet';
  return {
    x: grid.originX + col * grid.stride + piece.width / 2,
    y: grid.originY + row * grid.stride + piece.height / 2,
  };
}

/**
 * Validity check against a flat 0/1 board mirror.
 *
 * Mirrors `canPlacePiece` in the engine, including the rainbow wildcard rule —
 * the two are kept in step by `dragMath.test.ts`, which asserts they agree.
 */
export function canPlaceOnGrid(
  occupancy: readonly number[],
  rows: number,
  columns: number,
  cells: readonly DragCell[],
  row: number,
  col: number,
): boolean {
  'worklet';
  for (let i = 0; i < cells.length; i += 1) {
    const r = row + cells[i].r;
    const c = col + cells[i].c;
    if (r < 0 || c < 0 || r >= rows || c >= columns) return false;
    if (occupancy[r * columns + c] === 1 && cells[i].wild === 0) return false;
  }
  return true;
}

/**
 * How far above the finger the dragged piece's centre sits.
 *
 * The *bottom edge* clears the fingertip by a fixed margin. This used to be a
 * constant lift of the centre, which cleared a single block comfortably but
 * left the lower row of every 3-tall piece — and half of a 5-bar — under the
 * thumb, along with its placement preview.
 */
export function liftForPiece(pieceHeight: number, cellSize: number): number {
  'worklet';
  return pieceHeight / 2 + Math.max(cellSize * 0.85, 34);
}

/**
 * True when at least one tile of the piece would sit on the grid — exactly the
 * tiles Board draws as a ghost.
 *
 * {@link isOffBoard} keeps a two-cell margin around the grid so a piece hanging
 * off an edge still previews, but that margin also covered the tray: a piece
 * put back over its own slot has its anchor on row 8 or 9 with no tile on the
 * board, and releasing it there was scored as a rejected drop — error sound,
 * error haptic, wobble and a board shake for what was just a change of mind.
 */
export function touchesBoard(
  cells: readonly DragCell[],
  row: number,
  col: number,
  rows: number,
  columns: number,
): boolean {
  'worklet';
  for (let i = 0; i < cells.length; i += 1) {
    const r = row + cells[i].r;
    const c = col + cells[i].c;
    if (r >= 0 && c >= 0 && r < rows && c < columns) return true;
  }
  return false;
}

/**
 * True when the finger is back over the tray, at or below the top edge of its
 * slot. `fingerDy` is the finger's offset from the slot centre.
 *
 * Pieces are lifted so their bottom edge clears the finger (see
 * {@link liftForPiece}), so a tall piece's top rows hang over the board's
 * bottom rows while the finger is still in the tray. A target there that would
 * be rejected is a put-back or a tap, not a drop: no red ghost, no error.
 */
export function fingerInTray(fingerDy: number, slotSize: number): boolean {
  'worklet';
  return fingerDy >= -slotSize / 2;
}

/**
 * Clears every full row and column of a flat 0/1 grid, in place — all of them
 * found before any is cleared, exactly as the engine resolves a placement, so a
 * row and a column crossing at a cell both go.
 *
 * Used to keep the drag worklet's board mirror honest between a drop and the
 * store publishing it. Power-tile cascades are left marked: the mirror may
 * refuse a drop the engine would allow until JS catches up, never the reverse.
 * Assumes at most 31 rows and columns (bitmasks).
 */
export function clearFullLines(grid: number[], rows: number, columns: number): void {
  'worklet';
  let fullRows = 0;
  let fullCols = 0;
  for (let r = 0; r < rows; r += 1) {
    let full = true;
    for (let c = 0; c < columns; c += 1) {
      if (grid[r * columns + c] !== 1) {
        full = false;
        break;
      }
    }
    if (full) fullRows |= 1 << r;
  }
  for (let c = 0; c < columns; c += 1) {
    let full = true;
    for (let r = 0; r < rows; r += 1) {
      if (grid[r * columns + c] !== 1) {
        full = false;
        break;
      }
    }
    if (full) fullCols |= 1 << c;
  }
  if (fullRows === 0 && fullCols === 0) return;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < columns; c += 1) {
      if ((fullRows >> r) & 1 || (fullCols >> c) & 1) grid[r * columns + c] = 0;
    }
  }
}

/** True when the target is far enough from the board that no preview should show. */
export function isOffBoard(
  row: number,
  col: number,
  rows: number,
  columns: number,
  margin = 2,
): boolean {
  'worklet';
  return row < -margin || col < -margin || row > rows + margin - 1 || col > columns + margin - 1;
}

/**
 * Which cell a tap inside the grid landed on.
 *
 * `locationX/Y` are relative to the view that received the touch, and the
 * targeting overlay is already inset by the board padding — the cells inside it
 * start at `0`, not at `padding`. Subtracting the padding a second time shifted
 * the whole hit grid by 8dp, about a fifth of a cell: taps near a cell's left or
 * top edge detonated a power-up on the neighbour, and the first 8dp of the grid
 * resolved to -1 and were swallowed.
 *
 * Returns null when the tap is outside the grid.
 */
export function cellUnderTap(
  locationX: number,
  locationY: number,
  cellStride: number,
  rows: number,
  columns: number,
): { row: number; col: number } | null {
  if (!(cellStride > 0)) return null;
  const col = Math.floor(locationX / cellStride);
  const row = Math.floor(locationY / cellStride);
  if (row < 0 || col < 0 || row >= rows || col >= columns) return null;
  return { row, col };
}

/**
 * Should a fly-home animation's completion hand the piece back to the tray?
 *
 * A piece dropped with no placement animates back to its slot, and the drag
 * layer only lets go when that animation lands. Two things can make that
 * callback wrong to act on:
 *
 *  - **It was cancelled.** Assigning to the position shared values stops the
 *    spring, and Reanimated still calls back, with `finished === false`. The
 *    only thing that assigns them is a new drag's `track()`, so a cancelled
 *    flight always means a live drag has taken the layer over. It owns the
 *    cleanup now; doing it here hides the piece the player is holding.
 *  - **Another piece owns the layer.** `session` is bumped on every pickup;
 *    `dragId` is the session this flight belongs to.
 *
 * `finished` is what catches a re-grab of the *same* piece, which the session
 * check alone cannot: `dragId` lives on the piece, and the new drag's `onBegin`
 * has already bumped it by the time this runs, so both sides read the new
 * session and the check passes. Measured on an iPhone 17:
 * `finished=false session=4 dragId=4` — the guard agreeing with itself while
 * the player drags an invisible piece.
 */
export function shouldReleaseDragLayer(
  finished: boolean,
  session: number,
  dragId: number,
): boolean {
  'worklet';
  return finished && session === dragId;
}

/**
 * May this piece's pan take the drag now?
 *
 * One drag at a time, and a piece already dropped cannot be picked up again
 * while the store is still placing it. Asked at touch-down and again on every
 * move of a pan that was refused, so a finger that landed during another drag
 * takes over when that drag ends. It used to stay dead until it was lifted: a
 * two-thumb player who touched the next piece early dragged nothing at all.
 */
export function canClaimDrag(
  owner: number,
  landed: readonly { id: string }[],
  pieceId: string,
): boolean {
  'worklet';
  if (owner !== 0) return false;
  for (let i = 0; i < landed.length; i += 1) {
    if (landed[i].id === pieceId) return false;
  }
  return true;
}
