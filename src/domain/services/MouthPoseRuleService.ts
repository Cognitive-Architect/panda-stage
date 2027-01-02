import type { MouthPoseAnalysisResponse } from '../../shared/mouth-pose-analysis-api';
import { isNarratorDialogue, type Dialogue } from '../models/dialogue';
import type { MouthPoseCategory } from '../models/character';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { resolveDialogueVoice } from '../selectors/dialogue-voice';
import { ProjectSchema, tryParseProjectShotEdit } from '../models';
import type { RecordingSteps } from './DialogueService';

/**
 * Single authoritative mouth-pose generation rule shared by new-episode
 * initial voicing and retake paths (#2751).
 *
 * Legacy projects saved without `ruleVersion` keep their stored steps and
 * manual cues verbatim on reopen/upgrade.
 */
export const MOUTH_POSE_RULE_VERSION = 1 as const;
export const MOUTH_POSE_FRAME_MS = 40 as const;
export const MOUTH_POSE_ENERGY_CLOSED_RATIO = 0.23 as const;
export const MOUTH_POSE_ENERGY_WIDE_RATIO = 0.68 as const;
export const DEFAULT_MOUTH_POSE_MODE = 'energy' as const;

export type MouthPoseRuleMode = 'open-close' | 'energy' | 'acoustic';
export type MouthPoseAnalysisSegment = NonNullable<MouthPoseAnalysisResponse>[number];

export interface EnergyLevelSample {
  readonly timeMs: number;
  readonly level: number;
}

export class MouthAnalysisUnavailableError extends Error {
  readonly code = 'MOUTH_ANALYSIS_UNAVAILABLE' as const;
  constructor(
    message: string,
    readonly attemptedModes: readonly MouthPoseRuleMode[] = [],
  ) {
    super(message);
    this.name = 'MouthAnalysisUnavailableError';
  }
}

/** Bridge isolated single-frame voiced transitions while preserving rests. */
export function smoothMouthPoseCategories(
  categories: readonly MouthPoseCategory[],
): MouthPoseCategory[] {
  return categories.map((state, index) => {
    const before = categories[index - 1];
    const after = categories[index + 1];
    return state !== 'rest' && before && before === after && before !== 'rest'
      ? before
      : state;
  });
}

/**
 * Convert normalized 40ms energy samples (`level === 0` for silence/rest,
 * `0 < level <= 1` for normalized RMS relative to clip peak) into smoothed
 * mouth-pose segments using the exact same thresholds and smoothing pass as
 * `analyzeMouthPosePcm`.
 */
export function classifyEnergyLevelsToMouthSegments(
  samples: readonly EnergyLevelSample[],
  durationMs: number,
  mode: MouthPoseRuleMode = DEFAULT_MOUTH_POSE_MODE,
): MouthPoseAnalysisSegment[] {
  if (
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    !samples.length ||
    samples.length > 90_000
  ) {
    return [];
  }
  const expectedFrames = Math.ceil(durationMs / MOUTH_POSE_FRAME_MS);
  if (samples.length !== expectedFrames) return [];
  const rawStates: MouthPoseCategory[] = [];
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (sample.timeMs !== i * MOUTH_POSE_FRAME_MS || !Number.isFinite(sample.level) || sample.level < 0) {
      return [];
    }
    if (sample.level <= 0) {
      rawStates.push('rest');
    } else if (mode === 'open-close') {
      rawStates.push('open');
    } else {
      rawStates.push(
        sample.level < MOUTH_POSE_ENERGY_CLOSED_RATIO
          ? 'closed'
          : sample.level >= MOUTH_POSE_ENERGY_WIDE_RATIO
            ? 'wide'
            : 'open',
      );
    }
  }
  const smoothed = smoothMouthPoseCategories(rawStates);
  const segments: MouthPoseAnalysisSegment[] = [];
  for (let i = 0; i < smoothed.length; i++) {
    const category = smoothed[i]!;
    const endMs = Math.min(durationMs, (i + 1) * MOUTH_POSE_FRAME_MS);
    const last = segments.at(-1);
    if (last?.category === category) {
      last.endMs = endMs;
    } else {
      segments.push({ startMs: i * MOUTH_POSE_FRAME_MS, endMs, category });
    }
  }
  return segments;
}

