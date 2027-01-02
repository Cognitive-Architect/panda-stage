import { applySingleLineMouthFill } from './MouthPoseRuleService';
import { isValidatedBatchSnapshot, markValidatedBatchSnapshot } from '../editor-project-edit';
import { assertShotEditable } from '../models/shotFinal';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { isAutomaticSpeechDisabled, SpeechArrangementSchema, SpeechPerformanceSchema, type SpeechArrangement } from '../models/speechPerformance';
import { contextualVoiceProfileId, newRecordingVoiceProfileHash, preserveRecordingVoiceProfile, type VoiceSelection } from '../selectors/dialogueVoiceProfile';
import { followDialogueAnchors } from './DialogueAnchorService';
import type { PrepareDialogueAudioInput, PreparedDialogueAudio } from '../models/dialogue';
import { SubtitleRevealMsSchema, SubtitleStyleOverrideSchema, type SubtitleStyleOverride } from '../models/subtitle';
import { dialogueSpeakerCandidates } from '../selectors/dialogue-speaker';
import {
  reconcileDialogueMouthPoses,
  type DialogueMouthPoseMove,
} from './mouthPoses';
import {
  DIALOGUE_SPEAKER_CHARACTER,
  DIALOGUE_SPEAKER_NARRATOR,
  ProjectSchema,
  tryParseProjectShotEdit,
  type AudioAsset,
  type AudioClip,
  type Character,
  type Dialogue,
  type DialogueSpeakerType,
  type Project,
  type Shot,
} from '../models';
import { integerFrameSpanMs } from '../timeline/frame-grid';
import { audioClipGain } from '../audio-contract';

const MIN_TIMED_DIALOGUE_DURATION_MS = 1;

export type DialogueServiceErrorCode =
  | 'SHOT_NOT_FOUND'
  | 'DIALOGUE_NOT_FOUND'
  | 'CHARACTER_NOT_FOUND'
  | 'DIALOGUE_SPEAKER_INVALID'
  | 'INVALID_DIALOGUE_TIME'
  | 'INVALID_DIALOGUE_DURATION'
  | 'INVALID_DIALOGUE_TEXT'
  | 'DIALOGUE_OVERLAP'
  | 'DIALOGUE_NO_AVAILABLE_SLOT'
  | 'DIALOGUE_BATCH_TOO_SMALL'
  | 'DIALOGUE_NOT_TIMED'
  | 'DIALOGUE_BATCH_OUT_OF_RANGE'
  | 'AUDIO_ASSET_NOT_FOUND'
  | 'AUDIO_ASSET_NOT_AUDIO'
  | 'AUDIO_ASSET_DURATION_UNAVAILABLE'
  | 'AUDIO_CLIP_NOT_FOUND'
  | 'AUDIO_CLIP_TOO_SHORT'
  | 'AUDIO_CLIP_OUT_OF_RANGE'
  | 'AUDIO_DIALOGUE_NO_ROOM'
  | 'ID_GENERATION_FAILED';

export class DialogueServiceError extends Error {
  constructor(
    readonly code: DialogueServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DialogueServiceError';
  }
}

export interface CreateDialogueInput extends VoiceSelection {
  shotId: string;
  /** Character speaker: the project Character that owns the voice. */
  characterId?: string;
  /**
   * `narrator` creates a formless narration line: no Character, no VoiceProfile,
   * and therefore no mouth/focus target. Absent means a Character dialogue.
   */
  speakerType?: DialogueSpeakerType;
  text: string;
  pointTimeMs: number;
  prepareAudio?: PrepareDialogueAudioInput;
}

export interface CreateManyDialogueInput {
  shotId: string;
  pointTimeMs: number;
  lines: ReadonlyArray<{
    characterId?: string;
    speakerType?: DialogueSpeakerType;
    text: string;
    prepareAudio?: PrepareDialogueAudioInput;
    speakerLayerId?: string | null;
  } & VoiceSelection>;
}

export interface TimedDialoguePresentation {
  autoSpeechDisabled?: boolean;
  voiceVolume?: number;
  subtitlePosition?: NonNullable<SubtitleStyleOverride['position']>;
}

function timedPresentation(existing: Pick<Dialogue, 'voiceContext' | 'subtitleLocalStyle'> | undefined, presentation: TimedDialoguePresentation | undefined) {
  return {
    ...(presentation?.autoSpeechDisabled !== undefined && existing?.voiceContext !== 'thought' ? { autoSpeechDisabled: presentation.autoSpeechDisabled } : {}),
    ...(presentation?.subtitlePosition !== undefined ? { subtitleLocalStyle: SubtitleStyleOverrideSchema.parse({
      ...existing?.subtitleLocalStyle, position: presentation.subtitlePosition,
    }) } : {}),
  };
}

export interface CreateTimedDialogueLine extends VoiceSelection {
  presentation?: TimedDialoguePresentation;
  speakerLayerId?: string | null;
  /** Optional existing formal Dialogue.id in this shot to update in place. */
  existingDialogueId?: string;
  characterId?: string;
  speakerType?: DialogueSpeakerType;
  text: string;
  startMs: number;
  endMs: number;
  audioAssetId?: string;
  /** Voice end may differ from a manual subtitle window. */
  audioEndMs?: number;
  /** For unvoiced lines, distinguish explicit duration from an estimate. */
  durationMode?: Dialogue['audioDurationMode'];
  /** Explicit source start offset in milliseconds (defaults to 0). */
  offsetMs?: number;
}

export interface CreateManyTimedDialogueInput {
  shotId: string;
  lines: ReadonlyArray<CreateTimedDialogueLine>;
}

export interface CreateManyTimedWithAudioInput {
  shotId: string;
  lines: ReadonlyArray<CreateTimedDialogueLine & { audioAssetId: string }>;
}

export interface CreateManyTimedWithAudioResult {
  project: Project;
  dialogueIds: string[];
  audioClipIds: string[];
}

export interface CreateManyTimedDialogueResult {
  project: Project;
  dialogueIds: string[];
  /** One entry per line; unvoiced dialogue has no clip identity. */
  audioClipIds: (string | null)[];
}

export interface UpdateDialogueInput extends VoiceSelection {
  shotId: string;
  dialogueId: string;
  /**
   * Switching to `narrator` clears the Character binding. Switching to
   * `character` (or supplying `characterId`) restores the full Character
   * contract, including the Character default VoiceProfile.
   */
  speakerType?: DialogueSpeakerType;
  characterId?: string;
  text?: string;
  speakerLayerId?: string;
  useAutomaticSpeaker?: boolean;
  subtitleHidden?: boolean;
  subtitleAnchorY?: number | null;
  subtitleRevealMs?: number | null;
  subtitleStyleId?: string;
  subtitleStyleInherits?: boolean;
  subtitleLocalStyle?: SubtitleStyleOverride | null;
  autoSpeechDisabled?: boolean;
  /** 'auto' clears this line's explicit performance; null reapplies the character default. */
  speechPerformance?: Dialogue['speechPerformance'] | 'auto' | null;
  audioDurationMode?: Dialogue['audioDurationMode'];
  subtitleWindow?: { startMs: number; endMs: number } | null;
}

export interface DialogueTextMatch {
  shotId: string;
  dialogueId: string;
  text: string;
  offset: number;
}

export interface DialogueTextSearch {
  query: string;
  /** Null means the entire project. */
  shotId: string | null;
}

export function* findDialogueText(project: Project, { query, shotId }: DialogueTextSearch): IterableIterator<DialogueTextMatch> {
  if (!query) return;
  for (const shot of project.shots) {
    if (shotId !== null && shot.id !== shotId) continue;
    const dialogues = [...shot.dialogues].sort((a, b) => a.startMs - b.startMs);
    for (const { id, text } of dialogues) {
      for (let offset = text.indexOf(query); offset !== -1; offset = text.indexOf(query, offset + query.length)) {
        yield { shotId: shot.id, dialogueId: id, text, offset };
      }
    }
  }
}

export interface SetDialogueTimingInput {
  shotId: string;
  dialogueId: string;
  startMs: number;
  endMs: number;
  preserveDurationMode?: boolean;
}

export interface ArrangeDialogueInput {
  shotId: string;
  dialogueId: string;
  frameSpanMs: number;
  /** Optional explicit start point used by Timeline direct manipulation. */
  startMs?: number;
}

export interface DialogueArrangementTiming {
  startMs: number;
  endMs: number;
}

export interface MoveDialogueInput {
  shotId: string;
  dialogueId: string;
  deltaMs: number;
}

export type SharedAudioClipPolicy = 'split' | 'include';

export type BatchBoundaryMode = 'reject' | 'clamp';

export interface MoveManyDialoguesInput {
  readonly shotId: string;
  readonly dialogueIds: readonly string[];
  readonly deltaMs: number;
  /** Explicit action targets already moved by the cross-type transaction. */
  readonly alreadyMovedAnchorIds?: ReadonlySet<string>;
  /**
   * How to handle an AudioClip shared with an unselected Dialogue:
   * - `'split'` (default): keep the original clip untouched for unselected
   *   dialogues and create a shifted copy for the selected dialogues.
   * - `'include'`: explicitly include the unselected dialogues that share the
   *   clip into the batch shift so they move together with one unified delta.
   */
  readonly sharedClipPolicy?: SharedAudioClipPolicy;
  /**
   * How to handle shot boundary limits:
   * - `'reject'` (default): reject deltas outside the group's legal range.
   * - `'clamp'`: clamp the single unified delta for the whole group to
   *   `[minDeltaMs, maxDeltaMs]` without per-item clamping.
   */
  readonly boundaryMode?: BatchBoundaryMode;
}

export interface DialogueBatchMoveEntry {
  readonly dialogueId: string;
  readonly characterId?: string;
  readonly speakerType?: DialogueSpeakerType;
  readonly originalStartMs: number;
  readonly originalEndMs: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly audioClipId: string | null;
  readonly audioStartMs: number | null;
  readonly audioEndMs: number | null;
  readonly includedBySharedClip: boolean;
}

export interface DialogueBatchMovePlan {
  readonly shotId: string;
  readonly requestedDeltaMs: number;
  readonly deltaMs: number;
  readonly clamped: boolean;
  readonly allowedDeltaRange: {
    readonly minDeltaMs: number;
    readonly maxDeltaMs: number;
  };
  readonly sharedClipPolicy: SharedAudioClipPolicy;
  readonly entries: readonly DialogueBatchMoveEntry[];
  readonly includedDialogueIds: readonly string[];
  readonly splitAudioClipIds: readonly string[];
  readonly earliestStartMs: number;
  readonly latestEndMs: number;
  readonly audioClipCount: number;
}

export interface ResizeDialogueInput {
  shotId: string;
  dialogueId: string;
  edge: 'start' | 'end';
  timeMs: number;
}

export type RecordingSteps = Extract<NonNullable<Dialogue['speechSteps']>, { kind: 'recording' }>;

export interface BindDialogueAudioInput {
  /** Prepared locally, never supplied by a wire command. */
  recordingSteps?: RecordingSteps;
  /** Script-line timing choices only, never an adoptable recording. */
  timingPreviewOnly?: true;
  shotId: string;
  dialogueId: string;
  assetId: string;
  sourceStartMs?: number;
  sourceEndMs?: number;
  /** Explicit verified local start for a single recording review. */
  recordingStartMs?: number;
  /** Keep the requested recording independent of manual subtitles. */
  preserveRecordingLength?: boolean;
  /** Keep the reviewed existing clip name and gain when replacing its source. */
  preserveClipSettings?: boolean;
  /** Explicit compare/adopt choice for a replacement. Omit for ordinary binding. */
  durationPolicy?: 'keep' | 'adjust';
  /** Pitch-preserving fit selected by the shot rehearsal. */
  fitPlaybackRate?: number;
}

