import { SeriesSingleEpisodeOptionsSchema, SeriesTemplateOptionsSchema, SeriesTemplateStateSchema } from '../domain/models/seriesTemplate';
import { z } from 'zod';
import { READABLE_PROJECT_SCHEMA_VERSIONS } from '../domain/constants';
import { ProjectSchema } from '../domain/models/project';

const FileSystemPathSchema = z.string().trim().min(1).max(32_767);

// A local inspected package reports bounded counts only, never note text or
// authority from an independent shelf/series store.
export const PortableCreativeKnowledgeSchema = z.strictObject({
  notes: z.strictObject({
    sealed: z.int().nonnegative(), exactRetained: z.int().nonnegative(), changedLocally: z.int().nonnegative(),
    missingLocally: z.int().nonnegative(), localOnly: z.int().nonnegative(), current: z.int().nonnegative(),
    review: z.int().nonnegative(), unavailableLocation: z.int().nonnegative(),
  }),
  noteProof: z.literal('authored-inputs-only'),
  shelf: z.literal('separate-package-required'),
  crossWorkExperience: z.literal('separate-local-grant-required'),
  secondPhysicalMachine: z.literal('not-verified'),
});
export type PortableCreativeKnowledge = z.infer<typeof PortableCreativeKnowledgeSchema>;

export const ProjectErrorCodeSchema = z.enum([
  'INVALID_PROJECT_ROOT',
  'PROJECT_ALREADY_EXISTS',
  'PROJECT_NOT_FOUND',
  'PROJECT_FILE_NOT_FOUND',
  'INVALID_JSON',
  'UNSUPPORTED_VERSION',
  'INVALID_PROJECT',
  'PROJECT_ID_MISMATCH',
  'PROJECT_SAVE_STALE_REVISION',
  'PROJECT_NOT_WRITABLE',
  'CREATE_FAILED',
  'INVALID_TEMPLATE',
  'OPEN_FAILED',
  'SAVE_FAILED',
]);

export const ProjectChooseDirectoryRequestSchema = z.object({}).strict();

export const ProjectChooseDirectoryResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.literal('selected'),
      projectRoot: FileSystemPathSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      status: z.literal('cancelled'),
    })
    .strict(),
]);

export const ProjectOpenFolderRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
  })
  .strict();

export const ProjectOpenFolderResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.string().trim().min(1),
    })
    .strict(),
]);

export const ProjectSwitchGuardRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    project: ProjectSchema,
    dirty: z.literal(true),
    choice: z.enum(['save', 'discard']).optional(),
    revision: z.number().int().nonnegative(),
  })
  .strict();

export const ProjectSwitchGuardOutcomeSchema = z.enum([
  'saved',
  'saved-cancelled',
  'discarded',
  'cancelled',
  'save-failed',
  'discard-failed',
]);

export const ProjectSwitchGuardResponseSchema = z
  .object({
    outcome: ProjectSwitchGuardOutcomeSchema,
  })
  .strict();

export const ProjectCreateMetadataSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
  })
  .strict();

export const ProjectCreateRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    metadata: ProjectCreateMetadataSchema,
  })
  .strict();

/**
 * Directory suffix that identifies a Panda Stage project root.
 *
 * Only the Main Process is allowed to append it: the Renderer submits the bare
 * project name and never assembles the final project root itself.
 */
export const PROJECT_ROOT_EXTENSION = '.pandastage';
export const PROJECT_TEMPLATE_EXTENSION = '.pandastage-template';

/** Maximum length of the bare (extension-less) project directory name. */
export const PROJECT_NAME_MAX_LENGTH = 120;

/**
 * Reasons a bare project name cannot be turned into a project directory name.
 *
 * The codes are shared so the Renderer can render localized guidance and the
 * Main Process can reject the very same inputs without duplicating the rules.
 */
export const ProjectNameIssueCodeSchema = z.enum([
  'EMPTY',
  'TOO_LONG',
  'PATH_SEPARATOR',
  'RELATIVE_SEGMENT',
  'INVALID_CHARACTER',
  'RESERVED_DEVICE_NAME',
  'TRAILING_DOT_OR_SPACE',
  'REDUNDANT_EXTENSION',
]);

