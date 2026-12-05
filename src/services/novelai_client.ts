import {unzipSync} from 'fflate';
import {t} from '../i18n';
import {AutoIllustratorError} from '../utils/error_utils';
import {bytesToBase64, imageFormat} from './image_binary';
import {buildModelsUrl, parseAvailableModels} from './independent_llm';
import {isNovelAiTextModel} from './novelai_models';
import {
  NOVELAI_OFFICIAL_URL,
  type NovelAiConnection,
} from './novelai_connections';

const MAX_BYTES = 64 * 1024 * 1024;
export type NovelAiOperation =
  | 'generate-image'
  | 'encode-vibe'
  | 'upscale'
  | 'models';

export function resolveNovelAiUrl(
  connection: NovelAiConnection,
  operation: NovelAiOperation
): string {
  const override =
    operation === 'encode-vibe'
      ? connection.encodeUrl
      : operation === 'upscale'
        ? connection.upscaleUrl
        : operation === 'models'
          ? connection.modelsUrl
          : '';
  const base = connection.url.trim().replace(/\/+$/, '');
  const fullEndpoint = /\/(?:generate-image|encode-vibe|upscale)$/.test(base);
  const root = fullEndpoint ? base.replace(/\/[^/]+$/, '') : base;
  const official =
    base === NOVELAI_OFFICIAL_URL ||
    base === `${NOVELAI_OFFICIAL_URL}/ai` ||
    base.startsWith(`${NOVELAI_OFFICIAL_URL}/ai/`);
  const address =
    override ||
    (operation === 'models'
      ? buildModelsUrl(root.replace(/\/ai$/, ''))
      : operation === 'upscale' && official
        ? 'https://api.novelai.net/ai/upscale'
        : `${root}${fullEndpoint || root.endsWith('/ai') ? '' : '/ai'}/${operation}`);
  const url = new URL(address);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw new AutoIllustratorError('image-request-failed', 'Invalid NAI URL');
  return url.href;
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

async function readLimited(response: Response): Promise<Uint8Array> {
  if (Number(response.headers.get('Content-Length')) > MAX_BYTES)
    throw new Error('NAI response too large');
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error('NAI response too large');
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) throw new Error('NAI response too large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/** No implicit generation retry: a lost response may already have been billed. */
export async function requestNovelAi(
  connection: NovelAiConnection,
  operation: NovelAiOperation,
  body: unknown,
  signal?: AbortSignal
): Promise<Uint8Array> {
  aborted(signal);
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  signal?.addEventListener('abort', abort, {once: true});
  const timeout = setTimeout(abort, operation === 'models' ? 15000 : 180000);
  try {
    const response = await fetch(resolveNovelAiUrl(connection, operation), {
      method: operation === 'models' ? 'GET' : 'POST',
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${connection.key}`,
        'Content-Type': 'application/json',
      },
      body: operation === 'models' ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      // Never echo a provider body: some gateways reflect credentials/prompts.
      throw new AutoIllustratorError(
        'image-request-failed',
        'NAI request failed',
        `HTTP ${response.status}`
      );
    }
    const contentType = response.headers.get('Content-Type') || '';
    if (operation !== 'models' && /\b(?:json|html)\b/i.test(contentType)) {
      throw new AutoIllustratorError(
        'image-empty-response',
        'NAI returned an error document'
      );
    }
    const bytes = await readLimited(response);
    aborted(controller.signal);
    if (!bytes.length) throw new Error('Empty NAI response');
    return bytes;
  } catch (error) {
    aborted(signal);
    if (error instanceof AutoIllustratorError) throw error;
    throw new AutoIllustratorError(
      'image-request-failed',
      'NAI connection failed',
      controller.signal.aborted ? t('nai.timeout') : t('nai.networkError')
    );
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

/** Metadata lookup only. A listed model does not prove generation/Vibe support. */
export async function fetchNovelAiModels(
  connection: NovelAiConnection
): Promise<string[]> {
  const bytes = await requestNovelAi(connection, 'models', undefined);
  try {
    const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return [...new Set(parseAvailableModels(data).filter(isNovelAiTextModel))];
  } catch {
    throw new AutoIllustratorError(
      'image-empty-response',
      'Invalid NAI model list'
    );
  }
}

export function decodeNovelAiImage(bytes: Uint8Array): {
  data: string;
  format: string;
} {
  let image = bytes;
  if (bytes.length > MAX_BYTES) throw new Error('NAI response too large');
  if (!imageFormat(bytes)) {
    let selected = false;
    const files = unzipSync(bytes, {
      filter: entry => {
        if (
          selected ||
          !/\.(png|jpe?g|webp)$/i.test(entry.name) ||
          entry.originalSize > MAX_BYTES
        )
          return false;
        selected = true;
        return true;
      },
    });
    image = Object.values(files)[0];
  }
  const format = image && imageFormat(image);
  if (!format)
    throw new AutoIllustratorError(
      'image-empty-response',
      'NAI response has no supported image'
    );
  return {data: bytesToBase64(image), format};
}

export async function generateNovelAi(
  connection: NovelAiConnection,
  body: unknown,
  signal?: AbortSignal
) {
  return decodeNovelAiImage(
    await requestNovelAi(connection, 'generate-image', body, signal)
  );
}

export async function upscaleNovelAi(
  connection: NovelAiConnection,
  image: {data: string; format: string},
  dimensions: {width: number; height: number; upscale_ratio: number},
  signal?: AbortSignal
) {
  if (![2, 4].includes(dimensions.upscale_ratio)) return image;
  try {
    return decodeNovelAiImage(
      await requestNovelAi(
        connection,
        'upscale',
        {
          image: image.data,
          width: dimensions.width,
          height: dimensions.height,
          scale: dimensions.upscale_ratio,
        },
        signal
      )
    );
  } catch {
    aborted(signal);
    return image;
  }
}
