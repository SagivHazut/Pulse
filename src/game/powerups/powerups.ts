import type {
  Board,
  Coord,
  PowerTrigger,
  PowerUpInventory,
  PowerUpKind,
  PowerType,
} from '../../types';
import { countFilled, isInside } from '../engine/board';
import { bombArea, lightningArea, resolveFrom } from '../engine/lines';

export const POWER_UP_KINDS: readonly PowerUpKind[] = ['bomb', 'lightning', 'shuffle'];

export const POWER_UP_META: Record<
  PowerUpKind,
  { label: string; glyph: string; hint: string; needsTarget: boolean }
> = {
  bomb: {
    label: 'Bomb',
    glyph: '✸',
    hint: 'Tap a cell to blast a 3×3 area',
    needsTarget: true,
  },
  lightning: {
    label: 'Bolt',
    glyph: '⚡︎',
    hint: 'Tap a cell to clear its row and column',
    needsTarget: true,
  },
  shuffle: {
    label: 'Refresh',
    glyph: '↻',
    hint: 'Swap your three pieces for new ones',
    needsTarget: false,
  },
};

export const POWER_TILE_META: Record<
  PowerType,
  { label: string; glyph: string; description: string }
> = {
  bomb: { label: 'Bomb', glyph: '✸', description: 'Blasts the cells around it when cleared' },
  lightning: { label: 'Bolt', glyph: '⚡︎', description: 'Clears its whole row and column' },
  rainbow: { label: 'Prism', glyph: '◆', description: 'Wildcard — can overlap a filled cell' },
  freeze: { label: 'Freeze', glyph: '❄︎', description: 'Protects your combo for an extra turn' },
  pulse: { label: 'Pulse', glyph: '◉', description: 'Fills the Pulse meter instantly' },
};

export function emptyInventory(): PowerUpInventory {
  return { bomb: 0, lightning: 0, shuffle: 0 };
}

export function grantPowerUp(
  inventory: PowerUpInventory,
  kind: PowerUpKind,
  amount = 1,
): PowerUpInventory {
  return { ...inventory, [kind]: inventory[kind] + amount };
}

export function consumePowerUp(
  inventory: PowerUpInventory,
  kind: PowerUpKind,
): PowerUpInventory | null {
  if (inventory[kind] <= 0) return null;
  return { ...inventory, [kind]: inventory[kind] - 1 };
}

/**
 * Can a held power-up still change a position where no piece fits? Refresh
 * re-deals the hand; Bomb and Bolt need something on the board to hit.
 */
export function canStillAct(inventory: PowerUpInventory, board: Board): boolean {
  if (inventory.shuffle > 0) return true;
  return (inventory.bomb > 0 || inventory.lightning > 0) && countFilled(board) > 0;
}

export type PowerUpResult = {
  board: Board;
  clearedCells: Coord[];
  /** Power tiles caught in the blast, which fire exactly as they would in a line clear. */
  triggers: PowerTrigger[];
};

/**
 * Apply a player-triggered power-up to the board. Returns the affected cells so
 * the UI can play the same burst animation a line clear uses.
 */
export function applyPowerUp(board: Board, kind: PowerUpKind, target: Coord): PowerUpResult {
  const area =
    kind === 'bomb'
      ? bombArea(board, target)
      : kind === 'lightning'
        ? lightningArea(board, target)
        : [];
  const seeds = area.filter((c) => isInside(board, c.row, c.col));
  const { board: next, clearedCells, triggers } = resolveFrom(board, seeds);
  return { board: next, clearedCells, triggers };
}
