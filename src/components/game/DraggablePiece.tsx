import React, { memo, useCallback, useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  runOnJS,
  runOnUI,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

import {
  canClaimDrag,
  canPlaceOnGrid,
  cellUnderPiece,
  clearFullLines,
  fingerInTray,
  isOffBoard,
  liftForPiece,
  pieceCenterForCell,
  shouldReleaseDragLayer,
  touchesBoard,
} from '../../game/dragMath';
import { useTheme } from '../../hooks/useTheme';
import { playSfx } from '../../services/audio';
import { haptics } from '../../services/haptics';
import { ELEVATION } from '../../theme/tokens';
import type { Piece } from '../../types';
import {
  releaseDraggingPiece,
  resetDrag,
  setDragPreview,
  startDrag,
  useDragStore,
} from '../../stores/useDragStore';
import { useDragContext } from './DragContext';
import { PieceShape, pieceHeight, pieceWidth } from './PieceShape';

type Props = {
  piece: Piece;
  /** Which tray slot this piece sits in. Slots outlive pieces. */
  slotIndex: number;
  /** Measured centres of the tray slots, owned by {@link PieceTray}. */
  slotCenters: SharedValue<{ x: number; y: number }[]>;
  slotSize: number;
  /** True when no placement exists for this piece — it renders dimmed. */
  dead: boolean;
};

/**
 * A piece in the tray, and the gesture that lifts it out.
 *
 * Performance shape:
 *  - The airborne piece follows the finger through shared values only. No React
 *    state is touched while dragging, so the gesture never waits on a render —
 *    and that includes picking it up: which piece the drag layer shows, and
 *    which tray copy hides, are shared values too (see `DragMotion.pieceId`).
 *  - Validity is evaluated in a worklet against a flat 0/1 mirror of the board.
 *  - The JS thread only hears about the drag when the snapped target cell
 *    changes, which drives the ghost and the completing-line highlight.
 */
/** How long a rejected piece takes to fly back to its tray slot. */
const FLY_HOME_MS = 260;
/** How long a placed piece takes to settle onto the cells it fills. */
const SETTLE_MS = 70;

export const DraggablePiece = memo(function DraggablePiece({
  piece,
  slotIndex,
  slotCenters,
  slotSize,
  dead,
}: Props) {
  const theme = useTheme();
  const {
    metrics,
    rows,
    columns,
    boardOrigin,
    rootOrigin,
    occupancy,
    motion,
    onDrop,
    onInvalidDrop,
    enabled,
  } = useDragContext();

  /**
   * Which drag this piece owns. The fly-home animation's completion callback
   * compares this against the live session, so a return that lands late can
   * never clean up a *different* piece's drag.
   *
   * It lives on the piece, not on the drag, so it cannot catch a re-grab of
   * this same piece — `onBegin` has already bumped it by the time a cancelled
   * flight calls back. That case is caught by the animation's `finished` flag.
   * See `shouldReleaseDragLayer`.
   */
  const dragId = useSharedValue(0);
  /**
   * 1 while this piece's pan holds the drag (`motion.owner`). A touch that
   * arrives while another finger is dragging is refused at `onBegin`, and every
   * later callback of that refused pan is a no-op.
   */
  const owns = useSharedValue(0);

  // Last reported target, so we only cross the bridge when it actually changes.
  const lastRow = useSharedValue(-999);
  const lastCol = useSharedValue(-999);
  const lastValid = useSharedValue(-1);

  /**
   * Where inside the slot the finger came down, relative to the slot centre.
   *
   * The touch target is the whole slot — about a third of the screen wide —
   * around a piece drawn at half size, and the piece used to be positioned from
   * the slot centre regardless. A grab near the edge of the slot left the piece
   * up to half a slot away from the finger for the whole drag, and dropped it a
   * column off from where the player was pointing. Fine on the next, more
   * central, grab — which is what made it look random.
   */
  const grabX = useSharedValue(0);
  const grabY = useSharedValue(0);
  /**
   * The finger travel RNGH drops. Translation is zeroed where the pan
   * activates — the first move — not at touch-down, so whatever the finger
   * covered in between stayed between finger and piece for the rest of the
   * drag: a few points normally, a whole cell when the UI thread hitched as the
   * drag began (the frames after a big clear).
   */
  const downX = useSharedValue(0);
  const downY = useSharedValue(0);
  const slipX = useSharedValue(0);
  const slipY = useSharedValue(0);

  const { cellSize, gap, cellStride: stride } = metrics;
  // A plain number, so the gesture worklets below capture the value rather
  // than the metrics object.
  const trayScale = metrics.trayScale;
  const fullWidth = pieceWidth(piece, cellSize, gap);
  const fullHeight = pieceHeight(piece, cellSize, gap);
  const id = piece.id;

  /** Plain data captured by the worklet — no class instances, no React closures. */
  const shape = useMemo(
    () => piece.cells.map((c) => ({ r: c.r, c: c.c, wild: c.power === 'rainbow' ? 1 : 0 })),
    [piece.cells],
  );

  /** Lift the piece above the finger so the hand never covers it. */
  const liftAmount = liftForPiece(fullHeight, cellSize);

  const beginDrag = useCallback(() => {
    playSfx('pickup');
    haptics.light();
    // Drives the board's ghost and line highlight only; the airborne piece
    // itself is already up, on the UI thread.
    startDrag(piece);
  }, [piece]);

  /**
   * Safe to call from a stale animation: it only relinquishes the drag layer if
   * this piece still owns it, so a cancelled fly-home can never cancel a newer
   * drag that has already taken over.
   */
  const endDrag = useCallback(() => {
    releaseDraggingPiece(id);
    setDragPreview(null);
  }, [id]);

  /**
   * A placement, as one JS task, so the ghost clearing and the board drawing the
   * piece land in the same commit. These used to be two `runOnJS` calls — two
   * tasks, two commits — with the piece back in its tray slot in between.
   *
   * The store can still refuse the move (the run ended mid-drag). Then the piece
   * goes back to the tray rather than hovering where it was dropped.
   */
  const commitDrop = useCallback(
    (row: number, col: number) => {
      endDrag();
      if (onDrop(id, row, col)) return;
      runOnUI(() => {
        'worklet';
        motion.landed.value = motion.landed.value.filter((entry) => entry.id !== id);
        if (motion.pieceId.value !== id) return;
        motion.active.value = 0;
        motion.pieceId.value = '';
      })();
    },
    [endDrag, id, motion, onDrop],
  );

  /**
   * A piece can unmount in the middle of its own drag — Refresh tapped with a
   * second finger replaces the hand — and RNGH sends no `onFinalize` for a
   * detached view. Without this the drag lock stays held and no piece can be
   * picked up again for the rest of the run.
   */
  useEffect(
    () => () => {
      runOnUI(() => {
        'worklet';
        if (owns.value === 1) {
          owns.value = 0;
          if (motion.owner.value === dragId.value) motion.owner.value = 0;
        }
        // The usual way out: the commit that placed this piece removed it from
        // the hand, and its layer copy goes in the same commit.
        if (motion.landed.value.some((entry) => entry.id === id)) {
          motion.landed.value = motion.landed.value.filter((entry) => entry.id !== id);
        }
        if (motion.pieceId.value === id) {
          motion.active.value = 0;
          motion.pieceId.value = '';
        }
      })();
      // Only if the store's drag is still this piece's. A placed piece unmounts
      // when its commit lands, often while the next piece is already over the
      // board — clearing unconditionally would wipe that drag's ghost.
      if (useDragStore.getState().draggingPiece?.id === id) resetDrag();
    },
    [dragId, id, motion, owns],
  );

  const pan = useMemo(() => {
    const pieceSize = { width: fullWidth, height: fullHeight };
    const half = slotSize / 2;

    /**
     * Move the drag layer and return the grid cell the piece is hovering.
     * `dx`/`dy` are the finger's offset from the slot centre.
     */
    const track = (dx: number, dy: number) => {
      'worklet';
      const slot = slotCenters.value[slotIndex];
      if (!slot || (slot.x === 0 && slot.y === 0)) {
        // Not laid out yet: report a target far off the board rather than a
        // plausible-looking wrong one.
        return { row: -999, col: -999 };
      }
      const centerX = slot.x + dx;
      const centerY = slot.y + dy - liftAmount;
      motion.centerX.value = centerX - rootOrigin.value.x;
      motion.centerY.value = centerY - rootOrigin.value.y;

      return cellUnderPiece(centerX, centerY, pieceSize, {
        originX: boardOrigin.value.x,
        originY: boardOrigin.value.y,
        stride,
      });
    };

    /** Where the piece rests in its slot, in drag-layer coordinates. */
    const home = () => {
      'worklet';
      const slot = slotCenters.value[slotIndex];
      return {
        x: (slot?.x ?? 0) - rootOrigin.value.x,
        y: (slot?.y ?? 0) - rootOrigin.value.y,
      };
    };

    /**
     * Take the drag for this pan. `dx`/`dy` are the finger's offset from the
     * slot centre. Called at touch-down, or later for a touch that had to wait
     * for another drag to end (see `canClaimDrag`).
     */
    const claim = (dx: number, dy: number) => {
      'worklet';
      owns.value = 1;

      lastRow.value = -999;
      lastCol.value = -999;
      lastValid.value = -1;

      motion.session.value += 1;
      dragId.value = motion.session.value;
      motion.owner.value = dragId.value;

      motion.pieceId.value = id;
      motion.active.value = 1;
      motion.wobble.value = 0;
      motion.scale.value = trayScale;
      track(dx, dy);
      // `mass` is pinned: Reanimated 4 defaults it to 4, which turned this
      // pickup into a 1.2x swell and a second and a half of wobble.
      motion.scale.value = withSpring(1, { damping: 16, stiffness: 320, mass: 1 });
      runOnJS(beginDrag)();
    };

    return Gesture.Pan()
      .enabled(enabled)
      .minDistance(0)
      .onBegin((event) => {
        'worklet';
        // `x`/`y` are relative to this slot-sized view, which is centred on the
        // slot centre, so this needs no cross-platform window coordinates.
        // Recorded even when the drag is refused: a late claim needs them.
        grabX.value = event.x - half;
        grabY.value = event.y - half;
        downX.value = event.absoluteX;
        downY.value = event.absoluteY;
        slipX.value = 0;
        slipY.value = 0;

        // One drag at a time: a second finger, a thumb or a palm on another
        // slot never takes over a live drag.
        owns.value = 0;
        if (canClaimDrag(motion.owner.value, motion.landed.value, id)) {
          claim(grabX.value, grabY.value);
        }
      })
      .onStart((event) => {
        'worklet';
        if (event.numberOfPointers !== 1) return;
        // Translation counts from wherever RNGH last zeroed it, so this is the
        // finger travel from touch-down to that point, whenever it was.
        slipX.value = event.absoluteX - event.translationX - downX.value;
        slipY.value = event.absoluteY - event.translationY - downY.value;
      })
      .onUpdate((event) => {
        'worklet';
        // Translation, not absolute position, carries the rest of the drag: it
        // stays continuous when a second finger lands; a centroid does not.
        const dx = grabX.value + slipX.value + event.translationX;
        const dy = grabY.value + slipY.value + event.translationY;
        if (owns.value === 0) {
          // Refused at touch-down. Take over as soon as the other drag ends.
          if (!canClaimDrag(motion.owner.value, motion.landed.value, id)) return;
          claim(dx, dy);
        }
        const { row, col } = track(dx, dy);

        const near =
          !isOffBoard(row, col, rows, columns) && touchesBoard(shape, row, col, rows, columns);
        const valid =
          near && canPlaceOnGrid(occupancy.value, rows, columns, shape, row, col) ? 1 : 0;

        // Ignore targets nowhere near the board, and ones with no tile on it.
        // And with the finger back over the tray, a target that would be
        // rejected is a put-back or a tap: a tall piece's top rows hang over the
        // board from there, and releasing it was scored as a failed drop.
        if (!near || (valid === 0 && fingerInTray(dy, slotSize))) {
          if (lastValid.value !== -1) {
            lastValid.value = -1;
            lastRow.value = -999;
            lastCol.value = -999;
            runOnJS(setDragPreview)(null);
          }
          return;
        }

        if (row !== lastRow.value || col !== lastCol.value || valid !== lastValid.value) {
          lastRow.value = row;
          lastCol.value = col;
          lastValid.value = valid;
          runOnJS(setDragPreview)({ row, col, valid: valid === 1 });
        }
      })
      /**
       * `onFinalize` fires on END *and* on FAILED/CANCELLED, so the success flag
       * is the only thing that distinguishes a deliberate release from the
       * system taking the touch away — an incoming call, a notification pulled
       * down, another recogniser winning. Without it, a drag that happened to be
       * hovering a valid cell when it was cancelled spent the player's turn.
       */
      .onFinalize((_event, success) => {
        'worklet';
        if (owns.value === 0) return;
        owns.value = 0;
        // Released at finger-up, not when the flight home lands, so the next
        // piece can be grabbed while this one is still on its way back.
        motion.owner.value = 0;

        const placed = success && lastValid.value === 1;
        const wasOverBoard = success && lastRow.value !== -999;
        const row = lastRow.value;
        const col = lastCol.value;

        if (placed) {
          /**
           * Settle exactly onto the cells it is about to fill, and keep drawing
           * it there until the board does. The layer copy and the tray copy both
           * go in the commit that removes the piece from the hand. Hiding it here
           * instead left the piece nowhere on screen until JS caught up — a frame
           * normally, the whole backlog after a big clear.
           */
          const target = pieceCenterForCell(row, col, pieceSize, {
            originX: boardOrigin.value.x,
            originY: boardOrigin.value.y,
            stride,
          });
          const x = target.x - rootOrigin.value.x;
          const y = target.y - rootOrigin.value.y;
          const settle = { duration: SETTLE_MS, easing: Easing.out(Easing.quad) };
          motion.centerX.value = withTiming(x, settle);
          motion.centerY.value = withTiming(y, settle);
          motion.scale.value = withTiming(1, settle);
          // Where it stays drawn if the next piece is picked up before the
          // store has drawn this one.
          motion.landed.value = [...motion.landed.value, { id, x, y }];

          // The next pickup can come before the store publishes this move, so
          // validate it against the board this move leaves: its cells taken,
          // and any lines it completes already gone, as `placePieceAt` will
          // have them when that next drop arrives.
          const grid = occupancy.value.slice();
          for (let i = 0; i < shape.length; i += 1) {
            grid[(row + shape[i].r) * columns + col + shape[i].c] = 1;
          }
          clearFullLines(grid, rows, columns);
          occupancy.value = grid;

          runOnJS(commitDrop)(row, col);
          return;
        }

        if (wasOverBoard) {
          motion.wobble.value = withSequence(
            withTiming(1, { duration: 55 }),
            withTiming(-1, { duration: 55 }),
            withTiming(0.55, { duration: 55 }),
            withTiming(0, { duration: 55 }),
          );
          runOnJS(onInvalidDrop)();
        }

        // The ghost goes the moment the finger lifts. It used to be cleared only
        // once the flight home completed, so a rejected drop left a red outline
        // on the board for as long as that took — seconds, or for good.
        lastRow.value = -999;
        lastCol.value = -999;
        lastValid.value = -1;
        runOnJS(setDragPreview)(null);

        /**
         * Fly home on a fixed clock, then hand rendering back to the tray slot.
         *
         * This was a spring, and handing the piece back waited on the spring
         * reporting it had finished. Reanimated only declares a spring finished
         * once its energy falls below 6e-9 of where it started, which measured on
         * device took over two seconds per drop and sometimes never came — the
         * piece looked home while the drag layer still owned it. A timed flight
         * finishes exactly when it says it will. `back` keeps a little of the
         * spring's overshoot in the landing.
         */
        const rest = home();
        const flight = { duration: FLY_HOME_MS, easing: Easing.out(Easing.back(1.4)) };
        motion.scale.value = withTiming(trayScale, {
          duration: FLY_HOME_MS,
          easing: Easing.out(Easing.cubic),
        });
        motion.centerX.value = withTiming(rest.x, flight);
        motion.centerY.value = withTiming(rest.y, flight, (finished) => {
          'worklet';
          // Hand the piece back to the tray only if this flight actually landed
          // and still owns the layer. A cancelled flight means a live drag took
          // over, and releasing here would hide the piece under the finger.
          if (!shouldReleaseDragLayer(finished === true, motion.session.value, dragId.value)) {
            return;
          }
          // Both in the same UI frame: the layer copy hides as the tray copy
          // shows, with no React render in between to blink through.
          motion.active.value = 0;
          motion.pieceId.value = '';
          runOnJS(endDrag)();
        });
      });
  }, [
    beginDrag,
    boardOrigin,
    columns,
    commitDrop,
    downX,
    downY,
    dragId,
    enabled,
    endDrag,
    fullHeight,
    fullWidth,
    grabX,
    grabY,
    id,
    lastCol,
    lastRow,
    lastValid,
    liftAmount,
    motion,
    occupancy,
    onInvalidDrop,
    owns,
    rootOrigin,
    rows,
    shape,
    slipX,
    slipY,
    slotCenters,
    slotIndex,
    slotSize,
    stride,
    trayScale,
  ]);

  // Hidden — not unmounted — while the drag layer draws this piece. Decided on
  // the UI thread, in the same frame the layer copy appears or goes.
  const trayStyle = useAnimatedStyle(() => ({
    opacity:
      motion.pieceId.value === id || motion.landed.value.some((entry) => entry.id === id)
        ? 0
        : dead
          ? 0.32
          : 1,
  }));

  return (
    <GestureDetector gesture={pan}>
      <View
        collapsable={false}
        style={{
          width: slotSize,
          height: slotSize,
          alignItems: 'center',
          justifyContent: 'center',
        }}
        accessible
        accessibilityRole="image"
        accessibilityLabel={`${piece.cells.length} block piece${
          dead ? ', no space left on the board' : ''
        }`}
        accessibilityHint="Drag onto the board to place"
      >
        <Animated.View style={[{ transform: [{ scale: trayScale }] }, ELEVATION.tile, trayStyle]}>
          <PieceShape piece={piece} cellSize={cellSize} gap={gap} blocks={theme.blocks} />
        </Animated.View>
      </View>
    </GestureDetector>
  );
});
