import { CreativeIntentAddButton, CreativeIntentMarker, type CreativeIntentTarget } from './CreativeIntentEditor';
import { useState, type ReactNode } from 'react';
import { Music2, Volume2 } from 'lucide-react';
import type { AudioClip, Project, StandaloneAudioRole } from '../../../domain';
import {
  ASSET_DRAG_MIME,
  isCurrentAssetBrowserDrop,
  parseAssetDropPayload,
} from '../assets/AssetDropPayload';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { audioClipStore } from '../../stores/audioClipStore';
import { StandaloneAudioClip } from './StandaloneAudioClip';
import { clampTime, pxToTime, timeToPx } from './timeGeometry';
import { collectShotSnapCandidates, resolveTimelineSnap } from './timelineSnapping';
import { timelineUiStore } from './timelineUiStore';

export function standaloneAudioDrop(
  serialized: string,
  clientX: number,
  contentLeft: number,
  pixelsPerMs: number,
  durationMs: number,
  snap?: {
    readonly project: Project;
    readonly shotId: string;
    readonly snapEnabled: boolean;
    readonly bypassAuxSnap?: boolean;
  },
): { assetId: string; startMs: number; guideTimeMs?: number | null } {
  const payload = parseAssetDropPayload(serialized);
  if (payload.type !== 'audio') throw new Error('请拖入音频素材。');
  if (pixelsPerMs <= 0) throw new Error('时间轴尚未就绪，请重试。');
  const rawStartMs = Math.round(clampTime(pxToTime(clientX - contentLeft, pixelsPerMs), durationMs));
  if (snap?.snapEnabled && !snap.bypassAuxSnap) {
    const shot = snap.project.shots.find((s) => s.id === snap.shotId);
    if (shot) {
      const hit = resolveTimelineSnap({
        targetTimeMs: rawStartMs,
        pixelsPerMs,
        durationMs: shot.durationMs,
        candidates: collectShotSnapCandidates({
          shot,
          playheadMs: timelineUiStore.getSnapshot().currentTimeMs,
          includePlayhead: true,
          includeKeys: true,
          includeClipEdges: true,
          includeTicks: false,
        }),
      });
      if (hit) {
        return {
          assetId: payload.assetId,
          startMs: Math.round(clampTime(hit.snappedTimeMs, durationMs)),
          guideTimeMs: hit.guideTimeMs,
        };
      }
    }
  }
  return snap
    ? { assetId: payload.assetId, startMs: rawStartMs, guideTimeMs: null }
    : { assetId: payload.assetId, startMs: rawStartMs };
}

