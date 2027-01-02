import { sameSerializedValue } from '../../shared/json-value-equality';
import { StoryboardExceptionSchema } from './shotStoryboard';
import { shareValidatedShot } from '../validated-shot-sharing';
import { GraphicWorkshopReceiptSchema, WorkshopBatchSchema } from './graphicWorkshop';
import { FollowMethodLibrarySchema } from './rehearsalFollowMethod';
import { SupplementArtworkSchema, SupplementPlacementSchema } from './supplement';
import { PartSourceEvidenceSchema } from './partSourceEvidence';
import { SeriesTemplateStateSchema } from './seriesTemplate';
import { ShotSplitReceiptSchema } from './shotStructure';
import { EditorialSequenceSchema } from './editorialSequence';
import { DirectorSavedPreferencesSchema, DirectorStyleSchema } from './directorStyle';
import { z } from 'zod';
import { NativeResourceLibraryInstallationSchema } from './importProvenance';
import { CompositionDefinitionSchema } from './composition';
import { ShotTakeSetSchema } from './shotTake';
import { ExportPreferencesSchema } from './exportPreferences';
import {
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
} from '../constants';
import {
  isFlaGraphicDefinition,
  ProjectAnimationDefinitionSchema,
} from './animation';
import { validateProjectReferences } from '../validators/projectReferences';
import { AssetSchema } from './asset';
import { CharacterSchema, VoiceProfileSchema } from './character';
import { IdSchema, IsoDateTimeSchema, NameSchema } from './common';
import { ShotFinalSchema } from './shotFinal';
import { ArsenalNoteSchema } from './arsenalNote';
import { parseShotEdit, ShotSchema } from './shot';
import { SubtitleStyleSchema } from './subtitle';
import { ShotTemplateSchema } from './shotTemplate';
import { UserMotionPresetSchema } from './userMotionPreset';
import { ReusableAnimationSegmentSchema } from './reusableAnimationSegment';
import { ActionRecipeSchema } from './actionRecipe';
import { GenesisScriptSourceSchema } from './genesisScriptSource';
import { ProjectDefaultsSchema, ProjectRuleSchema } from './projectRules';
import { SharedSceneDefinitionSchema } from './sharedScene';
import { UniversalMotionAssetSchema } from './universalMotion';

const uniqueIds = (entries: readonly { id: string }[]): boolean =>
  new Set(entries.map(({ id }) => id)).size === entries.length;

