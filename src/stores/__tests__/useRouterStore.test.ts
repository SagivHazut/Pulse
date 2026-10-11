import { useRouterStore } from '../useRouterStore';

const { go, back } = useRouterStore.getState();
const route = () => useRouterStore.getState().route;
const history = () => useRouterStore.getState().history;

beforeEach(() => useRouterStore.setState({ route: 'splash', history: [] }));

describe('router back stack', () => {
  // A single `previous` slot was overwritten by the second level, so backing out
  // of Privacy (or Themes) opened from the HUD dropped the player on Home
  // instead of returning them to their run.
  it('backs out of a second-level screen to the run it was opened from', () => {
    go('home');
    go('game');
    go('settings');
    go('privacy');

    back();
    expect(route()).toBe('settings');
    back();
    expect(route()).toBe('game');
    back();
    expect(route()).toBe('home');
  });

  it('returns from Themes to whichever screen opened it', () => {
    go('home');
    go('game');
    go('settings');
    go('themes');
    back();
    expect(route()).toBe('settings');

    go('home');
    go('themes');
    back();
    expect(route()).toBe('home');
  });

  it('treats Home as the root and clears the trail on arrival', () => {
    go('home');
    expect(history()).toEqual([]);

    go('game');
    go('settings');
    go('home');
    expect(history()).toEqual([]);
  });

  it('falls back to Home when there is nothing to go back to', () => {
    go('home');
    back();
    expect(route()).toBe('home');
    expect(history()).toEqual([]);
  });

  it('ignores a move to the current screen without stacking it', () => {
    go('home');
    go('game');
    go('game');
    expect(history()).toEqual(['home']);
  });
});
