import { describe, expect, it, vi } from 'vitest';
import { runFlaWorkbenchSeries, type FlaSeriesResult } from '../../src/renderer/fla-import/fla-workbench-series';

describe('FLA workbench sequential import', () => {
  it('keeps successful and duplicate receipts; never starts items after an unknown result', async () => {
    const apply = vi.fn(async (item: string): Promise<Omit<FlaSeriesResult, 'label'>> => {
      if (item === 'new') return { status: 'imported' };
      if (item === 'already exists') return { status: 'duplicate' };
      if (item === 'known failure') return { status: 'failed', message: 'Cannot write this one' };
      throw new Error('Acknowledgement lost');
    });
    const receipt = await runFlaWorkbenchSeries(
      ['new', 'already exists', 'known failure', 'unknown', 'do not call'], item => item, apply,
    );
    expect(receipt.map(item => item.status)).toEqual(['imported', 'duplicate', 'failed', 'failed', 'not-attempted']);
    expect(receipt[3]).toMatchObject({ recovery: true, message: 'Acknowledgement lost' });
    expect(apply.mock.calls.flat()).toEqual(['new', 'already exists', 'known failure', 'unknown']);
  });
});
