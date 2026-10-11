/**
 * Call `onExpire` once roughly `budgetMs` of *foreground* time has passed.
 * Returns a function that cancels it.
 *
 * A plain `setTimeout` measures wall-clock time, and the platforms do not stop
 * that clock while the app is away. iOS keeps a timer's deadline while the app
 * is backgrounded and fires it the moment the app returns; Android pauses JS
 * timers while another Activity (a full-screen ad among them) covers the app,
 * then fires them on resume. Either way, a player who leaves in the middle of
 * an ad comes back to a timer that has already "expired", and a bound meant to
 * catch a hung SDK cuts off a real view instead.
 *
 * So time is counted in ticks, and a tick is worth at most `tickMs` however
 * late it fires. Time with no timers running (background, or paused under an
 * ad Activity) costs one tick at most. A platform that fires several overdue
 * ticks back to back gains nothing either: each one measures the time since
 * the previous tick, which is close to zero.
 *
 * Free of React Native imports so it can be unit-tested on plain Node.
 */
export function foregroundDeadline(
  budgetMs: number,
  onExpire: () => void,
  tickMs = 5_000,
): () => void {
  let spent = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    spent += Math.min(Math.max(0, now - last), tickMs);
    last = now;
    if (spent < budgetMs) return;
    clearInterval(timer);
    onExpire();
  }, tickMs);
  return () => clearInterval(timer);
}
