import { z } from 'zod';
import { BitmapSkinAffineMatrixSchema } from '../domain/models/characterBitmapSkin';
import { BundleLinkSummary } from './arsenal-bundle';
import { ImageSequencePage, ImageSequenceSummary, ImageSequenceWindow } from './library-image-sequence-api';
import { PsdLayerPathSchema, ReferenceMediaRangeSchema } from './asset-import-api';
import { FlaFrameIntervalSchema, FlaFrameSequenceCommitRequestSchema } from './fla-frame-sequence-api';
import { FlaGraphicInstanceCommitRequestSchema } from './fla-graphic-instance-api';
import { FlaPartPickSchema } from './fla-part-preview-api';
import { FlaMotionCursorSchema, FlaStaticSnapshotCommitRequestSchema } from './fla-static-snapshot-api';

export const MAX_LIBRARY_COVER_BYTES = 2 * 1024 * 1024;
const FileIdentity = {
  relativePath: z.string().min(1).max(32_767), sourceVersion: z.string().min(1).max(256),
};
export const LibraryAspectSchema = z.enum(['appearance', 'outfit', 'pose', 'style', 'color', 'composition', 'identity', 'mood']);
export type LibraryAspect = z.infer<typeof LibraryAspectSchema>;
export const prefersSubject = (aspect?: LibraryAspect) =>
  aspect === 'color' || aspect === 'outfit' || aspect === 'style' || aspect === 'pose' || aspect === 'identity';
export const LIBRARY_FRAME_SIDE = 224;
export const LibraryFrameRegion = z.strictObject({
  x: z.number().min(0).lt(1), y: z.number().min(0).lt(1),
  width: z.number().positive().max(1), height: z.number().positive().max(1),
}).refine(r => r.x + r.width <= 1 && r.y + r.height <= 1, 'Keep the crop within the reference image.');

// Explicit areas on the same relative canvas, not automatic face/pose recognition.
export const LibraryVisualContrastSchema = z.strictObject({
  aspect: LibraryAspectSchema, region: LibraryFrameRegion, candidateRegion: LibraryFrameRegion,
  avoid: z.boolean().optional(), weight: z.number().positive().max(10).optional(),
});
export type LibraryVisualContrast = z.infer<typeof LibraryVisualContrastSchema>;
export const LibraryVisualComparisonSchema = z.strictObject({
  kind: z.enum(['reference', 'frame', 'text']), aspect: LibraryAspectSchema.optional(),
  referenceIndex: z.int().nonnegative().optional(), region: LibraryFrameRegion.optional(),
  candidateRegion: LibraryFrameRegion.optional(), avoid: z.boolean(), weight: z.number().positive(),
  similarity: z.number().min(-1).max(1), basis: z.enum(['whole-appearance', 'local-color-appearance',
    'outline-or-appearance', 'palette', 'palette-texture-appearance', 'spatial-color', 'text-model',
    'identity-luminance-hypothesis', 'mood-visual-hypothesis']),
});
export type LibraryVisualComparison = z.infer<typeof LibraryVisualComparisonSchema>;
export const LibraryPictureReferenceSchema = z.strictObject({ ...FileIdentity,
  aspect: LibraryAspectSchema, region: LibraryFrameRegion.optional(), avoid: z.boolean().optional(), weight: z.number().positive().max(10).optional(),
});
export const LibraryHistorySourceSchema = z.strictObject(FileIdentity);
export const LibraryHistoryStatusSchema = z.enum(['current', 'changed', 'restricted', 'cloud-only', 'unknown', 'unavailable']);
export const LibraryHistoryCheckSchema = LibraryHistorySourceSchema.extend({ status: LibraryHistoryStatusSchema });
export type LibraryHistorySource = z.infer<typeof LibraryHistorySourceSchema>;
export type LibraryHistoryCheck = z.infer<typeof LibraryHistoryCheckSchema>;
export const LibraryPartSuggestionSchema = z.strictObject({
  referenceIndex: z.int().min(0).max(7),
  reference: z.strictObject({ root: z.string(), ...FileIdentity, aspect: LibraryAspectSchema.optional(), region: LibraryFrameRegion.optional() }),
  candidate: z.strictObject({ root: z.string(), ...FileIdentity, comparison: LibraryVisualComparisonSchema,
    related: z.array(FileIdentity.relativePath).max(8),
    nextCommand: z.strictObject({ name: z.literal('library.preview'), params: z.strictObject({
      candidates: z.tuple([z.strictObject({ root: z.string(), relativePath: FileIdentity.relativePath, expectedSource: FileIdentity.sourceVersion })]),
    }) }).optional() }).nullable(),
});


const SourceAvailability = z.enum(['cloud-only', 'unknown']);
const CloudFile = z.strictObject({ ...FileIdentity, availability: SourceAvailability.optional() });
const Picture = z.strictObject({ ...FileIdentity, availability: SourceAvailability.optional(), score: z.number().optional(), comparisons: z.array(LibraryVisualComparisonSchema).max(10).optional(), related: z.array(FileIdentity.relativePath).max(8) });
const CandidateIdentity = {
  ...FileIdentity, archiveEntry: z.string().min(1).max(32_767).optional(), libraryItemName: z.string().min(1).max(32_767),
};
export const FlaLibrarySymbolSchema = z.object({
  libraryItemName: CandidateIdentity.libraryItemName,
  displayName: z.string().optional(), location: z.enum(['stage', 'nested', 'unplaced', 'unknown']).optional(),
  stageOwner: z.string().optional(), parents: z.array(z.string()).optional(),
  scene: z.string().optional(), layer: z.string().optional(),
  frame: z.int().positive().optional(), occurrences: z.int().positive().optional(),
});
const SceneIndex = z.int().min(0).max(10_000);
const TimelineIdentity = { ...CandidateIdentity, libraryItemName: CandidateIdentity.libraryItemName.optional(),
  sourceTimelineIndex: SceneIndex.optional() };
const oneTimeline = (op: { libraryItemName?: string; sourceTimelineIndex?: number }) =>
  (op.sourceTimelineIndex !== undefined) !== (op.libraryItemName !== undefined);
const Candidate = z.strictObject({
  sourceTimelineIndex: SceneIndex.optional(),
  companions: z.array(z.strictObject(FileIdentity)).optional(),
  ...CandidateIdentity, ...FlaLibrarySymbolSchema.shape, code: z.string().regex(/^[A-F0-9]{8}$/u),
});
// Counts refer to unique source containers (or ZIP members) within this
// returned name-scan window, not its matching symbols or the whole library.
// Retained evidence belongs to the recorded version; no new media hashing or
// recognition is requested by browsing.
export const LibraryScanCoverageSchema = z.strictObject({
  unit: z.literal('source-window'),
  discovered: z.int().nonnegative(), parsed: z.int().nonnegative(),
  partial: z.int().nonnegative(), parseFailed: z.int().nonnegative(), unavailable: z.int().nonnegative(),
  visualObserved: z.int().nonnegative(), recognized: z.int().nonnegative(), actorTrialRecorded: z.int().nonnegative(),
  evidenceUnknown: z.int().nonnegative(), outsideWindow: z.enum(['none', 'unknown']),
  evidenceBasis: z.literal('retained-version-records'), currentActorVerification: z.literal('not-measured'),
});
export type LibraryScanCoverage = z.infer<typeof LibraryScanCoverageSchema>;
export const LibraryVisualProgressSchema = z.strictObject({
  unit: z.literal('picture-window'), discovered: z.int().nonnegative(), compared: z.int().nonnegative(),
  semanticCompared: z.int().nonnegative(), notCompared: z.int().nonnegative(), verificationUnknown: z.int().nonnegative(),
  outsideWindow: z.enum(['none', 'unknown']),
});

