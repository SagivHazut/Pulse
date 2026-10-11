import { create } from 'zustand';

import {
  ANIMATION,
  GAME_CONFIG,
  GENERATION_CONFIG,
  POWER_BLOCK_CONFIG,
  PULSE_METER,
  SAVE_VERSION,
} from '../constants/config';
import { createEmptyBoard, occupancy, toOccupancyGrid } from '../game/engine/board';
import { isGameOver } from '../game/engine/placement';
import { reviveBoard } from '../game/engine/revive';
import { resolveTurn, type ResolvedTurn } from '../game/engine/turn';
import { generatePieces } from '../game/generators/pieceGenerator';
import { DEFAULT_MODE, getMode } from '../game/modes';
import {
  applyPowerUp,
  canStillAct,
  consumePowerUp,
  emptyInventory,
  POWER_UP_KINDS,
} from '../game/powerups/powerups';
import { powerUpPrice } from '../game/powerups/shop';
import { calculateScore, comboTier, type ComboTier } from '../game/scoring/scoring';
import {
  bankRun,
  EMPTY_BANKED_RUN,
  runDelta,
  type BankedRun,
} from '../game/runBanking';
import { boardTension } from '../game/tension';
import { track } from '../services/analytics';
import {
  playClearSfx,
  playComboSfx,
  playSfx,
  setMusicTension,
} from '../services/audio';
import { haptics } from '../services/haptics';
import { clearSession, saveSession } from '../services/storage/session';
import { useMonetizationStore } from './useMonetizationStore';
import { usePlayerStore, type RunRewards } from './usePlayerStore';
import type {
  Board,
  Coord,
  GameMode,
  Piece,
  PowerTrigger,
  PowerUpKind,
  SavedSession,
  TraySlot,
} from '../types';

export type GameStatus = 'idle' | 'playing' | 'clearing' | 'gameover';

/** One-shot visual event consumed by the effects layer. */
export type ClearEvent = {
  id: number;
  cells: Coord[];
  /** The full rows and columns that cleared, so the effect can sweep each one. */
  lines: { rows: number[]; cols: number[] };
  /**
   * Set when a player-triggered power-up caused this clear rather than a
   * placement, so the effect can draw a bomb blast or a bolt instead.
   */
  power: { kind: 'bomb' | 'lightning'; row: number; col: number } | null;
  linesCleared: number;
  combo: number;
  tier: ComboTier;
  triggers: PowerTrigger[];
  points: number;
  perfectClear: boolean;
};

export type PowerUpAwardEvent = { id: number; kind: PowerUpKind };

type GameState = {
  status: GameStatus;
  /** Which mode this run is being played in. Fixed for the life of the run. */
  mode: GameMode;
  board: Board;
  tray: TraySlot[];
  /** Flat 0/1 mirror of the board for the drag worklet. */
  occupancyGrid: number[];

  score: number;
  combo: number;
  bestComboThisRun: number;
  turnsSinceClear: number;
  freezeCharges: number;
  pulseMeter: number;
  linesClearedThisRun: number;
  revivesUsed: number;
  round: number;
  powerUps: Record<PowerUpKind, number>;
  handsSincePower: number;

  tension: number;
  hadPerfectClear: boolean;
  usedPowerBlock: boolean;
  startedAt: number;

  /** Cells mid-burst. They stay rendered until the animation finishes. */
  clearingCells: Coord[];
  lastClear: ClearEvent | null;
  lastAward: PowerUpAwardEvent | null;
  armedPowerUp: PowerUpKind | null;
  invalidNonce: number;
  /** Result of the finished run, banked by `endRun`. Read by the game-over sheet. */
  runRewards: RunRewards | null;
  /**
   * What has already been credited to the profile for this run. A rewarded revive
   * resumes the same run, so it ends — and banks — more than once.
   */
  banked: BankedRun;

  startNewGame(mode?: GameMode): void;
  resumeFrom(session: SavedSession): void;
  placePieceAt(pieceId: string, row: number, col: number): boolean;
  registerInvalidDrop(): void;
  armPowerUp(kind: PowerUpKind | null): void;
  applyArmedPowerUp(target: Coord): boolean;
  shuffleHand(): boolean;
  grantPowerUp(kind: PowerUpKind, amount?: number): void;
  /** Spend coins on power-ups. Returns false if the mode, funds or input say no. */
  buyPowerUp(kind: PowerUpKind, quantity: number): boolean;
  reviveRun(): void;
  endRun(): void;
  persist(): void;
  /**
   * Land whatever this turn still has pending — a clear mid-burst or a game over
   * waiting out its delay — and save. Call before the run leaves the screen or
   * the app goes to the background, so neither can strand it.
   */
  settleNow(): void;
  /**
   * Land a placement's pending clear now, as `placePieceAt` does. Unlike
   * `settleNow`, never lands a pending game over and never saves.
   */
  landPendingClear(): void;
  clearGame(): void;
};

