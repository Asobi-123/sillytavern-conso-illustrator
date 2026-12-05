/** Idempotent migration; old files are never deleted or dependent on a plugin. */
import type {VibeLibraryItem, VibeTransferReferenceImage} from '../types';
import {saveSettings} from '../settings';
import {getInternalRequestHeaders} from '../utils/api';
import {getVibeInlineSource as inline} from './vibe_source_image';
import {
  getVibeSourceUrl,
  isVibeSourcePath,
  resolveVibeSourcePath,
  storeVibeSources,
} from './vibe_source_client';

export function needsVibeSourceMigration(
  settings: AutoIllustratorSettings
): boolean {
  return (
    (settings.vibeTransferLibraryItems ?? []).some(
      item => !!inline(item) || (!!item.source?.hash && !item.source.path)
    ) ||
    (settings.vibeTransferReferenceImages ?? []).some(
      ref => !!ref.dataUrl || (!!ref.sourceHash && !ref.sourcePath)
    )
  );
}

/** Upload failure returns the original entries, including every inline byte. */
export async function migrateVibeLibraryItemsToFiles(
  items: VibeLibraryItem[]
): Promise<{items: VibeLibraryItem[]; migrated: number; skipped: boolean}> {
  let migrated = 0;
  let skipped = false;
  const result: VibeLibraryItem[] = [];
  for (const item of items) {
    const image = inline(item);
    try {
      if (image) {
        const [hash] = await storeVibeSources([image]);
        const path = getVibeSourceUrl(hash);
        if (!hash || !isVibeSourcePath(path))
          throw new Error('Invalid source upload result');
        const source = {
          ...item.source,
          hash,
          path,
          mimeType: item.source?.mimeType ?? image.match(/^data:([^;,]+)/)?.[1],
        };
        delete source.dataUrl;
        const next = {...item, source};
        if (next.previewImage === image) delete next.previewImage;
        result.push(next);
        migrated++;
      } else if (item.source?.hash && !item.source.path) {
        const path = await resolveVibeSourcePath(item.source.hash);
        result.push({...item, source: {...item.source, path}});
        migrated++;
      } else result.push(item);
    } catch {
      result.push(item);
      skipped = true;
    }
  }
  return {items: result, migrated, skipped};
}

const running = new WeakMap<
  AutoIllustratorSettings,
  Promise<{migrated: number; skipped: boolean}>
>();

async function migrate(
  settings: AutoIllustratorSettings,
  context: SillyTavernContext
): Promise<{migrated: number; skipped: boolean}> {
  const initialItems: VibeLibraryItem[] = JSON.parse(
    JSON.stringify(settings.vibeTransferLibraryItems ?? [])
  );
  const initialRefs: VibeTransferReferenceImage[] = JSON.parse(
    JSON.stringify(settings.vibeTransferReferenceImages ?? [])
  );
  if (!needsVibeSourceMigration(settings)) return {migrated: 0, skipped: false};
  // Snapshot only Vibe data. Never include API credentials or all settings.
  if (!settings.vibeSourceMigrationBackupPath) {
    try {
      const snapshot = JSON.stringify({
        libraryItems: initialItems,
        referenceImages: initialRefs,
        combinations: settings.vibeTransferCombinations,
        presets: settings.vibeTransferPresets,
      });
      const bytes = new TextEncoder().encode(snapshot);
      const {bytesToBase64} = await import('./image_binary');
      const name = `auto-illustrator-vibe-migration-${Date.now()}.json`;
      const response = await fetch('/api/files/upload', {
        method: 'POST',
        headers: await getInternalRequestHeaders(),
        body: JSON.stringify({name, data: bytesToBase64(bytes)}),
      });
      if (!response.ok) throw new Error('Snapshot upload failed');
      const data = (await response.json()) as {path?: string};
      if (
        data.path !== `/user/files/${name}` &&
        data.path !== `user/files/${name}`
      )
        throw new Error('Invalid snapshot path');
      settings.vibeSourceMigrationBackupPath = `/user/files/${name}`;
      saveSettings(settings, context);
    } catch {
      return {migrated: 0, skipped: true};
    }
  }
  const outcome = await migrateVibeLibraryItemsToFiles(initialItems);
  const results = new Map(outcome.items.map(item => [item.id, item]));
  const originals = new Map(initialItems.map(item => [item.id, item]));
  let migrated = 0;
  settings.vibeTransferLibraryItems = (
    settings.vibeTransferLibraryItems ?? []
  ).map(current => {
    const before = originals.get(current.id);
    const after = results.get(current.id);
    if (
      !before ||
      !after ||
      before === after ||
      inline(current) !== inline(before) ||
      JSON.stringify(current.source) !== JSON.stringify(before.source)
    )
      return current;
    migrated++;
    const next = {...current, source: after.source};
    if (next.previewImage === inline(before)) delete next.previewImage;
    return next;
  });
  let skipped = outcome.skipped;
  for (const before of initialRefs) {
    try {
      let hash = before.sourceHash;
      let path = before.sourcePath;
      if (before.dataUrl) {
        [hash] = await storeVibeSources([before.dataUrl]);
        path = getVibeSourceUrl(hash);
      } else if (hash && !path) path = await resolveVibeSourcePath(hash);
      if (
        !hash ||
        !isVibeSourcePath(path) ||
        (before.sourceHash === hash &&
          before.sourcePath === path &&
          !before.dataUrl)
      )
        continue;
      const current = settings.vibeTransferReferenceImages?.find(
        ref => ref.id === before.id
      );
      if (
        !current ||
        current.dataUrl !== before.dataUrl ||
        current.sourceHash !== before.sourceHash ||
        current.sourcePath !== before.sourcePath
      )
        continue;
      const next: VibeTransferReferenceImage = {
        ...current,
        dataUrl: '',
        sourceHash: hash,
        sourcePath: path,
        sourceMimeType:
          before.sourceMimeType ?? before.dataUrl.match(/^data:([^;,]+)/)?.[1],
      };
      settings.vibeTransferReferenceImages =
        settings.vibeTransferReferenceImages?.map(ref =>
          ref === current ? next : ref
        );
      migrated++;
    } catch {
      skipped = true;
    }
  }
  if (migrated) saveSettings(settings, context);
  return {migrated, skipped};
}

export function migrateVibeSourcesToFiles(
  settings: AutoIllustratorSettings,
  context: SillyTavernContext
): Promise<{migrated: number; skipped: boolean}> {
  const pending = running.get(settings);
  if (pending) return pending;
  const task = migrate(settings, context).finally(() =>
    running.delete(settings)
  );
  running.set(settings, task);
  return task;
}
