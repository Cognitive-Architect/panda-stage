import { captureShotInputs } from '../../domain/services/ShotFinalService';
import { openForEditor, openRecentForEditor } from '../window-contracts';
import { resolveEditorialStory, type StoryLocation } from '../../domain/selectors/editorialStoryLocator';
import { areJsonValuesEqual } from '../../shared/json-value-equality';
import { parseFlaVideoFrameAssetKey } from '../../shared/fla-video-clock';
import { projectActorDelivery } from '../../shared/actor-delivery';
import { resolveSavedSeriesScene, type SavedSeriesScene } from '../../shared/series-saved-scene';
import { matchesLiveEditorialPreview, type LiveEditorialPreviewSource } from '../../shared/rehearsal-editorial-observation';
import { createPreviewSceneCutEditor } from './previewSceneCutEditor';
import type { NativeCloseSyncRequest } from '../../shared/native-close-sync';
import { selectDeliveryImpactOccurrence, type ImpactReworkEntry } from './ImpactReworkControls';
import type { RetainedRehearsalPreview } from '../../shared/desktop-automation-rehearsal-api';
import type { ActorStanceDraft, SequenceRun } from './RehearsalWorkbench';
import { createDirectorReceiptChecks } from './directorReceiptChecks';
import { autoFollowLibrary, watchAutoFollowLibrary } from '../features/assets/autoFollowLibrary';
import { SingleSeriesEpisodeFields, defaultSingleEpisodeDraft, type SingleEpisodeDraft } from './SingleSeriesEpisodeFields';
import type { SeriesTemplateOptions } from '../../domain/models/seriesTemplate';
import { planSeriesTemplate } from '../../domain/services/SeriesTemplateService';
import { NativeGraphicDrawingControls } from './NativeGraphicDrawingControls';
import { AdjustmentLayerControls } from './AdjustmentLayerControls';
import { ParticleEmitterControls } from './ParticleEmitterControls';
import type { CompositionExportSelection } from '../../shared/composition-export';
import { CompositionWorkspaceControls } from './CompositionWorkspaceControls';
import { exportFormatPreference } from './exportWorkbenchPreferences';
import type { DynamicToolGuide } from '../features/canvas/DynamicToolStageGuide';
import type { CreativeToolSession } from '../features/tools/CreativeToolsWorkspace';
import type { CreativeToolId } from '../features/tools/creativeToolCatalog';
import type { StaticArrayStageDraft } from '../features/canvas/StaticArrayStageOverlay';
import { actionExpressions, ActionWorkbenchContext, currentActionScope, type ActionWorkbench, type RequestStagePick } from '../features/actions/actionWorkbench';
import type { BuiltinActionDraft } from '../features/actions/BuiltinActionWorkspace';
import { actionPresetStore } from '../features/actions/actionPresetStore';
import { getActionPreset, type ActionPresetId, type Shot } from '../../domain';
import { CanvasPropertyPreviewProvider } from '../features/properties/CanvasPropertyPreview';
import { LayerEffectPreviewContext, LayerEffectPreviewDispatch, type LayerEffectPreview } from '../stage/LayerEffectPreview';
import type { CurveMotionStageDraft } from '../features/canvas/CurveMotionStageOverlay';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  AutosaveShotUpdateRequest,
  AutosaveUpdateResponse,
  RecoveryAcknowledgeResponse,
  RecoveryCandidate,
  RecoveryProtectedCopyRequest,
  RecoveryEditingContext,
  RecoveryDetectResponse,
  RecoveryDiscardResponse,
  RecoveryError,
  RecoveryIgnoreResponse,
  RecoveryRestoreResponse,
} from '../../shared/recovery-api';
import type { DialogueSilence } from '../../shared/dialogue-silence';
import type { ExportPreparationResponse, PngSequenceOptions } from '../../shared/export-preparation-types';
import type { ExportScope } from '../../shared/export-preparation-types';
import type { ExportOutputConfiguration } from '../../shared/export-output-profile';
import { DEFAULT_EXPORT_PREFERENCES, type ExportPreferences } from '../../domain/models/exportPreferences';
import type { ExportJobUpdate } from '../../shared/export-types';
import {
  FlaPartPreviewResponseSchema,
  type FlaPartPreviewRequest,
  type FlaPartPreviewResponse,
} from '../../shared/fla-part-preview-api';
import type { Project } from '../../domain';
import { projectDurationMs } from '../../domain/selectors/projectDuration';
import {
  ProjectSessionController,
  ProjectSessionSwitchError,
  TrialSwitchRequired,
  type AutomationProjectSwitchGuard,
  type RecentRead,
  type ProjectSessionApi,
  type ProjectSessionSnapshot,
} from '../features/recovery/ProjectSessionController';
import type { RecentProjectOpenResult } from '../features/welcome/RecentProjectsPanel';
import {
  buildAutosaveShotUpdate,
  type AutosaveAcknowledgedBaseline,
} from '../features/recovery/buildAutosaveShotUpdate';
import {
  formatRecoveryError,
  type FormattedRecoveryError,
} from '../features/recovery/recoveryErrorMessages';
import {
  saveCurrentProject,
  formatProjectSaveFeedback,
  type EditorProjectSaveResult,
  type ProjectSaveApi,
} from '../features/recovery/saveCurrentProject';
import {
  EditorProjectStore,
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import { selectionStore } from '../stores/selectionStore';
import { characterAssemblySessionStore } from '../stores/characterAssemblySessionStore';
import { characterStore } from '../stores/characterStore';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { AnimationCurveDraftDispatch, AnimationCurveDraftOwnership, useExclusiveAnimationCurveDrafts } from '../features/timeline/AnimationCurveDraft';
import { CharacterArmToolProvider } from '../features/canvas/CharacterArmTool';
import {
  createAdaptiveCharacterFromFlaGraphic,
  type CreateAdaptiveCharacterFromGraphic,
} from '../features/fla-import/createAdaptiveCharacterFromGraphic';
import {
  createCharacterFromPreparedParts,
  queryFlaCharacterCreateStatus,
} from '../features/fla-import/createCharacterFromPreparedParts';
import {
  FlaCharacterCreateRecoveryPanel,
  FlaCharacterCreateRecoveryUnavailable,
} from '../features/fla-import/FlaCharacterCreateRecoveryPanel';
import {
  clearPendingFlaCharacterCreateCredential,
  decideCommittedSettlementForOpenProject,
  decideFlaCharacterNativeClose,
  resolveFlaCharacterNativeCloseArm,
  type FlaCharacterNativeCloseProbeAuthorization,
  isFlaCharacterOperationLocked,
  queryPendingFlaCharacterCreateStatus,
  readPendingFlaCharacterCreateRecord,
  verifyCommittedFlaCharacterArtifacts,
  type PendingFlaCharacterCreateCredential,
  type PendingFlaCharacterCreateRecord,
} from '../features/fla-import/fla-character-create-recovery';
import type { FlaCharacterCreateOutcome } from '../../shared/fla-character-create-api';
import type {
  CreateFlaCharacter,
  FlaCharacterCreateOperationState,
  QueryFlaCharacterCreateStatus,
} from '../features/fla-import/FlaCharacterImportFlow';
import { placeLibrarySymbol } from '../features/assets/placeLibrarySymbol';
import { commitFlaGraphicInstanceWithLease, type ImportFlaGraphicInstance } from '../features/fla-import/fla-graphic-instance-import';
import type { AdaptivePartsAssemblyActionsRef } from '../features/characters/CharacterManager';
import { PendingDialoguePlacementProvider } from '../features/timeline/PendingDialoguePlacement';
import { GraphicFrameTargetProvider } from '../features/properties/GraphicFrameAtTimeControl';
import { CloseConfirmDialog } from './CloseConfirmDialog';
import type { EditorDelivery } from '../../shared/export-delivery';
import type { DeliveryDraftLocator } from './ExportQueueDialog';
import {
  ExportTaskSurface,
  type ExportTaskState,
} from './ExportTaskSurface';
import {
  applyExportJobUpdate,
  queueProblem,
  safeExportFailureMessage,
  shouldRestoreExportTask,
} from './exportTaskState';
import { CanvasWorkspace } from './CanvasWorkspace';
import { WorkbenchCommandBar, type ProjectSaveState } from './WorkbenchCommandBar';
import type { ApprovedArtworkShotPreview } from '../features/assets/approvedArtworkShotPreview';
import type { ResourceCommands } from './ResourceActivityDock';
import { canvasViewportStore } from '../stores/canvasViewportStore';
import { ResourceActivityDock } from './ResourceActivityDock';
import { GenesisActorCreationController, type CreateGenesisActor } from '../features/characters/createGenesisActor';
import { GenesisActorCreationFeedback } from '../features/characters/GenesisActorCreationFeedback';
import { useDialogueSilence } from './useDialogueSilence';
import { useDesktopAutomation } from './useDesktopAutomation';
import { dialoguePerformanceLinkStore } from '../stores/dialoguePerformanceLinkStore';
import { GenesisScriptContext, type EditorialPreviewGeometry, type GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import type { ProductPreviewMediaSource } from './ProductPreviewOverlay';
import { createRetainedProductPreviewAudioSource } from './productPreviewAudio';
import type { ProjectHandoffRecovery } from './ProjectHandoffDialog';
import { RecoveryCandidateBanner } from './RecoveryCandidateBanner';
import { Button, useConfirmDialog } from '../ui';
import { bindBrowserWorkbenchReturnAddresses, captureRecoveryEditingContext, latestBrowserRecoveryReturnAddress, restoreRecoveryEditingContext } from './workbenchTaskContext';
import { RightInspector, focusLayerParentBinding } from './RightInspector';
import { RightWorkspace, type RightWorkspaceHandle } from './RightWorkspace';
import type { WorkbenchPanel } from './editorWorkbenchLayout';
import { EditorWorkbench, type WorkbenchControls } from './EditorWorkbench';
import { ShotLayerListPanel } from '../features/properties/ShotLayerListPanel';
import { useEditorPlayback } from './useEditorPlayback';
import { ExportForegroundPlaybackProvider } from './exportForegroundPlayback';
import { TimelineDock } from '../features/timeline/TimelineDock';
import { DockedAnimationCurve } from '../features/timeline/DockedAnimationCurve';
import { CharacterFloatHost, type FloatingCharacterMode } from '../features/characters/characterFloatHost';
import {
  CLOSE_PROJECT_DIRTY_PROMPT,
  CLOSE_PROJECT_STALE_SAVE_MESSAGE,
  closeProjectErrorMessage,
  closeProjectRequestAction,
  closeProjectSaveFailureMessage,
  closeProjectStatusMessage,
  type CloseProjectChoice,
} from './closeProjectFlow';
import {
  projectCreateErrorMessage,
  validateNewProjectInput,
} from './projectCreateFlow';
import {
  PROJECT_TEMPLATE_EXTENSION,
  type ProjectDocument,
  type ProjectTemplateSummary,
} from '../../shared/project-api';
import { projectOpenErrorMessage } from './projectOpenFlow';
import { lazySurface } from '../ui/lazySurface';
import { CharacterAssemblyWorkbench, ProductPreviewOverlay } from './lazyWorkspaces';

const ProjectCenterScreen = lazySurface(() => import('./ProjectCenterScreen').then(module => module.ProjectCenterScreen));
const NewProjectDialog = lazySurface(() => import('./NewProjectDialog').then(module => module.NewProjectDialog), p => p.onCancel);
const ProjectHandoffDialog = lazySurface(() => import('./ProjectHandoffDialog').then(module => module.ProjectHandoffDialog), p => p.onClose);
const ExportOptionsDialog = lazySurface(() => import('./ExportOptionsDialog').then(module => module.ExportOptionsDialog), p => p.onCancel);
const ExportQueueDialog = lazySurface(() => import('./ExportQueueDialog').then(module => module.ExportQueueDialog), p => p.onClose);
const PerformanceNotesDialog = lazySurface(() => import('./PerformanceNotesDialog').then(module => module.PerformanceNotesDialog), p => p.onClose);
const RehearsalWorkbench = lazySurface(() => import('./RehearsalWorkbench').then(module => module.RehearsalWorkbench), p => p.visible ? p.onClose : undefined);
const SeriesTemplateSlots = lazySurface(() => import('./SeriesTemplateSlots').then(module => module.SeriesTemplateSlots));
const SeriesBatchPanel = lazySurface(() => import('./SeriesBatchPanel').then(module => module.SeriesBatchPanel));
const CreativeToolsWorkspace = lazySurface(() => import('../features/tools/CreativeToolsWorkspace').then(module => module.CreativeToolsWorkspace), p => p.onClose, 'inline');
const BuiltinActionWorkspace = lazySurface(() => import('../features/actions/BuiltinActionWorkspace').then(module => module.BuiltinActionWorkspace), p => p.onClose, 'inline');

export type EditorShellState = 'no-project' | 'editor';
export type EditorShellSessionRegion =
  | 'start-screen'
  | 'editor-layout';
export type EditorShellPage = 'project-center' | 'editor';

export function getEditorShellState(
  snapshot: EditorProjectSnapshot | null,
): EditorShellState {
  return snapshot === null ? 'no-project' : 'editor';
}

export function getEditorShellSessionRegion(
  state: EditorShellState,
): EditorShellSessionRegion {
  return state === 'no-project' ? 'start-screen' : 'editor-layout';
}

export function getEditorShellPage(
  requestedPage: EditorShellPage,
  snapshot: EditorProjectSnapshot | null,
): EditorShellPage {
  return requestedPage === 'editor' && snapshot
    ? 'editor'
    : 'project-center';
}

export function getEditorWindowTitle(
  snapshot: Pick<EditorProjectSnapshot, 'project'> | null,
): string {
  return snapshot ? `Panda Stage（${snapshot.project.name}）` : 'Panda Stage';
}

export function getEditorShellRecoveryCandidate(
  state: EditorShellState,
  sessionSnapshot: ProjectSessionSnapshot,
): RecoveryCandidate | null {
  return state === 'editor'
    ? sessionSnapshot.recoveryCandidate
    : null;
}

interface AutosaveShellApi {
  update(
    request: EditorProjectSnapshot & {
      openInstanceId?: number;
      adoptedRecoveryFilePath?: string;
      adoptedRecoveryToken?: string;
    },
  ): Promise<AutosaveUpdateResponse>;
  updateShots?(request: AutosaveShotUpdateRequest): Promise<AutosaveUpdateResponse>;
  onError(callback: (error: RecoveryError) => void): () => void;
}

interface RecoveryShellApi {
  restore(
    request: {
      projectRoot: string;
      recoveryFilePath: string;
    },
  ): Promise<RecoveryRestoreResponse>;
  ignore(
    request: {
      projectRoot: string;
      recoveryFilePath: string;
    },
  ): Promise<RecoveryIgnoreResponse>;
  discard?(
    request: {
      projectRoot: string;
      recoveryFilePath: string;
    },
  ): Promise<RecoveryDiscardResponse>;
}

export interface RecoveryConfirmationTarget {
  projectRoot: string;
  projectId: string;
  openInstanceId: number | null;
  recoveryFilePath: string;
  savedAtMs: number;
  revision?: number;
}

export function createRecoveryConfirmationTarget(
  candidate: RecoveryCandidate,
  snapshot: EditorProjectSnapshot,
  openInstanceId: number | null,
  includeRevision = false,
): RecoveryConfirmationTarget {
  return {
    projectRoot: candidate.projectRoot,
    projectId: candidate.projectId,
    openInstanceId,
    recoveryFilePath: candidate.recoveryFilePath,
    savedAtMs: candidate.savedAtMs,
    ...(includeRevision ? { revision: snapshot.revision } : {}),
  };
}

export function isRecoveryConfirmationValid(
  target: RecoveryConfirmationTarget | null,
  current: {
    candidate: RecoveryCandidate | null;
    snapshot: EditorProjectSnapshot | null;
    openInstanceId: number | null;
  },
): boolean {
  if (!target || !current.candidate || !current.snapshot) return false;
  if (
    target.projectRoot !== current.candidate.projectRoot ||
    target.projectRoot !== current.snapshot.projectRoot ||
    target.projectId !== current.candidate.projectId ||
    target.projectId !== current.snapshot.project.id ||
    target.openInstanceId !== current.openInstanceId ||
    target.recoveryFilePath !== current.candidate.recoveryFilePath ||
    target.savedAtMs !== current.candidate.savedAtMs
  ) {
    return false;
  }
  if (
    target.revision !== undefined &&
    target.revision !== current.snapshot.revision
  ) {
    return false;
  }
  return true;
}

export type EditorShellRestoreResult =
  | RecoveryRestoreResponse
  | {
      ok: false;
      conflict: 'dirty';
      target: RecoveryConfirmationTarget;
      error: RecoveryError;
    };

interface SessionController {
  reconnect?(input: import('../../shared/recovery-api').ReconnectedSession): ProjectSessionSnapshot;
  getSnapshot(): ProjectSessionSnapshot;
  switchProject(projectRoot: string, automation?: AutomationProjectSwitchGuard): Promise<ProjectSessionSnapshot>;
  switchRecentProject(
    projectRoot: string,
    expectedProjectId: string,
    automation?: AutomationProjectSwitchGuard,
    read?: RecentRead,
  ): Promise<ProjectSessionSnapshot>;
  closeProject(check?: () => void): Promise<ProjectSessionSnapshot>;
  redetectRecovery?(): Promise<RecoveryDetectResponse>;
  clearRecoveryCandidate(ignored?: boolean): ProjectSessionSnapshot;
  dispose(): Promise<void>;
}

export interface EditorShellSessionDependencies {
  store: EditorProjectStore;
  sessionApi: ProjectSessionApi;
  autosaveApi: AutosaveShellApi;
  recoveryApi: RecoveryShellApi;
  projectSaveApi: ProjectSaveApi;
  captureEditingContext?: typeof captureRecoveryEditingContext;
  restoreEditingContext?: typeof restoreRecoveryEditingContext;
  resolveRecoveryContext?: (candidate: RecoveryCandidate) => RecoveryEditingContext | undefined;
  createController?: (
    api: ProjectSessionApi,
    store: EditorProjectStore,
  ) => SessionController;
}

export class EditorShellSession {
  private readonly controller: SessionController;
  private readonly store: EditorProjectStore;
  private readonly autosaveApi: AutosaveShellApi;
  private readonly recoveryApi: RecoveryShellApi;
  private readonly projectSaveApi: ProjectSaveApi;
  private readonly captureEditingContext?: EditorShellSessionDependencies['captureEditingContext'];
  private readonly restoreEditingContext?: EditorShellSessionDependencies['restoreEditingContext'];
  private readonly resolveRecoveryContext?: EditorShellSessionDependencies['resolveRecoveryContext'];
  private autosaveErrorUnsubscribe: (() => void) | null = null;
  private lastAutosaveSnapshot: EditorProjectSnapshot | null = null;
  private lastAutosaveBaseline: AutosaveAcknowledgedBaseline | null = null;
  private lastQueuedAutosaveSnapshot: EditorProjectSnapshot | null = null;
  private pendingAdoptedRecovery: {
    snapshot: EditorProjectSnapshot;
    filePath: string;
    token?: string;
  } | null = null;
  private autosaveUpdateQueue: Promise<void> = Promise.resolve();
  private autosaveUpdateFailure: Error | null = null;
  private controllerTransitionDepth = 0;
  private lifecycleGeneration = 0;
  private controllerDisposePromise: Promise<void> | null = null;

  constructor({
    store,
    sessionApi,
    autosaveApi,
    recoveryApi,
    projectSaveApi,
    captureEditingContext, restoreEditingContext, resolveRecoveryContext,
    createController = (api, projectStore) =>
      new ProjectSessionController(api, projectStore),
  }: EditorShellSessionDependencies) {
    this.store = store;
    this.autosaveApi = autosaveApi;
    this.recoveryApi = recoveryApi;
    this.projectSaveApi = projectSaveApi;
    this.captureEditingContext = captureEditingContext;
    this.restoreEditingContext = restoreEditingContext;
    this.resolveRecoveryContext = resolveRecoveryContext;
    this.controller = createController(sessionApi, store);
  }

  getSnapshot(): ProjectSessionSnapshot {
    return this.controller.getSnapshot();
  }

  reconnect(input: import('../../shared/recovery-api').ReconnectedSession) {
    if (!this.controller.reconnect) throw Error('当前窗口无法接回会话。');
    const result = this.controller.reconnect(input);
    this.lastAutosaveSnapshot = this.store.getSnapshot()!;
    this.lastAutosaveBaseline = { snapshot: this.lastAutosaveSnapshot,
      token: input.updateToken, instanceId: input.openInstanceId };
    return result;
  }

  activateAutosaveErrors(
    onError: (error: RecoveryError) => void,
  ): void {
    if (this.autosaveErrorUnsubscribe) return;
    if (this.controllerDisposePromise) {
      throw new Error('Cannot activate a disposed editor shell session.');
    }
    this.lifecycleGeneration += 1;
    this.autosaveErrorUnsubscribe = this.autosaveApi.onError(error => {
      if (this.store.getSnapshot()?.projectRoot === error.projectRoot) onError(error);
    });
  }

  deactivateAutosaveErrors(): void {
    this.autosaveErrorUnsubscribe?.();
    this.autosaveErrorUnsubscribe = null;
  }

  async scheduleControllerDisposal(): Promise<void> {
    const cleanupGeneration = this.lifecycleGeneration;
    // StrictMode immediately runs the replacement setup before this resumes.
    await Promise.resolve();
    if (
      cleanupGeneration !== this.lifecycleGeneration ||
      this.autosaveErrorUnsubscribe
    ) {
      return;
    }
    await this.flushAutosave();
    this.controllerDisposePromise ??= this.controller.dispose();
    await this.controllerDisposePromise;
  }

  async syncAutosave(
    snapshot: EditorProjectSnapshot | null,
  ): Promise<RecoveryAcknowledgeResponse | null> {
    if (snapshot && snapshot === this.store.getEditingSnapshot()) snapshot = this.store.getSnapshot();
    if (
      !snapshot ||
      this.controllerTransitionDepth > 0 ||
      snapshot.projectRoot !== this.getSnapshot().trackedProjectRoot
    ) {
      return null;
    }
    const adoptedRecovery =
      this.pendingAdoptedRecovery?.snapshot === snapshot
        ? this.pendingAdoptedRecovery
        : null;
    if (snapshot === this.lastQueuedAutosaveSnapshot) {
      await this.autosaveUpdateQueue;
      return null;
    }
    if (snapshot === this.lastAutosaveSnapshot && adoptedRecovery === null) return null;
    this.lastQueuedAutosaveSnapshot = snapshot;
    const openInstanceId = this.store.getProjectInstanceId();
    const trial = snapshot.dirty && !!this.getSnapshot().upgradeSourceVersion;
    const editingContext: RecoveryEditingContext | undefined = this.captureEditingContext?.(snapshot.project) ??
      (trial ? { shotId: null, scopeKey: '', timeMs: 0, selectedLayerIds: [], primaryLayerId: null } : undefined);
    const request = {
      ...snapshot,
      ...(editingContext ? { editingContext } : {}),
      ...(openInstanceId === null ? {} : { openInstanceId }),
      ...(adoptedRecovery
        ? {
            adoptedRecoveryFilePath: adoptedRecovery.filePath,
            ...(adoptedRecovery.token
              ? { adoptedRecoveryToken: adoptedRecovery.token }
              : {}),
          }
        : {}),
    };
    const update = this.autosaveUpdateQueue.then(async () => {
      // History settles immediately after an edit emits its first store notification.
      if (editingContext && trial &&
          this.store.getSnapshot() === snapshot) {
        editingContext.trialHistory = this.store.history.trialHistory(snapshot.project, this.store.getSavedProjectSnapshot()?.project);
      }
      // Resolve the baseline after queued acknowledgements, not when the
      // edit is enqueued. Recovery adoption keeps its verified full request.
      if (!adoptedRecovery && openInstanceId !== null && this.lastAutosaveBaseline &&
          this.autosaveApi.updateShots) {
        const patch = buildAutosaveShotUpdate(this.lastAutosaveBaseline, snapshot, openInstanceId);
        if (patch) {
          try {
            const historyStep = this.store.history.describeTransition(this.lastAutosaveBaseline.snapshot.project, snapshot.project);
            const response = await this.autosaveApi.updateShots({ ...patch, ...(historyStep && { historyStep }),
              ...(editingContext ? { editingContext } : {}) });
            if (response.ok) return response;
          } catch {
            // An absent method or a lost acknowledgement is safe to
            // reconcile with the same value/revision via the existing path.
          }
        }
      }
      return this.autosaveApi.update(request);
    });
    this.autosaveUpdateQueue = update.then(
      (response) => {
        if (this.lastQueuedAutosaveSnapshot === snapshot) {
          this.lastQueuedAutosaveSnapshot = null;
        }
        if (response.ok) {
          this.lastAutosaveSnapshot = snapshot;
          this.lastAutosaveBaseline = openInstanceId !== null && response.updateToken
            ? { snapshot, instanceId: openInstanceId, token: response.updateToken } : null;
          if (
            adoptedRecovery &&
            this.pendingAdoptedRecovery === adoptedRecovery
          ) {
            this.pendingAdoptedRecovery = null;
          }
        }
        this.autosaveUpdateFailure = response.ok
          ? null
          : new Error(response.error.message);
      },
      (error: unknown) => {
        if (this.lastQueuedAutosaveSnapshot === snapshot) {
          this.lastQueuedAutosaveSnapshot = null;
        }
        this.autosaveUpdateFailure =
          error instanceof Error ? error : new Error(String(error));
      },
    );
    return update;
  }

  acknowledgeNativeSave(saved: NonNullable<NativeCloseSyncRequest['saved']>): void {
    const current = this.store.getSnapshot();
    if (saved.openInstanceId !== this.store.getProjectInstanceId() ||
        current?.projectRoot !== saved.projectRoot || current.project.id !== saved.project.id) return;
    this.store.markSaved(saved.project, saved.revision);
  }

  async prepareForNativeClose(
    getSnapshot: () => EditorProjectSnapshot | null,
    options: {
      shouldSkipAutosave?: (snapshot: EditorProjectSnapshot) => boolean;
      assertSnapshotCanClose?: (snapshot: EditorProjectSnapshot | null) => void;
    } = {},
  ): Promise<void> {
    this.store.assertProjectOperationIdle();
    while (true) {
      const snapshot = getSnapshot();
      this.assertNativeCloseSyncable(snapshot);
      options.assertSnapshotCanClose?.(snapshot);
      const skipAutosave = Boolean(
        snapshot &&
          !snapshot.dirty &&
          options.shouldSkipAutosave?.(snapshot),
      );
      if (!skipAutosave) {
        const response = await this.syncAutosave(snapshot);
        if (response && !response.ok) {
          throw new Error(response.error.message);
        }
      }
      await this.flushAutosave();
      this.store.assertProjectOperationIdle();
      this.assertNativeCloseSyncable(snapshot);
      if (getSnapshot() === snapshot) return;
    }
  }

  async switchProject(projectRoot: string, automation?: AutomationProjectSwitchGuard): Promise<ProjectSessionSnapshot> {
    this.store.assertProjectOperationIdle();
    await this.flushAutosave();
    this.store.assertProjectOperationIdle();
    const snapshot = await this.runControllerTransition(() =>
      automation ? this.controller.switchProject(projectRoot, automation) : this.controller.switchProject(projectRoot),
    );
    this.pendingAdoptedRecovery = null;
    this.lastQueuedAutosaveSnapshot = null;
    this.lastAutosaveSnapshot = null;
    this.lastAutosaveBaseline = null;
    await this.registerCurrentOpenInstance();
    return snapshot;
  }

  async switchRecentProject(
    projectRoot: string,
    expectedProjectId: string,
    automation?: AutomationProjectSwitchGuard,
    read?: RecentRead,
  ): Promise<ProjectSessionSnapshot> {
    this.store.assertProjectOperationIdle();
    await this.flushAutosave();
    this.store.assertProjectOperationIdle();
    const snapshot = await this.runControllerTransition(() =>
      read ? this.controller.switchRecentProject(projectRoot, expectedProjectId, automation, read)
        : automation ? this.controller.switchRecentProject(projectRoot, expectedProjectId, automation)
        : this.controller.switchRecentProject(projectRoot, expectedProjectId),
    );
    const opened = this.store.getSnapshot();
    const openedInstanceId = this.store.getProjectInstanceId();
    if (automation?.verifyOpened && (!opened || opened.dirty || snapshot.trackedProjectRoot !== opened.projectRoot)) {
      throw new Error('工程在定位过程中已变化，请重新核对粗剪。');
    }
    this.pendingAdoptedRecovery = null;
    this.lastQueuedAutosaveSnapshot = null;
    this.lastAutosaveSnapshot = null;
    this.lastAutosaveBaseline = null;
    await this.registerCurrentOpenInstance();
    if (automation?.verifyOpened && (opened !== this.store.getSnapshot() ||
      openedInstanceId !== this.store.getProjectInstanceId())) {
      throw new Error('工程在定位过程中已变化，请重新核对粗剪。');
    }
    return snapshot;
  }

  /**
   * Closes the current project through the one owned session controller.
   * The window itself stays open; the native `×` guard is untouched.
   */
  async closeProject(check?: () => void): Promise<ProjectSessionSnapshot> {
    this.store.assertProjectOperationIdle();
    await this.flushAutosave();
    this.store.assertProjectOperationIdle();
    this.pendingAdoptedRecovery = null;
    this.lastQueuedAutosaveSnapshot = null;
    this.lastAutosaveSnapshot = null;
    this.lastAutosaveBaseline = null;
    return this.runControllerTransition(() =>
      check ? this.controller.closeProject(check) : this.controller.closeProject(),
    );
  }

  async restoreRecovery(options?: {
    allowDirtyOverwrite?: boolean;
    expectedTarget?: RecoveryConfirmationTarget;
  }): Promise<EditorShellRestoreResult> {
    this.store.assertProjectOperationIdle();
    const candidate = this.getSnapshot().recoveryCandidate;
    const startSnapshot = this.store.getSnapshot();
    const expectedInstanceId = this.store.getProjectInstanceId();
    if (
      options?.expectedTarget &&
      !isRecoveryConfirmationValid(options.expectedTarget, {
        candidate,
        snapshot: startSnapshot,
        openInstanceId: expectedInstanceId,
      })
    ) {
      return {
        ok: false,
        error: {
          code: 'RECOVERY_CONTEXT_CHANGED',
          projectRoot:
            candidate?.projectRoot ?? options.expectedTarget.projectRoot,
          message: `Recovery target changed before confirmation could run for ${options.expectedTarget.recoveryFilePath}.`,
        },
      };
    }
    if (!candidate) throw new Error('No recovery candidate is available.');
    if (!startSnapshot) throw new Error('No open project is available.');
    if (candidate.staleAgainstFormal) {
      return {
        ok: false,
        error: {
          code: 'RECOVERY_STALE',
          projectRoot: candidate.projectRoot,
          message: `Recovery snapshot is older than the saved formal project: ${candidate.recoveryFilePath}`,
        },
      };
    }
    if (startSnapshot.dirty && !options?.allowDirtyOverwrite) {
      return {
        ok: false,
        conflict: 'dirty',
        target: createRecoveryConfirmationTarget(
          candidate,
          startSnapshot,
          expectedInstanceId,
          true,
        ),
        error: {
          code: 'RECOVERY_CONTEXT_CHANGED',
          projectRoot: candidate.projectRoot,
          message: '当前工程有未保存的编辑，请先确认是否替换当前修改。',
        },
      };
    }
    const expectedRevision = startSnapshot.revision;
    const expectedCandidatePath = candidate.recoveryFilePath;
    const expectedSavedAtMs = candidate.savedAtMs;
    const response = await this.recoveryApi.restore({
      projectRoot: candidate.projectRoot,
      recoveryFilePath: candidate.recoveryFilePath,
    });
    if (!response.ok) return response;

    const currentSnapshot = this.store.getSnapshot();
    let operationIdle = true;
    try {
      this.store.assertProjectOperationIdle();
    } catch {
      operationIdle = false;
    }
    const currentCandidate = this.getSnapshot().recoveryCandidate;
    if (
      !operationIdle ||
      this.store.getProjectInstanceId() !== expectedInstanceId ||
      this.getSnapshot().trackedProjectRoot !== candidate.projectRoot ||
      currentCandidate?.recoveryFilePath !== expectedCandidatePath ||
      currentCandidate?.savedAtMs !== expectedSavedAtMs ||
      !currentSnapshot ||
      currentSnapshot.revision !== expectedRevision
    ) {
      return {
        ok: false,
        error: {
          code: 'RECOVERY_CONTEXT_CHANGED',
          projectRoot: candidate.projectRoot,
          message: `Recovery context changed while restoring ${expectedCandidatePath}.`,
          details: `expectedRevision=${expectedRevision}, currentRevision=${currentSnapshot?.revision ?? 'none'}`,
        },
      };
    }

    const editingContext = this.resolveRecoveryContext?.(response.candidate) ?? response.candidate.editingContext;
    const history = this.getSnapshot().upgradeSourceVersion && response.candidate.editingContext?.trialHistory;
    if (history) this.store.restore(response.candidate.project, history);
    else this.store.restore(response.candidate.project);
    if (editingContext) this.restoreEditingContext?.(response.candidate.project, editingContext);
    const restoredSnapshot = this.store.getSnapshot();
    if (restoredSnapshot) {
      this.pendingAdoptedRecovery = {
        snapshot: restoredSnapshot,
        filePath: response.candidate.recoveryFilePath,
        ...(response.adoptionToken ? { token: response.adoptionToken } : {}),
      };
    }
    this.controller.clearRecoveryCandidate();
    if (restoredSnapshot) {
      await this.syncAutosave(restoredSnapshot).catch(() => undefined);
    }
    return response;
  }

  async ignoreRecovery(): Promise<RecoveryIgnoreResponse> {
    const candidate = this.getSnapshot().recoveryCandidate;
    if (!candidate) throw new Error('No recovery candidate is available.');
    const expectedInstanceId = this.store.getProjectInstanceId();
    const expectedCandidatePath = candidate.recoveryFilePath;
    const expectedSavedAtMs = candidate.savedAtMs;
    const response = await this.recoveryApi.ignore({
      projectRoot: candidate.projectRoot,
      recoveryFilePath: candidate.recoveryFilePath,
    });
    const currentCandidate = this.getSnapshot().recoveryCandidate;
    if (
      response.ok &&
      this.store.getProjectInstanceId() === expectedInstanceId &&
      this.getSnapshot().trackedProjectRoot === candidate.projectRoot &&
      currentCandidate?.recoveryFilePath === expectedCandidatePath &&
      currentCandidate?.savedAtMs === expectedSavedAtMs
    ) {
      this.controller.clearRecoveryCandidate(true);
    }
    return response;
  }

  async discardRecovery(options?: {
    expectedTarget?: RecoveryConfirmationTarget;
  }): Promise<RecoveryDiscardResponse> {
    const candidate = this.getSnapshot().recoveryCandidate;
    const startSnapshot = this.store.getSnapshot();
    const expectedInstanceId = this.store.getProjectInstanceId();
    if (
      options?.expectedTarget &&
      !isRecoveryConfirmationValid(options.expectedTarget, {
        candidate,
        snapshot: startSnapshot,
        openInstanceId: expectedInstanceId,
      })
    ) {
      return {
        ok: false,
        error: {
          code: 'RECOVERY_CONTEXT_CHANGED',
          projectRoot:
            candidate?.projectRoot ?? options.expectedTarget.projectRoot,
          message: `Recovery discard target changed before confirmation could run for ${options.expectedTarget.recoveryFilePath}.`,
        },
      };
    }
    if (!candidate) throw new Error('No recovery candidate is available.');
    if (!this.recoveryApi.discard) {
      return {
        ok: false,
        error: {
          code: 'RECOVERY_CLEANUP_FAILED',
          projectRoot: candidate.projectRoot,
          message: 'Recovery discard API is unavailable.',
        },
      };
    }
    const expectedCandidatePath = candidate.recoveryFilePath;
    const expectedSavedAtMs = candidate.savedAtMs;
    const response = await this.recoveryApi.discard({
      projectRoot: candidate.projectRoot,
      recoveryFilePath: candidate.recoveryFilePath,
    });
    const currentCandidate = this.getSnapshot().recoveryCandidate;
    if (
      response.ok &&
      this.store.getProjectInstanceId() === expectedInstanceId &&
      this.getSnapshot().trackedProjectRoot === candidate.projectRoot &&
      currentCandidate?.recoveryFilePath === expectedCandidatePath &&
      currentCandidate?.savedAtMs === expectedSavedAtMs
    ) {
      this.controller.clearRecoveryCandidate(false);
    }
    return response;
  }

  async redetectRecovery(): Promise<RecoveryDetectResponse> {
    if (!this.controller.redetectRecovery) {
      return { ok: true, candidate: this.getSnapshot().recoveryCandidate };
    }
    return this.controller.redetectRecovery();
  }

  dismissRecoveryCandidate(): ProjectSessionSnapshot {
    return this.controller.clearRecoveryCandidate(false);
  }

  clearRecoveryCandidateAfterSave(): ProjectSessionSnapshot {
    return this.controller.clearRecoveryCandidate(false);
  }

  async protectBeforeReopen(snapshot: EditorProjectSnapshot, openInstanceId: number,
    saveCopy: typeof window.pandaStage.project.saveCopy): Promise<ProjectDocument> {
    const check = () => {
      this.store.assertProjectOperationIdle();
      this.store.assertSnapshotCurrent({ snapshot, projectInstanceId: openInstanceId,
        onStale: () => Error('当前修改已变化，未重开磁盘稿。') });
    };
    check();
    const ack = await this.syncAutosave(snapshot);
    if (ack && !ack.ok) throw Error(ack.error.message);
    check();
    const { projectRoot, project, revision } = snapshot;
    const separator = Math.max(projectRoot.lastIndexOf('/'), projectRoot.lastIndexOf('\\'));
    if (separator < 0) throw Error('请手动另存工程副本。');
    const result = await saveCopy({ projectRoot, project, revision, openInstanceId,
      parentDirectory: projectRoot.slice(0, separator + 1),
      protectMedia: true, projectName: '冲突保留稿-' + crypto.randomUUID() });
    if (!result.ok) throw Error(result.error.message);
    check();
    return result.value;
  }

  async verifyProtectedCopy(copy: ProjectDocument, read: typeof window.pandaStage.recentProjects.open): Promise<boolean> {
    const result = await read({ projectRoot: copy.projectRoot, expectedProjectId: copy.project.id, mode: 'verify-copy' });
    return result.ok && result.document.projectRoot === copy.projectRoot &&
      areJsonValuesEqual(result.document.project, copy.project);
  }

  async saveCurrentProject(): Promise<EditorProjectSaveResult> {
    this.store.assertProjectOperationIdle();
    this.store.flushPresentation();
    const sentSnapshot = this.store.getSnapshot();
    const openInstanceId = this.store.getProjectInstanceId();
    if (this.pendingAdoptedRecovery || (sentSnapshot?.dirty && this.projectSaveApi.saveTracked)) {
      // Wait only through this click's acknowledgement, not a later edit's.
      void this.syncAutosave(sentSnapshot).catch(() => undefined);
    }
    await this.autosaveUpdateQueue;
    if (this.autosaveUpdateFailure) {
      const error = this.autosaveUpdateFailure;
      this.autosaveUpdateFailure = null;
      throw error;
    }
    this.store.assertProjectOperationIdle();
    const baseline = this.lastAutosaveBaseline;
    if (this.store.getProjectInstanceId() !== openInstanceId ||
        (sentSnapshot !== this.store.getSnapshot() && baseline?.snapshot !== sentSnapshot)) {
      throw Error('工程已变化，本次保存未受理。');
    }
    const result = await saveCurrentProject(this.projectSaveApi, this.store, baseline, sentSnapshot);
    if (
      result.ok &&
      openInstanceId !== null &&
      sentSnapshot &&
      this.store.getProjectInstanceId() === openInstanceId
    ) {
      const current = this.store.getSnapshot();
      if (
        result.acknowledgement === 'current' &&
        result.nextUpdateToken &&
        current &&
        !current.dirty &&
        current.revision === result.savedRevision &&
        current.projectRoot === sentSnapshot.projectRoot &&
        current.project.id === sentSnapshot.project.id &&
        this.lastAutosaveSnapshot === sentSnapshot &&
        this.lastQueuedAutosaveSnapshot === null &&
        this.pendingAdoptedRecovery === null &&
        baseline?.snapshot === sentSnapshot &&
        baseline.instanceId === openInstanceId
      ) {
        this.lastAutosaveSnapshot = current;
        this.lastAutosaveBaseline = {
          snapshot: current,
          instanceId: openInstanceId,
          token: result.nextUpdateToken,
        };
      } else if (result.acknowledgement === 'stale') {
        const previousSynced = this.lastAutosaveSnapshot;
        if (
          current &&
          previousSynced &&
          previousSynced !== sentSnapshot &&
          current.project === previousSynced.project &&
          current.revision === previousSynced.revision &&
          current.dirty === previousSynced.dirty &&
          current.projectRoot === previousSynced.projectRoot
        ) {
          this.lastAutosaveSnapshot = current;
          if (
            this.lastAutosaveBaseline?.snapshot === previousSynced &&
            this.lastAutosaveBaseline.instanceId === openInstanceId
          ) {
            this.lastAutosaveBaseline = {
              ...this.lastAutosaveBaseline,
              snapshot: current,
            };
          }
        } else if (
          result.nextUpdateToken &&
          baseline &&
          this.lastAutosaveBaseline === baseline &&
          baseline.snapshot === sentSnapshot &&
          baseline.instanceId === openInstanceId
        ) {
          this.lastAutosaveBaseline = {
            snapshot: sentSnapshot,
            instanceId: openInstanceId,
            token: result.nextUpdateToken,
          };
        }
      }
    }
    return result;
  }

  assertNoControllerTransition(): void {
    if (this.controllerTransitionDepth > 0) {
      throw new Error('The Project is changing sessions and cannot start a confirmed operation.');
    }
  }

  private async flushAutosave(): Promise<void> {
    // A session transition can precede the React effect that queues autosave.
    if (this.store.flushPresentation()) await this.syncAutosave(this.store.getSnapshot());
    await this.autosaveUpdateQueue;
    const failure = this.autosaveUpdateFailure;
    this.autosaveUpdateFailure = null;
    if (failure) throw failure;
  }

  private async registerCurrentOpenInstance(): Promise<void> {
    const snapshot = this.store.getSnapshot();
    if (!snapshot) return;
    const { initialAck } = this.controller.getSnapshot();
    if (initialAck && !snapshot.dirty && snapshot.revision === 0 &&
        this.store.getProjectInstanceId() === initialAck.openInstanceId) {
      this.lastAutosaveSnapshot = snapshot;
      this.lastAutosaveBaseline = { snapshot, token: initialAck.updateToken, instanceId: initialAck.openInstanceId };
      return;
    }
    await this.syncAutosave(snapshot);
    await this.flushAutosave();
  }

  private assertNativeCloseSyncable(
    snapshot: EditorProjectSnapshot | null,
  ): void {
    const trackedProjectRoot = this.getSnapshot().trackedProjectRoot;
    if (
      this.controllerTransitionDepth > 0 ||
      (snapshot?.projectRoot ?? null) !== trackedProjectRoot
    ) {
      throw new Error(
        'Project state is transitioning and cannot be synchronized for native close.',
      );
    }
  }

  private async runControllerTransition<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    const before = this.store.getSnapshot();
    const instance = this.store.getProjectInstanceId();
    this.controllerTransitionDepth += 1;
    try {
      return await operation();
    } finally {
      this.controllerTransitionDepth -= 1;
      // A cancelled switch can skip the autosave effect while the temporary
      // project is unwinding. Catch up only the original, still-open editor.
      const current = this.store.getSnapshot();
      if (current?.dirty && current !== before && instance === this.store.getProjectInstanceId()) {
        await this.registerCurrentOpenInstance();
      }
    }
  }
}

function createBrowserSession(confirmDamaged: NonNullable<ProjectSessionApi['confirmDamaged']>): EditorShellSession {
  return new EditorShellSession({
    store: editorProjectStore,
    sessionApi: {
      confirmDamaged,
      open: openForEditor,
      openRecent: openRecentForEditor,
      trackOpened: (request) => window.pandaStage.autosave.track(request),
      track: (request) => window.pandaStage.autosave.track(request),
      stop: (projectRoot) => window.pandaStage.autosave.stop(projectRoot),
      detect: (projectRoot) =>
        window.pandaStage.recovery.detect(projectRoot),
      confirmSwitch: (request) =>
        window.pandaStage.project.confirmSwitch(request),
    },
    autosaveApi: window.pandaStage.autosave,
    recoveryApi: window.pandaStage.recovery,
    projectSaveApi: window.pandaStage.project,
    captureEditingContext: captureRecoveryEditingContext,
    restoreEditingContext: restoreRecoveryEditingContext,
    resolveRecoveryContext: candidate =>
      latestBrowserRecoveryReturnAddress(candidate.projectRoot, candidate.project, candidate.savedAtMs),
  });
}

interface ProductPreviewProjectIdentity {
  projectId: string;
  projectRoot: string;
}

function hasEditableCreativeTarget(shot: Shot | undefined, layerIds: readonly string[]): boolean {
  return shot?.layers.some((layer) =>
    layerIds.includes(layer.id) && layer.id !== shot.backgroundLayerId &&
    !layer.locked && layer.source.kind !== 'control') ?? false;
}

function committedSettlementMessage(
  reason: 'current-identity' | 'saved-missing' | 'saved-identity' | 'saved-artifacts' | 'current-artifacts',
): string {
  switch (reason) {
    case 'current-artifacts':
      return '保存已确认，但当前工程中的相关产物与本次创建记录不一致（可能尚未保存）。核对记录已保留；请保存或放弃当前修改后重新查询。';
    case 'saved-artifacts':
      return 'Main 已确认保存，但已保存的项目内容与本次创建记录不一致。核对记录已保留；请复制编号后联系维护者核查。';
    case 'saved-missing':
      return 'Main 已确认角色保存，但当前会话没有可核对的已保存基线。核对记录已保留；请重新打开项目核对。';
    case 'saved-identity':
      return '已保存的项目身份与本次角色创建记录不匹配。核对记录已保留；请重新打开项目核对。';
    case 'current-identity':
      return '当前工程与本次角色创建记录不匹配。核对记录已保留；请重新打开项目核对。';
  }
}

export function EditorShell(): React.JSX.Element {
  const [characterFloatTarget, setCharacterFloatTarget] = useState<HTMLElement | null>(null);
  const [characterFloatMode, setCharacterFloatMode] = useState<FloatingCharacterMode | null>(null);
  const workbench = useRef<WorkbenchControls>(null);
  const resourceCommands = useRef<ResourceCommands>(null);
  const rightWorkspace = useRef<RightWorkspaceHandle>(null);
  const [creativeStagePick, setCreativeStagePick] = useState<ActionWorkbench['stagePick']>(null);
  const pickSerial = useRef(0);
  const clearCreativeStagePick = useCallback(() => {
    pickSerial.current++;
    setCreativeStagePick(null);
  }, []);
  const [panelVisibility, setPanelVisibility] = useState<Partial<Record<WorkbenchPanel, boolean>>>({});
  const updatePanelVisibility = useCallback((panel: WorkbenchPanel, visible: boolean) => {
    // Dockview parks the mounted canvas. Revoke the callback at the hide
    // event, rather than letting it resume when the same canvas is shown.
    if (panel === 'stage' && !visible) clearCreativeStagePick();
    setPanelVisibility(current => current[panel] === visible ? current : { ...current, [panel]: visible });
  }, [clearCreativeStagePick]);
  const projectSnapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getEditingSnapshot,
  );
  const openInstanceId = editorProjectStore.getProjectInstanceId();
  const directorReceiptChecks = useMemo(() => createDirectorReceiptChecks(openInstanceId), [openInstanceId]);
  const { dialogueSilence, captureForExport: captureDialogueSilence } =
    useDialogueSilence(
      projectSnapshot?.project,
      projectSnapshot?.projectRoot,
      openInstanceId,
    );
  const characterAssemblySnapshot = useSyncExternalStore(
    characterAssemblySessionStore.subscribe,
    characterAssemblySessionStore.getSnapshot,
    characterAssemblySessionStore.getSnapshot,
  );
  // Read-only subscription to the single existing shot selection. The product
  // preview reuses it instead of owning a second selection source.
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  useEffect(() => {
    if (!currentShotId || !openInstanceId || !window.pandaStage?.exportPreparation?.resources) return;
    const shotId = currentShotId;
    let timer: number;
    let last = -1;
    const focus = () => {
      const timeMs = Math.max(0, Math.round(timelineUiStore.getSnapshot().currentTimeMs));
      if (timeMs === last) return;
      last = timeMs;
      window.clearTimeout(timer);
      // Coalesce scrubbing and playback. Main ignores this for manual plans.
      timer = window.setTimeout(() => {
        const snapshot = editorProjectStore.getSnapshot();
        if (shotStore.getCurrentShotId() !== shotId || !snapshot ||
            editorProjectStore.getProjectInstanceId() !== openInstanceId) return;
        void window.pandaStage.exportPreparation.resources({
          context: { projectRoot: snapshot.projectRoot, projectId: snapshot.project.id, openInstanceId, revision: snapshot.revision },
          operation: 'idle', action: { kind: 'focus', focus: { shotId, timeMs } },
        }).catch(() => {});
      }, 250);
    };
    focus();
    const off = timelineUiStore.subscribe(focus);
    return () => { off(); window.clearTimeout(timer); };
  }, [currentShotId, openInstanceId]);
  const { requestConfirm: askRecovery, confirmDialog: recoveryDialog } = useConfirmDialog();
  const [session] = useState(() => createBrowserSession(candidate => askRecovery({
    title: '正式稿损坏，打开恢复稿？',
    description: '找到“' + candidate.project.name + '”的恢复稿（' + new Date(candidate.savedAtMs).toLocaleString() +
      '）。' + (candidate.skippedUnreadable ? '已跳过无法读取的快照。' : '') + '原件保留。打开后仍未保存，请另存副本。',
    confirmLabel: '打开恢复稿', cancelLabel: '取消',
  })));
  useEffect(() => bindBrowserWorkbenchReturnAddresses(), []);
  const [genesisCreate] = useState(() => new GenesisActorCreationController());
  const createGenesisActor = useCallback<CreateGenesisActor>(async (input, present) => {
    session.assertNoControllerTransition();
    return genesisCreate.start(input, async snapshot => {
      const response = await session.syncAutosave(snapshot);
      if (response && !response.ok) throw new Error(response.error.message);
      session.assertNoControllerTransition();
    }, request => window.pandaStage.assets.createGenesisActor(request),
    characterId => !productPreviewOpenRef.current && present(characterId));
  }, [genesisCreate, session]);
  const genesisTaskFeedback = <GenesisActorCreationFeedback controller={genesisCreate} openInstanceId={openInstanceId} />;
  const createFlaCharacter = useCallback<CreateFlaCharacter>(
    async (preview, name, operationId) => {
      session.assertNoControllerTransition();
      return createCharacterFromPreparedParts({
        preview,
        name,
        operationId,
        api: window.pandaStage.fla,
        store: editorProjectStore,
        ensureMainSnapshot: async (currentSnapshot) => {
          session.assertNoControllerTransition();
          const response = await session.syncAutosave(currentSnapshot);
          if (response && !response.ok) throw new Error(response.error.message);
          session.assertNoControllerTransition();
        },
      });
    },
    [session],
  );
  const createFlaCharacterFromGraphic = useCallback<CreateAdaptiveCharacterFromGraphic>(
    async (input) => {
      session.assertNoControllerTransition();
      return createAdaptiveCharacterFromFlaGraphic({
        ...input,
        api: window.pandaStage.fla,
        store: editorProjectStore,
        characters: characterStore,
        ensureMainSnapshot: async (currentSnapshot) => {
          session.assertNoControllerTransition();
          const response = await session.syncAutosave(currentSnapshot);
          if (response && !response.ok) throw new Error(response.error.message);
          session.assertNoControllerTransition();
        },
      });
    },
    [session],
  );
  const { requestConfirm: askGraphic, confirmDialog: graphicFallbackDialog } = useConfirmDialog();
  const confirmFullFrame = useCallback((description: string) => askGraphic({
    title: '按整帧采用？', description, confirmLabel: '采用整帧画面', cancelLabel: '返回预览', danger: true,
  }), [askGraphic]);
  const importFlaGraphicInstance = useCallback<ImportFlaGraphicInstance>(
    async (preview, unitId) => {
      session.assertNoControllerTransition();
      const snapshot = editorProjectStore.getSnapshot();
      const openInstanceId = editorProjectStore.getProjectInstanceId();
      const shotId = shotStore.getCurrentShotId();
      const shot = snapshot?.project.shots.find((candidate) => candidate.id === shotId);
      if (!snapshot || openInstanceId === null) {
        throw new Error('请先打开项目。');
      }
      const navigationGeneration = shotStore.getNavigationGeneration();
      const response = await commitFlaGraphicInstanceWithLease({
        confirmFullFrame,
        store: editorProjectStore,
        snapshot,
        openInstanceId,
        preview,
        unitId,
        ...(shot ? { shotId: shot.id } : {}),
        startTimeMs: shot ? Math.min(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) : 0,
        commandLabel: '导入 FLA 对象',
        staleSnapshotMessage: '项目状态已更新，请重试导入。',
        mismatchedSessionMessage: 'Main Process returned an FLA instance result for a different project session.',
        beforeCommit: async (currentSnapshot) => {
          const sync = await session.syncAutosave(currentSnapshot);
          if (sync && !sync.ok) throw new Error(sync.error.message);
          session.assertNoControllerTransition();
          if (shotStore.getNavigationGeneration() !== navigationGeneration) throw Error('镜头已切换，请重新选择。');
        },
        commitGraphicInstance: (request) => window.pandaStage.fla.commitGraphicInstance(request),
      });
      if (shot && response.layerId && shotStore.getCurrentShotId() === shot.id) {
        selectionStore.select(response.layerId);
      }
      return response.projectChanged ? 'imported' : 'duplicate';
    },
    [session, confirmFullFrame],
  );
  const queryFlaCreateStatus = useCallback<QueryFlaCharacterCreateStatus>(
    (operationId, preview, baseSnapshot, openInstanceId) =>
      queryFlaCharacterCreateStatus({
        operationId,
        preview,
        baseSnapshot,
        openInstanceId,
        api: window.pandaStage.fla,
        store: editorProjectStore,
      }),
    [],
  );
  const queryPendingFlaCreateStatus = useCallback(
    (credential: PendingFlaCharacterCreateCredential) =>
      queryPendingFlaCharacterCreateStatus(credential, window.pandaStage.fla),
    [],
  );
  const [sessionSnapshot, setSessionSnapshot] = useState(() =>
    session.getSnapshot(),
  );
  const [feedback, setStatus] = useState<string | (FormattedRecoveryError & { instance: number | null })>('');
  const status = typeof feedback === 'string' ? feedback : feedback.instance === openInstanceId ? feedback.message : '';
  const [saveFailureFeedbackDismissed, setSaveFailureFeedbackDismissed] =
    useState(false);
  const [recoveryError, setRecoveryError] =
    useState<FormattedRecoveryError | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
  const [pendingRestoreConflict, setPendingRestoreConflict] =
    useState<RecoveryConfirmationTarget | null>(null);
  const [confirmingDiscardRecovery, setConfirmingDiscardRecovery] =
    useState<RecoveryConfirmationTarget | null>(null);
  const lastTransactionRedetectKeyRef = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recentRefreshToken, setRecentRefreshToken] = useState(0);
  const [newProjectDialogOpen, setNewProjectDialogOpen] = useState(false);
  const handoffRecovery = useRef<ProjectHandoffRecovery>({});
  const pendingHistoricalCopies = useRef(new Map<string, RecoveryProtectedCopyRequest>());
  const newProjectOpener = useRef<HTMLButtonElement | null>(null);
  const upgradeOperation = useRef<{ id: string; cancelled: boolean; dispatched: boolean } | null>(null);
  const [projectTemplateMode, setProjectTemplateMode] = useState<
    | { kind: 'save-template' }
    | { kind: 'from-template'; templateRoot: string; summary: ProjectTemplateSummary }
    | { kind: 'save-copy' }
    | { kind: 'upgrade'; version: string; instance: number; resumeImport?: 'files' | 'fla' | 'project'; closeAfter?: boolean; switchAfter?: TrialSwitchRequired }
    | { kind: 'save-recovery-copy'; target: Pick<RecoveryProtectedCopyRequest, 'projectRoot' | 'projectId' | 'recoveryFilePath' | 'savedAtMs' | 'snapshotSha256'> }
    | { kind: 'handoff' }
    | null
  >(null);
  const [seriesTemplateInput, setSeriesTemplateInput] = useState<SeriesTemplateOptions>();
  const [episodeInput, setEpisodeInput] = useState<SingleEpisodeDraft>(defaultSingleEpisodeDraft);
  const [seriesPlanMessage, setSeriesPlanMessage] = useState('');
  const [newProjectParentDirectory, setNewProjectParentDirectory] =
    useState('');
  const [newProjectParentDirectoryTouched, setNewProjectParentDirectoryTouched] =
    useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectNameTouched, setNewProjectNameTouched] = useState(false);
  const [newProjectStatus, setNewProjectStatus] = useState('');
  const [productPreviewOpen, setProductPreviewOpen] = useState(false);
  const [rehearsalOpen, setRehearsalOpen] = useState(false);
  const [storyHistory, setStoryHistory] = useState<{ target: StoryLocation; revision: number; instanceId: number }>();
  const [stanceDrafts, setStanceDrafts] = useState<ActorStanceDraft[]>([]);
  const [sequenceRun, setSequenceRun] = useState<SequenceRun>();
  useEffect(() => {
    setStanceDrafts(rows => rows.every(row => row.instanceId === openInstanceId)
      ? rows : rows.filter(row => row.instanceId === openInstanceId));
  }, [openInstanceId]);
  const [deliveryDraft, setDeliveryDraft] = useState<(DeliveryDraftLocator & { instanceId: number })>();
  const [impactEntry, setImpactEntry] = useState<(ImpactReworkEntry & { instanceId: number })>();
  const [approvedArtworkPreviewMedia, setApprovedArtworkPreviewMedia] = useState<ProductPreviewMediaSource>();
  const [retainedRehearsalPreview, setRetainedRehearsalPreview] = useState<RetainedRehearsalPreview>();
  const retainedPreviewMedia = useMemo<ProductPreviewMediaSource | undefined>(() => {
    if (!retainedRehearsalPreview) return undefined;
    const { draftId, revision, session, imageIds, videoIds, unlistedImagesUnavailable,
      historicalAudioIds, liveAudioIds, historicalAudioUnavailable, historicalVideoUnavailable } = retainedRehearsalPreview;
    return {
      audio: createRetainedProductPreviewAudioSource({
        historicalAudioIds, liveAudioIds,
        readHistorical: ({ assetId, sha256 }) =>
          window.pandaStage.desktopAutomation.readRehearsalAudio({ draftId, revision, session, assetId, sha256 }),
        live: {
          getAudioInfo: request => window.pandaStage.assets.getAudioInfo(request),
          readAudio: request => window.pandaStage.assets.readAudio(request),
        },
      }),
      image: async request => {
        const { assetId, sha256 } = request;
        if (imageIds.has(assetId) || videoIds.has(parseFlaVideoFrameAssetKey(assetId)?.assetId ?? '')) {
          return window.pandaStage.desktopAutomation.readRehearsalImage({ draftId, revision, session, assetId, sha256 });
        }
        if (unlistedImagesUnavailable) return {
          ok: false, error: { code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING', assetId, message: '该历史图片未留存。' },
        };
        return window.pandaStage.assets.readCanvasImage(request);
      },
      missingAudioOrVideo: historicalAudioUnavailable || historicalVideoUnavailable,
    };
  }, [retainedRehearsalPreview]);
  const [productPreviewDraft, setProductPreviewDraft] = useState<Project | null>(null);
  const returnScreening = useRef<{ sessionId: number; shotId?: string } | null>(null);
  const genesisPreviewShotRef = useRef<string | null>(null);
  const liveEditorialPreviewSource = useRef<LiveEditorialPreviewSource | undefined>(undefined);
  const draftPreviewTime = useRef(0);
  const draftSceneCutEditor = useRef<ReturnType<typeof createPreviewSceneCutEditor> | undefined>(undefined);
  const draftPreviewPaused = useRef(false);
  const draftPreviewRange = useRef<'project' | 'shot'>('shot');
  const draftPreviewGeometry = useRef<Pick<EditorialPreviewGeometry, 'width' | 'height' | 'fit' | 'cropPosition' | 'startTimeMs' | 'takeAudition' | 'soundAudition' | 'validateSoundAudition'> | undefined>(undefined);
  const actionDraftSerial = useRef(0);
  const [dynamicToolGuide, setDynamicToolGuide] = useState<DynamicToolGuide>();
  const [creativeTool, setCreativeTool] = useState<CreativeToolSession | null>(null);
  const [staticArrayDraft, setStaticArrayDraft] = useState<StaticArrayStageDraft | null>(null);
  const [builtinActionDraft, setBuiltinActionDraft] = useState<BuiltinActionDraft | null>(null);
  const [curveMotionStageDraft, setCurveMotionStageDraft] = useState<CurveMotionStageDraft | null>(null);
  const [layerEffectPreview, setLayerEffectPreview] = useState<LayerEffectPreview | null>(null);
  const { source: animationCurveDraft, docked: dockedCurveDraft, publishSource: setAnimationCurveDraft,
    publishDocked: setDockedCurveDraft, clearIfCurrent: clearCurveDraftIfCurrent } = useExclusiveAnimationCurveDrafts();
  const productPreviewOpenRef = useRef(false);
  const productPreviewSessionRef = useRef(0);
  const productPreviewFocusRestoreFrameRef = useRef<number | null>(null);
  const productPreviewOpenerRef = useRef<{
    element: HTMLElement;
    projectId: string;
    projectRoot: string;
    sessionId: number;
  } | null>(null);
  const currentProjectIdentityRef = useRef<ProductPreviewProjectIdentity | null>(
    null,
  );
  currentProjectIdentityRef.current = projectSnapshot
    ? {
        projectId: projectSnapshot.project.id,
        projectRoot: projectSnapshot.projectRoot,
      }
    : null;
  const productPreviewSessionId = productPreviewSessionRef.current;
  const previewShot = returnScreening.current?.sessionId === productPreviewSessionId ? returnScreening.current.shotId : undefined;
  // Preview Camera is an editor-session mode, not Project or Preview state.
  const [autoCameraEnabled, setAutoCameraEnabled] = useState(false);
  const exportAcceptanceFlowActive = useRef(false);
  const adaptivePartsActionsRef = useRef<AdaptivePartsAssemblyActionsRef['current']>(null);
  const [productPreviewSurfaceActive, setProductPreviewSurfaceActive] =
    useState(false);
  const liveEditorialPreview = liveEditorialPreviewSource.current;
  const staleEditorialPreview = liveEditorialPreview &&
    !matchesLiveEditorialPreview(liveEditorialPreview, projectSnapshot, openInstanceId);
  const commitProductPreviewSurface = useCallback((): void => {
    const source = liveEditorialPreviewSource.current;
    if (
      !productPreviewOpenRef.current ||
      productPreviewSessionRef.current !== productPreviewSessionId ||
      (source && !matchesLiveEditorialPreview(source, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId()))
    ) {
      return;
    }
    setProductPreviewSurfaceActive(true);
  }, [productPreviewSessionId]);
  const cancelProductPreviewFocusRestore = useCallback((): void => {
    if (productPreviewFocusRestoreFrameRef.current === null) return;
    window.cancelAnimationFrame(productPreviewFocusRestoreFrameRef.current);
    productPreviewFocusRestoreFrameRef.current = null;
  }, []);
  const invalidateProductPreviewSession = useCallback((): void => {
    productPreviewSessionRef.current += 1;
    productPreviewOpenRef.current = false;
    productPreviewOpenerRef.current = null;
    cancelProductPreviewFocusRestore();
    setProductPreviewSurfaceActive(false);
    setProductPreviewOpen(false);
    setProductPreviewDraft(null);
    setRetainedRehearsalPreview(undefined);
    setApprovedArtworkPreviewMedia(undefined);
    liveEditorialPreviewSource.current = undefined;
    genesisPreviewShotRef.current = null;
  }, [cancelProductPreviewFocusRestore]);
  useEffect(() => {
    const source = liveEditorialPreviewSource.current;
    if (source && !matchesLiveEditorialPreview(source, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId())) {
      invalidateProductPreviewSession();
    }
  }, [invalidateProductPreviewSession, staleEditorialPreview]);
  useEffect(
    () => () => {
      productPreviewSessionRef.current += 1;
      productPreviewOpenRef.current = false;
      liveEditorialPreviewSource.current = undefined;
      productPreviewOpenerRef.current = null;
      if (productPreviewFocusRestoreFrameRef.current !== null) {
        window.cancelAnimationFrame(productPreviewFocusRestoreFrameRef.current);
        productPreviewFocusRestoreFrameRef.current = null;
      }
    },
    [],
  );
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const fileMenuTrigger = useRef<HTMLButtonElement>(null);
  const [closeConfirmStatus, setCloseConfirmStatus] = useState('');
  const [exportTask, setExportTask] = useState<ExportTaskState>({
    status: 'idle',
    completedFrames: 0,
    totalFrames: 0,
    issues: [],
  });
  const exportTaskRef = useRef(exportTask);
  const [exportSurfaceOpen, setExportSurfaceOpen] = useState(false);
  const [exportQueueOpen, setExportQueueOpen] = useState(false);
  const [performanceNotesOpen, setPerformanceNotesOpen] = useState(false);
  const screening = useRef<{ snapshot: EditorProjectSnapshot; instance: number; shotId?: string;
    silence: DialogueSilence; cameraMode: 'static' | 'speaker-focus'; token: Promise<string | null> } | null>(null);
  const [exportOptionsOpen, setExportOptionsOpen] = useState(false);
  const [exportFromPreview, setExportFromPreview] = useState<'project' | 'shot'>('project');
  const [recentExportPreferences, setRecentExportPreferences] = useState(exportFormatPreference.read);
  const exportJobIdRef = useRef<string | null>(null);
  const latestExportUpdatesRef = useRef(new Map<string, ExportJobUpdate>());
  const mountedRef = useRef(true);
  const pendingSilenceWaitRef = useRef<{
    attemptId: string;
    controller: AbortController;
    cancelledByUser: boolean;
  } | null>(null);
  useEffect(
    () => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        pendingSilenceWaitRef.current?.controller.abort();
      };
    },
    [],
  );
  const latestSave = useRef(0);
  const [conflictInstance, setConflictInstance] = useState<number | null>(null);
  const [protectedCopy, setProtectedCopy] = useState<{ snapshot: EditorProjectSnapshot; copy: ProjectDocument } | null>(null);
  const [saveActivity, setSaveActivity] = useState<{
    phase: 'idle' | 'saving' | 'failed';
    revision: number | null;
  }>({ phase: 'idle', revision: null });
  const [requestedPage, setRequestedPage] =
    useState<EditorShellPage>('project-center');
  useEffect(() => {
    if (editorProjectStore.getSnapshot() || !window.pandaStage?.autosave?.track) return;
    void Promise.resolve(window.pandaStage.autosave.track({ reconnect: true })).then(response => {
      if (!mountedRef.current || !response?.ok || !response.reconnected || editorProjectStore.getSnapshot()) return;
      setSessionSnapshot(session.reconnect(response.reconnected));
      setRequestedPage('editor');
      return window.pandaStage.autosave.track({ reconnect: true, acceptedToken: response.reconnected.updateToken });
    }).catch(() => {
      if (mountedRef.current && !editorProjectStore.getSnapshot()) setStatus('暂时无法接回原会话，请核对恢复稿。');
    });
  }, [session]);
  const [flaCharacterRecoveryRecord, setFlaCharacterRecoveryRecord] = useState(
    () => readPendingFlaCharacterCreateRecord(),
  );
  const flaCharacterRecoveryRecordRef = useRef(flaCharacterRecoveryRecord);
  flaCharacterRecoveryRecordRef.current = flaCharacterRecoveryRecord;
  const flaCharacterOperationStateRef = useRef<FlaCharacterCreateOperationState>(
    flaCharacterRecoveryRecord.kind === 'none' ? 'terminal' : 'unknown',
  );
  const safeFlaCharacterCloseArmedRef = useRef<string | null>(null);
  const safeFlaCharacterCloseProbeRef = useRef<FlaCharacterNativeCloseProbeAuthorization | null>(null);
  const flaCharacterCommitActiveRef = useRef(
    flaCharacterRecoveryRecord.kind !== 'none',
  );
  const setFlaCharacterCommitActive = (committing: boolean): void => {
    flaCharacterCommitActiveRef.current = committing || isFlaCharacterOperationLocked(
      flaCharacterOperationStateRef.current,
      flaCharacterRecoveryRecordRef.current.kind !== 'none',
    );
  };
  const setFlaCharacterRecoveryCredential = (
    credential: PendingFlaCharacterCreateCredential | null,
  ): void => {
    const nextRecord: PendingFlaCharacterCreateRecord = credential
      ? { kind: 'valid', credential }
      : readPendingFlaCharacterCreateRecord();
    flaCharacterRecoveryRecordRef.current = nextRecord;
    setFlaCharacterRecoveryRecord(nextRecord);
    flaCharacterCommitActiveRef.current = isFlaCharacterOperationLocked(
      flaCharacterOperationStateRef.current,
      nextRecord.kind !== 'none',
    );
  };
  const setFlaCharacterOperationState = (
    state: FlaCharacterCreateOperationState,
  ): void => {
    flaCharacterOperationStateRef.current = state;
    flaCharacterCommitActiveRef.current = isFlaCharacterOperationLocked(
      state,
      flaCharacterRecoveryRecordRef.current.kind !== 'none',
    );
  };
  const armSafeFlaCharacterClose = (operationId: string): void => {
    const record = flaCharacterRecoveryRecordRef.current;
    if (
      flaCharacterOperationStateRef.current !== 'safe-to-close' ||
      record.kind !== 'valid' ||
      record.credential.operationId !== operationId
    ) {
      return;
    }
    safeFlaCharacterCloseArmedRef.current = operationId;
    setStatus('已允许安全关闭。请点击应用窗口右上角关闭按钮；核对记录会保留。');
  };
  const shellState = getEditorShellState(projectSnapshot);
  const sessionRegion = getEditorShellSessionRegion(shellState);
  const page = getEditorShellPage(requestedPage, projectSnapshot);
  const activeAssemblySession =
    page === 'editor' &&
    projectSnapshot &&
    characterAssemblySnapshot &&
    characterAssemblySnapshot.projectId === projectSnapshot.project.id &&
    characterAssemblySnapshot.projectRoot === projectSnapshot.projectRoot
      ? characterAssemblySnapshot
      : null;
  const assemblyActive = activeAssemblySession !== null;
  const assemblyKind = activeAssemblySession
    ? activeAssemblySession.kind ?? 'composite'
    : 'none';
  const recoveryCandidate = getEditorShellRecoveryCandidate(
    shellState,
    sessionSnapshot,
  );
  const recoveryContext = {
    candidate: recoveryCandidate,
    snapshot: projectSnapshot,
    openInstanceId,
  };
  const activeRestoreConflictTarget = isRecoveryConfirmationValid(
    pendingRestoreConflict,
    recoveryContext,
  )
    ? pendingRestoreConflict
    : null;
  const activeDiscardTarget = isRecoveryConfirmationValid(
    confirmingDiscardRecovery,
    recoveryContext,
  )
    ? confirmingDiscardRecovery
    : null;
  const saveState: ProjectSaveState =
    saveActivity.phase === 'saving'
      ? 'saving'
      : saveActivity.phase === 'failed' &&
          projectSnapshot &&
          saveActivity.revision === projectSnapshot.revision
        ? 'failed'
        : projectSnapshot?.dirty
          ? 'dirty'
          : 'saved';

  const setExportTaskState = (next: ExportTaskState): void => {
    exportTaskRef.current = next;
    setExportTask(next);
  };
  const exportTaskIsActive = (task: ExportTaskState): boolean =>
    ['selecting', 'preparing', 'starting', 'running', 'cancelling'].includes(task.status);
  const blockSessionChangeDuringExport = (
    allowPersistedFlaRecovery = false,
    nativeClose = false,
  ): boolean => {
    if (flaCharacterCommitActiveRef.current && !allowPersistedFlaRecovery) {
      setStatus('角色保存仍待核对，请先查询同一保存编号后再关闭或切换工程。');
      return true;
    }
    const task = exportTaskRef.current;
    if (!exportTaskIsActive(task)) return false;
    if (!nativeClose && task.snapshotId && task.jobId &&
        (task.status === 'running' || task.status === 'cancelling')) return false;
    setExportSurfaceOpen(true);
    setExportTaskState({
      ...task,
      message:
        '\u6b63\u5728\u5bfc\u51fa\u89c6\u9891\uff0c\u5b8c\u6210\u6216\u53d6\u6d88\u540e\u518d\u5207\u6362\u6216\u5173\u95ed\u9879\u76ee\u3002',
    });
    return true;
  };
  const clearExportTask = async (): Promise<void> => {
    const task = exportTaskRef.current;
    if (exportTaskIsActive(task)) return;
    if (task.snapshotId) {
      await window.pandaStage.exportPreparation.discard({
        snapshotId: task.snapshotId,
      });
    }
    exportJobIdRef.current = null;
    setExportSurfaceOpen(false);
    setExportTaskState({
      status: 'idle',
      completedFrames: 0,
      totalFrames: 0,
      issues: [],
    });
  };

  useEffect(
    () =>
      window.pandaStage.export.onUpdate((update) => {
        const updates = latestExportUpdatesRef.current;
        updates.set(update.jobId, update);
        while (updates.size > 32) {
          const oldest = updates.keys().next().value;
          if (!oldest) break;
          updates.delete(oldest);
        }
        if (exportJobIdRef.current !== update.jobId) return;
        const current = exportTaskRef.current;
        const next = applyExportJobUpdate(current, update);
        if (next !== current) setExportTaskState(next);
      }),
    [],
  );

  useEffect(() => {
    const snapshotId = exportTask.snapshotId;
    if (
      !snapshotId ||
      (exportTask.status !== 'failed' && exportTask.status !== 'cancelled')
    ) {
      return;
    }
    let current = true;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshSnapshotStatus = async (): Promise<void> => {
      try {
        const status =
          await window.pandaStage.exportPreparation.getSnapshotRetryStatus(
            snapshotId,
          );
        if (!current) return;
        const latest = exportTaskRef.current;
        if (
          latest.snapshotId !== snapshotId ||
          (latest.status !== 'failed' && latest.status !== 'cancelled')
        ) {
          return;
        }
        setExportTaskState({
          ...latest,
          snapshotRetryAvailable: status.available,
        });
        if (status.available && status.expiresAt !== null) {
          const delay = Math.max(1, status.expiresAt - Date.now() + 1);
          expiryTimer = setTimeout(() => void refreshSnapshotStatus(), delay);
        }
      } catch {
        if (!current) return;
        const latest = exportTaskRef.current;
        if (latest.snapshotId !== snapshotId) return;
        setExportTaskState({
          ...latest,
          snapshotRetryAvailable: false,
        });
      }
    };
    void refreshSnapshotStatus();
    return () => {
      current = false;
      if (expiryTimer) clearTimeout(expiryTimer);
    };
  }, [exportTask.snapshotId, exportTask.status]);

  useEffect(() => {
    if (
      new URLSearchParams(window.location.search).get('flaF103Acceptance') !== '1'
    ) {
      return;
    }
    let lastCreatedCharacterId: string | null = null;
    const switchAcceptanceProject = session.switchProject.bind(session);
    const acceptanceApi = {
      openProject: async (projectRoot: string) => {
        const opened = await switchAcceptanceProject(projectRoot);
        setRequestedPage('editor');
        return opened;
      },
      closeProject: () => session.closeProject(),
      inspect: () => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) return null;
        return {
          projectRoot: snapshot.projectRoot,
          project: structuredClone(snapshot.project),
          revision: snapshot.revision,
          dirty: snapshot.dirty,
          openInstanceId: editorProjectStore.getProjectInstanceId(),
          undoCount: editorProjectStore.history.getSnapshot().undoCount,
          redoCount: editorProjectStore.history.getSnapshot().redoCount,
          nextUndoLabel: editorProjectStore.history.getSnapshot().nextUndoLabel,
        };
      },
      createCharacter: async (
        rawPreview: FlaPartPreviewResponse,
        name: string,
        operationId?: string,
      ) => {
        session.assertNoControllerTransition();
        const preview = FlaPartPreviewResponseSchema.parse(rawPreview);
        if (!preview.ok || preview.status !== 'PREVIEW_READY' || preview.capability !== 'EDITABLE_PARTS_READY') {
          throw new Error('F1-03 acceptance requires a confirmed editable Part preview.');
        }
        const result = await createCharacterFromPreparedParts({
          preview,
          name,
          operationId,
          api: window.pandaStage.fla,
          store: editorProjectStore,
          ensureMainSnapshot: async (snapshot) => {
            session.assertNoControllerTransition();
            const response = await session.syncAutosave(snapshot);
            if (response && !response.ok) throw new Error(response.error.message);
            session.assertNoControllerTransition();
          },
        });
        lastCreatedCharacterId = result.characterId;
        return result;
      },
      previewAndCreate: async (
        request: FlaPartPreviewRequest,
        name: string,
        operationId?: string,
      ) => {
        session.assertNoControllerTransition();
        const preview = await window.pandaStage.fla.partPreview(request);
        if (!preview.ok || preview.status !== 'PREVIEW_READY' || preview.capability !== 'EDITABLE_PARTS_READY') {
          throw new Error(preview.ok ? 'The FLA preview is not an editable Part batch.' : preview.error.message);
        }
        const result = await createCharacterFromPreparedParts({
          preview,
          name,
          operationId,
          api: window.pandaStage.fla,
          store: editorProjectStore,
          ensureMainSnapshot: async (snapshot) => {
            session.assertNoControllerTransition();
            const response = await session.syncAutosave(snapshot);
            if (response && !response.ok) throw new Error(response.error.message);
            session.assertNoControllerTransition();
          },
        });
        lastCreatedCharacterId = result.characterId;
        return {
          preview: {
            planId: preview.planId,
            sessionId: preview.sessionId,
            requestId: preview.requestId,
            generation: preview.generation,
            capability: preview.capability,
            poseIdentity: preview.poseIdentity,
            target: preview.target,
            stage: preview.stage,
            partPreviews: preview.partPreviews.map((part) => ({
              unitId: part.unitId,
              occurrenceId: part.occurrenceId,
              drawOrder: part.drawOrder,
              sha256: part.image.sha256,
              byteLength: part.image.byteLength,
              width: part.image.width,
              height: part.image.height,
            })),
          },
          result,
          state: acceptanceApi.inspect(),
        };
      },
      undo: () => editorProjectStore.undo(),
      redo: () => editorProjectStore.redo(),
      save: () => session.saveCurrentProject(),
      editUnsavedFixture: () => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) throw new Error('Open a Project before creating the F1-03 dirty snapshot.');
        const existingCharacter = snapshot.project.characters[0];
        if (!existingCharacter) throw new Error('The F1-03 acceptance Project requires an existing Character.');
        const editedName = `${existingCharacter.name} F1-03 edit`;
        editorProjectStore.updateProject(
          {
            ...snapshot.project,
            characters: snapshot.project.characters.map((character) =>
              character.id === existingCharacter.id
                ? { ...character, name: editedName }
                : character,
            ),
          },
          'Edit existing Character',
        );
        return {
          ...acceptanceApi.inspect(),
          editedCharacterId: existingCharacter.id,
          originalCharacterName: existingCharacter.name,
          editedCharacterName: editedName,
        };
      },
      readCreatedCharacterAssets: async (characterId?: string) => {
        const snapshot = editorProjectStore.getSnapshot();
        const targetCharacterId = characterId ?? lastCreatedCharacterId;
        if (!snapshot || !targetCharacterId) throw new Error('No F1-03 Character is available to read.');
        const character = snapshot.project.characters.find((item) => item.id === targetCharacterId);
        if (!character || character.mode !== 'adaptive-parts') throw new Error('The saved F1-03 Character was not reopened.');
        const assetIds = [
          ...new Set(
            character.parts
              .map((part) => part.assetId)
              .filter((assetId): assetId is string => Boolean(assetId)),
          ),
        ];
        const reads = await Promise.all(assetIds.map(async (assetId) => {
          const asset = snapshot.project.assets.find((item) => item.id === assetId);
          if (!asset || asset.kind !== 'image' || !asset.sha256) throw new Error(`Character image Asset ${assetId} is missing.`);
          const response = await window.pandaStage.assets.readCanvasImage({
            projectRoot: snapshot.projectRoot,
            assetId: asset.id,
            sha256: asset.sha256,
          });
          if (!response.ok) throw new Error(response.error.message);
          return {
            assetId: response.assetId,
            sha256: asset.sha256,
            width: response.width,
            height: response.height,
            byteLength: response.byteLength,
          };
        }));
        return reads;
      },
    };
    const acceptanceWindow = window as Window & {
      __pandaStageFlaF103Acceptance?: typeof acceptanceApi;
    };
    acceptanceWindow.__pandaStageFlaF103Acceptance = acceptanceApi;
    return () => {
      delete acceptanceWindow.__pandaStageFlaF103Acceptance;
    };
  }, [session]);

  useEffect(() => {
    if (
      new URLSearchParams(window.location.search).get(
        'issue816Acceptance',
      ) !== '1'
    ) {
      return;
    }

    let issue819BaselineProject: Project | null = null;
    const acceptanceApi = {
      lastAttemptId: null as string | null,
      lastMainResponse: null as ExportPreparationResponse | null,
      inspect: () => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) return null;
        return {
          projectRoot: snapshot.projectRoot,
          project: structuredClone(snapshot.project),
          revision: snapshot.revision,
          dirty: snapshot.dirty,
          openInstanceId: editorProjectStore.getProjectInstanceId(),
          currentShotId: shotStore.getCurrentShotId(),
          undoCount: editorProjectStore.history.getSnapshot().undoCount,
          redoCount: editorProjectStore.history.getSnapshot().redoCount,
        };
      },
      inspectExportTask: () => {
        const task = structuredClone(exportTaskRef.current);
        return {
          task,
          latestUpdate: task.jobId
            ? structuredClone(latestExportUpdatesRef.current.get(task.jobId) ?? null)
            : null,
        };
      },
      saveCurrentProject: () => session.saveCurrentProject(),
      editUnsavedFixture: async (subtitleText = 'DL-02 未保存字幕验收') => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) throw new Error('No active Project for issue 816 fixture.');
        const project = structuredClone(snapshot.project);
        const shot = project.shots[0];
        if (!shot) throw new Error('Issue 816 fixture requires one shot.');
        const layer =
          shot.layers.find((candidate) => candidate.source.kind === 'character') ??
          shot.layers.find((candidate) => candidate.id !== shot.backgroundLayerId);
        if (!layer) throw new Error('Issue 816 fixture requires a character layer.');
        if (shot.dialogues.length > 0) {
          shot.dialogues[0] = {
            ...shot.dialogues[0]!,
            text: subtitleText,
          };
        } else {
          const character = project.characters[0];
          const voiceProfile = project.voiceProfiles.find(
            (candidate) => candidate.characterId === character?.id,
          );
          if (!character || !voiceProfile) {
            throw new Error('Issue 816 fixture requires a character voice profile.');
          }
          shot.dialogues.push({
            id: crypto.randomUUID(),
            characterId: character.id,
            voiceProfileId: voiceProfile.id,
            subtitleStyleId: shot.defaultSubtitleStyleId,
            startMs: 250,
            endMs: Math.min(1_500, shot.durationMs),
            text: subtitleText,
          });
        }
        layer.x += 37;
        layer.y += 19;
        editorProjectStore.updateProject(project, 'Issue 819 acceptance edit');
        const updated = editorProjectStore.getSnapshot();
        if (!updated) throw new Error('Issue 816 Project closed during fixture edit.');
        const syncResult = await session.syncAutosave(updated);
        if (syncResult && !syncResult.ok) {
          throw new Error('Issue 816 fixture edit did not reach Main autosave tracking.');
        }
        return {
          revision: updated.revision,
          dirty: updated.dirty,
          undoCount: editorProjectStore.history.getSnapshot().undoCount,
          project: structuredClone(updated.project),
        };
      },
      editSubtitleAndAddAudioFixture: async (text: string) => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) throw new Error('No active Project for DL-05 edit.');
        const project = structuredClone(snapshot.project);
        const shot = project.shots[0];
        const dialogue = shot?.dialogues[0];
        if (!shot || !dialogue) {
          throw new Error('DL-05 fixture requires a first-Shot subtitle.');
        }
        const priorText = dialogue.text;
        dialogue.text = text;
        const newAudioAsset = project.assets.find(
          (asset) =>
            asset.kind === 'audio' &&
            asset.relativePath.endsWith('dl03-sfx-two.wav'),
        );
        if (!newAudioAsset || newAudioAsset.kind !== 'audio') {
          throw new Error('DL-05 fixture requires its unused SFX source.');
        }
        shot.audioClips.push({
          id: crypto.randomUUID(),
          name: 'DL-05 current-content retry signal',
          assetId: newAudioAsset.id,
          role: 'sfx',
          startMs: 7_000,
          endMs: 8_000,
          offsetMs: 0,
          volume: 0.6,
        });
        editorProjectStore.updateProject(project, 'DL-05 parallel edit');
        const updated = editorProjectStore.getSnapshot();
        if (!updated) throw new Error('DL-05 Project closed during edit.');
        const syncResult = await session.syncAutosave(updated);
        if (syncResult && !syncResult.ok) {
          throw new Error('DL-05 edit did not reach Main project tracking.');
        }
        return {
          priorText,
          text,
          revision: updated.revision,
          dirty: updated.dirty,
          undoCount: editorProjectStore.history.getSnapshot().undoCount,
          project: structuredClone(updated.project),
          addedAudioAssetId: newAudioAsset.id,
          addedAudioAssetSha256: newAudioAsset.sha256,
        };
      },
      setExportScenario: async (
        scenario: 'baseline' | 'audio' | 'multi-shot' | 'no-background',
      ) => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) throw new Error('No active Project for issue 819 scenario.');
        issue819BaselineProject ??= structuredClone(snapshot.project);
        const project = structuredClone(issue819BaselineProject);
        const shot = project.shots[0];
        if (!shot) throw new Error('Issue 819 fixture requires one Shot.');

        if (scenario === 'audio') {
          const audio = project.assets.find((asset) => asset.kind === 'audio');
          if (!audio || audio.kind !== 'audio') {
            throw new Error('Issue 819 audio scenario requires a fixture audio Asset.');
          }
          shot.audioClips.push({
            id: crypto.randomUUID(),
            name: 'Unsupported audio acceptance clip',
            assetId: audio.id,
            startMs: 0,
            endMs: Math.min(audio.durationMs ?? 1_000, shot.durationMs),
            offsetMs: 0,
            volume: 1,
            role: 'bgm',
          });
        } else if (scenario === 'multi-shot') {
          const source = structuredClone(shot);
          const remappedIds = new Map<string, string>();
          const mapId = (id: string): string => {
            const replacement = remappedIds.get(id);
            if (!replacement) throw new Error(`Missing scenario ID mapping: ${id}`);
            return replacement;
          };
          remappedIds.set(source.id, crypto.randomUUID());
          for (const layer of source.layers) remappedIds.set(layer.id, crypto.randomUUID());
          for (const event of source.timelineEvents) remappedIds.set(event.id, crypto.randomUUID());
          for (const dialogue of source.dialogues) remappedIds.set(dialogue.id, crypto.randomUUID());
          for (const clip of source.audioClips) remappedIds.set(clip.id, crypto.randomUUID());
          project.shots.push({
            ...source,
            id: mapId(source.id),
            name: 'Second unsupported Shot',
            backgroundLayerId: source.backgroundLayerId
              ? mapId(source.backgroundLayerId)
              : null,
            layers: source.layers.map((layer) => ({ ...layer, id: mapId(layer.id) })),
            timelineEvents: source.timelineEvents.map((event) => ({
              ...event,
              id: mapId(event.id),
              layerId: mapId(event.layerId),
            })),
            dialogues: source.dialogues.map((dialogue) => ({
              ...dialogue,
              id: mapId(dialogue.id),
            })),
            audioClips: source.audioClips.map((clip) => ({
              ...clip,
              id: mapId(clip.id),
            })),
          });
        } else if (scenario === 'no-background') {
          shot.backgroundLayerId = null;
        }

        editorProjectStore.updateProject(project, `Issue 819 ${scenario} scenario`);
        const updated = editorProjectStore.getSnapshot();
        if (!updated) throw new Error('Issue 819 Project closed during scenario setup.');
        const syncResult = await session.syncAutosave(updated);
        if (syncResult && !syncResult.ok) {
          throw new Error('Issue 819 scenario did not reach Main autosave tracking.');
        }
        return {
          revision: updated.revision,
          dirty: updated.dirty,
          project: structuredClone(updated.project),
        };
      },
      reopenSamePath: async () => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) throw new Error('No active Project to reopen for issue 816.');
        const projectId = snapshot.project.id;
        const projectRoot = snapshot.projectRoot;
        await session.closeProject();
        await session.switchRecentProject(projectRoot, projectId);
        return acceptanceApi.inspect();
      },
      prepare: async () => {
        if (exportAcceptanceFlowActive.current) {
          return { status: 'PREPARATION_BUSY' };
        }
        const initial = editorProjectStore.getSnapshot();
        const initialInstanceId = editorProjectStore.getProjectInstanceId();
        if (!initial || initialInstanceId === null) {
          return { status: 'NO_PROJECT' };
        }

        exportAcceptanceFlowActive.current = true;
        try {
          const selection =
            await window.pandaStage.exportPreparation.selectOutput({
              projectRoot: initial.projectRoot,
              projectId: initial.project.id,
              projectName: initial.project.name,
              openInstanceId: initialInstanceId,
            });
          if (selection.status !== 'selected') return selection;

          const attemptId = crypto.randomUUID();
          const captured = editorProjectStore.getSnapshot();
          const capturedInstanceId =
            editorProjectStore.getProjectInstanceId();
          if (
            !captured ||
            capturedInstanceId !== initialInstanceId ||
            captured.projectRoot !== initial.projectRoot ||
            captured.project.id !== initial.project.id
          ) {
            await window.pandaStage.exportPreparation.discard({
              selectionId: selection.selectionId,
            });
            return {
              status: 'BLOCK',
              attemptId,
              diagnosticId: crypto.randomUUID(),
              issues: [
                {
                  code: 'PROJECT_SESSION_CHANGED',
                  location: '当前工程',
                  problem: '输出位置选择后，当前工程已关闭或切换。',
                  nextStep: '打开目标工程并重新选择输出位置。',
                },
              ],
            };
          }

          const request = {
            selectionId: selection.selectionId,
            attemptId,
            projectRoot: captured.projectRoot,
            projectId: captured.project.id,
            openInstanceId: capturedInstanceId,
            revision: captured.revision,
            dirty: captured.dirty,
            cameraMode: autoCameraEnabled ? 'speaker-focus' : 'static',
            project: structuredClone(captured.project),
          } as const;
          acceptanceApi.lastAttemptId = attemptId;
          const result = await window.pandaStage.exportPreparation.prepare(
            request,
          );
          acceptanceApi.lastMainResponse = result;
          const current = editorProjectStore.getSnapshot();
          if (
            editorProjectStore.getProjectInstanceId() !== initialInstanceId ||
            !current ||
            current.projectRoot !== initial.projectRoot ||
            current.project.id !== initial.project.id
          ) {
            if (result.status === 'PREPARATION_READY') {
              await window.pandaStage.exportPreparation.discard({
                snapshotId: result.candidate.snapshotId,
              });
            }
            return {
              status: 'BLOCK',
              attemptId,
              diagnosticId: crypto.randomUUID(),
              issues: [
                {
                  code: 'PROJECT_SESSION_CHANGED',
                  location: '当前工程',
                  problem: '工程检查期间，当前工程已关闭或切换。',
                  nextStep: '打开目标工程并重新选择输出位置。',
                },
              ],
            };
          }
          return result;
        } finally {
          exportAcceptanceFlowActive.current = false;
        }
      },
    };
    window.__pandaStageIssue816Acceptance = acceptanceApi;

    return () => {
      delete window.__pandaStageIssue816Acceptance;
    };
  }, [autoCameraEnabled]);

  useEffect(() => {
    if (assemblyActive || characterFloatMode) workbench.current?.show('stage');
  }, [assemblyActive, characterFloatMode]);

  useEffect(() => {
    if (page === 'editor' && flaCharacterRecoveryRecord.kind !== 'none') workbench.current?.show('assets');
  }, [page, flaCharacterRecoveryRecord.kind]);

  useEffect(() => {
    // Electron uses the renderer document title for the native window title.
    // The formal project snapshot remains the only project-name owner.
    document.title = getEditorWindowTitle(projectSnapshot);
  }, [projectSnapshot?.project.name]);

  useEffect(() => {
    session.activateAutosaveErrors((error) =>
      setStatus({ ...formatRecoveryError(error), instance: editorProjectStore.getProjectInstanceId() }),
    );
    return () => {
      session.deactivateAutosaveErrors();
      void session.scheduleControllerDisposal();
    };
  }, [session]);

  useEffect(() => {
    if (
      pendingRestoreConflict &&
      !isRecoveryConfirmationValid(pendingRestoreConflict, {
        candidate: recoveryCandidate,
        snapshot: projectSnapshot,
        openInstanceId,
      })
    ) {
      setPendingRestoreConflict(null);
    }
    if (
      confirmingDiscardRecovery &&
      !isRecoveryConfirmationValid(confirmingDiscardRecovery, {
        candidate: recoveryCandidate,
        snapshot: projectSnapshot,
        openInstanceId,
      })
    ) {
      setConfirmingDiscardRecovery(null);
    }
  }, [
    confirmingDiscardRecovery,
    openInstanceId,
    pendingRestoreConflict,
    projectSnapshot,
    recoveryCandidate,
  ]);

  useEffect(() => {
    if (
      !projectSnapshot ||
      projectSnapshot.dirty ||
      projectSnapshot.revision <= 0 ||
      !recoveryCandidate ||
      recoveryCandidate.staleAgainstFormal
    ) {
      return;
    }
    const key = `${projectSnapshot.projectRoot}\u0000${openInstanceId ?? 'none'}\u0000${projectSnapshot.revision}\u0000${recoveryCandidate.recoveryFilePath}`;
    if (lastTransactionRedetectKeyRef.current === key) return;
    lastTransactionRedetectKeyRef.current = key;
    let active = true;
    void session.redetectRecovery().then((response) => {
      if (!active || !response.ok) return;
      setSessionSnapshot(session.getSnapshot());
    });
    return () => {
      active = false;
    };
  }, [openInstanceId, projectSnapshot, recoveryCandidate, session]);

  useEffect(() => {
    void session
      .syncAutosave(projectSnapshot)
      .then((response) => {
        if (response && !response.ok) {
          setStatus(formatRecoveryError(response.error).message);
        }
      })
      .catch((error: unknown) => {
        const current = editorProjectStore.getSnapshot();
        if (current?.projectRoot !== projectSnapshot?.projectRoot) return;
        setStatus(
          error instanceof Error ? error.message : 'Autosave 更新失败。',
        );
      });
  }, [projectSnapshot, session]);

  useEffect(() => {
    if (openInstanceId === null || !projectSnapshot?.projectRoot || recoveryCandidate) return;
    const api = window.pandaStage.projectResourceImport;
    if (!api?.library) return;
    const library = api.library;
    const root = projectSnapshot.projectRoot;
    let active = true;
    const stillOpen = () => active && editorProjectStore.getProjectInstanceId() === openInstanceId &&
      editorProjectStore.getSnapshot()?.projectRoot === root;
    const unsubscribe = watchAutoFollowLibrary({
      canFollow: () => stillOpen() && editorProjectStore.getSnapshot()?.dirty === false,
      onProjectChange: editorProjectStore.subscribe,
      onPublication: api.onLibraryPublished,
      follow: async () => {
        const result = await autoFollowLibrary({ store: editorProjectStore, library, api, stillOpen, synchronize: async snapshot => {
          const synced = await session.syncAutosave(snapshot);
          return !synced || synced.ok;
        } });
        if (!stillOpen()) return;
        if (result.uncertain) setStatus('资源自动同步结果待核对，请先重开项目，不要重试。');
        else if (result.updated) setStatus(`已自动跟随 ${result.updated} 项兼容资源；有覆盖或差异的内容保持本地版本。`);
      },
    });
    return () => { active = false; unsubscribe(); };
  }, [openInstanceId, projectSnapshot?.projectRoot, recoveryCandidate, session]);

  useEffect(() => {
    return window.pandaStage.nativeClose.onSyncRequest(({ requestId, recheckOf, saved }) => {
      if (saved) session.acknowledgeNativeSave(saved);
      const pendingRecord = flaCharacterRecoveryRecordRef.current;
      const persistedRecord = readPendingFlaCharacterCreateRecord();
      const previousProbe = safeFlaCharacterCloseProbeRef.current;
      safeFlaCharacterCloseProbeRef.current = null;
      const armedOperationId = resolveFlaCharacterNativeCloseArm(safeFlaCharacterCloseArmedRef.current, previousProbe, pendingRecord, recheckOf);
      const currentSnapshot = editorProjectStore.getSnapshot();
      const closeDecision = decideFlaCharacterNativeClose({
        operationLocked: flaCharacterCommitActiveRef.current,
        pendingRecord,
        persistedRecord,
        armedOperationId,
        operationState: flaCharacterOperationStateRef.current,
        currentProject: currentSnapshot
          ? {
            projectRoot: currentSnapshot.projectRoot,
            projectId: currentSnapshot.project.id,
            dirty: currentSnapshot.dirty,
          }
          : null,
      });
      const allowPersistedFlaRecoveryClose = closeDecision.allowed;
      if (closeDecision.reason === 'dirty-project' || closeDecision.reason === 'project-mismatch') {
        safeFlaCharacterCloseArmedRef.current = null;
        window.pandaStage.nativeClose.respondSync({
          ok: false,
          requestId,
          error: closeDecision.reason === 'dirty-project'
            ? '已确认角色保存，但当前项目仍有未保存编辑。请先同步项目，再安全关闭。'
            : '当前打开项目与待核对的保存记录身份不一致。请先在项目中心核对后再关闭。',
        });
        return;
      }
      if (blockSessionChangeDuringExport(allowPersistedFlaRecoveryClose, true)) {
        const exportActive = exportTaskIsActive(exportTaskRef.current);
        safeFlaCharacterCloseArmedRef.current = null;
        window.pandaStage.nativeClose.respondSync({
          ok: false,
          requestId,
          error:
            flaCharacterCommitActiveRef.current && !allowPersistedFlaRecoveryClose
              ? '角色保存仍待核对，请回到保存结果页面查询后再关闭窗口。'
              : exportActive
                ? '\u6b63\u5728\u5bfc\u51fa\u89c6\u9891\u3002\u8bf7\u5b8c\u6210\u6216\u53d6\u6d88\u5bfc\u51fa\u540e\u518d\u5173\u95ed\u7a97\u53e3\u3002'
                : '当前操作仍在确认中，窗口保持打开。',
        });
        return;
      }
      const staleCommittedSnapshot = allowPersistedFlaRecoveryClose &&
        closeDecision.skipAutosave &&
        pendingRecord.kind === 'valid' &&
        currentSnapshot !== null &&
        currentSnapshot.revision < pendingRecord.credential.baseRevision + 1;
      void session
        .prepareForNativeClose(editorProjectStore.getSnapshot, {
          shouldSkipAutosave: (snapshot) => Boolean(
            staleCommittedSnapshot &&
              !snapshot.dirty &&
              pendingRecord.kind === 'valid' &&
              snapshot.projectRoot === pendingRecord.credential.projectRoot &&
              snapshot.project.id === pendingRecord.credential.projectId &&
              snapshot.revision < pendingRecord.credential.baseRevision + 1,
          ),
          assertSnapshotCanClose: (snapshot) => {
            const latestPendingRecord = flaCharacterRecoveryRecordRef.current;
            const latestPersistedRecord = readPendingFlaCharacterCreateRecord();
            const latestDecision = decideFlaCharacterNativeClose({
              operationLocked: flaCharacterCommitActiveRef.current,
              pendingRecord: latestPendingRecord,
              persistedRecord: latestPersistedRecord,
              armedOperationId: resolveFlaCharacterNativeCloseArm(safeFlaCharacterCloseArmedRef.current, previousProbe, latestPendingRecord, recheckOf),
              operationState: flaCharacterOperationStateRef.current,
              currentProject: snapshot
                ? {
                  projectRoot: snapshot.projectRoot,
                  projectId: snapshot.project.id,
                  dirty: snapshot.dirty,
                }
                : null,
            });
            if (!latestDecision.allowed) {
              throw new Error(latestDecision.reason === 'dirty-project'
                ? '已确认角色保存，但当前项目出现未保存编辑。窗口保持打开，请先同步项目。'
                : latestDecision.reason === 'project-mismatch'
                  ? '当前打开项目与待核对的保存记录身份不一致。窗口保持打开，请先核对项目。'
                  : '角色保存仍待核对，窗口保持打开。');
            }
          },
        })
        .then(() => {
          safeFlaCharacterCloseArmedRef.current = null;
          if (allowPersistedFlaRecoveryClose && pendingRecord.kind === 'valid' && pendingRecord.credential.operationId === armedOperationId) {
            safeFlaCharacterCloseProbeRef.current = { requestId, credential: pendingRecord.credential };
          }
          window.pandaStage.nativeClose.respondSync({
            ok: true,
            requestId,
          });
        })
        .catch((error: unknown) => {
          safeFlaCharacterCloseArmedRef.current = null;
          const message =
            error instanceof Error && error.message.trim()
              ? error.message
              : 'Autosave 同步失败，窗口保持打开。';
          window.pandaStage.nativeClose.respondSync({
            ok: false,
            requestId,
            error: message.slice(0, 2_000),
          });
        });
    });
  }, [session]);

  const updateSession = (
    nextSession: ProjectSessionSnapshot,
    cleanStatus: string,
  ): void => {
    setSessionSnapshot(nextSession);
    setRecoveryError(null);
    setRecoveryNotice(null);
    setPendingRestoreConflict(null);
    setConfirmingDiscardRecovery(null);
    setSaveFailureFeedbackDismissed(false);
    lastTransactionRedetectKeyRef.current = null;
    setRecentRefreshToken((current) => current + 1);
    if (nextSession.recoveryOnly && !nextSession.recoveryCandidate) {
      setStatus('正式稿损坏，恢复稿尚未保存，请另存副本。');
    } else {
      setStatus(nextSession.recoveryCandidate ? '' : cleanStatus);
    }
  };

  const requestUpgrade = (resumeImport?: 'files' | 'fla' | 'project', closeAfter = false, switchAfter?: TrialSwitchRequired) => {
    const version = session.getSnapshot().upgradeSourceVersion;
    const instance = editorProjectStore.getProjectInstanceId();
    const root = editorProjectStore.getSnapshot()?.projectRoot;
    if (!version || instance === null || !root) return;
    switchAfter?.check();
    const separator = Math.max(root.lastIndexOf('/'), root.lastIndexOf('\\'));
    requestNewProject(fileMenuTrigger.current);
    setProjectTemplateMode({ kind: 'upgrade', version, instance, resumeImport, closeAfter, switchAfter });
    setNewProjectParentDirectory(root.slice(0, separator + 1));
    setNewProjectName(root.slice(separator + 1).replace(/\.pandastage$/iu, '') + '-新版');
  };

  const switchToProject = async (
    projectRoot: string,
    cleanStatus = '项目已打开，暂无未保存更改。',
    allowPersistedFlaRecovery = false,
    automation?: AutomationProjectSwitchGuard,
  ): Promise<boolean> => {
    if (blockSessionChangeDuringExport(allowPersistedFlaRecovery)) return false;
    let nextSession: ProjectSessionSnapshot;
    try {
      nextSession = await session.switchProject(projectRoot, automation);
    } catch (error) {
      if (!(error instanceof TrialSwitchRequired)) throw error;
      requestUpgrade(undefined, false, error);
      return false;
    }
    await clearExportTask();
    // The preview belongs to the project that was open when it was requested.
    invalidateProductPreviewSession();
    setAutoCameraEnabled(false);
    setSaveActivity({ phase: 'idle', revision: null });
    updateSession(nextSession, cleanStatus);
    setRequestedPage('editor');
    return true;
  };

  // Re-open via the ordinary directory route so a target that is itself a
  // legacy original still gets its current continuation, not a stale hint.
  const resumeTrialSwitch = async (target: TrialSwitchRequired, guard: AutomationProjectSwitchGuard) => {
    const opened = await switchToProject(target.root, undefined, false, {
      ...guard,
      verifyOpened: (root, project) => {
        if (root !== target.root || project.id !== target.projectId) throw Error('目标工程已变化，请重新选择。');
      },
    });
    if (opened && session.getSnapshot().upgradeDestination) requestUpgrade();
    return opened;
  };

  const switchToRecentProject = async (
    projectRoot: string,
    expectedProjectId: string,
    readOnlyGuard?: AutomationProjectSwitchGuard,
    read?: RecentRead,
  ): Promise<RecentProjectOpenResult> => {
    if (blockSessionChangeDuringExport()) {
      return {
        status: 'blocked',
        message: flaCharacterCommitActiveRef.current
          ? '角色保存仍待核对，请先查询同一保存编号后再切换工程。'
          : '正在导出视频，完成或取消后再打开项目。',
      };
    }
    try {
      const nextSession = await session.switchRecentProject(
        projectRoot,
        expectedProjectId,
        readOnlyGuard,
        read,
      );
      const openedInstanceId = editorProjectStore.getProjectInstanceId();
      const opened = editorProjectStore.getSnapshot();
      await clearExportTask();
      if (readOnlyGuard && (openedInstanceId !== editorProjectStore.getProjectInstanceId() ||
        opened !== editorProjectStore.getSnapshot())) {
        return { status: 'blocked', message: '工程在定位过程中已变化，请重新核对粗剪。' };
      }
      invalidateProductPreviewSession();
      updateSession(
        nextSession,
        '已从最近项目打开，暂无未保存更改。',
      );
      setAutoCameraEnabled(false);
      setSaveActivity({ phase: 'idle', revision: null });
      setRequestedPage('editor');
      return { status: 'opened' };
    } catch (error) {
      if (error instanceof TrialSwitchRequired) requestUpgrade(undefined, false, error);
      if (error instanceof ProjectSessionSwitchError && error.code === 'SWITCH_CANCELLED') {
        return { status: 'cancelled' };
      }
      throw new Error(projectOpenErrorMessage(error), { cause: error });
    }
  };

  const resolvePendingFlaCharacterRecovery = async (
    credential: PendingFlaCharacterCreateCredential,
    result: 'committed' | 'not-committed',
    committedOutcome?: FlaCharacterCreateOutcome,
  ): Promise<boolean> => {
    if (result === 'not-committed') {
      if (!clearPendingFlaCharacterCreateCredential(credential)) {
        setStatus('本次没有保存成功，但本机核对信息暂时无法清理。请重试查询。');
        return false;
      }
      setFlaCharacterRecoveryCredential(null);
      setFlaCharacterOperationState('terminal');
      setStatus('本次角色没有保存成功，可以重新准备。');
      return true;
    }

    const current = editorProjectStore.getSnapshot();
    if (
      current?.projectRoot === credential.projectRoot &&
      current.project.id === credential.projectId
    ) {
      if (committedOutcome) {
        // The Project may already be open with unsaved edits. Only the last
        // acknowledged saved baseline can prove Main's result persisted; the
        // current in-memory Project must stay coherent but is never treated as
        // a saved result before it is written.
        const settlement = decideCommittedSettlementForOpenProject({
          credential,
          committedOutcome,
          saved: editorProjectStore.getSavedProjectSnapshot(),
          current,
          currentInstanceId: editorProjectStore.getProjectInstanceId(),
        });
        if (settlement.kind === 'keep') {
          setFlaCharacterOperationState('unknown');
          setStatus(committedSettlementMessage(settlement.reason));
          return false;
        }
      } else if (current.revision < credential.baseRevision + 1) {
        setFlaCharacterOperationState('safe-to-close');
        setStatus('Main 已确认角色保存，但当前编辑器快照仍旧。核对记录已保留；请稍后重新打开项目以载入已保存结果。');
        return false;
      }
      if (!clearPendingFlaCharacterCreateCredential(credential)) {
        setStatus('角色已保存，但本机核对信息暂时无法清理。请重试查询。');
        return false;
      }
      setFlaCharacterRecoveryCredential(null);
      setFlaCharacterOperationState('terminal');
      setRequestedPage('editor');
      setStatus('角色已保存，请在角色列表核对。');
      return true;
    }

    setBusy(true);
    try {
      const opened = await switchToProject(
        credential.projectRoot,
        '角色已保存，请在角色列表核对。',
        true,
      );
      if (!opened) return false;
      const reopened = editorProjectStore.getSnapshot();
      if (
        reopened?.projectRoot !== credential.projectRoot ||
        reopened.project.id !== credential.projectId
      ) {
        setStatus('重新打开的项目与本次已确认保存记录不匹配。保留核对信息并继续核查。');
        return false;
      }
      if (committedOutcome) {
        // A fresh open always starts its revision counter at 0, and Main
        // legitimately returns an identity-only COMMITTED receipt once any
        // later save changed the Project. Verify the created Character, its
        // default VoiceProfile, its Assets and Part links instead.
        const artifacts = verifyCommittedFlaCharacterArtifacts(
          committedOutcome,
          reopened.project,
        );
        if (artifacts !== 'complete') {
          setStatus(artifacts === 'absent'
            ? '保存已确认，但重新打开的项目中没有找到本次创建的角色、默认语音或资源。核对记录已保留；请复制编号后联系维护者核查，不要重新创建。'
            : '保存已确认，但本次创建的角色、语音、资源或部件关联已被修改，无法完整核对。核对记录已保留；请复制编号后联系维护者核查，不要重新创建。');
          return false;
        }
      } else if (reopened.revision < credential.baseRevision + 1) {
        setStatus('重新打开的项目与本次已确认保存记录不匹配。保留核对信息并继续核查。');
        return false;
      }
      if (!clearPendingFlaCharacterCreateCredential(credential)) {
        setStatus('角色已保存，但本机核对信息暂时无法清理。请重试查询。');
        return false;
      }
      setFlaCharacterRecoveryCredential(null);
      setFlaCharacterOperationState('terminal');
      return true;
    } catch (error) {
      setStatus(projectOpenErrorMessage(error));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const openProjectCenter = (): void => {
    if (blockSessionChangeDuringExport()) return;
    invalidateProductPreviewSession();
    setRequestedPage('project-center');
    setStatus('');
  };

  const returnToEditor = (): void => {
    if (!projectSnapshot) return;
    setRequestedPage('editor');
    setStatus('已返回编辑器，当前镜头与编辑状态保持不变。');
  };

  const openProjectFromChooser = async (): Promise<void> => {
    if (blockSessionChangeDuringExport()) return;
    setBusy(true);
    try {
      const response = await window.pandaStage.project.chooseDirectory();
      if (response.status === 'cancelled') {
        setStatus('');
        return;
      }
      const opened = await switchToProject(response.projectRoot);
      if (opened && session.getSnapshot().upgradeDestination)
        requestUpgrade();
    } catch (error) {
      setStatus(projectOpenErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const requestNewProject = (opener: HTMLButtonElement | null = null): void => {
    newProjectOpener.current = opener;
    setProjectTemplateMode(null);
    setNewProjectParentDirectoryTouched(false);
    setNewProjectNameTouched(false);
    setNewProjectStatus('');
    setNewProjectDialogOpen(true);
  };

  const cancelNewProject = (): void => {
    setNewProjectDialogOpen(false);
    setProjectTemplateMode(null);
    setNewProjectStatus('');
  };

  const cancelNewProjectDialog = (): void => {
    const operation = upgradeOperation.current;
    if (!operation) { cancelNewProject(); return; }
    if (operation.cancelled) return;
    operation.cancelled = true;
    setNewProjectStatus('正在取消，保留当前试改及原稿…');
    if (operation.dispatched) {
      void window.pandaStage.project.cancelUpgrade({ operationId: operation.id }).catch(() => {
        setNewProjectStatus('正在核对保存结果，请等待。');
      });
    }
  };

  const requestSaveTemplate = (): void => {
    requestNewProject();
    setProjectTemplateMode({ kind: 'save-template' });
    setNewProjectName('');
  };

  const requestSaveCopy = (): void => {
    if (blockSessionChangeDuringExport()) return;
    requestNewProject(fileMenuTrigger.current);
    setProjectTemplateMode({ kind: 'save-copy' });
    setNewProjectName('');
    setNewProjectStatus('');
  };

  type HistoricalCopyTarget = Pick<RecoveryProtectedCopyRequest, 'projectRoot' | 'projectId' | 'recoveryFilePath' | 'savedAtMs' | 'snapshotSha256'>;
  const targetOfHistoricalCopy = ({ projectRoot, projectId, recoveryFilePath, savedAtMs, snapshotSha256 }: HistoricalCopyTarget): HistoricalCopyTarget =>
    ({ projectRoot, projectId, recoveryFilePath, savedAtMs, snapshotSha256 });
  const findPendingHistoricalCopy = (target: HistoricalCopyTarget) =>
    [...pendingHistoricalCopies.current.values()].find(pending =>
      pending.projectRoot === target.projectRoot && pending.projectId === target.projectId &&
      pending.recoveryFilePath === target.recoveryFilePath && pending.savedAtMs === target.savedAtMs &&
      pending.snapshotSha256 === target.snapshotSha256);
  const requestHistoricalCopyTarget = (target: HistoricalCopyTarget): void => {
    if (blockSessionChangeDuringExport()) return;
    const pending = findPendingHistoricalCopy(target);
    requestNewProject();
    setProjectTemplateMode({ kind: 'save-recovery-copy', target });
    setNewProjectName(pending?.projectName ?? '');
    if (pending) {
      setNewProjectParentDirectory(pending.parentDirectory);
      setNewProjectStatus('上次结果未知，只能核对原副本，不会重复写入。');
    }
  };
  const requestHistoricalCopy = (version: NonNullable<RecoveryCandidate['protectedVersions']>[number]): void => {
    if (!recoveryCandidate || !version.snapshotSha256) return;
    requestHistoricalCopyTarget({ projectRoot: recoveryCandidate.projectRoot, projectId: recoveryCandidate.projectId,
      recoveryFilePath: version.recoveryFilePath, savedAtMs: version.savedAtMs, snapshotSha256: version.snapshotSha256 });
  };

  const requestProjectHandoff = (): void => {
    if (blockSessionChangeDuringExport()) return;
    requestNewProject(page === 'editor' ? fileMenuTrigger.current
      : document.activeElement instanceof HTMLButtonElement ? document.activeElement : null);
    setProjectTemplateMode({ kind: 'handoff' });
  };

  const requestCreateFromTemplate = async (): Promise<void> => {
    if (blockSessionChangeDuringExport()) return;
    setBusy(true);
    try {
      const response = await window.pandaStage.project.chooseDirectory();
      if (response.status === 'cancelled') return;
      if (!response.projectRoot.replace(/[\\/]+$/u, '').toLowerCase().endsWith(PROJECT_TEMPLATE_EXTENSION)) {
        setStatus('请选择 Panda Stage 模板文件夹。');
        return;
      }
      const inspected = await window.pandaStage.project.inspectTemplate({
        templateRoot: response.projectRoot,
      });
      if (!inspected.ok) {
        setStatus(
          inspected.error.code === 'INVALID_TEMPLATE'
            ? inspected.error.message
            : '无法读取模板，请选择有效的 Panda Stage 模板。',
        );
        return;
      }
      requestNewProject();
      if (inspected.value.series?.kind === 'template') {
        const nonActorSlots = new Set(inspected.value.series.spec.slots.filter(slot => slot.kind !== 'actor').map(slot => slot.id));
        setEpisodeInput(previous => ({ ...previous, resourceMode: undefined,
          bindings: Object.fromEntries(Object.entries(previous.bindings ?? {}).filter(([id]) => nonActorSlots.has(id))) }));
      }
      setProjectTemplateMode({
        kind: 'from-template',
        templateRoot: response.projectRoot,
        summary: inspected.value,
      });
      setNewProjectName('');
      setStatus('');
    } catch {
      setStatus('无法选择模板文件夹，请重试。');
    } finally {
      setBusy(false);
    }
  };

  const chooseNewProjectParentDirectory = async (): Promise<void> => {
    setBusy(true);
    try {
      const response = await window.pandaStage.project.chooseDirectory();
      if (response.status === 'cancelled') {
        setNewProjectStatus('已取消选择，存放文件夹保持不变。');
        return;
      }
      // The shared directory picker returns the chosen folder in `projectRoot`.
      // For creation that folder is only the parent: the Main Process appends
      // the project directory name and performs the join.
      setNewProjectParentDirectory(response.projectRoot);
      setNewProjectStatus(projectTemplateMode ? '' : '已选择存放文件夹，请填写项目名称。');
    } catch (error) {
      setNewProjectStatus(
        error instanceof Error
          ? `无法选择存放文件夹：${error.message}`
          : '无法选择存放文件夹，请稍后重试。',
      );
    } finally {
      setBusy(false);
    }
  };

  const createProject = async (): Promise<void> => {
    if (blockSessionChangeDuringExport()) return;
    const parentDirectory = newProjectParentDirectory.trim();
    const projectName = newProjectName.trim();
    const validation = validateNewProjectInput(parentDirectory, projectName);
    if (!validation.valid) {
      setNewProjectParentDirectoryTouched(true);
      setNewProjectNameTouched(true);
      setNewProjectStatus(
        validation.parentDirectory.valid
          ? validation.projectName.message
          : validation.parentDirectory.message,
      );
      return;
    }
    if (upgradeOperation.current) return;
    const operation = projectTemplateMode?.kind === 'upgrade'
      ? { id: crypto.randomUUID(), cancelled: false, dispatched: false } : null;
    upgradeOperation.current = operation;
    setBusy(true);
    try {
      if (projectTemplateMode?.kind === 'save-recovery-copy') {
        const pending = findPendingHistoricalCopy(projectTemplateMode.target);
        const command: RecoveryProtectedCopyRequest = pending ? { ...pending, action: 'inspect' } : {
          ...projectTemplateMode.target, parentDirectory, projectName, operationId: crypto.randomUUID(), action: 'copy',
        };
        pendingHistoricalCopies.current.set(command.operationId, command);
        setNewProjectStatus(pending ? '正在核对原副本…' : '正在核对旧稿素材并保存独立副本…');
        try {
          const response = await window.pandaStage.recovery.copyProtected(command);
          if (!response.ok) {
            // Explicit rejection of a first write is distinct from an unknown reconciliation.
            if (!pending && !response.outcomeUnknown) pendingHistoricalCopies.current.delete(command.operationId);
            setNewProjectStatus(response.error.message);
            return;
          }
          pendingHistoricalCopies.current.delete(command.operationId);
          cancelNewProject();
          setStatus(`历史独立副本“${response.value.project.name}”已保存，原项目保持不变。`);
        } catch {
          setNewProjectStatus('历史副本结果未知，请核对原副本（不会重写）。');
        }
        return;
      }
      if (projectTemplateMode?.kind === 'save-template') {
        setNewProjectStatus('正在保存模板…');
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) {
          setNewProjectStatus('请先打开要保存为模板的工程。');
          return;
        }
        const synced = await session.syncAutosave(snapshot);
        if (synced && !synced.ok) {
          setNewProjectStatus(synced.error.message);
          return;
        }
        const response = await window.pandaStage.project.saveTemplate({
          projectRoot: snapshot.projectRoot,
          project: snapshot.project,
          revision: snapshot.revision,
          parentDirectory,
          templateName: projectName,
          ...(seriesTemplateInput ? { series: seriesTemplateInput } : {}),
        });
        if (!response.ok) {
          const message = response.error.code === 'PROJECT_ALREADY_EXISTS'
            ? '该文件夹已存在同名模板，请更换名称。'
            : response.error.code === 'PROJECT_SAVE_STALE_REVISION'
              ? '项目已有更新，请重试以保存最新内容。'
              : '无法保存模板，请检查项目和存放文件夹后重试。';
          setNewProjectStatus(message);
          return;
        }
        cancelNewProject();
        setNewProjectName('');
        setStatus('模板已保存。');
        return;
      }
      if (projectTemplateMode?.kind === 'save-copy' || projectTemplateMode?.kind === 'upgrade') {
        const upgrade = projectTemplateMode.kind === 'upgrade' ? projectTemplateMode : null;
        setNewProjectStatus(upgrade ? '正在保存新版…' : '正在保存工程副本…');
        const snapshot = editorProjectStore.getSnapshot();
        const openInstanceId = editorProjectStore.getProjectInstanceId();
        if (!snapshot || openInstanceId === null) {
          setNewProjectStatus('请先打开要保存副本的工程。');
          return;
        }
        const synced = await session.syncAutosave(snapshot);
        if (synced && !synced.ok) {
          setNewProjectStatus(synced.error.message);
          return;
        }
        const current = editorProjectStore.getSnapshot();
        if (
          !current ||
          current.projectRoot !== snapshot.projectRoot ||
          current.project.id !== snapshot.project.id ||
          editorProjectStore.getProjectInstanceId() !== openInstanceId
        ) {
          setNewProjectStatus('工程会话已变化，请重新确认保存副本。');
          return;
        }
        if (upgrade && (upgrade.instance !== openInstanceId || upgrade.version !== session.getSnapshot().upgradeSourceVersion)) {
          setNewProjectStatus('原稿已变化，请重新核对。');
          return;
        }
        upgrade?.switchAfter?.check();
        if (operation?.cancelled) { cancelNewProject(); return; }
        if (operation) operation.dispatched = true;
        const response = await window.pandaStage.project.saveCopy({
          ...(upgrade && operation && { upgradeSourceVersion: upgrade.version, upgradeOperationId: operation.id }),
          projectRoot: current.projectRoot,
          project: current.project,
          revision: current.revision,
          openInstanceId,
          parentDirectory,
          projectName,
        });
        if (!response.ok) {
          if (operation?.cancelled) {
            // Do not treat a failed/unknown publication as a successful upgrade.
            cancelNewProject();
            setStatus(response.error.message);
            return;
          }
          setNewProjectStatus(
            response.error.code === 'PROJECT_ALREADY_EXISTS'
              ? '该文件夹已存在同名项目，请更换名称。'
              : response.error.code === 'PROJECT_SAVE_STALE_REVISION'
                ? '工程会话或版本已变化，请重新确认保存副本。'
                : response.error.code === 'INVALID_PROJECT_ROOT'
                  ? '工程副本不能保存在源工程文件夹内，请选择其他存放文件夹。'
                  : `无法保存工程副本：${response.error.message}`,
          );
          return;
        }
        cancelNewProject();
        setNewProjectName('');
        setNewProjectParentDirectoryTouched(false);
        setNewProjectNameTouched(false);
        if (upgrade) {
          try {
            const opened = await switchToProject(response.value.projectRoot, '新版已保存，原稿保持不变。', false, {
              check: () => { editorProjectStore.assertSnapshotCurrent({ snapshot: current, projectInstanceId: openInstanceId,
                onStale: () => new Error('原稿已变化，请核对新版。') }); },
              publishedUpgrade: { projectRoot: response.value.projectRoot, sourceVersion: upgrade.version },
            });
            if (!opened) setStatus('新版已保存，暂未切换。请稍后打开新版。');
            else if (upgrade.switchAfter && !operation?.cancelled) {
              const next = upgrade.switchAfter;
              const savedInstance = editorProjectStore.getProjectInstanceId();
              const check = () => {
                const saved = editorProjectStore.getSnapshot();
                if (!saved || saved.dirty || saved.projectRoot !== response.value.projectRoot ||
                    savedInstance !== editorProjectStore.getProjectInstanceId()) throw Error('新版已变化，请重新切换。');
              };
              if (!await resumeTrialSwitch(next, { check })) setStatus('新版已保存，暂未切换。');
            }
            else if (upgrade.closeAfter && !operation?.cancelled)
              await finishCloseProject('save-and-close', true);
            else if (upgrade.resumeImport && !operation?.cancelled) {
              const instance = editorProjectStore.getProjectInstanceId();
              const kind = upgrade.resumeImport;
              requestAnimationFrame(() => {
                if (instance === editorProjectStore.getProjectInstanceId() &&
                    editorProjectStore.getSnapshot()?.projectRoot === response.value.projectRoot)
                  resourceCommands.current?.importAssets(kind);
              });
            }
          } catch { setStatus('新版已保存，未能自动切换。请核对当前编辑后打开新版。'); }
          if (response.value.upgradeRecentFailed)
            setStatus(`新版已保存至 ${response.value.projectRoot}。最近项目列表更新失败，可直接打开该目录。`);
        } else {
          if (conflictInstance === openInstanceId) setProtectedCopy({ snapshot: current, copy: response.value });
          setStatus(`已保存工程副本“${response.value.project.name}”。`);
        }
        return;
      }
      if (projectTemplateMode?.kind === 'from-template') setNewProjectStatus('正在从模板创建工程…');
      const seriesBase = projectTemplateMode?.kind === 'from-template' ? projectTemplateMode.summary.series : undefined;
      const episode = seriesBase?.kind === 'template' ? { ...episodeInput, episodeId: crypto.randomUUID(),
        operationId: crypto.randomUUID(), templateVersionId: seriesBase.spec.versionId } : undefined;
      const response = await window.pandaStage.project.createAt({
        parentDirectory,
        projectName,
        metadata: { name: projectName },
        ...(episode ? { seriesEpisode: episode } : {}),
        ...(projectTemplateMode?.kind === 'from-template' ? { templateRoot: projectTemplateMode.templateRoot } : {}),
      });
      if (!response.ok) {
        setNewProjectStatus(projectCreateErrorMessage(response.error));
        return;
      }
      try {
        if (!await switchToProject(
          response.value.projectRoot,
          '新项目已创建并打开，暂无未保存更改。',
        )) return;
      } catch (error) {
        setNewProjectStatus(
          `项目已创建，但无法自动打开：${projectOpenErrorMessage(error)}`,
        );
        return;
      }
      setNewProjectDialogOpen(false);
      setProjectTemplateMode(null);
      setNewProjectName('');
      setNewProjectParentDirectoryTouched(false);
      setNewProjectNameTouched(false);
      setNewProjectStatus('');
    } catch (error) {
      setNewProjectStatus(projectTemplateMode?.kind === 'save-template'
        ? '无法保存模板，请检查项目和存放文件夹后重试。'
        : projectTemplateMode?.kind === 'save-copy'
          ? '无法保存工程副本，请检查项目和存放文件夹后重试。'
          : projectCreateErrorMessage(error));
    } finally {
      if (upgradeOperation.current === operation) upgradeOperation.current = null;
      setBusy(false);
    }
  };

  const timelineAuditionStop = useRef<(() => void) | null>(null);
  const editorPlaybackAvailable = !productPreviewOpen && !busy && !assemblyActive && !characterFloatMode &&
    !closeConfirmOpen && !newProjectDialogOpen && !exportQueueOpen && !performanceNotesOpen && !exportOptionsOpen &&
    (panelVisibility.stage !== false || panelVisibility.timeline !== false);
  const editorPlayback = useEditorPlayback(projectSnapshot,
    projectSnapshot?.project.shots.find(shot => shot.id === currentShotId),
    openInstanceId, editorPlaybackAvailable, timelineAuditionStop);
  const editorPlaybackActive = editorPlayback.status !== 'idle';
  const visibleAnimationCurveDraft = editorPlaybackActive ? null : animationCurveDraft ?? (panelVisibility.curve ? dockedCurveDraft : null);
  const openProductPreview = (): void => {
    if (productPreviewOpenRef.current) return;
    editorPlayback.stop();
    timelineAuditionStop.current?.();
    cancelProductPreviewFocusRestore();
    const sessionId = productPreviewSessionRef.current + 1;
    productPreviewSessionRef.current = sessionId;
    productPreviewOpenRef.current = true;
    const identity = currentProjectIdentityRef.current;
    const activeElement = document.activeElement;
    productPreviewOpenerRef.current =
      identity &&
      activeElement instanceof HTMLElement &&
      activeElement.tabIndex >= 0
        ? {
            element: activeElement,
            projectId: identity.projectId,
            projectRoot: identity.projectRoot,
            sessionId,
          }
        : null;
    setProductPreviewSurfaceActive(false);
    setProductPreviewOpen(true);
  };

  const openDraftPreview = (draft: Project, startMs = 0, fullProject = false, paused = false): void => {
    const shotId = shotStore.getCurrentShotId();
    if (fullProject && shotId) {
      openGenesisPreview.current(draft, shotId, 'project', {
        width: draft.width, height: draft.height, fit: 'contain', startTimeMs: startMs,
      });
      return;
    }
    if (productPreviewOpenRef.current) return;
    const activeShot = draft.shots.find((shot) => shot.id === shotStore.getCurrentShotId());
    if (!activeShot) return;
    draftPreviewTime.current = startMs;
    draftPreviewPaused.current = paused;
    draftPreviewRange.current = 'shot';
    draftPreviewGeometry.current = undefined;
    setProductPreviewDraft({ ...draft, shots: [activeShot] });
    openProductPreview();
  };

  const openGenesisPreview = useRef<GenesisScriptActions['preview']>(() => false);
  openGenesisPreview.current = (draft, shotId, range = 'shot', geometry) => {
    const switching = productPreviewOpenRef.current;
    if (switching && liveEditorialPreviewSource.current) return false;
    if (switching && !genesisPreviewShotRef.current || !draft.shots.some(shot => shot.id === shotId)) return false;
    if (switching) {
      const sessionId = ++productPreviewSessionRef.current;
      if (productPreviewOpenerRef.current) productPreviewOpenerRef.current.sessionId = sessionId;
      setProductPreviewSurfaceActive(false);
    }
    draftPreviewTime.current = geometry?.startTimeMs ?? 0;
    draftSceneCutEditor.current = geometry?.sceneCutEdits === 'saved-version'
      ? createPreviewSceneCutEditor(editorProjectStore, draft) : undefined;
    draftPreviewPaused.current = geometry?.startPaused === true;
    draftPreviewRange.current = range;
    draftPreviewGeometry.current = geometry;
    genesisPreviewShotRef.current = shotId;
    setProductPreviewDraft(draft);
    openProductPreview();
    return true;
  };
  const openVerifiedLiveEditorialPreview = (sourceProject: Project, shotId: string, startTimeMs: number, draft = sourceProject,
    range: 'project' | 'shot' = 'project', takeAudition?: import('../features/shots/GenesisScriptContext').EditorialPreviewGeometry['takeAudition'], soundAudition?: EditorialPreviewGeometry['soundAudition'], validateSoundAudition?: EditorialPreviewGeometry['validateSoundAudition']): boolean => {
    const source = editorProjectStore.getSnapshot();
    const instanceId = editorProjectStore.getProjectInstanceId();
    if (!source || source.project !== sourceProject || draft.id !== sourceProject.id || instanceId === null || productPreviewOpenRef.current) return false;
    liveEditorialPreviewSource.current = {
      projectRoot: source.projectRoot, projectId: draft.id, revision: source.revision, instanceId,
    };
    if (!openGenesisPreview.current(draft, shotId, range, { width: draft.width, height: draft.height, fit: 'contain', startTimeMs, takeAudition, soundAudition, validateSoundAudition })) {
      liveEditorialPreviewSource.current = undefined;
      return false;
    }
    draftPreviewPaused.current = true;
    return true;
  };

  const openApprovedArtworkShotPreview = ({ source, instanceId, draft, shotId, image }: ApprovedArtworkShotPreview): boolean => {
    const current = editorProjectStore.getSnapshot();
    if (current !== source || instanceId !== editorProjectStore.getProjectInstanceId() ||
        productPreviewOpenRef.current || draft.id !== source.project.id ||
        draft.shots.length !== 1 || draft.shots[0]?.id !== shotId ||
        !openGenesisPreview.current(draft, shotId, 'shot')) return false;
    liveEditorialPreviewSource.current = {
      projectRoot: source.projectRoot, projectId: source.project.id, revision: source.revision, instanceId,
    };
    draftPreviewPaused.current = true;
    setApprovedArtworkPreviewMedia({
      audio: { getAudioInfo: request => window.pandaStage.assets.getAudioInfo(request), readAudio: request => window.pandaStage.assets.readAudio(request) },
      image, missingAudioOrVideo: false,
    });
    return true;
  };

  const openSavedRoughCutAppearance = async (target: SavedSeriesScene) => {
    const original = editorProjectStore.getSnapshot();
    const originalInstance = editorProjectStore.getProjectInstanceId();
    const check = () => {
      if (original?.dirty || editorProjectStore.getSnapshot() !== original ||
          editorProjectStore.getProjectInstanceId() !== originalInstance || productPreviewOpenRef.current) {
        throw new Error('请先结束预览并手动保存编辑；已变动的工程不会被定位操作替换。');
      }
    };
    try {
      check();
      cancelNewProject();
      const opened = await switchToRecentProject(target.projectRoot, target.projectId, {
        check,
        verifyOpened: (projectRoot, project) => {
          if (!resolveSavedSeriesScene({ project, projectRoot, dirty: false }, target)) {
            throw new Error('保存版本、出镜或演法已变化，未定位；请重新核对粗剪。');
          }
        },
      });
      if (opened.status !== 'opened') {
        if (opened.status === 'blocked') setStatus(opened.message);
        return;
      }
      const current = editorProjectStore.getSnapshot();
      const position = current && resolveSavedSeriesScene(current, target);
      if (!current || !position || !openVerifiedLiveEditorialPreview(current.project, target.shotId, position.projectTimeMs, position.previewProject)) {
        setStatus('保存版本、出镜或演法已变化，未定位；请重新核对粗剪。');
      }
    } catch (error) {
      setStatus(projectOpenErrorMessage(error));
      if (original?.dirty) setNewProjectStatus('请先手动保存编辑，再定位已保存粗剪。');
    }
  };

  const genesisScriptActions = useMemo<GenesisScriptActions | null>(() =>
    typeof window.pandaStage?.assets?.planGenesisScript === 'function' ? {
      previewOpen: productPreviewOpen,
      async plan(request) {
        return window.pandaStage.assets.planGenesisScript(request);
      },
      async compare(request) {
        session.assertNoControllerTransition();
        return window.pandaStage.assets.compareGenesisScript(request);
      },
      async commit(request, label, present, settled) {
        session.assertNoControllerTransition();
        return genesisCreate.startScript(request, async snapshot => {
          const response = await session.syncAutosave(snapshot);
          if (response && !response.ok) throw new Error(response.error.message);
          session.assertNoControllerTransition();
        }, payload => window.pandaStage.assets.commitGenesisScript(payload),
        label, (id, project) => !productPreviewOpenRef.current && present(id, project),
        result => dialoguePerformanceLinkStore.capture(result.project.id, result.performanceLinks, result.project), settled);
      },
      reconcile: token => genesisCreate.query(token),
      async chooseAppearance(request) {
        session.assertNoControllerTransition();
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot || snapshot.project !== request.project || snapshot.revision !== request.baseRevision) {
          throw new Error('工程已变化，请重新打开换源。');
        }
        const response = await session.syncAutosave(snapshot);
        if (response && !response.ok) throw new Error(response.error.message);
        session.assertNoControllerTransition();
        return window.pandaStage.projectResourceImport.chooseSource(request);
      },
      async applyAppearance(request) {
        session.assertNoControllerTransition();
        return genesisCreate.startAppearance(request, async snapshot => {
          const response = await session.syncAutosave(snapshot);
          if (response && !response.ok) throw new Error(response.error.message);
          session.assertNoControllerTransition();
        }, payload => window.pandaStage.projectResourceImport.applyAppearance(payload));
      },
      async planFolderRelink(request) {
        session.assertNoControllerTransition();
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot || snapshot.projectRoot !== request.projectRoot || snapshot.revision !== request.revision ||
            editorProjectStore.getProjectInstanceId() !== request.openInstanceId) throw Error('工程已变化，请重新检查。');
        const response = await session.syncAutosave(snapshot);
        if (response && !response.ok) throw Error(response.error.message);
        session.assertNoControllerTransition();
        return window.pandaStage.assets.assetFolderRelinkPlan(request);
      },
      async applyFolderRelink(request) {
        session.assertNoControllerTransition();
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot || snapshot.projectRoot !== request.projectRoot || snapshot.revision !== request.revision ||
            editorProjectStore.getProjectInstanceId() !== request.openInstanceId) throw Error('工程已变化，请重新检查。');
        const response = await session.syncAutosave(snapshot);
        if (response && !response.ok) throw Error(response.error.message);
        session.assertNoControllerTransition();
        return window.pandaStage.assets.assetFolderRelinkApply(request);
      },
      async restoreAsset(request) {
        session.assertNoControllerTransition();
        return genesisCreate.startAppearance(request, async snapshot => {
          const response = await session.syncAutosave(snapshot);
          if (response && !response.ok) throw new Error(response.error.message);
          session.assertNoControllerTransition();
        }, payload => window.pandaStage.assets.genesisRestore(payload), '恢复项目素材', '素材已恢复。');
      },
      async planVisual(request) {
        return window.pandaStage.assets.planGenesisVisual(request);
      },
      async commitVisual(request) {
        session.assertNoControllerTransition();
        return genesisCreate.startVisual(request, async snapshot => {
          const response = await session.syncAutosave(snapshot);
          if (response && !response.ok) throw new Error(response.error.message);
          session.assertNoControllerTransition();
        }, payload => window.pandaStage.assets.commitGenesisVisual(payload));
      },
      preview: (draft, shotId, range, geometry) => geometry?.readOnlySource
        ? openVerifiedLiveEditorialPreview(geometry.readOnlySource, shotId, geometry.startTimeMs ?? 0, draft, range, geometry.takeAudition, geometry.soundAudition, geometry.validateSoundAudition)
        : openGenesisPreview.current(draft, shotId, range, geometry),
    } : null, [genesisCreate, session, productPreviewOpen]);
  const closeCreativeDraft = () => {
    clearCreativeStagePick();
    setBuiltinActionDraft(null);
    setCreativeTool(null);
    setStaticArrayDraft(null);
    setDynamicToolGuide(undefined);
    setCurveMotionStageDraft(null);
  };
  const requestStagePick = (...[kind, apply, timelineLayerId]: [...Parameters<RequestStagePick>, string?]) => {
    const scope = currentActionScope();
    if (!scope) return;
    const targets = timelineLayerId ? [timelineLayerId] : creativeTool ? [creativeTool.layerId] : builtinActionDraft?.layerIds ?? [];
    const hasLiveTarget = () => hasEditableCreativeTarget(
      editorProjectStore.getSnapshot()?.project.shots.find(({ id }) => id === scope.shotId), targets,
    );
    if (!hasLiveTarget()) return;
    workbench.current?.show('stage');
    const token = ++pickSerial.current;
    setCreativeStagePick({ kind, timelineTarget: timelineLayerId ? { ...scope, layerId: timelineLayerId } : undefined, accept: (hit) => {
      const now = currentActionScope();
      if (pickSerial.current !== token || now?.shotId !== scope.shotId || now.instanceId !== scope.instanceId ||
        !hasLiveTarget()) return;
      if (kind === 'layer' && !hit.layerId) return;
      pickSerial.current++;
      setCreativeStagePick(null);
      apply(hit);
    } });
  };
  const actionEnvironment = (layerId?: string, startMs?: number) => {
    const snapshot = editorProjectStore.getSnapshot();
    const scope = currentActionScope();
    const shot = snapshot && scope ? snapshot.project.shots.find(({ id }) => id === scope.shotId) : undefined;
    if (!snapshot || !scope || !shot || editorPlaybackActive || productPreviewOpenRef.current || assemblyActive || characterFloatMode) return;
    const layerIds = layerId ? [layerId] : selectionStore.getSelectedLayerIds();
    const playhead = startMs ?? timelineUiStore.getSnapshot().currentTimeMs;
    const timeMs = Math.max(0, Math.min(shot.durationMs - 1, Math.round(playhead)));
    return { snapshot, shot, scope, layerIds, timeMs };
  };
  const openBuiltinAction = (presetId: ActionPresetId, layerId?: string, startMs?: number) => {
    const environment = actionEnvironment(layerId, startMs);
    if (!environment || !hasEditableCreativeTarget(environment.shot, environment.layerIds)) return false;
    closeCreativeDraft();
    setBuiltinActionDraft({ ...environment.scope, token: ++actionDraftSerial.current, presetId,
      layerIds: [...environment.layerIds], startMs: environment.timeMs });
    workbench.current?.show('props');
    rightWorkspace.current?.closeForPropertyFocus();
    return true;
  };
  const openCreativeTool = (tool: CreativeToolId, layerId?: string): boolean => {
    const target = actionEnvironment(layerId ?? selectionStore.getSelectedLayerId() ?? undefined);
    const layer = target?.shot.layers.find(({ id }) => id === target.layerIds[0]);
    if (!target || !layer || layer.locked || layer.id === target.shot.backgroundLayerId || layer.source.kind === 'control') {
      setStatus('请先选中一个适用的可编辑图层。');
      return false;
    }
    closeCreativeDraft();
    setCreativeTool({ ...target.scope, token: ++actionDraftSerial.current, tool, layerId: layer.id, startMs: target.timeMs });
    workbench.current?.show('props');
    rightWorkspace.current?.closeForPropertyFocus();
    return true;
  };
  const creativeToolShot = creativeTool && creativeTool.instanceId === openInstanceId && creativeTool.shotId === currentShotId
    ? projectSnapshot?.project.shots.find(({ id }) => id === creativeTool.shotId) : undefined;
  const creativeToolLayer = creativeToolShot?.layers.find(({ id }) => id === creativeTool?.layerId);
  const creativeToolSuspended = panelVisibility.props === false || productPreviewOpen || editorPlaybackActive ||
    assemblyActive || Boolean(characterFloatMode);
  useEffect(() => {
    if (!creativeTool || creativeToolLayer) return;
    pickSerial.current++;
    setCreativeStagePick(null);
    setStaticArrayDraft(null);
    setDynamicToolGuide(undefined);
    setCurveMotionStageDraft(null);
    setCreativeTool(null);
  }, [creativeTool, creativeToolLayer]);
  const runBuiltinFromLibrary = (presetId: ActionPresetId, preview: boolean): string | undefined => {
    const environment = actionEnvironment();
    if (!environment) return '当前不能应用动作。';
    const { snapshot, shot, scope, timeMs } = environment;
    const preset = getActionPreset(presetId);
    const preferred = environment.layerIds.length ? environment.layerIds : preview ? shot.layers.filter((layer) =>
      layer.id !== shot.backgroundLayerId && !layer.locked && layer.source.kind !== 'control' &&
      (!preset.requiresCharacter || layer.source.kind === 'character')).slice(0, 1).map(({ id }) => id) : [];
    if (!preferred.length) return '请先选择适用的图层。';
    const sample = shot.layers.find(({ id }) => id === preferred[0]);
    const result = (preview ? actionPresetStore.previewBatch : actionPresetStore.applyBatch).call(actionPresetStore, {
      ...{ shotId: scope.shotId, projectInstanceId: scope.instanceId }, layerIds: preferred, presetId,
      params: {
        startMs: timeMs,
        ...(presetId === 'move-to' && sample ? { targetX: sample.x + 80, targetY: sample.y } : {}),
        ...(presetId === 'expression-switch' ? { expressionId: actionExpressions(snapshot.project, shot, preferred)[0]?.id } : {}),
      },
    });
    if (preview && result.ok && result.project) openDraftPreview(result.project, timeMs);
    const messages = [...(result.errors ?? []), ...result.skipped.map(({ name, reason }) => `${name}：${reason}`)];
    return messages.length > 0
      ? messages.reduce((left, right) => `${left}；${right}`)
      : !result.ok ? '没有可用的动作目标。' : undefined;
  };
  const builtinDraftShot = builtinActionDraft && builtinActionDraft.instanceId === openInstanceId &&
    builtinActionDraft.shotId === currentShotId
    ? projectSnapshot?.project.shots.find(({ id }) => id === builtinActionDraft.shotId) : undefined;
  const builtinDraftLive = Boolean(builtinDraftShot?.layers.some(({ id }) => builtinActionDraft?.layerIds.includes(id)));
  useEffect(() => {
    if (!builtinActionDraft || builtinDraftLive) return;
    pickSerial.current++;
    setCreativeStagePick(null);
    setBuiltinActionDraft(null);
  }, [builtinActionDraft, builtinDraftLive]);
  useEffect(() => {
    if (!builtinActionDraft && !creativeTool) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || productPreviewOpenRef.current) return;
      pickSerial.current++;
      if (creativeStagePick) setCreativeStagePick(null);
      else {
        if (creativeToolSuspended || !rightWorkspace.current?.focusToolsOnEscape()) return;
        setBuiltinActionDraft(null);
        setCreativeTool(null);
        setStaticArrayDraft(null);
        setDynamicToolGuide(undefined);
        setCurveMotionStageDraft(null);
      }
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [builtinActionDraft, creativeStagePick, creativeTool, creativeToolSuspended]);
  const timelinePick = creativeStagePick?.timelineTarget;
  const canUseCreativeStagePick = timelinePick
    ? !editorPlaybackActive && !productPreviewOpen && !assemblyActive && !characterFloatMode &&
      panelVisibility.timeline !== false && selectionStore.getSelectedLayerId() === timelinePick.layerId && timelinePick.shotId === currentShotId && timelinePick.instanceId === openInstanceId &&
      hasEditableCreativeTarget(projectSnapshot?.project.shots.find(row => row.id === currentShotId), [timelinePick.layerId])
    : !creativeToolSuspended && (creativeTool ? hasEditableCreativeTarget(creativeToolShot, [creativeTool.layerId])
      : hasEditableCreativeTarget(builtinDraftShot, builtinActionDraft?.layerIds ?? []));
  useEffect(() => {
    if (!creativeStagePick || canUseCreativeStagePick) return;
    clearCreativeStagePick();
  }, [canUseCreativeStagePick, clearCreativeStagePick, creativeStagePick]);
  const actionWorkbench: ActionWorkbench = {
    openLibrary: () => {
      workbench.current?.show('assets');
      resourceCommands.current?.openActionLibrary();
    },
    openCharacterAppearance: target => {
      workbench.current?.show('assets');
      resourceCommands.current?.openCharacterAppearance(target);
    },
    openPreset: openBuiltinAction,
    openTool: openCreativeTool,
    previewPreset: (presetId) => runBuiltinFromLibrary(presetId, true),
    quickApply: (presetId) => runBuiltinFromLibrary(presetId, false),
    stagePick: canUseCreativeStagePick && panelVisibility.stage !== false ? creativeStagePick : null,
  };

  const startCandidateExport = async (candidate: {
    attemptId: string;
    snapshotId: string;
    projectRoot: string;
    projectId: string;
    openInstanceId: number;
    fileName: string;
    durationMs: number;
    cameraMode: 'static' | 'speaker-focus';
    pngSequence?: PngSequenceOptions;
  }, reuseSnapshot = false): Promise<void> => {
    if (['starting', 'running', 'cancelling'].includes(exportTaskRef.current.status)) {
      return;
    }
    exportJobIdRef.current = null;
    setExportTaskState({
      status: 'starting',
      attemptId: candidate.attemptId,
      snapshotId: candidate.snapshotId,
      projectRoot: candidate.projectRoot,
      projectId: candidate.projectId,
      openInstanceId: candidate.openInstanceId,
      fileName: candidate.fileName,
      durationMs: candidate.durationMs,
      cameraMode: candidate.cameraMode,
      pngSequence: candidate.pngSequence,
      completedFrames: 0,
      totalFrames: 0,
      issues: [],
    });
    try {
      const response = await window.pandaStage.export.startFormal(
        candidate.snapshotId,
        reuseSnapshot,
      );
      exportJobIdRef.current = response.jobId;
      setExportTaskState({
        status: 'running',
        attemptId: candidate.attemptId,
        jobId: response.jobId,
        snapshotId: candidate.snapshotId,
        projectRoot: candidate.projectRoot,
        projectId: candidate.projectId,
        openInstanceId: candidate.openInstanceId,
        fileName: candidate.fileName,
        durationMs: candidate.durationMs,
        cameraMode: candidate.cameraMode,
        pngSequence: candidate.pngSequence,
        completedFrames: 0,
        totalFrames: 0,
        issues: [],
      });
      const latest = latestExportUpdatesRef.current.get(response.jobId);
      if (latest) {
        setExportTaskState(
          applyExportJobUpdate(exportTaskRef.current, latest),
        );
      }
    } catch (error) {
      setExportTaskState({
        status: 'failed',
        attemptId: candidate.attemptId,
        snapshotId: candidate.snapshotId,
        projectRoot: candidate.projectRoot,
        projectId: candidate.projectId,
        openInstanceId: candidate.openInstanceId,
        fileName: candidate.fileName,
        durationMs: candidate.durationMs,
        cameraMode: candidate.cameraMode,
        pngSequence: candidate.pngSequence,
        completedFrames: 0,
        totalFrames: 0,
        message: safeExportFailureMessage(error),
        issues: [],
      });
    }
  };

  const beginFormalExportFlow = async (pngSequence?: PngSequenceOptions, configured?: ExportPreferences, scope?: ExportScope, output?: ExportOutputConfiguration, enqueue?: EditorDelivery, checkProduction = false, composition?: CompositionExportSelection): Promise<void> => {
    if (exportTaskIsActive(exportTaskRef.current)) {
      setExportSurfaceOpen(true);
      return;
    }
    const initial = editorProjectStore.getSnapshot();
    const initialInstanceId = editorProjectStore.getProjectInstanceId();
    if (!initial || initialInstanceId === null) return;

    const viewed = screening.current;
    screening.current = null;
    const matchingView = viewed && !composition && !pngSequence && !enqueue?.actorBatch && configured?.format === 'mp4' &&
      (scope?.kind === 'shot' ? scope.shotId === viewed.shotId : scope?.kind === 'project' && !viewed.shotId) ? viewed : null;
    if (viewed && (viewed.instance !== initialInstanceId || viewed.snapshot.projectRoot !== initial.projectRoot ||
      viewed.snapshot.project.id !== initial.project.id)) {
      setStatus('审片工程已切换，请重新审片。');
      return;
    }
    const outputPreferences = configured ?? initial.project.exportPreferences;
    const previousTask = exportTaskRef.current;
    exportJobIdRef.current = null;
    setExportSurfaceOpen(true);
    setExportTaskState({
      ...previousTask,
      status: 'selecting',
      projectRoot: initial.projectRoot,
      pngSequence,
      outputPath: undefined,
      incomplete: undefined,
      message: undefined,
      issues: [],
    });
    try {
      const selection = await window.pandaStage.exportPreparation.selectOutput({
        projectRoot: initial.projectRoot,
        projectId: initial.project.id,
        projectName: scope?.kind === 'shot'
          ? initial.project.shots.find(shot => shot.id === scope.shotId)?.name ?? initial.project.name
          : initial.project.name,
        openInstanceId: initialInstanceId,
        ...(pngSequence ? { pngSequence } : {}),
        ...(!pngSequence && (
          outputPreferences?.format === 'webm' ||
          outputPreferences?.format === 'gif'
        ) ? { videoFormat: outputPreferences.format } : {}),
      });
      if (selection.status === 'cancelled') {
        setExportTaskState(previousTask);
        exportJobIdRef.current = previousTask.jobId ?? null;
        setExportSurfaceOpen(previousTask.status !== 'idle');
        return;
      }
      if (selection.status === 'blocked') {
        setExportTaskState({
          ...previousTask,
          status: 'failed',
          projectRoot: initial.projectRoot,
          message: selection.issue.problem,
          issues: [selection.issue],
        });
        return;
      }

      const attemptId = crypto.randomUUID();
      const captured = editorProjectStore.getSnapshot();
      const capturedInstanceId = editorProjectStore.getProjectInstanceId();
      if (
        !captured ||
        capturedInstanceId !== initialInstanceId ||
        captured.projectRoot !== initial.projectRoot ||
        captured.project.id !== initial.project.id
      ) {
        await window.pandaStage.exportPreparation.discard({
          selectionId: selection.selectionId,
        });
        setExportTaskState({
          ...previousTask,
          status: 'failed',
          projectRoot: initial.projectRoot,
          completedFrames: 0,
          totalFrames: 0,
          message:
            '\u5f53\u524d\u9879\u76ee\u5df2\u53d8\u5316\u3002\u8bf7\u6253\u5f00\u76ee\u6807\u9879\u76ee\u540e\u91cd\u65b0\u5bfc\u51fa\u3002',
          issues: [],
        });
        return;
      }

      setExportTaskState({
        status: 'preparing',
        attemptId,
        projectRoot: captured.projectRoot,
        projectId: captured.project.id,
        openInstanceId: capturedInstanceId,
        fileName: selection.fileName,
        pngSequence,
        durationMs: projectDurationMs(captured.project),
        completedFrames: 0,
        totalFrames: 0,
        issues: [],
      });
      let cameraMode: 'speaker-focus' | 'static' = autoCameraEnabled ? 'speaker-focus' : 'static';
      let reviewPin: string | undefined;
      if (matchingView) {
        cameraMode = matchingView.cameraMode;
      }
      if (matchingView && matchingView.snapshot.project !== captured.project) {
        const signature = (model: Project) => {
          const shots = matchingView.shotId ? model.shots.filter(shot => shot.id === matchingView.shotId) : model.shots;
          return [model.width, model.height, model.fps, shots.map(shot => captureShotInputs(model, shot)),
            model.partSourceEvidence, !matchingView.shotId && [model.editorialSequences, model.activeEditorialSequenceId]];
        };
        const reviewed = matchingView.snapshot.project;
        if (!areJsonValuesEqual(signature(reviewed), signature(captured.project))) {
          const token = await matchingView.token;
          const approved = token && await askGraphic({ title: '审片后声画有变化', description: '保留刚才所看的版本，还是重新查看最新内容？',
            confirmLabel: '导出所看版本', cancelLabel: '查看最新版本' });
          if (!approved || captured !== editorProjectStore.getSnapshot()) {
            await window.pandaStage.exportPreparation.discard({ selectionId: selection.selectionId });
            setExportTaskState(previousTask);
            setExportSurfaceOpen(false);
            if (!token) setStatus('所看版本暂不可用，请重新审片。');
            if (initialInstanceId === editorProjectStore.getProjectInstanceId() && !productPreviewOpenRef.current) {
              if (matchingView.shotId && !editorProjectStore.getSnapshot()?.project.shots.some(s => s.id === matchingView.shotId)) {
                setStatus('所看镜头已不存在，请重新选择审片范围。');
              } else {
                returnScreening.current = { sessionId: productPreviewSessionRef.current + 1, shotId: matchingView.shotId };
                openProductPreview();
              }
            }
            return;
          }
          reviewPin = token;
          cameraMode = matchingView.cameraMode;
        }
      }
      const content = reviewPin && matchingView ? matchingView.snapshot.project : captured.project;
      const waitController = new AbortController();
      const silenceWait = {
        attemptId,
        controller: waitController,
        cancelledByUser: false,
      };
      pendingSilenceWaitRef.current = silenceWait;
      const unsubscribeProjectWatch = editorProjectStore.subscribe(() => {
        const currentSnapshot = editorProjectStore.getSnapshot();
        const currentInstanceId = editorProjectStore.getProjectInstanceId();
        if (
          currentSnapshot !== captured ||
          currentInstanceId !== capturedInstanceId
        ) {
          waitController.abort();
        }
      });
      let silenceAtCapture: DialogueSilence;
      try {
        silenceAtCapture = matchingView ? matchingView.silence : await captureDialogueSilence({
          project: scope?.kind === 'shot' || (!scope && pngSequence) ? { ...content,
            shots: content.shots.filter(shot => shot.id === (scope?.kind === 'shot' ? scope.shotId : pngSequence?.shotId)) }
            : content,
          projectRoot: captured.projectRoot,
          openInstanceId: capturedInstanceId,
          signal: waitController.signal,
        });
      } finally {
        unsubscribeProjectWatch();
        if (pendingSilenceWaitRef.current === silenceWait) {
          pendingSilenceWaitRef.current = null;
        }
      }
      if (!mountedRef.current || silenceWait.cancelledByUser) {
        await window.pandaStage.exportPreparation.discard({
          selectionId: selection.selectionId,
        });
        if (mountedRef.current) {
          setExportTaskState({
            status: 'cancelled',
            attemptId,
            projectRoot: captured.projectRoot,
            projectId: captured.project.id,
            openInstanceId: capturedInstanceId,
            fileName: selection.fileName,
            durationMs: projectDurationMs(captured.project),
            completedFrames: 0,
            totalFrames: 0,
            message: '\u5bfc\u51fa\u51c6\u5907\u5df2\u53d6\u6d88\u3002',
            issues: [],
          });
        }
        return;
      }
      const latest = editorProjectStore.getSnapshot();
      const latestInstanceId = editorProjectStore.getProjectInstanceId();
      if (
        !latest ||
        latestInstanceId !== capturedInstanceId ||
        latest.projectRoot !== captured.projectRoot ||
        latest.project.id !== captured.project.id
      ) {
        await window.pandaStage.exportPreparation.discard({
          selectionId: selection.selectionId,
        });
        setExportTaskState({
          status: 'failed',
          attemptId,
          projectRoot: captured.projectRoot,
          projectId: captured.project.id,
          openInstanceId: capturedInstanceId,
          fileName: selection.fileName,
          durationMs: projectDurationMs(captured.project),
          completedFrames: 0,
          totalFrames: 0,
          message:
            '\u5f53\u524d\u9879\u76ee\u5df2\u53d8\u5316\u3002\u8bf7\u6253\u5f00\u76ee\u6807\u9879\u76ee\u540e\u91cd\u65b0\u5bfc\u51fa\u3002',
          issues: [],
        });
        return;
      }
      if (
        latest.revision !== captured.revision ||
        latest.dirty !== captured.dirty ||
        latest.project !== captured.project
      ) {
        await window.pandaStage.exportPreparation.discard({
          selectionId: selection.selectionId,
        });
        const projectChangedIssue = {
          code: 'PROJECT_SESSION_CHANGED' as const,
          location: '\u5f53\u524d\u5de5\u7a0b',
          problem:
            '\u9009\u62e9\u8f93\u51fa\u4f4d\u7f6e\u540e\uff0c\u5de5\u7a0b\u5185\u5bb9\u6216\u4fdd\u5b58\u7248\u672c\u5df2\u53d8\u5316\u3002',
          nextStep:
            '\u91cd\u65b0\u9009\u62e9\u8f93\u51fa\u4f4d\u7f6e\uff0c\u5e76\u68c0\u67e5\u5f53\u524d\u5de5\u7a0b\u7248\u672c\u3002',
        };
        setExportTaskState({
          status: 'failed',
          attemptId,
          projectRoot: captured.projectRoot,
          projectId: captured.project.id,
          openInstanceId: capturedInstanceId,
          fileName: selection.fileName,
          durationMs: projectDurationMs(captured.project),
          completedFrames: 0,
          totalFrames: 0,
          message: projectChangedIssue.problem,
          issues: [projectChangedIssue],
        });
        return;
      }
      if (enqueue?.actorBatch && output) {
        const reply = await window.pandaStage.exportPreparation.queue({ kind: 'actor-batch', selectionId: selection.selectionId,
          revision: captured.revision, batch: enqueue.actorBatch, output, dialogueSilence: silenceAtCapture });
        if (!reply.ok) {
          await window.pandaStage.exportPreparation.discard({ selectionId: selection.selectionId }).catch(() => undefined);
          setExportTaskState({ ...exportTaskRef.current, status: 'failed', message: queueProblem(reply.problem) });
          setExportQueueOpen(true);
          return;
        }
        setExportTaskState({ status: 'idle', completedFrames: 0, totalFrames: 0, issues: [] });
        setExportSurfaceOpen(false);
        setExportQueueOpen(true);
        return;
      }
      const result = await window.pandaStage.exportPreparation.prepare({
        selectionId: selection.selectionId,
        attemptId,
        projectRoot: captured.projectRoot,
        projectId: captured.project.id,
        openInstanceId: capturedInstanceId,
        revision: captured.revision,
        dirty: captured.dirty,
        ...(reviewPin && { reviewPin }),
        cameraMode,
        ...(!pngSequence && outputPreferences?.videoOutput
          ? { videoOutput: outputPreferences.videoOutput } : {}),
        ...(!pngSequence && outputPreferences?.gifLoop !== undefined ? { gifLoop: outputPreferences.gifLoop } : {}),
        ...(scope ? { scope } : {}),
        ...(output ? { output } : {}),
        ...(checkProduction && { checkProduction: true }),
        ...(composition ? { composition } : {}),
        ...(Object.keys(silenceAtCapture).length > 0 ? { dialogueSilence: silenceAtCapture } : {}),
        project: structuredClone(captured.project),
      });

      if (result.status === 'CANCELLED') {
        setExportTaskState({
          status: 'cancelled',
          attemptId,
          projectRoot: captured.projectRoot,
          projectId: captured.project.id,
          openInstanceId: capturedInstanceId,
          fileName: selection.fileName,
          durationMs: projectDurationMs(captured.project),
          completedFrames: 0,
          totalFrames: 0,
          message: '\u5bfc\u51fa\u51c6\u5907\u5df2\u53d6\u6d88\u3002',
          issues: [],
        });
        return;
      }
      if (result.status === 'BLOCK') {
        setExportTaskState({
          status: 'failed',
          attemptId,
          projectRoot: captured.projectRoot,
          projectId: captured.project.id,
          openInstanceId: capturedInstanceId,
          fileName: selection.fileName,
          durationMs: projectDurationMs(captured.project),
          completedFrames: 0,
          totalFrames: 0,
          issues: result.issues,
          preflight: result.preflight,
        });
        return;
      }

      const current = editorProjectStore.getSnapshot();
      if (
        editorProjectStore.getProjectInstanceId() !== initialInstanceId ||
        !current ||
        current.projectRoot !== initial.projectRoot ||
        current.project.id !== initial.project.id
      ) {
        await window.pandaStage.exportPreparation.discard({
          snapshotId: result.candidate.snapshotId,
        });
        setExportTaskState({
          status: 'failed',
          attemptId,
          projectRoot: captured.projectRoot,
          projectId: captured.project.id,
          openInstanceId: capturedInstanceId,
          fileName: selection.fileName,
          durationMs: projectDurationMs(captured.project),
          completedFrames: 0,
          totalFrames: 0,
          message:
            '\u5f53\u524d\u9879\u76ee\u5df2\u53d8\u5316\u3002\u8bf7\u6253\u5f00\u76ee\u6807\u9879\u76ee\u540e\u91cd\u65b0\u5bfc\u51fa\u3002',
          issues: [],
        });
        return;
      }
      if (enqueue) {
        const { snapshotId } = result.candidate;
        setExportTaskState({ ...exportTaskRef.current, status: 'starting', message: '正在加入队列…' });
        const reply = await window.pandaStage.exportPreparation.queue({ kind: 'accept', snapshotId, ...enqueue });
        if (!reply.ok) {
          await window.pandaStage.exportPreparation.discard({ snapshotId }).catch(() => undefined);
          setExportTaskState({ ...exportTaskRef.current, status: 'failed', message: queueProblem(reply.problem) });
          return;
        }
        setExportTaskState({ status: 'idle', completedFrames: 0, totalFrames: 0, issues: [] });
        setExportSurfaceOpen(false);
        setExportQueueOpen(true);
        return;
      }
      const candidate = {
        attemptId: result.candidate.attemptId,
        snapshotId: result.candidate.snapshotId,
        projectRoot: result.candidate.projectRoot,
        projectId: result.candidate.projectId,
        openInstanceId: result.candidate.openInstanceId,
        fileName: result.candidate.outputIntent.fileName,
        durationMs: projectDurationMs(result.candidate.project),
        cameraMode: result.candidate.cameraMode,
        pngSequence: result.candidate.pngSequence,
      };
      if (checkProduction) {
        setExportTaskState({ ...candidate, status: 'prepared', preflight: result.preflight,
          completedFrames: 0, totalFrames: 0, issues: [] });
        return;
      }
      await startCandidateExport(candidate);
    } catch (error) {
      const currentTask = exportTaskRef.current;
      setExportTaskState({
        ...currentTask,
        status: 'failed',
        message: safeExportFailureMessage(error),
        issues: [],
      });
    }
  };

  const confirmExportOptions = (preferences: ExportPreferences, pngSequence: PngSequenceOptions | undefined, scope: ExportScope, output: ExportOutputConfiguration, enqueue?: EditorDelivery, checkProduction = false, composition?: CompositionExportSelection): void => {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) return;
    setRecentExportPreferences(preferences);
    exportFormatPreference.write(preferences);
    setExportOptionsOpen(false);
    void beginFormalExportFlow(pngSequence, preferences, scope, output, enqueue, checkProduction, composition);
  };

  const onExportVideo = (): void => {
    if (shouldRestoreExportTask(exportTaskRef.current)) {
      setExportSurfaceOpen(true);
      return;
    }
    openNewExportSettings();
  };

  const cancelExportTask = async (): Promise<void> => {
    const task = exportTaskRef.current;
    if (task.status === 'prepared') return clearExportTask();
    if (task.status === 'preparing' && task.attemptId) {
      if (pendingSilenceWaitRef.current?.attemptId === task.attemptId) {
        pendingSilenceWaitRef.current.cancelledByUser = true;
        pendingSilenceWaitRef.current.controller.abort();
        const current = exportTaskRef.current;
        if (
          current.attemptId === task.attemptId &&
          !['completed', 'failed', 'cancelled'].includes(current.status)
        ) {
          setExportTaskState({
            ...current,
            status: 'cancelling',
            message: undefined,
          });
        }
        return;
      }
      const response = await window.pandaStage.exportPreparation.cancel(
        task.attemptId,
      );
      if (response.accepted) {
        const current = exportTaskRef.current;
        if (
          current.attemptId === task.attemptId &&
          !['completed', 'failed', 'cancelled'].includes(current.status)
        ) {
          setExportTaskState({
            ...current,
            status: 'cancelling',
            message: undefined,
          });
        }
      }
      return;
    }
    if (!task.jobId || (task.status !== 'running' && task.status !== 'cancelling')) {
      return;
    }
    const response = await window.pandaStage.export.cancel(task.jobId);
    const current = exportTaskRef.current;
    if (
      current.jobId !== task.jobId ||
      ['completed', 'failed', 'cancelled'].includes(current.status)
    ) {
      return;
    }
    if (response.accepted) {
      setExportTaskState({ ...current, status: 'cancelling', message: undefined });
    } else if (current.phase === 'committing') {
      setExportTaskState({
        ...current,
        message:
          '\u89c6\u9891\u6b63\u5728\u4fdd\u5b58\uff0c\u6b64\u523b\u65e0\u6cd5\u53d6\u6d88\uff0c\u8bf7\u7a0d\u5019\u3002',
      });
    }
  };

  const retrySameExportSnapshot = async (): Promise<void> => {
    const task = exportTaskRef.current;
    if (
      exportTaskIsActive(task) ||
      !task.snapshotId ||
      !task.projectRoot ||
      !task.projectId ||
      !task.openInstanceId ||
      !task.attemptId
    ) {
      return;
    }
    const current = editorProjectStore.getSnapshot();
    const currentInstanceId = editorProjectStore.getProjectInstanceId();
    if (
      !current ||
      current.projectRoot !== task.projectRoot ||
      current.project.id !== task.projectId ||
      currentInstanceId !== task.openInstanceId
    ) {
      setExportTaskState({
        ...task,
        status: 'failed',
        message: safeExportFailureMessage('PROJECT_SESSION_CHANGED'),
      });
      return;
    }

    exportJobIdRef.current = null;
    setExportTaskState({ ...task, status: 'selecting', message: undefined, issues: [] });
    setExportSurfaceOpen(true);
    try {
      const retryStatus =
        await window.pandaStage.exportPreparation.getSnapshotRetryStatus(
          task.snapshotId,
        );
      if (!retryStatus.available) {
        setExportTaskState({
          ...task,
          status: 'failed',
          snapshotRetryAvailable: false,
          message: safeExportFailureMessage('EXPORT_SNAPSHOT_UNAVAILABLE'),
        });
        return;
      }
      if (task.status === 'prepared') {
        await startCandidateExport({
          attemptId: task.attemptId, snapshotId: task.snapshotId, projectRoot: task.projectRoot,
          projectId: task.projectId, openInstanceId: task.openInstanceId, fileName: task.fileName!,
          durationMs: task.durationMs!, cameraMode: task.cameraMode!, pngSequence: task.pngSequence,
        });
        return;
      }
      const selection = await window.pandaStage.exportPreparation.selectOutput({
        projectRoot: task.projectRoot,
        projectId: task.projectId,
        projectName: current.project.name,
        openInstanceId: task.openInstanceId,
        snapshotId: task.snapshotId,
        ...(task.pngSequence ? { pngSequence: task.pngSequence } : {}),
        ...(!task.pngSequence && /\.webm$/iu.test(task.fileName ?? '')
          ? { videoFormat: 'webm' as const }
          : !task.pngSequence && /\.gif$/iu.test(task.fileName ?? '')
            ? { videoFormat: 'gif' as const }
            : {}),
      });
      if (selection.status === 'cancelled') {
        setExportTaskState(task);
        exportJobIdRef.current = task.jobId ?? null;
        return;
      }
      if (selection.status === 'blocked') {
        setExportTaskState({
          ...task,
          status: 'failed',
          message: selection.issue.problem,
          snapshotRetryAvailable:
            selection.issue.code === 'PREPARATION_FAILED'
              ? false
              : task.snapshotRetryAvailable,
          issues: [selection.issue],
        });
        return;
      }

      setExportTaskState({
        ...task,
        status: 'failed',
        fileName: selection.fileName,
        message: undefined,
        issues: [],
      });
      await startCandidateExport(
        {
          attemptId: task.attemptId,
          snapshotId: task.snapshotId,
          projectRoot: task.projectRoot,
          projectId: task.projectId,
          openInstanceId: task.openInstanceId,
          fileName: selection.fileName,
          durationMs: task.durationMs ?? projectDurationMs(current.project),
          cameraMode: task.cameraMode ?? 'static',
          pngSequence: task.pngSequence,
        },
        true,
      );
    } catch (error) {
      setExportTaskState({
        ...task,
        status: 'failed',
        message: safeExportFailureMessage(error),
      });
    }
  };

  const openNewExportSettings = (): void => {
    screening.current = null;
    if (exportTaskIsActive(exportTaskRef.current)) return;
    setExportSurfaceOpen(false);
    setExportFromPreview('project');
    setExportOptionsOpen(true);
  };
  const revealExportOutput = async (openFile?: true, openRecovery?: true): Promise<void> => {
    const jobId = exportTaskRef.current.jobId;
    if (!jobId) return;
    try {
      const response = await window.pandaStage.export.revealOutput(jobId, openFile, openRecovery);
      if (!response.opened) {
        const current = exportTaskRef.current;
        if (current.jobId !== jobId) return;
        setExportTaskState({
          ...current,
          message: openRecovery ? '无法打开恢复目录，请复制显示的路径手动查找。' : current.pngSequence?.spriteSheet ? '无法打开精灵图输出目录。' : current.pngSequence ? '无法打开 PNG 序列输出目录。' :
            '\u65e0\u6cd5\u663e\u793a\u89c6\u9891\u6587\u4ef6\u3002\u8bf7\u9009\u62e9\u5176\u4ed6\u4f4d\u7f6e\u540e\u91cd\u65b0\u5bfc\u51fa\u3002',
        });
      }
    } catch (error) {
      const current = exportTaskRef.current;
      if (current.jobId !== jobId) return;
      setExportTaskState({
        ...current,
        message: openRecovery ? '无法打开恢复目录，请复制显示的路径手动查找。' : safeExportFailureMessage(error),
      });
    }
  };

  const openProjectFolder = async (): Promise<void> => {
    if (!projectSnapshot) return;
    setBusy(true);
    try {
      const response = await window.pandaStage.project.openFolder(
        projectSnapshot.projectRoot,
      );
      setStatus(
        response.ok
          ? '已打开项目文件夹。'
          : `无法打开项目文件夹：${response.error}`,
      );
    } catch (error) {
      setStatus(
        error instanceof Error
          ? `无法打开项目文件夹：${error.message}`
          : '无法打开项目文件夹，请稍后重试。',
      );
    } finally {
      setBusy(false);
    }
  };

  const closeProductPreview = (): void => {
    // The overlay callback belongs to this render's generation, not whatever
    // preview happens to be current when a late callback reaches the shell.
    const sessionId = productPreviewSessionId;
    if (!productPreviewOpenRef.current || productPreviewSessionRef.current !== sessionId) return;
    const opener = productPreviewOpenerRef.current;
    productPreviewOpenRef.current = false;
    liveEditorialPreviewSource.current = undefined;
    cancelProductPreviewFocusRestore();
    setProductPreviewSurfaceActive(false);
    setProductPreviewOpen(false);
    setProductPreviewDraft(null);
    setRetainedRehearsalPreview(undefined);
    setApprovedArtworkPreviewMedia(undefined);
    genesisPreviewShotRef.current = null;
    if (!opener) return;
    productPreviewFocusRestoreFrameRef.current = window.requestAnimationFrame(() => {
      productPreviewFocusRestoreFrameRef.current = null;
      if (
        productPreviewOpenRef.current ||
        productPreviewSessionRef.current !== sessionId ||
        productPreviewOpenerRef.current !== opener ||
        opener.sessionId !== sessionId
      ) {
        return;
      }
      productPreviewOpenerRef.current = null;
      const currentIdentity = currentProjectIdentityRef.current;
      if (
        !currentIdentity ||
        currentIdentity.projectId !== opener.projectId ||
        currentIdentity.projectRoot !== opener.projectRoot ||
        !opener.element.isConnected ||
        opener.element.tabIndex < 0 ||
        opener.element.matches(':disabled') ||
        opener.element.closest('[inert], [hidden], [aria-hidden="true"]') ||
        window.getComputedStyle(opener.element).visibility === 'hidden' ||
        opener.element.getClientRects().length === 0
      ) {
        return;
      }
      opener.element.focus({ preventScroll: true });
    });
  };

  const requestCloseProject = (): void => {
    if (blockSessionChangeDuringExport()) return;
    if (!projectSnapshot) return;
    if (
      closeProjectRequestAction(projectSnapshot.dirty) ===
      'show-dirty-confirmation'
    ) {
      setCloseConfirmStatus(CLOSE_PROJECT_DIRTY_PROMPT);
      setCloseConfirmOpen(true);
      return;
    }
    void closeProject('close-without-saving');
  };

  const cancelCloseProject = (): void => {
    setCloseConfirmOpen(false);
    setCloseConfirmStatus('');
    setStatus('已取消关闭，当前项目保持打开。');
  };

  /**
   * Runs the actual close after the user's branch decision.
   *
   * `session.closeProject()` only stops autosave tracking, so an unsaved close
   * keeps the recovery file on disk (ruling ④). Any failure leaves the project
   * open and reports the reason inside the dialog.
   */
  const finishCloseProject = async (
    choice: Exclude<CloseProjectChoice, 'cancel'>,
    dirtyBeforeClose: boolean,
    check?: () => void,
  ): Promise<boolean> => {
    if (blockSessionChangeDuringExport()) return false;
    const nextSession = await session.closeProject(check);
    await clearExportTask();
    invalidateProductPreviewSession();
    setSessionSnapshot(nextSession);
    setRecoveryError(null);
    setRecoveryNotice(null);
    setPendingRestoreConflict(null);
    setConfirmingDiscardRecovery(null);
    setSaveFailureFeedbackDismissed(false);
    lastTransactionRedetectKeyRef.current = null;
    setAutoCameraEnabled(false);
    setCloseConfirmOpen(false);
    setCloseConfirmStatus('');
    setSaveActivity({ phase: 'idle', revision: null });
    setRecentRefreshToken((current) => current + 1);
    setRequestedPage('project-center');
    setStatus(closeProjectStatusMessage(choice, dirtyBeforeClose));
    return true;
  };

  const closeProject = async (
    choice: CloseProjectChoice,
  ): Promise<void> => {
    if (choice !== 'cancel' && blockSessionChangeDuringExport()) return;
    if (choice === 'cancel') {
      cancelCloseProject();
      return;
    }
    if (!projectSnapshot) return;
    const dirtyBeforeClose = projectSnapshot.dirty;
    if (choice === 'save-and-close' && dirtyBeforeClose && session.getSnapshot().upgradeSourceVersion) {
      setCloseConfirmOpen(false);
      setCloseConfirmStatus('');
      await saveProject(undefined, true);
      return;
    }
    setBusy(true);
    try {
      if (choice === 'save-and-close' && dirtyBeforeClose) {
        const result = await session.saveCurrentProject();
        if (!result.ok) {
          setSaveActivity({
            phase: 'failed',
            revision: result.savedRevision,
          });
          setCloseConfirmStatus(
            closeProjectSaveFailureMessage(result.error.message),
          );
          return;
        }
        if (result.acknowledgement === 'stale') {
          setSaveActivity({ phase: 'idle', revision: null });
          setCloseConfirmStatus(result.value.savedPerformanceIssues?.length
            ? formatProjectSaveFeedback(result, editorProjectStore.getSnapshot()) + '请先保存最新修改再关闭。'
            : CLOSE_PROJECT_STALE_SAVE_MESSAGE);
          return;
        }
        setSaveActivity({ phase: 'idle', revision: null });
        if (result.value.savedPerformanceIssues?.length) {
          setCloseConfirmStatus(formatProjectSaveFeedback(result, editorProjectStore.getSnapshot()) + '取消关闭可继续处理，也可继续关闭。');
          return;
        }
      }
      await finishCloseProject(choice, dirtyBeforeClose);
    } catch (error) {
      const message = closeProjectErrorMessage(error);
      if (dirtyBeforeClose) {
        setCloseConfirmStatus(message);
      } else {
        setStatus(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const dismissStatus = (): void => {
    setStatus('');
    if (saveActivity.phase === 'failed') {
      setSaveFailureFeedbackDismissed(true);
    }
  };

  const dismissRecoveryBanner = (): void => {
    setSessionSnapshot(session.dismissRecoveryCandidate());
    setRecoveryError(null);
    setRecoveryNotice(null);
    setPendingRestoreConflict(null);
    setConfirmingDiscardRecovery(null);
  };

  const redetectRecovery = async (): Promise<void> => {
    const previousPath = recoveryCandidate?.recoveryFilePath ?? null;
    setBusy(true);
    try {
      const response = await session.redetectRecovery();
      const nextSnapshot = session.getSnapshot();
      setSessionSnapshot(nextSnapshot);
      setPendingRestoreConflict(null);
      setConfirmingDiscardRecovery(null);
      if (!response.ok) {
        const formatted = formatRecoveryError(response.error, '重新检测恢复快照失败。');
        if (nextSnapshot.recoveryCandidate) {
          setRecoveryError(formatted);
        } else {
          setRecoveryError(null);
          setStatus(formatted.message);
        }
        setRecoveryNotice(null);
      } else if (!response.candidate) {
        setRecoveryError(null);
        setRecoveryNotice(null);
        setStatus(response.unreadableOnly ? '恢复快照仍无法读取，原件保留。' : '未检测到可恢复快照，已清除失效提示。');
      } else {
        setRecoveryError(null);
        setRecoveryNotice(
          previousPath && response.candidate.recoveryFilePath !== previousPath
            ? '已检测到新的可恢复快照，未自动覆盖当前内容。'
            : null,
        );
      }
    } catch (error) {
      const formatted = formatRecoveryError(error, '重新检测恢复快照失败。');
      if (session.getSnapshot().recoveryCandidate) {
        setRecoveryError(formatted);
      } else {
        setRecoveryError(null);
        setStatus(formatted.message);
      }
      setRecoveryNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const restoreRecovery = async (
    allowDirtyOverwrite = false,
    expectedTarget?: RecoveryConfirmationTarget,
  ): Promise<void> => {
    setBusy(true);
    try {
      const response = await session.restoreRecovery({
        allowDirtyOverwrite,
        ...(expectedTarget ? { expectedTarget } : {}),
      });
      if ('conflict' in response && response.conflict === 'dirty') {
        setPendingRestoreConflict(response.target);
        setConfirmingDiscardRecovery(null);
        setRecoveryError(null);
        return;
      }
      if (!response.ok) {
        setPendingRestoreConflict(null);
        setRecoveryError(formatRecoveryError(response.error, '恢复失败。'));
        setRecoveryNotice(null);
        return;
      }
      setPendingRestoreConflict(null);
      setConfirmingDiscardRecovery(null);
      setSessionSnapshot(session.getSnapshot());
      setRecoveryError(null);
      setRecoveryNotice(null);
      setStatus(
        '恢复内容已载入内存，项目有未保存的更改。请点击“保存整个项目”写入 project.json。',
      );
    } catch (error) {
      setPendingRestoreConflict(null);
      const formatted = formatRecoveryError(error, '恢复失败。');
      if (session.getSnapshot().recoveryCandidate) {
        setRecoveryError(formatted);
      } else {
        setStatus(error instanceof Error ? error.message : '恢复失败。');
      }
      setRecoveryNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const requestDiscardRecovery = (): void => {
    if (!recoveryCandidate || !projectSnapshot) return;
    setPendingRestoreConflict(null);
    setConfirmingDiscardRecovery(
      createRecoveryConfirmationTarget(
        recoveryCandidate,
        projectSnapshot,
        openInstanceId,
        false,
      ),
    );
  };

  const ignoreRecovery = async (): Promise<void> => {
    setBusy(true);
    try {
      const response = await session.ignoreRecovery();
      if (response.ok) {
        setSessionSnapshot(session.getSnapshot());
        setRecoveryError(null);
        setRecoveryNotice(null);
        setPendingRestoreConflict(null);
        setConfirmingDiscardRecovery(null);
        setStatus(
          '已忽略本次恢复内容，恢复文件仍保留。',
        );
      } else {
        const formatted = formatRecoveryError(
          response.error,
          '忽略恢复内容失败。',
        );
        if (session.getSnapshot().recoveryCandidate) {
          setRecoveryError(formatted);
        } else {
          setStatus(formatted.message);
        }
        setRecoveryNotice(null);
      }
    } catch (error) {
      const formatted = formatRecoveryError(error, '忽略恢复内容失败。');
      if (session.getSnapshot().recoveryCandidate) {
        setRecoveryError(formatted);
      } else {
        setStatus(error instanceof Error ? error.message : '忽略恢复内容失败。');
      }
      setRecoveryNotice(null);
    } finally {
      setBusy(false);
    }
  };

  const discardRecovery = async (
    expectedTarget?: RecoveryConfirmationTarget,
  ): Promise<void> => {
    setBusy(true);
    try {
      const response = await session.discardRecovery(
        expectedTarget ? { expectedTarget } : undefined,
      );
      if (response.ok) {
        setSessionSnapshot(session.getSnapshot());
        setRecoveryError(null);
        setRecoveryNotice(null);
        setPendingRestoreConflict(null);
        setConfirmingDiscardRecovery(null);
        setStatus('已放弃该历史恢复快照，当前正式工程未受影响。' +
          (response.removedArtifactBytes === undefined ? '' : `已删除快照文件共 ${response.removedArtifactBytes} 字节。`) +
          (response.storageStatus === 'shared-at-removal' ? '清理时有数据被其他文件共用。' : '') +
          '实际释放空间未知。');
      } else {
        setConfirmingDiscardRecovery(null);
        const formatted = formatRecoveryError(
          response.error,
          '清理历史恢复快照失败。',
        );
        if (session.getSnapshot().recoveryCandidate) {
          setRecoveryError(formatted);
        } else {
          setStatus(formatted.message);
        }
      }
    } catch (error) {
      setConfirmingDiscardRecovery(null);
      const formatted = formatRecoveryError(error, '清理历史恢复快照失败。');
      if (session.getSnapshot().recoveryCandidate) {
        setRecoveryError(formatted);
      } else {
        setStatus(formatted.message);
      }
    } finally {
      setBusy(false);
    }
  };

  // Manual and desktop-automation saves use the same official session save
  // and feed the same editor status; a scoped query need not infer it from dirty.
  const saveWithActivity = async (): Promise<EditorProjectSaveResult> => {
    const snapshot = editorProjectStore.getSnapshot();
    const instance = editorProjectStore.getProjectInstanceId();
    if (!snapshot?.dirty) return session.saveCurrentProject();
    const sequence = ++latestSave.current;
    const saveRevision = snapshot.revision;
    setSaveFailureFeedbackDismissed(false);
    setSaveActivity({ phase: 'saving', revision: saveRevision });
    try {
      const result = await session.saveCurrentProject();
      if (latestSave.current === sequence && editorProjectStore.getProjectInstanceId() === instance) {
        setSaveActivity(result.ok ? { phase: 'idle', revision: null } : { phase: 'failed', revision: result.savedRevision });
        if (result.ok) {
          setConflictInstance(null);
          setProtectedCopy(null);
          setStatus(formatProjectSaveFeedback(result, editorProjectStore.getSnapshot()));
        } else if (result.error.code === 'PROJECT_SAVE_STALE_REVISION') setConflictInstance(instance);
      }
      return result;
    } catch (error) {
      if (latestSave.current === sequence && editorProjectStore.getProjectInstanceId() === instance) {
        setSaveActivity({ phase: 'failed', revision: saveRevision });
      }
      throw error;
    }
  };

  const saveProject = async (resumeImport?: 'files' | 'fla' | 'project', closeAfter = false): Promise<void> => {
    const version = session.getSnapshot().upgradeSourceVersion;
    const instance = editorProjectStore.getProjectInstanceId();
    if (version && instance !== null && projectSnapshot) {
      if (blockSessionChangeDuringExport()) return;
      requestUpgrade(resumeImport, closeAfter);
      return;
    }
    if (!projectSnapshot?.dirty) return;
    const sequence = latestSave.current + 1;
    try {
      const result = await saveWithActivity();
      if (sequence !== latestSave.current || instance !== editorProjectStore.getProjectInstanceId()) return;
      if (!result.ok) {
        setStatus(result.error.message);
      } else {
        if (session.getSnapshot().recoveryCandidate) {
          await session.redetectRecovery();
          if (sequence !== latestSave.current || instance !== editorProjectStore.getProjectInstanceId()) return;
          setSessionSnapshot(session.getSnapshot());
        }
        setRecoveryError(null);
        setRecoveryNotice(null);
        setPendingRestoreConflict(null);
        setConfirmingDiscardRecovery(null);
      }
    } catch (error) {
      if (sequence === latestSave.current && instance === editorProjectStore.getProjectInstanceId())
        setStatus(error instanceof Error ? error.message : '保存项目失败。');
    }
  };

  const reopenProtectedDisk = async () => {
    const captured = editorProjectStore.getSnapshot();
    if (!captured || conflictInstance === null || conflictInstance !== editorProjectStore.getProjectInstanceId()) return;
    const prior = protectedCopy?.snapshot === captured ? protectedCopy.copy : undefined;
    if (!await askGraphic({ title: '重新打开磁盘稿？', description: prior
      ? '先核对当前修改的工程副本，再打开磁盘稿。不会合并或覆盖任一稿。'
      : '先将最新修改另存为同目录下的独立冲突保留稿，再打开磁盘稿。不会合并或覆盖任一稿。',
      confirmLabel: '重开磁盘稿', cancelLabel: '继续编辑' })) return;
    const check = () => {
      if (captured !== editorProjectStore.getSnapshot() || conflictInstance !== editorProjectStore.getProjectInstanceId())
        throw Error('当前修改已变化，请重新另存副本。');
    };
    setBusy(true);
    let copyPath: string | undefined;
    try {
      check();
      const copy = prior ?? await session.protectBeforeReopen(captured, conflictInstance, request => window.pandaStage.project.saveCopy(request));
      check();
      if (!prior) {
        copyPath = copy.projectRoot;
        setProtectedCopy({ snapshot: captured, copy });
      }
      const read = await window.pandaStage.recentProjects.open({
        projectRoot: captured.projectRoot, expectedProjectId: captured.project.id, mode: 'read-only',
      });
      if (!read.ok) throw Error(read.error.message);
      check();
      const intact = await session.verifyProtectedCopy(copy, request => window.pandaStage.recentProjects.open(request)).catch(() => false);
      check();
      if (!intact) {
        setProtectedCopy(null);
        setStatus('无法确认工程副本，已保留当前修改。再次重开时将重新另存副本。');
        return;
      }
      copyPath = copy.projectRoot;
      if (await finishCloseProject('close-without-saving', true, check)) {
        const reopened = await switchToRecentProject(captured.projectRoot, captured.project.id);
        if (reopened.status === 'opened') setStatus(`已重开磁盘稿，当前修改保存在 ${copyPath}。`);
      }
    } catch (error) {
      setStatus((copyPath ? `已另存至 ${copyPath}。` : '') + projectOpenErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  // Keep the project controller and History alive, but never claim an unmounted player.
  const [productionOnly, setProductionOnly] = useState(() =>
    new URLSearchParams(window.location.search).get('productionSession') === '1');
  useDesktopAutomation({
    autoCameraEnabled,
    readTransport: () => ({ playback: editorPlayback.status, previewOpen: productPreviewOpenRef.current, save: saveState }),
    isBusy: () => busy || closeConfirmOpen || flaCharacterCommitActiveRef.current,
    genesisScript: genesisScriptActions,
    syncAssetImport: async (snapshot) => {
      const result = await session.syncAutosave(snapshot);
      if (result && !result.ok) throw new Error(result.error.message);
    },
    canNavigate: () => !editorPlaybackActive && !productPreviewOpenRef.current && !assemblyActive && !characterFloatMode &&
      !newProjectDialogOpen && !exportQueueOpen && !performanceNotesOpen && !exportOptionsOpen,
    lifecycle: {
      save: saveWithActivity,
      begin: () => { setBusy(true); return () => setBusy(false); },
      create: async (parentDirectory, projectName) => {
        if (blockSessionChangeDuringExport()) return { ok: false, message: 'The active operation blocks Project creation.' };
        const created = await window.pandaStage.project.createAt({ parentDirectory, projectName, metadata: { name: projectName } });
        return created.ok ? { ok: true, projectRoot: created.value.projectRoot }
          : { ok: false, message: created.error.message };
      },
      open: (projectRoot, choice, check) => switchToProject(projectRoot, undefined, false, {
        check, ...(choice === 'cancel' ? {} : { choice }),
      }),
      close: async (choice, check) => {
        if (blockSessionChangeDuringExport()) return false;
        const before = editorProjectStore.getSnapshot();
        if (before?.dirty && choice === 'save') {
          const result = await saveWithActivity();
          if (!result.ok) throw new Error(result.error.message);
          if (result.acknowledgement === 'stale') throw new Error(result.value.savedPerformanceIssues?.length
            ? formatProjectSaveFeedback(result, editorProjectStore.getSnapshot()) + '请先保存最新修改再关闭。'
            : CLOSE_PROJECT_STALE_SAVE_MESSAGE);
          if (result.value.savedPerformanceIssues?.length) throw new Error(formatProjectSaveFeedback(result, editorProjectStore.getSnapshot()) + '已保留当前工程。');
        }
        check();
        return finishCloseProject(choice === 'save' ? 'save-and-close' : 'close-without-saving', before?.dirty ?? false, check);
      },
    },
    closePreview: closeProductPreview,
    readPreviewGeneration: () => productPreviewOpenRef.current ? productPreviewSessionRef.current : undefined,
    previewDraft: (project, shotId, range, geometry, retained) => {
      if (productionOnly) return false;
      if (range && geometry?.readOnlySource) {
        const opened = openVerifiedLiveEditorialPreview(geometry.readOnlySource, shotId, geometry.startTimeMs ?? 0, project, range, geometry.takeAudition, geometry.soundAudition, geometry.validateSoundAudition);
        if (opened) {
          if (range === 'shot') draftPreviewPaused.current = geometry.startPaused === true;
          setRetainedRehearsalPreview(retained);
        }
        return opened;
      }
      if (range === 'project') return openGenesisPreview.current(project, shotId, range, geometry);
      if (range === 'shot') {
        if (productPreviewOpenRef.current || !openGenesisPreview.current(project, shotId, 'shot', geometry)) return false;
        draftPreviewPaused.current = geometry?.startPaused === true;
        setRetainedRehearsalPreview(retained);
        return true;
      }
      if (productPreviewOpenRef.current || shotId !== shotStore.getCurrentShotId()) return false;
      setRetainedRehearsalPreview(retained);
      openDraftPreview(project, geometry?.startTimeMs, false, geometry?.startPaused);
      return true;
    },
  });

  useEffect(() => {
    if (!productionOnly) return;
    window.pandaStage.desktopAutomation?.projectChanged?.();
    const reveal = () => { if (!document.hidden) setProductionOnly(false); };
    document.addEventListener('visibilitychange', reveal);
    reveal();
    return () => document.removeEventListener('visibilitychange', reveal);
  }, [productionOnly]);
  if (productionOnly) return <></>;

  const historicalCopyFeedback = pendingHistoricalCopies.current.size ? (
    <div className="recovery-prompt" data-testid="historical-copy-pending" role="status">
      <strong>待核对的历史副本（结果未知，不会重写）</strong>
      {[...pendingHistoricalCopies.current.values()].map(command => (
        <div key={command.operationId}>
          <span>{command.projectName} · {command.parentDirectory}</span>
          <Button disabled={busy || newProjectDialogOpen || closeConfirmOpen} variant="secondary" type="button"
            onClick={() => requestHistoricalCopyTarget(targetOfHistoricalCopy(command))}>核对原副本</Button>
        </div>
      ))}
    </div>
  ) : null;
  const unreadableRecoveryBanner = projectSnapshot && sessionSnapshot.trackedProjectRoot === projectSnapshot.projectRoot && sessionSnapshot.unreadableOnly ? (
        <div className="recovery-prompt" role="status" data-testid="recovery-unreadable-only">
          <span>{sessionSnapshot.unreadableOnly} 份恢复快照无法读取，未找到可恢复版本，原件保留。</span>
          <Button disabled={busy} onClick={() => void redetectRecovery()} type="button" variant="secondary">重新检测</Button>
        </div>
      ) : null;
  const surface = (
    <main
      className="app-shell editor-shell"
      data-editor-shell-state={shellState}
      data-editor-shell-region={sessionRegion}
      data-editor-page={page}
      data-character-assembly-active={assemblyActive ? 'true' : 'false'}
      data-character-assembly-kind={assemblyKind}
      data-character-float-mode={characterFloatMode ?? undefined}
    >
      {recoveryDialog}
      {page === 'project-center' ? (
        <ProjectCenterScreen
          onExportQueue={() => setExportQueueOpen(true)}
          busy={busy || flaCharacterRecoveryRecord.kind !== 'none'}
          currentProject={projectSnapshot}
          newProjectDialogOpen={newProjectDialogOpen}
          onOpenProjectFromChooser={openProjectFromChooser}
          onOpenRecentProject={(root, id, read) => switchToRecentProject(root, id, undefined, read)}
          onRequestNewProject={() => requestNewProject(document.activeElement instanceof HTMLButtonElement ? document.activeElement : null)}
          onCreateFromTemplate={requestCreateFromTemplate}
          onRequestSaveTemplate={requestSaveTemplate}
          onProjectHandoff={requestProjectHandoff}
          onReturnToEditor={returnToEditor}
          recentRefreshToken={recentRefreshToken}
          recoveryBanner={
            <>
              {unreadableRecoveryBanner}
              {recoveryCandidate && projectSnapshot ? (
                <RecoveryCandidateBanner
                  busy={busy}
                  candidate={recoveryCandidate}
                  onCopyProtected={requestHistoricalCopy}
                  confirmingDiscard={activeDiscardTarget !== null}
                  dirtyConflict={activeRestoreConflictTarget !== null}
                  error={recoveryError}
                  notice={recoveryNotice}
                  onCancelDirtyRestore={() => setPendingRestoreConflict(null)}
                  onCancelDiscard={() => setConfirmingDiscardRecovery(null)}
                  onConfirmDirtyRestore={async () => {
                    if (!activeRestoreConflictTarget) return;
                    await restoreRecovery(true, activeRestoreConflictTarget);
                  }}
                  onDiscard={async () => {
                    if (!activeDiscardTarget) return;
                    await discardRecovery(activeDiscardTarget);
                  }}
                  onDismiss={dismissRecoveryBanner}
                  onIgnore={ignoreRecovery}
                  onRedetect={redetectRecovery}
                  onRequestDiscard={requestDiscardRecovery}
                  onRestore={() => restoreRecovery(false)}
                />
              ) : null}
              {historicalCopyFeedback}
              {genesisTaskFeedback}
              {flaCharacterRecoveryRecord.kind === 'valid' ? (
                <FlaCharacterCreateRecoveryPanel
                  credential={flaCharacterRecoveryRecord.credential}
                  onOperationStateChange={setFlaCharacterOperationState}
                  onQuery={queryPendingFlaCreateStatus}
                  onResolved={resolvePendingFlaCharacterRecovery}
                  onSafeExit={armSafeFlaCharacterClose}
                />
              ) : flaCharacterRecoveryRecord.kind === 'invalid' ? (
                <FlaCharacterCreateRecoveryUnavailable />
              ) : null}
            </>
          }
          onDismissStatus={dismissStatus}
          status={status}
        />
      ) : projectSnapshot ? (
        <div
          className="editor-layout editor-workbench"
          data-preview-surface-active={productPreviewSurfaceActive ? 'true' : 'false'}
          data-shell-mode="desktop"
          data-project-revision={projectSnapshot.revision}
          data-testid="editor-layout"
        >
          <div
            className="editor-top-region"
            inert={productPreviewOpen || newProjectDialogOpen || closeConfirmOpen || undefined}
            data-testid="editor-top-region"
          >
            {unreadableRecoveryBanner}
            {recoveryCandidate ? (
              <RecoveryCandidateBanner
                busy={busy}
                candidate={recoveryCandidate}
                onCopyProtected={requestHistoricalCopy}
                confirmingDiscard={activeDiscardTarget !== null}
                dirtyConflict={activeRestoreConflictTarget !== null}
                error={recoveryError}
                notice={recoveryNotice}
                onCancelDirtyRestore={() => setPendingRestoreConflict(null)}
                onCancelDiscard={() => setConfirmingDiscardRecovery(null)}
                onConfirmDirtyRestore={async () => {
                  if (!activeRestoreConflictTarget) return;
                  await restoreRecovery(true, activeRestoreConflictTarget);
                }}
                onDiscard={async () => {
                  if (!activeDiscardTarget) return;
                  await discardRecovery(activeDiscardTarget);
                }}
                onDismiss={dismissRecoveryBanner}
                onIgnore={ignoreRecovery}
                onRedetect={redetectRecovery}
                onRequestDiscard={requestDiscardRecovery}
                onRestore={() => restoreRecovery(false)}
              />
            ) : null}
            {historicalCopyFeedback}
            {genesisTaskFeedback}
            <ExportTaskSurface
              onCancel={() => void cancelExportTask()}
              onRetryCurrentContent={openNewExportSettings}
              onStartNewExport={openNewExportSettings}
              onHide={() => setExportSurfaceOpen(false)}
              onRetrySameSnapshot={() => void retrySameExportSnapshot()}
              onRevealOutput={(openFile, openRecovery) => void revealExportOutput(openFile, openRecovery)}
              open={exportSurfaceOpen}
              task={exportTask}
            />
          </div>
          <ActionWorkbenchContext.Provider value={actionWorkbench}>
          <CanvasPropertyPreviewProvider>
          <PendingDialoguePlacementProvider desktopWorkbench>
            <GraphicFrameTargetProvider>
              <div className="workbench-body" data-testid="editor-body" inert={productPreviewOpen || newProjectDialogOpen || closeConfirmOpen || undefined}>
                <EditorWorkbench onPanelVisibilityChange={updatePanelVisibility} panelVisibility={panelVisibility}
                  controls={workbench}
                  canHide={(panel) => {
                    if (panel === 'assets') return !assemblyActive && !characterFloatMode && !flaCharacterCommitActiveRef.current;
                    if (panel === 'stage') return !assemblyActive && !characterFloatMode;
                    return true;
                  }}
                  header={(windowMenu) => <WorkbenchCommandBar
                    windowMenu={windowMenu} snapshot={projectSnapshot} shotId={currentShotId}
                    busy={busy} previewOpen={productPreviewOpen}
                    modalOpen={closeConfirmOpen || newProjectDialogOpen || exportOptionsOpen || exportQueueOpen || performanceNotesOpen}
                    navigationBlocked={assemblyActive || Boolean(characterFloatMode) || flaCharacterRecoveryRecord.kind !== 'none'}
                    exportBusy={exportTaskIsActive(exportTask)} exportOpen={exportSurfaceOpen}
                    saveState={saveState}
                    saveFailureFeedbackDismissed={saveFailureFeedbackDismissed}
                    status={status}
                    onDismissStatus={dismissStatus}
                    onShotChange={(id) => shotStore.select(id)}
                    fileMenuTrigger={fileMenuTrigger}
                    onNew={() => { if (!blockSessionChangeDuringExport()) requestNewProject(fileMenuTrigger.current); }}
                    onOpen={() => void openProjectFromChooser()} onSave={() => void saveProject()}
                    savingRevision={saveActivity.revision}
                    recoveryWriteFailed={typeof feedback !== 'string' && feedback.instance === openInstanceId && feedback.code === 'RECOVERY_WRITE_FAILED'}
                    saveConflict={conflictInstance !== null && conflictInstance === openInstanceId}
                    onReopenDisk={() => void reopenProtectedDisk()}
                    onSaveCopy={requestSaveCopy}
                    onProjectHandoff={requestProjectHandoff}
                    onClose={requestCloseProject} onFolder={() => void openProjectFolder()}
                    onProjectCenter={openProjectCenter}
                    onImport={(kind) => {
                      workbench.current?.show('assets');
                      resourceCommands.current?.importAssets(kind);
                    }}
                    onPreview={openProductPreview} onExport={onExportVideo}
                    onRehearsal={() => setRehearsalOpen(true)}
                    onOpenTool={openCreativeTool}
                    playbackStatus={editorPlayback.status} playbackAvailable={editorPlaybackAvailable}
                    onPlaybackToggle={editorPlayback.toggle} onPlaybackStep={editorPlayback.step}
                    onExportSettings={onExportVideo}
                    onExportQueue={() => setExportQueueOpen(true)}
                    onOpenPerformanceNotes={() => setPerformanceNotesOpen(true)}
                    onCanvasView={(mode) => {
                      workbench.current?.show('stage');
                      canvasViewportStore.setMode(mode);
                    }}
                  />}
                  panels={{
                    assets: (
                      <CharacterFloatHost.Provider value={{ target: characterFloatTarget, setMode: setCharacterFloatMode }}>
                        <aside aria-label="左侧工作区" className="left-workspace" data-testid="left-workspace-scroll">
                          <ResourceActivityDock
                            key={`resource:${projectSnapshot.projectRoot}`}
                            commandsRef={resourceCommands}
                            onUpgradeBeforeImport={sessionSnapshot.upgradeSourceVersion ? kind => void saveProject(kind) : undefined}
                            onPreviewDraft={openDraftPreview}
                            onPreviewApprovedArtwork={openApprovedArtworkShotPreview}
                            panelVisible={panelVisibility.assets !== false}
                            playbackActive={editorPlaybackActive}
                            adaptivePartsActionsRef={adaptivePartsActionsRef}
                            onCreateFlaCharacter={createFlaCharacter}
                            onCreateCharacterFromGraphic={createFlaCharacterFromGraphic}
                            onCreateGenesisActor={typeof window.pandaStage?.assets?.createGenesisActor === 'function' ? createGenesisActor : undefined}
                            onImportGraphicInstance={importFlaGraphicInstance}
                            onPlaceFlaSymbol={(input, shotId, before, placement, destination) => placeLibrarySymbol(input, shotId, before, async current => {
                              session.assertNoControllerTransition();
                              const synced = await session.syncAutosave(current);
                              if (synced && !synced.ok) throw Error(synced.error.message);
                              session.assertNoControllerTransition();
                            }, placement, destination, confirmFullFrame)}
                            onQueryFlaCharacterCreateStatus={queryFlaCreateStatus}
                            flaCharacterRecoveryRecord={flaCharacterRecoveryRecord}
                            onQueryPendingFlaCharacterCreateStatus={queryPendingFlaCreateStatus}
                            onResolvePendingFlaCharacterRecovery={resolvePendingFlaCharacterRecovery}
                            onFlaCharacterRecoveryCredentialChange={setFlaCharacterRecoveryCredential}
                            onFlaCharacterOperationStateChange={setFlaCharacterOperationState}
                            onSafeFlaCharacterExit={armSafeFlaCharacterClose}
                            flaCharacterRecoveryAction={
                              recoveryCandidate && projectSnapshot ? (
                                <RecoveryCandidateBanner
                                  busy={busy}
                                  candidate={recoveryCandidate}
                                  onCopyProtected={requestHistoricalCopy}
                                  confirmingDiscard={activeDiscardTarget !== null}
                                  dirtyConflict={activeRestoreConflictTarget !== null}
                                  error={recoveryError}
                                  notice={recoveryNotice}
                                  onCancelDirtyRestore={() => setPendingRestoreConflict(null)}
                                  onCancelDiscard={() => setConfirmingDiscardRecovery(null)}
                                  onConfirmDirtyRestore={() =>
                                    restoreRecovery(
                                      true,
                                      activeRestoreConflictTarget ?? undefined,
                                    )
                                  }
                                  onDiscard={() =>
                                    discardRecovery(activeDiscardTarget ?? undefined)
                                  }
                                  onDismiss={dismissRecoveryBanner}
                                  onIgnore={ignoreRecovery}
                                  onRedetect={redetectRecovery}
                                  onRequestDiscard={requestDiscardRecovery}
                                  onRestore={() => restoreRecovery(false)}
                                />
                              ) : null
                            }
                            flaCharacterRecoveryBusy={busy}
                            onFlaCharacterCommitStateChange={setFlaCharacterCommitActive}
                            onFlaCharacterImportStart={() => workbench.current?.show('assets')}
                            snapshot={projectSnapshot}
                          />
                        </aside>
                      </CharacterFloatHost.Provider>
                    ),
                    layers: <div className="workbench-scroll" inert={assemblyActive || Boolean(characterFloatMode) || undefined}>
                      <ShotLayerListPanel onFocusParentBinding={(layerId) => {
                        workbench.current?.show('props');
                        rightWorkspace.current?.closeForPropertyFocus();
                        requestAnimationFrame(() => {
                          if (selectionStore.getSelectedLayerId() === layerId) focusLayerParentBinding();
                        });
                      }} />
                    </div>,
                    stage: <div className="workbench-stage editor-workspace-slot-canvas"
                      data-character-assembly-active={assemblyActive ? 'true' : 'false'}>
                      <div className="character-assembly-canvas-owner"
                        aria-hidden={Boolean(characterFloatMode) || assemblyActive}
                        data-character-assembly-inactive={assemblyActive ? 'true' : 'false'}
                        inert={Boolean(characterFloatMode) || assemblyActive || undefined}>
                        <div className="canvas-workspace-tools">
                          <CompositionWorkspaceControls disabled={productPreviewOpen || editorPlaybackActive || assemblyActive} />
                          <ParticleEmitterControls disabled={productPreviewOpen || editorPlaybackActive || assemblyActive} />
                          <AdjustmentLayerControls disabled={productPreviewOpen || editorPlaybackActive || assemblyActive} />
                          <NativeGraphicDrawingControls disabled={productPreviewOpen || editorPlaybackActive || assemblyActive} />
                        </div>
                        <CanvasWorkspace showHeading={false} dialogueSilence={dialogueSilence} panelVisible={panelVisibility.stage !== false}
                          onPreviewDraft={openDraftPreview}
                          objectToolbarSuspended={productPreviewOpen || editorPlaybackActive || assemblyActive || Boolean(characterFloatMode)}
                          playbackActive={editorPlaybackActive}
                          autoCameraEnabled={autoCameraEnabled}
                          rigToolsSuspended={panelVisibility.stage === false || panelVisibility.props === false || productPreviewOpen || assemblyActive || Boolean(characterFloatMode)}
                          onCharacterPartSelected={() => workbench.current?.show('props')}
                          curveDraft={visibleAnimationCurveDraft}
                          curveMotionDraft={!creativeToolSuspended ? curveMotionStageDraft : null}
                          staticArrayDraft={!creativeToolSuspended ? staticArrayDraft : null}
                          dynamicToolGuide={!creativeToolSuspended && !creativeStagePick ? dynamicToolGuide : undefined} />
                      </div>
                      <div className="character-float-host" ref={setCharacterFloatTarget} />
                      {activeAssemblySession && characterFloatMode !== 'composite' ? (
                        <CharacterAssemblyWorkbench adaptivePartsActionsRef={adaptivePartsActionsRef}
                          projectSnapshot={projectSnapshot}
                          savedProjectSnapshot={editorProjectStore.getSavedProjectSnapshot()}
                          session={activeAssemblySession} />
                      ) : null}
                    </div>,
                    props: <div className="workbench-properties"
                      inert={assemblyActive || Boolean(characterFloatMode) || undefined}
                      onPointerDownCapture={() => { if (editorPlaybackActive) editorPlayback.stop(false); }}
                      onKeyDownCapture={() => { if (editorPlaybackActive) editorPlayback.stop(false); }}>
                      <RightWorkspace ref={rightWorkspace} autoCameraEnabled={autoCameraEnabled}
                        key={projectSnapshot.projectRoot}
                        projectInstanceId={editorProjectStore.getProjectInstanceId()}
                        panelVisible={panelVisibility.props !== false}
                        dialogueAuditionEnabled={!editorPlaybackActive && !productPreviewOpen && !assemblyActive && !characterFloatMode}
                        onAutoCameraChange={setAutoCameraEnabled}>
                        {builtinActionDraft && builtinDraftShot && builtinDraftLive
                          ? <BuiltinActionWorkspace key={builtinActionDraft.token} project={projectSnapshot.project}
                              shot={builtinDraftShot} draft={builtinActionDraft} onClose={closeCreativeDraft}
                              onStatus={setStatus} onPreview={openDraftPreview} onPickStage={requestStagePick} />
                          : creativeTool && creativeToolShot && creativeToolLayer
                            ? <CreativeToolsWorkspace key={creativeTool.token} session={creativeTool}
                                shot={creativeToolShot} layer={creativeToolLayer} suspended={creativeToolSuspended}
                                onClose={closeCreativeDraft} onPreview={openDraftPreview}
                                onCurveDraft={setCurveMotionStageDraft} onArrayDraft={setStaticArrayDraft}
                                onPickStage={requestStagePick} onDynamicGuideChange={setDynamicToolGuide}
                                onApplied={(layers) => {
                                  const ids = layers.map(({ id }) => id);
                                  if (ids.length) selectionStore.setSelectedLayerIds(ids, ids[0]);
                                  closeCreativeDraft();
                                }} />
                            : <RightInspector layerListDocked autoCameraEnabled={autoCameraEnabled} onPreviewDraft={openDraftPreview}
                              onPreviewShot={(draft, shotId) => openGenesisPreview.current(draft, shotId, 'shot')}
                              editingSuspended={panelVisibility.props === false || productPreviewOpen || assemblyActive || Boolean(characterFloatMode)} />}
                      </RightWorkspace>
                    </div>,
                    curve: <div className="workbench-scroll" inert={assemblyActive || editorPlaybackActive || Boolean(characterFloatMode) || undefined}>
                      <DockedAnimationCurve onDraft={setDockedCurveDraft} />
                    </div>,
                    timeline: <div className="workbench-timeline" inert={assemblyActive || Boolean(characterFloatMode) || undefined}>
                      <TimelineDock productPreviewOpen={productPreviewOpen}
                        panelVisible={panelVisibility.timeline} auditionStopRef={timelineAuditionStop}
                        playbackStatus={editorPlayback.status} playbackWarning={editorPlayback.warning} playbackAvailable={editorPlaybackAvailable}
                        onPlaybackToggle={editorPlayback.toggle} onPlaybackStep={editorPlayback.step}
                        onPreviewCreativeIntent={openDraftPreview}
                        onPickFootContact={(layerId, apply) => requestStagePick('point', apply, layerId)}
                        onCancelFootContactPick={timelinePick ? clearCreativeStagePick : undefined}
                        onOpenInspector={() => workbench.current?.show('props')}
                        onOpenCurve={() => workbench.current?.show('curve')} />
                    </div>,
                  }}
                />
              </div>
            </GraphicFrameTargetProvider>
          </PendingDialoguePlacementProvider>
          </CanvasPropertyPreviewProvider>
          </ActionWorkbenchContext.Provider>
          {rehearsalOpen && projectSnapshot.project.shots.find(shot => shot.id === currentShotId) && (
            <RehearsalWorkbench key={`${openInstanceId}:${currentShotId}`} projectId={projectSnapshot.project.id}
              receiptChecks={directorReceiptChecks} stanceDrafts={stanceDrafts} setStanceDrafts={setStanceDrafts} sequenceRun={sequenceRun} setSequenceRun={setSequenceRun} visible={!productPreviewOpen} targetFollowingDisabled={editorPlayback.status !== 'idle'} characters={projectSnapshot.project.characters} assets={projectSnapshot.project.assets} shots={projectSnapshot.project.shots}
              shot={projectSnapshot.project.shots.find(shot => shot.id === currentShotId)!} revision={projectSnapshot.revision}
              deliveryDraftId={deliveryDraft?.instanceId === openInstanceId && deliveryDraft?.shotId === currentShotId ? deliveryDraft?.draftId : undefined}
              impactEntry={impactEntry?.instanceId === openInstanceId && impactEntry?.locator.shotId === currentShotId ? impactEntry : undefined}
              onImpactPreview={(draft, shotId) => openGenesisPreview.current(draft, shotId, 'project')}
              onEditorialPreview={openVerifiedLiveEditorialPreview}
              storyHistory={storyHistory?.instanceId === openInstanceId && storyHistory.revision === projectSnapshot.revision &&
                storyHistory.target.shotId === currentShotId && resolveEditorialStory(projectSnapshot.project, storyHistory.target) ? storyHistory.target : undefined}
              onStoryHistory={(target, observedRevision) => {
                const current = editorProjectStore.getSnapshot(), instanceId = editorProjectStore.getProjectInstanceId();
                if (!current || instanceId === null || current.revision !== observedRevision || !resolveEditorialStory(current.project, target)) return false;
                setStoryHistory({ target, revision: observedRevision, instanceId });
                shotStore.select(target.shotId);
                return true;
              }}
              onClearStoryHistory={() => setStoryHistory(undefined)}
              onOccurrenceReview={(picture, instanceId, revision) => {
                workbench.current?.show('assets');
                return resourceCommands.current?.openOccurrenceReview?.({ picture, instanceId, revision }) ?? false;
              }}
              onClose={() => { setRehearsalOpen(false); setStoryHistory(undefined); setDeliveryDraft(undefined); setImpactEntry(undefined); }} />
          )}
          {productPreviewOpen && !staleEditorialPreview ? (
            <ProductPreviewOverlay
              key={productPreviewSessionRef.current}
              autoPlay={productPreviewDraft !== null && !draftPreviewPaused.current}
              autoCameraEnabled={autoCameraEnabled}
              initialRange={productPreviewDraft ? draftPreviewRange.current :
                returnScreening.current?.sessionId === productPreviewSessionId && !returnScreening.current.shotId ? 'project' : 'shot'}
              initialTimeMs={productPreviewDraft ? draftPreviewTime.current : 0}
              previewGeometry={productPreviewDraft && draftPreviewGeometry.current ? { ...draftPreviewGeometry.current,
                fit: draftPreviewGeometry.current.fit === 'cover' ? 'crop' : 'fit', transparent: false } : undefined}
              takeAudition={productPreviewDraft ? draftPreviewGeometry.current?.takeAudition : undefined}
              soundAudition={productPreviewDraft ? draftPreviewGeometry.current?.soundAudition : undefined}
              validateSoundAudition={productPreviewDraft ? draftPreviewGeometry.current?.validateSoundAudition : undefined}
              onSceneCut={productPreviewDraft && draftPreviewRange.current === 'project' && projectSnapshot.project.editorialSequences?.some(sequence => sequence.id ===
                productPreviewDraft.activeEditorialSequenceId && sequence.cameraCut) ? draftSceneCutEditor.current : undefined}
              dialogueSilence={dialogueSilence}
              onAutoCameraChange={setAutoCameraEnabled}
              onClose={closeProductPreview}
              onExport={productPreviewDraft ? undefined : range => {
                if (!productPreviewOpenRef.current || productPreviewSessionRef.current !== productPreviewSessionId) return;
                const shotId = range === 'shot' ? genesisPreviewShotRef.current ?? previewShot ?? currentShotId : undefined;
                const cameraMode = autoCameraEnabled ? 'speaker-focus' : 'static';
                if (openInstanceId === null || (range === 'shot' && !shotId)) return;
                closeProductPreview();
                cancelProductPreviewFocusRestore();
                screening.current = { silence: dialogueSilence ?? {}, snapshot: projectSnapshot, instance: openInstanceId, shotId: shotId ?? undefined, cameraMode,
                  token: window.pandaStage.exportPreparation.pinReview?.({ projectRoot: projectSnapshot.projectRoot,
                    projectId: projectSnapshot.project.id, openInstanceId, revision: projectSnapshot.revision,
                    cameraMode, dialogueSilence, shotId: shotId ?? undefined }).catch(() => null) ?? Promise.resolve(null) };
                setExportFromPreview(range);
                setExportOptionsOpen(true);
              }}
              onHandoffReady={commitProductPreviewSurface}
              project={projectSnapshot.project}
              draftProject={productPreviewDraft}
              mediaSource={approvedArtworkPreviewMedia ?? retainedPreviewMedia}
              layerEffectPreview={!productPreviewDraft &&
                layerEffectPreview?.projectInstanceId === openInstanceId &&
                layerEffectPreview?.revision === projectSnapshot.revision
                ? layerEffectPreview : undefined}
              projectRoot={liveEditorialPreview?.projectRoot ?? projectSnapshot.projectRoot}
              shotId={genesisPreviewShotRef.current ?? previewShot ?? currentShotId}
              surfaceActive={productPreviewSurfaceActive}
            />
          ) : null}
          {exportOptionsOpen ? <ExportOptionsDialog
            key={`${openInstanceId}:${screening.current?.shotId ?? currentShotId}`}
            project={projectSnapshot.project}
            shot={projectSnapshot.project.shots.find(({ id }) => id === (screening.current?.shotId ?? currentShotId))}
            selectedLayerId={selectionStore.getSelectedLayerId()}
            editingCompositionId={editorProjectStore.getCompositionDefinition()?.id}
            initial={recentExportPreferences ?? projectSnapshot.project.exportPreferences ?? DEFAULT_EXPORT_PREFERENCES}
            projectRoot={projectSnapshot.projectRoot}
            dialogueSilence={dialogueSilence}
            resourceContext={openInstanceId === null ? undefined : {
              projectRoot: projectSnapshot.projectRoot, projectId: projectSnapshot.project.id,
              openInstanceId, revision: projectSnapshot.revision,
            }}
            initialPreviewRange={exportFromPreview}
            autoCameraEnabled={autoCameraEnabled}
            playheadMs={timelineUiStore.getSnapshot().currentTimeMs}
            onCancel={() => setExportOptionsOpen(false)} onExport={confirmExportOptions}
            onOpenCompletion={() => {
              setExportOptionsOpen(false);
              workbench.current?.show('assets');
              resourceCommands.current?.openAssetLibrary?.();
            }}
          /> : null}
          {graphicFallbackDialog}
          {closeConfirmOpen ? (
            <CloseConfirmDialog
              busy={busy}
              dirty={projectSnapshot.dirty}
              onChoose={(choice) => void closeProject(choice)}
              opener={fileMenuTrigger.current}
              projectName={projectSnapshot.project.name}
              status={closeConfirmStatus}
            />
          ) : null}
        </div>
      ) : null}
      {newProjectDialogOpen ? (projectTemplateMode?.kind === 'handoff' ? (
        <ProjectHandoffDialog recovery={handoffRecovery.current} source={projectSnapshot && openInstanceId !== null ? {
          name: projectSnapshot.project.name, projectId: projectSnapshot.project.id, instanceId: openInstanceId,
          revision: projectSnapshot.revision, dirty: projectSnapshot.dirty, notes: projectSnapshot.project.arsenalNotes ?? [], shots: projectSnapshot.project.shots,
        } : null} opener={newProjectOpener.current} onClose={cancelNewProject} />
      ) : (
        <NewProjectDialog
          busy={busy}
          mode={projectTemplateMode?.kind}
          onDiscardAndSwitch={projectTemplateMode?.kind === 'upgrade' && projectTemplateMode.switchAfter ? () => {
            const next = projectTemplateMode.switchAfter!;
            try { next.check(); } catch { setNewProjectStatus('试改已变化，请取消后重新切换。'); return; }
            cancelNewProject();
            setBusy(true);
            void resumeTrialSwitch(next, {
              choice: 'discard',
              check: () => {
                if (projectTemplateMode.instance !== editorProjectStore.getProjectInstanceId() ||
                    projectSnapshot !== editorProjectStore.getEditingSnapshot()) throw Error('试改已变化，请重新切换。');
              },
            }).catch(error => setStatus(projectOpenErrorMessage(error))).finally(() => setBusy(false));
          } : undefined}
          onIndependentCopy={projectTemplateMode?.kind === 'upgrade' && (projectTemplateMode.closeAfter || projectTemplateMode.switchAfter) ? undefined : requestSaveCopy}
          onContinueUpgrade={sessionSnapshot.upgradeDestination && !(projectTemplateMode?.kind === 'upgrade' && (projectTemplateMode.closeAfter || projectTemplateMode.switchAfter)) ? () => {
            const destination = session.getSnapshot().upgradeDestination;
            const current = editorProjectStore.getSnapshot();
            if (!destination || !current || projectTemplateMode?.kind !== 'upgrade' ||
                projectTemplateMode.instance !== editorProjectStore.getProjectInstanceId()) return;
            cancelNewProject();
            void switchToRecentProject(destination, current.project.id).catch(error => setStatus(projectOpenErrorMessage(error)));
          } : undefined}
          recheckingCopy={projectTemplateMode?.kind === 'save-recovery-copy' && Boolean(findPendingHistoricalCopy(projectTemplateMode.target))}
          onCancel={cancelNewProjectDialog}
          cancellableBusy={projectTemplateMode?.kind === 'upgrade' && !!upgradeOperation.current}
          opener={newProjectOpener.current}
          onChooseParentDirectory={chooseNewProjectParentDirectory}
          onCreateProject={createProject}
          onParentDirectoryBlur={() =>
            setNewProjectParentDirectoryTouched(true)
          }
          onParentDirectoryChange={(value) => {
            setNewProjectParentDirectoryTouched(true);
            setNewProjectParentDirectory(value);
          }}
          onProjectNameBlur={() => setNewProjectNameTouched(true)}
          onProjectNameChange={(value) => {
            setNewProjectNameTouched(true);
            setNewProjectName(value);
          }}
          parentDirectory={newProjectParentDirectory}
          parentDirectoryTouched={newProjectParentDirectoryTouched}
          projectName={newProjectName}
          templateSummary={projectTemplateMode?.kind === 'from-template' ? projectTemplateMode.summary : null}
          projectNameTouched={newProjectNameTouched}
          status={newProjectStatus}
          seriesFields={projectTemplateMode?.kind === 'save-template' ? <fieldset disabled={busy}>
            <legend>可复用系列模板</legend>
            <label><input type="checkbox" checked={!!seriesTemplateInput} onChange={event => {
              setSeriesPlanMessage('');
              setSeriesTemplateInput(event.target.checked ? {
                seriesId: crypto.randomUUID(), templateId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: 1,
                retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [],
              } : undefined);
            }} />建立带版本与可替换槽位的系列模板</label>
            {seriesTemplateInput && <>
              <label>系列 ID<input value={seriesTemplateInput.seriesId} onChange={event =>
                setSeriesTemplateInput({ ...seriesTemplateInput, seriesId: event.target.value })} /></label>
              <label>模板 ID<input value={seriesTemplateInput.templateId} onChange={event =>
                setSeriesTemplateInput({ ...seriesTemplateInput, templateId: event.target.value })} /></label>
              <label>版本号<input type="number" min={1} value={seriesTemplateInput.version} onChange={event =>
                setSeriesTemplateInput({ ...seriesTemplateInput, version: Number(event.target.value) })} /></label>
              {Object.entries({ actors: '演员和变体', sets: '可复用布景', recipes: '多人配方', director: '导演规则',
                subtitles: '字幕样式', delivery: '交付包装及片头尾' }).map(([key, label]) => {
                const policy = key as keyof SeriesTemplateOptions['retain'];
                return <label key={key}><input type="checkbox" checked={seriesTemplateInput.retain[policy]} onChange={event =>
                  setSeriesTemplateInput({ ...seriesTemplateInput, retain: { ...seriesTemplateInput.retain, [policy]: event.target.checked } })} />{label}</label>;
              })}
              <button type="button" onClick={() => {
                const project = editorProjectStore.getSnapshot()?.project;
                if (!project) return;
                const newSlots = project.characters.slice(0, 16).map(actor => ({ id: crypto.randomUUID(), label: actor.name,
                  kind: 'actor' as const, defaultId: actor.id, required: true }));
                setSeriesTemplateInput({ ...seriesTemplateInput, slots: [...newSlots, ...seriesTemplateInput.slots.filter(slot => slot.kind !== 'actor')] });
              }}>把现有演员设为本集可替换槽位</button>
              {editorProjectStore.getSnapshot()?.project && <SeriesTemplateSlots project={editorProjectStore.getSnapshot()!.project}
                slots={seriesTemplateInput.slots} onChange={slots => {
                  setSeriesPlanMessage('');
                  setSeriesTemplateInput({ ...seriesTemplateInput, slots });
                }} />}
              <button type="button" onClick={() => {
                const project = editorProjectStore.getSnapshot()?.project;
                if (!project) return;
                try {
                  const plan = planSeriesTemplate(project, seriesTemplateInput);
                  const d = plan.dependencies;
                  setSeriesPlanMessage(plan.issues.join('；') || `将带走 ${d.actors.length} 个演员、${d.sets.length} 套布景、${d.recipes.length} 个配方、${d.deliveries.length} 个包装；${plan.missing.length} 个槽位需在分集指定。`);
                } catch (error) { setSeriesPlanMessage(error instanceof Error ? error.message : String(error)); }
              }}>预览依赖与槽位</button>
              {seriesPlanMessage && <p role="status">{seriesPlanMessage}</p>}
            </>}
          </fieldset> : projectTemplateMode?.kind === 'from-template' && projectTemplateMode.summary.series?.kind === 'template'
          ? <><SingleSeriesEpisodeFields template={projectTemplateMode.summary} draft={episodeInput} busy={busy} onChange={setEpisodeInput} />
          <SeriesBatchPanel template={projectTemplateMode.summary} directory={newProjectParentDirectory} defaults={{ ...episodeInput, resourceMode: episodeInput.resourceMode ?? 'frozen' }}
            onOpenScene={target => void openSavedRoughCutAppearance(target)}
            onOpen={(root, focus) => {
              cancelNewProject();
              if (!focus) { void switchToProject(root); return; }
              void switchToRecentProject(root, focus.projectId).then(result => {
                const opened = editorProjectStore.getSnapshot();
                if (result.status !== 'opened' || opened?.projectRoot !== root || opened.project.id !== focus.projectId) return;
                const shot = opened.project.shots.find(item => item.id === focus.shotId);
                if (!shot) { setStatus('原镜头已不在该工程，请重新核对粗剪。'); return; }
                shotStore.select(shot.id);
                if (focus.layerId && shot.layers.some(layer => layer.id === focus.layerId)) selectionStore.select(focus.layerId);
                else if (focus.layerId) setStatus('原替代物已变化，请查看本镜头后重新核对。');
              }).catch(error => setStatus(projectOpenErrorMessage(error)));
            }} /></> : undefined}
        />
      )) : null}
      {performanceNotesOpen && projectSnapshot && page === 'editor' && <PerformanceNotesDialog
        key={projectSnapshot.projectRoot} snapshot={projectSnapshot} shotId={currentShotId}
        openInstanceId={editorProjectStore.getProjectInstanceId() ?? 0}
        onClose={() => setPerformanceNotesOpen(false)} />}
      {exportQueueOpen && <ExportQueueDialog onClose={() => setExportQueueOpen(false)}
        onOpenScene={target => void openSavedRoughCutAppearance(target)}
        currentProjectId={projectSnapshot?.project.id} currentProjectRoot={projectSnapshot?.projectRoot}
        prepareActorRetry={async segment => {
          const captured = editorProjectStore.getSnapshot(), instance = editorProjectStore.getProjectInstanceId();
          if (!captured || instance === null) throw Error('PROJECT_SESSION_CHANGED');
          const projection = projectActorDelivery(captured.project, segment);
          const silence = await captureDialogueSilence({ project: projection.project, projectRoot: captured.projectRoot, openInstanceId: instance });
          if (editorProjectStore.getSnapshot() !== captured || editorProjectStore.getProjectInstanceId() !== instance) throw Error('PROJECT_SNAPSHOT_CHANGED');
          return { revision: captured.revision, openInstanceId: instance, dialogueSilence: silence };
        }} openImpact={entry => {
          const instanceId = selectDeliveryImpactOccurrence(entry.locator, openInstanceId);
          if (instanceId === undefined) return false;
          setDeliveryDraft(undefined);
          setImpactEntry({ ...entry, instanceId });
          setExportQueueOpen(false);
          setRehearsalOpen(true);
          return true;
        }} openDraft={locator => {
          const current = editorProjectStore.getEditingSnapshot();
          const instanceId = editorProjectStore.getProjectInstanceId();
          if (!current || instanceId === null || instanceId !== openInstanceId || current.project.id !== locator.projectId ||
            !current.project.shots.some(shot => shot.id === locator.shotId)) return;
          shotStore.select(locator.shotId);
          setImpactEntry(undefined);
          setDeliveryDraft({ ...locator, instanceId });
          setExportQueueOpen(false);
          setRehearsalOpen(true);
        }} />}
    </main>
  );
  return (
    <LayerEffectPreviewDispatch.Provider value={setLayerEffectPreview}>
      <LayerEffectPreviewContext.Provider value={layerEffectPreview}>
        <AnimationCurveDraftDispatch.Provider value={setAnimationCurveDraft}>
          <AnimationCurveDraftOwnership.Provider value={{ current: visibleAnimationCurveDraft, clearIfCurrent: clearCurveDraftIfCurrent }}>
          <ExportForegroundPlaybackProvider projectRoot={projectSnapshot?.projectRoot} projectId={projectSnapshot?.project.id}
            openInstanceId={openInstanceId} editorPlaybackActive={editorPlaybackActive}>
            <CharacterArmToolProvider><GenesisScriptContext.Provider value={genesisScriptActions}>{surface}</GenesisScriptContext.Provider></CharacterArmToolProvider>
          </ExportForegroundPlaybackProvider>
          </AnimationCurveDraftOwnership.Provider>
        </AnimationCurveDraftDispatch.Provider>
      </LayerEffectPreviewContext.Provider>
    </LayerEffectPreviewDispatch.Provider>
  );
}