/** Map full-source mouth segments to the 40ms stepped string (`0` / `1` / `2`). */
export function segmentsToSpeechSteps(
  segments: MouthPoseAnalysisResponse,
  durationMs: number,
): string | undefined {
  if (
    !segments?.length ||
    segments.some(
      (segment, index) =>
        segment.startMs !== (segments[index - 1]?.endMs ?? 0) ||
        segment.endMs <= segment.startMs,
    ) ||
    segments.at(-1)?.endMs !== durationMs
  ) {
    return undefined;
  }
  const steps = segments
    .map((segment) =>
      (segment.category === 'wide'
        ? '2'
        : segment.category === 'open' || segment.category === 'round'
          ? '1'
          : '0'
      ).repeat(
        Math.ceil(segment.endMs / MOUTH_POSE_FRAME_MS) -
          Math.ceil(segment.startMs / MOUTH_POSE_FRAME_MS),
      ),
    )
    .join('');
  return steps.length > 0 && steps.length <= 90_000 ? steps : undefined;
}

export interface BuildUnifiedRecordingSpeechStepsInput {
  readonly sha256: string;
  readonly durationMs: number;
  readonly mode?: MouthPoseRuleMode;
  readonly ruleVersion?: number;
  readonly segments?: MouthPoseAnalysisResponse;
  readonly energyLevels?: readonly EnergyLevelSample[];
}

/** Produce versioned, mode-tagged stepped mouth data shared across initial & retake paths. */
export function buildUnifiedRecordingSpeechSteps(
  input: BuildUnifiedRecordingSpeechStepsInput,
): RecordingSteps | undefined {
  const mode = input.mode === 'acoustic' && !input.segments ? 'energy' : input.mode ?? DEFAULT_MOUTH_POSE_MODE;
  const segments =
    input.segments !== undefined
      ? input.segments
      : input.energyLevels
        ? classifyEnergyLevelsToMouthSegments(input.energyLevels, input.durationMs, mode)
        : null;
  const steps = segmentsToSpeechSteps(segments, input.durationMs);
  if (!steps) return undefined;
  return {
    kind: 'recording',
    sha256: input.sha256,
    steps,
    mode,
    ruleVersion: input.ruleVersion ?? MOUTH_POSE_RULE_VERSION,
  };
}

export function compatibleMouthAnalysisFallbackChain(
  primaryMode: MouthPoseRuleMode,
): readonly MouthPoseRuleMode[] {
  switch (primaryMode) {
    case 'acoustic':
      return ['acoustic', 'energy', 'open-close'];
    case 'energy':
      return ['energy', 'open-close'];
    case 'open-close':
      return ['open-close'];
  }
}

export type MouthAnalysisWithFallbackResult =
  | {
      readonly ok: true;
      readonly segments: NonNullable<MouthPoseAnalysisResponse>;
      readonly modeUsed: MouthPoseRuleMode;
      readonly fellBack: boolean;
      readonly attemptedModes: readonly MouthPoseRuleMode[];
      readonly ruleVersion: typeof MOUTH_POSE_RULE_VERSION;
    }
  | {
      readonly ok: false;
      readonly attemptedModes: readonly MouthPoseRuleMode[];
    };

/** Try requested mode first; on null/error (or acoustic empty), step down compatible modes before declaring unavailable. */
export async function resolveMouthAnalysisWithFallback(
  primaryMode: MouthPoseRuleMode,
  analyze: (mode: MouthPoseRuleMode) => Promise<MouthPoseAnalysisResponse>,
): Promise<MouthAnalysisWithFallbackResult> {
  const chain = compatibleMouthAnalysisFallbackChain(primaryMode);
  const attemptedModes: MouthPoseRuleMode[] = [];
  for (const mode of chain) {
    attemptedModes.push(mode);
    try {
      const segments = await analyze(mode);
      if (segments?.length) {
        return {
          ok: true,
          segments,
          modeUsed: mode,
          fellBack: mode !== primaryMode,
          attemptedModes,
          ruleVersion: MOUTH_POSE_RULE_VERSION,
        };
      }
      // An explicit empty array from non-acoustic analysis means zero analyzable frames;
      // stepping from energy to open-close on the same silence threshold cannot invent frames.
      if (Array.isArray(segments) && mode !== 'acoustic') {
        break;
      }
    } catch {
      // Continue down compatible fallback chain.
    }
  }
  return { ok: false, attemptedModes };
}

export type StoryMouthExceptionReason =
  | 'narration'
  | 'thought'
  | 'back-facing'
  | 'occluded-mouth'
  | 'offscreen'
  | 'manual-disabled';

export interface StoryMouthExceptionResult {
  readonly exempt: boolean;
  readonly reason?: StoryMouthExceptionReason;
}

