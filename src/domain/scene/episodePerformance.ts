import type { EpisodeCompileMixedSheet } from '../../shared/episode-compile-sheet';
import { MAX_MOUTH_POSE_ANALYSIS_MS, type MouthPoseAnalysisResponse } from '../../shared/mouth-pose-analysis-api';
import { planCameraMotionPreset } from '../camera-motion-presets';
import type { Dialogue, Project, Shot } from '../models';
import { recordingPermission } from '../models/eventSound';
import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { newRecordingVoiceProfileHash } from '../selectors/dialogueVoiceProfile';
import { resolveDialogueVoice } from '../selectors/dialogue-voice';
import { DialogueService } from '../services/DialogueService';
import {
  DEFAULT_MOUTH_POSE_MODE,
  buildUnifiedRecordingSpeechSteps,
  resolveStoryMouthException,
  segmentsToSpeechSteps,
  type MouthPoseRuleMode,
  type PendingMouthAnalysisEntry,
} from '../services/MouthPoseRuleService';
import { preserveShotTakes, forkShotTakeSet } from '../services/ShotTakeService';
import { lastValidFrameTime } from '../timeline/frame-grid';
import type { ScriptPerformancePlan } from './scriptPerformancePlanner';
import { stableReceiptJson } from './stable-receipt-json';

export type AcousticSegments = Readonly<Record<number, MouthPoseAnalysisResponse>>;
export type SpeechLevels = Readonly<Record<number, readonly { timeMs: number; level: number }[]>>;
type Direction = NonNullable<EpisodeCompileMixedSheet['shots'][number]['performance']>;

function ordinarySpeech(line: Dialogue) {
  return line.characterId && !isAutomaticSpeechDisabled(line) && !line.speechArrangement &&
    !line.speechPerformance && !line.speechHeadPartIds && !line.voiceSplice && !line.isPunchline && !line.speechSteps;
}

function planCamera(project: Project, shot: Shot, direction: Direction): Shot['camera'] {
  if (!direction.camera) return shot.camera;
  if (shot.camera || shot.direction) throw Error('已有导演运镜，请勿重复指定。');
  if (direction.camera === 'still') return { mode: 'static', keys: [] };
  const last = lastValidFrameTime(shot.durationMs);
  const suggested = direction.camera === 'slow-push' || direction.mode === 'continuous' ? last
    : direction.camera === 'punch' ? 250 : direction.camera === 'setup' ? 1500 : 750;
  const manual: Shot = { ...shot, camera: { mode: 'manual', keys: [] } };
  const { keysToWrite } = planCameraMotionPreset({ ...project, shots: [manual] }, shot.id, {
    preset: 'push-in', startTimeMs: 0, durationMs: direction.durationMs ?? Math.min(suggested, last),
    amplitude: direction.zoom,
  });
  return { mode: 'manual', keys: [...keysToWrite] };
}

function lineRequiresExplicitMouth(
  row: EpisodeCompileMixedSheet['shots'][number],
  line: Dialogue,
  block: ScriptPerformancePlan['blocks'][number],
  ordinal: number | undefined,
  speakerLayerId: string | undefined,
): boolean {
  return (row.requirements ?? []).some((req) => {
    if (!req.required) return false;
    if (req.kind === 'speech') {
      const target = req.edit?.line;
      if (!target) return true;
      return typeof target === 'string' ? target === line.id : target.ordinal === ordinal;
    }
    if (req.kind === 'mouth') {
      const target = req.edit?.layer;
      if (!target) return true;
      if (req.edit!.timeMs < line.startMs || req.edit!.timeMs >= line.endMs) return false;
      const layerId = typeof target === 'string' ? target : 'cast' in target
        ? block.scene.cast.find(member => member.index === target.cast)?.layerId
        : block.scene.props.find(prop => prop.index === target.prop)?.layerId;
      return !!layerId && layerId === speakerLayerId;
    }
    return false;
  });
}

