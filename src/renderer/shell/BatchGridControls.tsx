import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { Shot } from '../../domain/models/shot';
import { exportFrameIndexAtOrAfter, frameTimeMs } from '../../domain/timeline/frame-grid';
import { DesktopRehearsalSchema, type DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { RehearsalBatchGridSchema, RehearsalBatchRankingSchema, type ObserveRehearsalAction } from '../../shared/desktop-automation-rehearsal-api';
import { RehearsalObservationControls } from './RehearsalObservationControls';
import { Button } from '../ui';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Session = z.infer<typeof DesktopRehearsalSchema>['session'];
type Ranked = { revision: number; setId: string; recommendations: { id: string; label: string; version: number; reason: string }[]; ranking: { screening: { id: string; label: string; decision: string }[]; measurement: { newMeasurements: number; reusedMeasurements: number }; diversity?: { status: string; unfilledSlots: number; missingDirections?: number }; observationProposal: { nextKeyframe?: { action: unknown }; continuousSound?: { action?: unknown; status: string } } } };
type Run = (action: Action) => Promise<Record<string, unknown>>;
type Row = { id: string; label: string; status: 'pending' | 'ready' | 'failed' | 'released'; attempts: number; error?: string;
  gridRow: { number: number; sourceNumber?: number; parameters: { label: string; value: number | string }[] } };
type Page = { setId: string; revision: number; baselineDigest: string; total: number; ready: number; pending: number;
  failed: number; released: number; mediaEvidence?: string; rows: Row[]; nextOffset: number | null };

const PAGE = 20;
const values = (text: string) => text.split(/[,，]/u).map(value => value.trim() ? Number(value) : NaN);
const statusLabel = { pending: '等待', ready: '就绪', failed: '失败', released: '预览已释放' };

export function BatchGridControls({ shot, fps, revision, disabled, dispatch, release, session, submitObservation }: {
  shot: Shot; fps: number; revision: number; disabled: boolean;
  dispatch(task: (run: Run) => Promise<void>): void;
  release(setId: string): Promise<void>;
  session?: Session;
  submitObservation?: (action: ObserveRehearsalAction) => Promise<DesktopAutomationResult>;
}) {
  const layers = shot.layers.filter(layer => !layer.locked && layer.source.kind === 'asset' && layer.id !== shot.backgroundLayerId);
  const [layerId, setLayerId] = useState(layers[0]?.id ?? '');
  const [frame, setFrame] = useState('0');
  const [x, setX] = useState('0,20,40');
  const [y, setY] = useState('0,10');
  const [mode, setMode] = useState<'all' | 'uniform' | 'random' | 'focus'>('all');
  const [count, setCount] = useState('4');
  const [seed, setSeed] = useState('1');
  const [focusRow, setFocusRow] = useState('1');
  const [page, setPage] = useState<Page>();
  const [rank, setRank] = useState<Ranked>();
  const [rankRequest, setRankRequest] = useState<string>();
  const [targetX, setTargetX] = useState('500'), [targetY, setTargetY] = useState('600');
  const [weight, setWeight] = useState('1');
  const [soundChoice, setSoundChoice] = useState(''), [soundOffset, setSoundOffset] = useState('0'), [soundWeight, setSoundWeight] = useState('1');
  const sounds = (shot.effectCues ?? []).flatMap(cue => cue.audioClipIds.flatMap(clipId => {
    const clip = shot.audioClips.find(row => row.id === clipId && !row.muted && row.volume > 0);
    return clip ? [{ cueId: cue.id, clipId, label: cue.name + ' · ' + clip.name }] : [];
  }));
  const sound = sounds.find(row => row.cueId + ':' + row.clipId === soundChoice);
  const ranking = RehearsalBatchRankingSchema.safeParse({ allPrepared: true, maxNewMeasurements: 12,
    geometry: { shotId: shot.id, layerId, frameIndex: Number(frame), target: { x: Number(targetX), y: Number(targetY) }, scalePx: 10, weight: Number(weight) },
    ...(sound && { sound: { shotId: shot.id, cueId: sound.cueId, clipId: sound.clipId, expectedOffsetMs: Number(soundOffset), scaleMs: 10, weight: Number(soundWeight) } }),
  });
  const rankingSignature = ranking.success ? JSON.stringify(ranking.data) : undefined;
  const [offset, setOffset] = useState(0);
  const alive = useRef(true);
  const registering = useRef(false);
  const owned = useRef<{ id: string; release: (setId: string) => Promise<void> } | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const group = owned.current;
      owned.current = undefined;
      if (group) void group.release(group.id).catch(() => undefined);
    };
  }, []);
  const timeMs = frame.trim() ? frameTimeMs(Number(frame), fps) : -1;
  const sampling = mode === 'all' ? undefined : mode === 'uniform'
    ? { kind: mode, count: Number(count) } : mode === 'random'
      ? { kind: mode, count: Number(count), seed: Number(seed) }
      : { kind: mode, count: Number(count), seed: Number(seed), focusRow: Number(focusRow) };
  const grid = RehearsalBatchGridSchema.safeParse({ version: 1, labelPrefix: '图片位移试演',
    axes: [
      { kind: 'layer-root-key', label: '横向偏移', shotId: shot.id, layerId, timeMs, property: 'transform.offsetX', values: values(x) },
      ...(y.trim() ? [{ kind: 'layer-root-key', label: '纵向偏移', shotId: shot.id, layerId, timeMs, property: 'transform.offsetY', values: values(y) }] : []),
    ], sampling });
  const canStart = grid.success && Number.isSafeInteger(Number(frame)) && Number(frame) >= 0 && timeMs < shot.durationMs &&
    layers.some(layer => layer.id === layerId) && (mode === 'all' || count.trim() && (mode === 'uniform' || seed.trim()) &&
      (mode !== 'focus' || focusRow.trim()));

  async function read(run: Run, setId: string, nextOffset: number) {
    const result = await run({ kind: 'batch-status', setId, offset: nextOffset, limit: PAGE });
    if (alive.current) { setPage(result as unknown as Page); setOffset(nextOffset); }
  }
  function start() {
    if (disabled || !canStart || !grid.success || page || registering.current || owned.current) return;
    const planId = crypto.randomUUID();
    dispatch(async run => {
      if (registering.current || owned.current || !alive.current) return;
      registering.current = true;
      try {
        const admitted = await run({ kind: 'start-batch', planId, expectedRevision: revision, goal: '普通图片位移网格', shotIds: [shot.id], grid: grid.data,
          lockedPaths: ['audioClips', 'dialogues', ...(shot.camera ? ['camera'] : [])].map(field => [{ field: 'shots' }, { id: shot.id }, { field }]) });
        if (admitted.status !== 'batch-registered' || admitted.setId !== planId) throw Error('批量登记回执不匹配。');
        const group = { id: planId, release };
        // The native reservation already exists even if its status page has
        // not returned. The old shot owns it, never the next mounted shot.
        if (!alive.current) { await group.release(group.id); return; }
        owned.current = group;
        // Keep the confirmed reservation visible if its first page fails.
        // It remains explicitly releasable and the page can be fetched again.
        setPage({ ...admitted, rows: [], nextOffset: null } as unknown as Page);
        setOffset(0);
        try { await read(run, planId, 0); }
        catch (error) { if (alive.current) throw error; }

      } finally { registering.current = false; }
    });
  }

  function update(action: Action) {
    if (disabled || !page || page.revision !== revision) return;
    dispatch(async run => { await run(action); setRankRequest(undefined); await read(run, page.setId, offset); });
  }
  if (!layers.length && !page) return null;
  const frozen = disabled || Boolean(page);
  const stale = Boolean(page && page.revision !== revision);
  const currentRank = rank?.setId === page?.setId && rank?.revision === revision ? rank : undefined;
  const proposal = currentRank?.ranking.observationProposal;
  const observationActions = session && proposal && rankRequest === rankingSignature ? [
    { label: '取初选关键画格', action: proposal.nextKeyframe?.action },
    { label: '取初选接触声连续窗口', action: proposal.continuousSound?.action },
  ].flatMap(row => {
    if (!row.action || typeof row.action !== 'object') return [];
    const parsed = DesktopRehearsalSchema.safeParse({ name: 'rehearsal', session, action: { ...row.action, jobId: session.sessionId } });
    return parsed.success && parsed.data.action.kind === 'observe' ? [{ label: row.label, action: parsed.data.action }] : [];
  }) : [];
  function screen(maxNewMeasurements: number) {
    if (disabled || !page || stale || !ranking.success || !rankingSignature) return;
    dispatch(async run => {
      const result = await run({ kind: 'batch-shortlist', setId: page.setId, limit: 5,
        ranking: { ...ranking.data, maxNewMeasurements } });
      if (alive.current) { setRank(result as unknown as Ranked); setRankRequest(rankingSignature); }
    });
  }
  return <details>
    <summary>图片位移批量试演</summary>
    <p>按当前镜头原生帧排列明确参数；仅生成私有候选，不改正式工程、对白或声音。</p>
    <fieldset disabled={frozen}>
      <label>图片<select value={layerId} onChange={event => setLayerId(event.target.value)}>
        {layers.map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
      </select></label>
      <label>原生帧<input type="number" min={0} value={frame} onChange={event => setFrame(event.target.value)} /></label>
      <label>横向偏移值（逗号分隔）<input value={x} onChange={event => setX(event.target.value)} /></label>
      <label>纵向偏移值（留空为单轴）<input value={y} onChange={event => setY(event.target.value)} /></label>
      <label>取样方式<select value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
        <option value="all">完整网格</option><option value="uniform">均匀取样</option>
        <option value="random">固定种子随机</option><option value="focus">重点加密</option>
      </select></label>
      {mode !== 'all' && <label>取样数量<input type="number" min={1} max={100} value={count} onChange={event => setCount(event.target.value)} /></label>}
      {(mode === 'random' || mode === 'focus') && <label>种子<input type="number" min={0} max={0xffffffff} value={seed} onChange={event => setSeed(event.target.value)} /></label>}
      {mode === 'focus' && <label>原网格重点编号<input type="number" min={1} max={100} value={focusRow} onChange={event => setFocusRow(event.target.value)} /></label>}
      {!canStart && <p>请提供镜头内准确帧、每轴不同的有限数值，合计不超过 100 个组合。</p>}
      <Button disabled={frozen || !canStart} onClick={start}>登记批量计划</Button>
    </fieldset>
    {page && <section aria-label="批量计划结果">
      <p>{page.mediaEvidence === 'actual-file-digests' ? '已记录登记时实际素材字节摘要，重建前重新核验；仍须通过正式预览核对画音。' : '实际素材版本未完整核对，原编号仅为计划记录，不能认作可精确重建。'}<br />请求 {page.total}；就绪 {page.ready}；等待 {page.pending}；失败 {page.failed}；已释放 {page.released}。</p>
      {stale && <p>工程修订已变化；以下仅为原计划记录。结束整组后可重新登记。</p>}
      <details><summary>计划与基线编号</summary><p>{page.setId} · {page.baselineDigest}</p></details>
      <Button disabled={disabled || stale || !page.rows.some(row => row.status === 'pending')} onClick={() => update({
        kind: 'batch-advance', setId: page.setId, expectedRevision: revision,
        candidateIds: page.rows.filter(row => row.status === 'pending').slice(0, 8).map(row => row.id),
      })}>推进本页最多八项</Button>
      <details><summary>初选与正式观察</summary>
        <label>目标舞台 X<input type="number" value={targetX} onChange={event => setTargetX(event.target.value)} /></label>
        <label>目标舞台 Y<input type="number" value={targetY} onChange={event => setTargetY(event.target.value)} /></label>
        <label>几何权重<input type="number" min="0.01" max="100" value={weight} onChange={event => setWeight(event.target.value)} /></label>
        {!!sounds.length && <><label>接触声音<select value={soundChoice} onChange={event => setSoundChoice(event.target.value)}>
          <option value="">不查接触声</option>{sounds.map(row => <option key={row.cueId + ':' + row.clipId} value={row.cueId + ':' + row.clipId}>{row.label}</option>)}
        </select></label>{sound && <><label>预期相对毫秒<input type="number" value={soundOffset} onChange={event => setSoundOffset(event.target.value)} /></label>
          <label>声时钟权重<input type="number" min="0.01" max="100" value={soundWeight} onChange={event => setSoundWeight(event.target.value)} /></label></>}</>}
        <Button disabled={disabled || stale || !ranking.success || !targetX.trim() || !targetY.trim() || !page.ready}
          onClick={() => screen(12)}>按本轮预算初选</Button>
        <Button disabled={disabled || stale || !ranking.success || !currentRank} onClick={() => screen(0)}>仅重排已有实测</Button>
        {currentRank && <>
          {rankRequest !== rankingSignature && <p>参数已变化；以下为上轮结果，重新初选后才提供新观察建议。</p>}
          <p>新增测量 {currentRank.ranking.measurement.newMeasurements}；复用测量 {currentRank.ranking.measurement.reusedMeasurements}。未查声画不计通过。
            {currentRank.ranking.diversity?.missingDirections !== undefined ? '实际缺少方向 ' + currentRank.ranking.diversity.missingDirections : '本位移网格未声明表演方向，不证明五种不同方向。'}</p>
          <ul>{currentRank.ranking.screening.map(row => <li key={row.id}>{row.label} · {row.id} · {row.decision}</li>)}</ul>
          {proposal?.continuousSound && !proposal.continuousSound.action && <p>带声窗口未获建议：{proposal.continuousSound.status}</p>}
          {session && submitObservation && <RehearsalObservationControls
            setId={page.setId} shotId={shot.id} revision={revision} session={session}
            candidates={currentRank.recommendations} currentFrame={Number(frame)} frameCount={exportFrameIndexAtOrAfter(shot.durationMs, fps)}
            output={{ width: 960, height: 540 }} shortlistActions={observationActions} submit={submitObservation} />}
        </>}
      </details>
      {page.rows.map(row => <div key={row.gridRow.number}>
        <p>方案 {row.gridRow.number}{row.gridRow.sourceNumber !== undefined && '（原网格 ' + row.gridRow.sourceNumber + '）'} ·
          {' ' + row.gridRow.parameters.map(item => item.label + ' ' + item.value).join(' / ')} · {statusLabel[row.status]}{row.error && '：' + row.error}</p>
        {row.status === 'ready' && <>
          <Button disabled={disabled || stale} onClick={() => dispatch(async run => {
            await run({ kind: 'preview', setId: page.setId, candidateId: row.id, shotId: shot.id });
          })}>预览方案 {row.gridRow.number}</Button>
          <Button disabled={disabled || stale} onClick={() => update({ kind: 'release', setId: page.setId, candidateId: row.id })}>释放方案 {row.gridRow.number} 预览</Button>
        </>}
        {row.status === 'failed' && <Button disabled={disabled || stale} onClick={() => update({ kind: 'batch-advance',
          setId: page.setId, expectedRevision: revision, candidateIds: [row.id], retryFailed: true })}>重试方案 {row.gridRow.number}</Button>}
        {row.status === 'released' && <Button disabled={disabled || stale} onClick={() => update({ kind: 'batch-rebuild',
          setId: page.setId, expectedRevision: revision, expectedBaseline: page.baselineDigest, number: row.gridRow.number })}>重建方案 {row.gridRow.number}</Button>}
      </div>)}
      <Button disabled={disabled} onClick={() => dispatch(run => read(run, page.setId, offset))}>刷新本页</Button>
      <Button disabled={disabled || offset === 0} onClick={() => dispatch(run => read(run, page.setId, Math.max(0, offset - PAGE)))}>上一页</Button>
      <Button disabled={disabled || page.nextOffset === null} onClick={() => dispatch(run => read(run, page.setId, page.nextOffset!))}>下一页</Button>
      <Button disabled={disabled} onClick={() => dispatch(async () => {
        const group = owned.current;
        if (group?.id !== page.setId) return;
        owned.current = undefined;
        try { await group.release(group.id); }
        catch (failure) { if (alive.current) owned.current = group; throw failure; }
        if (alive.current) { setPage(undefined); setRank(undefined); }
      })}>结束整组（不再可重建）</Button>
    </section>}
  </details>;
}
