import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import type { PropReboundInput } from '../../../domain/models/propRebound';
import { editorialView } from '../../../domain/selectors/editorialClock';
import { planPropRebound } from '../../../domain/services/PropReboundService';
import { contactHandBones } from '../../../domain/character-semantic-slots';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';

const reactions = {
  rebound: '弹一次', graze: '擦过', block: '阻挡后再放行', impact: '撞击后直落', 'pass-through': '穿过',
} satisfies Record<PropReboundInput['reaction'], string>;

function NumberControl({ label, value, max, step = 1, change }: {
  label: string; value: number; max: number; step?: number; change: (next: number) => void;
}) {
  return <NumericField label={label} scrubLabel={'拖动调节' + label} scope={label} value={String(value)} step={step} min={0} max={max}
    onCommit={value => change(step === 1 ? Math.round(value) : value)} />;
}

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean; onPreview?: (project: Project, startMs: number, fullProject?: boolean) => void };
type Preview = ReturnType<typeof planPropRebound>;

export function PropReboundControl({ snapshot, shot, layer, suspended, onPreview }: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const maxFrame = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs));
  const playhead = Math.min(maxFrame, frameIndexForTimeMs(currentTimeMs));
  const [options, setOptions] = useState({
    startFrame: playhead, landingFrame: Math.min(maxFrame, playhead + 24), releaseDelayFrames: 0, holdFrames: 0,
    reactionDelayFrames: 0, lockedContactFrame: undefined as number | undefined, keepHold: false,
    reaction: 'rebound' as PropReboundInput['reaction'], weight: 0.5, elasticity: 0.5, friction: 0.25, replaceInside: false,
  });
  const [tableKey, setTable] = useState('');
  const [plateKey, setPlate] = useState('');
  const [miss, setMiss] = useState({
    enabled: false, hand: '', mark: '', giver: '', frame: Math.min(maxFrame, playhead + 12), distance: 8, approach: 64, lift: undefined as number | undefined, ease: false, cut: false,
  });
  const [prepared, setPrepared] = useState<{ snapshot: EditorProjectSnapshot; plan: Preview }>();
  const [error, setError] = useState('');
  if (layer.id === shot.backgroundLayerId || layer.maskTargets || maxFrame < 1 ||
    (layer.source.kind !== 'asset' && layer.source.kind !== 'animation')) return null;

  const choices = shot.layers.filter(row => row.id !== layer.id).flatMap(row => (row.contactMarks ?? []).map(mark => ({
    key: row.id + ':' + mark.id, layerId: row.id, markId: mark.id, title: row.name + ' · ' + mark.name, line: !!mark.end,
  })));
  if (!choices.length) return null;
  const marks = layer.contactMarks?.filter(mark => mark.kind === 'grip') ?? [];
  const handChoices = miss.enabled ? shot.layers.flatMap(actor => {
    const id = actor.source.kind === 'character' && actor.source.characterId;
    const character = snapshot.project.characters.find(row => row.id === id);
    if (actor.locked || character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, actor)) return [];
    return contactHandBones(resolveEffectiveRig(character, actor)).map(bone => ({
      actorId: actor.id, boneId: bone.id, key: actor.id + ':' + bone.id, title: actor.name + ' · ' + (bone.name ?? '手'),
    }));
  }) : [];
  const hand = handChoices.find(row => row.key === miss.hand);
  const mark = marks.find(row => row.id === miss.mark);
  const table = choices.find(item => item.key === tableKey && item.line);
  const plate = choices.find(item => item.key === plateKey);
  const current = () => editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id &&
    selectionStore.getSelectedLayerId() === layer.id;
  const disabled = suspended || layer.locked || !current();
  const plan = prepared?.snapshot === snapshot ? prepared.plan : undefined;
  const reset = () => { setPrepared(undefined); setError(''); };
  const change = (patch: Partial<typeof options>) => { setOptions(old => ({ ...old, ...patch })); reset(); };
  const changeMiss = (patch: Partial<typeof miss>) => { setMiss(value => ({ ...value, ...patch })); reset(); };
  const losslessRef = (row: typeof choices[number]) => ({ layerId: row.layerId, markId: row.markId });
  const inspect = () => {
    if (disabled || !current() || !plate || miss.enabled && (!hand || !mark)) return;
    const sequence = snapshot.project.editorialSequences?.find(row => row.id === snapshot.project.activeEditorialSequenceId);
    const occurrences = sequence?.occurrences.filter(row => row.shotId === shot.id);
    if (miss.enabled && miss.cut && (!sequence || occurrences?.length !== 1)) {
      setError('请在作品序列中选择本镜头的唯一出镜。'); return;
    }
    try {
      setError('');
      setPrepared({ snapshot, plan: planPropRebound(snapshot.project, { shotId: shot.id, layerId: layer.id, ...options,
        ...(!table || options.reaction === 'pass-through' ? { lockedContactFrame: undefined } : {}),
        ...(table && { table: losslessRef(table) }), plate: losslessRef(plate),
        ...(miss.enabled && hand && mark && { intentionalMiss: { receiverLayerId: hand.actorId, handId: hand.boneId,
          gripMarkId: mark.id, passFrame: miss.frame, clearancePx: miss.distance, maxApproachPx: miss.approach,
          releaseFromActorId: miss.giver || undefined, liftPx: miss.lift, speedMode: miss.ease ? 'ease-in-out' : 'constant',
          ...(miss.cut && sequence && occurrences?.[0] && { editorialCut: { sequenceId: sequence.id, occurrenceId: occurrences[0].id, frame: miss.frame } }) } }) }) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '不能排出所选区段。');
    }
  };
  const apply = () => {
    if (suspended || layer.locked || plan?.status !== 'planned' ||
      !current()) return;
    try {
      editorProjectStore.updateProject(plan.project, '编排道具单次接触');
      reset();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '不能保存所选区段。');
    }
  };
  return <details>
    <summary>道具飞行与回弹</summary>
    <fieldset disabled={disabled} className="animation-curve-fields">
      {!!marks.length && <label><input type="checkbox" checked={miss.enabled} onChange={event => changeMiss({ enabled: event.target.checked })} />安排故意接空</label>}
      {miss.enabled && <>
        <p>只核对手骨与握点擦过，不添加接手锁，也不推断整件道具不会穿过画面。</p>
        <label>脱手来源 <select value={miss.giver} onChange={event => changeMiss({ giver: event.target.value })}>
          <option value="">脱手帧原本无人持有</option>{shot.layers.filter(row => row.source.kind === 'character').map(row =>
            <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <label>漏接的手 <select value={miss.hand} onChange={event => changeMiss({ hand: event.target.value })}>
          <option value="">选择真实手骨</option>{handChoices.map(row => <option key={row.key} value={row.key}>{row.title}</option>)}</select></label>
        <label>要擦过手的握点 <select value={miss.mark} onChange={event => changeMiss({ mark: event.target.value })}>
          <option value="">选择握点</option>{marks.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <NumberControl label="漏接帧" value={miss.frame} max={maxFrame} change={frame => changeMiss({ frame })} />
        <NumericField label="握点离手最小间距" scrubLabel="拖动调节握点离手最小间距" scope="prop-miss-clearance"
          value={String(miss.distance)} min={1} max={256} step={1} onCommit={distance => changeMiss({ distance })} />
        <NumericField label="握点接近上限" scrubLabel="拖动调节握点接近上限" scope="prop-miss-approach"
          value={String(miss.approach)} min={1} max={256} step={1} onCommit={approach => changeMiss({ approach })} />
        <label><input type="checkbox" checked={miss.lift !== undefined}
          onChange={event => changeMiss({ lift: event.target.checked ? 60 : undefined })} />手动设置飞行抬高量</label>
        {miss.lift !== undefined && <NumberControl label="飞行抬高量" value={miss.lift} max={8192} change={lift => changeMiss({ lift })} />}
        <label><input type="checkbox" checked={miss.ease} onChange={event => changeMiss({ ease: event.target.checked })} />飞行缓入缓出</label>
        <label><input type="checkbox" checked={miss.cut} onChange={event => changeMiss({ cut: event.target.checked })} />在擦过手的拍建独立切镜</label>
      </>}
      <label>桌面接触线<select value={tableKey} onChange={event => { setTable(event.target.value); reset(); }}>
        <option value="">无，不参与碰撞</option>
        {choices.filter(item => item.line).map(item => <option key={item.key} value={item.key}>{item.title}</option>)}
      </select></label>
      <label>锁定落点<select value={plateKey} onChange={event => { setPlate(event.target.value); reset(); }}>
        <option value="">选择场景标记</option>
        {choices.map(item => <option key={item.key} value={item.key}>{item.title}</option>)}
      </select></label>
      <label>接触反应<select value={options.reaction} onChange={event => change({ reaction: event.target.value as PropReboundInput['reaction'] })}>
        {Object.entries(reactions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <NumberControl label="起点帧" value={options.startFrame} max={maxFrame} change={startFrame => change({ startFrame })} />
      <Button variant="secondary" onClick={() => change({ startFrame: playhead })}>用当前帧为起点</Button>
      <NumberControl label="锁定落盘帧" value={options.landingFrame} max={maxFrame} change={landingFrame => change({ landingFrame })} />
      <NumberControl label="晚松手帧数" value={options.releaseDelayFrames} max={288} change={releaseDelayFrames => change({ releaseDelayFrames })} />
      <details>
        <summary>调重量、弹性和定格</summary>
        <NumberControl label="重量" value={options.weight} max={1} step={0.05} change={weight => change({ weight })} />
        <NumberControl label="弹性" value={options.elasticity} max={1} step={0.05} change={elasticity => change({ elasticity })} />
        <NumberControl label="摩擦" value={options.friction} max={1} step={0.05} change={friction => change({ friction })} />
        <NumberControl label="接触后延迟帧数" value={options.reactionDelayFrames} max={48} change={reactionDelayFrames => change({ reactionDelayFrames })} />
        <NumberControl label="定格帧数" value={options.holdFrames} max={48} change={holdFrames => change({ holdFrames })} />
        <label><input type="checkbox" checked={options.keepHold} onChange={event => change({ keepHold: event.target.checked })} />保留定格拍</label>
        {table && options.reaction !== 'pass-through' && <>
          <label><input type="checkbox" checked={options.lockedContactFrame !== undefined} onChange={event =>
            change({ lockedContactFrame: event.target.checked ? Math.floor((options.startFrame + options.landingFrame) / 2) : undefined })} />锁定接触拍</label>
          {options.lockedContactFrame !== undefined &&
            <NumberControl label="接触帧" value={options.lockedContactFrame} max={maxFrame} change={lockedContactFrame => change({ lockedContactFrame })} />}
        </>}
      </details>
      <label><input type="checkbox" checked={options.replaceInside} onChange={event => change({ replaceInside: event.target.checked })} />
        替换区间内已有位移键</label>
      <Button variant="secondary" disabled={!plate || miss.enabled && (!hand || !mark)} onClick={inspect}>检查落点和时序</Button>
      {plan?.status === 'planned' && <>
        <span role="status">第 {plan.releaseFrame} 帧脱手{plan.contactFrame !== null ? ' · 第 ' + plan.contactFrame + ' 帧接触' : ''}
          {' · 第 ' + plan.landingFrame + ' 帧落盘'}{plan.ignored ? ' · 桌面异深度，未碰撞' : ''}</span>
        {plan.missEvidence && <p>第 {plan.missEvidence.passFrame} 帧擦过所选手，落地无人持有。
          握点与手骨的三帧最近距离：{plan.missEvidence.nearestPx.toFixed(1)} px。</p>}
        {onPreview && plan.missEvidence && <Button variant="secondary" onClick={() => {
          if (current())
            onPreview(plan.split ? editorialView(plan.project, plan.split.sequenceId) : plan.project,
              plan.split?.startSequenceTime ?? frameTimeMs(options.startFrame), !!plan.split);
        }}>预览漏接草稿</Button>}
        <Button onClick={apply}>写入可编辑位移键</Button>
      </>}
      {plan?.status === 'constraint' && <>
        <span role="status">少 {plan.missingFrames} 帧。锁定落点和落盘帧未动。
          {plan.relaxation ? '' : '去掉可变延迟后仍不足，请改反应或提前起点。'}</span>
        {plan.relaxation && <Button variant="secondary" onClick={() => plan.relaxation && change(plan.relaxation)}>
          采用建议：晚松手 {plan.relaxation.releaseDelayFrames} 帧、接触后延迟 {plan.relaxation.reactionDelayFrames} 帧、定格 {plan.relaxation.holdFrames} 帧
        </Button>}
      </>}
    </fieldset>
    {error && <span role="alert">{error}</span>}
  </details>;
}
