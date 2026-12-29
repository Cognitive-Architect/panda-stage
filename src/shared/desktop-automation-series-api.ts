import { BorrowedActionOccurrenceSchema } from '../domain/models/character';
import { SeriesAssemblyInspect, SeriesAssemblySave, SeriesAssemblyList, SeriesAssemblyWithdraw, SeriesAssemblyObserve, SeriesAssemblyLocate, SeriesAssemblyHandRepair } from './series-assembly-api';
import { z } from 'zod';
import { CharacterActionEventSchema } from '../domain/models/character-performance-event';

const id = z.string().min(1).max(128);
const label = z.string().trim().min(1).max(256);
const clock = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const base = { name: z.literal('series.continuity'), seriesId: id };
export const SeriesTimeRangeSchema = z.strictObject({ start: clock, end: clock }).refine(
  ({ start, end }) => start < end, 'Expected a nonempty half-open story-time range.',
);
export const SeriesEpisodeSchema = z.strictObject({
  episodeId: id, projectId: id, projectRoot: z.string().min(1).max(4096),
  productionOrder: clock, label, story: SeriesTimeRangeSchema,
});
export const SeriesBindingSchema = z.strictObject({
  identityId: id, label, kind: z.enum(['character', 'prop', 'scene']),
  episodeId: id, objectId: id,
});
export const SeriesFactContextSchema = z.strictObject({
  episodeId: id, identityId: id, topic: label, story: SeriesTimeRangeSchema,
});
export const SeriesEvidenceSchema = z.strictObject({ shotId: id, layerId: id, timeMs: clock });
const link = z.strictObject({ ...base, action: z.literal('link-episode'), episode: SeriesEpisodeSchema });
const bind = z.strictObject({ ...base, action: z.literal('bind'), binding: SeriesBindingSchema });
const identityList = z.strictObject({ ...base, action: z.literal('identity-list'), episodeId: id });
const bindAppearance = z.strictObject({ ...base, action: z.literal('bind-appearance'), episodeId: id,
  identityId: id, label, objectId: id });
const correction = { ...base, episodeId: id, objectId: id, fromIdentityId: id, toIdentityId: id, toLabel: label };
const previewIdentitySplit = z.strictObject({ ...correction, action: z.literal('preview-identity-split') });
const applyIdentitySplit = z.strictObject({ ...correction, action: z.literal('apply-identity-split'), expectedImpact: z.string().regex(/^[0-9a-f]{64}$/u) });
const resolveIdentityFact = z.strictObject({ ...base, action: z.literal('resolve-identity-fact'), episodeId: id, factId: id, identityId: id });

const voiceBase = { ...base, episodeId: id };
const voiceHash = z.string().regex(/^[0-9a-f]{64}$/u);
const voiceSelection = z.strictObject({ shotId: id, dialogueId: id, label });
const voiceKind = z.enum(['original', 'temporary', 'substitute', 'standby']);
const voiceConditions = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('series'), story: SeriesTimeRangeSchema }),
  z.strictObject({ kind: z.literal('episode'), episodeId: id, story: SeriesTimeRangeSchema }),
]);
const voiceProfile = {
  recordId: id, identityId: id, version: label, kind: voiceKind, conditions: voiceConditions,
  pronunciation: label, speechHabits: label, director: label, reason: label,
  samples: z.array(voiceSelection).min(1).max(8).refine(rows => new Set(rows.map(row =>
    JSON.stringify([row.shotId, row.dialogueId]))).size === rows.length, 'Select distinct saved lines.'),
};
const voiceReview = z.strictObject({ ...voiceBase, action: z.literal('voice-review'), identityId: id,
  samples: voiceProfile.samples });
const voiceApprove = z.strictObject({ ...voiceBase, action: z.literal('voice-approve'), ...voiceProfile,
  expectedVersion: voiceHash });
const voiceList = z.strictObject({ ...voiceBase, action: z.literal('voice-list'), identityId: id.optional(), offset: clock.optional() });
const voiceWithdraw = z.strictObject({ ...voiceBase, action: z.literal('voice-withdraw'), recordId: id, director: label, reason: label });
const voiceResolve = z.strictObject({ ...voiceBase, action: z.literal('voice-resolve'), recordId: id,
  shotId: id, dialogueId: id, storyTime: clock, sampleIndex: clock.max(7) });
