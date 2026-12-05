import { type NovelAiConnection } from './novelai_connections';
export type NovelAiOperation = 'generate-image' | 'encode-vibe' | 'upscale' | 'models';
export declare function resolveNovelAiUrl(connection: NovelAiConnection, operation: NovelAiOperation): string;
/** No implicit generation retry: a lost response may already have been billed. */
export declare function requestNovelAi(connection: NovelAiConnection, operation: NovelAiOperation, body: unknown, signal?: AbortSignal): Promise<Uint8Array>;
/** Metadata lookup only. A listed model does not prove generation/Vibe support. */
export declare function fetchNovelAiModels(connection: NovelAiConnection): Promise<string[]>;
export declare function decodeNovelAiImage(bytes: Uint8Array): {
    data: string;
    format: string;
};
export declare function generateNovelAi(connection: NovelAiConnection, body: unknown, signal?: AbortSignal): Promise<{
    data: string;
    format: string;
}>;
export declare function upscaleNovelAi(connection: NovelAiConnection, image: {
    data: string;
    format: string;
}, dimensions: {
    width: number;
    height: number;
    upscale_ratio: number;
}, signal?: AbortSignal): Promise<{
    data: string;
    format: string;
}>;
