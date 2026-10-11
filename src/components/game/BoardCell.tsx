import React, { memo, useEffect, useState } from 'react';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { ANIMATION } from '../../constants/config';
import type { BlockPalette, ThemeColors } from '../../theme/themes';
import { RADIUS } from '../../theme/tokens';
import type { CellState } from '../../types';
import { Tile } from './Tile';

type Props = {
  cell: CellState;
  size: number;
  left: number;
  top: number;
  colors: ThemeColors;
  blocks: BlockPalette;
  clearing: boolean;
  reducedMotion: boolean;
};

/**
 * One board square.
 *
 * Memoised on its own props so placing a piece re-renders the handful of cells
 * that changed, never the whole grid. The two animations it owns — a pop when it
 * fills and a burst when it clears — are driven by shared values, so they run on
 * the UI thread without another React pass.
 */
export const BoardCell = memo(
  function BoardCell({ cell, size, left, top, colors, blocks, clearing, reducedMotion }: Props) {
    /**
     * Bomb and Bolt empty the board in the same write that flags the cells as
     * clearing — unlike a placement, whose first beat keeps them drawn — so the
     * tile view unmounted on the first frame and no burst ever played. Remember
     * the last tile and keep drawing it until its burst is over.
     */
    const [kept, setKept] = useState(cell);
    if (cell !== null && cell !== kept) setKept(cell);
    const shown = cell ?? (clearing ? kept : null);

    const scale = useSharedValue(shown ? 1 : 0);
    const opacity = useSharedValue(shown ? 1 : 0);
    const filled = shown !== null;

    useEffect(() => {
      if (clearing) return;
      if (filled) {
        if (reducedMotion) {
          scale.value = 1;
          opacity.value = 1;
        } else {
          // A slight squash, not a grow from nothing: the drag layer keeps the
          // piece drawn, full size, on these very cells until this render — so
          // popping up from zero read as the piece vanishing and coming back.
          scale.value = Math.max(scale.value, 0.85);
          opacity.value = 1;
          scale.value = withSpring(1, { damping: 12, stiffness: 320, mass: 0.6 });
        }
      } else {
        scale.value = 0;
        opacity.value = 0;
      }
    }, [filled, clearing, reducedMotion, scale, opacity]);

    useEffect(() => {
      if (!clearing || !shown) return;
      /**
       * Every burst starts whole. A tile placed by the very move that clears it
       * never ran the fill pop (the effect above stands down while clearing), so
       * it burst from the empty cell's 0/0 and the player never saw the blocks
       * that completed the line. Keyed on the tile object: only a newly written
       * tile changes identity, since boards are copied row by row.
       */
      scale.value = 1;
      opacity.value = 1;
      if (reducedMotion) {
        opacity.value = withTiming(0, { duration: ANIMATION.clearTotalMs });
        return;
      }
      // Glow and swell first, then snap out — the anticipation is what makes a
      // clear read as an event rather than a deletion.
      scale.value = withSequence(
        withTiming(1.16, { duration: ANIMATION.clearAnticipationMs }),
        withTiming(0.1, { duration: ANIMATION.clearBurstMs }),
      );
      opacity.value = withDelay(
        ANIMATION.clearAnticipationMs,
        withTiming(0, { duration: ANIMATION.clearBurstMs }),
      );
    }, [clearing, shown, reducedMotion, scale, opacity]);

    const animatedStyle = useAnimatedStyle(() => ({
      opacity: opacity.value,
      transform: [{ scale: scale.value }],
    }));

    return (
      <>
        <Animated.View
          pointerEvents="none"
          style={{
            position: 'absolute',
            left,
            top,
            width: size,
            height: size,
            borderRadius: Math.max(4, Math.min(RADIUS.tile, size * 0.22)),
            backgroundColor: colors.gridCell,
            borderWidth: 1,
            borderColor: colors.gridLine,
          }}
        />
        {shown ? (
          <Animated.View
            pointerEvents="none"
            style={[{ position: 'absolute', left, top }, animatedStyle]}
          >
            <Tile
              size={size}
              skin={blocks[shown.colorId]}
              power={shown.power}
              emphasis={shown.power ? 0.9 : 0}
            />
          </Animated.View>
        ) : null}
      </>
    );
  },
  (prev, next) =>
    prev.cell === next.cell &&
    prev.size === next.size &&
    prev.left === next.left &&
    prev.top === next.top &&
    prev.clearing === next.clearing &&
    prev.colors === next.colors &&
    prev.blocks === next.blocks &&
    prev.reducedMotion === next.reducedMotion,
);
