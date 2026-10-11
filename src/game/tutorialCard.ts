/**
 * When the tutorial card is on screen, and when it holds its space in the game
 * screen's column.
 *
 * Kept free of React Native so the rules that stop the board resizing under an
 * animation can be tested on their own. `TutorialOverlay` renders what this
 * decides; how much space the card is given is `tutorialReserve`'s business.
 */

/** Whether one run shows the card. `runId` is the run's `startedAt`. */
export type TutorialRunDecision = { runId: number; show: boolean };

/**
 * Whether the card is shown is decided once per run, not re-read from
 * `completed` on every render.
 *
 * Completion always lands on the first frame of a clear — combo and lines
 * change in the same store update that starts the burst — so hiding the card
 * then handed its space back and resized the board under the clear animation:
 * the exact mid-run resize the constant `tutorialReserve` exists to prevent. So
 * a run that started with the card keeps it until the run ends, and the next
 * run (a new `runId`: a new game or a resume, never a revive) decides again.
 *
 * A finished tutorial lets the card go at game over, while the board is behind
 * the game-over sheet and nothing is animating; a revive after that does not
 * bring it back. An unfinished one keeps it — see `tutorialCardPresence`.
 *
 * Returns `prev` itself when nothing changes, so a caller holding it in state
 * can tell by identity whether to store a new one.
 */
export function decideTutorialForRun(
  prev: TutorialRunDecision,
  runId: number,
  completed: boolean,
  gameOver: boolean,
): TutorialRunDecision {
  if (prev.runId !== runId) return { runId, show: !completed };
  if (prev.show && completed && gameOver) return { runId, show: false };
  return prev;
}

export type TutorialCardInput = {
  /** This run's `decideTutorialForRun` verdict. */
  shownThisRun: boolean;
  completed: boolean;
  /** The player tapped SKIP. */
  dismissed: boolean;
  /** The floating short-screen form, which takes no space in the column. */
  overlay: boolean;
  gameOver: boolean;
};

export type TutorialCardPresence = {
  /**
   * The card holds its space in the column, so the board is sized around it.
   * This is what the game screen budgets the board against.
   */
  reserving: boolean;
  /** The card's content is drawn. The inline card is never drawn without its space. */
  drawn: boolean;
};

/**
 * What the card does with the space it holds, and whether it is drawn in it.
 *
 * The two are separate because game over hides the card without ending the
 * run: a revive brings it straight back. Handing the space back at game over
 * grew the board behind the sheet, and the revive then shrank it again in the
 * frame after the sheet closed — under the revive's own particle burst, which
 * had already been aimed at the big board. So game over alone only stops
 * drawing the card; its box stays, at its full size, so neither the board's
 * size nor its centring moves. Only a finished tutorial (via the run decision)
 * or SKIP gives the space back.
 *
 * The floating form takes no space, so it has nothing to resize. It goes the
 * moment the tutorial is done: it sits over the board's bottom rows, and
 * latched it covered them — and the cells a power-up is aimed at — for the rest
 * of the run.
 */
export function tutorialCardPresence({
  shownThisRun,
  completed,
  dismissed,
  overlay,
  gameOver,
}: TutorialCardInput): TutorialCardPresence {
  if (overlay) return { reserving: false, drawn: !completed && !dismissed && !gameOver };
  const held = shownThisRun && !dismissed;
  return { reserving: held, drawn: held && !gameOver };
}
