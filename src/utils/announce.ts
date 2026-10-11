import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';

/** What was last announced: the caller's key when it gave one, else the text. */
export type AnnounceToken = string | number | null;

/**
 * Whether `message` is news, and what to remember for next time.
 *
 * A message that goes away and comes back is news again — a toast dismissed and
 * shown again, a second daily claim. Remembering the text across the gap left
 * VoiceOver silent on every repeat for the rest of the launch: the second "Ad
 * unavailable. Try again shortly." was never spoken. Only a value that never
 * clears (the score) stays deduplicated by its text.
 *
 * `key` identifies the message when equal text can still be a new message: two
 * identical toasts back to back never pass through null, so their text alone
 * cannot tell them apart.
 */
export function nextAnnouncement(
  previous: AnnounceToken,
  message: string | null | undefined,
  key?: string | number,
): { token: AnnounceToken; speak: boolean } {
  if (!message) return { token: null, speak: false };
  const token = key ?? message;
  return { token, speak: token !== previous };
}

/**
 * Announce a changing value to a screen reader.
 *
 * `accessibilityLiveRegion` is **Android-only**. On iOS the prop is ignored
 * outright, so the score, the toasts and the daily reward — all marked as
 * polite live regions — were never announced at all on half the install base,
 * while the README claimed live regions worked throughout.
 *
 * Android keeps using the live region: the platform coalesces those far better
 * than repeated announcements would, and a player placing pieces quickly should
 * not hear every intermediate score. iOS gets an explicit announcement instead,
 * which is the only equivalent React Native exposes.
 *
 * The announcement is made only when a screen reader is actually running.
 * `announceForAccessibility` is a no-op otherwise, but checking first keeps the
 * app from queueing speech for a player who will never hear it.
 */
export function useAccessibilityAnnounce(
  message: string | null | undefined,
  key?: string | number,
): void {
  const announced = useRef<AnnounceToken>(null);

  useEffect(() => {
    // Android already announces this through the live region on the element.
    if (Platform.OS === 'android') return;

    const next = nextAnnouncement(announced.current, message, key);
    announced.current = next.token;
    if (!next.speak || !message) return;

    let cancelled = false;

    AccessibilityInfo.isScreenReaderEnabled()
      .then((enabled) => {
        if (enabled && !cancelled) AccessibilityInfo.announceForAccessibility(message);
      })
      .catch(() => {
        // An unavailable accessibility bridge is not worth failing a render for.
      });

    return () => {
      cancelled = true;
    };
  }, [message, key]);
}