/** True when a director review mark registers intentional mouth occlusion covering the layer/time window. */
export function isMouthOccludedByReviewMark(
  shot: Shot,
  layerId: string,
  startMs: number,
  endMs: number = startMs + 1,
): boolean {
  for (const mark of shot.reviewMarks ?? []) {
    if (!mark.intentionalOcclusion?.length) continue;
    const markStart = mark.range?.startMs ?? mark.timeMs;
    const markEnd = mark.range?.endMs ?? mark.timeMs + 1;
    if (markEnd <= startMs || markStart >= endMs) continue;
    for (const registration of mark.intentionalOcclusion) {
      const picture = registration.retainedPicture;
      const targetLayer = picture?.subjectLayerId ?? registration.authoring.target.layerId;
      if (targetLayer !== layerId) continue;
      if (picture?.regionKind === 'mouth') return true;
    }
  }
  return false;
}

/** Identify director/story mouth exceptions: narration, inner thought, back-facing, occluded mouth, offscreen. */
export function resolveStoryMouthException(
  shot: Shot,
  line: Dialogue,
  speakerLayerId?: string | null,
): StoryMouthExceptionResult {
  if (isNarratorDialogue(line)) return { exempt: true, reason: 'narration' };
  if (line.voiceContext === 'thought' || line.speechPerformance === 'thought') {
    return { exempt: true, reason: 'thought' };
  }
  if (line.speechPerformance === 'back-facing') return { exempt: true, reason: 'back-facing' };
  if (line.speechPerformance === 'occluded-mouth') return { exempt: true, reason: 'occluded-mouth' };
  if (line.speechPerformance === 'offscreen') return { exempt: true, reason: 'offscreen' };
  if (line.autoSpeechDisabled) return { exempt: true, reason: 'manual-disabled' };
  const resolvedLayerId = speakerLayerId ?? resolveDialogueSpeakerLayer(shot, line)?.id ?? null;
  if (
    resolvedLayerId &&
    line.endMs > line.startMs &&
    isMouthOccludedByReviewMark(shot, resolvedLayerId, line.startMs, line.endMs)
  ) {
    return { exempt: true, reason: 'occluded-mouth' };
  }
  return { exempt: false };
}

export interface PendingMouthAnalysisEntry {
  readonly shotKey?: string;
  readonly shotId: string;
  readonly dialogueId: string;
  readonly ordinal?: number;
  readonly audioAssetId: string;
  readonly sha256: string;
  readonly reason: 'analysis-unavailable';
  readonly requiresMouth: boolean;
}

export interface SingleLineMouthFillInput {
  readonly shotId: string;
  readonly dialogueId: string;
  readonly steps: RecordingSteps;
}

/**
 * Fill mouth steps for a single pending dialogue line without touching any
 * other shot, dialogue, finalized shot, or approved performance.
 */
export function applySingleLineMouthFill(
  project: Project,
  input: SingleLineMouthFillInput,
): Project {
  const shotIndex = project.shots.findIndex((shot) => shot.id === input.shotId);
  const shot = shotIndex >= 0 ? project.shots[shotIndex] : undefined;
  if (!shot) throw new Error('找不到待补口型的镜头。');
  assertShotEditable(project, shot.id);
  const line = shot.dialogues.find((row) => row.id === input.dialogueId);
  if (!line) throw new Error('找不到待补口型的对白。');
  if (isAutomaticSpeechDisabled(line) || resolveStoryMouthException(shot, line).exempt) {
    throw new Error('该对白属于剧情例外或已关闭自动开口，不补自动口型。');
  }
  const speaker = resolveDialogueSpeakerLayer(shot, line);
  if (!speaker || speaker.locked) {
    throw new Error('说话实例未确认或已锁定，保留原演法。');
  }
  const voice = resolveDialogueVoice(shot, line, (id) => project.assets.find((asset) => asset.id === id));
  if (!voice?.asset.sha256 || !voice.asset.durationMs) {
    throw new Error('待补口型的对白缺少有效录音。');
  }
  if (
    input.steps.sha256 !== voice.asset.sha256 ||
    input.steps.steps.length !== Math.ceil(voice.asset.durationMs / MOUTH_POSE_FRAME_MS)
  ) {
    throw new Error('补算口型与当前录音版本或时长不符，请重新分析。');
  }
  const nextLine: Dialogue = {
    ...line,
    speechSteps: {
      kind: 'recording',
      sha256: input.steps.sha256,
      steps: input.steps.steps,
      ...(input.steps.mode ? { mode: input.steps.mode } : {}),
      ruleVersion: input.steps.ruleVersion ?? MOUTH_POSE_RULE_VERSION,
    },
  };
  const nextShot: Shot = {
    ...shot,
    dialogues: shot.dialogues.map((row) => (row.id === line.id ? nextLine : row)),
  };
  // Validate the updated shot against ProjectSchema while preserving exact object references for untouched shots.
  const nextShots = project.shots.slice();
  nextShots[shotIndex] = nextShot;
  const candidate = { ...project, shots: nextShots };
  return tryParseProjectShotEdit(project, candidate) ?? ProjectSchema.parse(candidate);
}
