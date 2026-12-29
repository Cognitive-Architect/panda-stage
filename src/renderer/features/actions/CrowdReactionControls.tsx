import { useEffect, useState } from 'react';
import type { Project, Shot } from '../../../domain';
import { crowdMembers, planCrowdReaction } from '../../../domain/actions/crowd-reaction';
import type { CrowdReactionEdit } from '../../../domain/models/crowdReaction';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button } from '../../ui';
import { timelineUiStore, useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { shotStore } from '../../stores/shotStore';
import { CrowdCastingControls } from './CrowdCastingControls';
import { CrowdSeatReview } from './CrowdSeatReview';

export function CrowdReactionControls({ project, shot, onPreview }: {
  project: Project; shot: Shot; onPreview?: (draft: Project, startMs: number, fullProject?: boolean) => void;
}) {
  const currentTimeMs = useTimelineCurrentTime();
  const frame = frameIndexForTimeMs(currentTimeMs, project.fps);
  const instance = editorProjectStore.getProjectInstanceId();
  const actors = shot.layers.filter(row => row.source.kind === 'character');
  const [members, setMembers] = useState<Record<string, string | null>>({});
  const [offsets, setOffsets] = useState<Record<string, { delayFrames?: number; amplitudeScale?: number; directionSign?: 1 | -1 }>>({});
  const [controllerId, setControllerId] = useState('');
  const [direction, setDirection] = useState<'left-right' | 'right-left'>('left-right');
  const [gap, setGap] = useState(2), [duration, setDuration] = useState(8);
  const [layout, setLayout] = useState(false);
  const [left, setLeft] = useState(10), [right, setRight] = useState(45), [ground, setGround] = useState(90);
  const [protect, setProtect] = useState('');
  const [reverse, setReverse] = useState(false);
  const [extract, setExtract] = useState('');
  const [soundId, setSoundId] = useState('');
  const [report, setReport] = useState<{ source: Project; instance: number | null; shotId: string; frame: number; result: ReturnType<typeof planCrowdReaction> }>();
  const [problem, setProblem] = useState('');
  const current = report?.source === project && report.instance === instance && report.shotId === shot.id && report.frame === frame ? report.result : undefined;
  useEffect(() => {
    if (report && !current) { setReport(undefined); setProblem('镜头、工程或播放帧已变化，请重新试演。'); }
  }, [report, current]);
  const live = () => editorProjectStore.getEditingSnapshot()?.project === project && editorProjectStore.getProjectInstanceId() === instance &&
    shotStore.getCurrentShotId() === shot.id && frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs, project.fps) === frame;
  const controls = shot.layers.filter(row => row.source.kind === 'control' && crowdMembers(shot, row.id, currentTimeMs).length > 0);
  const group = crowdMembers(shot, controllerId, currentTimeMs);
  const clip = shot.audioClips.find(row => row.id === soundId && row.role === 'sfx');
  const lane = { left: left / 100, right: right / 100, ground: ground / 100, protectedLayerIds: protect ? [protect] : [] };
  const reset = () => { setReport(undefined); setProblem(''); };
  const run = (edit: CrowdReactionEdit, preview = true) => {
    try {
      if (!live()) throw Error('镜头、工程或播放帧已变化，请重新预览。');
      const result = planCrowdReaction(project, shot.id, edit);
      if (preview) { setReport({ source: project, instance, shotId: shot.id, frame, result }); onPreview?.(result.project, currentTimeMs); }
      else {
        editorProjectStore.updateProject(result.project, '群演编排');
        if (result.receipt.kind === 'extract') selectionStore.select(result.receipt.layerId);
        setReport(undefined);
      }
      setProblem('');
    } catch (cause) { setProblem(cause instanceof Error ? cause.message : '群演编排未写入。'); }
  };
  const adopt = () => {
    try {
      if (!current || !live()) { setReport(undefined); throw Error('镜头、工程或播放帧已变化，请重新预览。'); }
      editorProjectStore.updateProject(current.project, '群演编排');
      if (current.receipt.kind === 'cast') setControllerId(current.receipt.controllerId);
      if (current.receipt.kind === 'guest') selectionStore.select(current.receipt.layerId);
      if (current.receipt.kind === 'arrange') {
        setControllerId(current.receipt.controllerId);
        setMembers({});
        setOffsets({});
      }
      setReport(undefined); setProblem('');
    } catch (cause) { setProblem(cause instanceof Error ? cause.message : '群演试演未采纳。'); }
  };
  const arrange = () => run({ kind: 'arrange', members: Object.entries(members).map(([layerId, actionId]) => actionId === 'excluded'
    ? { layerId, actionId: null, excluded: true }
    : { layerId, actionId, ...(actionId ? offsets[layerId] : {}) }),
    firstFrame: frame, gapFrames: gap, durationFrames: duration, direction, ...(layout ? { lane } : {}) });
  if (actors.length < 2 && !controls.length && !project.characters.length) return null;
  return <details className="animation-key-selection"><summary>群演错峰与独立反应</summary>
    <CrowdCastingControls key={JSON.stringify([instance, shot.id, controllerId, editorProjectStore.getEditingSnapshot()?.revision])}
      project={project} shot={shot} controllerId={controllerId} run={run} frame={frame} reset={reset} />
    {!current && group.length > 1 && <CrowdSeatReview project={project} shot={shot} frame={frame} ids={group.map(row => row.id)} />}
    <p>从当前帧起，按选定方向依次反应。</p>
    {actors.map(actor => {
      const characterId = actor.source.kind === 'character' ? actor.source.characterId : undefined;
      const actions = project.characters.find(row => row.id === characterId)?.actions?.filter(action => !('instanceScope' in action) || !action.instanceScope || (typeof action.instanceScope === 'object' && 'layerId' in action.instanceScope && action.instanceScope.layerId === actor.id)) ?? [];
      const picked = Object.hasOwn(members, actor.id);
      const action = actions.find(item => item.id === members[actor.id]);
      const timing = offsets[actor.id];
      const adjust = (value: { delayFrames?: number; amplitudeScale?: number; directionSign?: 1 | -1 }) => {
        setOffsets({ ...offsets, [actor.id]: { ...timing, ...value } }); reset();
      };
      return <div key={actor.id}><label><input type="checkbox" checked={picked} disabled={actor.locked || !!actor.parentLayerId || !!actor.parentKeys?.length} onChange={event => {
        const next = { ...members }; if (event.currentTarget.checked) next[actor.id] = null; else delete next[actor.id]; setMembers(next); reset();
      }} />{actor.name}</label>{picked && <select aria-label={actor.name + '的反应'} value={members[actor.id] ?? ''} onChange={event => { setMembers({ ...members, [actor.id]: event.currentTarget.value || null }); setOffsets({ ...offsets, [actor.id]: {} }); reset(); }}>
        <option value="">只参与站位</option><option value="excluded">完全独立</option>{actions.map(action => <option value={action.id} key={action.id}>{action.name}</option>)}
      </select>}
        {picked && action && <div className="animation-curve-fields">
          <label>额外延迟（帧）<input type="number" min="0" max="86400" value={timing?.delayFrames ?? 0}
            onChange={event => adjust({ delayFrames: Number(event.currentTarget.value) })} /></label>
          {'kind' in action && <label><input type="checkbox" checked={timing?.directionSign === -1}
            onChange={event => adjust({ directionSign: event.currentTarget.checked ? -1 : 1 })} />反向动作</label>}
          {'kind' in action && <label>动作幅度（%）<input type="number" min="0" max="500" value={Math.round((timing?.amplitudeScale ?? 1) * 100)}
            onChange={event => adjust({ amplitudeScale: Number(event.currentTarget.value) / 100 })} /></label>}
        </div>}
      </div>;
    })}
    <label>反应方向<select value={direction} onChange={event => { setDirection(event.currentTarget.value === 'right-left' ? 'right-left' : 'left-right'); reset(); }}>
      <option value="left-right">从左到右</option><option value="right-left">从右到左</option></select></label>
    <label>间隔帧<input type="number" min="1" max="240" value={gap} onChange={event => { setGap(Number(event.currentTarget.value)); reset(); }} /></label>
    <label>动作帧数<input type="number" min="1" max="240" value={duration} onChange={event => { setDuration(Number(event.currentTarget.value)); reset(); }} /></label>
    <label><input type="checkbox" checked={layout} onChange={event => { setLayout(event.currentTarget.checked); reset(); }} />限定群演站位范围</label>
    {(layout || group.length >= 2) && <div className="animation-curve-fields">
      <label>左起点（%）<input type="number" min="5" max="95" value={left} onChange={event => { setLeft(Number(event.currentTarget.value)); reset(); }} /></label>
      <label>右终点（%）<input type="number" min="5" max="95" value={right} onChange={event => { setRight(Number(event.currentTarget.value)); reset(); }} /></label>
      <label>落地位置（%）<input type="number" min="5" max="95" value={ground} onChange={event => { setGround(Number(event.currentTarget.value)); reset(); }} /></label>
      <label>留白主角<select value={protect} onChange={event => { setProtect(event.currentTarget.value); reset(); }}><option value="">不指定</option>{actors.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}</select></label>
    </div>}
    <Button variant="secondary" disabled={Object.values(members).filter(value => value !== 'excluded').length < 2 || !Object.values(members).some(value => value && value !== 'excluded')} onClick={arrange}>试演群演错峰</Button>
    {controls.length > 0 && <><label>群演控制层<select value={controllerId} onChange={event => { setControllerId(event.currentTarget.value); setExtract(''); reset(); }}>
      <option value="">请选择</option>{controls.map(row => <option key={row.id} value={row.id}>{row.name} · {crowdMembers(shot, row.id, currentTimeMs).length} 人</option>)}</select></label>
      {group.length >= 2 && <><label><input type="checkbox" checked={reverse} onChange={event => { setReverse(event.currentTarget.checked); reset(); }} />调换横向队形顺序</label>
        <Button variant="secondary" onClick={() => run({ kind: 'reform', controllerId, frame, reverse, lane })}>试演重排站位</Button></>}
      {group.length > 0 && <><label>单独提取<select value={extract} onChange={event => setExtract(event.currentTarget.value)}><option value="">选择成员</option>{group.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <Button variant="secondary" disabled={!extract} onClick={() => run({ kind: 'extract', controllerId, layerId: extract, frame }, false)}>从当前帧独立继续演</Button></>}
    </>}
    {shot.audioClips.some(row => row.role === 'sfx') && <><label>单独群声<select value={soundId} onChange={event => setSoundId(event.currentTarget.value)}><option value="">请选择音效片段</option>{shot.audioClips.filter(row => row.role === 'sfx').map(row => <option key={row.id} value={row.id}>{row.name ?? '音效'} · {row.startMs}ms</option>)}</select></label>
      {clip && <Button variant="secondary" onClick={() => run({ kind: 'sound', clipId: clip.id, muted: !clip.muted }, false)}>{clip.muted ? '开启群声' : '关闭群声'}</Button>}</>}
    {current && <>{current.receipt.kind === 'cast' ? <>
      <p role="status">{current.receipt.members.length} 席 · 同源 {current.receipt.repeated} · 近景同源 {current.receipt.repeatedNear}
        {current.receipt.unmatched.length > 0 && ' · 未匹配 ' + current.receipt.unmatched.join('、')}</p>
      <CrowdSeatReview project={current.project} shot={current.project.shots.find(row => row.id === shot.id)!}
        frame={frame} ids={current.receipt.members.map(row => row.id)} />
    </> : <p role="status">{current.receipt.kind === 'arrange' ? current.receipt.reactions.map(row => `${actors.find(actor => actor.id === row.layerId)?.name}：${row.actionId ? row.startMs + 'ms' : '不参与'}`).join(' · ') :
      current.receipt.kind === 'guest' ? current.receipt.voiced ? '已配音' : '单人试演' : '站位已试演，原动作时间保持。'}</p>}
      <Button onClick={adopt}>采纳群演试演</Button></>}
    {problem && <p role="alert">{problem}</p>}
  </details>;
}
