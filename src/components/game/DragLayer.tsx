import React, { memo } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';

import { useTheme } from '../../hooks/useTheme';
import { useGameStore } from '../../stores/useGameStore';
import type { BlockPalette } from '../../theme/themes';
import { ELEVATION } from '../../theme/tokens';
import type { Piece } from '../../types';
import { useDragContext, type DragMotion } from './DragContext';
import { PieceShape, pieceHeight, pieceWidth } from './PieceShape';

/**
 * Renders the piece currently in the air, above everything else.
 *
 * Living at the root of the screen rather than inside the tray means the piece
 * can never be clipped by a parent's bounds — a real problem on Android — and
 * always paints over the board.
 *
 * Every piece in the hand has a copy mounted here, hidden, from the moment the
 * hand is dealt; the drag shows the one whose id `motion.pieceId` holds. So
 * picking a piece up needs no React render at all. It used to mount the dragged
 * piece on pickup, which meant waiting for the JS thread — and in the frames
 * after a big clear, or while a fresh hand mounted, the finger moved with
 * nothing under it, or with the previous piece drawn at the previous piece's
 * size, until JS caught up.
 */
export function DragLayer() {
  const theme = useTheme();
  const { motion, metrics } = useDragContext();
  const tray = useGameStore((s) => s.tray);

  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.layer]}>
      {tray.map((piece) =>
        piece ? (
          <AirbornePiece
            key={piece.id}
            piece={piece}
            motion={motion}
            cellSize={metrics.cellSize}
            gap={metrics.gap}
            blocks={theme.blocks}
          />
        ) : null,
      )}
    </View>
  );
}

const AirbornePiece = memo(function AirbornePiece({
  piece,
  motion,
  cellSize,
  gap,
  blocks,
}: {
  piece: Piece;
  motion: DragMotion;
  cellSize: number;
  gap: number;
  blocks: BlockPalette;
}) {
  const id = piece.id;
  const width = pieceWidth(piece, cellSize, gap);
  const height = pieceHeight(piece, cellSize, gap);

  const style = useAnimatedStyle(() => {
    if (motion.active.value === 0 || motion.pieceId.value !== id) {
      // Dropped, and waiting for the board to draw it: hold still where it
      // settled, whatever the next drag does with the shared position.
      const landed = motion.landed.value;
      for (let i = 0; i < landed.length; i += 1) {
        if (landed[i].id !== id) continue;
        return {
          opacity: 1,
          transform: [
            { translateX: landed[i].x - width / 2 },
            { translateY: landed[i].y - height / 2 },
            { scale: 1 },
            { rotateZ: '0deg' },
          ],
        };
      }
      // Hidden copies return a single primitive, so Reanimated's shallow
      // compare skips the native write on every frame of another piece's drag.
      // A fresh transform array never compares equal.
      return { opacity: 0 };
    }
    return {
      opacity: 1,
      transform: [
        { translateX: motion.centerX.value - width / 2 + motion.wobble.value * 7 },
        { translateY: motion.centerY.value - height / 2 },
        { scale: motion.scale.value },
        { rotateZ: `${motion.wobble.value * 2.5}deg` },
      ],
    };
  });

  return (
    <Animated.View
      // The shadow has no shadowPath (the container is transparent, and the
      // piece is not a rectangle), so iOS would render it offscreen from the
      // tiles' alpha on every frame of the drag. Only transform and opacity
      // change while it flies, so a rasterised copy stays valid throughout.
      shouldRasterizeIOS
      style={[styles.piece, ELEVATION.dragging, style]}
    >
      <PieceShape piece={piece} cellSize={cellSize} gap={gap} blocks={blocks} emphasis={0.5} />
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  layer: { zIndex: 1000, elevation: 1000 },
  piece: { position: 'absolute', left: 0, top: 0 },
});
