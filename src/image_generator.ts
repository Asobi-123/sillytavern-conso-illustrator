/**
 * Image Generator Module
 * Handles image generation using the SD slash command and replacing prompts with images
 */

import Bottleneck from 'bottleneck';
import type {
  DeferredImage,
  GenerationRandomizationMetadata,
  ImageGenerationResult,
  VibeTransferReferenceImage,
} from './types';
import {createLogger} from './logger';
import {attachRegenerationHandlers} from './manual_generation';
import {renderMessageUpdate} from './utils/message_renderer';
import {
  checkIdempotency,
  createImageTag,
  microDelay,
  validateMessageState,
  DEFAULT_RECONCILIATION_CONFIG,
  type ReconciliationConfig,
} from './reconciliation';
import {htmlEncode} from './utils/dom_utils';
import {normalizeImageUrl} from './image_utils';
import {AutoIllustratorError, extractErrorMessage} from './utils/error_utils';
import {
  withRandomSdStyle,
  type SdStyleRandomConfig,
} from './services/sd_style_randomizer';
import {
  generateNovelAiVibeTransferImage,
  generateNovelAiDirectImage,
  pickRandomVibeCombinationConfig,
  shouldUseVibeTransfer,
  type VibeCombinationRandomConfig,
} from './services/vibe_transfer';
import type {VibeTransferGenerationConfig} from './types';
import {applyCommonTags} from './services/prompt_tags';
import {normalizeNovelAiGenerationSettings} from './services/novelai_models';
import {composeNovelAiPrompts} from './services/novelai_presets';
import {EXTENSION_NAME} from './constants';
import {shouldUseNovelAiDirect} from './services/novelai_connections';

export {
  applyCommonTags,
  deduplicateTags,
  parseCommonTags,
  validateCommonTags,
} from './services/prompt_tags';

const logger = createLogger('Generator');

// Reconciliation configuration (can be updated via settings if needed)
let reconciliationConfig: ReconciliationConfig = {
  ...DEFAULT_RECONCILIATION_CONFIG,
};

function rememberImageRandomization(
  metadata: import('./types').AutoIllustratorChatMetadata,
  imageUrl: string,
  randomization?: import('./types').GenerationRandomizationMetadata
): void {
  if (!randomization?.sdStyleName && !randomization?.vibeCombinationName) {
    return;
  }

  metadata.imageRandomizations = metadata.imageRandomizations ?? {};
  metadata.imageRandomizations[normalizeImageUrl(imageUrl)] = {
    ...randomization,
  };
}

/**
 * Updates reconciliation configuration
 * @param config - Partial configuration to update
 */
export function updateReconciliationConfig(
  config: Partial<ReconciliationConfig>
): void {
  reconciliationConfig = {...reconciliationConfig, ...config};
  logger.info('Reconciliation config updated:', reconciliationConfig);
}

// Global Bottleneck limiter for image generation
let imageLimiter: Bottleneck | null = null;

/**
 * Initializes the global image generation limiter
 * @param maxConcurrent - Maximum concurrent generations
 * @param minInterval - Minimum interval between generations (milliseconds)
 */
export function initializeConcurrencyLimiter(
  maxConcurrent: number,
  minInterval = 0
): void {
  logger.info(
    `Initializing Bottleneck limiter (maxConcurrent: ${maxConcurrent}, minTime: ${minInterval}ms)`
  );

  imageLimiter = new Bottleneck({
    maxConcurrent,
    minTime: minInterval,
    trackDoneStatus: true,
  });

  // Log events for debugging
  imageLimiter.on('depleted', () => {
    logger.debug('Image generation queue depleted (all jobs complete)');
  });

  imageLimiter.on('idle', () => {
    logger.debug('Image generation queue idle (no pending jobs)');
  });

  imageLimiter.on('error', (error: Error) => {
    logger.error('Bottleneck error:', error);
  });
}

/**
 * Updates the maximum concurrent limit
 * @param maxConcurrent - New max concurrent limit
 */
