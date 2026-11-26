import { versionLabel } from '../versionLabel';

describe('versionLabel', () => {
  it('shows only the store version for the code shipped in the build', () => {
    expect(versionLabel('1.0.0', { embedded: true, createdAt: new Date() })).toBe('1.0.0');
    expect(versionLabel('1.0.0', { embedded: false, createdAt: null })).toBe('1.0.0');
  });

  it('names an over-the-air update by its publish time in UTC', () => {
    const createdAt = new Date('2026-11-26T20:05:09Z');
    expect(versionLabel('1.0.0', { embedded: false, createdAt })).toBe(
      '1.0.0 · update 2026-11-26 20:05',
    );
  });

  it('changes when a newer update is running', () => {
    const first = versionLabel('1.0.0', { embedded: false, createdAt: new Date('2026-11-26T20:05:00Z') });
    const next = versionLabel('1.0.0', { embedded: false, createdAt: new Date('2026-11-27T08:00:00Z') });
    expect(next).not.toBe(first);
  });

  it('falls back to the version for a date it cannot read', () => {
    expect(versionLabel('1.0.0', { embedded: false, createdAt: new Date('nope') })).toBe('1.0.0');
  });
});