const Cursor = z.strictObject({
  fileOffset: z.int().nonnegative(), fileLimit: z.int().positive().optional(), offset: z.int().nonnegative().optional(),
});
const Selection = { jobId: z.uuid(), previewId: z.uuid() };
const ActorTrialIdentity = z.strictObject(CandidateIdentity);
export const ActorTrialRecordSchema = z.strictObject({ id: z.uuid(), source: ActorTrialIdentity,
  sourceDigest: z.hash('sha256'), jobId: z.uuid(), previewId: z.uuid(), sequenceId: z.uuid(),
  range: FlaFrameIntervalSchema, recordedAt: z.int().nonnegative(),
  outcome: z.enum(['rendered','render-failed','preview-failed']),
  importedFrom: z.uuid().optional(), // A portable historical claim, never a new native trial proof.
  fps: z.number().positive().optional(),
  feedback: z.array(z.strictObject({ note: z.string().trim().min(1).max(400), enteredBy: z.enum(['director','agent']),
    recordedAt: z.int().nonnegative() })).max(8),
});
export type ActorTrialRecord = z.infer<typeof ActorTrialRecordSchema>;
const ActorTrials = z.strictObject({ kind: z.literal('actor-trials'), items: z.array(ActorTrialRecordSchema.extend({
  version: z.enum(['current','needs-recheck']),
})).max(24), next: z.int().nonnegative().nullable() });

const MotionSubject = z.strictObject({
  occurrenceSymbol: z.string().min(1).max(500), sourceLayerName: z.string().min(1).max(500),
  sourceAddress: z.string().min(1).max(16_384), windowStart: z.int().nonnegative(), windowEnd: z.int().nonnegative(),
});
const LibraryClip = FlaFrameIntervalSchema.safeExtend({
  subject: MotionSubject.optional(), subjectOnly: z.literal(true).optional(),
}).refine(clip => !clip.subjectOnly || !!clip.subject);
export type FlaLibraryClip = z.infer<typeof LibraryClip>;
const ActorName = z.string().trim().min(1).max(100);
const Feedback = z.strictObject({
  actor: ActorName.nullable().optional(),
  preference: z.enum(['prefer', 'avoid']).nullable().optional(),
  decision: z.enum(['keep', 'locked', 'exclude', 'none']), favorite: z.boolean(), approved: z.boolean(),
  tags: z.array(z.string().trim().min(1).max(80)).max(32), note: z.string().trim().max(1000),
});
const OriginalSize = z.strictObject({ width: z.int().positive(), height: z.int().positive() });
export const ArsenalCardSchema = z.strictObject({
  id: z.uuid(), source: z.enum(['agent', 'director']), candidate: Candidate,
  approvedBy: z.enum(['agent', 'director', 'both']).optional(),
  legacyApproval: z.literal(true).optional(),
  frameIndex: z.int().nonnegative(), frameCount: z.int().positive(), originalSize: OriginalSize.optional(),
  // Historical native inspection, not a promise that current bytes can be edited.
  partEvidence: z.enum(['editable-parts-observed', 'whole-image-observed']).optional(), ...Feedback.shape,
});
const ArsenalHandoffPresentationPinsSchema = z.array(z.strictObject({
  id: z.uuid(), sourceVersion: Candidate.shape.sourceVersion, sourceDigest: z.hash('sha256'),
  frameIndex: z.int().nonnegative(), cardId: z.uuid().optional(),
})).max(12).refine(pins => new Set(pins.map(pin => pin.id)).size === pins.length);
export type ArsenalHandoffPresentationPins = z.infer<typeof ArsenalHandoffPresentationPinsSchema>;
// Assistant staging notes travel with one exact inspection, never with a
// similarly named shelf entry or an unverified source.
const CueText = z.string().trim().min(1).max(260);
export const ArsenalSceneCueSchema = z.strictObject({
  role: CueText, beat: CueText, tier: z.enum(['chain', 'alternate']),
  direction: z.enum(['faithful', 'performance', 'explore']).optional(),
  range: FlaFrameIntervalSchema.optional(),
  sounds: z.array(CueText).max(12).optional(), gaps: z.array(CueText).max(12).optional(),
});
export type ArsenalSceneCue = z.infer<typeof ArsenalSceneCueSchema>;
export const ArsenalInspectionHandoffSchema = z.strictObject({
  kind: z.literal('inspection-handoff'), batchId: z.uuid(),
  presentationBasis: z.literal('retained-receipt-metadata-only').optional(),
  cover: z.strictObject({ cardId: z.uuid(), pngBase64: z.base64() }).optional(),
  surveyRequirements: z.strictObject({
    evidenceBasis: z.literal('name-window-observation'),
    items: z.array(z.strictObject({ requirement: z.string().trim().min(1).max(260),
      status: z.enum(['name-observed', 'not-found-in-name-scope', 'unknown']) })).min(1).max(12),
  }).optional(),
  rows: z.array(z.strictObject({ id: z.uuid(), status: z.enum(['retained','pending','failed','unavailable']),
    reason: z.enum(['not-started','checking','inspection-failed','retain-unverified','source-unverified','restricted-or-outside','no-consumers']).optional(),
    candidate: Candidate.optional(), frameIndex: z.int().nonnegative().optional(), sourceDigest: z.hash('sha256').optional(), card: ArsenalCardSchema.optional(), cue: ArsenalSceneCueSchema.optional(),
  }).refine(row => Boolean(row.card) === (row.status === 'retained') &&
    (row.candidate ? row.frameIndex !== undefined && !!row.sourceDigest : row.frameIndex === undefined && !row.sourceDigest && !row.card && !row.cue))).max(12),
});
export type ArsenalInspectionHandoff = z.infer<typeof ArsenalInspectionHandoffSchema>;
const ShelfGroup = z.enum(['active', 'excluded', 'favorites', 'approved', 'director-approved', 'recommended', 'preferred', 'avoided', 'locked', 'all']);
const FilterText = z.string().trim().max(1000);
export const ArsenalFilterSchema = z.strictObject({ id: z.uuid(), group: ShelfGroup, query: FilterText });
export type ArsenalFilter = z.infer<typeof ArsenalFilterSchema>;
const CollectionMembership = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('dynamic') }),
  z.strictObject({ mode: z.literal('explicit'), ids: z.array(z.uuid()).min(1).max(48) }),
]);
export const ArsenalCollectionSchema = z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(120),
  group: ShelfGroup, query: FilterText });
export const ArsenalCollectionActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('collections') }),
  z.strictObject({ type: z.literal('collection-create'), ...ArsenalCollectionSchema.omit({ id: true }).shape, membership: CollectionMembership }),
  z.strictObject({ type: z.literal('collection-add'), id: z.uuid(), membership: CollectionMembership }),
  z.strictObject({ type: z.literal('collection-read'), id: z.uuid(), offset: z.int().nonnegative().optional() }),
]);
export type ArsenalCollectionAction = z.infer<typeof ArsenalCollectionActionSchema>;
export const ArsenalCollectionResultSchema = z.strictObject({ kind: z.literal('collections'),
  collections: z.array(ArsenalCollectionSchema).max(96), next: z.int().nonnegative().nullable(),
  selected: ArsenalCollectionSchema.optional(), rows: z.array(z.strictObject({
    root: z.string().min(1).max(4096), currentRoot: z.boolean(), card: ArsenalCardSchema,
    explicit: z.boolean(), dynamic: z.boolean(),
  })).max(48),
});
export type ArsenalCollectionResult = z.infer<typeof ArsenalCollectionResultSchema>;