export function StandaloneAudioLane({
  role,
  project,
  shotId,
  trackWidth,
  pixelsPerMs,
  selectedClipId,
  waveformFor,
  suspended = false,
  onOpenInspector,
  openIntentEditor,
}: {
  role: StandaloneAudioRole;
  project: Project;
  shotId: string;
  trackWidth: number;
  pixelsPerMs: number;
  selectedClipId: string | null;
  waveformFor?: (clip: AudioClip) => ReactNode;
  suspended?: boolean;
  onOpenInspector?: () => void;
  openIntentEditor?: (target: CreativeIntentTarget) => void;
}): React.JSX.Element {
  const [hover, setHover] = useState(false);
  const [dropPreview, setDropPreview] = useState<{ startMs: number; widthMs: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shot = project.shots.find((candidate) => candidate.id === shotId)!;
  const clips = shot.audioClips.filter((clip) => clip.role === role);
  const intents = shot.creativeIntents?.filter(intent => intent.kind === role) ?? [];
  const title = role === 'sfx' ? '音效' : 'BGM';
  const Icon = role === 'sfx' ? Volume2 : Music2;

  const clearHover = () => {
    setHover(false);
    setDropPreview(null);
    timelineUiStore.setSnapGuideTimeMs(null);
  };

  return (
    <>
    <div
      className="timeline-lane timeline-audio-lane standalone-audio-lane"
      data-testid={`timeline-${role}-track`}
      data-track-kind={role}
    >
      <span className="timeline-lane-label" data-track-label={role}>
        <Icon aria-hidden="true" className="timeline-lane-icon" size={16} />
        <span className="timeline-lane-label-text">{title}</span>
        {openIntentEditor ? <CreativeIntentAddButton kind={role} disabled={suspended} onClick={() => openIntentEditor({ kind: role })} /> : null}
      </span>
      <div
        className="timeline-lane-content"
        data-drop-active={String(hover)}
        style={{ width: trackWidth }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(ASSET_DRAG_MIME)) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = 'copy';
          setHover(true);
          if (pixelsPerMs > 0) {
            const rawStart = Math.round(
              clampTime(
                pxToTime(event.clientX - event.currentTarget.getBoundingClientRect().left, pixelsPerMs),
                shot.durationMs,
              ),
            );
            const uiState = timelineUiStore.getSnapshot();
            let startMs = rawStart;
            if (uiState.snapEnabled && !event.altKey) {
              const hit = resolveTimelineSnap({
                targetTimeMs: rawStart,
                pixelsPerMs,
                durationMs: shot.durationMs,
                candidates: collectShotSnapCandidates({
                  shot,
                  playheadMs: uiState.currentTimeMs,
                  includePlayhead: true,
                  includeKeys: true,
                  includeClipEdges: true,
                  includeTicks: false,
                }),
              });
              if (hit) {
                startMs = Math.round(hit.snappedTimeMs);
                timelineUiStore.setSnapGuideTimeMs(hit.guideTimeMs);
              } else {
                timelineUiStore.setSnapGuideTimeMs(null);
              }
            }
            const defaultSpan = Math.min(1_500, Math.max(200, shot.durationMs - startMs));
            setDropPreview({ startMs, widthMs: defaultSpan });
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            clearHover();
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
          clearHover();
          try {
            const snapshot = editorProjectStore.getSnapshot();
            const instanceId = editorProjectStore.getProjectInstanceId();
            const target =
              snapshot && instanceId !== null && shotStore.getCurrentShotId() === shotId
                ? {
                    projectId: snapshot.project.id,
                    projectInstanceId: instanceId,
                    projectRevision: snapshot.revision,
                    shotId,
                  }
                : null;
            if (!isCurrentAssetBrowserDrop(event.dataTransfer, target)) {
              throw new Error('素材拖放已过期，请从当前镜头重新拖入。');
            }
            const drop = standaloneAudioDrop(
              event.dataTransfer.getData(ASSET_DRAG_MIME),
              event.clientX,
              event.currentTarget.getBoundingClientRect().left,
              pixelsPerMs,
              shot.durationMs,
              {
                project: snapshot!.project,
                shotId,
                snapEnabled: timelineUiStore.getSnapshot().snapEnabled,
                bypassAuxSnap: event.altKey,
              },
            );
            audioClipStore.create(drop.assetId, role, drop.startMs);
            setError(null);
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : '音频添加失败。');
          }
        }}
      >
        {clips.map((clip) => (
          <StandaloneAudioClip
            key={clip.id}
            clip={clip}
            displayName={project.assets.find((asset) => asset.id === clip.assetId)?.name ?? clip.name}
            shotId={shotId}
            pixelsPerMs={pixelsPerMs}
            selected={clip.id === selectedClipId}
            waveform={waveformFor?.(clip)}
            suspended={suspended}
            onOpenInspector={onOpenInspector}
          />
        ))}
        {dropPreview ? (
          <div
            aria-hidden="true"
            className="pending-dialogue-drop-preview"
            data-testid={`timeline-${role}-drop-preview`}
            data-start-ms={dropPreview.startMs}
            style={{
              left: timeToPx(dropPreview.startMs, pixelsPerMs),
              width: Math.max(16, timeToPx(dropPreview.widthMs, pixelsPerMs)),
            }}
          />
        ) : null}
        {clips.length === 0 ? <span className="timeline-audio-empty">拖入{title}</span> : null}
        {error ? (
          <span role="alert" className="standalone-audio-drop-error">
            {error}
          </span>
        ) : null}
      </div>
    </div>
    {openIntentEditor && intents.length ? <div className="timeline-lane creative-intent-lane">
      <span className="timeline-lane-label"><span className="timeline-lane-label-text">待绑定{title}</span></span>
      <div className="timeline-lane-content" style={{ width: trackWidth }}>
        {intents.map(intent => <CreativeIntentMarker key={intent.id} intent={intent} disabled={suspended}
          pixelsPerMs={pixelsPerMs} onClick={() => openIntentEditor({ id: intent.id })} />)}
      </div>
    </div> : null}
    </>
  );
}
