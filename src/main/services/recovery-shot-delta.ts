import { RecoveryMetadataSchema, recoveryMetadataChanges } from '../../shared/recovery-metadata';
import { z } from 'zod';
import { PROJECT_SCHEMA_VERSION, migrateProject, type Project } from '../../domain';
import { IsoDateTimeSchema } from '../../domain/models/common';
import { isSingleShotAppend } from '../../domain/models/project';
import { AUTOSAVE_MAX_SHOT_REPLACEMENTS, RecoveryEnvelopeHeaderSchema } from '../../shared/recovery-api';

export const RECOVERY_SHOT_DELTA_VERSION = 2;
export const MAX_RECOVERY_DELTA_BYTES = 2 * 1024 * 1024;

// Keep raw checkpoint shapes until after reconstruction so their original
// schema can migrate together instead of migrating a half-applied Shot.
const RawCheckpointShotSchema = z.looseObject({ id: z.uuid() });
export const RecoveryDeltaCheckpointSchema = RecoveryEnvelopeHeaderSchema.extend({
  project: z.looseObject({
    schemaVersion: z.number().int().positive(),
    id: z.uuid(),
    shots: z.array(RawCheckpointShotSchema),
  }),
});

export const RECOVERY_METADATA_DELTA_VERSION = 3;
const ShotDelta = RecoveryEnvelopeHeaderSchema.omit({ schemaVersion: true }).extend({
  schemaVersion: z.literal(RECOVERY_SHOT_DELTA_VERSION),
  projectSchemaVersion: z.number().int().positive(),
  checkpointSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  checkpointNonce: z.uuid().optional(),
  updatedAt: IsoDateTimeSchema,
  replacements: z.array(z.strictObject({ index: z.number().int().nonnegative(), shot: RawCheckpointShotSchema }))
    .max(AUTOSAVE_MAX_SHOT_REPLACEMENTS),
});

// Older readers must not silently accept a partial draft without its metadata.
export const RecoveryShotDeltaSchema = z.discriminatedUnion('schemaVersion', [
  ShotDelta, ShotDelta.extend({ schemaVersion: z.literal(RECOVERY_METADATA_DELTA_VERSION), metadata: RecoveryMetadataSchema }),
]);

export type RecoveryShotDelta = z.infer<typeof RecoveryShotDeltaSchema>;
export type RecoveryHeader = z.infer<typeof RecoveryEnvelopeHeaderSchema>;

/** The last session-owned candidate and exact immutable v1 foundation. Never serialized to IPC. */
export interface RecoveryCheckpoint {
  readonly candidateName: string;
  readonly kind: 'full' | 'linked';
  readonly sha256: string;
  readonly nonce?: string;
  readonly byteLength: number;
  readonly project: Project;
  /** Exact latest candidate, distinct from a linked delta foundation. */
  readonly candidateProject?: Project;
}

/** A complete cumulative delta against one checkpoint, never a chain of edit commands. */
export function encodeRecoveryShotDelta(
  header: RecoveryHeader,
  checkpoint: RecoveryCheckpoint,
  next: Project,
  checkpointNonce: string,
): string | null {
  const before = checkpoint.project;
  if (before.id !== next.id || (before.shots.length !== next.shots.length &&
      !isSingleShotAppend(before.shots, next.shots))) return null;
  const metadata = recoveryMetadataChanges(before, next);
  if (metadata === null) return null;

  const replacements: RecoveryShotDelta['replacements'] = [];
  for (let index = 0; index < next.shots.length; index++) {
    const shot = next.shots[index]!;
    const old = before.shots[index];
    if (old && old.id !== shot.id) return null;
    if (shot !== old) {
      if (replacements.length >= AUTOSAVE_MAX_SHOT_REPLACEMENTS) return null;
      replacements.push({ index, shot });
    }
  }

  const delta = {
    ...header,
    ...(metadata ? { schemaVersion: RECOVERY_METADATA_DELTA_VERSION, metadata } as const :
      { schemaVersion: RECOVERY_SHOT_DELTA_VERSION } as const),
    projectSchemaVersion: PROJECT_SCHEMA_VERSION,
    checkpointSha256: checkpoint.sha256,
    checkpointNonce,
    updatedAt: next.updatedAt,
    replacements,
  } satisfies RecoveryShotDelta;
  const json = `${JSON.stringify(delta)}\n`;
  // A full checkpoint is cheaper when this change touches most of the file.
  return Buffer.byteLength(json) <= Math.min(MAX_RECOVERY_DELTA_BYTES, checkpoint.byteLength / 2) ? json : null;
}

export function materializeRecoveryShotDelta(
  checkpoint: z.infer<typeof RecoveryDeltaCheckpointSchema>, delta: RecoveryShotDelta,
): Project {
  if (checkpoint.projectId !== delta.projectId || checkpoint.project.id !== delta.projectId ||
      checkpoint.project.schemaVersion !== delta.projectSchemaVersion) {
    throw new Error('Recovery checkpoint Project identity or schema does not match.');
  }
  const shots = [...checkpoint.project.shots];
  const seen = new Set<number>();
  for (const { index, shot } of delta.replacements) {
    if (index === shots.length && delta.replacements.length === 1) {
      shots.push(shot);
      continue;
    }
    if (seen.has(index) || shots[index]?.id !== shot.id) {
      throw new Error('Recovery Shot replacement does not match its checkpoint.');
    }
    seen.add(index);
    shots[index] = shot;
  }
  return migrateProject({ ...checkpoint.project,
    ...(delta.schemaVersion === RECOVERY_METADATA_DELTA_VERSION && delta.metadata), shots, updatedAt: delta.updatedAt });
}
