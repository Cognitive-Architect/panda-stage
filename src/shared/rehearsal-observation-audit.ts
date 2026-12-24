import { z } from 'zod';
import { ExportObservationRegionSchema } from './desktop-frame-observation';

const Frame = z.int().nonnegative();
const Range = z.strictObject({ startFrame: Frame, endFrame: Frame });
export const ReviewPixelRegionSchema = ExportObservationRegionSchema.extend({
  width: z.int().min(1).max(8192), height: z.int().min(1).max(8192),
});

export const AuthoredReviewIssueSchema = z.enum(['seam', 'penetration', 'occlusion-jump', 'prop-gap', 'framing-cut', 'subtitle', 'lip-sync', 'sound']);
export const AuthoredReviewIssueLabels: Record<z.infer<typeof AuthoredReviewIssueSchema>, string> = {
  seam: '露缝', penetration: '穿入', 'occlusion-jump': '遮挡跳变', 'prop-gap': '道具断接', 'framing-cut': '构图或切镜',
  subtitle: '字幕', 'lip-sync': '口型', sound: '听到的错拍',
};
export const AuthoredReviewSourceSchema = z.strictObject({
  kind: z.enum(['dialogue', 'timeline-event', 'audio-clip', 'marker']), id: z.uuid(),
});
export type AuthoredReviewSource = z.infer<typeof AuthoredReviewSourceSchema>;
const EditorialTechnique = z.strictObject({
  kind: z.literal('intentional-airborne'), startOffsetMs: Frame.max(10000).optional(), endOffsetMs: Frame.positive().max(10000).optional(),
}).refine(row => row.endOffsetMs === undefined || (row.startOffsetMs ?? 0) < row.endOffsetMs);
const EditorialTechniqueEvidence = z.strictObject({
  kind: z.literal('intentional-airborne'), status: z.enum(['declared-in-window', 'outside-window', 'unavailable']),
  sourceStartMs: Frame.optional(), sourceEndMs: Frame.optional(), recorded: z.literal(true).optional(),
  reason: z.string().optional(),
});
export const EditorialReviewClueSchema = z.strictObject({
  occurrenceId: z.uuid(), frame: Frame, category: z.enum(['binding', 'timing', 'composition']),
  expectation: z.string().trim().min(1).max(180), note: z.string().trim().min(1).max(180),
  layerId: z.uuid().optional(), source: AuthoredReviewSourceSchema.optional(), technique: EditorialTechnique.optional(),
}).refine(row => !row.technique || Boolean(row.layerId && row.source?.kind === 'timeline-event'),
  'A declared technique needs the exact actor and timeline event.');
export type EditorialReviewClue = z.infer<typeof EditorialReviewClueSchema>;
export const EditorialReviewEvidenceSchema = z.strictObject({
  position: z.strictObject({ occurrenceId: z.uuid(), shotId: z.uuid(), takeId: z.uuid().optional(),
    frame: Frame, timeMs: Frame, sourceTimeMs: Frame }).optional(),
  authored: z.enum(['matched', 'unavailable', 'not-requested']), technique: EditorialTechniqueEvidence.optional(),
  // Each sampled frame keeps its own scope: declaration metadata does not suppress
  // measurements or imply an actual visible airborne pose.
  techniqueSamples: z.array(z.strictObject({ frame: Frame,
    technique: EditorialTechniqueEvidence.optional(),
    status: z.enum(['declared-in-window', 'outside-window', 'unavailable', 'outside-occurrence', 'frame-missing']),
  })).max(3).optional(),
  picture: z.enum(['retained', 'incomplete']),
  sound: z.enum(['retained-not-listened', 'unavailable', 'not-captured']),
});
const Note = z.strictObject({ candidateId: z.uuid(), category: AuthoredReviewIssueSchema, frame: Frame,
  text: z.string().trim().min(1).max(180), layerId: z.uuid().optional(), region: ReviewPixelRegionSchema.optional(),
  source: AuthoredReviewSourceSchema.optional(), possibleCause: z.string().trim().min(1).max(180).optional() });

export const RehearsalContactSoundSchema = z.strictObject({
  cueId: z.uuid(), clipId: z.uuid(), expectedOffsetMs: z.int().min(-20_000).max(20_000),
  toleranceMs: z.int().nonnegative().max(2000).optional(),
});

