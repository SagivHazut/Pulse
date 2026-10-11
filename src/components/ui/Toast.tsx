import React, { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../../hooks/useTheme';
import { useUiStore } from '../../stores/useUiStore';
import { useAccessibilityAnnounce } from '../../utils/announce';
import { FadeInView } from './FadeInView';
import { ELEVATION, FONT_SIZE, FONT_WEIGHT, RADIUS, SPACING } from '../../theme/tokens';

export type ToastMessage = {
  id: number;
  text: string;
  tone?: 'info' | 'success' | 'warning';
} | null;

type Props = {
  message: ToastMessage;
  onDismiss: () => void;
  durationMs?: number;
  /**
   * Whether this copy makes the iOS announcement. Off for the copy a sheet
   * renders over itself: `announceForAccessibility` is global, and the app-level
   * host already makes it, so a second one would read the toast twice.
   *
   * The Android live region stays on every copy. Android only reports content
   * changes from windows the user can touch, and an open sheet's modal window
   * blocks the one under it — so there the sheet's copy is the only one TalkBack
   * hears. Turning it off as well left every toast raised from a sheet silent.
   */
  announce?: boolean;
};

/** Non-blocking status line — ad failures, power-up awards, purchases. */
export function Toast({ message, onDismiss, durationMs = 2400, announce = true }: Props) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();

  // The live region below covers Android; iOS ignores it entirely. Keyed on the
  // id, so a second identical toast is spoken too.
  useAccessibilityAnnounce(announce ? message?.text : null, announce ? message?.id : undefined);

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(onDismiss, durationMs);
    return () => clearTimeout(timer);
  }, [message, durationMs, onDismiss]);

  if (!message) return null;

  const tint =
    message.tone === 'success'
      ? theme.colors.success
      : message.tone === 'warning'
        ? theme.colors.warning
        : theme.colors.accent;

  return (
    /*
      The fade carries position only; the bordered, shadowed pill is a static
      child. iOS re-rasterises a non-clipping view's border image on every frame
      its opacity changes, so fading the pill itself redrew it for the whole
      entrance.
    */
    <FadeInView
      key={message.id}
      offsetY={-14}
      duration={220}
      pointerEvents="none"
      style={[
        styles.position,
        {
          // Below the HUD's control row, not over it. Toasts usually explain why
          // the coin count just changed, so covering the coin count is the one
          // thing this must not do. Briefly overlapping the score is harmless —
          // it is large, always on screen, and back a moment later.
          top: insets.top + 52,
        },
      ]}
    >
      <View
        style={[
          styles.toast,
          ELEVATION.card,
          { backgroundColor: theme.colors.surfaceElevated, borderColor: tint },
        ]}
      >
        {/* The live region covers Android; iOS needs the explicit announcement. */}
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.text, { color: theme.colors.textPrimary }]}
        >
          {message.text}
        </Text>
      </View>
    </FadeInView>
  );
}

/**
 * Owns the toast subscription, so showing one re-renders the toast alone.
 *
 * Rendered once at the app root, and again inside every open `Sheet`: a sheet is
 * a native modal — its own window on both platforms — so the root copy draws
 * underneath its backdrop, and the failure toasts the sheets rely on (an ad that
 * could not load) were invisible exactly where they were raised.
 */
export function ToastHost({ announce = true }: { announce?: boolean }) {
  const toast = useUiStore((s) => s.toast);
  const dismissToast = useUiStore((s) => s.dismissToast);
  return <Toast message={toast} onDismiss={dismissToast} announce={announce} />;
}

const styles = StyleSheet.create({
  position: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: '88%',
    zIndex: 2000,
  },
  toast: {
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: RADIUS.pill,
    borderWidth: 1.5,
  },
  text: { fontSize: FONT_SIZE.caption, fontWeight: FONT_WEIGHT.bold, textAlign: 'center' },
});
