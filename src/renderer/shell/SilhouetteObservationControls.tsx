import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import type { Project, Shot } from '../../domain/models';
import { listShotOccurrences } from '../../domain/services/StagePickService';
import { resolveShotCoverageMasks } from '../../domain/coverage-mask';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../domain/timeline/frame-grid';
import { ExportObservationRegionSchema, FocusVisibilitySchema, MAX_SILHOUETTE_WINDOW_FRAMES, ObservationSilhouetteProbeSchema,
  ObservationSilhouetteWindowSchema, observationRegionFits, peakFocusForeground } from '../../shared/desktop-frame-observation';
import type { RehearsalObservationControl } from '../../shared/desktop-automation-rehearsal-api';
import { Button } from '../ui';

const Receipt = z.object({
  tipLayerId: z.uuid().optional(), focusRegion: ExportObservationRegionSchema.optional(),
  jobId: z.uuid(), revision: z.int().nonnegative(), kind: z.literal('silhouette-observation'),
  status: z.enum(['running', 'completed', 'partial', 'unknown', 'failed', 'cancelled']),
  reason: z.string().optional(), mediaFreshness: z.enum(['frozen-only', 'verified-current', 'unverified-current']).optional(),
  measuredSamples: z.int().nonnegative(),
  contourScope: z.string().optional(),
  frameSamples: z.array(z.object({
    shotTimeMs: z.int().nonnegative(), status: z.enum(['unknown', 'measured']),
    protrusionPx: z.number().nullable().optional(), visibleAlphaFraction: z.number().nullable().optional(),
    focusVisibility: FocusVisibilitySchema.optional(),
    visibilityBreakdown: z.object({ scope: z.enum(['in-stage-alpha-only', 'full-contour-alpha']),
      fullContourVisibleFraction: z.number().min(0).max(1).nullable(),
      outOfStageLossFraction: z.number().min(0).max(1).optional(),
      selfClipLossFraction: z.number().min(0).max(1).nullable().optional(),
      selfOcclusionLossFraction: z.number().min(0).max(1).nullable().optional(),
      maskLossFraction: z.number().min(0).max(1).nullable(),
      foregroundLossFraction: z.number().min(0).max(1).nullable(),
    }).optional(),
  })).max(MAX_SILHOUETTE_WINDOW_FRAMES),
  peakAmongMeasuredSamples: z.object({ shotTimeMs: z.int().nonnegative(), protrusionPx: z.number() }).nullable().optional(),
  peakForegroundAmongMeasuredSamples: z.object({
    shotTimeMs: z.int().nonnegative(), foregroundLossFraction: z.number().min(0).max(1),
  }).nullable().optional(),
});

type Result = z.infer<typeof Receipt>;
type Job = { id: string; from: number; to: number };

/** Treat a mark as a fixed screen box only. Choosing a different subject
 * is useful when the center of the mark actually hit a foreground prop. */
function directorBoxes(project: Project, shot: Shot) {
  const marks = shot.reviewMarks ?? [];
  const occurrences = marks.some(mark => mark.occurrence) ? listShotOccurrences(project, shot.id) : [];
  const activeTake = project.shotTakes?.find(set => set.shotId === shot.id)?.activeId;
  return marks.flatMap(mark => {
    if (mark.tool !== 'box' || (shot.camera?.mode === 'manual' && !mark.camera)) return [];
    const { occurrence } = mark;
    const source = occurrence && occurrences.find(row => row.sequenceId === occurrence.sequenceId &&
      row.occurrenceId === occurrence.occurrenceId && row.takeId === occurrence.takeId && row.takeId === activeTake &&
      row.sourceInMs <= mark.timeMs && mark.timeMs < row.sourceOutMs);
    if (occurrence && !source) return [];
    const a = mark.points[0]!, b = mark.points.at(-1)!;
    const x = Math.floor(Math.min(a.x, b.x)), y = Math.floor(Math.min(a.y, b.y));
    const region = ExportObservationRegionSchema.safeParse({ x, y,
      width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y });
    if (!region.success || !observationRegionFits(region.data, project.width, project.height)) return [];
    const label = (source ? '出场 ' + source.index + ' · ' : '') + (mark.text || mark.target?.name || '画框');
    return [{ id: mark.id, timeMs: mark.timeMs, label, region: region.data }];
  });
}

