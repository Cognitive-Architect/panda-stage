import { useContext, useMemo, useState } from 'react';
import { MOTION_PROPERTY_LABELS, type Project, type Shot } from '../../../domain';
import { frameIndexForTimeMs, frameTimeMs } from '../../../domain/timeline/frame-grid';
import type { MotionJoinInput } from '../../../domain/models/motionJoin';
import { actionJoinTracks } from '../../../domain/services/LayeredActionJoin';
import { planMotionJoin } from '../../../domain/services/MotionJoinService';
import { fullStageCamera } from '../../../domain/resolve-speaker-focus-camera';
import { prepareShotCamera } from '../../../domain/shot-camera';
import { confirmMotionJoin, rejectedMotionJoin, reviewMotionJoin } from '../../shell/motionJoinReview';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { useShotTrialVersion } from './useShotTrialVersion';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';
import { GenesisTrialPlayback } from './GenesisTrialPlayback';

function tracks(project: Project, shot: Shot) {
  return shot.layers.flatMap(layer => {
    const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
    const actor = project.characters.find(c => c.id === characterId);
    return layer.shotMotion?.tracks.flatMap((track, trackIndex) => {
      if (!track.property.startsWith('transform.') || track.keys.length < 2) return [];
      const target = track.target;
      const label = target.kind === 'character-node' ? target.nodeId :
        actor?.mode !== 'adaptive-parts' ? '' :
        target.kind === 'character-part' ? actor.parts.find(p => p.partId === target.partId)?.displayName :
        target.kind === 'character-bone' ? actor.bones?.find(b => b.id === target.boneId)?.name : '';
      const title = [layer.name, label, MOTION_PROPERTY_LABELS[track.property]].filter(Boolean).join(' · ');
      return [{ shotId: shot.id, layerId: layer.id, trackIndex, title, track }];
    }) ?? [];
  });
}

function joinChoices(project: Project, shot: Shot) {
  return [
    ...tracks(project, shot).map(row => ({ ...row, actionEventId: undefined, startFrame: undefined })),
    ...actionJoinTracks(project, shot).map(({ event, actor, action, layer, trackIndex, track }) => {
      const target = track.target;
      const part = target.kind === 'character-part' ? actor.parts.find(p => p.partId === target.partId)?.displayName :
        target.kind === 'character-bone' ? actor.bones?.find(b => b.id === target.boneId)?.name : undefined;
      const startFrame = frameIndexForTimeMs(event.startMs, project.fps);
      const title = [layer.name, event.name ?? action.name, part, MOTION_PROPERTY_LABELS[track.property],
        '第 ' + (startFrame + 1) + ' 帧'].filter(Boolean).join(' · ');
      return { layerId: layer.id, trackIndex, track, title, actionEventId: event.id, startFrame };
    }),
  ];
}

const spaces = { pause: '可调停顿', free: '可用空余', adjacent: '邻近非关键段', trim: '缩短准备或收尾' };
type Space = keyof typeof spaces;
const styles = { original: '原样', natural: '自然', exaggerated: '夸张', cut: '提前切换' };
const intents = { cut: '刻意突变', freeze: '定格', air: '悬空', distort: '变形', skip: '抽帧', story: '剧情与身份' };

