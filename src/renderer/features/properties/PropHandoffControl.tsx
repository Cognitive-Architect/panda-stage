import { contactHandBones } from '../../../domain/character-semantic-slots';
import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import type { PropHandoff } from '../../../domain/models/propHandoff';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { resolveLayerParentBindingAtTime } from '../../../domain/layer-parent-space';
import { planPropHandoff } from '../../../domain/services/PropHandoffService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { useTimelineUi } from '../timeline/timelineUiStore';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
  onPreview?: (project: Project, startMs: number, fullProject?: boolean) => void };

export function PropHandoffControl({ snapshot, shot, layer, suspended, onPreview }: Props) {
  const { currentTimeMs } = useTimelineUi();
  const [settings, setSettings] = useState({ hands: ['', ''], marks: ['', ''], release: [7, 10],
    inherit: false, switchLead: false, cut: false, split: false, carry: false, push: { x: 8, y: -3 } });
  const [plan, setPlan] = useState<{ snapshot: EditorProjectSnapshot; start: number; result: ReturnType<typeof planPropHandoff> }>();
  const [error, setError] = useState('');
  const assetId = layer.source.kind === 'asset' ? layer.source.assetId : undefined;
  const marks = layer.contactMarks?.filter(mark => mark.kind === 'grip') ?? [];
  if (!assetId || layer.locked || marks.length < 2 || layer.id === shot.backgroundLayerId) return null;
  const choices = shot.layers.flatMap(actor => {
    if (actor.locked || actor.source.kind !== 'character') return [];
    const definitionId = actor.source.characterId;
    const character = snapshot.project.characters.find(row => row.id === definitionId);
    if (character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, actor)) return [];
    return contactHandBones(resolveEffectiveRig(character, actor)).map(bone =>
      ({ actorId: actor.id, handId: bone.id, key: actor.id + ':' + bone.id, name: actor.name + ' · ' + (bone.name ?? '手') }));
  });
  if (new Set(choices.map(row => row.actorId)).size < 2) return null;
  const live = () => !suspended && shotStore.getCurrentShotId() === shot.id && editorProjectStore.getEditingSnapshot() === snapshot;
  const change = (patch: Partial<typeof settings>) => { setSettings(value => ({ ...value, ...patch })); setPlan(undefined); setError(''); };
  const prepare = () => {
    if (!live()) return;
    setError(''); setPlan(undefined);
    const first = choices.find(row => row.key === settings.hands[0]), second = choices.find(row => row.key === settings.hands[1]);
    if (!first || !second) { setError('请选择两人的手。'); return; }
    const at = frameIndexForTimeMs(currentTimeMs), last = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs));
    const next = snapshot.project.shots[snapshot.project.shots.findIndex(row => row.id === shot.id) + 1];
    const copies = next?.layers.filter(row => row.source.kind === 'asset' && row.source.assetId === assetId && row.id !== next.backgroundLayerId);
    const copy = copies?.length === 1 ? copies[0] : undefined;
    if (settings.cut && (!next || !copy)) { setError('下一镜需有唯一同素材道具。'); return; }
    const cut = settings.cut && next && copy ? { shotId: next.id, propId: copy.id, afterFrame: last,
      ownerId: resolveLayerParentBindingAtTime(copy, 0).parentLayerId ?? null, ...(settings.carry && { carry: true as const }) } : undefined;
    const grip = (hand: typeof first, i: number) => ({ actorId: hand.actorId, handId: hand.handId,
      markId: settings.marks[i] || marks[i]!.id, graspFrame: at + i, releaseFrame: at + settings.release[i]! });
    const sequence = snapshot.project.editorialSequences?.find(row => row.id === snapshot.project.activeEditorialSequenceId);
    const occurrences = sequence?.occurrences.filter(row => row.shotId === shot.id);
    if (settings.split && (!sequence || occurrences?.length !== 1)) { setError('请在作品序列里选择本镜头的唯一出镜。'); return; }
    const editorialCut = settings.split && sequence && occurrences?.[0] ? { sequenceId: sequence.id,
      occurrenceId: occurrences[0].id, frame: at + (settings.switchLead ? 2 : Math.min(...settings.release)) } : undefined;
    const input: PropHandoff = {
      propId: layer.id, first: grip(first, 0), second: grip(second, 1), ...(cut && { cut }), ...(editorialCut && { editorialCut }),
      ...(settings.switchLead && { leadSwitchFrame: at + 2 }),
      flightEndFrame: settings.cut ? last : Math.min(last, at + Math.max(...settings.release) + 4),
      releasePush: settings.push, depthMode: settings.inherit ? 'inherit' : 'preserve',
    };
    try { setPlan({ snapshot, start: frameTimeMs(at), result: planPropHandoff(snapshot.project, shot.id, input) }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '无法准备交接。'); }
  };
  const controlScope = [snapshot.project.id, editorProjectStore.getProjectInstanceId(), shot.id, layer.id].join(':');
  const result = plan?.snapshot === snapshot && plan.start === frameTimeMs(frameIndexForTimeMs(currentTimeMs)) ? plan : undefined;
  return <details className="animation-curve-fields">
    <summary>双人道具争抢与交接</summary>
    <fieldset disabled={suspended}>
      {settings.hands.map((value, index) => <div key={index}>
        <label>{index ? '接手人物' : '起手人物'}<select value={value} onChange={event => {
          const picked = event.currentTarget.value;
          change({ hands: settings.hands.map((item, i) => index === i ? picked : item) });
        }}><option value="">选择手</option>{choices.map(row => <option key={row.key} value={row.key}>{row.name}</option>)}</select></label>
        <label>{index ? '接手握点' : '起手握点'}<select value={settings.marks[index] || marks[index]!.id} onChange={event => {
          const picked = event.currentTarget.value;
          change({ marks: settings.marks.map((item, i) => index === i ? picked : item) });
        }}>{marks.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}</select></label>
        <NumericField label={index ? '接手者松手间隔帧' : '起手者松手间隔帧'}
          scrubLabel={index ? '拖动调节接手者松手间隔帧' : '拖动调节起手者松手间隔帧'} scope={controlScope + ':release:' + index} value={String(settings.release[index])}
          min={2} max={120} step={1} onCommit={value => change({ release: settings.release.map((item, i) => i === index ? Math.round(value) : item) })} />
      </div>)}
      {([['switchLead', '争抢中由接手者主导'], ['inherit', '随主导者改变前后关系'], ['cut', '核对下一镜飞出衔接'], ['split', '在交接处新建独立镜头切点']] as const).map(([key, label]) =>
        <label key={key}><input type="checkbox" checked={settings[key]} onChange={event => change({ [key]: event.currentTarget.checked })} />{label}</label>)}
      {settings.cut && <label><input type="checkbox" checked={settings.carry}
        onChange={event => change({ carry: event.currentTarget.checked })} />在下一镜未编排的同道具写入飞出接续</label>}
      {(['x', 'y'] as const).map(axis => <NumericField key={axis} label={axis === 'x' ? '横向推出' : '纵向推出'}
        scrubLabel={axis === 'x' ? '拖动调节横向推出' : '拖动调节纵向推出'} scope={controlScope + ':push:' + axis} value={String(settings.push[axis])}
        min={-100} max={100} step={1} onCommit={value => change({ push: { ...settings.push, [axis]: value } })} />)}
      <Button variant="secondary" onClick={prepare}>从播放头检查握持与脱手</Button>
      {result && <>
        <output>{result.result.changes.map(row => row.frame + ' 帧 ' + row.name).join(' → ')}
          {result.result.transfer && ' · 下一镜衔接已核对'}
          {result.result.split && ' · 作品序列已排入独立接续镜头'}</output>
        {onPreview && <Button variant="secondary" onClick={() => {
          if (live()) onPreview(result.result.project, result.start, Boolean(result.result.split || result.result.transfer));
        }}>预览</Button>}
        <Button onClick={() => {
          if (!live()) return;
          try { editorProjectStore.updateProject(result.result.project, '采纳双人道具交接'); setPlan(undefined); }
          catch (cause) { setError(cause instanceof Error ? cause.message : '未采纳。'); }
        }}>采纳交接</Button>
      </>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </details>;
}
