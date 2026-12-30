import { SPEECH_PERFORMANCE_LABELS, SpeechPerformanceSchema } from '../../../domain/models/speechPerformance';
import * as ContextMenu from '@radix-ui/react-context-menu';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Clapperboard,
  CirclePlus,
  GripVertical,
  Info,
  MessageCircleMore,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { DecorativeIcon } from '../../ui';
import { isAudioAssetReady, type AudioAsset, type Character, type Dialogue } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { dialogueStore } from '../../stores/dialogueStore';
import {
  DIALOGUE_AUTHORING_TEXT_MAX_LENGTH,
  DialogueAuthoringDraft,
  dialogueDraftIdentityKey,
  useDialogueAuthoringDraft,
  validateSingleDialogueDraft,
} from './dialogueAuthoringDraft';
import { DialoguePreparedAudioPicker } from './DialoguePreparedAudioPicker';
import { DialogueBatchPaste } from './DialogueBatchPaste';
import { DialogueInspector } from './DialogueInspector';
import {
  NarratorSpeakerOption,
  NarratorSpeakerRow,
} from './DialogueSpeakerControl';
import { dialogueSpeakerName } from './dialogueSpeaker';
import {
  CharacterIdentityPicker,
  useCharacterAvatarThumbnails,
} from '../characters/CharacterIdentity';
import subtitleEmptyStateArt from './assets/subtitle-empty-state.png';
import { timelineUiStore, useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { formatTimecode, integerFrameSpanMs } from '../timeline/timeGeometry';
import type { PendingTrayInteractionController } from '../timeline/PendingDialoguePlacement';

export { isHorizontalPendingTrayGesture } from '../timeline/pendingDialogueDrag';
export type { PendingTrayInteractionController } from '../timeline/PendingDialoguePlacement';

/** Keep the Timeline presentation on the same timed/untimed truth as the
 * DialogueClip and DialogueInspector owners. */
export function isTimedDialogue(
  dialogue: Pick<Dialogue, 'startMs' | 'endMs'>,
): boolean {
  return dialogue.endMs > dialogue.startMs;
}

export type DialogueSelectionState = 'none' | 'untimed' | 'timed';
export type DialogueAuthoringMode = 'none' | 'single' | 'batch';

// RightInspector's existing drawer fallback may return focus to its rail at
// 150ms when opening a Task Tray state clears dialogue selection. Run after
// that established transition so the newly active task keeps final focus.
const TASK_TRAY_FOCUS_DELAY_MS = 180;

export interface DialogueSheetProps {
  onClose?: () => void;
  onOpenDialogueInspector?: () => void;
  pendingTrayInteraction?: PendingTrayInteractionController;
  pendingDragDialogueId?: string | null;
  presentation?: 'timeline' | 'right-workspace';
  unifiedTaskTray?: boolean;
  /**
   * The right workspace keeps the subtitle surface mounted while another
   * activity is showing so its draft and batch task survive the switch. A
   * suspended sheet must not react to global keys or steal focus.
   */
  suspended?: boolean;
  auditionEnabled?: boolean;
}

/**
 * Presentation-only dependency guidance for a Subtitle workspace without a
 * current Shot. The diagram is deliberately inert: creating and selecting a
 * Shot remain owned by the existing Shot workspace and shotStore.
 */
function SubtitleNoShotEmptyState(): React.JSX.Element {
  return (
    <section
      aria-labelledby="subtitle-no-shot-state-copy"
      className="subtitle-no-shot-state dialogue-task-body"
      data-testid="subtitle-no-shot-state"
    >
      <div
        aria-hidden="true"
        className="subtitle-no-shot-diagram"
        data-testid="subtitle-no-shot-diagram"
      >
        <div
          className="subtitle-no-shot-card subtitle-no-shot-card-active"
          data-testid="subtitle-no-shot-shot"
        >
          <DecorativeIcon
            className="subtitle-no-shot-card-icon"
            icon={Clapperboard}
            size={28}
            strokeWidth={1.8}
          />
          <span>镜头</span>
        </div>
        <DecorativeIcon
          className="subtitle-no-shot-arrow"
          icon={ArrowRight}
          size={18}
          strokeWidth={1.8}
        />
        <div
          className="subtitle-no-shot-card subtitle-no-shot-card-muted"
          data-testid="subtitle-no-shot-subtitle"
        >
          <DecorativeIcon
            className="subtitle-no-shot-card-icon"
            icon={MessageCircleMore}
            size={26}
            strokeWidth={1.8}
          />
          <span>字幕</span>
        </div>
      </div>
      <p
        className="subtitle-no-shot-copy"
        data-testid="subtitle-no-shot-copy"
        id="subtitle-no-shot-state-copy"
      >
        先新建一个镜头吧。
      </p>
    </section>
  );
}

function pendingDialogueIdFromTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const select = target.closest<HTMLElement>(
    '[data-pending-card-select="true"]',
  );
  if (!select) return null;
  return (
    select.closest<HTMLElement>('[data-pending-card="true"]')?.dataset
      .dialogueId ?? null
  );
}

export interface DialogueUiState {
  authoringMode: DialogueAuthoringMode;
  selectedDialogueState: DialogueSelectionState;
}

export type DialogueUiEvent =
  | { type: 'select'; dialogueState: Exclude<DialogueSelectionState, 'none'> }
  | { type: 'clear-selection' }
  | { type: 'open-authoring'; mode: Exclude<DialogueAuthoringMode, 'none'> }
  | { type: 'close-authoring' };

/**
 * The portrait subtitle workflow has exactly one visible mode. Selection
 * interrupts authoring; opening authoring clears selection; closing either
 * returns to the stable default state.
 */
export function transitionDialogueUiState(
  state: DialogueUiState,
  event: DialogueUiEvent,
): DialogueUiState {
  switch (event.type) {
    case 'select':
      return {
        authoringMode: 'none',
        selectedDialogueState: event.dialogueState,
      };
    case 'clear-selection':
      return { ...state, selectedDialogueState: 'none' };
    case 'open-authoring':
      return {
        authoringMode: event.mode,
        selectedDialogueState: 'none',
      };
    case 'close-authoring':
      return { authoringMode: 'none', selectedDialogueState: 'none' };
  }
}

export type DialogueSheetState =
  | 'timeline-default'
  | 'timeline-untimed-selected'
  | 'timeline-timed-selected'
  | 'timeline-bulk-paste-open'
  | 'timeline-single-add-open'
  | 'timeline-empty';

export type DialogueTaskTrayState =
  | 'pending'
  | 'untimed-selected'
  | 'timed-selected'
  | 'single-add'
  | 'batch-paste'
  | 'empty';

/**
 * Derive the one visible Task Tray body from existing authoritative truth.
 * This is presentation only: selection, authoring draft, and dialogue data
 * remain owned by their existing stores/classes.
 */
