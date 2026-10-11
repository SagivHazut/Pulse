import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AnimatedBackdrop } from '../components/animations/AnimatedBackdrop';
import { ComboBadge, showsBadge } from '../components/animations/ComboBadge';
import { ClearFx } from '../components/animations/ClearFx';
import { ParticleField } from '../components/animations/Particles';
import { ScoreFly } from '../components/animations/ScoreFly';
import { Board } from '../components/game/Board';
import { DragLayer } from '../components/game/DragLayer';
import { DragProvider, type LandedPiece } from '../components/game/DragContext';
import { PieceTray } from '../components/game/PieceTray';
import { PowerUpBar } from '../components/game/PowerUpBar';
import { PowerUpShopSheet } from '../components/game/PowerUpShopSheet';
import { ComboStrip } from '../components/game/ComboStrip';
import { PulseMeter } from '../components/game/PulseMeter';
import { ScoreHud } from '../components/game/ScoreHud';
import { GAME_CONFIG } from '../constants/config';
import { isGameOver } from '../game/engine/placement';
import { canStillAct } from '../game/powerups/powerups';
import { getMode } from '../game/modes';
import { useTheme } from '../hooks/useTheme';
import { showRewarded } from '../services/ads';
import { startMusic } from '../services/audio';
import { resetDrag } from '../stores/useDragStore';
import { useGameStore, type ClearEvent } from '../stores/useGameStore';
import { useMonetizationStore } from '../stores/useMonetizationStore';
import { usePlayerStore } from '../stores/usePlayerStore';
import { useRouterStore } from '../stores/useRouterStore';
import { useSettingsStore } from '../stores/useSettingsStore';
import { showToast } from '../stores/useUiStore';
import { SPACING } from '../theme/tokens';
import type { Board as BoardGrid, Coord, PowerUpKind } from '../types';
import {
  TUTORIAL_CARD_HEIGHT,
  canReserveHeight,
  computeBoardMetrics,
  layoutHeight,
  tutorialReserve,
} from '../utils/layout';
import { GameOverSheet } from './GameOverSheet';
import { TutorialOverlay } from './TutorialOverlay';

/**
 * The newest Pulse award a toast has announced. Module scope, so it outlives
 * the screen: an award paid while Settings was up is still announced on the way
 * back, and one already announced is never replayed by a remount. Award ids come
 * from the store's one ever-increasing event counter.
 */
let announcedAwardId = 0;

/**
 * The play screen.
 *
 * It owns the geometry (board metrics, measured origins) and the effects layer,
 * then hands both to the drag system through context. Gameplay rules live in the
 * store and the engine — nothing here decides what a move does.
 */
