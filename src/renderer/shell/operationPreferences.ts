import { z } from 'zod';
import { SHOT_MIN_DURATION_MS } from '../../domain/constants';
import { SelectivePasteGroupSchema } from '../../domain/models/projectRules';

const OperationPreferencesSchema = z
  .object({
    shotDurationMs: z.number().int().min(SHOT_MIN_DURATION_MS).optional(),
    importReuseIdenticalAssets: z.boolean().optional(),
    importPreferCompatibleDefinitions: z.boolean().optional(),
    actionDefaultDurationMs: z.number().int().min(1).optional(),
    actionDefaultStaggerMs: z.number().int().min(0).optional(),
    selectivePasteGroups: z.array(SelectivePasteGroupSchema).max(10).optional(),
  })
  .strict();

export type OperationPreferences = z.infer<typeof OperationPreferencesSchema>;

const OPERATION_PREFS_KEY = 'panda-stage:operation-preferences-v1';

/**
 * Q25: Lightweight session/user preference storage following the exact pattern of
 * `exportWorkbenchPreferences.ts`. Never stores stale object IDs, temp paths,
 * cancelled drafts, or destructive confirmations.
 */
export const operationPreferences = {
  read(storage?: Pick<Storage, 'getItem'> | null): OperationPreferences {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!target) return {};
    try {
      const raw = target.getItem(OPERATION_PREFS_KEY);
      if (!raw) return {};
      const parsed = OperationPreferencesSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  },
  writePatch(
    patch: Partial<OperationPreferences>,
    storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
  ): OperationPreferences {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    const merged = OperationPreferencesSchema.parse({
      ...this.read(target),
      ...patch,
    });
    if (target) {
      try {
        target.setItem(OPERATION_PREFS_KEY, JSON.stringify(merged));
      } catch {
        // Ignore quota / sandbox storage errors.
      }
    }
    return merged;
  },
};
