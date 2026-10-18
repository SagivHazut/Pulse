import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Confetti } from '../components/animations/Confetti';
import { Button } from '../components/ui/Button';
import { Sheet } from '../components/ui/Sheet';
import { REVIVE_CONFIG } from '../constants/config';
import { getMode } from '../game/modes';
import { useTheme } from '../hooks/useTheme';
import {
  AD_UNAVAILABLE_MESSAGE,
  showInterstitial,
  showRewarded,
  type RewardOutcome,
} from '../services/ads';
import { playSfx } from '../services/audio';
import { maybeAskForReview } from '../services/review';
import { useGameStore } from '../stores/useGameStore';
import { useMonetizationStore } from '../stores/useMonetizationStore';
import { usePlayerStore } from '../stores/usePlayerStore';
import { useRouterStore } from '../stores/useRouterStore';
import { useSettingsStore } from '../stores/useSettingsStore';
import { showToast } from '../stores/useUiStore';
import { FONT_SIZE, FONT_WEIGHT, RADIUS, SPACING } from '../theme/tokens';

/**
 * What a rewarded offer reports when `showRewarded` rejects outright rather
 * than settling — consent setup throwing, say. Nothing was granted: the reward
 * is only paid once the ad has resolved.
 */
const REJECTED: RewardOutcome = {
  earned: false,
  reason: 'error',
  message: AD_UNAVAILABLE_MESSAGE,
};

/**
 * Game over.
 *
 * The rewarded revive is the headline because it is genuinely the best thing on
 * offer here — but the copy states plainly what it costs (an ad) and what it
 * gives (a cleared board), and leaving is always one tap away. The run itself is
 * banked by the store the instant it ends, so this screen only reports what
 * already happened.
 */