const voiceLocate = z.strictObject({ ...voiceBase, action: z.literal('voice-locate'), recordId: id, sampleIndex: clock.max(7) });
const voiceActions = [voiceReview, voiceApprove, voiceList, voiceWithdraw, voiceResolve, voiceLocate] as const;
export const SeriesVoiceCommandSchema = z.discriminatedUnion('action', voiceActions);
export type SeriesVoiceCommand = z.infer<typeof SeriesVoiceCommandSchema>;
export const SeriesVoiceRecordSchema = z.strictObject({
  ...voiceProfile, sourceEpisodeId: id, sourceProjectId: id, versionHash: voiceHash,
  pins: z.array(z.strictObject({ shotId: id, dialogueId: id, dialogueText: z.string(), characterId: id,
    clipId: id, assetId: id, assetHash: voiceHash, voiceProfileId: id, voiceProfileHash: voiceHash, lineStartMs: clock, lineEndMs: clock,
    clipStartMs: clock, clipEndMs: clock, sourceStartMs: clock, sourceEndMs: clock,
    segments: z.array(z.strictObject({ clipId: id, assetId: id, assetHash: voiceHash,
      clipStartMs: clock, clipEndMs: clock, sourceStartMs: clock, sourceEndMs: clock,
      volume: z.number().min(0).max(2) })).min(1).max(3).optional() })).min(1).max(8),
  approval: z.strictObject({ acceptedAt: z.iso.datetime() }),
  withdrawal: z.strictObject({ director: label, reason: label, at: z.iso.datetime() }).optional(),
});
export type SeriesVoiceRecord = z.infer<typeof SeriesVoiceRecordSchema>;
export type SeriesVoiceSample = SeriesVoiceRecord['pins'][number];
// Large native audio bytes never travel through the Agent socket.
export const WorkbenchVoiceAuditionSchema = voiceLocate.extend({ action: z.literal('voice-audition'), trial: voiceResolve.pick({ shotId: true, dialogueId: true, storyTime: true }).extend({
    expectedTrialSignature: voiceHash, mode: z.enum(['substitute', 'target-original']),
  }).optional() });

const record = z.strictObject({
  ...base, action: z.literal('record'), factId: id, context: SeriesFactContextSchema,
  kind: z.enum(['story-declaration', 'creative-inference']),
  value: z.string().trim().min(1).max(2048), declaredBy: label,
});
const capture = z.strictObject({
  ...base, action: z.literal('capture'), factId: id, context: SeriesFactContextSchema, evidence: SeriesEvidenceSchema,
});
const sourceLocation = z.strictObject({ shotId: id, timeMs: clock });
const sourcePin = z.strictObject({ projectId: id, definitionHash: z.string().regex(/^[0-9a-f]{64}$/u), projectUpdatedAt: z.string(),
  location: sourceLocation.optional() });
const useTarget = z.strictObject({ episodeId: id, shotId: id, layerId: id, eventId: id });
const definitionHash = z.string().regex(/^[0-9a-f]{64}$/u);
const timing = CharacterActionEventSchema.shape;
const savedPlayback = z.strictObject({
  basis: z.literal('authored'),
  playbackRate: timing.playbackRate.unwrap(), reverse: z.boolean(), loop: z.boolean(),
  sourceStartMs: timing.sourceStartMs, sourceEndMs: timing.sourceEndMs,
  loopCount: timing.loopCount, sourceEndBehavior: timing.sourceEndBehavior,
});
const savedUse = useTarget.extend({
  playback: savedPlayback.optional(),
  startMs: clock, endMs: clock, projectId: id, actionId: id, definitionHash,
  characterId: id.optional(), adaptation: z.enum(['as-imported', 'modified']).optional(),
  sourceProjectId: id.optional(), sourceCharacterId: id.optional(), sourceActionId: id.optional(),
  sourceDefinitionHash: definitionHash.optional(), sourceOccurrence: BorrowedActionOccurrenceSchema.optional(), sourceProjectUpdatedAt: z.string().optional(),
});
const performanceSelection = z.strictObject({
  shotId: id, layerId: id, eventId: id, startMs: clock, endMs: clock,
  comparisonId: id.optional(),
});
const performanceRange = performanceSelection.refine(item => item.startMs < item.endMs, 'Expected a nonempty selected range.');
const performanceContext = performanceSelection.extend({
  reasonAuthor: label, purpose: label.optional(), conditions: label, usage: z.enum(['example', 'counterexample']),
  styleChoice: z.strictObject({
    purpose: label.optional(), motive: z.enum(['intentional', 'constraint']), exception: label.optional(),
  }).optional(),
}).refine(item => item.startMs < item.endMs, 'Expected a nonempty selected range.');
// A classified habit never grants access by name or guessed theme. The
// author explicitly selects the exact linked work identities; additional
// same-named works or later links do not inherit the approval.
const classifiedMembers = z.array(z.strictObject({episodeId:id,projectId:id})).min(1).max(16)
  .refine(rows=>new Set(rows.map(row=>row.episodeId)).size===rows.length &&
    new Set(rows.map(row=>row.projectId)).size===rows.length,'Select distinct explicit linked works.');
