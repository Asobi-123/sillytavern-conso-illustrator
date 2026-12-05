import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
  buildNovelAiInpaintPayload,
  generateNovelAiInpaintImage,
} from './inpainting';
import {clearCsrfTokenCache} from '../utils/api';
import {EXTENSION_NAME} from '../constants';

vi.mock('../logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

function createContext(): SillyTavernContext {
  return {
    name1: 'User',
    name2: 'Alice',
    extensionSettings: {
      [EXTENSION_NAME]: {
        novelAiConnections: [
          {
            id: 'nai_official',
            name: 'NAI',
            url: 'https://image.novelai.net',
            key: 'test-key',
          },
        ],
        novelAiConnectionId: 'nai_official',
      },
      sd: {
        prompt_prefix: 'best quality, {prompt}',
        negative_prompt: 'bad hands',
        model: 'nai-diffusion-4-5-full',
        sampler: 'k_euler_ancestral',
        scheduler: 'karras',
        steps: 30,
        scale: 7,
        width: 1216,
        height: 832,
        hr_scale: 1,
        novel_decrisper: false,
        novel_sm: true,
        novel_sm_dyn: false,
        seed: 123,
      },
    },
  } as unknown as SillyTavernContext;
}

describe('inpainting service', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfTokenCache();
  });

  it('builds NovelAI inpaint payload from base image, mask, prompt, and SD settings', () => {
    const payload = buildNovelAiInpaintPayload(
      {
        prompt: '1girl, garden',
        baseImageDataUrl: 'data:image/png;base64,QUJDRA==',
        maskDataUrl: ' data:image/png;base64,//// ',
        width: 512.4,
        height: 768.6,
        strength: 0.45,
      },
      createContext()
    );

    expect(payload.prompt).toBe('best quality, 1girl, garden');
    expect(payload.negative_prompt).toBe('bad hands');
    expect(payload.image).toBe('QUJDRA==');
    expect(payload.mask).toBe('////');
    expect(payload.width).toBe(512);
    expect(payload.height).toBe(769);
    expect(payload.strength).toBe(0.45);
    expect(payload.steps).toBe(24);
    expect(payload.seed).toBe(123);
  });

  it('accepts raw base64 payloads and strips whitespace', () => {
    const payload = buildNovelAiInpaintPayload(
      {
        prompt: 'castle',
        baseImageDataUrl: ' QUJD\nRA== ',
        maskDataUrl: '\t////\n',
        width: 640,
        height: 640,
        strength: 0.6,
      },
      createContext()
    );

    expect(payload.image).toBe('QUJDRA==');
    expect(payload.mask).toBe('////');
  });

  it('clamps inpainting strength to NovelAI image edit bounds', () => {
    const high = buildNovelAiInpaintPayload(
      {
        prompt: 'castle',
        baseImageDataUrl: 'QUJDRA==',
        maskDataUrl: '////',
        width: 512,
        height: 512,
        strength: 9,
      },
      createContext()
    );
    const low = buildNovelAiInpaintPayload(
      {
        prompt: 'castle',
        baseImageDataUrl: 'QUJDRA==',
        maskDataUrl: '////',
        width: 512,
        height: 512,
        strength: -3,
      },
      createContext()
    );
    const fallback = buildNovelAiInpaintPayload(
      {
        prompt: 'castle',
        baseImageDataUrl: 'QUJDRA==',
        maskDataUrl: '////',
        width: 512,
        height: 512,
        strength: Number.NaN,
      },
      createContext()
    );

    expect(high.strength).toBe(1);
    expect(low.strength).toBe(0);
    expect(fallback.strength).toBe(0.45);
  });

  it('defaults color_correct to true and honors an explicit false', () => {
    const defaulted = buildNovelAiInpaintPayload(
      {
        prompt: 'castle',
        baseImageDataUrl: 'QUJDRA==',
        maskDataUrl: '////',
        width: 512,
        height: 512,
        strength: 0.45,
      },
      createContext()
    );
    const disabled = buildNovelAiInpaintPayload(
      {
        prompt: 'castle',
        baseImageDataUrl: 'QUJDRA==',
        maskDataUrl: '////',
        width: 512,
        height: 512,
        strength: 0.45,
        colorCorrect: false,
      },
      createContext()
    );

    expect(defaulted.color_correct).toBe(true);
    expect(disabled.color_correct).toBe(false);
  });

  it('appends editor negative prompt to the global negative prompt', () => {
    const payload = buildNovelAiInpaintPayload(
      {
        prompt: 'castle',
        baseImageDataUrl: 'QUJDRA==',
        maskDataUrl: '////',
        width: 512,
        height: 512,
        strength: 0.45,
        negativePrompt: 'blue',
      },
      createContext()
    );

    expect(payload.negative_prompt).toContain('bad hands');
    expect(payload.negative_prompt).toContain('blue');
  });

  it('rejects empty base image, empty mask, and invalid dimensions', () => {
    expect(() =>
      buildNovelAiInpaintPayload(
        {
          prompt: 'castle',
          baseImageDataUrl: '',
          maskDataUrl: '////',
          width: 512,
          height: 512,
          strength: 0.6,
        },
        createContext()
      )
    ).toThrow('Inpaint base image is empty');

    expect(() =>
      buildNovelAiInpaintPayload(
        {
          prompt: 'castle',
          baseImageDataUrl: 'QUJDRA==',
          maskDataUrl: '',
          width: 512,
          height: 512,
          strength: 0.6,
        },
        createContext()
      )
    ).toThrow('Inpaint mask is empty');

    expect(() =>
      buildNovelAiInpaintPayload(
        {
          prompt: 'castle',
          baseImageDataUrl: 'QUJDRA==',
          maskDataUrl: '////',
          width: 0,
          height: 512,
          strength: 0.6,
        },
        createContext()
      )
    ).toThrow('Invalid inpaint canvas dimensions');
  });

  it('directly sends infill and saves through core, without any companion route', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/ai/generate-image')) {
        expect(JSON.parse(init!.body as string)).toMatchObject({
          action: 'infill',
          model: 'nai-diffusion-4-5-full-inpainting',
          parameters: {image: 'QUJDRA==', mask: '////', strength: 0.6},
        });
        return new Response(png);
      }
      if (url === '/csrf-token')
        return new Response(JSON.stringify({token: 'csrf'}));
      if (url === '/api/images/upload')
        return new Response(
          JSON.stringify({path: '/user/images/Alice/inpaint.png'})
        );
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(
      await generateNovelAiInpaintImage(
        {
          prompt: 'castle',
          baseImageDataUrl: 'QUJDRA==',
          maskDataUrl: '////',
          width: 512,
          height: 512,
          strength: 0.6,
        },
        createContext()
      )
    ).toBe('/user/images/Alice/inpaint.png');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('surfaces bounded status codes without reflecting upstream secrets', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('private upstream data', {status: 400}));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      generateNovelAiInpaintImage(
        {
          prompt: 'castle',
          baseImageDataUrl: 'QUJDRA==',
          maskDataUrl: '////',
          width: 512,
          height: 512,
          strength: 0.6,
        },
        createContext()
      )
    ).rejects.toMatchObject({detail: 'HTTP 400'});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
