/**
 * NovelAI Vibe Transfer service.
 *
 * This service keeps the normal `/sd` route untouched unless Vibe Transfer is
 * enabled and at least one valid reference image exists.
 */

import {VIBE_TRANSFER} from '../constants';
import type {
  VibeLibraryItem,
  VibeTransferEncodedCache,
  VibeTransferCombination,
  VibeTransferGenerationConfig,
  VibeTransferReferenceImage,
} from '../types';
import {AutoIllustratorError} from '../utils/error_utils';
import {getNovelAiConnection} from './novelai_connections';
import {
  generateNovelAi,
  requestNovelAi,
  upscaleNovelAi,
} from './novelai_client';
import {buildNovelAiRequestBody} from './novelai_request';
import {fetchVibeSourceDataUrl} from './vibe_source_client';
import {getVibeInlineSource} from './vibe_source_image';
import {bytesToBase64} from './image_binary';
import {
  buildNovelAiBasePayload,
  clamp01,
  fingerprintString,
  normalizeBase64Image,
  saveBase64AsFile,
} from './novelai_common';
import {
  findVibeEncodingForModel,
  findVibeEncodingForModelAndInformation,
  modelToVibeBundleKey,
  VIBE_BUNDLE_DEFAULT_ENCODING_SLOT,
} from './vibe_bundle';

export interface NovelAiAdvancedPayload {
  prompt: string;
  model: string;
  sampler: string;
  scheduler: string;
  steps: number;
  scale: number;
  width: number;
  height: number;
  negative_prompt: string;
  upscale_ratio: number;
  decrisper: boolean;
  sm: boolean;
  sm_dyn: boolean;
  variety_boost: boolean;
  seed?: number;
  reference_image_multiple: string[];
  reference_objects: VibeTransferReferenceImage[];
  reference_image_ids: string[];
  reference_encoded_vibe_multiple: (string | null)[];
  reference_source_fingerprint_multiple: string[];
  /**
   * Content hash of each reference's source image in core user-file storage, or ''
   * when the source is still inline / unavailable. Lets the client read the
   * source bytes from disk when an encoding cache miss forces a re-encode.
   */
  reference_source_hash_multiple: string[];
  reference_information_extracted_multiple: number[];
  reference_strength_multiple: number[];
}

function findEncodedVibeCache(
  image: VibeTransferReferenceImage,
  model: string,
  informationExtracted: number,
  sourceFingerprint: string
): VibeTransferEncodedCache | null {
  const caches = Array.isArray(image.encodedVibes) ? image.encodedVibes : [];
  return (
    caches.find(
      cache =>
        cache.model === model &&
        cache.informationExtracted === informationExtracted &&
        cache.sourceFingerprint === sourceFingerprint &&
        cache.encoded.length > 0
    ) ?? null
  );
}

function referenceToLibraryItem(
  image: VibeTransferReferenceImage
): VibeLibraryItem {
  const normalizedSource = normalizeBase64Image(image.dataUrl);
  return {
    id: image.id,
    name: image.name,
    enabled: image.enabled,
    tags: image.tags,
    createdAt: image.addedAt,
    updatedAt: image.addedAt,
    source: {
      ...(image.dataUrl ? {dataUrl: image.dataUrl} : {}),
      ...(image.sourceHash ? {hash: image.sourceHash} : {}),
      ...(image.sourcePath ? {path: image.sourcePath} : {}),
      ...(normalizedSource
        ? {fingerprint: fingerprintString(normalizedSource)}
        : {}),
      ...(image.sourceMimeType ? {mimeType: image.sourceMimeType} : {}),
    },
    ...(image.dataUrl ? {previewImage: image.dataUrl} : {}),
    encodings: {},
    legacyReferenceId: image.id,
  };
}

function referenceToLegacyReference(
  item: VibeLibraryItem
): VibeTransferReferenceImage {
  return {
    id: item.legacyReferenceId ?? item.id,
    name: item.name,
    dataUrl: getVibeInlineSource(item),
    ...(item.source?.hash ? {sourceHash: item.source.hash} : {}),
    ...(item.source?.path ? {sourcePath: item.source.path} : {}),
    ...(item.source?.mimeType ? {sourceMimeType: item.source.mimeType} : {}),
    tags: item.tags,
    enabled: item.enabled,
    addedAt: item.createdAt,
  };
}