let clearTimer: ReturnType<typeof setTimeout> | null = null;
/** The second beat of the current turn, if it has not run yet. */
let pendingSettle: (() => void) | null = null;
/**
 * The delay between a dead position and `endRun`. Tracked so it can be cancelled
 * and landed early: untracked, it fired into whatever came next — banking the run
 * behind the Home screen after the player had already left, while Home still
 * offered CONTINUE for the save it was about to delete.
 */
let gameOverTimer: ReturnType<typeof setTimeout> | null = null;
let eventId = 0;

function cancelPendingTimers() {
  if (clearTimer) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  pendingSettle = null;
  if (gameOverTimer) {
    clearTimeout(gameOverTimer);
    gameOverTimer = null;
  }
}

/**
 * Run the pending second beat immediately instead of waiting for its timer.
 *
 * Called when the player places another piece, fires a power-up or a Refresh, or
 * leaves the run while a clear is still animating. The alternative — ignoring
 * input until the animation finishes — makes the game feel stuck for a third of
 * a second on every clear, which is exactly the kind of wait the design brief
 * rules out. Cutting a burst short is the better trade.
 */
function flushPendingClear() {
  if (clearTimer) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  const settle = pendingSettle;
  pendingSettle = null;
  settle?.();
}

/**
 * Land the game-over beat after its delay, unless something else ended or
 * replaced the run first. The caller has already set `status: 'clearing'`.
 */
function scheduleGameOver() {
  if (gameOverTimer) clearTimeout(gameOverTimer);
  gameOverTimer = setTimeout(landGameOver, ANIMATION.gameOverDelayMs);
}

/**
 * The game-over beat: end the run — unless it is no longer over.
 *
 * The position was dead when the delay started, but the inventory can still grow
 * during it: a purchase from a shop opened while a burst was in flight (the burst
 * is what ended the run), or the Pulse award of a burst a dead Refresh landed
 * inside. Ending the run then threw that power-up away — and the coins spent on
 * it, since the next run starts with an empty inventory. A burst still pending is
 * landed first for the same reason: its award may be what keeps the run going.
 */
function landGameOver() {
  if (gameOverTimer) {
    clearTimeout(gameOverTimer);
    gameOverTimer = null;
  }
  if (pendingSettle) flushPendingClear();
  const s = useGameStore.getState();
  if (s.status !== 'clearing') return;
  if (isRunOver(s.mode, s.board, s.tray, s.powerUps)) {
    s.endRun();
    return;
  }
  useGameStore.setState({ status: 'playing' });
  useGameStore.getState().persist();
}

function freshHand(
  board: Board,
  round: number,
  handsSincePower: number,
  mode: GameMode,
): Piece[] {
  return generatePieces(board, {
    round,
    // Classic never deals power tiles at all; Pulse still honours the cooldown.
    allowPower:
      getMode(mode).powerTiles && handsSincePower >= POWER_BLOCK_CONFIG.cooldownHands,
  });
}

/**
 * Is the run over? A dead tray alone is not enough in a mode with power-ups: a
 * held Bomb, Bolt or Refresh is still a legal move. Ending the run there threw
 * away the very tool meant to rescue it — and the next run starts with an empty
 * inventory, so power-ups bought with coins were lost too.
 */
function isRunOver(
  mode: GameMode,
  board: Board,
  tray: readonly TraySlot[],
  powerUps: Record<PowerUpKind, number>,
): boolean {
  if (!isGameOver(board, tray)) return false;
  return !(getMode(mode).powerUps && canStillAct(powerUps, board));
}

/**
 * The Pulse meter filled: pay out one free power-up. Silent — the caller plays
 * {@link playAwardFeedback} after its `set`, in a task of its own.
 */
function payPulseAward(powerUps: Record<PowerUpKind, number>): {
  powerUps: Record<PowerUpKind, number>;
  award: PowerUpAwardEvent;
} {
  const kind = POWER_UP_KINDS[Math.floor(Math.random() * POWER_UP_KINDS.length)];
  return {
    powerUps: { ...powerUps, [kind]: powerUps[kind] + 1 },
    award: { id: (eventId += 1), kind },
  };
}

