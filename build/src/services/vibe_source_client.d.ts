export declare class VibeSourceBackendUnavailableError extends Error {
}
export declare function sourceContentHash(bytes: Uint8Array): string;
export declare function isVibeSourcePath(path: unknown): path is string;
export declare function clearVibeSourcePathCache(): void;
export declare function getVibeSourceUrl(hash: string, path?: string, mimeType?: string): string;
export declare function resolveVibeSourcePath(hash: string, path?: string): Promise<string>;
export declare function fetchVibeSourceDataUrl(hash: string, path?: string): Promise<string>;
export declare function storeVibeSources(images: string[]): Promise<string[]>;
export declare function storeVibeSource(image: string): Promise<string>;
export declare function checkVibeSources(hashes: string[]): Promise<Set<string>>;
/** No implicit file deletion: other references and old versions may still use it. */
export declare function pruneVibeSources(keepHashes: Iterable<string>): Promise<number>;