const ProjectDataSchema = z
  .object({
    schemaVersion: z.literal(PROJECT_SCHEMA_VERSION),
    id: IdSchema,
    name: NameSchema,
    width: z.literal(PROJECT_WIDTH),
    height: z.literal(PROJECT_HEIGHT),
    fps: z.literal(PROJECT_FPS),
    assets: z.array(AssetSchema),
    /** Internal notes deliberately omitted by native resource packs and cross-project imports. */
    partSourceEvidence: z.array(PartSourceEvidenceSchema).max(4096).optional(),
    supplementArtwork: z.array(SupplementArtworkSchema).refine(uniqueIds).optional(),
    supplementPlacements: z.array(SupplementPlacementSchema).refine(uniqueIds).optional(),
    animations: z.array(ProjectAnimationDefinitionSchema),
    characters: z.array(CharacterSchema),
    voiceProfiles: z.array(VoiceProfileSchema),
    subtitleStyles: z.array(SubtitleStyleSchema).min(1),
    shots: z.array(ShotSchema),
    editorialSequences: z.array(EditorialSequenceSchema).max(64).optional(),
    activeEditorialSequenceId: z.uuid().optional(),
    shotSplitReceipts: z.array(ShotSplitReceiptSchema).max(24).optional(),
    seriesTemplate: SeriesTemplateStateSchema.optional(),
    // Immutable publication proof for an explicit recovery copy. It binds only
    // this independently saved Project; it is not permission to restore/write.
    historicalRecoveryCopyReceipt: z.strictObject({
      requestSha256: z.string().regex(/^[0-9a-f]{64}$/),
      projectSha256: z.string().regex(/^[0-9a-f]{64}$/),
    }).optional(),
    arsenalNotes: z.array(ArsenalNoteSchema).refine(uniqueIds, 'Production note IDs must be unique.').optional(),
    graphicWorkshops: z.array(GraphicWorkshopReceiptSchema).optional(),
    graphicWorkshopBatches: z.array(WorkshopBatchSchema).refine(uniqueIds).optional(),
    storyboardExceptions: z.array(StoryboardExceptionSchema).max(128).refine(uniqueIds).optional(),
    shotFinals: z.array(ShotFinalSchema).refine(items => new Set(items.map(s => s.shotId)).size === items.length,
      'Each Shot has at most one approval.').optional(),
    shotTakes: z.array(ShotTakeSetSchema).refine(sets => new Set(sets.map(s => s.shotId)).size === sets.length,
      'Each Shot has at most one take set.').optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    userMotionPresets: z.array(UserMotionPresetSchema).refine(
      uniqueIds,
      'User motion preset IDs must be unique.',
    ).optional(),
    animationSegments: z.array(ReusableAnimationSegmentSchema).refine(
      uniqueIds,
      'Reusable animation segment IDs must be unique.',
    ).optional(),
    actionRecipes: z.array(ActionRecipeSchema).refine(
      uniqueIds,
      'Action recipe IDs must be unique.',
    ).optional(),
    directorPreferences: DirectorSavedPreferencesSchema.optional(),
    rehearsalFollowMethods: FollowMethodLibrarySchema.optional(),
    directorStyles: z.array(DirectorStyleSchema).max(24).refine(uniqueIds, 'Director style IDs must be unique.').optional(),
    genesisScriptSources: z.array(GenesisScriptSourceSchema).refine(uniqueIds, 'Script source IDs must be unique.').optional(),
    exportPreferences: ExportPreferencesSchema.optional(),
    shotTemplates: z.array(ShotTemplateSchema).refine(
      uniqueIds,
      'Shot template IDs must be unique.',
    ).optional(),
    projectDefaults: ProjectDefaultsSchema.optional(),
    projectRules: z.array(ProjectRuleSchema).refine(
      uniqueIds,
      'Project rule IDs must be unique.',
    ).optional(),
    libraryInstallations: z.array(NativeResourceLibraryInstallationSchema).refine(uniqueIds,
      'Library installation IDs must be unique.').optional(),
    compositions: z.array(CompositionDefinitionSchema).refine(uniqueIds,
      'Composition definition IDs must be unique.').optional(),
    sharedScenes: z.array(SharedSceneDefinitionSchema).refine(
      uniqueIds,
      'Shared scene IDs must be unique.',
    ).optional(),
    universalMotions: z.array(UniversalMotionAssetSchema).refine(
      uniqueIds,
      'Universal motion IDs must be unique.',
    ).optional(),
  })
  .strict();

function shotAndTemplateLayers<T>(project: {
  shots: readonly { layers: readonly T[] }[];
  shotTemplates?: readonly { snapshot: { layers: readonly T[] } }[];
}): Array<{ layers: readonly T[]; path: (string | number)[] }> {
  return [
    ...project.shots.map(({ layers }, index) => ({ layers, path: ['shots', index] })),
    ...(project.shotTemplates ?? []).map(({ snapshot: { layers } }, index) => ({
      layers,
      path: ['shotTemplates', index, 'snapshot'],
    })),
  ];
}

