import { useContext, useEffect, useRef, useState } from 'react';
import { animationTargetIdentity } from '../../../domain';
import { characterActionSourceFrameShotTime, isCharacterActionSourceFrameEditable } from '../../../domain/character-action-source-time';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { PrivateCharacterSourceAmplitudeSchema } from '../../../domain/models/characterAmplitude';
import { refineCharacterActionInstanceSourceAmplitude, type ResolvedCharacterActionInstanceEdit } from '../../../domain/services/CharacterActionCopyService';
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
  const [preview, setPreview] = useState<{ draft: AnimationCurveDraft; binding: string }>();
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
  const entries = rows.flatMap(row => {
    const range = chosen[row.id];
    return range ? [{ target: row.target, property: row.property, factor,
      expectedKeys: row.keys.filter(key => key.timeMs >= range.start && key.timeMs <= range.end) }] : [];
  });
  const binding = JSON.stringify([snapshot.revision, instanceId, edit.event.id, edit.actionId, entries]);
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
  function adopt() {
    try {
      if (!preview || preview.binding !== binding || disabled || ownership?.current !== preview.draft || !isCurrentMotionLane(snapshot, instanceId, shotId, edit.layerId))
        throw Error('请先核对当前动作源预览。');
      editMotionKeys(snapshot, instanceId, '精修独立动作源幅度', () => preview.draft.project);
      clear(); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  if (!rows.length) return null;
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
    {preview?.binding === binding && ownership?.current === preview.draft && <><Button disabled={disabled} onClick={adopt}>采纳动作源幅度</Button>
      <Button variant="secondary" onClick={clear}>取消预览</Button></>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
