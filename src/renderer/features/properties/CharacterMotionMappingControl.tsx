import type { MotionMappingPlacementScope } from '../../../domain/services/CharacterMotionMappingService';
import { useContext, useLayoutEffect, useRef, useState } from 'react';
import {
  MOTION_PROPERTY_LABELS, characterFaceAndMouthPartIds, planMappedCharacterMotion, resolveTimelineFrameTime,
  describeCharacterMotionSourceWindow, characterActionSourceFrameIndexForTimeMs, frameTimeMs,
  type CharacterActionEvent,
  type CharacterActionInstanceAddress,
  suggestCharacterBoneMotionMapping, suggestCharacterMotionMapping, type AdaptivePartsCharacter, type CharacterBoneMotionMappingRule, type CharacterMotionMappingRule, type Layer,
  type LayeredCharacterAction, type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { characterBoneDisplayName } from '../characters/characterView';
import { Button } from '../../ui/Button';
import { AnimationCurveDraftDispatch } from '../timeline/AnimationCurveDraft';
import { timelineUiStore, useTimelineCurrentTime } from '../timeline/timelineUiStore';

interface CharacterMotionMappingControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  taskActive?: boolean;
  embedded?: boolean;
}

type Source = { character: AdaptivePartsCharacter; action: LayeredCharacterAction;
  occurrence?: CharacterActionInstanceAddress; occurrenceLabel?: string; event?: CharacterActionEvent };
const sourceKey = ({ character, action, occurrence }: Source) =>
  `${character.id}:${action.id}${occurrence ? `:${occurrence.shotId}:${occurrence.eventId}` : ''}`;

// Explicit occurrence intent belongs to the destination instance, not to
// the selected borrowed action or a transient inspector mount. Keep only
// the current open project's choices, and remove them on explicit source
// selection. These are UI choices, never serialized or written to History.
let occurrenceScopeSession: number | null = null;
const occurrenceScopes = new Map<string, string>();

export function CharacterMotionMappingControl(props: CharacterMotionMappingControlProps): React.JSX.Element | null {
  const targetId = props.layer.source.kind === 'character' ? props.layer.source.characterId : undefined;
  const target = props.snapshot.project.characters.find(({ id }) => id === targetId);
  const instance = editorProjectStore.getProjectInstanceId();
  if (target?.mode !== 'adaptive-parts') return null;
  const targetKey = JSON.stringify([props.shot.id, props.layer.id, target.id]);
  return <TargetMappingControl key={JSON.stringify([instance, targetKey])} {...props} target={target}
    instance={instance} targetKey={targetKey} />;
}

function TargetMappingControl(props: CharacterMotionMappingControlProps & {
  target: AdaptivePartsCharacter;
  instance: number | null;
  targetKey: string;
}): React.JSX.Element | null {
  const { embedded = false, taskActive = true, target, instance, targetKey } = props;
  const targetId = target.id;
  const [sourceId, setSourceId] = useState('');
  const [open, setOpen] = useState(false);
  const [scopeChoice, setScopeChoice] = useState(() =>
    occurrenceScopeSession === instance ? occurrenceScopes.get(targetKey) ?? '' : '');
  function chooseScope(choice: string): void {
    if (instance !== editorProjectStore.getProjectInstanceId()) return;
    if (occurrenceScopeSession !== instance) {
      occurrenceScopes.clear();
      occurrenceScopeSession = instance;
    }
    if (choice && choice !== 'source-shot') occurrenceScopes.set(targetKey, choice);
    else occurrenceScopes.delete(targetKey);
    setScopeChoice(choice);
  }
  const sources: Source[] = props.snapshot.project.characters.flatMap((character) => {
    if (character.mode !== 'adaptive-parts') return [];
    return (character.actions ?? []).flatMap((action): Source[] => {
      if (!('kind' in action)) return [];
      if (!action.instanceScope) return [{ character, action }];
      return props.snapshot.project.shots.flatMap(shot => shot.timelineEvents.flatMap(event => {
        if (event.type !== 'character-action' || event.actionId !== action.id ||
          event.layerId !== action.instanceScope?.layerId) return [];
        const sourceLayer = shot.layers.find(layer => layer.id === event.layerId);
        return sourceLayer?.source.kind === 'character' && sourceLayer.source.characterId === character.id
          ? [{ character, action, event, occurrence: { shotId: shot.id, layerId: sourceLayer.id, eventId: event.id },
            occurrenceLabel: `${shot.name} · ${sourceLayer.name} @ ${characterActionSourceFrameIndexForTimeMs(event.startMs)}F` }]
          : [];
      }));
    });
  });
  sources.sort((a, b) => Number(b.character.id === targetId) - Number(a.character.id === targetId));
  const source = sources.find(entry => sourceKey(entry) === sourceId);
  if (!sources.length) return null;
  const formActive = taskActive && (embedded || open);
  const body = <>
    <label>源角色动作<select value={source ? sourceKey(source) : ''} disabled={props.layer.locked}
      onChange={event => setSourceId(event.target.value)}>
      <option value="">选择动作</option>
      {sources.map(entry => <option key={sourceKey(entry)} value={sourceKey(entry)}>{entry.character.name} · {entry.action.name}{entry.occurrenceLabel ? `（${entry.occurrenceLabel}）` : ''}</option>)}
    </select></label>
    {source ? <MappingForm key={sourceKey(source)} {...props} taskActive={formActive} source={source} target={target} scopeChoice={scopeChoice} onScopeChoice={chooseScope} /> : null}
  </>;
  if (embedded) {
    return <div className="animation-key-selection" data-testid="character-motion-mapping">{body}</div>;
  }
  return <details className="animation-key-selection" data-testid="character-motion-mapping"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>借用动作</summary>
    {body}
  </details>;
}

