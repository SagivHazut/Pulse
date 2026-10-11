import { nextAnnouncement, type AnnounceToken } from '../announce';

// The hook's module imports react-native, which cannot load on plain Node. Only
// the pure decision is under test here. (ts-jest hoists this above the import.)
jest.mock('react-native', () => ({ AccessibilityInfo: {}, Platform: { OS: 'ios' } }));

/** Feed a sequence of values through the gate the way the hook's effect does. */
function spoken(values: [string | null, number?][]): (string | null)[] {
  let previous: AnnounceToken = null;
  return values.map(([message, key]) => {
    const next = nextAnnouncement(previous, message, key);
    previous = next.token;
    return next.speak ? message : null;
  });
}

describe('nextAnnouncement', () => {
  // The toast host stays mounted for the whole launch. Remembering the text
  // across a dismissal left the second identical toast unspoken on iOS.
  it('speaks a message again after it went away', () => {
    expect(spoken([['Ad unavailable'], [null], ['Ad unavailable']])).toEqual([
      'Ad unavailable',
      null,
      'Ad unavailable',
    ]);
  });

  it('still deduplicates a value that never clears', () => {
    expect(spoken([['Score 10'], ['Score 10'], ['Score 20']])).toEqual([
      'Score 10',
      null,
      'Score 20',
    ]);
  });

  // Two identical toasts back to back never pass through null; the id is what
  // makes the second one news.
  it('speaks equal text again when the key changes', () => {
    expect(
      spoken([
        ['Not enough coins', 1],
        ['Not enough coins', 2],
      ]),
    ).toEqual(['Not enough coins', 'Not enough coins']);
  });

  it('speaks a keyed message once', () => {
    expect(
      spoken([
        ['BACK IN!', 3],
        ['BACK IN!', 3],
      ]),
    ).toEqual(['BACK IN!', null]);
  });

  it('never speaks an empty message', () => {
    expect(nextAnnouncement('x', '', 1)).toEqual({ token: null, speak: false });
    expect(nextAnnouncement(null, undefined)).toEqual({ token: null, speak: false });
  });
});
