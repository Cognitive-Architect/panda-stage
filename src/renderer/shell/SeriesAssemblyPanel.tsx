import { useRef, useState } from 'react';
import type { Project } from '../../domain/models';
import type { WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import type { AssemblyActionTrial, AssemblyComparison, AssemblyProjection, AssemblyRecord, AssemblySelection } from '../../shared/series-assembly-api';
import { Button } from '../ui';
import { AssemblyHandRepairPanel } from './AssemblyHandRepairPanel';

const labels = { actor: '演员', scene: '布景', prop: '道具', action: '动作', voice: '声音' };
const statuses = { retain: '可沿用', retest: '只重试此项', replace: '仅更换此项', 'check-rights': '先核对使用条件', 'confirm-conditions': '待人工确认适用条件' };

const standIns = { 'repair-part': '补件', 'borrow-hand': '借手', 'close-up': '特写', 'offscreen-handoff': '画外递入',
  occlusion: '遮挡', cut: '切镜' } satisfies Record<NonNullable<AssemblySelection['standIn']>, string>;

function locatorMessage(data: Record<string, unknown>): string {
  if (data.locationStatus === 'source-unavailable') return '来源工程不可用；保留原场记。';
  if (data.locationStatus !== 'located') return '原出镜、实例或时段已经不存在；不会跳到同名镜头。';
  const location = data.location as { shotName: string; timeMs: number; occurrence?: { projectTimeMs: number | null } };
  const at = location.occurrence?.projectTimeMs;
  const evidence = data.evidenceStatus === 'media-unavailable' ? ' 原件不可核对。' : data.evidenceStatus === 'changed' ? ' 保存内容已经改变。' : '';
  const label = typeof data.episodeLabel === 'string' && data.episodeLabel.trim() || '来源分集';
  return `${label} · ${location.shotName} · 镜头 ${location.timeMs} ms${typeof at === 'number' ? ` / 成片 ${at} ms` : ''}。${evidence}`;
}

function AssemblyFields({ project, initialShot, onChoose }: {
  project: Project; initialShot: string | null; onChoose(value: AssemblySelection | undefined): void;
}) {
  const [shotId, setShot] = useState(initialShot ?? '');
  const [eventId, setEvent] = useState('');
  const [propLayerId, setProp] = useState('');
  const [dialogueId, setDialogue] = useState('');
  const [contact, setContact] = useState({ kind: 'table-slam' as 'table-slam' | 'kneel' | 'grip', partId: '', markId: '', confirmed: false });
  const [clock, setClock] = useState({ start: '', contact: '', end: '' });
  const [pin, setPin] = useState<{ occurrence: string; standIn?: AssemblySelection['standIn'] }>({ occurrence: '' });
  const occurrences = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.flatMap((item, index) =>
    item.shotId === shotId ? [{ key: `${sequence.id}/${item.id}`, sequenceId: sequence.id, occurrenceId: item.id,
      label: `${sequence.name} · 第 ${index + 1} 段` }] : []));
  const shot = project.shots.find(row => row.id === shotId);
  const events = shot?.timelineEvents.filter(row => row.type === 'character-action') ?? [];
  const event = events.find(row => row.id === eventId);
  const candidateProps = shot?.layers.filter(row => row.id !== shot.backgroundLayerId &&
    row.source.kind !== 'character' && row.source.kind !== 'control') ?? [];
  const dialogues = shot?.dialogues.filter(row => row.speakerLayerId === event?.layerId && !!row.audioClipId) ?? [];
  const actorLayer = shot?.layers.find(row => row.id === event?.layerId);
  const actorId = actorLayer?.source.kind === 'character' ? actorLayer.source.characterId : undefined;
  const actor = project.characters.find(row => row.id === actorId);
  const marks = candidateProps.find(row => row.id === propLayerId)?.contactMarks ?? [];
  function update(nextEvent: string, nextProp: string, nextDialogue: string, range: typeof clock, calibration = contact, point = pin) {
    const occurrence = occurrences.find(row => row.key === point.occurrence);
    const chosen = events.find(row => row.id === nextEvent);
    const startMs = Number(range.start), contactMs = Number(range.contact), endMs = Number(range.end);
    onChoose(chosen && nextProp && nextDialogue && range.start && range.end && range.contact &&
      Number.isSafeInteger(startMs) && Number.isSafeInteger(contactMs) && Number.isSafeInteger(endMs) &&
      startMs >= chosen.startMs && endMs <= chosen.endMs && startMs < contactMs && contactMs < endMs && endMs - startMs <= 5000
      ? { shotId, eventId: nextEvent, actorLayerId: chosen.layerId, propLayerId: nextProp, dialogueId: nextDialogue,
        startMs, contactMs, endMs,
        ...(point.standIn ? { standIn: point.standIn } : {}),
        ...(occurrence ? { occurrence: { sequenceId: occurrence.sequenceId, occurrenceId: occurrence.occurrenceId } } : {}),
        ...(calibration.confirmed && calibration.partId && calibration.markId ? { calibration: { kind: calibration.kind, partId: calibration.partId,
          markId: calibration.markId, humanConfirmed: true as const } } : {}) } : undefined);
  }
  return <>
    <label>镜头<select value={shotId} onChange={e => {
      setShot(e.target.value); setPin({ occurrence: '' }); setContact({ ...contact, partId: '', markId: '', confirmed: false }); setEvent(''); setProp(''); setDialogue(''); setClock({ start: '', contact: '', end: '' }); onChoose(undefined);
    }}><option value="">选择已保存镜头</option>{project.shots.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
    {occurrences.length > 0 && <label>出镜<select value={pin.occurrence} onChange={e => {
      const next = { ...pin, occurrence: e.target.value };
      setPin(next); update(eventId, propLayerId, dialogueId, clock, contact, next);
    }}><option value="">只记录镜头本身</option>{occurrences.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select></label>}
    <label>替代演法<select value={pin.standIn ?? ''} onChange={e => {
      const value = e.target.value;
      const next = { ...pin, standIn: value in standIns ? value as NonNullable<AssemblySelection['standIn']> : undefined };
      setPin(next); update(eventId, propLayerId, dialogueId, clock, contact, next);
    }}><option value="">不注明</option>{Object.entries(standIns).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
    <label>演员与动作<select value={eventId} onChange={e => {
      const id = e.target.value; setEvent(id); setDialogue(''); setContact({ ...contact, partId: '', confirmed: false });
      const row = events.find(item => item.id === id);
      const ranges = row ? { start: String(row.startMs), contact: String(Math.round((row.startMs + row.endMs) / 2)), end: String(row.endMs) }
        : { start: '', contact: '', end: '' };
      setClock(ranges); update(id, propLayerId, '', ranges);
    }}><option value="">选择时间轴上的动作</option>{events.map(row => {
      const layer = shot?.layers.find(item => item.id === row.layerId);
      const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
      const action = row.type === 'character-action' ? project.characters.find(item => item.id === actorId)?.actions?.find(item => item.id === row.actionId) : undefined;
      return <option key={row.id} value={row.id}>{layer?.name} / {action?.name ?? '动作'} · {row.startMs} ms</option>;
    })}</select></label>
    <label>独立桌椅或道具<select value={propLayerId} onChange={e => {
      const reset = { ...contact, markId: '', confirmed: false };
      setProp(e.target.value); setContact(reset); update(eventId, e.target.value, dialogueId, clock, reset);
    }}><option value="">选择独立道具</option>{candidateProps.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
    <label>原声<select value={dialogueId} onChange={e => {
      setDialogue(e.target.value); update(eventId, propLayerId, e.target.value, clock);
    }}><option value="">选择该演员的对白录音</option>{dialogues.map(row => <option key={row.id} value={row.id}>{row.text.slice(0, 80)}</option>)}</select></label>
    {actor?.mode === 'adaptive-parts' && marks.length > 0 && <fieldset><legend>可选：只重试已校准的接触</legend>
      <label>接触动作<select value={contact.kind} onChange={e => {
        const next = { ...contact, kind: e.target.value as typeof contact.kind, confirmed: false };
        setContact(next); update(eventId, propLayerId, dialogueId, clock, next);
      }}><option value="table-slam">拍桌</option><option value="kneel">下跪</option><option value="grip">握住</option></select></label>
      <label>道具标记<select value={contact.markId} onChange={e => {
        const next = { ...contact, markId: e.target.value, confirmed: false };
        setContact(next); update(eventId, propLayerId, dialogueId, clock, next);
      }}><option value="">选择标记</option>{marks.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>演员部件<select value={contact.partId} onChange={e => {
        const next = { ...contact, partId: e.target.value, confirmed: false };
        setContact(next); update(eventId, propLayerId, dialogueId, clock, next);
      }}><option value="">选择部件</option>{actor.parts.map(row => <option key={row.partId} value={row.partId}>{row.displayName ?? row.partId}</option>)}</select></label>
      <label><input type="checkbox" checked={contact.confirmed} disabled={!contact.partId || !contact.markId} onChange={e => {
        const next = { ...contact, confirmed: e.target.checked };
        setContact(next); update(eventId, propLayerId, dialogueId, clock, next);
      }} />已人工确认部件原点用于本场接触</label>
    </fieldset>}
    {(['start', 'contact', 'end'] as const).map((field, index) => <label key={field}>{['起点', '接触帧', '终点'][index]} (ms)
      <input type="number" min={0} step={1} value={clock[field]} onChange={e => {
        const range = { ...clock, [field]: e.target.value }; setClock(range); update(eventId, propLayerId, dialogueId, range);
      }} />
    </label>)}
  </>;
}

export function SeriesAssemblyPanel({ project, shotId, editor, seriesId, episodeId, dirty }: {
  project: Project; shotId: string | null; editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; dirty: boolean;
}) {
  const [rows, setRows] = useState<AssemblyRecord[]>();
  const [episodeLabels, setEpisodeLabels] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [selected, select] = useState('');
  const [selection, choose] = useState<AssemblySelection>();
  const [alternative, chooseAlternative] = useState<AssemblySelection>();
  const [hasAlternative, showAlternative] = useState(false);
  const [altReason, setAltReason] = useState('');
  const [director, setDirector] = useState('');
  const [reason, setReason] = useState('');
  const [conditions, setConditions] = useState('');
  const [review, setReview] = useState<{ projection: AssemblyProjection; reviewHash: string; recommendation?: AssemblyComparison; trial?: AssemblyActionTrial; conditionsHash?: string }>();
  const [evidence, setEvidence] = useState<{ recordId: string; alternativeIndex?: number; png?: string; location?: string }>();
  const evidenceRequest = useRef(0);
  const clearEvidence = () => {
    evidenceRequest.current++;
    setEvidence(undefined);
  };
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const base = { name: 'series.continuity' as const, seriesId, episodeId };
  const record = rows?.find(row => row.id === selected);
  const enabled = !!selection && !dirty && !busy;
  async function act(operation: 'list' | 'inspect' | 'confirm-conditions' | 'record' | 'approve' | 'withdraw' | 'observe' | 'locate', timeMs?: number, alternativeIndex?: number) {
    if (busy) return;
    setBusy(true); setError('');
    if (operation === 'record' || operation === 'approve' || operation === 'withdraw') clearEvidence();
    async function invoke(command: Parameters<typeof window.pandaStage.project.seriesPerformance>[0]['command']) {
      const result = await window.pandaStage.project.seriesPerformance({ editor, command });
      if (!result.ok) throw new Error(result.message);
      return result.data;
    }
    try {
      if ((operation === 'inspect' || operation === 'confirm-conditions') && selection) {
        setReview(await invoke({ ...base, action: 'inspect-assembly', selection, recordId: selected || undefined,
          confirmedConditionsHash: operation === 'confirm-conditions' ? review?.conditionsHash : undefined }) as typeof review);
        return;
      }
      if ((operation === 'locate' || operation === 'observe') && record) {
        const request = ++evidenceRequest.current;
        const target = { recordId: record.id, alternativeIndex };
        const retained = evidence?.recordId === target.recordId && evidence.alternativeIndex === target.alternativeIndex
          ? evidence : undefined;
        // Clear the other take immediately, even while the new IPC read is pending.
        setEvidence(operation === 'locate' ? target : { ...target, location: retained?.location });
        if (operation === 'locate') {
          const data = await invoke({ ...base, ...target, action: 'locate-assembly' });
          if (evidenceRequest.current === request) setEvidence({ ...target, location: locatorMessage(data),
            png: data.locationStatus === 'located' && data.evidenceStatus === 'matching' ? retained?.png : undefined });
        } else if (timeMs !== undefined) {
          const data = await invoke({ ...base, ...target, action: 'observe-assembly', timeMs, jobId: crypto.randomUUID() });
          if (evidenceRequest.current === request && typeof data?.png === 'string')
            setEvidence({ ...target, location: retained?.location, png: data.png });
        }
        return;
      }
      if ((operation === 'record' || operation === 'approve') && selection && review) {
        const recordId = crypto.randomUUID();
        await invoke({ ...base, action: 'save-assembly', selection, recordId, reviewHash: review.reviewHash, director, reason, conditions,
          approve: operation === 'approve', alternatives: hasAlternative && alternative ? [{ selection: alternative, reason: altReason }] : [] });
        select(recordId);
        setReview(undefined);
      }
      if (operation === 'withdraw' && record?.episodeId === episodeId) {
        await invoke({ ...base, action: 'withdraw-assembly', recordId: record.id });
        setReview(undefined);
      }
      const data = await invoke({ ...base, action: 'list-assemblies' });
      const listed = data as { assemblies: AssemblyRecord[]; episodeLabels?: { episodeId: string; label: string }[] };
      setRows(listed.assemblies);
      setEpisodeLabels(new Map(listed.episodeLabels?.map(({ episodeId, label }) => [episodeId, label])));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  const complete = enabled && !!review && !!director.trim() && !!reason.trim() && !!conditions.trim() &&
    (!hasAlternative || (!!alternative && !!altReason.trim()));
  return <details onToggle={event => { if (event.currentTarget.open && !rows) void act('list'); }}>
    <summary>演员、布景、桌椅、动作与原声的组合场记</summary>
    {error && <p role="alert">{error}</p>}
    <p>从已保存实演记录版本和取舍。换场先检查已有项，不自动复制、改造、重新选角或传出素材。</p>
    <label>找回旧组合<select value={selected} disabled={busy} onChange={e => { select(e.target.value); setReview(undefined); clearEvidence(); }}>
      <option value="">新建组合</option>
      {rows?.map(row => <option key={row.id} value={row.id}>{episodeLabels.get(row.episodeId) || (row.episodeId === episodeId ? project.name : '来源分集')} · {row.reason} · {row.status === 'approved' ? '已认可' : row.status === 'withdrawn' ? '已撤认' : '只记录'}</option>)}
    </select></label>
    {record && <>
      <p>{record.director}：{record.reason}。适用条件：{record.conditions}</p>
      <details><summary>追溯编号</summary><p>来源分集：{record.episodeId}</p></details>
      <ul>{record.projection.parts.map(part => <li key={part.kind}>{labels[part.kind]}：{part.label}（{part.version.slice(0, 8)}）</li>)}</ul>
      {record.trial && <p>保存的技术观察：{record.trial.reason}</p>}
      <p>{record.selection.standIn && `替代演法：${standIns[record.selection.standIn]}。 `}实演区间 {record.selection.startMs}–{record.selection.endMs} ms。</p>
      <Button disabled={busy} onClick={() => void act('locate')}>查看补拍位置</Button>
      <AssemblyHandRepairPanel key={record.id} project={project} editor={editor} seriesId={seriesId} episodeId={episodeId}
        record={record} disabled={busy || dirty} />
      <Button disabled={busy} onClick={() => void act('observe', record.selection.contactMs)}>回看保存的接触帧</Button>
      {record.alternatives.map((row, index) => <div key={index}><p>落选：{row.reason}（{row.projection.parts.find(part => part.kind === 'actor')?.label}）</p>
        {row.trial && <p>保存的技术观察：{row.trial.reason}</p>}
        <Button disabled={busy} onClick={() => void act('locate', undefined, index)}>查看备选位置</Button>
        <Button disabled={busy} onClick={() => void act('observe', row.selection.contactMs, index)}>回看落选实演</Button></div>)}
      {record.status !== 'withdrawn' && record.episodeId === episodeId &&
        <Button disabled={busy} onClick={() => void act('withdraw')}>撤认，保留历史</Button>}
    </>}
    {record && evidence?.recordId === record.id && <>
      {evidence.location && <p role="status">{evidence.location}</p>}
      {evidence.png && <img src={evidence.png} alt="已保存的实演画面" width={384} />}
    </>}
    <AssemblyFields project={project} initialShot={shotId} onChoose={value => { choose(value); setReview(undefined); }} />
    <Button disabled={!enabled} onClick={() => void act('inspect')}>{record ? '对照本场，只检查变化项' : '核对组合版本'}</Button>
    {review && <>
      {review.projection.stageBounds && <p>接触帧道具在舞台的包围尺寸：
        {Math.round(review.projection.stageBounds[2] - review.projection.stageBounds[0])} × {Math.round(review.projection.stageBounds[3] - review.projection.stageBounds[1])} 舞台像素。</p>}
      <ul>{review.recommendation?.map(row => <li key={row.kind}>{labels[row.kind]} · {statuses[row.status]}：{row.reason}</li>) ??
        review.projection.parts.map(row => <li key={row.kind}>{labels[row.kind]}：{row.label}（{row.version.slice(0, 8)}）</li>)}</ul>
      {review.recommendation?.some(row => row.status === 'confirm-conditions') && review.conditionsHash && record &&
        <Button disabled={!enabled} onClick={() => void act('confirm-conditions')}>确认「{record.conditions}」适用于本场</Button>}
      {review.trial && <p>接触复试：{review.trial.reason}</p>}
      <label>确认人<input value={director} maxLength={256} onChange={e => setDirector(e.target.value)} /></label>
      <label>选中理由<input value={reason} maxLength={256} onChange={e => setReason(e.target.value)} /></label>
      <label>认可条件<input value={conditions} maxLength={256} onChange={e => setConditions(e.target.value)} /></label>
      <label><input type="checkbox" checked={hasAlternative} onChange={e => { showAlternative(e.target.checked); chooseAlternative(undefined); }} />记录一个落选实演和理由</label>
      {hasAlternative && <fieldset><legend>落选实演</legend>
        <AssemblyFields project={project} initialShot={shotId} onChoose={chooseAlternative} />
        <label>落选理由<input value={altReason} maxLength={256} onChange={e => setAltReason(e.target.value)} /></label>
      </fieldset>}
      <Button disabled={!complete} onClick={() => void act('record')}>仅保存场记</Button>
      <Button disabled={!complete} onClick={() => void act('approve')}>明确认可此版本</Button>
    </>}
  </details>;
}
