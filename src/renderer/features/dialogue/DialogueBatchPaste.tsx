import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AutoSubtitleAudioService,
  attachDialogueManifestIdentities,
  buildAudioAssetFileNameIndex,
  canScheduleUnvoicedDialogue,
  createDraftRowIdGenerator,
  dialogueAudioManifestTextHash,
  dialogueDraftSpeakerKey,
  formatAudioDurationMs,
  matchDialogueAudioRows,
  parseDialogueAudioManifestCsv,
  pickDialogueAudioManifestLineBreak,
  reconcileDialogueDraftRows,
  resolveAudioAssetFileNameCandidates,
  resolveDialogueAudioManifestRows,
  restoreDialogueAudioManifestLineBreaks,
  serializeDialogueAudioManifestCsv,
  DialogueAudioManifestError,
  type AudioAsset,
  type Character,
  type Dialogue,
  type DialogueAudioManifestRow,
  type DialogueManifestPendingIdentity,
  type DialogueAudioMatchRequest,
  type DialogueAudioScheduleRowInput,
  type DialogueDraftRowSeed,
  type Shot,
  type StableDialogueDraftRow,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { dialogueStore } from '../../stores/dialogueStore';
import { useTimelineUi } from '../timeline/timelineUiStore';
import {
  CharacterAvatar,
  CharacterIdentityPicker,
  getCharacterAvatarAssetId,
  useCharacterAvatarThumbnails,
} from '../characters/CharacterIdentity';
import { ArrowDown, ArrowUp, Check, CircleAlert, CirclePlus, Download, Mic, Trash2, Upload, Volume2 } from 'lucide-react';
import {
  parseDialoguePaste,
  resolveDialoguePaste,
  type ParsedDialogueLine,
} from './parseDialoguePaste';
import { dialogueSpeakerName, NARRATOR_SPEAKER_NAME } from './dialogueSpeaker';
import {
  dialogueDraftIdentityKey,
  useDialogueAuthoringDraft,
  type DialogueAuthoringDraft,
} from './dialogueAuthoringDraft';
import { DecorativeIcon, IconButton } from '../../ui';
import { AssetAudioPreview } from '../assets/AssetAudioPreview';
import { ASSET_DRAG_MIME, isCurrentAssetBrowserDrop, parseAssetDropPayload } from '../assets/AssetDropPayload';
import { dialogueSpeakerCandidates } from '../../../domain/selectors/dialogue-speaker';
import { BatchSpeakerInstancePicker } from './DialoguePreparedAudioPicker';
import { editBatchSourceLines, type BatchLineEdit } from './dialogueBatchLineEdits';
import { DialogueFormalBatchActions } from './DialogueFormalBatchActions';
import { DialogueBatchAudioRow } from './DialogueBatchAudioRow';

interface ManualAudioOverride {
  assetId: string | null;
  speakerKey: string;
  sourceStartMs?: number;
  sourceEndMs?: number;
}

type PendingManifestLine = DialogueManifestPendingIdentity;

interface ImportedAudioBinding {
  readonly assetId: string | null;
  readonly sourceStartMs: number;
  readonly sourceEndMs: number;
  readonly textHash?: string;
}

function formalAudioBinding(shot: Shot, line: Dialogue): ImportedAudioBinding | undefined {
  const clip = shot.audioClips.find(({ id }) => id === line.audioClipId);
  return clip ? {
    assetId: clip.assetId, sourceStartMs: clip.offsetMs, sourceEndMs: clip.offsetMs + clip.endMs - clip.startMs,
  } : line.preparedAudio;
}

/**
 * Everything the batch surface must keep when the user leaves a Shot's task
 * and returns: stable draft-row identity, logical ordinals, CSV slots, imported
 * and manually confirmed audio bindings. It is transient UI draft state and is
 * stored by `DialogueAuthoringDraft` under the same (projectRoot, shotId)
 * identity as the draft text; it never enters Project, History or disk.
 */
interface BatchDraftSession {
  readonly projectInstanceId: number | null;
  readonly nextDraftRowId: () => string;
  readonly stableRows: readonly StableDialogueDraftRow[];
  readonly confirmedAudio: Record<string, { assetId: string; speakerKey: string }>;
  readonly preservedLineOrdinals: readonly {
    raw: string;
    logicalOrdinal: number;
  }[] | null;
  readonly committedMaxOrdinal: number;
  readonly pendingManifest: ReadonlyArray<readonly [number, PendingManifestLine]>;
  readonly importedAudio: ReadonlyArray<readonly [string, ImportedAudioBinding]>;
  readonly lineKeyByDraftRowId: ReadonlyArray<readonly [string, string]>;
  readonly manifestLineBreak: string | null;
  readonly manualAudioEntries: Record<string, ManualAudioOverride>;
  readonly speakerLayers?: Record<string, string>;
  readonly speechPace?: number;
  readonly includeUnvoiced?: boolean;
  readonly silentDurationByRow?: Readonly<Record<string, number>>;
  readonly formalSnapshot?: ReturnType<typeof editorProjectStore.getSnapshot>;
}

const autoSubtitleAudioService = new AutoSubtitleAudioService();

