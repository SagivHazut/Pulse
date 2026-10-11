import React, { memo, useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import type { ComboTier } from '../../game/scoring/scoring';
import { useTheme } from '../../hooks/useTheme';
import { FONT_SIZE, FONT_WEIGHT, RADIUS, SPACING } from '../../theme/tokens';

type Props = {
  /** Changes on every clear; drives the animation. */
  nonce: number;
  combo: number;
  tier: ComboTier;
  /** Lines cleared by this one placement. */
  lines: number;
  perfectClear: boolean;
  reducedMotion: boolean;
};

/** What a single placement cleared, in words. */
function multiLineLabel(lines: number): string | null {
  if (lines >= 4) return 'MEGA CLEAR';
  if (lines === 3) return 'TRIPLE';
  if (lines === 2) return 'DOUBLE';
  return null;
}

/**
 * Whether a clear earns a callout at all. Shared with GameScreen, which holds
 * the last event that does, so one that does not (a Bomb's blast, a filler
 * drop) cannot replace a callout that is still on screen.
 */
export function showsBadge(event: {
  combo: number;
  tier: ComboTier;
  linesCleared: number;
  perfectClear: boolean;
}): boolean {
  return (
    event.perfectClear ||
    multiLineLabel(event.linesCleared) !== null ||
    (event.combo >= 2 && event.tier !== 'none')
  );
}

/**
 * The clear callout. It escalates in wording, size and colour, and never blocks
 * gameplay — it lives in a `pointerEvents: none` layer and fades on its own.
 *
 * It used to appear only for a combo of 2 or more, so the move players feel as
 * the big one — clearing two or three lines with a single piece — looked exactly
 * like clearing one. Multi-line clears and perfect clears now get their own
 * headline, with the running combo underneath when there is one.
 */
export const ComboBadge = memo(function ComboBadge({
  nonce,
  combo,
  tier,
  lines,
  perfectClear,
  reducedMotion,
}: Props) {
  const theme = useTheme();
  const progress = useSharedValue(0);
  const scale = useSharedValue(0.6);
  const tilt = useSharedValue(0);

  const multi = multiLineLabel(lines);
  const hasCombo = combo >= 2 && tier !== 'none';
  const visible = showsBadge({ combo, tier, linesCleared: lines, perfectClear });

  const dramatic = perfectClear || tier === 'dramatic';
  const hype = dramatic || tier === 'hype' || lines >= 3;

  useEffect(() => {
    if (!visible) return;
    if (reducedMotion) {
      progress.value = withSequence(
        withTiming(1, { duration: 120 }),
        withDelay(800, withTiming(0, { duration: 200 })),
      );
      scale.value = 1;
      tilt.value = 0;
      return;
    }
    const hold = hype ? 820 : 640;
    progress.value = withSequence(
      withTiming(1, { duration: 110, easing: Easing.out(Easing.quad) }),
      withDelay(hold, withTiming(0, { duration: 260 })),
    );
    /**
     * Overshoot on the way in: a callout that just fades up reads as a label,
     * one that punches in reads as an event.
     *
     * On a fixed clock. These were springs written for a mass of 1, and
     * Reanimated 4 defaults it to 4: the badge swelled to almost twice its size
     * and rocked for its whole time on screen, its springs ran on for ~15s, and
     * on a streak every clear stacked another set — slow, wobbly callouts that
     * kept the UI thread busy long after they had faded.
     */
    const peak = hype ? 1.28 : 1.16;
    scale.value = withSequence(
      withTiming(0.35, { duration: 0 }),
      withTiming(peak, { duration: 150, easing: Easing.out(Easing.cubic) }),
      withTiming(1, { duration: 200, easing: Easing.inOut(Easing.quad) }),
    );
    tilt.value = withSequence(
      withTiming(hype ? -7 : -4, { duration: 0 }),
      withTiming(0, { duration: 260, easing: Easing.out(Easing.back(2)) }),
    );
  }, [nonce, visible, hype, reducedMotion, progress, scale, tilt]);

  const style = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateY: (1 - progress.value) * 18 },
      { scale: scale.value },
      { rotateZ: `${tilt.value}deg` },
    ],
  }));

  if (!visible) return null;

  const headline = perfectClear
    ? '✦ PERFECT CLEAR'
    : multi ??
      (tier === 'dramatic' ? `⚡ OVERDRIVE x${combo}` : tier === 'hype' ? `🔥 PULSE x${combo}` : `COMBO x${combo}`);
  // The combo moves underneath when a bigger headline has taken the top line.
  const subline = (perfectClear || multi !== null) && hasCombo ? `COMBO x${combo}` : null;

  const color = dramatic ? theme.colors.warning : hype ? theme.colors.accent : theme.colors.textPrimary;

  return (
    <View pointerEvents="none" style={styles.wrap}>
      {/*
        Animated on a plain wrapper; the border, fill and glow sit on a static
        child. On iOS a bordered view whose opacity animates re-rasterises its
        border image every frame, and a shadow on a scaling, rotating layer is
        an offscreen pass every frame — both for every clear of a streak.
      */}
      <Animated.View style={style}>
        <View
          style={[
            styles.badge,
            {
              backgroundColor: dramatic ? theme.colors.warning : theme.colors.surfaceElevated,
              borderColor: hype ? color : theme.colors.gridLine,
              paddingHorizontal: hype ? SPACING.lg : SPACING.md,
              paddingVertical: hype ? SPACING.sm : SPACING.xs,
              shadowColor: color,
              shadowOpacity: hype ? 0.7 : 0.35,
              shadowRadius: hype ? 18 : 10,
              shadowOffset: { width: 0, height: 0 },
            },
          ]}
        >
          <Text
            style={{
              color: dramatic ? '#2A1A00' : color,
              fontSize: dramatic ? FONT_SIZE.heading : hype ? FONT_SIZE.title : FONT_SIZE.label,
              fontWeight: FONT_WEIGHT.heavy,
              letterSpacing: 1.5,
            }}
          >
            {headline}
          </Text>
          {subline ? (
            <Text
              style={{
                color: dramatic ? '#2A1A00' : theme.colors.textSecondary,
                fontSize: FONT_SIZE.caption,
                fontWeight: FONT_WEIGHT.bold,
                letterSpacing: 1.2,
                marginTop: 2,
              }}
            >
              {subline}
            </Text>
          ) : null}
        </View>
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badge: {
    borderRadius: RADIUS.pill,
    borderWidth: 2,
    alignItems: 'center',
  },
});
