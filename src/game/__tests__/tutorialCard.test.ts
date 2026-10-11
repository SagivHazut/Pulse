import {
  decideTutorialForRun,
  tutorialCardPresence,
  type TutorialCardPresence,
  type TutorialRunDecision,
} from '../tutorialCard';

/** One render of the tutorial card: what the stores say at that moment. */
type Frame = {
  runId: number;
  completed: boolean;
  gameOver: boolean;
  dismissed?: boolean;
  overlay?: boolean;
};

/**
 * Feeds frames through the card the way `TutorialOverlay` does: the run
 * decision is seeded from the first frame and carried from render to render.
 */
function play(frames: Frame[]): TutorialCardPresence[] {
  let decision: TutorialRunDecision = { runId: frames[0].runId, show: !frames[0].completed };
  return frames.map((frame) => {
    decision = decideTutorialForRun(decision, frame.runId, frame.completed, frame.gameOver);
    return tutorialCardPresence({
      shownThisRun: decision.show,
      completed: frame.completed,
      dismissed: frame.dismissed ?? false,
      overlay: frame.overlay ?? false,
      gameOver: frame.gameOver,
    });
  });
}

const reserving = (frames: TutorialCardPresence[]) => frames.map((f) => f.reserving);
const drawn = (frames: TutorialCardPresence[]) => frames.map((f) => f.drawn);

describe('tutorial card', () => {
  it('keeps an unfinished tutorial’s space through game over and a revive', () => {
    // The bug: game over handed the space back and the revive took it again,
    // resizing the board in the frame after the sheet closed, under the
    // revive's particle burst.
    const frames = play([
      { runId: 1, completed: false, gameOver: false },
      { runId: 1, completed: false, gameOver: true },
      { runId: 1, completed: false, gameOver: false }, // revived: same run
    ]);
    expect(reserving(frames)).toEqual([true, true, true]);
    expect(drawn(frames)).toEqual([true, false, true]);
  });

  it('keeps a card finished mid-run until game over, then lets it go for good', () => {
    const frames = play([
      { runId: 1, completed: false, gameOver: false },
      { runId: 1, completed: true, gameOver: false }, // finished on a clear
      { runId: 1, completed: true, gameOver: true },
      { runId: 1, completed: true, gameOver: false }, // revived
    ]);
    // Space is released once, at game over, behind the sheet — never mid-clear,
    // and a revive does not take it again.
    expect(reserving(frames)).toEqual([true, true, false, false]);
    expect(drawn(frames)).toEqual([true, true, false, false]);
  });

  it('lets the space go behind the sheet when completion lands with the game over', () => {
    // Completion is recorded by an effect, a render after the clear that earns
    // it. If that render already shows the game over, the space goes there —
    // behind the sheet — and a revive does not take it back.
    const frames = play([
      { runId: 1, completed: false, gameOver: false },
      { runId: 1, completed: false, gameOver: true },
      { runId: 1, completed: true, gameOver: true },
      { runId: 1, completed: true, gameOver: false }, // revived
    ]);
    expect(reserving(frames)).toEqual([true, true, false, false]);
    expect(drawn(frames)).toEqual([true, false, false, false]);
  });

  it('decides again for the next run', () => {
    expect(
      reserving(
        play([
          { runId: 1, completed: false, gameOver: true },
          { runId: 2, completed: false, gameOver: false }, // NEW GAME
        ]),
      ),
    ).toEqual([true, true]);

    expect(
      play([
        { runId: 1, completed: true, gameOver: false },
        { runId: 2, completed: true, gameOver: false },
      ]).map((f) => f.reserving || f.drawn),
    ).toEqual([false, false]);
  });

  it('gives the space back at once on SKIP', () => {
    const frames = play([
      { runId: 1, completed: false, gameOver: false },
      { runId: 1, completed: true, gameOver: false, dismissed: true },
    ]);
    expect(reserving(frames)).toEqual([true, false]);
    expect(drawn(frames)).toEqual([true, false]);
  });

  it('never draws the inline card without holding its space', () => {
    for (const shownThisRun of [false, true])
      for (const completed of [false, true])
        for (const dismissed of [false, true])
          for (const gameOver of [false, true]) {
            const p = tutorialCardPresence({
              shownThisRun,
              completed,
              dismissed,
              overlay: false,
              gameOver,
            });
            if (p.drawn) expect(p.reserving).toBe(true);
          }
  });

  it('never reserves for the floating form, and hides it as soon as the tutorial is done', () => {
    const frames = play([
      { runId: 1, completed: false, gameOver: false, overlay: true },
      { runId: 1, completed: true, gameOver: false, overlay: true },
    ]);
    expect(reserving(frames)).toEqual([false, false]);
    expect(drawn(frames)).toEqual([true, false]);

    expect(
      drawn(
        play([
          { runId: 1, completed: false, gameOver: true, overlay: true },
          { runId: 1, completed: false, gameOver: false, overlay: true },
        ]),
      ),
    ).toEqual([false, true]);
  });

  it('returns the same decision when nothing changes', () => {
    const decision: TutorialRunDecision = { runId: 1, show: true };
    expect(decideTutorialForRun(decision, 1, false, true)).toBe(decision);
    expect(decideTutorialForRun(decision, 1, true, false)).toBe(decision);
    expect(decideTutorialForRun(decision, 1, true, true)).toEqual({ runId: 1, show: false });
    expect(decideTutorialForRun(decision, 2, true, false)).toEqual({ runId: 2, show: false });
  });
});
