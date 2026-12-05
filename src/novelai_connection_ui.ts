import {t} from './i18n';
import {htmlEncode} from './utils/dom_utils';
import {createLocalVibeId} from './services/vibe_bundle';
import {fetchNovelAiModels} from './services/novelai_client';
import {getUserFacingErrorReason} from './utils/error_utils';
import {reconcileNovelAiV5ModelOptions} from './services/novelai_models';
import {
  normalizeNovelAiConnections,
  NOVELAI_OFFICIAL_ID,
} from './services/novelai_connections';

export const NOVELAI_CONNECTION_ROOT = 'auto_illustrator_conso_nai_connections';
const modelRequests = new Set<string>();
const modelMessages = new Map<string, string>();

/** One form lives in the existing NAI panel, including when it is re-mounted. */
export function renderNovelAiConnections(
  settings: AutoIllustratorSettings,
  save: () => void,
  context?: SillyTavernContext
): void {
  const root = document.getElementById(NOVELAI_CONNECTION_ROOT);
  if (!root) return;
  const connections = normalizeNovelAiConnections(settings.novelAiConnections);
  settings.novelAiConnections = connections;
  const id = settings.novelAiConnectionId || NOVELAI_OFFICIAL_ID;
  const selected = connections.find(item => item.id === id);
  const connection =
    selected ?? connections.find(item => item.id === NOVELAI_OFFICIAL_ID)!;
  // A deleted/invalid selected connection must require an explicit selection.
  root.innerHTML = `
    <strong>${t('nai.connections')}</strong>
    <small>${t('nai.connectionHelp')}</small>
    <label>${t('nai.connection')}<select class="text_pole" data-nai="select">
      ${!selected && settings.novelAiConnectionId ? `<option value="">${t('nai.selectConnection')}</option>` : ''}
      ${connections.map(item => `<option value="${htmlEncode(item.id)}" ${item.id === id ? 'selected' : ''}>${htmlEncode(item.name)}</option>`).join('')}
    </select></label>
    <div class="auto-illustrator-novelai-preset-grid">
      ${['name', 'url', 'key', 'encodeUrl', 'upscaleUrl', 'modelsUrl']
        .map(
          field => `
        <label>${t(`nai.${field}`)}<input class="text_pole" data-nai="${field}"
          type="${field === 'key' ? 'password' : 'text'}" autocomplete="off"
          ${field === 'url' && connection.id === NOVELAI_OFFICIAL_ID ? 'readonly' : ''}
          value="${htmlEncode(String(connection[field as keyof typeof connection] ?? ''))}" /></label>`
        )
        .join('')}
    </div>
    ${
      connection.id !== NOVELAI_OFFICIAL_ID
        ? `
      <button type="button" class="menu_button" data-nai="fetch-models" ${modelRequests.has(connection.id) ? 'disabled' : ''}>${t(modelRequests.has(connection.id) ? 'nai.modelsLoading' : 'nai.fetchModels')}</button>
      <small aria-live="polite">${htmlEncode(modelMessages.get(connection.id) || t('nai.modelsHelp'))}</small>
      ${
        (connection.models?.length ?? 0) > 0
          ? `
        <label>${t('nai.model')}<select class="text_pole" data-nai="model">
          <option value="">${t('nai.selectModel')}</option>
          ${connection.models!.map(model => `<option value="${htmlEncode(model)}" ${model === context?.extensionSettings?.sd?.model ? 'selected' : ''}>${htmlEncode(model)}</option>`).join('')}
        </select></label>`
          : ''
      }`
        : ''
    }
    <label class="checkbox_label"><input type="checkbox" data-nai="direct" ${settings.novelAiDirectGeneration ? 'checked' : ''} />${t('nai.direct')}</label>
    <small>${settings.novelAiDirectGeneration ? t('nai.routeSelected', {name: htmlEncode(connection.name)}) : t('nai.routeOfficial')}</small>
    <div class="auto-illustrator-regex-actions">
      <button type="button" class="menu_button" data-nai="add">${t('nai.add')}</button>
      <button type="button" class="menu_button" data-nai="delete" ${connection.id === NOVELAI_OFFICIAL_ID ? 'disabled' : ''}>${t('nai.delete')}</button>
    </div>
    <small aria-live="polite">${t('nai.noCompanion')}</small>`;
  const redraw = (): void => {
    save();
    renderNovelAiConnections(settings, save, context);
  };
  root.querySelector<HTMLSelectElement>('[data-nai="select"]')!.onchange =
    event => {
      settings.novelAiConnectionId = (event.target as HTMLSelectElement).value;
      redraw();
    };
  root.querySelector<HTMLInputElement>('[data-nai="direct"]')!.onchange =
    event => {
      settings.novelAiDirectGeneration = (
        event.target as HTMLInputElement
      ).checked;
      redraw();
    };
  for (const field of [
    'name',
    'url',
    'key',
    'encodeUrl',
    'upscaleUrl',
    'modelsUrl',
  ] as const) {
    root.querySelector<HTMLInputElement>(`[data-nai="${field}"]`)!.onchange =
      event => {
        connection[field] = (event.target as HTMLInputElement).value.trim();
        if (field === 'url' || field === 'key' || field === 'modelsUrl') {
          connection.models = [];
          modelMessages.delete(connection.id);
        }
        if (!selected && settings.novelAiConnectionId)
          settings.novelAiConnectionId = connection.id;
        redraw();
      };
  }
  root.querySelector<HTMLButtonElement>('[data-nai="add"]')!.onclick = () => {
    const entry = {
      id: createLocalVibeId('nai'),
      name: t('nai.newConnection'),
      url: '',
      key: '',
    };
    connections.push(entry);
    settings.novelAiConnectionId = entry.id;
    redraw();
  };
  root.querySelector<HTMLButtonElement>('[data-nai="delete"]')!.onclick =
    () => {
      if (connection.id === NOVELAI_OFFICIAL_ID) return;
      settings.novelAiConnections = connections.filter(
        item => item.id !== connection.id
      );
      settings.novelAiConnectionId = NOVELAI_OFFICIAL_ID;
      redraw();
    };
  const fetchModels = root.querySelector<HTMLButtonElement>(
    '[data-nai="fetch-models"]'
  );
  if (fetchModels)
    fetchModels.onclick = async () => {
      if (modelRequests.has(connection.id)) return;
      if (!connection.url || !connection.key) {
        modelMessages.set(connection.id, t('nai.modelsNeedConnection'));
        renderNovelAiConnections(settings, save, context);
        return;
      }
      const snapshot = {...connection};
      modelRequests.add(snapshot.id);
      renderNovelAiConnections(settings, save, context);
      try {
        const models = await fetchNovelAiModels(snapshot);
        const current = settings.novelAiConnections?.find(
          item => item.id === snapshot.id
        );
        // Do not apply a response for a deleted or edited connection.
        if (
          !current ||
          current.url !== snapshot.url ||
          current.key !== snapshot.key ||
          current.modelsUrl !== snapshot.modelsUrl
        )
          return;
        current.models = models;
        modelMessages.set(
          current.id,
          t(models.length ? 'nai.modelsLoaded' : 'nai.modelsEmpty', {
            count: String(models.length),
          })
        );
        if (context) reconcileNovelAiV5ModelOptions(context);
        save();
      } catch (error) {
        modelMessages.set(
          snapshot.id,
          t('nai.modelsFailed', {reason: getUserFacingErrorReason(error)})
        );
      } finally {
        modelRequests.delete(snapshot.id);
        renderNovelAiConnections(settings, save, context);
      }
    };
  const modelSelect =
    root.querySelector<HTMLSelectElement>('[data-nai="model"]');
  if (modelSelect)
    modelSelect.onchange = () => {
      const model = modelSelect.value;
      if (!model || !connection.models?.includes(model)) return;
      if (context?.extensionSettings?.sd?.source !== 'novel') {
        modelMessages.set(connection.id, t('nai.modelsNeedSource'));
        renderNovelAiConnections(settings, save, context);
        return;
      }
      context.extensionSettings.sd.model = model;
      reconcileNovelAiV5ModelOptions(context);
      const nativeSelect =
        document.querySelector<HTMLSelectElement>('#sd_model');
      if (nativeSelect) {
        nativeSelect.value = model;
        nativeSelect.dispatchEvent(new Event('change', {bubbles: true}));
      }
      save();
    };
}
