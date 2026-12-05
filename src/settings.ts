/**
 * Settings Module
 * Handles loading, saving, and managing extension settings
 */

import {getDefaultMetaPrompt, getPresetById} from './meta_prompt_presets';
import {getIndependentLlmPresetById} from './independent_llm_presets';
import {createStandaloneGenerationContent} from './standalone_generation_ui';
import {createPromptLibraryContent} from './prompt_library_ui';
import {createTagCatalogContent} from './tag_catalog_ui';
import {createPresetImportContent} from './preset_import_ui';
import type {
  CharacterFixedTagEntry,
  CharacterFixedTagScopes,
  GenerationStylePreset,
  TagCatalogEntry,
  VibeLibraryGenerationSettings,
  VibeLibraryItem,
  VibeTransferCombination,
  VibeTransferEncodedCache,
  VibeTransferPreset,
  VibeTransferReferenceImage,
} from './types';
import {
  EXTENSION_NAME,
  DEFAULT_SETTINGS,
  STREAMING_POLL_INTERVAL,
  MAX_CONCURRENT_GENERATIONS,
  MIN_GENERATION_INTERVAL,
  MAX_PROMPTS_PER_MESSAGE,
  CONTEXT_MESSAGE_COUNT,
  META_PROMPT_DEPTH,
  FINAL_RECONCILIATION_DELAY,
  IMAGE_DISPLAY_WIDTH,
  IMAGE_RETENTION_DAYS,
  INDEPENDENT_LLM_MAX_TOKENS,
  STANDALONE_PROMPT_COUNT,
  PROMPT_LIBRARY_MAX_ENTRIES,
  TAG_CATALOG_CANDIDATE_LIMIT,
  TAG_CATALOG_CATEGORIES,
  TAG_CATALOG_DEFAULT_CANDIDATE_LIMITS,
  VIBE_TRANSFER,
  UI_ELEMENT_IDS,
  UI_SECTION_IDS,
  EXTENSION_VERSION,
  TUTORIAL_URL,
} from './constants';
import {t} from './i18n';
import {NOVELAI_CONNECTION_ROOT} from './novelai_connection_ui';
import {
  normalizeNovelAiConnections,
  NOVELAI_OFFICIAL_ID,
} from './services/novelai_connections';
import {createLogger} from './logger';
import {
  legacyReferenceToVibeLibraryItem,
  normalizeVibeEncodings,
} from './services/vibe_bundle';
import {
  listNovelAiQualityPresets,
  listNovelAiUcPresets,
} from './services/novelai_presets';

const logger = createLogger('Settings');

export {EXTENSION_NAME};

const TAG_CATALOG_CATEGORY_SET = new Set<string>(TAG_CATALOG_CATEGORIES);

function normalizeCharacterFixedTagEntry(
  value: unknown
): CharacterFixedTagEntry | null {
  if (!value || typeof value !== 'object') return null;

  const candidate = value as Partial<CharacterFixedTagEntry>;
  const names = Array.isArray(candidate.names)
    ? candidate.names
        .filter((name: unknown): name is string => typeof name === 'string')
        .map(name => name.trim())
        .filter(Boolean)
    : [];

  return {
    names: [...new Set(names)],
    tags: typeof candidate.tags === 'string' ? candidate.tags : '',
    enabled: candidate.enabled === true,
  };
}

function normalizeCharacterFixedTagRecords(
  value: unknown
): Record<string, CharacterFixedTagEntry> {
  const source =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const records: Record<string, CharacterFixedTagEntry> = {};

  for (const [rawKey, rawEntry] of Object.entries(source)) {
    const key = rawKey.trim();
    const entry = normalizeCharacterFixedTagEntry(rawEntry);
    if (key && entry) {
      records[key] = entry;
    }
  }

  return records;
}

function normalizeCharacterFixedTagScopes(
  value: unknown,
  legacyValue: unknown
): CharacterFixedTagScopes {
  const source =
    value && typeof value === 'object'
      ? (value as Partial<CharacterFixedTagScopes>)
      : {};
  const legacy = normalizeCharacterFixedTagRecords(source.legacy);

  // Old records have no owner information. Preserve them for explicit assignment,
  // but never make them candidates for automatic injection.
  for (const [key, entry] of Object.entries(
    normalizeCharacterFixedTagRecords(legacyValue)
  )) {
    if (!legacy[key]) {
      legacy[key] = entry;
    }
  }

  return {
    schemaVersion: 2,
    characters: normalizeCharacterFixedTagRecords(source.characters),
    personas: normalizeCharacterFixedTagRecords(source.personas),
    legacy,
  };
}

function normalizeVibeGenerationSettings(
  value: unknown,
  defaults: {strength: number; informationExtracted: number}
): VibeLibraryGenerationSettings {
  const candidate =
    value && typeof value === 'object'
      ? (value as VibeLibraryItem['generation'])
      : undefined;
  return {
    inheritGlobalStrength: false,
    strength:
      typeof candidate?.strength === 'number'
        ? clampFloatSettingValue(
            candidate.strength,
            VIBE_TRANSFER.MIN,
            VIBE_TRANSFER.MAX,
            defaults.strength
          )
        : defaults.strength,
    inheritGlobalInformationExtracted: false,
    information_extracted:
      typeof candidate?.information_extracted === 'number'
        ? clampFloatSettingValue(
            candidate.information_extracted,
            VIBE_TRANSFER.MIN,
            VIBE_TRANSFER.MAX,
            defaults.informationExtracted
          )
        : defaults.informationExtracted,
  };
}

function clampSettingValue(
  value: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const numericValue =
    typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }

  return Math.max(min, Math.min(max, numericValue));
}

function clampFloatSettingValue(
  value: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const numericValue =
    typeof value === 'number' ? value : Number.parseFloat(String(value));
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }

  return Math.max(min, Math.min(max, numericValue));
}

function normalizeTagCatalogEntry(entry: unknown): TagCatalogEntry | null {
  if (!entry || typeof entry !== 'object') return null;
  const candidate = entry as Partial<TagCatalogEntry>;
  const tag = typeof candidate.tag === 'string' ? candidate.tag.trim() : '';
  const label =
    typeof candidate.label === 'string' ? candidate.label.trim() : tag;
  const category =
    typeof candidate.category === 'string' ? candidate.category.trim() : '';

  if (!tag || !TAG_CATALOG_CATEGORY_SET.has(category)) return null;

  const triggers = Array.isArray(candidate.triggers)
    ? candidate.triggers
        .filter(
          (trigger: unknown): trigger is string => typeof trigger === 'string'
        )
        .map(trigger => trigger.trim())
        .filter(Boolean)
    : [];

  return {
    tag,
    label: label || tag,
    category,
    postCount:
      typeof candidate.postCount === 'number' &&
      Number.isFinite(candidate.postCount)
        ? candidate.postCount
        : 0,
    source: 'user',
    ...(triggers.length > 0 ? {triggers: [...new Set(triggers)]} : {}),
  };
}

function normalizeTagBridgeTriggers(value: unknown): Record<string, string[]> {
  const source =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const result: Record<string, string[]> = {};

  for (const [rawTag, rawTriggers] of Object.entries(source)) {
    const tag = rawTag.trim();
    if (!tag || !Array.isArray(rawTriggers)) continue;
    const triggers = rawTriggers
      .filter(
        (trigger: unknown): trigger is string => typeof trigger === 'string'
      )
      .map(trigger => trigger.trim())
      .filter(Boolean);
    if (triggers.length > 0) {
      result[tag] = [...new Set(triggers)];
    }
  }

  return result;
}

function normalizeTagCatalogCandidateLimits(
  value: unknown
): Record<string, number> {
  const source =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const limits: Record<string, number> = {};

  for (const category of Object.keys(TAG_CATALOG_DEFAULT_CANDIDATE_LIMITS)) {
    limits[category] = clampSettingValue(
      source[category],
      TAG_CATALOG_CANDIDATE_LIMIT.MIN,
      TAG_CATALOG_CANDIDATE_LIMIT.MAX,
      TAG_CATALOG_DEFAULT_CANDIDATE_LIMITS[category]
    );
  }

  return limits;
}

function normalizeEncodedVibeCaches(
  value: unknown
): VibeTransferEncodedCache[] {
  return Array.isArray(value)
    ? value
        .filter(
          (cache: unknown): cache is VibeTransferEncodedCache =>
            !!cache &&
            typeof cache === 'object' &&
            typeof (cache as VibeTransferEncodedCache).model === 'string' &&
            typeof (cache as VibeTransferEncodedCache).informationExtracted ===
              'number' &&
            typeof (cache as VibeTransferEncodedCache).sourceFingerprint ===
              'string' &&
            typeof (cache as VibeTransferEncodedCache).encoded === 'string' &&
            typeof (cache as VibeTransferEncodedCache).createdAt === 'number'
        )
        .slice(0, VIBE_TRANSFER.MAX_ENCODED_CACHE_PER_REFERENCE)
    : [];
}

function normalizeVibeTags(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value
            .filter((tag: unknown): tag is string => typeof tag === 'string')
            .map(tag => tag.trim())
            .filter(tag => tag.length > 0)
        ),
      ]
    : [];
}

function normalizeVibeReferenceImages(
  value: unknown
): VibeTransferReferenceImage[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry: unknown): VibeTransferReferenceImage | null => {
      if (!entry || typeof entry !== 'object') {
        return null;
      }
      const candidate = entry as Partial<VibeTransferReferenceImage>;
      if (
        typeof candidate.id !== 'string' ||
        typeof candidate.name !== 'string' ||
        typeof candidate.dataUrl !== 'string' ||
        typeof candidate.addedAt !== 'number'
      ) {
        return null;
      }
      return {
        id: candidate.id,
        name: candidate.name,
        dataUrl: candidate.dataUrl,
        ...(typeof candidate.sourceHash === 'string'
          ? {sourceHash: candidate.sourceHash}
          : {}),
        ...(typeof candidate.sourcePath === 'string'
          ? {sourcePath: candidate.sourcePath}
          : {}),
        ...(typeof candidate.sourceMimeType === 'string'
          ? {sourceMimeType: candidate.sourceMimeType}
          : {}),
        tags: normalizeVibeTags(candidate.tags),
        enabled:
          typeof candidate.enabled === 'boolean' ? candidate.enabled : true,
        encodedVibes: normalizeEncodedVibeCaches(candidate.encodedVibes),
        addedAt: candidate.addedAt,
      };
    })
    .filter(
      (
        entry: VibeTransferReferenceImage | null
      ): entry is VibeTransferReferenceImage => !!entry
    );
}

