import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  migrateVibeLibraryItemsToFiles,
  migrateVibeSourcesToFiles,
  needsVibeSourceMigration,
} from './vibe_source_migration';
import {
  clearVibeSourcePathCache,
  sourceContentHash,
} from './vibe_source_client';
import {base64ToBytes, bytesToBase64} from './image_binary';
import {clearCsrfTokenCache} from '../utils/api';
import type {VibeLibraryItem} from '../types';
const save = vi.hoisted(() => vi.fn());
vi.mock('../settings', () => ({saveSettings: save}));
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const image = `data:image/png;base64,${bytesToBase64(png)}`;
const hash = sourceContentHash(png);
const path = `/user/files/auto-illustrator-vibe-${hash}.png`;
const legacy = `/user/files/auto-illustrator-vibe-source/${hash}.png`;
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
const item = (extra: Partial<VibeLibraryItem> = {}): VibeLibraryItem => ({
  id: 'v1',
  name: 'original',
  tags: [],
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
  source: {dataUrl: image, fingerprint: 'original-fingerprint'},
  encodings: {
    'v4-5full': {
      unknown: {encoding: 'already-paid', params: {information_extracted: 1}},
    },
  },
  ...extra,
});
const config = (items: VibeLibraryItem[]) =>
  ({
    vibeTransferLibraryItems: items,
    vibeTransferReferenceImages: [],
    novelAiConnections: [
      {
        id: 'nai_official',
        name: 'NovelAI',
        url: 'https://image.novelai.net',
        key: 'never-backup-this-key',
      },
    ],
  }) as unknown as AutoIllustratorSettings;
let files: Map<string, Uint8Array>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  files = new Map();
  clearCsrfTokenCache();
  clearVibeSourcePathCache();
  save.mockClear();
  fetchMock = vi.fn(
    async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === '/csrf-token') return json({token: 'csrf'});
      const body = init?.body ? JSON.parse(init.body as string) : {};
      if (url === '/api/files/verify')
        return json(
          Object.fromEntries(
            body.urls.map((path: string) => [path, files.has(path)])
          )
        );
      if (url === '/api/files/upload') {
        const path = `/user/files/${body.name}`;
        files.set(path, base64ToBytes(body.data));
        return json({path});
      }
      return files.has(url)
        ? new Response(files.get(url), {headers: {'Content-Type': 'image/png'}})
        : new Response('', {status: 404});
    }
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearCsrfTokenCache();
  clearVibeSourcePathCache();
});

describe('frontend source migration', () => {
  it('backs up Vibes without keys, migrates bytes, and preserves cached encodings and fingerprints', async () => {
    const settings = config([item()]);
    expect(
      await migrateVibeSourcesToFiles(settings, {} as SillyTavernContext)
    ).toEqual({migrated: 1, skipped: false});
    const migrated = settings.vibeTransferLibraryItems![0];
    expect(migrated.source).toEqual({
      hash,
      path,
      mimeType: 'image/png',
      fingerprint: 'original-fingerprint',
    });
    expect(migrated.encodings['v4-5full'].unknown.encoding).toBe(
      'already-paid'
    );
    const backup = files.get(settings.vibeSourceMigrationBackupPath!)!;
    expect(new TextDecoder().decode(backup)).not.toContain(
      'never-backup-this-key'
    );
    const calls = fetchMock.mock.calls.length;
    expect(
      await migrateVibeSourcesToFiles(settings, {} as SillyTavernContext)
    ).toEqual({migrated: 0, skipped: false});
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });
  it('reads old hash-only files with the companion absent, without changing cache identity', async () => {
    files.set(legacy, png);
    const settings = config([item({source: {hash, fingerprint: 'unchanged'}})]);
    await migrateVibeSourcesToFiles(settings, {} as SillyTavernContext);
    expect(settings.vibeTransferLibraryItems![0].source).toEqual({
      hash,
      path: legacy,
      fingerprint: 'unchanged',
    });
    expect(files.has(legacy)).toBe(true);
    expect(
      fetchMock.mock.calls.every(
        ([url]) => !String(url).includes('/api/plugins/')
      )
    ).toBe(true);
  });
  it('retains inline data if snapshot persistence fails', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/csrf-token' ? json({token: 'csrf'}) : json({}, 500)
    );
    const settings = config([item()]);
    expect(
      (await migrateVibeSourcesToFiles(settings, {} as SillyTavernContext))
        .skipped
    ).toBe(true);
    expect(settings.vibeTransferLibraryItems![0].source?.dataUrl).toBe(image);
  });
  it('retains inline imports if core upload is unavailable', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/csrf-token' ? json({token: 'csrf'}) : json({}, 404)
    );
    const original = item();
    const result = await migrateVibeLibraryItemsToFiles([original]);
    expect(result.items[0]).toBe(original);
    expect(result.skipped).toBe(true);
  });
  it('preserves missing-source entries and does not reclassify thumbnails as source data', async () => {
    const cached = item({source: {hash, path}, previewImage: 'thumbnail'});
    expect(needsVibeSourceMigration(config([cached]))).toBe(false);
    const encodedOnly = item({source: undefined, previewImage: image});
    expect(needsVibeSourceMigration(config([encodedOnly]))).toBe(false);
    const unchanged = await migrateVibeLibraryItemsToFiles([encodedOnly]);
    expect(unchanged.items[0]).toBe(encodedOnly);
    expect(unchanged.migrated).toBe(0);
    const missing = item({source: {hash}});
    const result = await migrateVibeLibraryItemsToFiles([missing]);
    expect(result.items[0]).toBe(missing);
    expect(result.items[0].encodings['v4-5full'].unknown.encoding).toBe(
      'already-paid'
    );
  });
  it('does not replace an edited source with an older asynchronous snapshot', async () => {
    const settings = config([item()]);
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/files/verify') {
        settings.vibeTransferLibraryItems![0].source!.dataUrl =
          'new-user-source';
        settings.vibeTransferLibraryItems![0].name = 'user edit';
      }
      return originalFetch(url, init);
    });
    await migrateVibeSourcesToFiles(settings, {} as SillyTavernContext);
    expect(settings.vibeTransferLibraryItems![0].name).toBe('user edit');
    expect(settings.vibeTransferLibraryItems![0].source?.dataUrl).toBe(
      'new-user-source'
    );
  });
  it('preserves source identity edits even when the inline image is unchanged', async () => {
    const settings = config([item()]);
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/files/verify') {
        settings.vibeTransferLibraryItems![0].source!.fingerprint =
          'new-source-identity';
      }
      return originalFetch(url, init);
    });
    await migrateVibeSourcesToFiles(settings, {} as SillyTavernContext);
    expect(settings.vibeTransferLibraryItems![0].source).toEqual({
      dataUrl: image,
      fingerprint: 'new-source-identity',
    });
  });
});
