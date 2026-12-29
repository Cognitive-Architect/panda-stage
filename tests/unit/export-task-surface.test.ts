import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ExportTaskSurface } from '../../src/renderer/shell/ExportTaskSurface';

describe('ExportTaskSurface', () => {
  it('offers live drawing speed only on an active movie with helper support', () => {
    const markup = renderToStaticMarkup(createElement(ExportTaskSurface, {
      onCancel: vi.fn(), onHide: vi.fn(), onRetryCurrentContent: vi.fn(), onRetrySameSnapshot: vi.fn(),
      onRevealOutput: vi.fn(), onStartNewExport: vi.fn(), open: true,
      task: { status: 'running', jobId: crypto.randomUUID(), phase: 'rendering', completedFrames: 22, totalFrames: 96,
        issues: [], drawing: { mode: 'balanced', workers: 2, drawn: 22, fps: 12.5, remainingSeconds: 6 } },
    }));
    expect(markup).toContain('aria-label="导出速度"');
    expect(markup).toContain('安静');
    expect(markup).toContain('均衡');
    expect(markup).toContain('交片优先');
    expect(markup).toContain('画面约剩 6 秒');
    expect(markup).toContain('12.5 帧/秒');
  });

  it('offers start only after preparation and presents advice alongside the actual reuse estimate', () => {
    const markup = renderToStaticMarkup(createElement(ExportTaskSurface, {
      onCancel: vi.fn(), onHide: vi.fn(), onRetryCurrentContent: vi.fn(), onRetrySameSnapshot: vi.fn(),
      onRevealOutput: vi.fn(), onStartNewExport: vi.fn(), open: true,
      task: { status: 'prepared', completedFrames: 0, totalFrames: 0, issues: [], preflight: {
        shots: 2, assets: 5, audioAssets: 1, fonts: 'checked', captions: 10,
        notes: [{ code: 'SUBTITLE_CROPPED', location: '镜头二', problem: '字幕越界', nextStep: '调整取景' }],
        reuse: { status: 'estimated', route: 'segments', totalFrames: 960, encoderInputFrames: 96,
          encodedReuseFrames: 864, ranges: [
            { shotId: 'middle', shotName: '转头', fromFrame: 48, endFrameExclusive: 96, reason: 'no-indexed-match' },
            { shotId: 'tail', shotName: '落袋', fromFrame: 912, endFrameExclusive: 960, reason: 'slot-budget' },
          ] }, space: { availableBytes: 2 ** 30, basis: 'unknown' },
      } },
    }));
    expect(markup).toContain('开始导出');
    expect(markup).toContain('字幕越界');
    expect(markup).toContain('预计复用 864 / 960 帧');
    expect(markup).toContain('预计补编码 96 帧');
    expect(markup).toContain('转头');
    expect(markup).toContain('F48–F95');
    expect(markup).toContain('没有匹配的留存片段');
    expect(markup).toContain('落袋');
    expect(markup).toContain('缓存额度不足');
    expect(markup).not.toContain('导出完成');
  });

  it('shows actual recovery ranges after completion, distinct from the indexed preview', () => {
    const markup = renderToStaticMarkup(createElement(ExportTaskSurface, {
      onCancel: vi.fn(), onHide: vi.fn(), onRetryCurrentContent: vi.fn(), onRetrySameSnapshot: vi.fn(),
      onRevealOutput: vi.fn(), onStartNewExport: vi.fn(), open: true,
      task: { status: 'completed', completedFrames: 72, totalFrames: 72, issues: [], segmentRecoveryRanges: [
        { shotId: 'opening', shotName: '开场', fromFrame: 0, endFrameExclusive: 24, outcome: 'encoded', reason: 'checkpoint-unavailable' },
        { shotId: 'middle', shotName: '中景', fromFrame: 24, endFrameExclusive: 72, outcome: 'reused', source: 'retained' },
      ] },
    }));
    expect(markup).toContain('实际复用 48 帧 · 补编码 24 帧');
    expect(markup).toContain('开场');
    expect(markup).toContain('F0–F23');
    expect(markup).toContain('留存片段无法读取或已失效');
    expect(markup).toContain('中景');
    expect(markup).toContain('F24–F71');
    expect(markup).not.toContain('预计复用');
    expect(markup).not.toContain('含提示');
  });

  it('shows actual segment size and retention independently of stream bitrate', () => {
    const markup = renderToStaticMarkup(createElement(ExportTaskSurface, {
      onCancel: vi.fn(), onHide: vi.fn(), onRetryCurrentContent: vi.fn(), onRetrySameSnapshot: vi.fn(),
      onRevealOutput: vi.fn(), onStartNewExport: vi.fn(), open: true,
      task: { status: 'completed', completedFrames: 12, totalFrames: 12, issues: [], segmentRecoveryRanges: [
        { fromFrame: 0, endFrameExclusive: 12, outcome: 'encoded', reason: 'no-indexed-match' },
      ], segmentEvidence: { targetVideoBitrateKbps: 6500, segmentByteLimit: 2097152,
        segments: [{ fromFrame: 0, endFrameExclusive: 12, estimated: 'no-indexed-match', outcome: 'encoded',
          redrawReason: 'no-indexed-match', cacheIdentity: 'key', bytes: 123, retention: 'write-budget',
          editorial: { sequenceId: 'sequence-private-id', occurrenceId: 'occurrence-private-id', shotId: 'shot-private-id',
            takeId: null, sourceInMs: 0, sourceOutMs: 500, firstSourceMs: 0, lastSourceMs: 458, rate: 1, reverse: false,
            identityBasis: 'conservative-document', conservativeReasons: ['effect-cue'], frozenImageSources: 1, frozenAudioSources: 1 } }] } },
    }));
    expect(markup).toContain('6500 kbps');
    expect(markup).toContain('123 字节');
    expect(markup).toContain('写入预算不足');
    expect(markup).toContain('未知');
    expect(markup).not.toContain('cacheIdentity');
    expect(markup).toContain('整份作品核对');
    expect(markup).toContain('接点绑定');
    expect(markup).toContain('不代表画面实际变化');
    expect(markup).not.toContain('occurrence-private-id');
  });

  it('displays the full selectable recovery path and directory action on failure', () => {
    const recoveryPath = 'D:\\工程 01\\.panda-old-example\\旧成片.mp4';
    const markup = renderToStaticMarkup(createElement(ExportTaskSurface, {
      onCancel: vi.fn(), onHide: vi.fn(), onRetryCurrentContent: vi.fn(), onRetrySameSnapshot: vi.fn(),
      onRevealOutput: vi.fn(), onStartNewExport: vi.fn(), open: true,
      task: { status: 'failed', completedFrames: 2, totalFrames: 2, issues: [], recoveryPath,
        message: '无法打开恢复目录，请复制显示的路径手动查找。' },
    }));
    expect(markup).toContain(`value="${recoveryPath}"`);
    expect(markup).toContain('readOnly');
    expect(markup).toContain('打开恢复目录');
    expect(markup).toContain('请复制显示的路径手动查找');
    expect(markup).not.toContain('导出完成');
  });

  it('keeps the normal preparing state short without the support profile summary', () => {
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'preparing',
          completedFrames: 0,
          totalFrames: 0,
          issues: [],
        },
      }),
    );

    expect(markup).not.toContain('data-testid="export-support-summary"');
    expect(markup).not.toContain('MP3/WAV');
    expect(markup).toContain('\u6b63\u5728\u68c0\u67e5\u9879\u76ee');
    expect(markup).toContain('data-testid="export-task-title"');
    expect(markup).not.toContain('export-task-result-spinner');
    expect(markup).not.toContain('export-task-indeterminate');
    expect(markup).not.toContain('<progress');
  });

  it('keeps the completed result visible beside an explicit new-export action', () => {
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'completed',
          attemptId: 'attempt-old',
          jobId: 'job-old',
          snapshotId: 'snapshot-old',
          fileName: 'old-export.mp4',
          completedFrames: 24,
          totalFrames: 24,
          issues: [],
        },
      }),
    );

    expect(markup).toContain('old-export.mp4');
    expect(markup).toContain('>\u5bfc\u51fa\u5b8c\u6210</h2>');
    expect(markup).toContain('export-task-result-icon-complete');
    expect(markup).toContain('\u5728\u6587\u4ef6\u5939\u4e2d\u663e\u793a');
    expect(markup).toContain('\u518d\u6b21\u5bfc\u51fa');
    expect(markup).not.toContain('class="export-task-check"');
    expect(markup).not.toContain('class="export-task-status"');
    expect(markup).not.toContain('data-testid="export-support-summary"');
  });

  it('keeps the failure reason with recovery actions when the frozen snapshot is unavailable', () => {
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'failed',
          snapshotId: 'snapshot-expired',
          snapshotRetryAvailable: false,
          message: '\u539f\u51bb\u7ed3\u5185\u5bb9\u5df2\u8fc7\u671f\uff0c\u65e0\u6cd5\u91cd\u8bd5\u65e7\u5185\u5bb9\u3002\u8bf7\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa\u3002',
          completedFrames: 4,
          totalFrames: 4,
          issues: [],
        },
      }),
    );

    expect(markup).toContain('>\u5bfc\u51fa\u89c6\u9891</h2>');
    expect(markup).toContain('export-task-result-icon-failed');
    expect(markup).toContain('\u539f\u51bb\u7ed3\u5185\u5bb9\u5df2\u8fc7\u671f');
    expect(markup).not.toContain('class="export-task-message"');
    expect(markup).not.toContain('\u9009\u62e9\u4f4d\u7f6e\uff0c\u91cd\u8bd5\u539f\u5185\u5bb9');
    expect(markup).toContain('\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa');
  });

  it('does not repeat a failure reason already shown in the actionable issue details', () => {
    const reason = '\u8f93\u51fa\u6587\u4ef6\u5df2\u5b58\u5728\uff0c\u6b63\u5f0f\u5bfc\u51fa\u4e0d\u4f1a\u8986\u76d6\u73b0\u6709 MP4\u3002';
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'failed',
          message: reason,
          completedFrames: 0,
          totalFrames: 0,
          issues: [
            {
              location: '\u8f93\u51fa\u4f4d\u7f6e',
              problem: reason,
              nextStep: '\u8bf7\u9009\u62e9\u4e00\u4e2a\u5c1a\u672a\u5b58\u5728\u7684\u65b0\u6587\u4ef6\u540d\u3002',
            },
          ],
        },
      }),
    );

    expect(markup.split(reason).length - 1).toBe(1);
    expect(markup).toContain('\u5bfc\u51fa\u672a\u5b8c\u6210');
    expect(markup).toContain('\u8bf7\u9009\u62e9\u4e00\u4e2a\u5c1a\u672a\u5b58\u5728\u7684\u65b0\u6587\u4ef6\u540d');
  });

  it('announces cancellation after cleanup and keeps retry beside the task', () => {
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'cancelled',
          message: '\u5bfc\u51fa\u5df2\u53d6\u6d88\u5e76\u5b8c\u6210\u4e34\u65f6\u5185\u5bb9\u6e05\u7406\u3002',
          completedFrames: 3,
          totalFrames: 12,
          issues: [],
        },
      }),
    );

    expect(markup).toContain('>\u5bfc\u51fa\u89c6\u9891</h2>');
    expect(markup).toContain('export-task-result-icon-cancelled');
    expect(markup).toContain('\u5b8c\u6210\u4e34\u65f6\u5185\u5bb9\u6e05\u7406');
    expect(markup).toContain('\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa');
    expect(markup).not.toContain('class="export-task-progress"');
  });

  it('shows frame copy and the real count together above the determinate bar', () => {
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'running',
          phase: 'rendering',
          completedFrames: 5,
          totalFrames: 25,
          issues: [],
        },
      }),
    );

    expect(markup).toContain('5 / 25 帧 · 20%');
    expect(markup).toContain('\u6b63\u5728\u7ed8\u5236\u753b\u9762');
    expect(markup.indexOf('class="export-task-status"')).toBeLessThan(
      markup.indexOf('class="export-task-progress-count"'),
    );
    expect(markup).not.toContain('export-task-indeterminate');
  });

  it('uses an indeterminate progress pulse during encoding', () => {
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'running',
          phase: 'encoding',
          completedFrames: 25,
          totalFrames: 25,
          issues: [],
        },
      }),
    );

    expect(markup).toContain('class="export-task-indeterminate"');
    expect(markup).toContain('role="progressbar"');
    expect(markup).toContain('\u6b63\u5728\u5408\u6210\u89c6\u9891');
    expect(markup).not.toContain('25 / 25');
    expect(markup).not.toContain('100%');
  });

  it('keeps the complete filename available to assistive technology and pointer users', () => {
    const fileName = `${'long-export-name-'.repeat(6)}final.mp4`;
    const markup = renderToStaticMarkup(
      createElement(ExportTaskSurface, {
        onCancel: vi.fn(),
        onHide: vi.fn(),
        onRetryCurrentContent: vi.fn(),
        onRetrySameSnapshot: vi.fn(),
        onRevealOutput: vi.fn(),
        onStartNewExport: vi.fn(),
        open: true,
        task: {
          status: 'completed',
          fileName,
          completedFrames: 12,
          totalFrames: 12,
          issues: [],
        },
      }),
    );

    expect(markup).toContain(`title="${fileName}"`);
    expect(markup).toContain(`aria-label="\u5bfc\u51fa\u6587\u4ef6\uff1a${fileName}"`);
  });
});
