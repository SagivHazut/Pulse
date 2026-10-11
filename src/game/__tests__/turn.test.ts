import { COMBO_CONFIG, PULSE_METER } from '../../constants/config';
import { resolveTurn, type TurnInput } from '../engine/turn';
import { boardToAscii, makeBoard, makePiece } from './helpers';

function baseInput(over: Partial<TurnInput>): TurnInput {
  return {
    board: makeBoard(['....', '....', '....', '....']),
    piece: makePiece(['#']),
    row: 0,
    col: 0,
    combo: 0,
    turnsSinceClear: 0,
    freezeCharges: 0,
    pulseMeter: 0,
    ...over,
  };
}

describe('resolveTurn combo handling', () => {
  it('starts a combo at 1 on the first clear', () => {
    const result = resolveTurn(
      baseInput({ board: makeBoard(['###.', '....', '....', '....']), col: 3 }),
    );
    expect(result.linesCleared).toBe(1);
    expect(result.combo).toBe(1);
    expect(result.turnsSinceClear).toBe(0);
  });

  it('increments the combo on consecutive clears', () => {
    const result = resolveTurn(
      baseInput({ board: makeBoard(['###.', '....', '....', '....']), col: 3, combo: 4 }),
    );
    expect(result.combo).toBe(5);
  });

  it('keeps the combo alive during the grace window', () => {
    const result = resolveTurn(baseInput({ combo: 3, turnsSinceClear: 0 }));
    expect(result.linesCleared).toBe(0);
    expect(result.combo).toBe(3);
    expect(result.turnsSinceClear).toBe(1);
  });

  it('drops the combo once the grace window is exceeded', () => {
    const result = resolveTurn(
      baseInput({ combo: 3, turnsSinceClear: COMBO_CONFIG.graceTurns }),
    );
    expect(result.combo).toBe(0);
  });

  it('spends a freeze charge instead of dropping the combo', () => {
    const result = resolveTurn(
      baseInput({ combo: 3, turnsSinceClear: COMBO_CONFIG.graceTurns, freezeCharges: 1 }),
    );
    expect(result.combo).toBe(3);
    expect(result.freezeCharges).toBe(0);
    // Wound back to the edge of the window, not to zero — see below.
    expect(result.turnsSinceClear).toBe(COMBO_CONFIG.graceTurns);
  });

  /**
   * The Freeze tile is advertised as "one extra turn of grace" by both the
   * README and `POWER_TILE_META.freeze.description`. Resetting the counter to
   * zero restarted the whole window instead, making one charge worth
   * `graceTurns + 1` turns — three times what the player is told.
   */
  it('buys exactly one extra turn, not a whole fresh window', () => {
    const afterFreeze = resolveTurn(
      baseInput({ combo: 3, turnsSinceClear: COMBO_CONFIG.graceTurns, freezeCharges: 1 }),
    );
    expect(afterFreeze.combo).toBe(3);

    // The very next miss, with no charge left, must drop the chain.
    const nextMiss = resolveTurn(
      baseInput({
        combo: afterFreeze.combo,
        turnsSinceClear: afterFreeze.turnsSinceClear,
        freezeCharges: afterFreeze.freezeCharges,
      }),
    );
    expect(nextMiss.combo).toBe(0);
  });

  it('spends one charge per missed turn while charges last', () => {
    let state: { combo: number; turnsSinceClear: number; freezeCharges: number } = {
      combo: 3,
      turnsSinceClear: COMBO_CONFIG.graceTurns,
      freezeCharges: 2,
    };
    for (let miss = 0; miss < 2; miss += 1) {
      const result = resolveTurn(baseInput(state));
      expect(result.combo).toBe(3);
      state = {
        combo: result.combo,
        turnsSinceClear: result.turnsSinceClear,
        freezeCharges: result.freezeCharges,
      };
    }
    expect(state.freezeCharges).toBe(0);
    expect(resolveTurn(baseInput(state)).combo).toBe(0);
  });
});

describe('resolveTurn power tiles', () => {
  it('banks a freeze charge when a freeze tile is cleared', () => {
    const result = resolveTurn(
      baseInput({
        board: makeBoard(['###.', '....', '....', '....']),
        piece: makePiece(['F']),
        col: 3,
      }),
    );
    expect(result.freezeCharges).toBe(1);
  });

  it('fills the Pulse meter when a pulse tile is cleared', () => {
    const result = resolveTurn(
      baseInput({
        board: makeBoard(['###.', '....', '....', '....']),
        piece: makePiece(['P']),
        col: 3,
      }),
    );
    expect(result.pulseFull).toBe(true);
    expect(result.pulseMeter).toBe(0);
  });
});

describe('resolveTurn placed board', () => {
  // The store draws the landing frame from this, so it can never show a
  // different placement from the one the engine scored.
  it('returns the board before anything clears', () => {
    const result = resolveTurn(
      baseInput({ board: makeBoard(['###.', '#...', '....', '....']), col: 3 }),
    );
    expect(boardToAscii(result.placedBoard)).toEqual(['####', '#...', '....', '....']);
    expect(boardToAscii(result.board)).toEqual(['....', '#...', '....', '....']);
  });

  it('keeps a power tile a Prism lands on, so it still fires in the clear', () => {
    // Row 0 completes. The Prism covers the bomb at (0,3); the bomb must detonate.
    const result = resolveTurn(
      baseInput({
        board: makeBoard(['##.B', '###.', '....', '....']),
        piece: makePiece(['#R']),
        col: 2,
      }),
    );
    expect(result.triggers.map((t) => t.type)).toContain('bomb');
    expect(result.placedBoard[0][3]?.power).toBe('bomb');
  });
});

describe('resolveTurn Pulse meter', () => {
  it('charges on clears and decays on idle turns', () => {
    const cleared = resolveTurn(
      baseInput({ board: makeBoard(['###.', '....', '....', '....']), col: 3 }),
    );
    expect(cleared.pulseMeter).toBeCloseTo(PULSE_METER.gainPerLine);

    const idle = resolveTurn(baseInput({ pulseMeter: 0.5 }));
    expect(idle.pulseMeter).toBeCloseTo(0.5 - PULSE_METER.decayPerIdleTurn);
  });

  it('never goes below zero', () => {
    const idle = resolveTurn(baseInput({ pulseMeter: 0 }));
    expect(idle.pulseMeter).toBe(0);
  });
});

describe('resolveTurn scoring integration', () => {
  it('scores placement plus lines plus combo in one pass', () => {
    // Row 3 completes; a block parked on row 0 keeps this from being a perfect clear.
    const result = resolveTurn(
      baseInput({
        board: makeBoard(['#...', '....', '....', '###.']),
        row: 3,
        col: 3,
        combo: 2,
      }),
    );
    expect(result.score.placement).toBe(10);
    expect(result.score.lines).toBe(100);
    expect(result.score.combo).toBeGreaterThan(0);
    expect(result.score.perfectClear).toBe(0);
    expect(result.score.total).toBe(
      result.score.placement + result.score.lines + result.score.combo,
    );
  });

  it('awards the perfect-clear bonus when the board empties', () => {
    const result = resolveTurn(
      baseInput({ board: makeBoard(['###.', '....', '....', '....']), col: 3 }),
    );
    expect(result.perfectClear).toBe(true);
    expect(result.score.perfectClear).toBeGreaterThan(0);
  });
});
