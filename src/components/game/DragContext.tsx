import React, { createContext, useContext } from 'react';
import type { SharedValue } from 'react-native-reanimated';

import type { BoardMetrics } from '../../utils/layout';

export type { PreviewState } from '../../stores/useDragStore';

/**
 * Shared values that describe the piece currently in the air. They are written
 * by the gesture worklet and read by the root-level drag layer, so the dragged
 * piece is never clipped by the tray and always paints above the board.
 */
export type DragMotion = {
  /** Centre of the dragged piece, in coordinates local to the screen root. */
  centerX: SharedValue<number>;
  centerY: SharedValue<number>;
  scale: SharedValue<number>;
  /** -1..1 shake used to reject an invalid drop. */
  wobble: SharedValue<number>;
  active: SharedValue<number>;
  /**
   * Incremented on every pickup. A drag's own animations check it before
   * cleaning up, so a stale callback cannot cancel a newer drag.
   */
  session: SharedValue<number>;
  /**
   * Session of the drag whose finger is down; 0 when no finger is.
   *
   * Every tray slot has its own pan, and they all write this one motion bag.
   * Without an owner, a second finger, a thumb or a palm resting on another
   * piece started a second drag mid-drag: it swapped the piece being drawn,
   * snapped it to the other slot, and fought the first finger for its position.
   */
  owner: SharedValue<number>;
  /**
   * Id of the piece the drag layer is drawing and the tray is hiding; '' when
   * none. Kept on the UI thread so picking a piece up never waits for a React
   * render — during the stall after a big clear, it used to: the finger moved
   * with nothing under it, or with the *previous* piece, while the grabbed one
   * sat in its slot.
   */
  pieceId: SharedValue<string>;
  /**
   * Pieces dropped on the board that the store has not drawn yet, with where
   * they settled (drag-layer coordinates of the piece centre). Each stays drawn
   * there, and hidden in the tray, until the commit that places it removes it
   * from the hand — even if the next piece is picked up first, which is exactly
   * what a fast player does while JS is still busy with a big clear.
   */
  landed: SharedValue<LandedPiece[]>;
};

export type LandedPiece = { id: string; x: number; y: number };

export type DragContextValue = {
  metrics: BoardMetrics;
  rows: number;
  columns: number;
  /** Window coordinates of the top-left corner of cell (0,0). */
  boardOrigin: SharedValue<{ x: number; y: number }>;
  /** Window coordinates of the screen root, for converting to layer space. */
  rootOrigin: SharedValue<{ x: number; y: number }>;
  /** Flat 0/1 board mirror the drag worklet validates against. */
  occupancy: SharedValue<number[]>;
  motion: DragMotion;

  /** True when the piece was placed; false hands it back to the tray. */
  onDrop: (pieceId: string, row: number, col: number) => boolean;
  onInvalidDrop: () => void;
  enabled: boolean;
};

const DragContext = createContext<DragContextValue | null>(null);

export function DragProvider({
  value,
  children,
}: {
  value: DragContextValue;
  children: React.ReactNode;
}) {
  return <DragContext.Provider value={value}>{children}</DragContext.Provider>;
}

export function useDragContext(): DragContextValue {
  const ctx = useContext(DragContext);
  if (!ctx) throw new Error('useDragContext must be used inside a DragProvider');
  return ctx;
}