function playAwardFeedback(): void {
  playSfx('power');
  haptics.success();
}

/** Sounds already started this turn. */
type PlayedSfx = { bomb: boolean; lightning: boolean; power: boolean };

/** `playComboSfx` layers 'power' over the combo sample from this level up. */
const COMBO_POWER_LAYER_FROM = 5;

/**
 * Each trigger sound plays at most once per turn, counting what the turn has
 * already played. 'power' used to play once per non-area trigger and again in
 * the combo layer; with two players per pool the third restarted one mid-sound,
 * and every extra `play()` is a blocking native call before the next frame.
 */
function playTriggerFeedback(
  triggers: readonly PowerTrigger[],
  played: PlayedSfx = { bomb: false, lightning: false, power: false },
): void {
  for (const trigger of triggers) {
    if (trigger.type === 'bomb' || trigger.type === 'lightning') {
      if (played[trigger.type]) continue;
      played[trigger.type] = true;
      playSfx(trigger.type);
      haptics.heavy();
    } else if (!played.power) {
      played.power = true;
      playSfx('power');
    }
  }
}

/**
 * Sounds, haptics and analytics for a placed piece. Run in its own task after
 * beat 1 is committed: each sound is a synchronous native call (blocking on
 * Android), and stacked in front of the `set` they held back the frame that
 * shows the piece landing — on combo turns, several of them.
 */
function playTurnFeedback(result: ResolvedTurn): void {
  playSfx('place');
  haptics.light();

  if (result.linesCleared > 0) {
    playClearSfx(result.linesCleared, result.combo);
    haptics.medium();
    if (result.combo >= 2) {
      playComboSfx(result.combo);
      haptics.combo(result.combo);
    }
    track('line_clear', { lines: result.linesCleared, combo: result.combo });
    if (result.combo >= 2) track('combo_level', { combo: result.combo });
  }
  if (result.triggers.length > 0) {
    playTriggerFeedback(result.triggers, {
      bomb: false,
      lightning: false,
      power: result.linesCleared > 0 && result.combo >= COMBO_POWER_LAYER_FROM,
    });
    track('power_block_triggered', {
      types: result.triggers.map((t) => t.type).join(','),
    });
  }
}