export type ProjectNameIssueCode = z.infer<typeof ProjectNameIssueCodeSchema>;

const PROJECT_NAME_PATH_SEPARATOR = /[\\/]/u;
// Windows forbids these characters in a path component; control characters and
// the colon are included because they can create alternate data streams.
// eslint-disable-next-line no-control-regex
const PROJECT_NAME_INVALID_CHARACTER = /[<>:"|?*\u0000-\u001f]/u;
const PROJECT_NAME_RESERVED_DEVICE =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

/**
 * Validates a bare project name against the Windows directory-name contract.
 *
 * @param rawProjectName - Untrimmed project name exactly as the user typed it.
 * @returns The first violated rule, or `null` when the name is safe to use as a
 *   single directory component.
 */
export function projectNameIssue(
  rawProjectName: string,
): ProjectNameIssueCode | null {
  const projectName = rawProjectName.trim();
  if (!projectName) return 'EMPTY';
  if (projectName.length > PROJECT_NAME_MAX_LENGTH) return 'TOO_LONG';
  if (PROJECT_NAME_PATH_SEPARATOR.test(projectName)) return 'PATH_SEPARATOR';
  if (projectName === '.' || projectName === '..') return 'RELATIVE_SEGMENT';
  if (PROJECT_NAME_INVALID_CHARACTER.test(projectName)) {
    return 'INVALID_CHARACTER';
  }
  if (PROJECT_NAME_RESERVED_DEVICE.test(projectName)) {
    return 'RESERVED_DEVICE_NAME';
  }
  if (/[. ]$/u.test(projectName)) return 'TRAILING_DOT_OR_SPACE';
  if (projectName.toLowerCase().endsWith(PROJECT_ROOT_EXTENSION)) {
    return 'REDUNDANT_EXTENSION';
  }
  return null;
}

export const ProjectNameSchema = z
  .string()
  .trim()
  .refine((value) => projectNameIssue(value) === null, {
    message: 'Project name is not a valid Windows directory component.',
  });

/**
 * Secure creation request: the Renderer submits only the parent directory, the
 * bare project name, and the project metadata. The Main Process performs the
 * path join, the duplicate check, and the disk write.
 */
export const ProjectCreateAtRequestSchema = z
  .object({
    parentDirectory: FileSystemPathSchema,
    projectName: ProjectNameSchema,
    metadata: ProjectCreateMetadataSchema,
    templateRoot: FileSystemPathSchema.optional(),
    seriesEpisode: SeriesSingleEpisodeOptionsSchema.optional(),
  })
  .strict();

export const ProjectOpenRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
  })
  .strict();

export const ProjectSaveRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    project: ProjectSchema,
    revision: z.number().int().nonnegative(),
  })
  .strict();

/** Select only an already acknowledged Main snapshot; no Project payload or patch. */
export const ProjectTrackedSaveRequestSchema = z.strictObject({
  projectRoot: FileSystemPathSchema,
  projectId: z.uuid(),
  openInstanceId: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  updateToken: z.uuid(),
  receiptOnly: z.literal(true).optional(),
});

export const ProjectSaveInvokeRequestSchema = z.union([ProjectSaveRequestSchema, ProjectTrackedSaveRequestSchema]);

export const ProjectSaveTemplateRequestSchema = ProjectSaveRequestSchema.extend({
  parentDirectory: FileSystemPathSchema,
  templateName: ProjectNameSchema,
  series: SeriesTemplateOptionsSchema.optional(),
});

export const ProjectSaveCopyRequestSchema = ProjectSaveRequestSchema.extend({
  protectMedia: z.literal(true).optional(),
  upgradeSourceVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  upgradeOperationId: z.uuid().optional(),
  parentDirectory: FileSystemPathSchema,
  projectName: ProjectNameSchema,
  openInstanceId: z.number().int().positive(),
});

export const ProjectInspectTemplateRequestSchema = z
  .object({
    templateRoot: FileSystemPathSchema,
  })
  .strict();

