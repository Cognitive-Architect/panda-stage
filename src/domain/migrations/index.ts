import { z } from 'zod';
import { PROJECT_SCHEMA_VERSION } from '../constants';
import { ProjectSchema, type Project } from '../models/project';
import { upgradeV48ShotMotion } from './shot-motion-v48';

export type DetectedSchemaVersion = 48 | 49 | typeof PROJECT_SCHEMA_VERSION;

export class UnsupportedSchemaVersionError extends Error {
  constructor(readonly receivedVersion: unknown) {
    super(
      `Unsupported project schemaVersion: ${String(receivedVersion)}. Supported versions are 48, 49, and ${PROJECT_SCHEMA_VERSION}.`,
    );
    this.name = 'UnsupportedSchemaVersionError';
  }
}

export function detectSchemaVersion(input: unknown): DetectedSchemaVersion {
  const envelope = z.looseObject({ schemaVersion: z.unknown() }).safeParse(input);
  const version = envelope.success ? envelope.data.schemaVersion : undefined;
  if (version !== 48 && version !== 49 && version !== PROJECT_SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError(version);
  }
  return version;
}

/** Upgrade V48/V49 projects on read to the single shotMotion V52 model and validate the result. */
export function migrateProject(input: unknown): Project {
  const version = detectSchemaVersion(input);
  return ProjectSchema.parse(
    version === 48 || version === 49 ? upgradeV48ShotMotion(input) : input,
  );
}