export function GameScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const go = useRouterStore((s) => s.go);

  /**
   * Whether the tutorial card holds its space below the board. The board is
   * sized around it rather than covered by it — but the *amount* is a constant,
   * never a measurement (see `tutorialReserve`), and the card decides once per
   * run when to hand it back, so the board never resizes mid-clear or across a
   * revive.
   */
  const [tutorialVisible, setTutorialVisible] = useState(
    // Seeded, so a new player's first frame already leaves the card its room
    // rather than laying the board out full size and shrinking it a frame later.
    () => !usePlayerStore.getState().tutorialCompleted,
  );

  /**
   * Android needs a bigger gap than iOS, not the same one.
   *
   * On iOS the safe-area inset covers the notch and already carries slack below
   * it. On Android it is just the status-bar strip — about 24dp with no
   * breathing room — so the same additive padding leaves the back button
   * crowded right under the clock.
   */
  const paddingTop = insets.top + (Platform.OS === 'android' ? SPACING.md : SPACING.xs);
  const paddingBottom = Math.max(insets.bottom, SPACING.md);
  /** The height the board is budgeted against, with this padding charged to it. */
  const budgetHeight = layoutHeight(height, paddingTop, paddingBottom);

  /**
   * Very short screens cannot fit the card *and* a playable board, so there it
   * floats over the board's lower rows instead of taking space from it. Anywhere
   * with room, the board shrinks and the card sits clear of it — which is the
   * point of a card that says "drag a piece onto the board".
   */
  const reserveTutorialSpace = canReserveHeight(budgetHeight, TUTORIAL_CARD_HEIGHT);

  const metrics = useMemo(
    () =>
      computeBoardMetrics(width, budgetHeight, tutorialReserve(budgetHeight, tutorialVisible)),
    [width, budgetHeight, tutorialVisible],
  );

  const board = useGameStore((s) => s.board);
  const tray = useGameStore((s) => s.tray);
  const status = useGameStore((s) => s.status);
  const score = useGameStore((s) => s.score);
  const combo = useGameStore((s) => s.combo);
  const pulseMeter = useGameStore((s) => s.pulseMeter);
  const freezeCharges = useGameStore((s) => s.freezeCharges);
  const clearingCells = useGameStore((s) => s.clearingCells);
  const lastClear = useGameStore((s) => s.lastClear);
  const lastAward = useGameStore((s) => s.lastAward);
  const occupancyGrid = useGameStore((s) => s.occupancyGrid);
  const tension = useGameStore((s) => s.tension);
  const powerUps = useGameStore((s) => s.powerUps);
  const armedPowerUp = useGameStore((s) => s.armedPowerUp);
  const invalidNonce = useGameStore((s) => s.invalidNonce);

  const placePieceAt = useGameStore((s) => s.placePieceAt);
  const registerInvalidDrop = useGameStore((s) => s.registerInvalidDrop);
  const armPowerUp = useGameStore((s) => s.armPowerUp);
  const applyArmedPowerUp = useGameStore((s) => s.applyArmedPowerUp);
  const shuffleHand = useGameStore((s) => s.shuffleHand);
  const grantPowerUp = useGameStore((s) => s.grantPowerUp);
  const buyPowerUp = useGameStore((s) => s.buyPowerUp);

  const mode = useGameStore((s) => s.mode);
  const highScore = usePlayerStore((s) => s.highScores[mode]);
  const coins = usePlayerStore((s) => s.totalCoins);
  const reducedMotion = useSettingsStore((s) => s.reducedMotion);

  const canOfferRescue = useMonetizationStore((s) => s.canOfferRescue);
  const registerRescueOffer = useMonetizationStore((s) => s.registerRescueOffer);
  const setAdInFlight = useMonetizationStore((s) => s.setAdInFlight);

  /**
   * One-shot events already in the store when this screen mounts belong to an
   * earlier mount: opening Settings and coming back remounts the whole screen,
   * and every effect keyed on these used to fire again — the last clear's
   * shake, flash, beams, particles, flying points and callout, and the reject
   * shake, replayed for something minutes old and drawn before the board had
   * even been measured. (Awards are tracked by `announcedAwardId` instead.)
   */
  const [seen] = useState(() => {
    const s = useGameStore.getState();
    return { clearId: s.lastClear?.id ?? 0, invalidNonce: s.invalidNonce };
  });
  const freshClear = lastClear && lastClear.id !== seen.clearId ? lastClear : null;

  /**
   * The callout and the flying score outlive the turn that earned them. A drop
   * that clears nothing writes `lastClear: null` — routine mid-streak, since a
   * combo survives two quiet turns — and passing that straight through
   * unmounted both mid-animation. Held here rather than in the store so a
   * remount cannot replay an old one. Both fade themselves out.
   */
  const [callout, setCallout] = useState<ClearEvent | null>(null);
  if (freshClear && freshClear.points > 0 && freshClear.id !== callout?.id) {
    setCallout(freshClear);
  }
  /**
   * The badge holds its own event, replaced only by one that earns a badge: a
   * Bomb catching a power tile scores points (so it flies) but has no headline,
   * and handing it to the badge cut a live COMBO or TRIPLE off mid-animation.
   */
  const [badge, setBadge] = useState<ClearEvent | null>(null);
  if (freshClear && freshClear.id !== badge?.id && showsBadge(freshClear)) {
    setBadge(freshClear);
  }

  /**
   * The board as the next move will see it: cells mid-burst already gone.
   * `placePieceAt` lands a pending clear before it checks a move, so dead-piece
   * dimming and the "lines this drop completes" highlight must be judged against
   * this, not against the burst still on screen.
   */
  const settledBoard = useMemo<BoardGrid>(() => {
    if (clearingCells.length === 0) return board;
    const next = board.map((row) => row.slice());
    for (const cell of clearingCells) next[cell.row][cell.col] = null;
    return next;
  }, [board, clearingCells]);

  // ---------------------------------------------------------------- geometry
  const rootRef = useRef<View>(null);
  const gridRef = useRef<View>(null);
  const boardOrigin = useSharedValue({ x: 0, y: 0 });
  const rootOrigin = useSharedValue({ x: 0, y: 0 });
  /**
   * Window positions mirrored into React state as well as shared values: the
   * worklets need the shared values, and the effects layer needs plain numbers
   * it can read during render. Both only change on layout, never per frame.
   */
  const [rootWindow, setRootWindow] = useState({ x: 0, y: 0 });
  const [boardWindow, setBoardWindow] = useState({ x: 0, y: 0 });
  const [scoreWindow, setScoreWindow] = useState({ x: width / 2, y: 90 });

  const occupancy = useSharedValue<number[]>(occupancyGrid);
  useEffect(() => {
    occupancy.value = occupancyGrid;
  }, [occupancyGrid, occupancy]);

  const measureRoot = useCallback(() => {
    rootRef.current?.measureInWindow((x, y) => {
      rootOrigin.value = { x, y };
      setRootWindow((prev) => (prev.x === x && prev.y === y ? prev : { x, y }));
    });
  }, [rootOrigin]);

  /**
   * Where cell (0,0) is, in window coordinates.
   *
   * The grid's own position is measured relative to the screen root with
   * `measureLayout`, which ignores transforms. `measureInWindow` does not, and
   * the board's wrapper carries the clear shake — a re-measure that landed
   * mid-shake baked several points of it into every later drop.
   */
  const measureGrid = useCallback(() => {
    const root = rootRef.current;
    const grid = gridRef.current;
    if (!root || !grid) return;
    root.measureInWindow((rx, ry) => {
      rootOrigin.value = { x: rx, y: ry };
      setRootWindow((prev) => (prev.x === rx && prev.y === ry ? prev : { x: rx, y: ry }));
      grid.measureLayout(
        root,
        (left, top) => {
          const x = rx + left;
          const y = ry + top;
          boardOrigin.value = { x, y };
          setBoardWindow((prev) => (prev.x === x && prev.y === y ? prev : { x, y }));
        },
        () => undefined,
      );
    });
  }, [boardOrigin, rootOrigin]);

  // Re-measure on rotation / size change.
  useEffect(() => {
    const timer = setTimeout(measureGrid, 60);
    return () => clearTimeout(timer);
  }, [measureGrid, width, height]);

  // ------------------------------------------------------------------- drag
  const [shopOpen, setShopOpen] = useState(false);
  const [shopBusy, setShopBusy] = useState(false);

  const centerX = useSharedValue(0);
  const centerY = useSharedValue(0);
  const dragScale = useSharedValue(1);
  const wobble = useSharedValue(0);
  const active = useSharedValue(0);
  const session = useSharedValue(0);
  const owner = useSharedValue(0);
  const pieceId = useSharedValue('');
  const landed = useSharedValue<LandedPiece[]>([]);
  // Shared values keep their identity across renders, so this bag is stable —
  // which matters, because an unstable `motion` would rebuild every gesture.
  const motion = useMemo(
    () => ({ centerX, centerY, scale: dragScale, wobble, active, session, owner, pieceId, landed }),
    [centerX, centerY, dragScale, wobble, active, session, owner, pieceId, landed],
  );

  // The drag lives in a module store now, so it outlives this screen unless
  // cleared — leaving it set would show a ghost on the next run's first frame.
  useEffect(() => resetDrag, []);

  const handleDrop = useCallback(
    (id: string, row: number, col: number) => {
      const placed = placePieceAt(id, row, col);
      // The drag marked the piece's cells taken in the worklet's board mirror the
      // moment it was dropped. A refused move hands back the store's real one.
      if (!placed) occupancy.value = useGameStore.getState().occupancyGrid;
      return placed;
    },
    [placePieceAt, occupancy],
  );

  /**
   * Deliberately still enabled while a clear is animating. The store flushes
   * the pending clear when a new piece lands, so the player is never made to
   * wait out an animation before their next move.
   *
   * A boolean of its own so the drag context only changes when this does —
   * keyed on `status`, it changed identity twice per clear (to 'clearing' and
   * back) and re-rendered every tray piece both times for nothing.
   */
  const dragEnabled = (status === 'playing' || status === 'clearing') && !armedPowerUp;

  const dragValue = useMemo(
    () => ({
      metrics,
      rows: GAME_CONFIG.rows,
      columns: GAME_CONFIG.columns,
      boardOrigin,
      rootOrigin,
      occupancy,
      motion,
      onDrop: handleDrop,
      onInvalidDrop: registerInvalidDrop,
      enabled: dragEnabled,
    }),
    [metrics, boardOrigin, rootOrigin, occupancy, motion, handleDrop, registerInvalidDrop, dragEnabled],
  );

  /**
   * This screen is meaningless without a run. If it is ever shown with an idle
   * store — a hot reload in development recreates the store module and does
   * exactly that — bounce to Home rather than presenting an empty board with a
   * dead tray, which reads as a broken game. Home still offers CONTINUE, so a
   * saved session is not lost.
   */
  useEffect(() => {
    if (status === 'idle') go('home');
  }, [status, go]);

  // ---------------------------------------------------------------- effects
  const shake = useSharedValue(0);
  const flash = useSharedValue(0);

  useEffect(() => {
    if (!freshClear || reducedMotion) return;
    // Weight scales with how big the moment is, not just the combo counter: a
    // triple from one piece or a bomb should land harder than a single line.
    const lines = freshClear.linesCleared;
    const strength =
      freshClear.tier === 'dramatic' || lines >= 3
        ? 1
        : freshClear.power?.kind === 'bomb'
          ? 0.75
          : freshClear.tier === 'hype' || lines === 2
            ? 0.55
            : freshClear.power?.kind === 'lightning'
              ? 0.45
              : 0;
    if (strength > 0) {
      shake.value = withSequence(
        withTiming(strength, { duration: 45 }),
        withTiming(-strength, { duration: 55 }),
        withTiming(strength * 0.5, { duration: 55 }),
        withTiming(0, { duration: 60 }),
      );
    }
    if (freshClear.tier === 'dramatic' || freshClear.perfectClear || lines >= 3) {
      flash.value = withSequence(
        withTiming(freshClear.perfectClear ? 0.5 : 0.32, { duration: 90 }),
        withTiming(0, { duration: 260 }),
      );
    }
  }, [freshClear, reducedMotion, shake, flash]);

  useEffect(() => {
    if (invalidNonce === seen.invalidNonce || reducedMotion) return;
    shake.value = withSequence(
      withTiming(0.4, { duration: 40 }),
      withTiming(-0.4, { duration: 45 }),
      withTiming(0, { duration: 45 }),
    );
  }, [invalidNonce, reducedMotion, seen, shake]);

  useEffect(() => {
    if (!lastAward || lastAward.id <= announcedAwardId) return;
    announcedAwardId = lastAward.id;
    showToast(`Pulse full — free ${lastAward.kind} power-up!`, 'success');
  }, [lastAward]);

  const shakeStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: shake.value * 7 }, { translateY: shake.value * 3 }],
  }));
  /**
   * The same shake for the clear beams and the bomb ring. They sit in the
   * effects layer, outside the board, and without it they drifted 3–6pt off the
   * very rows and columns they were lighting, at their brightest moment.
   */
  const fxShakeStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: shake.value * 7 }, { translateY: shake.value * 3 }],
  }));
  const flashStyle = useAnimatedStyle(() => ({ opacity: flash.value }));

  /** Cell (0,0) of the grid, in effects-layer coordinates. */
  const gridOriginX = boardWindow.x - rootWindow.x;
  const gridOriginY = boardWindow.y - rootWindow.y;

  /** Burst origins in effects-layer coordinates. */
  const particlePoints = useMemo(() => {
    if (!freshClear) return [];
    return freshClear.cells.map((cell) => ({
      x: gridOriginX + cell.col * metrics.cellStride + metrics.cellSize / 2,
      y: gridOriginY + cell.row * metrics.cellStride + metrics.cellSize / 2,
    }));
  }, [freshClear, metrics, gridOriginX, gridOriginY]);

  const scoreAnchor = useMemo(
    () => ({ x: scoreWindow.x - rootWindow.x, y: scoreWindow.y - rootWindow.y }),
    [scoreWindow, rootWindow],
  );

  /** Where the callout's points take off from: the middle of what it cleared. */
  const flyOrigin = useMemo(() => {
    if (!callout || callout.cells.length === 0) return { x: 0, y: 0 };
    let sumX = 0;
    let sumY = 0;
    for (const cell of callout.cells) {
      sumX += gridOriginX + cell.col * metrics.cellStride + metrics.cellSize / 2;
      sumY += gridOriginY + cell.row * metrics.cellStride + metrics.cellSize / 2;
    }
    return {
      x: sumX / callout.cells.length - 40,
      y: sumY / callout.cells.length - 16,
    };
  }, [callout, metrics, gridOriginX, gridOriginY]);

  const modeConfig = getMode(mode);

  /**
   * No piece fits, but the run goes on because a held power-up still can — say
   * so, or a dimmed tray with nothing happening reads as a hung game. The same
   * rescue test the store uses to keep the run alive, checked first as it is
   * the cheap one.
   */
  const stuck = useMemo(
    () =>
      status === 'playing' &&
      modeConfig.powerUps &&
      tray.some((slot) => slot !== null) &&
      canStillAct(powerUps, settledBoard) &&
      isGameOver(settledBoard, tray),
    [status, modeConfig.powerUps, tray, settledBoard, powerUps],
  );
  useEffect(() => {
    if (stuck) showToast('No room left — use a power-up', 'warning');
  }, [stuck]);

  // ------------------------------------------------------------------ input
  const handleCellPress = useCallback(
    (coord: Coord) => {
      if (applyArmedPowerUp(coord)) return;
      // A miss leaves the power-up armed, so the next tap can still land. Any
      // other refusal (the run just ended) is not the player's aim.
      if (useGameStore.getState().status === 'playing') {
        showToast('Nothing to clear there', 'warning');
      }
    },
    [applyArmedPowerUp],
  );

  const handleSelectPowerUp = useCallback(
    (kind: PowerUpKind) => {
      if (kind === 'shuffle') {
        // The toolbar only offers Refresh when one is held, so a refusal is
        // never "none left": either no re-roll had a move in it (the hand and
        // the charge are kept), or the run is between turns.
        if (!shuffleHand()) {
          showToast(
            useGameStore.getState().status === 'playing'
              ? 'No better hand found'
              : 'Nothing to refresh right now',
            'warning',
          );
        }
        return;
      }
      armPowerUp(kind);
    },
    [armPowerUp, shuffleHand],
  );

  const goSettings = useCallback(() => go('settings'), [go]);
  const goHome = useCallback(() => {
    // Land whatever the last move still has pending first. Left behind, a
    // game over due in 300ms ended the run behind the Home screen — which was
    // still offering CONTINUE for the save it was about to delete.
    useGameStore.getState().settleNow();
    go('home');
  }, [go]);
  const handleScoreAnchor = useCallback(
    (x: number, y: number) =>
      setScoreWindow((prev) => (prev.x === x && prev.y === y ? prev : { x, y })),
    [],
  );

  /**
   * Only while the run is live. The run ends from 'clearing' — a dead settle or
   * a dead refresh — and on iOS a shop Modal still up at that moment stops the
   * game-over Modal presenting at all (UIKit will not present from a view
   * controller that is already presenting), leaving a dead board with no sheet.
   */
  const openShop = useCallback(() => {
    // A plain line clear lands first, as a placement would, so the shop is not
    // dead for a third of a second after every clear. Still 'clearing' after
    // that only if the run is ending.
    useGameStore.getState().landPendingClear();
    if (useGameStore.getState().status === 'playing') setShopOpen(true);
  }, []);
  // Closed as soon as the run stops being live. A power-up burst can settle into
  // a game over while a shop opened mid-burst is still up, and it must not
  // linger into the game-over sheet or reappear over the next run.
  if (shopOpen && status !== 'playing') setShopOpen(false);

  const handleRescue = useCallback(async () => {
    if (shopBusy) return;
    setShopBusy(true);
    setAdInFlight(true);
    const kind: PowerUpKind = Math.random() < 0.5 ? 'bomb' : 'lightning';
    /**
     * The offer is spent inside the reward callback, not before the request.
     * `showRewarded` returns 'unavailable' without presenting anything when
     * there is no fill, no consent, or the null provider is live — and this is
     * the only rescue offer of the session, so charging for it up front left the
     * button permanently disabled having granted nothing. Matches GameOverSheet,
     * and `showRewarded`'s own idempotency guard keeps it to once per ad.
     */
    const result = await showRewarded('rescue_powerup', () => {
      registerRescueOffer();
      grantPowerUp(kind);
    });
    setAdInFlight(false);
    setShopBusy(false);
    if (result.earned) showToast(`${kind === 'bomb' ? 'Bomb' : 'Bolt'} added!`, 'success');
    else if (result.message) showToast(result.message, 'warning');
  }, [grantPowerUp, registerRescueOffer, setAdInFlight, shopBusy]);

  const handleBuy = useCallback(
    (kind: PowerUpKind, quantity: number) => {
      if (buyPowerUp(kind, quantity)) {
        showToast(`${quantity}× ${kind} added`, 'success');
      } else {
        showToast('Not enough coins', 'warning');
      }
    },
    [buyPowerUp],
  );

  useEffect(() => {
    startMusic();
  }, []);

  /**
   * Where the board actually sits, measured rather than estimated.
   *
   * This was `insets.top + (isCompact ? 84 : 104)` — a hard-coded guess at the
   * header height that went stale every time the chrome above the board changed,
   * and silently, because nothing references it. `gridRef` measures the *inner*
   * grid, so step back out by the board padding to get the board's own top. The
   * old estimate survives only as the pre-measurement fallback, so the badge
   * cannot anchor at the top of the screen on the first frame.
   */
  const boardTop =
    boardWindow.y > 0
      ? boardWindow.y - rootWindow.y - metrics.padding
      : insets.top + (metrics.isCompact ? 84 : 104);

  return (
    <View
      ref={rootRef}
      onLayout={measureRoot}
      collapsable={false}
      style={[styles.root, { backgroundColor: theme.colors.background }]}
    >
      <AnimatedBackdrop tension={tension} animated={false} reducedMotion={reducedMotion} />

      <DragProvider value={dragValue}>
        <View style={[styles.content, { paddingTop, paddingBottom }]} pointerEvents="box-none">
          <ScoreHud
            score={score}
            highScore={highScore}
            coins={coins}
            reducedMotion={reducedMotion}
            onSettings={goSettings}
            onHome={goHome}
            onScoreAnchor={handleScoreAnchor}
          />

          {/*
            Re-measures on its own layout too: the board is centred in here, so
            it moves whenever the column below it changes height — without the
            grid inside it changing size, which is all the grid's own onLayout
            can see.
          */}
          <Animated.View onLayout={measureGrid} style={[styles.boardWrap, shakeStyle]}>
            <Board
              board={board}
              settledBoard={settledBoard}
              clearingCells={clearingCells}
              metrics={metrics}
              tension={tension}
              armedPowerUp={armedPowerUp}
              reducedMotion={reducedMotion}
              onGridLayout={measureGrid}
              onCellPress={handleCellPress}
              gridRef={gridRef}
            />
          </Animated.View>

          <View style={styles.lower}>
            <TutorialOverlay onVisibleChange={setTutorialVisible} overlay={!reserveTutorialSpace} />
            {/*
              Classic shows only the combo — no Pulse meter to fill and no
              toolbar to fill it for. The board gets the space instead.
            */}
            {modeConfig.pulseMeter ? (
              <PulseMeter
                value={pulseMeter}
                combo={combo}
                freezeCharges={freezeCharges}
                reducedMotion={reducedMotion}
              />
            ) : (
              <ComboStrip combo={combo} />
            )}
            <PieceTray tray={tray} board={settledBoard} metrics={metrics} />
            {modeConfig.powerUps ? (
              <PowerUpBar
                inventory={powerUps}
                armed={armedPowerUp}
                onSelect={handleSelectPowerUp}
                onOpenShop={openShop}
              />
            ) : null}
          </View>
        </View>

        {/* Effects sit above the board but below modals, and never take touches. */}
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: 'absolute',
                left: gridOriginX,
                top: gridOriginY,
                width: GAME_CONFIG.columns * metrics.cellStride - metrics.gap,
                height: GAME_CONFIG.rows * metrics.cellStride - metrics.gap,
              },
              fxShakeStyle,
            ]}
          >
            <ClearFx
              event={freshClear}
              cellSize={metrics.cellSize}
              stride={metrics.cellStride}
              gap={metrics.gap}
              lineColor={theme.colors.accent}
              boltColor={theme.colors.accent}
              blastColor={theme.colors.warning}
              reducedMotion={reducedMotion}
            />
          </Animated.View>
          <ParticleField
            nonce={freshClear?.id ?? 0}
            points={particlePoints}
            colors={theme.particles}
            intensity={
              freshClear?.tier === 'dramatic' || (freshClear?.linesCleared ?? 0) >= 3
                ? 1.6
                : freshClear?.tier === 'hype' ||
                    freshClear?.linesCleared === 2 ||
                    freshClear?.power?.kind === 'bomb'
                  ? 1.25
                  : 1
            }
            enabled={!reducedMotion}
          />
          <ScoreFly
            nonce={callout?.id ?? 0}
            points={callout?.points ?? 0}
            x={flyOrigin.x}
            y={flyOrigin.y}
            targetX={scoreAnchor.x - 30}
            targetY={scoreAnchor.y}
            emphasis={callout?.tier === 'dramatic' ? 1 : 0}
            reducedMotion={reducedMotion}
          />
          <View style={{ position: 'absolute', top: boardTop, left: 0, right: 0, height: metrics.boardSize }}>
            <ComboBadge
              nonce={badge?.id ?? 0}
              combo={badge?.combo ?? combo}
              tier={badge?.tier ?? 'none'}
              lines={badge?.linesCleared ?? 0}
              perfectClear={badge?.perfectClear ?? false}
              reducedMotion={reducedMotion}
            />
          </View>
          <Animated.View
            style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.accent }, flashStyle]}
          />
        </View>

        <DragLayer />
      </DragProvider>

      {modeConfig.powerUps ? (
        <PowerUpShopSheet
          visible={shopOpen}
          onClose={() => setShopOpen(false)}
          inventory={powerUps}
          coins={coins}
          onBuy={handleBuy}
          onWatchAd={handleRescue}
          adAvailable={canOfferRescue()}
          busy={shopBusy}
        />
      ) : null}

      {status === 'gameover' ? <GameOverSheet /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.md,
  },
  /**
   * Grows to fill whatever the HUD and tray leave over, keeping the board
   * optically centred. Without this, Classic — which has no Pulse meter and no
   * toolbar — left the freed space as one dead band above the tray.
   */
  boardWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  lower: { alignSelf: 'stretch', alignItems: 'center', gap: SPACING.sm },
});
