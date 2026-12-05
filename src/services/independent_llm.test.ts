import {afterEach, describe, expect, it, vi} from 'vitest';
import {callIndependentLlmApi, fetchAvailableModels} from './independent_llm';

vi.mock('../logger', () => ({
  createLogger: () => ({debug: vi.fn()}),
}));

afterEach(() => vi.unstubAllGlobals());

describe('existing independent LLM API compatibility', () => {
  it.each([
    {data: [{id: 'model-b'}, {id: 'model-a'}]},
    ['model-b', {id: 'model-a'}],
  ])('preserves supported model-list response formats: %j', async response => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(response)));
    vi.stubGlobal('fetch', fetchMock);
    expect(
      await fetchAvailableModels('https://llm.test/v1/', 'llm-key')
    ).toEqual(['model-a', 'model-b']);
    expect(fetchMock).toHaveBeenCalledWith('https://llm.test/v1/models', {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer llm-key',
      },
    });
  });

  it('preserves prompt generation URL, credentials, model, token limit and returned text', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({choices: [{message: {content: 'test tags'}}]})
        )
      );
    vi.stubGlobal('fetch', fetchMock);
    const result = await callIndependentLlmApi(
      'system instruction',
      'scene description',
      {
        independentLlmApiUrl: 'https://llm.test/v1',
        independentLlmApiKey: 'llm-key',
        independentLlmModel: 'existing-model',
        independentLlmMaxTokens: 512,
      } as AutoIllustratorSettings,
      256
    );
    expect(result).toBe('test tags');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://llm.test/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer llm-key');
    expect(JSON.parse(options.body)).toEqual({
      model: 'existing-model',
      max_tokens: 256,
      temperature: 0.7,
      messages: [
        {role: 'system', content: 'system instruction'},
        {role: 'user', content: 'scene description'},
      ],
    });
  });
});
