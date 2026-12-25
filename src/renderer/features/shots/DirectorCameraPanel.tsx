import { useContext, useState } from 'react';
import type { DirectorCameraRequest } from '../../../domain/models/editorialCameraCut';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { planDirectorCamera } from '../../../domain/services/DirectorCameraTakeService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime, resolveTimelineFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';

export function DirectorCameraPanel({ snapshot, sequence, disabled }: { snapshot: EditorProjectSnapshot; sequence: EditorialSequence; disabled: boolean }) {
  const actions = useContext(GenesisScriptContext);
  const [occurrenceId, selectOccurrence] = useState('');
  const [actorLayerId, selectActor] = useState('');
  const [framing, setFraming] = useState<DirectorCameraRequest['framing']>('medium');
  const [horizontal, setHorizontal] = useState<DirectorCameraRequest['horizontal']>('center');
  const [follow, setFollow] = useState('0');
  const [focus, setFocus] = useState(false);
  const [range, setRange] = useState({ startMs: 0, endMs: 0 });
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<{ source: EditorProjectSnapshot; plan: ReturnType<typeof planDirectorCamera> }>();
  const project = snapshot.project;
  const spans = editorialClock(editorialView(project, sequence.id)).spans;
  const selected = spans.find(row => row.occurrence?.id === occurrenceId);
  const plan = pending?.source === snapshot ? pending.plan : undefined;
  const reset = () => { setPending(undefined); setNotice(''); };
  const guard = (run: () => void) => {
    if (disabled || editorProjectStore.getSnapshot() !== snapshot) return setNotice('工程已变更，请重新试拍。');
    try { setNotice(''); run(); } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
  };
  const preview = (candidate: ReturnType<typeof planDirectorCamera>) => {
    if (!actions?.preview(editorialView(candidate.project, sequence.id), candidate.shotId, 'project',
      { width: project.width, height: project.height, fit: 'contain', startTimeMs: candidate.startAtMs }))
      throw new Error('请关闭其他播放后试拍正式机位。');
  };
  return <details><summary>独立导演机位</summary>
    <fieldset disabled={disabled}>
      <label>出镜<select value={occurrenceId} onChange={event => {
        const row = spans.find(span => span.occurrence?.id === event.target.value);
        selectOccurrence(event.target.value); selectActor(''); reset();
        if (row) {
          const bound = row.sourceInMs + row.transitionMs;
          const index = frameIndexForTimeMs(bound, project.fps);
          const first = frameTimeMs(index, project.fps);
          setRange({ startMs: first < bound ? frameTimeMs(index + 1, project.fps) : first,
            endMs: lastValidFrameTime(row.sourceOutMs - (spans[row.index + 1]?.transitionMs ?? 0), project.fps) });
        }
      }}><option value="">选择具体出镜</option>{spans.map(span => <option key={span.occurrence?.id} value={span.occurrence?.id}>
        {span.index + 1} · {span.shot.name} · {span.startMs} ms</option>)}</select></label>
      {selected && <>
        <label>演员<select value={actorLayerId} onChange={event => { selectActor(event.target.value); reset(); }}><option value="">选择演员</option>
          {selected.shot.layers.filter(layer => layer.source.kind === 'character' && !layer.locked).map(layer =>
            <option key={layer.id} value={layer.id}>{layer.name}</option>)}</select></label>
        <label>取景<select value={framing} onChange={event => { setFraming(event.target.value as typeof framing); reset(); }}>
          <option value="wide">留出环境</option><option value="medium">中景</option><option value="close">紧构图</option></select></label>
        <label>画幅位置<select value={horizontal} onChange={event => { setHorizontal(event.target.value as typeof horizontal); reset(); }}>
          <option value="left">左侧</option><option value="center">中间</option><option value="right">右侧</option></select></label>
        <label>跟随<select value={follow} onChange={event => { setFollow(event.target.value); reset(); }}>
          <option value="">固定起始构图</option><option value="0">即时跟随</option><option value="4">滞后四帧</option><option value="12">滞后十二帧</option></select></label>
        <label>入点（原画格毫秒）<input type="number" value={range.startMs} onChange={event => {
          setRange({ ...range, startMs: resolveTimelineFrameTime(Number(event.target.value), selected.shot.durationMs, project.fps) }); reset();
        }} /></label>
        <label>出点（原画格毫秒）<input type="number" value={range.endMs} onChange={event => {
          setRange({ ...range, endMs: resolveTimelineFrameTime(Number(event.target.value), selected.shot.durationMs, project.fps) }); reset();
        }} /></label>
        <label><input type="checkbox" checked={focus} onChange={event => { setFocus(event.target.checked); reset(); }} />仅突出所选演员</label>
        <Button variant="secondary" disabled={!actorLayerId || !actions} onClick={() => guard(() => {
          const candidate = planDirectorCamera(project, { sequenceId: sequence.id, occurrenceId, actorLayerId, ...range, framing, horizontal,
            ...(follow !== '' && { followDelayFrames: Number(follow) }), focus });
          preview(candidate); setPending({ source: snapshot, plan: candidate });
        })}>试拍候选</Button>
        {plan && <>
          <p>{plan.keyCount} 个真实机位键；{plan.fallbackFrames.length} 帧保留原机位。请看片判断，几何检查不证明遮挡或审美。</p>
          <Button variant="secondary" onClick={() => guard(() => preview(plan))}>重看候选</Button>
          <Button variant="secondary" onClick={() => guard(() => {
            if (!actions?.preview(editorialView(project, sequence.id), plan.shotId, 'project',
              { width: project.width, height: project.height, fit: 'contain', startTimeMs: plan.startAtMs })) throw new Error('请先关闭其他预览。');
          })}>原版对照</Button>
          <Button onClick={() => guard(() => { editorProjectStore.updateProject(plan.project, '采纳独立导演机位'); reset(); })}>采纳本次出镜</Button>
          <Button variant="secondary" onClick={reset}>放弃</Button>
        </>}
      </>}
      {notice && <p role="alert">{notice}</p>}
    </fieldset>
  </details>;
}
