/**
 * Pure decision rules for interpreting a UMP consent payload.
 *
 * Kept free of React Native imports so it can be unit-tested on plain Node,
 * like the rest of the game's decision logic.
 */

export type ConsentInfoLike = {
  canRequestAds?: boolean;
  status?: string;
  isConsentFormAvailable?: boolean;
  privacyOptionsRequirementStatus?: string;
};

/**
 * Whether UMP actually has an opinion about this app.
 *
 * `UNKNOWN` status with no form available is not a refusal — it is the state of
 * an app that has no consent message published in the AdMob console, which is
 * also the normal state for the majority of the world where no consent framework
 * applies. Treating it as a refusal is indistinguishable from a legal "no".
 */
export function isConsentUnresolved(info: ConsentInfoLike | undefined | null): boolean {
  if (!info) return true;
  const status = info.status ?? 'UNKNOWN';
  return status === 'UNKNOWN' && info.isConsentFormAvailable !== true;
}

/**
 * Decide whether ads may be requested.
 *
 * When UMP has a verdict, it wins — including a refusal. When it has nothing to
 * say, ads are allowed but non-personalised: the privacy-preserving option that
 * still lets the app earn. The failure mode this avoids is a brand-new AdMob app
 * silently serving zero ads because `canRequestAds` defaulted to false before any
 * message was ever published.
 */
export function resolveCanRequestAds(
  info: ConsentInfoLike | undefined | null,
  previous: boolean,
): boolean {
  if (isConsentUnresolved(info)) return true;
  if (typeof info?.canRequestAds === 'boolean') return info.canRequestAds;
  return previous;
}

/**
 * UMP answered this session, but its form was not shown — it failed to load or
 * present, or the caller could not present it at all: does the player still
 * owe UMP an answer?
 *
 * Only REQUIRED, while UMP still refuses ads, means a form is owed, and only
 * then is it worth asking again. Anything else is settled for this session:
 * consent obtained, not required, or UNKNOWN with no message published. That
 * UNKNOWN is UMP having nothing to say, which `resolveCanRequestAds` already
 * allows, and an unpublished message stays that way, so retrying it would only
 * add a UMP round trip to every ad tap.
 *
 * Only for a UMP that answered. When the info update itself never got through,
 * the status also reads UNKNOWN, but that is not "nothing to say" — see
 * `cachedCanRequestAds`.
 *
 * REQUIRED with `canRequestAds` true is settled too: UMP wants the form again
 * but is still serving on an earlier answer. Asking again would only delay
 * every ad, so that form waits for the next launch instead.
 */
export function consentFormOwed(info: ConsentInfoLike | undefined | null): boolean {
  return info?.status === 'REQUIRED' && info.canRequestAds !== true;
}

/**
 * Whether ads may be requested while UMP has not answered this session: no
 * network at launch, an unreachable UMP, or the update still to come.
 *
 * The status then reads UNKNOWN, which `resolveCanRequestAds` takes for "no
 * message published" and allows. Read that way, a first-time EEA player who
 * launched offline was served ads once the network came back, without ever
 * seeing the form. So here only UMP's own verdict counts: `canRequestAds`,
 * which carries the previous session's answer once an update has been asked
 * for. A returning player who consented keeps their ads; nobody else gets any
 * until UMP answers.
 */
export function cachedCanRequestAds(info: ConsentInfoLike | undefined | null): boolean {
  return info?.canRequestAds === true;
}

/** Whether the law requires an ongoing way to change consent (EEA/UK). */
export function resolvePrivacyOptionsRequired(
  info: ConsentInfoLike | undefined | null,
  previous: boolean,
): boolean {
  const status = info?.privacyOptionsRequirementStatus;
  if (typeof status !== 'string' || status === 'UNKNOWN') return previous;
  return status === 'REQUIRED';
}