export function updateMaxConcurrent(maxConcurrent: number): void {
  if (!imageLimiter) {
    logger.warn('Image limiter not initialized, initializing now');
    initializeConcurrencyLimiter(maxConcurrent);
    return;
  }

  logger.info(`Updating maxConcurrent: ${maxConcurrent}`);
  imageLimiter.updateSettings({maxConcurrent});
}

/**
 * Updates the minimum generation interval
 * @param minInterval - New minimum interval (milliseconds)
 */
export function updateMinInterval(minInterval: number): void {
  if (!imageLimiter) {
    logger.warn('Image limiter not initialized, initializing now');
    initializeConcurrencyLimiter(1, minInterval);
    return;
  }

  logger.info(`Updating minTime: ${minInterval}ms`);
  imageLimiter.updateSettings({minTime: minInterval});
}

// Old createImageTag and insertImageAfterPrompt functions removed
// Now using the shared createImageTag function from reconciliation.ts

// Current subfolder label for image storage (set per-chat)
let currentSubfolderLabel: string | null = null;

// When true, ch_name is fully replaced (not appended) — used by standalone generation
let overrideChNameFully = false;

/**
 * Sets the subfolder label used for image storage.
 * When set, images will be saved to /user/images/{CharName}_{label}/ instead of /user/images/{CharName}/
 * @param label - Subfolder label, or null/empty to use default behavior
 * @param fullOverride - If true, ch_name is replaced entirely with label (no CharName prefix)
 */
export function setImageSubfolderLabel(
  label: string | null,
  fullOverride = false
): void {
  currentSubfolderLabel = label?.trim() || null;
  overrideChNameFully = fullOverride;
  if (currentSubfolderLabel) {
    logger.info(
      `Image subfolder label set: "${currentSubfolderLabel}" (fullOverride: ${fullOverride})`
    );
  } else {
    logger.info('Image subfolder label cleared, using default');
  }
}

/**
 * Installs a fetch interceptor that modifies the ch_name in /api/images/upload requests.
 * Returns a cleanup function to restore the original fetch.
 */
function installImageUploadInterceptor(): () => void {
  if (!currentSubfolderLabel) {
    return () => {}; // no-op if no label set
  }

  const originalFetch = window.fetch;
  const label = currentSubfolderLabel;

  window.fetch = async function (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    // Only intercept POST to /api/images/upload
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    if (
      url.includes('/api/images/upload') &&
      init?.method === 'POST' &&
      init?.body
    ) {
      try {
        const body = JSON.parse(init.body as string);
        if (body.ch_name) {
          const originalName = body.ch_name;
          if (overrideChNameFully) {
            // Standalone mode: replace ch_name entirely
            body.ch_name = label;
          } else {
            // Normal mode: append label to ch_name
            body.ch_name = `${originalName}_${label}`;
          }
          logger.debug(
            `Intercepted image upload: ch_name "${originalName}" -> "${body.ch_name}"`
          );
          init = {...init, body: JSON.stringify(body)};
        }
      } catch {
        // Not JSON or parse error, pass through unchanged
      }
    }

    return originalFetch.call(window, input, init);
  } as typeof window.fetch;

  logger.debug(`Fetch interceptor installed (label: "${label}")`);

  return () => {
    window.fetch = originalFetch;
    logger.debug('Fetch interceptor removed');
  };
}

/**
 * Generates an image using the SD slash command
 * All image generation goes through the global rate limiter
 * @param prompt - Image generation prompt
 * @param context - SillyTavern context
 * @param commonTags - Optional common style tags to apply
 * @param tagsPosition - Position for common tags ('prefix' or 'suffix')
 * @param signal - Optional AbortSignal for cancellation
 * @param sdStyleConfig - Optional config to randomly pick from extension_settings.sd.styles before each /sd call
 * @param vibeTransferConfig - Optional NovelAI Vibe Transfer config
 * @param onVibeReferencesUpdated - Optional callback for encoded Vibe cache persistence
 * @returns URL of generated image or null on failure
 */
