import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import {
  projectDurationMs,
  ShotServiceError,
  type DuplicateShotOptions,
  type Project,
  type Shot,
} from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import {
  shotStore,
  type ShotDuplicateSelection,
} from '../../stores/shotStore';
import { ProjectResourceImportDialog, type ProjectResourceImportSessionState } from '../assets/ProjectResourceImportDialog';
import { describeCrossProjectImportResult } from '../assets/projectResourceImportFlow';
import {
  isEditableKeyboardTarget,
  isImeComposingEvent,
  isMenuOrModalKeyboardTarget,
} from '../../ui/keyboard';
import { AutoScenePanel } from './AutoScenePanel';
import {
  SHOT_CREATE_DEFAULT_DURATION_MS,
  ShotCreateForm,
} from './ShotCreateForm';
import { ShotEditor } from './ShotEditor';
import {
  ShotInlineCreateRow,
  type ShotInlineCreateDraft,
} from './ShotInlineCreateRow';
import { nextAvailableShotName, ShotList } from './ShotList';
import { ShotQuickActions } from './ShotQuickActions';
import {
  buildShotObjectCommands,
  type ShotObjectCommand,
  type ShotObjectEditorKind,
} from './shotObjectCommands';
import {
  formatDurationInput,
  isShotInlineEditDirty,
  reconcileShotInlineEditWithFormalValue,
  validateShotSessionCommit,
} from './shotObjectEditing';
import {
  resolveShotReorderPlan,
  sameShotOrder,
  validateShotReorderCommit,
  type ShotDragPreview,
  type ShotDragSession,
  type ShotDropEdge,
} from './shotReorder';
import {
  ShotTemplateDialog,
  type ShotTemplateDialogMode,
} from './ShotTemplateDialog';

export type ShotWorkspaceView = 'list' | 'create' | 'auto-scene';
export type ShotManagerPresentation = 'default' | 'landscape' | 'docked';
export type ShotEditorPresentation = 'default' | 'portrait';

export interface ShotManagerProps {
  snapshot: EditorProjectSnapshot | null;
  view?: ShotWorkspaceView;
  onViewChange?: (view: ShotWorkspaceView) => void;
  /** Portrait shell keeps the dock's concise 镜头 heading as the visible identity. */
  hideHeading?: boolean;
  /** Compact list in the desktop dock; legacy presentations retain their consumers. */
  presentation?: ShotManagerPresentation;
  /** Presentation-only seam for the selected Shot detail surface. */
  shotEditorPresentation?: ShotEditorPresentation;
  /** The Shot activity is the visible resource activity. */
  active?: boolean;
  /** The hosting workbench panel is visible (not closed or folded). */
  panelVisible?: boolean;
  /** The formal editor playback owner is preparing or playing. */
  playbackActive?: boolean;
  /** Monotonic request token from the docked toolbar to open inline creation. */
  inlineCreateRequestToken?: number;
  /** Monotonic request token from the docked toolbar to open template creation. */
  templateCreateRequestToken?: number;
}

/** An open inline row editor, bound to the target and project it was opened on. */
interface ShotObjectEditSession {
  shotId: string;
  kind: ShotObjectEditorKind;
  projectInstanceId: number | null;
  focusNonce: number;
  initialValue: string;
  value: string;
  touched: boolean;
  error: string | null;
}

/** An open inline creation draft at the top of the docked shot list. */
interface ShotInlineCreateSession extends ShotInlineCreateDraft {
  projectInstanceId: number | null;
  focusNonce: number;
}

/** A template dialog request, bound to the project instance and optional target Shot. */
interface ShotTemplateRequest {
  mode: ShotTemplateDialogMode;
  shotId: string | null;
  projectInstanceId: number | null;
}

