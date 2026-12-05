import {VIBE_TRANSFER} from '../constants';
import type {VibeLibraryItem} from '../types';

/** Only unencoded legacy entries may have their sole source in previewImage. */
export function getVibeInlineSource(item: {
  source?: VibeLibraryItem['source'];
  previewImage?: string;
  encodings?: object;
}): string {
  return (
    item.source?.dataUrl ||
    (!item.source?.hash &&
    !item.source?.path &&
    Object.keys(item.encodings ?? {}).length === 0
      ? item.previewImage
      : '') ||
    ''
  );
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('FileReader returned non-string result'));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('Failed to read file'));
    };
    reader.readAsDataURL(file);
  });
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Failed to load image'));
    image.src = dataUrl;
  });
}

async function createScaledImageDataUrl(
  dataUrl: string,
  maxSize: number,
  mimeType: string,
  quality: number
): Promise<string> {
  const image = await loadImageElement(dataUrl);
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;

  if (sourceWidth <= 0 || sourceHeight <= 0) {
    throw new Error('Invalid image dimensions');
  }

  const scale = Math.min(1, maxSize / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable');
  }

  ctx.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL(mimeType, quality);
}

export async function createVibeSourceDataUrl(file: File): Promise<string> {
  return createScaledImageDataUrl(
    await readFileAsDataUrl(file),
    VIBE_TRANSFER.MAX_SOURCE_IMAGE_SIZE,
    VIBE_TRANSFER.SOURCE_IMAGE_MIME_TYPE,
    VIBE_TRANSFER.SOURCE_IMAGE_QUALITY
  );
}

export async function createVibeThumbnailDataUrl(
  sourceDataUrl: string
): Promise<string> {
  return createScaledImageDataUrl(
    sourceDataUrl,
    VIBE_TRANSFER.THUMBNAIL_MAX_SIZE,
    VIBE_TRANSFER.THUMBNAIL_MIME_TYPE,
    VIBE_TRANSFER.THUMBNAIL_QUALITY
  );
}