export async function generateImage(
  prompt: string,
  context: SillyTavernContext,
  commonTags?: string,
  tagsPosition?: 'prefix' | 'suffix',
  signal?: AbortSignal,
  sdStyleConfig?: SdStyleRandomConfig,
  vibeTransferConfig?: VibeTransferGenerationConfig,
  onVibeReferencesUpdated?: (references: VibeTransferReferenceImage[]) => void,
  vibeCombinationRandomConfig?: VibeCombinationRandomConfig,
  settingsForVibeCombinationRandom?: AutoIllustratorSettings
): Promise<string | null> {
  const result = await generateImageWithMetadata(
    prompt,
    context,
    commonTags,
    tagsPosition,
    signal,
    sdStyleConfig,
    vibeTransferConfig,
    onVibeReferencesUpdated,
    vibeCombinationRandomConfig,
    settingsForVibeCombinationRandom
  );
  return result.imageUrl;
}

export async function generateImageWithMetadata(
  prompt: string,
  context: SillyTavernContext,
  commonTags?: string,
  tagsPosition?: 'prefix' | 'suffix',
  signal?: AbortSignal,
  sdStyleConfig?: SdStyleRandomConfig,
  vibeTransferConfig?: VibeTransferGenerationConfig,
  onVibeReferencesUpdated?: (references: VibeTransferReferenceImage[]) => void,
  vibeCombinationRandomConfig?: VibeCombinationRandomConfig,
  settingsForVibeCombinationRandom?: AutoIllustratorSettings
): Promise<ImageGenerationResult> {
  // If limiter not initialized, create with default values
  if (!imageLimiter) {
    logger.warn('Image limiter not initialized, using defaults (1, 0ms)');
    imageLimiter = new Bottleneck({
      maxConcurrent: 1,
      minTime: 0,
      trackDoneStatus: true,
    });
  }

  // Check if aborted before even scheduling
  if (signal?.aborted) {
    logger.info('Generation aborted before scheduling:', prompt);
    return {imageUrl: null, randomization: {}};
  }

  // Schedule through Bottleneck (use unique ID to avoid collisions)
  const jobId = `${prompt}_${Date.now()}_${Math.random().toString(36).substring(7)}`;
  return imageLimiter.schedule({id: jobId}, async () => {
    const randomization: GenerationRandomizationMetadata = {};
    // Check again after acquiring slot
    if (signal?.aborted) {
      logger.debug('Generation aborted after scheduling:', prompt);
      return {imageUrl: null, randomization};
    }

    // Apply common tags if provided
    const enhancedPrompt =
      commonTags && tagsPosition
        ? applyCommonTags(prompt, commonTags, tagsPosition)
        : prompt;

    const model = context.extensionSettings?.sd?.model;
    const source = context.extensionSettings?.sd?.source;
    const presetSettings = context.extensionSettings?.[EXTENSION_NAME] as
      | AutoIllustratorSettings
      | undefined;
    const presetPrompt =
      source === 'novel'
        ? composeNovelAiPrompts(enhancedPrompt, '', model, {
            qualityPresetId: presetSettings?.novelAiQualityPresetId,
            ucPresetId: presetSettings?.novelAiUcPresetId,
          }).prompt
        : enhancedPrompt;

    logger.debug('Generating image for prompt:', presetPrompt);
    if (commonTags && enhancedPrompt !== prompt) {
      logger.debug(`Original prompt: "${prompt}"`);
      logger.debug(`Enhanced with common tags: "${enhancedPrompt}"`);
    }

    const startTime = performance.now();

    // Install fetch interceptor for custom subfolder
    const removeInterceptor = installImageUploadInterceptor();

    try {
      const effectiveSdStyleConfig: SdStyleRandomConfig = sdStyleConfig ?? {
        enabled: false,
        whitelist: [],
        restoreAfter: true,
      };
      const pickedVibeCombination =
        settingsForVibeCombinationRandom && vibeCombinationRandomConfig
          ? pickRandomVibeCombinationConfig(
              settingsForVibeCombinationRandom,
              vibeCombinationRandomConfig
            )
          : null;
      if (pickedVibeCombination) {
        randomization.vibeCombinationId = pickedVibeCombination.id;
        randomization.vibeCombinationName = pickedVibeCombination.name;
      }
      const effectiveVibeTransferConfig =
        pickedVibeCombination?.config ?? vibeTransferConfig;
      normalizeNovelAiGenerationSettings(context);
      const imageUrl = shouldUseVibeTransfer(effectiveVibeTransferConfig)
        ? await withRandomSdStyle(
            context,
            effectiveSdStyleConfig,
            () =>
              withNovelAiUcPrompt(context, () =>
                generateNovelAiVibeTransferImage(
                  presetPrompt,
                  context,
                  effectiveVibeTransferConfig,
                  onVibeReferencesUpdated,
                  signal
                )
              ),
            styleName => {
              randomization.sdStyleName = styleName;
            }
          )
        : shouldUseNovelAiDirect(context)
          ? await withRandomSdStyle(
              context,
              effectiveSdStyleConfig,
              () => generateNovelAiDirectImage(presetPrompt, context, signal),
              styleName => {
                randomization.sdStyleName = styleName;
              }
            )
          : await generateImageViaSdCommand(
              presetPrompt,
              context,
              effectiveSdStyleConfig,
              styleName => {
                randomization.sdStyleName = styleName;
              }
            );

      if (!imageUrl) {
        throw new AutoIllustratorError(
          'image-empty-response',
          'Image generation returned no image'
        );
      }

      const duration = performance.now() - startTime;
      logger.debug(
        `Generated image URL: ${imageUrl} (took ${duration.toFixed(0)}ms)`
      );

      return {imageUrl, randomization};
    } catch (error) {
      const duration = performance.now() - startTime;
      logger.error(
        `Error generating image (after ${duration.toFixed(0)}ms):`,
        error
      );
      if (error instanceof AutoIllustratorError) {
        throw error;
      }

      throw new AutoIllustratorError(
        'image-request-failed',
        'Image generation failed',
        extractErrorMessage(error)
      );
    } finally {
      // Always remove interceptor
      removeInterceptor();
    }
  });
}

