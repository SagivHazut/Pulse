import {
  cachedCanRequestAds,
  consentFormOwed,
  isConsentUnresolved,
  resolveCanRequestAds,
  resolvePrivacyOptionsRequired,
} from '../../services/ads/consentRules';

/**
 * These rules decide whether the app earns anything at all, so the distinction
 * they encode matters: a UMP *refusal* must be obeyed, but UMP having *nothing to
 * say* must not be mistaken for one.
 *
 * Found on a real device: a brand-new AdMob app with no consent message published
 * returns `{status: 'UNKNOWN', canRequestAds: false, isConsentFormAvailable:
 * false}`, which silently disabled every ad in the app.
 */

describe('isConsentUnresolved', () => {
  it('treats UNKNOWN status with no form as unresolved', () => {
    expect(
      isConsentUnresolved({ status: 'UNKNOWN', isConsentFormAvailable: false }),
    ).toBe(true);
  });

  it('treats a missing payload as unresolved', () => {
    expect(isConsentUnresolved(undefined)).toBe(true);
    expect(isConsentUnresolved(null)).toBe(true);
  });

  it('is resolved once a form exists, even with UNKNOWN status', () => {
    // A form is available: UMP does have a configuration for this app.
    expect(isConsentUnresolved({ status: 'UNKNOWN', isConsentFormAvailable: true })).toBe(false);
  });

  it('is resolved for any known status', () => {
    expect(isConsentUnresolved({ status: 'REQUIRED' })).toBe(false);
    expect(isConsentUnresolved({ status: 'OBTAINED' })).toBe(false);
    expect(isConsentUnresolved({ status: 'NOT_REQUIRED' })).toBe(false);
  });
});

describe('resolveCanRequestAds', () => {
  it('allows ads when UMP has no configuration for the app', () => {
    // The exact payload observed on device. Must not disable ads.
    expect(
      resolveCanRequestAds(
        {
          status: 'UNKNOWN',
          privacyOptionsRequirementStatus: 'UNKNOWN',
          canRequestAds: false,
          isConsentFormAvailable: false,
        },
        true,
      ),
    ).toBe(true);
  });

  it('obeys a genuine refusal', () => {
    expect(
      resolveCanRequestAds(
        { status: 'REQUIRED', canRequestAds: false, isConsentFormAvailable: true },
        true,
      ),
    ).toBe(false);
  });

  it('obeys a genuine approval', () => {
    expect(
      resolveCanRequestAds(
        { status: 'OBTAINED', canRequestAds: true, isConsentFormAvailable: true },
        false,
      ),
    ).toBe(true);
  });

  it('keeps the previous value when a resolved payload omits the flag', () => {
    expect(resolveCanRequestAds({ status: 'NOT_REQUIRED' }, false)).toBe(false);
    expect(resolveCanRequestAds({ status: 'NOT_REQUIRED' }, true)).toBe(true);
  });
});

describe('resolvePrivacyOptionsRequired', () => {
  it('requires privacy options only when UMP says REQUIRED', () => {
    expect(resolvePrivacyOptionsRequired({ privacyOptionsRequirementStatus: 'REQUIRED' }, false)).toBe(
      true,
    );
    expect(
      resolvePrivacyOptionsRequired({ privacyOptionsRequirementStatus: 'NOT_REQUIRED' }, true),
    ).toBe(false);
  });

  it('does not downgrade a previous requirement on an UNKNOWN reading', () => {
    // UNKNOWN is absence of information, so a known REQUIRED must survive it —
    // dropping the control where the law demands it is the worse failure.
    expect(
      resolvePrivacyOptionsRequired({ privacyOptionsRequirementStatus: 'UNKNOWN' }, true),
    ).toBe(true);
    expect(resolvePrivacyOptionsRequired({}, false)).toBe(false);
  });
});

/**
 * Read after the consent form failed to load or present. Getting this wrong in
 * one direction runs ads without consent; in the other, it adds a UMP round
 * trip to every ad tap for the rest of the session.
 */
describe('consentFormOwed', () => {
  it('owes the form while UMP says consent is required', () => {
    // The info update succeeded and only the form failed: the verdict stands,
    // and the next ad asks again.
    expect(consentFormOwed({ status: 'REQUIRED', canRequestAds: false })).toBe(true);
    // No verdict on ads at all reads as a refusal here, not as permission.
    expect(consentFormOwed({ status: 'REQUIRED' })).toBe(true);
  });

  it('does not hold up ads UMP still allows on an earlier answer', () => {
    // Re-consent wanted, but ads may run: retrying at every tap would only
    // delay each ad, and on iOS the retry from a sheet cannot present anyway.
    expect(consentFormOwed({ status: 'REQUIRED', canRequestAds: true })).toBe(false);
  });

  it('owes nothing once consent is settled either way', () => {
    expect(consentFormOwed({ status: 'OBTAINED', canRequestAds: true })).toBe(false);
    expect(consentFormOwed({ status: 'NOT_REQUIRED', canRequestAds: true })).toBe(false);
  });

  it('owes nothing when UMP answered with nothing to say', () => {
    // No message published. Retrying that at every tap would fix nothing.
    // (An update that never got through is not this case: see below.)
    expect(consentFormOwed({ status: 'UNKNOWN', isConsentFormAvailable: false })).toBe(false);
    expect(consentFormOwed(undefined)).toBe(false);
    expect(consentFormOwed(null)).toBe(false);
  });
});

/**
 * Read when UMP has not answered this session — an offline launch. Its status
 * is then UNKNOWN too, and reading that as "no message published" served ads,
 * once the network came back, to an EEA player who was never asked.
 */
describe('cachedCanRequestAds', () => {
  it('refuses on the first-install payload UMP gives with no network', () => {
    expect(
      cachedCanRequestAds({ status: 'UNKNOWN', canRequestAds: false, isConsentFormAvailable: false }),
    ).toBe(false);
    // The same payload, answered, is allowed: the difference is only whether
    // UMP was reached.
    expect(
      resolveCanRequestAds({ status: 'UNKNOWN', canRequestAds: false, isConsentFormAvailable: false }, true),
    ).toBe(true);
  });

  it('keeps ads for a returning player whose earlier answer UMP still honours', () => {
    expect(cachedCanRequestAds({ status: 'OBTAINED', canRequestAds: true })).toBe(true);
    expect(cachedCanRequestAds({ status: 'NOT_REQUIRED', canRequestAds: true })).toBe(true);
  });

  it('refuses whenever the verdict is missing', () => {
    expect(cachedCanRequestAds({ status: 'OBTAINED' })).toBe(false);
    expect(cachedCanRequestAds(undefined)).toBe(false);
    expect(cachedCanRequestAds(null)).toBe(false);
  });
});
