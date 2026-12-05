import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clearCsrfTokenCache} from '../utils/api';
import {base64ToBytes, bytesToBase64} from './image_binary';
import {
  checkVibeSources,
  clearVibeSourcePathCache,
  fetchVibeSourceDataUrl,
  getVibeSourceUrl,
  isVibeSourcePath,
  pruneVibeSources,
  resolveVibeSourcePath,
  sourceContentHash,
  storeVibeSources,
} from './vibe_source_client';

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
let files: Map<string, Uint8Array>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  files = new Map();
  clearCsrfTokenCache();
  clearVibeSourcePathCache();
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
      const bytes = files.get(url);
      return bytes
        ? new Response(bytes, {headers: {'Content-Type': 'image/png'}})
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

describe('core Vibe source files', () => {
  it('stores actual image bytes once, verifies them, and returns content hashes', async () => {
    expect(await storeVibeSources([image, image])).toEqual([hash, hash]);
    expect(files.get(path)).toEqual(png);
    expect(
      fetchMock.mock.calls.filter(([url]) => url === '/api/files/upload')
    ).toHaveLength(1);
    expect(getVibeSourceUrl(hash)).toBe(path);
    expect(await fetchVibeSourceDataUrl(hash)).toBe(image);
    expect(
      fetchMock.mock.calls.every(
        ([url]) => !String(url).includes('/api/plugins/')
      )
    ).toBe(true);
  });
  it('resolves hash-only old sources through core routes without the old plugin', async () => {
    files.set(legacy, png);
    expect(await resolveVibeSourcePath(hash)).toBe(legacy);
    expect(await fetchVibeSourceDataUrl(hash)).toBe(image);
    expect(await checkVibeSources([hash])).toEqual(new Set([hash]));
  });
  it('does not accept remote or traversal paths and keeps missing-source failures recoverable', async () => {
    expect(isVibeSourcePath('https://evil.test/image.png')).toBe(false);
    expect(isVibeSourcePath('/user/files/../secrets.json')).toBe(false);
    expect(getVibeSourceUrl('invalid')).toBe('');
    await expect(fetchVibeSourceDataUrl(hash)).rejects.toThrow();
    expect(await checkVibeSources([hash])).toEqual(new Set());
  });
  it('does not report success when uploaded bytes fail verification', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/csrf-token'
        ? json({token: 'csrf'})
        : url === '/api/files/verify'
          ? json({})
          : url === '/api/files/upload'
            ? json({path})
            : new Response('wrong bytes')
    );
    await expect(storeVibeSources([image])).rejects.toThrow('verification');
  });
  it('empty upload and cleanup never delete existing user files', async () => {
    expect(await storeVibeSources([])).toEqual([]);
    expect(await pruneVibeSources([])).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