const TransferCardIssue = z.strictObject({
  id: z.uuid(), relativePath: FileIdentity.relativePath, name: CandidateIdentity.libraryItemName,
  archiveEntry: CandidateIdentity.archiveEntry, reason: z.enum(['missing', 'changed', 'conflicts', 'unverified']),
  frameIndex: z.int().nonnegative().optional(),
  conflict: z.enum(['incoming-actor', 'target-actor', 'existing-actor', 'duplicate-frame']).optional(),
  incomingActor: ActorName.nullable().optional(), localActor: ActorName.nullable().optional(),
});
const TransferLinkIssue = z.strictObject({
  reason: z.literal('conflicts'), conflict: z.enum(['link-state', 'link-notes', 'link-local', 'dossier-local', 'author-local']),
  relativePath: FileIdentity.relativePath, archiveEntry: CandidateIdentity.archiveEntry,
  companionPath: FileIdentity.relativePath, records: z.int().positive(),
});
export type ArsenalTransferLinkIssue = z.infer<typeof TransferLinkIssue>;
const DossierValue = z.union([z.string().trim().min(1).max(400), z.number().finite()]);
export const ArsenalTransferReportSchema = z.strictObject({
  total: z.int().nonnegative(), matched: z.int().nonnegative(), added: z.int().nonnegative(), existing: z.int().nonnegative(),
  missing: z.int().nonnegative(), changed: z.int().nonnegative(), conflicts: z.int().nonnegative(), unverified: z.int().nonnegative(),
  detached: z.int().nonnegative(), damaged: z.int().nonnegative(), filters: z.int().nonnegative(), bytes: z.int().nonnegative(),
  sourceVersion: z.string().max(256).optional(),
  destinationVersion: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  knowledge: z.strictObject({
    actorHistory: z.int().nonnegative(), taxonomy: z.int().nonnegative(), links: z.int().nonnegative(),
    trials: z.int().nonnegative(), suggestions: z.int().nonnegative(),
    dossiers: z.int().nonnegative().optional(), authorNotes: z.int().nonnegative().optional(),
    added: z.int().nonnegative(), existing: z.int().nonnegative(), pending: z.int().nonnegative(),
    conflicts: z.int().nonnegative(), damaged: z.int().nonnegative(),
    conflictingPairs: z.int().nonnegative().optional(),
  }).optional(),
  knowledgeDossiers: z.strictObject({ total: z.int().nonnegative(), samples: z.array(z.strictObject({
    id: z.hash('sha256'), relativePath: FileIdentity.relativePath, archiveEntry: CandidateIdentity.archiveEntry,
    sourceDigest: z.hash('sha256'), category: z.string(), field: z.string(), records: z.int().positive(),
    // Only the explicitly selected, verified field. Never expose private notes.
    comparison: z.strictObject({ priorId: z.uuid(), local: DossierValue, incoming: z.array(DossierValue).min(1).max(64) }).optional(),
    // Present only after explicit handoff selection, with [] for omitted
    // chains. Preview includes the entire outgoing semantic history, not notes.
    handoffValues: z.array(z.strictObject({
      value: DossierValue,
      basis: z.enum(['observed', 'trial-reported']), enteredBy: z.enum(['director', 'agent']),
      recordedAt: z.int().nonnegative(),
    })).max(64).optional(),
  })).max(48) }).optional(),
  knowledgeSources: z.strictObject({ total: z.int().nonnegative(), samples: z.array(z.strictObject({
    relativePath: FileIdentity.relativePath, archiveEntry: CandidateIdentity.archiveEntry,
    availability: z.enum(['verified', 'pending', 'not-checked']).optional(),
    rights: z.literal('separate-authorization').optional(),
  })).max(48) }).optional(),
  issues: z.array(z.union([TransferCardIssue, TransferLinkIssue])).max(48),
  samples: z.array(z.strictObject({ id: z.uuid(), relativePath: FileIdentity.relativePath,
    name: CandidateIdentity.libraryItemName, frameIndex: z.int().nonnegative() })).max(48),
  next: z.int().nonnegative().nullable(),
});
export type ArsenalTransferReport = z.infer<typeof ArsenalTransferReportSchema>;
export const ArsenalTaxonomyMappingSchema = z.strictObject({ id: z.uuid(),
  category: z.string().trim().min(1).max(80), term: z.string().trim().min(1).max(80),
  relation: z.enum(['synonym', 'related']),
});
export type ArsenalTaxonomyMapping = z.infer<typeof ArsenalTaxonomyMappingSchema>;
const TaxonomyLookup = z.enum(['literal', 'synonym', 'related']);
const VariantPurpose = z.enum(['cover', 'edit']);
const VariantMember = ArsenalCardSchema.pick({ id: true, candidate: true, frameIndex: true, frameCount: true, originalSize: true, partEvidence: true });
const VariantPair = z.tuple([z.uuid(), z.uuid()]).refine(pair => pair[0] !== pair[1]);
export const ArsenalVariantComparisonSchema = z.strictObject({ purpose: VariantPurpose,
  groups: z.array(z.strictObject({
    basis: z.enum(['same-recorded-frame', 'recorded-frame', 'unverified']),
    sourceSha256: z.hash('sha256').optional(),
    members: z.array(VariantMember).min(1).max(48),
    reason: z.enum(['recorded-size', 'whole-image-observed-size', 'whole-image-observed-size-unverified', 'size-unverified', 'editable-parts-unverified', 'editable-parts-observed', 'source-identity-unverified']),
    preferredIds: z.array(z.uuid()).max(48),
  })).max(48),
  similarGroups: z.array(z.strictObject({
    members: z.array(VariantMember).min(2).max(48),
    basis: z.literal('retained-cover-hypothesis'),
    reasons: z.array(z.enum(['appearance', 'recolor-possible', 'parts-variant-possible'])).min(1).max(3),
    reason: z.enum(['recorded-size', 'whole-image-observed-size', 'whole-image-observed-size-unverified', 'size-unverified', 'editable-parts-observed', 'editable-parts-unverified']),
    preferredIds: z.array(z.uuid()).max(48),
  })).max(24).optional(),
  // A read-only comparison of already retained exact byte versions; no
  // current-source or semantic identity verification is implied.
  actorLinks: z.strictObject({
    basis: z.literal('selected-historical-records'), comparedPairs: z.int().nonnegative(),
    unknownPairs: z.int().nonnegative(), omitted: z.int().nonnegative(),
    rows: z.array(z.strictObject({
      members: z.tuple([VariantMember.extend({ sourceSha256: z.hash('sha256'), actor: ActorName.optional() }),
        VariantMember.extend({ sourceSha256: z.hash('sha256'), actor: ActorName.optional() })]),
      status: z.enum(['recorded-same-assignment','recorded-conflict','name-visual-conflict','hypothesis','unknown']),
      name: z.enum(['same-authored-name','same-leaf-different-path','different-name']),
      structure: z.enum(['same-recorded-class','different-recorded-class','unknown']),
      visual: z.enum(['similar-retained-cover','different-retained-cover','unknown']),
      variantSeparated: z.boolean(),
    })).max(12),
  }).optional(),
  separated: z.array(VariantPair).max(1128).optional(),
});
export type ArsenalVariantComparison = z.infer<typeof ArsenalVariantComparisonSchema>;
export const ArsenalActorCorrectionSchema = z.strictObject({
  before: ActorName.nullable(), after: ActorName.nullable(), source: z.enum(['director', 'agent']),
  reason: z.string().trim().min(1).max(400).optional(), at: z.iso.datetime(),
  candidate: z.strictObject({ ...CandidateIdentity, sourceTimelineIndex: SceneIndex.optional() }),
  sourceSha256: z.hash('sha256').optional(), frameIndex: z.int().nonnegative(),
});
export type ArsenalActorCorrection = z.infer<typeof ArsenalActorCorrectionSchema>;
const Patch = z.strictObject({ id: z.uuid(), change: Feedback.partial(), expected: Feedback.partial().optional(),
  actorReason: ArsenalActorCorrectionSchema.shape.reason });
