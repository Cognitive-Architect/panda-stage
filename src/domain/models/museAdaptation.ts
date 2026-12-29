import { EditorialMarkerSchema, EditorialOccurrenceSchema } from './editorialSequence';
import { EditorialSubtitleSchema } from './editorialPresentation';
import { LayerContactPointSchema } from './layerContactMark';
import { AnimationTrackSchema } from './animationCore';
import { DisclosureSchema, EditorialRevealSchema, StoryFunctionSchema, StoryKnowledgeStateSchema } from './editorialReveal';
import { z } from 'zod';

const key = z.string().trim().min(1).max(120);
const note = z.string().trim().min(1).max(500);
const ordinal = z.number().int().positive().max(1_000_000);
const located = z.strictObject({
  volume: key.optional(), chapter: key, scene: key.optional(),
  start: z.int().positive().max(40_000_000), end: z.int().positive().max(40_000_000),
}).refine(row => row.start <= row.end, 'Source location is reversed.');
const excerpt = z.strictObject({ key, at: located, text: z.string().min(1).max(5_000) });
const unique = (items: readonly string[]) => new Set(items).size === items.length;

export const MuseExcerptSchema = excerpt;
export const MuseChannelSchema = z.enum(['picture', 'dialogue', 'narration', 'subtitle', 'sound']);
// Explicit authored story coordinates are independent of the reading/source
// offsets. Stable IDs distinguish a person or item from a displayed alias.
const storyClaim = z.strictObject({
  at: ordinal, subjectId: key, speakerId: key.optional(),
  relatedIds: z.array(key).max(8).refine(unique, 'Specify each related identity once.').optional(),
  threadId: key.optional(),
});
const claim = z.strictObject({
  key, kind: z.enum(['fact', 'testimony', 'inference', 'adaptation', 'alias']), text: note,
  speaker: key.optional(), subject: key.optional(), sourceKeys: z.array(key).min(1).max(8),
  story: storyClaim.optional(),
}).refine(row => row.kind !== 'testimony' || !!row.speaker, 'Record who gave the testimony.')
  .refine(row => !row.story || row.kind !== 'testimony' || !!row.story.speakerId,
    'A time-linked testimony needs an explicit speaker identity.');
const beat = z.number().int().nonnegative().max(86_400_000);
const knowledge = z.array(z.strictObject({ actor: key, atMs: beat, opportunity: key,
  state: StoryKnowledgeStateSchema.optional(), inference: z.literal(true).optional(),
})).max(16);
const clue = z.strictObject({
  key, text: note, claimKeys: z.array(key).min(1).max(12),
  occurred: ordinal, sourceReveal: ordinal, adaptationRevealMs: beat,
  dependsOn: z.array(key).max(15).refine(unique).optional(),
  knowledge,
  cues: z.array(z.strictObject({ channel: MuseChannelSchema, atMs: beat, reference: note,
    storyFunction: StoryFunctionSchema.optional(), disclosure: DisclosureSchema.optional(),
    disposition: z.enum(['check', 'intentional-early']) })).max(24),
}).refine(row => row.occurred <= row.sourceReveal, 'Source reveal precedes the event.');
export const MuseAdaptationModeSchema = z.enum(['faithful', 'compressed', 'free']);
const intent = MuseAdaptationModeSchema;
const outcome = z.strictObject({
  label: key, original: z.enum(['hit', 'miss']), candidate: z.enum(['hit', 'miss']).optional(),
  mustKeep: z.literal(true).optional(),
});
const link = z.strictObject({
  block: ordinal, dialogueOrdinal: ordinal.optional(), sourceKeys: z.array(key).min(1).max(8),
  clueKeys: z.array(key).max(8).optional(), action: z.enum(['keep', 'adapt', 'omit']), reason: note,
  actionOutcome: outcome.optional(),
});

