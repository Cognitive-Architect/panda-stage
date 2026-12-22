import { describe, expect, it } from 'vitest';
import type { ExportJobUpdate } from '../../src/shared/export-types';
import type { ExportTaskState } from '../../src/renderer/shell/ExportTaskSurface';
import {
  applyExportJobUpdate,
  safeExportFailureMessage,
  shouldRestoreExportTask,
  shouldShowExportFrameProgress,
} from '../../src/renderer/shell/exportTaskState';

const baseTask: ExportTaskState = {
  status: 'running',
  attemptId: '10000000-0000-4000-8000-000000000001',
  jobId: '20000000-0000-4000-8000-000000000001',
  snapshotId: '30000000-0000-4000-8000-000000000001',
  completedFrames: 8,
  totalFrames: 72,
  issues: [],
};

function update(overrides: Partial<ExportJobUpdate> = {}): ExportJobUpdate {
  return {
    jobId: baseTask.jobId!,
    attemptId: baseTask.attemptId,
    snapshotId: baseTask.snapshotId,
    status: 'running',
    phase: 'rendering',
    completedFrames: 10,
    totalFrames: 72,
    error: null,
    originalError: null,
    cleanupError: null,
    ...overrides,
  };
}

describe('export task state', () => {
  it('preserves the trusted recovery field while keeping paths in technical errors filtered', () => {
    const recoveryPath = 'D:\\' + '长期存档'.repeat(50) + '\\.panda-old-keep\\旧成片.mp4';
    const task = applyExportJobUpdate(baseTask, update({ status: 'failed', recoveryPath,
      originalError: '恢复失败：' + recoveryPath }));
    expect(task.recoveryPath).toBe(recoveryPath);
    expect(task.message).toContain('旧文件已另存');
    expect(task.message).not.toContain(recoveryPath);
    expect(applyExportJobUpdate(baseTask, update({ status: 'failed', originalError: '恢复失败：' + recoveryPath })).message)
      .not.toContain(recoveryPath);
  });

  it('distinguishes completed delivery warnings from embedded video warnings', () => {
    const delivery = applyExportJobUpdate(baseTask, update({ status: 'completed', deliveryWarnings: ['暂存目录仍需清理。'] }));
    expect(delivery.issues).toEqual([expect.objectContaining({ location: '交付提示', problem: '暂存目录仍需清理。' })]);
    expect(delivery.message).not.toContain('内嵌视频');
    const mixed = applyExportJobUpdate(baseTask, update({ status: 'completed',
      diagnostics: ['某个内嵌视频未能解码。'], deliveryWarnings: ['暂存目录仍需清理。'] }));
    expect(mixed.issues.map(issue => issue.location)).toEqual(['内嵌视频', '交付提示']);
    expect(mixed.message).toContain('2 项提示');
    const video = applyExportJobUpdate(baseTask, update({ status: 'completed', diagnostics: ['某个内嵌视频未能解码。'] }));
    expect(video.message).toContain('内嵌视频画面缺失');
    expect(applyExportJobUpdate(baseTask, update({ status: 'completed' })).issues).toEqual([]);
  });

  it('keeps the actual segment receipt only when the owned export completes', () => {
    const segmentRecoveryRanges = [
      { shotId: 'opening', shotName: '开场', fromFrame: 0, endFrameExclusive: 24, outcome: 'encoded' as const, reason: 'checkpoint-unavailable' as const },
      { shotId: 'middle', shotName: '中景', fromFrame: 24, endFrameExclusive: 72, outcome: 'reused' as const, source: 'retained' as const },
    ];
    const task = applyExportJobUpdate(baseTask, update({ status: 'completed', segmentRecoveryRanges }));
    expect(task.segmentRecoveryRanges).toEqual(segmentRecoveryRanges);
    expect(task.issues).toEqual([]);
    expect(applyExportJobUpdate(baseTask, update({ status: 'failed', segmentRecoveryRanges })).segmentRecoveryRanges).toBeUndefined();
  });

  it('maps a hidden window mode conflict to a direct recovery step', () => {
    const message = safeExportFailureMessage(
      'Hidden window export modes cannot change during a Job.',
    );

    expect(message).toContain('\u91cd\u65b0\u5bfc\u51fa');
    expect(message).toContain('\u91cd\u542f Panda Stage');
    expect(message).not.toContain('Hidden window');
    expect(message).not.toContain('\u68c0\u67e5\u8f93\u5165\u8def\u5f84');
    expect(message).not.toContain('\u5a92\u4f53\u5de5\u5177');
  });

  it('maps a busy hidden window to the action that is safe while another Job runs', () => {
    const message = safeExportFailureMessage(
      'Hidden window is already prepared for another Job.',
    );

    expect(message).toContain('\u7b49\u5f85');
    expect(message).toContain('\u7ed3\u675f\u540e\u518d\u91cd\u8bd5');
    expect(message).not.toContain('Hidden window');
    expect(message).not.toContain('\u68c0\u67e5\u8f93\u5165\u8def\u5f84');
    expect(message).not.toContain('\u5a92\u4f53\u5de5\u5177');
  });

  it.each(['selecting', 'preparing', 'starting', 'running', 'cancelling'] as const)(
    'restores the existing %s task from the export entry point',
    (status) => {
      expect(shouldRestoreExportTask({ ...baseTask, status })).toBe(true);
    },
  );

  it.each(['idle', 'completed', 'failed', 'cancelled'] as const)(
    'starts in the unified workbench when the previous task is %s',
    (status) => expect(shouldRestoreExportTask({ ...baseTask, status })).toBe(false),
  );

  it('ignores updates from a previous Job, Attempt, or snapshot', () => {
    expect(
      applyExportJobUpdate(baseTask, update({ jobId: '20000000-0000-4000-8000-000000000002' })),
    ).toBe(baseTask);
    expect(
      applyExportJobUpdate(baseTask, update({ attemptId: '10000000-0000-4000-8000-000000000002' })),
    ).toBe(baseTask);
    expect(
      applyExportJobUpdate(baseTask, update({ snapshotId: '30000000-0000-4000-8000-000000000002' })),
    ).toBe(baseTask);
  });

  it('ignores a late failure from the previous Job while a new Job is active', () => {
    const newTask: ExportTaskState = {
      ...baseTask,
      attemptId: '10000000-0000-4000-8000-000000000002',
      jobId: '20000000-0000-4000-8000-000000000002',
      snapshotId: '30000000-0000-4000-8000-000000000002',
    };
    const lateFailure = update({
      status: 'failed',
      phase: 'finished',
      error: 'Previous Job failed after the new Job started.',
      originalError: 'Previous Job failed after the new Job started.',
    });

    expect(applyExportJobUpdate(newTask, lateFailure)).toBe(newTask);
  });

  it.each(['completed', 'failed', 'cancelled'] as const)(
    'does not revive a %s task when a late progress event arrives',
    (status) => {
      const terminal = { ...baseTask, status };
      expect(applyExportJobUpdate(terminal, update())).toBe(terminal);
    },
  );

  it('does not regress cancellation to running but accepts its terminal event', () => {
    const cancelling = { ...baseTask, status: 'cancelling' as const };
    expect(applyExportJobUpdate(cancelling, update())).toBe(cancelling);
    expect(
      applyExportJobUpdate(
        cancelling,
        update({ status: 'cancelled', phase: 'finished' }),
      ).status,
    ).toBe('cancelled');
  });

  it('keeps cleanup failure separate when no operation error exists', () => {
    const failed = applyExportJobUpdate(
      baseTask,
      update({
        status: 'failed',
        phase: 'finished',
        error: 'Cleanup failed',
        originalError: null,
        cleanupError: 'controlled file lock',
      }),
    );
    expect(failed.message).toContain('controlled file lock');
    expect(failed.message).not.toContain('null');
  });

  it.each(['encoding', 'muxing', 'probing', 'cleaning', 'committing'] as const)(
    'hides frame percentage during %s',
    (phase) => {
      expect(
        shouldShowExportFrameProgress({ ...baseTask, phase, completedFrames: 72 }),
      ).toBe(false);
    },
  );

  it.each(['rendering', 'writing'] as const)(
    'shows real frame progress during %s',
    (phase) => {
      expect(shouldShowExportFrameProgress({ ...baseTask, phase })).toBe(true);
    },
  );
});