/** Only newly created shots, before Genesis captures its editable baseline. */
export function applyEpisodePerformance(plan: ScriptPerformancePlan, sheet: EpisodeCompileMixedSheet,
  levels: SpeechLevels | undefined, problems: { shotKey?: string; message: string }[],
  pendingMouthAnalysis?: PendingMouthAnalysisEntry[], acoustic?: AcousticSegments): ScriptPerformancePlan {
  const project = plan.candidateProject;
  if (!project || sheet.operation !== 'create') return plan;
  const rows = new Map(plan.blocks.map((block, i) => [block.scene.createdShotId, i]));
  const dialogueService = new DialogueService();
  const shots = project.shots.map(shot => {
    const index = rows.get(shot.id);
    if (index === undefined) return shot;
    const row = sheet.shots[index]!;
    const direction = row.performance ?? {};
    const mouthMode: MouthPoseRuleMode = direction.mouthMode ?? DEFAULT_MOUTH_POSE_MODE;
    if (direction.mode === 'protected') return { ...shot, preservePerformance: true as const };
    if (direction.mode === 'thought' && row.requirements?.some(r => r.kind === 'speech')) {
      problems.push({ shotKey: row.key, message: '整镜心声要求与明确说话要求冲突，请明确选择。' });
      return shot;
    }
    const block = plan.blocks[index]!;
    const protectedLayers = new Set(shot.layers.filter(l => l.locked).map(l => l.id));
    let unresolvedProtection = false;
    for (const requirement of row.requirements ?? []) {
      if (requirement.kind !== 'lock' && requirement.kind !== 'exception') continue;
      const target = requirement.kind === 'lock' ? requirement.edit?.layer : requirement.edit?.preserveLayer;
      const id = typeof target === 'string' ? target : target && ('cast' in target
        ? block.scene.cast.find(item => item.index === target.cast)?.layerId
        : block.scene.props.find(item => item.index === target.prop)?.layerId);
      if (id && shot.layers.some(l => l.id === id)) protectedLayers.add(id);
      else unresolvedProtection = true;
    }
    let camera: Shot['camera'];
    try { camera = planCamera(project, shot, direction); }
    catch (error) {
      problems.push({ shotKey: row.key, message: error instanceof Error ? error.message : '请检查推近时段。' });
      return shot;
    }
    const continuous = direction.mode === 'continuous' || shot.direction || row.requirements?.some(r =>
      r.kind === 'action' || r.kind === 'mouth' || r.kind === 'pose' || r.kind === 'keyframe') ||
      plan.blocks[index]!.performances.some(p => p.property !== 'camera' && p.property !== 'expression');
    const ordinals = new Map(plan.blocks[index]!.dialogues.map(d => [d.dialogueId, d.ordinal]));
    const dialogues = shot.dialogues.map((line): Dialogue => {
      const speaker = resolveDialogueSpeakerLayer(shot, line);
      if (unresolvedProtection || speaker && protectedLayers.has(speaker.id)) {
        if (direction.mode === 'thought' && line.characterId)
          problems.push({ shotKey: row.key, message: '心声要求与受保护的对白冲突。' });
        return line;
      }
      if (direction.mode === 'thought' && line.characterId) {
        const thought = dialogueService.applyVoiceSelection(project, line, { voiceContext: 'thought' });
        // Only an explicit, matching declaration on this new recording establishes its
        // profile. A change of performance alone preserves the prior recording identity.
        const declared = row.requirements?.some(r => r.kind === 'voice' && r.edit &&
          typeof r.edit.line !== 'string' && r.edit.line.ordinal === ordinals.get(line.id) &&
          r.edit.voiceProfileId === thought.voiceProfileId);
        return declared && line.audioClipId && line.voiceProfileId !== thought.voiceProfileId
          ? { ...thought, recordedVoiceProfileHash: newRecordingVoiceProfileHash(project, thought) } : thought;
      }
      if (resolveStoryMouthException(line).exempt) return line;
      if (!ordinarySpeech(line)) return line;
      if (!line.audioClipId) return continuous ? line : { ...line, speechSteps: { kind: 'temporary' } };
      const voice = resolveDialogueVoice(shot, line, id => project.assets.find(a => a.id === id));
      const ordinal = ordinals.get(line.id);
      const samples = ordinal !== undefined ? levels?.[ordinal] : undefined;
      if (!voice?.asset.sha256 || !voice.asset.durationMs) return line;
      const segments = mouthMode === 'acoustic' && ordinal !== undefined ? acoustic?.[ordinal] : undefined;
      const unified = segments?.length || samples?.length
        ? buildUnifiedRecordingSpeechSteps({
          sha256: voice.asset.sha256,
          durationMs: voice.asset.durationMs,
          energyLevels: samples,
          ...(segments?.length && { segments }),
          mode: mouthMode,
        })
        : undefined;
      if (unified) return continuous ? line : { ...line, speechSteps: unified };
      // When analysis ran for this batch (levels map was provided) but this
      // playable recording could not be reliably analyzed: keep audio, play
      // temporary mouth animation, and record it in the pending list.
      const requiresMouth = lineRequiresExplicitMouth(row, line, block, ordinal, speaker?.id);
      if (levels !== undefined && (!continuous || requiresMouth)) {
        pendingMouthAnalysis?.push({
          shotKey: row.key,
          shotId: shot.id,
          dialogueId: line.id,
          ...(ordinal !== undefined ? { ordinal } : {}),
          audioAssetId: voice.asset.id,
          sha256: voice.asset.sha256,
          reason: 'analysis-unavailable',
          requiresMouth,
        });
        if (continuous) return line;
        return {
          ...line,
          speechSteps: { kind: 'temporary', reason: 'analysis-unavailable', sha256: voice.asset.sha256 },
        };
      }
      return line;
    });
    return { ...shot, dialogues, ...(camera && { camera }), ...((continuous || unresolvedProtection || protectedLayers.size > 0) && { preservePerformance: true as const }) };
  });
  return { ...plan, candidateProject: { ...project, shots } };
}