export const SeriesHabitScopeSchema = z.strictObject({
  kind: z.literal('habit'), key: label, story: SeriesTimeRangeSchema,
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('shot'), episodeId: id, shotId: id }),
    z.strictObject({ kind: z.literal('work'), episodeId: id }),
    z.strictObject({ kind: z.literal('character'), identityId: id }),
    z.strictObject({ kind: z.literal('series') }),
    z.strictObject({ kind:z.literal('genre'), label, members:classifiedMembers }),
    z.strictObject({ kind:z.literal('studio'), label, members:classifiedMembers }),
  ]),
});
export type SeriesHabitScope = z.infer<typeof SeriesHabitScopeSchema>;
const recommendationScope = z.discriminatedUnion('kind', [
  SeriesHabitScopeSchema,
  z.strictObject({ kind: z.literal('series') }), z.strictObject({ kind: z.literal('work'), episodeId: id }),
  // A recipient may borrow an exact action without receiving its review or scene context.
  z.strictObject({ kind: z.literal('work-motion'), episodeId: id }),
  z.strictObject({ kind: z.literal('style'), label }),
]);
const reviewHash = z.string().regex(/^[0-9a-f]{64}$/u);
const usage = z.enum(['example', 'counterexample']);
export const SeriesFinishedPerformanceSchema = z.strictObject({
  jobId: z.uuid(), projectSha256: reviewHash, occurrenceId: z.uuid(), startFrame: clock, endFrame: clock,
  capturedAt: z.string().datetime(), cameraMode: z.enum(['static', 'speaker-focus']),
}).refine(row => row.startFrame < row.endFrame);
const approval = z.strictObject({ director: label, scope: recommendationScope, note: z.string().trim().max(512).optional(), performance: performanceContext.optional(),
  performanceHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(), sceneContextHash: reviewHash.optional(), finishedEvidence: SeriesFinishedPerformanceSchema.optional(),
  retainMethodText: z.literal(true).optional(),
  retainCounterexampleEvidence: z.literal(true).optional(), allowCounterexampleBorrow: z.literal(true).optional() });