export function getDialogueTaskTrayState(input: {
  authoringMode: DialogueAuthoringMode;
  selectedDialogueState: DialogueSelectionState;
  pendingCount: number;
}): DialogueTaskTrayState {
  if (input.authoringMode === 'batch') return 'batch-paste';
  if (input.authoringMode === 'single') return 'single-add';
  if (input.selectedDialogueState === 'timed') return 'timed-selected';
  if (input.selectedDialogueState === 'untimed') return 'untimed-selected';
  return input.pendingCount > 0 ? 'pending' : 'empty';
}

export function getDialogueSheetState(input: {
  authoringMode: DialogueAuthoringMode;
  selectedDialogueState: DialogueSelectionState;
  pendingCount?: number;
}): DialogueSheetState {
  const taskState = getDialogueTaskTrayState({
    ...input,
    // Preserve the pre-Stage-E helper contract for callers that only test
    // selection/authoring precedence and do not provide queue data.
    pendingCount: input.pendingCount ?? 1,
  });
  switch (taskState) {
    case 'batch-paste':
      return 'timeline-bulk-paste-open';
    case 'single-add':
      return 'timeline-single-add-open';
    case 'timed-selected':
      return 'timeline-timed-selected';
    case 'untimed-selected':
      return 'timeline-untimed-selected';
    case 'empty':
      return 'timeline-empty';
    case 'pending':
      return 'timeline-default';
  }
}

/**
 * Dialogue Sheet: the lower task surface of the single Timeline owner. It
 * shows either the existing timed-dialogue editor, the existing untimed queue,
 * or a compact empty state. Authoring inputs still live in one draft bound to
 * the (projectRoot, shotId) identity, so a Shot A draft can never be committed
 * into Shot B.
 */
