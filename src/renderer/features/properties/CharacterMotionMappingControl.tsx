import { useContext, useLayoutEffect, useRef, useState } from 'react';
import {
  CHARACTER_MOTION_AMBIGUITY_REASON, CHARACTER_MOTION_SOURCE_AMBIGUITY_REASON, MOTION_PROPERTY_LABELS,
  characterBoneMappingRuleAmbiguityReason,
  characterFaceAndMouthPartIds, characterMotionMappingAmbiguities,
  characterMotionMappingRuleAmbiguityReason,
  characterSemanticBoneSlotAmbiguities,
  planMappedCharacterBoneMotion, planMappedCharacterMotion,
  lastValidFrameTime, resolveCharacterSemanticPartSlots, resolveTimelineFrameTime,
  suggestCharacterBoneMotionMapping,
  suggestCharacterMotionMapping,
  type AdaptivePartsCharacter, type CharacterBoneMotionMappingRule, type CharacterMotionMappingRule,
  type CharacterSemanticSlot, type Layer,
  type LayeredCharacterAction, type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui/Button';
import { AnimationCurveDraftDispatch } from '../timeline/AnimationCurveDraft';
import { timelineUiStore, useTimelineUi } from '../timeline/timelineUiStore';

interface CharacterMotionMappingControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
}

/** Short product names for the shared semantic body slots (#1524). */
const SEMANTIC_SLOT_LABELS: Readonly<Record<CharacterSemanticSlot, string>> = {
  head: '头部',
  neck: '颈部',
  torso: '躯干',
  hips: '胯部',
  'upperArm.L': '左大臂',
  'lowerArm.L': '左小臂',
  'hand.L': '左手',
  'upperArm.R': '右大臂',
  'lowerArm.R': '右小臂',
  'hand.R': '右手',
  'upperLeg.L': '左大腿',
  'lowerLeg.L': '左小腿',
  'foot.L': '左脚',
  'upperLeg.R': '右大腿',
  'lowerLeg.R': '右小腿',
  'foot.R': '右脚',
  'accessory.L': '左配件',
  'accessory.R': '右配件',
  accessory: '配件',
};

type Source = { character: AdaptivePartsCharacter; action: LayeredCharacterAction };
const sourceKey = ({ character, action }: Source) => `${character.id}:${action.id}`;

export function CharacterMotionMappingControl(props: CharacterMotionMappingControlProps): React.JSX.Element | null {
  const targetId = props.layer.source.kind === 'character' ? props.layer.source.characterId : undefined;
  const target = props.snapshot.project.characters.find(({ id }) => id === targetId);
  const [sourceId, setSourceId] = useState('');
  if (target?.mode !== 'adaptive-parts') return null;
  const sources = props.snapshot.project.characters.flatMap((character) => character.mode === 'adaptive-parts' && character.id !== targetId
    ? (character.actions ?? []).filter(action => 'kind' in action).map(action => ({ character, action })) : []);
  const source = sources.find(entry => sourceKey(entry) === sourceId);
  if (!sources.length) return null;
  return <details className="animation-key-selection" data-testid="character-motion-mapping">
    <summary>跨角色动作</summary>
    <label>源角色动作<select value={source ? sourceKey(source) : ''} disabled={props.layer.locked}
      onChange={event => setSourceId(event.target.value)}>
      <option value="">选择动作</option>
      {sources.map(entry => <option key={sourceKey(entry)} value={sourceKey(entry)}>{entry.character.name} · {entry.action.name}</option>)}
    </select></label>
    {source ? <MappingForm key={`${editorProjectStore.getProjectInstanceId()}:${props.shot.id}:${props.layer.id}:${sourceKey(source)}`}
      {...props} source={source} target={target} /> : null}
  </details>;
}