export function GameOverSheet() {
  const theme = useTheme();
  const go = useRouterStore((s) => s.go);
  const reducedMotion = useSettingsStore((s) => s.reducedMotion);

  const score = useGameStore((s) => s.score);
  const linesCleared = useGameStore((s) => s.linesClearedThisRun);
  const bestCombo = useGameStore((s) => s.bestComboThisRun);
  const rewards = useGameStore((s) => s.runRewards);
  const reviveRun = useGameStore((s) => s.reviveRun);
  const startNewGame = useGameStore((s) => s.startNewGame);

  const addCoins = usePlayerStore((s) => s.addCoins);
  const mode = useGameStore((s) => s.mode);
  const highScore = usePlayerStore((s) => s.highScores[mode]);

  const canRevive = useMonetizationStore((s) => s.canRevive);
  // The same counter `canRevive` reads, so the footnote and the missing revive
  // button can never disagree. It used to read the shop's rescue-ad counter,
  // which has nothing to do with revives — the note almost never appeared.
  const revivesUsed = useMonetizationStore((s) => s.revivesUsedThisRun);
  const registerRevive = useMonetizationStore((s) => s.registerRevive);
  const shouldShowInterstitial = useMonetizationStore((s) => s.shouldShowInterstitial);
  const registerInterstitialShown = useMonetizationStore((s) => s.registerInterstitialShown);
  const setAdInFlight = useMonetizationStore((s) => s.setAdInFlight);

  // The run was already banked by the store when it ended, so this screen is a
  // pure view — nothing here can double-award or be missed by a force-quit.
  const [coinsDoubled, setCoinsDoubled] = useState(false);
  /** Disables every button while an action is in flight. */
  const [busy, setBusy] = useState(false);
  /**
   * The same lock, set synchronously: `busy` only takes effect on the next
   * render, and a tap delivered before then — a stalled JS thread can hand over
   * a whole second tap in one batch — still sees the old one. Every action
   * takes it, not just the exits: a NEW GAME that slipped in under a revive
   * started a run for the revive ad to present over.
   */
  const actionLock = useRef(false);
  /** False once the sheet has gone, so nothing deferred acts on what replaced it. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /**
   * A new personal best is the moment to ask for a rating (see
   * `game/reviewPrompt.ts` for how rarely). After a beat, so the sheet and its
   * confetti land first; and never over an ad the player has just started.
   */
  useEffect(() => {
    if (!rewards?.isHighScore) return;
    const timer = setTimeout(() => {
      if (!mounted.current || useMonetizationStore.getState().adInFlight) return;
      void maybeAskForReview({
        isHighScore: true,
        score: useGameStore.getState().score,
        totalGames: usePlayerStore.getState().totalGames,
      });
    }, 1500);
    return () => clearTimeout(timer);
  }, [rewards]);

  /**
   * This game over is still the one on screen. Read live, not from a render:
   * the sheet outlives its run by a commit — a revive has set 'playing', and
   * released the lock, before React removes the sheet.
   */
  const isCurrent = useCallback(
    () => mounted.current && useGameStore.getState().status === 'gameover',
    [],
  );

  /**
   * Runs `action` unless another is already running, holding every button until
   * it settles — rejected or not, so no failure can leave the sheet stuck with
   * its buttons disabled. Nothing starts once this game over has been left, so
   * not even a stray tap in that last commit can show an ad over the next run.
   */
  const exclusive = useCallback(
    async (action: () => Promise<void>) => {
      if (actionLock.current || !isCurrent()) return;
      actionLock.current = true;
      setBusy(true);
      try {
        await action();
      } finally {
        actionLock.current = false;
        setBusy(false); // A no-op once the action has unmounted the sheet.
      }
    },
    [isCurrent],
  );

  const maybeInterstitial = useCallback(async () => {
    if (!shouldShowInterstitial()) return;
    setAdInFlight(true);
    let shown = false;
    try {
      shown = await showInterstitial();
    } finally {
      setAdInFlight(false);
    }
    if (shown) registerInterstitialShown();
  }, [registerInterstitialShown, setAdInFlight, shouldShowInterstitial]);

  const handleRevive = useCallback(
    () =>
      exclusive(async () => {
        setAdInFlight(true);
        let revived = false;
        let result: RewardOutcome;
        try {
          result = await showRewarded('revive', () => {
            // The reward arrives when the ad closes. If the run is no longer
            // over by then, reviving would clear cells off whatever run replaced
            // it and spend that run's revive.
            if (useGameStore.getState().status !== 'gameover') return;
            revived = true;
            registerRevive();
            reviveRun();
          });
        } catch {
          result = REJECTED;
        } finally {
          setAdInFlight(false);
        }
        if (revived) showToast('BACK IN!', 'success');
        else if (result.message) showToast(result.message, 'warning');
      }),
    [exclusive, registerRevive, reviveRun, setAdInFlight],
  );

  const handleDoubleCoins = useCallback(() => {
    if (coinsDoubled || !rewards) return;
    const bonus = rewards.coinsEarned;
    return exclusive(async () => {
      setAdInFlight(true);
      let result: RewardOutcome;
      try {
        result = await showRewarded('double_coins', () => {
          setCoinsDoubled(true);
          addCoins(bonus);
          playSfx('coin');
        });
      } catch {
        result = REJECTED;
      } finally {
        setAdInFlight(false);
      }
      if (!result.earned && result.message) showToast(result.message, 'warning');
    });
  }, [addCoins, coinsDoubled, exclusive, rewards, setAdInFlight]);

  /**
   * Both exits wait out the interstitial, and both lock every button while they
   * do. The ad takes a few hundred ms to cover the sheet; a second tap in that
   * window ran its own action at once (`adInFlight` makes `shouldShowInterstitial`
   * false) and the first ran again when the ad closed — HOME then NEW GAME saved
   * an unplayed run behind a CONTINUE on Home.
   *
   * The exit still runs if the interstitial fails, so a broken ad never strands
   * the player here — but not if the sheet is no longer current by then: this
   * game over has already been left, and the exit would act on whatever
   * replaced it.
   */
  const leaveAfterInterstitial = useCallback(
    (next: () => void) =>
      exclusive(async () => {
        await maybeInterstitial().catch(() => undefined);
        if (isCurrent()) next();
      }),
    [exclusive, isCurrent, maybeInterstitial],
  );

  const handleNewGame = useCallback(
    () => leaveAfterInterstitial(() => startNewGame()),
    [leaveAfterInterstitial, startNewGame],
  );

  const handleHome = useCallback(
    () => leaveAfterInterstitial(() => go('home')),
    [go, leaveAfterInterstitial],
  );

  const reviveAvailable = canRevive();
  const earned = rewards?.coinsEarned ?? 0;

  return (
    <Sheet visible dismissable={false}>
      {rewards?.isHighScore && score > 0 && !reducedMotion ? (
        <Confetti colors={theme.particles} />
      ) : null}

      <View style={styles.header}>
        {rewards?.isHighScore && score > 0 ? (
          <Text style={[styles.newBest, { color: theme.colors.warning }]}>NEW BEST!</Text>
        ) : (
          <Text style={[styles.title, { color: theme.colors.textSecondary }]}>GAME OVER</Text>
        )}
        <Text style={[styles.score, { color: theme.colors.textPrimary }]}>
          {score.toLocaleString()}
        </Text>
        <Text style={[styles.sub, { color: theme.colors.textMuted }]}>
          {getMode(mode).name} best {Math.max(highScore, score).toLocaleString()}
        </Text>
      </View>

      <View style={[styles.stats, { backgroundColor: theme.colors.surfaceSecondary }]}>
        <Stat label="Lines" value={linesCleared.toLocaleString()} />
        <Stat label="Best combo" value={bestCombo > 0 ? `x${bestCombo}` : '—'} />
        <Stat
          label="Coins"
          value={`+${(coinsDoubled ? earned * 2 : earned).toLocaleString()}`}
          tint={theme.colors.coin}
        />
      </View>

      {rewards && rewards.achievements.length > 0 ? (
        <Text style={[styles.unlocks, { color: theme.colors.success }]}>
          {rewards.achievements.map((a) => `${a.glyph} ${a.title}`).join('   ')}
        </Text>
      ) : null}
      {rewards?.leveledUp ? (
        <Text style={[styles.unlocks, { color: theme.colors.accent }]}>
          ★ Level {rewards.newLevel}
        </Text>
      ) : null}

      <View style={styles.actions}>
        {reviveAvailable ? (
          <Button
            label="WATCH AD & CONTINUE"
            caption={`Clears ${Math.round(REVIVE_CONFIG.clearRatioMin * 100)}–${Math.round(
              REVIVE_CONFIG.clearRatioMax * 100,
            )}% of the board · ${REVIVE_CONFIG.MAX_REVIVES_PER_RUN} per run`}
            variant="reward"
            size="lg"
            icon="▶"
            fullWidth
            disabled={busy}
            onPress={handleRevive}
          />
        ) : null}

        {earned > 0 && !coinsDoubled ? (
          <Button
            label={`WATCH AD · DOUBLE ${earned} COINS`}
            variant="secondary"
            size="sm"
            icon="▶"
            fullWidth
            disabled={busy}
            onPress={handleDoubleCoins}
          />
        ) : null}

        <View style={styles.row}>
          <Button
            label="NEW GAME"
            variant="primary"
            fullWidth
            style={styles.flex}
            disabled={busy}
            onPress={handleNewGame}
          />
          <Button
            label="HOME"
            variant="secondary"
            fullWidth
            style={styles.flex}
            disabled={busy}
            onPress={handleHome}
          />
        </View>

        {revivesUsed > 0 && !reviveAvailable ? (
          <Text style={[styles.footnote, { color: theme.colors.textMuted }]}>
            Revive already used this run
          </Text>
        ) : null}
      </View>
    </Sheet>
  );
}

