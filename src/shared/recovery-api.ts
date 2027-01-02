import { z } from 'zod';
import { ProjectDocumentSchema } from './project-api';
import { ProjectSchema } from '../domain/models/project';
import { RecoveryMetadataSchema } from './recovery-metadata';
import { ArsenalNoteSchema } from '../domain/models/arsenalNote';
import { DialogueSchema } from '../domain/models/dialogue';
import { ShotSchema } from '../domain/models/shot';
import { IsoDateTimeSchema } from '../domain/models/common';
import { AnimationPropertySchema, AnimationTargetRefSchema } from '../domain/models/animationCore';

const FileSystemPathSchema = z.string().trim().min(1).max(32_767);
const RevisionSchema = z.number().int().nonnegative();

export const RECOVERY_SCHEMA_VERSION = 1 as const;
export const AUTOSAVE_INTERVAL_MS = 30_000 as const;

export const RecoveryErrorCodeSchema = z.enum([
  'RECOVERY_NOT_FOUND',
  'RECOVERY_INVALID',
  'RECOVERY_SCHEMA_INVALID',
  'RECOVERY_UNSUPPORTED_VERSION',
  'RECOVERY_STALE',
  'RECOVERY_CONTEXT_CHANGED',
  'RECOVERY_PROJECT_MISMATCH',
  'RECOVERY_FORMAL_PROJECT_FAILED',
  'RECOVERY_WRITE_FAILED',
  'RECOVERY_READ_FAILED',
  'RECOVERY_CLEANUP_FAILED',
]);

const ContextTimeMs = z.number().finite().nonnegative();
const ContextLayerTime = { layerId: z.uuid(), timeMs: ContextTimeMs };
const RecoveryTimeSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('property-key'), ...ContextLayerTime, target: AnimationTargetRefSchema, property: AnimationPropertySchema }),
  z.strictObject({ kind: z.literal('opacity-endpoint'), ...ContextLayerTime, eventId: z.uuid(), endpoint: z.enum(['start', 'end']) }),
  z.strictObject({ kind: z.literal('parent-key'), ...ContextLayerTime }),
  z.strictObject({ kind: z.literal('depth-key'), ...ContextLayerTime }),
  z.strictObject({ kind: z.literal('camera-key'), timeMs: ContextTimeMs }),
  z.strictObject({ kind: z.literal('part-attachment'), layerId: z.uuid(), partId: z.uuid(), eventId: z.uuid() }),
  z.strictObject({ kind: z.literal('clip'), clipKind: z.enum(['character-action', 'dialogue', 'dialogue-audio', 'bgm', 'sfx']), clipId: z.uuid(), layerId: z.uuid().optional() }),
]);
// Optional editor return address: not a second Project or an executable task.
export const RecoveryEditingContextSchema = z.strictObject({
  shotId: z.uuid().nullable(),
  scopeKey: z.string().max(65536),
  trialHistory: z.string().max(8 * 1024 * 1024).optional(),
  timeMs: z.number().finite().nonnegative(),
  selectedLayerIds: z.array(z.uuid()).max(1000),
  primaryLayerId: z.uuid().nullable(),
  anchorLayerId: z.uuid().nullable().optional(),
  selectedTimeItems: z.array(RecoveryTimeSelectionSchema).max(1000).optional(),
  timeAnchorId: z.string().max(1000).nullable().optional(),
});
export type RecoveryEditingContext = z.infer<typeof RecoveryEditingContextSchema>;

export const RecoveryEnvelopeHeaderSchema = z
  .object({
    schemaVersion: z.literal(RECOVERY_SCHEMA_VERSION),
    projectId: z.uuid(),
    savedAtMs: z.number().int().nonnegative(),
    baseFormalModifiedAtMs: z.number().int().nonnegative().optional(),
    baseFormalSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    editingContext: RecoveryEditingContextSchema.optional(),
  })
  .strict();

export const RecoveryEnvelopeSchema = RecoveryEnvelopeHeaderSchema
  .extend({ project: ProjectSchema })
  .superRefine((envelope, context) => {
    if (envelope.projectId !== envelope.project.id) {
      context.addIssue({
        code: 'custom',
        path: ['projectId'],
        message: 'Recovery projectId must match project.id.',
      });
    }
  });

export const RecoveryCandidateHeaderSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    recoveryFilePath: FileSystemPathSchema,
    projectId: z.uuid(),
    savedAtMs: z.number().int().nonnegative(),
    staleAgainstFormal: z.boolean().optional(),
    skippedUnreadable: z.int().positive().optional(),
    damagedOpenToken: z.uuid().optional(),
    artifactBytes: z.number().int().nonnegative().optional(),
    protectedVersion: z.boolean().optional(),
    snapshotSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    // Retained candidates are evidence, not permission to overwrite formal work.
    protectedVersions: z.array(z.strictObject({
      recoveryFilePath: FileSystemPathSchema,
      savedAtMs: z.number().int().nonnegative(),
      staleAgainstFormal: z.boolean(),
      snapshotSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })).optional(),
    editingContext: RecoveryEditingContextSchema.optional(),
  })
  .strict();

export const RecoveryCandidateSchema = RecoveryCandidateHeaderSchema.extend({ project: ProjectSchema });

export const AutosaveTrackRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    project: ProjectSchema,
    dirty: z.boolean(),
    revision: RevisionSchema,
    openInstanceId: z.number().int().positive().optional(),
    adoptedRecoveryFilePath: FileSystemPathSchema.optional(),
    adoptedRecoveryToken: z.uuid().optional(),
    editingContext: RecoveryEditingContextSchema.optional(),
  })
  .strict();

export const OpenedTrackRequestSchema = z.strictObject({
  projectRoot: FileSystemPathSchema, projectId: z.uuid(), openToken: z.uuid(),
  openInstanceId: z.int().positive(), cancel: z.literal(true).optional(),
  resume: z.strictObject({ project: ProjectSchema, revision: RevisionSchema, dirty: z.literal(true) }).optional(),
});
export type OpenedTrackRequest = z.infer<typeof OpenedTrackRequestSchema>;
export const TrackRequestSchema = z.union([OpenedTrackRequestSchema, AutosaveTrackRequestSchema,
  z.strictObject({ reconnect: z.literal(true), acceptedToken: z.uuid().optional() })]);
const ReconnectedSessionSchema = z.strictObject({
  projectRoot: FileSystemPathSchema, project: ProjectSchema, saved: ProjectSchema,
  openInstanceId: z.int().positive(), revision: RevisionSchema, savedRevision: RevisionSchema,
  dirty: z.boolean(), updateToken: z.uuid(), history: z.string().max(8 * 1024 * 1024).optional(),
});
export type ReconnectedSession = z.infer<typeof ReconnectedSessionSchema>;
export const AutosaveUpdateRequestSchema = AutosaveTrackRequestSchema;
export const AUTOSAVE_MAX_SHOT_REPLACEMENTS = 32;
export const AutosaveShotUpdateRequestSchema = z.strictObject({
  projectRoot: FileSystemPathSchema,
  projectId: z.uuid(),
  openInstanceId: z.number().int().positive(),
  // Main issues a new token on each accepted staging update, including full
  // updates. The token distinguishes same-revision changes to save baselines.
  baseToken: z.uuid(),
  baseRevision: RevisionSchema,
  revision: RevisionSchema,
  dirty: z.boolean(),
  updatedAt: IsoDateTimeSchema,
  editingContext: RecoveryEditingContextSchema.optional(),
  historyStep: z.strictObject({ automated: z.boolean().optional(), action: z.enum(['edit', 'undo', 'redo']), label: z.string().max(1024) }).optional(),
  metadata: RecoveryMetadataSchema.optional(),
  replacements: z.array(z.union([z.strictObject({
    index: z.number().int().nonnegative(),
    shotId: z.uuid(),
    dialogues: z.array(DialogueSchema),
  }), z.strictObject({
    index: z.number().int().nonnegative(),
    shotId: z.uuid(),
    offsets: z.array(z.number().finite()).min(1).max(4096),
  }), z.strictObject({
    index: z.number().int().nonnegative(),
    shot: ShotSchema,
  })])).max(AUTOSAVE_MAX_SHOT_REPLACEMENTS),
});

export const AutosaveStopRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
  })
  .strict();

export const RecoveryDetectRequestSchema = AutosaveStopRequestSchema;

export const RecoverySelectionRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    recoveryFilePath: FileSystemPathSchema,
  })
  .strict();

