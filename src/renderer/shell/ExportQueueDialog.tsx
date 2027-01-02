import type { SavedSeriesScene } from '../../shared/series-saved-scene';
import type { ActorDeliverySegment } from '../../shared/actor-delivery';
import type { DialogueSilence } from '../../shared/dialogue-silence';
import { ExportTimingDetails, RasterDecisionList, SegmentEvidenceList, SegmentRecoveryRangeList, segmentRedrawLabels } from './ExportRecoveryRanges';
import { DeliveryPointReview } from './DeliveryPointReview';
import { DeliveryRangeReview } from './DeliveryRangeReview';
import type { ImpactReworkEntry } from './ImpactReworkControls';
import type { DeliveryProvenanceResult } from '../../shared/delivery-provenance';
import { queueProblem, queueStateLabels } from './exportTaskState';
import { SeriesDeliveryPanel } from './SeriesDeliveryPanel';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronLeft, ChevronRight, ClipboardCheck, FolderOpen, Pause, Play, RotateCcw, Trash2, X } from 'lucide-react';
import type { ReviewInterval, ReviewResult, ReviewTarget } from '../../shared/export-review';
import type { ExportProcessStage } from '../../shared/export-production-check';
import type { QueueAction, QueuePage, QueueReceipt } from '../../shared/export-queue';
import { Button, IconButton } from '../ui/Button';
import './export-queue-dialog.css';

const size = 20;
type Control = QueueAction | { kind: 'reveal'; jobId: string } |
  { kind: 'derive'; sourceJobId: string; target: ReviewTarget } | { kind: 'actor-retry'; jobId: string; projectRoot: string; revision: number; openInstanceId: number; dialogueSilence?: DialogueSilence };

function timing(ms: number) {
  const value = Math.round(ms);
  return Math.floor(value / 60000) + ':' + (Math.floor(value / 1000) % 60).toString().padStart(2, '0') +
    '.' + Math.floor(value % 1000 / 10).toString().padStart(2, '0');
}

function ReviewDetails({ report }: { report: ReviewResult }) {
  const intervals = (label: string, list?: ReviewInterval[]) => list?.length ? <div><strong>{label}</strong>
    <span>{list.map(r => timing(r.startMs) + '–' + timing(r.endMs)).join('、')}</span></div> : null;
  return <section aria-label="检查结果" className="export-review-report">
    {report.black && !report.black.length && !report.quiet?.length && !report.timingGapsMs?.length && !report.truncated &&
      <span>解码正常，未发现黑场、长静音或时间跳变</span>}
    {intervals('黑场', report.black)}
    {intervals('静音', report.quiet)}
    {report.timingGapsMs?.length ? <div><strong>时间跳变</strong>{report.timingGapsMs.map(timing).join('、')}</div> : null}
    {intervals('画面变化', report.visual)}
    {intervals('声音变化', report.sound)}
    {intervals('对照片段', report.excerpts)}
    {report.noChanges && <span>未发现明显变化，未生成对照片</span>}
    {report.truncated && <span>部分时段无法逐项对照，请核对完整成片</span>}
    {report.timeMs !== undefined && <span>取自 {timing(report.timeMs)}</span>}
  </section>;
}

const pipelineFallbacks: Record<string, string> = {
  segments: '独立片段不能安全拼接，改用普通编码',
  hardware: '设备编码未通过，改用软件',
  rgba: 'RGBA 输入失败，改用 PNG',
  'png-stream': 'PNG 流失败，改用帧序列',
  soundtrack: '已留存的声轨未通过核对，重新混音',
  'edition-verification': '留存成片未通过核对，重新封装',
  'picture-track-verification': '留存画轨未通过核对，重新检查可用帧和片段',
};