const StagedOverlap = z.strictObject({
  layerIds: z.tuple([z.uuid(), z.uuid()]),
  ...Range.shape,
  reason: z.string().trim().min(1).max(120),
});
export const RehearsalObservationAuditSchema = z.strictObject({
  // Explicit fixed ground contract. A moving prop or intentional slide is
  // not automatically treated as stationary, even when a contact is inferred.
  fixedSupport: z.strictObject({
    layerId: z.uuid(), boneId: z.uuid(), ...Range.shape,
    tolerance: z.number().finite().positive().max(100).optional(),
  }).optional(),
  // Explicit authored loop endpoints; no inference that arbitrary Shot playback loops.
  loopSeam: z.strictObject({ layerId: z.uuid(), boneId: z.uuid(), ...Range.shape,
    tolerance: z.number().finite().positive().max(100).optional() }).refine(row => row.startFrame < row.endFrame).optional(),
  // Historical layer-only declarations can still be read, but do not
  // authorize suppressing a different (or unidentified) support bone.
  intentionalSlide: z.strictObject({ layerId: z.uuid(), boneId: z.uuid().optional(), ...Range.shape }).optional(),
  stagedOverlap: StagedOverlap.refine(row => row.layerIds[0] !== row.layerIds[1] && row.startFrame <= row.endFrame).optional(),
  contactSound: RehearsalContactSoundSchema.optional(),
  notes: z.array(Note).max(16).optional(),
  pictureComparison: z.strictObject({ referenceId: z.uuid(), candidateId: z.uuid(),
    region: ReviewPixelRegionSchema.optional(), locationLayerId: z.uuid().optional() })
    .refine(row => row.referenceId !== row.candidateId, 'Select two different rendered versions.').optional(),
});
export type RehearsalObservationAudit = z.infer<typeof RehearsalObservationAuditSchema>;

const AuditRun = Range.extend({ timeMs: Frame, message: z.string().optional(), peak: z.strictObject({ frame: Frame, timeMs: Frame, message: z.string().optional(),
  distance: z.number().nonnegative() }).optional() });
export const RehearsalAuditFindingSchema = z.strictObject({
  code: z.enum(['off-canvas', 'invisible-layer', 'missing-asset', 'parent-fallback', 'layer-overlap', 'support-drift', 'loop-seam', 'contact-sound-clock']),
  evidence: z.enum(['geometry', 'world-support', 'world-loop', 'authored-clock']),
  frame: Frame, timeMs: z.int().nonnegative(), layerIds: z.array(z.uuid()).max(2),
  clipId: z.uuid().optional(), boneId: z.uuid().optional(), message: z.string(), firstCertainInRange: z.boolean(),
  observedRuns: z.array(AuditRun).max(24).optional(),
  distance: z.number().nonnegative().optional(), actualOffsetMs: z.int().optional(), expectedOffsetMs: z.int().optional(),
});
export type RehearsalAuditFinding = z.infer<typeof RehearsalAuditFindingSchema>;
export const RehearsalAuditLocatorSchema = RehearsalAuditFindingSchema.pick({ timeMs: true, layerIds: true, clipId: true, boneId: true })
  .extend({ source: AuthoredReviewSourceSchema.optional() });
export type RehearsalAuditLocator = z.infer<typeof RehearsalAuditLocatorSchema>;
const PixelChange = z.strictObject({
  frame: Frame, timeMs: Frame, changedPixels: Frame.positive(), bounds: ReviewPixelRegionSchema,
});
export const RehearsalPictureEvidenceSchema = z.strictObject({
  referenceId: z.uuid(), candidateId: z.uuid(), region: ReviewPixelRegionSchema, locationLayerId: z.uuid().optional(),
  compared: z.array(Range).max(24), unexamined: z.array(Range).max(24),
  changes: z.array(PixelChange).max(24), firstChangeCertainInRange: z.boolean(),
});
export type RehearsalPictureEvidence = z.infer<typeof RehearsalPictureEvidenceSchema>;