export const RecoveryHistoricalNotesRequestSchema = RecoverySelectionRequestSchema.extend({
  projectId: z.uuid(),
  savedAtMs: z.number().int().nonnegative(),
  snapshotSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type RecoveryHistoricalNotesRequest = z.infer<typeof RecoveryHistoricalNotesRequestSchema>;

export const RecoveryProtectedCopyRequestSchema = RecoveryHistoricalNotesRequestSchema.extend({
  parentDirectory: FileSystemPathSchema,
  projectName: z.string().trim().min(1),
  operationId: z.uuid(),
  action: z.enum(['copy', 'inspect']),
});
export type RecoveryProtectedCopyRequest = z.infer<typeof RecoveryProtectedCopyRequestSchema>;

export const RecoveryErrorSchema = z
  .object({
    code: RecoveryErrorCodeSchema,
    message: z.string().trim().min(1),
    projectRoot: FileSystemPathSchema,
    details: z.string().trim().min(1).optional(),
  })
  .strict();

export const RecoveryHistoricalNotesResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), notes: z.array(ArsenalNoteSchema) }),
  z.strictObject({ ok: z.literal(false), error: RecoveryErrorSchema }),
]);

export const RecoveryProtectedCopyResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: ProjectDocumentSchema }),
  z.strictObject({ ok: z.literal(false), error: RecoveryErrorSchema, outcomeUnknown: z.literal(true).optional() }),
]);

export const TrackResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), reconnected: ReconnectedSessionSchema.optional(), opened: z.strictObject({
    openInstanceId: z.int().positive(), updateToken: z.uuid(), candidate: RecoveryCandidateSchema.nullable(),
    unreadableOnly: z.int().positive().optional(),
  }).optional() }),
  z.strictObject({ ok: z.literal(false), error: RecoveryErrorSchema }),
]);
export type TrackResponse = z.infer<typeof TrackResponseSchema>;

export const RecoveryAcknowledgeResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), error: RecoveryErrorSchema }).strict(),
]);

export const AutosaveUpdateResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), updateToken: z.uuid().optional() }),
  z.strictObject({ ok: z.literal(false), error: RecoveryErrorSchema }),
]);

export const RecoveryDetectResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      candidate: RecoveryCandidateSchema.nullable(),
      unreadableOnly: z.int().positive().optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: RecoveryErrorSchema }).strict(),
]);

export const RecoveryRestoreResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      candidate: RecoveryCandidateSchema,
      adoptionToken: z.uuid().optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: RecoveryErrorSchema }).strict(),
]);

export const RecoveryIgnoreResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      retained: z.literal(true),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: RecoveryErrorSchema }).strict(),
]);

export const RecoveryDiscardResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      discarded: z.literal(true),
      removedArtifactBytes: z.number().int().nonnegative().optional(),
      storageStatus: z.enum(['shared-at-removal', 'unknown']).optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: RecoveryErrorSchema }).strict(),
]);

export const AutosaveErrorEventSchema = RecoveryErrorSchema;

export type RecoveryErrorCode = z.infer<typeof RecoveryErrorCodeSchema>;
export type RecoveryCandidate = z.infer<typeof RecoveryCandidateSchema>;
export type AutosaveTrackRequest = z.infer<
  typeof AutosaveTrackRequestSchema
>;
export type AutosaveUpdateRequest = z.infer<
  typeof AutosaveUpdateRequestSchema
>;
export type AutosaveShotUpdateRequest = z.infer<typeof AutosaveShotUpdateRequestSchema>;
export type AutosaveUpdateResponse = z.infer<typeof AutosaveUpdateResponseSchema>;
export type RecoveryError = z.infer<typeof RecoveryErrorSchema>;
export type RecoveryAcknowledgeResponse = z.infer<
  typeof RecoveryAcknowledgeResponseSchema
>;
export type RecoveryDetectResponse = z.infer<
  typeof RecoveryDetectResponseSchema
>;
export type RecoveryRestoreResponse = z.infer<
  typeof RecoveryRestoreResponseSchema
>;
export type RecoveryIgnoreResponse = z.infer<
  typeof RecoveryIgnoreResponseSchema
>;
export type RecoveryDiscardResponse = z.infer<
  typeof RecoveryDiscardResponseSchema
>;