/** Current formal Shot only. Both the CLI and these controls use the very
 * same native isolated-part capture and its verified retained pixel receipt. */
export function SilhouetteObservationControls({ project, shot, revision, session, currentTimeMs, blocked, onSeek, getVisibilityEpoch }: {
  project: Project; shot: Shot; revision: number; session: RehearsalObservationControl['session'];
  currentTimeMs: number; blocked: boolean; onSeek?: (shotTimeMs: number) => void;
  getVisibilityEpoch?: () => number;
}) {
  const choices = shot.layers.flatMap(layer => {
    if (layer.id === shot.backgroundLayerId || layer.source.kind !== 'character') return [];
    const characterId = layer.source.characterId;
    const actor = project.characters.find(item => item.id === characterId);
    if (actor?.mode !== 'adaptive-parts' || actor.parts.length < 2) return [];
    return [{ id: layer.id, label: layer.name + ' · ' + actor.name,
      parts: actor.parts.map(part => ({ id: part.partId, label: (part.displayName || part.partId) +
        (actor.bitmapSkins?.some(skin => skin.partId === part.partId) ? '（位图蒙皮绑定）' :
          actor.vectorSkins?.some(skin => skin.partId === part.partId) ? '（矢量蒙皮绑定）' : '') })) }];
  });
  const { maskLayerIds } = resolveShotCoverageMasks(shot);
  const layers = shot.layers.filter(row => row.visible && row.id !== shot.backgroundLayerId &&
    !maskLayerIds.has(row.id) && (row.source.kind === 'asset' || row.source.kind === 'character'));
  const whole = choices.length === 0;
  const count = shot.durationMs > 0 ? frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1, project.fps), project.fps) + 1 : 0;
  const start = Math.max(0, Math.min(count - 1, frameIndexForTimeMs(currentTimeMs, project.fps)));
  const [layer, setLayer] = useState('');
  const [boxId, setBoxId] = useState('');
  const [showLayer, setShowLayer] = useState(false);
  const [ignored, setIgnored] = useState<ReadonlySet<number>>(new Set());
  const boxes = useMemo(() => whole ? directorBoxes(project, shot) : [], [whole, project, shot]);
  const focusRegion = boxes.find(box => box.id === boxId)?.region;
  const [tip, setTip] = useState('');
  const [torso, setTorso] = useState<string[]>([]);
  const [from, setFrom] = useState(start);
  const [to, setTo] = useState(Math.min(count - 1, start + MAX_SILHOUETTE_WINDOW_FRAMES - 1));
  const [job, setJob] = useState<Job>();
  const [receipt, setReceipt] = useState<Result>();
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const selected = choices.find(row => row.id === layer);
  const input = whole && layers.some(row => row.id === layer)
    ? ObservationSilhouetteProbeSchema.safeParse({ tipLayerId: layer, includeVisibilityBreakdown: true,
      ...(focusRegion && { focusRegion }) })
    : selected && selected.parts.some(row => row.id === tip) &&
    torso.every(id => selected.parts.some(row => row.id === id))
    ? ObservationSilhouetteProbeSchema.safeParse({ tipLayerId: layer, torsoLayerId: layer, tipPartId: tip,
      torsoPartIds: torso, includeProtrusion: true, includeVisibilityBreakdown: true }) : undefined;
  const window = ObservationSilhouetteWindowSchema.safeParse({ kind: 'silhouette-window', startFrame: from, endFrame: to });
  const busy = waiting || receipt?.status === 'running';
  const valid = !!input?.success && window.success && to < count && (!boxId || !!focusRegion);
  function reset() { setJob(undefined); setReceipt(undefined); setError(''); generation.current++; }

  async function run(operation: 'start-silhouette' | 'status-silhouette' | 'cancel-silhouette', active: Job, request?: RehearsalObservationControl,
    seekTime?: number) {
    const version = ++generation.current;
    const visibilityEpoch = getVisibilityEpoch?.();
    const current = () => generation.current === version;
    setWaiting(true); setError('');
    try {
      const result = await globalThis.window.pandaStage.desktopAutomation.rehearsalObservationControl(request ?? {
        operation: operation === 'cancel-silhouette' ? 'cancel-silhouette' : 'status-silhouette',
        jobId: active.id, session, expectedRevision: revision,
      });
      if (!current()) return;
      if (!result.ok) { setReceipt(undefined); setError(result.message); return; }
      const value = Receipt.parse(result.data);
      const expectedTimes = Array.from({ length: active.to - active.from + 1 }, (_, index) => frameTimeMs(active.from + index, project.fps));
      if (value.measuredSamples && (value.focusRegion || focusRegion) &&
          (value.tipLayerId !== layer || !value.focusRegion || !focusRegion ||
            !(['x', 'y', 'width', 'height'] as const).every(key => value.focusRegion![key] === focusRegion[key])))
        throw new Error('关注范围或图层已变化，请重新测量。');
      if (value.jobId !== active.id || value.revision !== revision || value.frameSamples.length !== expectedTimes.length ||
          !value.frameSamples.every((sample, index) => sample.shotTimeMs === expectedTimes[index]) ||
          value.measuredSamples !== value.frameSamples.filter(sample => sample.status === 'measured').length)
        throw new Error('轮廓观察回执的帧范围或版本不符，请重新核对。');
      setReceipt(value);
      if (seekTime !== undefined) {
        if (visibilityEpoch !== getVisibilityEpoch?.()) return;
        if (value.mediaFreshness === 'verified-current' && (value.status === 'completed' || value.status === 'partial') &&
            value.frameSamples.some(row => row.shotTimeMs === seekTime && row.status === 'measured' && row.visibilityBreakdown))
          onSeek?.(seekTime);
        else setError('画格或素材已变化，请重新测量。');
      }
    } catch (cause) {
      if (current()) { setReceipt(undefined); setError(cause instanceof Error ? cause.message : '轮廓观察回执不可读。'); }
    } finally { if (current()) setWaiting(false); }
  }

  if ((whole && !layers.length) || count <= 0) return null;
  const verifiedMedia = receipt?.mediaFreshness === 'verified-current';
  const verified = verifiedMedia && (receipt.status === 'completed' || receipt.status === 'partial');
  const format = (ms: number) => 'F' + frameIndexForTimeMs(ms, project.fps);
  const percent = (value: number | null | undefined) => value == null ? '未知' : (value * 100).toFixed(1) + '%';
  const peak = receipt?.peakForegroundAmongMeasuredSamples;
  const focusPeak = verified && focusRegion && receipt ? peakFocusForeground(receipt.frameSamples, ignored) : null;
  const character = receipt?.contourScope === 'composited-character-layer';
  return <details><summary>{whole ? '图层遮挡' : '原生部件轮廓与外伸'}</summary>
    {!whole && <p>仅测当前正式镜头中的同一角色，选择指尖部件与排除手臂的躯干部件。实际像素来自原生透明画面；出画、自遮挡及前景贡献未能证明时保持未知。不测未采用的排练候选。</p>}
    <fieldset disabled={blocked || busy}>
      {whole ?
        <label>观察图层<select value={layer} onChange={event => { reset(); setLayer(event.target.value); }}>
          <option value="">选择图层</option>{layers.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>
      : <>
      <label>角色实例<select value={layer} onChange={event => { reset(); setLayer(event.target.value); setTip(''); setTorso([]); }}>
        <option value="">选择角色</option>{choices.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select></label>
      <label>指尖部件<select disabled={!selected} value={tip} onChange={event => {
        reset(); setTip(event.target.value); setTorso(prior => prior.filter(id => id !== event.target.value));
      }}>
        <option value="">选择指尖</option>{selected?.parts.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select></label>
      <label>躯干部件（排除手臂，最多32个）<select multiple disabled={!selected} value={torso}
        onChange={event => { reset(); setTorso(Array.from(event.currentTarget.selectedOptions, row => row.value)); }}>
        {selected?.parts.filter(row => row.id !== tip).map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select></label>
      </>}
      {!!boxes.length && <label>关注范围<select aria-label="关注范围" value={boxId}
        onChange={event => { reset(); setBoxId(event.target.value); }}>
        <option value="">整个图层</option>
        {boxes.map((box, index) => <option key={box.id} value={box.id}>
          {format(box.timeMs)} · {box.label} · 固定框 {index + 1}</option>)}
      </select></label>}
      <label>轮廓起帧<input type="number" min={0} max={count - 1} value={Number.isNaN(from) ? '' : from}
        onChange={event => { reset(); setFrom(event.target.valueAsNumber); }} /></label>
      <label>轮廓末帧（连续最多16帧）<input type="number" min={from} max={Math.min(count - 1, from + 15)}
        value={Number.isNaN(to) ? '' : to} onChange={event => { reset(); setTo(event.target.valueAsNumber); }} /></label>
      <Button disabled={!valid} onClick={() => {
        if (!input?.success || !window.success || !valid) return;
        const active = { id: crypto.randomUUID(), from, to };
        setJob(active); setReceipt(undefined); setIgnored(new Set());
        void run('start-silhouette', active, { operation: 'start-silhouette', jobId: active.id, session,
          expectedRevision: revision, shotId: shot.id, samples: window.data, silhouetteProbe: input.data });
      }}>{whole ? '测量图层遮挡' : '测量原生轮廓'}</Button>
    </fieldset>
    {job && <Button variant="secondary" disabled={blocked || waiting} onClick={() => void run('status-silhouette', job)}>核对当前轮廓证据</Button>}
    {job && receipt?.status === 'running' && <Button variant="secondary" disabled={blocked || waiting}
      onClick={() => void run('cancel-silhouette', job)}>停止轮廓观察</Button>}
    {waiting && <p role="status">正在请求原生轮廓回执。</p>}
    {receipt && <div aria-label="轮廓观察回执">
      <p>{receipt.status === 'running' ? '已进入观察队列，完成后核对当前证据。' : verified
        ? '已核对当前素材：' + receipt.measuredSamples + '/' + receipt.frameSamples.length + ' 帧。'
        : '尚无当前可核验的真实轮廓证据。'} {receipt.reason}
        {verified && whole && (character ? '不含字幕，角色内部自裁与自遮挡未知。' : '不含字幕。')}</p>
      {!whole && <p>外伸仍按画面内像素；仅在完整轮廓原生栅格已核对时显示全轮廓与出画比例，部件可见贡献未知（无法证明时）。</p>}
      {verified && focusRegion && <div>
        {focusPeak && (focusPeak.foregroundLossFraction > 0 ? <>
          框内前景最多 {format(focusPeak.shotTimeMs)} · {percent(focusPeak.foregroundLossFraction)}
          <Button variant="secondary" disabled={blocked || busy}
            onClick={() => setIgnored(new Set(ignored).add(focusPeak.shotTimeMs))}>本次忽略 {format(focusPeak.shotTimeMs)}</Button>
        </> : ignored.size ? '其余已测目标未被前景遮挡' : '框内已测目标未被前景遮挡')}
        <Button variant="secondary" disabled={blocked || busy} onClick={() => setShowLayer(!showLayer)}>
          {showLayer ? '收起整层' : '对照整层'}</Button>
      </div>}
      {verified && whole && peak && receipt.frameSamples.some(sample => sample.status === 'measured' &&
        sample.shotTimeMs === peak.shotTimeMs && sample.visibilityBreakdown?.scope === 'full-contour-alpha' &&
        sample.visibilityBreakdown.foregroundLossFraction === peak.foregroundLossFraction) &&
        <p>已测全轮廓前景遮挡峰值：{format(peak.shotTimeMs)} · {percent(peak.foregroundLossFraction)}</p>}
      {verified && receipt.peakAmongMeasuredSamples && <p>已测帧峰值：{format(receipt.peakAmongMeasuredSamples.shotTimeMs)} · {receipt.peakAmongMeasuredSamples.protrusionPx.toFixed(2)} px。</p>}
      <ul>{receipt.frameSamples.map(sample => whole ? <li key={sample.shotTimeMs}>
        {verified && sample.status === 'measured' && sample.visibilityBreakdown ? <>
          {onSeek && job ? <Button variant="secondary" disabled={blocked || busy}
            onClick={() => void run('status-silhouette', job, undefined, sample.shotTimeMs)}>{format(sample.shotTimeMs)}</Button> : format(sample.shotTimeMs)}
          {focusRegion && (sample.focusVisibility?.targetAlpha
            ? ' · 框内可见 ' + percent(sample.focusVisibility.visibleFraction) +
              ' · 遮罩 ' + percent(sample.focusVisibility.maskLossFraction) +
              ' · 前景 ' + percent(sample.focusVisibility.foregroundLossFraction)
            : sample.focusVisibility ? ' · 框内没有目标' : ' · 框内未知')}
          {focusRegion && ignored.has(sample.shotTimeMs) && <Button variant="secondary" disabled={blocked || busy}
            onClick={() => setIgnored(prior => {
              const next = new Set(prior); next.delete(sample.shotTimeMs); return next;
            })}>恢复 {format(sample.shotTimeMs)}</Button>}
          {(!focusRegion || showLayer) && <>{sample.visibilityBreakdown.scope === 'full-contour-alpha'
            ? (character ? ' · 合成后整层可见 ' : ' · 全轮廓可见 ') + percent(sample.visibilityBreakdown.fullContourVisibleFraction) +
              ' · 出画 ' + percent(sample.visibilityBreakdown.outOfStageLossFraction)
            : ' · 画内可见 ' + percent(sample.visibleAlphaFraction) + ' · 出画未知'}
          {' · 遮罩 ' + percent(sample.visibilityBreakdown.maskLossFraction) +
            ' · 前景合计 ' + percent(sample.visibilityBreakdown.foregroundLossFraction)}</>}
        </> : format(sample.shotTimeMs) + '：未知／未查'}
      </li> : <li key={sample.shotTimeMs}>{format(sample.shotTimeMs)}：{verified &&
        sample.status === 'measured' && typeof sample.protrusionPx === 'number' ? sample.protrusionPx.toFixed(2) + ' px' : '未知／未查'}
        {verifiedMedia && sample.visibilityBreakdown?.scope === 'full-contour-alpha' && <span>
          {' · 出画 ' + percent(sample.visibilityBreakdown.outOfStageLossFraction) +
            ' · 自裁 ' + percent(sample.visibilityBreakdown.selfClipLossFraction) +
            ' · 自遮挡 ' + percent(sample.visibilityBreakdown.selfOcclusionLossFraction) +
            ' · 遮罩 ' + percent(sample.visibilityBreakdown.maskLossFraction) +
            ' · 前景 ' + percent(sample.visibilityBreakdown.foregroundLossFraction) +
            ' · 全轮廓可见 ' + percent(sample.visibilityBreakdown.fullContourVisibleFraction)}
        </span>}</li>)}</ul>
      {verified && receipt.frameSamples.some(sample => sample.status === 'unknown') &&
        <p>未知帧不桥接为连续证据。可重新测量原窗口；不会把不同冻结任务自动拼成一个结果。</p>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
