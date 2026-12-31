import { EffectDriverSchema } from '../domain/models/effectCue';
import { IntentionalDeformationRuleSchema, IntentionalMissScopeSchema, IntentionalMissWindowSchema } from '../domain/models/editorialSequence';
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
const AirborneTechnique = z.strictObject({
  kind: z.literal('intentional-airborne'), startOffsetMs: Frame.max(10000).optional(), endOffsetMs: Frame.positive().max(10000).optional(),
}).refine(row => row.endOffsetMs === undefined || (row.startOffsetMs ?? 0) < row.endOffsetMs);
const DeformationTechnique = z.strictObject({
  kind: z.literal('intentional-deformation'), rule: IntentionalDeformationRuleSchema,
  startOffsetMs: Frame.max(10000), endOffsetMs: Frame.positive().max(10000),
}).refine(row=>row.endOffsetMs>row.startOffsetMs);
const EditorialTechnique = z.union([AirborneTechnique, DeformationTechnique,
  z.strictObject({kind:z.literal('intentional-miss'),relation:IntentionalMissScopeSchema})]);
const EditorialTechniqueEvidence = z.strictObject({
  kind: z.enum(['intentional-airborne','intentional-miss','intentional-deformation']), status: z.enum(['declared-in-window', 'outside-window', 'unavailable']),
  sourceStartMs: Frame.optional(), sourceEndMs: Frame.optional(), recorded: z.literal(true).optional(),
  reason: z.string().optional(),
  deformation: z.strictObject({ rule: IntentionalDeformationRuleSchema,
    beforeFrame: Frame, afterFrame: Frame, beforeSourceMs: Frame, afterSourceMs: Frame,
    distancePx: z.number().nonnegative(), status: z.enum(['within-limit','difference','intentional']) }).optional(),
  relation: IntentionalMissWindowSchema.optional(), geometry: z.literal('unverified').optional(),
});
const SeamEndpointSchema = z.strictObject({
  occurrenceId:z.uuid(),shotId:z.uuid(),takeId:z.uuid().nullable(),actorLayerId:z.uuid(),boneId:z.uuid(),
  prop:z.strictObject({layerId:z.uuid(),gripMarkId:z.uuid(),expectedOwner:z.enum(['selected-actor','unowned']).optional()}).optional(),
  gaze:z.strictObject({headBoneId:z.uuid(),targetLayerId:z.uuid(),axisDeg:z.number().finite().min(-360).max(360)}).optional(),
});
const SeamDifferenceSchema=z.enum(['joint-displacement','prop-displacement','grip-offset','ownership','gaze-heading']);
export const EditorialContinuitySchema = z.strictObject({
  left:SeamEndpointSchema,right:SeamEndpointSchema,tolerancePx:z.number().positive().max(100).optional(),
  gazeToleranceDeg:z.number().positive().max(180).optional(),
  intentionalJump:z.strictObject({metric:SeamDifferenceSchema,reason:z.string().trim().min(1).max(180)}).optional(),
}).refine(row=>row.left.occurrenceId!==row.right.occurrenceId && Boolean(row.left.prop)===Boolean(row.right.prop) && Boolean(row.left.gaze)===Boolean(row.right.gaze));
const SeamPointSchema=z.strictObject({x:z.number().finite(),y:z.number().finite()});
const SeamSampleSchema=z.strictObject({
  occurrenceId:z.uuid(),shotId:z.uuid(),takeId:z.uuid().nullable(),frame:Frame,timeMs:Frame,sourceTimeMs:Frame,
  joint:SeamPointSchema,prop:z.strictObject({grip:SeamPointSchema,owner:z.enum(['selected-actor','unowned','other-layer']),expectedOwner:z.enum(['selected-actor','unowned']).optional()}).optional(),
  gaze:z.strictObject({head:SeamPointSchema,target:SeamPointSchema,headingErrorDeg:z.number().nonnegative(),basis:z.literal('calibrated-head-axis-not-eye-pixels')}).optional(),
});
export const EditorialContinuityEvidenceSchema=z.strictObject({
  status:z.enum(['within-tolerance','difference','intentional-jump','unavailable']),evidence:z.literal('authored-stage-world-seam'),
  leftFrame:Frame,rightFrame:Frame,reason:z.string().optional(),
  left:SeamSampleSchema.optional(),right:SeamSampleSchema.optional(),
  jointDistancePx:z.number().nonnegative().optional(),gripOffsetDeltaPx:z.number().nonnegative().optional(),
  propDistancePx:z.number().nonnegative().optional(),tolerancePx:z.number().positive(),
  differences:z.array(SeamDifferenceSchema).optional(),
  exempted:z.strictObject({metric:SeamDifferenceSchema,reason:z.string()}).optional(),
});
export type EditorialContinuityEvidence=z.infer<typeof EditorialContinuityEvidenceSchema>;
export const EditorialReviewClueSchema = z.strictObject({
  occurrenceId: z.uuid(), frame: Frame, category: z.enum(['binding', 'timing', 'composition']),
  expectation: z.string().trim().min(1).max(180), note: z.string().trim().min(1).max(180),
  layerId: z.uuid().optional(), source: AuthoredReviewSourceSchema.optional(), technique: EditorialTechnique.optional(),
  continuity: EditorialContinuitySchema.optional(),
}).refine(row => !row.technique || Boolean(row.layerId && (row.technique.kind === 'intentional-miss' ?
  row.layerId !== row.technique.relation.propLayerId && !row.source : row.source?.kind === 'timeline-event')),
  'A declared technique needs the exact actor and timeline event.').refine(row=>!row.continuity||
    row.frame>0&&row.occurrenceId===row.continuity.right.occurrenceId, 'Continuity needs the incoming exact occurrence.');