async function withNovelAiUcPrompt<T>(
  context: SillyTavernContext,
  operation: () => Promise<T>
): Promise<T> {
  const sd = context.extensionSettings?.sd;
  const settings = context.extensionSettings?.[EXTENSION_NAME] as
    | AutoIllustratorSettings
    | undefined;
  if (!sd || sd.source !== 'novel') return operation();

  const original =
    typeof sd.negative_prompt === 'string' ? sd.negative_prompt : '';
  const composed = composeNovelAiPrompts('', original, sd.model, {
    qualityPresetId: settings?.novelAiQualityPresetId,
    ucPresetId: settings?.novelAiUcPresetId,
  }).negativePrompt;
  sd.negative_prompt = composed;
  try {
    return await operation();
  } finally {
    if (sd.negative_prompt === composed) {
      sd.negative_prompt = original;
    }
  }
}

async function generateImageViaSdCommand(
  prompt: string,
  context: SillyTavernContext,
  sdStyleConfig: SdStyleRandomConfig,
  onSdStylePicked?: (styleName: string) => void
): Promise<string> {
  const sdCommand = context.SlashCommandParser?.commands?.['sd'];
  if (!sdCommand || !sdCommand.callback) {
    logger.error('SD command not available');
    logger.info(
      'Available commands:',
      Object.keys(context.SlashCommandParser?.commands || {})
    );
    throw new AutoIllustratorError(
      'image-command-unavailable',
      'SD command not available'
    );
  }

  logger.debug('Calling SD command...');
  const sdCallback = sdCommand.callback;
  return withRandomSdStyle(
    context,
    sdStyleConfig,
    () =>
      withNovelAiUcPrompt(context, () => sdCallback({quiet: 'true'}, prompt)),
    onSdStylePicked
  );
}