export interface SeriesRetainedMethod {
  resourceRecordId: string;
  sourceEpisodeId: string;
  scope: z.infer<typeof recommendationScope>;
  text: string;
  sourceEvidence: 'verified' | 'unavailable' | 'mismatched' | 'stale' | 'excluded' | 'withdrawn' | 'not-checked';
  methodRef?: string;
}
export interface SeriesStyleSuggestionEvidence {
  resourceRecordId: string;
  episodeId: string;
  shotId: string;
  reason: string;
  reasonAuthor: string;
  exception?: string;
  evidenceVersion?: string;
}
const styleSuggestionEvidenceSchema = z.strictObject({
  resourceRecordId: id, episodeId: id, shotId: id, reason: z.string().max(512), reasonAuthor: label, exception: label.optional(), evidenceVersion: reviewHash.optional(),
});
export const SeriesStyleDecisionSchema = z.strictObject({
  key: reviewHash, reviewToken: reviewHash, episodeId: id, style: label, purpose: label, conditions: label,
  state: z.enum(['held', 'local-approved', 'activated', 'discarded']),
  witnesses: z.array(reviewHash).max(4096),
  director: label, method: z.string().trim().min(1).max(512),
  examples: z.array(styleSuggestionEvidenceSchema).min(2).max(12),
  counterexamples: z.array(styleSuggestionEvidenceSchema).max(12), constraints: z.array(styleSuggestionEvidenceSchema).max(12),
  habit: z.strictObject({ resourceRecordId: id, scope: SeriesHabitScopeSchema, approvalHash: reviewHash }).optional(),
  hadHabit: z.literal(true).optional(),
});
export type SeriesStyleDecision = z.infer<typeof SeriesStyleDecisionSchema>;
export type SeriesStyleHistoryEvidence = { evidenceStatus: 'verified' | 'excluded' | 'withdrawn' | 'stale' | 'unavailable' | 'not-checked' } & Partial<SeriesStyleSuggestionEvidence>;
export type SeriesStyleDecisionView = Omit<SeriesStyleDecision, 'examples' | 'counterexamples' | 'constraints' | 'purpose' | 'conditions' | 'habit' | 'hadHabit'> & {
  examples: SeriesStyleHistoryEvidence[]; counterexamples: SeriesStyleHistoryEvidence[]; constraints: SeriesStyleHistoryEvidence[];
  purpose?: string; conditions?: string;
  hadHabit: boolean; habit?: Pick<NonNullable<SeriesStyleDecision['habit']>, 'resourceRecordId' | 'scope'>;
};
export interface SeriesStyleSuggestion {
  status: 'pending-review';
  reviewToken: string;
  style: string;
  purpose: string;
  conditions: string;
  examples: SeriesStyleSuggestionEvidence[];
  counterexamples: SeriesStyleSuggestionEvidence[];
  constraints: SeriesStyleSuggestionEvidence[];
  disposition?: SeriesStyleDecisionView;
  dispositionHash?: string;
}
const handoffRef = z.strictObject({
  projectId: z.uuid(), actionId: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), eventId: z.uuid(),
  startMs: clock, endMs: clock, definitionHash, performanceHash: reviewHash, identityRef: reviewHash, recordRef: reviewHash.optional(),
  recipientRef: reviewHash.optional(),
}).refine(({ startMs, endMs }) => startMs < endMs);
export const SeriesPerformanceHandoffPacketSchema = z.strictObject({
  version: z.literal(1), seriesRef: reviewHash, performances: z.array(handoffRef).min(1).max(8),
}).refine(({ performances }) => new Set(performances.map(item => JSON.stringify(item))).size === performances.length);
export type SeriesPerformanceHandoffRef = z.infer<typeof handoffRef>;
const prepareHandoff = z.strictObject({ ...base, action: z.literal('prepare-performance-handoff'), episodeId: id,
  resourceRecordIds: z.array(id).min(1).max(8).refine(ids => new Set(ids).size === ids.length), shareMetadata: z.literal(true),
  recipientEpisodeId: id.optional(),
});
const previewHandoff = z.strictObject({ ...base, action: z.literal('preview-performance-handoff'), episodeId: id, packet: SeriesPerformanceHandoffPacketSchema });
const approvalHistory = approval.extend({
  sourcePin,
  outcome: z.enum(['source-replaced', 'withdrawn', 'superseded']),
});
export const SeriesResourceSchema = z.strictObject({
  id, episodeId: id, resourceId: id, kind: z.enum(['recipe', 'animation-segment', 'shot-template', 'whole-shot', 'motion-preset', 'character-action', 'character', 'character-skin', 'image', 'audio', 'shared-scene']),
  status: z.enum(['unused-candidate', 'used', 'director-approved']), recordedBy: label,
  suitability: z.string().trim().max(512), scope: label.optional(),
  sourcePin: sourcePin.optional(), actualUses: z.array(savedUse).max(64).optional(), approval: approval.optional(), scopedApprovals: z.array(approval).optional(), approvalHistory: z.array(approvalHistory).optional(),
  selection: performanceRange.optional(), closeoutToken: reviewHash.optional(), motionHandoffRestricted: z.literal(true).optional(), recommendationExclusions: z.array(recommendationScope).max(32).optional(),
}).refine(item => item.status !== 'director-approved' || Boolean(item.scope), 'Director approval requires an explicit scope.');
const suggestCloseout = z.strictObject({ ...base, action: z.literal('suggest-closeout'), episodeId: id });
const decideCloseout = z.strictObject({ ...base, action: z.literal('decide-closeout'), episodeId: id,
  shotId: z.uuid(), token: reviewHash, decision: z.enum(['keep', 'dismiss']), recordedBy: label });
const saveResource = z.strictObject({ ...base, action: z.literal('save-resource'), resource: SeriesResourceSchema, sourceLocation: sourceLocation.optional() });
const reviewPerformance = z.strictObject({ ...base, action: z.literal('review-performance'), resourceRecordId: id, finishedJobId: z.uuid().optional() });
const recordUse = z.strictObject({ ...base, action: z.literal('record-resource-use'), resourceRecordId: id, use: useTarget });
const approve = z.strictObject({ ...base, action: z.literal('approve-resource'), resourceRecordId: id, approval: approval.omit({ sceneContextHash: true, finishedEvidence: true }),
  finishedJobId: z.uuid().optional(), expectedFinishedEvidenceHash: reviewHash.optional(),
  expectedDefinitionHash: reviewHash.optional(), expectedPerformanceHash: reviewHash.optional(), expectedSceneContextHash: reviewHash.optional(),
}).refine(item => Boolean(item.finishedJobId) === Boolean(item.expectedFinishedEvidenceHash) &&
  (!item.finishedJobId || Boolean(item.approval.performance && item.approval.scope.kind !== 'work-motion')),
  'Finished evidence requires a reviewed output and a non-motion-only approval.')