export const useGameStore = create<GameState>((set, get) => ({
  status: 'idle',
  mode: DEFAULT_MODE,
  board: createEmptyBoard(),
  tray: [],
  occupancyGrid: toOccupancyGrid(createEmptyBoard()),

  score: 0,
  combo: 0,
  bestComboThisRun: 0,
  turnsSinceClear: 0,
  freezeCharges: 0,
  pulseMeter: 0,
  linesClearedThisRun: 0,
  revivesUsed: 0,
  round: 0,
  powerUps: emptyInventory(),
  handsSincePower: POWER_BLOCK_CONFIG.cooldownHands,

  tension: 0,
  hadPerfectClear: false,
  usedPowerBlock: false,
  startedAt: Date.now(),

  clearingCells: [],
  lastClear: null,
  lastAward: null,
  armedPowerUp: null,
  invalidNonce: 0,
  runRewards: null,
  banked: EMPTY_BANKED_RUN,

  startNewGame(mode) {
    cancelPendingTimers();
    const runMode = mode ?? get().mode;
    const board = createEmptyBoard(GAME_CONFIG.rows, GAME_CONFIG.columns);
    const tray = freshHand(board, 0, POWER_BLOCK_CONFIG.cooldownHands, runMode);

    setMusicTension(0);
    track('game_started', { mode: runMode });

    set({
      status: 'playing',
      mode: runMode,
      board,
      tray,
      occupancyGrid: toOccupancyGrid(board),
      score: 0,
      combo: 0,
      bestComboThisRun: 0,
      turnsSinceClear: 0,
      freezeCharges: 0,
      pulseMeter: 0,
      linesClearedThisRun: 0,
      revivesUsed: 0,
      round: 1,
      powerUps: emptyInventory(),
      handsSincePower: 0,
      tension: 0,
      hadPerfectClear: false,
      usedPowerBlock: false,
      startedAt: Date.now(),
      clearingCells: [],
      lastClear: null,
      lastAward: null,
      armedPowerUp: null,
      runRewards: null,
      banked: EMPTY_BANKED_RUN,
    });
    /**
     * The per-run ad caps belong to the run, not to the screen that started it.
     * Resetting them here covers NEW GAME from the game-over sheet, which used
     * to leave `revivesUsedThisRun` at its old value — silently removing the
     * revive offer, the largest rewarded placement, for the rest of the session.
     */
    useMonetizationStore.getState().beginRun();
    get().persist();
  },

  resumeFrom(session) {
    cancelPendingTimers();
    const tension = boardTension(session.board);
    setMusicTension(tension);
    track('game_resumed', { score: session.score, mode: session.mode });

    set({
      status: 'playing',
      mode: session.mode,
      board: session.board,
      tray: session.tray,
      occupancyGrid: toOccupancyGrid(session.board),
      score: session.score,
      combo: session.combo,
      bestComboThisRun: session.bestComboThisRun,
      turnsSinceClear: session.turnsSinceClear,
      freezeCharges: session.freezeCharges,
      pulseMeter: session.pulseMeter,
      linesClearedThisRun: session.linesClearedThisRun,
      revivesUsed: session.revivesUsed,
      round: session.round,
      powerUps: session.powerUps,
      /**
       * Restored, not reset, for the same reason as `banked`: CONTINUE silently
       * dropped Spotless and Charged for a run that had already earned them,
       * and quitting to Home cleared the power-tile cooldown.
       */
      handsSincePower: session.handsSincePower ?? POWER_BLOCK_CONFIG.cooldownHands,
      tension,
      hadPerfectClear: session.hadPerfectClear ?? false,
      usedPowerBlock: session.usedPowerBlock ?? false,
      startedAt: Date.now(),
      clearingCells: [],
      lastClear: null,
      lastAward: null,
      armedPowerUp: null,
      runRewards: null,
      /**
       * A revived run is persisted while still in flight, so the save may
       * already carry what it was paid. Zeroing it here would re-pay the whole
       * run on the next game over.
       */
      banked: session.banked ?? EMPTY_BANKED_RUN,
    });
    // Seeded from the save, so quitting and resuming cannot refill the revive
    // budget of a run that has already spent it.
    useMonetizationStore.getState().beginRun(session.revivesUsed);
  },

  /**
   * The core turn. Runs in two beats so the player sees blocks land before they
   * burst:
   *   1. now — board shows the placed piece, cleared cells flagged as bursting
   *   2. +clearTotalMs — cleared cells removed, hand refilled, game-over checked
   */
  placePieceAt(pieceId, row, col) {
    // Land the previous beat first so a fast player is never blocked by an
    // animation that is still playing. Keyed on there *being* a pending beat,
    // not on `status`: a power-up burst leaves the status at 'playing', so a
    // status check missed it and this would then overwrite `clearTimer` without
    // cancelling the timer it pointed at.
    if (pendingSettle) flushPendingClear();

    const state = get();
    if (state.status !== 'playing') return false;

    const index = state.tray.findIndex((slot) => slot?.id === pieceId);
    const piece = index >= 0 ? state.tray[index] : null;
    if (!piece) return false;

    let result;
    try {
      result = resolveTurn({
        board: state.board,
        piece,
        row,
        col,
        combo: state.combo,
        turnsSinceClear: state.turnsSinceClear,
        freezeCharges: state.freezeCharges,
        pulseMeter: state.pulseMeter,
      });
    } catch {
      // Placement was invalid despite the preview — treat as a rejected drop.
      get().registerInvalidDrop();
      return false;
    }

    const tray = state.tray.slice();
    tray[index] = null;

    const score = state.score + result.score.total;
    const bestComboThisRun = Math.max(state.bestComboThisRun, result.combo);
    const linesClearedThisRun = state.linesClearedThisRun + result.linesCleared;

    const clearEvent: ClearEvent | null =
      result.clearedCells.length > 0
        ? {
            id: (eventId += 1),
            cells: result.clearedCells,
            lines: { rows: result.lines.rows, cols: result.lines.cols },
            power: null,
            linesCleared: result.linesCleared,
            combo: result.combo,
            tier: comboTier(result.combo),
            triggers: result.triggers,
            points: result.score.total,
            perfectClear: result.perfectClear,
          }
        : null;

    set({
      status: result.clearedCells.length > 0 ? 'clearing' : 'playing',
      // Beat 1: everything visible, nothing removed yet.
      board: result.placedBoard,
      tray,
      /**
       * The drag worklet validates drops against this, and the next placement
       * lands this clear before it checks its move — so publish the board that
       * move will actually be checked against. The pre-clear board refused any
       * drop onto a line still bursting, with error feedback, although the
       * engine would have accepted it.
       */
      occupancyGrid: toOccupancyGrid(result.board),
      score,
      combo: result.combo,
      bestComboThisRun,
      turnsSinceClear: result.turnsSinceClear,
      freezeCharges: result.freezeCharges,
      pulseMeter: result.pulseMeter,
      linesClearedThisRun,
      clearingCells: result.clearedCells,
      lastClear: clearEvent,
      hadPerfectClear: state.hadPerfectClear || result.perfectClear,
      usedPowerBlock: state.usedPowerBlock || result.triggers.length > 0,
      armedPowerUp: null,
    });

    // A separate task, not a microtask: React Native only sends the commit to
    // the UI thread once every microtask has drained, so a microtask would
    // still hold the frame back.
    setTimeout(() => playTurnFeedback(result), 0);

    const settle = () => {
      clearTimer = null;
      pendingSettle = null;
      const s = get();
      if (s.status === 'idle' || s.status === 'gameover') return;

      const board = result.board;
      let nextTray = s.tray;
      let round = s.round;
      let handsSincePower = s.handsSincePower;

      if (nextTray.every((slot) => slot === null)) {
        round += 1;
        nextTray = freshHand(board, round, handsSincePower, s.mode);
        const dealtPower = nextTray.some(
          (slot) => slot?.cells.some((c) => c.power !== null) ?? false,
        );
        handsSincePower = dealtPower ? 0 : handsSincePower + 1;
      }

      // Pulse meter completion pays out a free power-up — Pulse mode only.
      let powerUps = s.powerUps;
      /**
       * Written only when this turn pays one. A one-shot event, and it used to
       * be nulled every turn so a remount would not announce it again — GameScreen
       * now tracks which awards it has announced, and nulling here erased an
       * award a flushed beat had paid a moment earlier in the same task, before
       * any toast could show it.
       */
      let award: PowerUpAwardEvent | null = null;
      if (result.pulseFull && getMode(s.mode).pulseMeter) {
        ({ powerUps, award } = payPulseAward(powerUps));
      }

      const tension = boardTension(board);
      setMusicTension(tension);
      if (tension >= 1 && s.tension < 1) track('near_fail', { score: s.score });

      // After the award, so a power-up paid out on this very turn can rescue it.
      const over = isRunOver(s.mode, board, nextTray, powerUps);

      set({
        status: over ? 'clearing' : 'playing',
        board,
        tray: nextTray,
        occupancyGrid: toOccupancyGrid(board),
        clearingCells: [],
        round,
        handsSincePower,
        powerUps,
        ...(award ? { lastAward: award } : {}),
        tension,
      });
      if (award) setTimeout(playAwardFeedback, 0);

      if (over) {
        scheduleGameOver();
      } else {
        get().persist();
      }
    };

    if (result.clearedCells.length > 0) {
      pendingSettle = settle;
      clearTimer = setTimeout(settle, ANIMATION.clearTotalMs);
    } else {
      settle();
    }

    return true;
  },

  registerInvalidDrop() {
    playSfx('invalid');
    haptics.error();
    set({ invalidNonce: get().invalidNonce + 1 });
  },

  armPowerUp(kind) {
    const s = get();
    if (!getMode(s.mode).powerUps) return;
    if (kind && s.powerUps[kind] <= 0) return;
    playSfx('tap');
    haptics.selection();
    set({ armedPowerUp: s.armedPowerUp === kind ? null : kind });
  },

  applyArmedPowerUp(target) {
    /**
     * Same policy as `placePieceAt`: never make the player wait out a line
     * clear. Only a placement's clear (status 'clearing') is landed here — its
     * board still holds the lines about to go, so the blast would be aimed at
     * cells that are already leaving. A burst in flight leaves the status at
     * 'playing' and is landed below, only on a hit, so a miss cannot cut it short.
     */
    if (get().status === 'clearing' && pendingSettle) flushPendingClear();

    const s = get();
    const kind = s.armedPowerUp;
    if (!getMode(s.mode).powerUps) return false;
    if (!kind || kind === 'shuffle' || s.status !== 'playing') return false;
    if (s.powerUps[kind] <= 0) return false;

    const result = applyPowerUp(s.board, kind, target);
    if (result.clearedCells.length === 0) {
      // Nothing to hit — don't charge the player for it, and leave it armed so
      // the next tap can still land. Disarming here made the retry the toast
      // invites do nothing; the toolbar slot still toggles it off.
      return false;
    }

    // Land any burst still in flight before starting ours, so its timer can
    // never fire into this one and wipe it mid-animation.
    flushPendingClear();
    // Read again after the flush: the burst it landed may have paid a Pulse award.
    const now = get();
    const inventory = consumePowerUp(now.powerUps, kind);
    if (!inventory) return false;

    /**
     * Power tiles caught in the blast fire exactly as they do in a line clear:
     * Freeze banks a charge, Pulse fills the meter, each scores its bonus and
     * counts for the Charged achievement. The toolbar used to delete them
     * unfired, so the same tile did something or nothing depending on what hit it.
     */
    let freezeCharges = now.freezeCharges;
    let pulseMeter = now.pulseMeter;
    for (const trigger of result.triggers) {
      if (trigger.type === 'freeze') freezeCharges += 1;
      if (trigger.type === 'pulse') pulseMeter = PULSE_METER.full;
    }
    const pulseFull = pulseMeter >= PULSE_METER.full;
    if (pulseFull) pulseMeter = 0;
    const points = calculateScore({
      tilesPlaced: 0,
      linesCleared: 0,
      combo: now.combo,
      triggers: result.triggers,
      perfectClear: false,
    }).total;
    const tension = boardTension(result.board);
    setMusicTension(tension);

    set({
      board: result.board,
      occupancyGrid: toOccupancyGrid(result.board),
      powerUps: inventory,
      armedPowerUp: null,
      clearingCells: result.clearedCells,
      tension,
      score: now.score + points,
      freezeCharges,
      pulseMeter,
      usedPowerBlock: now.usedPowerBlock || result.triggers.length > 0,
      lastClear: {
        id: (eventId += 1),
        cells: result.clearedCells,
        lines: { rows: [], cols: [] },
        power: { kind, row: target.row, col: target.col },
        linesCleared: 0,
        combo: now.combo,
        tier: 'none',
        triggers: result.triggers,
        points,
        perfectClear: false,
      },
    });

    // In a task of its own, after the burst's frame, as a placement's feedback
    // is (see `playTurnFeedback`): with power tiles caught in the blast this is
    // several blocking native calls.
    const triggers = result.triggers;
    const cells = result.clearedCells.length;
    setTimeout(() => {
      playSfx(kind === 'bomb' ? 'bomb' : 'lightning');
      haptics.heavy();
      track('power_up_used', { kind, cells });
      if (triggers.length > 0) {
        playTriggerFeedback(triggers, {
          bomb: kind === 'bomb',
          lightning: kind === 'lightning',
          power: false,
        });
        track('power_block_triggered', { types: triggers.map((t) => t.type).join(',') });
      }
    }, 0);

    /**
     * Routed through the same two-beat slot a placement uses, rather than a bare
     * `setTimeout`. An untracked timer is invisible to `cancelPendingTimers` and
     * to `flushPendingClear`, so using a bomb and then immediately placing a
     * line-clearing piece let the bomb's timer fire into the *next* turn and wipe
     * its `clearingCells` mid-burst — the clear animation just stopped.
     */
    const settleBurst = () => {
      clearTimer = null;
      pendingSettle = null;
      const s = get();
      if (s.status === 'idle' || s.status === 'gameover') return;

      // Paid on the second beat, as a placement's award is.
      let powerUps = s.powerUps;
      let award: PowerUpAwardEvent | null = null;
      if (pulseFull && getMode(s.mode).pulseMeter) {
        ({ powerUps, award } = payPulseAward(powerUps));
      }

      /**
       * The blast may have spent the last power-up without opening room for any
       * piece in hand. Leaving that at 'playing' is a soft lock: every drop is
       * refused, `endRun` never runs, and the dead board is saved for CONTINUE.
       */
      const over = s.status === 'playing' && isRunOver(s.mode, s.board, s.tray, powerUps);

      set({
        clearingCells: [],
        powerUps,
        // Only when there is one: a placement's settle flushed just before may
        // have set an award of its own.
        ...(award ? { lastAward: award } : {}),
        ...(over ? { status: 'clearing' as const } : {}),
      });
      if (award) setTimeout(playAwardFeedback, 0);

      if (over) {
        scheduleGameOver();
      } else {
        get().persist();
      }
    };
    pendingSettle = settleBurst;
    clearTimer = setTimeout(settleBurst, ANIMATION.clearTotalMs);
    return true;
  },

  shuffleHand() {
    if (!getMode(get().mode).powerUps) return false;
    /**
     * Never make the player wait out a line clear (`placePieceAt` lands it too)
     * — but only with pieces on screen to refresh. An empty tray means the next
     * hand has not been dealt yet, and re-rolling it would spend a Refresh on
     * pieces the player never saw. Keyed on 'clearing', not on a pending beat
     * alone: a burst leaves the status at 'playing', and a Refresh has no reason
     * to cut it short.
     */
    if (
      get().status === 'clearing' &&
      pendingSettle &&
      get().tray.some((slot) => slot !== null)
    ) {
      flushPendingClear();
    }

    const s = get();
    if (s.status !== 'playing') return false;
    const inventory = consumePowerUp(s.powerUps, 'shuffle');
    if (!inventory) return false;

    const remaining = s.tray.filter((slot) => slot !== null).length;
    if (remaining === 0) return false;

    /**
     * Above `fairnessOccupancyCeiling` the generator stops guaranteeing that a
     * piece fits — and a near-full board is exactly when a player reaches for
     * Refresh. Re-roll a few times before conceding: the guarantee is dropped,
     * but nothing says we have to hand out the first dead hand we drew.
     */
    let tray = s.tray;
    let found = false;
    for (let attempt = 0; attempt < GENERATION_CONFIG.fairnessAttempts; attempt += 1) {
      const fresh = generatePieces(s.board, { round: s.round, handSize: remaining });
      let cursor = 0;
      tray = s.tray.map((slot) => (slot === null ? null : (fresh[cursor++] ?? slot)));
      if (!isGameOver(s.board, tray)) {
        found = true;
        break;
      }
    }

    /**
     * No live re-roll. A hand that still has a move is kept, and so is the
     * charge: handing out the last dead roll turned a playable position into a
     * loss and charged the Refresh for it. Only a hand that is already dead —
     * open only because a power-up is held — takes the dead roll, which is no
     * worse than what the player had.
     */
    if (!found && !isGameOver(s.board, s.tray)) return false;

    playSfx('power');
    haptics.medium();
    track('power_up_used', { kind: 'shuffle', cells: 0 });

    /**
     * A dead hand with nothing left to rescue it ends the run the same way a
     * settled turn does. Leaving `status: 'playing'` there is a soft lock: no
     * game-over sheet, no revive offer, and `endRun` never runs — so the whole
     * run's score, coins and XP are silently discarded, and `persist()` writes
     * the dead board so CONTINUE GAME restores it.
     */
    if (isRunOver(s.mode, s.board, tray, inventory)) {
      set({ tray, powerUps: inventory, armedPowerUp: null, status: 'clearing' });
      scheduleGameOver();
      return true;
    }

    set({ tray, powerUps: inventory, armedPowerUp: null });
    get().persist();
    return true;
  },

  grantPowerUp(kind, amount = 1) {
    const s = get();
    if (!getMode(s.mode).powerUps) return;
    set({ powerUps: { ...s.powerUps, [kind]: s.powerUps[kind] + amount } });
    playSfx('coin');
    haptics.success();
    // Every other mutation of this inventory persists itself. Without this, a
    // power-up earned from a rewarded ad is lost the moment the player leaves
    // the run from the HUD, and the ad was watched for nothing.
    get().persist();
  },

  /**
   * Buy power-ups with coins.
   *
   * Coins are debited before the inventory is credited, and only if the debit
   * succeeded — so a failed purchase can never hand out a free power-up, and a
   * successful one can never charge without delivering.
   */
  buyPowerUp(kind, quantity) {
    const s = get();
    if (!getMode(s.mode).powerUps) return false;
    if (quantity <= 0) return false;

    const price = powerUpPrice(kind, quantity);
    if (!usePlayerStore.getState().spendCoins(price)) return false;

    set({ powerUps: { ...s.powerUps, [kind]: s.powerUps[kind] + quantity } });
    playSfx('coin');
    haptics.success();
    track('power_up_purchased', { kind, quantity, price });
    // The coins were debited to persistent storage by `spendCoins` already, so
    // not writing the inventory here destroys what the player just paid for.
    get().persist();
    return true;
  },

  reviveRun() {
    // Only a finished run can be revived. A rewarded ad's callback can land
    // late — after the player has already started a new run from the sheet —
    // and must not wipe a third of that fresh board or spend its revive.
    if (get().status !== 'gameover') return;
    cancelPendingTimers();
    const s = get();
    const result = reviveBoard(s.board);

    let tray = s.tray;
    if (tray.every((slot) => slot === null) || isGameOver(result.board, tray)) {
      tray = freshHand(result.board, s.round, POWER_BLOCK_CONFIG.cooldownHands, s.mode);
    }

    const tension = boardTension(result.board);
    setMusicTension(tension);
    playSfx('revive');
    haptics.success();
    track('revive_used', { score: s.score, cleared: result.clearedCells.length });

    set({
      status: 'playing',
      board: result.board,
      tray,
      occupancyGrid: toOccupancyGrid(result.board),
      clearingCells: [],
      revivesUsed: s.revivesUsed + 1,
      tension,
      combo: s.combo,
      runRewards: null,
      lastClear: {
        id: (eventId += 1),
        cells: result.clearedCells,
        lines: { rows: [], cols: [] },
        power: null,
        linesCleared: 0,
        combo: 0,
        tier: 'none',
        triggers: [],
        points: 0,
        perfectClear: false,
      },
    });
    get().persist();
  },

  /**
   * End the run and bank it.
   *
   * The profile is committed here rather than in the game-over screen, so the
   * player keeps their score, coins and unlocks even if they kill the app before
   * the sheet renders — and so the sheet stays a pure view of `runRewards`.
   */
  endRun() {
    cancelPendingTimers();
    const s = get();
    if (s.status === 'gameover') return;

    playSfx('gameover');
    haptics.heavy();
    track('game_finished', {
      mode: s.mode,
      score: s.score,
      lines: s.linesClearedThisRun,
      best_combo: s.bestComboThisRun,
      duration_seconds: Math.round((Date.now() - s.startedAt) / 1000),
      revives: s.revivesUsed,
    });

    // Bank only what has not been credited yet: a revived run ends twice, and
    // paying for it twice would double coins, XP, lines and games played.
    const run = {
      score: s.score,
      lines: s.linesClearedThisRun,
      bestCombo: s.bestComboThisRun,
    };
    const delta = runDelta(run, s.banked);

    const runRewards = usePlayerStore.getState().commitRun({
      mode: s.mode,
      score: s.score,
      bestCombo: s.bestComboThisRun,
      hadPerfectClear: s.hadPerfectClear,
      usedPowerBlock: s.usedPowerBlock,
      clearedAnyLine: s.linesClearedThisRun > 0,
      linesDelta: delta.lines,
      xpDelta: delta.xp,
      coinsEarned: delta.coins,
      countGame: delta.countGame,
    });
    if (delta.countGame) useMonetizationStore.getState().registerGameCompleted();

    if (runRewards.isHighScore && s.score > 0) {
      setTimeout(() => {
        playSfx('highscore');
        haptics.success();
      }, 260);
    }

    clearSession(s.mode);
    set({
      status: 'gameover',
      clearingCells: [],
      armedPowerUp: null,
      runRewards,
      banked: bankRun(run),
    });
  },

  persist() {
    const s = get();
    if (s.status !== 'playing') return;
    const session: SavedSession = {
      version: SAVE_VERSION,
      mode: s.mode,
      board: s.board,
      tray: s.tray,
      score: s.score,
      combo: s.combo,
      bestComboThisRun: s.bestComboThisRun,
      turnsSinceClear: s.turnsSinceClear,
      freezeCharges: s.freezeCharges,
      pulseMeter: s.pulseMeter,
      linesClearedThisRun: s.linesClearedThisRun,
      revivesUsed: s.revivesUsed,
      powerUps: s.powerUps,
      round: s.round,
      /**
       * What this run has already been credited. A revived run is written to
       * disk mid-flight; without this the resumed run looks unbanked and
       * `runDelta` pays out its coins, XP, lines and game count a second time —
       * the exact double-credit `runBanking` exists to prevent, and farmable.
       */
      banked: s.banked,
      hadPerfectClear: s.hadPerfectClear,
      usedPowerBlock: s.usedPowerBlock,
      handsSincePower: s.handsSincePower,
      savedAt: Date.now(),
    };
    saveSession(session);
  },

  landPendingClear() {
    if (get().status === 'clearing' && pendingSettle) flushPendingClear();
  },

  settleNow() {
    if (pendingSettle) flushPendingClear();
    if (gameOverTimer) {
      landGameOver();
      return;
    }
    get().persist();
  },

  clearGame() {
    cancelPendingTimers();
    clearSession(get().mode);
    set({ status: 'idle', clearingCells: [], armedPowerUp: null, lastClear: null });
  },
}));

/** Occupancy of the live board, used by the tension visuals. */
export function currentOccupancy(): number {
  return occupancy(useGameStore.getState().board);
}
