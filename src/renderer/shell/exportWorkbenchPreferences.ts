import { IdleModeSchema } from '../../shared/export-idle';
import { ExportPreferencesSchema } from '../../domain/models/exportPreferences';
import { ExportOutputConfigurationSchema } from '../../shared/export-output-profile';
import type { z } from 'zod';

function userPreference<T extends z.ZodType>(key: string, schema: T) {
  return {
    read(): z.infer<T> | undefined {
      try {
        const result = schema.safeParse(JSON.parse(window.localStorage.getItem(key) ?? 'null'));
        return result.success ? result.data : undefined;
      } catch { return undefined; }
    },
    write(value: z.infer<T>): void {
      try { window.localStorage.setItem(key, JSON.stringify(value)); }
      catch { /* Storage unavailability does not block export. */ }
    },
  };
}

export const idleModePreference = userPreference('panda-stage:export-idle-mode', IdleModeSchema);
export const exportFormatPreference = userPreference('panda-stage:export-preferences', ExportPreferencesSchema);
export const exportOutputPreference = userPreference('panda-stage:output-configuration', ExportOutputConfigurationSchema);