export const MuseRecordedAdaptationSchema = z.strictObject({
  workId: z.uuid(), version: key, title: key, readThrough: located, mode: intent.optional(),
  excerpts: z.array(excerpt).min(1).max(24), claims: z.array(claim).max(32).default([]),
  clues: z.array(clue).max(16).default([]), links: z.array(link).max(40).default([]),
}).superRefine((row, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  const sourceIds = new Set(row.excerpts.map(item => item.key));
  const claimIds = new Set(row.claims.map(item => item.key));
  const clueIds = new Set(row.clues.map(item => item.key));
  if (sourceIds.size !== row.excerpts.length || claimIds.size !== row.claims.length || clueIds.size !== row.clues.length)
    invalid('Source evidence identifiers must be unique.');
  if (row.excerpts.some(item => item.at.end > row.readThrough.end)) invalid('Excerpt falls beyond the declared reading boundary.');
  if (row.claims.some(item => !item.sourceKeys.every(id => sourceIds.has(id)))) invalid('Claim references a missing excerpt.');
  if (row.clues.some(item => !item.claimKeys.every(id => claimIds.has(id)) || item.sourceReveal > row.readThrough.end))
    invalid('Clue references missing or unread source evidence.');
  if (row.clues.some(item => item.dependsOn?.some(id => id === item.key || !clueIds.has(id))))
    invalid('Clue dependencies must reference another recorded clue.');
  if (!unique(row.links.filter(item => !item.actionOutcome).map(item => item.block + '/' + (item.dialogueOrdinal ?? '') + '/' + item.action)))
    invalid('Duplicate adaptation links.');
  if (row.links.some(item => item.actionOutcome && item.dialogueOrdinal !== undefined) ||
      !unique(row.links.flatMap(item => item.actionOutcome ? [item.block + '/' + item.actionOutcome.label] : [])))
    invalid('Action outcome evidence must identify one unique action at Shot level.');
  if (row.links.some(item => !item.sourceKeys.every(id => sourceIds.has(id)) ||
      item.clueKeys?.some(id => !clueIds.has(id)) || item.action === 'omit' && item.dialogueOrdinal !== undefined))
    invalid('Adaptation links must use known evidence; describe omitted action at Shot level.');
  if (new TextEncoder().encode(JSON.stringify(row)).byteLength > 75_000) invalid('Selected adaptation evidence exceeds the payload limit.');
});
// Defaults belong to new production requests, not to historical evidence.
export const MuseAdaptationSchema = MuseRecordedAdaptationSchema.safeExtend({ mode: intent.default('compressed') });
export type MuseAdaptation = z.infer<typeof MuseAdaptationSchema>;
export type MuseRecordedAdaptation = z.infer<typeof MuseRecordedAdaptationSchema>;
export const MuseSavedBindingsSchema = z.array(z.strictObject({
  index: z.number().int().nonnegative().max(39), shotId: z.uuid(), dialogueId: z.uuid().optional(),
})).max(40);
export const MuseSourceRevisionSchema = z.strictObject({
    workId: z.uuid(), version: key, replacements: z.array(excerpt).max(24),
    removedKeys: z.array(key).max(24).default([]),
}).refine(row => unique([...row.replacements.map(item => item.key), ...row.removedKeys]),
  'Each changed excerpt must have exactly one operation.');
export const MuseRuleUpgradeSchema = z.strictObject({ mode: intent, shotIds: z.array(z.uuid()).min(1).max(32)
  .refine(unique, 'Specify each Shot once.') });
export type MuseRuleUpgrade = z.infer<typeof MuseRuleUpgradeSchema>;
/** Explicit author-selected evidence for structural review. No target is inferred
 * from a name, matching text, or approximate clock. */