function resolvePerVibeStrength(
  item: VibeLibraryItem,
  config: VibeTransferGenerationConfig
): number {
  if (item.generation?.strength !== undefined) {
    return clamp01(item.generation.strength, config.referenceStrength);
  }
  if (item.importInfo?.strength !== undefined) {
    return clamp01(item.importInfo.strength, config.referenceStrength);
  }
  return config.referenceStrength;
}

function resolvePerVibeInformation(
  item: VibeLibraryItem,
  config: VibeTransferGenerationConfig
): number {
  if (item.generation?.information_extracted !== undefined) {
    return clamp01(
      item.generation.information_extracted,
      config.informationExtracted
    );
  }
  if (item.importInfo?.information_extracted !== undefined) {
    return clamp01(
      item.importInfo.information_extracted,
      config.informationExtracted
    );
  }
  return config.informationExtracted;
}

function resolveCombinationItemGeneration(
  item: VibeLibraryItem,
  combination: VibeTransferCombination,
  fallbackConfig: VibeTransferGenerationConfig
): VibeLibraryItem['generation'] | undefined {
  const saved = combination.itemGenerations?.[item.id];
  if (saved) return {...saved};

  if (
    combination.referenceStrength !== undefined ||
    combination.informationExtracted !== undefined
  ) {
    return {
      inheritGlobalStrength: false,
      strength:
        combination.referenceStrength !== undefined
          ? clamp01(
              combination.referenceStrength,
              fallbackConfig.referenceStrength
            )
          : resolvePerVibeStrength(item, fallbackConfig),
      inheritGlobalInformationExtracted: false,
      information_extracted:
        combination.informationExtracted !== undefined
          ? clamp01(
              combination.informationExtracted,
              fallbackConfig.informationExtracted
            )
          : resolvePerVibeInformation(item, fallbackConfig),
    };
  }

  return item.generation ? {...item.generation} : undefined;
}

export function buildVibeTransferConfigFromSettings(
  settings: AutoIllustratorSettings
): VibeTransferGenerationConfig {
  const rawImages = Array.isArray(settings.vibeTransferReferenceImages)
    ? settings.vibeTransferReferenceImages
    : [];
  const referenceImages = rawImages
    .filter(
      (entry): entry is VibeTransferReferenceImage =>
        !!entry &&
        typeof entry === 'object' &&
        typeof entry.id === 'string' &&
        typeof entry.name === 'string' &&
        typeof entry.dataUrl === 'string' &&
        entry.enabled !== false
    )
    .slice(0, VIBE_TRANSFER.MAX_ACTIVE_REFERENCES);
  const rawLibraryItems = Array.isArray(settings.vibeTransferLibraryItems)
    ? settings.vibeTransferLibraryItems
    : [];
  const libraryItems =
    rawLibraryItems.length > 0
      ? rawLibraryItems
          .filter(
            (entry): entry is VibeLibraryItem =>
              !!entry &&
              typeof entry === 'object' &&
              typeof entry.id === 'string' &&
              typeof entry.name === 'string' &&
              entry.enabled !== false
          )
          .slice(0, VIBE_TRANSFER.MAX_ACTIVE_REFERENCES)
      : referenceImages.map(referenceToLibraryItem);

  return {
    enabled: !!settings.vibeTransferEnabled,
    referenceImages,
    libraryItems,
    referenceStrength: clamp01(
      settings.vibeTransferReferenceStrength,
      VIBE_TRANSFER.DEFAULT_REFERENCE_STRENGTH
    ),
    informationExtracted: clamp01(
      settings.vibeTransferInformationExtracted,
      VIBE_TRANSFER.DEFAULT_INFORMATION_EXTRACTED
    ),
  };
}

export function shouldUseVibeTransfer(
  config?: VibeTransferGenerationConfig
): config is VibeTransferGenerationConfig {
  return (
    !!config?.enabled &&
    (config.libraryItems.length > 0 || config.referenceImages.length > 0)
  );
}

export interface VibeCombinationRandomConfig {
  enabled: boolean;
  /** Whitelist of combination IDs eligible for random pick. Empty = all. */
  whitelist: string[];
}

export interface PickedVibeCombination {
  id: string;
  name: string;
  config: VibeTransferGenerationConfig;
}

