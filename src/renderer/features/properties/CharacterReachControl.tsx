import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import { contactHandBones } from '../../../domain/character-semantic-slots';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { resolveLayerParentBindingAtTime } from '../../../domain/layer-parent-space';
import { planCharacterReach } from '../../../domain/services/CharacterReachService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean; onPreview?: (project: Project, startMs: number) => void };
type Plan = ReturnType<typeof planCharacterReach>;
const tiers = { contact: '原手已达', forearm: '前臂微调', arm: '手臂调整', shoulder: '肩臂调整', body: '保脚重心调整', walk: '走近、伸手并返回' };
const supports = { 'foot-locks-preserved': '保留脚锁', 'seat-binding-preserved': '保留原座面绑定', 'seat-and-foot-locks-preserved': '保留座面绑定与脚锁', unknown: '支撑未确认' };

export function CharacterReachControl({ snapshot, shot, layer, suspended, onPreview }: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const fps = snapshot.project.fps;
  const max = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs, fps), fps);
  const current = frameIndexForTimeMs(currentTimeMs, fps);
  const start = Math.max(0, Math.min(max - 2, current - 4));
  const [frames, setFrames] = useState({ approachFrame: start, contactFrame: Math.min(max - 1, start + 4), recoveryFrame: Math.min(max, start + 8) });
  const [handId, setHand] = useState('');
  const [markId, setMark] = useState('');
  const [eventId, setEvent] = useState('');
  const parentId = resolveLayerParentBindingAtTime(layer, currentTimeMs).parentLayerId;
  const parent = shot.layers.find(row => row.id === parentId);
  const [posture, setPosture] = useState<'standing' | 'seated'>(() => parent?.contactMarks?.some(mark => mark.kind === 'seat') ? 'seated' : 'standing');
  const [shift, setShift] = useState(0);
  const [walkDistance, setWalkDistance] = useState(0);
  const [groundId, setGroundId] = useState('');
  const [prepared, setPrepared] = useState<{ snapshot: EditorProjectSnapshot; plan: Plan }>();
  const [error, setError] = useState('');
  const actorId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const actor = snapshot.project.characters.find(row => row.id === actorId);
  if (actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, layer) || max < 2) return null;
  const hands = contactHandBones(resolveEffectiveRig(actor, layer));
  const marks = shot.layers.filter(row => row.id !== layer.id).flatMap(row => (row.contactMarks ?? [])
    .filter(mark => mark.kind === 'grip').map(mark => ({ id: row.id + ':' + mark.id, layerId: row.id, markId: mark.id, name: row.name + ' · ' + mark.name })));
  if (!hands.length || !marks.length) return null;
  const grounds = shot.layers.filter(row => row.id !== layer.id && row.source.kind === 'asset').flatMap(row => (row.contactMarks ?? [])
    .filter(mark => mark.kind === 'ground' && mark.end && !mark.anchorBoneId)
    .map(mark => ({ id: row.id + ':' + mark.id, layerId: row.id, markId: mark.id, name: row.name + ' · ' + mark.name })));
  const ground = grounds.find(row => row.id === groundId);
  const initialFeet = (side: 'left' | 'right') => (shot.timelineMarkers ?? []).filter(row => row.timeMs === frameTimeMs(Math.max(0, frames.approachFrame - 12), fps) &&
    row.footContact?.layerId === layer.id && row.footContact.side === side && row.footContact.heel && row.footContact.forefoot &&
    !row.footContact.intentionalAirborne && ['manual', 'observed'].includes(row.footContact.origin) &&
    ['support', 'landing', 'pause'].includes(row.footContact.phase));
  const left = initialFeet('left'), right = initialFeet('right');
  const selectedHand = hands.find(row => row.id === handId) ?? (hands.length === 1 ? hands[0] : undefined);
  const selectedMark = marks.find(row => row.id === markId) ?? (marks.length === 1 ? marks[0] : undefined);
  const events = shot.timelineEvents.filter((row): row is Extract<Shot['timelineEvents'][number], { type: 'character-action' }> => row.type === 'character-action' && row.layerId === layer.id &&
    row.startMs <= frameTimeMs(frames.approachFrame, fps) && row.endMs >= frameTimeMs(frames.recoveryFrame, fps));
  const selectedEvent = events.find(row => row.id === eventId) ?? (events.length === 1 ? events[0] : undefined);
  const live = () => !suspended && !layer.locked && editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id && selectionStore.getSelectedLayerId() === layer.id;
  const reset = () => { setPrepared(undefined); setError(''); };
  const inspect = () => {
    if (!live() || !selectedHand || !selectedMark || !selectedEvent) return;
    reset();
    if (groundId && (!ground || left.length !== 1 || right.length !== 1) && posture === 'standing' && walkDistance > 0) {
      setError('请在走近起始帧分别标记唯一的左右脚鞋跟和前掌。'); return;
    }
    try {
      const plan = planCharacterReach(snapshot.project, { shotId: shot.id, layerId: layer.id, handBoneId: selectedHand.id,
        targetLayerId: selectedMark.layerId, gripMarkId: selectedMark.markId, sourceEventId: selectedEvent.id, posture,
        maxBodyShift: shift, ...frames, ...(posture === 'standing' && walkDistance > 0 && { walkApproach: {
          startFrame: Math.max(0, frames.approachFrame - 12), endFrame: Math.min(max, frames.recoveryFrame + 13), distance: walkDistance,
          ...(ground && left.length === 1 && right.length === 1 && { ground: { layerId: ground.layerId, markId: ground.markId,
            leftMarkerId: left[0]!.id, rightMarkerId: right[0]!.id } }) } }) });
      setPrepared({ snapshot, plan });
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法试算握点。'); }
  };
  const plan = prepared?.snapshot === snapshot ? prepared.plan : undefined;
  return <details><summary>伸手取物</summary>
    <fieldset className="animation-curve-fields" disabled={suspended || layer.locked}>
      <label>伸手<select value={selectedHand?.id ?? ''} onChange={event => { setHand(event.currentTarget.value); reset(); }}>
        <option value="">请选择</option>{hands.map(row => <option key={row.id} value={row.id}>{row.name ?? row.semanticSlot}</option>)}
      </select></label>
      <label>道具握点<select value={selectedMark?.id ?? ''} onChange={event => { setMark(event.currentTarget.value); reset(); }}>
        <option value="">请选择</option>{marks.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      {events.length > 1 && <label>原动作<select value={selectedEvent?.id ?? ''} onChange={event => { setEvent(event.currentTarget.value); reset(); }}>
        <option value="">请选择</option>{events.map(row => <option key={row.id} value={row.id}>{row.name ?? '原动作 · ' + frameIndexForTimeMs(row.startMs, fps)}</option>)}
      </select></label>}
      {!events.length && <p>请选择覆盖握点前后的一段原动作。</p>}
      <label>姿势<select value={posture} onChange={event => { setPosture(event.currentTarget.value as typeof posture); reset(); }}>
        <option value="standing">站姿</option><option value="seated">坐姿</option></select></label>
      <details><summary>调整时间与重心</summary>
        {([['approachFrame', '接近'], ['contactFrame', '握点'], ['recoveryFrame', '回原']] as const).map(([key, label]) => <div key={key}>
          <NumericField scope={key} label={label + '帧'} scrubLabel={'调整' + label} min={0} max={max} value={String(frames[key])} step={1}
            onCommit={value => { setFrames(prev => ({ ...prev, [key]: Math.round(value) })); reset(); }} />
          <Button variant="secondary" onClick={() => { setFrames(prev => ({ ...prev, [key]: current })); reset(); }}>用当前帧</Button>
        </div>)}
        {posture === 'standing' && <NumericField scope="reach-shift" label="允许重心移动" scrubLabel="调整重心移动限度" value={String(shift)} min={0} max={240} step={1}
          onCommit={value => { setShift(Math.max(0, Math.min(240, value))); reset(); }} />}
        {posture === 'standing' && <NumericField scope="reach-walk" label="允许走近距离（0 不迈步）" scrubLabel="调整走近距离"
          value={String(walkDistance)} min={0} max={240} step={1}
          onCommit={value => { setWalkDistance(Math.max(0, Math.min(240, value))); reset(); }} />}
        {posture === 'standing' && walkDistance > 0 && <label>落地几何核对<select value={groundId} onChange={event => { setGroundId(event.currentTarget.value); reset(); }}>
          <option value="">不核对（落地待验）</option>{grounds.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>}
        {groundId && walkDistance > 0 && <p>需要走近起始帧的左右脚手标鞋跟、前掌；仅核对所选地面线上的站姿和原生落地帧。</p>}
      </details>
      <Button variant="secondary" disabled={!selectedHand || !selectedMark || !selectedEvent} onClick={inspect}>检查伸手</Button>
      {plan?.status === 'constraint' && <span role="status">{supports[plan.support]} · {plan.message}</span>}
      {plan?.status === 'planned' && <>
        <span role="status">{tiers[plan.tier]} · {plan.walk ? (plan.walk.landingEvidence === 'marked-landing-geometry-verified' ? '标记落地几何通过，连续支撑与像素待验' : '落地待验') : supports[plan.support]}</span>
        {onPreview && <Button variant="secondary" onClick={() => { if (live()) onPreview(plan.project, frameTimeMs(plan.walk?.startFrame ?? frames.approachFrame, fps)); }}>原速预览伸手</Button>}
        {plan.project !== snapshot.project && <Button onClick={() => {
          if (!live()) return;
          try { editorProjectStore.updateProject(plan.project, '编排伸手取物'); reset(); }
          catch (cause) { setError(cause instanceof Error ? cause.message : '不能保存握点。'); }
        }}>采用伸手</Button>}
      </>}
    </fieldset>
    {error && <span role="alert">{error}</span>}
  </details>;
}