export const MuseCausalBindingSchema = z.strictObject({
    clueKey: key, cueIndex: z.int().nonnegative().max(23),
    occurrenceId: z.uuid(), shotId: z.uuid(), takeId: z.uuid().nullable(),
    targetId: z.uuid(), role: z.enum(['motivation', 'prop', 'knowledge', 'payoff']),
    mustKeep: z.boolean(), reason: note,
});
export const MuseCausalReviewSchema = z.strictObject({
  sourceVersion: key,
  sequenceId: z.uuid(),
  affectedOccurrenceIds: z.array(z.uuid()).min(1).max(2048).refine(unique),
  operation: z.enum(['delete-scene', 'merge-role']),
  bindings: z.array(MuseCausalBindingSchema).max(64).refine(rows => unique(rows.map(row => row.clueKey + '/' + row.cueIndex + '/' + row.occurrenceId + '/' + row.targetId + '/' + row.role))),
});
export type MuseCausalReview = z.infer<typeof MuseCausalReviewSchema>;
export const MuseCausalBindingRequestSchema = z.strictObject({
  sourceId: z.uuid(), sourceVersion: key, sequenceId: z.uuid(), operationId: z.uuid(),
  binding: MuseCausalBindingSchema,
});
export const MuseCausalBindingReceiptSchema = z.strictObject({
  request: MuseCausalBindingRequestSchema, proof: z.hash('sha256'),
  channel: MuseChannelSchema, atMs: beat,
  sourceKeys: z.array(key).max(24), sourceOccurred: ordinal, sourceReveal: ordinal,
  knowledge,
  disposition: z.enum(['check','intentional-early']),
  pictureAsset: z.strictObject({ assetId: z.uuid(), sha256: z.hash('sha256') }).optional(),
});
export type MuseCausalBindingRequest = z.infer<typeof MuseCausalBindingRequestSchema>;
export type MuseCausalBindingReceipt = z.infer<typeof MuseCausalBindingReceiptSchema>;


const middleDecision = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('move'), bindingOperationId: z.uuid(), target: MuseCausalBindingSchema, atMs: beat }),
  z.strictObject({ kind: z.literal('omit'), bindingOperationId: z.uuid(), reason: note }),
]);
const middleChoice = z.strictObject({
  reason: note, emotion: note,
  trimPerformance: z.literal(true).optional(),
  decisions: z.array(middleDecision).max(64).refine(rows => unique(rows.map(item => item.bindingOperationId))),
});
const roleChoice = z.strictObject({
  characterId: z.uuid(), explanation: note,
  scenes: z.array(z.strictObject({
    occurrenceId: z.uuid(), layerId: z.uuid(), actorId: z.uuid(),
    takeId: z.uuid(), originalTakeId: z.uuid(), speakerLayerId: z.uuid().optional(),
    motivation: note, relationship: note, dialogueIds: z.array(z.uuid()).max(256).refine(unique),
    heldLayerIds: z.array(z.uuid()).max(128).refine(unique),
    knowledge: z.array(z.strictObject({ clueKey: key, confirmationId: z.uuid().optional(),
      state: StoryKnowledgeStateSchema, atMs: beat, opportunity: note })).max(16),
  })).min(1).max(64).refine(rows => unique(rows.map(row => row.occurrenceId))),
});
export type MuseRoleChoice = z.infer<typeof roleChoice>;
const roleReceipt = z.strictObject({
  priorBindings: z.array(MuseCausalBindingReceiptSchema).max(64),
  priorOccurrences: z.array(EditorialOccurrenceSchema).min(1).max(64),
  createdSets: z.array(z.uuid()).max(64), firstDifferenceMs: beat,
});
export type MuseRoleReceipt = z.infer<typeof roleReceipt>;
export const MuseCausalShortenSchema = z.strictObject({
  sourceId: z.uuid(), review: MuseCausalReviewSchema, operationId: z.uuid(),
  sourceOutMs: beat.optional(), removeOccurrence: z.literal(true).optional(),
  middle: middleChoice.optional(),
  merge: roleChoice.optional(),
  migration: z.strictObject({bindingOperationId:z.uuid(),target:MuseCausalBindingSchema,atMs:beat}).optional(),
}).refine(row => !row.middle || !row.migration)
  .refine(row => row.merge ? !row.middle && !row.migration && !row.removeOccurrence && row.sourceOutMs === undefined &&
    row.review.operation === 'merge-role' : row.removeOccurrence ? row.sourceOutMs === undefined : row.sourceOutMs !== undefined && !row.migration,
  'Choose one edit to compare.');