function PipelineDetails({ stats }: { stats: NonNullable<QueueReceipt['stats']> }) {
  const route: Record<string, string> = { edition: '同版成片', track: '原画轨', segments: '独立片段', pipe: '流式编码', sequence: stats.encoderInputFrames ? '帧序列编码' : 'PNG 帧序列' };
  return <details>
    <summary>复用与重做</summary>
    <div>方式：{route[stats.route] ?? '未记录'} · 重绘 {stats.renderedFrames} 帧 · 送编 {stats.encoderInputFrames} 帧</div>
    <div>复用已编码画面 {stats.encodedReuseFrames} 帧
      {stats.encodedSegmentsReused !== undefined && ` · 复用独立片段 ${stats.encodedSegmentsReused} 段`}</div>
    {stats.shotDrawCounts && <details><summary>按镜头查看实测绘制</summary>
      <p>按冻结镜头汇总本次接受的绘制；同镜多次出场合计。零次绘制不单独证明编码片段复用。</p>
      <ul>{stats.shotDrawCounts.map(row => <li key={row.shotId} title={row.shotId}>
        {row.shotName ?? '未留存名称的镜头'} · 绘制 {row.paintedFrames} 次
      </li>)}</ul>
    </details>}
    {stats.segmentEvidence ? <SegmentEvidenceList evidence={stats.segmentEvidence} /> : stats.segmentRecoveryRanges?.length ? <SegmentRecoveryRangeList ranges={stats.segmentRecoveryRanges} /> :
      !!Object.keys(stats.segmentRedrawReasons ?? {}).length && <ul>{
      Object.entries(stats.segmentRedrawReasons ?? {}).map(([reason, frames]) =>
        <li key={reason}>{segmentRedrawLabels[reason]} · 补编码 {frames} 帧</li>)
    }</ul>}
    {(stats.visualReuseFrames !== undefined || stats.checkpointFrames !== undefined) && <div>
      {stats.visualReuseFrames !== undefined && `单帧复用 ${stats.visualReuseFrames} 帧`}
      {stats.checkpointFrames !== undefined && ` · 续接中间帧 ${stats.checkpointFrames} 帧`}
    </div>}
    {stats.rasterDecisions && <RasterDecisionList decisions={stats.rasterDecisions} />}
    {stats.executionWork && <div>
      <div>本次编码：{{ software: '软件编码', hardware: '设备编码', reused: '复用已编码画面', 'software-and-reuse': '软件编码及复用' }[stats.executionWork.encoder]}
        {stats.executionWork.deviceEncoder && ' · ' + stats.executionWork.deviceEncoder}</div>
      {stats.executionWork.outputAverageVideoBitrateKbps !== undefined && <div>成片视频平均码率：{Math.round(stats.executionWork.outputAverageVideoBitrateKbps)} kbps（探测）</div>}
      <div>硬件验证：{{ 'platform-unavailable': '当前平台未提供设备对照入口', 'not-requested': '未启用设备试编码',
        'not-applicable': '本次路径不适用', 'probe-rejected': '设备试编码未通过，采用软件路径',
        'attempt-failed': '设备输出失败，已回退软件路径', 'decoded-device-output': '设备输出通过解码核对' }[stats.executionWork.hardwareEvaluation]}
        {' · 未证明整集净加速'}</div>
      {stats.executionWork.renderPressure && <div>本次接受的绘制路径：待写入队列最高 {stats.executionWork.renderPressure.peakPendingWrites}
        {' · 主进程 RSS 采样最高 '}{Math.round(stats.executionWork.renderPressure.mainMemory.rssPeak / 1048576)} MiB
        {' · 堆采样最高 '}{Math.round(stats.executionWork.renderPressure.mainMemory.heapUsedPeak / 1048576)} MiB（含进程其他工作）</div>}
      {stats.executionWork.ffmpegProcessSamples ? <div>
        <div>媒体工具进程采样 {stats.executionWork.ffmpegProcessSamples.count} 次
          {' · 采样最高同时进程数 '}{stats.executionWork.ffmpegProcessSamples.sampledPeak}（非全程峰值或独占资源）</div>
        {stats.executionWork.ffmpegProcessSamples.stages && <ul>{(Object.entries({
          preparation: '准备', 'drawing-encoding': '绘制/送编', 'audio-mix': '独立混音',
          composition: '独立声轨封装', 'audio-composition': '混音和封装合计', verification: '核验', publication: '发布',
        }) as [ExportProcessStage, string][]).map(([stage, label]) => {
          const sample = stats.executionWork?.ffmpegProcessSamples?.stages?.[stage];
          return <li key={stage}>{label}：{sample ? sample.sampledPeak + '（' + sample.count + ' 次采样）' : '未单独测得'}</li>;
        })}</ul>}
      </div> : <div>媒体工具进程数未测得</div>}
      <div>绘制中前台借用并恢复：{stats.executionWork.foregroundYield.resumedTurns} 次
        {' · 等待 '}{Math.round(stats.executionWork.foregroundYield.requestWaitMs)} ms
        {' · 占用 '}{Math.round(stats.executionWork.foregroundYield.foregroundHoldMs)} ms
        {' · 恢复准备 '}{Math.round(stats.executionWork.foregroundYield.resumePreparationMs)} ms</div>
    </div>}
    <ExportTimingDetails captureWork={stats.captureWork} deliveryTiming={stats.deliveryTiming} frameWork={stats.frameWork} intervals={stats.intervals} />
    {stats.soundtrack && <div>声音：{stats.soundtrack === 'mixed' ? '重新混音' : '复用已验证的声轨'}</div>}
    {stats.avMux && <div>音画封装：{stats.avMux === 'performed' ? '已重新封装' :
      stats.avMux === 'unchanged-edition' ? '沿用原成片' : '无需合并独立声轨'}</div>}
    {!!stats.discardedCaptures && <div>回退前丢弃 {stats.discardedCaptures} 次绘制</div>}
    {!!stats.fallbacks?.length && <ul>{stats.fallbacks.map((fallback, index) =>
      <li key={fallback + index}>{pipelineFallbacks[fallback] ?? '此路径未通过核对，改用兼容路径'}</li>)}</ul>}
  </details>;
}