export interface EditBoundDialogueAudioInput {
  shotId: string;
  dialogueId: string;
  startMs: number;
  sourceStartMs: number;
  sourceEndMs: number;
}

/** The edge-trim shortcut may edit one independent source occurrence only.
 * The ordinary manual timing editor remains available for deliberately linked
 * performance and cue edits. Keep this guard at the transaction boundary. */
export function canTrimBoundAudioEdges(shot: Shot, dialogueId: string): boolean {
  const dialogue = shot.dialogues.find(row => row.id === dialogueId);
  const clip = shot.audioClips.find(row => row.id === dialogue?.audioClipId);
  if (!dialogue || !clip || clip.role !== 'dialogue' || dialogue.voiceSplice ||
      clip.syncPointSourceMs !== undefined || shot.dialogueAnchors?.some(row => row.dialogueId === dialogueId)) return false;
  if (shot.dialogues.some(row => row.id !== dialogueId && (row.audioClipId === clip.id ||
      row.voiceSplice?.clips.some(part => part.id === clip.id)))) return false;
  const linkedEvents = new Set(shot.timelineEvents.filter(row => 'dialogueId' in row && row.dialogueId === dialogueId)
    .map(row => row.id));
  return !shot.effectCues?.some(cue => cue.audioClipIds.includes(clip.id) || cue.dialogueIds?.includes(dialogueId) ||
    cue.eventIds.some(id => linkedEvents.has(id)) ||
    (cue.driver.kind === 'audio' && cue.driver.id === clip.id) ||
    (cue.driver.kind === 'dialogue' && cue.driver.id === dialogueId) ||
    (cue.driver.kind === 'event' && linkedEvents.has(cue.driver.id)));
}

/** A single original recording, not a shared bound clip or one part of a splice. */
function assertRecordingEditable(shot: Shot, dialogue: Dialogue) {
  if (dialogue.speechSteps && resolveDialogueSpeakerLayer(shot, dialogue)?.locked)
    throw Error('说话实例已锁定，保留原口型和配音。');
}

function independentRecordingClip(shot: Shot, dialogue: Dialogue): AudioClip | undefined {
  const clip = shot.audioClips.find(row => row.id === dialogue.audioClipId && row.role === 'dialogue');
  return !clip || dialogue.voiceSplice || shot.dialogues.some(row => row.id !== dialogue.id &&
    (row.audioClipId === clip.id || row.voiceSplice?.clips.some(part => part.id === clip.id))) ? undefined : clip;
}

export function canMixIndependentRecording(shot: Shot, dialogue: Dialogue): boolean {
  return !shot.sharedSceneLink && !!independentRecordingClip(shot, dialogue);
}

export interface ResizeBoundAudioEndInput {
  shotId: string;
  dialogueId: string;
  endMs: number;
}

export interface BoundAudioEndRangeInput {
  shotDurationMs: number;
  dialogueEndMs: number;
  clipStartMs: number;
  clipOffsetMs: number;
  sourceDurationMs: number;
}

export interface BoundAudioEndRange {
  minimumEndMs: number;
  maximumEndMs: number;
}

/**
 * One shared legal range for both Timeline and Inspector tail controls.
 * The bound clip remains constrained by Shot, Dialogue, and available source.
 */
export function getBoundAudioEndRange(
  input: BoundAudioEndRangeInput,
): BoundAudioEndRange | null {
  const minimumEndMs = input.clipStartMs + MIN_TIMED_DIALOGUE_DURATION_MS;
  const sourceEndMs =
    input.clipStartMs +
    Math.max(0, input.sourceDurationMs - input.clipOffsetMs);
  const maximumEndMs = Math.min(
    input.shotDurationMs,
    input.dialogueEndMs,
    sourceEndMs,
  );
  return maximumEndMs < minimumEndMs
    ? null
    : { minimumEndMs, maximumEndMs };
}

export interface DialogueServiceOptions {
  /** Only the editor owning this exact immutable snapshot can opt into local Shot validation. */
  ownsValidatedSnapshot?: (project: Project) => boolean;
  createId?: () => string;
  now?: () => Date;
}

/**
 * Pure Project → Project dialogue mutation owner. Point-time and frame span are
 * supplied as plain integer milliseconds; Timeline geometry remains renderer
 * state and is never imported into the domain.
 */
export class DialogueService {
  private readonly createId: () => string;
  private readonly now: () => Date;

  private readonly ownsValidatedSnapshot?: (project: Project) => boolean;