export type MuseCausalShorten = z.infer<typeof MuseCausalShortenSchema>;
const middleReceipt = z.strictObject({
  index: z.int().positive(), firstDifferenceMs: beat, durationMs: beat,
  priorBindings: z.array(MuseCausalBindingReceiptSchema).max(64),
  bindingOrder: z.array(z.uuid()).max(64).refine(unique),
  priorMarkers: z.array(EditorialMarkerSchema).max(512).optional(),
  priorReveals: z.array(EditorialRevealSchema).max(48).optional(),
  priorSubtitles: z.array(EditorialSubtitleSchema).max(4096).optional(),
  clocks: z.array(z.strictObject({ clueKey: key, revealMs: beat,
    knowledgeMs: z.array(beat).max(16), cueMs: z.array(beat.nullable()).max(24) })).max(16),
});
export type MuseMiddleReceipt = z.infer<typeof middleReceipt>;
export const MuseCausalCutReceiptSchema = z.strictObject({
  request: MuseCausalShortenSchema, projectId: z.uuid(), priorOutMs: beat,
  middle: middleReceipt.optional(),
  merge: roleReceipt.optional(),
  removedOccurrence: EditorialOccurrenceSchema.optional(),
  bindingMigration: z.strictObject({before:MuseCausalBindingReceiptSchema,after:MuseCausalBindingReceiptSchema}).optional(),
  beforeDigest: z.hash('sha256'), afterDigest: z.hash('sha256'),
}).refine(row => !!row.request.middle === !!row.middle && !!row.request.merge === !!row.merge)
  .refine(row => row.request.removeOccurrence ? !!row.removedOccurrence && row.removedOccurrence.id === row.request.review.affectedOccurrenceIds[0] &&
  row.removedOccurrence.sourceOutMs === row.priorOutMs : !row.removedOccurrence, 'Removed occurrence must match the selected tail.').refine(row=>Boolean(row.bindingMigration)===Boolean(row.request.migration),
'Migration must retain both exact author binding versions.').refine(row=>{
  const migration=row.request.migration, pair=row.bindingMigration;
  if (!migration||!pair) return !migration&&!pair;
  const {before,after}=pair;
  return [before,after].every(binding=>binding.request.operationId===migration.bindingOperationId&&
    binding.request.sourceId===row.request.sourceId&&binding.request.sourceVersion===row.request.review.sourceVersion&&
    binding.request.sequenceId===row.request.review.sequenceId&&binding.channel==='picture')&&
    before.request.binding.occurrenceId===row.removedOccurrence?.id&&
    before.request.binding.clueKey===migration.target.clueKey&&before.request.binding.cueIndex===migration.target.cueIndex&&
    before.request.binding.role==='prop'&&migration.target.role==='prop'&&(!before.request.binding.mustKeep||migration.target.mustKeep)&&
    JSON.stringify(after.request.binding)===JSON.stringify(migration.target)&&after.atMs===migration.atMs&&before.atMs>after.atMs&&
    !!before.pictureAsset&&JSON.stringify(before.pictureAsset)===JSON.stringify(after.pictureAsset);
},'Migration must retain the selected cue, original source and exact target.');

