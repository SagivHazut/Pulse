import React, { memo, useEffect, useRef, useState } from 'react';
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
 * that changed, never the whole grid. The tile's two animations — a squash when
 * it lands and a burst when it clears — are driven by shared values, so they run
 * on the UI thread without another React pass.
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
    // The tile this cell started with (a resumed board), which lands without
    // a squash; any other tile was just placed.
    const [initialTile] = useState(cell);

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
          <CellTile
            tile={shown}
            size={size}
            left={left}
            top={top}
            blocks={blocks}
            clearing={clearing}
            reducedMotion={reducedMotion}
            landed={shown !== initialTile}
          />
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

/**
 * A filled cell's block. It mounts fully drawn, at full size.
 *
 * It used to mount at opacity 0 and scale 0 and be revealed by an effect, which
 * runs only after the frame is painted — and later still when JS is busy, as it
 * is right after a clear or a new hand. The drag layer stops drawing a dropped
 * piece in the very commit that mounts these, so for that whole gap the piece
 * was nowhere: "it takes a second to appear where I placed it". Now nothing in
 * the hand-off waits on an effect; the landing squash only ever plays on top of
 * a block that is already there.
 */
function CellTile({
  tile,
  size,
  left,
  top,
  blocks,
  clearing,
  reducedMotion,
  landed,
}: {
  tile: NonNullable<CellState>;
  size: number;
  left: number;
  top: number;
  blocks: BlockPalette;
  clearing: boolean;
  reducedMotion: boolean;
  /** Just placed (not part of the board it mounted with): squash on landing. */
  landed: boolean;
}) {
  const scale = useSharedValue(1);
  const opacity = useSharedValue(1);
  const [squashOnMount] = useState(landed && !clearing);
  /** A burst was started, so leaving `clearing` without unmounting must restore. */
  const bursting = useRef(false);

  useEffect(() => {
    if (!squashOnMount || reducedMotion) return;
    scale.value = withSequence(
      withTiming(0.9, { duration: 60 }),
      withSpring(1, { damping: 12, stiffness: 320, mass: 0.6 }),
    );
    // Mount only: a later reduced-motion toggle must not squash it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!clearing) {
      // A cell refilled while its last burst was still playing: the new block
      // takes over the view mid-burst, so bring it back whole.
      if (bursting.current) {
        bursting.current = false;
        opacity.value = 1;
        scale.value = 0.9;
        scale.value = reducedMotion
          ? 1
          : withSpring(1, { damping: 12, stiffness: 320, mass: 0.6 });
      }
      return;
    }
    bursting.current = true;
    // Every burst starts whole: a block placed by the very move that clears it,
    // or one dropped into a cell still bursting from the last clear.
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
    // Keyed on the tile too: only a newly written block changes identity.
  }, [clearing, tile, reducedMotion, scale, opacity]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ scale: scale.value }],
  }));

  return (
    <Animated.View pointerEvents="none" style={[{ position: 'absolute', left, top }, animatedStyle]}>
      <Tile
        size={size}
        skin={blocks[tile.colorId]}
        power={tile.power}
        emphasis={tile.power ? 0.9 : 0}
      />
    </Animated.View>
  );
}