export type DeliveryDraftLocator = { projectId: string; shotId: string; draftId: string };
type DraftNavigation = { currentProjectId?: string; openDraft?: (locator: DeliveryDraftLocator) => void; openImpact?: (entry: ImpactReworkEntry) => boolean };

/** The selected frozen occurrence, not the first picture in a transition,
 * owns the locator and its archived sound choices. */
function deliveryImpact(trace: Extract<DeliveryProvenanceResult, { status: 'frozen' }>, occurrenceId: string): ImpactReworkEntry | undefined {
  const shot = trace.picture.find(row => row.occurrenceId === occurrenceId);
  if (!shot?.contentSha256) return;
  return { locator: { projectId: trace.projectId, sequenceId: trace.sequenceId, occurrenceId: shot.occurrenceId, shotId: shot.shotId, takeId: shot.takeId, contentSha256: shot.contentSha256,
    sequenceTimeMs: trace.sequenceTimeMs, sourceTimeMs: shot.sourceTimeMs, startMs: shot.startMs, endMs: shot.endMs,
    sourceInMs: shot.sourceInMs, sourceOutMs: shot.sourceOutMs, rate: shot.rate, reverse: shot.reverse },
    jobId: trace.jobId, outputTimeMs: trace.outputTimeMs,
    sounds: trace.sound.flatMap(sound => sound.role === 'sfx' && sound.origin.kind === 'occurrence' &&
      sound.origin.occurrenceId === shot.occurrenceId && !sound.origin.instancePath?.length
      ? [{ clipId: sound.origin.clipId, assetId: sound.assetId, assetSha256: sound.assetSha256, name: sound.name }] : []),
  };
}