// A companion is a suggested file relation, not proof of matching content.
export const ArsenalMaterialIdentity = z.strictObject({ ...FileIdentity,
  archiveEntry: CandidateIdentity.archiveEntry });
const MaterialCompanion = z.strictObject(FileIdentity);
export const ArsenalAuthorField = z.enum(['author','source','license','rights','classification','structure','catalog']);
export type ArsenalAuthorField = z.infer<typeof ArsenalAuthorField>;
const AuthorValue = z.string().trim().min(1).max(400);
const AuthorDigest = z.hash('sha256');
const AuthorClaim = z.strictObject({ field: ArsenalAuthorField, value: AuthorValue, manual: z.boolean() });
const AuthorDocument = MaterialCompanion.extend({ sha256: AuthorDigest, text: z.string().max(65_536),
  scope: z.enum(['same-stem','directory','confirmed']), claims: z.array(AuthorClaim).max(64) });

export const ArsenalRelatedScopeSchema = z.strictObject({ projectRoot: z.string().min(1).max(32_767), projectId: z.uuid(),
  openInstanceId: z.int().nonnegative(), revision: z.int().nonnegative(), shotId: z.uuid() });
export type ArsenalRelatedScope = z.infer<typeof ArsenalRelatedScopeSchema>;
export const ArsenalActorWorkScopeSchema = ArsenalRelatedScopeSchema.omit({ shotId: true });
export type ArsenalActorWorkScope = z.infer<typeof ArsenalActorWorkScopeSchema>;
const ActorWorkRole = z.strictObject({ id: z.uuid(), name: z.string(), voiceCount: z.int().nonnegative(), voices: z.array(z.strictObject({
  id: z.uuid(), name: z.string(),
})).max(24) });
const ActorWorkReport = z.strictObject({ kind: z.literal('actor-work'), selectedSourceDigest: z.hash('sha256').optional(), projectId: z.uuid(), projectName: z.string(), supportsBinding: z.boolean(),
  handoffs: z.array(BundleLinkSummary).optional(),
  roles: z.array(ActorWorkRole).max(48), next: z.int().nonnegative().nullable(),
  undoMapping: z.uuid().optional(), relocatedMapping: z.literal(true).optional(),
  mapping: z.strictObject({ id: z.uuid(), characterId: z.uuid(), role: ActorWorkRole.optional(), sourceVersion: FileIdentity.sourceVersion, sourceDigest: z.hash('sha256'),
    status: z.enum(['current','needs-recheck','missing-role']) }).optional(),
});

const RelatedOrigin = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('author'), document: MaterialCompanion, documentDigest: AuthorDigest, quote: AuthorValue }),
  z.strictObject({ kind: z.literal('suggestion'), reason: AuthorValue }),
  z.strictObject({ kind: z.literal('used'), scope: ArsenalRelatedScopeSchema }),
]);
export const ArsenalRelatedUseSchema = z.strictObject({ projectId: z.uuid(), shotId: z.uuid(), revision: z.int().nonnegative(),
  sourceAssetId: z.uuid(), targetAssetId: z.uuid(), sourceObjectId: z.uuid(), targetObjectId: z.uuid() });
export type ArsenalRelatedUse = z.infer<typeof ArsenalRelatedUseSchema>;
const RelatedRecord = z.strictObject({ id: z.uuid(), target: ArsenalMaterialIdentity,
  origin: z.enum(['author','suggestion','used']), status: z.enum(['available','unavailable','rejected']),
  author: z.strictObject({ ...FileIdentity, sha256: AuthorDigest, quote: AuthorValue }).optional(),
  reason: AuthorValue.optional(), use: ArsenalRelatedUseSchema.optional() });

export const ArsenalDossierCategory = z.enum(['scene','building','prop','mount','effect','audio','action']);
export type ArsenalDossierCategory = z.infer<typeof ArsenalDossierCategory>;
export const ArsenalDossierField = z.enum(['usage','space','entry','structure','seatHeightPx','support','actor','orientation',
  'trigger','durationMs','conditions','startPose','endPose']);
export type ArsenalDossierField = z.infer<typeof ArsenalDossierField>;
export const arsenalDossierFields: Record<ArsenalDossierCategory, readonly ArsenalDossierField[]> = {
  scene: ['usage','space','entry','orientation'], building: ['usage','entry','structure','orientation'],
  prop: ['usage','seatHeightPx','support','actor','orientation'], mount: ['usage','seatHeightPx','orientation','actor','support'],
  effect: ['usage','trigger','durationMs','conditions'], audio: ['usage','durationMs','conditions'],
  action: ['usage','startPose','endPose','orientation','durationMs'],
};
const DossierEntry = z.strictObject({ field: ArsenalDossierField, value: z.union([AuthorValue, z.number().finite()]) }).superRefine((row, ctx) => {
  const valid = row.field === 'seatHeightPx' ? typeof row.value === 'number' && row.value >= 0 && row.value <= 32767
    : row.field === 'durationMs' ? typeof row.value === 'number' && Number.isSafeInteger(row.value) && row.value > 0 && row.value <= 86_400_000
    : row.field === 'orientation' ? typeof row.value === 'string' && ['front','back','left','right','other'].includes(row.value)
    : typeof row.value === 'string';
  if (!valid) ctx.addIssue({ code: 'custom', message: 'Invalid dossier field value.' });
});
export type ArsenalDossierEntry = z.infer<typeof DossierEntry>;
export const ArsenalDossierRecordSchema = z.strictObject({ id: z.uuid(), entry: DossierEntry, basis: z.enum(['observed','trial-reported']),
  note: AuthorValue, enteredBy: z.enum(['director','agent']), recordedAt: z.int().nonnegative(), priorId: z.uuid().optional(),
  relatedUseId: z.uuid().optional(), useEvidence: z.enum(['saved-co-use','unavailable']).optional() });

const ComparisonTarget = z.strictObject({ libraryItemName: CandidateIdentity.libraryItemName.optional(),
  sourceTimelineIndex: SceneIndex.optional(), frameIndex: z.int().nonnegative(), frameCount: z.int().positive(),
}).refine(t => oneTimeline(t) && t.frameIndex < t.frameCount);
export const MaterialComparison = z.strictObject({ target: ComparisonTarget, companionTimeMs: z.number().nonnegative().optional(),
  text: z.string().trim().min(1).max(400) });
