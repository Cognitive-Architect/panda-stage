import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  resolveTimelineFrameTime,
  type CharacterActionEvent,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { isFlaGraphicDefinition, type ProjectAnimationDefinition } from '../../../domain/models/animation';
import { resolveFlaGraphicPreviewTimeline } from '../../../domain/selectors/animationSourceTimeline';
import { formatTimecode } from '../timeline/timeGeometry';
import { timelineUiStore, useTimelineUi } from '../timeline/timelineUiStore';
import { selectionStore } from '../../stores/selectionStore';
import { characterActionAuthoringStore } from '../../stores/characterActionAuthoringStore';
import { Button } from '../../ui/Button';

interface CharacterActionAtTimeControlProps {
  project: Project;
  shot: Shot;
  layer: Layer;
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
}: CharacterActionAtTimeControlProps): React.JSX.Element | null {
  const { currentTimeMs } = useTimelineUi();
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : null;
  const character = characterId ? project.characters.find((candidate) => candidate.id === characterId) : null;
  const actions = character?.actions ?? [];
  const [selectedActionId, setSelectedActionId] = useState(actions[0]?.id ?? '');
  const [editing, setEditing] = useState<{ id: string; actionId: string } | null>(null);
  const [manualRange, setManualRange] = useState<{ startMs: number; endMs: number } | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const [error, setError] = useState('');
  const startInput = useRef<HTMLInputElement>(null);
  const section = useRef<HTMLDetailsElement>(null);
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
  const selectedAction = actions.find((action) => action.id === (editing?.actionId ?? selectedActionId)) ?? actions[0]!;
  const animation = 'animationId' in selectedAction ? project.animations.find((entry) => entry.id === selectedAction.animationId) : undefined;
  const layeredDuration = 'kind' in selectedAction ? Math.max(...selectedAction.tracks.map(({ keys }) => keys.at(-1)!.timeMs)) : undefined;
  const playhead = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const { startMs, endMs } = manualRange ?? {
    startMs: playhead,
    endMs: defaultActionEnd(playhead, shot.durationMs, animation, layeredDuration),
  };
  const validRange = Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && startMs >= 0 && startMs < endMs && endMs <= shot.durationMs;

  const resetRange = (): void => {
    if (editing?.id === selectionStore.getSelectedCharacterActionId()) selectionStore.selectCharacterAction(null);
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
  };

  return (
    <details ref={section} className="right-inspector-section" data-testid="character-action-at-time">
      <summary>动作</summary>
      <div className="expression-at-time character-action-at-time">
        <div className="expression-at-time-heading">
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
            <label>开始（毫秒） <input ref={startInput} aria-label="动作开始时间" type="number" min={0} max={shot.durationMs - 1} step={1}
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
              const name = actions.find((action) => action.id === event.actionId)?.name ?? '未知动作';
              return <li key={event.id}>
                <button className="expression-at-time-seek" type="button" onClick={() => timelineUiStore.seek(event.startMs, shot.durationMs)}>
                  <time>{formatTimecode(event.startMs)}–{formatTimecode(event.endMs)}</time><span>{name}</span>
                </button>
                <button className="expression-at-time-delete" type="button" disabled={layer.locked}
                  aria-label={`编辑动作段 ${name}`} onClick={() => {
                    if (editing?.id === event.id) {
                      startInput.current?.focus();
                      return;
                    }
                    focusStartInput.current = true;
                    setEditing({ id: event.id, actionId: event.actionId });
                    setManualRange({ startMs: event.startMs, endMs: event.endMs }); setError('');
                  }}>编辑</button>
                <button className="expression-at-time-delete" type="button" disabled={layer.locked}
                  aria-label={`删除动作段 ${name}`} onClick={() => remove(event.id)}>删除</button>
              </li>;
            })}
          </ul>
        </div> : null}
        {error ? <p className="expression-at-time-error" role="alert">{error}</p> : null}
      </div>
    </details>
  );
}
