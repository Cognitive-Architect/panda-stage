import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { EffectRetimeAudioPolicy } from '../../../domain/models/effectCue';
import type { AudioClip, Project, Shot } from '../../../domain';
import { findFootstepSounds, footstepSoundCatalog, footstepSoundDimensions, type FootstepSoundChoice } from '../../../domain/services/FootstepSoundSelection';
import { planSourceCueRetime } from '../../../domain/services/EffectCueSourceImpact';
import { AudioClipService } from '../../../domain/services/AudioClipService';
import { bindEffectCue, effectDrivers, planAlignAudioClipSyncPointToCue, resolveClipSyncPoint, setEffectMarker, setEffectCueAudioTiming, unbindEffectCue } from '../../../domain/services/EffectCueService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button } from '../../ui';
import { useTimelineUi } from '../timeline/timelineUiStore';

import { useTimelineAudio } from '../timeline/useTimelineAudio';
import { buildWaveformPeaks } from '../timeline/audioWaveformGeometry';

function ImpactPicker({ shotId, clip, locked, offset, align }: {
  shotId: string; clip: AudioClip; locked: boolean; offset: number; align: (sourceMs: number, cueOffsetMs: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [delay, setDelay] = useState(String(offset));
  const [draft, setDraft] = useState(String(clip.syncPointSourceMs ?? clip.offsetMs));
  const { samples, status } = useTimelineAudio(shotId, clip, open);
  const duration = clip.endMs - clip.startMs;
  const end = clip.offsetMs + duration;
  const point = Number(draft);
  const valid = draft !== '' && Number.isSafeInteger(point) && point >= clip.offsetMs && point < end;
  const path = useMemo(() => {
    if (!samples) return '';
    const peaks = buildWaveformPeaks(samples.buffer);
    const step = duration / 256;
    return Array.from({ length: 256 }, (_, i) => {
      const from = clip.offsetMs - samples.sourceStartMs + step * i;
      const [lo, hi] = peaks(from, from + step);
      return 'M' + i + ' ' + (20 - hi * 19) + 'V' + (20 - lo * 19);
    }).join('');
  }, [samples, duration, clip.offsetMs]);
  useEffect(() => {
    if (!open || !samples || !playing || !valid) return;
    const from = Math.max(clip.offsetMs, point - 120);
    const to = Math.min(end, point + 280);
    void samples.audition(clip.startMs + from - clip.offsetMs, to - from).catch(() => setPlaying(false));
    return () => samples.stop();
  }, [open, samples, playing, valid, point, end, clip.offsetMs, clip.startMs]);
  return <details onToggle={event => { setOpen(event.currentTarget.open); setPlaying(false); }}>
    <summary>片内响点对位</summary>
    {samples && <div style={{ position: 'relative', height: 40 }}>
      <svg viewBox="0 0 256 40" width="100%" height="40" preserveAspectRatio="none" aria-hidden="true">
        <path d={path} stroke="currentColor" />
      </svg>
      <input aria-label="波形选点" type="range" min={clip.offsetMs} max={end - 1} disabled={locked}
        style={{ position: 'absolute', inset: 0, width: '100%', margin: 0, opacity: .65 }}
        value={valid ? point : clip.offsetMs} onChange={event => setDraft(event.target.value)} />
    </div>}
    {status === 'unavailable' && <span role="status">波形不可用</span>}
    <label>片内响点（ms）<input type="number" min={clip.offsetMs} max={end - 1} step={1}
      disabled={locked} value={draft} onChange={event => setDraft(event.target.value)} /></label>
    <label>相对偏移（ms）<input type="number" min={-60000} max={60000} step={1} disabled={locked}
      value={delay} onChange={event => setDelay(event.target.value)} /></label>
    {!valid && <span role="alert">请在裁切范围内重新选点</span>}
    <Button type="button" variant="secondary" disabled={!samples || !valid || clip.muted || !clip.volume}
      onClick={() => setPlaying(!playing)}>{playing ? '停止试听' : '循环试听'}</Button>
    <Button type="button" variant="secondary" disabled={locked || !valid || !delay || !Number.isSafeInteger(Number(delay)) || Math.abs(Number(delay)) > 60000}
      onClick={() => { setPlaying(false); align(point, Number(delay)); }}>对准动作标记</Button>
  </details>;
}

const soundLabels = { material: '材质', force: '力度', distance: '距离' } as const;
const audioClips = new AudioClipService();

function ContactSoundPicker({ project, clip, apply }: { project: Project; clip: AudioClip; apply: (assetId: string) => void }) {
  const [choice, setChoice] = useState<FootstepSoundChoice>({});
  const [selected, setSelected] = useState('');
  const catalog = footstepSoundCatalog(project, clip.offsetMs + clip.endMs - clip.startMs);
  const options = findFootstepSounds(catalog, choice);
  return <details>
    <summary>按录音属性换声</summary>
    {footstepSoundDimensions.map(dimension => {
      const values = [...new Set(catalog.flatMap(row => row.tags[dimension]))].sort();
      return values.length > 0 && <label key={dimension}>{soundLabels[dimension]}
        <select value={choice[dimension] ?? ''} onChange={event => {
          setChoice({ ...choice, [dimension]: event.target.value }); setSelected('');
        }}><option value="">不限</option>{values.map(value => <option key={value}>{value}</option>)}</select>
      </label>;
    })}
    {options.length ? <><label>录音<select value={selected} onChange={event => setSelected(event.target.value)}>
      <option value="">选择要替换的录音</option>{options.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
    </select></label><Button type="button" variant="secondary" disabled={!selected || selected === clip.assetId}
      onClick={() => { apply(selected); setSelected(''); }}>换声</Button></>
      : <span role="status">没有覆盖当前长度、符合所选属性的录音。</span>}
  </details>;
}

export function EffectCueControls({ shot, onPreview }: { shot: Shot; onPreview?: (project: Project, timeMs: number) => void }) {
  const { currentTimeMs } = useTimelineUi();
  const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
  const [markerName, setMarkerName] = useState('');
  const [driverKey, setDriverKey] = useState('');
  const [error, setError] = useState('');
  const [policyDrafts, setPolicyDrafts] = useState<Record<string, EffectRetimeAudioPolicy>>({});
  const [retime, setRetime] = useState<{ shotId: string; snapshot: EditorProjectSnapshot;
    result: ReturnType<typeof planSourceCueRetime>; audioPolicy: EffectRetimeAudioPolicy }>();
  const audioSchedule = (item: { sourceMs: number; sourceEndMs: number; outputIntervals: { startMs: number; endMs: number }[] } | null) =>
    item ? '源 '+item.sourceMs+'–'+item.sourceEndMs+' ms / 成片 '+(item.outputIntervals.length ? item.outputIntervals.map(row=>row.startMs+'–'+row.endMs).join('、')+' ms' : '无排程') : '未知';
  const shownRetime = retime?.shotId === shot.id && retime.snapshot === snapshot ? retime.result : undefined;
  const drivers = effectDrivers(shot);
  const driver = drivers.find(row => JSON.stringify(row.driver) === driverKey)?.driver;
  const run = (edit: () => void) => {
    try { edit(); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '无法修改特效关联。'); }
  };
  return <details className="animation-key-selection">
    <summary>特效时间标记与关联</summary>
    <label>标记名称<input value={markerName} onChange={event => setMarkerName(event.target.value)} /></label>
    <Button type="button" variant="secondary" disabled={!markerName.trim()} onClick={() => run(() => {
      editorProjectStore.editProject(project => setEffectMarker(project, shot.id, {
        name: markerName.trim(), timeMs: currentTimeMs,
      }).project, '新建特效时间标记');
      setMarkerName('');
    })}>在播放头处添加标记</Button>
    {shot.timelineMarkers?.map(marker => <div key={marker.id}>{marker.name} · {marker.timeMs} ms{' '}
      {!marker.footContact && <Button type="button" variant="secondary" onClick={() => run(() => editorProjectStore.editProject(project =>
        setEffectMarker(project, shot.id, { ...marker, timeMs: currentTimeMs }).project, '移动特效时间标记'))}>
        移到播放头
      </Button>}</div>)}
    {drivers.length > 0 && <label>跟随<select value={driverKey} onChange={event => setDriverKey(event.target.value)}>
      <option value="">请选择动作、标记、对白或声音</option>
      {drivers.map(row => <option key={JSON.stringify(row.driver)} value={JSON.stringify(row.driver)}>{row.label} · {row.timeMs} ms</option>)}
    </select></label>}
    {driver && <Button type="button" variant="secondary" onClick={() => run(() => {
      const layerIds = [...selectionStore.getSelectedLayerIds()];
      const audioClipIds = selectionStore.getSelectedClips().filter(item => item.clipKind === 'sfx').map(item => item.clipId);
      editorProjectStore.editProject(project => {
        const current = project.shots.find(item => item.id === shot.id)!;
        return bindEffectCue(project, shot.id, { name: '所选特效与声音', driver, layerIds,
          eventIds: current.timelineEvents.filter(row => layerIds.includes(row.layerId)).map(row => row.id), audioClipIds }).project;
      }, '关联所选特效与声音');
    })}>关联选中的效果和音效</Button>}
    {shot.effectCues?.map(cue => <div key={cue.id}>
      {cue.name} · {cue.lastDriverMs} ms
      {cue.layerIds.length ? ` · ${cue.layerIds.length} 个可编辑图层` : ''}
      {cue.audioClipIds.length ? ` · ${cue.audioClipIds.length} 段声音` : ''}
      {' '}<Button type="button" variant="secondary" onClick={() => run(() =>
        editorProjectStore.editProject(project => unbindEffectCue(project, shot.id, cue.id), '解除特效关联'))}>解除关联</Button>
      {(cue.driver.kind === 'event' || (cue.driver.kind === 'marker' &&
        shot.timelineMarkers?.some(marker => marker.id === cue.driver.id && !marker.footContact))) && snapshot &&
      <Button type="button" variant="secondary" onClick={() => run(() => {
        setRetime(undefined);
        const live = editorProjectStore.getEditingSnapshot();
        if (!live || editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重新核对接点。');
        const currentShot = live.project.shots.find(row => row.id === shot.id);
        const currentCue = currentShot?.effectCues?.find(row => row.id === cue.id);
        const bound = new Set(currentCue?.audioClipIds);
        const actual = new Set(currentShot?.audioClips.map(clip => clip.id));
        const audioPolicy = (policyDrafts[cue.id] ?? []).filter(({ clipId }) => bound.has(clipId) && actual.has(clipId));
        setRetime({ snapshot, shotId: shot.id, audioPolicy,
          result: planSourceCueRetime(live.project, shot.id, cue.id, currentTimeMs, audioPolicy) });
      })}>查看移到播放头的影响</Button>}
      {shownRetime?.receipt.cueId === cue.id && <div aria-label="接点移动预览">
        <p>源镜接点 {shownRetime.receipt.fromMs} → {shownRetime.receipt.toMs} ms</p>
        {shownRetime.receipt.sourceImpact.occurrences.length > 0 && <details open>
          <summary>修改源镜的全部出镜影响（原生数据，未逐帧验收）</summary>
          <ul>{shownRetime.receipt.sourceImpact.occurrences.map(row => <li key={row.sequenceId+row.occurrenceId}>
            {row.sequenceName} · 第 {row.index} 段 · {row.rate}× · {row.status === 'native-changed' ? '原生内容有变化' : row.status === 'masked-by-take' ? '独立演法已覆盖本次修改' : '不变'}
            {row.takeId && ' · 独立演法'} · {row.cue.before?.outputMs ?? '裁切外'} → {row.cue.after?.outputMs ?? '裁切外'} ms
            {row.maskedFieldCount > 0 && ' · '+row.maskedFieldCount+' 个源字段未传入此演法'}
            {row.audio.length > 0 && <ul>{row.audio.map(item=><li key={item.id}>{item.label} · 源镜{({follow:'随动',lock:'固定',detach:'解绑'})[item.sourceMode]} · {audioSchedule(item.before)} → {audioSchedule(item.after)}</li>)}</ul>}
          </li>)}</ul>
          <p>仅改一次回放，请使用作品序列的指定出镜改时。</p>
        </details>}
        {shownRetime.receipt.conflicts.map(message => <p key={message} role="alert">{message}</p>)}
        {(shownRetime.receipt.following.length > 0 || shownRetime.receipt.fixed.length > 0) && <ul>
          {([...shownRetime.receipt.following.map(row => ({ ...row, status: '随接点移动' })),
            ...shownRetime.receipt.fixed.map(row => ({ ...row, status: row.kind === 'audio' ? '时间锁定' : '时间不变' }))]).slice(0, 12)
            .map((row, index) => <li key={index}>{row.label}：{row.status}{row.beforeMs !== undefined &&
              (row.afterMs !== row.beforeMs ? ` · ${row.beforeMs} → ${row.afterMs} ms` : ` · ${row.beforeMs} ms`)}</li>)}
          {shownRetime.receipt.following.length + shownRetime.receipt.fixed.length > 12 && <li>
            随动 {shownRetime.receipt.following.length} 项，不变 {shownRetime.receipt.fixed.length} 项
          </li>}
        </ul>}
        {shownRetime.receipt.audioDecisions?.length ? <ul aria-label="本次声音决定">
          {shownRetime.receipt.audioDecisions.map(row => <li key={row.clipId}>{row.label}：
            {({ follow: '从当前偏移跟随', lock: '保留固定关系', detach: '只断开此声音' })[row.mode]}
            {' · '}{row.beforeMs} → {row.afterMs} ms</li>)}
        </ul> : null}
        {!shownRetime.receipt.changed && shownRetime.receipt.conflicts.length === 0 && <p>已在目标位置。</p>}
        <Button type="button" variant="secondary" onClick={() => setRetime(undefined)}>取消源镜改时预览</Button>
        {shownRetime.receipt.changed && <>
          {onPreview && <Button type="button" variant="secondary" onClick={() => run(() => {
            if (editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重新预览。');
            onPreview(shownRetime.project, shownRetime.receipt.toMs);
          })}>试播</Button>}
          <Button type="button" variant="secondary" onClick={() => run(() => {
            if (editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重新预览。');
            editorProjectStore.editProject(project => {
              const plan = planSourceCueRetime(project, shot.id, cue.id, shownRetime.receipt.toMs, retime?.audioPolicy);
              if (plan.receipt.conflicts.length) throw new Error(plan.receipt.conflicts[0]);
              if (plan.receipt.sourceImpact.digest !== shownRetime.receipt.sourceImpact.digest) throw Error('源镜影响已变化，请重新预览。');
              return plan.project;
            }, '移动接点与关联内容');
            setRetime(undefined);
            setPolicyDrafts(previous => ({ ...previous, [cue.id]: [] }));
          })}>采用此移动</Button>
        </>}
      </div>}
      {cue.audioClipIds.length > 0 && <ul>{cue.audioClipIds.flatMap(id => {
        const clip = shot.audioClips.find(item => item.id === id);
        if (!clip) return [];
        const locked = cue.lockedAudioClipIds?.includes(id) ?? false;
        const offset = clip.startMs - cue.lastDriverMs;
        const timing = (mode: Parameters<typeof setEffectCueAudioTiming>[4]) => run(() => {
          if (!snapshot || editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重新核对接点。');
          editorProjectStore.editProject(project => setEffectCueAudioTiming(project, shot.id, cue.id, id, mode), '设置声音联动');
          if (mode === 'detach') {
            setPolicyDrafts(previous => ({ ...previous, [cue.id]: (previous[cue.id] ?? []).filter(row => row.clipId !== id) }));
          }
        });
        const driverMarker = cue.driver.kind === 'marker' ? cue.driver.id : undefined;
        const contact = shot.timelineMarkers?.find(marker => marker.id === driverMarker)?.footContact;
        const currentSyncOffset = cue.audioSyncOffsets?.find(row => row.clipId === id)?.offsetMs ?? 0;
        const resolvedSync = resolveClipSyncPoint(clip);
        return [<li key={id}>{clip.name} · {locked ? '时间已锁定' : `偏移 ${offset > 0 ? '+' : ''}${offset} ms`}
          {clip.syncPointSourceMs !== undefined ? ` · 响点 ${clip.syncPointSourceMs}ms` : ''}{' '}
          {resolvedSync?.outOfTrimRange && <span role="alert">（原响点已裁出当前范围，请重新选点）</span>}
          <Button type="button" variant="secondary" onClick={() => timing(locked ? 'follow' : 'lock')}>
            {locked ? '恢复声音跟随' : '锁定声音时间'}
          </Button>{' '}<Button type="button" variant="secondary" onClick={() => timing('detach')}>仅断开此声音</Button>
          {clip.role !== 'dialogue' && <ImpactPicker
            key={JSON.stringify([editorProjectStore.getProjectInstanceId(), shot.id, cue.id, cue.driver, cue.lastDriverMs, locked, clip, currentSyncOffset,
              snapshot?.project.assets.find(asset => asset.id === clip.assetId)?.sha256])}
            shotId={shot.id} clip={clip} locked={locked} offset={currentSyncOffset} align={(syncMs, cueOffsetMs) => run(() => {
              if (!snapshot || editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重新核对接点。');
              editorProjectStore.editProject(project => {
                const res = planAlignAudioClipSyncPointToCue(project, shot.id, cue.id, id, { syncPointSourceMs: syncMs, cueOffsetMs });
                if (!res.ok) throw new Error(res.reason ?? '无法对准动作标记。');
                return res.project;
              }, '对准撞击响点');
            })} />}
          {!contact && (cue.driver.kind === 'event' || cue.driver.kind === 'marker') && <label>本次移动时怎样处理 {clip.name}
            <select value={(policyDrafts[cue.id] ?? []).find(row => row.clipId === id)?.mode ?? ''}
              onChange={event => {
                const mode = event.target.value;
                setRetime(undefined);
                setPolicyDrafts(previous => {
                  const others = (previous[cue.id] ?? []).filter(row => row.clipId !== id);
                  if (mode === 'follow' || mode === 'lock' || mode === 'detach') others.push({ clipId: id, mode });
                  return { ...previous, [cue.id]: others };
                });
              }}><option value="">沿用旧关系</option><option value="follow">跟随并保留现有偏移</option>
              <option value="lock">时间固定，保留关联</option><option value="detach">只断开此声音</option></select>
          </label>}
          {contact && clip.role === 'sfx' && snapshot && <ContactSoundPicker project={snapshot.project} clip={clip} apply={assetId => run(() =>
            editorProjectStore.editProject(project => {
              const latest = project.shots.find(row => row.id === shot.id);
              const bound = latest?.effectCues?.find(row => row.id === cue.id);
              if (!bound?.audioClipIds.includes(id)) throw new Error('这段声音已不属于当前关联。');
              editorProjectStore.assertAssetNotDeleting(assetId);
              return audioClips.replaceSource(project, { shotId: shot.id, clipId: id, assetId });
            }, '替换落脚声'))} />}
        </li>];
      })}</ul>}
    </div>)}
    {error && <p role="alert">{error}</p>}
  </details>;
}
