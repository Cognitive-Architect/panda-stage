import { useContext, useState } from 'react';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import { animatedContactEffectLayers, animatedContactPoints, planAnimatedContactComparison, retainAnimatedContactComparison } from '../../domain/services/AnimatedContactComparisonService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../domain/timeline/frame-grid';
import { GenesisScriptContext } from '../features/shots/GenesisScriptContext';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { Button } from '../ui';

type Pick = { eventId: string; partId: string; x: number; y: number };
const empty: Pick = { eventId: '', partId: '', x: .5, y: .5 };

/** Fictional animation rehearsal: compare two exact performances and visual contact points; author chooses. */
export function AnimatedContactComparisonControls({ project, shot, currentTimeMs, disabled }: {
  project: Project; shot: Shot; currentTimeMs: number; disabled: boolean;
}) {
  const actions = useContext(GenesisScriptContext);
  const [expanded, setExpanded] = useState(false);
  const [picks, setPicks] = useState<[Pick, Pick]>([empty, empty]);
  const [start, setStart] = useState<number>();
  const [end, setEnd] = useState<number>();
  const [delay, setDelay] = useState(2);
  const [pauseActor, setPauseActor] = useState<'attack' | 'reaction' | ''>('');
  const [pauseFrame, setPauseFrame] = useState<number>();
  const [quiet, setQuiet] = useState(true);
  const [effects, setEffects] = useState<string[]>([]);
  const [sounds, setSounds] = useState<string[]>([]);
  const [plan, setPlan] = useState<{ snapshot: EditorProjectSnapshot; instanceId: number | null;
    from: number; trial: ReturnType<typeof planAnimatedContactComparison> }>();
  const [seen, setSeen] = useState<('original' | 'candidate')[]>([]);
  const [notice, setNotice] = useState('');
  const maxFrame = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1));
  const first = start ?? Math.max(0, Math.min(maxFrame - 1, frameIndexForTimeMs(currentTimeMs) - 1));
  const last = end ?? Math.min(first + 24, maxFrame);
  const events = shot.timelineEvents.filter(row => row.type === 'character-action');
  const chosen = picks.map(row => events.find(event => event.id === row.eventId));
  const current = plan && plan.snapshot === editorProjectStore.getSnapshot() && plan.instanceId === editorProjectStore.getProjectInstanceId() ? plan : undefined;
  const clear = () => { setPlan(undefined); setSeen([]); setNotice(''); };
  const change = (index: number, patch: Partial<Pick>) => {
    clear();
    setPicks(previous => previous.map((item, i) => i === index ? { ...item, ...patch } : item) as [Pick, Pick]);
  };
  return <details onToggle={event => setExpanded(event.currentTarget.open)}><summary>双人表演 · 接触／躲避试拍</summary>
    {expanded && <fieldset disabled={disabled}>
      <label>共同起手前编辑帧<input type="number" min={0} max={maxFrame - 1} value={first} onChange={event => { clear(); setStart(Number(event.target.value)); }} /></label>
      <label>检查到编辑帧<input type="number" min={1} max={maxFrame} value={last} onChange={event => { clear(); setEnd(Number(event.target.value)); }} /></label>
      {picks.map((pick, i) => {
        const event = chosen[i];
        const actor = event && shot.layers.find(row => row.id === event.layerId);
        const points = actor ? animatedContactPoints(project, shot, actor.id, Math.max(frameTimeMs(first), event!.startMs)) : [];
        return <div key={i}><label>{i === 0 ? '起手动作' : '躲避／受击反应'}<select value={pick.eventId} onChange={e => change(i, { eventId: e.target.value, partId: '' })}>
          <option value="">选择演员已有动作</option>{events.map(row => <option key={row.id} value={row.id}>{shot.layers.find(layer => layer.id === row.layerId)?.name} · {row.name || '动作'} · {row.startMs} ms</option>)}</select></label>
          {actor && <><label>对照图像部件<select value={pick.partId} onChange={e => change(i, { partId: e.target.value })}>
            <option value="">选择已绘制部件</option>{points.map(point => <option key={point.partId} value={point.partId}>{point.label}</option>)}</select></label>
            <label>部件内横向点（0–1）<input type="number" min={0} max={1} step=".05" value={pick.x} onChange={e => change(i, { x: Number(e.target.value) })} /></label>
            <label>部件内纵向点（0–1）<input type="number" min={0} max={1} step=".05" value={pick.y} onChange={e => change(i, { y: Number(e.target.value) })} /></label></>}
        </div>;
      })}
      <label>候选反应偏移（帧）<input type="number" min={-24} max={24} value={delay} onChange={event => { clear(); setDelay(Number(event.target.value)); }} /></label>
      <label>候选末姿停顿<select value={pauseActor} onChange={event => { clear(); setPauseActor(event.target.value as 'attack' | 'reaction' | ''); }}>
        <option value="">不改动作末姿</option><option value="attack">起手演员</option><option value="reaction">反应演员</option>
      </select></label>
      {pauseActor && <label>从编辑帧保持到动作末尾<input type="number" min={first} max={last} value={pauseFrame ?? Math.min(first + 6, last)} onChange={e => { clear(); setPauseFrame(Number(e.target.value)); }} /></label>}
      <details><summary>盲看时关闭选中的效果和音效</summary>
        {animatedContactEffectLayers(shot, chosen.flatMap(row => row ? [row.layerId] : [])).map(row => <label key={row.id}><input type="checkbox" checked={effects.includes(row.id)}
          onChange={e => { clear(); setEffects(old => e.target.checked ? [...old, row.id] : old.filter(id => id !== row.id)); }} />{row.name}</label>)}
        {shot.audioClips.filter(row => row.role === 'sfx').map(row => <label key={row.id}><input type="checkbox" checked={sounds.includes(row.id)}
          onChange={e => { clear(); setSounds(old => e.target.checked ? [...old, row.id] : old.filter(id => id !== row.id)); }} />{row.name}</label>)}
      </details>
      <Button disabled={!actions || !chosen[0] || !chosen[1] || !picks.every(row => row.partId)} onClick={() => {
        try {
          const snapshot = editorProjectStore.getSnapshot();
          if (!snapshot || snapshot.project !== project || snapshot.project.shots.find(row => row.id === shot.id) !== shot)
            throw new Error('镜头已改变，请重新选择。');
          const trial = planAnimatedContactComparison(project, shot.id, {
            attackEventId: picks[0].eventId, reactionEventId: picks[1].eventId,
            attackPoint: { layerId: chosen[0]!.layerId, partId: picks[0].partId, x: picks[0].x, y: picks[0].y },
            reactionPoint: { layerId: chosen[1]!.layerId, partId: picks[1].partId, x: picks[1].x, y: picks[1].y },
            firstFrame: first, lastFrame: last, delayFrames: delay, ...(pauseActor ? { pause: { actor: pauseActor, frame: pauseFrame ?? Math.min(first + 6, last) } } : {}), effectLayerIds: effects, effectAudioIds: sounds,
          });
          setPlan({ snapshot, instanceId: editorProjectStore.getProjectInstanceId(), from: first, trial }); setSeen([]); setNotice('');
        } catch (cause) { clear(); setNotice(String(cause instanceof Error ? cause.message : cause)); }
      }}>比较两版</Button>
      {plan && !current && <p role="status">原镜头已变化，请重新试拍。</p>}
      {current && <>
        <label><input type="checkbox" checked={quiet} onChange={e => { setQuiet(e.target.checked); }} />盲看关闭上述效果</label>
        {(['original', 'candidate'] as const).map(id => {
          const version = current.trial[id], closest = version.evidence.closest;
          return <div key={id}><span>{id === 'original' ? '原演法' : '反应改时版'} · {closest ? '舞台标点最近 F' + closest.frame + '，' + closest.gapPx.toFixed(1) + ' px' : '没有足够可见标点'}
            {version.evidence.missing ? ' · 缺 ' + version.evidence.missing + ' 帧标点' : ''}</span>
            <Button variant="secondary" onClick={() => {
              if (editorProjectStore.getSnapshot() !== current.snapshot || editorProjectStore.getProjectInstanceId() !== current.instanceId) return;
              const show = quiet ? version.quiet : version.project;
              if (actions?.preview(show, shot.id, 'shot', { width: project.width, height: project.height, fit: 'contain', startTimeMs: frameTimeMs(current.from) })) {
                if (!quiet) setSeen(old => [...old, id]);
              }
              else setNotice('不能打开正式回看，请先关闭其他预览。');
            }}>原速回看</Button>
            <Button disabled={!seen.includes(id)} onClick={() => {
              try {
                if (editorProjectStore.getSnapshot() !== current.snapshot || editorProjectStore.getProjectInstanceId() !== current.instanceId)
                  throw new Error('镜头已经变化，请重新试拍。');
                editorProjectStore.updateProject(retainAnimatedContactComparison(project, shot.id, current.trial.candidate.project, id === 'candidate'), '保留双人接触比较');
                clear(); setNotice('原版和改时版已作为正式演法保留；可切回或撤销。');
              } catch (cause) { setNotice(String(cause instanceof Error ? cause.message : cause)); }
            }}>保留并采用此版</Button>
          </div>;
        })}
        <p>只比较选定画面标点的距离，不自动判定命中或替导演选择。正式采纳保留原效果与声音；带效果原速复看后再选择。</p>
        <Button variant="secondary" onClick={clear}>取消试拍</Button>
      </>}
      {notice && <p role="status">{notice}</p>}
    </fieldset>}
  </details>;
}
