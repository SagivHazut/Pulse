/**
 * Boot-time backend selection, and the one-time copy of an AsyncStorage profile
 * into MMKV. A wrong step here reads as a wiped profile.
 */
const PLAYER = 'pb.test.player';
const MARKER = 'pb.storage.mmkvMigrated';

/** Outlive `jest.resetModules`, as the disk outlives an app launch. */
const mockDisk = new Map<string, string>();
const mockMultiGet = jest.fn();
const mockSetItem = jest.fn((_key: string, _value: string) => Promise.resolve());

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    multiGet: (keys: string[]) => mockMultiGet(keys),
    setItem: (key: string, value: string) => mockSetItem(key, value),
    removeItem: jest.fn(() => Promise.resolve()),
  },
}));
jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  TurboModuleRegistry: { get: () => ({}) },
}));
jest.mock(
  'react-native-mmkv',
  () => ({
    createMMKV: () => ({
      getString: (key: string) => mockDisk.get(key),
      set: (key: string, value: string) => void mockDisk.set(key, value),
      remove: (key: string) => mockDisk.delete(key),
    }),
  }),
  { virtual: true },
);

/** One app launch: a fresh module, the same disk. */
async function launch() {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const storage = require('../index') as typeof import('../index');
  storage.registerPersistedKey(PLAYER);
  await storage.hydrateStorage();
  return storage;
}

beforeEach(() => {
  mockDisk.clear();
  mockMultiGet.mockReset();
  mockSetItem.mockClear();
});

test('copies the AsyncStorage profile into MMKV once', async () => {
  mockMultiGet.mockResolvedValue([[PLAYER, 'old-profile']]);

  const first = await launch();
  expect(first.storageBackend()).toBe('mmkv');
  expect(first.getItem(PLAYER)).toBe('old-profile');

  first.setItem(PLAYER, 'new-profile');
  const second = await launch();
  expect(mockMultiGet).toHaveBeenCalledTimes(1);
  expect(second.getItem(PLAYER)).toBe('new-profile');
});

test('never overwrites a key MMKV already holds', async () => {
  mockDisk.set(PLAYER, 'newer');
  mockMultiGet.mockResolvedValue([[PLAYER, 'older']]);

  expect((await launch()).getItem(PLAYER)).toBe('newer');
});

test('a failed read leaves MMKV untouched and retries on the next launch', async () => {
  mockMultiGet.mockRejectedValueOnce(new Error('disk'));
  mockMultiGet.mockRejectedValueOnce(new Error('disk'));

  const failed = await launch();
  expect(failed.storageBackend()).toBe('memory');
  // The first save of this launch must not land in MMKV as the real profile.
  failed.setItem(PLAYER, 'defaults');
  expect(mockDisk.has(PLAYER)).toBe(false);
  expect(mockDisk.has(MARKER)).toBe(false);

  mockMultiGet.mockResolvedValue([[PLAYER, 'old-profile']]);
  const next = await launch();
  expect(next.storageBackend()).toBe('mmkv');
  expect(next.getItem(PLAYER)).toBe('old-profile');
});
