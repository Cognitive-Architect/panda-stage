import { z } from 'zod';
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
import { ShotSchema } from './shot';
import { SubtitleStyleSchema } from './subtitle';
import { ShotTemplateSchema } from './shotTemplate';
import { UserMotionPresetSchema } from './userMotionPreset';
import { ReusableAnimationSegmentSchema } from './reusableAnimationSegment';
import { ActionRecipeSchema } from './actionRecipe';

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
    animations: z.array(ProjectAnimationDefinitionSchema),
    characters: z.array(CharacterSchema),
    voiceProfiles: z.array(VoiceProfileSchema),
    subtitleStyles: z.array(SubtitleStyleSchema).min(1),
    shots: z.array(ShotSchema),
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
    exportPreferences: ExportPreferencesSchema.optional(),
    shotTemplates: z.array(ShotTemplateSchema).refine(
      uniqueIds,
      'Shot template IDs must be unique.',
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

function validateAdaptiveClipOwnership(
  project: {
    characters: ProjectData['characters'];
    shots: readonly {
      layers: readonly {
        source: { kind: string; characterId?: string };
        animationClip?: { version: number };
      }[];
    }[];
    shotTemplates?: ProjectData['shotTemplates'];
  },
  context: z.RefinementCtx,
): void {
  shotAndTemplateLayers(project).forEach(({ layers, path }) => {
    layers.forEach((layer, layerIndex) => {
      if (!layer.animationClip || layer.animationClip.version !== 1 || layer.source.kind !== 'character') {
        return;
      }
      const character = project.characters.find((entry) => entry.id === layer.source.characterId);
      if (character?.mode !== 'adaptive-parts') {
        context.addIssue({
          code: 'custom',
          path: [...path, 'layers', layerIndex, 'animationClip'],
          message: 'Animation Core V0 requires an Adaptive Parts Character.',
        });
      }
    });
  });
}

function validateLayerClipOwnership(
  project: Pick<ProjectData, 'animations' | 'shots' | 'shotTemplates'>,
  context: z.RefinementCtx,
): void {
  shotAndTemplateLayers(project).forEach(({ layers, path }) => {
    layers.forEach((layer, layerIndex) => {
      if (!layer.animationClip || layer.animationClip.version !== 2) return;
      if (layer.source.kind !== 'animation') {
        context.addIssue({
          code: 'custom',
          path: [...path, 'layers', layerIndex, 'animationClip'],
          message: 'Layer animation clip requires an animation Layer.',
        });
        return;
      }
      const animationId = layer.source.animationId;
      const definition = project.animations.find((entry) => entry.id === animationId);
      if (!definition || !isFlaGraphicDefinition(definition)) {
        context.addIssue({
          code: 'custom',
          path: [...path, 'layers', layerIndex, 'animationClip'],
          message: 'Layer animation clip requires an FLA Graphic Definition.',
        });
      }
    });
  });
}

/** The single formal project schema; unsupported versions are rejected by `migrateProject`. */
export const ProjectSchema = ProjectDataSchema.superRefine(validateProjectReferences)
  .superRefine(validateAdaptiveClipOwnership)
  .superRefine(validateLayerClipOwnership);

export type ProjectData = z.infer<typeof ProjectDataSchema>;
export type Project = z.infer<typeof ProjectSchema>;
