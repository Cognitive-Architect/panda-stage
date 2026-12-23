import { z } from 'zod';

export const FeedbackDraftFieldsSchema = z.strictObject({
  expected: z.string().trim().min(1).max(500),
  observed: z.string().trim().min(1).max(800),
  workaround: z.string().trim().max(800),
  remaining: z.string().trim().max(800),
  impact: z.string().trim().max(800).optional(),
  verification: z.string().trim().max(800).optional(),
  cause: z.enum(['entry-discovery', 'learning', 'missing-material', 'environment', 'defect', 'capability-gap', 'creative-choice', 'unknown']),
  outcome: z.enum(['implemented', 'unverified', 'resolved-in-use', 'partially-resolved-in-use', 'still-observed']),
  issueNumber: z.number().int().positive().max(10_000_000).optional(),
  issueRepository: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u).max(160).optional(),
  repeatCount: z.number().int().positive().max(10_000).optional(),
  activeMinutes: z.number().int().nonnegative().max(30_000).optional(),
  errorCostMinutes: z.number().int().nonnegative().max(30_000).optional(),
  potentialSavedMinutes: z.number().int().nonnegative().max(30_000).optional(),
  availableEntry: z.string().trim().min(1).max(100).optional(),
});

// The outward text is separately authored. Never automatically copy a
// private draft, path, project identity, receipt, or free-form observation.
const feedbackDestination = z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u).max(160);
const feedbackIssueNumber = z.int().min(1).max(10_000_000);
const feedbackText = z.string().min(1).max(4000).refine(text => text.trim().length > 0);
export const FeedbackPublicationSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('publish'), destination: feedbackDestination, title: z.string().trim().min(1).max(160), body: feedbackText }),
  z.strictObject({ mode: z.literal('append'), destination: feedbackDestination, issueNumber: feedbackIssueNumber, body: feedbackText }),
  z.strictObject({ mode: z.literal('writeback'), destination: feedbackDestination, issueNumber: feedbackIssueNumber, body: feedbackText }),
]);
export type FeedbackPublication = z.infer<typeof FeedbackPublicationSchema>;
export const FeedbackDuplicateSchema = z.strictObject({
  issueNumber: feedbackIssueNumber, title: z.string().min(1).max(160), sameText: z.boolean(),
});
export const FeedbackPublicationReviewSchema = z.strictObject({
  proposal: FeedbackPublicationSchema, duplicates: z.array(FeedbackDuplicateSchema).max(32),
  available: z.boolean(), reviewId: z.uuid().optional(), blocked: z.boolean(),
});
export type FeedbackPublicationReview = z.infer<typeof FeedbackPublicationReviewSchema>;

export const FeedbackDraftActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('open') }),
  z.strictObject({ kind: z.literal('rank'), otherOperationId: z.uuid() }),
  z.strictObject({ kind: z.literal('review-publication'), expectedVersion: z.int().min(1), proposal: FeedbackPublicationSchema }),
  z.strictObject({ kind: z.literal('authorize-publication'), reviewId: z.uuid(), proposal: FeedbackPublicationSchema, approved: z.literal(true) }),
  z.strictObject({ kind: z.literal('cancel-publication'), reviewId: z.uuid() }),
  z.strictObject({ kind: z.literal('save'), expectedVersion: z.number().int().min(0).max(1_000_000), fields: FeedbackDraftFieldsSchema }),
]);

export const FeedbackDraftSchema = z.strictObject({
  operationId: z.uuid(), generation: z.uuid().optional(), projectId: z.uuid(),
  version: z.number().int().min(1).max(1_000_000),
  source: z.strictObject({ appVersion: z.string().min(1).max(100), submittedRevision: z.number().int().nonnegative(), unitCount: z.number().int().nonnegative(), succeededUnitCount: z.number().int().nonnegative() }),
  fields: FeedbackDraftFieldsSchema,
});

export type FeedbackDraft = z.infer<typeof FeedbackDraftSchema>;

export const feedbackCauseLabels: Record<FeedbackDraft['fields']['cause'], string> = {
  'entry-discovery': '找不到入口', learning: '不熟悉操作', 'missing-material': '缺素材',
  environment: '环境限制', defect: '缺陷', 'capability-gap': '能力缺口', 'creative-choice': '主动审美选择', unknown: '待确认',
};
export const feedbackOutcomeLabels: Record<FeedbackDraft['fields']['outcome'], string> = {
  implemented: '已有实现', unverified: '未实测', 'resolved-in-use': '实测解决',
  'partially-resolved-in-use': '实测部分解决', 'still-observed': '仍有问题',
};

