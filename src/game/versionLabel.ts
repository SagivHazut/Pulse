/**
 * The version text Settings shows: the store version, and the over-the-air
 * update when one is running.
 *
 * An over-the-air update changes the code but not the store version, so the
 * version alone could not tell a player, or a bug report, which code is live.
 * The update is named by its publish time in UTC, the same time the EAS
 * dashboard lists it under.
 */
export function versionLabel(
  appVersion: string,
  update: { embedded: boolean; createdAt: Date | null },
): string {
  const at = update.createdAt;
  // The code shipped inside the store build: the version says it all.
  if (update.embedded || !at || Number.isNaN(at.getTime())) return appVersion;
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${at.getUTCFullYear()}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`;
  return `${appVersion} · update ${day} ${two(at.getUTCHours())}:${two(at.getUTCMinutes())}`;
}
