import { isValidatedBatchSnapshot } from '../editor-project-edit';
import { resolveRecordingSourceRange } from '../audio-contract';
import {
  DIALOGUE_SPEAKER_NARRATOR,
  ProjectSchema,
  type AudioAsset,
  type DialogueSpeakerType,
  type Project,
} from '../models';
import { DialogueService, type TimedDialoguePresentation } from './DialogueService';
import { ShotService } from './ShotService';
import { dialogueSpeakerCandidates } from '../selectors/dialogue-speaker';
import { resolveDialogueVoiceParts } from '../selectors/dialogue-voice';
import { integerFrameSpanMs, snapToFrame } from '../timeline/frame-grid';

/**
 * Shared WF-01 / WF-04 audio-matching & real-duration sequential timing planner.
 *
 * Design invariants:
 * - Pure functions & services: planning/matching never mutates Project or stores.
 * - Stable draft-row identity across inserts/deletes/reorders within an editing session.
 * - Match priority: existing Dialogue.id > confirmed audioAssetId > unique `<ordinal>_<speakerName>` > manual selection (explicit manual selection overrides prior binding).
 * - Duplicates / ambiguity / role mismatch never silently guess; invalid selected audio stays unresolved; unselected audio can be timed as silence.
 * - Use exact real source ranges when recorded; estimate only silent rows without a manual duration.
 * - Commit delegates to official `ShotService.setDuration` (only on explicit confirmation) and `DialogueService.createManyTimed`.
 */

export interface NumberedAudioAsset {
  readonly asset: AudioAsset;
  readonly sequence: number;
  readonly roleName: string;
}

export type DialogueAudioMatchSource =
  | 'manual'
  | 'existing-dialogue'
  | 'confirmed'
  | 'auto-numbered'
  | 'none';

export type DialogueAudioMatchIssueCode =
  | 'AUDIO_AMBIGUOUS'
  | 'AUDIO_ROLE_MISMATCH'
  | 'AUDIO_NOT_FOUND'
  | 'AUDIO_UNSELECTED'
  | 'AUDIO_SELECTION_MISSING'
  | 'AUDIO_ERROR'
  | 'AUDIO_PENDING'
  | 'AUDIO_DURATION_INVALID'
  | 'SOURCE_RANGE_INVALID';

export interface DialogueDraftRowSeed {
  readonly sourceLineNumber: number;
  /** Optional 1-based logical dialogue ordinal preserved across unresolved lines and partial commits. */
  readonly logicalOrdinal?: number;
  readonly text: string;
  readonly speakerType: DialogueSpeakerType;
  readonly characterId?: string;
  readonly speakerName: string;
  readonly existingDialogueId?: string;
  /** Portable manifest identity; survives reorder/edit round-trips. */
  readonly lineKey?: string;
  /**
   * Explicitly keeps this draft row unselected for audio (`manualAudioAssetId: null`)
   * until the author manually chooses a recording, preventing fallback to
   * `<ordinal>_<speakerName>` auto-matching or stale confirmed caches (e.g. for
   * out-of-scope CSV rows preserved as plain text).
   */
  readonly explicitAudioUnselected?: boolean;
  readonly confirmedAudioAssetId?: string;
  readonly sourceStartMs?: number;
  readonly sourceEndMs?: number;
}

export interface StableDialogueDraftRow extends DialogueDraftRowSeed {
  readonly draftRowId: string;
  readonly confirmedSpeakerKey?: string;
}

/**
 * Creates a monotonic session-scoped `draftRowId` generator so deleting a row
 * and adding a new row in the same editing session never reuses a retired ID.
 */
export function createDraftRowIdGenerator(
  prefix = 'draft-row',
): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `${prefix}-${counter}`;
  };
}

/** Imported identity of one CSV row, waiting for its draft row to appear. */
export interface DialogueManifestPendingIdentity {
  readonly lineKey?: string;
  readonly dialogueId?: string;
  readonly speaker: string;
  readonly text: string;
  /** Out-of-scope CSV rows stay plain text and must remain explicitly unselected. */
  readonly explicitAudioUnselected?: boolean;
}

/**
 * One-shot bridge from imported CSV rows to draft rows.
 *
 * The slot is the CSV row position, and a row only takes the identity of **its
 * own** slot. Rows whose slot is empty or marked out-of-scope never inherit an
 * identical line from elsewhere, and an identity is retired once consumed so a
 * later re-number cannot re-apply it.
 */
export function attachDialogueManifestIdentities(
  rows: readonly StableDialogueDraftRow[],
  pendingByIdentitySlot: Map<number, DialogueManifestPendingIdentity>,
): StableDialogueDraftRow[] {
  if (pendingByIdentitySlot.size === 0) return [...rows];
  return rows.map((row) => {
    if (row.lineKey || row.existingDialogueId || row.explicitAudioUnselected) {
      return row;
    }
    const identity = pendingByIdentitySlot.get(row.sourceLineNumber);
    if (!identity) return row;
    pendingByIdentitySlot.delete(row.sourceLineNumber);
    if (identity.explicitAudioUnselected) {
      // This slot only carries a negative audio-selection decision, never a
      // dialogue or recording identity. Text trimming/newline normalization
      // (or an ambiguous edit) must not re-enable numbered audio matching.
      const next: StableDialogueDraftRow = {
        ...row,
        explicitAudioUnselected: true,
      };
      return next;
    }
    if (identity.text !== row.text || identity.speaker !== row.speakerName) {
      // The CSV row at this position is not the row that was created (invalid,
      // foreign or manually remapped): drop the identity instead of guessing.
      return row;
    }
    return {
      ...row,
      ...(identity.lineKey ? { lineKey: identity.lineKey } : {}),
      ...(identity.dialogueId ? { existingDialogueId: identity.dialogueId } : {}),
    };
  });
}

export interface DialogueAudioMatchRequest {
  readonly draftRowId: string;
  /** 1-based ordinal used for `<ordinal>_<speakerName>` initial matching. */
  readonly ordinal: number;
  readonly sourceLineNumber: number;
  readonly text: string;
  readonly speakerType: DialogueSpeakerType;
  readonly characterId?: string;
  readonly speakerName: string;
  /** Priority 1: existing formal Dialogue.id in target shot. */
  readonly existingDialogueId?: string;
  /** Priority 2: previously confirmed AudioAsset.id on this stable draftRowId. */
  readonly confirmedAudioAssetId?: string;
  /** Explicit manual pick (`string`) or explicit clear (`null`). */
  readonly manualAudioAssetId?: string | null;
  /** Optional explicit source start offset in ms (defaults to 0 or existing clip offset). */
  readonly sourceStartMs?: number;
  /** Optional explicit source end in ms (defaults to asset.durationMs). */
  readonly sourceEndMs?: number;
  /** An authoritative episode time table may round the recording tail up by one millisecond. */
  readonly allowOneMsSourceTailTrim?: boolean;
}

