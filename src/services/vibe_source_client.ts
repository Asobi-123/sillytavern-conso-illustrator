/** Vibe sources use SillyTavern core files; no companion plugin is required. */
import {sha256} from '@noble/hashes/sha256';
import {getInternalRequestHeaders} from '../utils/api';
import {base64ToBytes, bytesToBase64, imageFormat} from './image_binary';

const PREFIX = '/user/files/auto-illustrator-vibe-';
const LEGACY = '/user/files/auto-illustrator-vibe-source/';
const HASH = /^[a-f0-9]{64}$/;
const EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bin'];
const paths = new Map<string, string>();
const uploads = new Map<string, Promise<string>>();
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

// Retain this error type for callers that safely keep inline bytes on failure.
export class VibeSourceBackendUnavailableError extends Error {}

export function sourceContentHash(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), value =>
    value.toString(16).padStart(2, '0')
  ).join('');
}

export function isVibeSourcePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    /^\/user\/files\/auto-illustrator-vibe-(?:source\/)?[a-f0-9]{64}\.(?:jpg|jpeg|png|webp|gif|bin)$/.test(
      path
    )
  );
}

export function clearVibeSourcePathCache(): void {
  paths.clear();
  uploads.clear();
}

export function getVibeSourceUrl(
  hash: string,
  path?: string,
  mimeType?: string
): string {
  if (isVibeSourcePath(path)) return path;
  if (!HASH.test(hash)) return '';
  const extension =
    mimeType === 'image/png'
      ? 'png'
      : mimeType === 'image/webp'
        ? 'webp'
        : mimeType === 'image/gif'
          ? 'gif'
          : 'jpg';
  return paths.get(hash) ?? `${LEGACY}${hash}.${extension}`;
}

function candidates(hash: string, path?: string): string[] {
  if (!HASH.test(hash)) throw new Error('Invalid Vibe source hash');
  return [
    ...new Set(
      [
        isVibeSourcePath(path) ? path : '',
        paths.get(hash) ?? '',
        ...EXTENSIONS.flatMap(extension => [
          `${PREFIX}${hash}.${extension}`,
          `${LEGACY}${hash}.${extension}`,
        ]),
      ].filter(Boolean)
    ),
  ];
}

export async function resolveVibeSourcePath(
  hash: string,
  path?: string
): Promise<string> {
  const urls = candidates(hash, path);
  const response = await fetch('/api/files/verify', {
    method: 'POST',
    headers: await getInternalRequestHeaders(),
    body: JSON.stringify({urls}),
  });
  if (!response.ok)
    throw new Error(`Vibe file verification failed: ${response.status}`);
  const verified = (await response.json()) as Record<string, boolean>;
  const found = urls.find(url => verified[url] === true);
  if (!found) throw new Error('Vibe source image is unavailable');
  paths.set(hash, found);
  return found;
}

export async function fetchVibeSourceDataUrl(
  hash: string,
  path?: string
): Promise<string> {
  const url = isVibeSourcePath(path)
    ? path
    : paths.get(hash) ?? (await resolveVibeSourcePath(hash));
  const response = await fetch(url, {
    headers: await getInternalRequestHeaders(),
  });
  if (!response.ok)
    throw new Error(`Vibe source fetch failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_SOURCE_BYTES)
    throw new Error('Invalid Vibe source image size');
  const format = imageFormat(bytes);
  const mime =
    format === 'jpg'
      ? 'image/jpeg'
      : format
        ? `image/${format}`
        : response.headers.get('Content-Type');
  if (!mime?.startsWith('image/'))
    throw new Error('Vibe source is not an image');
  paths.set(hash, url);
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

async function uploadSource(hash: string, bytes: Uint8Array): Promise<string> {
  const format = imageFormat(bytes);
  if (!format) throw new Error('Unsupported Vibe source image');
  const extension = format === 'jpg' ? 'jpg' : format;
  const path = `${PREFIX}${hash}.${extension}`;
  const verify = await fetch('/api/files/verify', {
    method: 'POST',
    headers: await getInternalRequestHeaders(),
    body: JSON.stringify({urls: [path]}),
  });
  const exists = verify.ok && (await verify.json())[path] === true;
  if (!exists) {
    const response = await fetch('/api/files/upload', {
      method: 'POST',
      headers: await getInternalRequestHeaders(),
      body: JSON.stringify({
        name: path.split('/').pop(),
        data: bytesToBase64(bytes),
      }),
    });
    if (!response.ok)
      throw new VibeSourceBackendUnavailableError(
        `Vibe source upload failed: ${response.status}`
      );
    const stored = (await response.json()) as {path?: string};
    if (stored.path !== path && stored.path !== path.slice(1))
      throw new Error('Unexpected Vibe source upload path');
  }
  // Verify the actual stored bytes before callers remove their inline copy.
  const stored = await fetch(path, {
    headers: await getInternalRequestHeaders(),
  });
  if (
    !stored.ok ||
    sourceContentHash(new Uint8Array(await stored.arrayBuffer())) !== hash
  )
    throw new Error('Vibe source upload verification failed');
  paths.set(hash, path);
  return hash;
}

export async function storeVibeSources(images: string[]): Promise<string[]> {
  return Promise.all(
    images.map(async image => {
      const bytes = base64ToBytes(image);
      if (!bytes.length || bytes.length > MAX_SOURCE_BYTES)
        throw new Error('Invalid Vibe source image size');
      const hash = sourceContentHash(bytes);
      let pending = uploads.get(hash);
      if (!pending) {
        pending = uploadSource(hash, bytes);
        uploads.set(hash, pending);
      }
      try {
        return await pending;
      } finally {
        if (uploads.get(hash) === pending) uploads.delete(hash);
      }
    })
  );
}

export async function storeVibeSource(image: string): Promise<string> {
  return (await storeVibeSources([image]))[0];
}

export async function checkVibeSources(hashes: string[]): Promise<Set<string>> {
  const present = new Set<string>();
  await Promise.all(
    hashes.map(async hash => {
      try {
        await resolveVibeSourcePath(hash);
        present.add(hash);
      } catch {
        /* preserve source metadata */
      }
    })
  );
  return present;
}

/** No implicit file deletion: other references and old versions may still use it. */
export async function pruneVibeSources(
  keepHashes: Iterable<string>
): Promise<number> {
  void keepHashes;
  return 0;
}
