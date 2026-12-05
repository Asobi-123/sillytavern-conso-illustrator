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
export declare const NOVELAI_OFFICIAL_ID = "nai_official";
export declare const NOVELAI_OFFICIAL_URL = "https://image.novelai.net";
export declare function normalizeNovelAiConnections(value: unknown): NovelAiConnection[];
/** Copies credentials at task start; edits cannot retarget a running request. */
export declare function getNovelAiConnection(context: SillyTavernContext): NovelAiConnection;
export declare function shouldUseNovelAiDirect(context: SillyTavernContext): boolean;
