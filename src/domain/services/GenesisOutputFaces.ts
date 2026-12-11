import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { projectShotDialogueVisual, MOUTH_OPEN_MS, MOUTH_FLAP_PERIOD_MS } from '../selectors/temporalRender';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { listLayerGenesisFaceResources } from './CharacterAppearanceService';

interface FaceOutputScope {
  layerId?: string;
  range?: { startMs: number; endMs: number };
}

/** Inspect the actual face drawn at state/voice transitions, not dormant
 * definitions or every frame of a long shot. The same renderer resolves
 * borrowed rigs, frozen Parts, expressions, mouth and baked concealment. */
export function countGenesisOutputFaces(project: Project, shots: readonly Shot[], scope: FaceOutputScope = {}): number {
  const shown = new Set<string>();
  for (const shot of shots) {
    const sources = new Map(shot.layers.flatMap(layer => {
      if (layer.source.kind !== 'character' || (scope.layerId && scope.layerId !== layer.id)) return [];
      const groups = listLayerGenesisFaceResources(project, layer);
      return groups.length ? [[layer.id, { characterId: layer.source.characterId, groups: new Set(groups.map(group => group.sourceAssetId)) }] as const] : [];
    }));
    if (!sources.size) continue;
    const start = Math.max(0, scope.range?.startMs ?? 0);
    const end = Math.min(shot.durationMs, scope.range?.endMs ?? shot.durationMs);
    if (end <= start) continue;
    const changes = new Set([start]);
    const add = (time: number) => { if (time >= start && time < end) changes.add(time); };
    for (const event of shot.timelineEvents) {
      // Visibility/attachment outside the selected object can still affect
      // its effective drawing; other events need only the selected owner.
      if (event.type !== 'visibility' && !sources.has(event.layerId)) continue;
      if (!['expression', 'visibility', 'mouth-cue', 'mouth-pose', 'character-action'].includes(event.type)) continue;
      add(event.startMs); add(event.endMs);
    }
    for (const layer of shot.layers) for (const track of layer.shotMotion?.tracks ?? []) {
      if (track.property === 'appearance.visible' || track.property === 'appearance.opacity') {
        for (const key of track.keys) add(key.timeMs);
      }
    }
    for (const line of shot.dialogues) {
      const clip = shot.audioClips.find(item => item.id === line.audioClipId);
      add(line.startMs); add(line.endMs);
      if (clip) { add(clip.startMs); add(clip.endMs); }
    }
    const times = [...changes].sort((a, b) => a - b);
    for (const [i, first] of times.entries()) {
      const until = times[i + 1] ?? end;
      const candidates = [first, first + MOUTH_OPEN_MS, first + MOUTH_FLAP_PERIOD_MS - 1].filter(time => time < until);
      for (const time of candidates) {
        const frame = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, time, project));
        for (const layer of frame.layers) {
          const source = sources.get(layer.id);
          if (!source || !layer.visible || layer.opacity <= 0 || layer.characterAction) continue;
          // Unavailable/unsupported draw paths still receive the real export
          // preflight's diagnostics; the optional summary is never a gate.
          try {
            const face = resolveLayerVisualParts(project, shot, layer, frame.timeMs, undefined, { collectCandidates: false }).activeFace;
            if (face?.assetId && source.groups.has(face.assetId)) shown.add(source.characterId + ':' + face.assetId);
          } catch { /* Optional summary: do not alter formal export eligibility. */ }
        }
      }
    }
  }
  return shown.size;
}