function protectedShot(project: Project, shot: Shot) {
  if (project.shotFinals?.some(s => s.shotId === shot.id)) return '已定稿';
  if (shot.sharedSceneLink || shot.projectedCompositionId || shot.preservePerformance || shot.direction ||
      shot.reviewMarks?.length || shot.creativeIntents?.length || shot.storyboard?.actionPlan || shot.recurringRules?.length ||
      shot.retainedBeyondDuration || shot.timelineEvents.length || shot.effectCues?.length || shot.dialogueAnchors?.length ||
      (shot.camera && (shot.camera.mode !== 'static' || shot.camera.keys.length)) ||
      project.shotTakes?.some(s => s.shotId === shot.id)) return '保留导演安排或既有方案';
  const source = project.genesisScriptSources?.flatMap(s => s.shots.filter(item => item.shotId === shot.id));
  if (source?.some(item => item.snapshot !== stableReceiptJson(shot))) return '镜头已手修或来源无法核对';
  if (shot.layers.some(l => l.locked || l.shotMotion || l.characterPartOverrides || l.characterBoneBasePose ||
    (l.controllerValues && Object.keys(l.controllerValues).length > 0) || l.controllerUnboundRanges?.length ||
    l.controllerTracks || l.proceduralMotion || l.contactMarks || l.crowdPilot || l.parentKeys || l.creativeActionBindings ||
    l.pinWarp || l.endEffectorLocks || l.depthKeys || l.ordinaryPopShakes || l.characterAppearance ||
    !['character', 'asset'].includes(l.source.kind))) return '存在锁定、手修或动作';
  if (!shot.dialogues.length || shot.dialogues.some(l => !ordinarySpeech(l) || !resolveDialogueSpeakerLayer(shot, l) ||
      l.audioDurationMode === 'manual' || l.startMs >= l.endMs)) return '不是普通自动对白';
}

type Analyze = (data: { assetId: string; sha256: string; durationMs: number }) => Promise<MouthPoseAnalysisResponse>;

/** A recording grid is always indexed from source zero, including leading rests. */
export function recordingSpeechSteps(segments: MouthPoseAnalysisResponse, durationMs: number) {
  return segmentsToSpeechSteps(segments, durationMs);
}

/** Apply the exact preview to the reviewed snapshot; callers guard project instance and revision. */
export async function previewSpeechConversion(
  project: Project,
  shotIds: string[],
  push: boolean,
  analyze: Analyze,
  mode: MouthPoseRuleMode = DEFAULT_MOUTH_POSE_MODE,
) {
  const selected = new Set(shotIds);
  const changed: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const replacements = new Map<string, Shot>();
  const sets = [...project.shotTakes ?? []];
  const analyzed = new Map<string, NonNullable<ReturnType<typeof buildUnifiedRecordingSpeechSteps>>>();
  for (const shot of project.shots) {
    if (!selected.has(shot.id)) continue;
    const reason = protectedShot(project, shot) ?? (push && shot.camera ? '保留原机位' : undefined);
    if (reason) { skipped.push({ id: shot.id, reason }); continue; }
    const dialogues: Dialogue[] = [];
    for (const line of shot.dialogues) {
      if (!line.audioClipId) { dialogues.push({ ...line, speechSteps: { kind: 'temporary' } }); continue; }
      const voice = resolveDialogueVoice(shot, line, id => project.assets.find(a => a.id === id));
      const asset = voice?.asset;
      if (!asset?.sha256 || !asset.durationMs || asset.durationMs > MAX_MOUTH_POSE_ANALYSIS_MS ||
          recordingPermission(project, asset) === 'restricted') break;
      let steps = analyzed.get(asset.sha256);
      if (!steps) {
        const segments = await analyze({ assetId: asset.id, sha256: asset.sha256, durationMs: asset.durationMs });
        steps = buildUnifiedRecordingSpeechSteps({
          sha256: asset.sha256,
          durationMs: asset.durationMs,
          segments,
          mode,
        });
        if (!steps) break;
        analyzed.set(asset.sha256, steps);
      }
      dialogues.push({ ...line, speechSteps: steps });
    }
    if (dialogues.length !== shot.dialogues.length) {
      skipped.push({ id: shot.id, reason: '配音未能完整分析' });
      continue;
    }
    sets.push(forkShotTakeSet(shot, undefined, '阶梯对白'));
    replacements.set(shot.id, { ...shot, dialogues, ...(push && { camera: planCamera(project, shot, { camera: 'push' }) }) });
    changed.push(shot.id);
  }
  const forked = { ...project, shotTakes: sets };
  const candidate = changed.length ? preserveShotTakes(forked,
    { ...forked, shots: project.shots.map(shot => replacements.get(shot.id) ?? shot) }) : project;
  return { project: candidate, changed, skipped };
}