.refine(item => !item.approval.performance?.styleChoice || item.approval.scope.kind === 'style',
  'Style-choice evidence requires an explicit style scope.')
  .refine(item => !item.approval.performance || Boolean(item.expectedDefinitionHash && item.expectedPerformanceHash && item.approval.note),
  'A selected performance requires a reviewed version and a reason.')
  .refine(item => !item.approval.retainMethodText || Boolean(item.approval.note &&
    item.approval.performance?.usage === 'example' && item.approval.performance.styleChoice?.motive !== 'constraint'),
  'Only an explicitly endorsed example may retain its written method.')
  .refine(item => item.approval.scope.kind !== 'habit' || Boolean(item.approval.performance && !item.approval.retainMethodText),
    'Habit requires an exact selected performance and cannot grant detached text access.')
  .refine(item => item.approval.scope.kind !== 'work-motion' || Boolean(item.approval.performance?.usage === 'example' &&
    !item.approval.retainMethodText && !item.expectedSceneContextHash),
    'Only a reviewed example can grant recipient-only action access, without detached notes or scene access.')
  .refine(item => !(item.approval.retainCounterexampleEvidence || item.approval.allowCounterexampleBorrow) ||
    Boolean(item.approval.note && item.approval.performance?.usage === 'counterexample' &&
      (item.approval.scope.kind === 'series' || item.approval.scope.kind === 'work')), 'Counterexample evidence/borrowing requires explicit scoped authorization.')
  .refine(item => !item.expectedSceneContextHash || Boolean(item.approval.performance) &&
    (item.approval.scope.kind === 'series' || item.approval.scope.kind === 'work'),
    'Only explicitly authorized series/work evidence can expose the complete saved scene context.');
const withdrawApproval = z.strictObject({ ...base, action: z.literal('withdraw-approval'), resourceRecordId: id,
  approvalScope: recommendationScope.optional(), performanceUsage: usage.optional(),
}).refine(item => Boolean(item.approvalScope) === Boolean(item.performanceUsage), 'Specify scope and usage together.');
const setRecommendationExclusion = z.strictObject({ ...base, action: z.literal('exclude-resource'),
  resourceRecordId: id, scope: recommendationScope, excluded: z.boolean(),
});
const previewRemoval = z.strictObject({ ...base, action: z.literal('preview-performance-removal'), resourceRecordId: id, historyIndex: clock.optional() });
const clearPerformance = z.strictObject({ ...base, action: z.literal('clear-performance-history'), resourceRecordId: id,
  expectedHistoryHash: reviewHash, historyIndex: clock.optional(),
});
const projectContext = z.strictObject({ ...base, action: z.literal('performance-context'), projectId: z.uuid() });
const withdrawResource = z.strictObject({ ...base, action: z.literal('withdraw-resource'), resourceRecordId: id });
const withdraw = z.strictObject({ ...base, action: z.literal('withdraw'), factId: id });
const locateEvidence = z.strictObject({ ...base, action: z.literal('locate-evidence'), factId: id });
const observeEvidence = z.strictObject({ ...base, action: z.literal('observe-evidence'), factId: id, jobId: z.uuid() });
const observeHistory = z.strictObject({ ...base, action: z.literal('observe-history'),
  episodeId: id, shotId: id, timeMs: clock, jobId: z.uuid(),
});
// The source selector is produced by search and rechecked at observation; a
// resource name is never a substitute for its saved occurrence/version.
const performanceLookup = { ...base, episodeId: id };
const searchPerformances = z.strictObject({ ...performanceLookup, action: z.literal('search-performances'),
  terms: z.array(label).min(1).max(6), performanceUsage: usage.optional(), offset: clock.max(100_000).optional(), sourceOffset: clock.max(100_000).optional(), storyTime: clock.optional() });
const performanceLocator = z.strictObject({ sourceEpisodeId: id, resourceRecordId: id,
  shotId: id, layerId: id, eventId: id, startMs: clock, endMs: clock, token: reviewHash, performanceUsage: usage.optional() })
  .refine(item => item.startMs < item.endMs, 'Expected a nonempty saved occurrence.');
const prepareFlashback = z.strictObject({ ...performanceLookup, action: z.literal('prepare-flashback'),
  occurrence: performanceLocator, currentCharacterId: z.uuid().optional(), counterexampleIntent: label.optional(), handoffReference: handoffRef.optional() })
  .refine(item => !item.handoffReference || !!item.currentCharacterId && item.occurrence.performanceUsage !== 'counterexample',
    'Handoff imports only an explicitly mapped editable action.')
  .refine(item => item.occurrence.performanceUsage !== 'counterexample' || Boolean(item.currentCharacterId && item.counterexampleIntent),
    'Explicitly name the new intended use and receiving character for a counterexample.');
const observePerformance = z.strictObject({ ...performanceLookup, action: z.literal('observe-performance'),
  occurrence: performanceLocator, timeMs: clock, jobId: z.uuid(),
  frameWindow: z.strictObject({ startFrame: clock, count: z.int().min(1).max(6), sound: z.enum(['approved-range', 'none']).optional() }).optional() });