export interface DialogueAudioMatchRow {
  readonly draftRowId: string;
  readonly ordinal: number;
  readonly sourceLineNumber: number;
  readonly text: string;
  readonly speakerType: DialogueSpeakerType;
  readonly characterId?: string;
  readonly speakerName: string;
  readonly existingDialogueId?: string;
  readonly audioAsset: AudioAsset | null;
  readonly audioAssetId: string | null;
  readonly fileName: string | null;
  readonly sourceStartMs: number | null;
  readonly sourceEndMs: number | null;
  readonly durationMs: number | null;
  readonly sourceTailTrimmedMs?: 1;
  readonly matchSource: DialogueAudioMatchSource;
  readonly issue: DialogueAudioMatchIssueCode | null;
  readonly issueMessage: string | null;
  readonly ambiguousCandidates: readonly AudioAsset[];
  readonly ready: boolean;
}

export interface DialogueAudioMatchReport {
  readonly rows: readonly DialogueAudioMatchRow[];
  readonly readyRows: readonly DialogueAudioMatchRow[];
  readonly draftRows: readonly DialogueAudioMatchRow[];
  readonly readyCount: number;
  readonly draftCount: number;
  readonly totalDurationMs: number;
  readonly allReady: boolean;
  readonly hasCommitableSubset: boolean;
}

export interface DialogueAudioScheduleRowInput {
  readonly presentation?: TimedDialoguePresentation;
  readonly draftRowId: string;
  readonly pauseAfterMs?: number;
  readonly sourceLineNumber: number;
  readonly text: string;
  readonly speakerType: DialogueSpeakerType;
  readonly characterId?: string;
  readonly speakerLayerId?: string | null;
  readonly existingDialogueId?: string;
  readonly audioAssetId?: string | null;
  /** Authoritative shot-local start; legacy callers omit this and pack rows. */
  readonly atMs?: number;
  /** Explicit subtitle duration; the recording retains its own source range. */
  readonly durationMs?: number;
  /** Explicit source start offset in ms (defaults to 0). */
  readonly sourceStartMs?: number | null;
  /** Explicit source end in ms (defaults to asset.durationMs). */
  readonly sourceEndMs?: number | null;
}

export interface PlanDialogueAudioScheduleInput {
  readonly shotId: string;
  readonly startMs: number;
  readonly gapMs?: number;
  readonly speechPace?: number;
  readonly overlap?: boolean;
  readonly rows: readonly DialogueAudioScheduleRowInput[];
}

export interface PlannedDialogueAudioRow {
  readonly presentation?: TimedDialoguePresentation;
  readonly draftRowId: string;
  readonly sourceLineNumber: number;
  readonly text: string;
  readonly speakerType: DialogueSpeakerType;
  readonly characterId?: string;
  readonly speakerLayerId?: string | null;
  readonly existingDialogueId?: string;
  readonly audioAssetId: string | null;
  readonly sourceStartMs: number | null;
  readonly sourceEndMs: number | null;
  readonly durationMode: 'auto' | 'manual';
  readonly audioEndMs: number | null;
  readonly durationMs: number;
  readonly startMs: number;
  readonly endMs: number;
}

export type DialogueAudioScheduleBlockerCode =
  | 'SHOT_NOT_FOUND'
  | 'INVALID_START_TIME'
  | 'EMPTY_BATCH'
  | 'CHARACTER_NOT_FOUND'
  | 'SPEAKER_INSTANCE_UNRESOLVED'
  | 'DIALOGUE_NOT_FOUND'
  | 'INVALID_TEXT'
  | 'INVALID_DURATION'
  | 'INVALID_PRESENTATION'
  | 'AUDIO_ASSET_NOT_FOUND'
  | 'AUDIO_ASSET_NOT_READY'
  | 'SOURCE_RANGE_INVALID'
  | 'TIME_OVERFLOW'
  | 'DIALOGUE_OVERLAP'
  | 'DUPLICATE_DIALOGUE_IDENTITY';

export interface DialogueAudioScheduleBlocker {
  readonly code: DialogueAudioScheduleBlockerCode;
  readonly message: string;
  readonly draftRowId?: string;
  readonly sourceLineNumber?: number;
  readonly conflictDialogueId?: string;
  readonly conflictRangeMs?: { readonly startMs: number; readonly endMs: number };
}

export interface DialogueAudioSchedulePlan {
  readonly shotId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly totalDurationMs: number;
  readonly shotDurationMs: number;
  readonly remainingDurationMs: number;
  readonly needsShotExtension: boolean;
  readonly extensionToMs: number | null;
  readonly rows: readonly PlannedDialogueAudioRow[];
  readonly blockers: readonly DialogueAudioScheduleBlocker[];
  readonly ready: boolean;
}

export type AutoSubtitleAudioErrorCode =
  | DialogueAudioScheduleBlockerCode
  | 'EXTENSION_REQUIRED'
  | 'STALE_EXTENSION_CONFIRMATION'
  | 'GENERATION_INVARIANT_FAILED';

export class AutoSubtitleAudioError extends Error {
  constructor(
    readonly code: AutoSubtitleAudioErrorCode,
    message: string,
    readonly sourceLineNumber?: number,
  ) {
    super(message);
    this.name = 'AutoSubtitleAudioError';
  }
}

export interface ApplyDialogueAudioScheduleInput
  extends PlanDialogueAudioScheduleInput {
  /** Must equal `plan.extensionToMs` when `plan.needsShotExtension` is true. */
  readonly extendShotToMs?: number;
}

export interface ApplyDialogueAudioScheduleResult {
  readonly project: Project;
  readonly plan: DialogueAudioSchedulePlan;
  readonly dialogueIds: readonly string[];
  readonly audioClipIds: readonly (string | null)[];
  readonly previousShotDurationMs: number;
  readonly nextShotDurationMs: number;
}

/**
 * Offline estimate for subtitle rehearsal, not a guarantee about recorded
 * speech. Han/kana/hangul units speak faster than whitespace-delimited words;
 * punctuation contributes deterministic phrase/sentence pauses.
 */