function validateMotionBasisReferences(
  project: Pick<ProjectData, 'animations' | 'characters' | 'shots' | 'shotTemplates'>,
  context: z.RefinementCtx,
): void {
  let characters: Map<string, ProjectData['characters'][number]> | undefined;
  let animations: Map<string, ProjectData['animations'][number]> | undefined;
  shotAndTemplateLayers(project).forEach(({ layers, path }) => {
    layers.forEach(({ shotMotion, source }, index) => {
      if (shotMotion?.adaptiveBasis && source.kind === 'character' &&
          (characters ??= new Map(project.characters.map(row => [row.id, row]))).get(source.characterId)?.mode !== 'adaptive-parts') {
        context.addIssue({
          code: 'custom', path: [...path, 'layers', index, 'shotMotion', 'adaptiveBasis'],
          message: 'Frozen Part motion requires an Adaptive Parts Character.',
        });
      }
      const graphic = shotMotion?.graphicBasis;
      if (!graphic) return;
      const definition = (animations ??= new Map(project.animations.map(row => [row.id, row]))).get(graphic.animationId);
      if (!definition || !isFlaGraphicDefinition(definition)) {
        context.addIssue({
          code: 'custom', path: [...path, 'layers', index, 'shotMotion', 'graphicBasis'],
          message: 'Graphic motion basis requires an FLA Graphic Definition.',
        });
      }
    });
  });
}

function validFinalShots(project: ProjectData): boolean {
  if (!project.shotFinals?.length) return true;
  const ids = new Set(project.shots.map(shot => shot.id));
  return project.shotFinals.every(item => ids.has(item.shotId));
}

/** The single formal project schema; unsupported versions are rejected by `migrateProject`. */
export const ProjectSchema = ProjectDataSchema.superRefine(validateProjectReferences)
  .superRefine(validateMotionBasisReferences)
  .refine(validFinalShots,
    '请先解除镜头定稿再移除镜头。');

export type ProjectData = z.infer<typeof ProjectDataSchema>;
export type Project = z.infer<typeof ProjectSchema>;


// The edit seam reuses exactly the same Shot shape, transforms and reference
// checks as a full open. It is not a wire or persistence validation contract.
const ProjectShotEditReferences = z.custom<Project>().superRefine((project, context) => {
  validateProjectReferences(project, context, 'changed-shots');
  validateMotionBasisReferences(project, context);
});

const projectFields = Object.keys(ProjectDataSchema.shape) as (keyof Project)[];

/** A fresh standalone image cannot change an existing reference. Rebuild from
 * the validated base, accepting only new image data and the save timestamp. */
export function tryParseImageAppend(previous: Project, value: unknown): Project | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const proposed = value as Project;
  if (!Array.isArray(proposed.assets) || proposed.assets.length !== previous.assets.length + 1 ||
      Object.keys(proposed).some(key => !Object.hasOwn(ProjectDataSchema.shape, key)) ||
      projectFields.some(key => key !== 'assets' && key !== 'updatedAt' &&
        !sameSerializedValue(previous[key], proposed[key])) ||
      !previous.assets.every((asset, i) => sameSerializedValue(asset, proposed.assets[i]))) return null;
  const tail = AssetSchema.safeParse(proposed.assets.at(-1));
  const time = ProjectDataSchema.shape.updatedAt.safeParse(proposed.updatedAt);
  if (!tail.success || !time.success) return null;
  const image = tail.data;
  if (image.kind !== 'image' || image.mimeType !== 'image/png' || !image.sha256 ||
      image.derivedSource || image.flaGraphicFrame || image.flaSnapshot || image.videoExtract ||
      previous.assets.some(asset => asset.id === image.id || asset.relativePath === image.relativePath)) return null;
  return { ...previous, assets: [...previous.assets, image], updatedAt: time.data };
}

/** A tail edit preserves the exact immutable prefix of its acknowledged base. */
export function isSingleShotAppend(before: Project['shots'], after: Project['shots']): boolean {
  if (after.length !== before.length + 1) return false;
  const tail = after[before.length];
  return !!tail && !tail.projectedCompositionId &&
    before.every((shot, index) => shot === after[index] && shot.id !== tail.id);
}

/**
 * Parse in-place edits or a single append on a trusted immutable snapshot.
 * Catalog edits, reordering, deletion, invalid or unfamiliar input
 * return null; the caller then uses the full schema with its original errors.
 */
