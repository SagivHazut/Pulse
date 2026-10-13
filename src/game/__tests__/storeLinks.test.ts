import { storeLinks } from '../storeLinks';

describe('storeLinks', () => {
  it('points Android at the Play listing, with a web fallback', () => {
    expect(storeLinks('android', 'com.pulseblocks.game', null)).toEqual({
      share: 'https://play.google.com/store/apps/details?id=com.pulseblocks.game',
      rate: 'market://details?id=com.pulseblocks.game',
      rateFallback: 'https://play.google.com/store/apps/details?id=com.pulseblocks.game',
    });
  });

  it('has nothing for iOS until the App Store listing exists', () => {
    expect(storeLinks('ios', 'com.pulseblocks.game', null)).toBeNull();
  });

  it("opens the App Store's review page once it does", () => {
    const links = storeLinks('ios', 'com.pulseblocks.game', '1234567890');
    expect(links?.rate).toBe('itms-apps://apps.apple.com/app/id1234567890?action=write-review');
    expect(links?.share).toBe('https://apps.apple.com/app/id1234567890');
  });

  it('has nothing for platforms without a store', () => {
    expect(storeLinks('web', 'com.pulseblocks.game', '1234567890')).toBeNull();
  });
});
