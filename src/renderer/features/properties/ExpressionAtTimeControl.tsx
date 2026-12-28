import { useEffect, useState } from 'react';
import {
  characterHasMouthOpenVisual,
  evaluateShotAtTime,
  resolveEffectiveMouthCue,
  resolveTimelineFrameTime,
  type ExpressionEvent,
  type Layer,
  type MouthCueEvent,
  type MouthCueState,
  type Project,
  type Shot,
} from '../../../domain';
import { listCharacterTalkingSources } from '../../../domain/selectors/characterFaceSource';
import { thumbnailStateFromResponse } from '../assets/AssetCard';
import { GraphicFacePreview } from '../characters/GraphicFacePicker';
import { formatTimecode } from '../timeline/timeGeometry';
import { timelineUiStore, useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { ExpressionToneControl } from './ExpressionToneControl';
import { expressionAuthoringStore } from './expressionAuthoringStore';

interface ExpressionAtTimeControlProps {
  project: Project;
  projectRoot: string;
  shot: Shot;
  layer: Layer;
}

/** The selected Character occurrence's compact, time-based Expression editor. */
export function ExpressionAtTimeControl({
  project,
  projectRoot,
  shot,
  layer,
}: ExpressionAtTimeControlProps): React.JSX.Element | null {
  const currentTimeMs = useTimelineCurrentTime();
  const [error, setError] = useState('');
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : null;
  const character = characterId
    ? project.characters.find((candidate) => candidate.id === characterId)
    : null;
  const expressions =
    character && (character.mode !== 'adaptive-parts' || Boolean(character.faceBinding))
      ? (character.expressions ?? [])
      : [];
  const timeMs = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const validTime =
    Number.isFinite(currentTimeMs) &&
    currentTimeMs >= 0 &&
    currentTimeMs < shot.durationMs &&
    timeMs < shot.durationMs;
  const activeExpressionId = evaluateShotAtTime(shot, currentTimeMs, project)
    .layers.find((candidate) => candidate.id === layer.id)?.currentExpressionId;
  const activeExpression = expressions.find(
    (expression) => expression.id === activeExpressionId,
  );
  const events = shot.timelineEvents
    .filter((event): event is ExpressionEvent =>
      event.type === 'expression' && event.layerId === layer.id,
    )
    .sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id));
  const assets = expressions
    .map((expression) => project.assets.find((asset) => asset.id === expression.assetId))
    .filter((asset) => asset?.kind === 'image');
  const assetKeys = assets.map((asset) => `${asset!.id}:${asset!.sha256 ?? ''}`).join('|');

  useEffect(() => {
    if (typeof window === 'undefined' || !window.pandaStage?.assets) return undefined;
    let active = true;
    void Promise.all(
      assets.map(async (asset) => {
        if (!asset) return null;
        try {
          const response = await window.pandaStage.assets.readThumbnail({
            projectRoot,
            assetId: asset.id,
            sha256: asset.sha256,
          });
          const state = thumbnailStateFromResponse(response);
          return state.status === 'ready' ? [asset.id, state.dataUrl] as const : null;
        } catch {
          return null;
        }
      }),
    ).then((results) => {
      if (active) setThumbnails(Object.fromEntries(results.filter((result) => result !== null)));
    });
    return () => { active = false; };
  }, [assetKeys, projectRoot]);

  if (
    !character ||
    (character.mode === 'adaptive-parts' && !character.faceBinding)
  ) {
    return null;
  }

  const hasMouthOpenVisual = characterHasMouthOpenVisual(project, character);
  const effectiveMouthCue = resolveEffectiveMouthCue(shot, layer.id, currentTimeMs);
  const mouthCueEvents = shot.timelineEvents
    .filter(
      (event): event is MouthCueEvent =>
        event.type === 'mouth-cue' && event.layerId === layer.id,
    )
    .sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id));

  const apply = (expressionId: string): void => {
    const result = expressionAuthoringStore.setAtCurrentTime(expressionId);
    setError(result.ok ? '' : result.error ?? '无法设置表情切换。');
  };
  const remove = (eventId: string): void => {
    const result = expressionAuthoringStore.delete(eventId);
    setError(result.ok ? '' : result.error ?? '无法删除表情切换。');
  };
  const applyMouthCue = (state: MouthCueState): void => {
    const result = expressionAuthoringStore.setMouthCueAtCurrentTime(state);
    setError(result.ok ? '' : result.error ?? '无法设置嘴型。');
  };
  const removeMouthCue = (eventId: string): void => {
    const result = expressionAuthoringStore.deleteMouthCue(eventId);
    setError(result.ok ? '' : result.error ?? '无法删除嘴型。');
  };

  return (
    <section className="expression-at-time" data-testid="expression-at-time">
      <div className="expression-at-time-heading">
        <h3>表情</h3>
        <time>{formatTimecode(currentTimeMs)}</time>
      </div>
      <p className="expression-at-time-active">
        当前：<strong>{activeExpression?.name ?? '无可用表情'}</strong>
      </p>
      <div aria-label="在当前时间切换表情" className="expression-at-time-choices" role="group">
        {expressions.map((expression) => (
          <button
            key={expression.id}
            aria-pressed={activeExpressionId === expression.id}
            className="expression-at-time-choice"
            data-expression-id={expression.id}
            disabled={layer.locked || !validTime}
            onClick={() => apply(expression.id)}
            type="button"
          >
            {expression.visualSource ? (
              <GraphicFacePreview source={expression.visualSource} label={expression.name} />
            ) : expression.assetId && thumbnails[expression.assetId] ? (
              <img alt="" src={thumbnails[expression.assetId]} />
            ) : (
              <span aria-hidden="true" className="expression-at-time-placeholder">表情</span>
            )}
            <span>{expression.name}</span>
          </button>
        ))}
      </div>
      {validTime && character.mode !== 'single-image' && (
        <ExpressionToneControl key={shot.id + '/' + layer.id} project={project} layer={layer}
          shotId={shot.id} timeMs={timeMs} activeId={activeExpressionId ?? undefined} />
      )}
      {!validTime ? <p className="expression-at-time-note">请把播放头移到镜头内。</p> : null}
      {events.length > 0 ? (
        <div className="expression-at-time-events">
          <h4>切换点</h4>
          <ul>
            {events.map((event) => {
              const name = expressions.find((candidate) => candidate.id === event.expressionId)?.name ?? '未知表情';
              return (
                <li key={event.id}>
                  <button
                    aria-label={`前往 ${formatTimecode(event.startMs)} 的 ${name}`}
                    className="expression-at-time-seek"
                    data-current={String(event.startMs === timeMs)}
                    onClick={() => timelineUiStore.seek(event.startMs, shot.durationMs)}
                    type="button"
                  >
                    <time>{formatTimecode(event.startMs)}</time>
                    <span>{name}</span>
                  </button>
                  <button
                    aria-label={`删除 ${formatTimecode(event.startMs)} 的 ${name} 切换`}
                    className="expression-at-time-delete"
                    disabled={layer.locked}
                    onClick={() => remove(event.id)}
                    type="button"
                  >删除</button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {hasMouthOpenVisual || listCharacterTalkingSources(character).length > 0 ? (
        <div className="mouth-cue-at-time" data-testid="mouth-cue-at-time">
          <div className="mouth-cue-at-time-row" role="group" aria-label="嘴型">
            <span className="mouth-cue-at-time-label">嘴型</span>
            <div className="mouth-cue-at-time-actions">
              <button
                aria-pressed={effectiveMouthCue === 'rest'}
                className="expression-at-time-choice mouth-cue-choice"
                data-testid="mouth-cue-rest-button"
                disabled={layer.locked || !validTime}
                onClick={() => applyMouthCue('rest')}
                type="button"
              >闭合</button>
              {hasMouthOpenVisual ? <button
                aria-pressed={effectiveMouthCue === 'open'}
                className="expression-at-time-choice mouth-cue-choice"
                data-testid="mouth-cue-open-button"
                disabled={layer.locked || !validTime}
                onClick={() => applyMouthCue('open')}
                type="button"
              >张开</button> : null}
            </div>
          </div>
          {mouthCueEvents.length > 0 ? (
            <ul className="mouth-cue-event-list" aria-label="嘴型切换点">
              {mouthCueEvents.map((event) => {
                const label = event.state === 'open' ? '张开' : '闭合';
                return (
                  <li key={event.id}>
                    <button
                      aria-label={`前往 ${formatTimecode(event.startMs)} 的嘴型${label}`}
                      className="expression-at-time-seek"
                      data-current={String(event.startMs === timeMs)}
                      onClick={() => timelineUiStore.seek(event.startMs, shot.durationMs)}
                      type="button"
                    >
                      <time>{formatTimecode(event.startMs)}</time>
                      <span>{label}</span>
                    </button>
                    <button
                      aria-label={`删除 ${formatTimecode(event.startMs)} 的嘴型${label}`}
                      className="expression-at-time-delete"
                      disabled={layer.locked}
                      onClick={() => removeMouthCue(event.id)}
                      type="button"
                    >删除</button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
      {error ? <p className="expression-at-time-error" role="alert">{error}</p> : null}
    </section>
  );
}
