import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { FadeInView } from '../components/ui/FadeInView';
import { PressableScale } from '../components/ui/PressableScale';
import { useTheme } from '../hooks/useTheme';
import {
  decideTutorialForRun,
  tutorialCardPresence,
  type TutorialRunDecision,
} from '../game/tutorialCard';
import { track } from '../services/analytics';
import { useGameStore } from '../stores/useGameStore';
import { usePlayerStore } from '../stores/usePlayerStore';
import { ELEVATION, FONT_SIZE, FONT_WEIGHT, RADIUS, SPACING } from '../theme/tokens';

type Step = {
  title: string;
  body: string;
};

const STEPS: Step[] = [
  { title: 'Drag a piece', body: 'Pull any piece from the tray onto the board.' },
  { title: 'Fill a line', body: 'Complete a full row or column and it clears.' },
  { title: 'Chain it', body: 'Clear again next turn to build a Pulse combo — big points.' },
];

/**
 * Onboarding that teaches by playing.
 *
 * It sits in the game screen's own layout — in the gap between the board and the
 * tray — rather than floating over the board, so it can never cover the thing it
 * is telling you to look at. Steps advance on real actions, not scripted taps,
 * so the "tutorial" *is* the first run.
 */
type Props = {
  /**
   * Reports whether the card holds its space in the column, so the board can be
   * sized around it. That is not whether it is drawn: over a game over that may
   * still be revived it keeps its space undrawn, so the revive does not resize
   * the board.
   *
   * Deliberately a boolean rather than a measured height: the card's body text
   * changes length from step to step, so reporting what it measures would resize
   * the board mid-run. `tutorialReserve` budgets a constant instead.
   */
  onVisibleChange?: (visible: boolean) => void;
  /**
   * Float over the board instead of taking space in the column. Set only where
   * the screen is too short to fit both the card and a playable board — see
   * `canReserveHeight`. Taking space is the default because a card that covers
   * the board contradicts what it is telling the player to do.
   */
  overlay?: boolean;
};

export function TutorialOverlay(props: Props) {
  // Read once. A player who finished the tutorial before this screen mounted
  // never sees the card again, and the card subscribes to the score, combo and
  // status, so it used to render on every move for nothing.
  const [needed] = useState(() => !usePlayerStore.getState().tutorialCompleted);
  return needed ? <TutorialCard {...props} /> : null;
}

function TutorialCard({ onVisibleChange, overlay = false }: Props) {
  const theme = useTheme();

  const completed = usePlayerStore((s) => s.tutorialCompleted);
  const completeTutorial = usePlayerStore((s) => s.completeTutorial);

  const score = useGameStore((s) => s.score);
  const linesCleared = useGameStore((s) => s.linesClearedThisRun);
  const combo = useGameStore((s) => s.combo);
  const status = useGameStore((s) => s.status);
  /** Changes on a new game and on a resume, not on a revive. */
  const runId = useGameStore((s) => s.startedAt);

  const [dismissed, setDismissed] = useState(false);
  const startedTracked = useRef(false);

  // The current step is derived from what the player has actually done, so there
  // is no tutorial state to keep in sync with the game.
  const step = linesCleared > 0 ? 2 : score > 0 ? 1 : 0;

  useEffect(() => {
    if (completed || startedTracked.current) return;
    startedTracked.current = true;
    track('tutorial_started', {});
  }, [completed]);

  useEffect(() => {
    if (completed || dismissed) return;
    // Chained a combo, or cleared enough lines that the point is obviously made.
    if (combo >= 2 || linesCleared >= 3) completeTutorial();
  }, [combo, completed, dismissed, linesCleared, completeTutorial]);

  /**
   * Whether this run shows the card is decided once per run, so finishing the
   * tutorial on a clear does not hand the space back under the clear's burst —
   * see `decideTutorialForRun`. SKIP still hides it at once — that is a
   * deliberate tap, not something that happens under the player's hand.
   */
  const gameOver = status === 'gameover';
  const [shownFor, setShownFor] = useState<TutorialRunDecision>(() => ({
    runId,
    show: !completed,
  }));
  const decided = decideTutorialForRun(shownFor, runId, completed, gameOver);
  if (decided !== shownFor) setShownFor(decided);

  /**
   * The space the card holds is reported apart from whether it is drawn: game
   * over stops drawing it, but a revive can still bring it back, so only a
   * finished tutorial or SKIP gives the space up — see `tutorialCardPresence`.
   */
  const { reserving, drawn } = tutorialCardPresence({
    shownThisRun: decided.show,
    completed,
    dismissed,
    overlay,
    gameOver,
  });
  const current = STEPS[Math.min(step, STEPS.length - 1)];

  /**
   * Reported from an effect rather than `onLayout` so an unmounted card still
   * hands its space back.
   */
  useEffect(() => {
    onVisibleChange?.(reserving);
  }, [reserving, onVisibleChange]);

  // The floating form takes no space, so it simply goes. The inline card stays
  // mounted while it holds its space, drawn or not: the board is centred above
  // it, so removing its box would move the board even with the reserve kept.
  if (overlay ? !drawn : !reserving) return null;

  const skip = (
    <PressableScale
      onPress={() => {
        setDismissed(true);
        // The card can outlive completion now; don't record it a second time.
        if (!completed) completeTutorial();
      }}
      sound={false}
      style={overlay ? styles.compactSkip : styles.skip}
      accessibilityLabel="Skip tutorial"
    >
      <Text style={{ color: theme.colors.textMuted, fontSize: FONT_SIZE.micro }}>SKIP</Text>
    </PressableScale>
  );

  const surface = {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.accent,
  };

  // Held but not drawn, the card is an invisible box behind the game-over
  // sheet: nothing in it may be tapped or read out.
  return (
    <View
      style={overlay ? styles.floating : [styles.wrap, !drawn && styles.held]}
      pointerEvents={drawn ? 'box-none' : 'none'}
      aria-hidden={!drawn}
    >
      <FadeInView pointerEvents="box-none" style={styles.fade}>
        {overlay ? (
          /*
            Compact form for screens with no room to spare. It still has to float
            over the board, so it earns its keep by being one line instead of four
            — covering the bottom row rather than half the grid. The step title is
            the instruction; the body text is the part that can go.
          */
          <View style={[styles.compact, ELEVATION.card, surface]}>
            <Text style={[styles.compactTitle, { color: theme.colors.textPrimary }]}>
              {current.title}
            </Text>
            {skip}
          </View>
        ) : (
          <View style={[styles.card, ELEVATION.card, surface]}>
            <View style={styles.dots}>
              {STEPS.map((_, index) => (
                <View
                  key={index}
                  style={[
                    styles.dot,
                    {
                      backgroundColor:
                        index <= step ? theme.colors.accent : theme.colors.surfaceSecondary,
                    },
                  ]}
                />
              ))}
            </View>
            <Text style={[styles.title, { color: theme.colors.textPrimary }]}>
              {current.title}
            </Text>
            <View style={styles.bodyBox}>
              <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                {current.body}
              </Text>
            </View>
            {skip}
          </View>
        )}
      </FadeInView>
    </View>
  );
}

