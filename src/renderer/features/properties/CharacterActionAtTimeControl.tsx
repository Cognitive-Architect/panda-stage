import { useState } from 'react';
import {
  characterActionInstancePivotTargets,
  characterActionSourceExtentMs,
  characterFaceAndMouthPartIds,
  isCharacterActionCopySharedByOtherEvents,
  resolveTimelineFrameTime,
  type AnimationProperty,
  type CharacterAction,
  type CharacterActionEvent,
  type CharacterActionPivotTarget,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { isFlaGraphicDefinition, type ProjectAnimationDefinition } from '../../../domain/models/animation';
import { resolveFlaGraphicPreviewTimeline } from '../../../domain/selectors/animationSourceTimeline';
import { formatTimecode } from '../timeline/timeGeometry';
import { timelineUiStore, useTimelineUi } from '../timeline/timelineUiStore';
import { characterActionAuthoringStore } from '../../stores/characterActionAuthoringStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui/Button';

interface CharacterActionAtTimeControlProps {
  project: Project;
  shot: Shot;
  layer: Layer;
}

/** The five animatable Part channels, labelled for the channel mask picker. */
const ACTION_PROPERTY_OPTIONS: readonly { property: AnimationProperty; label: string }[] = [
  { property: 'transform.offsetX', label: '水平位移' },
  { property: 'transform.offsetY', label: '垂直位移' },
  { property: 'transform.rotationDeg', label: '旋转' },
  { property: 'transform.scaleX', label: '水平缩放' },
  { property: 'transform.scaleY', label: '垂直缩放' },
];

function defaultActionEnd(startMs: number, shotDuration: number, animation?: ProjectAnimationDefinition, layeredDuration?: number): number {
  let duration = layeredDuration ?? animation?.durationMs ?? 1_000;
  if (animation && isFlaGraphicDefinition(animation) && animation.frames.length === 1) {
    const timeline = resolveFlaGraphicPreviewTimeline(animation, true);
    if (timeline.hasInternalTimeline) duration = Math.max(duration, timeline.totalFrames * 1_000 / timeline.fps);
  }
  return Math.min(shotDuration, startMs + Math.max(1, Math.round(duration)));
}

/** Edit bounded action intervals on the selected existing Character Layer. */
export function CharacterActionAtTimeControl({
  project,
  shot,
  layer,
}: CharacterActionAtTimeControlProps): React.JSX.Element | null {
  const { currentTimeMs, characterActionSegment: selectedSegment } = useTimelineUi();
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : null;
  const character = characterId ? project.characters.find((candidate) => candidate.id === characterId) : null;
  const allActions: readonly CharacterAction[] = character?.actions ?? [];
  // #1449: another layer's instance-scoped copy is private to that layer and
  // must never be offered here; same-layer copies stay selectable.
  const actions = allActions.filter((action) =>
    !('instanceScope' in action) || action.instanceScope?.layerId === layer.id);
  const [selectedActionId, setSelectedActionId] = useState(actions[0]?.id ?? '');
  const [editing, setEditing] = useState<{ id: string; actionId: string } | null>(null);
  const [manualRange, setManualRange] = useState<{ startMs: number; endMs: number } | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const [pivotDraft, setPivotDraft] = useState<{
    eventId: string;
    partId: string;
    x: number;
    y: number;
  } | null>(null);
  const [cloneConfirmEventId, setCloneConfirmEventId] = useState<string | null>(null);
  const [sourceDraft, setSourceDraft] = useState<{
    eventId: string;
    sourceStartMs: number;
    sourceEndMs: number;
    playbackRate: number;
    loop: boolean;
    reverse: boolean;
  } | null>(null);
  const [blendDraft, setBlendDraft] = useState<{
    eventId: string;
    blendMode: CharacterActionEvent['blendMode'];
    weight: number;
    priority: number;
    partIds: string[];
    /** #1533 Bone scope; a Bone mask also covers that Bone's subtree. */
    boneIds: string[];
    properties: AnimationProperty[];
    fadeInMs: number;
    fadeOutMs: number;
  } | null>(null);
  const [error, setError] = useState('');
  if (!character || layer.source.kind !== 'character' || actions.length === 0) return null;
  const events = shot.timelineEvents
    .filter((event): event is CharacterActionEvent => event.type === 'character-action' && event.layerId === layer.id)
    .sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id));
  // Only body Parts can carry an action channel; face/mouth Parts keep their own
  // ownership and are therefore not offered as a mask target.
  const protectedPartIds = character.mode === 'adaptive-parts' ? characterFaceAndMouthPartIds(character) : new Set<string>();
  const blendPartOptions = character.mode === 'adaptive-parts'
    ? character.parts
        .filter((part) => part.visible && !protectedPartIds.has(part.partId))
        .map((part) => ({ id: part.partId, name: part.displayName ?? part.partId }))
    : [];
  // #1533: Bone channels are a first-class mask scope, so the picker lists the
  // Character's own Bone tree instead of forcing an unrelated Part choice.
  const blendBoneOptions = character.mode === 'adaptive-parts'
    ? (character.bones ?? []).map((bone) => ({ id: bone.id, name: bone.name ?? bone.id }))
    : [];
  const selectedAction = actions.find((action) => action.id === (editing?.actionId ?? selectedActionId)) ?? actions[0]!;
  const animation = 'animationId' in selectedAction ? project.animations.find((entry) => entry.id === selectedAction.animationId) : undefined;
  // #1532: Part and Bone tracks share one source clock, so the default range
  // must come from the shared extent rather than from Part tracks only.
  const layeredDuration = 'kind' in selectedAction
    ? Math.max(1, characterActionSourceExtentMs(selectedAction))
    : undefined;
  const playhead = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const { startMs, endMs } = manualRange ?? {
    startMs: playhead,
    endMs: defaultActionEnd(playhead, shot.durationMs, animation, layeredDuration),
  };
  const validRange = Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && startMs >= 0 && startMs < endMs && endMs <= shot.durationMs;

  const resetRange = (): void => {
    setEditing(null);
    setManualRange(null);
    setAdjusting(false);
    setError('');
  };
  const save = (): void => {
    const result = characterActionAuthoringStore.upsert(selectedAction.id, startMs, endMs, editing?.id);
    if (result.ok) resetRange();
    else setError(result.error ?? '无法设置角色动作段。');
  };
  const remove = (eventId: string): void => {
    const result = characterActionAuthoringStore.delete(eventId);
    setError(result.ok ? '' : result.error ?? '无法删除角色动作段。');
    if (result.ok && editing?.id === eventId) resetRange();
    // #1530 F01: a deleted segment must not leave a stale explicit edit target.
    if (result.ok && timelineUiStore.getSnapshot().characterActionSegment?.eventId === eventId) {
      timelineUiStore.selectCharacterActionSegment(null);
    }
  };
  /**
   * #1530 F01: the inspectable "source key edit target" is always an editable
   * private copy of this layer. A shared segment has no private source keys, so
   * selecting it clears the explicit target instead of leaving a segment id the
   * Timeline lane could silently retarget.
   */
  const selectSegment = (event: CharacterActionEvent): void => {
    const action = allActions.find((candidate) => candidate.id === event.actionId);
    const editablePrivateCopy = Boolean(action && 'kind' in action && action.instanceScope?.layerId === layer.id);
    timelineUiStore.selectCharacterActionSegment(editablePrivateCopy
      ? { layerId: layer.id, eventId: event.id, actionId: event.actionId }
      : null);
    timelineUiStore.seek(event.startMs, shot.durationMs);
  };
  /**
   * #1530 F01: copying/reverting changes which action this segment references, so
   * a segment selection pointing at it must follow the new identity — or clear
   * when the segment is no longer a private copy.
   */
  const refreshSelectedSegment = (eventId: string): void => {
    const selected = timelineUiStore.getSnapshot().characterActionSegment;
    if (!selected || selected.eventId !== eventId || selected.layerId !== layer.id) return;
    const event = editorProjectStore.getSnapshot()?.project.shots
      .flatMap((candidate) => candidate.timelineEvents)
      .find((candidate): candidate is CharacterActionEvent =>
        candidate.type === 'character-action' && candidate.id === eventId);
    const character = editorProjectStore.getSnapshot()?.project.characters.find((candidate) =>
      candidate.id === (layer.source.kind === 'character' ? layer.source.characterId : ''));
    const action = character?.mode === 'adaptive-parts' && event
      ? (character.actions ?? []).find((candidate) => candidate.id === event.actionId)
      : undefined;
    if (!event || !action || !('kind' in action) || action.instanceScope?.layerId !== layer.id) {
      timelineUiStore.selectCharacterActionSegment(null);
      return;
    }
    timelineUiStore.selectCharacterActionSegment({
      layerId: layer.id,
      eventId: event.id,
      actionId: event.actionId,
    });
  };
  const copyForInstance = (eventId: string): void => {
    const result = characterActionAuthoringStore.copyForInstance(eventId);
    setError(result.ok ? '' : result.error ?? '无法复制角色动作副本。');
    if (result.ok) refreshSelectedSegment(eventId);
  };
  const revertFromInstance = (eventId: string): void => {
    const result = characterActionAuthoringStore.revertFromInstance(eventId);
    setError(result.ok ? '' : result.error ?? '无法恢复共享角色动作。');
    if (result.ok) refreshSelectedSegment(eventId);
  };
  // #1492: source window / rate / loop draft. Nothing is written until "应用";
  // one confirmation is one History entry, "取消" leaves the project untouched.
  const layeredActionForEvent = (event: CharacterActionEvent) => {
    const action = allActions.find((candidate) => candidate.id === event.actionId);
    return action && 'kind' in action ? action : undefined;
  };
  const sourceDraftForEvent = (event: CharacterActionEvent) => {
    const action = layeredActionForEvent(event);
    if (!action) return null;
    const extent = Math.max(1, characterActionSourceExtentMs(action));
    const eventDuration = Math.max(1, event.endMs - event.startMs);
    const authored = event.sourceStartMs !== undefined || event.sourceEndMs !== undefined;
    return {
      eventId: event.id,
      sourceStartMs: event.sourceStartMs ?? 0,
      sourceEndMs: event.sourceEndMs ?? (authored ? extent : Math.min(extent, eventDuration)),
      playbackRate: event.playbackRate ?? 1,
      loop: event.loop === true,
      reverse: event.reverse === true,
    };
  };
  const applySourceDraft = (): void => {
    if (!sourceDraft) return;
    const result = characterActionAuthoringStore.applySourceMapping(sourceDraft.eventId, {
      sourceStartMs: sourceDraft.sourceStartMs,
      sourceEndMs: sourceDraft.sourceEndMs,
      playbackRate: sourceDraft.playbackRate,
      loop: sourceDraft.loop,
      reverse: sourceDraft.reverse,
    });
    if (result.ok) setSourceDraft(null);
    setError(result.ok ? '' : result.error ?? '无法调整动作源时间段。');
  };
  const resetSourceDraft = (): void => {
    if (!sourceDraft) return;
    const result = characterActionAuthoringStore.resetSourceMapping(sourceDraft.eventId);
    if (result.ok) setSourceDraft(null);
    setError(result.ok ? '' : result.error ?? '无法恢复动作源时间。');
  };
  // #1492/1506: direct pivot calibration on the private action copy. A draft is
  // edit-only; "应用" writes partPivotOffsets once (one Undo), "取消" writes nothing.
  const pivotTargetsForEvent = (event: CharacterActionEvent): CharacterActionPivotTarget[] => {
    try {
      return characterActionInstancePivotTargets(project, {
        shotId: shot.id,
        layerId: layer.id,
        eventId: event.id,
      });
    } catch {
      return [];
    }
  };
  const openPivotDraft = (event: CharacterActionEvent): void => {
    const action = layeredActionForEvent(event);
    const targets = pivotTargetsForEvent(event);
    if (!action || targets.length === 0) {
      setError('该动作没有可校准枢轴的可编辑部件。');
      return;
    }
    const partId = targets.some((target) => target.partId === pivotDraft?.partId)
      ? pivotDraft!.partId
      : targets[0]!.partId;
    const offset = action.partPivotOffsets?.find((entry) => entry.partId === partId)?.offset
      ?? { x: 0, y: 0 };
    setSourceDraft(null);
    setCloneConfirmEventId(null);
    setError('');
    setPivotDraft({ eventId: event.id, partId, x: offset.x, y: offset.y });
  };
  const applyPivotDraft = (): void => {
    if (!pivotDraft) return;
    const result = characterActionAuthoringStore.calibratePivot(
      pivotDraft.eventId,
      pivotDraft.partId,
      { x: pivotDraft.x, y: pivotDraft.y },
    );
    setError(result.ok ? '' : result.error ?? '无法校准动作副本枢轴。');
    if (result.ok) setPivotDraft(null);
  };
  const sharedCopyForEvent = (event: CharacterActionEvent): boolean => {
    try {
      return isCharacterActionCopySharedByOtherEvents(project, {
        shotId: shot.id,
        layerId: layer.id,
        eventId: event.id,
      });
    } catch {
      return false;
    }
  };
  const confirmSegmentClone = (eventId: string): void => {
    copyForInstance(eventId);
    setCloneConfirmEventId(null);
  };
  // #1522/#1523: NLA stacking draft. Mode / weight / priority / channel scope /
  // fades / direction are one logical edit: "应用" writes them together and
  // "取消" leaves the project untouched.
  const blendDraftForEvent = (event: CharacterActionEvent): typeof blendDraft => ({
    eventId: event.id,
    blendMode: event.blendMode ?? 'override',
    weight: event.weight ?? 1,
    priority: event.priority ?? 0,
    partIds: event.mask?.partIds ?? [],
    boneIds: event.mask?.boneIds ?? [],
    properties: event.mask?.properties ?? [],
    fadeInMs: event.fadeInMs ?? 0,
    fadeOutMs: event.fadeOutMs ?? 0,
  });
  const applyBlendDraft = (): void => {
    if (!blendDraft) return;
    const mask = blendDraft.partIds.length || blendDraft.boneIds.length || blendDraft.properties.length
      ? {
          ...(blendDraft.partIds.length ? { partIds: blendDraft.partIds } : {}),
          ...(blendDraft.boneIds.length ? { boneIds: blendDraft.boneIds } : {}),
          ...(blendDraft.properties.length ? { properties: blendDraft.properties } : {}),
        }
      : null;
    const result = characterActionAuthoringStore.applyBlend(blendDraft.eventId, {
      blendMode: blendDraft.blendMode,
      weight: blendDraft.weight,
      priority: blendDraft.priority,
      mask,
      fadeInMs: blendDraft.fadeInMs || null,
      fadeOutMs: blendDraft.fadeOutMs || null,
    });
    if (result.ok) setBlendDraft(null);
    setError(result.ok ? '' : result.error ?? '无法调整动作分层混合。');
  };

  return (
    <section className="expression-at-time character-action-at-time" data-testid="character-action-at-time">
      <div className="expression-at-time-heading">
        <h3>动作</h3>
        <time>{formatTimecode(currentTimeMs)}</time>
      </div>
      <div className="character-action-range-fields">
        <select aria-label="角色动作" disabled={layer.locked} value={selectedAction.id}
          onChange={(event) => {
            if (editing) setEditing({ ...editing, actionId: event.target.value });
            else setSelectedActionId(event.target.value);
            setError('');
          }}>
          {actions.map((action) => <option key={action.id} value={action.id}>{action.name}</option>)}
        </select>
        {editing || adjusting ? <>
          <label>开始（毫秒） <input aria-label="动作开始时间" type="number" min={0} max={shot.durationMs - 1} step={1}
            disabled={layer.locked} value={startMs} onChange={(event) => setManualRange({ startMs: Number(event.target.value), endMs })} /></label>
          <label>结束（毫秒） <input aria-label="动作结束时间" type="number" min={1} max={shot.durationMs} step={1}
            disabled={layer.locked} value={endMs} onChange={(event) => setManualRange({ startMs, endMs: Number(event.target.value) })} /></label>
        </> : null}
        <Button disabled={layer.locked || !validRange} onClick={save}>
          {editing ? '更新' : '添加动作'}
        </Button>
        {editing || adjusting
          ? <Button variant="secondary" onClick={resetRange}>取消</Button>
          : <Button variant="secondary" disabled={layer.locked} onClick={() => setAdjusting(true)}>调整时间</Button>}
      </div>
      {events.length > 0 ? <div className="expression-at-time-events">
        <ul aria-label="角色动作段">
          {events.map((event) => {
            const eventAction = allActions.find((action) => action.id === event.actionId);
            // A reference to another layer's private copy degrades to the
            // shared origin action for display and playback alike.
            const displayAction = eventAction && 'kind' in eventAction && eventAction.instanceScope &&
                eventAction.instanceScope.layerId !== layer.id
              ? allActions.find((action) => action.id === eventAction.originActionId)
              : eventAction;
            const name = displayAction?.name ?? '未知动作';
            const baked = eventAction !== undefined && !('kind' in eventAction);
            const instanceCopy = eventAction !== undefined && 'kind' in eventAction &&
              'instanceScope' in eventAction && Boolean(eventAction.instanceScope);
            const pivotTargets = instanceCopy ? pivotTargetsForEvent(event) : [];
            const copyShared = instanceCopy && sharedCopyForEvent(event);
            const pivotAction = instanceCopy ? layeredActionForEvent(event) : undefined;
            // #1530 F01: the explicit target stays visible even when the
            // playhead has left its range; the lane then cancels writes with a
            // notice instead of editing another segment.
            const selectedHere = Boolean(selectedSegment &&
              selectedSegment.eventId === event.id &&
              selectedSegment.actionId === event.actionId);
            return <li key={event.id}>
              <div className="character-action-event-row">
                <button className="expression-at-time-seek" type="button"
                  aria-current={selectedHere ? 'true' : undefined}
                  aria-label={`选择动作段 ${name} ${formatTimecode(event.startMs)}–${formatTimecode(event.endMs)}`}
                  onClick={() => {
                    // #1530 F01: this row is the real segment-selection entry; the
                    // Timeline motion lane then edits this exact segment's source
                    // keys, or clears the target for a non-private segment.
                    selectSegment(event);
                  }}>
                  <time>{formatTimecode(event.startMs)}–{formatTimecode(event.endMs)}</time><span>{name}</span>
                </button>
                <button className="expression-at-time-delete" type="button" disabled={layer.locked}
                  aria-label={`编辑动作段 ${name}`} onClick={() => {
                    setEditing({ id: event.id, actionId: event.actionId });
                    setManualRange({ startMs: event.startMs, endMs: event.endMs }); setError('');
                  }}>编辑</button>
                <button className="expression-at-time-delete" type="button" disabled={layer.locked}
                  aria-label={`删除动作段 ${name}`} onClick={() => remove(event.id)}>删除</button>
              </div>
              <div className="character-action-instance-row">
                {baked
                  ? <span className="character-action-instance-note">整图动作不支持局部修改</span>
                  : <>
                      {instanceCopy ? <>
                        {copyShared ? (cloneConfirmEventId === event.id
                          ? <>
                              <span className="character-action-instance-note">仅本段？</span>
                              <button className="character-action-instance-toggle" type="button" disabled={layer.locked}
                                onClick={() => confirmSegmentClone(event.id)}>确认</button>
                              <button className="character-action-instance-toggle" type="button"
                                onClick={() => setCloneConfirmEventId(null)}>取消</button>
                            </>
                          : <button className="character-action-instance-toggle" type="button" disabled={layer.locked}
                              aria-label={`仅此段使用独立动作副本 ${name}`}
                              onClick={() => {
                                setSourceDraft(null);
                                setPivotDraft(null);
                                setError('');
                                setCloneConfirmEventId(event.id);
                              }}>仅此段独立副本</button>) : null}
                        <button className="character-action-instance-toggle" type="button" disabled={layer.locked}
                          onClick={() => revertFromInstance(event.id)}>恢复共享动作</button>
                      </> : null}
                      {!instanceCopy
                        ? <button className="character-action-instance-toggle" type="button" disabled={layer.locked}
                            onClick={() => copyForInstance(event.id)}>复制为可编辑副本</button>
                        : null}
                      <button className="character-action-instance-toggle" type="button" disabled={layer.locked}
                        aria-label={`调整源时间段 ${name}`}
                        onClick={() => {
                          setPivotDraft(null);
                          setCloneConfirmEventId(null);
                          setBlendDraft(null);
                          setSourceDraft(sourceDraftForEvent(event));
                          setError('');
                        }}>
                        裁剪/变速
                      </button>
                      <button className="character-action-instance-toggle" type="button" disabled={layer.locked}
                        aria-label={`调整动作分层混合 ${name}`}
                        onClick={() => {
                          setPivotDraft(null);
                          setCloneConfirmEventId(null);
                          setSourceDraft(null);
                          setBlendDraft(blendDraftForEvent(event));
                          setError('');
                        }}>
                        分层混合
                      </button>
                      {instanceCopy && pivotTargets.length > 0
                        ? <button className="character-action-instance-toggle" type="button" disabled={layer.locked}
                            aria-label={`校准动作副本枢轴 ${name}`}
                            onClick={() => openPivotDraft(event)}>枢轴校准</button>
                        : null}
                    </>}
              </div>
              {!baked && pivotDraft?.eventId === event.id && pivotAction
                ? <div className="character-action-range-fields" data-testid="character-action-pivot-fields">
                    <p className="character-action-pivot-note">影响此副本的全部时刻与循环。</p>
                    <select aria-label="枢轴校准部件" disabled={layer.locked} value={pivotDraft.partId}
                      onChange={(change) => {
                        const partId = change.target.value;
                        const offset = pivotAction.partPivotOffsets
                          ?.find((entry) => entry.partId === partId)?.offset ?? { x: 0, y: 0 };
                        setPivotDraft((current) => current
                          ? { ...current, partId, x: offset.x, y: offset.y }
                          : current);
                      }}>
                      {pivotTargets.map((target) => (
                        <option key={target.partId} value={target.partId}>{target.name}</option>
                      ))}
                    </select>
                    <label>水平偏移 <input aria-label="枢轴水平偏移" type="number" step={1}
                      disabled={layer.locked} value={pivotDraft.x}
                      onChange={(change) => setPivotDraft((current) => current
                        ? { ...current, x: Number(change.target.value) }
                        : current)} /></label>
                    <label>垂直偏移 <input aria-label="枢轴垂直偏移" type="number" step={1}
                      disabled={layer.locked} value={pivotDraft.y}
                      onChange={(change) => setPivotDraft((current) => current
                        ? { ...current, y: Number(change.target.value) }
                        : current)} /></label>
                    <Button disabled={layer.locked} onClick={applyPivotDraft}>应用</Button>
                    <Button variant="secondary" onClick={() => setPivotDraft(null)}>取消</Button>
                  </div>
                : null}
              {!baked && sourceDraft?.eventId === event.id
                ? <div className="character-action-range-fields" data-testid="character-action-source-fields">
                    <label>源起点（毫秒） <input aria-label="源起点时间" type="number" min={0} step={1}
                      disabled={layer.locked} value={sourceDraft.sourceStartMs}
                      onChange={(change) => setSourceDraft((current) => current
                        ? { ...current, sourceStartMs: Number(change.target.value) }
                        : current)} /></label>
                    <label>源终点（毫秒） <input aria-label="源终点时间" type="number" min={1} step={1}
                      disabled={layer.locked} value={sourceDraft.sourceEndMs}
                      onChange={(change) => setSourceDraft((current) => current
                        ? { ...current, sourceEndMs: Number(change.target.value) }
                        : current)} /></label>
                    <label>播放速率 <input aria-label="动作播放速率" type="number" min={0.05} max={8} step={0.25}
                      disabled={layer.locked} value={sourceDraft.playbackRate}
                      onChange={(change) => setSourceDraft((current) => current
                        ? { ...current, playbackRate: Number(change.target.value) }
                        : current)} /></label>
                    <label><input aria-label="循环播放源片段" type="checkbox" disabled={layer.locked}
                      checked={sourceDraft.loop}
                      onChange={(change) => setSourceDraft((current) => current
                        ? { ...current, loop: change.target.checked }
                        : current)} />循环</label>
                    <label><input aria-label="倒放源片段" type="checkbox" disabled={layer.locked}
                      checked={sourceDraft.reverse}
                      onChange={(change) => setSourceDraft((current) => current
                        ? { ...current, reverse: change.target.checked }
                        : current)} />倒放</label>
                    <Button disabled={layer.locked} onClick={applySourceDraft}>应用</Button>
                    <Button variant="secondary" onClick={() => setSourceDraft(null)}>取消</Button>
                    <Button variant="secondary" disabled={layer.locked} onClick={resetSourceDraft}>恢复默认</Button>
                  </div>
                : null}
              {!baked && blendDraft?.eventId === event.id
                ? <div className="character-action-range-fields" data-testid="character-action-blend-fields">
                    <label>混合
                      <select aria-label="动作混合模式" disabled={layer.locked}
                        value={blendDraft.blendMode ?? 'override'}
                        onChange={(change) => setBlendDraft((current) => current
                          ? { ...current, blendMode: change.target.value as 'override' | 'additive' }
                          : current)}>
                        <option value="override">覆盖</option>
                        <option value="additive">附加</option>
                      </select>
                    </label>
                    <label>权重 <input aria-label="动作权重" type="number" min={0} max={1} step={0.05}
                      disabled={layer.locked} value={blendDraft.weight}
                      onChange={(change) => setBlendDraft((current) => current
                        ? { ...current, weight: Number(change.target.value) }
                        : current)} /></label>
                    <label>优先级 <input aria-label="动作优先级" type="number" min={-32} max={32} step={1}
                      disabled={layer.locked} value={blendDraft.priority}
                      onChange={(change) => setBlendDraft((current) => current
                        ? { ...current, priority: Number(change.target.value) }
                        : current)} /></label>
                    <label>渐入（毫秒） <input aria-label="动作渐入时长" type="number" min={0} step={1}
                      disabled={layer.locked} value={blendDraft.fadeInMs}
                      onChange={(change) => setBlendDraft((current) => current
                        ? { ...current, fadeInMs: Number(change.target.value) }
                        : current)} /></label>
                    <label>渐出（毫秒） <input aria-label="动作渐出时长" type="number" min={0} step={1}
                      disabled={layer.locked} value={blendDraft.fadeOutMs}
                      onChange={(change) => setBlendDraft((current) => current
                        ? { ...current, fadeOutMs: Number(change.target.value) }
                        : current)} /></label>
                    <label>作用部件
                      <select multiple size={4} aria-label="动作作用部件" disabled={layer.locked || blendPartOptions.length === 0}
                        value={blendDraft.partIds}
                        onChange={(change) => setBlendDraft((current) => current
                          ? { ...current, partIds: [...change.target.selectedOptions].map((option) => option.value) }
                          : current)}>
                        {blendPartOptions.map((part) => <option key={part.id} value={part.id}>{part.name}</option>)}
                      </select>
                    </label>
                    <label>作用骨骼
                      <select multiple size={4} aria-label="动作作用骨骼" disabled={layer.locked || blendBoneOptions.length === 0}
                        value={blendDraft.boneIds}
                        onChange={(change) => setBlendDraft((current) => current
                          ? { ...current, boneIds: [...change.target.selectedOptions].map((option) => option.value) }
                          : current)}>
                        {blendBoneOptions.map((bone) => <option key={bone.id} value={bone.id}>{bone.name}</option>)}
                      </select>
                    </label>
                    <label>作用属性
                      <select multiple size={4} aria-label="动作作用属性" disabled={layer.locked}
                        value={blendDraft.properties}
                        onChange={(change) => setBlendDraft((current) => current
                          ? { ...current, properties: [...change.target.selectedOptions].map((option) => option.value as AnimationProperty) }
                          : current)}>
                        {ACTION_PROPERTY_OPTIONS.map((entry) => (
                          <option key={entry.property} value={entry.property}>{entry.label}</option>
                        ))}
                      </select>
                    </label>
                    <Button disabled={layer.locked} onClick={applyBlendDraft}>应用</Button>
                    <Button variant="secondary" onClick={() => setBlendDraft(null)}>取消</Button>
                  </div>
                : null}
            </li>;
          })}
        </ul>
      </div> : null}
      {error ? <p className="expression-at-time-error" role="alert">{error}</p> : null}
    </section>
  );
}
