import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import type { AppearanceTurnInput } from '../../../domain/models/appearanceTurn';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { APPEARANCE_TURN_FALLBACK, planAppearanceTurn } from '../../../domain/services/AppearanceTurnService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
  onPreview?: (project: Project, startMs: number) => void };
type Row = { id: string; label: string };

function Pick({ label, choices, value, choose }: { label: string; choices: Row[]; value: string; choose: (id: string) => void }) {
  return <label>{label}<select value={value} onChange={event => choose(event.currentTarget.value)}>
    <option value="">请选择</option>{choices.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
  </select></label>;
}

export function AppearanceTurnControl({ snapshot, shot, layer, suspended, onPreview }: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const [values, setValues] = useState({ skin: '', foot: '', ground: '', prop: '', hand: '', target: '', prior: '', duration: 6, front: 0, side: 0 });
  const [prepared, setPrepared] = useState<{ snapshot: EditorProjectSnapshot; result: ReturnType<typeof planAppearanceTurn> }>();
  const [failure, setFailure] = useState('');
  const actorId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find(row => row.id === actorId);
  if (layer.locked || character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, layer)) return null;
  const bones = resolveEffectiveRig(character, layer).bones ?? [];
  const choices = (slots: readonly string[]) => bones.filter(bone => bone.semanticSlot && slots.includes(bone.semanticSlot) &&
    bones.filter(other => other.semanticSlot === bone.semanticSlot).length === 1);
  const foots = choices(['foot.L', 'foot.R']), hands = choices(['hand.L', 'hand.R']), head = choices(['head'])[0];
  if (!foots.length || !hands.length || !head) return null;
  const eligible = shot.layers.filter(row => row.id !== layer.id && row.id !== shot.backgroundLayerId);
  const marks = (kind: 'ground' | 'grip') => eligible.flatMap(row => (row.contactMarks ?? []).filter(mark => mark.kind === kind)
    .map(mark => ({ id: row.id + ':' + mark.id, layerId: row.id, markId: mark.id, label: row.name + ' · ' + mark.name })));
  const ground = marks('ground'), props = marks('grip');
  const skins = (character.skins ?? []).filter(row => row.partImages && !row.whole).map(row => ({ id: row.id, label: row.name }));
  const switches = shot.timelineEvents.flatMap(row => row.type === 'character-skin' && row.layerId === layer.id ? [row] : [])
    .sort((a, b) => a.startMs - b.startMs);
  const previous = switches.flatMap((a, i) => {
    const b = switches[i + 1];
    return a.skinId === values.skin && b ? [{ id: a.id, label: '原 ' + frameIndexForTimeMs(a.startMs) + ' → ' +
      frameIndexForTimeMs(b.startMs) + ' 帧', retime: { switchEventId: a.id, restoreEventId: b.id,
      oldSwitchFrame: frameIndexForTimeMs(a.startMs), oldEndFrame: frameIndexForTimeMs(b.startMs) } }] : [];
  });
  const change = (patch: Partial<typeof values>) => { setValues(value => ({ ...value, ...patch })); setFailure(''); setPrepared(undefined); };
  const stillLive = () => !suspended && shotStore.getCurrentShotId() === shot.id && editorProjectStore.getEditingSnapshot() === snapshot;
  const prepare = () => {
    if (!stillLive()) return;
    setFailure(''); setPrepared(undefined);
    const surface = ground.find(row => row.id === values.ground), prop = props.find(row => row.id === values.prop);
    if (!values.skin) { setFailure(APPEARANCE_TURN_FALLBACK.join('；') + '。'); return; }
    if (!surface || !prop || !values.foot || !values.hand || !values.target) {
      setFailure('请选择支撑脚、地线、持握和视线目标。'); return;
    }
    const at = frameIndexForTimeMs(currentTimeMs);
    const retime = previous.find(row => row.id === values.prior)?.retime;
    const input: AppearanceTurnInput = {
      layerId: layer.id, skinId: values.skin, switchFrame: at,
      endFrame: Math.min(frameIndexForTimeMs(lastValidFrameTime(shot.durationMs)), at + values.duration),
      supports: [{ boneId: values.foot, layerId: surface.layerId, markId: surface.markId }],
      grip: { handBoneId: values.hand, propLayerId: prop.layerId, markId: prop.markId },
      look: { headBoneId: head.id, targetLayerId: values.target, frontAxisDeg: values.front, turnedAxisDeg: values.side },
      ...(retime && { retime }),
    };
    try { setPrepared({ snapshot, result: planAppearanceTurn(snapshot.project, shot.id, input) }); }
    catch (cause) { setFailure(cause instanceof Error ? cause.message : '换向未完成。'); }
  };

  const controlScope = [snapshot.project.id, editorProjectStore.getProjectInstanceId(), shot.id, layer.id].join(':');
  const result = prepared?.snapshot === snapshot ? prepared.result : undefined;
  const labels = (rows: typeof bones) => rows.map(row => ({ id: row.id, label: row.name ?? row.semanticSlot ?? '骨骼' }));
  return <details className="animation-curve-fields">
    <summary>转身换面与接续</summary>
    <fieldset disabled={suspended}>
      <Pick label="转面装配" choices={skins} value={values.skin} choose={skin => change({ skin, prior: '' })} />
      {previous.length > 0 && <Pick label="移动旧换面与恢复点" choices={previous} value={values.prior} choose={prior => change({ prior })} />}
      {values.skin && <>
        <Pick label="支撑脚" choices={labels(foots)} value={values.foot} choose={foot => change({ foot })} />
        <Pick label="同深度地线" choices={ground} value={values.ground} choose={value => change({ ground: value })} />
        <Pick label="持握手" choices={labels(hands)} value={values.hand} choose={hand => change({ hand })} />
        <Pick label="已有挂接的握点" choices={props} value={values.prop} choose={prop => change({ prop })} />
        <Pick label="视线目标" choices={eligible.map(row => ({ id: row.id, label: row.name }))} value={values.target} choose={target => change({ target })} />
        <NumericField label="至恢复点帧数" scrubLabel="拖动调节至恢复点帧数" scope={controlScope + ":AppearanceTurnControl:duration"} value={String(values.duration)} min={1} max={120} step={1}
          onCommit={duration => change({ duration: Math.round(duration) })} />
        <details><summary>校准头部朝向</summary>
          <NumericField label="转前头部局部方向" scrubLabel="拖动调节转前头部局部方向" scope={controlScope + ":AppearanceTurnControl:front"} value={String(values.front)} min={-180} max={180} step={1}
            onCommit={front => change({ front })} />
          <NumericField label="转后头部局部方向" scrubLabel="拖动调节转后头部局部方向" scope={controlScope + ":AppearanceTurnControl:side"} value={String(values.side)} min={-180} max={180} step={1}
            onCommit={side => change({ side })} />
        </details>
      </>}
      <Button variant="secondary" onClick={prepare}>从播放头核对转身</Button>
      {result?.status === 'missing-angle' && <p role="status">{result.guidance.join('；')}。</p>}
      {result?.status === 'planned' && <>
        <output>{result.skinName} · {result.switchFrame} → {result.endFrame} 帧 · 支撑和握点已核对</output>
        {result.gazeStatus === 'needs-review' && <p role="status">视线待核：部分时刻缺少可见头部图像，未验证头向。</p>}
        {onPreview && <Button variant="secondary" onClick={() => {
          if (stillLive()) onPreview(result.project, frameTimeMs(result.switchFrame - 1));
        }}>从换向前一帧预览</Button>}
        <Button onClick={() => {
          if (!stillLive()) return;
          try { editorProjectStore.updateProject(result.project, '采纳转面装配'); setPrepared(undefined); }
          catch (cause) { setFailure(cause instanceof Error ? cause.message : '未保存。'); }
        }}>采纳此段转面</Button>
      </>}
      {failure && <p role="alert">{failure}</p>}
    </fieldset>
  </details>;
}
