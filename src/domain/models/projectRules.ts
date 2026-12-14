import { z } from 'zod';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { IdSchema, MillisecondsSchema, NameSchema } from './common';

export const SelectivePasteGroupSchema = z.enum([
  'transform',
  'opacity',
  'visible',
  'visualEffects',
  'expression',
  'playback',
  'motionKeys',
]);

export const ProjectDefaultsSchema = z
  .object({
    shotDurationMs: MillisecondsSchema.min(SHOT_MIN_DURATION_MS).optional(),
    importReuseIdenticalAssets: z.boolean().optional(),
    importPreferCompatibleDefinitions: z.boolean().optional(),
    actionDefaultDurationMs: MillisecondsSchema.min(1).optional(),
    actionDefaultStaggerMs: MillisecondsSchema.nonnegative().optional(),
    selectivePasteGroups: z.array(SelectivePasteGroupSchema).max(10).optional(),
  })
  .strict();

export type ProjectDefaults = z.infer<typeof ProjectDefaultsSchema>;

export const ProjectRuleKindSchema = z.enum([
  'character-alias',
  'background-alias',
  'prop-alias',
  'asset-classification',
  'voice-naming',
]);

export const ProjectRuleTargetKindSchema = z.enum([
  'character',
  'asset',
  'animation',
  'voice-profile',
  'usage',
]);

/**
 * Q29: Compact, user-explicit, editable and deletable project-level rule bound
 * to real target IDs (never an arbitrary scripting language or silent auto-learner).
 */
export const ProjectRuleSchema = z
  .object({
    id: IdSchema,
    kind: ProjectRuleKindSchema,
    matchText: NameSchema,
    targetKind: ProjectRuleTargetKindSchema,
    targetId: IdSchema.optional(),
    usageValue: z.string().trim().min(1).max(64).optional(),
    note: z.string().trim().max(200).optional(),
  })
  .strict()
  .refine(
    (rule) =>
      rule.targetKind === 'usage'
        ? typeof rule.usageValue === 'string' && rule.usageValue.length > 0
        : typeof rule.targetId === 'string' && rule.targetId.length > 0,
    'Project rule must specify a valid targetId (or usageValue for usage classification rules).',
  );

export type ProjectRule = z.infer<typeof ProjectRuleSchema>;
export type ProjectRuleKind = z.infer<typeof ProjectRuleKindSchema>;
export type ProjectRuleTargetKind = z.infer<typeof ProjectRuleTargetKindSchema>;
