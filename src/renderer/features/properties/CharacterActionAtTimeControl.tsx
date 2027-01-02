import { AssetSequenceReference, AssetVideoReference } from '../assets/AssetVideoReference';
import { useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  characterActionInstancePivotTargets,
  characterActionSourceExtentMs,
  isCharacterActionCopySharedByOtherEvents,
  resolveTimelineFrameTime,
  upsertCharacterActionEvent,
  type CharacterAction,
  type CharacterActionEvent,
  type CharacterActionPivotTarget,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { referencePhaseStillUsable } from '../../../domain/services/ReferencePhaseSpliceService';
import { characterActionMaskBoneIds, characterActionMaskPartIds } from '../../../domain/character-action-mix';
import { BODY_MASK_PRESETS, resolveCharacterSemanticBoneSlots, resolveCharacterSemanticPartSlots, type BodyMaskPreset } from '../../../domain/character-semantic-slots';
import type { CharacterActionBlendEdit } from '../../../domain/models/character-performance-event';
import { AnimationInterpolationSchema, AnimationPropertySchema } from '../../../domain/models/animationKeys';
import { isFlaGraphicDefinition, type ProjectAnimationDefinition } from '../../../domain/models/animation';
import { resolveFlaGraphicPreviewTimeline } from '../../../domain/selectors/animationSourceTimeline';
import { formatTimecode } from '../timeline/timeGeometry';
import { timelineUiStore, useTimelineCommittedTime } from '../timeline/timelineUiStore';
import { selectionStore } from '../../stores/selectionStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from './CanvasPropertyPreview';
import { characterActionAuthoringStore } from '../../stores/characterActionAuthoringStore';
import { ArrowLeft, Clapperboard, Pencil, Trash2 } from 'lucide-react';
import { Button, DecorativeIcon, IconButton } from '../../ui';

interface CharacterActionAtTimeControlProps {
  project: Project;
  shot: Shot;
  layer: Layer;
  docked?: boolean;
  enableStageAudition?: boolean;
  suspended?: boolean;
}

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
  docked = false, enableStageAudition = false, suspended = false,
}: CharacterActionAtTimeControlProps): React.JSX.Element | null {
  const currentTimeMs = useTimelineCommittedTime();
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : null;
  const character = characterId ? project.characters.find((candidate) => candidate.id === characterId) : null;
  const allActions: readonly CharacterAction[] = character?.actions ?? [];
  // #1449: another layer's instance-scoped copy is private to that layer and
  // must never be offered here; same-layer copies stay selectable.
  const actions = allActions.filter((action) =>
    !('instanceScope' in action) || action.instanceScope?.layerId === layer.id);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [selectedActionId, setSelectedActionId] = useState(actions[0]?.id ?? '');
  const [weightDraft, setWeightDraft] = useState<number | undefined>();
  const [blendDraft, setBlendDraft] = useState<CharacterActionBlendEdit | undefined>();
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
    loopCount: number | null;
    sourceEndBehavior: 'hold' | 'release';
  } | null>(null);
  const [error, setError] = useState('');
  const startInput = useRef<HTMLInputElement>(null);
  const section = useRef<HTMLDetailsElement>(null);
  const setStagePreview = useContext(SetCanvasPropertyPreviewContext);
  const [actionQuery, setActionQuery] = useState('');
  const [auditioning, setAuditioning] = useState(false);
  const previewRef = useRef<CanvasPropertyPreview | null>(null);
  const animationFrame = useRef<number | null>(null);
  const clearStagePreview = useCallback(() => {
    if (animationFrame.current !== null) window.cancelAnimationFrame(animationFrame.current);
    animationFrame.current = null;
    const owned = previewRef.current;
    previewRef.current = null;
    if (owned) setStagePreview?.(current => current === owned ? null : current);
  }, [setStagePreview]);
  const stopAudition = () => {
    clearStagePreview();
    setAuditioning(false);
  };
  useLayoutEffect(() => {
    setAuditioning(false);
    return clearStagePreview;
  }, [project, currentTimeMs, shot.id, layer.id, suspended, enableStageAudition, clearStagePreview]);

  // Selection can arrive while the timeline owns a pointer gesture. Only an
  // explicit "edit this action" intent may pull keyboard focus into the field;
  // passive selection sync must not steal pointer capture mid-drag.
  const focusStartInput = useRef(false);
  const selectedEventId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterActionId);
  const externalEdit = useRef<string | null>(null);
  const selectedEvent = shot.timelineEvents.find((event): event is CharacterActionEvent =>
    event.type === 'character-action' && event.id === selectedEventId && event.layerId === layer.id);
  useLayoutEffect(() => {
    if (!selectedEvent) {
      if (externalEdit.current && editing?.id === externalEdit.current) {
        setEditing(null);
        setManualRange(null);
        setAdjusting(false);
      }
      externalEdit.current = null;
      return;
    }
    if (externalEdit.current !== selectedEvent.id) { setWeightDraft(undefined); setBlendDraft(undefined); }
    externalEdit.current = selectedEvent.id;
    if (section.current) section.current.open = true;
    setEditing({ id: selectedEvent.id, actionId: selectedEvent.actionId });
    setManualRange({ startMs: selectedEvent.startMs, endMs: selectedEvent.endMs });
    setError('');
  }, [selectedEvent?.id, selectedEvent?.actionId, selectedEvent?.startMs, selectedEvent?.endMs]);
  useLayoutEffect(() => {
    const requested = focusStartInput.current;
    focusStartInput.current = false;
    if (!requested || !editing) return;
    startInput.current?.focus();
  }, [editing?.id]);
  if (!character || layer.source.kind !== 'character' || actions.length === 0) return null;
  const events = shot.timelineEvents
    .filter((event): event is CharacterActionEvent => event.type === 'character-action' && event.layerId === layer.id)
    .sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id));
  const inspectedEvent = docked ? selectedEvent : undefined;
  const actionDisplayName = (action: CharacterAction | undefined): string => {
    const displayAction = action && 'kind' in action && action.instanceScope &&
      action.instanceScope.layerId !== layer.id
      ? allActions.find(candidate => candidate.id === action.originActionId)
      : action;
    return displayAction?.name ?? '未知动作';
  };
  const visibleEvents = inspectedEvent ? [inspectedEvent] : events;
  const query = actionQuery.trim().normalize('NFKC').toLocaleLowerCase();
  const filteredActions = query && enableStageAudition && !editing
    ? actions.filter(action => action.name.normalize('NFKC').toLocaleLowerCase().includes(query))
    : actions;
  const selectedAction = filteredActions.find((action) => action.id === (editing?.actionId ?? selectedActionId)) ??
    filteredActions[0] ?? actions[0]!;
  const captureSource = 'kind' in selectedAction ? selectedAction.captureSource : undefined;
  const media = captureSource?.media;
  const binding = media?.selection;
  const sameSourceProject = captureSource?.projectId === project.id;
  const captureVideo = binding?.kind === 'video' && sameSourceProject ? project.assets.find(asset =>
    asset.id === binding.assetId && asset.kind === 'video' && asset.sha256 === media?.sourceHashes[0]) : undefined;
  const captureStills = binding?.kind === 'stills' && sameSourceProject ? binding.assetIds.flatMap((id, i) => {
    const asset = project.assets.find(item => item.id === id);
    return asset?.kind === 'image' && asset.sha256 === media?.sourceHashes[i] ? [asset] : [];
  }) : [];
  const sourceShot = sameSourceProject ? project.shots.find(source => source.id === captureSource?.shotId) : undefined;
  const captureProjectRoot = editorProjectStore.getSnapshot()?.projectRoot;
  const weight = 'kind' in selectedAction ? weightDraft : undefined;
  const animation = 'animationId' in selectedAction ? project.animations.find((entry) => entry.id === selectedAction.animationId) : undefined;
  const layeredDuration = 'kind' in selectedAction ? characterActionSourceExtentMs(selectedAction) : undefined;
  const blend = 'kind' in selectedAction ? blendDraft : undefined;
  const existingBlend = events.find(event => event.id === editing?.id && event.actionId === selectedAction.id);
  const phaseEvent = events.find(event => event.id === editing?.id);
  const referencePhase = phaseEvent?.referencePhase;
  const phaseStillExact = phaseEvent && referencePhase && referencePhaseStillUsable(project, shot, phaseEvent);
  const phaseFrames = referencePhase && [referencePhase.originalStart.frame, referencePhase.originalEnd.frame] as const;
  const phaseMediaMatches = !referencePhase || [referencePhase.originalStart, referencePhase.originalEnd].every(anchor =>
    anchor.version === media?.sourceHashes[binding?.kind === 'video' ? 0 : anchor.frame]);
  const referenceViewerKey = selectedAction.id + ':' + (editing?.id ?? '');
  const authoredMask = blend?.mask !== undefined ? blend.mask : existingBlend?.mask;
  const patchBlend = (patch: CharacterActionBlendEdit) => {
    stopAudition();
    setBlendDraft(current => ({ ...current, ...patch }));
  };
  const playhead = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const { startMs, endMs } = manualRange ?? {
    startMs: playhead,
    endMs: defaultActionEnd(playhead, shot.durationMs, animation, layeredDuration),
  };
  const validRange = Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && startMs >= 0 && startMs < endMs && endMs <= shot.durationMs;

  const startAudition = (): void => {
    const scope = selectionStore.getCharacterInstanceEditScope();
    const capturedSelection = selectionStore.getCharacterInstanceSelection();
    const snapshot = editorProjectStore.getSnapshot();
    if (suspended || !setStagePreview || !scope || !snapshot || snapshot.project !== project ||
        layer.locked || !validRange || !filteredActions.length || scope.layerId !== layer.id || scope.shotId !== shot.id) return;
    try {
      const candidate = upsertCharacterActionEvent(project, shot.id, layer.id, {
        actionId: selectedAction.id, startMs, endMs, eventId: editing?.id, ...(weight === undefined ? {} : { weight }), ...(blend ? { blend } : {}),
      });
      clearStagePreview();
      setError('');
      setAuditioning(true);
      const started = performance.now();
      const windowMs = Math.max(1, endMs - startMs);
      const tick = (now: number) => {
        if (!section.current?.open || !section.current.isConnected ||
            section.current.closest('[inert], [hidden]') ||
            editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== scope.projectInstanceId ||
            shotStore.getCurrentShotId() !== shot.id || selectionStore.getCharacterInstanceEditScope() !== scope ||
            selectionStore.getCharacterInstanceSelection() !== capturedSelection ||
            timelineUiStore.getSnapshot().currentTimeMs !== currentTimeMs) {
          stopAudition();
          return;
        }
        const draft: CanvasPropertyPreview = {
          project: candidate, instance: scope.projectInstanceId, revision: snapshot.revision,
          shotId: shot.id, layerId: layer.id, timeMs: currentTimeMs,
          previewTimeMs: startMs + Math.floor(Math.max(0, now - started) % windowMs),
          characterActionScope: { instanceEdit: scope, selection: capturedSelection },
        };
        previewRef.current = draft;
        setStagePreview(draft);
        animationFrame.current = window.requestAnimationFrame(tick);
      };
      tick(started);
    } catch (cause) {
      stopAudition();
      setError(cause instanceof Error ? cause.message : '无法预览角色动作。');
    }
  };

  const resetRange = (): void => {
    stopAudition();
    if (editing?.id === selectionStore.getSelectedCharacterActionId()) selectionStore.selectCharacterAction(null);
    setEditing(null);
    setWeightDraft(undefined);
    setBlendDraft(undefined);
    setManualRange(null);
    setAdjusting(false);
    setError('');
  };
  const save = (): void => {
    stopAudition();
    const livePlayhead = resolveTimelineFrameTime(timelineUiStore.getCurrentTime(), shot.durationMs);
    const commitRange = manualRange ?? {
      startMs: livePlayhead,
      endMs: defaultActionEnd(livePlayhead, shot.durationMs, animation, layeredDuration),
    };
    const result = characterActionAuthoringStore.upsert(
      selectedAction.id,
      commitRange.startMs,
      commitRange.endMs,
      editing?.id,
      weight,
      blend,
    );
    if (result.ok) {
      if (timelineUiStore.getSnapshot().playbackActive) {
        timelineUiStore.commitVisibleTime();
      }
      resetRange();
    } else {
      setError(result.error ?? '无法设置角色动作段。');
    }
  };
  const remove = (eventId: string): void => {
    const result = characterActionAuthoringStore.delete(eventId);
    setError(result.ok ? '' : result.error ?? '无法删除角色动作段。');
    if (result.ok && editing?.id === eventId) resetRange();
  };
  const copyForInstance = (eventId: string): void => {
    const result = characterActionAuthoringStore.copyForInstance(eventId);
    setError(result.ok ? '' : result.error ?? '无法复制角色动作副本。');
  };
  const revertFromInstance = (eventId: string): void => {
    const result = characterActionAuthoringStore.revertFromInstance(eventId);
    setError(result.ok ? '' : result.error ?? '无法恢复共享角色动作。');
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
      loopCount: event.loopCount ?? null,
      sourceEndBehavior: event.sourceEndBehavior ?? 'hold' as const,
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
      loopCount: sourceDraft.loop ? sourceDraft.loopCount : null,
      sourceEndBehavior: sourceDraft.sourceEndBehavior,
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

  return (
    <details ref={section} className="right-inspector-section" data-testid="character-action-at-time"
      onToggle={event => { if (!event.currentTarget.open && auditioning) stopAudition(); }}>
      <summary>{inspectedEvent ? '动作片段' : '动作'}</summary>
      <div className="expression-at-time character-action-at-time">
        {inspectedEvent ? (
          <div className="character-part-identity" data-testid="character-action-inspector-context">
            <DecorativeIcon icon={Clapperboard} size={20} />
            <div className="character-part-identity-copy">
              <strong title={actionDisplayName(allActions.find(action => action.id === inspectedEvent.actionId))}>
                {actionDisplayName(allActions.find(action => action.id === inspectedEvent.actionId))}
              </strong>
              <span>{formatTimecode(inspectedEvent.startMs)} – {formatTimecode(inspectedEvent.endMs)}</span>
            </div>
            <IconButton aria-label="返回角色动作列表" variant="secondary"
              icon={<DecorativeIcon icon={ArrowLeft} size={14} />}
              onClick={() => {
                selectionStore.selectCharacterAction(null);
                resetRange();
                section.current?.querySelector('summary')?.focus();
              }} />
          </div>
        ) : <div className="expression-at-time-heading">
          <time>{formatTimecode(currentTimeMs)}</time>
        </div>}
        <div className="character-action-range-fields">
          {enableStageAudition && !editing && <input type="search" aria-label="查找角色动作" placeholder="查找动作"
            value={actionQuery} disabled={suspended} onChange={event => {
              stopAudition();
              setActionQuery(event.currentTarget.value);
              setError('');
            }} />}
          <select aria-label="角色动作" disabled={layer.locked || suspended || !filteredActions.length}
            value={filteredActions.length ? selectedAction.id : ''}
            onChange={(event) => {
              stopAudition();
              setBlendDraft(undefined);
              if (editing) setEditing({ ...editing, actionId: event.target.value });
              else setSelectedActionId(event.target.value);
              setError('');
            }}>
            {!filteredActions.length && <option value="">没有匹配动作</option>}
            {filteredActions.map((action) => <option key={action.id} value={action.id}>{action.name}</option>)}
          </select>
          {referencePhase && <p>{phaseStillExact ? '参考' : '历史参考（当前动作已不匹配）'}{referencePhase.stage === 'heel' ? '抬跟' : '收势'} · 原帧 {referencePhase.originalStart.frame + 1}–{referencePhase.originalEnd.frame + 1}
            {' · 原拼接时刻 '}{referencePhase.targetStartMs}–{referencePhase.targetEndMs} ms</p>}
          {captureSource && <details onToggle={event => setReferenceOpen(event.currentTarget.open)}>
            <summary>原帧依据</summary>
            <p>{sourceShot?.name ?? '历史镜头'} · 第 {captureSource.startFrame + 1}–{captureSource.endFrame + 1} 帧</p>
            {referenceOpen && media && (phaseMediaMatches && captureVideo?.kind === 'video' && captureProjectRoot
              ? <AssetVideoReference key={referenceViewerKey} asset={captureVideo} projectRoot={captureProjectRoot}
                range={phaseFrames ?? [media.firstFrame, media.lastFrame]} region={binding?.region} />
              : phaseMediaMatches && binding?.kind === 'stills' && captureStills.length === binding.assetIds.length && captureProjectRoot
                ? <AssetSequenceReference key={referenceViewerKey} assets={captureStills} projectRoot={captureProjectRoot}
                  readback={{ fps: binding.fps, range: phaseFrames ?? [media.firstFrame, media.lastFrame], region: binding.region }} />
              : <p>已记录参考第 {media.firstFrame + 1}–{media.lastFrame + 1} 帧，当前不能定位同版源画面。</p>)}
          </details>}
          {editing || adjusting ? <>
            <label>开始（毫秒） <input ref={startInput} aria-label="动作开始时间" type="number" min={0} max={shot.durationMs - 1} step={1}
              disabled={layer.locked} value={startMs} onChange={(event) => { stopAudition(); setManualRange({ startMs: Number(event.target.value), endMs }); }} /></label>
            <label>结束（毫秒） <input aria-label="动作结束时间" type="number" min={1} max={shot.durationMs} step={1}
              disabled={layer.locked} value={endMs} onChange={(event) => { stopAudition(); setManualRange({ startMs, endMs: Number(event.target.value) }); }} /></label>
          </> : null}
          {'kind' in selectedAction && (editing || adjusting) && <label>占比
            <input type="number" aria-label="动作占比（百分比）" min={0} max={100} step={1}
              disabled={layer.locked || suspended}
              value={Math.round((weight ?? (editing ? events.find(event => event.id === editing.id)?.weight : undefined) ?? 1) * 100)}
              onChange={event => {
                stopAudition();
                setWeightDraft(Math.min(100, Math.max(0, event.currentTarget.valueAsNumber || 0)) / 100);
              }} />
          </label>}
          {'kind' in selectedAction && (editing || adjusting) && character.mode === 'adaptive-parts' && <details className="character-action-blend">
            <summary>混合与范围</summary>
            <fieldset disabled={layer.locked || suspended}>
              <label>混合 <select value={blend?.blendMode ?? existingBlend?.blendMode ?? 'override'}
                onChange={event => patchBlend({ blendMode: event.currentTarget.value === 'additive' ? 'additive' : 'override' })}>
                <option value="override">覆盖</option><option value="additive">附加</option>
              </select></label>
              <label>优先级 <input type="number" min={-1000} max={1000} step={1}
                value={blend?.priority ?? existingBlend?.priority ?? 0}
                onChange={event => patchBlend({ priority: event.currentTarget.valueAsNumber || 0 })} /></label>
              {(blend?.blendMode ?? existingBlend?.blendMode) === 'additive' && <label>参考姿态（源毫秒）
                <input type="number" min={0} max={layeredDuration} step={1} placeholder="动作首帧"
                  value={(blend?.referenceTimeMs !== undefined ? blend.referenceTimeMs : existingBlend?.referenceTimeMs) ?? ''}
                  onChange={event => patchBlend({ referenceTimeMs: event.currentTarget.value === '' ? null : event.currentTarget.valueAsNumber })} />
              </label>}
              <details><summary>交叉淡化</summary>
                {([
                  ['淡入', 'fadeInMs', 'fadeInCurve'],
                  ['淡出', 'fadeOutMs', 'fadeOutCurve'],
                ] as const).map(([label, timeKey, curveKey]) => {
                  const timing = blend?.[timeKey] ?? existingBlend?.[timeKey] ?? 0;
                  const configured = blend?.[curveKey] !== undefined ? blend[curveKey] : existingBlend?.[curveKey];
                  return <div key={timeKey}>
                    <label>{label}（毫秒） <input type="number" min={0} max={shot.durationMs} step={1}
                      value={timing} onChange={event => patchBlend({ [timeKey]: event.currentTarget.valueAsNumber || 0 })} /></label>
                    {timing > 0 && <label>{label}曲线 <select value={configured?.curve ? 'custom' : configured?.interpolation ?? 'linear'}
                      onChange={event => {
                        const easing = AnimationInterpolationSchema.safeParse(event.currentTarget.value);
                        if (easing.success) patchBlend({ [curveKey]: easing.data === 'linear' ? null : { interpolation: easing.data } });
                      }}>
                      <option value="linear">线性</option><option value="ease-in">缓入</option>
                      <option value="ease-out">缓出</option><option value="ease-in-out">缓入缓出</option>
                      <option value="step">阶跃</option>{configured?.curve && <option value="custom">自定曲线</option>}
                    </select></label>}
                  </div>;
                })}
              </details>
              <label>身体区域 <select aria-label="动作身体区域" value=""
                onChange={event => {
                  const preset = event.currentTarget.value as BodyMaskPreset;
                  if (preset === 'full') { patchBlend({ mask: null }); return; }
                  const slots = BODY_MASK_PRESETS[preset];
                  if (!slots) return;
                  patchBlend({ mask: {
                    boneIds: [...resolveCharacterSemanticBoneSlots(character).values()].filter(row => slots.has(row.slot)).map(row => row.boneId),
                    partIds: [...resolveCharacterSemanticPartSlots(character).values()].filter(row => slots.has(row.slot)).map(row => row.partId),
                    includeBoneDescendants: false,
                    ...(authoredMask?.properties ? { properties: authoredMask.properties } : {}),
                  } });
                }}>
                <option value="" disabled>选择后可细调</option><option value="full">全身</option>
                <option value="leftArm">左臂</option><option value="rightArm">右臂</option>
                <option value="upperBody">上身</option><option value="lowerBody">下身</option><option value="headOnly">头部</option>
              </select></label>
              <details><summary>骨骼、部件和属性</summary>
                {(() => {
                  const bones = character.bones ?? [];
                  const boneIds = [...(characterActionMaskBoneIds(authoredMask ?? undefined, character) ?? bones.map(bone => bone.id))];
                  const partIds = [...(characterActionMaskPartIds(authoredMask ?? undefined, character) ?? character.parts.map(part => part.partId))];
                  const properties = authoredMask?.properties ?? [...AnimationPropertySchema.options];
                  const toggle = <T extends string,>(ids: readonly T[], id: T, checked: boolean) =>
                    checked ? [...ids, id] : ids.filter(item => item !== id);
                  const setTargets = (nextBones: string[], nextParts: string[]) => patchBlend({ mask: {
                    ...authoredMask, boneIds: nextBones, partIds: nextParts, includeBoneDescendants: false,
                  } });
                  const labels = ['横移', '纵移', '旋转', '横向缩放', '纵向缩放', '不透明度', '可见性'];
                  return <>
                    {bones.map(bone => <label key={bone.id}><input type="checkbox" checked={boneIds.includes(bone.id)}
                      onChange={event => setTargets(toggle(boneIds, bone.id, event.currentTarget.checked), partIds)} />{bone.name}</label>)}
                    {character.parts.map(part => <label key={part.partId}><input type="checkbox" checked={partIds.includes(part.partId)}
                      onChange={event => setTargets(boneIds, toggle(partIds, part.partId, event.currentTarget.checked))} />{part.displayName}</label>)}
                    {AnimationPropertySchema.options.map((property, index) => <label key={property}>
                      <input type="checkbox" checked={properties.includes(property)} onChange={event => patchBlend({
                        mask: { ...authoredMask, properties: toggle(properties, property, event.currentTarget.checked) },
                      })} />{labels[index]}</label>)}
                  </>;
                })()}
              </details>
            </fieldset>
          </details>}
          {enableStageAudition && <Button type="button" variant="secondary" aria-pressed={auditioning}
            disabled={suspended || layer.locked || !validRange || !filteredActions.length}
            data-testid="character-stage-action-preview" onClick={auditioning ? stopAudition : startAudition}>
            {auditioning ? '停止预览' : '舞台预览'}
          </Button>}
          <Button disabled={layer.locked || suspended || !validRange || !filteredActions.length} onClick={save}>
            {editing ? '更新' : '添加动作'}
          </Button>
          {editing || adjusting
            ? <Button variant="secondary" onClick={resetRange}>取消</Button>
            : <Button variant="secondary" disabled={layer.locked} onClick={() => setAdjusting(true)}>调整时间</Button>}
        </div>
      {visibleEvents.length > 0 ? <div className="expression-at-time-events">
        <ul aria-label="角色动作段">
          {visibleEvents.map((event) => {
            const eventAction = allActions.find((action) => action.id === event.actionId);
            const name = actionDisplayName(eventAction);
            const baked = eventAction !== undefined && !('kind' in eventAction);
            const instanceCopy = eventAction !== undefined && 'kind' in eventAction &&
              'instanceScope' in eventAction && Boolean(eventAction.instanceScope);
            const pivotTargets = instanceCopy ? pivotTargetsForEvent(event) : [];
            const copyShared = instanceCopy && sharedCopyForEvent(event);
            const pivotAction = instanceCopy ? layeredActionForEvent(event) : undefined;
            return <li key={event.id}>
              <div className="character-action-event-row">
                <button className="expression-at-time-seek" type="button" onClick={() => timelineUiStore.seek(event.startMs, shot.durationMs)}>
                  <time>{formatTimecode(event.startMs)}–{formatTimecode(event.endMs)}</time><span>{name}</span>
                </button>
                <button className="expression-at-time-delete" type="button" disabled={layer.locked}
                  aria-label={`编辑动作段 ${name}`} title="编辑动作段" onClick={() => {
                    if (editing?.id === event.id) {
                      startInput.current?.focus();
                      return;
                    }
                    focusStartInput.current = true;
                    setWeightDraft(undefined);
                    setBlendDraft(undefined);
                    setEditing({ id: event.id, actionId: event.actionId });
                    setManualRange({ startMs: event.startMs, endMs: event.endMs }); setError('');
                  }}>{docked ? <DecorativeIcon icon={Pencil} size={14} /> : '编辑'}</button>
                <button className="expression-at-time-delete" type="button" disabled={layer.locked}
                  aria-label={`删除动作段 ${name}`} title="删除动作段" onClick={() => remove(event.id)}>
                  {docked ? <DecorativeIcon icon={Trash2} size={14} /> : '删除'}
                </button>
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
                          setSourceDraft(sourceDraftForEvent(event));
                          setError('');
                        }}>
                        裁剪/变速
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
                    <label><input type="checkbox" aria-label="倒放动作" disabled={layer.locked} checked={sourceDraft.reverse}
                      onChange={change => setSourceDraft({ ...sourceDraft, reverse: change.target.checked })} />倒放</label>
                    {sourceDraft.loop && <label>循环次数 <input type="number" aria-label="循环次数（留空不限）" min={1} max={1000} step={1}
                      disabled={layer.locked} placeholder="不限" value={sourceDraft.loopCount ?? ''}
                      onChange={change => setSourceDraft({ ...sourceDraft, loopCount: change.target.valueAsNumber || null })} /></label>}
                    <label>播放结束 <select aria-label="动作播放结束行为" disabled={layer.locked} value={sourceDraft.sourceEndBehavior}
                      onChange={change => setSourceDraft({ ...sourceDraft, sourceEndBehavior: change.target.value === 'release' ? 'release' : 'hold' })}>
                      <option value="hold">保持末姿</option><option value="release">恢复底层动作</option>
                    </select></label>
                    <Button disabled={layer.locked} onClick={applySourceDraft}>应用</Button>
                    <Button variant="secondary" onClick={() => setSourceDraft(null)}>取消</Button>
                    <Button variant="secondary" disabled={layer.locked} onClick={resetSourceDraft}>恢复默认</Button>
                  </div>
                : null}
            </li>;
          })}
        </ul>
      </div> : null}
      {error ? <p className="expression-at-time-error" role="alert">{error}</p> : null}
      </div>
    </details>
  );
}