/** Line height of the card's body text; its box is two of these. */
const BODY_LINE = 16;

const styles = StyleSheet.create({
  // The small top gap keeps the card from sitting flush against the board's
  // bottom edge, which read as the two overlapping rather than stacking.
  wrap: { alignSelf: 'stretch', alignItems: 'center', paddingTop: SPACING.xs },
  /**
   * Keeps the card's box, at its full size, while it is not drawn — over a game
   * over that may still be revived. Opacity, not unmounting, so the column
   * below the board keeps its height.
   */
  held: { opacity: 0 },
  /** The inner layer must not repeat the wrapper's padding — that double-counted
   *  against the height the wrapper reports. */
  fade: { alignSelf: 'stretch', alignItems: 'center' },
  /**
   * Short-screen fallback: sits directly above the lower section, overlapping the
   * board's last rows. Reports a height of 0 by virtue of being out of flow, so
   * the board keeps its full (already minimal) size rather than being squeezed
   * until it overflows the score.
   */
  floating: {
    position: 'absolute',
    bottom: '100%',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingBottom: SPACING.xs,
  },
  card: {
    maxWidth: 320,
    borderRadius: RADIUS.lg,
    borderWidth: 1.5,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    alignItems: 'center',
    gap: 3,
  },
  compact: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    maxWidth: 320,
    borderRadius: RADIUS.pill,
    borderWidth: 1.5,
    paddingHorizontal: SPACING.md,
    paddingVertical: 6,
  },
  compactTitle: { fontSize: FONT_SIZE.caption, fontWeight: FONT_WEIGHT.heavy },
  compactSkip: { minHeight: 20, justifyContent: 'center' },
  dots: { flexDirection: 'row', gap: 5, marginBottom: 3 },
  dot: { width: 16, height: 3, borderRadius: 2 },
  title: { fontSize: FONT_SIZE.body, fontWeight: FONT_WEIGHT.heavy },
  body: { fontSize: FONT_SIZE.caption, lineHeight: BODY_LINE, textAlign: 'center' },
  /**
   * Always two lines tall. Step 2's body wraps and the others fit on one, and the
   * board is centred above this card, so a card that grew at the first clear
   * moved the board about 8pt mid-clear — without resizing it, so nothing
   * re-measured the drop target either. `TUTORIAL_CARD_HEIGHT` already budgets
   * the two-line card.
   */
  bodyBox: { minHeight: BODY_LINE * 2, justifyContent: 'center' },
  skip: { paddingTop: 4, minHeight: 24 },
});
