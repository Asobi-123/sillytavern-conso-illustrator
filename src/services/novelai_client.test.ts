import {afterEach, describe, expect, it, vi} from 'vitest';
import {zipSync} from 'fflate';
import {
  decodeNovelAiImage,
  requestNovelAi,
  resolveNovelAiUrl,
  upscaleNovelAi,
  fetchNovelAiModels,
} from './novelai_client';
import {buildNovelAiRequestBody} from './novelai_request';
import type {NovelAiRequestInput} from './novelai_request';

const connection = {
  id: 'relay',
  name: 'Relay',
  url: 'https://relay.test/proxy/ai/generate-image',
  key: 'private-key',
};
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('native NAI client', () => {
  it('resolves sibling endpoints without appending to a full endpoint or leaking a relay key to official', () => {
    expect(resolveNovelAiUrl(connection, 'encode-vibe')).toBe(
      'https://relay.test/proxy/ai/encode-vibe'
    );
    expect(resolveNovelAiUrl(connection, 'upscale')).toBe(
      'https://relay.test/proxy/ai/upscale'
    );
    expect(resolveNovelAiUrl(connection, 'models')).toBe(
      'https://relay.test/proxy/v1/models'
    );
    expect(
      resolveNovelAiUrl(
        {...connection, modelsUrl: 'https://relay.test/custom/models'},
        'models'
      )
    ).toBe('https://relay.test/custom/models');
    expect(
      resolveNovelAiUrl(
        {...connection, url: 'https://relay.test/proxy/ai/'},
        'generate-image'
      )
    ).toBe('https://relay.test/proxy/ai/generate-image');
    expect(
      resolveNovelAiUrl(
        {...connection, url: 'https://relay.test/proxy/generate-image'},
        'generate-image'
      )
    ).toBe('https://relay.test/proxy/generate-image');
    expect(
      resolveNovelAiUrl(
        {...connection, url: 'https://image.novelai.net'},
        'upscale'
      )
    ).toBe('https://api.novelai.net/ai/upscale');
    expect(() =>
      resolveNovelAiUrl({...connection, url: 'file:///tmp/x'}, 'generate-image')
    ).toThrow();
  });
  it('fetches relay model metadata without generation or leaking internal authentication', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {id: 'nai-diffusion-4-5-full'},
            {id: 'text-model'},
            {id: 'nai-diffusion-5-curated'},
            {id: 'nai-diffusion-4-5-full-inpainting'},
            {id: 'nai-diffusion-4-5-full'},
            {id: 7},
          ],
        }),
        {headers: {'Content-Type': 'application/json'}}
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchNovelAiModels(connection)).toEqual([
      'nai-diffusion-4-5-full',
      'nai-diffusion-5-curated',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual([
      'https://relay.test/proxy/v1/models',
      expect.objectContaining({
        method: 'GET',
        credentials: 'omit',
        body: undefined,
        headers: {
          Authorization: 'Bearer private-key',
          'Content-Type': 'application/json',
        },
      }),
    ]);
  });
  it('does not accept invalid model documents or reflect provider errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('private-key reflected', {status: 404})
      )
      .mockResolvedValueOnce(new Response('private-key reflected'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchNovelAiModels(connection)).rejects.toMatchObject({
      detail: 'HTTP 404',
    });
    await expect(fetchNovelAiModels(connection)).rejects.toMatchObject({
      code: 'image-empty-response',
    });
  });
  it('decodes direct images and ZIPs but rejects non-image archives and oversized entries', () => {
    expect(decodeNovelAiImage(png).format).toBe('png');
    expect(decodeNovelAiImage(zipSync({'image.png': png})).format).toBe('png');
    expect(() =>
      decodeNovelAiImage(zipSync({'error.txt': new Uint8Array([1])}))
    ).toThrow();
    expect(() =>
      decodeNovelAiImage(zipSync({'image.png': new Uint8Array([1])}))
    ).toThrow();
    const oversized = zipSync({'image.png': png});
    const view = new DataView(oversized.buffer);
    for (let offset = 0; offset < oversized.length - 28; offset++) {
      if (view.getUint32(offset, true) === 0x02014b50) {
        view.setUint32(offset + 24, 64 * 1024 * 1024 + 1, true);
        break;
      }
    }
    expect(() => decodeNovelAiImage(oversized)).toThrow();
  });
  it('rejects successful JSON/HTML error pages without rejecting opaque encoding bytes', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const type of ['application/json', 'text/html; charset=utf-8']) {
      fetchMock.mockResolvedValueOnce(
        new Response('private-key reflected', {
          headers: {'Content-Type': type},
        })
      );
      await expect(
        requestNovelAi(connection, 'encode-vibe', {})
      ).rejects.toMatchObject({code: 'image-empty-response'});
    }
    const binary = new Uint8Array([123, 60, 1, 2]);
    fetchMock.mockResolvedValueOnce(
      new Response(binary, {
        headers: {'Content-Type': 'application/octet-stream'},
      })
    );
    expect(await requestNovelAi(connection, 'encode-vibe', {})).toEqual(binary);
  });
  it('limits response size before consuming a declared oversized body', async () => {
    const response = new Response(png, {
      headers: {'Content-Length': String(64 * 1024 * 1024 + 1)},
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(
      requestNovelAi(connection, 'generate-image', {})
    ).rejects.toMatchObject({code: 'image-request-failed'});
    expect(response.bodyUsed).toBe(false);
  });
  it('aborts a pending request at the total timeout without retrying', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const request = expect(
      requestNovelAi(connection, 'generate-image', {})
    ).rejects.toMatchObject({code: 'image-request-failed'});
    await vi.advanceTimersByTimeAsync(180000);
    await request;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('omits internal authentication and never repeats a potentially billed request', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('private-key reflected', {status: 500}));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      requestNovelAi(connection, 'generate-image', {})
    ).rejects.toMatchObject({detail: 'HTTP 500'});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      credentials: 'omit',
      headers: {
        Authorization: 'Bearer private-key',
        'Content-Type': 'application/json',
      },
    });
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty(
      'X-CSRF-Token'
    );
  });
  it('does not send requests after cancellation and retains original generation when upscaling fails', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network'));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();
    await expect(
      requestNovelAi(connection, 'generate-image', {}, controller.signal)
    ).rejects.toMatchObject({name: 'AbortError'});
    expect(fetchMock).not.toHaveBeenCalled();
    const image = {data: 'original', format: 'png'};
    expect(
      await upscaleNovelAi(connection, image, {
        width: 832,
        height: 1216,
        upscale_ratio: 2,
      })
    ).toBe(image);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('keeps prompt/UC, seed, Vibe and inpaint payload semantics', () => {
    const input = {
      prompt: '1girl',
      negative_prompt: 'bad hands',
      model: 'nai-diffusion-4-5-full',
      width: 832,
      height: 1216,
      seed: 42,
      scale: 7,
      sampler: 'k_euler',
      scheduler: 'karras',
      steps: 23,
      upscale_ratio: 1,
      decrisper: false,
      sm: false,
      sm_dyn: false,
      variety_boost: false,
      reference_strength_multiple: [0.6],
      image: 'data:image/png;base64,AAAA',
      mask: 'BBBB',
      strength: 0.4,
      color_correct: true,
    } satisfies NovelAiRequestInput;
    const body = buildNovelAiRequestBody(input, ['encoded']);
    expect(body.parameters).toMatchObject({
      seed: 42,
      params_version: 3,
      qualityToggle: false,
      negative_prompt: 'bad hands',
      reference_image_multiple: ['encoded'],
      reference_strength_multiple: [0.6],
    });
    const infill = buildNovelAiRequestBody(input, [], true);
    expect(infill).toMatchObject({
      action: 'infill',
      model: 'nai-diffusion-4-5-full-inpainting',
      parameters: {
        image: 'AAAA',
        mask: 'BBBB',
        strength: 0.4,
        img2img: {color_correct: true},
      },
    });
  });
});