export function pickRandomVibeCombinationConfig(
  settings: AutoIllustratorSettings,
  config: VibeCombinationRandomConfig
): PickedVibeCombination | null {
  if (!config.enabled || !settings.vibeTransferEnabled) return null;

  const libraryItems = Array.isArray(settings.vibeTransferLibraryItems)
    ? settings.vibeTransferLibraryItems
    : [];
  if (libraryItems.length === 0) return null;

  const itemById = new Map(libraryItems.map(item => [item.id, item]));
  const combinations = (
    Array.isArray(settings.vibeTransferCombinations)
      ? settings.vibeTransferCombinations
      : []
  ).filter(
    (combination): combination is VibeTransferCombination =>
      !!combination &&
      typeof combination.id === 'string' &&
      typeof combination.name === 'string' &&
      Array.isArray(combination.itemIds) &&
      combination.itemIds.some(id => itemById.has(id))
  );
  if (combinations.length === 0) return null;

  const eligible =
    config.whitelist.length === 0
      ? combinations
      : combinations.filter(combination =>
          config.whitelist.includes(combination.id)
        );
  if (eligible.length === 0) return null;

  const picked = eligible[Math.floor(Math.random() * eligible.length)];
  const baseConfig = buildVibeTransferConfigFromSettings(settings);
  const selectedItems = picked.itemIds
    .map(id => itemById.get(id))
    .filter((item): item is VibeLibraryItem => !!item)
    .map(item => {
      const generation = resolveCombinationItemGeneration(
        item,
        picked,
        baseConfig
      );
      return {
        ...item,
        enabled: true,
        ...(generation ? {generation: {...generation}} : {}),
      };
    });

  if (selectedItems.length === 0) return null;

  return {
    id: picked.id,
    name: picked.name,
    config: {
      ...baseConfig,
      enabled: true,
      libraryItems: selectedItems.slice(0, VIBE_TRANSFER.MAX_ACTIVE_REFERENCES),
      referenceImages: [],
    },
  };
}

export function buildVibeCombinationRandomConfigFromSettings(
  settings: AutoIllustratorSettings
): VibeCombinationRandomConfig {
  if (settings.generationStyleMode === 'fixed') {
    const preset = Array.isArray(settings.generationStylePresets)
      ? settings.generationStylePresets.find(
          entry => entry.id === settings.currentGenerationStylePresetId
        )
      : undefined;
    const fixedId =
      typeof preset?.vibeCombinationId === 'string'
        ? preset.vibeCombinationId.trim()
        : typeof settings.fixedVibeCombinationId === 'string'
          ? settings.fixedVibeCombinationId.trim()
          : '';
    return {
      enabled: !!fixedId,
      whitelist: fixedId ? [fixedId] : [],
    };
  }

  if (settings.generationStyleMode === 'off') {
    return {
      enabled: false,
      whitelist: [],
    };
  }

  return {
    enabled: !!settings.randomizeVibeCombinationPerGeneration,
    whitelist: Array.isArray(settings.vibeCombinationPoolWhitelist)
      ? [...settings.vibeCombinationPoolWhitelist]
      : [],
  };
}

