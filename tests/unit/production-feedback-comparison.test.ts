import { describe, expect, it } from 'vitest';
import { compareProductionFeedback, ProductionFeedbackComparisonSchema } from '../../src/shared/production-feedback-comparison';

const operationId = '16502177-8d04-46b4-8034-85feea07b11a';
const recorded = { status: 'completed', steps: [{ id: 'deliver', status: 'succeeded' as const }],
  exports: [], verifiedMediaCount: 0 };

describe('production receipt comparison', () => {
  it('does not present an unrecorded step list as skipped work', () => {
    const older = { ...recorded, steps: [] };
    const result = compareProductionFeedback(older, recorded, { operationId });
    expect(result.earlier.formal.reportedUnitCount).toBeNull();
    expect(result.steps).toBeNull();
    expect(result.currentMinusEarlier.copyReceiptObservedMs).toBeNull();
    const named = { ...recorded, steps: [{ id: 'manual-prep', status: 'succeeded' as const }] };
    expect(compareProductionFeedback(named, recorded, { operationId }).steps).toEqual({
      onlyInEarlier: ['manual-prep'], onlyInCurrent: ['deliver'],
    });
  });

  it('counts overlapping waits once and keeps unrecorded values distinct from supplied zero', () => {
    const notes = ProductionFeedbackComparisonSchema.parse({ operationId,
      earlierNotes: { waiting: [{ startMs: 250, endMs: 400 }, { startMs: 100, endMs: 300 }, { startMs: 750, endMs: 850 }] },
      currentNotes: { waiting: [], visibleTokens: 0, cost: { amount: 0, currency: 'USD', basis: 'estimate' } },
    });
    const result = compareProductionFeedback(recorded, recorded, notes);
    expect(result.earlier.reported.waitElapsedMs).toBe(400);
    expect(result.current.reported).toMatchObject({ visibleTokens: 0, waitElapsedMs: 0,
      cost: { amount: 0, currency: 'USD', basis: 'estimate' } });
    expect(result.currentMinusEarlier).toMatchObject({ waitElapsedMs: -400, visibleTokens: null });
  });
});
