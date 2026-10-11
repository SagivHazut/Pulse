import { create } from 'zustand';

/**
 * A three-line navigator.
 *
 * The game is four screens deep with no URLs and no deep links — a navigation
 * library would cost more than it earns here. It keeps a small in-memory back
 * stack, never persisted. `Future features` (leaderboards, events) can graduate
 * this to React Navigation without touching screen components, which never
 * import this directly except to call `go` and `back`.
 */
export type Route = 'splash' | 'home' | 'game' | 'themes' | 'settings' | 'privacy';

type RouterState = {
  route: Route;
  /**
   * Screens to return to, oldest first.
   *
   * A single `previous` slot used to be overwritten by the second level: Game →
   * Settings → Privacy → Back → Back landed on Home instead of the run the
   * player opened Settings from, and so did Settings → Change theme → Back.
   */
  history: Route[];
  go(route: Route): void;
  back(): void;
};

export const useRouterStore = create<RouterState>((set, get) => ({
  route: 'splash',
  history: [],
  go(route) {
    const { route: current, history } = get();
    if (route === current) return;
    // Home is the root: arriving there (splash, the HUD's Home button, game over,
    // Android back from the board) drops the trail, so the stack stays a few
    // entries deep — home → game → settings → privacy at most.
    set({ route, history: route === 'home' ? [] : [...history, current] });
  },
  back() {
    const { history } = get();
    set({ route: history[history.length - 1] ?? 'home', history: history.slice(0, -1) });
  },
}));
