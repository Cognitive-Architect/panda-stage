import { useContext, useEffect, useRef, useState } from 'react';
import { animationTargetIdentity } from '../../../domain';
import { characterActionSourceFrameShotTime, isCharacterActionSourceFrameEditable } from '../../../domain/character-action-source-time';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { PrivateCharacterSourceAmplitudeSchema } from '../../../domain/models/characterAmplitude';
import { planCharacterActionRootBorrow, refineCharacterActionInstanceSourceAmplitude, type ResolvedCharacterActionInstanceEdit } from '../../../domain/services/CharacterActionCopyService';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editMotionKeys, isCurrentMotionLane } from './editMotionKeys';
import { AnimationCurveDraftDispatch, AnimationCurveDraftOwnership, type AnimationCurveDraft } from './AnimationCurveDraft';
import { NumericField } from '../../ui/NumericField';
import { Button } from '../../ui/Button';

const labels = { 'transform.offsetX': '位置 X', 'transform.offsetY': '位置 Y', 'transform.rotationDeg': '旋转',
  'transform.scaleX': '缩放 X', 'transform.scaleY': '缩放 Y' };

export function CharacterActionSourceAmplitudeControls({ snapshot, instanceId, shotId, edit, disabled }: {
  snapshot: EditorProjectSnapshot; instanceId: number | null; shotId: string;
  edit: ResolvedCharacterActionInstanceEdit; disabled: boolean;
}) {
  const dispatch = useContext(AnimationCurveDraftDispatch);
  const ownership = useContext(AnimationCurveDraftOwnership);
  const [chosen, setChosen] = useState<Record<string, { start: number; end: number }>>({});
  const [factor, setFactor] = useState(1);
  const [rootSource, setRootSource] = useState('');
  const [rootScale, setRootScale] = useState(1);
  const [preview, setPreview] = useState<{ draft: AnimationCurveDraft; binding: string;
    rootBorrow?: ReturnType<typeof planCharacterActionRootBorrow>['receipt'] }>();
  const [error, setError] = useState('');
  const published = useRef<AnimationCurveDraft | null>(null);
  const clearOwner = useRef(ownership?.clearIfCurrent);
  clearOwner.current = ownership?.clearIfCurrent;
  const layer = snapshot.project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === edit.layerId);
  const character = snapshot.project.characters.find(row => layer?.source.kind === 'character' && row.id === layer.source.characterId);
  const rows = character?.mode === 'adaptive-parts' && edit.mapping ? [
    ...edit.action.tracks.map(track => ({ target: { kind: 'character-part' as const, layerId: edit.layerId, partId: track.partId },
      title: character.parts.find(row => row.partId === track.partId)?.displayName ?? '分件', property: track.property, keys: track.keys })),
    ...(edit.action.boneTracks ?? []).map(track => ({ target: { kind: 'character-bone' as const, layerId: edit.layerId, boneId: track.boneId },
      title: character.bones?.find(row => row.id === track.boneId)?.name ?? '骨骼', property: track.property, keys: track.keys })),
  ].filter(row => Object.hasOwn(labels, row.property)).map(row => ({
    ...row, id: animationTargetIdentity(row.target) + row.property,
    editable: row.keys.filter(key => isCharacterActionSourceFrameEditable(edit.mapping!, frameIndexForTimeMs(key.timeMs))),
  })).filter(row => row.editable.length >= 3) : [];
  const rootSources = snapshot.project.characters.flatMap(actor => {
    if (actor.id === character?.id || actor.mode !== 'adaptive-parts') return [];
    const roots = actor.bones?.filter(bone => bone.parentBoneId === null) ?? [];
    if (roots.length !== 1 || !['root','hips'].includes(roots[0]!.semanticSlot ?? '')) return [];
    return (actor.actions ?? []).flatMap(action => 'kind' in action && !action.instanceScope &&
      action.boneTracks?.some(track => track.boneId === roots[0]!.id &&
        (track.property === 'transform.offsetX' || track.property === 'transform.offsetY'))
      ? [{ id: actor.id + ':' + action.id, actor, action }] : []);
  });
  const entries = rows.flatMap(row => {
    const range = chosen[row.id];
    return range ? [{ target: row.target, property: row.property, factor,
      expectedKeys: row.keys.filter(key => key.timeMs >= range.start && key.timeMs <= range.end) }] : [];
  });
  const binding = JSON.stringify([snapshot.revision, instanceId, edit.event.id, edit.actionId, entries, rootSource, rootScale]);
  function clear() {
    setPreview(undefined);
    if (published.current) { clearOwner.current?.(published.current); published.current = null; }
  }
  useEffect(() => {
    if (preview && (preview.binding !== binding || disabled || ownership?.current !== preview.draft)) {
      setPreview(undefined);
      if (published.current) { clearOwner.current?.(published.current); published.current = null; }
    }
  }, [binding, disabled, ownership?.current, preview]);
  useEffect(() => () => { if (published.current) clearOwner.current?.(published.current); }, []);
  function prepare() {
    try {
      if (disabled || !dispatch || !ownership || !isCurrentMotionLane(snapshot, instanceId, shotId, edit.layerId)) throw Error('动作段已变化，请重新选择。');
      if (ownership.current && !ownership.current.owner) throw Error('请先采纳或取消当前其他动作预览。');
      const plan = refineCharacterActionInstanceSourceAmplitude(snapshot.project, edit, PrivateCharacterSourceAmplitudeSchema.parse(entries));
      const mid = entries[0]!.expectedKeys[1]!.timeMs;
      const time = characterActionSourceFrameShotTime(edit.event, edit.mapping!, frameIndexForTimeMs(mid));
      if (time === null) throw Error('中间源帧无可见镜头时刻。');
      const draft: AnimationCurveDraft = { owner: 'character-source-amplitude', project: plan, projectInstanceId: instanceId, revision: snapshot.revision, shotId, layerId: edit.layerId, timeMs: time };
      published.current = draft; setPreview({ draft, binding }); dispatch(draft);
      setError('');
    } catch (cause) { clear(); setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  function prepareRoot() {
    try {
      const source = rootSources.find(row => row.id === rootSource);
      if (!source || disabled || !dispatch || !ownership || !isCurrentMotionLane(snapshot, instanceId, shotId, edit.layerId))
        throw Error('请选择另一演员的实际根位移轨。');
      if (ownership.current && !ownership.current.owner) throw Error('请先采纳或取消当前其他动作预览。');
      const plan = planCharacterActionRootBorrow(snapshot.project, edit, {
        sourceCharacterId: source.actor.id, sourceActionId: source.action.id, translationScale: rootScale,
      });
      const sample = plan.receipt.samples.reduce((best, row) => Math.hypot(row.after.x - row.before.x,row.after.y - row.before.y) >
        Math.hypot(best.after.x - best.before.x,best.after.y - best.before.y) ? row : best);
      const draft: AnimationCurveDraft = { owner: 'character-source-amplitude', project: plan.project,
        projectInstanceId: instanceId, revision: snapshot.revision, shotId, layerId: edit.layerId, timeMs: sample.timeMs };
      published.current = draft; setPreview({ draft, binding, rootBorrow: plan.receipt }); dispatch(draft); setError('');
    } catch (cause) { clear(); setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  function adopt() {
    try {
      if (!preview || preview.binding !== binding || disabled || ownership?.current !== preview.draft || !isCurrentMotionLane(snapshot, instanceId, shotId, edit.layerId))
        throw Error('请先核对当前动作源预览。');
      editMotionKeys(snapshot, instanceId, preview.rootBorrow ? '只借根位移' : '精修独立动作源幅度', () => preview.draft.project);
      clear(); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  if (!rows.length && !rootSources.length) return null;
  return <details data-testid="source-amplitude-controls"><summary>动作源选段幅度</summary>
    {rows.map(row => <div key={row.id} className="animation-curve-fields">
      <label><input type="checkbox" disabled={disabled} checked={!!chosen[row.id]} onChange={event => setChosen(old => {
        const next = { ...old };
        if (event.target.checked) next[row.id] = { start: row.editable[0]!.timeMs, end: row.editable.at(-1)!.timeMs };
        else delete next[row.id];
        return next;
      })} />{row.title} · {labels[row.property as keyof typeof labels]}</label>
      {chosen[row.id] && <>
        <label>源起始键<select disabled={disabled} value={chosen[row.id]!.start} onChange={event => setChosen(old => ({ ...old,
          [row.id]: { ...old[row.id]!, start: Number(event.target.value) } }))}>
          {row.editable.map(key => <option key={key.timeMs} value={key.timeMs}>{key.timeMs}ms · {key.value}</option>)}
        </select></label>
        <label>源结束键<select disabled={disabled} value={chosen[row.id]!.end} onChange={event => setChosen(old => ({ ...old,
          [row.id]: { ...old[row.id]!, end: Number(event.target.value) } }))}>
          {row.editable.map(key => <option key={key.timeMs} value={key.timeMs}>{key.timeMs}ms · {key.value}</option>)}
        </select></label>
      </>}
    </div>)}
    <NumericField label="源中拍力度倍数" scrubLabel="调整动作源力度" value={String(factor)} step={0.1} min={0}
      scope={String(instanceId) + edit.actionId} disabled={disabled} onCommit={setFactor} />
    <Button disabled={disabled || !ownership || !dispatch || !entries.length || entries.some(row => row.expectedKeys.length < 3) || factor === 1} onClick={prepare}>预览动作源幅度</Button>
    {!!rootSources.length && <fieldset><legend>只借已标定根骨位移</legend>
      <p>借用作者的根骨平移轨，不推断物理重心；仅支持同长原速独立副本，逐帧核对已标定舞台足锁（含分段）或已采用的座面与靠背。原手排根位移保留。</p>
      <label>源演员动作<select disabled={disabled} value={rootSource} onChange={event => setRootSource(event.target.value)}>
        <option value="">选择已有根位移轨</option>
        {rootSources.map(row => <option key={row.id} value={row.id}>{row.actor.name} · {row.action.name}</option>)}
      </select></label>
      <NumericField label="根位移比例" scrubLabel="调整根位移比例" value={String(rootScale)} min={0.1} max={4} step={0.1}
        scope={String(instanceId) + edit.actionId + ':root'} disabled={disabled} onCommit={setRootScale}/>
      <Button disabled={disabled || !rootSource || !ownership || !dispatch} onClick={prepareRoot}>预览只借根位移</Button>
    </fieldset>}
    {preview?.binding === binding && ownership?.current === preview.draft && <>
      {preview.rootBorrow && <details open><summary>已核对 {preview.rootBorrow.samples.length} 帧{preview.rootBorrow.support === 'existing-bilateral-stage-locks-checked-at-native-frames' ? '双脚锁定' : preview.rootBorrow.support === 'existing-seat-contact-checked-at-native-frames' ? '座面与靠背支撑' : '分段落脚支撑'}与根位移（非物理重心）</summary>
        {preview.rootBorrow.samples.map(row => <p key={row.timeMs}>{row.timeMs}ms · 源相对位移 {row.sourceOffset.x.toFixed(2)}, {row.sourceOffset.y.toFixed(2)} · X {row.before.x.toFixed(2)} → {row.after.x.toFixed(2)} · Y {row.before.y.toFixed(2)} → {row.after.y.toFixed(2)}</p>)}
      </details>}
      <Button disabled={disabled} onClick={adopt}>{preview.rootBorrow ? '采纳只借根位移' : '采纳动作源幅度'}</Button>
      <Button variant="secondary" onClick={clear}>取消预览</Button></>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