export function DialogueSheet({
  onClose,
  onOpenDialogueInspector,
  pendingTrayInteraction,
  pendingDragDialogueId = null,
  presentation = 'timeline',
  unifiedTaskTray = false,
  suspended = false,
  auditionEnabled = true,
}: DialogueSheetProps = {}): React.JSX.Element {
  const rightWorkspace = presentation === 'right-workspace';
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
  );
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const selectedDialogueId = useSyncExternalStore(
    dialogueSelectionStore.subscribe,
    dialogueSelectionStore.getSelectedDialogueId,
  );
  const selectedDialogueIds = useSyncExternalStore(
    dialogueSelectionStore.subscribe,
    dialogueSelectionStore.getSelectedDialogueIds,
  );
  const playheadTimeMs = useTimelineCurrentTime();
  const [formalBatchByScope, setFormalBatchByScope] = useState<Record<string, readonly string[]>>({});
  const [dialogueSearch, setDialogueSearch] = useState('');
  const [inlineEdit, setInlineEdit] = useState<{
    shotId: string; dialogueId: string; instance: number | null; original: string; text: string;
  } | null>(null);
  const [draft] = useState(() => new DialogueAuthoringDraft());
  const [authoringMode, setAuthoringMode] =
    useState<DialogueAuthoringMode>('none');
  const projectRoot = snapshot?.projectRoot ?? '';
  const shotId = currentShotId ?? null;
  const draftIdentityKey = dialogueDraftIdentityKey({ projectRoot, shotId });
  const draftState = useDialogueAuthoringDraft(draft, draftIdentityKey);
  const formalBatchIds = formalBatchByScope[draftIdentityKey];
  const clearFormalBatch = (): void => setFormalBatchByScope((current) => {
    if (!current[draftIdentityKey]) return current;
    const next = { ...current };
    delete next[draftIdentityKey];
    return next;
  });
  const authoringModeRef = useRef<DialogueAuthoringMode>(authoringMode);
  authoringModeRef.current = authoringMode;
  const authoringModeByKeyRef = useRef(
    new Map<string, DialogueAuthoringMode>(),
  );
  const lastDraftIdentityKeyRef = useRef(draftIdentityKey);
  const lastVisibleSelectionRef = useRef<string | null>(selectedDialogueId);
  const [singleTouched, setSingleTouched] = useState({
    speaker: false,
    text: false,
  });
  const [singleSubmitError, setSingleSubmitError] = useState<string | null>(
    null,
  );
  const [queueError, setQueueError] = useState<{
    dialogueId: string;
    message: string;
  } | null>(null);
  const taskSheetRef = useRef<HTMLDivElement>(null);

  const focusDefaultTaskControl = useCallback((): void => {
    window.setTimeout(() => {
      const sheet = taskSheetRef.current;
      const candidates = [
        sheet?.querySelector<HTMLButtonElement>(
          '[data-testid="dialogue-untimed-select"]',
        ),
        sheet?.querySelector<HTMLButtonElement>(
          '[data-testid="dialogue-pending-queue-create"]',
        ),
        sheet?.querySelector<HTMLButtonElement>(
          '[data-testid="dialogue-authoring-open"]',
        ),
        sheet?.querySelector<HTMLButtonElement>(
          '[data-testid="subtitle-workspace-empty-action"]',
        ),
      ];
      const nextControl = candidates.find(
        (candidate) => candidate && candidate.getClientRects().length > 0,
      );
      nextControl?.focus();
    }, TASK_TRAY_FOCUS_DELAY_MS);
  }, []);

  useLayoutEffect(() => {
    const previousKey = lastDraftIdentityKeyRef.current;
    if (previousKey !== draftIdentityKey) {
      authoringModeByKeyRef.current.set(previousKey, authoringModeRef.current);
      lastDraftIdentityKeyRef.current = draftIdentityKey;
    }
    if (!draft.bindIdentity({ projectRoot, shotId })) return;
    // Re-entering a Shot restores its suspended authoring task instead of
    // forcing the user to reopen the batch tray and re-paste the draft.
    setAuthoringMode(authoringModeByKeyRef.current.get(draftIdentityKey) ?? 'none');
    setSingleTouched({ speaker: false, text: false });
    setSingleSubmitError(null);
  }, [draft, draftIdentityKey, projectRoot, shotId]);

  useEffect(() => {
    if (suspended) {
      // A timeline selection made while the sheet is hidden must not discard
      // the suspended draft. Absorb it so returning to 字幕 keeps the task.
      lastVisibleSelectionRef.current = selectedDialogueId;
      return;
    }
    if (
      selectedDialogueId === null ||
      selectedDialogueId === lastVisibleSelectionRef.current
    ) {
      return;
    }
    lastVisibleSelectionRef.current = selectedDialogueId;
    if (authoringMode !== 'none' && !rightWorkspace) draft.clear();
    setAuthoringMode('none');
    setSingleTouched({ speaker: false, text: false });
    setSingleSubmitError(null);
  }, [authoringMode, draft, rightWorkspace, selectedDialogueId, suspended]);

  useLayoutEffect(() => {
    if (authoringMode === 'none' || suspended) return undefined;
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      draft.clear();
      dialogueSelectionStore.clear();
      setAuthoringMode('none');
      setSingleTouched({ speaker: false, text: false });
      setSingleSubmitError(null);
      focusDefaultTaskControl();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [authoringMode, draft, focusDefaultTaskControl, suspended]);

  useEffect(() => {
    setQueueError(null);
  }, [currentShotId, selectedDialogueId]);

  const characters: readonly Character[] = snapshot?.project.characters ?? [];
  const {
    onThumbnailError: onCharacterThumbnailError,
    thumbnails: characterThumbnails,
  } = useCharacterAvatarThumbnails(snapshot, characters);
  const shot = snapshot?.project.shots.find(
    (candidate) => candidate.id === currentShotId,
  );
  const noCurrentShot = shot === undefined;
  const dialogues = shot?.dialogues ?? [];
  const selectedDialogue = dialogues.find(
    (dialogue) => dialogue.id === selectedDialogueId,
  );
  const selectedTimedDialogue =
    selectedDialogue && isTimedDialogue(selectedDialogue)
      ? selectedDialogue
      : undefined;
  const selectedUntimedDialogue =
    selectedDialogue && !isTimedDialogue(selectedDialogue)
      ? selectedDialogue
      : undefined;
  const untimedDialogues = dialogues.filter(
    (dialogue) => !isTimedDialogue(dialogue),
  );
  const singleErrors = validateSingleDialogueDraft(
    draftState,
    characters.map((character) => character.id),
  );
  const preparedAudioAssets = snapshot?.project.assets.filter(
    (asset): asset is AudioAsset => asset.kind === 'audio' && isAudioAssetReady(asset),
  ) ?? [];
  const canAdd = singleErrors.speaker === null && singleErrors.text === null;

  const handleAdd = (): void => {
    setSingleTouched({ speaker: true, text: true });
    if (!canAdd) return;
    try {
      const prepareAudio = draftState.singleAudioAssetId ? { assetId: draftState.singleAudioAssetId } : undefined;
      if (draftState.singleSpeakerType === 'narrator') {
        if (prepareAudio) dialogueStore.createNarrator(draftState.singleText.trim(), prepareAudio);
        else dialogueStore.createNarrator(draftState.singleText.trim());
      } else {
        if (prepareAudio) dialogueStore.create(draftState.singleCharacterId, draftState.singleText.trim(), prepareAudio);
        else dialogueStore.create(
          draftState.singleCharacterId,
          draftState.singleText.trim(),
        );
      }
      draft.clear();
      dialogueSelectionStore.clear();
      setAuthoringMode('none');
      setSingleTouched({ speaker: false, text: false });
      setSingleSubmitError(null);
      focusDefaultTaskControl();
    } catch (nextError) {
      setSingleSubmitError(
        nextError instanceof Error ? nextError.message : '新增字幕失败。',
      );
    }
  };

  const handleArrange = (dialogueId: string): void => {
    try {
      // Reuse the existing one-frame arrangement path. This is intentionally
      // not a new scheduler or a "nearest free slot" algorithm.
      dialogueStore.arrange(dialogueId, integerFrameSpanMs());
      setQueueError(null);
    } catch (nextError) {
      setQueueError(
        {
          dialogueId,
          message:
            nextError instanceof Error ? nextError.message : '字幕安排失败。',
        },
      );
    }
  };

  const handleDeletePending = (dialogue: Dialogue): void => {
    try {
      // Reuse the existing History-tracked DialogueStore mutation. Selection
      // reconciliation also runs from the EditorProjectStore update, while
      // the explicit clear keeps this action safe if the selected card is
      // removed before the next render settles.
      dialogueStore.remove(dialogue.id);
      dialogueSelectionStore.clear();
      setQueueError(null);
      focusDefaultTaskControl();
    } catch (nextError) {
      setQueueError({
        dialogueId: dialogue.id,
        message:
          nextError instanceof Error ? nextError.message : '删除字幕失败。',
      });
    }
  };

  const handleSelectDialogue = (dialogueId: string): void => {
    if (authoringMode !== 'none' && !rightWorkspace) draft.clear();
    setAuthoringMode('none');
    setSingleTouched({ speaker: false, text: false });
    setSingleSubmitError(null);
    dialogueSelectionStore.toggle(dialogueId);
  };

  const handleOpenAuthoring = (
    mode: Exclude<DialogueAuthoringMode, 'none'>,
  ): void => {
    if (authoringMode === 'none') {
      if (!rightWorkspace) draft.clear();
      setSingleTouched({ speaker: false, text: false });
      setSingleSubmitError(null);
    }
    dialogueSelectionStore.clear();
    setAuthoringMode(mode);
    window.setTimeout(() => {
      const tab = taskSheetRef.current?.querySelector<HTMLButtonElement>(
        `[data-testid="dialogue-authoring-tab-${mode}"]`,
      );
      const close = taskSheetRef.current?.querySelector<HTMLButtonElement>(
        '[data-testid="dialogue-authoring-close"]',
      );
      (tab && tab.getClientRects().length > 0 ? tab : close)?.focus();
    }, TASK_TRAY_FOCUS_DELAY_MS);
  };

  const handleCloseAuthoring = (): void => {
    clearFormalBatch();
    draft.clear();
    dialogueSelectionStore.clear();
    setAuthoringMode('none');
    setSingleTouched({ speaker: false, text: false });
    setSingleSubmitError(null);
    focusDefaultTaskControl();
  };

  const handleClearSelection = (): void => {
    setQueueError(null);
    dialogueSelectionStore.clear();
    focusDefaultTaskControl();
  };

  const handleAuthoringTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
  ): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const nextMode = authoringMode === 'single' ? 'batch' : 'single';
    handleOpenAuthoring(nextMode);
    requestAnimationFrame(() => {
      const tab = taskSheetRef.current?.querySelector<HTMLButtonElement>(
        `[data-testid="dialogue-authoring-tab-${nextMode}"]`,
      );
      if (tab?.getClientRects().length) tab.focus();
    });
  };

  const handlePendingTrayPointerDown = (
    event: React.PointerEvent<HTMLUListElement>,
  ): void => {
    if (!pendingTrayInteraction) return;
    pendingTrayInteraction.onPointerDown(
      event,
      pendingDialogueIdFromTarget(event.target),
    );
  };

  const handlePendingTrayPointerMove = (
    event: React.PointerEvent<HTMLUListElement>,
  ): void => {
    if (!pendingTrayInteraction) return;
    pendingTrayInteraction.onPointerMove(event);
  };

  const handlePendingTrayPointerUp = (
    event: React.PointerEvent<HTMLUListElement>,
  ): void => {
    if (!pendingTrayInteraction) return;
    pendingTrayInteraction.onPointerUp(event);
  };

  const handlePendingTrayPointerCancel = (
    event: React.PointerEvent<HTMLUListElement>,
  ): void => {
    if (!pendingTrayInteraction) return;
    pendingTrayInteraction.onPointerCancel(event);
  };

  const handlePendingTrayClickCapture = (
    event: React.MouseEvent<HTMLUListElement>,
  ): void => {
    if (!pendingTrayInteraction) return;
    pendingTrayInteraction.onClickCapture(event);
  };

  const speakerName = (dialogue: Dialogue): string =>
    dialogueSpeakerName(dialogue, characters);

  const selectedDialogueState: DialogueSelectionState =
    !rightWorkspace && selectedTimedDialogue
    ? 'timed'
    : selectedUntimedDialogue
      ? 'untimed'
      : 'none';
  const taskAuthoringMode: DialogueAuthoringMode = noCurrentShot
    ? 'none'
    : authoringMode;
  const timelineState = getDialogueSheetState({
    authoringMode: taskAuthoringMode,
    selectedDialogueState,
    pendingCount: untimedDialogues.length,
  });
  const taskTrayState = getDialogueTaskTrayState({
    authoringMode: taskAuthoringMode,
    selectedDialogueState,
    pendingCount: untimedDialogues.length,
  });
  const showTimedEditor = timelineState === 'timeline-timed-selected';
  const subtitleState = showTimedEditor
    ? 'selected-timed'
    : timelineState === 'timeline-untimed-selected'
      ? 'untimed-selected'
      : untimedDialogues.length > 0
        ? 'untimed-queue'
        : 'empty';
  const showInlineActions = timelineState === 'timeline-untimed-selected';
  // Issue #443 Correction 01: keep the pending list as ONE continuous basket
  // so selecting a card is selection, not navigation into a subpage. The
  // selected card gets a modest inline action strip; the surrounding
  // pending cards stay visible / scrollable.
  const query = rightWorkspace ? dialogueSearch.trim().toLocaleLowerCase() : '';
  const matchesSearch = (dialogue: Dialogue): boolean =>
    !query || [dialogue.text, speakerName(dialogue)].some((text) => text.toLocaleLowerCase().includes(query));
  const displayedUntimedDialogues = untimedDialogues.filter(matchesSearch);
  const scheduledDialogues = rightWorkspace ? dialogues.filter(isTimedDialogue).filter(matchesSearch)
    .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs) : [];
  const locateDialogue = (dialogue: Dialogue): void => {
    if (!shot || suspended || !isTimedDialogue(dialogue)) return;
    dialogueSelectionStore.select(dialogue.id);
    timelineUiStore.seek(dialogue.startMs, shot.durationMs);
  };
  const startInlineEdit = (dialogue: Dialogue): void => {
    if (!shot || suspended) return;
    setInlineEdit({
      shotId: shot.id, instance: editorProjectStore.getProjectInstanceId(),
      dialogueId: dialogue.id, original: dialogue.text, text: dialogue.text,
    });
  };
  const currentInlineEdit = inlineEdit && inlineEdit.shotId === shot?.id &&
    inlineEdit.instance === editorProjectStore.getProjectInstanceId() ? inlineEdit : null;
  const updateListPresentation = (
    dialogueId: string, changes: Parameters<typeof dialogueStore.updatePresentation>[1],
  ): void => {
    if (suspended || !snapshot || !shot || editorProjectStore.getSnapshot() !== snapshot ||
      shotStore.getCurrentShotId() !== shot.id) return;
    const targets = selectedDialogueIds.includes(dialogueId) ? selectedDialogueIds : [dialogueId];
    try {
      dialogueStore.updatePresentation(targets, changes);
      setQueueError(null);
    } catch (problem) {
      setQueueError({ dialogueId, message: problem instanceof Error ? problem.message : '未能更新对白。' });
    }
  };
  const selectFromList = (dialogueId: string, shift: boolean, toggle: boolean): void => {
    if (suspended) return;
    if (shift) dialogueSelectionStore.selectRange(dialogueId);
    else if (toggle) dialogueSelectionStore.toggleInSelection(dialogueId);
    else dialogueSelectionStore.select(dialogueId);
  };

  const renderInlineText = (dialogue: Dialogue, editing: NonNullable<typeof currentInlineEdit>) => (
    <form onSubmit={(event) => {
      event.preventDefault();
      const text = editing.text.trim();
      if (text && !suspended && dialogue.text === editing.original &&
        shotStore.getCurrentShotId() === editing.shotId &&
        editorProjectStore.getProjectInstanceId() === editing.instance) {
        try {
          dialogueStore.update(dialogue.id, { text });
          setInlineEdit(null);
        } catch (error) {
          setQueueError({ dialogueId: dialogue.id,
            message: error instanceof Error ? error.message : '无法更新这条台词。' });
        }
      } else if (text) {
        setQueueError({ dialogueId: dialogue.id, message: '对白已变化，请退出后重新编辑。' });
      }
    }}>
      <input autoFocus aria-label="编辑台词" maxLength={DIALOGUE_AUTHORING_TEXT_MAX_LENGTH}
        value={editing.text} onKeyDown={(event) => {
          if (!event.nativeEvent.isComposing && event.key === 'Escape') {
            event.stopPropagation();
            setInlineEdit(null);
          }
        }}
        onChange={({ currentTarget }) => setInlineEdit({ ...editing, text: currentTarget.value })} />
    </form>
  );

  return (
    <div
      className={`dialogue-sheet dialogue-sheet-timeline${
        rightWorkspace ? ' dialogue-sheet-right-workspace' : ''
      }`}
      data-presentation={presentation}
      data-state={timelineState}
      data-subtitle-state={subtitleState}
      data-task-tray-state={taskTrayState}
      data-timeline-state={timelineState}
      data-testid="dialogue-sheet"
      ref={taskSheetRef}
    >
      {noCurrentShot || authoringMode === 'none' ? (
        <header
          className={`dialogue-sheet-header${
            showTimedEditor ? ' dialogue-sheet-header-timed' : ''
          }${rightWorkspace ? ' dialogue-drawer-header' : ''}`}
        >
          {showTimedEditor && unifiedTaskTray && selectedTimedDialogue ? (
            <div
              aria-live="polite"
              className="dialogue-timed-task-context"
              data-testid="dialogue-timed-task-context"
            >
              <span className="dialogue-timed-task-context-label">
                已安排字幕
              </span>
              <strong data-testid="dialogue-timed-task-identity">
                {speakerName(selectedTimedDialogue)}
              </strong>
              <span
                className="dialogue-timed-status-chip"
                data-testid="dialogue-timed-task-status"
              >
                已定时
              </span>
            </div>
          ) : rightWorkspace ? (
            <div
              className="dialogue-drawer-header-identity"
              data-testid="dialogue-drawer-header"
            >
              <DecorativeIcon
                aria-hidden="true"
                className="dialogue-drawer-header-icon"
                icon={MessageCircleMore}
                size={20}
                strokeWidth={1.8}
              />
              <h2
                className="dialogue-drawer-title"
                data-testid="dialogue-drawer-title"
              >
                对白
              </h2>
            </div>
          ) : !showTimedEditor ? (
            <div className="dialogue-sheet-heading">
              <p className="eyebrow">字幕任务</p>
              <h3>
                {unifiedTaskTray && selectedUntimedDialogue ? (
                  <>安排字幕</>
                ) : untimedDialogues.length > 0 ? (
                  // Issue #443 Correction 01: persistent beginner-friendly
                  // heading. The heading stays after selecting a pending
                  // subtitle so the user never feels they left the basket.
                  <span data-testid="dialogue-untimed-pending-heading">
                    未加入时间轴 · {untimedDialogues.length}条
                  </span>
                ) : (
                  '还没有字幕'
                )}
              </h3>
            </div>
          ) : null}
          <div className="dialogue-sheet-header-actions">
            {showTimedEditor ? (
              <button
                type="button"
                className="dialogue-secondary-action dialogue-timed-back"
                data-testid="dialogue-timed-back"
                onClick={handleClearSelection}
              >
                <ArrowLeft aria-hidden="true" focusable="false" size={16} />
                返回待安排字幕
              </button>
            ) : null}
            {unifiedTaskTray && selectedUntimedDialogue ? (
              // Issue #443 Correction 01: the pending list stays as one
              // continuous basket, so there is nothing to "return" from.
              // The selected card carries a modest inline action row;
              // selection alone is the only navigation.
              null
            ) : null}
            {!rightWorkspace &&
            (!unifiedTaskTray ||
              (!selectedUntimedDialogue && !showTimedEditor)) ? (
              <button
                type="button"
                className="dialogue-secondary-action dialogue-authoring-open"
                data-testid="dialogue-authoring-open"
                onClick={() => handleOpenAuthoring('single')}
              >
                <Plus aria-hidden="true" focusable="false" size={16} />
                <span>新建字幕</span>
              </button>
            ) : null}
            {rightWorkspace && onClose ? (
              <button
                aria-label="关闭字幕"
                className="right-workspace-close"
                data-testid="subtitle-workspace-close"
                onClick={onClose}
                type="button"
              >
                <X aria-hidden="true" size={20} strokeWidth={2} />
              </button>
            ) : null}
          </div>
        </header>
      ) : (
        <section
          aria-labelledby="dialogue-authoring-title"
          className="dialogue-authoring-shell dialogue-task-body dialogue-task-body-authoring"
          data-mode={authoringMode}
          data-testid="dialogue-authoring-shell"
        >
          {rightWorkspace ? (
            <header
              className="dialogue-sheet-header dialogue-drawer-header dialogue-authoring-drawer-header"
              data-testid="dialogue-authoring-drawer-header"
            >
              <div
                className="dialogue-authoring-secondary-nav"
                data-testid="dialogue-authoring-secondary-nav"
              >
                <button
                  aria-label="返回字幕列表"
                  className="dialogue-authoring-back"
                  data-testid="dialogue-authoring-back"
                  type="button"
                  onClick={handleCloseAuthoring}
                >
                  <ArrowLeft aria-hidden="true" focusable="false" size={16} />
                  <span>返回字幕列表</span>
                </button>
              </div>
              <div className="dialogue-sheet-header-actions">
                {onClose ? (
                  <button
                    aria-label="关闭字幕"
                    className="right-workspace-close"
                    data-testid="subtitle-workspace-close"
                    onClick={onClose}
                    type="button"
                  >
                    <X aria-hidden="true" size={20} strokeWidth={2} />
                  </button>
                ) : null}
              </div>
            </header>
          ) : null}
          <div
            className="dialogue-authoring-scroll-body"
            data-testid="dialogue-authoring-scroll-body"
          >
          {!rightWorkspace ? (
            <header className="dialogue-authoring-header">
              <div>
                <p className="eyebrow">字幕任务</p>
                <h3 id="dialogue-authoring-title">新建字幕</h3>
                <p>创建新的未定时字幕或批量导入。</p>
              </div>
              <button
                aria-label="关闭新建字幕"
                className="dialogue-authoring-close"
                data-testid="dialogue-authoring-close"
                type="button"
                onClick={handleCloseAuthoring}
              >
                <X aria-hidden="true" size={20} strokeWidth={2} />
              </button>
            </header>
          ) : null}

          <div
            aria-label="新建字幕方式"
            className="dialogue-authoring-tabs"
            data-testid="dialogue-authoring-tabs"
            role="tablist"
          >
            <button
              aria-controls="dialogue-authoring-panel-single"
              aria-selected={authoringMode === 'single'}
              className="dialogue-authoring-tab"
              data-active={String(authoringMode === 'single')}
              data-testid="dialogue-authoring-tab-single"
              id="dialogue-authoring-tab-single"
              role="tab"
              tabIndex={authoringMode === 'single' ? 0 : -1}
              type="button"
              onClick={() => handleOpenAuthoring('single')}
              onKeyDown={handleAuthoringTabKeyDown}
            >
              单条
            </button>
            <button
              aria-controls="dialogue-authoring-panel-batch"
              aria-selected={authoringMode === 'batch'}
              className="dialogue-authoring-tab"
              data-active={String(authoringMode === 'batch')}
              data-testid="dialogue-authoring-tab-batch"
              id="dialogue-authoring-tab-batch"
              role="tab"
              tabIndex={authoringMode === 'batch' ? 0 : -1}
              type="button"
              onClick={() => handleOpenAuthoring('batch')}
              onKeyDown={handleAuthoringTabKeyDown}
            >
              {rightWorkspace ? '批量' : '批量粘贴'}
            </button>
          </div>

          {authoringMode === 'single' ? (
            <div
              aria-labelledby="dialogue-authoring-tab-single"
              className="dialogue-authoring-mode dialogue-authoring-single"
              data-testid="dialogue-authoring-single"
              id="dialogue-authoring-panel-single"
              role="tabpanel"
            >
              <div
                className="dialogue-authoring-single-grid"
                data-testid="dialogue-authoring-single-grid"
              >
                <div className="dialogue-authoring-field dialogue-authoring-speaker-field">
                  {rightWorkspace ? null : (
                    <label htmlFor="dialogue-add-speaker">
                      {draftState.singleSpeakerType === 'narrator'
                        ? '说话人'
                        : '角色（说话人）'}
                    </label>
                  )}
                  {draftState.singleSpeakerType === 'narrator' ? (
                    <NarratorSpeakerRow
                      onSelectCharacter={() =>
                        draft.setSingleSpeakerType('character')
                      }
                      testId="dialogue-add-speaker-narrator"
                    />
                  ) : (
                    <>
                      <CharacterIdentityPicker
                        ariaDescribedBy={
                          singleTouched.speaker && singleErrors.speaker
                            ? 'dialogue-add-speaker-error'
                            : undefined
                        }
                        ariaInvalid={Boolean(
                          singleTouched.speaker && singleErrors.speaker,
                        )}
                        ariaLabel={
                          rightWorkspace ? '说话角色' : '角色（说话人）'
                        }
                        characters={characters}
                        defaultOpen
                        data-testid="dialogue-add-speaker"
                        disabled={!snapshot}
                        emptySummaryDescription={
                          rightWorkspace ? null : '从项目角色中选择说话人'
                        }
                        emptySummaryLabel={
                          rightWorkspace ? '请绑定角色' : '选择现有角色'
                        }
                        id="dialogue-add-speaker"
                        onClear={() => {
                          setSingleSubmitError(null);
                          draft.setSingleCharacterId('');
                        }}
                        onSelect={(characterId) => {
                          setSingleSubmitError(null);
                          draft.setSingleCharacterId(characterId);
                          setSingleTouched((current) => ({
                            ...current,
                            speaker: true,
                          }));
                        }}
                        onThumbnailError={onCharacterThumbnailError}
                        selectedCharacterId={
                          draftState.singleCharacterId || null
                        }
                        selectedLabel={
                          rightWorkspace ? '当前绑定' : '当前说话人'
                        }
                        showDefaultExpression={!rightWorkspace}
                        thumbnails={characterThumbnails}
                      />
                      <NarratorSpeakerOption
                        onSelect={() => {
                          setSingleSubmitError(null);
                          draft.setSingleSpeakerType('narrator');
                        }}
                        testId="dialogue-add-narrator"
                      />
                    </>
                  )}
                  {singleTouched.speaker && singleErrors.speaker ? (
                    <p
                      className="dialogue-authoring-error"
                      id="dialogue-add-speaker-error"
                      role="alert"
                    >
                      {singleErrors.speaker}
                    </p>
                  ) : null}
                </div>

                {rightWorkspace && preparedAudioAssets.length > 0 && (
                  <DialoguePreparedAudioPicker assets={preparedAudioAssets} assetId={draftState.singleAudioAssetId}
                    onSelect={(assetId) => draft.setSingleAudioAssetId(assetId)} />
                )}
                <div className="dialogue-authoring-field dialogue-authoring-copy-field">
                  <label htmlFor="dialogue-add-text">
                    {rightWorkspace ? '字幕内容' : '台词内容'}{' '}
                    <span aria-hidden="true">*</span>
                  </label>
                  <div
                    className={
                      rightWorkspace
                        ? 'dialogue-authoring-textarea-shell'
                        : 'dialogue-authoring-textarea-legacy'
                    }
                  >
                    <textarea
                      aria-describedby={
                        rightWorkspace
                          ? `${
                              singleTouched.text && singleErrors.text
                                ? 'dialogue-add-text-message '
                                : ''
                            }dialogue-add-text-count`
                          : 'dialogue-add-text-message dialogue-add-text-count'
                      }
                      aria-invalid={Boolean(
                        singleTouched.text && singleErrors.text,
                      )}
                      data-testid="dialogue-add-text"
                      id="dialogue-add-text"
                      placeholder={
                        rightWorkspace
                          ? '普通 Enter 换行，Ctrl + Enter 提交'
                          : '请输入台词内容…'
                      }
                      rows={5}
                      value={draftState.singleText}
                      onBlur={() =>
                        setSingleTouched((current) => ({
                          ...current,
                          text: true,
                        }))
                      }
                      onChange={(event) => {
                        setSingleSubmitError(null);
                        draft.setSingleText(event.target.value);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key === 'Enter' &&
                          (event.ctrlKey || event.metaKey)
                        ) {
                          event.preventDefault();
                          handleAdd();
                        }
                      }}
                    />
                    {rightWorkspace ? (
                      <output
                        className="dialogue-authoring-textarea-count"
                        data-testid="dialogue-add-text-count"
                        id="dialogue-add-text-count"
                      >
                        {`${draftState.singleText.length} / ${DIALOGUE_AUTHORING_TEXT_MAX_LENGTH}`}
                      </output>
                    ) : null}
                  </div>
                  {rightWorkspace ? (
                    singleTouched.text && singleErrors.text ? (
                      <p
                        className="dialogue-authoring-error"
                        id="dialogue-add-text-message"
                        role="alert"
                      >
                        {singleErrors.text}
                      </p>
                    ) : null
                  ) : (
                    <div className="dialogue-authoring-field-meta">
                      <span id="dialogue-add-text-message">
                        {singleTouched.text && singleErrors.text
                          ? singleErrors.text
                          : '普通 Enter 换行，Ctrl + Enter 提交'}
                      </span>
                      <output id="dialogue-add-text-count">
                        {`${draftState.singleText.length} / ${DIALOGUE_AUTHORING_TEXT_MAX_LENGTH}`}
                      </output>
                    </div>
                  )}
                </div>

                {!rightWorkspace ? (
                  <>
                    <section className="dialogue-authoring-section dialogue-authoring-placement">
                      <div>
                        <h4>创建位置</h4>
                        <p>将在当前播放头处创建未定时字幕。</p>
                      </div>
                      <div>
                        <span>当前播放头</span>
                        <output
                          data-current-time={playheadTimeMs}
                          data-testid="dialogue-authoring-playhead"
                        >
                          {formatTimecode(playheadTimeMs)}
                        </output>
                      </div>
                    </section>

                    <section
                      aria-label="音频绑定状态"
                      className="dialogue-authoring-section dialogue-authoring-audio-section"
                      data-audio-state="unbound"
                      data-testid="dialogue-authoring-audio"
                    >
                      <h4>音频绑定</h4>
                      <p data-testid="dialogue-authoring-audio-summary">
                        暂无绑定音频
                      </p>
                    </section>
                  </>
                ) : null}
              </div>

              {singleSubmitError ? (
                <p className="dialogue-authoring-error" role="alert">
                  {singleSubmitError}
                </p>
              ) : null}

              <footer
                className="dialogue-authoring-footer"
                data-testid="dialogue-authoring-footer"
              >
                {rightWorkspace ? null : (
                  <button
                    className="dialogue-authoring-cancel"
                    data-testid="dialogue-authoring-cancel"
                    type="button"
                    onClick={handleCloseAuthoring}
                  >
                    取消
                  </button>
                )}
                <button
                  className={`dialogue-authoring-submit${rightWorkspace ? ' ui-icon-label' : ''}`}
                  data-testid="dialogue-add"
                  disabled={!canAdd}
                  type="button"
                  onClick={handleAdd}
                >
                  {rightWorkspace ? (
                    <CirclePlus
                      aria-hidden="true"
                      className="ui-icon"
                      focusable="false"
                      size={18}
                    />
                  ) : null}
                  <span>{rightWorkspace ? '创建字幕' : '新增字幕'}</span>
                </button>
              </footer>
            </div>
          ) : (
            <DialogueBatchPaste
              draft={draft}
              initialFormalIds={formalBatchIds}
              auditionEnabled={auditionEnabled && !suspended}
              onSuccess={handleCloseAuthoring}
              onPartialSuccess={() => {
                // The batch commit selects its first result. Keep the remaining task open.
                lastVisibleSelectionRef.current = dialogueSelectionStore.getSelectedDialogueId();
              }}
              showDefaultExpression={!rightWorkspace}
            />
          )}
          </div>
        </section>
      )}

      {rightWorkspace && !noCurrentShot && authoringMode === 'none' && dialogues.length > 0 && (
        <div className="dialogue-list-tools">
          <label className="dialogue-list-search">
            <DecorativeIcon icon={Search} size={14} />
            <input aria-label="搜索对白" placeholder="搜索对白" type="search" value={dialogueSearch}
              onChange={({ currentTarget }) => setDialogueSearch(currentTarget.value)} />
          </label>
          <button type="button" className="dialogue-secondary-action" onClick={() => {
            if (!draftState.batchRaw.trim()) clearFormalBatch();
            handleOpenAuthoring('batch');
          }}>批量制作</button>
          {shot && selectedDialogueIds.length > 0 && (
            <button type="button" className="dialogue-secondary-action" disabled={Boolean(draftState.batchRaw.trim())}
              title={draftState.batchRaw.trim() ? '先处理保留中的批量草稿' : undefined} onClick={() => {
              setFormalBatchByScope((current) => ({ ...current, [draftIdentityKey]: [...selectedDialogueIds] }));
              handleOpenAuthoring('batch');
            }}>批量编辑所选</button>
          )}
        </div>
      )}
      {rightWorkspace && authoringMode === 'none' && scheduledDialogues.length > 0 && (
        <ul aria-label="已安排对白" className="dialogue-scheduled-list">
          {scheduledDialogues.map((dialogue) => (
            <li key={dialogue.id}>
              {currentInlineEdit?.dialogueId === dialogue.id ? (
                renderInlineText(dialogue, currentInlineEdit)
              ) : (
                <ContextMenu.Root modal={false}>
                  <ContextMenu.Trigger asChild>
                    <button type="button" className="dialogue-scheduled-row" aria-pressed={selectedDialogueIds.includes(dialogue.id)}
                      onClick={(event) => selectFromList(dialogue.id, event.shiftKey, event.ctrlKey || event.metaKey)}
                      onDoubleClick={() => locateDialogue(dialogue)} onKeyDown={(event) => {
                        if (event.key !== 'F2' || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        startInlineEdit(dialogue);
                      }}>
                      <span className="dialogue-scheduled-speaker">{speakerName(dialogue)}</span>
                      <span className="dialogue-scheduled-copy" title={dialogue.text}>{dialogue.text}</span>
                      <span className="dialogue-scheduled-clock">
                        {formatTimecode(dialogue.startMs)}{!dialogue.audioClipId && <small>待配音</small>}
                      </span>
                    </button>
                  </ContextMenu.Trigger>
                  <ContextMenu.Portal>
                    <ContextMenu.Content aria-label="对白操作" className="workbench-menu">
                      <ContextMenu.Item onSelect={() => locateDialogue(dialogue)}>定位</ContextMenu.Item>
                      <ContextMenu.Item onSelect={() => startInlineEdit(dialogue)}>编辑台词</ContextMenu.Item>
                      {onOpenDialogueInspector && <ContextMenu.Item onSelect={() => {
                        dialogueSelectionStore.select(dialogue.id);
                        onOpenDialogueInspector();
                      }}>对白属性</ContextMenu.Item>}
                      <ContextMenu.Separator />
                      <ContextMenu.Item onSelect={() => updateListPresentation(dialogue.id, { subtitleHidden: true })}>隐藏字幕</ContextMenu.Item>
                      <ContextMenu.Item onSelect={() => updateListPresentation(dialogue.id, { subtitleHidden: false })}>显示字幕</ContextMenu.Item>
                      {dialogue.characterId && SpeechPerformanceSchema.options.map(value => <ContextMenu.Item key={value}
                        onSelect={() => updateListPresentation(dialogue.id, { speechPerformance: value })}>说话演法：{SPEECH_PERFORMANCE_LABELS[value]}</ContextMenu.Item>)}
                      <ContextMenu.Item onSelect={() => updateListPresentation(dialogue.id, { autoSpeechDisabled: true })}>关闭自动说话表现</ContextMenu.Item>
                      <ContextMenu.Item onSelect={() => updateListPresentation(dialogue.id, { autoSpeechDisabled: false })}>启用自动说话表现</ContextMenu.Item>
                      <ContextMenu.Item onSelect={() => updateListPresentation(dialogue.id, {
                        subtitleStyleInherits: true, subtitleLocalStyle: null,
                      })}>恢复默认字幕样式</ContextMenu.Item>
                    </ContextMenu.Content>
                  </ContextMenu.Portal>
                </ContextMenu.Root>
              )}
              {queueError?.dialogueId === dialogue.id && <small role="alert">{queueError.message}</small>}
            </li>
          ))}
        </ul>
      )}

      {rightWorkspace && noCurrentShot ? (
        <SubtitleNoShotEmptyState />
      ) : showTimedEditor && selectedTimedDialogue ? (
        <section
          className="timeline-subtitle-editor dialogue-task-body dialogue-task-body-timed"
          data-state="selected-timed"
          data-testid="timeline-subtitle-editor"
        >
          <DialogueInspector
            dialogueId={selectedTimedDialogue.id}
            presentation="timeline"
          />
        </section>
      ) : unifiedTaskTray && authoringMode !== 'none' ? null : untimedDialogues.length > 0 ? (
        <section
          className="timeline-subtitle-queue timeline-pending-tray"
          data-pending-count={untimedDialogues.length}
          data-pending-tray="true"
          data-task-body={taskTrayState}
          data-testid="timeline-subtitle-queue"
        >
          {rightWorkspace && timelineState === 'timeline-default' ? (
            <h3
              className="dialogue-pending-queue-heading"
              data-testid="dialogue-pending-queue-heading"
            >
              {/* Issue #443 Correction 01: persistent beginner-friendly
                  heading. The list heading remains visible after selecting
                  a pending subtitle, so the user never feels they left the
                  basket. */}
              未加入时间轴 ·{' '}
              <span
                className="dialogue-untimed-count"
                data-testid="dialogue-untimed-count"
              >
                {untimedDialogues.length}条
              </span>
            </h3>
          ) : timelineState === 'timeline-default' ? (
            <p className="timeline-subtitle-queue-intro">
              这些台词还没有安排到时间轴上。
            </p>
          ) : authoringMode !== 'none' ? (
            <h4 className="dialogue-authoring-queue-heading">待安排字幕</h4>
          ) : null}
          <ul
            aria-label="待安排字幕列表"
            className="dialogue-untimed-queue dialogue-pending-tray-list"
            data-testid="dialogue-pending-tray-list"
            onClickCapture={handlePendingTrayClickCapture}
            onLostPointerCapture={handlePendingTrayPointerCancel}
            onPointerCancel={handlePendingTrayPointerCancel}
            onPointerDown={handlePendingTrayPointerDown}
            onPointerMove={handlePendingTrayPointerMove}
            onPointerUp={handlePendingTrayPointerUp}
          >
            {displayedUntimedDialogues.map((dialogue) => {
              const selected = selectedDialogueIds.includes(dialogue.id);
              const isDragging = pendingDragDialogueId === dialogue.id;
              return (
                <li
                  className={`dialogue-untimed-item dialogue-pending-card${
                    selected ? ' selected' : ''
                  }${isDragging ? ' is-pending-dragging' : ''}`}
                  data-dialogue-id={dialogue.id}
                  data-pending-card="true"
                  data-pending-dragging={String(isDragging)}
                  data-selected={String(selected)}
                  data-testid="dialogue-untimed-item"
                  key={dialogue.id}
                >
                  {isDragging ? (
                    <div
                      aria-hidden="true"
                      className="dialogue-pending-card-placeholder"
                      data-testid="dialogue-pending-card-placeholder"
                    >
                      <span className="dialogue-pending-card-placeholder-text">
                        正在安排…
                      </span>
                    </div>
                  ) : currentInlineEdit?.dialogueId === dialogue.id ? (
                    renderInlineText(dialogue, currentInlineEdit)
                  ) : (
                    <ContextMenu.Root modal={false}>
                    <ContextMenu.Trigger asChild>
                    <button
                      aria-label={`选择字幕：${speakerName(dialogue)}：${dialogue.text}`}
                      aria-pressed={selected}
                      type="button"
                      className="dialogue-untimed-select dialogue-pending-card-select"
                      data-pending-card-select="true"
                      data-testid="dialogue-untimed-select"
                      onKeyDown={(event) => {
                        if (rightWorkspace && event.key === 'F2' && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          startInlineEdit(dialogue);
                        }
                      }}
                      onClick={(event) => {
                        if (rightWorkspace && (event.shiftKey || event.ctrlKey || event.metaKey)) {
                          selectFromList(dialogue.id, event.shiftKey, event.ctrlKey || event.metaKey);
                        } else handleSelectDialogue(dialogue.id);
                      }}
                    >
                      <span className="dialogue-untimed-speaker">
                        {speakerName(dialogue)}
                      </span>
                      <span className="dialogue-untimed-text">
                        {dialogue.text}
                      </span>
                      {rightWorkspace ? null : (
                        <span className="dialogue-untimed-status">
                          未定时
                        </span>
                      )}
                      <span
                        aria-hidden="true"
                        className="dialogue-untimed-affordance"
                        data-affordance={
                          rightWorkspace ? 'draggable' : 'chevron'
                        }
                      >
                        {/* Issue #443 Correction 01: pending cards show the
                            drag-grip icon only — no repeated drag-affordance
                            text label and no selected "✓" chrome. The
                            selected state is communicated by the card
                            background/border plus the inline action row. */}
                        {rightWorkspace ? (
                          <GripVertical size={14} />
                        ) : (
                          '›'
                        )}
                      </span>
                    </button>
                    </ContextMenu.Trigger>
                    {rightWorkspace && <ContextMenu.Portal>
                      <ContextMenu.Content aria-label="对白操作" className="workbench-menu">
                        <ContextMenu.Item onSelect={() => startInlineEdit(dialogue)}>编辑台词</ContextMenu.Item>
                        {onOpenDialogueInspector && <ContextMenu.Item onSelect={() => {
                          dialogueSelectionStore.select(dialogue.id);
                          onOpenDialogueInspector();
                        }}>对白属性</ContextMenu.Item>}
                      </ContextMenu.Content>
                    </ContextMenu.Portal>}
                    </ContextMenu.Root>
                  )}
                  {dialogue.id === selectedDialogueId && showInlineActions ? (
                    <div
                      className="dialogue-untimed-action-strip"
                      data-dialogue-id={dialogue.id}
                      data-testid="dialogue-untimed-action-strip"
                    >
                      {/* Issue #443 Correction 01: the selected card carries
                          a modest inline action row with the approved
                          可手动拖入 (manual) + 自动加入 (auto) product model.
                          The Timeline playhead does not dominate the
                          selected-card presentation — Timeline is the
                          owner of when content happens. */}
                      <div className="dialogue-untimed-action-info">
                        <Info
                          aria-hidden="true"
                          focusable={false}
                          size={12}
                        />
                        <span
                          className="dialogue-untimed-action-hint"
                          data-testid="dialogue-untimed-action-hint"
                        >
                          可手动拖入
                        </span>
                      </div>
                      <div className="dialogue-untimed-action-buttons">
                        <button
                          aria-label={`删除字幕：${speakerName(dialogue)}：${dialogue.text}`}
                          className="dialogue-delete dialogue-untimed-delete"
                          data-dialogue-id={dialogue.id}
                          data-testid="dialogue-untimed-delete"
                          onClick={() => handleDeletePending(dialogue)}
                          type="button"
                        >
                          删除
                        </button>
                        <button
                          type="button"
                          className="dialogue-untimed-arrange"
                          aria-label={`自动加入：${speakerName(dialogue)}：${dialogue.text}`}
                          data-dialogue-id={dialogue.id}
                          data-testid="dialogue-untimed-arrange"
                          onClick={() => handleArrange(dialogue.id)}
                        >
                          自动加入
                        </button>
                      </div>
                      {queueError?.dialogueId === dialogue.id ? (
                        <p
                          className="dialogue-editor-error dialogue-untimed-error"
                          data-testid="dialogue-untimed-error"
                          role="alert"
                        >
                          {queueError.message}
                        </p>
                      ) : null}
                      {onOpenDialogueInspector && (
                        <button type="button" className="dialogue-secondary-action" onClick={onOpenDialogueInspector}>对白属性</button>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {rightWorkspace ? (
            <footer
              className="dialogue-pending-queue-footer"
              data-testid="dialogue-pending-queue-footer"
            >
              <button
                className="dialogue-authoring-open dialogue-pending-queue-create"
                data-testid="dialogue-pending-queue-create"
                onClick={() => handleOpenAuthoring('single')}
                type="button"
              >
                <Plus aria-hidden="true" focusable="false" size={16} />
                <span>新建字幕</span>
              </button>
            </footer>
          ) : null}
        </section>
      ) : rightWorkspace && dialogues.length > 0 ? (
        <button className="dialogue-authoring-open" type="button" onClick={() => handleOpenAuthoring('single')}>
          <Plus aria-hidden="true" size={16} /> 新建对白
        </button>
      ) : (
        <div
          className="timeline-subtitle-empty dialogue-task-body dialogue-task-body-empty"
          data-testid="timeline-subtitle-empty"
        >
          {rightWorkspace ? (
            <img
              alt=""
              aria-hidden="true"
              className="subtitle-workspace-empty-art"
              data-testid="subtitle-workspace-empty-art"
              src={subtitleEmptyStateArt}
            />
          ) : null}
          <strong className="subtitle-workspace-empty-copy">
            还没有字幕，先写一句吧。
          </strong>
          {rightWorkspace ? (
            <button
              className="dialogue-authoring-open subtitle-workspace-empty-action"
              data-testid="subtitle-workspace-empty-action"
              onClick={() => handleOpenAuthoring('single')}
              type="button"
            >
              <Plus aria-hidden="true" focusable="false" size={16} />
              新建字幕
            </button>
          ) : null}
        </div>
      )}

    </div>
  );
}
