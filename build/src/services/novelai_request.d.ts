import type { NovelAiBasePayload } from './novelai_common';
export interface NovelAiRequestInput extends NovelAiBasePayload {
    reference_strength_multiple?: number[];
    reference_information_extracted_multiple?: number[];
    image?: string;
    mask?: string;
    strength?: number;
    noise?: number;
    extra_noise_seed?: number;
    color_correct?: boolean;
}
export declare function resolveInpaintingModel(model: string): string;
/** The same prompt/UC contract formerly used by the companion plugin. */
export declare function buildNovelAiRequestBody(input: NovelAiRequestInput, references?: string[], inpaint?: boolean): {
    action: string;
    input: string;
    model: string;
    parameters: {
        image?: string | undefined;
        mask?: string | undefined;
        strength?: number | undefined;
        noise?: number | undefined;
        extra_noise_seed?: number | undefined;
        img2img?: {
            strength: number;
            noise: number;
            extra_noise_seed: number;
            color_correct: boolean;
        } | undefined;
        reference_information_extracted_multiple?: number[] | undefined;
        params_version: number;
        prefer_brownian: boolean;
        negative_prompt: string;
        width: number;
        height: number;
        scale: number;
        seed: number;
        sampler: string;
        noise_schedule: string;
        steps: number;
        n_samples: number;
        ucPreset: number;
        qualityToggle: boolean;
        controlnet_strength: number;
        deliberate_euler_ancestral_bug: boolean;
        dynamic_thresholding: boolean;
        legacy: boolean;
        legacy_v3_extend: boolean;
        sm: boolean;
        sm_dyn: boolean;
        uncond_scale: number;
        skip_cfg_above_sigma: number | null;
        use_coords: boolean;
        characterPrompts: never[];
        v4_negative_prompt: {
            caption: {
                base_caption: string;
                char_captions: never[];
            };
        };
        v4_prompt: {
            caption: {
                base_caption: string;
                char_captions: never[];
            };
            use_coords: boolean;
            use_order: boolean;
        };
        add_original_image: boolean;
        reference_image_multiple: string[];
        reference_strength_multiple: number[];
    };
};