function MappingForm({ snapshot, shot, layer, source, target }: CharacterMotionMappingControlProps & {
  source: Source;
  target: AdaptivePartsCharacter;
}): React.JSX.Element {
  const dispatch = useContext(AnimationCurveDraftDispatch);
  const { currentTimeMs } = useTimelineUi();
  const instance = editorProjectStore.getProjectInstanceId();
  const timeMs = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const saved = target.motionMappings?.find(entry => entry.sourceCharacterId === source.character.id && entry.sourceActionId === source.action.id);
  const [rules, setRules] = useState(() => structuredClone(saved?.rules.length
    ? saved.rules : suggestCharacterMotionMapping(source.character, source.action, target)));
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<{ plan: ReturnType<typeof planMappedCharacterMotion>; revision: number; timeMs: number; instance: number | null }>();
  // #1535 Bone retarget shares this control: the same source action may also
  // carry Bone channels, so the Bone form uses its own rules and its own
  // preview/apply transaction instead of a second panel.
  const [boneRules, setBoneRules] = useState<CharacterBoneMotionMappingRule[]>(() => structuredClone(
    saved?.boneRules ?? suggestCharacterBoneMotionMapping(source.character, source.action, target).rules,
  ));
  const [bonePending, setBonePending] = useState<{
    plan: ReturnType<typeof planMappedCharacterBoneMotion>; revision: number; instance: number | null;
    timeMs: number;
    rules: string;
  }>();
  const activeDraft = useRef(false);
  const preview = pending?.revision === snapshot.revision && pending.timeMs === timeMs && pending.instance === instance ? pending : undefined;
  const bonePreview = bonePending?.revision === snapshot.revision && bonePending.timeMs === timeMs &&
    bonePending.instance === instance && bonePending.rules === JSON.stringify(boneRules) ? bonePending : undefined;
  const protectedIds = characterFaceAndMouthPartIds(target);
  const parts = target.parts.filter(({ partId, visible }) => visible && !protectedIds.has(partId));
  const sourceSlots = resolveCharacterSemanticPartSlots(source.character);
  // One shared derivation for both sides' ambiguity (#1528 R06).
  const ambiguities = characterMotionMappingAmbiguities(source.character, target);
  // #1539 R07: the same derivation for Bones, so a duplicated slot on either
  // side is reported and left for the author instead of guessing.
  const boneSourceAmbiguities = new Set(
    characterSemanticBoneSlotAmbiguities(source.character).map((entry) => entry.slot),
  );
  const boneTargetAmbiguities = new Set(
    characterSemanticBoneSlotAmbiguities(target).map((entry) => entry.slot),
  );

  useLayoutEffect(() => {
    setPending(undefined);
    setBonePending(undefined);
    return () => {
      if (activeDraft.current) {
        activeDraft.current = false;
        dispatch?.(null);
      }
    };
  }, [dispatch, instance, snapshot.revision, timeMs]);

  function cancel(): void {
    if (activeDraft.current) dispatch?.(null);
    activeDraft.current = false;
    setPending(undefined);
    setBonePending(undefined);
    setNotice('');
  }

  function editRule(rule: CharacterMotionMappingRule): void {
    cancel();
    setError('');
    setRules(values => values.map(entry => entry.sourcePartId === rule.sourcePartId ? rule : entry));
  }

  function slotLabel(rule: CharacterMotionMappingRule): string | null {
    const slot = rule.semanticRole ?? sourceSlots.get(rule.sourcePartId)?.slot;
    return slot ? SEMANTIC_SLOT_LABELS[slot] : null;
  }

  /** A rule that needs the author to confirm the target Part before pairing. */
  function ruleAmbiguityReason(rule: CharacterMotionMappingRule): string | undefined {
    if (rule.targetPartId) return undefined;
    return characterMotionMappingRuleAmbiguityReason(sourceSlots, ambiguities, rule);
  }

  function partLabel(id: string): string {
    return source.character.parts.find(({ partId }) => partId === id)?.displayName ?? id;
  }

  const targetBones = (target.bones ?? []).map((bone) => ({
    id: bone.id,
    name: bone.name ?? bone.id,
  }));

  function editBoneRule(rule: CharacterBoneMotionMappingRule, patch: Partial<CharacterBoneMotionMappingRule>): void {
    cancel();
    setError('');
    setBoneRules((current) => current.map((entry) =>
      entry.sourceBoneId === rule.sourceBoneId ? { ...entry, ...patch } : entry));
  }

  /** #1539 R07: an unconfirmed duplicated slot is reported, never guessed. */
  function boneRuleAmbiguityReason(rule: CharacterBoneMotionMappingRule): string | undefined {
    return characterBoneMappingRuleAmbiguityReason(boneSourceAmbiguities, boneTargetAmbiguities, rule);
  }

  /** Properties the source action really authored on this Bone (#1539 R09). */
  function sourceBoneProperties(boneId: string): string[] {
    return [...new Set((source.action.boneTracks ?? [])
      .filter((track) => track.boneId === boneId)
      .map((track) => track.property))];
  }

  function beginBonePreview(): void {
    if (!dispatch) return;
    cancel();
    try {
      // #1539 R04: the formal event is planned from the mapped content, so the
      // caller only supplies the insertion point. The preview then samples a
      // frame the action really covers instead of an empty placeholder.
      const startMs = Math.min(lastValidFrameTime(shot.durationMs), Math.max(0, timeMs));
      const mapped = planMappedCharacterBoneMotion(
        snapshot.project, shot.id, layer.id,
        startMs,
        Math.min(shot.durationMs, startMs + 1),
        {
          sourceCharacterId: source.character.id,
          sourceActionId: source.action.id,
          boneRules,
        },
      );
      const previewTime = Math.floor((mapped.startMs + mapped.endMs) / 2);
      activeDraft.current = true;
      dispatch({ project: mapped.project, projectInstanceId: instance, revision: snapshot.revision,
        shotId: shot.id, layerId: layer.id, timeMs: previewTime });
      setBonePending({ plan: mapped, revision: snapshot.revision, instance, timeMs,
        rules: JSON.stringify(boneRules) });
      setNotice([
        ...(mapped.missingSourceBoneIds.length ? [`保留目标现状：${mapped.missingSourceBoneIds.join('、')}`] : []),
        ...mapped.warnings.map((warning) => warning.reason),
      ].filter((value, index, all) => all.indexOf(value) === index).join(' '));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法预览骨骼映射。');
    }
  }

  function applyBone(): void {
    if (!activeDraft.current || !bonePreview || editorProjectStore.getSnapshot() !== snapshot ||
        editorProjectStore.getProjectInstanceId() !== instance ||
        resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) !== bonePreview.timeMs) return;
    editorProjectStore.updateProject(bonePreview.plan.project, '映射骨骼动作');
    cancel();
  }

  function beginPreview(): void {
    if (!dispatch) return;
    cancel();
    try {
      const mapped = planMappedCharacterMotion(snapshot.project, shot.id, layer.id, timeMs, {
        sourceCharacterId: source.character.id, sourceActionId: source.action.id, rules,
      });
      activeDraft.current = true;
      const previewTime = Math.floor((mapped.startMs + mapped.endMs) / 2);
      dispatch({ project: mapped.project, projectInstanceId: instance, revision: snapshot.revision,
        shotId: shot.id, layerId: layer.id, timeMs: previewTime });
      setPending({ plan: mapped, revision: snapshot.revision, timeMs, instance });
      const notes = [
        ...(mapped.missingSourcePartIds.length
          ? [`保留目标现状：${mapped.missingSourcePartIds.map(partLabel).join('、')}`]
          : []),
        // The permanent per-rule ambiguity line already owns that fact, so the
        // transient summary never repeats it (#1528 R06, one fact one owner).
        ...mapped.warnings
          .filter((warning) => warning.reason !== CHARACTER_MOTION_AMBIGUITY_REASON &&
            warning.reason !== CHARACTER_MOTION_SOURCE_AMBIGUITY_REASON)
          .map((warning) => `${partLabel(warning.sourcePartId)}：${warning.reason}`),
      ];
      setNotice([...new Set(notes)].join(' '));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法预览动作映射。');
    }
  }

  function apply(): void {
    if (!preview || editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) return;
    editorProjectStore.updateProject(preview.plan.project, '应用跨角色动作');
    cancel();
  }

  return <div>
    {rules.map(rule => <fieldset className="animation-curve-fields" key={rule.sourcePartId}>
      <legend>{partLabel(rule.sourcePartId)}
        {slotLabel(rule) ? ` · ${slotLabel(rule)}` : ''}
      </legend>
      <label>目标部件<select value={parts.some(({ partId }) => partId === rule.targetPartId) ? rule.targetPartId : ''}
        disabled={layer.locked} onChange={event => editRule({ ...rule, targetPartId: event.target.value || undefined })}>
        <option value="">保留目标现状</option>
        {parts.map(({ partId, displayName }, index) => <option key={partId} value={partId}
          disabled={rules.some(entry => entry.sourcePartId !== rule.sourcePartId && entry.targetPartId === partId)}>
          {displayName ?? `部件 ${index + 1}`}
        </option>)}
      </select></label>
      {ruleAmbiguityReason(rule) ? <p role="status" data-testid="character-motion-mapping-ambiguity">
        {ruleAmbiguityReason(rule)}
      </p> : null}
      {rule.targetPartId ? <details className="animation-key-selection">
        <summary>校准</summary>
        <label><input type="checkbox" checked={rule.mirror} onChange={event => editRule({ ...rule, mirror: event.target.checked })} />镜像方向</label>
        <label><input type="checkbox" aria-label="按骨骼比例适配位移"
          checked={rule.translationScaleMode === 'auto-proportion'}
          onChange={event => editRule({ ...rule,
            translationScaleMode: event.target.checked ? 'auto-proportion' : 'explicit' })} />按骨骼比例适配</label>
        <label>位移比例<input type="number" min={0.01} max={100} step={0.01} value={rule.translationScale}
          disabled={rule.translationScaleMode === 'auto-proportion'}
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
    {source.action.boneTracks?.length ? <fieldset className="animation-curve-fields" data-testid="character-bone-motion-mapping">
      <legend>骨骼重定向</legend>
      {boneRules.map((boneRule) => {
        const sourceLabel = (source.character.bones ?? [])
          .find((bone) => bone.id === boneRule.sourceBoneId)?.name ?? boneRule.sourceBoneId;
        return <div key={boneRule.sourceBoneId} className="animation-curve-fields">
          <span>{sourceLabel}{boneRule.semanticRole ? ` · ${SEMANTIC_SLOT_LABELS[boneRule.semanticRole]}` : ''}</span>
          <label>目标骨骼<select aria-label={`目标骨骼 ${sourceLabel}`}
            value={targetBones.some((bone) => bone.id === boneRule.targetBoneId) ? boneRule.targetBoneId : ''}
            disabled={layer.locked}
            onChange={(event) => editBoneRule(boneRule, {
              targetBoneId: event.target.value || undefined,
              // #1539 R09: a freshly confirmed pair starts on the automatic
              // Bone-length proportion, exactly like a suggested one.
              ...(event.target.value && !boneRule.targetBoneId
                ? { translationScaleMode: 'auto-proportion' as const }
                : {}),
            })}>
            <option value="">保留目标现状</option>
            {targetBones.map((bone) => <option key={bone.id} value={bone.id}
              disabled={boneRules.some((entry) =>
                entry.sourceBoneId !== boneRule.sourceBoneId && entry.targetBoneId === bone.id)}>
              {bone.name}
            </option>)}
          </select></label>
          {boneRuleAmbiguityReason(boneRule)
            ? <p role="status" data-testid="character-bone-motion-mapping-ambiguity">
              {boneRuleAmbiguityReason(boneRule)}
            </p>
            : null}
          <label><input type="checkbox" aria-label={`镜像骨骼 ${sourceLabel}`}
            checked={boneRule.mirror} disabled={layer.locked}
            onChange={(event) => editBoneRule(boneRule, { mirror: event.target.checked })} />镜像</label>
          {boneRule.targetBoneId ? <details className="animation-key-selection">
            <summary>校准</summary>
            {/* #1539 R09: the same proportion/attribute calibration the Part
                rule offers, on the existing Bone mapping control. */}
            <label><input type="checkbox" aria-label={`按骨骼比例适配位移 ${sourceLabel}`}
              checked={boneRule.translationScaleMode === 'auto-proportion'}
              onChange={(event) => editBoneRule(boneRule, {
                translationScaleMode: event.target.checked ? 'auto-proportion' : 'explicit',
              })} />按骨骼比例适配</label>
            <label>位移比例<input type="number" min={0.01} max={100} step={0.01}
              aria-label={`骨骼位移比例 ${sourceLabel}`}
              value={boneRule.translationScale}
              disabled={boneRule.translationScaleMode === 'auto-proportion'}
              onChange={(event) => editBoneRule(boneRule, { translationScale: Number(event.target.value) })} /></label>
            <div className="animation-key-targets" aria-label={`骨骼覆盖属性 ${sourceLabel}`}>
              {sourceBoneProperties(boneRule.sourceBoneId).map((property) => {
                const typed = property as CharacterMotionMappingRule['properties'][number];
                return <label key={property}><input type="checkbox"
                  checked={boneRule.properties.includes(typed)}
                  onChange={(event) => editBoneRule(boneRule, {
                    properties: event.target.checked
                      ? [...boneRule.properties, typed]
                      : boneRule.properties.filter((value) => value !== typed),
                  })} />{MOTION_PROPERTY_LABELS[typed]}</label>;
              })}
            </div>
          </details> : null}
        </div>;
      })}
      {bonePreview ? <>
        <Button disabled={layer.locked} onClick={applyBone}>应用骨骼动作</Button>
        <Button variant="secondary" onClick={cancel}>取消预览</Button>
      </> : <Button disabled={layer.locked || !dispatch || !boneRules.some((rule) => rule.targetBoneId)}
        onClick={beginBonePreview}>预览骨骼映射</Button>}
    </fieldset> : null}
    {preview ? <>
      <Button disabled={layer.locked} onClick={apply}>应用到当前实例</Button>
      <Button variant="secondary" onClick={cancel}>取消预览</Button>
    </> : <>
      <Button disabled={layer.locked || !dispatch || !rules.some(rule => rule.targetPartId)} onClick={beginPreview}>预览映射</Button>
      <Button variant="secondary" disabled={layer.locked}
        onClick={() => {
          cancel();
          setRules(structuredClone(suggestCharacterMotionMapping(source.character, source.action, target, { mirror: true })));
        }}>左右镜像建议</Button>
    </>}
    {notice ? <p role="status">{notice}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}