export type SeriesPerformanceSearchRow = {
  sourceEpisodeId: string; projectId: string; episodeLabel: string; resourceRecordId: string;
  purpose: string; reason: string; conditions: string; sourceRecordedAt: string;
  status: 'verified' | 'stale' | 'unavailable' | 'mismatched';
  scope: 'series' | 'work';
  performanceUsage?: 'example' | 'counterexample';
  story?: { start: number; end: number };
  source?: { currentSavedAt: string; shotName: string; actorName: string; layerName: string; characterId: string; actionName: string;
    identities: { identityId: string; label: string }[];
    expressionEventCount: number; startMs: number; endMs: number; dialogueEvidence?: { text: string; startMs: number; endMs: number }[]; dialogueEvidenceOmitted?: number; borrowOccurrence?: z.infer<typeof performanceLocator>;
    context?: { manualCameraAtStart: { centerX: number; centerY: number; zoom: number; rotationDeg?: number };
      authoredAudio: { clipId: string; name: string; role: string; muted: boolean }[];
      occurrence: z.infer<typeof performanceLocator>; frameWindow?: { startFrame: number; endFrame: number; fps: number } }; };
};
const locateResource = z.strictObject({ ...base, action: z.literal('locate-resource'), resourceRecordId: id,
  target: z.strictObject({ episodeId: id, characterId: id }).optional() });
const assetReferences = z.strictObject({
  ...base, action: z.literal('asset-references'), episodeId: id,
  assetIds: z.array(z.uuid()).min(1).max(12).refine(ids => new Set(ids).size === ids.length, 'Use unique asset IDs.'),
  offset: clock.max(100_000).optional(), limit: z.number().int().min(1).max(20).optional(),
});
const rejectStyleSuggestion = z.strictObject({ ...base, action: z.literal('reject-style-suggestion'),
  episodeId: id, recommendationStyle: label, reviewToken: reviewHash,
});
const decideStyleSuggestion = z.strictObject({ ...base, action: z.literal('decide-style-suggestion'),
  episodeId: id, recommendationStyle: label, reviewToken: reviewHash,
  decision: z.enum(['hold', 'local-approve', 'activate', 'discard']),
  director: label, method: z.string().trim().min(1).max(512), expectedDispositionHash: reviewHash.optional(),
  representativeResourceId: id.optional(), habitScope: SeriesHabitScopeSchema.optional(),
}).refine(item => {
  const active = item.decision === 'local-approve' || item.decision === 'activate';
  return active ? !!item.representativeResourceId && !!item.habitScope : !item.representativeResourceId && !item.habitScope;
}, 'Only explicit local approval or activation identifies a habit scope and representative.');
const withdrawStyleDecision = z.strictObject({ ...base, action: z.literal('withdraw-style-decision'),
  episodeId: id, decisionKey: reviewHash, expectedReviewToken: reviewHash, expectedDispositionHash: reviewHash,
});
const styleBackupContext = { ...base, episodeId: id };
const backupStyleDecisions = z.strictObject({ ...styleBackupContext, action: z.literal('backup-style-decisions'),
  decisionKeys: z.array(reviewHash).min(1).max(24).refine(keys => new Set(keys).size === keys.length),
  // Optional explicitly authored local index titles, never derived from private evidence.
  titles: z.array(z.string().trim().min(1).max(80)).min(1).max(24).optional(),
}).refine(row => !row.titles || (row.titles.length === row.decisionKeys.length && new Set(row.titles).size === row.titles.length));
const listStyleDecisionBackups = z.strictObject({ ...styleBackupContext, action: z.literal('list-style-decision-backups') });
const previewStyleDecisionBackup = z.strictObject({ ...styleBackupContext, action: z.literal('preview-style-decision-backup'),
  backupId: z.uuid(),
});
const restoreStyleDecisionBackup = z.strictObject({ ...styleBackupContext, action: z.literal('restore-style-decision-backup'),
  backupId: z.uuid(), decisionKey: reviewHash, expectedToken: reviewHash,
});
const methodEvidenceRef = z.strictObject({ resourceRecordId: id, approvalHash: reviewHash });
export const SeriesMethodEvidenceLinkSchema = z.strictObject({ methodRef: reviewHash, resourceRecordId: id,
  positive: methodEvidenceRef, counterexample: methodEvidenceRef, confirmedBy: label });
export type SeriesMethodEvidenceLink = z.infer<typeof SeriesMethodEvidenceLinkSchema>;
const methodEvidenceContext = { ...base, episodeId: id, resourceRecordId: id, methodRef: reviewHash, recommendationStyle: label.optional() };
const methodEvidencePick = { ...methodEvidenceContext, positiveId: id, counterexampleId: id };
const inspectMethodEvidence = z.strictObject({ ...methodEvidenceContext, action: z.literal('inspect-method-evidence') });
const previewMethodEvidence = z.strictObject({ ...methodEvidencePick, action: z.literal('preview-method-evidence') });
const confirmMethodEvidence = z.strictObject({ ...methodEvidencePick, action: z.literal('confirm-method-evidence'),
  expectedToken: reviewHash, director: label });
