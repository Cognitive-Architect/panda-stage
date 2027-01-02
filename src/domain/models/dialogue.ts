import { z } from 'zod';
import { SpeechArrangementSchema, SpeechPerformanceSchema } from './speechPerformance';
import { AudioClipSchema } from './audio';
import { SubtitleRevealMsSchema, SubtitleStyleOverrideSchema } from './subtitle';
import {
  IdSchema,
  MillisecondsSchema,
  NonEmptyTextSchema,
} from './common';

/**
 * A Dialogue speaker is either a real Character or the explicit, formless
 * Narration voice. Narration is a speaker *type*, never a hidden Character and
 * never a special sentinel Character id.
 *
 * The field is intentionally optional on the persisted model: every Dialogue
 * written before voice-01 has no `speakerType` and stays a Character dialogue,
 * so old projects keep loading and saving unchanged. Only narration needs the
 * explicit discriminator.
 */
export const DIALOGUE_SPEAKER_CHARACTER = 'character' as const;
export const DIALOGUE_SPEAKER_NARRATOR = 'narrator' as const;

const DialogueSpeakerTypeV22Schema = z.enum([
  DIALOGUE_SPEAKER_CHARACTER,
  DIALOGUE_SPEAKER_NARRATOR,
]);

export const DialogueSpeakerTypeSchema = DialogueSpeakerTypeV22Schema;

export type DialogueSpeakerType = z.infer<typeof DialogueSpeakerTypeSchema>;

const PreparedDialogueAudioSchema = z.object({
  assetId: IdSchema,
  sourceStartMs: MillisecondsSchema,
  sourceEndMs: MillisecondsSchema,
}).strict().refine(({ sourceStartMs, sourceEndMs }) => sourceEndMs > sourceStartMs,
  'Prepared voice must have a positive source interval.');

export type PreparedDialogueAudio = z.infer<typeof PreparedDialogueAudioSchema>;
export type PrepareDialogueAudioInput = Pick<PreparedDialogueAudio, 'assetId'> &
  Partial<Omit<PreparedDialogueAudio, 'assetId'>>;

interface DialogueBaseShape {
  id: typeof IdSchema;
  audioClipId: typeof IdSchema;
  subtitleStyleId: typeof IdSchema;
  startMs: typeof MillisecondsSchema;
  endMs: typeof MillisecondsSchema;
  text: typeof NonEmptyTextSchema;
}

const dialogueBaseShape: DialogueBaseShape = {
  id: IdSchema,
  audioClipId: IdSchema,
  subtitleStyleId: IdSchema,
  startMs: MillisecondsSchema,
  endMs: MillisecondsSchema,
  text: NonEmptyTextSchema,
};

function refineDialogueDuration(
  dialogue: { startMs: number; endMs: number },
  context: z.RefinementCtx,
): void {
  if (dialogue.endMs < dialogue.startMs) {
    context.addIssue({
      code: 'custom',
      message: 'Dialogue endMs must be greater than or equal to startMs.',
      path: ['endMs'],
    });
  }
}

/**
 * Speaker contract shared by the formal model and the reference validator:
 * narration must not carry a Character / VoiceProfile, and a Character dialogue
 * must keep both. Legacy dialogues (no `speakerType`) are Character dialogues,
 * so their original strict references are preserved rather than relaxed.
 */
export function isNarratorDialogue(dialogue: {
  speakerType?: DialogueSpeakerType;
}): boolean {
  return dialogue.speakerType === DIALOGUE_SPEAKER_NARRATOR;
}

function refineDialogueSpeaker(
  dialogue: {
    speakerType?: DialogueSpeakerType;
    characterId?: string;
    voiceProfileId?: string;
    voiceProfileInherits?: boolean;
    voiceContext?: 'thought';
    speakerLayerId?: string | null;
  },
  context: z.RefinementCtx,
): void {
  if (isNarratorDialogue(dialogue)) {
    if (dialogue.characterId !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'Narration dialogue must not reference a character.',
        path: ['characterId'],
      });
    }
    if (dialogue.voiceProfileId !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'Narration dialogue must not reference a voice profile.',
        path: ['voiceProfileId'],
      });
    }
    if (dialogue.voiceProfileInherits !== undefined || dialogue.voiceContext !== undefined) {
      context.addIssue({ code: 'custom', path: ['voiceContext'], message: 'Narration does not inherit character voices.' });
    }
    if (dialogue.speakerLayerId !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'Narration dialogue cannot bind a stage instance.',
        path: ['speakerLayerId'],
      });
    }
    return;
  }
  if (dialogue.characterId === undefined) {
    context.addIssue({
      code: 'custom',
      message: 'Character dialogue requires a characterId.',
      path: ['characterId'],
    });
  }
  if (dialogue.voiceProfileId === undefined) {
    context.addIssue({
      code: 'custom',
      message: 'Character dialogue requires a voiceProfileId.',
      path: ['voiceProfileId'],
    });
  }
}

/**
 * Current (v6+) Dialogue schema. `audioClipId` is **optional**: a text dialogue
 * may exist before any audio asset is produced, so the schema must not force a
 * real audio clip to exist. Legacy v5 dialogues that already carry an
 * `audioClipId` remain valid because an optional field accepts a present value.
 *
 * `speakerType` is the narration discriminator added by VOICE-01: absent means
 * the legacy Character dialogue contract (characterId + voiceProfileId are
 * required and still validated by `refineDialogueSpeaker`).
 */