function Stat({ label, value, tint }: { label: string; value: string; tint?: string }) {
  const theme = useTheme();
  return (
    <View style={styles.stat}>
      <Text style={[styles.statValue, { color: tint ?? theme.colors.textPrimary }]}>
        {value}
      </Text>
      <Text style={[styles.statLabel, { color: theme.colors.textMuted }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { alignItems: 'center', gap: 2 },
  title: {
    fontSize: FONT_SIZE.caption,
    fontWeight: FONT_WEIGHT.heavy,
    letterSpacing: 3,
  },
  newBest: {
    fontSize: FONT_SIZE.label,
    fontWeight: FONT_WEIGHT.heavy,
    letterSpacing: 3,
  },
  score: {
    fontSize: FONT_SIZE.hero,
    fontWeight: FONT_WEIGHT.heavy,
    letterSpacing: -1.5,
    fontVariant: ['tabular-nums'],
  },
  sub: { fontSize: FONT_SIZE.caption, fontWeight: FONT_WEIGHT.medium },
  stats: {
    flexDirection: 'row',
    borderRadius: RADIUS.lg,
    paddingVertical: SPACING.md,
  },
  stat: { flex: 1, alignItems: 'center', gap: 2 },
  statValue: { fontSize: FONT_SIZE.label, fontWeight: FONT_WEIGHT.heavy },
  statLabel: {
    fontSize: FONT_SIZE.micro,
    fontWeight: FONT_WEIGHT.bold,
    letterSpacing: 1.2,
    textTransform: 'uppercase',
  },
  unlocks: { textAlign: 'center', fontSize: FONT_SIZE.caption, fontWeight: FONT_WEIGHT.bold },
  actions: { gap: SPACING.xs },
  row: { flexDirection: 'row', gap: SPACING.xs },
  flex: { flex: 1 },
  footnote: { textAlign: 'center', fontSize: FONT_SIZE.micro, marginTop: 2 },
});
