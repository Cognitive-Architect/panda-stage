import { EditorialCutContinuityApprovalSchema } from './editorialCutContinuity';
import { EditorialTransitionSchema, EditorialTransitionReceiptSchema } from './editorialTransitionChoice';
export { EditorialTransitionSchema, type EditorialTransition } from './editorialTransitionChoice';
import { EditorialRevealSchema } from './editorialReveal';
import { CameraBorrowReceiptSchema } from './cameraBorrow';
import { VerticalCutReceiptSchema } from './verticalCut';
import { SceneCutReceiptSchema } from './editorialCameraCut';
import { EditorialPresentationSchema, EditorialSubtitleSchema } from './editorialPresentation';
import { EditorialAudioMixSchema } from './editorialAudioMix';
import { z } from 'zod';
import { PropPickupSelectionSchema } from './propPickupContinuity';
import { IdSchema, NameSchema } from './common';

const Time = z.number().int().nonnegative().safe();
export const EditorialRangeSchema = z.strictObject({ startMs: Time, endMs: Time })
  .refine(range => range.endMs > range.startMs, '作品范围需要正时长。');
export const IntentionalAirborneDeclarationSchema = z.strictObject({
  projectId: IdSchema, sequenceId: IdSchema, occurrenceId: IdSchema, shotId: IdSchema,
  takeId: IdSchema.nullable(), layerId: IdSchema, characterId: IdSchema, eventId: IdSchema, eventIdentity: z.hash('sha256'),
  actorIdentity: z.hash('sha256').optional(),
  eventType: z.enum(['character-action', 'move']), startOffsetMs: Time.max(10_000).optional(),
  endOffsetMs: Time.positive().max(10_000).optional(), reason: z.string().trim().min(1).max(180),
}).refine(row => row.endOffsetMs === undefined || (row.startOffsetMs ?? 0) < row.endOffsetMs);
export type IntentionalAirborneDeclaration = z.infer<typeof IntentionalAirborneDeclarationSchema>;
// An exception is only for a measured adjacent bone-origin step, not the
// whole actor or the rendered silhouette. Keep the exact source event window.
export const IntentionalDeformationRuleSchema = z.strictObject({
  kind: z.literal('joint-step'), boneId: IdSchema, maxStepPx: z.number().finite().positive().max(1000),
});
export const IntentionalDeformationDeclarationSchema = z.strictObject({
  projectId: IdSchema, sequenceId: IdSchema, occurrenceId: IdSchema, shotId: IdSchema,
  takeId: IdSchema.nullable(), layerId: IdSchema, characterId: IdSchema, eventId: IdSchema,
  eventIdentity: z.hash('sha256'), actorIdentity: z.hash('sha256'),
  rule: IntentionalDeformationRuleSchema, startOffsetMs: Time.max(10_000), endOffsetMs: Time.positive().max(10_000),
  reason: z.string().trim().min(1).max(180),
}).refine(row => row.endOffsetMs > row.startOffsetMs);
export const IntentionalMissWindowSchema = z.strictObject({
  propLayerId: IdSchema, handId: IdSchema, gripMarkId: IdSchema,
  startFrame: Time.max(1_000_000), endFrame: Time.max(1_000_000),
}).refine(row => row.endFrame > row.startFrame, '漏接声明需要明确帧段。');
// Authoring requests stay bounded; a saved source interval can legitimately
// span more output frames after an editorial rate change.
export const IntentionalMissScopeSchema = IntentionalMissWindowSchema
  .refine(row => row.endFrame - row.startFrame <= 288, '漏接声明需要明确有界帧段。');