export const ProjectTemplateSummarySchema = z
  .object({
    templateRoot: FileSystemPathSchema,
    name: z.string().trim().min(1).max(200),
    shotCount: z.number().int().nonnegative(),
    assetCount: z.number().int().nonnegative(),
    characterCount: z.number().int().nonnegative(),
    series: SeriesTemplateStateSchema.optional(),
    seriesChoices: z.array(z.strictObject({ slotId: z.uuid(), values: z.array(z.strictObject({ id: z.string(), name: z.string() })) })).optional(),
  })
  .strict();

export type ProjectTemplateSummary = z.infer<typeof ProjectTemplateSummarySchema>;

export const SavedPerformanceIssueSchema = z.strictObject({
  shotId: z.uuid(), pending: z.int().nonnegative(), omitted: z.int().nonnegative(),
  directoryUnavailable: z.literal(true).optional(),
});
export type SavedPerformanceIssue = z.infer<typeof SavedPerformanceIssueSchema>;

export const ProjectDocumentSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    projectFilePath: FileSystemPathSchema,
    project: ProjectSchema,
    migrated: z.boolean(),
    upgradeRecentFailed: z.literal(true).optional(),
    upgradeDestination: FileSystemPathSchema.optional(),
    upgradeSourceVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    sourceVersion: z.literal(READABLE_PROJECT_SCHEMA_VERSIONS),
    openToken: z.uuid().optional(),
    savedPerformanceIssues: z.array(SavedPerformanceIssueSchema).optional(),
  })
  .strict();

export const ProjectOperationErrorSchema = z
  .object({
    code: ProjectErrorCodeSchema,
    message: z.string().trim().min(1),
    projectRoot: FileSystemPathSchema,
    currentProject: ProjectSchema.optional(),
    currentRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

export const ProjectInspectTemplateResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: ProjectTemplateSummarySchema }).strict(),
  z.object({ ok: z.literal(false), error: ProjectOperationErrorSchema }).strict(),
]);

export const ProjectOperationResponseSchema = z.discriminatedUnion('ok', [  z
    .object({
      ok: z.literal(true),
      value: ProjectDocumentSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: ProjectOperationErrorSchema,
    })
    .strict(),
]);

export const ProjectSaveReceiptSchema = ProjectDocumentSchema.omit({
  project: true,
})
  .extend({
    fileVersion: z.string().trim().min(1).optional(),
  })
  .strict();

export const ProjectSaveReceiptProofSchema = ProjectTrackedSaveRequestSchema.extend({
  nextUpdateToken: z.uuid().optional(),
}).strict();

// A tracked write already has the exact immutable payload on both sides.
// Older callers and ordinary saves still exchange a complete document.
export const ProjectSaveInvokeResponseSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    receipt: ProjectSaveReceiptSchema,
    proof: ProjectSaveReceiptProofSchema,
  }),
  ProjectOperationResponseSchema,
]);
export type ProjectSaveInvokeResponse = z.infer<typeof ProjectSaveInvokeResponseSchema>;

export type ProjectErrorCode = z.infer<typeof ProjectErrorCodeSchema>;
export type ProjectSwitchGuardRequest = z.infer<
  typeof ProjectSwitchGuardRequestSchema
>;
export type ProjectSwitchGuardOutcome = z.infer<
  typeof ProjectSwitchGuardOutcomeSchema
>;
export type ProjectSwitchGuardResponse = z.infer<
  typeof ProjectSwitchGuardResponseSchema
>;
export type ProjectCreateMetadata = z.infer<
  typeof ProjectCreateMetadataSchema
>;
export type ProjectSaveRequest = z.infer<typeof ProjectSaveRequestSchema>;
export type ProjectTrackedSaveRequest = z.infer<typeof ProjectTrackedSaveRequestSchema>;
export type ProjectSaveTemplateRequest = z.infer<typeof ProjectSaveTemplateRequestSchema>;
export type ProjectDocument = z.infer<typeof ProjectDocumentSchema>;
export type ProjectOperationResponse = z.infer<
  typeof ProjectOperationResponseSchema
>;
