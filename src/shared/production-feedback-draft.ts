import { z } from 'zod';

export const FeedbackDraftFieldsSchema = z.strictObject({
  expected: z.string().trim().min(1).max(500),
  observed: z.string().trim().min(1).max(800),
  workaround: z.string().trim().max(800),
  remaining: z.string().trim().max(800),
  cause: z.enum(['entry-discovery', 'learning', 'missing-material', 'environment', 'defect', 'capability-gap', 'creative-choice', 'unknown']),
  outcome: z.enum(['implemented', 'unverified', 'resolved-in-use', 'partially-resolved-in-use', 'still-observed']),
  issueNumber: z.number().int().positive().max(10_000_000).optional(),
  repeatCount: z.number().int().positive().max(10_000).optional(),
  activeMinutes: z.number().int().nonnegative().max(30_000).optional(),
});

export const FeedbackDraftActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('open') }),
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
    ]),
  ].join('\n');
}