export const IntentionalMissDeclarationSchema = z.strictObject({
  projectId: IdSchema, sequenceId: IdSchema, occurrenceId: IdSchema, shotId: IdSchema,
  takeId: IdSchema.nullable(), layerId: IdSchema, characterId: IdSchema,
  relation: IntentionalMissScopeSchema, identity: z.hash('sha256'),
  // Optional for legacy declarations; new declarations pin half-open source time.
  sourceWindow: EditorialRangeSchema.optional(),
  reason: z.string().trim().min(1).max(180),
});
export const EditorialOccurrenceSchema = z.strictObject({
  id: IdSchema, shotId: IdSchema, takeId: IdSchema.optional(),
  sourceInMs: Time, sourceOutMs: Time,
  rate: z.number().finite().min(0.125).max(8).optional(), reverse: z.literal(true).optional(),
  transitionIn: EditorialTransitionSchema.optional(),
  exchange: z.strictObject({ gap: z.boolean().optional(), targetUrl: z.string().max(4096).optional() }).optional(),
  dialogueOffsetMs: z.number().int().min(-20_000).max(20_000).optional(),
  selectionReason: z.string().trim().min(1).max(240).optional(),
  selectionReasonTakeId: IdSchema.optional(),
  pickupSelection: PropPickupSelectionSchema.optional(),
  cueRetimeSelection: z.strictObject({
    sequenceId: IdSchema, occurrenceId: IdSchema, takeId: IdSchema, previousTakeId: IdSchema.optional(),
    activeTakeId: IdSchema, takeDigest: z.hash('sha256'), priorDigest: z.hash('sha256'),
  }).optional(),
  intentionalAirborne: z.array(IntentionalAirborneDeclarationSchema).max(16)
    .refine(rows => new Set(rows.map(row => row.eventId + '/' + row.layerId)).size === rows.length).optional(),
  intentionalDeformations: z.array(IntentionalDeformationDeclarationSchema).max(16)
    .refine(rows => new Set(rows.map(row => [row.layerId, row.eventId, row.rule.boneId, row.rule.maxStepPx,
      row.startOffsetMs, row.endOffsetMs].join('/'))).size === rows.length).optional(),
  intentionalMisses: z.array(IntentionalMissDeclarationSchema).max(16)
    .refine(rows => new Set(rows.map(row=>[row.layerId,row.relation.propLayerId,row.relation.handId,row.relation.gripMarkId,
      row.sourceWindow ? 'source' : 'legacy',row.sourceWindow?.startMs ?? row.relation.startFrame,
      row.sourceWindow?.endMs ?? row.relation.endFrame].join('/'))).size===rows.length).optional(),
  rehearsalDraft: z.strictObject({ draftId: IdSchema, takeId: IdSchema }).optional(),
}).refine(row => row.sourceOutMs > row.sourceInMs, '引用需要正时长。');
export const EditorialMarkerSchema = z.strictObject({ id: IdSchema, timeMs: Time, label: NameSchema,
  occurrenceId: IdSchema.optional(),
});
export const EditorialSequenceSchema = z.strictObject({
  id: IdSchema, name: NameSchema,
  occurrences: z.array(EditorialOccurrenceSchema).max(2048),
  markers: z.array(EditorialMarkerSchema).max(512).optional(),
  reveals: z.array(EditorialRevealSchema).max(48).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
  range: EditorialRangeSchema.optional(),
  audioMix: EditorialAudioMixSchema.optional(),
  transitionChoices: z.array(EditorialTransitionReceiptSchema).max(64).optional(),
  cutContinuityApprovals: z.array(EditorialCutContinuityApprovalSchema).max(64)
    .refine(rows => new Set(rows.map(row => `${row.leftOccurrenceId}/${row.rightOccurrenceId}/${row.subjectKey}`)).size === rows.length,
      '同一切口与对象只保留一条跳切认可。').optional(),
  subtitleCues: z.array(EditorialSubtitleSchema).max(4096).optional(),
  presentations: z.array(EditorialPresentationSchema).max(12).optional(),
  // Frozen presentation-only geometry; never authored by a sequence edit.
  subtitleViewport: EditorialPresentationSchema.pick({ width: true, height: true, fit: true, cropPosition: true, subtitleAnchorY: true }).optional(),
  cameraBorrow: CameraBorrowReceiptSchema.optional(),
  verticalCut: VerticalCutReceiptSchema.optional(),
  cameraCut: SceneCutReceiptSchema.optional(),
  exchange: z.strictObject({ rate: z.number().finite().positive().max(1000), tracks: z.array(z.strictObject({
    id: z.string(), kind: z.enum(['Video', 'Audio']), name: NameSchema, primary: z.boolean(),
  })).max(128) }).optional(),
});
export type EditorialSequence = z.infer<typeof EditorialSequenceSchema>;
export type EditorialOccurrence = z.infer<typeof EditorialOccurrenceSchema>;

/** A copied native cut has no authority to reverse its source project's
 * choices. Keep its ordinary occurrences/mix, but retain only local receipts. */
export function localTransitionReceipts(sequence: EditorialSequence, projectId: string): EditorialSequence {
  let next = sequence;
  const rows = next.transitionChoices;
  if (rows) {
    const local = rows.filter(row => row.choice.projectId === projectId && row.choice.sequenceId === next.id);
    if (local.length !== rows.length) next = { ...next, transitionChoices: local.length ? local : undefined };
  }
  const approvals = next.cutContinuityApprovals;
  if (approvals) {
    const local = approvals.filter(row => row.projectId === projectId && row.sequenceId === next.id);
    if (local.length !== approvals.length) next = { ...next, cutContinuityApprovals: local.length ? local : undefined };
  }
  return next;
}



// Explicit request-scoped protection; never serialized as an occurrence property.
export const EditorialVoiceGuardSchema = z.strictObject({
  occurrenceId: IdSchema, dialogueId: IdSchema, clipId: IdSchema, subtitleCueId: IdSchema.optional(),
});
export type EditorialVoiceGuard = z.infer<typeof EditorialVoiceGuardSchema>;