export const ArsenalMaterialActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('material-links'), anchor: ArsenalMaterialIdentity, offset: z.int().nonnegative().optional(),
    comparisonOffset: z.int().nonnegative().optional() }),
  z.strictObject({ type: z.literal('material-description'), file: MaterialCompanion }),
  z.strictObject({ type: z.literal('material-dossier'), anchor: ArsenalMaterialIdentity, category: ArsenalDossierCategory }),
  z.strictObject({ type: z.literal('material-dossier-record'), anchor: ArsenalMaterialIdentity, category: ArsenalDossierCategory,
    entry: DossierEntry, basis: z.enum(['observed','trial-reported']), note: AuthorValue, priorId: z.uuid().optional(),
    relatedUseId: z.uuid().optional() }).refine(row => arsenalDossierFields[row.category].includes(row.entry.field) &&
      (!row.relatedUseId || row.basis === 'trial-reported')),
  z.strictObject({ type: z.literal('material-related'), anchor: ArsenalMaterialIdentity }),
  z.strictObject({ type: z.literal('material-related-discover'), anchor: ArsenalMaterialIdentity }),
  z.strictObject({ type: z.literal('material-related-target'), anchor: ArsenalMaterialIdentity, relativePath: FileIdentity.relativePath }),
  z.strictObject({ type: z.literal('material-related-add'), anchor: ArsenalMaterialIdentity, target: ArsenalMaterialIdentity, origin: RelatedOrigin }),
  z.strictObject({ type: z.literal('material-related-reject'), anchor: ArsenalMaterialIdentity, id: z.uuid(), rejected: z.boolean() }),
  z.strictObject({ type: z.literal('material-author'), anchor: ArsenalMaterialIdentity }),
  z.strictObject({ type: z.literal('material-author-record'), anchor: ArsenalMaterialIdentity, document: MaterialCompanion,
    documentDigest: AuthorDigest, field: ArsenalAuthorField, value: AuthorValue }),
  z.strictObject({ type: z.literal('material-note'), source: ArsenalMaterialIdentity, companion: MaterialCompanion,
    ...Selection, companionDigest: z.string().regex(/^[0-9a-f]{64}$/u), companionTimeMs: MaterialComparison.shape.companionTimeMs, text: MaterialComparison.shape.text }),
  z.strictObject({ type: z.literal('material-detach'), source: ArsenalMaterialIdentity, companion: MaterialCompanion }),
  z.strictObject({ type: z.literal('material-attach'), source: ArsenalMaterialIdentity, companion: MaterialCompanion }),
]);
export type ArsenalMaterialAction = z.infer<typeof ArsenalMaterialActionSchema>;
export type ArsenalMaterialFile = z.infer<typeof ArsenalMaterialIdentity>;
export const ArsenalMaterialResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('material-links'), materials: z.array(ArsenalMaterialIdentity.extend({
    kind: z.enum(['source', 'preview', 'description']), detached: z.boolean(),
    comparisons: z.array(MaterialComparison).max(8), nextComparisonOffset: z.int().nonnegative().optional(),
  })).max(48), next: z.int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('material-description'), text: z.string().max(65_536) }),
  z.strictObject({ kind: z.literal('material-dossier-recorded') }),
  z.strictObject({ kind: z.literal('material-dossier'), category: ArsenalDossierCategory, previousVersionRecords: z.int().nonnegative(),
    previous: z.array(z.strictObject({ sourceVersion: FileIdentity.sourceVersion, sourceDigest: AuthorDigest, record: ArsenalDossierRecordSchema })).max(16),
    fields: z.array(z.strictObject({ field: ArsenalDossierField, status: z.enum(['unknown','observed','trial-reported']),
      current: ArsenalDossierRecordSchema.optional(), history: z.array(ArsenalDossierRecordSchema).max(64) })).max(5) }),
  z.strictObject({ kind: z.literal('material-related'), items: z.array(RelatedRecord).max(48), incomplete: z.boolean() }),
  z.strictObject({ kind: z.literal('material-related-target'), target: ArsenalMaterialIdentity }),
  z.strictObject({ kind: z.literal('material-related-recorded') }),
  z.strictObject({ kind: z.literal('material-author-recorded') }),
  z.strictObject({ kind: z.literal('material-author'), documents: z.array(AuthorDocument).max(8), incomplete: z.boolean(),
    fields: z.array(z.strictObject({ field: ArsenalAuthorField, status: z.enum(['reported','unknown']),
      value: AuthorValue.optional(), reason: z.enum(['missing','conflict','incomplete']).optional() })).length(7) }),
]);
export const ArsenalShelfActionSchema = z.discriminatedUnion('type', [
  ...ArsenalMaterialActionSchema.options, ...ArsenalCollectionActionSchema.options,
  z.strictObject({ type: z.literal('access') }),
  z.strictObject({ type: z.literal('list'), group: ShelfGroup.optional(), query: FilterText.optional(),
    offset: z.int().nonnegative().optional(), lookup: TaxonomyLookup.optional() }),
  z.strictObject({ type: z.literal('taxonomy-add'), mapping: ArsenalTaxonomyMappingSchema.omit({ id: true }) }),
  z.strictObject({ type: z.literal('taxonomy-remove'), id: z.uuid() }),
  z.strictObject({ type: z.literal('save-filter'), group: ShelfGroup, query: FilterText.min(1) }),
  z.strictObject({ type: z.literal('remove-filter'), id: z.uuid() }),
  z.strictObject({ type: z.literal('actor-work'), anchor: ActorTrialIdentity, scope: ArsenalActorWorkScopeSchema, offset: z.int().nonnegative().optional() }),
  z.strictObject({ type: z.literal('actor-work-bind'), replaceMapping: z.uuid().optional(), anchor: ActorTrialIdentity, scope: ArsenalActorWorkScopeSchema, characterId: z.uuid(), ...Selection }),
  z.strictObject({ type: z.literal('actor-work-detach'), undoUpdate: z.uuid().optional(), anchor: ActorTrialIdentity, scope: ArsenalActorWorkScopeSchema, id: z.uuid() }),
  z.strictObject({ type: z.literal('actor-trials'), anchor: ActorTrialIdentity, offset: z.int().nonnegative().optional() }),
  z.strictObject({ type: z.literal('actor-trial-feedback'), anchor: ActorTrialIdentity, id: z.uuid(), note: z.string().trim().min(1).max(400) }),
  z.strictObject({ type: z.literal('actor-impact'), ids: z.array(z.uuid()).min(1).max(48), includeHistory: z.boolean().optional() }),
  z.strictObject({ type: z.literal('variant-groups'), ids: z.array(z.uuid()).min(1).max(48), purpose: VariantPurpose }),
  z.strictObject({ type: z.literal('variant-separate'), ids: VariantPair, separated: z.boolean() }),
  z.strictObject({ type: z.literal('batch'), edits: z.array(Patch).min(1).max(48) }),
  z.strictObject({ type: z.literal('actor-undo'), receipt: z.uuid() }),
  z.strictObject({ type: z.literal('cover'), id: z.uuid() }),
  z.strictObject({ type: z.literal('reconnect'), id: z.uuid(),
    relativePath: FileIdentity.relativePath.optional(), sourceVersion: FileIdentity.sourceVersion.optional() }),
  z.strictObject({ type: z.literal('keep'), ...Selection }),
  z.strictObject({ type: z.literal('edit'), ...Patch.shape }),
]);
export function shelfSymbolKey(source: Pick<ArsenalCard['candidate'], 'relativePath' | 'sourceVersion' | 'archiveEntry' | 'sourceTimelineIndex'>, name: string) {
  return JSON.stringify([source.relativePath, source.archiveEntry ?? null, source.sourceVersion, source.sourceTimelineIndex ?? name]);
}
export type ArsenalCard = z.infer<typeof ArsenalCardSchema>;