export function buildNovelAiAdvancedPayload(
  prompt: string,
  context: SillyTavernContext,
  config: VibeTransferGenerationConfig
): NovelAiAdvancedPayload {
  const basePayload = buildNovelAiBasePayload(prompt, context);
  const model = basePayload.model;
  const legacyById = new Map(
    config.referenceImages.map(image => [image.id, image])
  );
  const sourceItems =
    config.libraryItems.length > 0
      ? config.libraryItems
      : config.referenceImages.map(referenceToLibraryItem);
  const referenceEntries = sourceItems
    .filter(item => item.enabled !== false)
    .map(item => {
      const sourceDataUrl = getVibeInlineSource(item);
      const normalized = sourceDataUrl
        ? normalizeBase64Image(sourceDataUrl)
        : null;
      // After migration the inline base64 is gone; the bytes live on the
      // user files keyed by `source.hash`. Treat a stored hash as "has a source"
      // so encode-cache lookup and re-encode still work.
      const sourceHash = item.source?.hash ?? '';
      const hasSource = !!normalized || !!sourceHash;
      // Fingerprint drives encode-cache matching. Prefer recomputing it from
      // inline bytes; fall back to the preserved fingerprint saved before the
      // bytes were moved off to core user-file storage.
      const sourceFingerprint = normalized
        ? fingerprintString(normalized)
        : item.source?.fingerprint ?? '';
      const legacyReference =
        legacyById.get(item.legacyReferenceId ?? item.id) ??
        (item.source?.dataUrl
          ? ({
              id: item.legacyReferenceId ?? item.id,
              name: item.name,
              dataUrl: item.source.dataUrl,
              tags: item.tags,
              enabled: item.enabled,
              addedAt: item.createdAt,
            } satisfies VibeTransferReferenceImage)
          : null);
      const informationExtracted = resolvePerVibeInformation(item, config);
      const cache =
        legacyReference && sourceFingerprint
          ? findEncodedVibeCache(
              legacyReference,
              model,
              informationExtracted,
              sourceFingerprint
            )
          : null;
      const sourceItemEncoding = hasSource
        ? findVibeEncodingForModelAndInformation(
            item,
            model,
            informationExtracted
          )
        : null;
      const bundleEncoding = hasSource
        ? null
        : findVibeEncodingForModel(item, model);
      const encoded =
        cache?.encoded ??
        sourceItemEncoding?.encoding ??
        bundleEncoding?.encoding ??
        null;
      if (!hasSource && !encoded) return null;
      return {
        image: legacyReference,
        item,
        normalized: normalized ?? '',
        sourceHash,
        sourceFingerprint,
        encoded,
        informationExtracted,
        strength: resolvePerVibeStrength(item, config),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => !!entry);

  return {
    ...basePayload,
    reference_image_multiple: referenceEntries.map(entry => entry.normalized),
    reference_objects: referenceEntries.map(
      entry => entry.image ?? referenceToLegacyReference(entry.item)
    ),
    reference_image_ids: referenceEntries.map(entry => entry.item.id),
    reference_encoded_vibe_multiple: referenceEntries.map(
      entry => entry.encoded
    ),
    reference_source_fingerprint_multiple: referenceEntries.map(
      entry => entry.sourceFingerprint
    ),
    reference_source_hash_multiple: referenceEntries.map(
      entry => entry.sourceHash
    ),
    reference_information_extracted_multiple: referenceEntries.map(
      entry => entry.informationExtracted
    ),
    reference_strength_multiple: referenceEntries.map(entry => entry.strength),
  };
}

export function mergeVibeTransferReferenceUpdates(
  existingReferences: VibeTransferReferenceImage[],
  updatedReferences: VibeTransferReferenceImage[]
): VibeTransferReferenceImage[] {
  const updates = new Map(
    updatedReferences
      .filter(ref => ref && typeof ref.id === 'string')
      .map(ref => [ref.id, ref])
  );
  return existingReferences.map(reference => {
    const update = updates.get(reference.id);
    if (!update) return reference;
    const incoming = update.encodedVibes ?? [];
    return {
      ...reference,
      encodedVibes: [
        ...incoming,
        ...(reference.encodedVibes ?? []).filter(
          old =>
            !incoming.some(
              cache =>
                cache.model === old.model &&
                cache.informationExtracted === old.informationExtracted &&
                cache.sourceFingerprint === old.sourceFingerprint
            )
        ),
      ].slice(0, VIBE_TRANSFER.MAX_ENCODED_CACHE_PER_REFERENCE),
    };
  });
}

export function mergeVibeTransferLibraryItemUpdates(
  existingItems: VibeLibraryItem[],
  updatedReferences: VibeTransferReferenceImage[]
): VibeLibraryItem[] {
  const updates = new Map(
    updatedReferences
      .filter(ref => ref && typeof ref.id === 'string')
      .map(ref => [ref.id, ref])
  );
  return existingItems.map(item => {
    const updated =
      updates.get(item.id) ??
      (item.legacyReferenceId
        ? updates.get(item.legacyReferenceId)
        : undefined);
    if (!updated || !Array.isArray(updated.encodedVibes)) return item;
    const encodings = {...(item.encodings ?? {})};
    updated.encodedVibes.forEach(cache => {
      if (!cache?.encoded || !cache.model) return;
      const modelKey = modelToVibeBundleKey(cache.model);
      const slotKey =
        typeof cache.informationExtracted === 'number'
          ? `information_${cache.informationExtracted
              .toFixed(3)
              .replace('.', '_')}`
          : VIBE_BUNDLE_DEFAULT_ENCODING_SLOT;
      encodings[modelKey] = {
        ...(encodings[modelKey] ?? {}),
        [slotKey]: {
          encoding: cache.encoded,
          sourceFingerprint: cache.sourceFingerprint,
          params: {information_extracted: cache.informationExtracted},
          createdAt: cache.createdAt,
        },
      };
    });
    return {
      ...item,
      legacyReferenceId: item.legacyReferenceId ?? updated.id,
      updatedAt: Date.now(),
      source: {
        ...(item.source ?? {}),
        ...(!item.source?.fingerprint &&
        updated.encodedVibes[0]?.sourceFingerprint
          ? {fingerprint: updated.encodedVibes[0].sourceFingerprint}
          : {}),
      },
      encodings,
    };
  });
}

export async function generateNovelAiVibeTransferImage(
  prompt: string,
  context: SillyTavernContext,
  config: VibeTransferGenerationConfig,
  onReferencesUpdated?: (references: VibeTransferReferenceImage[]) => void,
  signal?: AbortSignal
): Promise<string> {
  const model = context.extensionSettings?.sd?.model;
  if (String(model).startsWith('nai-diffusion-5-')) {
    throw new AutoIllustratorError(
      'image-vibe-model-unsupported',
      'NovelAI V5 does not support Vibe Transfer'
    );
  }

  const payload = buildNovelAiAdvancedPayload(
    prompt,
    context,
    JSON.parse(JSON.stringify(config))
  );

  const hasUsableReference =
    payload.reference_image_multiple.some(value => value.length > 0) ||
    payload.reference_source_hash_multiple.some(value => value.length > 0) ||
    payload.reference_encoded_vibe_multiple.some(
      value => typeof value === 'string' && value.length > 0
    );
  if (!hasUsableReference) {
    throw new AutoIllustratorError(
      'image-empty-response',
      'Vibe Transfer has no valid references'
    );
  }

  const connection = getNovelAiConnection(context);
  const references: string[] = [];
  const modern = payload.model.includes('nai-diffusion-4');
  for (
    let index = 0;
    index < payload.reference_image_multiple.length;
    index++
  ) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let encoded = modern
      ? payload.reference_encoded_vibe_multiple[index]
      : null;
    if (!encoded) {
      const hash = payload.reference_source_hash_multiple[index];
      const source =
        payload.reference_image_multiple[index] ||
        (hash
          ? normalizeBase64Image(
              await fetchVibeSourceDataUrl(
                hash,
                payload.reference_objects[index]?.sourcePath
              )
            )
          : null);
      if (!source)
        throw new AutoIllustratorError(
          'image-empty-response',
          'Vibe source is unavailable'
        );
      if (modern) {
        const bytes = await requestNovelAi(
          connection,
          'encode-vibe',
          {
            image: source,
            model: payload.model,
            information_extracted:
              payload.reference_information_extracted_multiple[index],
          },
          signal
        );
        encoded = bytesToBase64(bytes);
        const reference = payload.reference_objects[index];
        const fingerprint =
          payload.reference_source_fingerprint_multiple[index] ||
          fingerprintString(source);
        const cache = {
          model: payload.model,
          informationExtracted:
            payload.reference_information_extracted_multiple[index],
          sourceFingerprint: fingerprint,
          encoded,
          createdAt: Date.now(),
        };
        // Persist each paid encoding even if a subsequent encoding/generation fails.
        onReferencesUpdated?.([
          {
            ...reference,
            encodedVibes: [
              cache,
              ...(reference.encodedVibes ?? []).filter(
                old =>
                  old.model !== cache.model ||
                  old.informationExtracted !== cache.informationExtracted ||
                  old.sourceFingerprint !== cache.sourceFingerprint
              ),
            ].slice(0, VIBE_TRANSFER.MAX_ENCODED_CACHE_PER_REFERENCE),
          },
        ]);
      } else encoded = source;
    }
    references.push(encoded);
  }
  let image = await generateNovelAi(
    connection,
    buildNovelAiRequestBody(payload, references),
    signal
  );
  image = await upscaleNovelAi(connection, image, payload, signal);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  return saveBase64AsFile(image.data, context, image.format);
}

export async function generateNovelAiDirectImage(
  prompt: string,
  context: SillyTavernContext,
  signal?: AbortSignal
): Promise<string> {
  const connection = getNovelAiConnection(context);
  const payload = buildNovelAiBasePayload(prompt, context);
  let image = await generateNovelAi(
    connection,
    buildNovelAiRequestBody(payload),
    signal
  );
  image = await upscaleNovelAi(connection, image, payload, signal);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  return saveBase64AsFile(image.data, context, image.format);
}