/**
 * Unified batch insertion for both streaming and regeneration modes
 * Handles new images (streaming) and regenerated images atomically
 *
 * Uses regex for prompt detection
 * Uses prompt_manager for image associations
 * Includes idempotency checks, validation, and reconciliation support
 *
 * @param deferredImages - Images to insert (streaming or regeneration)
 * @param messageId - Message ID to update
 * @param context - SillyTavern context
 * @param metadata - Auto-illustrator chat metadata
 * @returns Number of successfully inserted images
 */
export async function insertDeferredImages(
  deferredImages: DeferredImage[],
  messageId: number,
  context: SillyTavernContext,
  metadata: import('./types').AutoIllustratorChatMetadata,
  settings: AutoIllustratorSettings
): Promise<number> {
  if (deferredImages.length === 0) {
    logger.debug(`No deferred images to insert for message ${messageId}`);
    return 0;
  }

  logger.info(
    `Batch inserting ${deferredImages.length} deferred images into message ${messageId}`
  );

  // Apply micro-delay to allow other post-processors to finish
  if (
    reconciliationConfig.enableMarkers &&
    reconciliationConfig.insertionDelayMs > 0
  ) {
    logger.debug(
      `Applying ${reconciliationConfig.insertionDelayMs}ms micro-delay before insertion`
    );
    await microDelay(reconciliationConfig.insertionDelayMs);
  }

  // Get current message
  const message = context.chat?.[messageId];
  if (!message) {
    logger.warn(`Message ${messageId} not found, skipping insertion`);
    return 0;
  }

  // Read message text ONCE at start (after micro-delay)
  let updatedText = message.mes || '';
  const originalLength = updatedText.length;

  let successCount = 0;

  // Import required module
  const {linkImageToPrompt} = await import('./prompt_manager');

  // Process each deferred image
  for (const deferred of deferredImages) {
    const queuedPrompt = deferred.prompt;

    try {
      // REGENERATION MODE: targetImageUrl present
      if (queuedPrompt.targetImageUrl) {
        const mode = queuedPrompt.insertionMode || 'replace-image';
        const targetUrl = queuedPrompt.targetImageUrl;

        // Create new image tag using shared function (no marker since we're replacing)
        // Note: createImageTag returns with newlines, but we trim them for replacement
        const newImgTagWithNewlines = createImageTag(
          deferred.imageUrl,
          queuedPrompt.prompt,
          deferred.promptId,
          false, // Don't include marker - it already exists from original insertion
          deferred.isFailed || false,
          settings.imageDisplayWidth // Use current width setting
        );
        // Extract just the img tag without surrounding newlines for clean replacement
        const newImgTag = newImgTagWithNewlines.trim();

        logger.debug(
          `Regeneration mode: ${mode} for ${targetUrl.substring(0, 50)}...`
        );

        if (mode === 'replace-image') {
          // Replace existing <img> tag
          // IMPORTANT: Message text has HTML-encoded URLs (e.g., &amp;), so we need to encode targetUrl
          const encodedTargetUrl = htmlEncode(targetUrl);
          const escapedTargetUrl = escapeRegexSpecialChars(encodedTargetUrl);
          const imgPattern = new RegExp(
            `<img[^>]*src="${escapedTargetUrl}"[^>]*>`,
            'g'
          );

          const beforeReplace = updatedText.length;
          updatedText = updatedText.replace(imgPattern, newImgTag);

          if (updatedText.length !== beforeReplace) {
            logger.debug(`Replaced image: ${targetUrl.substring(0, 50)}...`);
            successCount++;
          } else {
            logger.warn(
              `Failed to find/replace image: ${targetUrl.substring(0, 50)}...`
            );
            logger.debug(
              `Looking for encoded URL: ${encodedTargetUrl.substring(0, 100)}...`
            );
            logger.debug(`Message text length: ${updatedText.length}`);
            logger.debug(
              `Message contains target URL (raw): ${updatedText.includes(targetUrl)}`
            );
            logger.debug(
              `Message contains target URL (encoded): ${updatedText.includes(encodedTargetUrl)}`
            );
          }
        } else if (mode === 'append-after-image') {
          // Insert after existing <img> tag
          // IMPORTANT: Message text has HTML-encoded URLs (e.g., &amp;), so we need to encode targetUrl
          const encodedTargetUrl = htmlEncode(targetUrl);
          const escapedTargetUrl = escapeRegexSpecialChars(encodedTargetUrl);
          const imgPattern = new RegExp(
            `(<img[^>]*src="${escapedTargetUrl}"[^>]*>)`,
            'g'
          );

          const beforeAppend = updatedText.length;
          updatedText = updatedText.replace(imgPattern, `$1\n${newImgTag}`);

          if (updatedText.length > beforeAppend) {
            logger.debug(
              `Appended after image: ${targetUrl.substring(0, 50)}...`
            );
            successCount++;
          } else {
            logger.warn(
              `Failed to find image for append: ${targetUrl.substring(0, 50)}...`
            );
            logger.debug(
              `Looking for encoded URL: ${encodedTargetUrl.substring(0, 100)}...`
            );
            logger.debug(`Message text length: ${updatedText.length}`);
            logger.debug(
              `Message contains target URL (raw): ${updatedText.includes(targetUrl)}`
            );
            logger.debug(
              `Message contains target URL (encoded): ${updatedText.includes(encodedTargetUrl)}`
            );
          }
        }

        // Link new image to prompt (updates or replaces old association)
        if (queuedPrompt.targetPromptId) {
          rememberImageRandomization(
            metadata,
            deferred.imageUrl,
            deferred.randomization
          );
          logger.info('=== DEBUG: Linking regenerated image ===');
          logger.info(`Image URL (raw): ${deferred.imageUrl}`);
          logger.info(`Prompt ID: ${queuedPrompt.targetPromptId}`);

          await linkImageToPrompt(
            queuedPrompt.targetPromptId,
            deferred.imageUrl,
            metadata
          );
          logger.debug(
            `Linked regenerated image to prompt: ${queuedPrompt.targetPromptId}`
          );
        }
      } else {
        // NEW IMAGE MODE (streaming): append after prompt tag

        // Idempotency check: skip if already inserted
        if (reconciliationConfig.enableMarkers) {
          const idempotencyCheck = checkIdempotency(
            updatedText,
            deferred.promptId,
            deferred.imageUrl
          );

          if (idempotencyCheck.alreadyInserted) {
            logger.debug(
              `Skipping duplicate insertion for prompt ${deferred.promptId}`
            );
            continue; // Skip this image
          }
        }

        // Message validation: check if message modified since detection
        if (reconciliationConfig.enableValidation && queuedPrompt.messageHash) {
          const validation = validateMessageState(
            '', // We don't have original text stored, just check hash
            updatedText
          );

          // Log warning if significant changes detected
          if (validation.modified) {
            logger.warn(
              `Message ${messageId} appears modified since prompt detection (${validation.changePercent}% change)`
            );
            logger.warn(
              'Proceeding with insertion, but position may be incorrect'
            );
          }
        }

        // Find insertion position using the stored fullMatch string
        // This is more reliable than re-extracting with regex, especially
        // if the message text was modified by SillyTavern or other extensions
        const fullMatch = queuedPrompt.fullMatch;
        const matchPosition = updatedText.indexOf(fullMatch);

        if (matchPosition >= 0) {
          // Found the exact prompt tag that was queued
          const insertPosition = matchPosition + fullMatch.length;

          // Create image tag using shared function
          // Works for both normal images and failed placeholders (both use img tags)
          const contentToInsert = createImageTag(
            deferred.imageUrl,
            queuedPrompt.prompt,
            deferred.promptId,
            reconciliationConfig.enableMarkers,
            deferred.isFailed || false, // Pass isFailed flag for placeholder styling
            settings.imageDisplayWidth // Pass display width from settings
          );

          // Insert after prompt tag
          updatedText =
            updatedText.substring(0, insertPosition) +
            contentToInsert +
            updatedText.substring(insertPosition);

          successCount++;

          const imageType = deferred.isFailed
            ? 'failed placeholder'
            : 'new image';
          logger.debug(
            `Inserted ${imageType} after prompt at position ${insertPosition}${reconciliationConfig.enableMarkers ? ' (with marker)' : ''}`
          );

          // Link image to prompt using prompt_manager
          logger.info(`=== DEBUG: Linking ${imageType} ===`);
          logger.info(`Image URL: ${deferred.imageUrl}`);
          logger.info(`Prompt ID: ${deferred.promptId}`);

          rememberImageRandomization(
            metadata,
            deferred.imageUrl,
            deferred.randomization
          );
          await linkImageToPrompt(
            deferred.promptId,
            deferred.imageUrl,
            metadata
          );
          logger.debug(`Linked ${imageType} to prompt: ${deferred.promptId}`);
        } else {
          logger.warn(
            'Could not find prompt tag for insertion (tag may have been removed or modified)'
          );
          logger.warn(`Looking for: ${fullMatch.substring(0, 100)}...`);
          logger.warn(
            `Prompt text: "${queuedPrompt.prompt.substring(0, 50)}..."`
          );
          logger.warn(
            'This can happen if the message was modified by SillyTavern or other extensions after streaming ended'
          );
        }
      }
    } catch (error) {
      logger.error(
        `Error inserting image for prompt "${queuedPrompt.prompt.substring(0, 50)}...":`,
        error
      );
    }
  }

  // Single atomic write
  message.mes = updatedText;

  logger.info(
    `Batch insertion complete: ${successCount}/${deferredImages.length} images inserted (${originalLength} → ${updatedText.length} chars)`
  );

  // Set up one-time listener BEFORE rendering to ensure DOM is ready
  // This prevents race condition where querySelector returns null if DOM not updated yet
  if (settings) {
    const MESSAGE_UPDATED = context.eventTypes.MESSAGE_UPDATED;
    context.eventSource.once(MESSAGE_UPDATED, () => {
      attachRegenerationHandlers(messageId, context, settings);
      logger.debug('Attached click handlers after DOM update');
    });
  }

  // Render message with proper event sequence and save
  // This will emit MESSAGE_UPDATED when DOM is updated, triggering handler attachment
  await renderMessageUpdate(messageId);

  // Post-insertion verification: check that images survived
  if (reconciliationConfig.enableMarkers && successCount > 0) {
    const finalMessage = context.chat?.[messageId];
    if (finalMessage) {
      const finalText = finalMessage.mes || '';
      let verifiedCount = 0;

      for (const deferred of deferredImages) {
        const idempotencyCheck = checkIdempotency(
          finalText,
          deferred.promptId,
          deferred.imageUrl
        );

        if (idempotencyCheck.alreadyInserted) {
          verifiedCount++;
        } else {
          logger.warn(
            `Post-insertion verification failed: image missing for prompt ${deferred.promptId}`
          );
          logger.warn(
            'Image may have been removed by another handler after insertion'
          );
        }
      }

      if (verifiedCount < successCount) {
        logger.error(
          `Post-insertion verification: only ${verifiedCount}/${successCount} images verified`
        );
        logger.error(
          'Some images were removed after insertion - consider running reconciliation'
        );
      } else {
        logger.debug(
          `Post-insertion verification: all ${successCount} images verified`
        );
      }
    }
  }

  return successCount;
}

/**
 * Escapes special regex characters for use in RegExp constructor
 * @param str - String to escape
 * @returns Escaped string safe for regex
 */
function escapeRegexSpecialChars(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