function FrozenSourceDetails({ trace, currentProjectId, openDraft, openImpact }: { trace: DeliveryProvenanceResult } & DraftNavigation) {
  const [reworkError, setReworkError] = useState('');
  if (trace.status === 'unknown') {
    return <p role="status">{trace.reason === 'OUTPUT_CHANGED' ? '成片已移动或替换，无法确认旧来源。'
      : trace.reason === 'TIME_OUTSIDE' ? '此时刻不在交付区间内。' : '这条交付没有可核实的留档来源。'}</p>;
  }
  return <section aria-label="交付来源" className="export-review-report">
    <strong>{trace.sequenceName} · 导出修订 {trace.revision} · 第 {trace.frameIndex + 1} 帧</strong>
    {trace.transition && <span>转场 · {Math.round(trace.transition.progress * 100)}%</span>}
    {trace.picture.map(shot => <div key={shot.occurrenceId}>
      <strong>{shot.role === 'outgoing' ? '转场前' : shot.role === 'incoming' ? '转场后' : '画面'}</strong>
      <span>出镜 {shot.index + 1} · {shot.shotName}{shot.takeName ? ' · ' + shot.takeName : ''} · 源时刻 {timing(shot.sourceTimeMs)}
        {shot.reverse ? ' · 倒放' : ''}{shot.rate !== 1 ? ' · ' + shot.rate + '×' : ''}
        {shot.selectionReason ? ' · ' + (shot.reasonScope === 'occurrence' ? '出镜说明：' : '') + shot.selectionReason : ' · 未留选版理由'}
        {shot.rehearsalDraftId && <Button variant="secondary" disabled={!openDraft || currentProjectId !== trace.projectId}
          title={currentProjectId === trace.projectId ? undefined : '先打开本交付的原工程'}
          onClick={() => openDraft?.({ projectId: trace.projectId, shotId: shot.shotId, draftId: shot.rehearsalDraftId! })}>打开关联排练</Button>}
        {shot.contentSha256 && openImpact && currentProjectId === trace.projectId && <Button variant="secondary" onClick={() => {
          const entry = deliveryImpact(trace, shot.occurrenceId);
          if (!entry || !openImpact(entry)) setReworkError('该出镜的返工定位已变化，请核对本版成片。');
          else setReworkError('');
        }}>返工这次出镜</Button>}</span>
      {shot.librarySources !== undefined && <details>
        <summary>此出镜已记录的直接图层原件（{shot.librarySources.length}）</summary>
        <span>精确来源记录，不代表这帧像素一定可见；相似画面另查。</span>
        {shot.librarySources.map(source => <div key={source.layerId}>
          <strong>{source.layerName} · {source.sourceBasename} / {source.symbolName ?? (source.kind === 'animation' ? `${source.displayName}（显示名，元件全名未知）` : '')}</strong>
          <span>原件 SHA256：{source.sourceSha256} · {source.kind === 'still' ? `原件第 ${source.selectedFrameIndex + 1} 帧` : `原件第 ${source.startFrameIndex + 1}–${source.endFrameIndex + 1} 帧（原动画区间）`}</span>
        </div>)}
        {!!shot.omittedLibrarySources && <span>另有 {shot.omittedLibrarySources} 条记录未留档。</span>}
      </details>}
    </div>)}
    {trace.sound.length > 0 && <span>{trace.audioEvidence === 'unverified' ? '混音安排（未验证输出音轨）' : '输出音轨存在；下列为此刻的混音安排，不代表已回听。'}</span>}
    {trace.sound.map(sound => <div key={sound.id}>
      <strong>{sound.role === 'dialogue' ? '配音' : sound.role === 'bgm' ? '音乐' : '音效'}</strong>
      <span>{sound.name} · 源时刻 {timing(sound.sourceTimeMs)}{sound.origin.kind === 'occurrence' && (() => {
        const { occurrenceId, shotName, takeName, selectionReason, index: audioIndex } = sound.origin;
        // Older archives lack independent audio labels; only then may an
        // identical picture occurrence supply known display information.
        const index = audioIndex ?? trace.picture.find(row => row.occurrenceId === occurrenceId)?.index;
        return (index !== undefined ? ' · 出镜 ' + (index + 1) : '') +
          (shotName ? ' · ' + shotName : '') + (takeName ? ' · ' + takeName : '') +
          (selectionReason ? ' · 选用说明：' + selectionReason : '');
      })()}</span>
    </div>)}
    {!trace.sound.length && <span>{trace.audioEvidence === 'stream-absent' ? '交付成片没有音轨。' : '此时刻没有安排混音片段。'}</span>}
    {trace.omittedSounds > 0 && <span>另有 {trace.omittedSounds} 段同期声音未显示。</span>}
    {!trace.picture.some(shot => shot.rehearsalDraftId) && <span>此时刻没有可核实的排练留档。</span>}
    {reworkError && <p role="status">{reworkError}</p>}
  </section>;
}

