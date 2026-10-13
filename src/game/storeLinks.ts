/**
 * Where "Rate" and "Share" point, per platform.
 *
 * Pure, so the URL shapes are pinned by tests rather than discovered on a
 * device. A platform with no live listing gets `null`, and Settings hides both
 * rows there: a "Rate" that opens a dead page is worse than no row.
 */

export type StoreLinks = {
  /** A web link anyone can open, for the share sheet. */
  share: string;
  /** Opens the store app's review page directly. */
  rate: string;
  /** For when the store app cannot be opened (no Play Store on the device). */
  rateFallback: string;
};

export function storeLinks(
  os: string,
  playPackage: string,
  appStoreId: string | null,
): StoreLinks | null {
  if (os === 'android') {
    const web = `https://play.google.com/store/apps/details?id=${playPackage}`;
    return { share: web, rate: `market://details?id=${playPackage}`, rateFallback: web };
  }
  if (os === 'ios' && appStoreId) {
    const web = `https://apps.apple.com/app/id${appStoreId}`;
    return {
      share: web,
      rate: `itms-apps://apps.apple.com/app/id${appStoreId}?action=write-review`,
      rateFallback: `${web}?action=write-review`,
    };
  }
  return null;
}
