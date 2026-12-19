import { z } from 'zod';

const elapsedMs = z.number().int().min(0).max(30 * 24 * 60 * 60_000);
const count = z.number().int().min(0).max(10_000_000);
const interval = z.strictObject({ startMs: elapsedMs, endMs: elapsedMs }).refine(row => row.startMs < row.endMs);

/** Optional human notes are never promoted to native completion or measured cost. */
export const ProductionFeedbackNotesSchema = z.strictObject({
  firstContinuousLookMs: elapsedMs.optional(),
  manualMs: elapsedMs.optional(),
  waiting: z.array(interval).max(100).optional(),
  externalRoundTrips: count.optional(),
  visibleTokens: count.optional(),
  cost: z.strictObject({ amount: z.number().finite().nonnegative().max(1_000_000), currency: z.string().regex(/^[A-Z]{3}$/u),
    basis: z.enum(['estimate', 'recorded']) }).optional(),
  directorNotes: z.string().trim().min(1).max(500).optional(),
});
export const ProductionFeedbackComparisonSchema = z.strictObject({
  operationId: z.uuid(),
  earlierNotes: ProductionFeedbackNotesSchema.optional(),
  currentNotes: ProductionFeedbackNotesSchema.optional(),
});

type Report = z.infer<typeof ProductionFeedbackNotesSchema>;
type Status = 'succeeded' | 'partial' | 'failed' | 'blocked' | 'unknown' | 'cancelled' | 'running';
type Facts = {
  status: unknown;
  steps: readonly { id: string; status: Status }[];
  copyReceiptObservedMs?: number;
  audioReceiptObservedMs?: number;
  exports: readonly { elapsedMs?: number; renderedFrames?: number; encoderInputFrames?: number; encodedReuseFrames?: number }[];
  verifiedMediaCount: number;
};

function unionDuration(intervals: NonNullable<Report['waiting']>): number {
  let end = 0;
  let sum = 0;
  for (const row of [...intervals].sort((a, b) => a.startMs - b.startMs)) {
    sum += Math.max(0, row.endMs - Math.max(row.startMs, end));
    end = Math.max(end, row.endMs);
  }
  return sum;
}

function describe(facts: Facts, notes?: Report) {
  return {
    status: facts.status,
    formal: {
      steps: facts.steps,
      reportedUnitCount: facts.steps.length || null,
      copyReceiptObservedMs: facts.copyReceiptObservedMs ?? null,
      audioExportReceiptObservedMs: facts.audioReceiptObservedMs ?? null,
      exports: facts.exports,
      verifiedMediaCount: facts.verifiedMediaCount,
    },
    reported: {
      firstContinuousLookMs: notes?.firstContinuousLookMs ?? null,
      manualMs: notes?.manualMs ?? null,
      waitElapsedMs: notes?.waiting ? unionDuration(notes.waiting) : null,
      externalRoundTrips: notes?.externalRoundTrips ?? null,
      visibleTokens: notes?.visibleTokens ?? null,
      cost: notes?.cost ?? null,
      directorNotes: notes?.directorNotes ?? null,
    },
  };
}

/** Times measured by the application start at submit. Reported times use the operator's request clock. */
export function compareProductionFeedback(earlier: Facts, current: Facts, notes: z.infer<typeof ProductionFeedbackComparisonSchema>) {
  const first = describe(earlier, notes.earlierNotes);
  const second = describe(current, notes.currentNotes);
  const delta = (before: number | null, after: number | null) =>
    before !== null && after !== null ? after - before : null;
  return {
    earlier: first, current: second,
    timeOrigins: { formal: 'application-submit', reported: 'operator-request' },
    // Cancelled or incomplete work must not look more efficient than finished work.
    steps: earlier.status === 'completed' && current.status === 'completed' && earlier.steps.length && current.steps.length ? {
      onlyInEarlier: earlier.steps.filter(step => step.status === 'succeeded' && !current.steps.some(row => row.id === step.id)).map(step => step.id),
      onlyInCurrent: current.steps.filter(step => step.status === 'succeeded' && !earlier.steps.some(row => row.id === step.id)).map(step => step.id),
    } : null,
    currentMinusEarlier: {
      copyReceiptObservedMs: delta(first.formal.copyReceiptObservedMs, second.formal.copyReceiptObservedMs),
      audioExportReceiptObservedMs: delta(first.formal.audioExportReceiptObservedMs, second.formal.audioExportReceiptObservedMs),
      firstContinuousLookMs: delta(first.reported.firstContinuousLookMs, second.reported.firstContinuousLookMs),
      manualMs: delta(first.reported.manualMs, second.reported.manualMs),
      waitElapsedMs: delta(first.reported.waitElapsedMs, second.reported.waitElapsedMs),
      externalRoundTrips: delta(first.reported.externalRoundTrips, second.reported.externalRoundTrips),
      visibleTokens: delta(first.reported.visibleTokens, second.reported.visibleTokens),
    },
  };
}