export const SeriesRecommendationIntentSchema = z.enum(['balanced', 'stable', 'explore', 'least-adjustment', 'intentional-echo']);
export type SeriesRecommendationIntent = z.infer<typeof SeriesRecommendationIntentSchema>;
export const SeriesRecommendationEchoSchema = z.strictObject({ resourceRecordId: id, version: reviewHash });
export type SeriesRecommendationEcho = z.infer<typeof SeriesRecommendationEchoSchema>;
export const SeriesRepetitionSchema = z.enum(['signature', 'occasional', 'avoid-repeat']);
export type SeriesRepetition = z.infer<typeof SeriesRepetitionSchema>;
const setRepetition = z.strictObject({
  ...base, action: z.literal('set-repetition'), episodeId: id, reference: SeriesRecommendationEchoSchema,
  preference: z.union([SeriesRepetitionSchema, z.literal('auto')]), recommendationStyle: label.optional(),
});
const recommendationTarget = performanceRange;
export type SeriesRecommendationTarget = z.infer<typeof recommendationTarget>;
export type SeriesRecommendationAdjustmentKind = 'review-conditions' | 'fit-duration' | 'review-playback' |
  'check-actor-compatibility' | 'rehearse';
export interface SeriesRecommendationAdjustmentCost {
  /** Saved occurrence observations, not time spent or complete edit history. */
  observed: { status: 'measured' | 'partial' | 'unknown'; sampleCount?: number;
    changedDuration?: number; changedPlayback?: number; modifiedBorrow?: number; asImportedBorrow?: number;
    borrowEvidenceUnknown?: number };
  estimate: { status: 'estimated'; stepCount: number;
    steps: { kind: SeriesRecommendationAdjustmentKind; differenceMs?: number; mapping?: 'unknown' }[];
  } | { status: 'unknown' };
  elapsed: 'unknown';
}
const recommendationIntentFields = { recommendationIntent: SeriesRecommendationIntentSchema.optional(),
  recommendationEcho: SeriesRecommendationEchoSchema.optional(), recommendationTarget: recommendationTarget.optional() };
function validRecommendationIntent(row: { recommendationIntent?: SeriesRecommendationIntent; recommendationEcho?: SeriesRecommendationEcho;
  episodeId?: string; recommendResources?: boolean; recommendationTarget?: SeriesRecommendationTarget }) {
  return (!row.recommendationTarget || !!row.recommendationIntent) && (!row.recommendationIntent || !!row.episodeId && row.recommendResources === true) &&
    (row.recommendationIntent === 'intentional-echo') === !!row.recommendationEcho;
}
const query = z.strictObject({
  ...base, action: z.literal('query'), episodeId: id.optional(), openingShotId: id.optional(), identityIds: z.array(id).max(32).optional(),
  openingSession: z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: clock, expectedRevision: clock }).optional(),
  openingGoal: label.optional(), continuityIntent: z.enum(['review', 'intentional-change']).optional(),
  habitKey: label.optional(), topic: label.optional(), resourceRecordId: id.optional(), recommendResources: z.boolean().optional(), recommendationStyle: label.optional(), resourceStatus: z.enum(['unused-candidate', 'used', 'director-approved']).optional(), storyTime: clock.optional(), offset: clock.optional(),
  limit: z.number().int().min(1).max(24).optional(), retainedOffset: clock.optional(), includeMethodReferences: z.literal(true).optional(), ...recommendationIntentFields,
  storyEvidencePin: z.literal(true).optional(),
  castStyleScope: z.enum(['shot', 'episode', 'series']).optional(),
  pairContinuity: z.strictObject({ timeMs: clock }).optional(),
}).refine(row => !(row.openingSession || row.openingGoal || row.continuityIntent) || Boolean(row.episodeId && row.openingShotId),
  'Opening context requires an explicit episode and Shot.')
  .refine(row => !row.habitKey || Boolean(row.episodeId && row.openingShotId && row.storyTime !== undefined),
    'Habit lookup requires a selected opening Shot and explicit story time.')
  .refine(row => !row.storyEvidencePin || (!!row.episodeId && !!row.identityIds?.length && row.storyTime !== undefined),
    'Story evidence pin requires explicit episode, identities and story time.')
  .refine(row => !row.castStyleScope || (!!row.storyEvidencePin && !!row.openingShotId), 'Scoped casting style requires pinned story evidence and an explicit Shot.')
  .refine(row => !(row.castStyleScope && row.openingSession), 'Scoped casting style requires a saved Shot, not a live opening session.')
  .refine(row => !row.pairContinuity || (!!row.storyEvidencePin && !!row.openingShotId &&
    row.identityIds?.length === 2 && new Set(row.identityIds).size === 2 && !row.openingSession &&
    !row.castStyleScope && !row.habitKey && !row.recommendResources && !row.resourceRecordId &&
    !row.resourceStatus && !row.includeMethodReferences),
  'Pair continuity requires two explicit identities, pinned story time and a saved Shot; use a separate query for recommendations.')
  .refine(validRecommendationIntent, 'Recommendation intent requires a receiving work; intentional echo requires an exact reference.');