function normalizeVibeLibraryItems(
  value: unknown,
  defaults: {strength: number; informationExtracted: number} = {
    strength: VIBE_TRANSFER.DEFAULT_REFERENCE_STRENGTH,
    informationExtracted: VIBE_TRANSFER.DEFAULT_INFORMATION_EXTRACTED,
  }
): VibeLibraryItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry: unknown): VibeLibraryItem | null => {
      if (!entry || typeof entry !== 'object') {
        return null;
      }
      const candidate = entry as Partial<VibeLibraryItem>;
      if (
        typeof candidate.id !== 'string' ||
        typeof candidate.name !== 'string' ||
        typeof candidate.createdAt !== 'number' ||
        typeof candidate.updatedAt !== 'number'
      ) {
        return null;
      }

      const encodings = normalizeVibeEncodings(candidate.encodings);
      const source =
        candidate.source && typeof candidate.source === 'object'
          ? {
              ...(typeof candidate.source.path === 'string'
                ? {path: candidate.source.path}
                : {}),
              ...(typeof candidate.source.dataUrl === 'string'
                ? {dataUrl: candidate.source.dataUrl}
                : {}),
              ...(typeof candidate.source.hash === 'string'
                ? {hash: candidate.source.hash}
                : {}),
              ...(typeof candidate.source.fingerprint === 'string'
                ? {fingerprint: candidate.source.fingerprint}
                : {}),
              ...(typeof candidate.source.mimeType === 'string'
                ? {mimeType: candidate.source.mimeType}
                : {}),
            }
          : undefined;
      const importInfo =
        candidate.importInfo && typeof candidate.importInfo === 'object'
          ? {
              ...(typeof candidate.importInfo.model === 'string'
                ? {model: candidate.importInfo.model}
                : {}),
              ...(typeof candidate.importInfo.information_extracted === 'number'
                ? {
                    information_extracted: clampFloatSettingValue(
                      candidate.importInfo.information_extracted,
                      VIBE_TRANSFER.MIN,
                      VIBE_TRANSFER.MAX,
                      VIBE_TRANSFER.DEFAULT_INFORMATION_EXTRACTED
                    ),
                  }
                : {}),
              ...(typeof candidate.importInfo.strength === 'number'
                ? {
                    strength: clampFloatSettingValue(
                      candidate.importInfo.strength,
                      VIBE_TRANSFER.MIN,
                      VIBE_TRANSFER.MAX,
                      VIBE_TRANSFER.DEFAULT_REFERENCE_STRENGTH
                    ),
                  }
                : {}),
              ...(typeof candidate.importInfo.externalId === 'string'
                ? {externalId: candidate.importInfo.externalId}
                : {}),
              ...(typeof candidate.importInfo.sourceName === 'string'
                ? {sourceName: candidate.importInfo.sourceName}
                : {}),
              ...(typeof candidate.importInfo.importedAt === 'number'
                ? {importedAt: candidate.importInfo.importedAt}
                : {}),
            }
          : undefined;
      const generationDefaults = {
        strength:
          typeof importInfo?.strength === 'number'
            ? importInfo.strength
            : defaults.strength,
        informationExtracted:
          typeof importInfo?.information_extracted === 'number'
            ? importInfo.information_extracted
            : defaults.informationExtracted,
      };
      const generation = normalizeVibeGenerationSettings(
        candidate.generation,
        generationDefaults
      );

      return {
        id: candidate.id,
        ...(typeof candidate.externalId === 'string'
          ? {externalId: candidate.externalId}
          : {}),
        name: candidate.name,
        enabled:
          typeof candidate.enabled === 'boolean' ? candidate.enabled : true,
        tags: normalizeVibeTags(candidate.tags),
        createdAt: candidate.createdAt,
        updatedAt: candidate.updatedAt,
        ...(source && Object.keys(source).length > 0 ? {source} : {}),
        ...(typeof candidate.previewImage === 'string'
          ? {previewImage: candidate.previewImage}
          : {}),
        encodings,
        ...(importInfo && Object.keys(importInfo).length > 0
          ? {importInfo}
          : {}),
        generation,
        ...(typeof candidate.legacyReferenceId === 'string'
          ? {legacyReferenceId: candidate.legacyReferenceId}
          : {}),
      };
    })
    .filter((entry: VibeLibraryItem | null): entry is VibeLibraryItem =>
      Boolean(entry)
    );
}

function normalizeVibeCombinations(
  value: unknown,
  validItemIds: Set<string>
): VibeTransferCombination[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (combination: unknown): combination is VibeTransferCombination =>
        !!combination &&
        typeof combination === 'object' &&
        typeof (combination as VibeTransferCombination).id === 'string' &&
        typeof (combination as VibeTransferCombination).name === 'string' &&
        Array.isArray((combination as VibeTransferCombination).itemIds) &&
        typeof (combination as VibeTransferCombination).createdAt ===
          'number' &&
        typeof (combination as VibeTransferCombination).updatedAt === 'number'
    )
    .map((combination: VibeTransferCombination): VibeTransferCombination => {
      const itemIds = combination.itemIds
        .filter(id => validItemIds.has(id))
        .slice(0, VIBE_TRANSFER.MAX_ACTIVE_REFERENCES);
      const referenceStrength =
        typeof combination.referenceStrength === 'number'
          ? clampFloatSettingValue(
              combination.referenceStrength,
              VIBE_TRANSFER.MIN,
              VIBE_TRANSFER.MAX,
              VIBE_TRANSFER.DEFAULT_REFERENCE_STRENGTH
            )
          : undefined;
      const informationExtracted =
        typeof combination.informationExtracted === 'number'
          ? clampFloatSettingValue(
              combination.informationExtracted,
              VIBE_TRANSFER.MIN,
              VIBE_TRANSFER.MAX,
              VIBE_TRANSFER.DEFAULT_INFORMATION_EXTRACTED
            )
          : undefined;
      const itemGenerations =
        combination.itemGenerations &&
        typeof combination.itemGenerations === 'object'
          ? Object.fromEntries(
              Object.entries(combination.itemGenerations)
                .filter(([id]) => validItemIds.has(id))
                .map(
                  ([id, generation]): [
                    string,
                    VibeLibraryGenerationSettings,
                  ] => [
                    id,
                    normalizeVibeGenerationSettings(generation, {
                      strength:
                        referenceStrength ??
                        VIBE_TRANSFER.DEFAULT_REFERENCE_STRENGTH,
                      informationExtracted:
                        informationExtracted ??
                        VIBE_TRANSFER.DEFAULT_INFORMATION_EXTRACTED,
                    }),
                  ]
                )
                .filter(([, generation]) => Object.keys(generation).length > 0)
            )
          : undefined;
      return {
        id: combination.id,
        name: combination.name,
        itemIds,
        ...(referenceStrength !== undefined ? {referenceStrength} : {}),
        ...(informationExtracted !== undefined ? {informationExtracted} : {}),
        ...(itemGenerations && Object.keys(itemGenerations).length > 0
          ? {itemGenerations}
          : {}),
        createdAt: combination.createdAt,
        updatedAt: combination.updatedAt,
        ...(typeof combination.legacyPresetId === 'string'
          ? {legacyPresetId: combination.legacyPresetId}
          : {}),
      };
    })
    .slice(0, VIBE_TRANSFER.MAX_PRESETS);
}

function normalizeGenerationStylePresets(
  value: unknown
): GenerationStylePreset[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (preset: unknown): preset is GenerationStylePreset =>
        !!preset &&
        typeof preset === 'object' &&
        typeof (preset as GenerationStylePreset).id === 'string' &&
        typeof (preset as GenerationStylePreset).name === 'string' &&
        typeof (preset as GenerationStylePreset).sdStyleName === 'string' &&
        typeof (preset as GenerationStylePreset).vibeCombinationId === 'string'
    )
    .map(
      (preset: GenerationStylePreset): GenerationStylePreset => ({
        id: preset.id,
        name: preset.name.trim() || preset.id,
        sdStyleName: preset.sdStyleName,
        vibeCombinationId: preset.vibeCombinationId,
        createdAt:
          typeof preset.createdAt === 'number' ? preset.createdAt : Date.now(),
        updatedAt:
          typeof preset.updatedAt === 'number' ? preset.updatedAt : Date.now(),
      })
    )
    .slice(0, VIBE_TRANSFER.MAX_PRESETS);
}

/**
 * Gets the default settings for the extension
 * @returns Default settings
 */
export function getDefaultSettings(): AutoIllustratorSettings {
  return {
    ...DEFAULT_SETTINGS,
    novelAiConnections: normalizeNovelAiConnections(undefined),
    novelAiConnectionId: NOVELAI_OFFICIAL_ID,
    novelAiDirectGeneration: false,
    promptDetectionPatterns: [...DEFAULT_SETTINGS.promptDetectionPatterns],
    contentFilterTags: [...DEFAULT_SETTINGS.contentFilterTags],
    promptLibraryEntries: [...DEFAULT_SETTINGS.promptLibraryEntries],
    generationStylePresets: [...DEFAULT_SETTINGS.generationStylePresets],
    sdStylePoolWhitelist: [...DEFAULT_SETTINGS.sdStylePoolWhitelist],
    vibeCombinationPoolWhitelist: [
      ...DEFAULT_SETTINGS.vibeCombinationPoolWhitelist,
    ],
    vibeTransferLibraryItems: [...DEFAULT_SETTINGS.vibeTransferLibraryItems],
    vibeTransferCombinations: [...DEFAULT_SETTINGS.vibeTransferCombinations],
    vibeTransferReferenceImages: [
      ...DEFAULT_SETTINGS.vibeTransferReferenceImages,
    ],
    vibeTransferPresets: [...DEFAULT_SETTINGS.vibeTransferPresets],
    customPresets: [],
    customIndependentLlmPresets: [],
    apiProfiles: [],
    characterFixedTags: {},
    characterFixedTagScopes: {
      schemaVersion: 2,
      characters: {...DEFAULT_SETTINGS.characterFixedTagScopes.characters},
      personas: {...DEFAULT_SETTINGS.characterFixedTagScopes.personas},
      legacy: {...DEFAULT_SETTINGS.characterFixedTagScopes.legacy},
    },
    customTagCatalogEntries: [],
    customTagBridgeTriggers: {},
    tagCatalogCandidateLimits: {
      ...DEFAULT_SETTINGS.tagCatalogCandidateLimits,
    },
    metaPrompt: getDefaultMetaPrompt(),
  };
}

/**
 * Loads settings from SillyTavern context
 * @param context - SillyTavern context
 * @returns Loaded settings merged with defaults
 */