function MappingForm({ snapshot, shot, layer, source, target, scopeChoice, onScopeChoice, taskActive = true }: CharacterMotionMappingControlProps & {
  source: Source;
  target: AdaptivePartsCharacter;
  scopeChoice: string;
  onScopeChoice(choice: string): void;
}): React.JSX.Element {
  const dispatch = useContext(AnimationCurveDraftDispatch);
  const currentTimeMs = useTimelineCurrentTime();
  const instance = editorProjectStore.getProjectInstanceId();
  const timeMs = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const saved = target.motionMappings?.find(entry => entry.sourceCharacterId === source.character.id && entry.sourceActionId === source.action.id);
  const [rules, setRules] = useState(() => structuredClone(saved?.rules ?? suggestCharacterMotionMapping(source.character, source.action, target)));
  const [boneRules, setBoneRules] = useState(() => structuredClone(saved?.boneRules ??
    suggestCharacterBoneMotionMapping(source.character, source.action, target)));
  const takeSet=snapshot.project.shotTakes?.find(row=>row.shotId===shot.id);
  const occurrenceChoices=(snapshot.project.editorialSequences??[]).flatMap(sequence=>sequence.occurrences.flatMap((occurrence,index)=>
    occurrence.shotId===shot.id?[{sequence,occurrence,index,key:`${sequence.id}:${occurrence.id}`}]:[]));
  const following=occurrenceChoices.filter(({occurrence})=>!occurrence.takeId || occurrence.takeId===takeSet?.activeId).length;
  const needsExplicitScope=occurrenceChoices.length>1 || occurrenceChoices.length!==following;
  const pickedScope=occurrenceChoices.find(row=>row.key===scopeChoice);
  // A previously explicit occurrence choice remains a choice even after
  // its sequence is deleted. Only a fresh, unselected form may default to
  // the source Shot; never turn stale intent into a different write target.
  const staleScope=Boolean(scopeChoice && scopeChoice!=='source-shot' && !pickedScope);
  const placementScope:MotionMappingPlacementScope|undefined=scopeChoice==='source-shot' || !scopeChoice && !needsExplicitScope
    ? {kind:'source-shot'} : pickedScope?{kind:'occurrence',sequenceId:pickedScope.sequence.id,occurrenceId:pickedScope.occurrence.id}:undefined;
  const [sourceFrames, setSourceFrames] = useState<{ first: number; last: number }>();
  const sourceWindow = describeCharacterMotionSourceWindow(source.action, source.event);
  const firstSourceFrame = characterActionSourceFrameIndexForTimeMs(sourceWindow.range.startMs);
  const lastSourceFrame = characterActionSourceFrameIndexForTimeMs(sourceWindow.range.endMs);
  const [pivotReviewed, setPivotReviewed] = useState(false);
  const [overlapPolicy, setOverlapPolicy] = useState<'prefer-existing' | 'prefer-new' | 'mix'>('prefer-existing');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<{
    plan: ReturnType<typeof planMappedCharacterMotion>;
    revision: number;
    timeMs: number;
    instance: number | null;
    shotId: string;
    layerId: string;
  }>();
  const activeDraft = useRef(false);
  const preview = taskActive && !staleScope && activeDraft.current &&
    pending?.revision === snapshot.revision &&
    pending.timeMs === timeMs &&
    pending.instance === instance &&
    pending.shotId === shot.id &&
    pending.layerId === layer.id
    ? pending : undefined;
  const protectedIds = characterFaceAndMouthPartIds(target);
  const parts = target.parts.filter(({ partId, visible }) => visible && !protectedIds.has(partId));

  useLayoutEffect(() => {
    setPending(undefined);
    setPivotReviewed(false);
    setNotice('');
    return () => {
      if (activeDraft.current) {
        activeDraft.current = false;
        dispatch?.(null);
      }
    };
  }, [dispatch, instance, layer.id, shot.id, snapshot.revision, timeMs, taskActive, staleScope]);

  function cancel(): void {
    if (activeDraft.current) dispatch?.(null);
    activeDraft.current = false;
    setPending(undefined);
    setPivotReviewed(false);
    setNotice('');
  }

  function editRule(rule: CharacterMotionMappingRule): void {
    cancel();
    setError('');
    setRules(values => values.map(entry => entry.sourcePartId === rule.sourcePartId ? rule : entry));
  }

  function editBoneRule(rule: CharacterBoneMotionMappingRule): void {
    cancel();
    setError('');
    setBoneRules(values => values.map(entry => entry.sourceBoneId === rule.sourceBoneId ? rule : entry));
  }

  function boneLabel(id: string): string {
    const index = source.character.bones?.findIndex(bone => bone.id === id) ?? -1;
    return index < 0 ? '已缺失的骨骼' : characterBoneDisplayName(source.character.bones![index]!, index);
  }

  function partLabel(id: string): string {
    return source.character.parts.find(({ partId }) => partId === id)?.displayName ?? id;
  }

  function beginPreview(): void {
    if (!taskActive || !dispatch || !placementScope) return;
    cancel();
    try {
      const mapped = planMappedCharacterMotion(snapshot.project, shot.id, layer.id, timeMs, {
        sourceCharacterId: source.character.id, sourceActionId: source.action.id, rules, boneRules,
        sourceOccurrence: source.occurrence, placementScope, overlapPolicy,
        ...(sourceFrames ? { sourceRange: { startMs: frameTimeMs(sourceFrames.first), endMs: frameTimeMs(sourceFrames.last) } } : {}),
      });
      activeDraft.current = true;
      const previewTime = Math.floor((mapped.startMs + mapped.endMs) / 2);
      dispatch({ project: mapped.previewProject, projectInstanceId: instance, revision: snapshot.revision,
        shotId: shot.id, layerId: layer.id, timeMs: previewTime });
      setPending({ plan: mapped, revision: snapshot.revision, timeMs, instance, shotId: shot.id, layerId: layer.id });
      const missing = [...mapped.missingSourcePartIds.map(partLabel), ...mapped.missingSourceBoneIds.map(boneLabel)];
      setNotice([missing.length ? `未迁移：${missing.join('、')}` : '', ...mapped.boneMappingWarnings].filter(Boolean).join(' '));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法预览动作映射。');
    }
  }

  function apply(): void {
    if (
      !taskActive ||
      !activeDraft.current ||
      !preview ||
      (preview.plan.sourcePivotRecalibrations.length > 0 && !pivotReviewed) ||
      editorProjectStore.getSnapshot() !== snapshot ||
      editorProjectStore.getProjectInstanceId() !== instance ||
      shotStore.getCurrentShotId() !== shot.id ||
      selectionStore.getSelectedLayerId() !== layer.id ||
      resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) !== timeMs
    ) return;
    editorProjectStore.updateProject(preview.plan.project, '借用角色动作');
    cancel();
  }

  function editSourceFrames(frames?: { first: number; last: number }): void {
    cancel();
    setError('');
    setSourceFrames(frames);
  }
  const rangeValid = !sourceFrames || (Number.isInteger(sourceFrames.first) && Number.isInteger(sourceFrames.last) &&
    sourceFrames.first >= firstSourceFrame && sourceFrames.first < sourceFrames.last && sourceFrames.last <= lastSourceFrame);
  return <div>
    {(occurrenceChoices.length>0 || staleScope)?<label>试装范围<select aria-label="试装范围" value={staleScope?'':scopeChoice || (needsExplicitScope?'':'source-shot')} disabled={layer.locked}
      onChange={event=>{if(staleScope&&!event.target.value)return;cancel();setError('');onScopeChoice(event.target.value);}}>
      {(needsExplicitScope||staleScope)&&<option value="" disabled>明确选择源镜头或一次出场</option>}
      <option value="source-shot">修改源镜头（{following} 次跟随当前演法的出场）</option>
      {occurrenceChoices.map(({sequence,occurrence,index,key})=><option key={key} value={key}>
        仅 {sequence.name} · 第 {index+1} 次出场 · {characterActionSourceFrameIndexForTimeMs(occurrence.sourceInMs)}–{characterActionSourceFrameIndexForTimeMs(occurrence.sourceOutMs)}F
        {occurrence.takeId?` · ${takeSet?.takes.find(row=>row.id===occurrence.takeId)?.name??'演法失效'}`:''}
      </option>)}
    </select></label>:<p>试装范围：当前源镜头。</p>}
    {staleScope&&<p role="status">所选出场已失效，请重新选择试装范围。原镜头未改动。</p>}
    {placementScope?.kind==='occurrence'&&<p>以源镜时间试装一次独立演法；采纳不会改源镜头或其他出场。</p>}
    {sourceWindow.blockedReason ? <p role="status">{sourceWindow.blockedReason}</p> : lastSourceFrame > firstSourceFrame ? <details className="animation-key-selection">
      <summary>选择源动作范围{source.occurrence ? `（当前出场 F${firstSourceFrame}–F${lastSourceFrame}）` : ''}</summary>
      <label><input type="checkbox" disabled={layer.locked} checked={Boolean(sourceFrames)}
        onChange={event => editSourceFrames(event.target.checked ? { first: firstSourceFrame, last: lastSourceFrame } : undefined)} />仅借用指定帧段</label>
      {sourceFrames ? <div className="animation-curve-fields">
        <label>起始源帧<input type="number" disabled={layer.locked} min={firstSourceFrame} max={lastSourceFrame - 1} step={1}
          value={Number.isFinite(sourceFrames.first) ? sourceFrames.first : ''} onChange={event => editSourceFrames({ ...sourceFrames, first: event.target.valueAsNumber })} /></label>
        <label>结束源帧<input type="number" disabled={layer.locked} min={firstSourceFrame + 1} max={lastSourceFrame} step={1}
          value={Number.isFinite(sourceFrames.last) ? sourceFrames.last : ''} onChange={event => editSourceFrames({ ...sourceFrames, last: event.target.valueAsNumber })} /></label>
        {!rangeValid ? <p role="status">请选择 {firstSourceFrame}–{lastSourceFrame} 内起止不同的源帧。</p> : null}
      </div> : null}
    </details> : null}
    {rules.map(rule => <fieldset className="animation-curve-fields" key={rule.sourcePartId}>
      <legend>{partLabel(rule.sourcePartId)}</legend>
      <label>目标部件<select value={parts.some(({ partId }) => partId === rule.targetPartId) ? rule.targetPartId : ''}
        disabled={layer.locked} onChange={event => editRule({ ...rule, targetPartId: event.target.value || undefined })}>
        <option value="">保留目标现状</option>
        {parts.map(({ partId, displayName }, index) => <option key={partId} value={partId}
          disabled={rules.some(entry => entry.sourcePartId !== rule.sourcePartId && entry.targetPartId === partId)}>
          {displayName ?? `部件 ${index + 1}`}
        </option>)}
      </select></label>
      {rule.targetPartId ? <details className="animation-key-selection">
        <summary>校准</summary>
        <label><input type="checkbox" checked={rule.mirror} onChange={event => editRule({ ...rule, mirror: event.target.checked })} />镜像方向</label>
        <label>位移比例<input type="number" min={0.01} max={100} step={0.01} value={rule.translationScale}
          onChange={event => editRule({ ...rule, translationScale: Number(event.target.value) })} /></label>
        <label>支点偏移 X<input type="number" value={rule.pivotOffset.x}
          onChange={event => editRule({ ...rule, pivotOffset: { ...rule.pivotOffset, x: Number(event.target.value) } })} /></label>
        <label>支点偏移 Y<input type="number" value={rule.pivotOffset.y}
          onChange={event => editRule({ ...rule, pivotOffset: { ...rule.pivotOffset, y: Number(event.target.value) } })} /></label>
        <div className="animation-key-targets" aria-label="覆盖属性">
          {source.action.tracks.filter(track => track.partId === rule.sourcePartId).map(({ property }) =>
            <label key={property}><input type="checkbox" checked={rule.properties.includes(property)}
              onChange={event => editRule({ ...rule, properties: event.target.checked ? [...rule.properties, property]
                : rule.properties.filter(value => value !== property) })} />{MOTION_PROPERTY_LABELS[property]}</label>)}
        </div>
      </details> : null}
    </fieldset>)}
    {boneRules.length ? <details className="animation-key-selection">
      <summary>骨骼对应</summary>
      {boneRules.map(rule => <div className="animation-curve-fields" key={rule.sourceBoneId}>
        <label>{boneLabel(rule.sourceBoneId)} <select value={target.bones?.some(bone => bone.id === rule.targetBoneId) ? rule.targetBoneId : ''}
          disabled={layer.locked} onChange={event => editBoneRule({ ...rule, targetBoneId: event.target.value || undefined })}>
          <option value="">不迁移</option>
          {(target.bones ?? []).map((bone, index) => <option key={bone.id} value={bone.id}
            disabled={boneRules.some(entry => entry.sourceBoneId !== rule.sourceBoneId && entry.targetBoneId === bone.id)}>
            {characterBoneDisplayName(bone, index)}
          </option>)}
        </select></label>
        {rule.targetBoneId && <details>
          <summary>属性</summary>
          <label><input type="checkbox" disabled={layer.locked} checked={rule.mirror}
            onChange={event => editBoneRule({ ...rule, mirror: event.target.checked })} />镜像方向</label>
          {source.action.boneTracks?.filter(track => track.boneId === rule.sourceBoneId).map(({ property }) =>
            <label key={property}><input type="checkbox" disabled={layer.locked} checked={rule.properties.includes(property)}
              onChange={event => editBoneRule({ ...rule, properties: event.target.checked ? [...rule.properties, property]
                : rule.properties.filter(item => item !== property) })} />{MOTION_PROPERTY_LABELS[property]}</label>)}
        </details>}
      </div>)}
    </details> : null}
    {shot.timelineEvents.some(event => event.type === 'character-action' && event.layerId === layer.id && event.endMs > timeMs) &&
      <label>同属性重叠<select disabled={layer.locked} value={overlapPolicy}
        onChange={event => { cancel(); setError(''); setOverlapPolicy(event.target.value as typeof overlapPolicy); }}>
        <option value="prefer-existing">原动作优先</option><option value="prefer-new">借入优先</option>
        <option value="mix">按原权重混合</option>
      </select></label>}
    {preview ? <>
      {preview.plan.overlaps.length > 0 && <details open>
        <summary>重叠 {preview.plan.overlaps.length} 处</summary>
        {preview.plan.overlaps.map(row => {
          const index = target.bones?.findIndex(bone => bone.id === row.targetId) ?? -1;
          const label = row.kind === 'character-bone' && index >= 0 ? characterBoneDisplayName(target.bones![index]!, index)
            : target.parts.find(part => part.partId === row.targetId)?.displayName;
          return <div key={[row.eventId, row.kind, row.targetId, row.property].join(':')}>
            {label} · {MOTION_PROPERTY_LABELS[row.property]} · {row.startMs}–{row.endMs} ms · {row.name}
          </div>;
        })}
      </details>}
      {preview.plan.sourcePivotRecalibrations.length > 0 && <div className="animation-curve-fields">
        <p>源动作的手调支点未自动迁移，请按目标角色校准后再采纳。</p>
        {preview.plan.sourcePivotRecalibrations.map(row => <div key={row.sourcePartId}>
          {partLabel(row.sourcePartId)}：源 ({row.sourceOffset.x}, {row.sourceOffset.y})，目标
          ({row.targetOffset.x}, {row.targetOffset.y})
        </div>)}
        <label><input type="checkbox" disabled={layer.locked} checked={pivotReviewed}
          onChange={event => setPivotReviewed(event.target.checked)} />已核对上述目标支点</label>
      </div>}
      <Button disabled={layer.locked || (preview.plan.sourcePivotRecalibrations.length > 0 && !pivotReviewed)} onClick={apply}>{preview.plan.placementScope.kind==='occurrence'?'仅采纳所选出场':occurrenceChoices.length?'应用到源镜头':'应用到当前实例'}</Button>
      <Button variant="secondary" onClick={cancel}>取消预览</Button>
    </> : <Button disabled={layer.locked || !dispatch || Boolean(sourceWindow.blockedReason) || !rangeValid || !placementScope || !(rules.some(rule => rule.targetPartId) || boneRules.some(rule => rule.targetBoneId))} onClick={beginPreview}>预览映射</Button>}
    {notice ? <p role="status">{notice}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}