export type EditorialReviewClue = z.infer<typeof EditorialReviewClueSchema>;
export const EditorialReviewEvidenceSchema = z.strictObject({
  position: z.strictObject({ occurrenceId: z.uuid(), shotId: z.uuid(), takeId: z.uuid().optional(),
    frame: Frame, timeMs: Frame, sourceTimeMs: Frame }).optional(),
  authored: z.enum(['matched', 'unavailable', 'not-requested']), technique: EditorialTechniqueEvidence.optional(),
  continuity: EditorialContinuityEvidenceSchema.optional(),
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
// Directly specified source-space coordinates; no inference from unrelated pixel crops.
const EyeRegion = z.strictObject({ x: z.number().finite(), y: z.number().finite(), width: z.number().finite().positive(), height: z.number().finite().positive() });
export const MarkedGripPoint = z.union([
  z.strictObject({ layerId: z.uuid(), markId: z.uuid() }),
  z.strictObject({ layerId: z.uuid(), partId: z.string().min(1).max(200), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
]);
export const RehearsalOcclusionRuleSchema = z.strictObject({
  occluderLayerId: z.uuid(), subjectLayerId: z.uuid(), eyeRegion: EyeRegion,
  eyeRegionSpace: z.enum(['display', 'subject-head']).optional(),
  regionKind: z.enum(['eye', 'hand', 'mouth']).optional(),
  ignoredFrames: z.array(Frame).max(24).optional(),
}).refine(row => row.occluderLayerId !== row.subjectLayerId);
export const RehearsalGripRuleSchema = z.strictObject({
  referenceId: z.uuid(), handPoint: MarkedGripPoint, propPoint: MarkedGripPoint,
  gripStartFrame: Frame, releaseFrame: Frame, slipThresholdPx: z.number().finite().nonnegative().optional(),
  occludedFrames: z.array(Frame).max(24).optional(),
  // A directorial declaration is an annotation only. Native offset measurements remain visible.
  intentionalOffsetFrames: z.array(Frame).max(24).optional(),
}).refine(row => row.gripStartFrame < row.releaseFrame &&
  row.handPoint.layerId !== row.propPoint.layerId &&
  [...row.occludedFrames ?? [], ...row.intentionalOffsetFrames ?? []].every(frame => frame >= row.gripStartFrame && frame < row.releaseFrame));

const NativeInterval = z.strictObject({ firstFrame: Frame, lastFrame: Frame });
const UnknownNativeInterval = NativeInterval.extend({ reason: z.string() });
const NativePeak = z.strictObject({ frame: Frame, timeMs: Frame });
const ReviewDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const RehearsalPerformanceReviewSchema = z.strictObject({
  eye: z.strictObject({
    input: RehearsalOcclusionRuleSchema,
    firstFrame: Frame, lastFrame: Frame,
    status: z.enum(['clear', 'occluded', 'unverified']),
    evidence: z.literal('geometric-suspicion'),
    outputScope: z.strictObject({ sequenceId: z.uuid(), occurrenceId: z.uuid(),
      candidateId: z.uuid(), candidateVersion: Frame.positive(), takeId: z.uuid().optional(),
      exclusiveFrames: z.array(Frame).max(24) }).optional(),
    contourSamples: z.array(z.strictObject({ ...NativePeak.shape, region: ReviewPixelRegionSchema,
      pngSha256: ReviewDigest, coveredPixels: Frame, exposedPixels: Frame, unknownPixels: Frame,
      // Clock eligibility only, not a guarantee that an authored box matches this picture.
      nativeMarkClock: z.enum(['exact', 'off-grid']).optional() })).max(3).optional(),
    // Fresh, identical retained pixel proof matched an author registration.
    intentionalOcclusionFrames: z.array(Frame).max(3).optional(),
    checkDigest: ReviewDigest.optional(),
    peak: NativePeak.extend({ overlapRatio: z.number().min(0).max(1), adjacentFrames: z.tuple([Frame, Frame]) }).optional(),
    /** Exact source-clock locators for retained picture inspection, not pixel conclusions. */
    peakPictureFrames: z.array(NativePeak).min(1).max(3).optional(),
    suspiciousRanges: z.array(NativeInterval.extend({ peakFrame: Frame, peakTimeMs: Frame, peakOverlapRatio: z.number().min(0).max(1) })).max(24),
    ignoredFrames: z.array(Frame).max(24), checkedRanges: z.array(NativeInterval).max(24), unverifiedRanges: z.array(UnknownNativeInterval).max(24),
  }).optional(),
  grip: z.strictObject({
    input: RehearsalGripRuleSchema, referenceVersion: Frame.positive().optional(),
    status: z.enum(['clear', 'slip-detected', 'partial-unverifiable', 'unverifiable']),
    evidence: z.literal('stage-world-grip-offset'),
    checkDigest: ReviewDigest.optional(),
    peak: NativePeak.extend({ addedSlipPx: z.number().nonnegative() }).optional(),
    peakNeighborFrames: z.array(Frame).max(3), verifiableRanges: z.array(NativeInterval).max(24),
    unverifiableRanges: z.array(UnknownNativeInterval).max(24),
    slipFrames: z.array(NativePeak.extend({ addedSlipPx: z.number().nonnegative() })).max(24),
  }).optional(),
});
export type RehearsalPerformanceReview = z.infer<typeof RehearsalPerformanceReviewSchema>;

/** Only nominated frames in the frozen review are eligible for paired stills. */
export function performancePictureFrames(review?: RehearsalPerformanceReview) {
  return [
    ...review?.eye?.peakPictureFrames?.map(sample => sample.frame) ?? [],
    ...review?.grip?.unverifiableRanges.map(range => range.firstFrame) ?? [],
  ];
}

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
  // Author declares the maximum permitted stage-world bone-origin movement
  // between two consecutive output samples. It is a geometric suspicion,
  // not automatic recognition of a torn joint or an intended motion style.
  jointContinuity: z.array(z.strictObject({ layerId: z.uuid(), boneId: z.uuid(), ...Range.shape,
    maxStepPx: z.number().finite().positive().max(1000) }).refine(row => row.startFrame < row.endFrame))
    .min(1).max(4).refine(rows => new Set(rows.map(row =>
      [row.layerId, row.boneId, row.startFrame, row.endFrame, row.maxStepPx].join(':'))).size === rows.length).optional(),
  // Historical layer-only declarations can still be read, but do not
  // authorize suppressing a different (or unidentified) support bone.
  intentionalSlide: z.strictObject({ layerId: z.uuid(), boneId: z.uuid().optional(), ...Range.shape }).optional(),
  stagedOverlap: StagedOverlap.refine(row => row.layerIds[0] !== row.layerIds[1] && row.startFrame <= row.endFrame).optional(),
  contactSound: RehearsalContactSoundSchema.optional(),
  eyeOcclusion: RehearsalOcclusionRuleSchema.optional(),
  gripSlip: RehearsalGripRuleSchema.optional(),
  notes: z.array(Note).max(16).optional(),
  pictureComparison: z.strictObject({ referenceId: z.uuid(), candidateId: z.uuid(),
    region: ReviewPixelRegionSchema.optional(), locationLayerId: z.uuid().optional() })
    .refine(row => row.referenceId !== row.candidateId, 'Select two different rendered versions.').optional(),
});
export type RehearsalObservationAudit = z.infer<typeof RehearsalObservationAuditSchema>;

const AuditRun = Range.extend({ timeMs: Frame, message: z.string().optional(), peak: z.strictObject({ frame: Frame, timeMs: Frame, message: z.string().optional(),
  distance: z.number().nonnegative() }).optional() });
export const RehearsalAuditFindingSchema = z.strictObject({
  code: z.enum(['off-canvas', 'invisible-layer', 'missing-asset', 'parent-fallback', 'layer-overlap', 'support-drift', 'loop-seam', 'contact-sound-clock', 'joint-step']),
  evidence: z.enum(['geometry', 'world-support', 'world-loop', 'authored-clock', 'world-joint-step']),
  frame: Frame, timeMs: z.int().nonnegative(), layerIds: z.array(z.uuid()).max(2),
  clipId: z.uuid().optional(), boneId: z.uuid().optional(), ruleId: z.string().min(1).optional(), message: z.string(), firstCertainInRange: z.boolean(),
  observedRuns: z.array(AuditRun).max(24).optional(),
  intentional: z.string().trim().min(1).max(180).optional(), distance: z.number().nonnegative().optional(), actualOffsetMs: z.int().optional(), expectedOffsetMs: z.int().optional(),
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
const MeasuredJointPair = z.strictObject({ before: MeasuredSupportPoint, after: MeasuredSupportPoint,
  distance: z.number().nonnegative(), intentional:z.string().trim().min(1).max(180).optional() });
// Exact retained endpoints of each adjacent sampled pair. The unchecked
// interval uses the incoming frame of a pair, never a bridged interval.
export const RehearsalJointContinuityEvidenceSchema = z.strictObject({
  ruleId: z.string().min(1), layerId: z.uuid(), boneId: z.uuid(), startFrame: Frame, endFrame: Frame,
  maxStepPx: z.number().positive(), basis: z.literal('adjacent-stage-world-bone-origin'),
  checked: z.array(MeasuredJointPair).max(24), unchecked: z.array(Range).max(24),
  peak: MeasuredJointPair.optional(),
});
export type RehearsalJointContinuityEvidence = z.infer<typeof RehearsalJointContinuityEvidenceSchema>;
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
// Local native contiguous-range PCM evidence. A rail hit is not a causal
// clipping classifier; a silent waveform is not an abnormal silence verdict.
export const RehearsalSoundLevelEvidenceSchema = z.strictObject({
  basis: z.literal('retained-pcm16-lane'), startMs: Frame, endMs: Frame,
  channels: z.int().min(1).max(2), sampleRate: z.literal(48000), sampleFrames: Frame.positive(),
  peakMagnitude: z.int().min(0).max(32768), railSamples: Frame,
  firstRail: z.strictObject({ sampleFrame: Frame, sampleTimeMs: Frame, frame: Frame, timeMs: Frame }).optional(),
});
export type RehearsalSoundLevelEvidence = z.infer<typeof RehearsalSoundLevelEvidenceSchema>;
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
  jointContinuityEvidence: z.array(RehearsalJointContinuityEvidenceSchema).max(4).optional(),
  supportUnchecked: z.array(Range).max(24), supportEvidence: RehearsalSupportEvidenceSchema.optional(), intentionalSlide: RehearsalObservationAuditSchema.shape.intentionalSlide,
  intentionalSlideStatus: z.enum(['applied', 'not-applied']).optional(),
  stagedOverlap: StagedOverlap.extend({ excluded: z.array(Range).max(24) }).optional(),
  performanceReview: RehearsalPerformanceReviewSchema.optional(),
  pictureReview: z.literal('not-inspected'),
  pictureEvidence: RehearsalPictureEvidenceSchema.optional(),
  soundReview: z.enum(['available-not-listened', 'not-captured']),
  soundLevelEvidence: RehearsalSoundLevelEvidenceSchema.optional(),
  soundClock: z.enum(['not-requested', 'checked', 'unavailable', 'out-of-range']),
  contactClockEvidence: z.strictObject({ cueId: z.uuid(), clipId: z.uuid(), driver: EffectDriverSchema,
    driverTimeMs: Frame, clipStartMs: Frame, syncPointMs: Frame.optional(), actualOffsetMs: z.int(), expectedOffsetMs: z.int(),
    toleranceMs: Frame, evidence: z.literal('authored-clock-not-clip-audibility'),
    lanePcm: z.enum(['retained-not-listened', 'unavailable']),
  }).optional(),
  findings: z.array(RehearsalAuditFindingSchema).max(32), omittedFindings: z.int().nonnegative(),
  authoredNotes: z.array(Note.extend({ retainedFrame: z.boolean(), sourceStatus: z.enum(['not-specified', 'resolved', 'unavailable']).optional(),
    timeMs: z.int().nonnegative().optional(), evidence: RetainedNoteEvidence.optional() })).max(16),
});
export type RehearsalAuditReport = z.infer<typeof RehearsalAuditReportSchema>;

export const RehearsalAuditGroupSchema = z.strictObject({
  id: z.string(), shotId: z.uuid(),
  kind: z.enum(['support', 'sound', 'layer', 'note', 'loop', 'joint']),
  ruleId: z.string().min(1).optional(),
  boneId: z.uuid().optional(), clipId: z.uuid().optional(),
  entries: z.array(z.strictObject({ candidateId: z.uuid(), label: z.string(), frame: Frame,
    timeMs: z.int().nonnegative().optional(), layerIds: z.array(z.uuid()), message: z.string(),
    retained: z.boolean(), observedRun: AuditRun.optional(), geometryUnchecked: z.array(Range).optional(), jointUnchecked: z.array(Range).optional(),
    source: AuthoredReviewSourceSchema.optional(), outsideSelection: z.array(Range), missingFrames: z.array(Range), supportUnchecked: z.array(Range),
  })),
});
export type RehearsalAuditGroup = z.infer<typeof RehearsalAuditGroupSchema>;