export function loadSettings(
  context: SillyTavernContext
): AutoIllustratorSettings {
  const defaults = getDefaultSettings();
  const saved = context.extensionSettings[EXTENSION_NAME];

  if (!saved) {
    logger.debug('No saved settings found, using defaults');
    context.extensionSettings[EXTENSION_NAME] = defaults;
    return defaults;
  }

  logger.debug('Loading saved settings:', {
    savedMetaPromptDepth: saved.metaPromptDepth,
    defaultMetaPromptDepth: defaults.metaPromptDepth,
  });

  // Merge saved settings with defaults to handle missing fields
  const merged = {
    ...defaults,
    ...saved,
  };

  merged.novelAiConnections = normalizeNovelAiConnections(
    saved.novelAiConnections
  );
  merged.novelAiConnectionId =
    typeof saved.novelAiConnectionId === 'string'
      ? saved.novelAiConnectionId
      : NOVELAI_OFFICIAL_ID;
  merged.novelAiDirectGeneration = saved.novelAiDirectGeneration === true;

  merged.characterFixedTagScopes = normalizeCharacterFixedTagScopes(
    merged.characterFixedTagScopes,
    saved.characterFixedTags
  );

  logger.debug('Merged settings:', {
    mergedMetaPromptDepth: merged.metaPromptDepth,
  });

  // Load preset content for current preset ID
  const preset = getPresetById(
    merged.currentPresetId,
    merged.customPresets || []
  );
  merged.metaPrompt = preset.template;

  // Load independent LLM guidelines from current preset
  const ilmPreset = getIndependentLlmPresetById(
    merged.currentIndependentLlmPresetId,
    merged.customIndependentLlmPresets || []
  );
  merged.llmFrequencyGuidelines = ilmPreset.frequencyGuidelines;
  merged.llmPromptWritingGuidelines = ilmPreset.promptWritingGuidelines;
  merged.imageRetentionDays = clampSettingValue(
    merged.imageRetentionDays,
    IMAGE_RETENTION_DAYS.MIN,
    IMAGE_RETENTION_DAYS.MAX,
    IMAGE_RETENTION_DAYS.DEFAULT
  );
  merged.independentLlmMaxTokens = clampSettingValue(
    merged.independentLlmMaxTokens,
    INDEPENDENT_LLM_MAX_TOKENS.MIN,
    INDEPENDENT_LLM_MAX_TOKENS.MAX,
    INDEPENDENT_LLM_MAX_TOKENS.DEFAULT
  );
  merged.standalonePromptCount = clampSettingValue(
    merged.standalonePromptCount,
    STANDALONE_PROMPT_COUNT.MIN,
    STANDALONE_PROMPT_COUNT.MAX,
    STANDALONE_PROMPT_COUNT.DEFAULT
  );
  merged.imageDisplayWidth = clampSettingValue(
    merged.imageDisplayWidth,
    IMAGE_DISPLAY_WIDTH.MIN,
    IMAGE_DISPLAY_WIDTH.MAX,
    IMAGE_DISPLAY_WIDTH.DEFAULT
  );
  merged.finalReconciliationDelayMs = clampSettingValue(
    merged.finalReconciliationDelayMs,
    FINAL_RECONCILIATION_DELAY.MIN,
    FINAL_RECONCILIATION_DELAY.MAX,
    FINAL_RECONCILIATION_DELAY.DEFAULT
  );
  merged.promptLibraryMaxEntries = clampSettingValue(
    merged.promptLibraryMaxEntries,
    PROMPT_LIBRARY_MAX_ENTRIES.MIN,
    PROMPT_LIBRARY_MAX_ENTRIES.MAX,
    PROMPT_LIBRARY_MAX_ENTRIES.DEFAULT
  );
  merged.vibeTransferReferenceStrength = clampFloatSettingValue(
    merged.vibeTransferReferenceStrength,
    VIBE_TRANSFER.MIN,
    VIBE_TRANSFER.MAX,
    VIBE_TRANSFER.DEFAULT_REFERENCE_STRENGTH
  );
  merged.vibeTransferInformationExtracted = clampFloatSettingValue(
    merged.vibeTransferInformationExtracted,
    VIBE_TRANSFER.MIN,
    VIBE_TRANSFER.MAX,
    VIBE_TRANSFER.DEFAULT_INFORMATION_EXTRACTED
  );
  merged.customTagCatalogEntries = Array.isArray(merged.customTagCatalogEntries)
    ? merged.customTagCatalogEntries
        .map((entry: unknown) => normalizeTagCatalogEntry(entry))
        .filter((entry: TagCatalogEntry | null): entry is TagCatalogEntry =>
          Boolean(entry)
        )
    : [];
  merged.tagCatalogCandidateLimits = normalizeTagCatalogCandidateLimits(
    merged.tagCatalogCandidateLimits
  );
  merged.customTagBridgeTriggers = normalizeTagBridgeTriggers(
    merged.customTagBridgeTriggers
  );
  if (
    !listNovelAiQualityPresets().some(
      preset => preset.id === merged.novelAiQualityPresetId
    )
  ) {
    merged.novelAiQualityPresetId = DEFAULT_SETTINGS.novelAiQualityPresetId;
  }
  if (
    !listNovelAiUcPresets().some(
      preset => preset.id === merged.novelAiUcPresetId
    )
  ) {
    merged.novelAiUcPresetId = DEFAULT_SETTINGS.novelAiUcPresetId;
  }

  // Safety: ensure random SD style fields land as the right types regardless
  // of what was previously persisted (e.g., older versions, malformed JSON).
  if (typeof merged.randomizeSdStylePerGeneration !== 'boolean') {
    merged.randomizeSdStylePerGeneration = false;
  }
  const savedGenerationStyleMode =
    saved && typeof saved === 'object'
      ? (saved as {generationStyleMode?: unknown}).generationStyleMode
      : undefined;
  if (
    savedGenerationStyleMode === 'off' ||
    savedGenerationStyleMode === 'fixed' ||
    savedGenerationStyleMode === 'random'
  ) {
    merged.generationStyleMode = savedGenerationStyleMode;
  } else {
    merged.generationStyleMode =
      merged.randomizeSdStylePerGeneration ||
      merged.randomizeVibeCombinationPerGeneration
        ? 'random'
        : 'off';
  }
  if (typeof merged.fixedSdStyleName !== 'string') {
    merged.fixedSdStyleName = '';
  }
  if (typeof merged.fixedVibeCombinationId !== 'string') {
    merged.fixedVibeCombinationId = '';
  }
  merged.generationStylePresets = normalizeGenerationStylePresets(
    merged.generationStylePresets
  );
  if (
    typeof merged.currentGenerationStylePresetId !== 'string' ||
    !merged.generationStylePresets.some(
      (preset: GenerationStylePreset) =>
        preset.id === merged.currentGenerationStylePresetId
    )
  ) {
    merged.currentGenerationStylePresetId = '';
  }
  if (
    merged.generationStyleMode === 'fixed' &&
    merged.generationStylePresets.length === 0 &&
    (merged.fixedSdStyleName || merged.fixedVibeCombinationId)
  ) {
    const now = Date.now();
    const migratedPreset: GenerationStylePreset = {
      id: `generation_style_${now}`,
      name: 'Fixed combination',
      sdStyleName: merged.fixedSdStyleName,
      vibeCombinationId: merged.fixedVibeCombinationId,
      createdAt: now,
      updatedAt: now,
    };
    merged.generationStylePresets = [migratedPreset];
    merged.currentGenerationStylePresetId = migratedPreset.id;
  }
  if (!Array.isArray(merged.sdStylePoolWhitelist)) {
    merged.sdStylePoolWhitelist = [];
  } else {
    merged.sdStylePoolWhitelist = merged.sdStylePoolWhitelist.filter(
      (n: unknown): n is string => typeof n === 'string'
    );
  }
  if (typeof merged.restoreSdStyleAfter !== 'boolean') {
    merged.restoreSdStyleAfter = true;
  }
  if (typeof merged.randomizeVibeCombinationPerGeneration !== 'boolean') {
    merged.randomizeVibeCombinationPerGeneration = false;
  }
  if (!Array.isArray(merged.vibeCombinationPoolWhitelist)) {
    merged.vibeCombinationPoolWhitelist = [];
  } else {
    merged.vibeCombinationPoolWhitelist =
      merged.vibeCombinationPoolWhitelist.filter(
        (id: unknown): id is string => typeof id === 'string'
      );
  }
  if (
    !['legacy', 'structure-aware', 'skip-unmatched-multichar'].includes(
      merged.characterFixedTagInjectionMode
    )
  ) {
    merged.characterFixedTagInjectionMode = 'legacy';
  }

  if (typeof merged.vibeTransferEnabled !== 'boolean') {
    merged.vibeTransferEnabled = false;
  }
  if (typeof merged.vibeTransferExportIncludeSourceImages !== 'boolean') {
    merged.vibeTransferExportIncludeSourceImages = false;
  }
  if (typeof merged.vibeTransferManagerEditMode !== 'boolean') {
    merged.vibeTransferManagerEditMode = false;
  }
  const legacyVibeSettings = merged as typeof merged & {
    vibeTransferManagerFilter?: string;
  };
  const savedVibeSettings =
    saved && typeof saved === 'object'
      ? (saved as {
          vibeTransferManagerFilter?: string;
          vibeTransferManagerView?: string;
        })
      : {};
  const savedManagerView =
    savedVibeSettings.vibeTransferManagerFilter === 'pending'
      ? 'pending'
      : typeof savedVibeSettings.vibeTransferManagerView === 'string'
        ? savedVibeSettings.vibeTransferManagerView
        : merged.vibeTransferManagerView;
  merged.vibeTransferManagerView =
    savedManagerView === 'pending' ? 'pending' : 'all';
  delete legacyVibeSettings.vibeTransferManagerFilter;
  if (merged.currentVibeTransferCombinationId === '__pending_encoding__') {
    merged.currentVibeTransferCombinationId = '';
    merged.vibeTransferManagerView = 'pending';
  }
  merged.vibeTransferReferenceImages = normalizeVibeReferenceImages(
    merged.vibeTransferReferenceImages
  );
  merged.vibeTransferLibraryItems = normalizeVibeLibraryItems(
    merged.vibeTransferLibraryItems,
    {
      strength: merged.vibeTransferReferenceStrength,
      informationExtracted: merged.vibeTransferInformationExtracted,
    }
  );
  if (
    merged.vibeTransferLibraryItems.length === 0 &&
    merged.vibeTransferReferenceImages.length > 0
  ) {
    const now = Date.now();
    merged.vibeTransferLibraryItems = merged.vibeTransferReferenceImages.map(
      (reference: VibeTransferReferenceImage) =>
        legacyReferenceToVibeLibraryItem(reference, {
          now,
          defaultStrength: merged.vibeTransferReferenceStrength,
          defaultInformationExtracted: merged.vibeTransferInformationExtracted,
        })
    );
  }

  let enabledVibeCount = 0;
  merged.vibeTransferLibraryItems = merged.vibeTransferLibraryItems.map(
    (item: VibeLibraryItem): VibeLibraryItem => {
      if (item.enabled === false) return item;
      enabledVibeCount += 1;
      return enabledVibeCount <= VIBE_TRANSFER.MAX_ACTIVE_REFERENCES
        ? item
        : {...item, enabled: false};
    }
  );
  const enabledVibeIds = new Set(
    merged.vibeTransferLibraryItems
      .filter((item: VibeLibraryItem) => item.enabled !== false)
      .flatMap((item: VibeLibraryItem) => [
        item.id,
        ...(item.legacyReferenceId ? [item.legacyReferenceId] : []),
      ])
  );
  merged.vibeTransferReferenceImages = merged.vibeTransferReferenceImages.map(
    (reference: VibeTransferReferenceImage): VibeTransferReferenceImage => ({
      ...reference,
      enabled: enabledVibeIds.has(reference.id),
    })
  );

  const validVibeItemIds: Set<string> = new Set(
    merged.vibeTransferLibraryItems.map((item: VibeLibraryItem) => item.id)
  );
  if (!Array.isArray(merged.vibeTransferPresets)) {
    merged.vibeTransferPresets = [];
  } else {
    const validReferenceIds = new Set([
      ...validVibeItemIds,
      ...merged.vibeTransferReferenceImages.map(
        (ref: VibeTransferReferenceImage) => ref.id
      ),
    ]);
    merged.vibeTransferPresets = merged.vibeTransferPresets
      .filter(
        (preset: unknown): preset is VibeTransferPreset =>
          !!preset &&
          typeof preset === 'object' &&
          typeof (preset as VibeTransferPreset).id === 'string' &&
          typeof (preset as VibeTransferPreset).name === 'string' &&
          Array.isArray((preset as VibeTransferPreset).referenceIds) &&
          typeof (preset as VibeTransferPreset).createdAt === 'number' &&
          typeof (preset as VibeTransferPreset).updatedAt === 'number'
      )
      .map(
        (preset: VibeTransferPreset): VibeTransferPreset => ({
          ...preset,
          referenceIds: preset.referenceIds.filter((id: string) =>
            validReferenceIds.has(id)
          ),
        })
      )
      .slice(0, VIBE_TRANSFER.MAX_PRESETS);
  }
  const migratedCombinations = merged.vibeTransferPresets.map(
    (preset: VibeTransferPreset): VibeTransferCombination => ({
      id: preset.id,
      name: preset.name,
      itemIds: preset.referenceIds.filter(id => validVibeItemIds.has(id)),
      createdAt: preset.createdAt,
      updatedAt: preset.updatedAt,
      legacyPresetId: preset.id,
    })
  );
  if (!Array.isArray(merged.vibeTransferCombinations)) {
    merged.vibeTransferCombinations = migratedCombinations;
  } else {
    const normalizedCombinations = normalizeVibeCombinations(
      merged.vibeTransferCombinations,
      validVibeItemIds
    );
    merged.vibeTransferCombinations =
      normalizedCombinations.length > 0
        ? normalizedCombinations
        : migratedCombinations;
  }
  if (typeof merged.currentVibeTransferPresetId !== 'string') {
    merged.currentVibeTransferPresetId = '';
  }
  if (
    merged.currentVibeTransferPresetId &&
    !merged.vibeTransferPresets.some(
      (preset: VibeTransferPreset) =>
        preset.id === merged.currentVibeTransferPresetId
    )
  ) {
    merged.currentVibeTransferPresetId = '';
  }
  if (typeof merged.currentVibeTransferCombinationId !== 'string') {
    merged.currentVibeTransferCombinationId =
      merged.currentVibeTransferPresetId || '';
  }
  if (
    !merged.currentVibeTransferCombinationId &&
    merged.currentVibeTransferPresetId
  ) {
    merged.currentVibeTransferCombinationId =
      merged.currentVibeTransferPresetId;
  }
  if (
    merged.currentVibeTransferCombinationId &&
    !merged.vibeTransferCombinations.some(
      (combination: VibeTransferCombination) =>
        combination.id === merged.currentVibeTransferCombinationId
    )
  ) {
    merged.currentVibeTransferCombinationId = '';
  }
  const validVibeCombinationIds = new Set(
    merged.vibeTransferCombinations.map(
      (combination: VibeTransferCombination) => combination.id
    )
  );
  merged.vibeCombinationPoolWhitelist =
    merged.vibeCombinationPoolWhitelist.filter((id: string) =>
      validVibeCombinationIds.has(id)
    );
  context.extensionSettings[EXTENSION_NAME] = merged;
  return merged;
}

