import { useContext, useState } from 'react';
import { contactHandBones } from '../../../domain/character-semantic-slots';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import type { Layer, Shot } from '../../../domain/models';
import { PropPickupComparisonSchema, type PropPickupComparison } from '../../../domain/models/propPickupContinuity';
import { adoptPropPickup, planPropPickupComparison, planShorterPropPickup, shortenPropPickup, withdrawPropPickup } from '../../../domain/services/PropPickupContinuityService';
import { resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';

export function EditorialPickupPanel({ snapshot, sequence, disabled }: {
  snapshot: EditorProjectSnapshot; sequence: EditorialSequence; disabled: boolean;
}) {
  const [occurrenceId, setOccurrenceId] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<{ snapshot: EditorProjectSnapshot; input: PropPickupComparison; plan: ReturnType<typeof planPropPickupComparison> }>();
  const [notice, setNotice] = useState('');
  const preview = useContext(GenesisScriptContext);
  const project = snapshot.project;
  const index = sequence.occurrences.findIndex(row => row.id === occurrenceId);
  const occurrence = sequence.occurrences[index], incoming = index >= 0 ? sequence.occurrences[index + 1] : undefined;
  const left = project.shots.find(row => row.id === occurrence?.shotId), right = project.shots.find(row => row.id === incoming?.shotId);
  const selected = occurrence && occurrence.takeId === occurrence?.pickupSelection?.takeId && occurrence?.pickupSelection?.input.outgoingOccurrenceId === occurrence.id ? occurrence.pickupSelection : undefined;
  const sourceRows = project.genesisScriptSources?.flatMap(source => source.adaptationBindings?.flatMap(binding => {
    const outcome = source.adaptation?.links[binding.index]?.actionOutcome;
    return binding.shotId === left?.id && !binding.dialogueId && outcome?.original === 'miss' && outcome.candidate === 'miss'
      ? [{ id: source.id + ':' + outcome.label, sourceId: source.id, label: outcome.label }] : [];
  }) ?? []) ?? [];
  const source = sourceRows.find(row => row.id === fields.source);
  const propList = (shot?: Shot) => shot?.layers.filter(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId) ?? [];
  const options = (rows: readonly { id: string; name: string }[]) => rows.map(row => <option key={row.id} value={row.id}>{row.name}</option>);
  const change = (field: string, value: string) => { setFields(old => ({ ...old, [field]: value })); setDraft(undefined); setNotice(''); };
  const select = (label: string, key: string, rows: readonly { id: string; name: string }[]) => <label>{label}<select value={fields[key] ?? ''} onChange={event => change(key, event.currentTarget.value)}>
    <option value="">请选择</option>{options(rows)}</select></label>;
  const marks = (layer: Layer | undefined, kind: 'ground' | 'grip') => layer?.contactMarks?.filter(row => row.kind === kind) ?? [];
  const hands = (shot: Shot | undefined) => shot?.layers.flatMap(layer => {
    const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
    const actor = project.characters.find(row => row.id === characterId);
    return actor?.mode === 'adaptive-parts' ? contactHandBones(resolveEffectiveRig(actor, layer)).map(hand =>
      ({ id: `${layer.id}:${hand.id}`, name: `${layer.name} · ${hand.name ?? hand.semanticSlot}` })) : [];
  }) ?? [];
  const leftGrip = (fields.leftHand ?? '').split(':')[0];
  const leftActor = left?.layers.find(row => row.id === leftGrip);
  const leftCharacter = project.characters.find(row => leftActor?.source.kind === 'character' && row.id === leftActor.source.characterId);
  const rig = leftCharacter?.mode === 'adaptive-parts' && leftActor ? resolveEffectiveRig(leftCharacter, leftActor) : undefined;
  const grip = (side: 'left' | 'right') => {
    const [actorLayerId, handBoneId] = (fields[side + 'Hand'] ?? '').split(':');
    return { actorLayerId, handBoneId, gripMarkId: fields[side + 'Grip'] };
  };
  const update = (action: () => void) => {
    if (disabled || editorProjectStore.getSnapshot() !== snapshot) { setNotice('工程已变化，请重新核对。'); return; }
    try { setNotice(''); action(); } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
  };
  const ready = draft?.snapshot === snapshot && 'candidate' in draft.plan && draft.plan.candidate && draft.plan.planDigest ? draft : undefined;
  const actPreview = (model: EditorProjectSnapshot['project'], startTimeMs: number, shotId: string) => {
    if (!preview?.preview(model, shotId, 'project', { width: model.width, height: model.height, fit: 'contain', startTimeMs, readOnlySource: project })) throw Error('无法打开原速预览。');
  };
  return <details><summary>漏接后的拾取 · 相邻镜头</summary>
    <fieldset disabled={disabled}>
      <label>前镜头出场<select value={occurrenceId} onChange={event => { setOccurrenceId(event.currentTarget.value); setDraft(undefined); setFields({}); }}>
        <option value="">请选择</option>{sequence.occurrences.slice(0, -1).map((row, i) => <option key={row.id} value={row.id}>第 {i + 1} 次 · {project.shots.find(shot => shot.id === row.shotId)?.name}</option>)}</select></label>
      {left && right && occurrence && incoming && <>
        <p>接到：{right.name}。保持原文漏接、落地和已认可切点；仅用已有真手姿势与明确装配。</p>
        {selected ? <>
          <p>已采纳 · F{selected.input.pickupFrame} 开始持有。{selected.input.followThrough && ` 转身 F${selected.input.followThrough.switchFrame}–${selected.input.followThrough.endFrame}。`}</p>
          <label>较晚的真实拾取帧<input type="number" min={selected.input.pickupFrame + 1} value={fields.pickup ?? ''} onChange={event => change('pickup', event.currentTarget.value)} /></label>
          <Button variant="secondary" onClick={() => update(() => {
            const plan = planShorterPropPickup(project, sequence.id, occurrence.id, selected.takeId, Number(fields.pickup));
            setDraft({ snapshot, input: plan.input, plan }); setNotice(plan.receipt.status === 'pickup-comparison' ? '已准备缩短比较。' : 'reason' in plan.receipt ? plan.receipt.reason : '没有可采用的缩短。');
          })}>检查缩短</Button>
          <Button variant="secondary" onClick={() => update(() => {
            editorProjectStore.editProject(() => withdrawPropPickup(project, sequence.id, occurrence.id, selected.takeId), '撤回本次出镜的拾取'); setDraft(undefined);
          })}>撤回本次拾取（保留方案）</Button>
        </> : <>
          {select('保留原文漏接', 'source', sourceRows.map(row => ({ id: row.id, name: row.label })))}
          {select('前镜道具', 'leftProp', propList(left))}{select('后镜道具', 'rightProp', propList(right))}
          {select('落地参考图层', 'ground', left.layers)}{select('落地线', 'groundMark', marks(left.layers.find(row => row.id === fields.ground), 'ground'))}
          {select('前镜手骨', 'leftHand', hands(left))}{select('前镜握点', 'leftGrip', marks(left.layers.find(row => row.id === fields.leftProp), 'grip'))}
          {select('后镜手骨', 'rightHand', hands(right))}{select('后镜握点', 'rightGrip', marks(right.layers.find(row => row.id === fields.rightProp), 'grip'))}
          <label>落地帧<input type="number" min={2} value={fields.landing ?? ''} onChange={event => change('landing', event.currentTarget.value)} /></label>
          <label>拾取帧<input type="number" min={3} value={fields.pickup ?? ''} onChange={event => change('pickup', event.currentTarget.value)} /></label>
          {rig && leftCharacter?.mode === 'adaptive-parts' && <details><summary>可选：拾取后转身与目光</summary>
            {select('侧面装配', 'turnSkin', (leftCharacter.skins ?? []).filter(row => row.partImages && Object.keys(row.partImages).length))}
            {fields.turnSkin && <>
              {select('支撑脚', 'turnFoot', (rig.bones ?? []).filter(row => row.semanticSlot === 'foot.L' || row.semanticSlot === 'foot.R').map(row => ({ id: row.id, name: row.name ?? row.semanticSlot! })))}
              {select('头部骨骼', 'turnHead', (rig.bones ?? []).filter(row => row.semanticSlot === 'head').map(row => ({ id: row.id, name: row.name ?? '头部' })))}
              {select('目光目标', 'turnLook', left.layers.filter(row => row.id !== leftActor?.id && row.id !== left.backgroundLayerId))}
              {select('指定表情（可选）', 'turnEmotion', leftCharacter.expressions ?? [])}
              <label>转身帧<input type="number" value={fields.turnStart ?? ''} onChange={event => change('turnStart', event.currentTarget.value)} /></label>
              <label>恢复帧<input type="number" value={fields.turnEnd ?? ''} onChange={event => change('turnEnd', event.currentTarget.value)} /></label>
              <label>原头向角度<input type="number" value={fields.frontAxis ?? ''} onChange={event => change('frontAxis', event.currentTarget.value)} /></label>
              <label>侧面头向角度<input type="number" value={fields.turnAxis ?? ''} onChange={event => change('turnAxis', event.currentTarget.value)} /></label>
            </>}
          </details>}
          <Button variant="secondary" onClick={() => update(() => {
            const input = PropPickupComparisonSchema.parse({ sequenceId: sequence.id, outgoingOccurrenceId: occurrence.id, incomingOccurrenceId: incoming.id,
              sourceId: source?.sourceId, outcomeLabel: source?.label, outgoingPropId: fields.leftProp, incomingPropId: fields.rightProp,
              landingFrame: Number(fields.landing), pickupFrame: Number(fields.pickup), ground: { layerId: fields.ground, markId: fields.groundMark }, incomingHand: grip('right'), outgoingHand: grip('left'),
              ...(rig && fields.turnSkin ? { followThrough: { skinId: fields.turnSkin, switchFrame: Number(fields.turnStart), endFrame: Number(fields.turnEnd),
                supports: [{ boneId: fields.turnFoot, layerId: fields.ground, markId: fields.groundMark }],
                look: { headBoneId: fields.turnHead, targetLayerId: fields.turnLook, frontAxisDeg: fields.frontAxis?.trim() ? Number(fields.frontAxis) : NaN,
                  turnedAxisDeg: fields.turnAxis?.trim() ? Number(fields.turnAxis) : NaN },
                ...(fields.turnEmotion ? { expressionId: fields.turnEmotion } : {}) } } : {}) });
            const plan = planPropPickupComparison(project, input); setDraft({ snapshot, input, plan });
            setNotice(plan.receipt.status === 'pickup-comparison' ? '已准备原生拾取比较。' : 'reason' in plan.receipt ? plan.receipt.reason : '已有拾取，不重复补拍。');
          })}>检查拾取候选</Button>
        </>}
        {ready && 'candidate' in ready.plan && ready.plan.candidate && <>
          <Button variant="secondary" onClick={() => update(() => actPreview(ready.plan.original!, ready.plan.startTimeMs!, left.id))}>原速看原版</Button>
          <Button variant="secondary" onClick={() => update(() => actPreview(ready.plan.candidate!, ready.plan.startTimeMs!, left.id))}>原速看候选</Button>
          <Button onClick={() => update(() => {
            const digest = ready.plan.planDigest!;
            const result = selected ? shortenPropPickup(project, sequence.id, occurrence.id, selected.takeId, ready.input.pickupFrame, digest)
              : adoptPropPickup(project, ready.input, digest);
            editorProjectStore.editProject(() => result.project, selected ? '缩短本次出镜的拾取' : '采纳本次出镜的拾取'); setDraft(undefined);
          })}>{selected ? '采纳缩短' : '采纳此次拾取'}</Button>
          <Button variant="secondary" onClick={() => { setDraft(undefined); setNotice('未修改工程。'); }}>取消候选</Button>
        </>}
      </>}
      {notice && <p role="status">{notice}</p>}
    </fieldset>
  </details>;
}
