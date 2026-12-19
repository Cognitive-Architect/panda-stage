import { evaluateShotAtTime } from '../evaluate-shot-at-time';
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
  return JSON.stringify({ x: active.x, y: active.y, scaleX: active.scaleX, scaleY: active.scaleY,
    rotationDeg: active.rotationDeg, opacity: active.opacity, visible: active.visible });
}