export function estimateUnvoicedDialogueDurationMs(text: string, speechPace = 1): number {
  const normalized = text.normalize('NFKC');
  const syllabicPattern = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
  const syllabicCount = normalized.match(syllabicPattern)?.length ?? 0;
  const wordCount = normalized.replace(syllabicPattern, ' ').match(/[\p{L}\p{N}\p{M}]+(?:['’-][\p{L}\p{N}\p{M}]+)*/gu)?.length ?? 0;
  const phraseCount = normalized.match(/[,;:、،；：]+/gu)?.length ?? 0;
  const stopCount = normalized.match(/[.!?。！？؟]+|\n+/gu)?.length ?? 0;
  return Math.max(integerFrameSpanMs(), snapToFrame(
    Math.max(650, syllabicCount * 170 + wordCount * 320 + phraseCount * 140 + stopCount * 270) / speechPace,
  ));
}

/** A genuine absence or explicit opt-out, not failed/ambiguous real media. */
export function canScheduleUnvoicedDialogue(match: DialogueAudioMatchRow | null): boolean {
  return match === null || match.issue === 'AUDIO_NOT_FOUND' || match.issue === 'AUDIO_UNSELECTED';
}

export function dialogueDraftSpeakerKey(input: {
  speakerType: DialogueSpeakerType;
  characterId?: string;
}): string {
  return input.speakerType === DIALOGUE_SPEAKER_NARRATOR
    ? 'narrator'
    : `character:${input.characterId ?? ''}`;
}

export function audioAssetDisplayFileName(asset: AudioAsset): string {
  const normalized = asset.relativePath.replaceAll('\\', '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || asset.name;
}

/**
 * Name index for manifest imports. Values are candidate **sets** so two assets
 * sharing a name stay ambiguous instead of resolving to whichever was indexed
 * last, which would silently bind the wrong recording.
 */
export type AudioAssetFileNameIndex = ReadonlyMap<
  string,
  ReadonlyMap<string, AudioAsset>
>;

export function buildAudioAssetFileNameIndex(
  assets: readonly AudioAsset[],
): AudioAssetFileNameIndex {
  const index = new Map<string, Map<string, AudioAsset>>();
  for (const asset of assets) {
    for (const raw of [asset.name, audioAssetDisplayFileName(asset)]) {
      if (!raw) continue;
      for (const key of new Set([raw, raw.toLocaleLowerCase()])) {
        const bucket = index.get(key) ?? new Map<string, AudioAsset>();
        bucket.set(asset.id, asset);
        index.set(key, bucket);
      }
    }
  }
  return index;
}

/** Distinct candidates across raw/display/case-normalized name lookups. */
export function resolveAudioAssetFileNameCandidates(
  index: AudioAssetFileNameIndex,
  fileName: string,
): AudioAsset[] {
  const merged = new Map<string, AudioAsset>();
  for (const key of new Set([fileName, fileName.toLocaleLowerCase()])) {
    for (const [id, asset] of index.get(key) ?? []) {
      merged.set(id, asset);
    }
  }
  return [...merged.values()];
}

export function formatAudioDurationMs(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) return '—';
  const seconds = (milliseconds / 1_000).toFixed(3).replace(/\.?0+$/u, '');
  return `${seconds} 秒`;
}

function parseNumberedAudioStem(
  fileName: string,
  hasExtension: boolean,
): { sequence: number; roleName: string } | null {
  const extensionIndex = hasExtension ? fileName.lastIndexOf('.') : -1;
  const stem =
    extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName;
  const match = /^(\d+)_([^/]+)$/u.exec(stem);
  if (!match) return null;
  const sequence = Number(match[1]);
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null;
  return { sequence, roleName: match[2]! };
}

export function parseNumberedAudioAsset(
  asset: AudioAsset,
): NumberedAudioAsset | null {
  // Imported assets keep the original filename stem in `name` even when the
  // stored relative path carries a collision hash. Prefer `name`; fall back to
  // the relative path filename.
  const fromName = parseNumberedAudioStem(asset.name, false);
  const fromPath = fromName
    ? null
    : parseNumberedAudioStem(audioAssetDisplayFileName(asset), true);
  const parsed = fromName ?? fromPath;
  return parsed ? { asset, ...parsed } : null;
}

export function isAudioAssetReady(asset: AudioAsset): boolean {
  return (
    asset.kind === 'audio' &&
    asset.metadata?.status !== 'error' &&
    Number.isSafeInteger(asset.durationMs) &&
    (asset.durationMs ?? 0) > 0
  );
}

function sameCanonicalName(left: string, right: string): boolean {
  return left.normalize('NFC') === right.normalize('NFC');
}

/**
 * Reconciles incoming parsed lines against previous session draft rows so
 * inserting, deleting, or reordering lines preserves stable `draftRowId` and
 * confirmed audio bindings for unchanged rows.
 */
export function reconcileDialogueDraftRows(
  previousRows: readonly StableDialogueDraftRow[],
  nextSeeds: readonly DialogueDraftRowSeed[],
  createDraftRowId?: () => string,
  explicitLineMapping = false,
): StableDialogueDraftRow[] {
  const existingIds = new Set(previousRows.map((row) => row.draftRowId));
  let maxNumericSuffix = previousRows.length;
  for (const row of previousRows) {
    const suffixMatch = /^draft-row-(\d+)$/u.exec(row.draftRowId);
    if (suffixMatch) {
      const parsed = Number(suffixMatch[1]);
      if (Number.isSafeInteger(parsed) && parsed > maxNumericSuffix) {
        maxNumericSuffix = parsed;
      }
    }
  }
  let counter = maxNumericSuffix + 1;
  const nextId = (): string => {
    if (createDraftRowId) {
      let candidate = createDraftRowId();
      while (existingIds.has(candidate)) {
        candidate = createDraftRowId();
      }
      existingIds.add(candidate);
      return candidate;
    }
    while (existingIds.has(`draft-row-${counter}`)) {
      counter += 1;
    }
    const id = `draft-row-${counter}`;
    existingIds.add(id);
    counter += 1;
    return id;
  };

  const available = new Set<number>(explicitLineMapping ? [] : previousRows.map((_, index) => index));
  const matchedPrevious: Array<StableDialogueDraftRow | null> = nextSeeds.map(
    () => null,
  );

  if (explicitLineMapping) {
    // Quick creation has already reconciled identities within stable drafts.
    // Matching again by global speaker/text would steal identical cues from another shot.
    const byLine = new Map(previousRows.map(row => [row.sourceLineNumber, row]));
    nextSeeds.forEach((seed, index) => {
      const previous = byLine.get(seed.sourceLineNumber);
      if (previous && previous.logicalOrdinal === seed.logicalOrdinal && previous.text === seed.text &&
          dialogueDraftSpeakerKey(previous) === dialogueDraftSpeakerKey(seed)) matchedPrevious[index] = previous;
    });
  }

  // Pass 0: portable manifest lineKey is the strongest cross-session identity;
  // it survives reorder and single-line text edits.
  nextSeeds.forEach((seed, nextIndex) => {
    if (!seed.lineKey) return;
    for (const prevIndex of available) {
      const prev = previousRows[prevIndex]!;
      if (prev.lineKey === seed.lineKey) {
        matchedPrevious[nextIndex] = prev;
        available.delete(prevIndex);
        break;
      }
    }
  });

  // Pass 1: exact existingDialogueId match.
  nextSeeds.forEach((seed, nextIndex) => {
    if (!seed.existingDialogueId) return;
    for (const prevIndex of available) {
      const prev = previousRows[prevIndex]!;
      if (prev.existingDialogueId === seed.existingDialogueId) {
        matchedPrevious[nextIndex] = prev;
        available.delete(prevIndex);
        break;
      }
    }
  });

  // Pass 2: exact (speakerKey, text) match in order — survives inserts,
  // deletes, and reorders without cross-wiring confirmed bindings.
  nextSeeds.forEach((seed, nextIndex) => {
    if (matchedPrevious[nextIndex]) return;
    const seedSpeakerKey = dialogueDraftSpeakerKey(seed);
    for (const prevIndex of available) {
      const prev = previousRows[prevIndex]!;
      if (
        dialogueDraftSpeakerKey(prev) === seedSpeakerKey &&
        prev.text === seed.text
      ) {
        matchedPrevious[nextIndex] = prev;
        available.delete(prevIndex);
        break;
      }
    }
  });

  // Pass 3: in-place text edit at the same sourceLineNumber with the same
  // speaker preserves the row's draft identity and confirmed audio binding.
  nextSeeds.forEach((seed, nextIndex) => {
    if (matchedPrevious[nextIndex]) return;
    const seedSpeakerKey = dialogueDraftSpeakerKey(seed);
    for (const prevIndex of available) {
      const prev = previousRows[prevIndex]!;
      if (
        prev.sourceLineNumber === seed.sourceLineNumber &&
        dialogueDraftSpeakerKey(prev) === seedSpeakerKey
      ) {
        matchedPrevious[nextIndex] = prev;
        available.delete(prevIndex);
        break;
      }
    }
  });

  return nextSeeds.map((seed, index) => {
    const prev = matchedPrevious[index];
    const speakerKey = dialogueDraftSpeakerKey(seed);
    if (!prev) {
      return {
        ...seed,
        draftRowId: nextId(),
        ...(!seed.explicitAudioUnselected && seed.confirmedAudioAssetId
          ? { confirmedSpeakerKey: speakerKey }
          : {}),
      };
    }

    const sameSpeaker =
      (prev.confirmedSpeakerKey ?? dialogueDraftSpeakerKey(prev)) === speakerKey;
    const explicitAudioUnselected =
      prev.explicitAudioUnselected || seed.explicitAudioUnselected || undefined;
    const confirmedAudioAssetId = explicitAudioUnselected
      ? undefined
      : seed.confirmedAudioAssetId ??
        (sameSpeaker ? prev.confirmedAudioAssetId : undefined);
    const sourceStartMs =
      seed.sourceStartMs ?? (sameSpeaker ? prev.sourceStartMs : undefined);
    const sourceEndMs =
      seed.sourceEndMs ?? (sameSpeaker ? prev.sourceEndMs : undefined);

    return {
      ...seed,
      draftRowId: prev.draftRowId,
      // An already-matched draft row keeps its own portable identity. A later
      // seed (e.g. positional manifest lookup after partial commit) must never
      // overwrite it onto another dialogue/lineKey.
      ...(prev.existingDialogueId ?? seed.existingDialogueId
        ? {
            existingDialogueId:
              prev.existingDialogueId ?? seed.existingDialogueId,
          }
        : {}),
      ...(prev.lineKey ?? seed.lineKey
        ? { lineKey: prev.lineKey ?? seed.lineKey }
        : {}),
      ...(explicitAudioUnselected ? { explicitAudioUnselected: true } : {}),
      ...(confirmedAudioAssetId !== undefined
        ? { confirmedAudioAssetId, confirmedSpeakerKey: speakerKey }
        : {}),
      ...(sourceStartMs !== undefined ? { sourceStartMs } : {}),
      ...(sourceEndMs !== undefined ? { sourceEndMs } : {}),
    };
  });
}

function validateAudioAssetReadiness(asset: AudioAsset): {
  issue: DialogueAudioMatchIssueCode | null;
  message: string | null;
} {
  if (asset.metadata?.status === 'error') {
    return {
      issue: 'AUDIO_ERROR',
      message: '所选配音无法读取，请更换配音。',
    };
  }
  if (asset.durationMs === undefined) {
    return {
      issue: 'AUDIO_PENDING',
      message: '所选配音尚未就绪（缺少真实时长），将保留在草稿。',
    };
  }
  if (!Number.isSafeInteger(asset.durationMs) || asset.durationMs < 1) {
    return {
      issue: 'AUDIO_DURATION_INVALID',
      message: '所选配音时长无效，请更换配音。',
    };
  }
  return { issue: null, message: null };
}

function autoMatchNumberedAudio(
  ordinal: number,
  speakerName: string,
  numbered: readonly NumberedAudioAsset[],
): {
  asset: AudioAsset | null;
  issue: DialogueAudioMatchIssueCode | null;
  message: string | null;
  ambiguousCandidates: readonly AudioAsset[];
} {
  const sameSequence = numbered.filter(
    (candidate) => candidate.sequence === ordinal,
  );
  if (sameSequence.length > 1) {
    return {
      asset: null,
      issue: 'AUDIO_AMBIGUOUS',
      message: `第 ${ordinal} 句存在多个同编号配音，请手动选择。`,
      ambiguousCandidates: sameSequence.map((candidate) => candidate.asset),
    };
  }
  if (sameSequence.length === 0) {
    return {
      asset: null,
      issue: 'AUDIO_NOT_FOUND',
      message: `未找到第 ${ordinal} 句配音（${ordinal}_${speakerName}），可手动选择或留作草稿。`,
      ambiguousCandidates: [],
    };
  }
  const candidate = sameSequence[0]!;
  if (!sameCanonicalName(candidate.roleName, speakerName)) {
    return {
      asset: null,
      issue: 'AUDIO_ROLE_MISMATCH',
      message: `第 ${ordinal} 句配音名称为“${candidate.roleName}”，与“${speakerName}”不一致，请手动选择。`,
      ambiguousCandidates: [candidate.asset],
    };
  }
  return {
    asset: candidate.asset,
    issue: null,
    message: null,
    ambiguousCandidates: [],
  };
}

/**
 * Pure audio matcher shared by WF-01 and WF-04.
 *
 * Resolution priority per row:
 * - Explicit `manualAudioAssetId` (user pick or explicit clear `null`)
 * - Priority 1: `existingDialogueId` -> bound AudioClip.assetId in `shotId`
 * - Priority 2: `confirmedAudioAssetId` -> previously confirmed binding on this draftRowId
 * - Priority 3: unique `<ordinal>_<speakerName>` match
 *
 * Explicit manual reuse of the same AudioAsset across multiple lines is allowed
 * (each Dialogue receives its own AudioClip). Unready/missing/ambiguous rows
 * stay draft without blocking the ready subset.
 */
export function matchDialogueAudioRows(
  project: Project,
  requests: readonly DialogueAudioMatchRequest[],
  options: { readonly shotId?: string } = {},
): DialogueAudioMatchReport {
  const audioAssets = project.assets.filter(
    (asset): asset is AudioAsset => asset.kind === 'audio',
  );
  const audioById = new Map(audioAssets.map((asset) => [asset.id, asset]));
  const numbered = audioAssets
    .map(parseNumberedAudioAsset)
    .filter((candidate): candidate is NumberedAudioAsset => candidate !== null);
  const shot = options.shotId
    ? project.shots.find((candidate) => candidate.id === options.shotId)
    : undefined;

  // Pass A: identify assets explicitly bound by manual, existingDialogueId, or
  // confirmed bindings so Priority 3 automatic `<ordinal>_<speakerName>` matching
  // never silently double-binds an already-bound audio asset onto a newly
  // inserted row. Explicit manual reuse remains allowed.
  const claimedAutoAssetIds = new Set<string>();
  for (const request of requests) {
    if (request.manualAudioAssetId !== undefined) {
      if (request.manualAudioAssetId !== null && audioById.has(request.manualAudioAssetId)) {
        claimedAutoAssetIds.add(request.manualAudioAssetId);
      }
      continue;
    }
    const existingDialogue =
      request.existingDialogueId && shot
        ? shot.dialogues.find(
            (candidate) => candidate.id === request.existingDialogueId,
          )
        : undefined;
    const existingClip =
      existingDialogue?.audioClipId && shot
        ? shot.audioClips.find((clip) => clip.id === existingDialogue.audioClipId)
        : undefined;
    if (existingClip) {
      if (audioById.has(existingClip.assetId)) {
        claimedAutoAssetIds.add(existingClip.assetId);
      }
      continue;
    }
    if (
      request.confirmedAudioAssetId !== undefined &&
      audioById.has(request.confirmedAudioAssetId)
    ) {
      claimedAutoAssetIds.add(request.confirmedAudioAssetId);
    }
  }

  const rows: DialogueAudioMatchRow[] = requests.map((request) => {
    let audioAsset: AudioAsset | null = null;
    let matchSource: DialogueAudioMatchSource;
    let issue: DialogueAudioMatchIssueCode | null = null;
    let issueMessage: string | null = null;
    let ambiguousCandidates: readonly AudioAsset[] = [];
    let defaultSourceStartMs = 0;
    let defaultSourceEndMs: number | undefined;

    if (request.manualAudioAssetId !== undefined) {
      matchSource = 'manual';
      if (request.manualAudioAssetId === null) {
        issue = 'AUDIO_UNSELECTED';
        issueMessage = '未选择配音，将保留在草稿。';
      } else {
        audioAsset = audioById.get(request.manualAudioAssetId) ?? null;
        if (!audioAsset) {
          issue = 'AUDIO_SELECTION_MISSING';
          issueMessage = '所选配音已从素材库移除，请重新选择。';
        }
      }
    } else {
      // Priority 1: existing formal Dialogue.id in shot
      const existingDialogue =
        request.existingDialogueId && shot
          ? shot.dialogues.find(
              (candidate) => candidate.id === request.existingDialogueId,
            )
          : undefined;
      const existingClip =
        existingDialogue?.audioClipId && shot
          ? shot.audioClips.find(
              (clip) => clip.id === existingDialogue.audioClipId,
            )
          : undefined;
      if (existingClip) {
        matchSource = 'existing-dialogue';
        audioAsset = audioById.get(existingClip.assetId) ?? null;
        defaultSourceStartMs = existingClip.offsetMs;
        defaultSourceEndMs =
          existingClip.offsetMs + (existingClip.endMs - existingClip.startMs);
        if (!audioAsset) {
          issue = 'AUDIO_SELECTION_MISSING';
          issueMessage = '已有对白绑定的配音素材不存在，请重新选择。';
        }
      } else if (request.confirmedAudioAssetId !== undefined) {
        // Priority 2: previously confirmed audioAssetId on this draftRowId
        matchSource = 'confirmed';
        audioAsset = audioById.get(request.confirmedAudioAssetId) ?? null;
        if (!audioAsset) {
          issue = 'AUDIO_SELECTION_MISSING';
          issueMessage = '已确认的配音已从素材库移除，请重新选择。';
        }
      } else {
        // Priority 3: unique `<ordinal>_<speakerName>` match
        const automatic = autoMatchNumberedAudio(
          request.ordinal,
          request.speakerName,
          numbered,
        );
        if (automatic.asset && claimedAutoAssetIds.has(automatic.asset.id)) {
          audioAsset = null;
          matchSource = 'none';
          issue = 'AUDIO_AMBIGUOUS';
          issueMessage = `第 ${request.ordinal} 句配音“${automatic.asset.name}”已绑定到其他台词，请手动选择。`;
          ambiguousCandidates = [automatic.asset];
        } else {
          audioAsset = automatic.asset;
          matchSource = automatic.asset ? 'auto-numbered' : 'none';
          issue = automatic.issue;
          issueMessage = automatic.message;
          ambiguousCandidates = automatic.ambiguousCandidates;
        }
      }
    }

    let sourceStartMs: number | null = null;
    let sourceEndMs: number | null = null;
    let durationMs: number | null = null;
    let sourceTailTrimmedMs: 1 | undefined;

    if (audioAsset && !issue) {
      const readiness = validateAudioAssetReadiness(audioAsset);
      if (readiness.issue) {
        issue = readiness.issue;
        issueMessage = readiness.message;
      } else {
        const assetDurationMs = audioAsset.durationMs!;
        const start = request.sourceStartMs ?? defaultSourceStartMs;
        const requestedEnd = request.sourceEndMs ?? defaultSourceEndMs ?? assetDurationMs;
        const range = resolveRecordingSourceRange(start, requestedEnd, assetDurationMs,
          request.allowOneMsSourceTailTrim === true && request.sourceEndMs !== undefined);
        if (!range) {
          issue = 'SOURCE_RANGE_INVALID';
          issueMessage = `源区间 ${start}–${requestedEnd}ms 超出音频真实时长 ${formatAudioDurationMs(assetDurationMs)}。`;
        } else {
          sourceStartMs = range.startMs;
          sourceEndMs = range.endMs;
          durationMs = range.endMs - range.startMs;
          sourceTailTrimmedMs = range.sourceTailTrimmedMs;
        }
      }
    }

    return {
      draftRowId: request.draftRowId,
      ordinal: request.ordinal,
      sourceLineNumber: request.sourceLineNumber,
      text: request.text,
      speakerType: request.speakerType,
      ...(request.characterId ? { characterId: request.characterId } : {}),
      speakerName: request.speakerName,
      ...(request.existingDialogueId
        ? { existingDialogueId: request.existingDialogueId }
        : {}),
      audioAsset,
      audioAssetId: audioAsset?.id ?? null,
      fileName: audioAsset ? audioAssetDisplayFileName(audioAsset) : null,
      sourceStartMs,
      sourceEndMs,
      durationMs,
      ...(sourceTailTrimmedMs ? { sourceTailTrimmedMs } : {}),
      matchSource,
      issue,
      issueMessage,
      ambiguousCandidates,
      ready: issue === null && audioAsset !== null && durationMs !== null,
    };
  });

  const readyRows = rows.filter((row) => row.ready);
  const draftRows = rows.filter((row) => !row.ready);
  const totalDurationMs = readyRows.reduce(
    (sum, row) => sum + (row.durationMs ?? 0),
    0,
  );

  return {
    rows,
    readyRows,
    draftRows,
    readyCount: readyRows.length,
    draftCount: draftRows.length,
    totalDurationMs,
    allReady: rows.length > 0 && readyRows.length === rows.length,
    hasCommitableSubset: readyRows.length > 0,
  };
}

/**
 * Shared formal timing planner and atomic applier for WF-01 & WF-04.
 * Never mutates input Project; delegates formal commit to ShotService +
 * DialogueService.createManyTimed.
 */
export class AutoSubtitleAudioService {
  constructor(
    private readonly dialogues = new DialogueService(),
    private readonly shots = new ShotService(),
  ) {}

  plan(
    project: Project,
    input: PlanDialogueAudioScheduleInput,
  ): DialogueAudioSchedulePlan {
    const shot = project.shots.find((candidate) => candidate.id === input.shotId);
    const blockers: DialogueAudioScheduleBlocker[] = [];
    if (!shot) {
      return {
        shotId: input.shotId,
        startMs: input.startMs,
        endMs: input.startMs,
        totalDurationMs: 0,
        shotDurationMs: 0,
        remainingDurationMs: 0,
        needsShotExtension: false,
        extensionToMs: null,
        rows: [],
        blockers: [
          {
            code: 'SHOT_NOT_FOUND',
            message: '当前镜头已不存在，请重新选择镜头。',
          },
        ],
        ready: false,
      };
    }

    if (
      !Number.isSafeInteger(input.startMs) ||
      input.startMs < 0 ||
      input.startMs > shot.durationMs
    ) {
      blockers.push({
        code: 'INVALID_START_TIME',
        message: '当前排轴起点无效，请重新定位播放头。',
      });
    }
    const gapMs = input.gapMs ?? 0;
    const speechPace = input.speechPace ?? 1;
    if (!Number.isFinite(speechPace) || speechPace < 0.5 || speechPace > 2) {
      blockers.push({ code: 'INVALID_DURATION', message: '对白语速必须在 0.5–2 倍之间。' });
    }
    if (!Number.isSafeInteger(gapMs) || gapMs < 0) {
      blockers.push({ code: 'INVALID_START_TIME', message: '对白间隔须为非负整数毫秒。' });
    }
    if (input.rows.length === 0) {
      blockers.push({
        code: 'EMPTY_BATCH',
        message: '没有可排轴的对白。',
      });
    }

    const updatedExistingIds = new Set(
      input.rows
        .map((row) => row.existingDialogueId)
        .filter((id): id is string => id !== undefined),
    );
    const identityOwners = new Map<string, DialogueAudioScheduleRowInput>();
    for (const row of input.rows) {
      const dialogueId = row.existingDialogueId;
      if (dialogueId === undefined) continue;
      if (!identityOwners.has(dialogueId)) {
        identityOwners.set(dialogueId, row);
        continue;
      }
      blockers.push({
        code: 'DUPLICATE_DIALOGUE_IDENTITY',
        message:
          `第 ${row.sourceLineNumber} 行与第 ${identityOwners.get(dialogueId)!.sourceLineNumber} 行` +
          '指向同一条已有对白，请为其中一行解除或更换身份。',
        draftRowId: row.draftRowId,
        sourceLineNumber: row.sourceLineNumber,
        conflictDialogueId: dialogueId,
      });
    }
    const existingTimedDialogues = shot.dialogues.filter(
      (dialogue) =>
        dialogue.endMs > dialogue.startMs &&
        !updatedExistingIds.has(dialogue.id),
    );

    // Absolute placement cannot move past an existing voice simply because
    // its subtitle finishes first. Resolve the live clip(s), not the splice's
    // archival source range. Legacy packed scheduling keeps its prior rules.
    const explicitRanges = input.rows.some(row => row.atMs !== undefined) ? (() => {
      const assets = new Map(project.assets.map(asset => [asset.id, asset]));
      return shot.dialogues.flatMap(dialogue => {
        if (updatedExistingIds.has(dialogue.id)) return [];
        const spans = resolveDialogueVoiceParts(shot, dialogue, id => assets.get(id)).map(
          ({ startMs, endMs }) => ({ id: dialogue.id, startMs, endMs }),
        );
        if (dialogue.endMs > dialogue.startMs) spans.push(dialogue);
        return spans;
      });
    })() : [];
    const plannedRows: PlannedDialogueAudioRow[] = [];
    let cursor =
      Number.isSafeInteger(input.startMs) && input.startMs >= 0
        ? input.startMs
        : 0;

    for (const row of input.rows) {
      let valid = true;
      if (row.atMs !== undefined) {
        if (!Number.isSafeInteger(row.atMs) || row.atMs < input.startMs || row.atMs >= shot.durationMs) {
          blockers.push({ code: 'INVALID_START_TIME', message: `第 ${row.sourceLineNumber} 行的绝对排轴位置不在指定镜头内。`,
            draftRowId: row.draftRowId, sourceLineNumber: row.sourceLineNumber });
          continue;
        }
        cursor = row.atMs;
      }
      const trimmedText = row.text.trim();
      if (trimmedText.length === 0) {
        blockers.push({
          code: 'INVALID_TEXT',
          message: `第 ${row.sourceLineNumber} 行台词为空。`,
          draftRowId: row.draftRowId,
          sourceLineNumber: row.sourceLineNumber,
        });
        valid = false;
      }

      if (row.speakerType !== DIALOGUE_SPEAKER_NARRATOR) {
        const character = row.characterId
          ? project.characters.find(
              (candidate) => candidate.id === row.characterId,
            )
          : undefined;
        if (!character) {
          blockers.push({
            code: 'CHARACTER_NOT_FOUND',
            message: `第 ${row.sourceLineNumber} 行的角色已不存在，请重新选择。`,
            draftRowId: row.draftRowId,
            sourceLineNumber: row.sourceLineNumber,
          });
          valid = false;
        }
      }

      if (row.existingDialogueId !== undefined) {
        const exists = shot.dialogues.some(
          (candidate) => candidate.id === row.existingDialogueId,
        );
        if (!exists) {
          blockers.push({
            code: 'DIALOGUE_NOT_FOUND',
            message: `第 ${row.sourceLineNumber} 行对应的已有字幕已不存在。`,
            draftRowId: row.draftRowId,
            sourceLineNumber: row.sourceLineNumber,
          });
          valid = false;
        }
      }

      const existing = row.existingDialogueId === undefined ? undefined :
        shot.dialogues.find(({ id }) => id === row.existingDialogueId);
      if (!valid) continue;
      if (row.atMs !== undefined) {
        const candidates = dialogueSpeakerCandidates(shot, row.speakerType === DIALOGUE_SPEAKER_NARRATOR ? undefined : row.characterId);
        const target = row.speakerLayerId === undefined && existing?.characterId === row.characterId ? existing?.speakerLayerId : row.speakerLayerId;
        if ((typeof target === 'string' && !candidates.some(({ id }) => id === target)) ||
            (target === undefined && candidates.length > 1)) {
          blockers.push({ code: 'SPEAKER_INSTANCE_UNRESOLVED',
            message: `第 ${row.sourceLineNumber} 行未定位到唯一说话实例；请选择实例或明确设为画外。`,
            draftRowId: row.draftRowId, sourceLineNumber: row.sourceLineNumber });
          continue;
        }
      }
      if (row.atMs !== undefined && existing?.voiceSplice) {
        blockers.push({ code: 'SOURCE_RANGE_INVALID',
          message: `第 ${row.sourceLineNumber} 行已有局部换声，请保留现有分段或先在专用换声入口处理。`,
          draftRowId: row.draftRowId, sourceLineNumber: row.sourceLineNumber, conflictDialogueId: existing.id });
        continue;
      }
      const volume = row.presentation?.voiceVolume;
      if (volume !== undefined && (row.audioAssetId == null || !Number.isFinite(volume) || volume < 0 || volume > 2)) {
        blockers.push({ code: 'INVALID_PRESENTATION', message: '对白音量必须绑定录音，并在 0–2 之间。',
          draftRowId: row.draftRowId, sourceLineNumber: row.sourceLineNumber });
        continue;
      }
      let sourceStartMs: number | null = null;
      let sourceEndMs: number | null = null;
      const existingDuration = existing ? existing.endMs - existing.startMs : 0;
      const existingManualDuration = existing?.audioDurationMode === 'manual' &&
        Number.isSafeInteger(existingDuration) && existingDuration > 0 ? existingDuration : undefined;
      let durationMs: number;
      if (row.durationMs !== undefined && (!Number.isSafeInteger(row.durationMs) || row.durationMs < 1)) {
        blockers.push({
          code: 'INVALID_DURATION',
          message: `第 ${row.sourceLineNumber} 行的对白时长必须是正整数毫秒。`,
          draftRowId: row.draftRowId,
          sourceLineNumber: row.sourceLineNumber,
        });
        continue;
      }
      if (row.audioAssetId == null) {
        if (existing?.audioClipId || existing?.preparedAudio) {
          blockers.push({
            code: 'AUDIO_ASSET_NOT_READY',
            message: `第 ${row.sourceLineNumber} 行已有配音来源，请先解除绑定或重新指定配音。`,
            draftRowId: row.draftRowId,
            sourceLineNumber: row.sourceLineNumber,
          });
          continue;
        }
        durationMs = row.durationMs ?? existingManualDuration ?? estimateUnvoicedDialogueDurationMs(trimmedText, speechPace);
      } else {
        const asset = project.assets.find(({ id }) => id === row.audioAssetId);
        if (!asset || asset.kind !== 'audio' || !isAudioAssetReady(asset)) {
          blockers.push({
            code: !asset || asset.kind !== 'audio' ? 'AUDIO_ASSET_NOT_FOUND' : 'AUDIO_ASSET_NOT_READY',
            message: `第 ${row.sourceLineNumber} 行所选配音不存在或尚未就绪。`,
            draftRowId: row.draftRowId,
            sourceLineNumber: row.sourceLineNumber,
          });
          continue;
        }
        sourceStartMs = row.sourceStartMs ?? 0;
        sourceEndMs = row.sourceEndMs ?? asset.durationMs!;
        if (!Number.isSafeInteger(sourceStartMs) || !Number.isSafeInteger(sourceEndMs) ||
          sourceStartMs < 0 || sourceEndMs <= sourceStartMs || sourceEndMs > asset.durationMs!) {
          blockers.push({
            code: 'SOURCE_RANGE_INVALID',
            message: `第 ${row.sourceLineNumber} 行音频源区间 ${sourceStartMs}–${sourceEndMs}ms 无效。`,
            draftRowId: row.draftRowId,
            sourceLineNumber: row.sourceLineNumber,
          });
          continue;
        }
        durationMs = sourceEndMs - sourceStartMs;
      }
      const manualDuration = row.durationMs ?? existingManualDuration;
      const endMs = cursor + (manualDuration ?? durationMs);
      const audioEndMs = row.audioAssetId == null ? null : cursor + durationMs;
      const occupiedEndMs = Math.max(endMs, audioEndMs ?? endMs);
      if (!Number.isSafeInteger(occupiedEndMs) || endMs <= cursor) {
        blockers.push({
          code: 'TIME_OVERFLOW',
          message: `第 ${row.sourceLineNumber} 行排轴时间超出范围。`,
          draftRowId: row.draftRowId,
          sourceLineNumber: row.sourceLineNumber,
        });
        continue;
      }

      const conflict = row.atMs === undefined
        ? existingTimedDialogues.find(dialogue => cursor < dialogue.endMs && endMs > dialogue.startMs)
        : explicitRanges.find(range => cursor < range.endMs && occupiedEndMs > range.startMs);
      const explicitConflict = row.atMs !== undefined && !input.overlap && plannedRows.find(
        (previous) => cursor < Math.max(previous.audioEndMs ?? 0, previous.endMs) && occupiedEndMs > previous.startMs,
      );
      if (explicitConflict) {
        blockers.push({ code: 'DIALOGUE_OVERLAP',
          message: `第 ${row.sourceLineNumber} 行与第 ${explicitConflict.sourceLineNumber} 行的绝对配音区间重叠，请明确允许抢话或校对时间。`,
          draftRowId: row.draftRowId, sourceLineNumber: row.sourceLineNumber });
        continue;
      }
      if (conflict && !input.overlap) {
        blockers.push({
          code: 'DIALOGUE_OVERLAP',
          message: `第 ${row.sourceLineNumber} 行（${formatAudioDurationMs(cursor)}–${formatAudioDurationMs(endMs)}）与已有字幕（${formatAudioDurationMs(conflict.startMs)}–${formatAudioDurationMs(conflict.endMs)}）重叠，请移动播放头或调整已有字幕。`,
          draftRowId: row.draftRowId,
          sourceLineNumber: row.sourceLineNumber,
          conflictDialogueId: conflict.id,
          conflictRangeMs: {
            startMs: conflict.startMs,
            endMs: conflict.endMs,
          },
        });
        cursor = endMs;
        continue;
      }

      plannedRows.push({
        draftRowId: row.draftRowId,
        sourceLineNumber: row.sourceLineNumber,
        text: trimmedText,
        speakerType: row.speakerType,
        ...(row.presentation ? { presentation: row.presentation } : {}),
        ...(row.characterId ? { characterId: row.characterId } : {}),
        ...(row.speakerLayerId !== undefined ? { speakerLayerId: row.speakerLayerId } : {}),
        ...(row.existingDialogueId
          ? { existingDialogueId: row.existingDialogueId }
          : {}),
        audioAssetId: row.audioAssetId ?? null,
        sourceStartMs,
        sourceEndMs,
        durationMode: manualDuration !== undefined ? 'manual' : 'auto',
        audioEndMs,
        durationMs,
        startMs: cursor,
        endMs,
      });
      const pauseAfter = Number.isSafeInteger(row.pauseAfterMs) ? Math.max(0, Math.min(3_000, row.pauseAfterMs ?? 0)) : 0;
      cursor = input.overlap ? input.startMs : occupiedEndMs + gapMs + pauseAfter;
    }

    const ready =
      blockers.length === 0 && plannedRows.length === input.rows.length;
    const endMs = ready ? plannedRows.reduce((end, row) => Math.max(end, row.endMs, row.audioEndMs ?? 0), input.startMs) : input.startMs;
    const totalDurationMs = ready ? endMs - input.startMs : 0;
    const needsShotExtension = ready && endMs > shot.durationMs;

    return {
      shotId: shot.id,
      startMs: input.startMs,
      endMs,
      totalDurationMs,
      shotDurationMs: shot.durationMs,
      remainingDurationMs: Math.max(0, shot.durationMs - input.startMs),
      needsShotExtension,
      extensionToMs: needsShotExtension ? endMs : null,
      rows: plannedRows,
      blockers,
      ready,
    };
  }

  apply(
    project: Project,
    input: ApplyDialogueAudioScheduleInput,
  ): ApplyDialogueAudioScheduleResult {
    const plan = this.plan(project, input);
    if (plan.blockers.length > 0 || !plan.ready) {
      const blocker = plan.blockers[0] ?? {
        code: 'EMPTY_BATCH' as const,
        message: '没有可排轴的对白。',
      };
      throw new AutoSubtitleAudioError(
        blocker.code,
        blocker.message,
        blocker.sourceLineNumber,
      );
    }

    if (plan.needsShotExtension && input.extendShotToMs === undefined) {
      throw new AutoSubtitleAudioError(
        'EXTENSION_REQUIRED',
        `本批排轴需要将镜头延长至 ${formatAudioDurationMs(plan.extensionToMs!)}，请先确认延长。`,
      );
    }
    if (
      (plan.needsShotExtension && input.extendShotToMs !== plan.extensionToMs) ||
      (!plan.needsShotExtension && input.extendShotToMs !== undefined)
    ) {
      throw new AutoSubtitleAudioError(
        'STALE_EXTENSION_CONFIRMATION',
        '镜头或排轴预览已变化，请重新确认延长时长。',
      );
    }

    const initialShot = project.shots.find((shot) => shot.id === plan.shotId)!;
    const previousShotDurationMs = initialShot.durationMs;
    const preparedProject = plan.needsShotExtension
      ? this.shots.setDuration(project, plan.shotId, plan.extensionToMs!)
      : project;

    const batchResult = this.dialogues.createManyTimed(
      preparedProject,
      {
        shotId: plan.shotId,
        lines: plan.rows.map((row) => ({
          ...(row.existingDialogueId
            ? { existingDialogueId: row.existingDialogueId }
            : {}),
          speakerType: row.speakerType,
          ...(row.presentation ? { presentation: row.presentation } : {}),
          ...(row.characterId ? { characterId: row.characterId } : {}),
          ...(row.speakerLayerId !== undefined ? { speakerLayerId: row.speakerLayerId } : {}),
          text: row.text,
          startMs: row.startMs,
          endMs: row.endMs,
          durationMode: row.durationMode,
          ...(row.audioAssetId !== null ? { audioAssetId: row.audioAssetId, audioEndMs: row.audioEndMs!, offsetMs: row.sourceStartMs! } : {}),
        })),
      },
    );

    const validatedProject = isValidatedBatchSnapshot(batchResult.project)
      ? batchResult.project
      : ProjectSchema.parse(batchResult.project);
    const resultShot = validatedProject.shots.find(
      (shot) => shot.id === plan.shotId,
    )!;

    // Verify exact post-commit invariants: subtitle timing, audio clip timing,
    // source offset, asset binding, and role match the plan identically.
    const invariantFailed = plan.rows.some((row, index) => {
      const dialogueId = batchResult.dialogueIds[index];
      const dialogue = resultShot.dialogues.find(
        (candidate) => candidate.id === dialogueId,
      );
      const clip = resultShot.audioClips.find(
        (candidate) => candidate.id === dialogue?.audioClipId,
      );
      if (!dialogue || dialogue.startMs !== row.startMs || dialogue.endMs !== row.endMs ||
          dialogue.audioDurationMode !== row.durationMode) return true;
      const presentation = row.presentation;
      if (presentation?.autoSpeechDisabled !== undefined && dialogue.autoSpeechDisabled !== presentation.autoSpeechDisabled ||
          presentation?.subtitlePosition !== undefined && dialogue.subtitleLocalStyle?.position !== presentation.subtitlePosition) return true;
      if (row.audioAssetId === null) return dialogue.audioClipId !== undefined;
      return (
        !clip ||
        clip.role !== 'dialogue' ||
        clip.assetId !== row.audioAssetId ||
        clip.startMs !== row.startMs ||
        clip.endMs !== row.audioEndMs ||
        clip.offsetMs !== row.sourceStartMs ||
        presentation?.voiceVolume !== undefined && clip.volume !== presentation.voiceVolume
      );
    });

    if (invariantFailed) {
      throw new AutoSubtitleAudioError(
        'GENERATION_INVARIANT_FAILED',
        '生成结果未能保持字幕、配音区间和源 offset 一致；工程未提交任何更改。',
      );
    }

    return {
      project: batchResult.project === project ? project : validatedProject,
      plan,
      dialogueIds: batchResult.dialogueIds,
      audioClipIds: batchResult.audioClipIds,
      previousShotDurationMs,
      nextShotDurationMs: resultShot.durationMs,
    };
  }
}