export function MotionJoinControl({ project, shot, root, initialFrame, close }: {
  project: Project; shot: Shot; root: string; initialFrame?: number; close(): void;
}) {
  const preview = useContext(GenesisScriptContext);
  const version = useShotTrialVersion(project);
  const rows = useMemo(() => joinChoices(project, shot), [project, shot]);
  const [index, setIndex] = useState(0);
  const row = rows[index];
  const [at, setAt] = useState(initialFrame);
  const [frames, setFrames] = useState(6);
  const [advance, setAdvance] = useState(1);
  const [style, setStyle] = useState<MotionJoinInput['style']>('natural');
  const [intent, setIntent] = useState<MotionJoinInput['intent']>();
  const [space, setSpace] = useState<Space>('pause');
  const [allowed, setAllowed] = useState(0);
  const [donorIndex, setDonorIndex] = useState(-1);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [review, refresh] = useState(0);
  const donors = useMemo(() => project.shots.flatMap(s => tracks(project, s).flatMap(other => {
    if (!row || other.track === row.track || other.track.property !== row.track.property) return [];
    return other.track.keys.slice(1).flatMap((key, i) => {
      const start = other.track.keys[i]!;
      if (key.value === start.value || start.interpolationToNext === 'step' || key.timeMs >= s.durationMs) return [];
      const fromFrame = frameIndexForTimeMs(start.timeMs, project.fps);
      const untilFrame = frameIndexForTimeMs(key.timeMs, project.fps);
      return [{ title: s.name + ' · ' + other.title + ' · ' + (fromFrame + 1) + '–' + (untilFrame + 1),
        range: { shotId: s.id, layerId: other.layerId, trackIndex: other.trackIndex, fromFrame, untilFrame } }];
    });
  })), [project, row]);
  const next = row?.track.keys.find((key, i, keys) => i && keys[i - 1]!.interpolationToNext === 'step' &&
    keys[i - 1]!.value !== key.value) ?? row?.track.keys[1];
  const last = Math.ceil(shot.durationMs * project.fps / 1000) - 1;
  const frame = row?.startFrame ?? at ?? Math.min(last, frameIndexForTimeMs(next?.timeMs ?? 0, project.fps));
  const trial = useMemo(() => {
    if (!row) return;
    const input: MotionJoinInput = { layerId: row.layerId, trackIndex: row.trackIndex, actionEventId: row.actionEventId, atFrame: frame, frames, style, intent,
      ...(style === 'cut' ? { advance } : { donor: donors[donorIndex]?.range }),
      space: allowed > 0 ? [{ kind: space, fromFrame: Math.max(0, frame - allowed), untilFrame: frame }] : [] };
    try {
      const plan = planMotionJoin(project, shot.id, input);
      return { input, plan, rejected: rejectedMotionJoin(plan.signature) };
    } catch (cause) {
      return { message: cause instanceof Error ? cause.message : '无法试演所选区间。' };
    }
  }, [row, project, shot, frame, frames, style, intent, advance, donors, donorIndex, space, allowed, review]);
  if (version.stale) return <section className="genesis-trial-controls" aria-label="局部过渡">
    <span role="alert">工程已变化</span>
    <Button onClick={() => { setError(''); version.refresh(); }}>重新对照</Button>
  </section>;
  if (!row) return <p role="status">本镜没有可调的运动轨。</p>;
  const camera = prepareShotCamera(project, shot, 'static')(0) ?? fullStageCamera(project.width, project.height);
  const lane = (p: Project) => ({ project: p, shot: p.shots.find(s => s.id === shot.id)!, trial: { camera }, performances: [] });
  const result = trial?.plan;
  const proposed = result && result.status === 'planned' && !trial.rejected ? result.project : project;
  function commit(mode: 'reject' | 'restore' | 'save' | 'use') {
    if (!trial?.plan) return;
    try {
      version.assertCurrent();
      if (mode === 'reject' || mode === 'restore') {
        reviewMotionJoin(project, shot.id, trial.input, trial.plan.signature, mode === 'reject');
        refresh(v => v + 1);
      } else {
        const next = confirmMotionJoin(project, shot.id, trial.input, trial.plan.signature, mode === 'save' ? name : undefined);
        editorProjectStore.updateProject(next, '过渡试演');
        close();
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : '未采用过渡。'); }
  }
  const step = row.track.keys.some((key, i, keys) => i && keys[i-1]!.interpolationToNext === 'step'
    && key.timeMs === frameTimeMs(frame, project.fps));
  return <section className="shot-audition" aria-label="局部过渡" onChange={() => setError('')}>
    <div className="genesis-trial-controls">
      <select aria-label="调整轨道" value={index} onChange={e => {
        setIndex(Number(e.target.value)); setAt(initialFrame); setDonorIndex(-1); setAllowed(0);
      }}>
        {rows.map((r, i) => <option key={i} value={i}>{r.title}</option>)}
      </select>
      <label>接缝帧<input type="number" min={2} max={last + 1} value={frame + 1} disabled={!!row.actionEventId}
        onChange={e => { setAt(Number(e.target.value) - 1); setAllowed(0); }} /></label>
      <label>过渡帧数<input type="number" min={2} max={96} value={frames}
        onChange={e => setFrames(Number(e.target.value))} /></label>
      <select aria-label="可调时间来源" value={space} onChange={e => { setSpace(e.target.value as Space); setAllowed(0); }}>
        {Object.entries(spaces).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <label>允许用几帧<input type="number" min={0} max={Math.min(frame,96)} value={allowed}
        onChange={e => setAllowed(Number(e.target.value))} /></label>
      <select aria-label="保留表演意图" value={intent ?? ''} onChange={e => setIntent((e.target.value || undefined) as typeof intent)}>
        <option value="">{step ? '原段跳切' : '普通动作'}</option>
        {Object.entries(intents).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    <div className="genesis-trial-controls">
      {Object.entries(styles).map(([key, label]) => <Button key={key} variant={style === key ? 'primary' : 'secondary'}
        onClick={() => { setStyle(key as typeof style); setError(''); }}>{label}</Button>)}
      {style === 'cut' ? <label>提前帧数<input type="number" min={1} max={Math.max(1,frames - 1)} value={advance}
        onChange={e => setAdvance(Number(e.target.value))} /></label> : style !== 'original' &&
        <select aria-label="过渡来源" value={donorIndex} onChange={e => setDonorIndex(Number(e.target.value))}>
          <option value="-1">本段补间</option>
          {donors.map((donor, i) => <option key={i} value={i}>借用 · {donor.title}</option>)}
        </select>}
      {result?.status === 'short' && <>
        <span role="status">可用 {result.available} 帧，差 {result.gapFrames} 帧</span>
        {result.available >= 2 && <Button variant="secondary" onClick={() => setFrames(result.available)}>试短过渡</Button>}
        <span>另案延镜 +{result.gapFrames} 帧</span>
      </>}
      {trial?.rejected && <Button variant="secondary" onClick={() => commit('restore')}>已否决 · 恢复试演</Button>}
    </div>
    <GenesisTrialPlayback key={result?.signature ?? 'source'} a={lane(project)} b={lane(proposed)} root={root}
      initialFrame={Math.max(0, Math.min(last, frame - 1))} />
    <div className="genesis-trial-controls">
      {preview && [project, proposed].map((p, side) => <Button key={side} variant="secondary" onClick={() => {
        if (preview.preview(p, shot.id, 'shot', { width: p.width, height: p.height, fit: 'contain', readOnlySource: project })) close();
        else setError('请关闭其他试演再试。');
      }}>原速声画 {side ? 'B' : 'A'}</Button>)}
      {result?.status === 'planned' && !trial?.rejected && <>
        <Button variant="secondary" onClick={() => commit('reject')}>否决这版</Button>
        {result.reviewOnly ? <span>{result.reasons.join(' · ')}，只另存</span>
          : <Button onClick={() => commit('use')}>采用过渡</Button>}
        <input aria-label="过渡方案名称" placeholder="方案名" value={name} onChange={e => setName(e.target.value)} />
        <Button variant="secondary" disabled={!name.trim()} onClick={() => commit('save')}>另存方案</Button>
      </>}
    </div>
    {(error || trial?.message) && <p role="alert">{error || trial?.message}</p>}
  </section>;
}
