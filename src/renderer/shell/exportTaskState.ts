import type { QueueReceipt } from '../../shared/export-queue';
import type { ExportJobUpdate } from '../../shared/export-types';
import type { ExportTaskState } from './ExportTaskSurface';

export const queueStateLabels: Record<QueueReceipt['state'], string> = {
  preparing: '准备中', queued: '等待中', paused: '已暂停', running: '导出中', failed: '失败',
  cancelled: '已取消', attention: '待处理', completed: '已完成',
};
const reasons: Record<string, string> = {
  NO_AUDIO: '原片没有音轨。',
  MEDIA_PROCESSING_FAILED: '读取媒体失败，请检查原片或可用空间。',
  MASTER_REQUIRED: '请重新交付，用新成片继续。',
  SOURCE_FILE_CHANGED: '原片已替换或移走，请重新交付。',
  INVALID_OUTPUT: '请核对输出文件名和格式。',
  TIME_OUTSIDE_OUTPUT: '请选择成片以内的时间。',
  OUTPUT_TARGET_EXISTS: '已有同名文件，请另选位置。',
  COPIES_INCOMPLETE: '原片已加入队列，部分副本未提交。请从导出队列核对。',
  DELIVERY_LAYER_CHANGED: '图层已变更，请确认要隐藏的图层。',
  QUEUE_UNAVAILABLE: '队列暂不可用，请检查是否已在其他窗口打开。',
  FINISHING: '正在提交文件，完成后可查看结果。',
  QUEUE_STORAGE_UNAVAILABLE: '队列不可用，请核对队列或磁盘后重新提交。',
  RETARGET_INTERRUPTED: '更换目标时中断，请核对文件后重新选择位置。',
  PREPARATION_FAILED: '准备交付失败，请检查素材后重新提交。',
  EXPORT_FAILED: '导出失败，请检查素材和输出位置后重试。',
  NOT_SETTLED: '任务还在收尾，请稍后再试。',
  INVALID_STATE: '任务状态已变化，请按最新进度操作。',
  QUEUE_COMMAND_FAILED: '操作未确认，请查看队列和本机可用空间。',
  OUTPUT_TARGET_CHANGED: '输出位置已变化，请核对文件或重新选择位置。',
  ACTOR_CROP_NONEMPTY: '裁切区域外仍有角色、效果或字幕像素，请扩大裁切区域再提交该段。',
  PROJECT_SNAPSHOT_CHANGED: '工程已修改，请重新加入队列。',
  PROJECT_SESSION_CHANGED: '工程已切换，请回到原工程再试。',
  SUBMIT_AGAIN: '准备中断，请从工程重新提交。',
  VISUAL_ENGINE_CHANGED: '画面引擎已变化或旧版信息不足，表演、色彩或效果可能不同。已保留原稿，请在导出队列选择使用新引擎或取消。',
  INTERRUPTED: '上次导出中断',
  FROZEN_INPUT_UNAVAILABLE: '快照素材已变化，请从工程重新提交。',
  SNAPSHOT_INCOMPATIBLE: '快照无法读取，请从工程重新提交。',
  NOT_WAITING: '任务不在可调整的等候状态。',
  SERIES_BATCH_MISMATCH: '交付项不属于指定批次。',
  CLEANUP_PENDING: '临时文件待清理',
  DISK_FULL: '磁盘空间不足，请腾出空间后重试。',
  EBUSY: '文件被占用', EAGAIN: '资源暂不可用', EMFILE: '打开的文件过多', ETIMEDOUT: '等待超时',
};
export function queueProblem(code: string) {
  return reasons[code] ?? '操作未完成，请检查素材和输出位置。';
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function safeExportFailureMessage(
  error: unknown,
  cleanupError?: string | null,
): string {
  const message =
    error === null || error === undefined || error === ''
      ? '\u5bfc\u51fa\u4efb\u52a1\u672a\u80fd\u5b8c\u6210'
      : error instanceof Error
        ? error.message
        : String(error);
  if (cleanupError) {
    const safeDetail = (value: string): string =>
      value
        .replace(/[\r\n\t]+/gu, ' ')
        .replace(/\s{2,}/gu, ' ')
        .replace(/[A-Za-z]:\\[^\s"'<>|]+/gu, '\u6587\u4ef6\u8def\u5f84')
        .slice(0, 180);
    return `\u5bfc\u51fa\u5931\u8d25\uff1a${safeDetail(message)}\u3002\u4e34\u65f6\u5185\u5bb9\u6e05\u7406\u4e5f\u672a\u5b8c\u6210\uff1a${safeDetail(cleanupError)}\u3002\u8bf7\u5173\u95ed\u5360\u7528\u6587\u4ef6\u6216\u76ee\u5f55\u7684\u7a0b\u5e8f\u540e\u91cd\u8bd5\u3002`;
  }
  if (/EXPORT_SNAPSHOT_UNAVAILABLE|FROZEN_MEDIA_UNAVAILABLE|FROZEN_MEDIA_CHANGED/iu.test(message)) {
    return '\u539f\u51bb\u7ed3\u5185\u5bb9\u5df2\u8fc7\u671f\u3001\u7f3a\u5931\u6216\u6821\u9a8c\u5931\u8d25\uff0c\u65e0\u6cd5\u91cd\u8bd5\u65e7\u5185\u5bb9\u3002\u8bf7\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa\u3002';
  }
  if (/PROJECT_SNAPSHOT_CHANGED/iu.test(message)) return '工程在检查后已修改，请按当前内容重新检查。';
  if (/PROJECT_SESSION_CHANGED/iu.test(message)) {
    return '\u539f\u9879\u76ee\u4f1a\u8bdd\u5df2\u5173\u95ed\u6216\u5207\u6362\uff0c\u65e0\u6cd5\u4f7f\u7528\u65e7\u5185\u5bb9\u91cd\u8bd5\u3002\u6253\u5f00\u539f\u9879\u76ee\u53ef\u91cd\u8bd5\uff0c\u6216\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa\u3002';
  }
  if (/Hidden window export modes cannot change during a Job/iu.test(message)) {
    return '\u5bfc\u51fa\u7a97\u53e3\u72b6\u6001\u672a\u5c31\u7eea\u3002\u8bf7\u91cd\u65b0\u5bfc\u51fa\uff1b\u5982\u679c\u8fde\u7eed\u5931\u8d25\uff0c\u8bf7\u91cd\u542f Panda Stage \u540e\u518d\u8bd5\u3002';
  }
  if (/Hidden window is already prepared for another Job/iu.test(message)) {
    return '\u5f53\u524d\u5df2\u6709\u5bfc\u51fa\u4efb\u52a1\u6b63\u5728\u8fdb\u884c\uff0c\u8bf7\u7b49\u5f85\u5b83\u7ed3\u675f\u540e\u518d\u91cd\u8bd5\u3002';
  }
  if (/target was created before commit/iu.test(message)) {
    return '\u4fdd\u5b58\u4f4d\u7f6e\u5728\u5bfc\u51fa\u671f\u95f4\u51fa\u73b0\u4e86\u540c\u540d\u6587\u4ef6\u3002\u73b0\u6709\u6587\u4ef6\u672a\u88ab\u4fee\u6539\uff0c\u8bf7\u6362\u4e00\u4e2a\u65b0\u6587\u4ef6\u540d\u91cd\u8bd5\u3002';
  }
  if (/local NTFS|volume could not be verified|unsupported volume/iu.test(message)) {
    return '\u6b63\u5f0f MP4 仅\u80fd\u5bfc\u51fa\u5230 Windows \u672c\u673a NTFS \u6587\u4ef6\u5939\u3002\u8bf7\u9009\u62e9\u672c\u673a NTFS \u4f4d\u7f6e\u540e\u91cd\u8bd5\u3002';
  }
  if (/OUTPUT_TARGET_CHANGED|target changed|already exists|overwrite/iu.test(message)) {
    return '\u5bfc\u51fa\u4f4d\u7f6e\u5df2\u53d1\u751f\u53d8\u5316\u3002\u8bf7\u53e6\u9009\u4e00\u4e2a\u4fdd\u5b58\u4f4d\u7f6e\u540e\u91cd\u8bd5\u3002';
  }
  if (/OUTPUT_NOT_WRITABLE|permission|access is denied/iu.test(message)) {
    return '\u65e0\u6cd5\u5199\u5165\u8fd9\u4e2a\u4f4d\u7f6e\u3002\u8bf7\u9009\u62e9\u53ef\u5199\u5165\u7684\u6587\u4ef6\u5939\u540e\u91cd\u8bd5\u3002';
  }
  if (/frame budget|duration exceeds/iu.test(message)) {
    return '\u9879\u76ee\u603b\u65f6\u957f\u8d85\u51fa\u5f53\u524d\u5bfc\u51fa\u9650\u5236\u3002\u8bf7\u7f29\u77ed\u5de5\u7a0b\u603b\u65f6\u957f\u540e\u91cd\u8bd5\u3002';
  }
  const detail = message
    .replace(/\s*\u4e0b\u4e00\u6b65[:：].*$/u, '')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/gu, '\u6587\u4ef6\u8def\u5f84')
    .slice(0, 240);
  return detail
    ? `\u5bfc\u51fa\u5931\u8d25\uff1a${detail}\u3002\u8bf7\u68c0\u67e5\u8f93\u5165\u8def\u5f84\u548c\u5a92\u4f53\u5de5\u5177\u540e\u91cd\u8bd5\u3002`
    : '\u5bfc\u51fa\u672a\u5b8c\u6210\u3002\u53ef\u4ee5\u91cd\u8bd5\u539f\u5185\u5bb9\uff0c\u6216\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa\u3002';
}

export function applyExportJobUpdate(
  current: ExportTaskState,
  update: ExportJobUpdate,
): ExportTaskState {
  if (current.jobId !== update.jobId) return current;
  if (update.attemptId && current.attemptId !== update.attemptId) return current;
  if (update.snapshotId && current.snapshotId !== update.snapshotId) return current;
  if (TERMINAL_STATUSES.has(current.status)) return current;
  if (current.status === 'cancelling' && update.status === 'running') {
    return current;
  }
  const videoWarnings = update.status === 'completed' ? update.diagnostics ?? [] : [];
  const deliveryWarnings = update.status === 'completed' ? update.deliveryWarnings ?? [] : [];
  const completionIssues = [
    ...videoWarnings.map(problem => ({ location: '内嵌视频', problem, nextStep: '可打开输出确认成片。' })),
    ...deliveryWarnings.map(problem => ({ location: '交付提示', problem, nextStep: '请按实际提示处理。' })),
  ];
  return {
    ...current,
    status: update.status,
    drawing: update.drawing,
    phase: update.phase,
    completedFrames: update.completedFrames,
    totalFrames: update.totalFrames,
    ...(update.outputPath ? { outputPath: update.outputPath, incomplete: update.incomplete } : {}),
    issues: completionIssues.length ? completionIssues : current.issues,
    ...(update.status === 'completed' && update.rasterDecisions ? { rasterDecisions: update.rasterDecisions } : {}),
    ...(update.status === 'completed' && { captureWork: update.captureWork, deliveryTiming: update.deliveryTiming, frameWork: update.frameWork, stageIntervals: update.stageIntervals }),
    ...(update.status === 'completed' && update.segmentEvidence ? { segmentEvidence: update.segmentEvidence } : {}),
    ...(update.status === 'completed' && update.segmentRecoveryRanges ? { segmentRecoveryRanges: update.segmentRecoveryRanges } : {}),
    ...(update.status === 'failed' && update.recoveryPath ? { recoveryPath: update.recoveryPath } : {}),
    message:
      current.pngSequence && (update.status === 'cancelled' || update.status === 'failed') ? update.error ?? undefined
      : update.status === 'failed' && update.recoveryPath
        ? '导出未完成，原位置有变化。旧文件已另存，请查看下方恢复位置。'
      : update.status === 'failed'
        ? safeExportFailureMessage(
            update.originalError === undefined
              ? update.error
              : update.originalError,
            update.cleanupError,
          )
        : update.status === 'cancelled'
          ? '\u5bfc\u51fa\u5df2\u53d6\u6d88\u5e76\u5b8c\u6210\u4e34\u65f6\u5185\u5bb9\u6e05\u7406\u3002'
          : deliveryWarnings.length > 0
            ? `导出完成，有 ${completionIssues.length} 项提示。`
          : videoWarnings.length > 0
            ? `导出完成，但有 ${videoWarnings.length} 项内嵌视频画面缺失提示。`
            : undefined,
  };
}

export function shouldShowExportFrameProgress(task: ExportTaskState): boolean {
  const active = [
    'selecting',
    'preparing',
    'starting',
    'running',
    'cancelling',
  ].includes(task.status);
  return (
    active &&
    (task.phase === 'rendering' || task.phase === 'writing') &&
    task.totalFrames > 0
  );
}

export function shouldRestoreExportTask(task: ExportTaskState): boolean {
  return task.status !== 'idle' && !TERMINAL_STATUSES.has(task.status);
}
