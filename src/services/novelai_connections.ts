import {EXTENSION_NAME} from '../constants';
import {AutoIllustratorError} from '../utils/error_utils';

export interface NovelAiConnection {
  id: string;
  name: string;
  url: string;
  key: string;
  encodeUrl?: string;
  upscaleUrl?: string;
  modelsUrl?: string;
  models?: string[];
}

export const NOVELAI_OFFICIAL_ID = 'nai_official';
export const NOVELAI_OFFICIAL_URL = 'https://image.novelai.net';

export function normalizeNovelAiConnections(
  value: unknown
): NovelAiConnection[] {
  const result: NovelAiConnection[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
    if (!raw.id || result.some(item => item.id === raw.id)) continue;
    const read = (key: string): string =>
      typeof raw[key] === 'string' ? raw[key].trim() : '';
    result.push({
      id: raw.id,
      name: read('name') || raw.id,
      url: raw.id === NOVELAI_OFFICIAL_ID ? NOVELAI_OFFICIAL_URL : read('url'),
      key: read('key'),
      encodeUrl: read('encodeUrl'),
      upscaleUrl: read('upscaleUrl'),
      modelsUrl: read('modelsUrl'),
      models: Array.isArray(raw.models)
        ? [
            ...new Set<string>(
              raw.models.filter(
                (model: unknown): model is string => typeof model === 'string'
              )
            ),
          ]
        : [],
    });
  }
  if (!result.some(item => item.id === NOVELAI_OFFICIAL_ID)) {
    result.unshift({
      id: NOVELAI_OFFICIAL_ID,
      name: 'NovelAI',
      url: NOVELAI_OFFICIAL_URL,
      key: '',
    });
  }
  return result;
}

/** Copies credentials at task start; edits cannot retarget a running request. */
export function getNovelAiConnection(
  context: SillyTavernContext
): NovelAiConnection {
  const settings = context.extensionSettings?.[EXTENSION_NAME];
  const connections = normalizeNovelAiConnections(settings?.novelAiConnections);
  const selected =
    settings?.novelAiDirectGeneration === true
      ? settings.novelAiConnectionId || NOVELAI_OFFICIAL_ID
      : NOVELAI_OFFICIAL_ID;
  const connection = connections.find(item => item.id === selected);
  if (!connection || !connection.key) {
    throw new AutoIllustratorError(
      'image-nai-connection-required',
      'NAI connection requires an API key'
    );
  }
  return {...connection};
}

export function shouldUseNovelAiDirect(context: SillyTavernContext): boolean {
  return (
    context.extensionSettings?.sd?.source === 'novel' &&
    context.extensionSettings?.[EXTENSION_NAME]?.novelAiDirectGeneration ===
      true
  );
}
