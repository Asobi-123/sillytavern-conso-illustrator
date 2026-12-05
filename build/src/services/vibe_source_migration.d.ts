/** Idempotent migration; old files are never deleted or dependent on a plugin. */
import type { VibeLibraryItem } from '../types';
export declare function needsVibeSourceMigration(settings: AutoIllustratorSettings): boolean;
/** Upload failure returns the original entries, including every inline byte. */
export declare function migrateVibeLibraryItemsToFiles(items: VibeLibraryItem[]): Promise<{
    items: VibeLibraryItem[];
    migrated: number;
    skipped: boolean;
}>;
export declare function migrateVibeSourcesToFiles(settings: AutoIllustratorSettings, context: SillyTavernContext): Promise<{
    migrated: number;
    skipped: boolean;
}>;