const SpliceTimingSchema = z.strictObject({ startMs: MillisecondsSchema, endMs: MillisecondsSchema,
  mode: z.enum(['auto', 'manual']).optional() });
export const DialogueVoiceSpliceSchema = z.strictObject({
  mode: z.enum(['fixed', 'ripple']), label: z.string().trim().min(1).max(128),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/u), replacementHash: z.string().regex(/^[a-f0-9]{64}$/u),
  original: AudioClipSchema, originalTiming: SpliceTimingSchema, appliedTiming: SpliceTimingSchema,
  clips: z.array(AudioClipSchema).min(2).max(3).refine(clips =>
    new Set(clips.map(clip => clip.id)).size === clips.length &&
    clips.every((clip, index) => clip.role === 'dialogue' && clip.endMs > clip.startMs &&
      (index === 0 || clips[index - 1]!.endMs <= clip.startMs))),
  changedStartMs: MillisecondsSchema, changedEndMs: MillisecondsSchema,
  replacementClipId: IdSchema, beforeGeneratedMouthPoses: z.array(IdSchema).max(500).optional(),
});

export const DialogueV22Schema = z
  .object({
    ...dialogueBaseShape,
    speakerType: DialogueSpeakerTypeV22Schema.optional(),
    characterId: IdSchema.optional(),
    voiceProfileId: IdSchema.optional(),
    // Absent on legacy and explicitly selected lines: keep their existing binding.
    voiceProfileInherits: z.literal(true).optional(),
    voiceContext: z.literal('thought').optional(),
    voiceContextSuppressedSpeech: z.literal(true).optional(),
    recordedVoiceProfileHash: z.union([z.literal('unknown'), z.string().regex(/^[a-f0-9]{64}$/u)]).optional(),

    audioClipId: IdSchema.optional(),
    speakerLayerId: IdSchema.nullable().optional(),
    subtitleHidden: z.boolean().optional(),
    subtitleStyleInherits: z.boolean().optional(),
    subtitleLocalStyle: SubtitleStyleOverrideSchema.optional(),
    subtitleAnchorY: z.number().finite().min(0).max(1).optional(),
    subtitleRevealMs: SubtitleRevealMsSchema.optional(),
    speechPerformance: SpeechPerformanceSchema.optional(),
    speechArrangement: SpeechArrangementSchema.optional(),
    // Source-relative automatic mouth levels, 40 ms per digit. Absent on legacy lines.
    speechSteps: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('temporary'),
        reason: z.enum(['unvoiced', 'analysis-unavailable']).optional(),
        sha256: z.hash('sha256').optional(),
      }),
      z.strictObject({
        kind: z.literal('recording'),
        sha256: z.hash('sha256'),
        steps: z.string().min(1).max(90000).regex(/^[012]+$/u),
        mode: z.enum(['open-close', 'energy', 'acoustic']).optional(),
        ruleVersion: z.int().positive().max(1000).optional(),
      }),
    ]).optional(),
    autoSpeechDisabled: z.boolean().optional(),
    speechHeadPartIds: z.array(IdSchema).min(1).max(128).optional(),
    preparedAudio: PreparedDialogueAudioSchema.optional(),
    voiceSplice: DialogueVoiceSpliceSchema.optional(),
    audioDurationMode: z.enum(['auto', 'manual']).optional(),
    /** Optional spoken TTS text decoupled from subtitle display `text` so subtitle-only edits reuse audio (#2709). */
    spokenText: NonEmptyTextSchema.optional(),
    /** Opt-out of automatic pitch-preserving <=5% speedup for this line (#2709). */
    autoSpeedupDisabled: z.boolean().optional(),
    /** Marks comedic punchline / beat line protected from automatic timing speedup (#2709). */
    isPunchline: z.boolean().optional(),
    subtitleWindow: z.object({ startMs: MillisecondsSchema, endMs: MillisecondsSchema }).strict()
      .refine(({ startMs, endMs }) => endMs > startMs, 'Subtitle window must have positive duration.').optional(),
  })
  .strict()
  .superRefine(refineDialogueSpeaker)
  .superRefine(refineDialogueDuration)
  .superRefine((dialogue, context) => {
    if (dialogue.voiceSplice && (dialogue.audioClipId !== dialogue.voiceSplice.clips[0]?.id ||
      !dialogue.voiceSplice.clips.some(clip => clip.id === dialogue.voiceSplice?.replacementClipId) ||
      dialogue.voiceSplice.original.role !== 'dialogue' ||
      dialogue.voiceSplice.changedEndMs <= dialogue.voiceSplice.changedStartMs)) {
      context.addIssue({ code: 'custom', path: ['voiceSplice'], message: 'Invalid native dialogue splice ownership.' });
    }
    if (dialogue.preparedAudio && (dialogue.audioClipId || dialogue.startMs !== dialogue.endMs)) {
      context.addIssue({ code: 'custom', path: ['preparedAudio'],
        message: 'Prepared voice belongs only to an untimed dialogue without a playback clip.' });
    }
  });

export const DialogueSchema = DialogueV22Schema;

export type Dialogue = z.infer<typeof DialogueSchema>;