const RetainedNoteEvidence = z.strictObject({
  candidateVersion: z.int().positive(),
  picture: z.enum(['retained-not-inspected', 'missing']),
  sound: z.enum(['lane-retained-not-listened', 'unavailable']),
  sourceSound: z.literal('unverified').optional(),
  reference: z.strictObject({ candidateId: z.uuid(), candidateVersion: z.int().positive(),
    picture: z.enum(['retained-not-inspected', 'missing']), timeMs: Frame.optional() }).optional(),
});
const MeasuredSupportPoint = z.strictObject({ frame: Frame, timeMs: Frame, x: z.number().finite(), y: z.number().finite() });
export const RehearsalSupportEvidenceSchema = z.strictObject({
  layerId: z.uuid(), boneId: z.uuid(), basis: z.literal('stage-world-bone-origin'), tolerance: z.number().positive(),
  samples: z.array(z.discriminatedUnion('status', [
    MeasuredSupportPoint.extend({ status: z.literal('checked'), distance: z.number().nonnegative() }),
    MeasuredSupportPoint.extend({ status: z.literal('intentional') }),
    z.strictObject({ frame: Frame, status: z.literal('missing'), intentional: z.boolean(),
      reason: z.enum(['frame-missing', 'point-unavailable']) }),
  ])).max(24),
  peakChecked: MeasuredSupportPoint.extend({ distance: z.number().nonnegative() }).optional(),
});
export type RehearsalSupportEvidence = z.infer<typeof RehearsalSupportEvidenceSchema>;
export const RehearsalAuditReportSchema = z.strictObject({
  shotId: z.uuid(), requested: Range, outsideSelection: z.array(Range).max(2), retainedFrames: z.array(Range).max(24),
  missingFrames: z.array(Range).max(24), geometryLayerIds: z.array(z.uuid()).max(24), geometryIncomplete: z.boolean(),
  geometryUnchecked: z.array(Range).max(24).optional(),
  loopSeamEvidence: z.strictObject({ layerId: z.uuid(), boneId: z.uuid(), basis: z.literal('stage-world-bone-origin'),
    startFrame: Frame, endFrame: Frame, tolerance: z.number().positive(),
    result: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('checked'), start: MeasuredSupportPoint, end: MeasuredSupportPoint, distance: z.number().nonnegative() }),
      z.strictObject({ status: z.literal('unavailable'), missingFrames: z.array(Frame).min(1).max(2) }),
    ]),
  }).optional(),
  supportUnchecked: z.array(Range).max(24), supportEvidence: RehearsalSupportEvidenceSchema.optional(), intentionalSlide: RehearsalObservationAuditSchema.shape.intentionalSlide,
  intentionalSlideStatus: z.enum(['applied', 'not-applied']).optional(),
  stagedOverlap: StagedOverlap.extend({ excluded: z.array(Range).max(24) }).optional(),
  pictureReview: z.literal('not-inspected'),
  pictureEvidence: RehearsalPictureEvidenceSchema.optional(),
  soundReview: z.enum(['available-not-listened', 'not-captured']),
  soundClock: z.enum(['not-requested', 'checked', 'unavailable', 'out-of-range']),
  findings: z.array(RehearsalAuditFindingSchema).max(32), omittedFindings: z.int().nonnegative(),
  authoredNotes: z.array(Note.extend({ retainedFrame: z.boolean(), sourceStatus: z.enum(['not-specified', 'resolved', 'unavailable']).optional(),
    timeMs: z.int().nonnegative().optional(), evidence: RetainedNoteEvidence.optional() })).max(16),
});
export type RehearsalAuditReport = z.infer<typeof RehearsalAuditReportSchema>;

export const RehearsalAuditGroupSchema = z.strictObject({
  id: z.string(), shotId: z.uuid(),
  kind: z.enum(['support', 'sound', 'layer', 'note', 'loop']),
  boneId: z.uuid().optional(), clipId: z.uuid().optional(),
  entries: z.array(z.strictObject({ candidateId: z.uuid(), label: z.string(), frame: Frame,
    timeMs: z.int().nonnegative().optional(), layerIds: z.array(z.uuid()), message: z.string(),
    retained: z.boolean(), observedRun: AuditRun.optional(), geometryUnchecked: z.array(Range).optional(),
    source: AuthoredReviewSourceSchema.optional(), outsideSelection: z.array(Range), missingFrames: z.array(Range), supportUnchecked: z.array(Range),
  })),
});
export type RehearsalAuditGroup = z.infer<typeof RehearsalAuditGroupSchema>;
