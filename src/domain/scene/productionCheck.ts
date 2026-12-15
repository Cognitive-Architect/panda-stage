import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluateExportPreparationSupport } from '../export-preparation';
import type { ExportPreparationCameraMode } from '../../shared/export-preparation-types';
import { ProjectSchema, type Project } from '../models/project';
import { resolveDialogueVoice } from '../selectors/dialogue-voice';

type Finding = {
  severity: 'error' | 'review' | 'pending';
  code: string;
  message: string;
  shotId?: string;
  targetId?: string;
  timeMs?: number;
  path?: string[];
  nextStep?: string;
  location?: string;
};

/** Inspect the authored snapshot without writing, playing media or inferring visual intent. */
export function inspectProductionCheck(project: Project, shotId?: string, options?: {
  expectedVisible?: { timeMs: number; layerIds: readonly string[] };
  exportSupport?: { kind: 'video' | 'images'; cameraMode?: ExportPreparationCameraMode };
}): { findings: Finding[]; stateChecksCompleted: boolean } {
  const result = ProjectSchema.safeParse(project);
  const findings: Finding[] = [];
  if (!result.success) {
    for (const issue of result.error.issues) {
      const [root, index, collection, itemIndex] = issue.path;
      const shot = root === 'shots' && typeof index === 'number' ? project.shots[index] : undefined;
      if (shotId && shot && shot.id !== shotId) continue;
      const items = collection === 'layers' ? shot?.layers : collection === 'dialogues' ? shot?.dialogues
        : collection === 'timelineEvents' ? shot?.timelineEvents : collection === 'audioClips' ? shot?.audioClips : undefined;
      const targetId = typeof itemIndex === 'number' ? items?.[itemIndex]?.id : undefined;
      findings.push({ severity: 'error', code: 'PROJECT_SCHEMA', message: issue.message,
        shotId: shot?.id, targetId, path: issue.path.map(String) });
    }
    // Do not run state checks on data that failed the formal schema.
    return { findings, stateChecksCompleted: false };
  }

  const characters = new Map(project.characters.map(character => [character.id, character]));
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  for (const shot of project.shots) {
    if (shotId && shot.id !== shotId) continue;
    for (const layer of shot.layers) {
      if (layer.visualPlaceholder ||
          (layer.source.kind === 'character' && characters.get(layer.source.characterId)?.appearanceStatus === 'placeholder')) {
        findings.push({ severity: 'pending', code: 'PLACEHOLDER_VISUAL', shotId: shot.id, targetId: layer.id,
          message: 'The layer still uses a placeholder appearance.' });
      }
    }
    for (const dialogue of shot.dialogues) {
      if (dialogue.audioClipId === undefined) {
        findings.push({ severity: 'pending', code: dialogue.preparedAudio ? 'VOICE_NOT_ATTACHED' : 'UNVOICED_DIALOGUE',
          shotId: shot.id, targetId: dialogue.id, timeMs: dialogue.startMs,
          message: dialogue.preparedAudio ? 'Prepared voice is not attached to a timeline clip.' : 'No voice clip is attached; silence may be intentional.' });
        continue;
      }
      const voice = resolveDialogueVoice(shot, dialogue, id => assets.get(id));
      if (voice && voice.endMs < voice.clip.endMs) {
        findings.push({ severity: 'review', code: 'VOICE_SOURCE_ENDS_EARLY',
          shotId: shot.id, targetId: dialogue.id, timeMs: voice.endMs,
          message: 'The recording ends before the clip does. Check whether the remaining silence is intentional.' });
      }
    }
    for (const intent of shot.creativeIntents ?? []) {
      findings.push({ severity: 'pending', code: 'PENDING_ARRANGEMENT', shotId: shot.id, targetId: intent.id,
        message: 'An authored arrangement intent is still pending.' });
    }
  }
  const selected = shotId ? project.shots.find(shot => shot.id === shotId) : undefined;
  if (options?.expectedVisible && selected) {
    const { timeMs, layerIds } = options.expectedVisible;
    const evaluated = evaluateShotAtTime(selected, timeMs, project);
    for (const targetId of new Set(layerIds)) {
      const layer = evaluated.layers.find(item => item.id === targetId);
      if (layer?.visible && !layer.control && layer.opacity > 0) continue;
      findings.push({ severity: 'review', code: 'EXPECTED_LAYER_NOT_DRAWN', shotId, targetId, timeMs,
        message: !layer ? 'The requested layer is not present in the evaluated Shot.'
          : 'The requested layer is hidden, transparent or does not draw at this time.',
        nextStep: 'Check the authored layer state and the actual frame before changing the Shot.' });
    }
  }
  if (options?.exportSupport) {
    const { kind, cameraMode = 'static' } = options.exportSupport;
    for (const issue of evaluateExportPreparationSupport(selected ? { ...project, shots: [selected] } : project,
      cameraMode, { imagesOnly: kind === 'images', workbench: true })) {
      findings.push({ severity: issue.code === 'INVALID_PROJECT' ? 'error' : 'review',
        code: issue.code, location: issue.location, shotId, message: issue.problem, nextStep: issue.nextStep });
    }
  }
  return { findings, stateChecksCompleted: true };
}