function ShowFrozenSource({ jobId, timeMs, disabled, currentProjectId, openDraft, openImpact }: { jobId: string; timeMs: number; disabled: boolean } & DraftNavigation) {
  const [lookup, setLookup] = useState<{ jobId: string; timeMs: number; trace: DeliveryProvenanceResult }>();
  const trace = lookup?.jobId === jobId && lookup.timeMs === timeMs ? lookup.trace : undefined;
  const [problem, setProblem] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  return <>
    <Button variant="secondary" disabled={disabled || loading} onClick={() => {
      const id = ++request.current;
      setLoading(true); setProblem('');
      void window.pandaStage.exportPreparation.queue({ kind: 'provenance', jobId, timeMs }).then(reply => {
        if (id !== request.current) return;
        if (reply.ok && 'status' in reply.data) setLookup({ jobId, timeMs, trace: reply.data });
        else setProblem(reply.ok ? '无法读取此成片来源。' : queueProblem(reply.problem));
      }, () => { if (id === request.current) setProblem('目前无法读取此成片来源。'); }).finally(() => {
        if (id === request.current) setLoading(false);
      });
    }}>查这一刻的来源</Button>
    {trace && <FrozenSourceDetails trace={trace} currentProjectId={currentProjectId} openDraft={openDraft} openImpact={openImpact} />}
    {trace?.status === 'frozen' && trace.jobId === jobId && trace.outputTimeMs === timeMs &&
      <DeliveryPointReview key={[jobId, timeMs, trace.capturedAt, trace.revision].join(':')} trace={trace} disabled={disabled} />}
    {problem && <p role="status">{problem}</p>}
  </>;
}

function ReviewTools({ item, previous, choose, run, pending, currentProjectId, openDraft, openImpact }: {
  item: QueueReceipt; previous?: QueueReceipt; choose: (item?: QueueReceipt) => void;
  run: (action: Control) => Promise<void>; pending: boolean;
} & DraftNavigation) {
  const [position, setPosition] = useState('0');
  if (!item.media || !item.canReview) return null;
  const derive = (target: ReviewTarget) => void run({ kind: 'derive', sourceJobId: item.jobId, target });
  const timeMs = Math.round(Number(position) * 1000);
  return <div className="export-review-actions">
    <Button variant="secondary" disabled={pending} onClick={() => derive({ kind: 'audit' })}>检查成片</Button>
    {item.media.audio && <Button variant="secondary" disabled={pending} onClick={() => derive({ kind: 'audio' })}>导出音轨</Button>}
    <label><input type="number" aria-label="画格秒数" value={position} min={0} step={0.01}
      max={(item.media.durationMs - 1) / 1000} onChange={event => setPosition(event.target.value)} />秒</label>
    <Button variant="secondary" disabled={pending || !position || timeMs < 0 || timeMs >= item.media.durationMs}
      onClick={() => derive({ kind: 'still', timeMs })}>取画格</Button>
    <ShowFrozenSource key={String(timeMs)} jobId={item.jobId} timeMs={timeMs} currentProjectId={currentProjectId} openDraft={openDraft} openImpact={openImpact}
      disabled={pending || !position || !Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs >= item.media.durationMs} />
    <DeliveryRangeReview key={[item.jobId, item.capturedAt, item.revision].join(':')} item={item} previous={previous} disabled={pending}
      jump={ms => setPosition(String(ms / 1000))}
      rework={openImpact && currentProjectId === item.projectId ? (trace, occurrenceId) => {
        const entry = deliveryImpact(trace, occurrenceId);
        return !!entry && openImpact(entry);
      } : undefined} />
    <Button variant="secondary" disabled={pending} onClick={() => choose(item.jobId === previous?.jobId ? undefined : item)}>
      {item.jobId === previous?.jobId ? '取消选定' : '设为旧版'}</Button>
    {previous && previous.jobId !== item.jobId && <Button disabled={pending}
      title={previous.outputPath} onClick={() => derive({ kind: 'compare', previousJobId: previous.jobId })}>生成对照</Button>}
  </div>;
}


