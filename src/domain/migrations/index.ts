import { z } from 'zod';
import { PROJECT_SCHEMA_VERSION, READABLE_PROJECT_SCHEMA_VERSIONS } from '../constants';
import { ProjectSchema, type Project } from '../models/project';
import { upgradeV48ShotMotion } from './shot-motion-v48';

const ReadableSchemaVersion = z.literal(READABLE_PROJECT_SCHEMA_VERSIONS);
const ProjectEnvelope = z.looseObject({ schemaVersion: z.unknown() });

export type DetectedSchemaVersion = typeof READABLE_PROJECT_SCHEMA_VERSIONS[number];

export class UnsupportedSchemaVersionError extends Error {
  constructor(readonly receivedVersion: unknown) {
    super(
      `Unsupported project schemaVersion: ${String(receivedVersion)}. Supported versions are ${READABLE_PROJECT_SCHEMA_VERSIONS.join(', ')}.`,
    );
    this.name = 'UnsupportedSchemaVersionError';
  }
}

export function detectSchemaVersion(input: unknown): DetectedSchemaVersion {
  const envelope = ProjectEnvelope.safeParse(input);
  const version = envelope.success ? envelope.data.schemaVersion : undefined;
  const parsed = ReadableSchemaVersion.safeParse(version);
  if (!parsed.success) throw new UnsupportedSchemaVersionError(version);
  return parsed.data;
}

/** Normalize legacy motion, then validate the current Project model without rewriting files on read. */
export function migrateProject(input: unknown): Project {
  const version = detectSchemaVersion(input);
  if (version === 48 || version === 49) return ProjectSchema.parse(upgradeV48ShotMotion(input));
  // V64 adds optional Shot approval receipts. V63 keeps local Shot takes as optional deltas.
  // V53–V62 add optional Part overrides, attachment keys, appearance edits,
  // Bone poses whole-image framing, Layer appearance parked performance, and persistent script authorship. Older data needs no synthesized records.
  return ProjectSchema.parse(version !== PROJECT_SCHEMA_VERSION
    ? { ...ProjectEnvelope.parse(input), schemaVersion: PROJECT_SCHEMA_VERSION }
    : input);
}