function createManifestLineKey(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `line-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function safeDownloadName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/gu, '-').trim() || '配音清单';
}

function downloadCsvFile(fileName: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function exceptionHeading(line: ParsedDialogueLine): string {
  if (line.status === 'malformed') return '这一行格式不对';
  if (line.status === 'invalid') {
    return line.reason === 'empty-speaker' ? '缺少角色名称' : '缺少台词内容';
  }
  return line.speaker ?? '未识别角色';
}

function exceptionDetail(line: ParsedDialogueLine): string | null {
  if (line.status === 'malformed') return '请写成「角色：台词」';
  if (line.status === 'unknown' || line.status === 'ambiguous') {
    return line.text ?? line.raw;
  }
  return null;
}

function mappingIssueCopy(line: ParsedDialogueLine): string {
  if (line.reason === 'narrator-name-conflict') {
    return '“旁白”与项目角色同名，请选择角色';
  }
  if (line.status === 'ambiguous') {
    return `“${line.speaker ?? '未识别角色'}”对应多个角色，请确认`;
  }
  return `未找到“${line.speaker ?? '未识别角色'}”`;
}

/**
 * Production batch authoring surface. Parsing, speaker mapping, stable draft
 * row identity, audio matching, and real-duration timing preview remain
 * transient draft state; DialogueStore.createMany or DialogueStore.applyAudioBatch
 * performs the sole, atomic Project/History commit.
 */
interface DialogueBatchPasteProps {
  draft: DialogueAuthoringDraft;
  onSuccess: () => void;
  onPartialSuccess?: () => void;
  showDefaultExpression?: boolean;
  auditionEnabled?: boolean;
  initialFormalIds?: readonly string[];
}

export function DialogueBatchPaste(props: DialogueBatchPasteProps): React.JSX.Element {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const currentShotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const sessionKey = dialogueDraftIdentityKey({
    projectRoot: snapshot?.projectRoot ?? '',
    shotId: currentShotId,
  });
  const draftState = useDialogueAuthoringDraft(props.draft, sessionKey);
  const generation = props.draft.getBatchGeneration(sessionKey);
  return (
    <DialogueBatchTask
      {...props}
      key={JSON.stringify([projectInstanceId, sessionKey, generation])}
      snapshot={snapshot}
      currentShotId={currentShotId}
      projectInstanceId={projectInstanceId}
      sessionKey={sessionKey}
      draftState={draftState}
      generation={generation}
    />
  );
}

function DialogueBatchTask({
  draft, onSuccess, onPartialSuccess, showDefaultExpression = true, auditionEnabled = true, initialFormalIds,
  snapshot, currentShotId, projectInstanceId, sessionKey, draftState, generation,
}: DialogueBatchPasteProps & {
  snapshot: ReturnType<typeof editorProjectStore.getSnapshot>;
  currentShotId: string | null;
  projectInstanceId: number | null;
  sessionKey: string;
  draftState: ReturnType<typeof useDialogueAuthoringDraft>;
  generation: number;
}): React.JSX.Element {
  const timelineUi = useTimelineUi();
  const characters: readonly Character[] = snapshot?.project.characters ?? [];
  const audioAssets: readonly AudioAsset[] = useMemo(
    () =>
      (snapshot?.project.assets ?? []).filter(
        (asset): asset is AudioAsset => asset.kind === 'audio',
      ),
    [snapshot?.project.assets],
  );
  const {
    onThumbnailError: onCharacterThumbnailError,
    thumbnails: characterThumbnails,
  } = useCharacterAvatarThumbnails(snapshot, characters);
  const [restored] = useState(() => {
    const saved = draft.getBatchSession<BatchDraftSession>(sessionKey);
    return saved?.projectInstanceId === projectInstanceId ? saved : undefined;
  });
  const explicitlyEditedRowsRef = useRef(new Map<number, string>());
  const [audition, setAudition] = useState<{ assetId: string; startMs: number; endMs?: number } | null>(null);
  const stopAudition = useCallback(() => setAudition(null), []);
  useEffect(() => {
    if (!auditionEnabled) stopAudition();
  }, [auditionEnabled, stopAudition]);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [manifestNotice, setManifestNotice] = useState<string | null>(null);
  const manifestInputRef = useRef<HTMLInputElement | null>(null);
  const manifestRequestRef = useRef(0);
  const pendingManifestByLineNumberRef = useRef(new Map(restored?.pendingManifest));
  const importedAudioByLineKeyRef = useRef(new Map(restored?.importedAudio));
  const lineKeyByDraftRowIdRef = useRef(new Map(restored?.lineKeyByDraftRowId));
  const manifestLineBreakRef = useRef(restored?.manifestLineBreak ?? null);
  const [expandedWorksheet, setExpandedWorksheet] = useState(false);
  const formalBase = useRef(restored?.formalSnapshot ?? null);
  const [speakerLayers, setSpeakerLayers] = useState<Record<string, string>>(
    () => restored?.speakerLayers ?? {},
  );
  const currentShot = snapshot?.project.shots.find(({ id }) => id === currentShotId);
  const chosenLayer = (rowId: string, characterId: string | undefined, formalLayer?: string | null): string | undefined => {
    const requested = speakerLayers[rowId] ?? formalLayer;
    return requested && currentShot && dialogueSpeakerCandidates(currentShot, characterId).some(({ id }) => id === requested)
      ? requested : undefined;
  };
  const [manualAudioByRowId, setManualAudioByRowId] = useState<Record<string, ManualAudioOverride>>(
    () => restored?.manualAudioEntries ?? {},
  );
  const [scheduleMode, setScheduleMode] = useState<'sequence' | 'overlap'>('sequence');
  const [scheduleGap, setScheduleGap] = useState(0);
  const [speechPace, setSpeechPace] = useState(restored?.speechPace ?? 1);
  const [includeUnvoiced, setIncludeUnvoiced] = useState(restored?.includeUnvoiced ?? false);
  const [silentDurationByRow, setSilentDurationByRow] = useState<Readonly<Record<string, number>>>(restored?.silentDurationByRow ?? {});

  const [confirmedExtensionToMs, setConfirmedExtensionToMs] = useState<number | null>(null);
  const previousStableRowsRef = useRef<readonly StableDialogueDraftRow[]>(restored?.stableRows ?? []);
  const confirmedAudioByRowIdRef = useRef({ ...restored?.confirmedAudio });
  const nextDraftRowIdRef = useRef(restored?.nextDraftRowId ?? createDraftRowIdGenerator());
  const preservedLineOrdinalsRef = useRef(restored?.preservedLineOrdinals ?? null);
  const committedMaxOrdinalRef = useRef(restored?.committedMaxOrdinal ?? 0);

  useLayoutEffect(() => () => {
    manifestRequestRef.current += 1;
  }, []);

  const parsed = useMemo(
    () => parseDialoguePaste(draftState.batchRaw, characters),
    [draftState.batchRaw, characters],
  );
  const resolution = useMemo(
    () => resolveDialoguePaste(parsed, draftState.batchMapping, characters),
    [characters, draftState.batchMapping, parsed],
  );
  const hasContent = draftState.batchRaw.trim().length > 0;
  const pendingCount = Math.max(parsed.lines.length - resolution.readyCount, 0);

  // Preserve original 1-based logical ordinals across unresolved lines and
  // across partial commits so remaining draft lines are never re-numbered onto
  // already-committed audio ordinals.
  const logicalOrdinalsByLineNumber = useMemo(() => {
    const map = new Map<number, number>();
    if (parsed.lines.length === 0) {
      preservedLineOrdinalsRef.current = null;
      committedMaxOrdinalRef.current = 0;
      return map;
    }

    const preserved = preservedLineOrdinalsRef.current;
    if (preserved && preserved.length > 0) {
      const available = new Set(preserved.map((_, idx) => idx));
      const matchedOrdinals: Array<number | null> = parsed.lines.map(() => null);
      parsed.lines.forEach((line, idx) => {
        for (const prevIdx of available) {
          if (preserved[prevIdx]!.raw === line.raw) {
            matchedOrdinals[idx] = preserved[prevIdx]!.logicalOrdinal;
            available.delete(prevIdx);
            break;
          }
        }
      });

      let nextOrdinal = Math.max(
        committedMaxOrdinalRef.current,
        ...matchedOrdinals.filter((val): val is number => val !== null),
        0,
      );
      const nextPreserved: Array<{ raw: string; logicalOrdinal: number }> = [];
      parsed.lines.forEach((line, idx) => {
        let ordinal = matchedOrdinals[idx] ?? null;
        if (ordinal === null) {
          nextOrdinal += 1;
          ordinal = nextOrdinal;
        }
        map.set(line.lineNumber, ordinal);
        nextPreserved.push({ raw: line.raw, logicalOrdinal: ordinal });
      });
      preservedLineOrdinalsRef.current = nextPreserved;
      return map;
    }

    parsed.lines.forEach((line, index) => {
      map.set(line.lineNumber, index + 1);
    });
    return map;
  }, [parsed.lines, sessionKey]);

  const stableDraftRows = useMemo(() => {
    const seeds: DialogueDraftRowSeed[] = [];
    parsed.lines.forEach((line, index) => {
      const resolved = resolution.resolvedLines[index];
      if (!resolved) return;
      const isNarrator = resolved.speakerType === 'narrator';
      const character = resolved.characterId
        ? characters.find((candidate) => candidate.id === resolved.characterId)
        : undefined;
      if (!isNarrator && !character) return;
      const logicalOrdinal =
        logicalOrdinalsByLineNumber.get(line.lineNumber) ?? index + 1;
      seeds.push({
        sourceLineNumber: line.lineNumber,
        logicalOrdinal,
        text: restoreDialogueAudioManifestLineBreaks(
          resolved.text,
          manifestLineBreakRef.current,
        ),
        speakerType: isNarrator ? 'narrator' : 'character',
        ...(character ? { characterId: character.id } : {}),
        speakerName: isNarrator ? NARRATOR_SPEAKER_NAME : character!.name,
        ...(explicitlyEditedRowsRef.current.has(line.lineNumber)
          ? { lineKey: explicitlyEditedRowsRef.current.get(line.lineNumber)! }
          : {}),
      });
    });
    const reconciled = reconcileDialogueDraftRows(
      previousStableRowsRef.current,
      seeds,
      nextDraftRowIdRef.current,
    );

    // Manifest identity is a one-shot positional bridge: a row only takes the
    // identity of its own CSV slot, so an identical line from another shot can
    // never walk into it.
    const attached = attachDialogueManifestIdentities(
      reconciled,
      pendingManifestByLineNumberRef.current,
    );

    explicitlyEditedRowsRef.current.clear();
    previousStableRowsRef.current = attached;
    for (const row of attached) {
      if (row.lineKey) {
        lineKeyByDraftRowIdRef.current.set(row.draftRowId, row.lineKey);
      }
    }

    // Immediately prune confirmed audio cache for any deleted draft rows so
    // retired row IDs leave no stale bindings behind.
    const activeIds = new Set(attached.map((row) => row.draftRowId));
    const prunedConfirmed: Record<string, { assetId: string; speakerKey: string }> = {};
    for (const [rowId, binding] of Object.entries(confirmedAudioByRowIdRef.current)) {
      if (activeIds.has(rowId)) {
        prunedConfirmed[rowId] = binding;
      }
    }
    confirmedAudioByRowIdRef.current = prunedConfirmed;

    return attached;
  }, [
    characters,
    logicalOrdinalsByLineNumber,
    parsed.lines,
    resolution.resolvedLines,
    sessionKey,
  ]);

  // Prune manual audio overrides for deleted draft rows.
  useEffect(() => {
    const activeIds = new Set(stableDraftRows.map((row) => row.draftRowId));
    setManualAudioByRowId((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => activeIds.has(id))) return prev;
      const nextEntries: Record<string, ManualAudioOverride> = {};
      for (const id of keys) {
        if (activeIds.has(id)) {
          nextEntries[id] = prev[id]!;
        }
      }
      return nextEntries;
    });
  }, [stableDraftRows]);

  const matchReport = useMemo(() => {
    if (!snapshot || stableDraftRows.length === 0) {
      return null;
    }
    const requests: DialogueAudioMatchRequest[] = stableDraftRows.map(
      (row, index) => {
        const speakerKey = dialogueDraftSpeakerKey(row);
        const manual = manualAudioByRowId[row.draftRowId];
        const activeManual =
          manual && manual.speakerKey === speakerKey ? manual : undefined;
        const confirmed = confirmedAudioByRowIdRef.current[row.draftRowId];
        const activeConfirmedAssetId = row.explicitAudioUnselected
          ? undefined
          : row.confirmedAudioAssetId ??
            (confirmed && confirmed.speakerKey === speakerKey
              ? confirmed.assetId
              : undefined);
        const lineKey =
          row.lineKey ?? lineKeyByDraftRowIdRef.current.get(row.draftRowId);
        const imported = lineKey
          ? importedAudioByLineKeyRef.current.get(lineKey)
          : undefined;
        const importedTextMatches =
          !imported?.textHash ||
          imported.textHash ===
            dialogueAudioManifestTextHash(row.speakerName, row.text);
        const manualAssetId = activeManual
          ? activeManual.assetId
          : imported
            ? importedTextMatches
              ? imported.assetId
              : null
            : row.explicitAudioUnselected
              ? null
              : undefined;
        const sourceStartMs = activeManual
          ? activeManual.sourceStartMs
          : imported && importedTextMatches
            ? imported.sourceStartMs
            : undefined;
        const sourceEndMs = activeManual
          ? activeManual.sourceEndMs
          : imported && importedTextMatches
            ? imported.sourceEndMs
            : undefined;
        return {
          draftRowId: row.draftRowId,
          ordinal: row.logicalOrdinal ?? index + 1,
          sourceLineNumber: row.sourceLineNumber,
          text: row.text,
          speakerType: row.speakerType,
          ...(row.characterId ? { characterId: row.characterId } : {}),
          speakerName: row.speakerName,
          ...(row.existingDialogueId
            ? { existingDialogueId: row.existingDialogueId }
            : {}),
          ...(activeConfirmedAssetId !== undefined
            ? { confirmedAudioAssetId: activeConfirmedAssetId }
            : {}),
          ...(manualAssetId !== undefined
            ? { manualAudioAssetId: manualAssetId }
            : {}),
          ...(sourceStartMs !== undefined ? { sourceStartMs } : {}),
          ...(sourceEndMs !== undefined ? { sourceEndMs } : {}),
        };
      },
    );
    return matchDialogueAudioRows(snapshot.project, requests, {
      shotId: currentShotId ?? undefined,
    });
  }, [
    audioAssets.length,
    currentShotId,
    manualAudioByRowId,
    snapshot,
    stableDraftRows,
  ]);

  useLayoutEffect(() => {
    if (!matchReport) {
      if (stableDraftRows.length === 0) {
        confirmedAudioByRowIdRef.current = {};
      }
      return;
    }
    const nextConfirmed: Record<string, { assetId: string; speakerKey: string }> = {};
    for (const row of matchReport.rows) {
      if (row.ready && row.audioAssetId) {
        nextConfirmed[row.draftRowId] = {
          assetId: row.audioAssetId,
          speakerKey: dialogueDraftSpeakerKey(row),
        };
      }
    }
    confirmedAudioByRowIdRef.current = nextConfirmed;
  }, [matchReport, stableDraftRows.length]);

  // Checkpoint committed task state while mounted so cleanup cannot restore a discarded draft.
  useLayoutEffect(() => {
    if (draft.getBatchGeneration(sessionKey) !== generation) return;
    draft.stashBatchSession(sessionKey, {
      projectInstanceId,
      nextDraftRowId: nextDraftRowIdRef.current,
      stableRows: previousStableRowsRef.current,
      confirmedAudio: { ...confirmedAudioByRowIdRef.current },
      preservedLineOrdinals: preservedLineOrdinalsRef.current,
      committedMaxOrdinal: committedMaxOrdinalRef.current,
      pendingManifest: [...pendingManifestByLineNumberRef.current],
      importedAudio: [...importedAudioByLineKeyRef.current],
      lineKeyByDraftRowId: [...lineKeyByDraftRowIdRef.current],
      manifestLineBreak: manifestLineBreakRef.current,
      manualAudioEntries: manualAudioByRowId,
      speakerLayers,
      speechPace, includeUnvoiced, silentDurationByRow,
      formalSnapshot: formalBase.current,
    } satisfies BatchDraftSession);
  });

  const matchRowByLineNumber = useMemo(() => {
    const map = new Map<
      number,
      NonNullable<typeof matchReport>['rows'][number]
    >();
    matchReport?.rows.forEach((row) => {
      map.set(row.sourceLineNumber, row);
    });
    return map;
  }, [matchReport]);

  const readyScheduleRows: readonly DialogueAudioScheduleRowInput[] = useMemo(
    () =>
      (matchReport?.rows ?? []).filter((row) => {
        const existing = currentShot?.dialogues.find(({ id }) => id === row.existingDialogueId);
        return row.ready || ((includeUnvoiced || audioAssets.length === 0) && !existing?.audioClipId &&
          !existing?.preparedAudio && canScheduleUnvoicedDialogue(row));
      }).map((row) => ({
        draftRowId: row.draftRowId,
        sourceLineNumber: row.sourceLineNumber,
        text: row.text,
        speakerType: row.speakerType,
        ...(row.characterId ? { characterId: row.characterId } : {}),
        ...(currentShot && dialogueSpeakerCandidates(currentShot, row.characterId)
          .some(({ id }) => id === speakerLayers[row.draftRowId])
          ? { speakerLayerId: speakerLayers[row.draftRowId] } : {}),
        ...(row.existingDialogueId
          ? { existingDialogueId: row.existingDialogueId }
          : {}),
        ...(row.ready && row.audioAssetId ? {
          audioAssetId: row.audioAssetId,
          sourceStartMs: row.sourceStartMs ?? 0,
          sourceEndMs: row.sourceEndMs ?? row.durationMs!,
        } : { durationMs: silentDurationByRow[row.draftRowId] }),
      })),
    [audioAssets.length, currentShot, includeUnvoiced, matchReport, silentDurationByRow, speakerLayers],
  );

  const schedulePlan = useMemo(() => {
    if (!snapshot || !currentShotId || readyScheduleRows.length === 0) {
      return null;
    }
    return autoSubtitleAudioService.plan(snapshot.project, {
      shotId: currentShotId,
      startMs: timelineUi.currentTimeMs,
      gapMs: scheduleGap,
      speechPace,
      overlap: scheduleMode === 'overlap',
      rows: readyScheduleRows,
    });
  }, [currentShotId, readyScheduleRows, scheduleGap, scheduleMode, snapshot, speechPace, timelineUi.currentTimeMs]);

  const plannedRowByDraftId = useMemo(() => {
    const map = new Map<
      string,
      NonNullable<typeof schedulePlan>['rows'][number]
    >();
    schedulePlan?.rows.forEach((row) => {
      map.set(row.draftRowId, row);
    });
    return map;
  }, [schedulePlan]);

  useEffect(() => {
    if (
      confirmedExtensionToMs !== null &&
      confirmedExtensionToMs !== schedulePlan?.extensionToMs
    ) {
      setConfirmedExtensionToMs(null);
    }
  }, [confirmedExtensionToMs, schedulePlan?.extensionToMs]);

  const applySourceEdit = (edit: BatchLineEdit): void => {
    const next = editBatchSourceLines(draftState.batchRaw, edit);
    if (!next) return;
    const remap = <T,>(byPosition: ReadonlyMap<number, T>) => {
      const result = new Map<number, T>();
      for (const [position, value] of byPosition) {
        const remapped = next.newPosition.get(position);
        if (remapped !== undefined) result.set(remapped, value);
      }
      return result;
    };
    const keyedRows = previousStableRowsRef.current.flatMap((row) => {
      const position = next.newPosition.get(row.sourceLineNumber);
      if (position === undefined) return [];
      const lineKey = row.lineKey ?? lineKeyByDraftRowIdRef.current.get(row.draftRowId) ?? createManifestLineKey();
      explicitlyEditedRowsRef.current.set(position, lineKey);
      return [{ ...row, sourceLineNumber: position, lineKey }];
    });
    previousStableRowsRef.current = keyedRows;
    pendingManifestByLineNumberRef.current = remap(pendingManifestByLineNumberRef.current);
    manifestRequestRef.current += 1;
    const assignments = new Map(Object.entries(draftState.batchMapping).map(([position, value]) => [Number(position), value]));
    setCommitError(null);
    setConfirmedExtensionToMs(null);
    draft.setBatchRaw(next.raw, Object.fromEntries(remap(assignments)));
  };

  const plainRows = parsed.lines.flatMap((source, index) => {
    const resolved = resolution.resolvedLines[index];
    const stable = stableDraftRows.find(({ sourceLineNumber }) => sourceLineNumber === source.lineNumber);
    const match = matchRowByLineNumber.get(source.lineNumber);
    // Existing dialogue identities must never be recreated by the plain path.
    // Valid recordings can be retained as source-only links; an unresolved
    // recording stays in the workbench instead of silently losing its assignment.
    return resolved && !stable?.existingDialogueId && (!match?.audioAssetId || match.ready)
      ? [{ source, resolved, speakerLayerId: stable && chosenLayer(stable.draftRowId, stable.characterId),
        prepareAudio: match?.ready && match.audioAssetId ? {
        assetId: match.audioAssetId, sourceStartMs: match.sourceStartMs ?? undefined,
        sourceEndMs: match.sourceEndMs ?? undefined,
      } : undefined }]
      : [];
  });
  const handleCommit = (): void => {
    if (plainRows.length === 0) return;
    try {
      dialogueStore.createMany(plainRows.map(({ resolved, prepareAudio, speakerLayerId }) => ({
        ...resolved, prepareAudio, speakerLayerId,
        text: restoreDialogueAudioManifestLineBreaks(resolved.text, manifestLineBreakRef.current),
      })));
      setCommitError(null);
      if (plainRows.length === parsed.lines.length) onSuccess();
      else {
        onPartialSuccess?.();
        applySourceEdit({ kind: 'remove-many', positions: new Set(plainRows.map(({ source }) => source.lineNumber)) });
      }
    } catch (nextError) {
      setCommitError(nextError instanceof Error ? nextError.message : '批量添加失败。');
    }
  };

  const handleAudioCommit = (): void => {
    if (!schedulePlan || !schedulePlan.ready || !matchReport) return;
    if (editorProjectStore.getProjectInstanceId() !== projectInstanceId ||
        editorProjectStore.getSnapshot() !== snapshot || shotStore.getCurrentShotId() !== currentShotId ||
        timelineUi.currentTimeMs !== schedulePlan.startMs) {
      setCommitError('镜头或工程已变化，请重新确认当前排轴。');
      return;
    }
    if (
      schedulePlan.needsShotExtension &&
      confirmedExtensionToMs !== schedulePlan.extensionToMs
    ) {
      return;
    }
    try {
      const { plan: committedPlan } = dialogueStore.applyAudioBatch({
        startMs: schedulePlan.startMs,
        gapMs: scheduleGap,
        speechPace,
        overlap: scheduleMode === 'overlap',
        rows: readyScheduleRows,
        ...(schedulePlan.needsShotExtension &&
        schedulePlan.extensionToMs !== null
          ? { extendShotToMs: schedulePlan.extensionToMs }
          : {}),
      });
      setCommitError(null);
      setConfirmedExtensionToMs(null);

      // Retire committed identities before reconciling the compacted text.
      // Identical remaining lines must match their own previous identities.
      const committedRowIds = new Set(
        committedPlan.rows.map((row) => row.draftRowId),
      );
      previousStableRowsRef.current = previousStableRowsRef.current.filter(
        (row) => !committedRowIds.has(row.draftRowId),
      );
      for (const rowId of committedRowIds) {
        delete confirmedAudioByRowIdRef.current[rowId];
      }
      setManualAudioByRowId((prev) => {
        const entries = { ...prev };
        for (const rowId of committedRowIds) {
          delete entries[rowId];
        }
        return entries;
      });

      const committedLineNumbers = new Set(
        committedPlan.rows.map((row) => row.sourceLineNumber),
      );
      const remainingLines = parsed.lines.filter(
        (line) => !committedLineNumbers.has(line.lineNumber),
      );
      if (remainingLines.length === 0) {
        preservedLineOrdinalsRef.current = null;
        committedMaxOrdinalRef.current = 0;
        onSuccess();
      } else {
        onPartialSuccess?.();
        // Preserve original logical ordinals for all remaining draft lines so
        // partial commit never re-numbers remaining rows onto already-committed
        // numbered audio files.
        const committedMax = Math.max(
          committedMaxOrdinalRef.current,
          ...committedPlan.rows.map(
            (row) => logicalOrdinalsByLineNumber.get(row.sourceLineNumber) ?? 0,
          ),
        );
        committedMaxOrdinalRef.current = committedMax;
        preservedLineOrdinalsRef.current = remainingLines.map((line, idx) => ({
          raw: line.raw,
          logicalOrdinal:
            logicalOrdinalsByLineNumber.get(line.lineNumber) ?? idx + 1,
        }));

        // Keep any not-yet-attached manifest identity aligned with the compacted
        // text, so a line that was still unresolved keeps its own CSV slot.
        const pendingAfterCommit = new Map<number, PendingManifestLine>();
        remainingLines.forEach((line, idx) => {
          const identity = pendingManifestByLineNumberRef.current.get(
            line.lineNumber,
          );
          if (identity) pendingAfterCommit.set(idx + 1, identity);
        });
        pendingManifestByLineNumberRef.current = pendingAfterCommit;

        // Re-index existing manual speaker mappings to match the compacted line numbers.
        const remainingMappings: Record<number, string> = {};
        remainingLines.forEach((line, idx) => {
          const mappedCharId = draftState.batchMapping[line.lineNumber];
          if (mappedCharId) {
            remainingMappings[idx + 1] = mappedCharId;
          }
        });
        draft.setBatchRaw(
          remainingLines.map((line) => line.raw).join('\n'),
          remainingMappings,
        );
      }
    } catch (nextError) {
      setCommitError(
        nextError instanceof Error
          ? nextError.message
          : '生成字幕与配音失败。',
      );
    }
  };

  const loadedFormalScope = useRef<readonly string[] | undefined>(undefined);
  const loadFormalDialogues = useCallback((onlyIds?: readonly string[]): void => {
    if (!currentShot || !snapshot || hasContent || editorProjectStore.getSnapshot() !== snapshot ||
      editorProjectStore.getProjectInstanceId() !== projectInstanceId ||
      shotStore.getCurrentShotId() !== currentShot.id) return;
    const lines = currentShot.dialogues.filter(({ id }) => !onlyIds || onlyIds.includes(id))
      .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    if (!lines.length) return;
    if (onlyIds) formalBase.current = snapshot;
    const marker = pickDialogueAudioManifestLineBreak(lines.map(({ text }) => text));
    const pending = new Map<number, PendingManifestLine>();
    const imported = new Map<string, ImportedAudioBinding>();
    const assignments: Record<number, string> = {};
    const raw = lines.map((line, index) => {
      const lineKey = createManifestLineKey();
      const speaker = dialogueSpeakerName(line, characters);
      if (line.characterId) assignments[index + 1] = line.characterId;
      pending.set(index + 1, { lineKey, dialogueId: line.id, speaker, text: line.text });
      const binding = formalAudioBinding(currentShot, line);
      if (binding) imported.set(lineKey, binding);
      return `${speaker}：${line.text.replaceAll(/\r\n?|\n/gu, marker)}`;
    });
    manifestRequestRef.current += 1;
    manifestLineBreakRef.current = marker;
    pendingManifestByLineNumberRef.current = pending;
    importedAudioByLineKeyRef.current = imported;
    lineKeyByDraftRowIdRef.current = new Map();
    previousStableRowsRef.current = [];
    setSpeakerLayers({});
    confirmedAudioByRowIdRef.current = {};
    preservedLineOrdinalsRef.current = null;
    committedMaxOrdinalRef.current = 0;
    setManualAudioByRowId({});
    setCommitError(null);
    setConfirmedExtensionToMs(null);
    draft.setBatchRaw(raw.join('\n'), assignments);
  }, [characters, currentShot, draft, hasContent, projectInstanceId, snapshot]);

  useEffect(() => {
    if (!initialFormalIds?.length || loadedFormalScope.current === initialFormalIds || hasContent) return;
    loadedFormalScope.current = initialFormalIds;
    loadFormalDialogues(initialFormalIds);
  }, [hasContent, initialFormalIds, loadFormalDialogues]);

  const scopedRows = initialFormalIds ? stableDraftRows.filter(({ existingDialogueId }) =>
    existingDialogueId !== undefined && initialFormalIds.includes(existingDialogueId)) : [];
  const fingerprint = (state: ReturnType<typeof editorProjectStore.getSnapshot>) => {
    const proposed = state?.project.shots.find(({ id }) => id === currentShotId);
    return JSON.stringify(initialFormalIds?.map((id) => {
      const line = proposed?.dialogues.find((row) => row.id === id);
      return [line, proposed?.audioClips.find((clip) => clip.id === line?.audioClipId)];
    }));
  };
  const scopeIsLive = (): boolean => {
    if (!auditionEnabled || !currentShot || !snapshot || !initialFormalIds ||
      shotStore.getCurrentShotId() !== currentShot.id ||
      editorProjectStore.getProjectInstanceId() !== projectInstanceId ||
      editorProjectStore.getSnapshot() !== snapshot ||
      !formalBase.current || fingerprint(formalBase.current) !== fingerprint(snapshot)) {
      setCommitError('已有对白或工程已变化，请重新载入所选对白。');
      return false;
    }
    return true;
  };
  const executeFormalEdits = (rows: Parameters<typeof dialogueStore.editFormalRows>[0], preflightFailures: readonly string[] = []): void => {
    if (!scopeIsLive()) return;
    try {
      if (!rows.length) {
        setCommitError(preflightFailures.length ? preflightFailures.join('；') : null);
        return;
      }
      const { succeededIds, failures } = dialogueStore.editFormalRows(rows);
      const current = editorProjectStore.getSnapshot();
      formalBase.current = current;
      const shot = current?.project.shots.find(({ id }) => id === currentShotId);
      if (current && shot && succeededIds.length) {
        const succeeded = new Set(succeededIds);
        const edits = new Map(rows.filter(({ dialogueId }) => succeeded.has(dialogueId)).map((row) => [row.dialogueId, row]));
        const rawLines = draftState.batchRaw.split(/\r?\n/u);
        const assignments = { ...draftState.batchMapping };
        const removePositions = new Set<number>();
        const rebasedAudio = new Set<string>();
        const rebasedLayers = new Set<string>();
        let rawChanged = false;
        for (const row of scopedRows) {
          const edit = edits.get(row.existingDialogueId!);
          if (!edit) continue;
          if (edit.remove) {
            removePositions.add(row.sourceLineNumber);
            continue;
          }
          const line = shot.dialogues.find(({ id }) => id === edit.dialogueId);
          if (!line) continue;
          const speakerEdited = edit.changes?.speakerType !== undefined || edit.changes?.characterId !== undefined;
          if (speakerEdited || edit.changes?.text !== undefined) {
            const speaker = dialogueSpeakerName(line, current.project.characters);
            const text = line.text.replaceAll(/\r\n?|\n/gu, manifestLineBreakRef.current ?? ' ');
            rawLines[row.sourceLineNumber - 1] = `${speaker}：${text}`;
            if (line.characterId) assignments[row.sourceLineNumber] = line.characterId;
            else delete assignments[row.sourceLineNumber];
            rawChanged = true;
          }
          if (speakerEdited || edit.changes?.speakerLayerId !== undefined || edit.changes?.useAutomaticSpeaker) {
            rebasedLayers.add(row.draftRowId);
          }
          // Unapplied audio choices for a different speaker cease to be valid
          // when the row is reassigned. Do not let them reappear on a later
          // reassignment back to the former speaker.
          if (speakerEdited || edit.voice || edit.clearVoice) {
            rebasedAudio.add(row.draftRowId);
            delete confirmedAudioByRowIdRef.current[row.draftRowId];
          }
          if (edit.voice || edit.clearVoice) {
            const lineKey = row.lineKey ?? lineKeyByDraftRowIdRef.current.get(row.draftRowId);
            if (lineKey) importedAudioByLineKeyRef.current.set(lineKey, formalAudioBinding(shot, line) ?? {
              assetId: null, sourceStartMs: 0, sourceEndMs: 0,
            });
          }
        }
        if (rebasedAudio.size) setManualAudioByRowId((prev) => Object.fromEntries(
          Object.entries(prev).filter(([id]) => !rebasedAudio.has(id)),
        ));
        if (rebasedLayers.size) setSpeakerLayers((prev) => Object.fromEntries(
          Object.entries(prev).filter(([id]) => !rebasedLayers.has(id)),
        ));
        if (removePositions.size) applySourceEdit({ kind: 'remove-many', positions: removePositions });
        else if (rawChanged) {
          // Rebase successful source edits without rematching duplicate text or
          // replacing unrelated pending edits in the same worksheet.
          for (const row of stableDraftRows) {
            if (row.lineKey) explicitlyEditedRowsRef.current.set(row.sourceLineNumber, row.lineKey);
          }
          manifestRequestRef.current += 1;
          draft.setBatchRaw(rawLines.join('\n'), assignments);
        }
      }
      const positions = new Map(scopedRows.map(({ existingDialogueId, sourceLineNumber }) => [existingDialogueId, sourceLineNumber]));
      const errors = [...preflightFailures, ...failures.map(({ dialogueId, message }) => {
        const position = positions.get(dialogueId);
        return position === undefined ? message : `第 ${position} 行：${message}`;
      })];
      setCommitError(errors.length ? errors.join('；') : null);
    } catch (error) {
      setCommitError(error instanceof Error ? error.message : '无法更新所选对白。');
    }
  };
  const applyFormalRows = (speaker: string, style: string, caption: string, automatic: string): void => {
    const matches = new Map((matchReport?.rows ?? []).map((item) => [item.draftRowId, item]));
    const failures: string[] = [];
    const edits = scopedRows.flatMap((row) => {
      const original = currentShot?.dialogues.find(({ id }) => id === row.existingDialogueId);
      if (!original) return [];
      const targetCharacterId = speaker === 'narrator' ? undefined : speaker || row.characterId;
      const sameSpeaker = targetCharacterId === original.characterId;
      const layerDraft = speakerLayers[row.draftRowId];
      const selectedLayer = layerDraft && chosenLayer(row.draftRowId, targetCharacterId);
      const match = matches.get(row.draftRowId);
      const manual = manualAudioByRowId[row.draftRowId];
      const changedVoice = manual?.speakerKey === dialogueDraftSpeakerKey(row) ? manual : undefined;
      if (changedVoice?.assetId && !match?.ready) {
        failures.push(`第 ${row.sourceLineNumber} 行：${match?.issueMessage ?? '配音不可用。'}`);
        return [];
      }
      return [{ dialogueId: original.id, changes: {
        ...(row.text !== original.text ? { text: row.text } : {}),
        ...(sameSpeaker ? {} : targetCharacterId ? { characterId: targetCharacterId } : { speakerType: 'narrator' as const }),
        ...(selectedLayer ? { speakerLayerId: selectedLayer } :
          sameSpeaker && layerDraft === '' ? { useAutomaticSpeaker: true } : {}),
        ...(style === 'inherit' ? { subtitleStyleInherits: true, subtitleLocalStyle: null } :
          style ? { subtitleStyleId: style, subtitleLocalStyle: null } : {}),
        ...(caption ? { subtitleHidden: caption === 'hide' } : {}),
        ...(automatic ? { autoSpeechDisabled: automatic === 'off' } : {}),
      }, clearVoice: changedVoice?.assetId === null,
      voice: changedVoice?.assetId ? { assetId: changedVoice.assetId,
        sourceStartMs: changedVoice.sourceStartMs, sourceEndMs: changedVoice.sourceEndMs } : undefined }];
    });
    executeFormalEdits(edits, failures);
  };
  const matchFormalVoices = (): void => {
    const matches = new Map((matchReport?.readyRows ?? []).map((row) => [row.draftRowId, row]));
    const voices = scopedRows.flatMap((row) => {
      const match = matches.get(row.draftRowId);
      const manual = manualAudioByRowId[row.draftRowId];
      const explicit = manual?.speakerKey === dialogueDraftSpeakerKey(row) ? manual : undefined;
      return match?.audioAssetId ? [{ dialogueId: row.existingDialogueId!, voice: {
        assetId: match.audioAssetId, sourceStartMs: explicit ? explicit.sourceStartMs : match.sourceStartMs ?? undefined,
        sourceEndMs: explicit ? explicit.sourceEndMs : match.sourceEndMs ?? undefined,
      } }] : [];
    });
    if (!voices.length) {
      setCommitError('所选对白没有可应用的配音。');
      return;
    }
    executeFormalEdits(voices);
  };
  const reflowFormalRows = (): void => {
    if (!scopeIsLive() || !currentShot) return;
    const ids = scopedRows.map(({ existingDialogueId }) => existingDialogueId!).filter((id) =>
      currentShot.dialogues.some((line) => line.id === id && line.endMs > line.startMs));
    if (!ids.length) return;
    try {
      dialogueStore.reflowTimed(ids, timelineUi.currentTimeMs);
      formalBase.current = editorProjectStore.getSnapshot();
      setCommitError(null);
    } catch (error) {
      setCommitError(error instanceof Error ? error.message : '无法重排所选对白。');
    }
  };
  const shiftFormalRows = (deltaMs: number): void => {
    if (!scopeIsLive() || !currentShot) return;
    const ids = scopedRows.map((row) => row.existingDialogueId!).filter((id) =>
      currentShot.dialogues.some((line) => line.id === id && line.endMs > line.startMs));
    if (!ids.length) return;
    try {
      dialogueStore.moveMany(ids, deltaMs);
      formalBase.current = editorProjectStore.getSnapshot();
      setCommitError(null);
    } catch (error) { setCommitError(error instanceof Error ? error.message : '无法移动所选对白。'); }
  };


  const handleExportManifest = (): void => {
    if (!snapshot || !currentShotId || stableDraftRows.length === 0) return;
    const shot = snapshot.project.shots.find(
      (candidate) => candidate.id === currentShotId,
    );
    const matchByDraftRowId = new Map(
      (matchReport?.rows ?? []).map((row) => [row.draftRowId, row]),
    );
    const rows: DialogueAudioManifestRow[] = stableDraftRows.map(
      (row, index) => {
        let lineKey =
          row.lineKey ?? lineKeyByDraftRowIdRef.current.get(row.draftRowId);
        if (!lineKey) {
          lineKey = createManifestLineKey();
          lineKeyByDraftRowIdRef.current.set(row.draftRowId, lineKey);
        }
        const match = matchByDraftRowId.get(row.draftRowId);
        return {
          version: 1,
          projectId: snapshot.project.id,
          shotId: currentShotId,
          lineKey,
          ...(row.existingDialogueId
            ? { dialogueId: row.existingDialogueId }
            : {}),
          ordinal: row.logicalOrdinal ?? index + 1,
          speaker: row.speakerName,
          text: row.text,
          ...(match?.fileName ? { audioFilename: match.fileName } : {}),
          ...(match?.sourceStartMs !== null &&
          match?.sourceStartMs !== undefined
            ? { sourceStartMs: match.sourceStartMs }
            : {}),
          ...(match?.sourceEndMs !== null && match?.sourceEndMs !== undefined
            ? { sourceEndMs: match.sourceEndMs }
            : {}),
          textHash: dialogueAudioManifestTextHash(row.speakerName, row.text),
        };
      },
    );
    downloadCsvFile(
      safeDownloadName(
        `${snapshot.project.name}-${shot?.name ?? '镜头'}-配音清单.csv`,
      ),
      serializeDialogueAudioManifestCsv(rows),
    );
    setManifestError(null);
    setManifestNotice(`已导出 ${rows.length} 条配音清单。`);
  };

  const handleManifestFile = async (file: File): Promise<void> => {
    if (!snapshot || !currentShotId) return;
    const request = ++manifestRequestRef.current;
    const isCurrentRequest = (): boolean =>
      manifestRequestRef.current === request &&
      draft.getBatchGeneration(sessionKey) === generation &&
      draft.getIdentityKey() === sessionKey &&
      editorProjectStore.getProjectInstanceId() === projectInstanceId &&
      shotStore.getCurrentShotId() === currentShotId;
    setManifestError(null);
    setManifestNotice(null);
    try {
      const text = await file.text();
      if (!isCurrentRequest()) return;
      const project = editorProjectStore.getSnapshot()?.project;
      const shot = project?.shots.find((candidate) => candidate.id === currentShotId);
      if (!project || !shot) return;
      const parsedManifest = parseDialogueAudioManifestCsv(text);
      if (parsedManifest.rows.length === 0) {
        setManifestError(
          parsedManifest.issues[0]?.message ?? '清单中没有可导入的对白。',
        );
        return;
      }
      const resolvedRows = resolveDialogueAudioManifestRows(
        parsedManifest.rows,
        project.id,
        currentShotId,
        new Set(shot.dialogues.map((dialogue) => dialogue.id)),
      );
      if (resolvedRows.every((entry) => !entry.inScope)) {
        setManifestError(
          '这份配音清单属于其他工程或镜头，未导入任何内容。',
        );
        return;
      }

      // Candidate sets, not last-write-wins: two assets sharing a name must be
      // reported as ambiguous instead of silently binding whichever came last.
      const audioNameIndex = buildAudioAssetFileNameIndex(
        project.assets.filter((asset): asset is AudioAsset => asset.kind === 'audio'),
      );
      const findAudioCandidates = (fileName: string): readonly AudioAsset[] =>
        resolveAudioAssetFileNameCandidates(audioNameIndex, fileName);

      const marker = pickDialogueAudioManifestLineBreak(
        resolvedRows.map((entry) => entry.row.text),
      );
      const rawLines: string[] = [];
      const pending = new Map<number, PendingManifestLine>();
      const bindings = new Map<string, ImportedAudioBinding>();
      let missingAudio = 0;
      let ambiguousAudio = 0;
      let changedText = 0;
      let outOfScope = 0;
      let droppedDialogueId = 0;

      resolvedRows.forEach(({ row, inScope, issues }, index) => {
        const lineNumber = index + 1;
        rawLines.push(
          `${row.speaker}：${row.text.replaceAll(/\r\n?|\n/gu, marker)}`,
        );
        if (!inScope) {
          outOfScope += 1;
          pending.set(lineNumber, {
            speaker: row.speaker,
            text: row.text,
            explicitAudioUnselected: true,
          });
          return;
        }
        if (issues.some((issue) => issue.code === 'DIALOGUE_ID_MISSING')) {
          droppedDialogueId += 1;
        }
        pending.set(lineNumber, {
          lineKey: row.lineKey,
          ...(row.dialogueId ? { dialogueId: row.dialogueId } : {}),
          speaker: row.speaker,
          text: row.text,
        });

        const emptyBinding: ImportedAudioBinding = {
          assetId: null,
          sourceStartMs: 0,
          sourceEndMs: 0,
          ...(row.textHash ? { textHash: row.textHash } : {}),
        };
        if (!row.audioFilename) {
          bindings.set(row.lineKey, emptyBinding);
          return;
        }
        const candidates = findAudioCandidates(row.audioFilename);
        const textMatches =
          !row.textHash ||
          row.textHash === dialogueAudioManifestTextHash(row.speaker, row.text);
        if (candidates.length === 0) {
          missingAudio += 1;
          bindings.set(row.lineKey, emptyBinding);
          return;
        }
        if (candidates.length > 1) {
          ambiguousAudio += 1;
          bindings.set(row.lineKey, emptyBinding);
          return;
        }
        if (!textMatches) {
          changedText += 1;
          bindings.set(row.lineKey, emptyBinding);
          return;
        }
        const asset = candidates[0]!;
        const durationMs = asset.durationMs ?? row.sourceEndMs ?? 0;
        bindings.set(row.lineKey, {
          assetId: asset.id,
          sourceStartMs: row.sourceStartMs ?? 0,
          sourceEndMs: row.sourceEndMs ?? durationMs,
          ...(row.textHash ? { textHash: row.textHash } : {}),
        });
      });

      manifestLineBreakRef.current = marker;
      pendingManifestByLineNumberRef.current = pending;
      importedAudioByLineKeyRef.current = bindings;
      lineKeyByDraftRowIdRef.current = new Map();
      previousStableRowsRef.current = [];
      setSpeakerLayers({});
      confirmedAudioByRowIdRef.current = {};
      preservedLineOrdinalsRef.current = null;
      committedMaxOrdinalRef.current = 0;
      setManualAudioByRowId({});
      setConfirmedExtensionToMs(null);
      setCommitError(null);
      draft.setBatchRaw(rawLines.join('\n'), {});
      const notices = [
        `已导入 ${resolvedRows.length - outOfScope} 条配音清单`,
        ...(outOfScope > 0 ? [`${outOfScope} 条属于其他镜头未绑定`] : []),
        ...(missingAudio > 0 ? [`${missingAudio} 条音频未找到`] : []),
        ...(ambiguousAudio > 0 ? [`${ambiguousAudio} 条音频同名需手动选择`] : []),
        ...(changedText > 0 ? [`${changedText} 条台词已变更待确认`] : []),
        ...(droppedDialogueId > 0
          ? [`${droppedDialogueId} 条原对白已不存在按新台词处理`]
          : []),
        ...(parsedManifest.issues.length > 0
          ? [`${parsedManifest.issues.length} 条格式提示`]
          : []),
      ];
      setManifestNotice(`${notices.join('，')}。`);
    } catch (error) {
      if (!isCurrentRequest()) return;
      setManifestError(
        error instanceof DialogueAudioManifestError
          ? error.message
          : '无法读取配音清单，请确认文件为 UTF-8 CSV。',
      );
    }
  };

  const extensionConfirmed =
    !schedulePlan?.needsShotExtension ||
    confirmedExtensionToMs === schedulePlan.extensionToMs;
  const canCommitAudio =
    Boolean(schedulePlan?.ready) &&
    readyScheduleRows.length > 0 &&
    extensionConfirmed;
  const hasAudioMode = audioAssets.length > 0;
  const hasUnvoiced = Boolean(matchReport?.rows.some((row) => canScheduleUnvoicedDialogue(row)));
  const uncommittedCount = Math.max(0, parsed.lines.length - readyScheduleRows.length);
  const hasTimedMode = hasAudioMode || hasUnvoiced;

  const auditionSource = auditionEnabled && audition
    ? audioAssets.find(({ id }) => id === audition.assetId)
    : undefined;

  return (
    <div
      aria-labelledby="dialogue-authoring-tab-batch"
      className="dialogue-authoring-mode dialogue-authoring-batch"
      data-testid="dialogue-batch"
      id="dialogue-authoring-panel-batch"
      role="tabpanel"
    >
      {audition && auditionSource?.sha256 && snapshot && (
        <AssetAudioPreview key={JSON.stringify(audition)}
          projectRoot={snapshot.projectRoot} assetId={auditionSource.id}
          sha256={auditionSource.sha256} name={auditionSource.name}
          startMs={audition.startMs} endMs={audition.endMs} onClose={stopAudition} />
      )}
      <section className="dialogue-batch-input-section">
        <details open={!initialFormalIds}>
        <summary>粘贴或编辑原文</summary>
        <label id="dialogue-batch-format-hint" htmlFor="dialogue-batch-input">
          每行一条，格式：角色：台词 或 旁白：台词
        </label>
        <textarea
          aria-describedby="dialogue-batch-format-hint"
          aria-label="批量字幕原始文本"
          className="dialogue-batch-input"
          data-testid="dialogue-batch-input"
          id="dialogue-batch-input"
          placeholder={'Panda：你好呀\n旁白：十年前……'}
          rows={7}
          value={draftState.batchRaw}
          onChange={(event) => {
            setCommitError(null);
            setManifestError(null);
            setManifestNotice(null);
            draft.setBatchRaw(event.target.value);
          }}
        />
        </details>
        <div className="dialogue-batch-manifest-actions">
          <button
            className="dialogue-batch-manifest-action"
            data-testid="dialogue-batch-manifest-export"
            disabled={stableDraftRows.length === 0}
            type="button"
            onClick={handleExportManifest}
          >
            <Download aria-hidden="true" size={14} focusable="false" />
            <span>导出配音清单</span>
          </button>
          <button
            className="dialogue-batch-manifest-action"
            data-testid="dialogue-batch-manifest-import"
            type="button"
            onClick={() => manifestInputRef.current?.click()}
          >
            <Upload aria-hidden="true" size={14} focusable="false" />
            <span>导入配音清单</span>
          </button>
          <input
            accept=".csv,text/csv"
            data-testid="dialogue-batch-manifest-file"
            hidden
            ref={manifestInputRef}
            type="file"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void handleManifestFile(file);
            }}
          />
        </div>
        {manifestError ? (
          <p className="dialogue-batch-manifest-error" role="alert">
            {manifestError}
          </p>
        ) : null}
        {manifestNotice ? (
          <p className="dialogue-batch-manifest-notice" role="status">
            {manifestNotice}
          </p>
        ) : null}
      </section>

      {!initialFormalIds && !hasContent && currentShot && currentShot.dialogues.length > 0 && (
        <button className="dialogue-secondary-action" type="button" onClick={() => loadFormalDialogues()}>
          载入当前镜头对白
        </button>
      )}
      {!initialFormalIds && <button className="dialogue-secondary-action" type="button" onClick={() => applySourceEdit({
        kind: 'insert', after: draftState.batchRaw ? draftState.batchRaw.split(/\r?\n/u).length : 0, text: '旁白：',
      })}>添加一行</button>}
      {initialFormalIds && (
        <DialogueFormalBatchActions count={scopedRows.length} characters={characters}
          styles={snapshot?.project.subtitleStyles ?? []} disabled={!scopedRows.length || !auditionEnabled}
          apply={applyFormalRows} match={matchFormalVoices} reflow={reflowFormalRows} shift={shiftFormalRows} remove={() => executeFormalEdits(
            scopedRows.map(({ existingDialogueId }) => ({ dialogueId: existingDialogueId!, remove: true })),
          )} />
      )}
      {hasContent ? (
        <>
          <div
            aria-label="批量字幕识别结果"
            className="dialogue-batch-recognition"
            data-testid="dialogue-batch-recognition"
            role="status"
          >
            <strong>识别结果</strong>
            <span className="dialogue-batch-recognition-ready">
              <Check size={13} aria-hidden="true" />
              {`${resolution.readyCount} 条已识别`}
            </span>
            <span className="dialogue-batch-recognition-pending">
              <CircleAlert size={13} aria-hidden="true" />
              {`${pendingCount} 条待确认`}
            </span>
            {matchReport && matchReport.readyCount > 0 ? (
              <span
                className="dialogue-batch-recognition-audio"
                data-testid="dialogue-batch-audio-summary"
              >
                {`已配音 ${matchReport.readyCount} 条 · ${formatAudioDurationMs(matchReport.totalDurationMs)}`}
              </span>
            ) : null}
            {parsed.ignoredEmpty > 0 ? (
              <span className="dialogue-batch-recognition-ignored">
                {`已忽略 ${parsed.ignoredEmpty} 个空行`}
              </span>
            ) : null}
          </div>

          <button className="dialogue-secondary-action" type="button" aria-expanded={expandedWorksheet}
            onClick={() => setExpandedWorksheet((value) => !value)}>{expandedWorksheet ? '折回紧凑视图' : '展开工作表'}</button>
          <div className="p63-batch-worktable" data-expanded={expandedWorksheet}>
          <div className="p63-batch-column-labels" aria-hidden="true"><span>序号与台词</span><span>说话人</span><span>实例</span><span>配音</span></div>
          <ol
            aria-label="批量字幕识别结果"
            className="dialogue-batch-preview"
            data-testid="dialogue-batch-preview"
          >
            {parsed.lines.map((line, index) => {
              const resolved = resolution.resolvedLines[index];
              const needsMapping =
                line.status === 'unknown' || line.status === 'ambiguous';
              const resolvedNarration = resolved?.speakerType === 'narrator';
              const resolvedCharacter = resolved?.characterId
                ? characters.find(
                    (candidate) => candidate.id === resolved.characterId,
                  )
                : undefined;
              const resolvedRow =
                resolved && (resolvedNarration || resolvedCharacter)
                  ? { character: resolvedCharacter, line: resolved }
                  : null;
              const matchRow = matchRowByLineNumber.get(line.lineNumber);
              const draftRow = stableDraftRows.find(({ sourceLineNumber }) => sourceLineNumber === line.lineNumber);
              const speakerInstances = currentShot
                ? dialogueSpeakerCandidates(currentShot, resolved?.characterId)
                : [];
              const plannedRow = matchRow
                ? plannedRowByDraftId.get(matchRow.draftRowId)
                : undefined;
              const rowSpeakerKey = matchRow
                ? dialogueDraftSpeakerKey(matchRow)
                : '';

              return (
                <li
                  data-audio-ready={
                    matchRow ? String(matchRow.ready) : undefined
                  }
                  data-status={
                    resolvedRow
                      ? needsMapping
                        ? 'mapped'
                        : 'valid'
                      : line.status
                  }
                  data-testid="dialogue-batch-line"
                  key={draftRow?.draftRowId ?? `line-${line.lineNumber}`}
                  onDragOver={(event) => {
                    if (matchRow && event.dataTransfer.types.includes(ASSET_DRAG_MIME)) event.preventDefault();
                  }}
                  onDrop={(event) => {
                    if (!matchRow || !event.dataTransfer.types.includes(ASSET_DRAG_MIME)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    try {
                      const target = snapshot && projectInstanceId !== null && currentShotId &&
                        editorProjectStore.getSnapshot() === snapshot &&
                        shotStore.getCurrentShotId() === currentShotId &&
                        editorProjectStore.getProjectInstanceId() === projectInstanceId
                        ? { projectId: snapshot.project.id, projectInstanceId, projectRevision: snapshot.revision, shotId: currentShotId }
                        : null;
                      if (!target || !isCurrentAssetBrowserDrop(event.dataTransfer, target)) throw new Error('素材拖放已过期。');
                      const payload = parseAssetDropPayload(event.dataTransfer.getData(ASSET_DRAG_MIME));
                      if (payload.type !== 'audio') throw new Error('请拖入音频素材。');
                      const { assetId } = payload;
                      if (!audioAssets.some((asset) => asset.id === assetId)) throw new Error('请选择本工程的音频素材。');
                      setCommitError(null);
                      setManualAudioByRowId((prev) => ({
                        ...prev, [matchRow.draftRowId]: { assetId, speakerKey: rowSpeakerKey },
                      }));
                    } catch (error) {
                      setCommitError(error instanceof Error ? error.message : '无法绑定此素材。');
                    }
                  }}
                >
                  <div className="dialogue-batch-row-edit">
                    <span>{logicalOrdinalsByLineNumber.get(line.lineNumber) ?? index + 1}</span>
                    <input key={line.raw} aria-label={`第 ${index + 1} 行对白`} defaultValue={line.raw}
                      onBlur={({ currentTarget }) => {
                        if (currentTarget.value.trim()) applySourceEdit({ kind: 'replace', line: line.lineNumber, text: currentTarget.value });
                        else currentTarget.value = line.raw;
                      }}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
                        if (event.key === 'Escape') {
                          event.stopPropagation();
                          event.currentTarget.value = line.raw;
                          event.currentTarget.blur();
                        }
                      }} />
                    <IconButton variant="secondary" aria-label="上移对白" disabled={index === 0}
                      icon={<DecorativeIcon icon={ArrowUp} size={14} />} onClick={() => applySourceEdit({ kind: 'move', line: line.lineNumber, direction: -1 })} />
                    <IconButton variant="secondary" aria-label="下移对白" disabled={index === parsed.lines.length - 1}
                      icon={<DecorativeIcon icon={ArrowDown} size={14} />} onClick={() => applySourceEdit({ kind: 'move', line: line.lineNumber, direction: 1 })} />
                    <IconButton variant="secondary" aria-label="移除草稿行"
                      icon={<DecorativeIcon icon={Trash2} size={14} />} onClick={() => applySourceEdit({ kind: 'remove', line: line.lineNumber })} />
                  </div>
                  {resolvedRow ? (
                    <div className="dialogue-batch-row-result dialogue-batch-row-result-resolved">
                      <span
                        aria-label="已识别"
                        className="dialogue-batch-row-status"
                      >
                        <Check size={13} aria-hidden="true" />
                      </span>
                      {resolvedRow.character ? (
                        <CharacterAvatar
                          character={resolvedRow.character}
                          className="dialogue-batch-row-avatar"
                          onThumbnailError={onCharacterThumbnailError}
                          thumbnail={
                            characterThumbnails[
                              getCharacterAvatarAssetId(
                                resolvedRow.character,
                              ) ?? ''
                            ]
                          }
                        />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="dialogue-batch-row-avatar dialogue-batch-row-avatar-narrator"
                        >
                          <Mic size={16} strokeWidth={1.8} />
                        </span>
                      )}
                      <div className="dialogue-batch-row-copy">
                        <strong>
                          {resolvedRow.character?.name ?? NARRATOR_SPEAKER_NAME}
                        </strong>
                      </div>
                    </div>
                  ) : (
                    <div className="dialogue-batch-row-result dialogue-batch-row-result-exception">
                      <span
                        aria-hidden="true"
                        className="dialogue-batch-row-status"
                      >
                        <CircleAlert size={13} aria-hidden="true" />
                      </span>
                      <div className="dialogue-batch-row-copy">
                        <strong>{exceptionHeading(line)}</strong>
                        {exceptionDetail(line) ? (
                          <span>{exceptionDetail(line)}</span>
                        ) : null}
                      </div>
                    </div>
                  )}

                  {draftRow && speakerInstances.length > 1 && (
                    <BatchSpeakerInstancePicker layers={speakerInstances}
                      selectedId={chosenLayer(draftRow.draftRowId, draftRow.characterId,
                        currentShot?.dialogues.find(({ id }) => id === draftRow.existingDialogueId)?.speakerLayerId)}
                      onSelect={(id) => {
                        setSpeakerLayers((previous) => ({ ...previous, [draftRow.draftRowId]: id }));
                        setConfirmedExtensionToMs(null);
                      }} />
                  )}
                  {!(draftRow && speakerInstances.length > 1) && <span className="p63-batch-no-instance" />}
                  {hasAudioMode && matchRow ? (
                    <DialogueBatchAudioRow
                      audioAssets={audioAssets}
                      lineNumber={line.lineNumber}
                      matchRow={matchRow}
                      plannedRow={plannedRow}
                      onAudition={() => {
                        if (auditionEnabled && matchRow.audioAssetId) setAudition({
                          assetId: matchRow.audioAssetId, startMs: matchRow.sourceStartMs ?? 0,
                          endMs: matchRow.sourceEndMs ?? undefined,
                        });
                      }}
                      onSetSource={(sourceStartMs, sourceEndMs) => {
                        setManualAudioByRowId((prev) => ({
                          ...prev, [matchRow.draftRowId]: {
                            assetId: matchRow.audioAssetId, speakerKey: rowSpeakerKey, sourceStartMs, sourceEndMs,
                          },
                        }));
                      }}
                      onSelectAudio={(assetId) => {
                        setCommitError(null);
                        setManualAudioByRowId((prev) => ({
                          ...prev,
                          [matchRow.draftRowId]: { assetId, speakerKey: rowSpeakerKey },
                        }));
                      }}
                    />
                  ) : null}
                  {!initialFormalIds && plannedRow?.audioAssetId === null && draftRow && (
                    <label className="dialogue-batch-silent-duration">
                      {formatAudioDurationMs(plannedRow.startMs)}–{formatAudioDurationMs(plannedRow.endMs)} · 待配音
                      <input type="number" min={1} step={1}
                        aria-label={`第 ${line.lineNumber} 行对白时长（毫秒）`}
                        placeholder={String(plannedRow.durationMs)}
                        value={silentDurationByRow[draftRow.draftRowId] ?? ''}
                        onChange={({ currentTarget }) => {
                          const value = currentTarget.valueAsNumber;
                          setSilentDurationByRow((prev) => {
                            const next = { ...prev };
                            if (Number.isSafeInteger(value) && value > 0) next[draftRow.draftRowId] = value;
                            else delete next[draftRow.draftRowId];
                            return next;
                          });
                          setConfirmedExtensionToMs(null);
                        }} />
                    </label>
                  )}

                  {needsMapping && !resolvedRow ? (
                    <div className="dialogue-batch-row-resolution">
                      <p className="dialogue-batch-row-issue">
                        <strong>{mappingIssueCopy(line)}</strong>
                      </p>
                      <CharacterIdentityPicker
                        ariaLabel={`为${line.speaker ?? '未识别角色'}选择对应角色`}
                        characters={characters}
                        className="dialogue-batch-character-picker"
                        emptySummaryDescription={null}
                        emptySummaryLabel="请选择对应角色"
                        onClear={() => {
                          setCommitError(null);
                          draft.setBatchMapping(line.lineNumber, '');
                        }}
                        onSelect={(characterId) => {
                          setCommitError(null);
                          draft.setBatchMapping(line.lineNumber, characterId);
                        }}
                        onThumbnailError={onCharacterThumbnailError}
                        selectedCharacterId={
                          draftState.batchMapping[line.lineNumber] ?? null
                        }
                        selectedLabel="当前绑定"
                        showDefaultExpression={showDefaultExpression}
                        data-testid={`dialogue-batch-map-${line.lineNumber}`}
                        thumbnails={characterThumbnails}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ol>
          </div>

          {!initialFormalIds && hasTimedMode && (readyScheduleRows.length > 0 || hasUnvoiced) && (
            <div className="dialogue-batch-schedule-options">
              {hasAudioMode && hasUnvoiced && <label><input type="checkbox" checked={includeUnvoiced}
                onChange={({ currentTarget }) => {
                  setIncludeUnvoiced(currentTarget.checked);
                  setConfirmedExtensionToMs(null);
                }} /> 同时安排未配音对白</label>}
              {hasUnvoiced && (includeUnvoiced || !hasAudioMode) && <label>估时语速 <select value={speechPace}
                onChange={({ currentTarget }) => {
                  setSpeechPace(Number(currentTarget.value));
                  setConfirmedExtensionToMs(null);
                }}>
                <option value={0.75}>慢</option><option value={1}>正常</option><option value={1.25}>快</option>
              </select></label>}
              <label>排轴方式 <select value={scheduleMode} onChange={({ currentTarget }) => {
                setScheduleMode(currentTarget.value === 'overlap' ? 'overlap' : 'sequence');
                setConfirmedExtensionToMs(null);
              }}><option value="sequence">顺序</option><option value="overlap">同起点重叠</option></select></label>
              {scheduleMode === 'sequence' && <label>间隔（ms） <input type="number" min={0}
                value={scheduleGap} onChange={({ currentTarget }) => {
                  setScheduleGap(Math.max(0, Math.trunc(currentTarget.valueAsNumber || 0)));
                  setConfirmedExtensionToMs(null);
                }} /></label>}
            </div>
          )}
          {!initialFormalIds && schedulePlan && schedulePlan.blockers.length > 0 ? (
            <div
              className="dialogue-batch-audio-alerts"
              data-testid="dialogue-batch-audio-conflict"
              role="alert"
            >
              {schedulePlan.blockers.map((blocker, idx) => (
                <p key={`${blocker.code}-${blocker.sourceLineNumber ?? idx}`}>
                  {blocker.message}
                </p>
              ))}
            </div>
          ) : null}

          {!initialFormalIds && schedulePlan?.needsShotExtension &&
          schedulePlan.extensionToMs !== null ? (
            <label
              className="dialogue-batch-extend-confirm"
              data-testid="dialogue-batch-extend-confirm"
            >
              <input
                checked={
                  confirmedExtensionToMs === schedulePlan.extensionToMs
                }
                type="checkbox"
                onChange={(event) => {
                  setCommitError(null);
                  setConfirmedExtensionToMs(
                    event.target.checked ? schedulePlan.extensionToMs : null,
                  );
                }}
              />
              <span>
                {`当前镜头时长 ${formatAudioDurationMs(schedulePlan.shotDurationMs)} 不足，确认延长至 ${formatAudioDurationMs(schedulePlan.extensionToMs)}`}
              </span>
            </label>
          ) : null}

          {readyScheduleRows.length > 0 && uncommittedCount > 0 ? (
            <p
              className="dialogue-batch-subset-note"
              data-testid="dialogue-batch-subset-note"
            >
              {`可先安排 ${readyScheduleRows.length} 条对白，其余 ${uncommittedCount} 条保留在草稿。`}
            </p>
          ) : null}

          {commitError ? (
            <p className="dialogue-authoring-error" role="alert">
              {commitError}
            </p>
          ) : null}

          <footer
            className="dialogue-authoring-footer dialogue-batch-footer-actions"
            data-testid="dialogue-authoring-footer"
            hidden={Boolean(initialFormalIds)}
          >
            {hasTimedMode ? (
              <button
                className="dialogue-authoring-submit dialogue-batch-submit dialogue-batch-audio-submit"
                data-testid="dialogue-batch-audio-commit"
                disabled={!canCommitAudio}
                type="button"
                onClick={handleAudioCommit}
              >
                <Volume2
                  aria-hidden="true"
                  className="ui-icon"
                  focusable="false"
                  size={18}
                />
                <span>
                  {readyScheduleRows.some(({ audioAssetId }) => !audioAssetId)
                    ? `安排 ${readyScheduleRows.length} 条定时对白`
                    : matchReport && matchReport.readyCount > 0
                      ? uncommittedCount > 0
                        ? `生成 ${matchReport.readyCount} 条有效字幕与配音`
                        : `生成 ${matchReport.readyCount} 条字幕与配音`
                      : '生成字幕与配音'}
                </span>
              </button>
            ) : null}
            <button
              className={`dialogue-authoring-submit dialogue-batch-submit${
                hasTimedMode ? ' dialogue-batch-plain-submit' : ''
              }`}
              data-testid="dialogue-batch-commit"
              disabled={plainRows.length === 0}
              type="button"
              onClick={handleCommit}
            >
              {plainRows.length > 0 ? (
                <>
                  <CirclePlus
                    aria-hidden="true"
                    className="ui-icon"
                    focusable="false"
                    size={18}
                  />
                  <span>{`添加 ${plainRows.length} 条待安排对白`}</span>
                </>
              ) : (
                <span>{`没有可直接添加的对白`}</span>
              )}
            </button>
          </footer>
        </>
      ) : null}
    </div>
  );
}