export function ShotManager({
  snapshot,
  view = 'list',
  onViewChange = () => undefined,
  hideHeading = false,
  presentation = 'default',
  shotEditorPresentation = 'default',
  active = true,
  panelVisible = true,
  playbackActive = false,
  inlineCreateRequestToken = 0,
  templateCreateRequestToken = 0,
}: ShotManagerProps): React.JSX.Element {
  const selectedShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
    shotStore.getCurrentShotId,
  );
  const projectInstanceId = useSyncExternalStore(
    editorProjectStore.subscribe,
    editorProjectStore.getProjectInstanceId,
    editorProjectStore.getProjectInstanceId,
  );
  const [status, setStatus] = useState('');
  const [templateRequest, setTemplateRequest] =
    useState<ShotTemplateRequest | null>(null);
  const [objectEdit, setObjectEdit] = useState<ShotObjectEditSession | null>(
    null,
  );
  const [inlineCreate, setInlineCreate] =
    useState<ShotInlineCreateSession | null>(null);
  const [templateImportSession, setTemplateImportSession] =
    useState<ProjectResourceImportSessionState | null>(null);
  const dragSessionRef = useRef<ShotDragSession | null>(null);
  const [dragPreview, setDragPreview] = useState<ShotDragPreview | null>(null);
  const lastInlineCreateRequestRef = useRef(inlineCreateRequestToken);
  const lastTemplateCreateRequestRef = useRef(templateCreateRequestToken);
  const project = snapshot?.project ?? null;
  const shotOrderSignature = (project?.shots ?? [])
    .map((shot) => shot.id)
    .join('\u0000');
  const compactList = presentation === 'landscape' || presentation === 'docked';
  const objectMenu = presentation === 'docked';
  const effectiveSelectedId =
    project?.shots.some((shot) => shot.id === selectedShotId)
      ? selectedShotId
      : project?.shots[0]?.id ?? null;
  const selectedIndex =
    project?.shots.findIndex((shot) => shot.id === effectiveSelectedId) ??
    -1;
  const selectedShot =
    selectedIndex >= 0 ? project?.shots[selectedIndex] ?? null : null;
  const shotById = (shotId: string | null | undefined): Shot | null =>
    (shotId && project?.shots.find((shot) => shot.id === shotId)) || null;
  const objectEditShot = objectEdit ? shotById(objectEdit.shotId) : null;
  const templateShot = templateRequest
    ? shotById(templateRequest.shotId)
    : null;

  const formalFieldValueFor = (
    shot: Shot,
    kind: ShotObjectEditorKind,
  ): string =>
    kind === 'rename' ? shot.name : formatDurationInput(shot.durationMs);

  // Target edit, inline create, and template sessions never outlive their target or project instance.
  useEffect(() => {
    if (!objectEdit) return;
    if (!objectEditShot || objectEdit.projectInstanceId !== projectInstanceId) {
      setObjectEdit(null);
      return;
    }
    const formalValue = formalFieldValueFor(objectEditShot, objectEdit.kind);
    const reconciled = reconcileShotInlineEditWithFormalValue(
      objectEdit,
      formalValue,
    );
    if (reconciled !== objectEdit) {
      setObjectEdit(reconciled);
    }
  }, [objectEdit, objectEditShot, projectInstanceId]);
  useEffect(() => {
    if (inlineCreate && inlineCreate.projectInstanceId !== projectInstanceId) {
      setInlineCreate(null);
    }
  }, [inlineCreate, projectInstanceId]);
  useEffect(() => {
    if (
      templateRequest &&
      (templateRequest.projectInstanceId !== projectInstanceId ||
        (templateRequest.mode === 'save' && !templateShot))
    ) {
      setTemplateRequest(null);
    }
  }, [templateRequest, templateShot, projectInstanceId]);
  useEffect(() => {
    if (view !== 'list' || !active || !panelVisible) {
      setInlineCreate((current) =>
        current && current.focusNonce !== 0
          ? { ...current, focusNonce: 0 }
          : current,
      );
      setObjectEdit((current) =>
        current && current.focusNonce !== 0
          ? { ...current, focusNonce: 0 }
          : current,
      );
    }
  }, [view, active, panelVisible]);

  const clearDragSession = (): void => {
    dragSessionRef.current = null;
    setDragPreview((current) => (current === null ? current : null));
  };

  // Drag previews are strictly ephemeral: invalidate on host lifecycle changes,
  // playback start, project switch/reopen, or any Shot order mutation.
  useEffect(() => {
    const session = dragSessionRef.current;
    if (!session) return;
    const currentOrder = (project?.shots ?? []).map((shot) => shot.id);
    if (
      !objectMenu ||
      view !== 'list' ||
      !active ||
      !panelVisible ||
      playbackActive ||
      projectInstanceId === null ||
      session.projectInstanceId !== projectInstanceId ||
      !sameShotOrder(session.initialShotOrder, currentOrder)
    ) {
      clearDragSession();
    }
  }, [
    objectMenu,
    view,
    active,
    panelVisible,
    playbackActive,
    projectInstanceId,
    shotOrderSignature,
    project,
  ]);

  const dragActive = dragPreview !== null;
  useEffect(() => {
    if (!dragActive) return undefined;
    const handleEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      clearDragSession();
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [dragActive]);
  useEffect(() => {
    if (inlineCreateRequestToken === lastInlineCreateRequestRef.current) {
      return;
    }
    lastInlineCreateRequestRef.current = inlineCreateRequestToken;
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (!liveSnapshot || liveInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    setStatus('');
    setInlineCreate((current) =>
      current && current.projectInstanceId === liveInstanceId
        ? { ...current, focusNonce: current.focusNonce + 1 }
        : {
            projectInstanceId: liveInstanceId,
            focusNonce: 1,
            name: nextAvailableShotName(liveSnapshot.project.shots),
            nameEdited: false,
            durationInput: String(SHOT_CREATE_DEFAULT_DURATION_MS / 1_000),
            durationTouched: false,
            error: null,
          },
    );
  }, [inlineCreateRequestToken]);
  useEffect(() => {
    if (templateCreateRequestToken === lastTemplateCreateRequestRef.current) {
      return;
    }
    lastTemplateCreateRequestRef.current = templateCreateRequestToken;
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (!editorProjectStore.getSnapshot() || liveInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    setStatus('');
    setTemplateRequest({
      mode: 'create',
      shotId: null,
      projectInstanceId: liveInstanceId,
    });
  }, [templateCreateRequestToken]);

  const shotHasPrivateActions = (shot: Shot | null): boolean =>
    Boolean(
      shot?.timelineEvents.some((event) => {
        if (event.type !== 'character-action') return false;
        const layer = shot.layers.find(({ id }) => id === event.layerId);
        if (layer?.source.kind !== 'character') return false;
        const characterId = layer.source.characterId;
        const action = project?.characters
          .find(({ id }) => id === characterId)
          ?.actions?.find(({ id }) => id === event.actionId);
        return (
          action &&
          'instanceScope' in action &&
          action.instanceScope !== undefined
        );
      }),
    );

  const shotMutationError = (error: unknown): string =>
    error instanceof ShotServiceError || error instanceof Error
      ? error.message
      : '镜头修改失败。';

  const mutate = (action: () => Project): Project | null => {
    try {
      const next = action();
      setStatus('');
      return next;
    } catch (error) {
      setStatus(shotMutationError(error));
      return null;
    }
  };

  const createShot = (name: string, durationMs: number): boolean => {
    const next = mutate(() => shotStore.create({ name, durationMs }));
    return next !== null;
  };

  const duplicateShot = (
    shotId: string,
    options: DuplicateShotOptions = {},
    selection: ShotDuplicateSelection = 'duplicate',
  ): void => {
    if (!shotById(shotId)) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    mutate(() => shotStore.duplicate(shotId, options, selection));
  };

  const focusShotRow = (shotId: string): void => {
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(shotId)
        : shotId;
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          `.shot-list-item[data-shot-id="${escaped}"] [data-shot-row-focusable="true"]`,
        )
        ?.focus();
    });
  };

  const focusCreateTrigger = (): void => {
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="resource-primary-action"]',
        )
        ?.focus();
    });
  };

  const removeShot = (
    shotId: string,
    options: { focusNeighbor?: boolean } = {},
  ): void => {
    const shots = project?.shots ?? [];
    const targetIndex = shots.findIndex((shot) => shot.id === shotId);
    const target = targetIndex >= 0 ? shots[targetIndex] : null;
    if (!target) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    if (
      !window.confirm(
        `确认移除镜头“${target.name}”？项目素材和角色不会被删除。`,
      )
    ) {
      return;
    }
    const next = mutate(() => shotStore.remove(shotId));
    if (next && options.focusNeighbor) {
      const neighbor =
        next.shots[targetIndex]?.id ??
        next.shots[targetIndex - 1]?.id ??
        null;
      if (neighbor) focusShotRow(neighbor);
      else focusCreateTrigger();
    }
  };

  const renameShot = (shotId: string, name: string): boolean => {
    if (!shotById(shotId)) {
      setStatus('该镜头已不在当前项目中。');
      return false;
    }
    return mutate(() => shotStore.rename(shotId, name)) !== null;
  };

  const setShotDuration = (shotId: string, durationMs: number): boolean => {
    if (!shotById(shotId)) {
      setStatus('该镜头已不在当前项目中。');
      return false;
    }
    return mutate(() => shotStore.setDuration(shotId, durationMs)) !== null;
  };

  const commitInlineCreate = (
    session: ShotInlineCreateSession,
    name: string,
    durationMs: number,
  ): string | null => {
    if (!active || !panelVisible || playbackActive) {
      return '当前状态暂不可提交新建镜头。';
    }
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: null,
    });
    if (staleError !== null) {
      setInlineCreate(null);
      return staleError;
    }
    try {
      const next = shotStore.create({ name, durationMs });
      setStatus('');
      setInlineCreate(null);
      const createdId = next.shots.at(-1)?.id;
      if (createdId) focusShotRow(createdId);
      return null;
    } catch (error) {
      return shotMutationError(error);
    }
  };

  const cancelInlineCreate = (): void => {
    setInlineCreate(null);
    focusCreateTrigger();
  };

  const commitObjectEdit = (
    session: ShotObjectEditSession,
    action: () => Project,
  ): string | null => {
    if (!active || !panelVisible || playbackActive) {
      return '当前状态暂不可提交修改。';
    }
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: session.shotId,
    });
    if (staleError !== null) {
      setObjectEdit(null);
      return staleError;
    }
    try {
      action();
      setStatus('');
      closeObjectEditor(session.shotId);
      return null;
    } catch (error) {
      return shotMutationError(error);
    }
  };

  const shotTemplateError = (error: unknown): string =>
    error instanceof Error && error.message
      ? error.message
      : '镜头模板操作失败。';

  const openTemplateRequest = (
    mode: ShotTemplateDialogMode,
    shotId: string | null,
  ): void => {
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (!liveSnapshot || liveInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    if (
      mode === 'save' &&
      (!shotId ||
        !liveSnapshot.project.shots.some((shot) => shot.id === shotId))
    ) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    setStatus('');
    setTemplateRequest({
      mode,
      shotId: mode === 'save' ? shotId : null,
      projectInstanceId: liveInstanceId,
    });
  };

  const saveShotTemplate = (
    session: ShotTemplateRequest,
    name: string,
    includeNonDialogueAudio: boolean,
  ): string | null => {
    if (!session.shotId) {
      setTemplateRequest(null);
      return '该镜头已不在当前项目中。';
    }
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: session.shotId,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      return staleError;
    }
    try {
      shotStore.saveShotTemplate(session.shotId, name, includeNonDialogueAudio);
      setStatus('');
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const createShotFromTemplate = (
    session: ShotTemplateRequest,
    templateId: string,
    name: string,
  ): string | null => {
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: null,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      return staleError;
    }
    try {
      shotStore.createFromTemplate(templateId, name);
      setStatus('');
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const deleteShotTemplate = (
    session: ShotTemplateRequest,
    templateId: string,
  ): string | null => {
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: null,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      return staleError;
    }
    try {
      shotStore.deleteShotTemplate(templateId);
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const openObjectEditor = (
    shotId: string,
    kind: ShotObjectEditorKind,
  ): boolean => {
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    const targetShot = liveSnapshot?.project.shots.find(
      (shot) => shot.id === shotId,
    );
    if (!liveSnapshot || liveInstanceId === null || !targetShot) {
      setStatus('该镜头已不在当前项目中。');
      return false;
    }
    const formalValue = formalFieldValueFor(targetShot, kind);
    setStatus('');
    setObjectEdit((current) => {
      if (
        current &&
        current.projectInstanceId === liveInstanceId &&
        liveSnapshot.project.shots.some((shot) => shot.id === current.shotId)
      ) {
        const sameTarget = current.shotId === shotId && current.kind === kind;
        if (isShotInlineEditDirty(current)) {
          return { ...current, focusNonce: current.focusNonce + 1 };
        }
        if (sameTarget) {
          return {
            ...current,
            initialValue: formalValue,
            value: formalValue,
            touched: false,
            error: null,
            focusNonce: current.focusNonce + 1,
          };
        }
      }
      return {
        shotId,
        kind,
        projectInstanceId: liveInstanceId,
        focusNonce: 1,
        initialValue: formalValue,
        value: formalValue,
        touched: false,
        error: null,
      };
    });
    return true;
  };

  const closeObjectEditor = (targetShotId?: string): void => {
    const shotId = targetShotId ?? objectEdit?.shotId;
    setObjectEdit(null);
    if (shotId) focusShotRow(shotId);
  };

  const handleDragStartShot = (shotId: string): boolean => {
    if (!objectMenu || view !== 'list' || !active || !panelVisible || playbackActive) {
      clearDragSession();
      return false;
    }
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (
      !liveSnapshot ||
      liveInstanceId === null ||
      !liveSnapshot.project.shots.some((shot) => shot.id === shotId)
    ) {
      clearDragSession();
      return false;
    }
    dragSessionRef.current = {
      sourceId: shotId,
      projectInstanceId: liveInstanceId,
      initialShotOrder: liveSnapshot.project.shots.map((shot) => shot.id),
    };
    setDragPreview({ sourceId: shotId, targetId: null, edge: null });
    return true;
  };

  const handleDragOverShot = (
    targetId: string,
    edge: ShotDropEdge,
  ): boolean => {
    const session = dragSessionRef.current;
    if (
      !session ||
      !objectMenu ||
      view !== 'list' ||
      !active ||
      !panelVisible ||
      playbackActive
    ) {
      clearDragSession();
      return false;
    }
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (
      !liveSnapshot ||
      liveInstanceId === null ||
      liveInstanceId !== session.projectInstanceId ||
      !sameShotOrder(
        session.initialShotOrder,
        liveSnapshot.project.shots.map((shot) => shot.id),
      )
    ) {
      clearDragSession();
      return false;
    }
    const plan = resolveShotReorderPlan(
      liveSnapshot.project.shots,
      session.sourceId,
      targetId,
      edge,
    );
    if (!plan) {
      clearDragSession();
      return false;
    }
    const nextTargetId = plan.isNoOp ? null : targetId;
    const nextEdge = plan.isNoOp ? null : edge;
    setDragPreview((current) => {
      if (
        current &&
        current.sourceId === session.sourceId &&
        current.targetId === nextTargetId &&
        current.edge === nextEdge
      ) {
        return current;
      }
      return {
        sourceId: session.sourceId,
        targetId: nextTargetId,
        edge: nextEdge,
      };
    });
    return true;
  };

  const handleDragLeaveList = (): void => {
    setDragPreview((current) =>
      current && (current.targetId !== null || current.edge !== null)
        ? { ...current, targetId: null, edge: null }
        : current,
    );
  };

  const handleDropShotEdge = (
    targetId: string,
    edge: ShotDropEdge,
    transferredSourceId: string,
  ): void => {
    const session = dragSessionRef.current;
    clearDragSession();
    if (!objectMenu || view !== 'list' || !active || !panelVisible || playbackActive) {
      return;
    }
    const plan = validateShotReorderCommit(
      editorProjectStore,
      session,
      targetId,
      edge,
      transferredSourceId,
    );
    if (!plan) return;
    mutate(() => shotStore.move(plan.sourceId, plan.destinationIndex));
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLElement>,
    shot: Shot,
    index: number,
  ): void => {
    if (
      !objectMenu ||
      !active ||
      !panelVisible ||
      playbackActive ||
      !snapshot ||
      event.defaultPrevented ||
      event.target !== event.currentTarget ||
      isImeComposingEvent(event) ||
      isEditableKeyboardTarget(event.target) ||
      isMenuOrModalKeyboardTarget(event.target)
    ) {
      return;
    }
    const shots = project?.shots ?? [];
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const nextIndex =
        event.key === 'ArrowDown'
          ? Math.min(shots.length - 1, index + 1)
          : Math.max(0, index - 1);
      const nextShot = shots[nextIndex];
      if (nextShot) focusShotRow(nextShot.id);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      shotStore.select(shot.id);
      return;
    }
    if (event.key === 'F2') {
      event.preventDefault();
      openObjectEditor(shot.id, 'rename');
      return;
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'd'
    ) {
      event.preventDefault();
      duplicateShot(shot.id, {}, 'preserve-current');
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      removeShot(shot.id, { focusNeighbor: true });
    }
  };

  const duplicateSelectedShot = (): void => {
    if (selectedShot) duplicateShot(selectedShot.id);
  };

  const duplicateSelectedShotStructure = (
    includeNonDialogueAudio = false,
  ): void => {
    if (!selectedShot) return;
    duplicateShot(selectedShot.id, {
      mode: 'structure-only',
      includeNonDialogueAudio,
    });
  };

  const removeSelectedShot = (): void => {
    if (selectedShot) removeShot(selectedShot.id);
  };

  const renameSelectedShot = (name: string): void => {
    if (selectedShot) renameShot(selectedShot.id, name);
  };

  const setSelectedShotDuration = (durationMs: number): void => {
    if (selectedShot) setShotDuration(selectedShot.id, durationMs);
  };

  /**
   * One command list per row. The same instance feeds the row's more menu and
   * its right-click menu, and every handler carries the real target Shot.
   * The docked list keeps the current Shot selected after a copy.
   */
  const objectCommandsFor = (shot: Shot): readonly ShotObjectCommand[] =>
    buildShotObjectCommands(shot, {
      onEdit: (kind) => openObjectEditor(shot.id, kind),
      onDuplicate: () => duplicateShot(shot.id, {}, 'preserve-current'),
      onDuplicateStructure: (includeNonDialogueAudio) =>
        duplicateShot(
          shot.id,
          { mode: 'structure-only', includeNonDialogueAudio },
          'preserve-current',
        ),
      onSaveTemplate: () => openTemplateRequest('save', shot.id),
      onRemove: () => removeShot(shot.id, { focusNeighbor: true }),
    });

  const openCrossProjectTemplateImport = async (
    expectedInstanceId: number | null,
  ): Promise<void> => {
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: expectedInstanceId,
      shotId: null,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      setStatus(staleError);
      return;
    }
    const current = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (!current || openInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    setTemplateRequest(null);
    try {
      const response = await window.pandaStage.projectResourceImport.chooseSource({
        projectRoot: current.projectRoot,
        project: current.project,
        baseRevision: current.revision,
        openInstanceId,
      });
      if (editorProjectStore.getProjectInstanceId() !== openInstanceId) {
        return;
      }
      if (!response.ok) {
        setStatus(response.error.message);
        return;
      }
      if (response.status === 'cancelled') return;
      const templateItems = response.items.filter(
        (item) => item.kind === 'shot-template',
      );
      if (templateItems.length === 0) {
        setStatus('来源工程中没有可导入的镜头模板。');
        return;
      }
      setStatus('');
      setTemplateImportSession({
        sourceToken: response.sourceToken,
        sourceProjectName: response.sourceProjectName,
        items: response.items,
      });
    } catch (error) {
      if (editorProjectStore.getProjectInstanceId() !== openInstanceId) {
        return;
      }
      setStatus(
        error instanceof Error && error.message
          ? error.message
          : '无法打开跨工程模板导入。',
      );
    }
  };

  const [quickDraftInstance, setQuickDraftInstance] = useState<number | null>(null);

  return (
    <section
      className="shot-manager"
      aria-label={hideHeading ? '镜头' : undefined}
      aria-labelledby={hideHeading ? undefined : 'shot-manager-heading'}
      data-shot-editor-presentation={shotEditorPresentation}
      data-shot-presentation={presentation}
      data-testid="shot-manager"
    >
      <div
        className={
          hideHeading
            ? 'shot-manager-heading shot-manager-heading-visually-hidden'
            : 'shot-manager-heading'
        }
      >
        <div>
          <p className="eyebrow">镜头编排</p>
          <h2 id="shot-manager-heading">镜头管理</h2>
        </div>
        <div>
          <span
            data-project-duration-ms={project ? projectDurationMs(project) : 0}
            data-project-revision={snapshot?.revision ?? 0}
          >
            {project?.shots.length ?? 0} 个镜头 · 总时长{' '}
            {project ? projectDurationMs(project) : 0}ms
          </span>
        </div>
      </div>
      {view === 'create' ? (
        <ShotCreateForm
          disabled={!snapshot}
          onBack={() => onViewChange('list')}
          onCreate={createShot}
          presentation={presentation === 'docked' ? 'default' : presentation}
          suggestedName={nextAvailableShotName(project?.shots ?? [])}
        />
      ) : view === 'auto-scene' ? null : (
        <div className="shot-workspace">
          <ShotList
            disabled={!snapshot}
            inlineCreateSlot={
              objectMenu &&
              inlineCreate &&
              inlineCreate.projectInstanceId === projectInstanceId ? (
                <ShotInlineCreateRow
                  disabled={!snapshot || playbackActive}
                  draft={inlineCreate}
                  focusNonce={inlineCreate.focusNonce}
                  key={`create:${inlineCreate.projectInstanceId ?? 'none'}`}
                  onCancel={cancelInlineCreate}
                  onCreate={(name, durationMs) =>
                    commitInlineCreate(inlineCreate, name, durationMs)
                  }
                  onDraftChange={(patch) => {
                    setInlineCreate((current) =>
                      current ? { ...current, ...patch } : null,
                    );
                  }}
                  suggestedName={nextAvailableShotName(project?.shots ?? [])}
                />
              ) : undefined
            }
            inlineEdit={
              objectMenu &&
              objectEdit &&
              objectEditShot &&
              objectEdit.projectInstanceId === projectInstanceId
                ? {
                    shotId: objectEdit.shotId,
                    kind: objectEdit.kind,
                    value: objectEdit.value,
                    touched: objectEdit.touched,
                    error: objectEdit.error,
                    focusNonce: objectEdit.focusNonce,
                  }
                : null
            }
            key={project?.id ?? 'no-project'}
            onCancelInlineEdit={(shotId) => closeObjectEditor(shotId)}
            onCommitInlineDuration={(shotId, durationMs) => {
              if (!objectEdit || objectEdit.shotId !== shotId) {
                return '该镜头已不在当前项目中。';
              }
              return commitObjectEdit(objectEdit, () =>
                shotStore.setDuration(shotId, durationMs),
              );
            }}
            onCommitInlineRename={(shotId, name) => {
              if (!objectEdit || objectEdit.shotId !== shotId) {
                return '该镜头已不在当前项目中。';
              }
              return commitObjectEdit(objectEdit, () =>
                shotStore.rename(shotId, name),
              );
            }}
            onCreate={createShot}
            dragDisabled={objectMenu ? !snapshot || playbackActive : false}
            dragPreview={objectMenu ? dragPreview : null}
            onDragEndShot={objectMenu ? clearDragSession : undefined}
            onDragLeaveList={objectMenu ? handleDragLeaveList : undefined}
            onDragOverShot={objectMenu ? handleDragOverShot : undefined}
            onDragStartShot={objectMenu ? handleDragStartShot : undefined}
            onDropShotEdge={objectMenu ? handleDropShotEdge : undefined}
            onInlineEditDraftChange={(shotId, patch) => {
              setObjectEdit((current) =>
                current && current.shotId === shotId
                  ? { ...current, ...patch }
                  : current,
              );
            }}
            onMove={(shotId, targetIndex) => {
              mutate(() => shotStore.move(shotId, targetIndex));
            }}
            onRowKeyDown={objectMenu ? handleRowKeyDown : undefined}
            onSelect={(shotId) => shotStore.select(shotId)}
            onStartInlineEdit={objectMenu ? openObjectEditor : undefined}
            objectCommandsFor={objectMenu ? objectCommandsFor : undefined}
            project={project}
            projectRoot={snapshot?.projectRoot}
            selectedShotId={effectiveSelectedId}
            selectedActions={
              presentation === 'landscape' && selectedShot ? (
                <ShotQuickActions
                  disabled={!snapshot}
                  index={selectedIndex}
                  onDuplicate={duplicateSelectedShot}
                  onDuplicateStructure={duplicateSelectedShotStructure}
                  onCreateFromTemplate={() =>
                    openTemplateRequest('create', null)
                  }
                  onRemove={removeSelectedShot}
                  onRename={renameSelectedShot}
                  onSaveTemplate={() =>
                    openTemplateRequest('save', selectedShot.id)
                  }
                  onSetDuration={setSelectedShotDuration}
                  shot={selectedShot}
                />
              ) : undefined
            }
            compactDuration={compactList}
            showHeading={!hideHeading}
            showCreateForm={false}
            shots={project?.shots ?? []}
          />
          {compactList ? null : (
            <ShotEditor
              disabled={!snapshot}
              index={selectedIndex}
              key={selectedShot?.id ?? 'empty'}
              onDuplicate={duplicateSelectedShot}
              onDuplicateStructure={duplicateSelectedShotStructure}
              onCreateFromTemplate={() => openTemplateRequest('create', null)}
              onRemove={removeSelectedShot}
              onRename={renameSelectedShot}
              onSaveTemplate={() =>
                openTemplateRequest('save', selectedShot?.id ?? null)
              }
              onSetDuration={setSelectedShotDuration}
              project={project}
              projectRoot={snapshot?.projectRoot}
              shot={selectedShot}
            />
          )}
        </div>
      )}
      {snapshot && (view === 'auto-scene' || quickDraftInstance === projectInstanceId) && (
        <div hidden={view !== 'auto-scene'}>
          <AutoScenePanel key={projectInstanceId} quick active={active && view === 'auto-scene'}
            onBack={() => onViewChange('list')} onDraftPresence={present => setQuickDraftInstance(present ? projectInstanceId : null)}
            panelVisible={panelVisible} playbackActive={playbackActive}
            snapshot={snapshot} />
        </div>
      )}
      {status ? (
        <output aria-live="polite" className="shot-manager-status">
          {status}
        </output>
      ) : null}
      {templateRequest &&
      templateRequest.projectInstanceId === projectInstanceId &&
      (templateRequest.mode === 'create' || templateShot) ? (
        <ShotTemplateDialog
          hasPrivateActions={
            templateRequest.mode === 'save' &&
            shotHasPrivateActions(templateShot)
          }
          key={`${templateRequest.mode}:${templateRequest.shotId ?? 'project'}:${templateRequest.projectInstanceId ?? 'none'}`}
          mode={templateRequest.mode}
          onClose={() => setTemplateRequest(null)}
          onCreate={(templateId, name) =>
            createShotFromTemplate(templateRequest, templateId, name)
          }
          onDelete={(templateId) =>
            deleteShotTemplate(templateRequest, templateId)
          }
          onOpenCrossProjectImport={() => {
            void openCrossProjectTemplateImport(
              templateRequest.projectInstanceId,
            );
          }}
          onSave={(name, includeNonDialogueAudio) =>
            saveShotTemplate(templateRequest, name, includeNonDialogueAudio)
          }
          shot={templateRequest.mode === 'save' ? templateShot : null}
          templates={project?.shotTemplates ?? []}
        />
      ) : null}
      {snapshot && templateImportSession ? (
        <ProjectResourceImportDialog
          onClose={() => setTemplateImportSession(null)}
          onImported={(result) => {
            setTemplateImportSession(null);
            const createdShotId = result.createdShotIds[0];
            if (createdShotId) shotStore.select(createdShotId);
            setStatus(describeCrossProjectImportResult(result));
          }}
          session={templateImportSession}
          snapshot={snapshot}
        />
      ) : null}
    </section>
  );
}
