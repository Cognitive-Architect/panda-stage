import {
  AlertTriangle,
  Check,
  ChevronDown,
  Clapperboard,
  FolderOpen,
  LoaderCircle,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import type { ProductionCheck } from '../../shared/export-production-check';
import { Button, IconButton, PanelSurface } from '../ui';
import type { ExportJobPhase, ExportJobUpdate } from '../../shared/export-types';
import type { ExportPreparationCameraMode, PngSequenceOptions } from '../../shared/export-preparation-types';
import { ExportRecoveryRanges, ExportTimingDetails, RasterDecisionList, exportFrameRange, segmentRedrawLabels } from './ExportRecoveryRanges';
import { shouldShowExportFrameProgress } from './exportTaskState';

export type ExportTaskStatus =
  | 'idle'
  | 'selecting'
  | 'preparing'
  | 'prepared'
  | 'starting'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ExportTaskIssueView {
  location: string;
  problem: string;
  nextStep: string;
}

export interface ExportTaskState {
  status: ExportTaskStatus;
  drawing?: ExportJobUpdate['drawing'];
  segmentRecoveryRanges?: ExportJobUpdate['segmentRecoveryRanges'];
  segmentEvidence?: ExportJobUpdate['segmentEvidence'];
  rasterDecisions?: ExportJobUpdate['rasterDecisions'];
  captureWork?: ExportJobUpdate['captureWork'];
  deliveryTiming?: ExportJobUpdate['deliveryTiming'];
  frameWork?: ExportJobUpdate['frameWork'];
  stageIntervals?: ExportJobUpdate['stageIntervals'];
  attemptId?: string;
  jobId?: string;
  snapshotId?: string;
  projectId?: string;
  openInstanceId?: number;
  fileName?: string;
  projectRoot?: string;
  durationMs?: number;
  cameraMode?: ExportPreparationCameraMode;
  pngSequence?: PngSequenceOptions;
  outputPath?: string;
  incomplete?: boolean;
  snapshotRetryAvailable?: boolean;
  phase?: ExportJobPhase;
  completedFrames: number;
  totalFrames: number;
  message?: string;
  issues: ExportTaskIssueView[];
  preflight?: ProductionCheck;
  recoveryPath?: string;
}

interface ExportTaskSurfaceProps {
  task: ExportTaskState;
  open: boolean;
  onHide(): void;
  onCancel(): void;
  onRetrySameSnapshot(): void;
  onRetryCurrentContent(): void;
  onStartNewExport(): void;
  onRevealOutput(openFile?: true, openRecovery?: true): void;
}

const STATUS_COPY: Record<ExportTaskStatus, string> = {
  idle: '',
  prepared: '',
  selecting: '\u6b63\u5728\u9009\u62e9\u4fdd\u5b58\u4f4d\u7f6e\u2026',
  preparing: '\u6b63\u5728\u68c0\u67e5\u9879\u76ee\u955c\u5934\u548c\u7d20\u6750\u2026',
  starting: '\u6b63\u5728\u51c6\u5907\u5bfc\u51fa\u2026',
  running: '\u6b63\u5728\u5bfc\u51fa\u2026',
  cancelling: '\u6b63\u5728\u5b89\u5168\u53d6\u6d88\u2026',
  completed: '\u89c6\u9891\u5df2\u5bfc\u51fa',
  failed: '\u5bfc\u51fa\u672a\u5b8c\u6210',
  cancelled: '\u5bfc\u51fa\u5df2\u53d6\u6d88',
};

function phaseCopy(phase?: ExportJobPhase): string {
  switch (phase) {
    case 'rendering':
    case 'writing':
      return '\u6b63\u5728\u7ed8\u5236\u753b\u9762';
    case 'preparing':
      return '\u6b63\u5728\u51c6\u5907\u9879\u76ee\u548c\u7d20\u6750';
    case 'encoding':
      return '\u6b63\u5728\u5408\u6210\u89c6\u9891';
    case 'muxing':
      return '\u6b63\u5728\u6df7\u5408\u58f0\u97f3';
    case 'probing':
      return '\u6b63\u5728\u68c0\u67e5\u5bfc\u51fa\u7ed3\u679c';
    case 'committing':
      return '\u6b63\u5728\u4fdd\u5b58\u89c6\u9891\uff0c\u6b64\u523b\u65e0\u6cd5\u53d6\u6d88';
    case 'cleaning':
      return '\u6b63\u5728\u6e05\u7406\u4e34\u65f6\u5185\u5bb9';
    default:
      return STATUS_COPY.running;
  }
}

function readableBytes(bytes: number) {
  return bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + ' GB' : Math.ceil(bytes / 1024 ** 2) + ' MB';
}

function ProductionSummary({ report }: { report: ProductionCheck }) {
  const { space, reuse } = report;
  return <div className="export-task-message" aria-label="导出检查结果">
    <div>{report.shots} 个镜头 · {report.assets} 份素材 · {report.captions} 条字幕</div>
    {reuse?.status === 'estimated' && <div>预计复用 {reuse.encodedReuseFrames.toLocaleString()} / {reuse.totalFrames.toLocaleString()} 帧（交付时核验）
      {!!reuse.ranges.length && <details>
        <summary>预计补编码 {reuse.encoderInputFrames.toLocaleString()} 帧</summary>
        <ul>{reuse.ranges.map(range => <li key={range.shotId + ':' + range.fromFrame}>
          {range.shotName && range.shotName + ' · '}{exportFrameRange(range.fromFrame, range.endFrameExclusive)}
          {range.reason && ' · ' + segmentRedrawLabels[range.reason]}
        </li>)}</ul>
      </details>}
    </div>}
    {reuse?.status === 'unavailable' && <div>本次无法预估复用量</div>}
    {reuse?.editorialPlan?.status === 'planned' && <details>
      <summary>序列分段候选 · {reuse.editorialPlan.rows.length} 段（尚未验证编码复用）</summary>
      <ul>{reuse.editorialPlan.rows.map(row => <li key={row.fromFrame}>
        {exportFrameRange(row.fromFrame, row.endFrameExclusive)} · {row.outgoingOccurrenceId ? '转场双侧' : '单出镜'}
        {' · '}{row.eligibility === 'metadata-candidate' ? '冻结候选，正式编码待核' : '不具备资格 · ' + row.reason}
      </li>)}</ul>
    </details>}
    {space.availableBytes !== undefined && <div>可用 {readableBytes(space.availableBytes)}
      {space.estimatedBytes !== undefined && ' · 成片约 ' + readableBytes(space.estimatedBytes)}</div>}
  </div>;
}

export function ExportTaskSurface({
  task,
  open,
  onHide,
  onCancel,
  onRetrySameSnapshot,
  onRetryCurrentContent,
  onStartNewExport,
  onRevealOutput,
}: ExportTaskSurfaceProps): React.JSX.Element | null {
  if (!open) return null;
  const progress =
    task.totalFrames > 0
      ? Math.min(100, Math.floor((task.completedFrames / task.totalFrames) * 100))
      : 0;
  const canCancelPreparation = task.status === 'preparing' && task.attemptId;
  const canCancelExport =
    (task.status === 'running' || task.status === 'cancelling') &&
    task.phase !== 'committing';
  const hasFrameProgress = shouldShowExportFrameProgress(task);
  const isCompleted = task.status === 'completed';
  const prepared = task.status === 'prepared';
  const isFailed = task.status === 'failed';
  const isCancelled = task.status === 'cancelled';
  const png = Boolean(task.pngSequence);
  const spriteSheet = task.pngSequence?.spriteSheet === true;
  const finalOutput = task.outputPath && (isCompleted || isFailed || isCancelled) ? task.outputPath : undefined;
  const failureReasonIsListed =
    isFailed &&
    Boolean(task.message) &&
    task.issues.some((issue) => issue.problem.trim() === task.message?.trim());
  const hasCompletionWarnings = isCompleted && task.issues.length > 0;
  const report = prepared || isFailed ? task.preflight : undefined;
  const issues = report?.notes.length ? [...task.issues, ...report.notes] : task.issues;
  const title = prepared ? '导出检查' : isCompleted
    ? hasCompletionWarnings ? '导出完成（含提示）' : '\u5bfc\u51fa\u5b8c\u6210'
    : spriteSheet ? '导出精灵图' : png ? '导出 PNG 序列' : '\u5bfc\u51fa\u89c6\u9891';
  const statusText =
    task.status === 'running'
      ? spriteSheet && task.phase === 'encoding' ? '正在合成精灵图'
        : png && task.phase === 'committing' ? spriteSheet ? '正在写入精灵图' : '正在完成 PNG 序列' : phaseCopy(task.phase)
      : isFailed
        ? failureReasonIsListed
          ? STATUS_COPY.failed
          : task.message ?? ''
        : isCancelled
          ? task.message ?? ''
        : STATUS_COPY[task.status];
  const statusKey = `${task.status}-${task.phase ?? ''}-${statusText}`;
  const showMessage = Boolean(task.message) && !isFailed && !isCancelled;

  return (
    <aside
      aria-label={spriteSheet ? '精灵图导出任务' : png ? 'PNG 序列导出任务' : '\u5bfc\u51fa\u89c6\u9891\u4efb\u52a1'}
      className="export-task-surface"
      data-task-status={task.status}
      data-task-phase={task.phase ?? ''}
      data-testid="export-task-surface"
    >
      <PanelSurface className="export-task-panel">
        <header className="export-task-header">
          <div className="export-task-heading">
            <span
              aria-hidden="true"
              className={`export-task-result-icon${
                isCompleted
                  ? ' export-task-result-icon-complete'
                  : isFailed
                    ? ' export-task-result-icon-failed'
                    : isCancelled
                      ? ' export-task-result-icon-cancelled'
                      : task.status === 'running' || task.status === 'cancelling'
                        ? ' export-task-result-icon-running'
                        : ''
              }`}
            >
              {isCompleted ? (
                hasCompletionWarnings ? (
                  <AlertTriangle focusable="false" size={18} />
                ) : (
                  <Check focusable="false" size={18} />
                )
              ) : isFailed ? (
                <AlertTriangle focusable="false" size={18} />
              ) : isCancelled ? (
                <XCircle focusable="false" size={18} />
              ) : task.status === 'running' || task.status === 'cancelling' ? (
                <LoaderCircle
                  className="export-task-result-spinner"
                  focusable="false"
                  size={18}
                />
              ) : (
                <Clapperboard focusable="false" size={18} />
              )}
            </span>
            <div className="export-task-heading-copy">
              <h2
                aria-live={isCompleted || isFailed || isCancelled ? 'polite' : undefined}
                data-testid="export-task-title"
              >
                {title}
              </h2>
              {task.fileName ? (
                <p
                  aria-label={png ? `导出目录：${task.fileName}` : `\u5bfc\u51fa\u6587\u4ef6\uff1a${task.fileName}`}
                  className="export-task-file-name"
                  title={task.fileName}
                >
                  {task.fileName}
                </p>
              ) : null}
            </div>
          </div>
          <IconButton
            aria-label={'\u6536\u8d77\u5bfc\u51fa\u4efb\u52a1'}
            className="export-task-hide"
            icon={<ChevronDown aria-hidden="true" size={18} />}
            onClick={onHide}
            title={'\u6536\u8d77'}
            variant="secondary"
          />
        </header>

        {hasFrameProgress ? (
          <div className="export-task-progress">
            <span
              key={statusKey}
              aria-live={task.drawing?.remainingSeconds ? 'off' : 'polite'}
              className="export-task-status"
              role="status"
            >
              {task.status === 'running' && task.drawing?.remainingSeconds
                ? `画面约剩 ${task.drawing.remainingSeconds} 秒` : statusText}
            </span>
            <span className="export-task-progress-count" title={task.drawing
              ? `新画 ${task.drawing.drawn} 帧${task.drawing.fps ? ' · ' + task.drawing.fps + ' 帧/秒' : ''}` : undefined}>
              {task.completedFrames.toLocaleString()} /{' '}
              {task.totalFrames.toLocaleString()} 帧 · {progress}%
            </span>
            <progress
              aria-label={'\u5bfc\u51fa\u8fdb\u5ea6'}
              max={task.totalFrames}
              value={Math.min(task.completedFrames, task.totalFrames)}
            />
          </div>
        ) : null}

        {!hasFrameProgress && !isCompleted && statusText ? (
          <div
            key={statusKey}
            aria-live="polite"
            className="export-task-status"
            role="status"
          >
            {statusText}
          </div>
        ) : null}

        {task.status === 'running' && !hasFrameProgress ? (
          <div
            aria-label={statusText}
            className="export-task-indeterminate"
            role="progressbar"
          />
        ) : null}

        {report && <ProductionSummary report={report} />}
        {isCompleted && !!task.segmentRecoveryRanges?.length && <ExportRecoveryRanges ranges={task.segmentRecoveryRanges} evidence={task.segmentEvidence} />}
        {isCompleted && task.rasterDecisions && <details className="export-task-message"><summary>画格复用与重绘原因</summary><RasterDecisionList decisions={task.rasterDecisions} /></details>}
        {isCompleted && (task.captureWork || task.deliveryTiming || task.frameWork || task.stageIntervals) && <details className="export-task-message"><summary>本次出片耗时</summary>
          <ExportTimingDetails captureWork={task.captureWork} deliveryTiming={task.deliveryTiming} frameWork={task.frameWork} intervals={task.stageIntervals} /></details>}
        {issues.length > 0 ? (
          <ul className="export-task-issues">
            {issues.map((issue, index) => (
              <li key={`${issue.location}-${index}`}>
                <strong>{issue.location}</strong>
                <span>{issue.problem}</span>
                <small>{issue.nextStep}</small>
              </li>
            ))}
          </ul>
        ) : null}

        {showMessage && task.message ? (
          <p className="export-task-message">{task.message}</p>
        ) : null}

        {isFailed && task.recoveryPath ? (
          <div className="export-task-message">
            <label className="export-task-recovery-label">
              旧文件恢复路径
              <input className="export-task-recovery-path" readOnly value={task.recoveryPath}
                onFocus={event => event.currentTarget.select()} />
            </label>
            <Button onClick={() => onRevealOutput(undefined, true)} variant="secondary">
              <FolderOpen aria-hidden="true" size={16} />
              打开恢复目录
            </Button>
          </div>
        ) : null}

        {finalOutput ? <div className="export-task-message" data-testid="export-sequence-output" title={finalOutput}>
          <div>{task.incomplete ? '未完成 · 保留 ' : ''}{task.completedFrames.toLocaleString()} / {task.totalFrames.toLocaleString()} 帧</div>
          <div className="export-task-file-name">{finalOutput}</div>
        </div> : null}

        {prepared || canCancelPreparation ||
        canCancelExport ||
        isCompleted ||
        isFailed ||
        isCancelled ? (
          <div className="export-task-actions">
            {task.status === 'running' && task.jobId && task.drawing && hasFrameProgress && task.completedFrames < task.totalFrames &&
              <select aria-label="导出速度" className="export-drawing-mode" value={task.drawing.mode}
                title={`目前使用 ${task.drawing.workers} 路绘制`}
                onChange={event => {
                  const mode = event.currentTarget.value as NonNullable<ExportJobUpdate['drawing']>['mode'];
                  void window.pandaStage.exportPreparation.resources({ operation: 'drawing', jobId: task.jobId!, mode })
                    .catch(() => undefined);
                }}>
                <option value="quiet">安静</option><option value="balanced">均衡</option><option value="full">交片优先</option>
              </select>}
            {prepared && <>
              <Button onClick={onCancel} variant="secondary">取消</Button>
              <Button onClick={onRetrySameSnapshot} variant="primary">开始导出</Button>
            </>}
            {canCancelPreparation || canCancelExport ? (
              <Button
                disabled={task.status === 'cancelling' || task.phase === 'committing'}
                onClick={onCancel}
                variant="secondary"
              >
                {task.status === 'cancelling'
                  ? '\u6b63\u5728\u53d6\u6d88'
                  : '\u53d6\u6d88\u5bfc\u51fa'}
              </Button>
            ) : null}
            {isCompleted ? (
              <>
                <Button
                  className="export-task-primary"
                  onClick={() => onRevealOutput()}
                  variant="primary"
                >
                  <FolderOpen aria-hidden="true" size={16} />
                  {png ? '打开输出目录' : '\u5728\u6587\u4ef6\u5939\u4e2d\u663e\u793a'}
                </Button>
                {!png && <Button onClick={() => onRevealOutput(true)} variant="secondary">打开成片</Button>}
                <Button onClick={onStartNewExport} variant="secondary">
                  {'\u518d\u6b21\u5bfc\u51fa'}
                </Button>
              </>
            ) : null}
            {isFailed || isCancelled ? (
              <>
                {finalOutput ? <Button onClick={() => onRevealOutput()} variant="secondary">打开未完成目录</Button> : null}
                {task.snapshotId && task.snapshotRetryAvailable ? (
                  <Button onClick={onRetrySameSnapshot} variant="primary">
                    <RefreshCw aria-hidden="true" size={16} />
                    {'\u9009\u62e9\u4f4d\u7f6e\uff0c\u91cd\u8bd5\u539f\u5185\u5bb9'}
                  </Button>
                ) : null}
                <Button
                  onClick={onRetryCurrentContent}
                  variant={task.snapshotRetryAvailable ? 'secondary' : 'primary'}
                >
                  {'\u6309\u5f53\u524d\u5185\u5bb9\u91cd\u65b0\u5bfc\u51fa'}
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
      </PanelSurface>
    </aside>
  );
}