/** One explicitly selected existing prop; no inference from names or source text. */
export const MusePropRevisionReviewSchema = z.strictObject({
  causalReview: MuseCausalReviewSchema, compare: MuseSourceRevisionSchema,
  baseVersion: key.optional(),
  occurrenceId: z.uuid(), targetId: z.uuid(), sourceAssetId: z.uuid(), replacementAssetId: z.uuid(),
});
export type MusePropRevisionReview = z.infer<typeof MusePropRevisionReviewSchema>;
const propPerformance = z.strictObject({
  bindingOperationId: z.uuid(), reason: note,
  keepGripEdits: z.literal(true).optional(),
  grip: z.strictObject({ markId: z.uuid(), point: LayerContactPointSchema, material: key,
    motion: z.strictObject({ action: z.enum(['fold', 'unfold', 'roll']), startFrame: z.int().nonnegative(),
      endFrame: z.int().positive() }).refine(row => row.startFrame < row.endFrame).optional() }).optional(),
});
const group = z.array(propPerformance).min(1).max(64).refine(rows => unique(rows.map(row => row.bindingOperationId)));
const propPose = z.strictObject({
  x: z.number().finite(), y: z.number().finite(), point: LayerContactPointSchema.optional(),
  tracks: z.array(AnimationTrackSchema).max(3).optional(),
});
const propMember = z.strictObject({
  occurrenceId: z.uuid(), shotId: z.uuid(), targetId: z.uuid(), takeId: z.uuid().nullable(),
  before: propPose, after: propPose, priorBinding: MuseCausalBindingReceiptSchema,
  layerDigest: z.hash('sha256'),
});
export type MusePropMember = z.infer<typeof propMember>;
export const MusePropRevisionRequestSchema = z.strictObject({
  sourceId: z.uuid(), operationId: z.uuid(), review: MusePropRevisionReviewSchema, group: group.optional(),
  reviewOnly: z.enum(['retain', 'candidate']).optional(),
}).refine(row => !row.reviewOnly || !!row.group);
export type MusePropRevisionRequest = z.infer<typeof MusePropRevisionRequestSchema>;
export const MusePropRevisionReceiptSchema = z.strictObject({
  request: MusePropRevisionRequestSchema, projectId: z.uuid(), shotId: z.uuid(),
  sourceSha256: z.hash('sha256'), replacementSha256: z.hash('sha256'),
  sourceKeys: z.array(key).max(24).optional(),
  members: z.array(propMember).min(1).max(64).optional(),
  beforeDigest: z.hash('sha256'), afterDigest: z.hash('sha256'),
}).refine(row => row.members?.length === row.request.group?.length &&
  (!row.members || row.members.every((item,i) => item.priorBinding.request.operationId === row.request.group?.[i]?.bindingOperationId &&
    item.priorBinding.request.binding.occurrenceId === item.occurrenceId && item.priorBinding.request.binding.targetId === item.targetId &&
    item.priorBinding.request.binding.shotId === item.shotId && item.priorBinding.request.binding.takeId === item.takeId)));
export type MusePropRevisionReceipt = z.infer<typeof MusePropRevisionReceiptSchema>;


export const MuseAdaptationReportQuerySchema = z.strictObject({
  kind: z.literal('script-source'), sourceId: z.uuid(),
  text: z.string().trim().min(1).max(120).optional(), shotId: z.uuid().optional(), dialogueId: z.uuid().optional(),
  bindingIndex: z.int().nonnegative().max(39).optional(),
  compare: MuseSourceRevisionSchema.optional(),
  ruleUpgrade: MuseRuleUpgradeSchema.optional(),
  causalReview: MuseCausalReviewSchema.optional(),
  propRevisionReview: MusePropRevisionReviewSchema.optional(),
}).refine(row => !row.dialogueId && row.bindingIndex === undefined || !!row.shotId, 'Specify the formal Shot to inspect a Dialogue or adaptation link.')
  .refine(row => !row.ruleUpgrade || (!row.propRevisionReview && !row.compare && !row.shotId && !row.dialogueId && row.bindingIndex === undefined && !row.text),
    'Compare proposed rules separately from excerpt revisions and text queries.')
  .refine(row => !row.causalReview || (!row.propRevisionReview && !row.ruleUpgrade && !row.compare && !row.shotId && !row.dialogueId && row.bindingIndex === undefined && !row.text),
    'Review causal bindings separately from source revisions and filtered excerpts.')
  .refine(row => !row.propRevisionReview || (!row.causalReview && !row.ruleUpgrade && !row.compare && !row.shotId && !row.dialogueId && row.bindingIndex === undefined && !row.text),
    'Review one explicit prop revision separately.');
export type MuseAdaptationReportQuery = z.infer<typeof MuseAdaptationReportQuerySchema>;

/** A new adaptation explicitly selects saved excerpts and newly authored links.
 * It never carries the old production's shot/dialogue mapping by inference. */
export const MuseSourceSelectionQuerySchema = z.strictObject({
  kind: z.literal('script-source-selection'), sourceId: z.uuid(),
  excerptKeys: z.array(key).min(1).max(24).refine(unique),
  mode: MuseAdaptationModeSchema, links: z.array(link).min(1).max(40),
});
export type MuseSourceSelectionQuery = z.infer<typeof MuseSourceSelectionQuerySchema>;
