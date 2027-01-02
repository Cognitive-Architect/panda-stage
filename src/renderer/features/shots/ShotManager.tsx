import { EditorialSequencePanel, type OccurrenceReviewRequest } from './EditorialSequencePanel';
import { StoryboardPanel } from './StoryboardPanel';
import { EpisodePlanPanel } from './EpisodePlanPanel';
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
import {
  isEditableKeyboardTarget,
  isImeComposingEvent,
  isMenuOrModalKeyboardTarget,
} from '../../ui/keyboard';
import { useConfirmDialog } from '../../ui';
import { editShotApproval, shotApproval } from '../../../domain/services/ShotFinalService';
import { editShotTake } from '../../../domain/services/ShotTakeService';
import { ShotTakesDialog } from './ShotTakesDialog';
import { AutoScenePanel } from './AutoScenePanel';
import { SHOT_CREATE_DEFAULT_DURATION_MS } from './shotCreateDuration';
import {
  ShotInlineCreateRow,
  type ShotInlineCreateDraft,
} from './ShotInlineCreateRow';
import { nextAvailableShotName, ShotList } from './ShotList';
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

export type ShotWorkspaceView = 'list' | 'auto-scene';

export interface ShotManagerProps {
  snapshot: EditorProjectSnapshot | null;
  occurrenceReview?: OccurrenceReviewRequest;
  view?: ShotWorkspaceView;
  onViewChange?: (view: ShotWorkspaceView) => void;
  /** The host owns the visible heading when the list is docked. */
  hideHeading?: boolean;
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
  occurrenceReview,
  view = 'list',
  onViewChange = () => undefined,
  hideHeading = false,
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
    editorProjectStore.subscribePresentation,
    editorProjectStore.getProjectInstanceId,
    editorProjectStore.getProjectInstanceId,
  );
  const [status, setStatus] = useState('');
  const [takeRequest, setTakeRequest] = useState<{
    shotId: string; projectInstanceId: number; revision: number;
  } | null>(null);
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
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const latestSnapshotRef = useRef(snapshot);
  latestSnapshotRef.current = snapshot;
  const shotOrderSignature = (project?.shots ?? [])
    .map((shot) => shot.id)
    .join('\u0000');
  const effectiveSelectedId =
    project?.shots.some((shot) => shot.id === selectedShotId)
      ? selectedShotId
      : project?.shots[0]?.id ?? null;
  const shotById = (shotId: string | null | undefined): Shot | null =>
    (shotId && project?.shots.find((shot) => shot.id === shotId)) || null;
  const objectEditShot = objectEdit ? shotById(objectEdit.shotId) : null;
  const takeShot = shotById(takeRequest?.shotId);
  useEffect(() => {
    if (takeRequest && (!takeShot || takeRequest.projectInstanceId !== projectInstanceId)) {
      setTakeRequest(null);
    }
  }, [takeRequest, takeShot, projectInstanceId]);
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

  const removeShot = async (
    shotId: string,
    options: { focusNeighbor?: boolean } = {},
  ): Promise<void> => {
    const shots = project?.shots ?? [];
    const targetIndex = shots.findIndex((shot) => shot.id === shotId);
    const target = targetIndex >= 0 ? shots[targetIndex] : null;
    if (!target) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    if (project && shotApproval(project, shotId)) {
      setStatus('如需移除该镜头，请先解除定稿。');
      return;
    }
    const targetRoot = snapshot?.projectRoot;
    const targetProjectId = project?.id;
    const targetInstance = editorProjectStore.getProjectInstanceId();
    const targetCount = shots.length;
    const targetName = target.name;
    const confirmed = await requestConfirm({
      title: '移除镜头',
      description: `确认移除镜头“${target.name}”？项目素材和角色不会被删除。`,
      confirmLabel: '移除镜头',
      danger: true,
    });
    if (!confirmed) return;
    const latestSnapshot = latestSnapshotRef.current;
    const latestProject = latestSnapshot?.project;
    const latestShot = latestProject?.shots.find((shot) => shot.id === shotId);
    if (
      targetInstance === null ||
      editorProjectStore.getProjectInstanceId() !== targetInstance ||
      !latestProject ||
      !latestSnapshot ||
      latestSnapshot.projectRoot !== targetRoot ||
      latestProject.id !== targetProjectId ||
      !latestShot ||
      latestShot.name !== targetName ||
      latestProject.shots.length !== targetCount
    ) {
      setStatus('镜头列表或工程会话已变化，请重新确认移除。');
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
    if (shotApproval(liveSnapshot.project, shotId)) {
      setStatus('如需编辑该镜头，请先解除定稿。');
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
    if (view !== 'list' || !active || !panelVisible || playbackActive) {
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
    if (view !== 'list' || !active || !panelVisible || playbackActive) {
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
      void removeShot(shot.id, { focusNeighbor: true });
    }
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
      approval: project ? shotApproval(project, shot.id)?.status : undefined,
      onApproval: kind => {
        if (!snapshot || !active || !panelVisible || playbackActive) return false;
        const stale = validateShotSessionCommit(editorProjectStore, { projectInstanceId, shotId: shot.id });
        if (stale || snapshot.revision !== editorProjectStore.getSnapshot()?.revision) {
          setStatus(stale ?? '工程已变化，请重新确认镜头。');
          return false;
        }
        return Boolean(mutate(() => editorProjectStore.editProject(
          live => editShotApproval(live, shot.id, kind),
          kind === 'finalize' ? '定稿镜头' : '解除定稿',
        )));
      },
      onTakes: () => {
        if (!snapshot || projectInstanceId === null || !active || !panelVisible || playbackActive) return false;
        setTakeRequest({ shotId: shot.id, projectInstanceId, revision: snapshot.revision });
        setStatus('');
        return true;
      },
      onSaveTemplate: () => openTemplateRequest('save', shot.id),
      onRemove: () => { void removeShot(shot.id, { focusNeighbor: true }); },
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
      {view === 'auto-scene' ? null : (
        <div className="shot-workspace">
          {snapshot && <EpisodePlanPanel snapshot={snapshot} />}
          {snapshot && <EditorialSequencePanel snapshot={snapshot} disabled={playbackActive} reviewRequest={active ? occurrenceReview : undefined} />}
          {snapshot && effectiveSelectedId && <StoryboardPanel key={`${projectInstanceId}:${effectiveSelectedId}`}
            snapshot={snapshot} shot={snapshot.project.shots.find(row => row.id === effectiveSelectedId)!} disabled={playbackActive} />}
          <ShotList
            disabled={!snapshot}
            inlineCreateSlot={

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
                shotStore.setDuration(shotId, durationMs, { nonDestructive: true }),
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
            dragDisabled={!snapshot || playbackActive}
            dragPreview={dragPreview}
            onDragEndShot={clearDragSession}
            onDragLeaveList={handleDragLeaveList}
            onDragOverShot={handleDragOverShot}
            onDragStartShot={handleDragStartShot}
            onDropShotEdge={handleDropShotEdge}
            onInlineEditDraftChange={(shotId, patch) => {
              setObjectEdit((current) =>
                current && current.shotId === shotId
                  ? { ...current, ...patch }
                  : current,
              );
            }}
            onRowKeyDown={handleRowKeyDown}
            onSelect={(shotId) => shotStore.select(shotId)}
            onStartInlineEdit={openObjectEditor}
            objectCommandsFor={objectCommandsFor}
            project={project}
            projectRoot={snapshot?.projectRoot}
            selectedShotId={effectiveSelectedId}
            showHeading={!hideHeading}
            shots={project?.shots ?? []}
            thumbnailsActive={active && panelVisible && view === 'list'}
          />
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
      {takeRequest && takeShot && project && takeRequest.projectInstanceId === projectInstanceId && (
        <ShotTakesDialog
          key={takeRequest.shotId}
          project={project}
          projectRoot={snapshot?.projectRoot}
          shot={takeShot}
          onClose={() => setTakeRequest(null)}
          onConvert={candidate => {
            if (!active || !panelVisible || playbackActive) return '请先停止播放并回到镜头列表。';
            const stale = validateShotSessionCommit(editorProjectStore, takeRequest);
            if (stale) return stale;
            const live = editorProjectStore.getSnapshot();
            if (!live || live.project !== project || live.revision !== takeRequest.revision) return '工程已变化，请重新对照。';
            editorProjectStore.updateProject(candidate, '批选阶梯对白');
            return null;
          }}
          onCommit={action => {
            if (!active || !panelVisible || playbackActive) return '请先停止播放并回到镜头列表。';
            const stale = validateShotSessionCommit(editorProjectStore, takeRequest);
            if (stale) return stale;
            if (editorProjectStore.getSnapshot()?.revision !== takeRequest.revision) {
              return '工程已变化，请重新打开镜头方案。';
            }
            try {
              editorProjectStore.editProject(live => editShotTake(live, takeShot.id, action), '编辑镜头方案');
              const next = editorProjectStore.getSnapshot();
              if (next) setTakeRequest({ ...takeRequest, revision: next.revision });
              return null;
            } catch (error) {
              return error instanceof Error ? error.message : '编辑镜头方案失败。';
            }
          }}
        />
      )}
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
          onlyTemplates
          onClose={() => setTemplateImportSession(null)}
          onImported={(result) => {
            const createdShotId = result.createdShotIds[0];
            if (createdShotId) shotStore.select(createdShotId);
          }}
          session={templateImportSession}
          snapshot={snapshot}
        />
      ) : null}
      {confirmDialog}
    </section>
  );
}