  constructor(options: DialogueServiceOptions = {}) {
    this.ownsValidatedSnapshot = options.ownsValidatedSnapshot;
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  /** Day27 contract: newly authored Dialogue is Untimed at one captured point. */
  create(project: Project, input: CreateDialogueInput): Project {
    const shot = this.shot(project, input.shotId);
    const timeMs = this.clampTime(shot, input.pointTimeMs);
    const speaker = this.resolveNewSpeaker(project, input);
    const dialogue: Dialogue = {
      id: this.nextId(this.collectIds(project)),
      ...speaker,
      subtitleStyleId: shot.defaultSubtitleStyleId,
      subtitleStyleInherits: true,
      startMs: timeMs,
      endMs: timeMs,
      text: this.validText(input.text),
      ...(input.prepareAudio ? { preparedAudio: this.prepareSource(project, input.prepareAudio), recordedVoiceProfileHash: newRecordingVoiceProfileHash(project, speaker) } : {}),
    };
    return this.replaceShot(project, shot.id, {
      ...shot,
      dialogues: [...shot.dialogues, dialogue],
    });
  }

  /**
   * Day27 batch contract: every line shares one captured point-time and the
   * returned Project is committed by the renderer as one History command.
   * Narration and Character lines may be mixed in one batch.
   */
  createMany(project: Project, input: CreateManyDialogueInput): Project {
    if (input.lines.length === 0) return project;
    const shot = this.shot(project, input.shotId);
    const timeMs = this.clampTime(shot, input.pointTimeMs);
    const usedIds = this.collectIds(project);
    const added: Dialogue[] = input.lines.map((line) => {
      const speaker = this.resolveNewSpeaker(project, line);
      return {
        id: this.nextId(usedIds),
        ...speaker,
        ...this.explicitSpeakerTarget(shot, speaker.characterId, line.speakerLayerId),
        subtitleStyleId: shot.defaultSubtitleStyleId,
        subtitleStyleInherits: true,
        startMs: timeMs,
        endMs: timeMs,
        text: this.validText(line.text),
        ...(line.prepareAudio ? { preparedAudio: this.prepareSource(project, line.prepareAudio), recordedVoiceProfileHash: newRecordingVoiceProfileHash(project, speaker) } : {}),
      };
    });
    return this.replaceShot(project, shot.id, {
      ...shot,
      dialogues: [...shot.dialogues, ...added],
    });
  }

  /**
   * Official batch path for timed dialogue with optional real audio
   * scheduling. Preserves exact integer timing and source offset without
   * triggering one-frame placeholder extension or silent tail clamping, while
   * reusing official ID generation, speaker/audio validation, clip ownership,
   * mouth-pose reconciliation, and ProjectSchema validation.
   */
  createManyTimedWithAudio(
    project: Project,
    input: CreateManyTimedWithAudioInput,
  ): CreateManyTimedWithAudioResult {
    const output = this.createManyTimed(project, input);
    return { ...output, audioClipIds: output.audioClipIds.map((id) => id!) };
  }

  createManyTimed(
    project: Project,
    input: CreateManyTimedDialogueInput,
  ): CreateManyTimedDialogueResult {
    if (input.lines.length === 0) {
      return { project, dialogueIds: [], audioClipIds: [] };
    }
    const shot = this.shot(project, input.shotId);
    const usedIds = this.collectIds(project);
    const nextDialogues = [...shot.dialogues];
    let nextAudioClips = [...shot.audioClips];
    const dialogueIds: string[] = [];
    const audioClipIds: (string | null)[] = [];
    const updatedExistingIds = new Set<string>();
    for (const line of input.lines) {
      const text = this.validText(line.text);
      const asset = line.audioAssetId === undefined ? null : this.audioAsset(project, line.audioAssetId);
      const volume = line.presentation?.voiceVolume;
      if (volume !== undefined && (!asset || !Number.isFinite(volume) || volume < 0 || volume > 2)) {
        throw new DialogueServiceError('INVALID_DIALOGUE_TIME', '对白音量必须绑定录音，并在 0–2 之间。');
      }
      const startMs = this.validInteger(line.startMs, '对白开始时间');
      const endMs = this.validInteger(line.endMs, '对白结束时间');
      if (startMs < 0 || endMs > shot.durationMs) {
        throw new DialogueServiceError(
          'INVALID_DIALOGUE_TIME',
          `对白时间区间 ${startMs}–${endMs}ms 超出镜头范围（0–${shot.durationMs}ms）。`,
        );
      }
      const durationMs = endMs - startMs;
      if (durationMs < MIN_TIMED_DIALOGUE_DURATION_MS) {
        throw new DialogueServiceError(
          'INVALID_DIALOGUE_DURATION',
          '对白结束时间必须晚于开始时间。',
        );
      }
      const offsetMs = line.offsetMs ?? 0;
      const audioEndMs = line.audioEndMs ?? line.endMs;
      if (asset) {
        if (!Number.isSafeInteger(audioEndMs) || audioEndMs <= startMs || audioEndMs > shot.durationMs) {
          throw new DialogueServiceError('AUDIO_CLIP_OUT_OF_RANGE', '配音区间超出镜头范围。');
        }
        this.validInteger(offsetMs, '音频源起点');
        if (offsetMs < 0) {
          throw new DialogueServiceError('INVALID_DIALOGUE_TIME', '音频源起点不能为负数。');
        }
        this.assertAudioRange(asset, offsetMs, audioEndMs - startMs);
      }

      if (line.existingDialogueId !== undefined) {
        if (updatedExistingIds.has(line.existingDialogueId)) {
          throw new DialogueServiceError(
            'DIALOGUE_OVERLAP',
            `批次中重复指定了已有对白：${line.existingDialogueId}`,
          );
        }
        const existingIndex = nextDialogues.findIndex(
          (candidate) => candidate.id === line.existingDialogueId,
        );
        if (existingIndex < 0) {
          throw new DialogueServiceError(
            'DIALOGUE_NOT_FOUND',
            `找不到对白：${line.existingDialogueId}`,
          );
        }
        updatedExistingIds.add(line.existingDialogueId);
        const existing = nextDialogues[existingIndex]!;
        let updatedDialogue: Dialogue = { ...existing, ...timedPresentation(existing, line.presentation), text, startMs, endMs };
        if (line.speakerType === DIALOGUE_SPEAKER_NARRATOR) {
          updatedDialogue = this.asNarrator(updatedDialogue);
        } else {
          updatedDialogue = this.asCharacter(
            project,
            updatedDialogue,
            line.characterId,
          );
        }

        if (line.voiceContext !== undefined || line.voiceProfileId !== undefined) {
          updatedDialogue = this.applyVoiceSelection(project, updatedDialogue, line);
        }

        if (!asset) {
          if (existing.audioClipId || existing.preparedAudio) {
            throw new DialogueServiceError('INVALID_DIALOGUE_TIME', '已有配音来源，请先解除配音或明确选择录音。');
          }
          nextDialogues[existingIndex] = {
            ...updatedDialogue,
            ...this.explicitSpeakerTarget(shot, updatedDialogue.characterId, line.speakerLayerId),
            audioDurationMode: line.durationMode ?? existing.audioDurationMode ?? 'auto',
          };
          dialogueIds.push(existing.id);
          audioClipIds.push(null);
          continue;
        }

        const existingClip = existing.audioClipId
          ? nextAudioClips.find((clip) => clip.id === existing.audioClipId) ?? null
          : null;
        const existingReferences = existingClip
          ? nextDialogues.filter(
              (candidate) => candidate.audioClipId === existingClip.id,
            ).length
          : 0;
        const clipId =
          existingClip && existingReferences === 1
            ? existingClip.id
            : this.nextId(usedIds);
        const sameAsset = existingClip?.assetId === asset.id;
        if (!sameAsset || existingClip.offsetMs !== offsetMs || existingClip.startMs !== startMs ||
            existingClip.endMs !== audioEndMs) assertRecordingEditable(shot, existing);
        if (existing.speechSteps && !sameAsset)
          throw Error('阶梯对白请先通过单句配音绑定核对新录音口型。');
        const nextClip: AudioClip = {
          id: clipId,
          role: 'dialogue',
          name: sameAsset ? existingClip.name : asset.name,
          assetId: asset.id,
          startMs,
          endMs: audioEndMs,
          offsetMs,
          volume: volume ?? (sameAsset ? existingClip.volume : 1),
          ...(sameAsset && existingClip.muted !== undefined ? { muted: existingClip.muted } : {}),
        };
        nextAudioClips =
          existingClip && existingReferences === 1
            ? nextAudioClips.map((clip) =>
                clip.id === existingClip.id ? nextClip : clip,
              )
            : [...nextAudioClips, nextClip];
        delete updatedDialogue.preparedAudio;
        nextDialogues[existingIndex] = {
          ...updatedDialogue,
          ...this.explicitSpeakerTarget(shot, updatedDialogue.characterId, line.speakerLayerId),
          audioClipId: clipId,
          // Speaker and profile edits already preserve the recording evidence
          // (including explicit unknown) in asCharacter/applyVoiceSelection.
          // Never replace it with the adopted character's prospective profile
          // just because the same WAV is being scheduled again.
          recordedVoiceProfileHash: !updatedDialogue.characterId ? undefined
            : sameAsset ? updatedDialogue.recordedVoiceProfileHash
              : existing.preparedAudio?.assetId === asset.id
                ? updatedDialogue.recordedVoiceProfileHash ?? preserveRecordingVoiceProfile(project, existing)
                : newRecordingVoiceProfileHash(project, updatedDialogue),
          ...(line.durationMode === undefined ? {} : { audioDurationMode: line.durationMode }),
        };
        dialogueIds.push(existing.id);
        audioClipIds.push(clipId);
      } else {
        const speaker = this.resolveNewSpeaker(project, line);
        const dialogueId = this.nextId(usedIds);
        if (!asset) {
          nextDialogues.push({
            id: dialogueId,
            ...speaker,
            ...timedPresentation(speaker.voiceContext === 'thought' ? speaker : undefined, line.presentation),
            ...this.explicitSpeakerTarget(shot, speaker.characterId, line.speakerLayerId),
            subtitleStyleId: shot.defaultSubtitleStyleId,
            subtitleStyleInherits: true,
            audioDurationMode: line.durationMode ?? 'auto',
            startMs,
            endMs,
            text,
          });
          dialogueIds.push(dialogueId);
          audioClipIds.push(null);
          continue;
        }
        const clipId = this.nextId(usedIds);
        const nextClip: AudioClip = {
          id: clipId,
          role: 'dialogue',
          name: asset.name,
          assetId: asset.id,
          startMs,
          endMs: audioEndMs,
          offsetMs,
          volume: volume ?? 1,
        };
        const nextDialogue: Dialogue = {
          id: dialogueId,
          ...speaker,
          ...timedPresentation(speaker.voiceContext === 'thought' ? speaker : undefined, line.presentation),
          ...this.explicitSpeakerTarget(shot, speaker.characterId, line.speakerLayerId),
          subtitleStyleId: shot.defaultSubtitleStyleId,
          subtitleStyleInherits: true,
          audioDurationMode: line.durationMode ?? 'auto',
          startMs,
          endMs,
          text,
          audioClipId: clipId,
          recordedVoiceProfileHash: newRecordingVoiceProfileHash(project, speaker),
        };
        nextDialogues.push(nextDialogue);
        nextAudioClips = [...nextAudioClips, nextClip];
        dialogueIds.push(dialogueId);
        audioClipIds.push(clipId);
      }
    }

    if (JSON.stringify(nextDialogues) === JSON.stringify(shot.dialogues) &&
        JSON.stringify(nextAudioClips) === JSON.stringify(shot.audioClips)) {
      return { project, dialogueIds, audioClipIds };
    }

    const nextProject = this.replaceShot(
      project,
      shot.id,
      {
        ...shot,
        dialogues: nextDialogues,
        audioClips: nextAudioClips,
      },
      (() => {
        const moved = new Map<string, number>();
        for (const dialogueId of updatedExistingIds) {
          const previous = shot.dialogues.find(
            (dialogue) => dialogue.id === dialogueId,
          );
          const next = nextDialogues.find(
            (dialogue) => dialogue.id === dialogueId,
          );
          if (previous && next && previous.startMs !== next.startMs) {
            moved.set(dialogueId, next.startMs - previous.startMs);
          }
        }
        return moved;
      })(),
    );
    return {
      project: nextProject,
      dialogueIds,
      audioClipIds,
    };
  }

  update(project: Project, input: UpdateDialogueInput): Project {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    let next: Dialogue = dialogue;
    if (input.text !== undefined) {
      const text = this.validText(input.text);
      if (text !== next.text) next = { ...next, text };
    }
    const requestedSpeakerType =
      input.speakerType ??
      (input.characterId === undefined ? undefined : DIALOGUE_SPEAKER_CHARACTER);
    if (requestedSpeakerType === DIALOGUE_SPEAKER_NARRATOR) {
      next = this.asNarrator(next);
    } else if (requestedSpeakerType === DIALOGUE_SPEAKER_CHARACTER) {
      next = this.asCharacter(
        project,
        next,
        input.characterId ?? dialogue.characterId,
      );
    }
    if (input.voiceProfileId !== undefined || input.voiceContext !== undefined) {
      next = this.applyVoiceSelection(project, next, input);
    }
    if (input.useAutomaticSpeaker) {
      if (next.speakerLayerId !== undefined) {
        next = { ...next };
        delete next.speakerLayerId;
      }
    } else if (input.speakerLayerId !== undefined && input.speakerLayerId !== next.speakerLayerId) {
      if (!dialogueSpeakerCandidates(shot, next.characterId).some(({ id }) => id === input.speakerLayerId)) {
        throw new DialogueServiceError('DIALOGUE_SPEAKER_INVALID', '请选择当前镜头中的说话实例。');
      }
      next = { ...next, speakerLayerId: input.speakerLayerId };
    }
    if (input.subtitleHidden !== undefined && input.subtitleHidden !== (next.subtitleHidden ?? false)) {
      next = { ...next };
      if (input.subtitleHidden) next.subtitleHidden = true;
      else delete next.subtitleHidden;
    }
    if (input.subtitleStyleId !== undefined &&
      (input.subtitleStyleId !== next.subtitleStyleId || next.subtitleStyleInherits)) {
      next = { ...next, subtitleStyleId: input.subtitleStyleId };
      delete next.subtitleStyleInherits;
    }
    if (input.subtitleAnchorY !== undefined && (input.subtitleAnchorY ?? undefined) !== next.subtitleAnchorY) {
      next = { ...next };
      if (input.subtitleAnchorY === null) delete next.subtitleAnchorY;
      else next.subtitleAnchorY = input.subtitleAnchorY;
    }
    if (input.subtitleStyleInherits !== undefined && input.subtitleStyleInherits !== (next.subtitleStyleInherits ?? false)) {
      next = { ...next };
      if (input.subtitleStyleInherits) next.subtitleStyleInherits = true;
      else delete next.subtitleStyleInherits;
    }
    if (input.subtitleLocalStyle !== undefined) {
      if (input.subtitleLocalStyle === null) {
        if (next.subtitleLocalStyle) {
          next = { ...next };
          delete next.subtitleLocalStyle;
        }
      } else {
        const local = SubtitleStyleOverrideSchema.parse({ ...next.subtitleLocalStyle, ...input.subtitleLocalStyle });
        if (JSON.stringify(local) !== JSON.stringify(next.subtitleLocalStyle ?? {})) {
          next = { ...next, subtitleLocalStyle: local };
        }
      }
    }
    if (input.speechPerformance !== undefined && next.characterId) {
      const performance = input.speechPerformance === 'auto' ? undefined : input.speechPerformance === null
        ? this.character(project, next.characterId).defaultSpeechPerformance : SpeechPerformanceSchema.parse(input.speechPerformance);
      if (performance !== next.speechPerformance) {
        next = { ...next };
        if (performance === undefined) delete next.speechPerformance;
        else next.speechPerformance = performance;
      }
    }
    if (input.autoSpeechDisabled !== undefined && next.voiceContext !== 'thought' && input.autoSpeechDisabled !== (next.autoSpeechDisabled ?? false)) {
      next = { ...next };
      if (input.autoSpeechDisabled) next.autoSpeechDisabled = true;
      else delete next.autoSpeechDisabled;
    }
    if (input.audioDurationMode !== undefined && input.audioDurationMode !== next.audioDurationMode) {
      next = { ...next, audioDurationMode: input.audioDurationMode };
    }
    if (input.subtitleRevealMs !== undefined && input.subtitleRevealMs !== (next.subtitleRevealMs ?? null)) {
      next = { ...next };
      if (input.subtitleRevealMs === null) delete next.subtitleRevealMs;
      else next.subtitleRevealMs = SubtitleRevealMsSchema.parse(input.subtitleRevealMs);
    }
    if (input.subtitleWindow !== undefined) {
      if (input.subtitleWindow === null) {
        if (next.subtitleWindow) {
          next = { ...next };
          delete next.subtitleWindow;
        }
      } else {
        const window = this.validTimedWindow(shot, input.subtitleWindow.startMs, input.subtitleWindow.endMs);
        if (window.startMs !== next.subtitleWindow?.startMs || window.endMs !== next.subtitleWindow?.endMs) {
          next = { ...next, subtitleWindow: window };
        }
      }
    }
    if (next === dialogue) return project;
    return this.replaceShot(project, shot.id, {
      ...shot,
      dialogues: shot.dialogues.map((candidate) =>
        candidate.id === dialogue.id ? next : candidate,
      ),
    });
  }

  /** Change only the automatic presentation of one unambiguous, editable line. */
  setSpeechArrangement(project: Project, shotId: string, dialogueId: string, requested: SpeechArrangement | null): Project {
    assertShotEditable(project, shotId);
    const shot = this.shot(project, shotId);
    const line = this.dialogue(shot, dialogueId);
    const speaker = resolveDialogueSpeakerLayer(shot, line);
    if (shot.sharedSceneLink || !speaker || speaker.locked) throw new Error('请选择未锁定且归属明确的原镜头对白。');
    if (requested !== null && (line.speechPerformance !== undefined || isAutomaticSpeechDisabled(line))) {
      throw new Error('保留本句已有的显式演法或自动说话关闭设置。');
    }
    const arrangement = requested === null ? undefined : SpeechArrangementSchema.parse(requested);
    if (arrangement === line.speechArrangement) return project;
    const updated = { ...line };
    if (arrangement === undefined) delete updated.speechArrangement;
    else updated.speechArrangement = arrangement;
    // No timing, source or binding edit. Keep all manual mouth/face and
    // action events exactly as authored.
    return this.finish(project, { ...project, shots: project.shots.map(row => row.id === shotId
      ? { ...row, dialogues: row.dialogues.map(old => old.id === dialogueId ? updated : old) } : row) });
  }

  /** Keep source, timing, and speaker binding intact when auditioning an exclusive recording. */
  setIndependentRecordingMuted(project: Project, shotId: string, dialogueId: string, muted: boolean): Project {
    const shot = this.shot(project, shotId);
    const line = this.dialogue(shot, dialogueId);
    const clip = independentRecordingClip(shot, line);
    if (!clip) {
      throw new Error('请选择独立的原对白录音。');
    }
    if ((clip.muted ?? false) === muted) return project;
    return this.replaceShot(project, shot.id, { ...shot, audioClips: shot.audioClips.map(row =>
      row.id === clip.id ? { ...row, muted: muted ? true : undefined } : row) });
  }

  /** Post-recording mix is a shot-local clip edit, never a synthesis setting. */
  setIndependentRecordingMix(project: Project, shotId: string, dialogueId: string, mix: { volume: number; muted: boolean }): Project {
    assertShotEditable(project, shotId);
    const shot = this.shot(project, shotId);
    const line = this.dialogue(shot, dialogueId);
    const clip = independentRecordingClip(shot, line);
    if (!clip || shot.sharedSceneLink) throw new Error('请选择独立的原镜头对白录音。');
    const volume = audioClipGain(mix.volume);
    if (volume === clip.volume && mix.muted === (clip.muted ?? false)) return project;
    const updated = { ...clip, volume };
    if (mix.muted) updated.muted = true; else delete updated.muted;
    // Do not reconcile timing, mouth events or anchors when only gain changes.
    return this.finish(project, { ...project, shots: project.shots.map(row => row.id === shotId
      ? { ...row, audioClips: row.audioClips.map(old => old.id === clip.id ? updated : old) } : row) });
  }

  replaceText(project: Project, search: DialogueTextSearch, replacement: string, match?: DialogueTextMatch): Project {
    const { query, shotId } = search;
    if (!query || query === replacement || (match &&
      (!Number.isSafeInteger(match.offset) || match.offset < 0))) return project;
    let changed = false;
    const shots = project.shots.map((shot) => {
      if ((shotId !== null && shot.id !== shotId) || (match && shot.id !== match.shotId)) return shot;
      let shotChanged = false;
      const dialogues = shot.dialogues.map((dialogue) => {
        const { text } = dialogue;
        if (match && (dialogue.id !== match.dialogueId || text !== match.text ||
          !text.startsWith(query, match.offset))) return dialogue;
        if (!text.includes(query)) return dialogue;
        const replaced = match
          ? text.slice(0, match.offset) + replacement + text.slice(match.offset + query.length)
          : text.replaceAll(query, () => replacement);
        const next = this.validText(replaced);
        if (next.length > 10_000) {
          throw new DialogueServiceError('INVALID_DIALOGUE_TEXT', '替换后的台词不能超过 10000 个字符。');
        }
        if (next === text) return dialogue;
        shotChanged = true;
        return { ...dialogue, text: next };
      });
      if (!shotChanged) return shot;
      changed = true;
      return { ...shot, dialogues };
    });
    return changed ? this.finish(project, { ...project, shots }) : project;
  }

  prepareDialogueAudio(project: Project, shotId: string, dialogueId: string, source: PrepareDialogueAudioInput | null): Project {
    const shot = this.shot(project, shotId);
    const dialogue = this.dialogue(shot, dialogueId);
    if (dialogue.startMs !== dialogue.endMs || dialogue.audioClipId) {
      throw new DialogueServiceError('INVALID_DIALOGUE_DURATION', '已排轴对白请使用配音绑定。');
    }
    const preparedAudio = source ? this.prepareSource(project, source) : undefined;
    if (JSON.stringify(preparedAudio) === JSON.stringify(dialogue.preparedAudio)) return project;
    return this.replaceShot(project, shotId, {
      ...shot, dialogues: shot.dialogues.map((line) => line.id === dialogueId ? { ...line, preparedAudio,
        recordedVoiceProfileHash: preparedAudio ? (preparedAudio.assetId === line.preparedAudio?.assetId
          ? preserveRecordingVoiceProfile(project, line) : newRecordingVoiceProfileHash(project, line)) : undefined } : line),
    });
  }

  fitDialogueToVoice(project: Project, shotId: string, dialogueId: string): Project {
    const shot = this.shot(project, shotId);
    const line = this.dialogue(shot, dialogueId);
    if (!line.audioClipId) return project;
    const clip = this.audioClip(shot, line.audioClipId);
    const timing = this.validTimedWindow(shot, clip.startMs, clip.endMs);
    if (line.audioDurationMode === 'auto' && line.startMs === timing.startMs && line.endMs === timing.endMs) return project;
    return this.replaceShot(project, shotId, {
      ...shot, dialogues: shot.dialogues.map((item) => item.id === line.id
        ? { ...item, ...timing, audioDurationMode: 'auto' } : item),
    }, undefined, dialogueId);
  }

  private explicitSpeakerTarget(shot: Shot, characterId: string | undefined, speakerLayerId?: string | null) {
    if (speakerLayerId === null) return characterId ? { speakerLayerId: null } : {};
    if (speakerLayerId === undefined) return {};
    if (!dialogueSpeakerCandidates(shot, characterId).some(({ id }) => id === speakerLayerId)) {
      throw new DialogueServiceError('DIALOGUE_SPEAKER_INVALID', '请选择该角色在当前镜头里的说话实例。');
    }
    return { speakerLayerId };
  }

  private prepareSource(project: Project, input: PrepareDialogueAudioInput): PreparedDialogueAudio {
    const asset = this.audioAsset(project, input.assetId);
    const sourceStartMs = this.validInteger(input.sourceStartMs ?? 0, '配音源起点');
    const sourceEndMs = this.validInteger(input.sourceEndMs ?? asset.durationMs!, '配音源终点');
    if (sourceStartMs < 0 || sourceEndMs <= sourceStartMs) {
      throw new DialogueServiceError('INVALID_DIALOGUE_TIME', '请选择录音内有效且大于零的裁切区间。');
    }
    this.assertAudioRange(asset, sourceStartMs, sourceEndMs - sourceStartMs);
    return { assetId: asset.id, sourceStartMs, sourceEndMs };
  }

  /** Explicitly commits a positive Timed interval. */
  setTiming(project: Project, input: SetDialogueTimingInput): Project {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    const timing = this.validTimedWindow(shot, input.startMs, input.endMs);
    return this.replaceDialogueTiming(project, shot, dialogue.id, timing, input.preserveDurationMode ? dialogue.audioDurationMode : 'manual');
  }

  /**
   * Atomically binds one Ready AudioAsset to one timed Dialogue. The Dialogue
   * reference and Shot AudioClip change in one Project snapshot so the
   * renderer records exactly one History command.
   *
   * A first bind onto a still-untouched one-frame placeholder also grows that
   * placeholder — Dialogue window and clip together, in the same snapshot — to
   * the detected source duration, so a real recording is never reported as a
   * single frame.
   */
  bindAudio(project: Project, input: BindDialogueAudioInput): Project {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    this.timedDuration(dialogue);
    const asset = this.audioAsset(project, input.assetId);
    const existingClip = dialogue.audioClipId
      ? this.audioClip(shot, dialogue.audioClipId)
      : null;
    const existingReferences = existingClip
      ? shot.dialogues.filter(
          (candidate) => candidate.audioClipId === existingClip.id,
        ).length
      : 0;
    const sameAsset = existingClip?.assetId === asset.id;

    // Preserve an independently trimmed clip when the same asset is selected.
    const crop = input.sourceStartMs !== undefined || input.sourceEndMs !== undefined
      ? this.prepareSource(project, input) : undefined;
    if (!sameAsset) assertRecordingEditable(shot, dialogue);
    if (existingClip && sameAsset) {
      const bound = crop ? this.editBoundAudio(project, {
        shotId: shot.id, dialogueId: dialogue.id, startMs: input.recordingStartMs ?? existingClip.startMs,
        sourceStartMs: crop.sourceStartMs, sourceEndMs: crop.sourceEndMs,
      }) : project;
      if (input.recordingSteps && dialogue.speechSteps?.kind === 'temporary' &&
          dialogue.speechSteps.reason === 'analysis-unavailable') {
        return applySingleLineMouthFill(bound, { shotId: shot.id, dialogueId: dialogue.id, steps: input.recordingSteps });
      }
      return bound;
    }

    const steps = input.recordingSteps;
    if (steps && (steps.sha256 !== asset.sha256 || steps.steps.length !== Math.ceil(asset.durationMs! / 40)))
      throw Error('口型与录音版本不符，请重新分析。');
    if (dialogue.speechSteps && !steps && !input.timingPreviewOnly)
      throw Error('阶梯对白请通过单句配音绑定或整句换录核对新录音口型。');
    const offsetMs = crop?.sourceStartMs ?? 0;
    const assetEnd = crop?.sourceEndMs ?? asset.durationMs!;
    const rate = input.fitPlaybackRate ?? 1;
    if (!Number.isFinite(rate) || rate < 1 || rate > 1.05 || (rate !== 1 && input.durationPolicy !== 'adjust'))
      throw new DialogueServiceError('INVALID_DIALOGUE_TIME', '整镜保调加速不能超过 5%。');
    const sourceLength = Math.round((assetEnd - offsetMs) / rate);
    const previousSettings = input.preserveClipSettings ? existingClip : null;
    const volume = previousSettings?.volume ?? 1;
    const name = previousSettings?.name ?? asset.name;
    const startMs = this.validInteger(input.recordingStartMs ?? existingClip?.startMs ?? dialogue.startMs, '配音播放起点');
    if (startMs < 0) throw new DialogueServiceError('INVALID_DIALOGUE_TIME', '配音播放起点不能小于零。');
    const durationMode = input.durationPolicy === 'keep' ? 'manual' : input.durationPolicy === 'adjust' ? 'auto' : dialogue.audioDurationMode;
    if (durationMode === 'auto' && startMs + sourceLength > shot.durationMs) {
      throw new DialogueServiceError('AUDIO_DIALOGUE_NO_ROOM', '镜头放不下新配音的完整时长。请延长镜头或保留手动对白时长。');
    }
    const firstBindTiming = durationMode === 'auto'
      ? this.validTimedWindow(shot, startMs, startMs + sourceLength)
      : durationMode === 'manual' ? null : this.firstBindDialogueTiming(shot, dialogue, { ...asset, durationMs: sourceLength }, existingClip);
    const timing = firstBindTiming
      ? firstBindTiming
      // A range chosen by the author stays independent of their manual
      // subtitle duration. Do not silently trim it to the subtitle window.
      : crop || input.preserveRecordingLength ? { startMs, endMs: startMs + sourceLength }
      : this.initialAudioTiming({ ...dialogue, startMs, endMs: startMs + dialogue.endMs - dialogue.startMs },
        { ...asset, durationMs: assetEnd }, offsetMs);
    if (timing.endMs > shot.durationMs) {
      throw new DialogueServiceError('AUDIO_DIALOGUE_NO_ROOM', '新配音超出镜头范围，请裁切或延长镜头。');
    }
    this.assertAudioRange(asset, offsetMs, timing.endMs - timing.startMs);

    const clipId =
      existingClip && existingReferences === 1
        ? existingClip.id
        : this.nextId(this.collectIds(project));
    const nextClip: AudioClip = {
      id: clipId,
      role: 'dialogue',
      name,
      assetId: asset.id,
      startMs: timing.startMs,
      endMs: timing.endMs,
      offsetMs,
      volume,
      ...(previousSettings?.autoSpeedupDisabled !== undefined && { autoSpeedupDisabled: previousSettings.autoSpeedupDisabled }),
      ...(rate !== 1 && { playbackRate: rate, preservePitch: true }),
    };
    const nextAudioClips = existingClip
      ? existingReferences === 1
        ? shot.audioClips.map((clip) =>
            clip.id === existingClip.id ? nextClip : clip,
          )
        : [...shot.audioClips, nextClip]
      : [...shot.audioClips, nextClip];

    return this.replaceShot(project, shot.id, {
      ...shot,
      audioClips: nextAudioClips,
      dialogues: shot.dialogues.map((candidate) =>
        candidate.id === dialogue.id
          ? { ...candidate, ...(candidate.speechSteps && { speechSteps: steps ?? { kind: 'temporary' as const } }),
            ...(firstBindTiming ? { ...firstBindTiming, audioDurationMode: 'auto' as const } : input.durationPolicy === 'keep' ? { audioDurationMode: 'manual' as const } : {}), audioClipId: clipId, recordedVoiceProfileHash: newRecordingVoiceProfileHash(project, candidate) }
          : candidate,
      ),
    });
  }

  /**
   * Explicit Untimed → Timed action. The renderer derives frameSpanMs from
   * Day26 frameDurationMs()/snapToFrame() and passes the integer span as data.
   */
  arrange(project: Project, input: ArrangeDialogueInput): Project {
    const timing = this.getArrangementTiming(project, input);
    const shot = this.shot(project, input.shotId);
    return this.replaceDialogueTiming(project, shot, input.dialogueId, timing, 'auto');
  }

  /** Resolve an arrangement without changing Project, History, or revision. */
  getArrangementTiming(
    project: Project,
    input: ArrangeDialogueInput,
  ): DialogueArrangementTiming {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    if (dialogue.endMs !== dialogue.startMs) {
      throw new DialogueServiceError(
        'INVALID_DIALOGUE_DURATION',
        '只有未定时对白可以使用“一帧安排”。',
      );
    }
    this.validPositiveInteger(input.frameSpanMs, '默认帧时长');
    const prepared = dialogue.preparedAudio && this.prepareSource(project, dialogue.preparedAudio);
    const spanMs = prepared ? prepared.sourceEndMs - prepared.sourceStartMs : Math.min(input.frameSpanMs, shot.durationMs);
    if (prepared && (spanMs > shot.durationMs ||
      (input.startMs !== undefined && this.clampTime(shot, input.startMs) + spanMs > shot.durationMs))) {
      throw new DialogueServiceError('AUDIO_DIALOGUE_NO_ROOM', '镜头放不下完整配音。请往前安排或延长镜头。');
    }
    if (spanMs < MIN_TIMED_DIALOGUE_DURATION_MS) {
      throw new DialogueServiceError(
        'INVALID_DIALOGUE_DURATION',
        '镜头时长不足，无法安排对白。',
      );
    }
    const timing =
      input.startMs === undefined
        ? this.findFirstAvailableTiming(
            shot.dialogues.filter(
              (candidate) => candidate.id !== dialogue.id,
            ),
            dialogue.startMs,
            spanMs,
            shot.durationMs,
          )
        : this.explicitArrangementTiming(shot, input.startMs, spanMs);
    return timing;
  }

  move(project: Project, input: MoveDialogueInput): Project {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    this.validInteger(input.deltaMs, '移动量');
    const duration = this.timedDuration(dialogue);
    const startMs = Math.min(
      Math.max(dialogue.startMs + input.deltaMs, 0),
      shot.durationMs - duration,
    );
    const timing = { startMs, endMs: startMs + duration };
    return this.replaceMovedDialogueTiming(
      project,
      shot,
      dialogue.id,
      timing,
      startMs - dialogue.startMs,
    );
  }

  /**
   * Validates a batch shift of timed Dialogues (and bound AudioClips) from the
   * original Shot snapshot without mutating Project. Uses a single unified
   * delta for the entire group so adjacent lines never cause false intermediate
   * collisions and relative spacing is always preserved.
   */
  planMoveMany(
    project: Project,
    input: MoveManyDialoguesInput,
  ): DialogueBatchMovePlan {
    const shot = this.shot(project, input.shotId);
    this.validInteger(input.deltaMs, '移动量');
    const requestedIds = [...new Set(input.dialogueIds)];
    if (requestedIds.length < 1) {
      throw new DialogueServiceError(
        'DIALOGUE_BATCH_TOO_SMALL',
        '至少选择一条对白才能移动。',
      );
    }

    const sharedClipPolicy: SharedAudioClipPolicy =
      input.sharedClipPolicy ?? 'split';
    const boundaryMode: BatchBoundaryMode = input.boundaryMode ?? 'reject';

    const requestedDialogues = requestedIds.map((dialogueId) =>
      this.dialogue(shot, dialogueId),
    );
    const requestedSet = new Set(requestedIds);

    const referencedClipIds = new Set<string>();
    for (const dialogue of requestedDialogues) {
      if (dialogue.audioClipId) referencedClipIds.add(dialogue.audioClipId);
    }

    const includedDialogueIds: string[] = [];
    const splitAudioClipIds: string[] = [];
    const effectiveIds = new Set(requestedIds);

    for (const clipId of referencedClipIds) {
      const unselectedSharing = shot.dialogues.filter(
        (candidate) =>
          candidate.audioClipId === clipId && !requestedSet.has(candidate.id),
      );
      if (unselectedSharing.length === 0) continue;
      if (sharedClipPolicy === 'include') {
        for (const candidate of unselectedSharing) {
          if (!effectiveIds.has(candidate.id)) {
            effectiveIds.add(candidate.id);
            includedDialogueIds.push(candidate.id);
          }
        }
      } else {
        splitAudioClipIds.push(clipId);
      }
    }

    const effectiveDialogues = shot.dialogues.filter((candidate) =>
      effectiveIds.has(candidate.id),
    );
    for (const dialogue of effectiveDialogues) {
      if (dialogue.endMs <= dialogue.startMs) {
        throw new DialogueServiceError(
          'DIALOGUE_NOT_TIMED',
          `「${this.dialogueLabel(project, dialogue)}」还没有确定时长，不能整体移动。`,
        );
      }
    }

    // Validate all referenced audio clips once and compute group delta bounds.
    const clipsById = new Map<string, AudioClip>();
    let minDeltaMs = Number.NEGATIVE_INFINITY;
    let maxDeltaMs = Number.POSITIVE_INFINITY;
    for (const dialogue of effectiveDialogues) {
      minDeltaMs = Math.max(minDeltaMs, -dialogue.startMs);
      maxDeltaMs = Math.min(maxDeltaMs, shot.durationMs - dialogue.endMs);
      if (!dialogue.audioClipId) continue;
      if (!clipsById.has(dialogue.audioClipId)) {
        const clip = this.audioClip(shot, dialogue.audioClipId);
        const asset = this.audioAsset(project, clip.assetId);
        this.assertAudioRange(asset, clip.offsetMs, clip.endMs - clip.startMs);
        clipsById.set(clip.id, clip);
        minDeltaMs = Math.max(minDeltaMs, -clip.startMs);
        maxDeltaMs = Math.min(maxDeltaMs, shot.durationMs - clip.endMs);
      }
    }

    const effectiveDeltaMs =
      boundaryMode === 'clamp'
        ? Math.min(Math.max(input.deltaMs, minDeltaMs), maxDeltaMs)
        : input.deltaMs;
    const clamped = effectiveDeltaMs !== input.deltaMs;

    const direction = input.deltaMs < 0 ? '向前' : '向后';
    const deltaLabel = this.formatDeltaSeconds(input.deltaMs);

    const entries = effectiveDialogues.map(
      (dialogue): DialogueBatchMoveEntry => {
        const startMs = dialogue.startMs + effectiveDeltaMs;
        const endMs = dialogue.endMs + effectiveDeltaMs;
        if (startMs < 0) {
          throw new DialogueServiceError(
            'DIALOGUE_BATCH_OUT_OF_RANGE',
            `再${direction}移动 ${deltaLabel} 秒会超出镜头开头。`,
          );
        }
        if (endMs > shot.durationMs) {
          throw new DialogueServiceError(
            'DIALOGUE_BATCH_OUT_OF_RANGE',
            `再${direction}移动 ${deltaLabel} 秒会超出镜头结尾。`,
          );
        }

        if (!dialogue.audioClipId) {
          return {
            dialogueId: dialogue.id,
            ...(dialogue.characterId !== undefined
              ? { characterId: dialogue.characterId }
              : {}),
            ...(dialogue.speakerType !== undefined
              ? { speakerType: dialogue.speakerType }
              : {}),
            originalStartMs: dialogue.startMs,
            originalEndMs: dialogue.endMs,
            startMs,
            endMs,
            audioClipId: null,
            audioStartMs: null,
            audioEndMs: null,
            includedBySharedClip: !requestedSet.has(dialogue.id),
          };
        }

        const clip = clipsById.get(dialogue.audioClipId)!;
        const audioStartMs = clip.startMs + effectiveDeltaMs;
        const audioEndMs = clip.endMs + effectiveDeltaMs;
        if (audioStartMs < 0 || audioEndMs > shot.durationMs) {
          throw new DialogueServiceError(
            'AUDIO_CLIP_OUT_OF_RANGE',
            `「${this.dialogueLabel(project, dialogue)}」的配音会超出镜头范围。`,
          );
        }
        return {
          dialogueId: dialogue.id,
          ...(dialogue.characterId !== undefined
            ? { characterId: dialogue.characterId }
            : {}),
          ...(dialogue.speakerType !== undefined
            ? { speakerType: dialogue.speakerType }
            : {}),
          originalStartMs: dialogue.startMs,
          originalEndMs: dialogue.endMs,
          startMs,
          endMs,
          audioClipId: clip.id,
          audioStartMs,
          audioEndMs,
          includedBySharedClip: !requestedSet.has(dialogue.id),
        };
      },
    );

    return {
      shotId: shot.id,
      requestedDeltaMs: input.deltaMs,
      deltaMs: effectiveDeltaMs,
      clamped,
      allowedDeltaRange: { minDeltaMs, maxDeltaMs },
      sharedClipPolicy,
      entries,
      includedDialogueIds,
      splitAudioClipIds,
      earliestStartMs: Math.min(...entries.map((entry) => entry.startMs)),
      latestEndMs: Math.max(...entries.map((entry) => entry.endMs)),
      audioClipCount: clipsById.size,
    };
  }

  /** Sequentially repack only the selected timed lines, without recutting
   * recordings or reshaping authored subtitle/voice offsets. */
  reflowTimed(project: Project, input: { shotId: string; dialogueIds: readonly string[]; startMs: number }): Project {
    const shot = this.shot(project, input.shotId);
    this.validInteger(input.startMs, '重排起点');
    if (input.startMs < 0 || input.startMs > shot.durationMs) {
      throw new DialogueServiceError('INVALID_DIALOGUE_TIME', '重排起点不在当前镜头内。');
    }
    const selected = [...new Set(input.dialogueIds)].map((id) => this.dialogue(shot, id))
      .sort((left, right) => left.startMs - right.startMs);
    let cursor = input.startMs;
    const steps = selected.map((line) => {
      this.timedDuration(line);
      const clip = line.audioClipId ? this.audioClip(shot, line.audioClipId) : null;
      const start = Math.min(line.startMs, clip?.startMs ?? line.startMs);
      const end = Math.max(line.endMs, clip?.endMs ?? line.endMs);
      const deltaMs = cursor - start;
      cursor += end - start;
      return { shotId: shot.id, dialogueIds: [line.id], deltaMs };
    });
    if (!Number.isSafeInteger(cursor) || cursor > shot.durationMs) {
      throw new DialogueServiceError('DIALOGUE_BATCH_OUT_OF_RANGE',
        '选中对白及录音超出镜头容量，请往前安排、裁切或先延长镜头。');
    }
    return steps.reduce((candidate, step) => step.deltaMs ? this.moveMany(candidate, step) : candidate, project);
  }

  /**
   * Shifts multiple Timed Dialogues, their bound AudioClips, and their bound
   * MouthPoseEvents together in one atomic Shot replacement. Shared AudioClips
   * are shifted at most once and never silently moved for unselected dialogues.
   */
  moveMany(project: Project, input: MoveManyDialoguesInput): Project {
    const plan = this.planMoveMany(project, input);
    if (plan.deltaMs === 0) return project;

    const shot = this.shot(project, input.shotId);
    const entryByDialogueId = new Map(
      plan.entries.map((entry) => [entry.dialogueId, entry]),
    );
    const effectiveIds = new Set(entryByDialogueId.keys());

    const usedIds = this.collectIds(project);
    const replacedClips = new Map<string, AudioClip>();
    const clipIdForSelected = new Map<string, string>();
    const appendedClips: AudioClip[] = [];
    const selectedIdsByClipId = new Map<string, Set<string>>();

    for (const dialogue of shot.dialogues) {
      if (!effectiveIds.has(dialogue.id) || !dialogue.audioClipId) continue;
      const ids = selectedIdsByClipId.get(dialogue.audioClipId) ?? new Set();
      ids.add(dialogue.id);
      selectedIdsByClipId.set(dialogue.audioClipId, ids);
    }

    for (const [clipId, selectedForClip] of selectedIdsByClipId) {
      const clip = this.audioClip(shot, clipId);
      const references = shot.dialogues.filter(
        (candidate) => candidate.audioClipId === clipId,
      );
      const timing = {
        startMs: clip.startMs + plan.deltaMs,
        endMs: clip.endMs + plan.deltaMs,
      };
      const hasUnselectedReference = references.some(
        (candidate) => !selectedForClip.has(candidate.id),
      );
      if (!hasUnselectedReference) {
        replacedClips.set(clipId, { ...clip, ...timing });
        clipIdForSelected.set(clipId, clipId);
        continue;
      }
      const copy: AudioClip = {
        ...clip,
        id: this.nextId(usedIds),
        ...timing,
      };
      appendedClips.push(copy);
      clipIdForSelected.set(clipId, copy.id);
    }

    const movedDeltas = new Map<string, number>();
    const nextDialogues: Dialogue[] = shot.dialogues.map((dialogue) => {
      const entry = entryByDialogueId.get(dialogue.id);
      if (!entry) return dialogue;
      movedDeltas.set(dialogue.id, plan.deltaMs);
      const audioClipId = dialogue.audioClipId
        ? (clipIdForSelected.get(dialogue.audioClipId) ?? dialogue.audioClipId)
        : undefined;
      const moved: Dialogue = {
        ...dialogue,
        startMs: entry.startMs,
        endMs: entry.endMs,
      };
      if (audioClipId !== undefined) {
        moved.audioClipId = audioClipId;
      }
      return moved;
    });

    return this.replaceShot(
      project,
      shot.id,
      {
        ...shot,
        audioClips: [
          ...shot.audioClips.map(
            (clip) => replacedClips.get(clip.id) ?? clip,
          ),
          ...appendedClips,
        ],
        dialogues: nextDialogues,
      },
      movedDeltas, undefined, input.alreadyMovedAnchorIds,
    );
  }

  resize(project: Project, input: ResizeDialogueInput): Project {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    this.timedDuration(dialogue);
    this.validInteger(input.timeMs, '调整时间');
    const timing =
      input.edge === 'start'
        ? this.validTimedWindow(shot, input.timeMs, dialogue.endMs)
        : this.validTimedWindow(shot, dialogue.startMs, input.timeMs);
    return this.replaceDialogueTiming(project, shot, dialogue.id, timing, 'manual');
  }

  remove(project: Project, shotId: string, dialogueId: string): Project {
    if (this.dialogue(this.shot(project, shotId), dialogueId).voiceSplice)
      throw new Error('请先撤回局部换录，再删除或复制这条对白。');
    const shot = this.shot(project, shotId);
    this.dialogue(shot, dialogueId);
    const detachedShot = this.unbindAndCollectClip(shot, dialogueId);
    return this.replaceShot(project, shot.id, {
      ...detachedShot,
      dialogues: detachedShot.dialogues.filter(
        (candidate) => candidate.id !== dialogueId,
      ),
    });
  }

  duplicate(project: Project, shotId: string, dialogueId: string): { project: Project; dialogueId: string } {
    if (this.dialogue(this.shot(project, shotId), dialogueId).voiceSplice)
      throw new Error('请先撤回局部换录，再删除或复制这条对白。');
    const shot = this.shot(project, shotId);
    const source = this.dialogue(shot, dialogueId);
    const timing = this.findFirstAvailableTiming(shot.dialogues, source.endMs, this.timedDuration(source), shot.durationMs);
    const deltaMs = timing.startMs - source.startMs;
    const ids = this.collectIds(project);
    const id = this.nextId(ids);
    const sourceClip = source.audioClipId ? this.audioClip(shot, source.audioClipId) : undefined;
    const clip = sourceClip ? {
      ...sourceClip, id: this.nextId(ids),
      startMs: Math.max(0, sourceClip.startMs + deltaMs),
      endMs: Math.min(shot.durationMs, sourceClip.endMs + deltaMs),
      offsetMs: sourceClip.offsetMs + Math.max(0, -(sourceClip.startMs + deltaMs)),
    } : undefined;
    const audio = clip && clip.startMs < clip.endMs ? clip : undefined;
    const generationIds = new Map<string, string>();
    const poses = shot.timelineEvents.flatMap((event) => {
      if (event.type !== 'mouth-pose' || event.dialogueId !== dialogueId ||
          (event.origin === 'generated' && !audio)) return [];
      const generationId = event.generationId
        ? generationIds.get(event.generationId) ?? this.nextId(ids) : undefined;
      if (event.generationId && generationId) generationIds.set(event.generationId, generationId);
      return [{
        ...event, id: this.nextId(ids), startMs: event.startMs + deltaMs, endMs: event.endMs + deltaMs,
        dialogueId: id, ...(generationId ? { generationId } : {}),
      }];
    });
    const replacement: Shot = {
      ...shot,
      dialogues: [...shot.dialogues, { ...source, ...timing, id, audioClipId: audio?.id }],
      audioClips: audio ? [...shot.audioClips, audio] : shot.audioClips,
      timelineEvents: [...shot.timelineEvents, ...poses],
    };
    return { project: this.replaceShot(project, shotId, replacement), dialogueId: id };
  }

  /** Clear one Dialogue voice binding and collect only an orphaned child clip. */
  unbindAudio(project: Project, shotId: string, dialogueId: string): Project {
    const shot = this.shot(project, shotId);
    const dialogue = this.dialogue(shot, dialogueId);
    if (!dialogue.audioClipId) return project;
    return this.replaceShot(
      project,
      shot.id,
      this.unbindAndCollectClip(shot, dialogueId),
    );
  }

  /** Resize only the tail of a bound voice clip, isolated by copy-on-write. */
  resizeBoundAudioEnd(
    project: Project,
    input: ResizeBoundAudioEndInput,
  ): Project {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    if (!dialogue.audioClipId) {
      throw new DialogueServiceError(
        'AUDIO_CLIP_NOT_FOUND',
        '当前对白没有可调整的配音片段。',
      );
    }
    this.validInteger(input.endMs, '配音结束时间');
    const clip = this.audioClip(shot, dialogue.audioClipId);
    const asset = this.audioAsset(project, clip.assetId);
    const range = getBoundAudioEndRange({
      shotDurationMs: shot.durationMs,
      dialogueEndMs: dialogue.endMs,
      clipStartMs: clip.startMs,
      clipOffsetMs: clip.offsetMs,
      sourceDurationMs: asset.durationMs ?? 0,
    });
    if (!range) {
      throw new DialogueServiceError(
        'AUDIO_CLIP_TOO_SHORT',
        '当前配音没有可用的正时长尾部。',
      );
    }
    const endMs = Math.min(
      range.maximumEndMs,
      Math.max(range.minimumEndMs, input.endMs),
    );
    return this.editBoundAudio(project, {
      shotId: shot.id, dialogueId: dialogue.id, startMs: clip.startMs,
      sourceStartMs: clip.offsetMs, sourceEndMs: clip.offsetMs + endMs - clip.startMs,
    });
  }

  trimBoundAudioEdges(project: Project, input: Omit<EditBoundDialogueAudioInput, 'startMs'>): Project {
    const shot = this.shot(project, input.shotId);
    if (!canTrimBoundAudioEdges(shot, input.dialogueId))
      throw Error('此对白与其他声音或表演联动，不能单独裁切首尾。');
    const line = this.dialogue(shot, input.dialogueId);
    const clip = this.audioClip(shot, line.audioClipId!);
    if (input.sourceStartMs < clip.offsetMs || input.sourceEndMs > clip.offsetMs + clip.endMs - clip.startMs)
      throw Error('裁切建议已超出当前源片段。');
    return this.editBoundAudio(project, { ...input, startMs: clip.startMs });
  }

  /** Edits the occurrence's playback interval and source trim without altering the recording. */
  editBoundAudio(project: Project, input: EditBoundDialogueAudioInput): Project {
    const shot = this.shot(project, input.shotId);
    const dialogue = this.dialogue(shot, input.dialogueId);
    if (!dialogue.audioClipId) {
      throw new DialogueServiceError('AUDIO_CLIP_NOT_FOUND', '当前对白没有可调整的配音片段。');
    }
    const clip = this.audioClip(shot, dialogue.audioClipId);
    const source = this.prepareSource(project, {
      assetId: clip.assetId, sourceStartMs: input.sourceStartMs, sourceEndMs: input.sourceEndMs,
    });
    const startMs = this.validInteger(input.startMs, '配音播放起点');
    const endMs = startMs + source.sourceEndMs - source.sourceStartMs;
    if (startMs < 0 || endMs > shot.durationMs) {
      throw new DialogueServiceError('AUDIO_DIALOGUE_NO_ROOM', '配音超出镜头范围，请调整播放起点、裁切范围或延长镜头。');
    }
    if (startMs === clip.startMs && endMs === clip.endMs && source.sourceStartMs === clip.offsetMs) return project;
    assertRecordingEditable(shot, dialogue);

    const shared = shot.dialogues.some((other) => other.id !== dialogue.id && other.audioClipId === clip.id);
    const clipId = shared ? this.nextId(this.collectIds(project)) : clip.id;
    const nextClip = { ...clip, id: clipId, startMs, endMs, offsetMs: source.sourceStartMs };
    const timing = dialogue.audioDurationMode === 'auto' ? { startMs, endMs } : {};
    return this.replaceShot(project, shot.id, {
      ...shot,
      audioClips: shared ? [...shot.audioClips, nextClip]
        : shot.audioClips.map((candidate) => candidate.id === clip.id ? nextClip : candidate),
      dialogues: shot.dialogues.map((candidate) => candidate.id === dialogue.id
        ? { ...candidate, ...timing, audioClipId: clipId } : candidate),
    }, undefined, dialogue.id);
  }

  /**
   * Detach one Dialogue from its child AudioClip and collect the clip only when
   * no other (legacy shared) Dialogue still references it. The source
   * AudioAsset is project-owned and deliberately left untouched.
   */
  private unbindAndCollectClip(shot: Shot, dialogueId: string): Shot {
    const dialogue = this.dialogue(shot, dialogueId);
    if (dialogue.voiceSplice) throw new Error('请先撤回局部换录，再解除这条对白的录音。');
    if (!dialogue.audioClipId) return shot;
    assertRecordingEditable(shot, dialogue);

    const clipId = dialogue.audioClipId;
    const dialogues: Dialogue[] = shot.dialogues.map((candidate) => {
      if (candidate.id !== dialogueId) return candidate;
      const unboundDialogue: Dialogue = { ...candidate };
      delete unboundDialogue.audioClipId;
      if (unboundDialogue.speechSteps) unboundDialogue.speechSteps = { kind: 'temporary' };
      delete unboundDialogue.recordedVoiceProfileHash;
      return unboundDialogue;
    });
    const clipStillReferenced = dialogues.some(
      (candidate) => candidate.audioClipId === clipId,
    );

    return {
      ...shot,
      dialogues,
      audioClips: clipStillReferenced
        ? shot.audioClips
        : shot.audioClips.filter((clip) => clip.id !== clipId),
    };
  }

  private replaceDialogueTiming(
    project: Project,
    shot: Shot,
    dialogueId: string,
    timing: { startMs: number; endMs: number },
    audioDurationMode?: Dialogue['audioDurationMode'],
  ): Project {
    const current = this.dialogue(shot, dialogueId);
    if (
      current.startMs === timing.startMs &&
      current.endMs === timing.endMs
    ) {
      return project;
    }
    const nextDialogue: Dialogue = { ...current, ...timing };
    if (audioDurationMode === 'manual' || current.preparedAudio) nextDialogue.audioDurationMode = audioDurationMode;
    let audioClips = shot.audioClips;
    if (current.preparedAudio) {
      const source = this.prepareSource(project, current.preparedAudio);
      const endMs = timing.startMs + source.sourceEndMs - source.sourceStartMs;
      if (endMs > timing.endMs) {
        throw new DialogueServiceError('AUDIO_DIALOGUE_NO_ROOM', '时间范围放不下完整配音，请增加时长或调整源裁切。');
      }
      const asset = this.audioAsset(project, source.assetId);
      const clipId = this.nextId(this.collectIds(project));
      audioClips = [...audioClips, {
        id: clipId, assetId: source.assetId, role: 'dialogue', name: asset.name, volume: 1,
        startMs: timing.startMs, endMs, offsetMs: source.sourceStartMs,
      }];
      nextDialogue.audioClipId = clipId;
      delete nextDialogue.preparedAudio;
    }
    return this.replaceShot(project, shot.id, {
      ...shot,
      audioClips,
      dialogues: shot.dialogues.map((candidate) =>
        candidate.id === dialogueId ? nextDialogue : candidate,
      ),
    });
  }

  private replaceMovedDialogueTiming(
    project: Project,
    shot: Shot,
    dialogueId: string,
    timing: { startMs: number; endMs: number },
    deltaMs: number,
  ): Project {
    const current = this.dialogue(shot, dialogueId);
    const nextDialogue = { ...current, ...timing };
    if (!current.audioClipId) {
      if (deltaMs === 0) return project;
      return this.replaceShot(project, shot.id, {
        ...shot,
        dialogues: shot.dialogues.map((candidate) => candidate.id === dialogueId ? nextDialogue : candidate),
      }, { dialogueId, deltaMs });
    }

    const clip = this.audioClip(shot, current.audioClipId);
    const asset = this.audioAsset(project, clip.assetId);
    const clipDurationMs = clip.endMs - clip.startMs;
    this.assertAudioRange(asset, clip.offsetMs, clipDurationMs);
    const nextClipTiming = this.shiftAudioTiming(
      clip,
      deltaMs,
      shot.durationMs,
    );
    if (
      current.startMs === timing.startMs &&
      current.endMs === timing.endMs &&
      clip.startMs === nextClipTiming.startMs &&
      clip.endMs === nextClipTiming.endMs
    ) {
      return project;
    }

    const references = shot.dialogues.filter(
      (candidate) => candidate.audioClipId === clip.id,
    ).length;
    const clipId =
      references === 1 ? clip.id : this.nextId(this.collectIds(project));
    const nextClip: AudioClip = { ...clip, id: clipId, ...nextClipTiming };
    const nextAudioClips =
      references === 1
        ? shot.audioClips.map((candidate) =>
            candidate.id === clip.id ? nextClip : candidate,
          )
        : [...shot.audioClips, nextClip];

    return this.replaceShot(project, shot.id, {
      ...shot,
      audioClips: nextAudioClips,
      dialogues: shot.dialogues.map((candidate) =>
        candidate.id === dialogueId
          ? { ...nextDialogue, audioClipId: clipId }
          : candidate,
      ),
    }, { dialogueId, deltaMs });
  }

  private explicitArrangementTiming(
    shot: Shot,
    rawStartMs: number,
    spanMs: number,
  ): { startMs: number; endMs: number } {
    const pointMs = this.clampTime(shot, rawStartMs);
    return pointMs + spanMs <= shot.durationMs
      ? { startMs: pointMs, endMs: pointMs + spanMs }
      : {
          startMs: Math.max(0, shot.durationMs - spanMs),
          endMs: shot.durationMs,
        };
  }

  private findFirstAvailableTiming(
    dialogues: readonly Dialogue[],
    pointMs: number,
    spanMs: number,
    shotDurationMs: number,
  ): { startMs: number; endMs: number } {
    const latestStartMs = shotDurationMs - spanMs;
    let startMs = Math.min(pointMs, latestStartMs);
    const occupiedIntervals = dialogues
      .filter((dialogue) => dialogue.endMs > dialogue.startMs)
      .map((dialogue) => ({
        startMs: dialogue.startMs,
        endMs: dialogue.endMs,
      }))
      .sort(
        (left, right) =>
          left.startMs - right.startMs || left.endMs - right.endMs,
      );

    for (const interval of occupiedIntervals) {
      if (interval.endMs <= startMs) continue;
      if (interval.startMs >= startMs + spanMs) break;
      startMs = Math.max(startMs, interval.endMs);
      if (startMs > latestStartMs) break;
    }

    if (startMs > latestStartMs) {
      throw new DialogueServiceError(
        'DIALOGUE_NO_AVAILABLE_SLOT',
        '镜头内没有可用的一帧空档，请调整或移动已有对白后重试。',
      );
    }
    return { startMs, endMs: startMs + spanMs };
  }

  private initialAudioTiming(
    dialogue: Dialogue,
    asset: AudioAsset,
    offsetMs: number,
  ): { startMs: number; endMs: number } {
    const dialogueDurationMs = this.timedDuration(dialogue);
    const sourceDurationMs = Math.max(0, (asset.durationMs ?? 0) - offsetMs);
    const clipDurationMs = Math.min(dialogueDurationMs, sourceDurationMs);
    if (clipDurationMs < MIN_TIMED_DIALOGUE_DURATION_MS) {
      throw new DialogueServiceError(
        'AUDIO_CLIP_TOO_SHORT',
        '音频素材在当前源位置没有可播放的有效时长。',
      );
    }
    return {
      startMs: dialogue.startMs,
      endMs: dialogue.startMs + clipDurationMs,
    };
  }

  /**
   * "快速安排" commits exactly one Timeline frame for a subtitle that has no
   * audio yet. That single frame is a placeholder, not an authored length, so
   * the first real recording replaces it with the detected source duration.
   *
   * The condition is deliberately narrow: only an unbound Dialogue whose
   * committed span is exactly one frame — and shorter than the source — is
   * realigned. A Dialogue the author already stretched, already bound, or
   * already trimmed keeps its committed duration. A one-frame span set on
   * purpose is indistinguishable in the current model and is treated the same
   * way; that is the accepted boundary of this fix rather than new metadata.
   *
   * When the whole source cannot be placed, the bind is rejected. The
   * placeholder is never silently left at one frame, and no Shot duration or
   * other Dialogue is altered to make room.
   */
  private firstBindDialogueTiming(
    shot: Shot,
    dialogue: Dialogue,
    asset: AudioAsset,
    existingClip: AudioClip | null,
  ): { startMs: number; endMs: number } | null {
    if (existingClip) return null;
    const committedDurationMs = dialogue.endMs - dialogue.startMs;
    if (committedDurationMs !== integerFrameSpanMs()) return null;
    const sourceDurationMs = Math.max(0, asset.durationMs ?? 0);
    if (sourceDurationMs <= committedDurationMs) return null;

    const endMs = dialogue.startMs + sourceDurationMs;
    if (endMs > shot.durationMs) {
      const roomMs = Math.max(0, shot.durationMs - dialogue.startMs);
      throw new DialogueServiceError(
        'AUDIO_DIALOGUE_NO_ROOM',
        `配音完整时长为 ${sourceDurationMs}ms，但从 ${dialogue.startMs}ms 起只有 ${roomMs}ms 可用；请延长镜头或将对白往前安排后再绑定。`,
      );
    }
    return { startMs: dialogue.startMs, endMs };
  }

  private shiftAudioTiming(
    clip: AudioClip,
    deltaMs: number,
    shotDurationMs: number,
  ): { startMs: number; endMs: number } {
    const durationMs = clip.endMs - clip.startMs;
    const latestStartMs = Math.max(0, shotDurationMs - durationMs);
    const startMs = Math.min(
      Math.max(clip.startMs + deltaMs, 0),
      latestStartMs,
    );
    return { startMs, endMs: startMs + durationMs };
  }

  private dialogueLabel(project: Project, dialogue: Dialogue): string {
    if (dialogue.speakerType === DIALOGUE_SPEAKER_NARRATOR) return '旁白';
    const characterName = dialogue.characterId
      ? project.characters.find((candidate) => candidate.id === dialogue.characterId)?.name
      : undefined;
    const text = dialogue.text.trim();
    if (characterName) return text ? `${characterName}：${text.slice(0, 10)}` : characterName;
    return text ? text.slice(0, 12) : '对白';
  }

  private formatDeltaSeconds(ms: number): string {
    const seconds = Math.abs(ms) / 1_000;
    return Number.isInteger(seconds)
      ? String(seconds)
      : seconds.toFixed(3).replace(/0+$/u, '').replace(/\.$/u, '');
  }

  private replaceShot(
    project: Project,
    shotId: string,
    replacement: Shot,
    moved?: DialogueMouthPoseMove,
    preserveManualDialogueId?: string,
    alreadyMovedAnchorIds?: ReadonlySet<string>,
  ): Project {
    const previous = this.shot(project, shotId);
    const timelineEvents = reconcileDialogueMouthPoses(previous, replacement, moved, preserveManualDialogueId);
    const next = followDialogueAnchors(project, previous, { ...replacement, timelineEvents }, alreadyMovedAnchorIds);
    return this.finish(project, {
      ...project,
      shots: project.shots.map((shot) =>
        shot.id === shotId ? next : shot,
      ),
    });
  }

  private finish(project: Project, next: Project): Project {
    const proposed = {
      ...next,
      updatedAt: this.now().toISOString(),
      createdAt: project.createdAt,
    };
    const inBatch = isValidatedBatchSnapshot(project);
    const local = (this.ownsValidatedSnapshot?.(project) || inBatch)
      ? tryParseProjectShotEdit(project, proposed)
      : null;
    const validated = local ?? ProjectSchema.parse(proposed);
    if (inBatch) markValidatedBatchSnapshot(validated);
    return validated;
  }

  private shot(project: Project, shotId: string): Shot {
    const shot = project.shots.find((candidate) => candidate.id === shotId);
    if (!shot) {
      throw new DialogueServiceError('SHOT_NOT_FOUND', `找不到镜头：${shotId}`);
    }
    return shot;
  }

  private dialogue(shot: Shot, dialogueId: string): Dialogue {
    const dialogue = shot.dialogues.find(
      (candidate) => candidate.id === dialogueId,
    );
    if (!dialogue) {
      throw new DialogueServiceError(
        'DIALOGUE_NOT_FOUND',
        `找不到对白：${dialogueId}`,
      );
    }
    return dialogue;
  }

  /**
   * Resolve the persisted speaker fields for a new Dialogue. Narration keeps
   * only the explicit discriminator; a Character speaker keeps the original
   * strict Character + default VoiceProfile binding.
   */
  private resolveNewSpeaker(
    project: Project,
    input: { characterId?: string; speakerType?: DialogueSpeakerType } & VoiceSelection,
  ): Pick<Dialogue, 'speakerType' | 'characterId' | 'voiceProfileId' | 'voiceProfileInherits' | 'voiceContext' | 'voiceContextSuppressedSpeech' | 'autoSpeechDisabled' | 'speechPerformance'> {
    if (input.speakerType === DIALOGUE_SPEAKER_NARRATOR) {
      if (input.voiceProfileId !== undefined || input.voiceContext !== undefined) throw new DialogueServiceError('DIALOGUE_SPEAKER_INVALID', '旁白不绑定角色声音。');
      return { speakerType: DIALOGUE_SPEAKER_NARRATOR };
    }
    if (input.characterId === undefined) {
      throw new DialogueServiceError(
        'DIALOGUE_SPEAKER_INVALID',
        '请选择字幕的说话人或旁白。',
      );
    }
    const character = this.character(project, input.characterId);
    const voiceProfileId = input.voiceProfileId ?? contextualVoiceProfileId(project, character, input.voiceContext === 'thought');
    this.assertVoiceOwner(project, character.id, voiceProfileId);
    return {
      characterId: character.id,
      voiceProfileId,
      ...(character.defaultSpeechPerformance ? { speechPerformance: character.defaultSpeechPerformance } : {}),
      ...(input.voiceProfileId == null ? { voiceProfileInherits: true as const } : {}),
      ...(input.voiceContext === 'thought' ? { voiceContext: 'thought' as const, autoSpeechDisabled: true, voiceContextSuppressedSpeech: true as const } : {}),
    };
  }

  private assertVoiceOwner(project: Project, characterId: string, profileId: string): void {
    if (!project.voiceProfiles.some(row => row.id === profileId && row.characterId === characterId)) {
      throw new DialogueServiceError('DIALOGUE_SPEAKER_INVALID', '请选择当前说话角色的声音配置。');
    }
  }

  /** Shared pure dialogue-field transition for the service and new episode candidates.
   * Callers that mutate existing shots must use update() and its edit guards.
   */
  applyVoiceSelection(project: Project, line: Dialogue, input: VoiceSelection): Dialogue {
    if (!line.characterId || line.speakerType === DIALOGUE_SPEAKER_NARRATOR) {
      throw new DialogueServiceError('DIALOGUE_SPEAKER_INVALID', '旁白不绑定角色声音。');
    }
    const next: Dialogue = { ...line };
    if (input.voiceContext === 'thought') {
      next.voiceContext = 'thought';
      if (!next.autoSpeechDisabled) {
        next.autoSpeechDisabled = true;
        next.voiceContextSuppressedSpeech = true;
      }
    } else if (input.voiceContext === 'speech') {
      delete next.voiceContext;
      if (next.voiceContextSuppressedSpeech) delete next.autoSpeechDisabled;
      delete next.voiceContextSuppressedSpeech;
    }
    if (input.voiceProfileId === null) next.voiceProfileInherits = true;
    else if (input.voiceProfileId !== undefined) {
      this.assertVoiceOwner(project, line.characterId, input.voiceProfileId);
      next.voiceProfileId = input.voiceProfileId;
      delete next.voiceProfileInherits;
    }
    if (next.voiceProfileInherits) {
      next.voiceProfileId = contextualVoiceProfileId(project, this.character(project, line.characterId), next.voiceContext === 'thought');
    }
    if (next.voiceProfileId !== line.voiceProfileId) {
      next.recordedVoiceProfileHash = preserveRecordingVoiceProfile(project, line);
    }
    if (JSON.stringify(next) === JSON.stringify(line)) return line;
    return next;
  }

  /** Narration carries no Character and no VoiceProfile. */
  private asNarrator(dialogue: Dialogue): Dialogue {
    if (dialogue.speakerType === DIALOGUE_SPEAKER_NARRATOR) return dialogue;
    const narration: Dialogue = {
      ...dialogue,
      speakerType: DIALOGUE_SPEAKER_NARRATOR,
    };
    delete narration.characterId;
    delete narration.voiceProfileId;
    delete narration.voiceProfileInherits;
    delete narration.voiceContext;
    delete narration.speechPerformance;
    delete narration.speechArrangement;
    if (narration.voiceContextSuppressedSpeech) delete narration.autoSpeechDisabled;
    delete narration.voiceContextSuppressedSpeech;
    delete narration.recordedVoiceProfileHash;
    delete narration.speakerLayerId;
    return narration;
  }

  /** Character dialogue restores the original strict speaker contract. */
  private asCharacter(
    project: Project,
    dialogue: Dialogue,
    characterId: string | undefined,
  ): Dialogue {
    if (characterId === undefined) {
      throw new DialogueServiceError(
        'DIALOGUE_SPEAKER_INVALID',
        '请选择角色。',
      );
    }
    const character = this.character(project, characterId);
    const next: Dialogue = {
      ...dialogue,
      characterId: character.id,
      voiceProfileId: this.characterVoiceProfileId(dialogue, character),
    };
    delete next.speakerType;
    if (character.id !== dialogue.characterId) {
      if (next.speakerLayerId !== undefined) next.speakerLayerId = null;
      next.voiceProfileInherits = true;
      if (character.defaultSpeechPerformance) next.speechPerformance = character.defaultSpeechPerformance;
      else delete next.speechPerformance;
      next.voiceProfileId = contextualVoiceProfileId(project, character, next.voiceContext === 'thought');
      next.recordedVoiceProfileHash = dialogue.characterId === undefined && (dialogue.audioClipId || dialogue.preparedAudio)
        ? 'unknown' : preserveRecordingVoiceProfile(project, dialogue);
    }
    return next;
  }

  /**
   * Re-selecting the same character keeps the dialogue's existing legal voice
   * profile instead of silently resetting it to the character default. A real
   * character switch, or a narration → character switch, still binds the target
   * character's default profile.
   */
  private characterVoiceProfileId(
    dialogue: Dialogue,
    character: Character,
  ): string {
    const isSameCharacter =
      dialogue.speakerType !== DIALOGUE_SPEAKER_NARRATOR &&
      dialogue.characterId === character.id;
    if (isSameCharacter && dialogue.voiceProfileId !== undefined) {
      return dialogue.voiceProfileId;
    }
    return character.defaultVoiceProfileId;
  }

  private character(project: Project, characterId: string): Character {
    const character = project.characters.find(
      (candidate) => candidate.id === characterId,
    );
    if (!character) {
      throw new DialogueServiceError(
        'CHARACTER_NOT_FOUND',
        `找不到角色：${characterId}`,
      );
    }
    return character;
  }

  private audioAsset(project: Project, assetId: string): AudioAsset {
    const asset = project.assets.find((candidate) => candidate.id === assetId);
    if (!asset) {
      throw new DialogueServiceError(
        'AUDIO_ASSET_NOT_FOUND',
        `找不到音频素材：${assetId}`,
      );
    }
    if (asset.kind !== 'audio') {
      throw new DialogueServiceError(
        'AUDIO_ASSET_NOT_AUDIO',
        '只能绑定音频素材。',
      );
    }
    if (asset.durationMs === undefined) {
      throw new DialogueServiceError(
        'AUDIO_ASSET_DURATION_UNAVAILABLE',
        '音频素材尚未完成时长分析，请先刷新素材元数据。',
      );
    }
    return asset;
  }

  private audioClip(shot: Shot, clipId: string): AudioClip {
    const clip = shot.audioClips.find((candidate) => candidate.id === clipId);
    if (!clip) {
      throw new DialogueServiceError(
        'AUDIO_CLIP_NOT_FOUND',
        `找不到对白引用的音频片段：${clipId}`,
      );
    }
    return clip;
  }

  private assertAudioRange(
    asset: AudioAsset,
    offsetMs: number,
    requestedDurationMs: number,
  ): void {
    if (offsetMs + requestedDurationMs > (asset.durationMs ?? 0)) {
      throw new DialogueServiceError(
        'AUDIO_CLIP_TOO_SHORT',
        `音频素材时长不足以覆盖对白的 ${requestedDurationMs}ms 时间段。`,
      );
    }
  }

  private validText(raw: string): string {
    const text = raw.trim();
    if (text.length === 0) {
      throw new DialogueServiceError(
        'INVALID_DIALOGUE_TEXT',
        '对白文本不能为空。',
      );
    }
    return text;
  }

  private clampTime(shot: Shot, rawMs: number): number {
    this.validInteger(rawMs, '对白时间点');
    return Math.min(Math.max(rawMs, 0), shot.durationMs);
  }

  private validTimedWindow(
    shot: Shot,
    startMs: number,
    endMs: number,
  ): { startMs: number; endMs: number } {
    const start = this.clampTime(shot, startMs);
    const end = this.clampTime(shot, endMs);
    if (end - start < MIN_TIMED_DIALOGUE_DURATION_MS) {
      throw new DialogueServiceError(
        'INVALID_DIALOGUE_DURATION',
        '对白结束时间必须晚于开始时间。',
      );
    }
    return { startMs: start, endMs: end };
  }

  private timedDuration(dialogue: Dialogue): number {
    const duration = dialogue.endMs - dialogue.startMs;
    if (duration < MIN_TIMED_DIALOGUE_DURATION_MS) {
      throw new DialogueServiceError(
        'INVALID_DIALOGUE_DURATION',
        '请先把未定时对白安排为正时长。',
      );
    }
    return duration;
  }

  private validInteger(raw: number, label: string): number {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      throw new DialogueServiceError(
        'INVALID_DIALOGUE_TIME',
        `${label}必须是整数毫秒：${raw}`,
      );
    }
    return raw;
  }