// The picker and the people endorsing a choice can be different.
export function shelfApproval(card: ArsenalCard, source: ArsenalCard['source']) {
  return card.approved && (card.approvedBy === source || card.approvedBy === 'both');
}
export type ArsenalShelfAction = z.infer<typeof ArsenalShelfActionSchema>;
const Mode = z.enum(['snapshot', 'sequence', 'graphic', 'definition']);
const GraphicUnitId = FlaGraphicInstanceCommitRequestSchema.shape.plan.shape.unitId;
export const ArsenalProfileSchema = z.strictObject({
  kind: z.literal('profile'), label: z.string(), assigned: z.boolean().optional(), recordedAssignment: z.literal(true).optional(),
  selectedAssignmentVerified: z.literal(true).optional(), total: z.int().positive(),
  purpose: z.enum(['same','variant']).optional(), rankingBasis: z.enum(['exact-selected-first','different-author-name-first']).optional(),
  items: z.array(Candidate.extend({ variant: z.string(), parts: z.array(z.string()).optional() })).max(24),
  next: z.int().nonnegative().nullable(),
});
export type ArsenalProfile = z.infer<typeof ArsenalProfileSchema>;
export const LibraryMediaSelection = z.strictObject({ ...FileIdentity, referenceRange: ReferenceMediaRangeSchema.optional() });
const LibraryMediaKind = z.enum(['video', 'audio', 'psd', 'sequence']);
export const LibraryMediaItem = z.object({ ...FileIdentity, availability: SourceAvailability.optional(), kind: LibraryMediaKind,
  related: z.array(FileIdentity.relativePath).max(8).optional(), sequence: ImageSequenceSummary.optional() });
const PsdPreview = z.object({
  layers: z.array(z.object({
    layerPath: PsdLayerPathSchema, name: z.string(), groups: z.array(z.string()),
    left: z.int().nonnegative(), top: z.int().nonnegative(), width: z.int().positive(), height: z.int().positive(),
    pngBase64: z.base64(),
  })).min(1).max(48),
  omitted: z.array(z.object({ name: z.string(), reason: z.string() })),
});
const MediaPreviewFrame = z.union([
  z.strictObject({ pngBase64: z.base64(), durationMs: z.number().positive() }),
  z.strictObject({ webpBase64: z.base64(), durationMs: z.number().positive() }),
]);
export type MediaPreviewFrame = z.infer<typeof MediaPreviewFrame>;
export const LibraryVideoEvidenceSchema = z.strictObject({
  range: z.strictObject({ startMs: z.number().nonnegative(), endMs: z.number().positive() })
    .refine(range => range.endMs > range.startMs),
  hasAudio: z.boolean(),
  alphaTagged: z.boolean().optional(),
  sample: z.strictObject({ pixels: z.int().positive(), transparent: z.int().nonnegative(), translucent: z.int().nonnegative(),
    greenDominantOpaque: z.int().nonnegative() }).optional(),
});
export const LibraryVideoCueSchema = z.enum(['movement', 'shot-change', 'analysis']);
const videoFraction = z.number().min(0).max(1);
export const VideoMotionFrameSchema = z.strictObject({
  startMs: z.number().nonnegative(), endMs: z.number().positive(),
  changed: videoFraction.optional(), green: videoFraction.optional(), alpha: videoFraction.optional(),
  cut: z.boolean().optional(),
  // Screen-space shifts of the background, independent of camera interpretation.
  background: z.strictObject({ x: z.number(), y: z.number(), scale: z.number().positive() }).optional(),
  // Centroid of moving pixels and displacement left after background alignment.
  subject: z.strictObject({ x: videoFraction, y: videoFraction, dx: z.number(), dy: z.number() }).optional(),
});
export type VideoMotionFrame = z.infer<typeof VideoMotionFrameSchema>;
export const LibraryVideoCueResultSchema = z.strictObject({
  cue: LibraryVideoCueSchema,
  status: z.enum(['observed', 'no-observed-cue', 'unknown']),
  frames: z.array(VideoMotionFrameSchema).max(1200).optional(),
  candidates: z.array(z.strictObject({ range: ReferenceMediaRangeSchema, changedFraction: z.number().min(0).max(1) })).max(12),
});
export const LibraryAudioComparisonSchema = z.strictObject({
  item: LibraryMediaItem, audioSourceVersion: FileIdentity.sourceVersion, range: ReferenceMediaRangeSchema, distance: z.number().min(0).max(1),
});
export const LibraryMediaPreview = z.object({
  videoCueResult: LibraryVideoCueResultSchema.optional(),
  audioSourceVersion: z.string().min(1).max(256).optional(),
  videoSourceVersion: z.string().min(1).max(256).optional(), videoEvidence: LibraryVideoEvidenceSchema.optional(),
  animatedImage: z.enum(['apng', 'webp']).optional(),
  playCount: z.int().nonnegative().optional(),
  motionFrames: z.array(MediaPreviewFrame).min(1).max(120).optional(),
  sequence: ImageSequencePage.optional(),
  psd: PsdPreview.optional(),
  previewRange: ReferenceMediaRangeSchema.optional(),
  motionBase64: z.base64().optional(), motionDurationMs: z.int().positive().optional(), motionMimeType: z.literal('video/webm').optional(),
  pngBase64: z.base64().optional(), audioBase64: z.base64().optional(), mimeType: z.string().optional(),
  sourceMimeType: z.string().optional(),
  durationMs: z.int().positive().optional(), frameCount: z.int().positive().optional(),
  width: z.int().positive().optional(), height: z.int().positive().optional(), hasAudio: z.boolean().optional(),
  reason: z.string().optional(),
});
const AgentSourcePreferences = z.strictObject({ sourcePriority: z.int().min(-100).max(100).optional(),
  externalAnalysis: z.boolean().optional() });
export type ArsenalAgentSourcePreferences = z.infer<typeof AgentSourcePreferences>;
const AgentAccess = AgentSourcePreferences.extend({ level: z.int().min(1).max(5), projectId: z.uuid().optional(),
  visualRemaining: z.int().nonnegative().nullable().optional() });
export type ArsenalAgentAccess = z.infer<typeof AgentAccess>;
const MotionCompareRequest = z.strictObject({ ...TimelineIdentity, expectedDigest: z.hash('sha256'),
  frameIndex: z.int().nonnegative(), frameCount: z.int().positive() })
  .refine(oneTimeline).refine(row => row.frameIndex < row.frameCount);