function SeriesFrozenSource({ jobId, durationMs, coverage, ...navigation }: { jobId: string; durationMs: number; coverage?: NonNullable<Extract<DeliveryProvenanceResult, { status: 'frozen' }>['reviewRangeCoverage']> } & DraftNavigation) {
  const [position, setPosition] = useState('0');
  const timeMs = Math.round(Number(position) * 1000);
  return <div className="export-review-actions">
    {coverage?.ranges.filter(row => row.status === 'bound' && row.position && row.declaration.disposition === 'unresolved').map((row, index) =>
      <Button key={coverage.rangeOffset + index} variant="secondary" onClick={() => setPosition(String(row.position!.outputFrameMs / 1000))}>定位待决 · {row.declaration.note}</Button>)}
    <label>回查成片秒数<input type="number" value={position} min={0} step={0.01}
      max={Math.max(0, (durationMs - 1) / 1000)} onChange={event => setPosition(event.target.value)} /></label>
    <ShowFrozenSource key={String(timeMs)} jobId={jobId} timeMs={timeMs} {...navigation}
      disabled={!position || !Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs >= durationMs} />
  </div>;
}

export function ExportQueueDialog({ onClose, currentProjectId, currentProjectRoot, prepareActorRetry, openDraft, openImpact, onOpenScene }: {
  onClose: () => void; currentProjectRoot?: string; onOpenScene?: (scene: SavedSeriesScene) => void;
  prepareActorRetry?: (segment: ActorDeliverySegment) => Promise<{ revision: number; openInstanceId: number; dialogueSilence: DialogueSilence }>;
} & DraftNavigation) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<QueuePage>();
  const [offset, setOffset] = useState(0);
  const [problem, setProblem] = useState('');
  const [pending, setPending] = useState(false);
  const [discard, setDiscard] = useState('');
  const [expanded, setExpanded] = useState('');
  const [previous, setPrevious] = useState<QueueReceipt>();
  const request = useRef(0);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => { node.close(); };
  }, []);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const reply = await window.pandaStage.exportPreparation.queue({ kind: 'list', offset: Math.max(0, offset - 1), limit: size + 3 });
      if (id !== request.current) return;
      if (!reply.ok) { setProblem(queueProblem(reply.problem)); return; }
      if ('items' in reply.data) {
        if (offset && reply.data.total <= offset) setOffset(offset - size);
        else setPage(reply.data);
      }
    } catch { if (id === request.current) setProblem(queueProblem('QUEUE_COMMAND_FAILED')); }
  }, [offset]);
  useEffect(() => {
    if (pending) return;
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 1200);
    return () => { window.clearInterval(timer); request.current++; };
  }, [pending, refresh]);
  const run = async (action: Control) => {
    if (pending) return;
    setPending(true);
    setProblem('');
    setDiscard('');
    try {
      const reply = await window.pandaStage.exportPreparation.queue(action);
      if (!reply.ok && reply.problem !== 'CANCELLED') setProblem(queueProblem(reply.problem));
      if (reply.ok && action.kind === 'derive') { setExpanded(''); setOffset(0); }
      if (reply.ok && action.kind === 'dismiss' && action.jobId === previous?.jobId) setPrevious(undefined);
    } catch { setProblem(queueProblem('QUEUE_COMMAND_FAILED')); }
    finally { setPending(false); }
  };
  const retryActor = async (item: QueueReceipt) => {
    if (!item.actorDelivery || !prepareActorRetry || !currentProjectRoot) return;
    if (pending) return;
    setPending(true);
    try { const captured = await prepareActorRetry(item.actorDelivery);
      await run({ kind: 'actor-retry', jobId: item.jobId, projectRoot: currentProjectRoot, ...captured });
    } catch { setProblem(queueProblem('PROJECT_SNAPSHOT_CHANGED')); }
    finally { setPending(false); }
  };
  const start = offset - (page?.offset ?? 0);
  return <dialog ref={dialog} className="export-queue" aria-labelledby="export-queue-title"
    onCancel={event => { event.preventDefault(); onClose(); }} onKeyDown={event => event.stopPropagation()}>
    <header>
      <h2 id="export-queue-title">导出队列</h2>
      {page && <Button variant="secondary" disabled={pending} onClick={() => void run({ kind: page.paused ? 'resume' : 'pause' })}>
        {page.paused ? <Play size={15} /> : <Pause size={15} />}{page.paused ? '继续队列' : '暂停队列'}
      </Button>}
      <IconButton variant="secondary" title="关闭" aria-label="关闭" icon={<X size={16} />} onClick={onClose} />
    </header>
    {(problem || page?.storageError) && <p role="alert">{problem || '队列保存失败，请检查可用空间后再试。'}</p>}
    {previous && <div className="export-review-previous">
      <span title={previous.outputPath}>旧版 · {previous.outputPath.split(/[\\/]/u).pop()}</span>
      <IconButton variant="secondary" title="取消选定" aria-label="取消选定" icon={<X size={14} />} onClick={() => setPrevious(undefined)} />
    </div>}
    <SeriesDeliveryPanel onOpenScene={onOpenScene && (target => {
      onClose();
      onOpenScene(target);
    })} renderTrace={(inspection, coverage) => {
      if (!inspection.media) return null;
      // Never navigate into a copied project just because it shares a UUID.
      const sameRoot = !!currentProjectRoot && inspection.series.projectRoot === currentProjectRoot;
      return <SeriesFrozenSource key={inspection.jobId + ':' + inspection.outputPath} jobId={inspection.jobId}
        durationMs={inspection.media.durationMs} coverage={coverage} currentProjectId={sameRoot ? currentProjectId : undefined}
        openDraft={sameRoot ? openDraft : undefined} openImpact={sameRoot ? openImpact : undefined} />;
    }} />
    <ol aria-label="导出任务">
      {page?.total === 0 && <li className="export-queue-empty">暂无导出任务</li>}
      {page?.items.slice(start, start + size).map((item, i) => {
        const { jobId, state, outputPath } = item;
        const prev = page.items[start + i - 1];
        const next = page.items[start + i + 1];
        const following = page.items[start + i + 2];
        const finished = state === 'completed' || state === 'cancelled';
        const waiting = state === 'queued' || state === 'paused';
        const retry = state === 'failed' || state === 'attention';
        const button = (label: string, Icon: typeof ArrowUp, action: Control | (() => void)) =>
          <IconButton variant="secondary" title={label} aria-label={label} icon={<Icon size={15} />} disabled={pending}
            onClick={() => typeof action === 'function' ? action() : void run(action)} />;
        return <li key={jobId}>
          <div className="export-queue-output">
            <strong title={outputPath}>{item.format === 'audit' ? '质检 · ' : item.format === 'compare' ? '对照 · ' : ''}{outputPath.split(/[\\/]/u).pop()}</strong>
            <span title={item.projectName}>{item.projectName}{item.dirty ? ' · 草稿' : ''}</span>
            {item.purpose && <span>{item.purpose === 'review' ? '审片' : '正式交付'} · 修订 {item.revision}</span>}
            {item.deliverySpec && <span title="冻结规格（不是实际输出检查）">
              冻结 {item.deliverySpec.renderSettings.width}×{item.deliverySpec.renderSettings.height} · {item.deliverySpec.renderSettings.fps} fps
              {'quality' in item.deliverySpec.renderSettings && ' · ' + ({ standard: '标准', high: '高质量', compact: '较小体积' }[item.deliverySpec.renderSettings.quality])}
              {' · ' + ({ project: '整集', sequence: '剪辑', shot: '镜头', range: '时段' }[item.deliverySpec.scope.kind])}
              {item.deliverySpec.scope.kind === 'range' && ` ${timing(item.deliverySpec.scope.startMs)}–${timing(item.deliverySpec.scope.endMs)}`}
              {'audio' in item.deliverySpec.renderSettings && (item.deliverySpec.renderSettings.audio ? ' · 带声' : ' · 无声')}
              {' · ' + item.deliverySpec.mediaFiles + ' 个冻结资源'}
            </span>}
            {item.media && <span title={`${item.media.video} · ${item.media.audio ?? '无音轨'} · ${item.media.frames ?? '—'} 帧`}>
              {item.media.width}×{item.media.height} · {Number(item.media.fps.toFixed(2))} fps · {item.media.durationMs / 1000} 秒
            </span>}
            {item.media?.warnings.length ? <span className="export-queue-reason">请复核音画起点和时长</span> : null}
            {item.review?.excerpts?.length === 0 && <span>未生成对照片</span>}
            {item.stats && <PipelineDetails stats={item.stats} />}
            {item.actorDelivery && <span className="export-queue-reason">回拼：源镜头 {item.actorDelivery.shotId.slice(0, 8)} · 角色 {item.actorDelivery.layerId.slice(0, 8)} · {item.actorDelivery.range.startMs}–{item.actorDelivery.range.endMs}ms · 舞台左 {item.actorDelivery.crop?.x ?? 0} 上 {item.actorDelivery.crop?.y ?? 0} · {item.actorDelivery.crop ? '固定裁空' : '原舞台大小'}</span>}
            {item.actorPreparationIssue && <span className="export-queue-reason">{item.actorPreparationIssue.location} · {item.actorPreparationIssue.problem} · {item.actorPreparationIssue.nextStep}</span>}
            {item.reason && <span className="export-queue-reason">{!item.snapshotId && !item.sourceJobId && retry ? '请核对素材和位置后重新提交。' : queueProblem(item.reason)}</span>}
          </div>
          <div className="export-queue-progress">
            {queueStateLabels[state]}
            {state === 'running' && (item.totalFrames ? <>
              <progress value={item.completedFrames ?? 0} max={item.totalFrames} />
              <small>{item.completedFrames ?? 0} / {item.totalFrames} 帧</small></> : <progress />)}
          </div>
          <div className="export-queue-tools">
            {discard === jobId ? <>
              <span>取消任务？</span>
              {button('确认取消', Check, { kind: 'cancel', jobId })}
              {button('保留任务', X, () => setDiscard(''))}
            </> : <>
              {waiting && prev && prev.state !== 'running' && button('上移', ArrowUp, { kind: 'move', jobId, before: prev.jobId })}
              {waiting && next && next.state !== 'completed' && next.state !== 'cancelled' &&
                button('下移', ArrowDown, { kind: 'move', jobId, before: following && following.state !== 'completed' && following.state !== 'cancelled' ? following.jobId : null })}
              {state === 'paused' && button('继续', Play, { kind: 'resume', jobId })}
              {(state === 'running' || state === 'queued') && button('暂停', Pause, { kind: 'pause', jobId })}
              {retry && (item.snapshotId || item.sourceJobId) && (item.reason === 'VISUAL_ENGINE_CHANGED'
                ? button('同意用新引擎续做原稿', RotateCcw, { kind: 'retry', jobId, acceptVisualChange: true })
                : button('按原版重试', RotateCcw, { kind: 'retry', jobId }))}
              {retry && !item.snapshotId && item.actorDelivery && currentProjectRoot && prepareActorRetry && currentProjectId === item.projectId &&
                button('按当前工程仅重试这一段', RotateCcw, () => void retryActor(item))}
              {state === 'completed' && (item.canReview || (item.review && item.format !== 'audio')) &&
                button(item.canReview ? '检查与交付' : '查看结果', ClipboardCheck, () => setExpanded(expanded === jobId ? '' : jobId))}
              {state === 'completed' && item.format !== 'audit' && item.review?.excerpts?.length !== 0 && button('显示文件', FolderOpen, { kind: 'reveal', jobId })}
              {finished ? button('移除记录', Trash2, { kind: 'dismiss', jobId }) : button('取消任务', X, () => setDiscard(jobId))}
            </>}
      </div>
          {expanded === jobId && item.review && <ReviewDetails report={item.review} />}
          {expanded === jobId && item.canReview && <ReviewTools item={item} previous={previous}
            choose={setPrevious} run={run} pending={pending} currentProjectId={currentProjectId} openDraft={openDraft} openImpact={openImpact} />}
        </li>;
      })}
    </ol>
    {page && <footer>
      <label><input type="checkbox" checked={page.resumeOnStartup} disabled={pending} onChange={event =>
        void run({ kind: 'preferences', resumeOnStartup: event.target.checked })} />启动时继续队列</label>
      {page.total > size && <>
        <IconButton aria-label="上一页" title="上一页" variant="secondary" icon={<ChevronLeft size={15} />}
          disabled={!offset} onClick={() => setOffset(offset - size)} />
        {offset + 1}–{Math.min(offset + size, page.total)} / {page.total}
        <IconButton aria-label="下一页" title="下一页" variant="secondary" icon={<ChevronRight size={15} />}
          disabled={offset + size >= page.total} onClick={() => setOffset(offset + size)} />
      </>}
    </footer>}
  </dialog>;
}
