import {afterEach, describe, expect, it, vi} from 'vitest';
import {EXTENSION_NAME} from '../constants';
import {
  getNovelAiConnection,
  normalizeNovelAiConnections,
  shouldUseNovelAiDirect,
} from './novelai_connections';
import {
  renderNovelAiConnections,
  NOVELAI_CONNECTION_ROOT,
} from '../novelai_connection_ui';
afterEach(() => vi.unstubAllGlobals());

describe('NovelAI connections', () => {
  it('keeps native generation as the default after an old-settings update', () => {
    const context = {
      extensionSettings: {sd: {source: 'novel'}, [EXTENSION_NAME]: {}},
    } as unknown as SillyTavernContext;
    expect(shouldUseNovelAiDirect(context)).toBe(false);
    expect(() => getNovelAiConnection(context)).toThrow();
    expect(normalizeNovelAiConnections(null)[0].url).toBe(
      'https://image.novelai.net'
    );
  });
  it('does not silently switch an invalid connection and snapshots credentials', () => {
    const settings = {
      novelAiConnections: [
        {id: 'relay', name: 'Relay', key: 'secret', url: 'https://relay.test'},
      ],
      novelAiConnectionId: 'relay',
      novelAiDirectGeneration: true,
    };
    const context = {
      extensionSettings: {sd: {source: 'novel'}, [EXTENSION_NAME]: settings},
    } as unknown as SillyTavernContext;
    const snapshot = getNovelAiConnection(context);
    settings.novelAiConnections[0].key = 'changed';
    expect(snapshot.key).toBe('secret');
    settings.novelAiConnectionId = 'deleted';
    expect(() => getNovelAiConnection(context)).toThrow();
    context.extensionSettings.sd.source = 'other';
    expect(shouldUseNovelAiDirect(context)).toBe(false);
  });
  it('keeps Vibe and inpainting on official when direct mode is off even if a relay is being edited', () => {
    const settings = {
      novelAiConnections: [
        {
          id: 'nai_official',
          name: 'Official',
          key: 'official-key',
          url: 'https://image.novelai.net',
        },
        {
          id: 'relay',
          name: 'Relay',
          key: 'relay-key',
          url: 'https://relay.test',
        },
      ],
      novelAiConnectionId: 'relay',
      novelAiDirectGeneration: false,
    };
    const context = {
      extensionSettings: {sd: {source: 'novel'}, [EXTENSION_NAME]: settings},
    } as unknown as SillyTavernContext;
    expect(getNovelAiConnection(context)).toMatchObject({
      id: 'nai_official',
      key: 'official-key',
    });
    settings.novelAiConnections[0].key = '';
    expect(() => getNovelAiConnection(context)).toThrow();
    settings.novelAiDirectGeneration = true;
    expect(getNovelAiConnection(context)).toMatchObject({
      id: 'relay',
      key: 'relay-key',
    });
  });
  it('preserves an entered relay and binds add/edit/delete to saved settings', () => {
    document.body.innerHTML = `<div id="${NOVELAI_CONNECTION_ROOT}"></div>`;
    const settings = {} as AutoIllustratorSettings;
    renderNovelAiConnections(settings, () => {});
    document.querySelector<HTMLButtonElement>('[data-nai="add"]')!.click();
    const url = document.querySelector<HTMLInputElement>('[data-nai="url"]')!;
    url.value = 'https://relay.test';
    url.dispatchEvent(new Event('change'));
    expect(
      settings.novelAiConnections?.find(
        item => item.id === settings.novelAiConnectionId
      )?.url
    ).toBe('https://relay.test');
    document.querySelector<HTMLButtonElement>('[data-nai="delete"]')!.click();
    expect(settings.novelAiConnections).toHaveLength(1);
  });
  it('fetches and persists models without switching the current model until explicitly selected', async () => {
    const settings = {
      novelAiConnectionId: 'relay',
      novelAiConnections: [
        {id: 'relay', name: 'Relay', url: 'https://relay.test', key: 'secret'},
      ],
    } as AutoIllustratorSettings;
    const save = vi.fn();
    const context = {
      extensionSettings: {
        sd: {source: 'novel', model: 'nai-diffusion-4-5-full'},
        [EXTENSION_NAME]: settings,
      },
    } as unknown as SillyTavernContext;
    document.body.innerHTML = `<select id="sd_model"><option value="nai-diffusion-4-5-full">Original</option></select><div id="${NOVELAI_CONNECTION_ROOT}"></div>`;
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({data: [{id: 'nai-diffusion-4-5-curated'}]})
          )
        )
    );
    renderNovelAiConnections(settings, save, context);
    document
      .querySelector<HTMLButtonElement>('[data-nai="fetch-models"]')!
      .click();
    await vi.waitFor(() =>
      expect(
        settings.novelAiConnections?.find(x => x.id === 'relay')?.models
      ).toEqual(['nai-diffusion-4-5-curated'])
    );
    expect(context.extensionSettings.sd.model).toBe('nai-diffusion-4-5-full');
    const select =
      document.querySelector<HTMLSelectElement>('[data-nai="model"]')!;
    select.value = 'nai-diffusion-4-5-curated';
    select.dispatchEvent(new Event('change'));
    expect(context.extensionSettings.sd.model).toBe(
      'nai-diffusion-4-5-curated'
    );
    expect(document.querySelector<HTMLSelectElement>('#sd_model')!.value).toBe(
      'nai-diffusion-4-5-curated'
    );
    expect(save).toHaveBeenCalled();
  });
  it('ignores a late model list when the connection has been edited', async () => {
    const settings = {
      novelAiConnectionId: 'relay',
      novelAiConnections: [
        {id: 'relay', name: 'Relay', url: 'https://relay.test', key: 'old-key'},
      ],
    } as AutoIllustratorSettings;
    let finish!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>(resolve => {
            finish = resolve;
          })
      )
    );
    document.body.innerHTML = `<div id="${NOVELAI_CONNECTION_ROOT}"></div>`;
    renderNovelAiConnections(settings, () => {});
    document
      .querySelector<HTMLButtonElement>('[data-nai="fetch-models"]')!
      .click();
    const key = document.querySelector<HTMLInputElement>('[data-nai="key"]')!;
    key.value = 'new-key';
    key.dispatchEvent(new Event('change'));
    finish(
      new Response(JSON.stringify({data: [{id: 'nai-diffusion-5-full'}]}))
    );
    await vi.waitFor(() =>
      expect(
        document.querySelector<HTMLButtonElement>('[data-nai="fetch-models"]')!
          .disabled
      ).toBe(false)
    );
    expect(
      settings.novelAiConnections?.find(x => x.id === 'relay')?.models
    ).toEqual([]);
  });
});