export const FlaLibraryOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('retrieve-source'), ...FileIdentity }),
  z.strictObject({ kind: z.literal('media'), search: z.string().trim().max(260),
    filter: LibraryMediaKind.optional(), offset: z.int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('audio-similar'), reference: z.strictObject({ ...FileIdentity, range: ReferenceMediaRangeSchema }),
    candidates: z.array(z.strictObject(FileIdentity)).min(1).max(12) })
    .refine(row => /:sha256:[0-9a-f]{64}$/u.test(row.reference.sourceVersion) &&
      row.reference.range.endMs - row.reference.range.startMs <= 20_000 &&
      new Set(row.candidates.map(item => item.relativePath)).size === row.candidates.length &&
      !row.candidates.some(item => item.relativePath === row.reference.relativePath)),
  z.strictObject({ kind: z.literal('audio-purpose'), purpose: z.string().trim().min(1).max(260),
    candidates: z.array(z.strictObject(FileIdentity)).min(1).max(12) })
    .refine(row => new Set(row.candidates.map(item => item.relativePath)).size === row.candidates.length),
  LibraryMediaSelection.extend({ kind: z.literal('media-preview'), verifyVideo: z.literal(true).optional(), videoCue: LibraryVideoCueSchema.optional(), verifyAudio: z.literal(true).optional(), sequence: ImageSequenceWindow.optional(), auditionRange: ReferenceMediaRangeSchema.optional(), motion: z.union([z.boolean(), z.enum(['with-audio', 'frames'])]).optional() }),
  z.strictObject({ kind: z.literal('agent-access'), scope: AgentAccess }),
  z.strictObject({ kind: z.literal('agent-source-preferences'), preferences: AgentSourcePreferences }),
  z.strictObject({ kind: z.literal('agent-preview'), allowed: z.boolean() }),
  z.strictObject({ kind: z.literal('shelf'), action: ArsenalShelfActionSchema }),
  z.strictObject({ kind: z.literal('inspection-handoff'), batchId: z.uuid(), coverId: z.uuid().optional(),
    presentationPins: ArsenalHandoffPresentationPinsSchema.optional() }).refine(op => !(op.coverId && op.presentationPins)),
  z.strictObject({ kind: z.literal('profile'), ...CandidateIdentity, code: Candidate.shape.code,
    includeLibrary: z.boolean().optional(), offset: z.int().nonnegative().optional(), purpose: z.enum(['same','variant']).optional() }),
  z.strictObject({ kind: z.literal('motion'), ...TimelineIdentity, position: z.number().min(0).max(1), expectedDigest: z.hash('sha256').optional() }).refine(oneTimeline),
  z.strictObject({ kind: z.literal('motion-compare'), candidates: z.tuple([MotionCompareRequest, MotionCompareRequest]) }),
  z.strictObject({ kind: z.literal('motion-stop') }),
  z.strictObject({ kind: z.literal('visual'), pathFilter: z.string().trim().max(260).optional(), text: z.string().trim().min(1).max(260).optional(),
    reference: z.strictObject({ ...FileIdentity, region: LibraryFrameRegion.optional() }).optional(),
    aspect: LibraryAspectSchema.optional(),
    contrast: z.array(LibraryVisualContrastSchema).min(2).max(8).optional(),
    references: z.array(LibraryPictureReferenceSchema).min(1).max(8).optional(), historyGuard: z.literal(true).optional(),
    pixels: z.instanceof(Uint8Array).refine(bytes => bytes.length === LIBRARY_FRAME_SIDE ** 2 * 4).optional(),
    fileOffset: z.int().nonnegative().optional() }).refine(op => !(op.pixels && op.reference) && (!op.references || (!op.pixels && !op.reference && !op.aspect && !op.contrast &&
      op.references.some(row => !row.avoid) && new Set(op.references.map(row => row.aspect + ':' + !!row.avoid)).size === op.references.length)) && (!op.contrast || (!!op.reference && !op.reference.region && !op.aspect &&
      op.contrast.some(row => !row.avoid) && op.contrast.some(row => row.avoid)))),
  z.strictObject({ kind: z.literal('editable-svg'), ...FileIdentity }),
  z.strictObject({ kind: z.literal('thumbnail'), ...FileIdentity, large: z.boolean().optional(), preferBitmap: z.boolean().optional(), historyGuard: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('history-check'), sources: z.array(LibraryHistorySourceSchema).max(112) }),
  z.strictObject({ kind: z.literal('search'), file: FileIdentity.relativePath.optional(), search: z.string().trim().max(260), pathFilter: z.string().trim().max(260).optional(), exactName: z.literal(true).optional(), includeLibrary: z.boolean().optional(),
    preservePreview: z.literal(true).optional(), scenes: z.boolean().optional(), cursor: Cursor.optional() }).refine(op => !(op.scenes && (op.includeLibrary || op.exactName)) && (!op.exactName || !!op.search.trim())),
  z.strictObject({ kind: z.literal('inspect'), ...TimelineIdentity, frameIndex: z.int().nonnegative().optional(), expectedDigest: z.hash('sha256').optional() }).refine(oneTimeline),
  z.strictObject({ kind: z.literal('companion'), ...Selection, ...FileIdentity }),
  z.strictObject({ kind: z.literal('frame'), ...Selection, frameIndex: z.int().nonnegative() }),
  z.strictObject({ kind: z.literal('motion-ranges'), ...Selection, cursor: FlaMotionCursorSchema.optional(),
    unitId: GraphicUnitId.optional() }).refine(op => !op.unitId || !op.cursor),
  z.strictObject({ kind: z.literal('rehearse'), ...Selection, clip: LibraryClip.optional() }),
  z.strictObject({ kind: z.literal('rehearsal-progress'), ...Selection }),
  z.strictObject({ kind: z.literal('rehearsal-stop'), ...Selection }),
  z.strictObject({ kind: z.literal('prepare'), ...Selection, mode: Mode, clip: LibraryClip.optional(),
    unitId: GraphicUnitId.optional(), pick: FlaPartPickSchema.optional() })
    .refine(op => (!op.clip || op.mode === 'sequence') && (!op.unitId || op.mode === 'graphic') &&
      (!op.pick || op.mode === 'graphic' && !op.unitId)),
  z.strictObject({ kind: z.literal('cancel'), jobId: z.uuid().optional() }),
]);

const snapshot = FlaStaticSnapshotCommitRequestSchema.shape;
const sequence = FlaFrameSequenceCommitRequestSchema.shape;
export const FlaLibrarySequenceManifestSchema = z.strictObject({
  sessionId: sequence.sessionId, source: sequence.source, range: sequence.range, sequence: sequence.sequence,
});
const Prepared = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('snapshot'), sessionId: z.uuid(), confirmedPreviewRequestId: z.uuid(),
    source: snapshot.source, target: snapshot.target, preview: snapshot.preview }),
  z.strictObject({ mode: z.literal('sequence'), manifest: FlaLibrarySequenceManifestSchema }),
  z.strictObject({ mode: z.literal('graphic'), plan: FlaGraphicInstanceCommitRequestSchema.shape.plan }),
  z.strictObject({ mode: z.literal('definition'), plan: FlaGraphicInstanceCommitRequestSchema.shape.plan }),
]);
const extent = { width: z.number().positive(), height: z.number().positive() };
const Rehearsal = z.strictObject({
  kind: z.literal('rehearsal'), receipt: z.enum(['recorded','unavailable']).optional(), sequenceId: z.uuid(), fps: z.number().positive(), canvas: z.strictObject(extent),
  frames: z.array(z.strictObject({
    frameIndex: z.int().nonnegative(), x: z.number(), y: z.number(), ...extent, pngBase64: z.base64(),
  })).nonempty(),
});
export type ArsenalRehearsal = z.infer<typeof Rehearsal>;
const CoverData = { pngBase64: z.base64(), frameCount: LibraryMediaPreview.shape.frameCount,
  durationMs: LibraryMediaPreview.shape.durationMs, playCount: LibraryMediaPreview.shape.playCount,
  animatedImage: LibraryMediaPreview.shape.animatedImage,
  sourceMimeType: LibraryMediaPreview.shape.sourceMimeType, width: LibraryMediaPreview.shape.width, height: LibraryMediaPreview.shape.height };