export function tryParseProjectShotEdit(previous: Project, proposed: Project): Project | null {
  if (!proposed || Object.getPrototypeOf(proposed) !== Object.prototype ||
      !Array.isArray(proposed.shots) ||
      Object.keys(proposed).some(key => !Object.hasOwn(ProjectDataSchema.shape, key)) ||
      projectFields.some(key => key !== 'shots' && key !== 'updatedAt' &&
        (proposed[key] !== previous[key] || Object.hasOwn(proposed, key) !== Object.hasOwn(previous, key)))) {
    return null;
  }
  if (previous.shots.length !== proposed.shots.length) {
    if (!isSingleShotAppend(previous.shots, proposed.shots)) return null;
    const tail = ShotSchema.safeParse(proposed.shots[previous.shots.length]);
    const updatedAt = ProjectDataSchema.shape.updatedAt.safeParse(proposed.updatedAt);
    if (!tail.success || !updatedAt.success) return null;
    const next = { ...previous, shots: [...previous.shots, tail.data], updatedAt: updatedAt.data };
    return ProjectEditReferences.safeParse(next).success ? next : null;
  }
  const dirty: Array<{ index: number; shot: Project['shots'][number] }> = [];
  for (let index = 0; index < previous.shots.length; index++) {
    const before = previous.shots[index]!;
    const after = proposed.shots[index];
    if (before === after) continue;
    if (!after || before.id !== after.id || before.projectedCompositionId !== after.projectedCompositionId) return null;
    dirty.push({ index, shot: after });
  }

  const updatedAt = ProjectDataSchema.shape.updatedAt.safeParse(proposed.updatedAt);
  if (!updatedAt.success) return null;
  if (!dirty.length && updatedAt.data === previous.updatedAt) return previous;
  const shots = dirty.length ? [...previous.shots] : previous.shots;
  const changed: Project['shots'] = [];
  for (const { index, shot } of dirty) {
    const before = previous.shots[index]!;
    const parsed = parseShotEdit(before, shot);
    if (!parsed) return null;
    changed.push(parsed);
    shots[index] = shareValidatedShot(before, shot, parsed);
  }
  if (!ProjectShotEditReferences.safeParse({
    ...previous, shots: changed, shotTemplates: undefined,
  }).success) return null;
  return { ...previous, shots, updatedAt: updatedAt.data };
}

// Catalog changes can invalidate references in ANY shot. Run the same cross-object
// rules over the complete tree after parsing the changed fields, without rebuilding
// unrelated shots, assets or compositions.
const ProjectEditReferences = z.custom<Project>().superRefine(validateProjectReferences)
  .superRefine(validateMotionBasisReferences).refine(validFinalShots);

export function tryParseProjectEdit(previous: Project, proposed: Project): Project | null {
  if (!proposed || Object.getPrototypeOf(proposed) !== Object.prototype) return null;
  const changed = projectFields.filter(key => key !== 'shots' && key !== 'updatedAt' &&
    (previous[key] !== proposed[key] || Object.hasOwn(proposed, key) !== Object.hasOwn(previous, key)));
  if (!changed.length) return tryParseProjectShotEdit(previous, proposed);
  if (changed.some(key => key === 'id' || key === 'schemaVersion' || key === 'createdAt') ||
      Object.keys(proposed).some(key => !Object.hasOwn(ProjectDataSchema.shape, key)) ||
      !Array.isArray(proposed.shots) || proposed.shots.length !== previous.shots.length) return null;

  const next = { ...proposed };
  for (const key of [...changed, 'updatedAt' as const]) {
    const parsed = ProjectDataSchema.shape[key].safeParse(proposed[key]);
    if (!parsed.success) return null;
    if (Object.hasOwn(proposed, key) || parsed.data !== undefined) Object.assign(next, { [key]: parsed.data });
  }
  if (next.shots !== previous.shots) {
    const shots = previous.shots.slice();
    for (let i = 0; i < shots.length; i++) {
      const before = shots[i]!;
      const after = next.shots[i];
      if (after === before) continue;
      if (!after || after.id !== before.id || after.projectedCompositionId !== before.projectedCompositionId) return null;
      const parsed = ShotSchema.safeParse(after);
      if (!parsed.success) return null;
      shots[i] = shareValidatedShot(before, after, parsed.data);
    }
    next.shots = shots;
  }
  return ProjectEditReferences.safeParse(next).success ? next : null;
}
