import { isAutomaticSpeechDisabled, speechPerformanceMotion, speechStepChanges } from '../models/speechPerformance';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveDialogueVoice } from '../selectors/dialogue-voice';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, resolveExportFrameAuthoringTime, TIMELINE_FPS } from '../timeline/frame-grid';
import { listLayerGenesisFaceResources } from './CharacterAppearanceService';

interface FaceOutputScope {
  layerId?: string;
  range?: { startMs: number; endMs: number };
  /** PNG/atlas uses a Shot-local grid; full-project video uses a single grid. */
  shotLocalClock?: boolean;
  fps?: number;
}

function* representativeFrames(first: number, last: number, speakingPeriodMs: number, fps: number): Generator<number> {
  // Between authored changes, a full speech cycle on the actual frame grid
  // sees both phases regardless of the clip's phase at the cut. Allow one
  // extra sample so a zero-opacity endpoint can't hide the rest of a fade.
  // Sample both ends for fades in either direction; never walk a long hold.
  const edge = speakingPeriodMs > 0 ? exportFrameIndexAtOrAfter(speakingPeriodMs, fps) + 1 : 2;
  const leadingEnd = Math.min(last, first + edge);
  for (let index = first; index < leadingEnd; index += 1) yield index;
  for (let index = Math.max(leadingEnd, last - edge); index < last; index += 1) yield index;
}

/** Inspect actual output frames near state/voice changes, not dormant definitions. */
export function countGenesisOutputFaces(project: Project, shots: readonly Shot[], scope: FaceOutputScope = {}): number {
  const fps = scope.fps ?? TIMELINE_FPS;
  const shown = new Set<string>();
  let projectOffset = 0;
  for (const shot of shots) {
    const offset = scope.shotLocalClock ? 0 : projectOffset;
    projectOffset += shot.durationMs;
    const sources = new Map(shot.layers.flatMap(layer => {
      if (layer.source.kind !== 'character' || (scope.layerId && scope.layerId !== layer.id)) return [];
      const { characterId } = layer.source;
      const groups = listLayerGenesisFaceResources(project, layer);
      const keys = new Map(groups.map(({ sourceAssetId }) => [sourceAssetId, characterId + ':' + sourceAssetId]));
      return keys.size ? [[layer.id, keys] as const] : [];
    }));
    const remaining = new Set([...sources.values()].flatMap(keys => [...keys.values()]).filter(key => !shown.has(key)));
    if (!remaining.size) continue;
    const start = Math.max(0, scope.range?.startMs ?? 0);
    const end = Math.min(shot.durationMs, scope.range?.endMs ?? shot.durationMs);
    if (!(end > start)) continue;
    const changes = new Set([start]);
    const add = (time: number) => { if (time > start && time < end) changes.add(time); };
    for (const event of shot.timelineEvents) {
      if (event.type !== 'visibility' && !sources.has(event.layerId)) continue;
      if (!['expression', 'visibility', 'opacity', 'mouth-cue', 'mouth-pose', 'character-action'].includes(event.type)) continue;
      add(event.startMs); add(event.endMs);
    }
    for (const layer of shot.layers) for (const track of layer.shotMotion?.tracks ?? []) {
      if (track.property === 'appearance.visible' || track.property === 'appearance.opacity') {
        for (const key of track.keys) add(key.timeMs);
      }
    }
    const speakingWindows = shot.dialogues.flatMap(line => {
      const voice = resolveDialogueVoice(shot, line, id => project.assets.find(asset => asset.id === id));
      if (line.audioClipId && !voice) return [];
      const { startMs, endMs } = voice ?? line;
      add(startMs); add(endMs);
      for (const time of speechStepChanges(line, voice)) add(time);
      return isAutomaticSpeechDisabled(line) ? [] : [{ startMs, endMs, periodMs: speechPerformanceMotion(line.speechPerformance, line.speechArrangement).periodMs }];
    });
    const times = [...changes].sort((a, b) => a - b);
    for (const [i, first] of times.entries()) {
      if (!remaining.size) break;
      const until = times[i + 1] ?? end;
      const speakingPeriodMs = speakingWindows.reduce((longest, window) =>
        window.startMs < until && window.endMs > first ? Math.max(longest, window.periodMs) : longest, 0);
      const firstFrame = exportFrameIndexAtOrAfter(offset + first, fps);
      const lastFrame = exportFrameIndexAtOrAfter(offset + until, fps);
      for (const index of representativeFrames(firstFrame, lastFrame, speakingPeriodMs, fps)) {
        if (!remaining.size) break;
        const time = exportFrameTimeMs(index, fps) - offset;
        const frame = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, time, project, {
          graphicFrameTimeMs: resolveExportFrameAuthoringTime(time, shot.durationMs),
        }));
        for (const layer of frame.layers) {
          const source = sources.get(layer.id);
          if (!source || !layer.visible || layer.opacity <= 0 || layer.characterAction) continue;
          // Use drawable Parts, not merely the nominated face: a face Part
          // can be hidden and an independent mouth and expression can coexist.
          try {
            const visual = resolveLayerVisualParts(project, shot, layer, frame.timeMs, undefined, { collectCandidates: false });
            for (const part of visual.parts) {
              const group = part.assetId && source.get(part.assetId);
              if (!group || part.visible === false || (part.opacity ?? 1) <= 0) continue;
              shown.add(group);
              remaining.delete(group);
            }
          } catch { /* Optional summary: do not alter formal export eligibility. */ }
        }
      }
    }
  }
  return shown.size;
}
