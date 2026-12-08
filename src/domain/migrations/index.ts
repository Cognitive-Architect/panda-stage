import { z } from 'zod';
import { PROJECT_SCHEMA_VERSION } from '../constants';
import { ProjectSchema, type Project } from '../models/project';

/**
 * The formal project format has a single supported version. Earlier
 * development formats were retired in C01-A (#1619); a project file that
 * needs rescue must be converted with the historical release that wrote it.
 */
export type DetectedSchemaVersion = typeof PROJECT_SCHEMA_VERSION;

export class UnsupportedSchemaVersionError extends Error {
  constructor(readonly receivedVersion: unknown) {
    super(
      `Unsupported project schemaVersion: ${String(
        receivedVersion,
      )}. Only version ${PROJECT_SCHEMA_VERSION} is supported.`,
    );
    this.name = 'UnsupportedSchemaVersionError';
  }
}

export function detectSchemaVersion(input: unknown): DetectedSchemaVersion {
  const envelope = z
    .object({ schemaVersion: z.unknown() })
    .passthrough()
    .safeParse(input);
  if (!envelope.success || envelope.data.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError(
      envelope.success ? envelope.data.schemaVersion : undefined,
    );
  }
  return PROJECT_SCHEMA_VERSION;
}

/**
 * Validates a persisted project against the current formal schema. Retired
 * versions are rejected without rewriting or retrying; there is no migration
 * chain at the current baseline.
 */
export function migrateProject(input: unknown): Project {
  detectSchemaVersion(input);
  return ProjectSchema.parse(input);
}