/**
 * Saves settings to SillyTavern context
 * @param settings - Settings to save
 * @param context - SillyTavern context
 */
export function saveSettings(
  settings: AutoIllustratorSettings,
  context: SillyTavernContext
): void {
  logger.debug('Saving settings:', {
    metaPromptDepth: settings.metaPromptDepth,
  });
  context.extensionSettings[EXTENSION_NAME] = settings;
  context.saveSettingsDebounced();
  logger.debug('Settings saved to context.extensionSettings');
}

/**
 * Creates a collapsible inline-drawer section
 * @param title - Section title
 * @param content - HTML content inside the drawer
 * @param open - Whether the drawer starts open (default: false)
 * @returns HTML string for the drawer
 */
function drawer(title: string, content: string, open = false): string {
  return `<div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>${title}</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content"${open ? '' : ' style="display:none;"'}>${content}</div>
  </div>`;
}

function floatingSourceSection(id: string, content: string): string {
  return `<div id="${id}" class="auto-illustrator-panel-source-section">${content}</div>`;
}

/**
 * Creates the settings UI HTML
 * @returns HTML string for settings panel
 */
export function createSettingsUI(): string {
  // === Section contents ===

  const metaPromptAndDisplayContent = `
    <div class="preset-management">
      <label>${t('settings.metaPromptPreset')}</label>
      <div class="preset-toolbar">
        <select id="${UI_ELEMENT_IDS.META_PROMPT_PRESET_SELECT}" class="text_pole flex_fill">
          <optgroup label="${t('settings.predefinedPresets')}">
            <option value="default">Default</option>
            <option value="nai-4.5-full">NAI 4.5 Full</option>
            <option value="nai-v5">NAI V5</option>
          </optgroup>
          <optgroup label="${t('settings.customPresets')}" id="custom_presets_group">
          </optgroup>
        </select>
        <button id="${UI_ELEMENT_IDS.META_PROMPT_PRESET_EDIT}" class="menu_button menu_button_icon" title="${t('settings.editPreset')}">
          <i class="fa-solid fa-edit"></i>
        </button>
        <button id="${UI_ELEMENT_IDS.META_PROMPT_PRESET_DELETE}" class="menu_button menu_button_icon" title="${t('settings.deletePreset')}">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>

      <div id="${UI_ELEMENT_IDS.PRESET_EDITOR}" style="display:none">
        <label for="${UI_ELEMENT_IDS.META_PROMPT}">
          <span>${t('settings.metaPromptTemplate')}</span>
          <small>${t('settings.editingPresetHint')}</small>
          <textarea id="${UI_ELEMENT_IDS.META_PROMPT}" class="text_pole textarea_compact" rows="10" readonly></textarea>
        </label>
        <div class="preset-edit-actions">
          <button id="${UI_ELEMENT_IDS.META_PROMPT_PRESET_SAVE}" class="menu_button">
            <i class="fa-solid fa-save"></i> ${t('settings.save')}
          </button>
          <button id="${UI_ELEMENT_IDS.META_PROMPT_PRESET_SAVE_AS}" class="menu_button">
            <i class="fa-solid fa-copy"></i> ${t('settings.saveAs')}
          </button>
          <button id="${UI_ELEMENT_IDS.META_PROMPT_PRESET_CANCEL}" class="menu_button">
            <i class="fa-solid fa-times"></i> ${t('settings.cancel')}
          </button>
        </div>
      </div>

      <div id="${UI_ELEMENT_IDS.PRESET_VIEWER}" class="preset-content-preview">
        <label>${t('settings.presetContentPreview')}</label>
        <pre id="${UI_ELEMENT_IDS.PRESET_PREVIEW}" class="preset-preview-text"></pre>
      </div>

      <div id="${UI_ELEMENT_IDS.PATTERN_VALIDATION_STATUS}" class="pattern-validation-status"></div>

      <label for="${UI_ELEMENT_IDS.META_PROMPT_DEPTH}">
        <span>${t('settings.metaPromptDepth')}</span>
        <small>${t('settings.metaPromptDepthDesc')}</small>
        <input id="${UI_ELEMENT_IDS.META_PROMPT_DEPTH}" class="text_pole" type="number" min="${META_PROMPT_DEPTH.MIN}" max="${META_PROMPT_DEPTH.MAX}" step="${META_PROMPT_DEPTH.STEP}" />
      </label>

      <label for="${UI_ELEMENT_IDS.IMAGE_DISPLAY_WIDTH}">
        <span>${t('settings.imageDisplayWidth')}</span>
        <small>${t('settings.imageDisplayWidthDesc')}</small>
        <div style="display: flex; align-items: center; gap: 10px;">
          <input id="${UI_ELEMENT_IDS.IMAGE_DISPLAY_WIDTH}" type="range"
                 min="${IMAGE_DISPLAY_WIDTH.MIN}"
                 max="${IMAGE_DISPLAY_WIDTH.MAX}"
                 step="${IMAGE_DISPLAY_WIDTH.STEP}"
                 style="flex: 1;" />
          <span id="${UI_ELEMENT_IDS.IMAGE_DISPLAY_WIDTH_VALUE}" style="min-width: 50px; text-align: right;">100%</span>
        </div>
      </label>
    </div>`;

  const generationPerformanceContent = `
    <label for="${UI_ELEMENT_IDS.STREAMING_POLL_INTERVAL}">
      <span>${t('settings.streamingPollInterval')}</span>
      <small>${t('settings.streamingPollIntervalDesc')}</small>
      <input id="${UI_ELEMENT_IDS.STREAMING_POLL_INTERVAL}" class="text_pole" type="number" min="${STREAMING_POLL_INTERVAL.MIN}" max="${STREAMING_POLL_INTERVAL.MAX}" step="${STREAMING_POLL_INTERVAL.STEP}" />
    </label>

    <label for="${UI_ELEMENT_IDS.MAX_CONCURRENT}">
      <span>${t('settings.maxConcurrent')}</span>
      <small>${t('settings.maxConcurrentDesc')}</small>
      <input id="${UI_ELEMENT_IDS.MAX_CONCURRENT}" class="text_pole" type="number" min="${MAX_CONCURRENT_GENERATIONS.MIN}" max="${MAX_CONCURRENT_GENERATIONS.MAX}" step="${MAX_CONCURRENT_GENERATIONS.STEP}" />
    </label>

    <label for="${UI_ELEMENT_IDS.MIN_GENERATION_INTERVAL}">
      <span>${t('settings.minGenerationInterval')}</span>
      <small>${t('settings.minGenerationIntervalDesc')}</small>
      <input id="${UI_ELEMENT_IDS.MIN_GENERATION_INTERVAL}" class="text_pole" type="number" min="${MIN_GENERATION_INTERVAL.MIN}" max="${MIN_GENERATION_INTERVAL.MAX}" step="${MIN_GENERATION_INTERVAL.STEP}" />
    </label>`;

  const promptDetectionAndStyleContent = `
    <label for="${UI_ELEMENT_IDS.PROMPT_PATTERNS}">
      <span>${t('settings.promptPatterns')}</span>
      <small>${t('settings.promptPatternsDesc')}</small>
      <div style="display: flex; gap: 0.5rem; align-items: flex-start;">
        <textarea id="${UI_ELEMENT_IDS.PROMPT_PATTERNS}" class="text_pole textarea_compact" rows="5" style="flex: 1;"></textarea>
        <button id="${UI_ELEMENT_IDS.PROMPT_PATTERNS_RESET}" class="menu_button menu_button_icon" title="${t('settings.promptPatternsReset')}">
          <i class="fa-solid fa-undo"></i>
        </button>
      </div>
    </label>

    <label for="${UI_ELEMENT_IDS.COMMON_STYLE_TAGS}">
      <span>${t('settings.commonStyleTags')}</span>
      <small>${t('settings.commonStyleTagsDesc')}</small>
      <textarea id="${UI_ELEMENT_IDS.COMMON_STYLE_TAGS}" class="text_pole textarea_compact" rows="3" placeholder="${t('settings.commonStyleTagsPlaceholder')}"></textarea>
    </label>

    <label for="${UI_ELEMENT_IDS.COMMON_STYLE_TAGS_POSITION}">
      <span>${t('settings.commonStyleTagsPosition')}</span>
      <select id="${UI_ELEMENT_IDS.COMMON_STYLE_TAGS_POSITION}" class="text_pole">
        <option value="prefix">${t('settings.commonStyleTagsPrefix')}</option>
        <option value="suffix">${t('settings.commonStyleTagsSuffix')}</option>
      </select>
    </label>

    <label for="${UI_ELEMENT_IDS.MANUAL_GEN_MODE}">
      <span>${t('settings.manualGenerationMode')}</span>
      <small>${t('settings.manualGenerationModeDesc')}</small>
      <select id="${UI_ELEMENT_IDS.MANUAL_GEN_MODE}" class="text_pole">
        <option value="append">${t('settings.manualGenerationModeAppend')}</option>
        <option value="replace">${t('settings.manualGenerationModeReplace')}</option>
      </select>
    </label>`;

  const promptGenerationModeSelectorContent = `
    <div>
      <label>
        <span>${t('settings.promptGenerationMode')}</span>
        <small>${t('settings.promptGenerationModeDesc')}</small>
      </label>

      <label class="checkbox_label" for="${UI_ELEMENT_IDS.PROMPT_GENERATION_MODE_SHARED}">
        <input id="${UI_ELEMENT_IDS.PROMPT_GENERATION_MODE_SHARED}" type="radio" name="prompt_generation_mode" value="shared-api" />
        <span>${t('settings.promptGenerationModeShared')}</span>
        <small>${t('settings.promptGenerationModeSharedDesc')}</small>
      </label>

      <label class="checkbox_label" for="${UI_ELEMENT_IDS.PROMPT_GENERATION_MODE_INDEPENDENT}">
        <input id="${UI_ELEMENT_IDS.PROMPT_GENERATION_MODE_INDEPENDENT}" type="radio" name="prompt_generation_mode" value="independent-api" />
        <span>${t('settings.promptGenerationModeIndependent')}</span>
        <small>${t('settings.promptGenerationModeIndependentDesc')}</small>
      </label>
    </div>`;

  const independentApiBaseContent = `
    <div id="${UI_ELEMENT_IDS.INDEPENDENT_API_SETTINGS_CONTAINER}" style="display: none;">
      <label for="${UI_ELEMENT_IDS.MAX_PROMPTS_PER_MESSAGE}">
        <span>${t('settings.maxPromptsPerMessage')}</span>
        <small>${t('settings.maxPromptsPerMessageDesc')}</small>
        <input id="${UI_ELEMENT_IDS.MAX_PROMPTS_PER_MESSAGE}" class="text_pole" type="number" min="${MAX_PROMPTS_PER_MESSAGE.MIN}" max="${MAX_PROMPTS_PER_MESSAGE.MAX}" step="${MAX_PROMPTS_PER_MESSAGE.STEP}" />
      </label>

      <label for="${UI_ELEMENT_IDS.CONTEXT_MESSAGE_COUNT}">
        <span>${t('settings.contextMessageCount')}</span>
        <small>${t('settings.contextMessageCountDesc')}</small>
        <input id="${UI_ELEMENT_IDS.CONTEXT_MESSAGE_COUNT}" class="text_pole" type="number" min="${CONTEXT_MESSAGE_COUNT.MIN}" max="${CONTEXT_MESSAGE_COUNT.MAX}" step="${CONTEXT_MESSAGE_COUNT.STEP}" />
      </label>
    </div>`;

  const contextInjectionContent = `
        <label class="checkbox_label" for="${UI_ELEMENT_IDS.INJECT_CHARACTER_DESCRIPTION}">
          <input id="${UI_ELEMENT_IDS.INJECT_CHARACTER_DESCRIPTION}" type="checkbox" />
          <span>${t('settings.injectCharacterDescription')}</span>
          <small>${t('settings.injectCharacterDescriptionDesc')}</small>
        </label>

        <label class="checkbox_label" for="${UI_ELEMENT_IDS.INJECT_USER_PERSONA}">
          <input id="${UI_ELEMENT_IDS.INJECT_USER_PERSONA}" type="checkbox" />
          <span>${t('settings.injectUserPersona')}</span>
          <small>${t('settings.injectUserPersonaDesc')}</small>
        </label>

        <label class="checkbox_label" for="${UI_ELEMENT_IDS.INJECT_SCENARIO}">
          <input id="${UI_ELEMENT_IDS.INJECT_SCENARIO}" type="checkbox" />
          <span>${t('settings.injectScenario')}</span>
          <small>${t('settings.injectScenarioDesc')}</small>
        </label>

        <label for="${UI_ELEMENT_IDS.CONTENT_FILTER_TAGS}">
          <span>${t('settings.contentFilterTags')}</span>
          <small>${t('settings.contentFilterTagsDesc')}</small>
          <div style="display: flex; gap: 0.5rem; align-items: flex-start;">
            <textarea id="${UI_ELEMENT_IDS.CONTENT_FILTER_TAGS}" class="text_pole textarea_compact" rows="3" style="flex: 1; font-family: monospace; font-size: 0.9em;" placeholder="${t('settings.contentFilterTagsPlaceholder')}"></textarea>
            <button id="${UI_ELEMENT_IDS.CONTENT_FILTER_TAGS_RESET}" class="menu_button menu_button_icon" title="${t('settings.resetToDefault')}">
              <i class="fa-solid fa-undo"></i>
            </button>
          </div>
        </label>
      `;

  const worldInfoInjectionContent = `
        <label class="checkbox_label" for="${UI_ELEMENT_IDS.INJECT_WORLD_INFO}">
          <input id="${UI_ELEMENT_IDS.INJECT_WORLD_INFO}" type="checkbox" />
          <span>${t('settings.injectWorldInfo')}</span>
          <small>${t('settings.injectWorldInfoDesc')}</small>
        </label>

        <div id="${UI_ELEMENT_IDS.WORLD_INFO_PANEL}" style="display: none; margin-top: 0.5rem;">
          <div style="display: flex; gap: 0.5rem; align-items: center; margin-bottom: 0.5rem;">
            <input id="${UI_ELEMENT_IDS.WORLD_INFO_SEARCH}" class="text_pole" type="text" placeholder="${t('settings.worldInfoSearchPlaceholder')}" style="flex: 1;" />
            <button id="${UI_ELEMENT_IDS.WORLD_INFO_REFRESH}" class="menu_button menu_button_icon" title="${t('settings.worldInfoRefresh')}">
              <i class="fa-solid fa-rotate-right"></i>
            </button>
          </div>
          <div id="${UI_ELEMENT_IDS.WORLD_INFO_BOOK_LIST}" class="world-info-book-list">
            <div class="world-info-empty">${t('settings.worldInfoLoading')}</div>
          </div>
          <div id="${UI_ELEMENT_IDS.WORLD_INFO_ENTRY_PANEL}"></div>
        </div>
      `;

  const guidelinesPresetContent = `
        <div class="preset-management">
          <div class="preset-toolbar">
            <select id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_PRESET_SELECT}" class="text_pole flex_fill">
              <optgroup label="${t('settings.predefinedPresets')}">
                <option value="default">Default</option>
              </optgroup>
              <optgroup label="${t('settings.customPresets')}" id="custom_independent_llm_presets_group">
              </optgroup>
            </select>
            <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_PRESET_EDIT}" class="menu_button menu_button_icon" title="${t('settings.editPreset')}">
              <i class="fa-solid fa-edit"></i>
            </button>
            <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_PRESET_DELETE}" class="menu_button menu_button_icon" title="${t('settings.deletePreset')}">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>

          <div id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_PRESET_EDITOR}" style="display:none">
            <small>${t('settings.editingIndependentLlmPresetHint')}</small>
            <div class="preset-edit-actions" style="margin-top: 0.5rem;">
              <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_PRESET_SAVE}" class="menu_button">
                <i class="fa-solid fa-save"></i> ${t('settings.save')}
              </button>
              <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_PRESET_SAVE_AS}" class="menu_button">
                <i class="fa-solid fa-copy"></i> ${t('settings.saveAs')}
              </button>
              <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_PRESET_CANCEL}" class="menu_button">
                <i class="fa-solid fa-times"></i> ${t('settings.cancel')}
              </button>
            </div>
          </div>
        </div>

        <label for="${UI_ELEMENT_IDS.LLM_FREQUENCY_GUIDELINES}">
          <span>${t('settings.llmFrequencyGuidelines')}</span>
          <small>${t('settings.llmFrequencyGuidelinesDesc')}</small>
          <div style="display: flex; gap: 0.5rem; align-items: flex-start;">
            <textarea id="${UI_ELEMENT_IDS.LLM_FREQUENCY_GUIDELINES}" class="text_pole textarea_compact" rows="4" style="flex: 1; font-family: monospace; font-size: 0.9em;" readonly></textarea>
            <button id="${UI_ELEMENT_IDS.LLM_FREQUENCY_GUIDELINES_RESET}" class="menu_button menu_button_icon" title="${t('settings.resetToDefault')}">
              <i class="fa-solid fa-undo"></i>
            </button>
          </div>
        </label>

        <label for="${UI_ELEMENT_IDS.LLM_PROMPT_WRITING_GUIDELINES}">
          <span>${t('settings.llmPromptWritingGuidelines')}</span>
          <small>${t('settings.llmPromptWritingGuidelinesDesc')}</small>
          <div style="display: flex; gap: 0.5rem; align-items: flex-start;">
            <textarea id="${UI_ELEMENT_IDS.LLM_PROMPT_WRITING_GUIDELINES}" class="text_pole textarea_compact" rows="15" style="flex: 1; font-family: monospace; font-size: 0.9em;" readonly></textarea>
            <button id="${UI_ELEMENT_IDS.LLM_PROMPT_WRITING_GUIDELINES_RESET}" class="menu_button menu_button_icon" title="${t('settings.resetToDefault')}">
              <i class="fa-solid fa-undo"></i>
            </button>
          </div>
        </label>
      `;

  const independentLlmApiContent = `
        <div id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_SETTINGS_CONTAINER}">
          <small style="display: block; margin-bottom: 0.5rem;">${t('settings.independentLlmApiDesc')}</small>

          <div style="margin-bottom: 0.75rem;">
            <label>${t('settings.apiProfile')}</label>
            <div style="display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap;">
              <select id="${UI_ELEMENT_IDS.API_PROFILE_SELECT}" class="text_pole" style="flex: 1; min-width: 150px;">
                <option value="">${t('settings.apiProfileManual')}</option>
              </select>
              <button id="${UI_ELEMENT_IDS.API_PROFILE_SAVE}" class="menu_button menu_button_icon" title="${t('settings.apiProfileSave')}">
                <i class="fa-solid fa-save"></i>
                <span>${t('settings.apiProfileSave')}</span>
              </button>
              <button id="${UI_ELEMENT_IDS.API_PROFILE_DELETE}" class="menu_button menu_button_icon" title="${t('settings.apiProfileDelete')}">
                <i class="fa-solid fa-trash"></i>
              </button>
            </div>
          </div>

          <label class="checkbox_label" for="${UI_ELEMENT_IDS.USE_INDEPENDENT_LLM_API}">
            <input id="${UI_ELEMENT_IDS.USE_INDEPENDENT_LLM_API}" type="checkbox" />
            <span>${t('settings.useIndependentLlmApi')}</span>
            <small>${t('settings.useIndependentLlmApiDesc')}</small>
          </label>

          <label for="${UI_ELEMENT_IDS.INDEPENDENT_LLM_API_URL}">
            <span>${t('settings.independentLlmApiUrl')}</span>
            <small>${t('settings.independentLlmApiUrlDesc')}</small>
            <input id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_API_URL}" class="text_pole" type="text" placeholder="https://api.openai.com/v1" />
          </label>

          <label for="${UI_ELEMENT_IDS.INDEPENDENT_LLM_API_KEY}">
            <span>${t('settings.independentLlmApiKey')}</span>
            <small>${t('settings.independentLlmApiKeyDesc')}</small>
            <input id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_API_KEY}" class="text_pole" type="password" placeholder="sk-..." />
          </label>

          <label>
            <span>${t('settings.independentLlmModel')}</span>
            <small>${t('settings.independentLlmModelDesc')}</small>
            <div style="display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap;">
              <select id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_MODEL_SELECT}" class="text_pole" style="flex: 0 0 auto; min-width: 150px;">
                <option value="">${t('settings.independentLlmModelPlaceholder')}</option>
              </select>
              <input id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_MODEL}" class="text_pole" type="text" placeholder="${t('settings.independentLlmModelPlaceholder')}" style="flex: 1; min-width: 200px;" />
              <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_FETCH_MODELS}" class="menu_button menu_button_icon auto-illustrator-action-btn" title="${t('settings.fetchModels')}">
                <i class="fa-solid fa-plug-circle-bolt"></i>
                <span>${t('settings.fetchModels')}</span>
              </button>
            </div>
          </label>

          <label for="${UI_ELEMENT_IDS.INDEPENDENT_LLM_MAX_TOKENS}">
            <span>${t('settings.independentLlmMaxTokens')}</span>
            <small>${t('settings.independentLlmMaxTokensDesc')}</small>
            <input id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_MAX_TOKENS}" class="text_pole" type="number" min="${INDEPENDENT_LLM_MAX_TOKENS.MIN}" max="${INDEPENDENT_LLM_MAX_TOKENS.MAX}" step="${INDEPENDENT_LLM_MAX_TOKENS.STEP}" />
          </label>

          <div class="auto-illustrator-action-row" style="margin-top: 0.5rem;">
            <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_TEST_CONNECTION}" class="menu_button auto-illustrator-action-btn">
              <i class="fa-solid fa-plug"></i> ${t('settings.testConnection')}
            </button>
            <button id="${UI_ELEMENT_IDS.INDEPENDENT_LLM_VIEW_LAST_REQUEST}" class="menu_button auto-illustrator-action-btn">
              <i class="fa-solid fa-eye"></i> ${t('settings.viewLastRequest')}
            </button>
          </div>
        </div>
      `;

  const imageCleanupContent = `
    <label for="${UI_ELEMENT_IDS.IMAGE_RETENTION_DAYS}">
      <span>图片保留天数 / Image Retention Days</span>
      <small>启动时自动清理超过此天数的图片 / Images older than this will be cleaned up on startup</small>
      <input id="${UI_ELEMENT_IDS.IMAGE_RETENTION_DAYS}" class="text_pole" type="number"
             min="${IMAGE_RETENTION_DAYS.MIN}"
             max="${IMAGE_RETENTION_DAYS.MAX}"
             step="${IMAGE_RETENTION_DAYS.STEP}" />
    </label>`;

  const widgetVisibilityContent = `
    <label class="checkbox_label" for="${UI_ELEMENT_IDS.SHOW_PROGRESS_WIDGET}">
      <input id="${UI_ELEMENT_IDS.SHOW_PROGRESS_WIDGET}" type="checkbox" />
      <span>${t('settings.showProgressWidget')}</span>
      <small>${t('settings.showProgressWidgetDesc')}</small>
    </label>

    <label class="checkbox_label" for="${UI_ELEMENT_IDS.SHOW_GALLERY_WIDGET}">
      <input id="${UI_ELEMENT_IDS.SHOW_GALLERY_WIDGET}" type="checkbox" />
      <span>${t('settings.showGalleryWidget')}</span>
      <small>${t('settings.showGalleryWidgetDesc')}</small>
    </label>

    <label class="checkbox_label" for="${UI_ELEMENT_IDS.SHOW_STREAMING_PREVIEW_WIDGET}">
      <input id="${UI_ELEMENT_IDS.SHOW_STREAMING_PREVIEW_WIDGET}" type="checkbox" />
      <span>${t('settings.showStreamingPreviewWidget')}</span>
      <small>${t('settings.showStreamingPreviewWidgetDesc')}</small>
    </label>`;

  const logLevelContent = `
    <label for="${UI_ELEMENT_IDS.LOG_LEVEL}">
      <span>${t('settings.logLevel')}</span>
      <small>${t('settings.logLevelDesc')}</small>
      <select id="${UI_ELEMENT_IDS.LOG_LEVEL}" class="text_pole">
        <option value="trace">${t('settings.logLevel.trace')}</option>
        <option value="debug">${t('settings.logLevel.debug')}</option>
        <option value="info">${t('settings.logLevel.info')}</option>
        <option value="warn">${t('settings.logLevel.warn')}</option>
        <option value="error">${t('settings.logLevel.error')}</option>
        <option value="silent">${t('settings.logLevel.silent')}</option>
      </select>
    </label>`;

  const randomGenerationContent = `
    <div class="auto-illustrator-random-generation">
      <label class="checkbox_label" for="${UI_ELEMENT_IDS.RESTORE_SD_STYLE_AFTER}">
        <input id="${UI_ELEMENT_IDS.RESTORE_SD_STYLE_AFTER}" type="checkbox" />
        <span>${t('settings.restoreSdStyleAfter')}</span>
      </label>

      <label for="${UI_ELEMENT_IDS.GENERATION_STYLE_MODE}">
        <span>${t('settings.generationStyleMode')}</span>
        <small>${t('settings.generationStyleModeDesc')}</small>
        <select id="${UI_ELEMENT_IDS.GENERATION_STYLE_MODE}" class="text_pole">
          <option value="off">${t('settings.generationStyleMode.off')}</option>
          <option value="fixed">${t('settings.generationStyleMode.fixed')}</option>
          <option value="random">${t('settings.generationStyleMode.random')}</option>
        </select>
      </label>

      <div id="${UI_ELEMENT_IDS.FIXED_STYLE_PANEL}" class="auto-illustrator-generation-style-panel">
        <div class="preset-management auto-illustrator-generation-style-presets">
          <label for="${UI_ELEMENT_IDS.GENERATION_STYLE_PRESET_SELECT}">
            <span>${t('settings.generationStylePreset')}</span>
            <select id="${UI_ELEMENT_IDS.GENERATION_STYLE_PRESET_SELECT}" class="text_pole"></select>
          </label>
          <label for="${UI_ELEMENT_IDS.GENERATION_STYLE_PRESET_NAME}">
            <span>${t('settings.generationStylePresetName')}</span>
            <input id="${UI_ELEMENT_IDS.GENERATION_STYLE_PRESET_NAME}" class="text_pole" type="text"
                   placeholder="${t('settings.generationStylePresetNamePlaceholder')}" />
          </label>
          <div class="preset-edit-actions auto-illustrator-generation-style-preset-actions">
            <button id="${UI_ELEMENT_IDS.GENERATION_STYLE_PRESET_SAVE}" class="menu_button" type="button">
              <i class="fa-solid fa-copy"></i> ${t('settings.saveAs')}
            </button>
            <button id="${UI_ELEMENT_IDS.GENERATION_STYLE_PRESET_OVERWRITE}" class="menu_button" type="button">
              <i class="fa-solid fa-pen-to-square"></i> ${t('settings.vibeTransferPresetOverwrite')}
            </button>
            <button id="${UI_ELEMENT_IDS.GENERATION_STYLE_PRESET_DELETE}" class="menu_button" type="button">
              <i class="fa-solid fa-trash"></i> ${t('settings.vibeTransferPresetDelete')}
            </button>
          </div>
        </div>
        <label for="${UI_ELEMENT_IDS.FIXED_SD_STYLE_SELECT}">
          <span>${t('settings.fixedSdStyle')}</span>
          <select id="${UI_ELEMENT_IDS.FIXED_SD_STYLE_SELECT}" class="text_pole"></select>
        </label>
        <label for="${UI_ELEMENT_IDS.FIXED_VIBE_COMBINATION_SELECT}">
          <span>${t('settings.fixedVibeCombination')}</span>
          <select id="${UI_ELEMENT_IDS.FIXED_VIBE_COMBINATION_SELECT}" class="text_pole"></select>
        </label>
      </div>

      <div id="${UI_ELEMENT_IDS.RANDOM_STYLE_PANEL}" class="auto-illustrator-generation-style-panel">
        <label class="checkbox_label" for="${UI_ELEMENT_IDS.RANDOMIZE_SD_STYLE}">
          <input id="${UI_ELEMENT_IDS.RANDOMIZE_SD_STYLE}" type="checkbox" />
          <span>${t('settings.randomizeSdStyle')}</span>
        </label>
        <small class="auto-illustrator-random-generation-desc">${t('settings.randomizeSdStyleDesc')}</small>

        <details class="auto-illustrator-random-pool">
          <summary>
            <span id="${UI_ELEMENT_IDS.SD_STYLE_POOL_SUMMARY}">${t('settings.sdStylePoolWhitelist')}</span>
            <button id="${UI_ELEMENT_IDS.SD_STYLE_POOL_REFRESH}" class="menu_button menu_button_icon auto-illustrator-random-pool-refresh" type="button"
                    title="${t('settings.refreshSdStyleList')}">
              <i class="fa-solid fa-arrows-rotate"></i>
              <span>${t('settings.refreshSdStyleList')}</span>
            </button>
          </summary>
          <input id="${UI_ELEMENT_IDS.SD_STYLE_POOL_SEARCH}" class="text_pole" type="text"
                 placeholder="${t('settings.sdStylePoolSearchPlaceholder')}" />
          <div id="${UI_ELEMENT_IDS.SD_STYLE_POOL_LIST}" class="auto-illustrator-random-pool-list auto-illustrator-sd-style-pool-list"></div>
        </details>

        <label class="checkbox_label" for="${UI_ELEMENT_IDS.RANDOMIZE_VIBE_COMBINATION}">
          <input id="${UI_ELEMENT_IDS.RANDOMIZE_VIBE_COMBINATION}" type="checkbox" />
          <span>${t('settings.randomizeVibeCombination')}</span>
        </label>
        <small class="auto-illustrator-random-generation-desc">${t('settings.randomizeVibeCombinationDesc')}</small>

        <details class="auto-illustrator-random-pool">
          <summary>
            <span id="${UI_ELEMENT_IDS.VIBE_COMBINATION_POOL_SUMMARY}">${t('settings.vibeCombinationPoolWhitelist')}</span>
          </summary>
          <input id="${UI_ELEMENT_IDS.VIBE_COMBINATION_POOL_SEARCH}" class="text_pole" type="text"
                 placeholder="${t('settings.vibeCombinationPoolSearchPlaceholder')}" />
          <div id="${UI_ELEMENT_IDS.VIBE_COMBINATION_POOL_LIST}" class="auto-illustrator-random-pool-list auto-illustrator-vibe-combination-pool-list"></div>
        </details>
      </div>
    </div>`;

  const regexSanitizerContent = `
    <div class="auto-illustrator-regex-sanitizer">
      <div id="${UI_ELEMENT_IDS.REGEX_STATUS}" class="auto-illustrator-regex-status"></div>

      <label class="checkbox_label" for="${UI_ELEMENT_IDS.REGEX_MASTER}">
        <input id="${UI_ELEMENT_IDS.REGEX_MASTER}" type="checkbox" />
        <span>${t('regex.enableAll')}</span>
        <small>${t('regex.enableAllDesc')}</small>
      </label>

      <div class="auto-illustrator-regex-rule-list">
        <label class="checkbox_label" for="${UI_ELEMENT_IDS.REGEX_IMG_PROMPT}">
          <input id="${UI_ELEMENT_IDS.REGEX_IMG_PROMPT}" type="checkbox" />
          <span>${t('regex.rule.imgPromptShort')}</span>
        </label>
        <label class="checkbox_label" for="${UI_ELEMENT_IDS.REGEX_AUTO_ILLUSTRATOR}">
          <input id="${UI_ELEMENT_IDS.REGEX_AUTO_ILLUSTRATOR}" type="checkbox" />
          <span>${t('regex.rule.autoIllustratorShort')}</span>
        </label>
        <label class="checkbox_label" for="${UI_ELEMENT_IDS.REGEX_IMG_TAG}">
          <input id="${UI_ELEMENT_IDS.REGEX_IMG_TAG}" type="checkbox" />
          <span>${t('regex.rule.imgTagShort')}</span>
        </label>
      </div>

      <div class="auto-illustrator-regex-actions">
        <button id="${UI_ELEMENT_IDS.REGEX_SYNC}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-rotate"></i> ${t('regex.sync')}
        </button>
      </div>
      </div>`;

  const novelAiPresetContent = `
    <div class="auto-illustrator-novelai-presets">
      <div id="${NOVELAI_CONNECTION_ROOT}" class="auto-illustrator-nai-connections"></div>
      <small class="auto-illustrator-novelai-global-desc">${t('settings.novelAiGlobalDesc')}</small>
      <div class="auto-illustrator-novelai-preset-grid">
        <label for="${UI_ELEMENT_IDS.NOVELAI_QUALITY_PRESET}">
          <span>${t('settings.novelAiQualityPreset')}</span>
          <small>${t('settings.novelAiQualityPresetDesc')}</small>
          <select id="${UI_ELEMENT_IDS.NOVELAI_QUALITY_PRESET}" class="text_pole"></select>
        </label>
        <label for="${UI_ELEMENT_IDS.NOVELAI_UC_PRESET}">
          <span>${t('settings.novelAiUcPreset')}</span>
          <small>${t('settings.novelAiUcPresetDesc')}</small>
          <select id="${UI_ELEMENT_IDS.NOVELAI_UC_PRESET}" class="text_pole"></select>
        </label>
      </div>
      <div id="${UI_ELEMENT_IDS.NOVELAI_PRESET_STATUS}" class="auto-illustrator-novelai-preset-status" aria-live="polite"></div>
    </div>`;

  const vibeTransferContent = `
    <div class="auto-illustrator-vibe-transfer">
      <div class="auto-illustrator-vibe-transfer-header">
        <label class="checkbox_label" for="${UI_ELEMENT_IDS.VIBE_TRANSFER_ENABLED}">
          <input id="${UI_ELEMENT_IDS.VIBE_TRANSFER_ENABLED}" type="checkbox" />
          <span>${t('settings.vibeTransfer')}</span>
        </label>
      </div>
      <small class="auto-illustrator-vibe-transfer-desc">${t('settings.vibeTransferDesc')}</small>
      <small class="auto-illustrator-vibe-transfer-desc">${t('settings.vibeTransferCacheDesc')}</small>
      <small class="auto-illustrator-vibe-transfer-desc">${t('settings.vibeTransferSourceImageDesc')}</small>

      <div id="${UI_ELEMENT_IDS.VIBE_TRANSFER_STATUS}" class="auto-illustrator-vibe-transfer-status"></div>

      <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_MANAGER_OPEN}" class="menu_button auto-illustrator-action-btn auto-illustrator-vibe-transfer-manager-open" type="button">
        <i class="fa-solid fa-sliders"></i> ${t('settings.vibeTransferOpenManager')}
      </button>
    </div>`;

  const vibeManagerContent = `
    <div class="auto-illustrator-vibe-manager">
      <details class="auto-illustrator-vibe-manager-help">
        <summary>
          <i class="fa-solid fa-circle-info"></i>
          <span>${t('settings.vibeTransferHelpTitle')}</span>
        </summary>
        <div class="auto-illustrator-vibe-manager-help-content">
          <section>
            <strong>${t('settings.vibeTransferHelpAddTitle')}</strong>
            <p>${t('settings.vibeTransferHelpAddBody')}</p>
          </section>
          <section>
            <strong>${t('settings.vibeTransferHelpUseTitle')}</strong>
            <p>${t('settings.vibeTransferHelpUseBody')}</p>
          </section>
          <section>
            <strong>${t('settings.vibeTransferHelpTuneTitle')}</strong>
            <p>${t('settings.vibeTransferHelpTuneBody')}</p>
          </section>
          <section>
            <strong>${t('settings.vibeTransferHelpSaveTitle')}</strong>
            <p>${t('settings.vibeTransferHelpSaveBody')}</p>
          </section>
        </div>
      </details>
      <div class="auto-illustrator-vibe-manager-toolbar">
        <input id="${UI_ELEMENT_IDS.VIBE_TRANSFER_MANAGER_SEARCH}" class="text_pole" type="text"
               placeholder="${t('settings.vibeTransferManagerSearchPlaceholder')}" />
      </div>
      <div id="${UI_ELEMENT_IDS.VIBE_TRANSFER_UPLOAD}" class="auto-illustrator-vibe-transfer-upload">
        <i class="fa-solid fa-image"></i>
        <span>${t('settings.vibeTransferUpload')}</span>
        <small>${t('settings.vibeTransferUploadHint')}</small>
        <input id="${UI_ELEMENT_IDS.VIBE_TRANSFER_UPLOAD_INPUT}" type="file" accept="image/png,image/jpeg,image/webp" multiple style="display:none;" />
      </div>
      <div class="auto-illustrator-vibe-manager-actions">
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_BUNDLE_IMPORT}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-file-import"></i> ${t('settings.vibeTransferBundleImport')}
        </button>
        <input id="${UI_ELEMENT_IDS.VIBE_TRANSFER_BUNDLE_IMPORT_INPUT}" type="file" accept=".naiv4vibebundle.json,.naiv4vibebundle,.naiv4vibe.json,.naiv4vibe,application/json" style="display:none;" />
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_BUNDLE_EXPORT}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-file-export"></i> ${t('settings.vibeTransferBundleExport')}
        </button>
        <label class="checkbox_label auto-illustrator-vibe-export-source-toggle" for="${UI_ELEMENT_IDS.VIBE_TRANSFER_EXPORT_INCLUDE_SOURCE_IMAGES}">
          <input id="${UI_ELEMENT_IDS.VIBE_TRANSFER_EXPORT_INCLUDE_SOURCE_IMAGES}" type="checkbox" />
          <span>${t('settings.vibeTransferExportIncludeSourceImages')}</span>
        </label>
      </div>
      <div class="auto-illustrator-vibe-transfer-actions">
        <input id="${UI_ELEMENT_IDS.VIBE_TRANSFER_PRESET_NAME}" class="text_pole" type="text"
               placeholder="${t('settings.vibeTransferPresetNamePlaceholder')}" />
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_PRESET_SAVE}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-floppy-disk"></i> ${t('settings.vibeTransferPresetSave')}
        </button>
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_PRESET_OVERWRITE}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-pen-to-square"></i> ${t('settings.vibeTransferPresetOverwrite')}
        </button>
      </div>
      <div class="auto-illustrator-vibe-transfer-preset-row">
        <select id="${UI_ELEMENT_IDS.VIBE_TRANSFER_PRESET_SELECT}" class="text_pole"></select>
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_PRESET_APPLY}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-check"></i> ${t('settings.vibeTransferPresetApply')}
        </button>
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_PRESET_RENAME}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-i-cursor"></i> ${t('settings.vibeTransferPresetRename')}
        </button>
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_PRESET_DELETE}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-trash"></i> ${t('settings.vibeTransferPresetDelete')}
        </button>
      </div>
      <div class="auto-illustrator-vibe-transfer-actions">
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_MANAGER_EDIT_MODE}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-pen-to-square"></i> ${t('settings.vibeTransferDisplayMode')}
        </button>
        <button id="${UI_ELEMENT_IDS.VIBE_TRANSFER_CLEAR}" class="menu_button auto-illustrator-action-btn" type="button">
          <i class="fa-solid fa-trash"></i> ${t('settings.vibeTransferDeleteSelected')}
        </button>
      </div>
      <div id="${UI_ELEMENT_IDS.VIBE_TRANSFER_MANAGER_STATUS}" class="auto-illustrator-vibe-manager-status"></div>
      <div id="${UI_ELEMENT_IDS.VIBE_TRANSFER_MANAGER_LIST}" class="auto-illustrator-vibe-manager-list"></div>
    </div>`;

  const characterFixedTagsContent = `
    <div class="character-tag-desc">${t('settings.characterFixedTags.desc')}</div>
    <label for="${UI_ELEMENT_IDS.CHARACTER_TAG_INJECTION_MODE}">
      <span>${t('settings.characterFixedTags.injectionMode')}</span>
      <small>${t('settings.characterFixedTags.injectionModeDesc')}</small>
      <select id="${UI_ELEMENT_IDS.CHARACTER_TAG_INJECTION_MODE}" class="text_pole">
        <option value="legacy">${t('settings.characterFixedTags.injectionModeLegacy')}</option>
        <option value="structure-aware">${t('settings.characterFixedTags.injectionModeStructureAware')}</option>
        <option value="skip-unmatched-multichar">${t('settings.characterFixedTags.injectionModeSkipUnmatched')}</option>
      </select>
    </label>
    <div style="display: flex; gap: 0.5rem; align-items: center; margin-bottom: 0.5rem;">
      <input id="${UI_ELEMENT_IDS.CHARACTER_TAG_SEARCH}" class="text_pole" type="text"
             placeholder="${t('settings.characterFixedTags.searchPlaceholder')}" style="flex: 1;" />
    </div>
    <div id="${UI_ELEMENT_IDS.CHARACTER_FIXED_TAGS_LIST}" class="character-tag-list"></div>
    <div class="character-tag-add-row">
      <input id="${UI_ELEMENT_IDS.CHARACTER_TAG_ADD_NAME}" class="text_pole" type="text"
             placeholder="${t('settings.characterFixedTags.addPlaceholder')}" />
      <button id="${UI_ELEMENT_IDS.CHARACTER_TAG_ADD_BTN}" class="menu_button">
        <i class="fa-solid fa-plus"></i> ${t('settings.characterFixedTags.addCharacter')}
      </button>
    </div>
    <button id="${UI_ELEMENT_IDS.CHARACTER_TAG_RESET_ALL}" class="menu_button" style="margin-top:0.5rem;">
      <i class="fa-solid fa-trash"></i> ${t('settings.characterFixedTags.resetAll')}
    </button>`;

  return `
    <div class="auto-illustrator-settings">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>${t('extensionName')}</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div style="display: flex; align-items: center; justify-content: space-between;">
            <button id="${UI_ELEMENT_IDS.OPEN_FLOATING_PANEL}" class="menu_button menu_button_icon">
              <i class="fa-solid fa-up-right-from-square"></i>
              <span>${t('panel.open')}</span>
            </button>
            <div id="${UI_ELEMENT_IDS.RESET_BUTTON}" class="menu_button menu_button_icon">
              <i class="fa-solid fa-undo"></i>
              <span>${t('settings.resetDefaults')}</span>
            </div>
          </div>

          <label class="checkbox_label" for="${UI_ELEMENT_IDS.SHOW_FLOATING_PANEL_LAUNCHER}">
            <input id="${UI_ELEMENT_IDS.SHOW_FLOATING_PANEL_LAUNCHER}" type="checkbox" />
            <span>${t('settings.showFloatingPanelLauncher')}</span>
            <small>${t('settings.showFloatingPanelLauncherDesc')}</small>
          </label>

          ${drawer(t('drawer.generationPerformance'), generationPerformanceContent)}
          ${drawer(t('drawer.imageCleanup'), imageCleanupContent)}
          ${drawer(t('drawer.widgetVisibility'), widgetVisibilityContent)}
          ${drawer(t('drawer.logLevel'), logLevelContent)}
        </div>
      </div>
      <div id="${UI_SECTION_IDS.FLOATING_PANEL_SOURCE}" style="display:none">
        ${floatingSourceSection(
          UI_SECTION_IDS.MAIN_ENABLED,
          `<label class="checkbox_label" for="${UI_ELEMENT_IDS.ENABLED}">
            <input id="${UI_ELEMENT_IDS.ENABLED}" type="checkbox" />
            <span>${t('settings.enable')}</span>
          </label>`
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.MAIN_RANDOM_SD_STYLE,
          randomGenerationContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.MAIN_VIBE_TRANSFER,
          vibeTransferContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.VIBE_MANAGER,
          vibeManagerContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.MAIN_IMAGE_SUBFOLDER,
          `<label for="${UI_ELEMENT_IDS.IMAGE_SUBFOLDER_LABEL}">
            <span>${t('settings.imageSubfolderLabel')}</span>
            <small>${t('settings.imageSubfolderLabelDesc')}</small>
            <input id="${UI_ELEMENT_IDS.IMAGE_SUBFOLDER_LABEL}" class="text_pole" type="text" placeholder="${t('settings.imageSubfolderLabelPlaceholder')}" />
          </label>`
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.MAIN_REGEX,
          regexSanitizerContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.MAIN_NOVELAI_PRESETS,
          novelAiPresetContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.MAIN_INFO,
          `<div class="auto-illustrator-info-card">
            <div class="auto-illustrator-info-row">
              <div class="auto-illustrator-version-block">
                <span class="auto-illustrator-info-label">${t('info.version')}</span>
                <div id="${UI_ELEMENT_IDS.VERSION_DISPLAY}" class="auto-illustrator-version-display">
                  <span class="auto-illustrator-current-version">v${EXTENSION_VERSION}</span>
                  <span id="${UI_ELEMENT_IDS.VERSION_STATUS}" class="auto-illustrator-version-status">${t('version.checking')}</span>
                </div>
              </div>
              <div class="auto-illustrator-info-actions">
                <a id="${UI_ELEMENT_IDS.TUTORIAL_LINK}" href="${TUTORIAL_URL}" target="_blank"
                   class="menu_button menu_button_icon auto-illustrator-info-action" title="${t('settings.tutorialLink')}">
                  <i class="fa-solid fa-book"></i>
                  <span>${t('settings.tutorialLink')}</span>
                </a>
              </div>
            </div>
            <details class="auto-illustrator-nai-note">
              <summary>${t('settings.novelAiV5NoteTitle')}</summary>
              <ul>
                <li>${t('settings.novelAiV5NoteRecommended')}</li>
                <li>${t('settings.novelAiV5NoteUpscale')}</li>
                <li>${t('settings.novelAiV5NoteVibe')}</li>
                <li>${t('settings.novelAiV5NoteInpaint')}</li>
              </ul>
            </details>
            <details id="${UI_ELEMENT_IDS.UPDATE_NOTICE}" class="auto-illustrator-update-notice" hidden>
              <summary id="${UI_ELEMENT_IDS.UPDATE_NOTICE_TITLE}" class="auto-illustrator-update-title"></summary>
              <div class="auto-illustrator-update-body">
                <ul id="${UI_ELEMENT_IDS.UPDATE_NOTICE_LIST}" class="auto-illustrator-update-list"></ul>
                <a id="${UI_ELEMENT_IDS.UPDATE_NOTICE_LINK}" class="auto-illustrator-update-link" href="#" target="_blank"></a>
              </div>
            </details>
          </div>`
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.PROMPT_MODE_SELECTOR,
          promptGenerationModeSelectorContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.SHARED_META_DISPLAY,
          metaPromptAndDisplayContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.INDEPENDENT_BASE,
          independentApiBaseContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.CONTEXT_INJECTION,
          contextInjectionContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.WORLD_INFO,
          worldInfoInjectionContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.GUIDELINES,
          guidelinesPresetContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.INDEPENDENT_LLM,
          independentLlmApiContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.PROMPT_STYLE,
          promptDetectionAndStyleContent
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.TAG_CATALOG,
          createTagCatalogContent()
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.PRESET_IMPORT,
          createPresetImportContent()
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.STANDALONE,
          createStandaloneGenerationContent()
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.PROMPT_LIBRARY,
          createPromptLibraryContent()
        )}
        ${floatingSourceSection(
          UI_SECTION_IDS.CHARACTER_TAGS,
          characterFixedTagsContent
        )}
      </div>
    </div>
  `.trim();
}