  private validPositiveInteger(raw: number, label: string): number {
    this.validInteger(raw, label);
    if (raw < MIN_TIMED_DIALOGUE_DURATION_MS) {
      throw new DialogueServiceError(
        'INVALID_DIALOGUE_DURATION',
        `${label}必须为正整数毫秒：${raw}`,
      );
    }
    return raw;
  }

  private collectIds(project: Project): Set<string> {
    const ids = new Set<string>([project.id]);
    project.assets.forEach((asset) => ids.add(asset.id));
    project.characters.forEach((character) => {
      ids.add(character.id);
      if (character.mode === 'adaptive-parts') {
        character.parts.forEach((part) => ids.add(part.partId));
        character.expressions?.forEach((expression) => ids.add(expression.id));
      } else {
        character.expressions.forEach((expression) => ids.add(expression.id));
      }
    });
    project.voiceProfiles.forEach((profile) => ids.add(profile.id));
    project.subtitleStyles.forEach((style) => ids.add(style.id));
    project.shots.forEach((shot) => {
      ids.add(shot.id);
      shot.layers.forEach((layer) => ids.add(layer.id));
      shot.audioClips.forEach((clip) => ids.add(clip.id));
      shot.dialogues.forEach((dialogue) => ids.add(dialogue.id));
      shot.timelineEvents.forEach((event) => ids.add(event.id));
    });
    return ids;
  }

  private nextId(usedIds: Set<string>): string {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = this.createId();
      if (!usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
    throw new DialogueServiceError(
      'ID_GENERATION_FAILED',
      '生成对白 ID 失败，请重试。',
    );
  }
}
