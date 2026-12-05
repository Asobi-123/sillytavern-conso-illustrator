import type { VibeLibraryItem } from '../types';
/** Only unencoded legacy entries may have their sole source in previewImage. */
export declare function getVibeInlineSource(item: {
    source?: VibeLibraryItem['source'];
    previewImage?: string;
    encodings?: object;
}): string;
export declare function createVibeSourceDataUrl(file: File): Promise<string>;
export declare function createVibeThumbnailDataUrl(sourceDataUrl: string): Promise<string>;
