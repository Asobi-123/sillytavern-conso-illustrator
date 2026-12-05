import type {NovelAiBasePayload} from './novelai_common';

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

export function resolveInpaintingModel(model: string): string {
  if (model.includes('inpainting')) return model;
  if (model === 'nai-diffusion') return 'nai-diffusion-inpainting';
  return `${model.replace('-preview', '')}-inpainting`;
}

/** The same prompt/UC contract formerly used by the companion plugin. */
export function buildNovelAiRequestBody(
  input: NovelAiRequestInput,
  references: string[] = [],
  inpaint = false
) {
  const model = inpaint ? resolveInpaintingModel(input.model) : input.model;
  const negative = input.negative_prompt;
  const seed =
    input.seed !== undefined && input.seed >= 0
      ? input.seed
      : Math.floor(Math.random() * 2 ** 32);
  const parameters = {
    params_version: model.startsWith('nai-diffusion-5-') ? 4 : 3,
    prefer_brownian: true,
    negative_prompt: negative,
    width: input.width,
    height: input.height,
    scale: input.scale,
    seed,
    sampler: input.sampler,
    noise_schedule: input.scheduler,
    steps: input.steps,
    n_samples: 1,
    ucPreset: 0,
    qualityToggle: false,
    controlnet_strength: 1,
    deliberate_euler_ancestral_bug: false,
    dynamic_thresholding: input.decrisper,
    legacy: false,
    legacy_v3_extend: false,
    sm: input.sm,
    sm_dyn: input.sm_dyn,
    uncond_scale: 1,
    skip_cfg_above_sigma: input.variety_boost
      ? Math.sqrt((input.width * input.height) / 1011712) *
        (/nai-diffusion-(?:4-5|5)-/.test(model) ? 58 : 19)
      : null,
    use_coords: false,
    characterPrompts: [],
    v4_negative_prompt: {caption: {base_caption: negative, char_captions: []}},
    v4_prompt: {
      caption: {base_caption: input.prompt, char_captions: []},
      use_coords: false,
      use_order: true,
    },
    add_original_image: inpaint,
    reference_image_multiple: inpaint ? [] : references,
    reference_strength_multiple: inpaint
      ? []
      : input.reference_strength_multiple ?? [],
    ...(!model.includes('nai-diffusion-4') || inpaint
      ? {
          reference_information_extracted_multiple: inpaint
            ? []
            : input.reference_information_extracted_multiple ?? [],
        }
      : {}),
    ...(inpaint
      ? {
          image: input.image?.replace(/^data:[^,]+,/, ''),
          mask: input.mask?.replace(/^data:[^,]+,/, ''),
          strength: input.strength ?? 0.6,
          noise: input.noise ?? 0,
          extra_noise_seed: input.extra_noise_seed ?? seed,
          img2img: {
            strength: input.strength ?? 0.6,
            noise: input.noise ?? 0,
            extra_noise_seed: input.extra_noise_seed ?? seed,
            color_correct: input.color_correct ?? false,
          },
        }
      : {}),
  };
  return {
    action: inpaint ? 'infill' : 'generate',
    input: input.prompt,
    model,
    parameters,
  };
}
