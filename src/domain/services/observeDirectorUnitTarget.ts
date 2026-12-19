import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { Shot } from '../models/shot';
import type { Project } from '../models/project';
import type { DirectorUnitRevision } from '../../shared/desktop-automation-revision-api';

export function observeDirectorUnitTarget(project: Project, input: DirectorUnitRevision) {
  const { shotId, target } = input;
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || shot.sharedSceneLink) throw new Error('Requires an unshared, explicitly identified local Shot.');
  if (target.kind === 'shot-title') return shot.name;
  if (target.kind === 'dialogue-text') {
    const line = shot.dialogues.find(line => line.id === target.dialogueId);
    if (!line) throw new Error('The protected dialogue target is not in this Shot.');
    if (line.audioClipId || line.preparedAudio || shot.dialogueAnchors?.some(anchor => anchor.dialogueId === line.id)) {
      throw new Error('Use the existing linked voice and dialogue workflow before revising this line.');
    }
    return line.text;
  }
  const { active } = observeRootFrame(project, shot, target);
  return JSON.stringify({ x: active.x, y: active.y, scaleX: active.scaleX, scaleY: active.scaleY,
    rotationDeg: active.rotationDeg, opacity: active.opacity, visible: active.visible });
}

function observeRootFrame(project: Project, shot: Shot, target: Extract<DirectorUnitRevision['target'], { kind: 'root-key' }>) {
  const layer = shot.layers.find(layer => layer.id === target.layerId);
  if (!layer || target.timeMs >= shot.durationMs) throw new Error('A real layer and playable frame are required.');
  if (layer.source.kind !== 'asset' && layer.source.kind !== 'character' ||
      shot.layers.some(entry => entry.parentLayerId === layer.id || entry.parentKeys?.some(key => key.parentLayerId === layer.id)) ||
      layer.parentLayerId || layer.parentKeys?.length || shot.camera?.mode && shot.camera.mode !== 'static' ||
      shot.camera?.autoFraming || shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'motion' && anchor.target.layerId === layer.id)) {
    throw new Error('Parented, camera-linked, or anchored edits require separate impact review.');
  }
  if (layer.maskTargets?.length) throw new Error('Coverage mask edits require separate impact review.');
  const active = evaluateShotAtTime(shot, target.timeMs, project).layers.find(entry => entry.id === layer.id);
  if (!active) throw new Error('The selected layer has no formal pose at this frame.');
  return { layer, active };
}

/** A native same-value upsert is a no-op only for an existing authored key.
 * Bind proof to that root property and its curve, not sibling frame values. */
export function observeDirectorRootTrackEvidence(project: Project, input: DirectorUnitRevision): string | undefined {
  const { shotId, target } = input;
  if (target.kind !== 'root-key') return undefined;
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || shot.sharedSceneLink) return undefined;
  const { layer, active } = observeRootFrame(project, shot, target);
  const track = layer.shotMotion?.tracks.find(row => row.target.kind === 'layer' &&
    row.target.layerId === layer.id && row.property === target.property);
  const selected = input.candidates.find(candidate => candidate.id === input.select);
  if (!track || !selected || typeof selected.value !== 'number' ||
      !track.keys.some(key => key.timeMs === target.timeMs && key.value === selected.value)) return undefined;
  const axis = { 'transform.offsetX': 'x', 'transform.offsetY': 'y', 'transform.rotationDeg': 'rotationDeg',
    'transform.scaleX': 'scaleX', 'transform.scaleY': 'scaleY' } as const;
  const key = axis[target.property];
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([shotId, target, layer.source, layer[key], active[key], track]))));
}
