import { useState } from 'react';
import type { z } from 'zod';
import type { Shot } from '../../../domain';
import { ApprovedCameraSelectionSchema, type CameraBorrowSource, type CameraBorrowTarget } from '../../../domain/models/cameraBorrow';
import { readShotTake } from '../../../domain/services/RehearsalChanges';
import type { cameraBorrowCatalog } from '../../../domain/services/CameraBorrowService';
import type { DesktopCameraBorrowSchema } from '../../../shared/desktop-automation-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';

type Command = z.infer<typeof DesktopCameraBorrowSchema>;
type Catalog = ReturnType<typeof cameraBorrowCatalog>;
const sizes = [{ name: '全景', zoom: 1 }, { name: '中景', zoom: 1.35 }, { name: '近景', zoom: 1.7 }] as const;
const concerns = [{ name: '左侧', u: .32 }, { name: '中间', u: .5 }, { name: '右侧', u: .68 }] as const;
const clocks = [['startMs', '开始'], ['eventMs', '事件'], ['cutA', '第一切'], ['cutB', '第二切'], ['endMs', '结束']] as const;

function Select({ label, value, options, set }: {
  label: string; value: string; options: { id: string; name: string }[]; set: (id: string) => void;
}) {
  return <label>{label}<select value={value} onChange={event => set(event.target.value)}>
    <option value="">请选择</option>{options.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
  </select></label>;
}

export function CameraBorrowControl({ snapshot, shot, timeMs, suspended }: {
  snapshot: EditorProjectSnapshot; shot: Shot; timeMs: number; suspended: boolean;
}) {
  const [mode, setMode] = useState<'saved' | 'approved' | 'manual'>('saved');
  const [approvedText, setApprovedText] = useState('');
  const [catalog, setCatalog] = useState<{ data: Catalog; token?: string; snapshot: EditorProjectSnapshot }>();
  const [sequenceId, setSequence] = useState('');
  const [sequenceChosen, setSequenceChosen] = useState(false);
  const [firstId, setFirst] = useState('');
  const [anchor, setAnchor] = useState('');
  const [targetOccurrence, setTargetOccurrence] = useState('');
  const [targetMarkerId, setTargetMarker] = useState('');
  const [manualTargetMs, setManualTarget] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState('stage');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [assetId, setAsset] = useState('');
  const [consent, setConsent] = useState(false);
  const [clock, setClock] = useState({ startMs: 0, eventMs: 500, cutA: 1000, cutB: 2000, endMs: 3000 });
  const [framing, setFraming] = useState([{ size: 0, concern: 1 }, { size: 1, concern: 0 }, { size: 2, concern: 2 }]);
  const [plan, setPlan] = useState<{ snapshot: EditorProjectSnapshot; digest: string; cuts: number[]; aspectChanged: boolean; skippedSamples: number; previewed: boolean }>();
  const instanceId = editorProjectStore.getProjectInstanceId();
  const catalogLive = catalog?.snapshot === snapshot && !!catalog.data.approvedHistory === (mode === 'approved') ? catalog : undefined;
  const sequence = sequenceChosen ? catalogLive?.data.sequences.find(item => item.sequenceId === (sequenceId || undefined)) : undefined;
  const entryIndex = sequence?.entries.findIndex(item => item.id === firstId) ?? -1;
  const trio = entryIndex < 0 ? [] : sequence?.entries.slice(entryIndex, entryIndex + 3) ?? [];
  const sourceMarkers = trio.flatMap(row => row.markers.map(marker => ({ id: row.id + ':' + marker.id, name: row.label + ' · ' + marker.name })));
  const reset = () => { setPlan(undefined); setSaved(''); setError(''); };
  const source: CameraBorrowSource | undefined = mode !== 'manual'
    ? catalogLive && trio.length === 3 && anchor ? { kind: 'saved-camera', sourceToken: catalogLive.token, sequenceId: sequence?.sequenceId,
      firstId, anchorEntryId: anchor.split(':')[0]!, markerId: anchor.split(':')[1]!,
      ...(catalogLive.data.approvedHistory && { approvedHistory: catalogLive.data.approvedHistory.selection }) } : undefined
    : assetId && consent ? { kind: 'manual-video', assetId, authorizedReference: true, startMs: clock.startMs, endMs: clock.endMs,
      eventMs: clock.eventMs, cuts: [clock.cutA, clock.cutB], labels: [
        concerns[framing[0]!.concern]!.name, concerns[framing[1]!.concern]!.name, concerns[framing[2]!.concern]!.name,
      ], samples: [clock.startMs, clock.cutA, clock.cutB].map((timeMs, i) => ({
        timeMs, u: concerns[framing[i]!.concern]!.u, v: .5, zoom: sizes[framing[i]!.size]!.zoom, rotationDeg: 0,
      })) as Extract<CameraBorrowSource, { kind: 'manual-video' }>['samples'] } : undefined;
  const output = profile === 'portrait' ? { width: 1080, height: 1920, fit: 'crop' as const }
    : profile === 'square' ? { width: 1080, height: 1080, fit: 'crop' as const } : undefined;
  const targetEntries = (snapshot.project.editorialSequences ?? []).flatMap(item => item.occurrences
    .filter(entry => entry.shotId === shot.id).map(entry => ({ id: item.id + ':' + entry.id, name: item.name + ' · ' + entry.sourceInMs + ' ms' })));
  const [targetSequenceId, occurrenceId] = targetOccurrence.split(':');
  const entry = snapshot.project.editorialSequences?.find(row => row.id === targetSequenceId)?.occurrences.find(row => row.id === occurrenceId);
  const takes = snapshot.project.shotTakes?.find(row => row.shotId === shot.id);
  const inactive = entry?.takeId && entry.takeId !== takes?.activeId ? takes?.takes.find(row => row.id === entry.takeId) : undefined;
  const targetMarkers = (() => {
    try { return (inactive ? readShotTake(shot, inactive.overrides) : shot).timelineMarkers ?? []; }
    catch { return []; } // Invalid alternate markers must not fall back to live event IDs.
  })();
  const target: CameraBorrowTarget = { shotId: shot.id, ...(targetOccurrence && { sequenceId: targetSequenceId, occurrenceId }),
    ...(targetMarkerId ? { markerId: targetMarkerId } : { manualTargetMs }), output };
  const run = async (action: Command['action']) => {
    const state = await window.pandaStage.desktopAutomation.rehearsal({ name: 'query', target: { kind: 'project' } });
    const session = state.ok ? state.data.session as Command['session'] | undefined : undefined;
    if (!session || session.projectId !== snapshot.project.id || session.instanceId !== instanceId ||
      editorProjectStore.getSnapshot() !== snapshot) throw new Error('当前工程已变更。');
    const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'editorial.camera-borrow', session,
      expectedRevision: snapshot.revision, action });
    if (!result.ok) throw new Error(result.message);
    return result.data;
  };
  const task = (operation: () => Promise<void>) => {
    if (busy || suspended) return;
    setBusy(true); setError('');
    void operation().catch(cause => {
      if (mode === 'approved') { setCatalog(undefined); setPlan(undefined); setSequenceChosen(false); setFirst(''); setAnchor(''); }
      setError(cause instanceof Error ? cause.message : '摄影方案未完成。');
    }).finally(() => setBusy(false));
  };
  const loadCatalog = (other: boolean) => task(async () => {
    let token: string | undefined;
    if (other) {
      const chosen = await window.pandaStage.projectResourceImport.chooseSource({
        projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
        openInstanceId: instanceId ?? undefined,
      });
      if (!chosen.ok) throw new Error(chosen.error.message);
      if (chosen.status === 'cancelled') return;
      token = chosen.sourceToken;
    }
    const data = await run({ kind: 'source', sourceToken: token });
    setCatalog({ data: data as Catalog, token, snapshot });
    setSequence(''); setSequenceChosen(false); setFirst(''); setAnchor(''); reset();
  });
  const loadApprovedCatalog = () => task(async () => {
    setCatalog(undefined); setPlan(undefined);
    const approvedHistory = ApprovedCameraSelectionSchema.parse(JSON.parse(approvedText));
    const data = await run({ kind: 'source', approvedHistory }) as Catalog;
    if (!data.approvedHistory || data.approvedHistory.selection.token !== approvedHistory.token) throw new Error('没有同一来源的正式认可回执。');
    setCatalog({ data, snapshot });
    setSequence(''); setSequenceChosen(false); setFirst(''); setAnchor(''); reset();
    if (!data.sequences.length) setError('获准区间没有可核对的真实保存连续三段；不能补造切点。');
  });
  const currentPlan = plan?.snapshot === snapshot ? plan : undefined;
  const borrowed = (snapshot.project.editorialSequences ?? []).filter(row => row.cameraBorrow?.targetShotId === shot.id);
  return <details><summary>只借取景与切点</summary>
    {borrowed.map(row => {
      const receipt = row.cameraBorrow!, old = receipt.source;
      return <details key={row.id}><summary>{row.name} · 借用来源</summary>
        <p>{old.kind === 'saved-camera' ? old.projectName + ' · 保存版' : old.assetName + ' · 人工手标'}</p>
        {old.kind === 'saved-camera' && old.approvedHistory && <p>借用时的认可：{old.approvedHistory.purpose} · {old.approvedHistory.reason} · {old.approvedHistory.conditions}（历史回执，非当前授权）</p>}
        <p>{receipt.sourceLabels.join(' → ')} · 原切点 {receipt.sourceCuts.join(' / ')} ms</p>
        <p>借用时新切点 {receipt.targetCuts.join(' / ')} ms · {receipt.alignment === 'manual' ? '手调对齐' : '按标记对齐'}</p>
        <Button variant="secondary" disabled={busy || suspended} onClick={() => task(async () => {
          const result = await run({ kind: 'inspect', sequenceId: row.id, preview: true });
          if (!result.previewed) setError('关闭现有预览后再查看。');
        })}>原速查看已保存方案</Button>
      </details>;
    })}
    <fieldset disabled={suspended || busy} className="animation-curve-fields">
      <label>来源<select value={mode} onChange={event => { setMode(event.target.value as typeof mode); setCatalog(undefined); setSequenceChosen(false); setFirst(''); setAnchor(''); reset(); }}>
        <option value="saved">保存的原工程</option><option value="approved">系列已认可场景</option><option value="manual">已授权外片 · 手标</option>
      </select></label>
      {mode !== 'manual' ? <>
        {mode === 'saved' ? <>
        <Button variant="secondary" onClick={() => loadCatalog(false)}>读当前工程的保存版</Button>
        <Button variant="secondary" onClick={() => loadCatalog(true)}>选另一保存工程</Button></> : <>
          <label>已认可场景引用（从系列表演检索复制）<textarea value={approvedText} maxLength={2048}
            onChange={event => { setApprovedText(event.target.value); setCatalog(undefined); setSequenceChosen(false); setFirst(''); setAnchor(''); reset(); }} /></label>
          <Button variant="secondary" disabled={!approvedText.trim()} onClick={loadApprovedCatalog}>核对认可范围和连续三段</Button>
          {catalogLive?.data.approvedHistory && <p>来源认可：{catalogLive.data.approvedHistory.purpose} · {catalogLive.data.approvedHistory.reason}
            · 适用条件：{catalogLive.data.approvedHistory.conditions}</p>}
        </>}
        {catalogLive && <>
          <Select label={catalogLive.data.projectName + ' · 原顺序'} value={sequenceChosen ? sequenceId || 'default' : ''}
            options={catalogLive.data.sequences.map(row => ({ id: row.sequenceId ?? 'default', name: row.label }))}
            set={value => { setSequenceChosen(Boolean(value)); setSequence(value === 'default' ? '' : value); setFirst(''); setAnchor(''); reset(); }} />
          {sequence && <Select label="连续三段的首段" value={firstId}
            options={sequence.entries.slice(0, -2).filter(row => !sequence.eligibleFirstIds || sequence.eligibleFirstIds.includes(row.id)).map(row => ({ id: row.id, name: row.label + ' · ' + row.startMs + ' ms' }))}
            set={value => { setFirst(value); setAnchor(''); reset(); }} />}
          {trio.length === 3 && <><p>{trio.map(row => row.label).join(' → ')}</p>
            <Select label="原戏对应事件" value={anchor} options={sourceMarkers} set={value => { setAnchor(value); reset(); }} /></>}
        </>}
      </> : <>
        <Select label="已导入并保存的视频" value={assetId} options={snapshot.project.assets.filter(row => row.kind === 'video')} set={value => { setAsset(value); reset(); }} />
        <label><input type="checkbox" checked={consent} onChange={event => { setConsent(event.target.checked); reset(); }} />我有权参考这段视频</label>
        {assetId && <details><summary>手标原片时间与关注</summary>
          {clocks.map(([key, label]) => <NumericField key={key} scope={'camera-borrow-' + key} label={label + '（ms）'} scrubLabel={'拖动' + label}
            value={String(clock[key])} min={0} step={1} onCommit={ms => { setClock(value => ({ ...value, [key]: Math.round(ms) })); reset(); }} />)}
          {framing.map((row, i) => <div key={i}>
            <label>{i + 1} 段景别<select value={row.size} onChange={event => {
              const size = Number(event.target.value); setFraming(prev => prev.map((value, at) => at === i ? { ...value, size } : value)); reset();
            }}>{sizes.map((size, index) => <option value={index} key={size.name}>{size.name}</option>)}</select></label>
            <label>关注<select value={row.concern} onChange={event => {
              const concern = Number(event.target.value); setFraming(prev => prev.map((value, at) => at === i ? { ...value, concern } : value)); reset();
            }}>{concerns.map((focus, index) => <option value={index} key={focus.name}>{focus.name}</option>)}</select></label>
          </div>)}
        </details>}
      </>}
      <label>预览画幅<select value={profile} onChange={event => { setProfile(event.target.value); reset(); }}>
        <option value="stage">沿舞台</option><option value="portrait">竖屏裁切</option><option value="square">方形裁切</option>
      </select></label>
      {targetEntries.length > 0 && <label>新戏范围<select value={targetOccurrence} onChange={event => {
        setTargetOccurrence(event.target.value); setTargetMarker(''); setManualTarget(undefined); reset();
      }}>
        <option value="">镜头本身（非已有剪辑引用）</option>
        {targetEntries.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select></label>}
      <Select label="新戏对应事件" value={targetMarkerId} options={targetMarkers}
        set={value => { setTargetMarker(value); setManualTarget(undefined); reset(); }} />
      <Button variant="secondary" onClick={() => { setTargetMarker(''); setManualTarget(Math.round(timeMs)); reset(); }}>手动用当前帧对齐</Button>
      {manualTargetMs !== undefined && !targetMarkerId && <span>手调位置：{manualTargetMs} ms</span>}
      <Button variant="secondary" disabled={!source} onClick={() => task(async () => {
        if (!source) return;
        const outcome = await run({ kind: 'plan', source, target, previewInEditor: true });
        if (outcome.status === 'unmatched') { setPlan(undefined); setError(String(outcome.reason)); return; }
        setPlan({ snapshot, digest: String(outcome.planDigest), cuts: outcome.targetCuts as number[],
          aspectChanged: outcome.aspectChanged === true, skippedSamples: Number(outcome.skippedSamples ?? 0), previewed: outcome.previewed === true });
        if (!outcome.previewed) setError('未打开正式预览。关闭现有预览并重新检查后再保存。');
      })}>检查并原速预览</Button>
      {currentPlan && source && <>
        <span role="status">新切点：{currentPlan.cuts.join(' / ')} ms{currentPlan.aspectChanged ? ' · 已按新画幅相对构图' : ''}
          {currentPlan.skippedSamples ? ' · 密集运镜已按目标帧近似' : ''}</span>
        <Button disabled={!currentPlan.previewed} onClick={() => task(async () => {
          if (!currentPlan.previewed) return;
          const outcome = await run({ kind: 'apply', source, target, expectedPlanDigest: currentPlan.digest });
          if (outcome.status !== 'applied') { setError(String(outcome.reason)); return; }
          setPlan(undefined); setSaved('已新建可编辑的摄影方案与三段剪辑，原戏和当前剪辑未改。');
        })}>保存为新摄影方案</Button>
      </>}
    </fieldset>
    {error && <span role="alert">{error}</span>}
    {saved && <span role="status">{saved}</span>}
  </details>;
}