export const DesktopSeriesCommandSchema = z.discriminatedUnion('action', [SeriesAssemblyInspect, SeriesAssemblySave, SeriesAssemblyList, SeriesAssemblyWithdraw, SeriesAssemblyObserve, SeriesAssemblyLocate, SeriesAssemblyHandRepair, link, bind, identityList, bindAppearance, previewIdentitySplit, applyIdentitySplit, resolveIdentityFact, record, capture, withdraw, suggestCloseout, decideCloseout, saveResource, withdrawResource, recordUse, reviewPerformance, approve, withdrawApproval, setRecommendationExclusion, setRepetition, previewRemoval, clearPerformance, projectContext, locateEvidence, observeEvidence, observeHistory, searchPerformances, observePerformance, prepareFlashback, locateResource, assetReferences, query, rejectStyleSuggestion, decideStyleSuggestion, withdrawStyleDecision, backupStyleDecisions, listStyleDecisionBackups, previewStyleDecisionBackup, restoreStyleDecisionBackup, inspectMethodEvidence, previewMethodEvidence, confirmMethodEvidence, prepareHandoff, previewHandoff, ...voiceActions]);
export type DesktopSeriesCommand = z.infer<typeof DesktopSeriesCommandSchema>;

// The trusted workbench exposes only continuity operations needed for performance review.
const workbenchQuery = z.strictObject({ ...base, action: z.literal('query'), episodeId: id,
  resourceRecordId: id.optional(), recommendResources: z.literal(true), recommendationStyle: label.optional(), ...recommendationIntentFields,
  identityIds: z.array(id).max(32).optional(), offset: clock.optional(), retainedOffset: clock.optional(), includeMethodReferences: z.literal(true).optional(),
  habitKey: label.optional(), openingShotId: id.optional(), storyTime: clock.optional(),
}).refine(row => !row.habitKey || Boolean(row.openingShotId && row.storyTime !== undefined),
  'Habit lookup requires a selected opening Shot and explicit story time.')
  .refine(validRecommendationIntent, 'Intentional echo requires an exact reference.');
const workbenchSave = z.strictObject({ ...base, action: z.literal('save-resource'),
  resource: z.strictObject({ id, episodeId: id, resourceId: id, kind: z.literal('character-action'),
    status: z.literal('unused-candidate'), recordedBy: label, suitability: z.string().trim().max(512), selection: performanceRange }),
});
const workbenchExclude = z.strictObject({ ...base, action: z.literal('exclude-resource'), resourceRecordId: id,
  scope: z.strictObject({ kind: z.literal('work'), episodeId: id }), excluded: z.boolean(),
});
export const WorkbenchPerformanceCommandSchema = z.union([
  SeriesAssemblyInspect, SeriesAssemblySave, SeriesAssemblyList, SeriesAssemblyWithdraw, SeriesAssemblyObserve, SeriesAssemblyLocate, SeriesAssemblyHandRepair,
  projectContext, link, identityList, bindAppearance, previewIdentitySplit, applyIdentitySplit, resolveIdentityFact, workbenchSave, recordUse, reviewPerformance, approve, withdrawApproval, workbenchExclude, setRepetition,
  previewRemoval, clearPerformance, workbenchQuery, suggestCloseout, decideCloseout, rejectStyleSuggestion, decideStyleSuggestion, withdrawStyleDecision, backupStyleDecisions, listStyleDecisionBackups, previewStyleDecisionBackup, restoreStyleDecisionBackup, inspectMethodEvidence, previewMethodEvidence, confirmMethodEvidence, searchPerformances, observePerformance, prepareFlashback, prepareHandoff, previewHandoff, ...voiceActions, WorkbenchVoiceAuditionSchema,
]);
export const WorkbenchPerformanceScopeSchema = z.strictObject({
  projectRoot: z.string().min(1).max(4096), projectId: z.uuid(), openInstanceId: clock, revision: clock, episodeId: id.optional(),
});
export type WorkbenchPerformanceScope = z.infer<typeof WorkbenchPerformanceScopeSchema>;
export const WorkbenchPerformanceRequestSchema = z.strictObject({
  editor: WorkbenchPerformanceScopeSchema, command: WorkbenchPerformanceCommandSchema,
});
