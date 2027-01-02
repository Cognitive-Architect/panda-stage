import { editorialClock } from '../../domain/selectors/editorialClock';
import { editorialSourceLimits } from '../../domain/selectors/editorialTiming';
import { resolveCompositionAudioClips } from '../../domain/composition-playback';
import { resolveOccurrenceExclusiveBounds } from '../../domain/services/EditorialCueRetimeService';
import { voiceComparisonWindows } from './desktopAutomationScriptLineVoiceRevision';
import { verifyCurrentAudioPins } from '../features/dialogue/verifyCurrentAudioPins';
import type { EditorialPreviewGeometry } from '../features/shots/GenesisScriptContext';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import type { Project } from '../../domain/models/project';
import type { RecordingSteps } from '../../domain/services/DialogueService';
import {
  applyRetakeBatch,
  planRetakeBatch,
  type RetakeBatchPlan,
  type RetakeBatchResult,
} from '../../domain/services/RetakeBatchService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Retake = Extract<DesktopAutomationRendererRequest['command'], { name: 'episode.retake' }>;

/**
 * Inspect all determinable conflicts across a retake batch in one pass without
 * fail-fast or mutating the formal project (#2753).
 */
export function inspectRetakeEpisode(
  base: Project,
  command: Retake,
  checkAsset: (id: string) => void,
  decoded?: ReadonlyMap<string, number>,
  steps?: ReadonlyMap<string, RecordingSteps>,
): RetakeBatchPlan {
  return planRetakeBatch(base, command, checkAsset, decoded, steps);
}

/** Open a read-only 1x sound comparison in the existing preview transport. */
export function previewRetakeLine(snapshot: EditorProjectSnapshot, command: Retake, plan: RetakeBatchPlan,
  preview: (project: Project, shotId: string, range: 'shot' | 'project', geometry: EditorialPreviewGeometry) => boolean) {
  const row = command.lines.find(item => item.dialogueId === command.auditionDialogueId);
  const report = plan.lineReports.find(item => item.dialogueId === command.auditionDialogueId);
  if (!row || !report || report.conflicts.some(item => item.severity === 'blocker')) throw Error('所选句当前无法试听。');
  const collision = report.mouthCollisions.find(item => !command.comparisonEventId || item.eventId === command.comparisonEventId);
  if (command.comparisonEventId && !collision) throw Error('所选对照片段已变化。');
  const candidate = report.auditionable ? plan.auditionCandidateProject : plan.comparisonCandidateProject;
  if (!candidate) throw Error('换录试听已失效。');
  const { shotId, dialogueId, target } = row;
  const sources = [snapshot.project, candidate];
  const variants = sources.map((source, index) => {
    const shot = target?.kind === 'occurrence'
      ? resolveOccurrenceExclusiveBounds(source, target.sequenceId, target.occurrenceId).span.shot
      : source.shots.find(item => item.id === shotId);
    const line = shot?.dialogues.find(item => item.id === dialogueId);
    const clip = shot?.audioClips.find(item => item.id === line?.audioClipId);
    if (!shot || !clip) throw Error('找不到试听录音。');
    const project: Project = { ...source, shots: [shot], editorialSequences: undefined, activeEditorialSequenceId: undefined, shotTakes: undefined };
    const range = collision?.comparisonWindow ?? clip;
    return { id: index ? 'candidate' : 'original', label: index ? '换录' : '原版', project,
      window: { startMs: range.startMs, endMs: Math.min(shot.durationMs, range.endMs) } };
  });
  const group = command.lines.filter(l => l.shotId === shotId && !l.target &&
    plan.auditionableDialogueIds.includes(l.dialogueId)).map(l => l.dialogueId);
  const windows = !collision && group.length > 1 && !target
    ? voiceComparisonWindows(snapshot.project, undefined, shotId, group, variants) : [];
  // At a cut, audition the actual neighbouring shots on the project clock.
  // A cropped or reversed occurrence stays in its own source-time comparison.
  const spans = sources.map(source => editorialClock(source).spans.find(s => s.shot.id === shotId));
  const atCut = windows.some((w, i) => w.window.startMs === 0 || w.window.endMs === spans[i]?.shot.durationMs) &&
    spans.every(s => s && !s.reverse && s.rate === 1 && s.sourceInMs === 0 && s.sourceOutMs === s.shot.durationMs);
  for (const [i, context] of windows.entries()) {
    const variant = variants[i]!;
    variant.window = context.window;
    if (!atCut) continue;
    const source = sources[i]!;
    const span = spans[i]!;
    const clock = editorialClock(source);
    const startMs = Math.max(0, span.startMs + (context.window.startMs || -500));
    const endMs = Math.min(clock.durationMs, span.startMs + context.window.endMs +
      (context.window.endMs === span.shot.durationMs ? 500 : 0));
    variant.project = source;
    variant.window = { startMs, endMs };
    for (const adjacent of clock.spans) {
      if (adjacent.endMs <= startMs || adjacent.startMs >= endMs) continue;
      const limits = editorialSourceLimits(adjacent, startMs, endMs);
      for (const clip of resolveCompositionAudioClips(source, adjacent.shot)) {
        if (!clip.muted && clip.volume && clip.startMs < limits.sourceOutMs && clip.endMs > limits.sourceInMs)
          context.pins.push({ assetId: clip.assetId, sha256: source.assets.find(a => a.id === clip.assetId)?.sha256 });
      }
    }
  }
  const { project, window: range } = variants[1]!;
  const opened = preview(project, shotId, atCut ? 'project' : 'shot', {
    width: project.width, height: project.height, fit: 'contain', startPaused: true,
    startTimeMs: range.startMs, readOnlySource: snapshot.project,
    soundAudition: { kind: 'voice-revision', initialTakeId: 'candidate', variants, window: range,
      reason: collision?.reason ?? '原版与换录' },
    validateSoundAudition: async id => {
      const assetId = id === 'candidate' ? row.assetId : row.expectedAssetId;
      const sha256 = snapshot.project.assets.find(asset => asset.id === assetId)?.sha256;
      const pins = windows.find(w => w.id === id)?.pins ?? [{ assetId, sha256 }];
      await verifyCurrentAudioPins(snapshot, pins, window.pandaStage.assets,
        () => editorProjectStore.getSnapshot() === snapshot);
    },
  });
  if (!opened) throw Error('请先关闭占用中的预览。');
  return { dialogueId, window: range };
}

/** Build the complete revision in memory. The caller owns the single history entry. */
export function retakeEpisode(
  base: Project,
  command: Retake,
  checkAsset: (id: string) => void,
  decoded?: ReadonlyMap<string, number>,
  steps?: ReadonlyMap<string, RecordingSteps>,
): RetakeBatchResult {
  return applyRetakeBatch(base, command, checkAsset, decoded, steps);
}