// An allowlisted preview, never a claim that arbitrary author prose was safely redacted.
export function feedbackDraftPreview({ fields }: FeedbackDraft) {
  return [
    '制作反馈（作者自报，待审阅）',
    '归因：' + feedbackCauseLabels[fields.cause],
    '回访：' + feedbackOutcomeLabels[fields.outcome],
    ...(fields.issueNumber === undefined ? [] : ['关联工单：#' + fields.issueNumber]),
    ...(fields.cause === 'creative-choice' ? ['不计作机械负担'] : [
      '发生次数：' + (fields.repeatCount ?? '未知'),
      '主动耗时（分钟）：' + (fields.activeMinutes ?? '未知'),
      '出错代价（分钟，自报）：' + (fields.errorCostMinutes ?? '未知'),
      '潜在节省（分钟，估计）：' + (fields.potentialSavedMinutes ?? '未知'),
    ]),
  ].join('\n');
}


const metricValue = z.number().int().nonnegative().nullable();
const rankOrder = z.strictObject({ known: z.array(z.uuid()), unknown: z.array(z.uuid()) });
const rankRow = FeedbackDraftSchema.pick({ operationId: true, version: true, source: true }).extend({
  cause: FeedbackDraftFieldsSchema.shape.cause,
  outcome: FeedbackDraftFieldsSchema.shape.outcome,
  observed: FeedbackDraftFieldsSchema.shape.observed,
  remaining: FeedbackDraftFieldsSchema.shape.remaining,
});
export const FeedbackDraftRankingSchema = z.strictObject({
  mechanical: z.array(rankRow.extend({
    metrics: z.strictObject({ repeatCount: metricValue, activeMinutes: metricValue,
      errorCostMinutes: metricValue, potentialSavedMinutes: metricValue }),
    entry: z.strictObject({ name: z.string(), registered: z.boolean() }).optional(),
  })),
  creative: z.array(rankRow),
  rankings: z.strictObject({ repeatCount: rankOrder, activeMinutes: rankOrder, errorCostMinutes: rankOrder, potentialSavedMinutes: rankOrder }),
});
export type FeedbackDraftRanking = z.infer<typeof FeedbackDraftRankingSchema>;

/** Explicit selected local receipts only. No analytics collection or combined score;
 * unknown values stay out of each ranking and estimates remain author-reported. */
export function rankFeedbackDrafts(drafts: readonly FeedbackDraft[], registered: (entry: string) => boolean): FeedbackDraftRanking {
  const row = (draft: FeedbackDraft) => ({ operationId: draft.operationId, version: draft.version, source: draft.source,
    cause: draft.fields.cause, outcome: draft.fields.outcome, observed: draft.fields.observed, remaining: draft.fields.remaining });
  const mechanical = drafts.filter(draft => draft.fields.cause !== 'creative-choice').map(draft => ({
    ...row(draft), metrics: { repeatCount: draft.fields.repeatCount ?? null, activeMinutes: draft.fields.activeMinutes ?? null,
      errorCostMinutes: draft.fields.errorCostMinutes ?? null, potentialSavedMinutes: draft.fields.potentialSavedMinutes ?? null },
    ...(draft.fields.availableEntry && { entry: { name: draft.fields.availableEntry, registered: registered(draft.fields.availableEntry) } }),
  }));
  const order = (key: keyof FeedbackDraftRanking['rankings']) => ({
    known: mechanical.filter(item => item.metrics[key] !== null)
      .sort((a, b) => b.metrics[key]! - a.metrics[key]!).map(item => item.operationId),
    unknown: mechanical.filter(item => item.metrics[key] === null).map(item => item.operationId),
  });
  return { mechanical, creative: drafts.filter(draft => draft.fields.cause === 'creative-choice').map(row),
    rankings: { repeatCount: order('repeatCount'), activeMinutes: order('activeMinutes'),
      errorCostMinutes: order('errorCostMinutes'), potentialSavedMinutes: order('potentialSavedMinutes') } };
}