export const LibraryVisualExecutionSchema = z.strictObject({
  requestedDevice: z.enum(['cpu', 'gpu-preferred']),
  configuredProvider: z.enum(['cpu', 'dml']).nullable(), physicalDeviceVerified: z.literal(false), gpuFallback: z.boolean(),
});
export const LibraryVisualLimitationSchema = z.enum(['IMAGE_MODEL_FAILED', 'TEXT_MODEL_FAILED', 'TEXT_MODEL_UNAVAILABLE',
  'LOW_DISK_VISUAL_PAUSED', 'VISUAL_WORKLOAD_PAUSED']);
const MotionSample = z.strictObject({ kind: z.literal('motion'), frameIndex: z.int().nonnegative(), frameCount: z.int().positive(),
  sourceRect: z.strictObject({ x: z.number(), y: z.number(), ...extent }).optional(),
  parts: z.array(z.strictObject({ path: z.string().max(500), matrix: BitmapSkinAffineMatrixSchema })).max(64).optional(),
  heldSpan: z.literal(true).optional(),
  fps: z.number().positive().optional(), originalSize: OriginalSize.optional(), pngBase64: z.base64() });
export const FlaLibraryResultSchema = z.discriminatedUnion('kind', [
  ArsenalProfileSchema, Rehearsal, ActorTrials, ArsenalCollectionResultSchema, ActorWorkReport, ...ArsenalMaterialResultSchema.options,
  z.strictObject({ kind: z.literal('motion-ranges'), next: FlaMotionCursorSchema.optional(), items: z.array(z.strictObject({
    subject: MotionSubject, startFrameIndex: z.int().nonnegative(), endFrameIndex: z.int().nonnegative(),
    turns: z.array(z.int().nonnegative()), keyframes: z.array(z.int().nonnegative()), pathLength: z.number().nonnegative(),
  })).max(12) }),
  z.strictObject({ kind: z.literal('source-retrieved'), ...FileIdentity }),
  z.strictObject({ kind: z.literal('media'), items: z.array(LibraryMediaItem).max(48), skipped: z.int().nonnegative(), next: z.int().nonnegative().nullable() }),
  z.strictObject({ kind: z.literal('audio-similar'), results: z.array(LibraryAudioComparisonSchema).max(12),
    requested: z.int().positive().max(12), skipped: z.int().nonnegative().max(12) }),
  z.strictObject({ kind: z.literal('audio-purpose'), results: z.array(z.strictObject({ item: LibraryMediaItem,
    basis: z.enum(['filename', 'recorded-usage']), usage: z.string().max(400).optional() })).max(12),
    requested: z.int().positive().max(12), skipped: z.int().nonnegative().max(12) }),
  z.strictObject({ kind: z.literal('media-preview'), ...LibraryMediaPreview.shape }),
  z.strictObject({ kind: z.literal('rehearsal-progress'), done: z.int().nonnegative(), total: z.int().positive() }),
  z.strictObject({ kind: z.literal('shelf'), offline: z.literal(true).optional(), items: z.array(ArsenalCardSchema).max(48), next: z.int().nonnegative().nullable(),
    agentAccess: AgentAccess.extend({ inherited: z.boolean() }).optional(),
    agentPreview: z.enum(['allowed', 'blocked', 'inherited']).optional(),
    variants: ArsenalVariantComparisonSchema.optional(),
    impact: z.array(z.strictObject({ id: z.uuid(), cards: z.int().positive(), confirmed: z.int().nonnegative(),
      sourceSha256: z.hash('sha256').optional(), identityConflict: z.literal(true).optional(),
      actorHistory: z.array(ArsenalActorCorrectionSchema).max(16).optional(), actorHistoryOmitted: z.int().nonnegative().optional() })).max(48).optional(),
    actorUndo: z.uuid().optional(),
    actors: z.array(z.strictObject({ label: ActorName, count: z.int().positive() })).optional(),
    filters: z.array(ArsenalFilterSchema).optional(), taxonomy: z.array(ArsenalTaxonomyMappingSchema).max(128).optional(),
    expansions: z.array(z.string().max(80)).max(128).optional(), skipped: z.array(z.uuid()).max(48).optional() }),
  MotionSample,
  z.strictObject({ kind: z.literal('motion-compare'), samples: z.tuple([MotionSample.nullable(), MotionSample.nullable()]) }),
  z.strictObject({ kind: z.literal('pictures'), method: z.enum(['browse', 'filename', 'color-layout', 'chinese-clip-vit-b-16']),
    modelVersion: z.hash('sha256').optional(), textModelVersion: z.hash('sha256').optional(),
    execution: LibraryVisualExecutionSchema.optional(), elapsedMs: z.int().nonnegative().optional(), reusedFiles: z.int().nonnegative().optional(),
    limitations: z.array(LibraryVisualLimitationSchema).optional(),
    partSuggestions: z.array(LibraryPartSuggestionSchema).max(8).optional(),
    items: z.array(Picture).max(48), visualProgress: LibraryVisualProgressSchema.optional(), scanned: z.int().nonnegative(), skipped: z.int().nonnegative(), next: z.int().nonnegative().nullable() }),
  z.strictObject({ kind: z.literal('cover'), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    bytes: z.instanceof(Uint8Array).refine(bytes => bytes.length > 0 && bytes.length <= MAX_LIBRARY_COVER_BYTES) }),
  z.strictObject({ kind: z.literal('editable-svg'), svg: z.string().min(1).max(1_000_000), sourceVersion: FileIdentity.sourceVersion }),
  z.strictObject({ kind: z.literal('thumbnail'), ...CoverData }),
  ArsenalInspectionHandoffSchema,
  z.strictObject({ kind: z.literal('history-check'), sources: z.array(LibraryHistoryCheckSchema).max(112) }),
  z.strictObject({ kind: z.literal('page'), items: z.array(Candidate).max(24), pendingSources: z.array(CloudFile).max(100).optional(), scanned: z.int().nonnegative(),
    skipped: z.int().nonnegative(), next: Cursor.nullable(), coverage: LibraryScanCoverageSchema.optional() }),
  z.strictObject({ kind: z.literal('preview'), ...Selection, code: Candidate.shape.code, target: snapshot.target,
    pngBase64: z.base64(), modes: z.array(Mode).max(4), suggestedClip: FlaFrameIntervalSchema.optional() }),
  z.strictObject({ kind: z.literal('companion'), ...CoverData, companionDigest: z.string().regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ kind: z.literal('pick-occurrence'), frameIndex: z.int().nonnegative() }),
  z.strictObject({ kind: z.literal('occurrences'), frameIndex: z.int().nonnegative(), items: z.array(z.strictObject({
    unitId: GraphicUnitId, name: z.string(), layer: z.string(), address: z.string(),
    x: z.number(), y: z.number(), firstFrame: z.int().nonnegative(), pngBase64: z.base64().optional(),
  })).min(1) }),
  z.strictObject({ kind: z.literal('ready'), prepared: Prepared }),
]);
export type FlaLibraryOperation = z.infer<typeof FlaLibraryOperationSchema>;
export type FlaLibraryResult = z.infer<typeof FlaLibraryResultSchema>;
export type FlaLibraryPicture = z.infer<typeof Picture>;
export type FlaLibraryCandidate = z.infer<typeof Candidate>;
export type FlaLibraryPrepared = z.infer<typeof Prepared>;
export type FlaLibraryCursor = z.infer<typeof Cursor>;
