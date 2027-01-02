import { tryParseImageAppend } from '../../domain/models/project';
import { consumeParsedOpen } from '../window-contracts';
import { bindEditorSnapshot } from '../../domain/editor-project-edit';
import { sameSerializedValue } from '../../shared/json-value-equality';
import { shareValidatedShotInputs } from '../../domain/validated-shot-sharing';
import { projectCompositionShot } from '../../domain/models/shot';
import { followEffectCues } from '../../domain/services/EffectCueService';
import { guardFinalShots } from '../../domain/services/ShotFinalService';
import { preserveShotTakes } from '../../domain/services/ShotTakeService';
import {
  ProjectSchema,
  reconcileFlaGraphicLayerOverrides,
  reconcileSharedSceneLocalOverrides,
  scanAssetReferences,
  tryParseProjectEdit,
  type Asset,
  type Project,
} from '../../domain';
import type {
  ExecuteHistoryOptions,
  HistoryReplayEffects,
} from '../../history/HistoryCommand';
import { HistoryStore } from '../../history/HistoryStore';
import { ProjectCommand } from '../../history/commands/ProjectCommand';
import { describeProjectChangeSet, type EditorProjectChangeSet } from './editorProjectChangeSet';

export interface EditorProjectSnapshot {
  projectRoot: string;
  project: Project;
  dirty: boolean;
  revision: number;
}

export interface SavedEditorProjectSnapshot {
  projectRoot: string;
  project: Project;
}

export type SaveAcknowledgement = 'current' | 'stale';

export interface EditorProjectStaleGuard {
  readonly snapshot: EditorProjectSnapshot;
  readonly projectInstanceId?: number | null;
  readonly projectJson?: string;
  readonly onStale: () => Error;
}

export interface EditorProjectEditOptions {
  /** Guard the formal revision but apply a scoped edit to the active projection. */
  readonly editProjection?: boolean;
  /** Validate or capture a receipt from the final canonical state without publishing it first. */
  beforeCommit?: (current: Project, next: Project) => void;
  readonly label?: string;
  readonly history?: ExecuteHistoryOptions;
  readonly replayEffects?: HistoryReplayEffects;
  readonly guard?: EditorProjectStaleGuard;
  readonly noProjectMessage?: string;
}

export interface EditorProjectTransformResult<T> {
  readonly project: Project;
  readonly value: T;
  readonly label?: string;
  readonly history?: ExecuteHistoryOptions;
  readonly replayEffects?: HistoryReplayEffects;
}

export interface EditorProjectEditResult<T> {
  readonly project: Project;
  readonly changed: boolean;
  readonly value: T;
}

export interface EditorProjectOperationLease {
  readonly projectRoot: string;
  readonly projectId: string;
  readonly revision: number;
  readonly openInstanceId: number;
  readonly token: symbol;
}

interface ActiveEditorProjectOperation {
  readonly lease: EditorProjectOperationLease;
  committed: boolean;
}

const PRESENTATION_DEADLINE_MS = 80;
const CAPTURE_QUIET_MS = 32;
type Listener = () => void;
type ChangeListener = (change: EditorProjectChangeSet) => void;

interface CompositionEditorScope { definitionId: string; editShotId: string }
export class EditorProjectStore {
  private snapshot: EditorProjectSnapshot | null = null;
  private readonly compositionScopes: CompositionEditorScope[] = [];
  private compositionViewCache: { snapshot: EditorProjectSnapshot; scope: CompositionEditorScope; view: EditorProjectSnapshot } | null = null;
  /** The acknowledged immutable Project may be reached again by Undo at a later revision. */
  private savedProject: Project | null = null;
  private lastSavedRevision = 0;
  /** Runtime-only identity for one open Project instance. */
  private nextProjectInstanceId = 0;
  private activeProjectInstanceId: number | null = null;
  private activeProjectOperation: ActiveEditorProjectOperation | null = null;
  private assetDeletion: { readonly assetIds: ReadonlySet<string>; readonly primaryId: string } | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly views = new Set<Listener>();
  private coalesceViews = false;
  private presentationTimer?: number;
  private presentationDeadline = 0;
  private pendingCapture = false;
  private presentingBatch = false;
  readonly isPresentingBatch = () => this.presentingBatch;
  private presentationFrame?: number;
  private wroteThisFrame = false;
  private quietUntil = 0;
  private lastCaptureAt?: number;
  private groupCaptures = false;
  private snapshotSync?: Promise<void>;
  private readonly changeListeners = new Set<ChangeListener>();
  private publishedSnapshot: EditorProjectSnapshot | null = null;
  private publishedInstanceId: number | null = null;

  constructor(readonly history = new HistoryStore()) {}

  readonly getSnapshot = (): EditorProjectSnapshot | null => this.snapshot;

  readonly ownsValidatedSnapshot = (project: Project): boolean => {
    const cache = this.compositionViewCache;
    return this.snapshot?.project === project || Boolean(cache && cache.snapshot === this.snapshot &&
      cache.scope === this.compositionScopes.at(-1) && cache.view.project === project);
  };

  readonly getCompositionDefinition = () => {
    const active = this.compositionScopes.at(-1);
    return active ? this.snapshot?.project.compositions?.find(item => item.id === active.definitionId) : undefined;
  };

  readonly getEditingSnapshot = (): EditorProjectSnapshot | null => {
    const snapshot = this.snapshot;
    const scope = this.compositionScopes.at(-1);
    const definition = this.getCompositionDefinition();
    if (!snapshot || !scope || !definition) return snapshot;
    const cached = this.compositionViewCache;
    if (cached?.snapshot === snapshot && cached.scope === scope) return cached.view;
    const view = { ...snapshot, project: { ...snapshot.project,
      shots: [...snapshot.project.shots, projectCompositionShot(definition.content, scope.editShotId, definition.id)],
    } };
    this.compositionViewCache = { snapshot, scope, view };
    bindEditorSnapshot(view.project, this.ownsValidatedSnapshot);
    return view;
  };

  enterComposition(definitionId: string) {
    this.assertNoProjectOperation();
    if (!this.requireSnapshot().project.compositions?.some(item => item.id === definitionId)) throw new Error('找不到合成。');
    const scope = { definitionId, editShotId: crypto.randomUUID() };
    this.compositionScopes.push(scope);
    this.notifyListeners();
    return scope.editShotId;
  }

  exitComposition() {
    this.compositionScopes.pop();
    this.compositionViewCache = null;
    this.notifyListeners();
  }

  private unwrapCompositionEdit(current: Project, view: Project): Project {
    const scope = this.compositionScopes.at(-1);
    const content = scope && view.shots.find(shot => shot.id === scope.editShotId);
    const definition = scope && current.compositions?.find(item => item.id === scope.definitionId);
    if (!content || !definition) return view;
    const formal = view.compositions?.find(item => item.id === definition.id);
    const unwrapped = { ...view, shots: view.shots.filter(shot => shot.id !== scope.editShotId) };
    const edited = { ...content, id: definition.content.id };
    delete edited.projectedCompositionId;
    const serialized = JSON.stringify(edited);
    // A formal command can modify the definition while the temporary editor
    // shot is still present. An unchanged projection must never replace it.
    if (serialized === JSON.stringify(definition.content)) return unwrapped;
    if (!formal) throw new Error('合成已被移除，未保存临时镜头的修改。');
    if (formal.content !== definition.content && JSON.stringify(formal.content) !== JSON.stringify(definition.content)) {
      if (JSON.stringify(formal.content) === serialized) return unwrapped;
      throw new Error('同一操作同时更改了正式合成与临时镜头，未覆盖任何修改。');
    }
    return { ...unwrapped, compositions: view.compositions?.map(item => item.id === definition.id
      ? { ...item, updatedAt: view.updatedAt, content: edited } : item) };
  }

  /** Read the last acknowledged save from this store's existing saved baseline. */
  readonly getSavedProjectSnapshot = (): SavedEditorProjectSnapshot | null => {
    const snapshot = this.snapshot;
    if (!snapshot || !this.savedProject) return null;
    return { projectRoot: snapshot.projectRoot, project: this.savedProject };
  };

  /**
   * Returns the identity of the current open instance, not the persisted
   * Project identity or revision. Canvas continuity uses this to distinguish a
   * same-path close/reopen from an ordinary edit in one still-open instance.
   */
  readonly getProjectInstanceId = (): number | null =>
    this.activeProjectInstanceId;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Only React views opt in. Selection, transactions and change subscribers stay synchronous. */
  readonly subscribePresentation = (listener: Listener): (() => void) => {
    this.views.add(listener);
    return () => this.views.delete(listener);
  };

  /** History itself is synchronous. Only its toolbar can wait for the pending view. */
  readonly subscribeHistoryPresentation = (listener: Listener): (() => void) => {
    const offView = this.subscribePresentation(listener);
    const offHistory = this.history.subscribe(() => {
      if (this.presentationTimer === undefined) listener();
    });
    return () => { offView(); offHistory(); };
  };

  runCoalescedPresentation<T>(edit: () => T): T {
    const previous = this.coalesceViews;
    this.coalesceViews = true;
    try {
      return edit();
    } finally {
      this.coalesceViews = previous;
      if (this.presentationTimer !== undefined) {
        const now = performance.now();
        this.quietUntil = now + 16;
        this.groupCaptures = this.lastCaptureAt === undefined || now - this.lastCaptureAt < PRESENTATION_DEADLINE_MS;
      }
    }
  }

  /** Keep a pending automation read ahead of a quiet-frame repaint. Input
   * and the original 80 ms deadline can still flush the view immediately. */
  trackSnapshotSync(update: Promise<void>): void {
    if (this.presentationTimer === undefined) return;
    // Give the first or a closely following capture two quiet frames.
    // A spaced-out edit keeps the ordinary one-frame wait. Never move
    // the deadline, or delay the explicit flush on local input.
    this.lastCaptureAt = performance.now();
    this.pendingCapture = true;
    if (this.groupCaptures) this.quietUntil = this.lastCaptureAt + CAPTURE_QUIET_MS;
    this.snapshotSync = update;
    const settled = () => { if (this.snapshotSync === update) this.snapshotSync = undefined; };
    void update.then(settled, settled);
  }

  /** If two more quiet frames will not fit, draw alongside the worker
   * after replying, before another edit collides with the fixed deadline. */
  flushPresentationAfterCapture(snapshot: EditorProjectSnapshot): void {
    if (this.presentationTimer !== undefined && !this.snapshotSync && this.snapshot === snapshot &&
        this.groupCaptures && this.presentationDeadline < performance.now() + CAPTURE_QUIET_MS) {
      this.flushPresentation();
    }
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) listener();
    if (!this.coalesceViews || typeof window === 'undefined' || window.document.hidden) {
      this.present();
    } else if (this.views.size) {
      this.wroteThisFrame = true;
      if (this.presentationTimer !== undefined) return;
      // IPC replies may span multiple frames. Present on the first quiet frame,
      // with a non-sliding deadline for continuous writes or a throttled rAF.
      this.presentationDeadline = performance.now() + PRESENTATION_DEADLINE_MS;
      this.presentationTimer = window.setTimeout(this.flushPresentation, PRESENTATION_DEADLINE_MS);
      this.presentationFrame = window.requestAnimationFrame?.(this.afterFrame);
    }
  }

  private readonly afterFrame = (): void => {
    this.presentationFrame = undefined;
    // A delayed pair of animation callbacks can run almost back-to-back.
    if (!this.wroteThisFrame && !this.snapshotSync && performance.now() >= this.quietUntil) {
      this.flushPresentation();
      return;
    }
    this.wroteThisFrame = false;
    this.presentationFrame = window.requestAnimationFrame(this.afterFrame);
  };

  readonly flushPresentation = (): boolean => {
    if (this.presentationTimer === undefined) return false;
    this.present();
    return true;
  };

  private present(): void {
    this.snapshotSync = undefined;
    if (this.presentationFrame !== undefined) {
      window.cancelAnimationFrame(this.presentationFrame);
      this.presentationFrame = undefined;
    }
    this.presentingBatch = this.pendingCapture;
    this.pendingCapture = false;
    if (this.presentationTimer !== undefined) {
      window.clearTimeout(this.presentationTimer);
      this.presentationTimer = undefined;
    }
    for (const listener of this.views) listener();
    // React commits external store listeners in the current microtask turn.
    if (this.presentingBatch) queueMicrotask(() => { this.presentingBatch = false; });
  }

  /** Scoped consumers can ignore unaffected Project edits without another store. */
  readonly subscribeChanges = (listener: ChangeListener): (() => void) => {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  };

  nextOpenInstance(): number { return this.nextProjectInstanceId + 1; }
  abandonOpenInstance(id: number): void {
    this.nextProjectInstanceId = Math.max(this.nextProjectInstanceId, id);
  }

  /** Restore only into a new renderer. The Main-held saved version, not the
   * latest disk read, remains the comparison point for Undo and pending saves. */
  reconnect(input: import('../../shared/recovery-api').ReconnectedSession): void {
    this.assertNoProjectOperation();
    if (this.snapshot || this.nextProjectInstanceId || input.savedRevision > input.revision ||
        input.project.id !== input.saved.id || input.project.createdAt !== input.saved.createdAt ||
        (!input.dirty && !sameSerializedValue(input.project, input.saved))) {
      throw Error('工程已切换，请重新接手。');
    }
    this.history.clear();
    this.nextProjectInstanceId = this.activeProjectInstanceId = input.openInstanceId;
    this.savedProject = input.saved;
    this.lastSavedRevision = input.savedRevision;
    this.snapshot = { projectRoot: input.projectRoot, project: input.project, revision: input.revision, dirty: input.dirty };
    if (input.history) this.history.restoreTrial(input.project, input.history, next => this.applyHistoryProject(next), input.saved);
    this.emit();
  }

  open(projectRoot: string, rawProject: Project, upgradedFrom?: EditorProjectSnapshot, recoveryOnly = false): void {
    this.assertNoProjectOperation();
    if (upgradedFrom && (this.snapshot !== upgradedFrom || !sameSerializedValue(upgradedFrom.project, rawProject)))
      throw new Error('升级前的编辑已变化，请先核对新版。');
    if (!upgradedFrom) this.history.clear();
    this.compositionScopes.length = 0;
    this.compositionViewCache = null;
    const project = consumeParsedOpen(projectRoot, rawProject) ? rawProject : ProjectSchema.parse(rawProject);
    this.assetDeletion = null;
    this.activeProjectInstanceId = ++this.nextProjectInstanceId;
    this.savedProject = recoveryOnly ? null : project;
    this.lastSavedRevision = 0;
    this.snapshot = {
      projectRoot,
      project,
      dirty: recoveryOnly,
      revision: 0,
    };
    this.emit();
  }

  assertSnapshotCurrent(guard: EditorProjectStaleGuard): EditorProjectSnapshot {
    const current = this.snapshot;
    if (
      !current ||
      current !== guard.snapshot ||
      current.project !== guard.snapshot.project ||
      (guard.projectInstanceId !== undefined &&
        this.activeProjectInstanceId !== guard.projectInstanceId) ||
      current.projectRoot !== guard.snapshot.projectRoot ||
      current.project.id !== guard.snapshot.project.id ||
      current.revision !== guard.snapshot.revision ||
      (guard.projectJson !== undefined &&
        JSON.stringify(current.project) !== guard.projectJson)
    ) {
      throw guard.onStale();
    }
    return current;
  }

  editProject(
    transform: (project: Project, snapshot: EditorProjectSnapshot) => Project,
    labelOrOptions: string | EditorProjectEditOptions = 'Edit project',
  ): Project {
    return this.editProjectWithResult(
      (project, snapshot) => ({ project: transform(project, snapshot), value: undefined }),
      labelOrOptions,
    ).project;
  }

  editProjectWithResult<T>(
    transform: (
      project: Project,
      snapshot: EditorProjectSnapshot,
    ) => EditorProjectTransformResult<T>,
    labelOrOptions: string | EditorProjectEditOptions = 'Edit project',
  ): EditorProjectEditResult<T> {
    this.assertNoProjectOperation();
    const opts = typeof labelOrOptions === 'string' ? { label: labelOrOptions } : labelOrOptions;
    const current = opts.guard
      ? this.assertSnapshotCurrent(opts.guard)
      : this.requireSnapshot(opts.noProjectMessage);
    const instanceId = this.activeProjectInstanceId;
    const beforeJson = opts.guard
      ? (opts.guard.projectJson ?? JSON.stringify(current.project))
      : undefined;
    const editing = opts.guard && !opts.editProjection ? current : this.getEditingSnapshot() ?? current;
    const result = transform(editing.project, editing);
    const editedProject = result.project === editing.project ? current.project : this.unwrapCompositionEdit(current.project, result.project);
    if (opts.guard) {
      this.assertSnapshotCurrent({
        ...opts.guard,
        snapshot: current,
        projectInstanceId: instanceId,
        projectJson: beforeJson,
      });
    } else if (
      this.snapshot !== current ||
      this.activeProjectInstanceId !== instanceId
    ) {
      throw new Error('The open Project changed during the edit.');
    }
    const committed = this.commitProject(
      current,
      editedProject,
      result.label ?? opts.label ?? 'Edit project',
      result.history ?? opts.history,
      result.replayEffects ?? opts.replayEffects,
      opts.beforeCommit,
    );
    return {
      project: committed.project,
      changed: committed.changed,
      value: result.value,
    };
  }

  updateProject(
    rawProject: Project,
    label = 'Edit project',
    options: ExecuteHistoryOptions = {},
    replayEffects: HistoryReplayEffects = {},
  ): void {
    this.assertNoProjectOperation();
    const current = this.requireSnapshot();
    this.commitProject(current, this.unwrapCompositionEdit(current.project, rawProject), label, options, replayEffects);
  }

  private commitProject(
    current: EditorProjectSnapshot,
    rawProject: Project,
    label: string,
    options: ExecuteHistoryOptions = {},
    replayEffects: HistoryReplayEffects = {},
    beforeCommit?: EditorProjectEditOptions['beforeCommit'],
  ): { project: Project; changed: boolean } {
    if (rawProject === current.project) {
      return { project: current.project, changed: false };
    }
    rawProject = followEffectCues(current.project, rawProject);
    const local = tryParseProjectEdit(current.project, rawProject);
    const parsedProject = local ?? ProjectSchema.parse(rawProject);
    this.assertSameProject(current.project, parsedProject);
    // Validated immutable catalogs that the domain transform did not replace
    // keep their original identity across motion-only commits and History.
    // Changed catalogs and all untrusted data keep the parsed canonical form.
    const previous = current.project;
    const canonical = {
      ...parsedProject,
      shots: local?.shots ?? shareValidatedShotInputs(previous, rawProject, parsedProject),
      assets: rawProject.assets === previous.assets ? previous.assets : parsedProject.assets,
      animations: rawProject.animations === previous.animations ? previous.animations : parsedProject.animations,
      characters: rawProject.characters === previous.characters ? previous.characters : parsedProject.characters,
    };
    const project = preserveShotTakes(previous, reconcileSharedSceneLocalOverrides(
      previous,
      reconcileFlaGraphicLayerOverrides(previous, canonical),
    ));
    guardFinalShots(previous, project);
    if (sameSerializedValue(project, current.project)) {
      return { project: current.project, changed: false };
    }
    this.history.checkPendingEdit(current.project, project);
    beforeCommit?.(current.project, project);
    this.history.execute(
      new ProjectCommand(
        label,
        current.project,
        project,
        (next) => this.applyHistoryProject(next),
        replayEffects,
      ),
      options,
    );
    return { project, changed: true };
  }

  restore(rawProject: Project, trialHistory?: string): void {
    this.assertNoProjectOperation();
    const current = this.requireSnapshot();
    const parsedProject = ProjectSchema.parse(rawProject);
    this.assertSameProject(current.project, parsedProject);
    const project = reconcileFlaGraphicLayerOverrides(current.project, parsedProject);
    this.assertAssetDeleteCompatible(current.project, project);
    this.history.clear();
    if (trialHistory) this.history.restoreTrial(project, trialHistory, next => this.applyHistoryProject(next), this.savedProject ?? undefined);
    this.snapshot = {
      ...current,
      project,
      dirty: true,
      revision: current.revision + 1,
    };
    this.emit();
  }

  undo(): boolean {
    this.assertNoProjectOperation();
    return this.history.undo();
  }

  redo(): boolean {
    this.assertNoProjectOperation();
    return this.history.redo();
  }

  beginAssetDelete(assetId: string): () => void {
    return this.beginAssetDeleteBatch([assetId]);
  }

  beginAssetDeleteBatch(assetIds: readonly string[]): () => void {
    this.assertNoProjectOperation();
    const uniqueIds = [...new Set(assetIds)];
    if (uniqueIds.length === 0) {
      throw new Error('请先选择要删除的素材。');
    }
    const projectAssets = this.requireSnapshot().project.assets;
    for (const assetId of uniqueIds) {
      if (!projectAssets.some(asset => asset.id === assetId)) {
        throw new Error('找不到要删除的素材。');
      }
    }
    if (this.getPendingAssetDeleteId() !== null) {
      throw new Error('正在删除素材，请等待当前删除完成。');
    }
    const operation = { assetIds: new Set(uniqueIds), primaryId: uniqueIds[0]! };
    this.assetDeletion = operation;
    return () => {
      if (this.assetDeletion === operation) this.assetDeletion = null;
    };
  }

  getPendingAssetDeleteId(): string | null {
    return this.assetDeletion?.primaryId ?? null;
  }

  isAssetDeletePending(assetId: string): boolean {
    return this.assetDeletion?.assetIds.has(assetId) ?? false;
  }

  assertAssetNotDeleting(assetId: string): void {
    if (this.isAssetDeletePending(assetId)) throw new Error('正在删除此素材，请等待删除完成。');
  }

  acquireProjectOperationLease(input: {
    projectRoot: string;
    projectId: string;
    revision: number;
    openInstanceId: number;
  }): EditorProjectOperationLease {
    if (this.activeProjectOperation) {
      throw new Error('Another Project operation is already in progress.');
    }
    const current = this.requireSnapshot();
    if (
      current.projectRoot !== input.projectRoot ||
      current.project.id !== input.projectId ||
      current.revision !== input.revision ||
      this.activeProjectInstanceId !== input.openInstanceId
    ) {
      throw new Error('The open Project changed before the operation could start.');
    }
    const lease = Object.freeze({ ...input, token: Symbol('editor-project-operation') });
    this.activeProjectOperation = { lease, committed: false };
    return lease;
  }

  acceptSavedProjectCommand(
    lease: EditorProjectOperationLease,
    rawProject: Project,
    savedRevision: number,
    label: string,
  ): void {
    const active = this.activeProjectOperation;
    if (!active || active.lease !== lease) {
      throw new Error('The Project operation lease is no longer active.');
    }
    const current = this.requireSnapshot();
    const project = ProjectSchema.parse(rawProject);
    this.assertSameProject(current.project, project);
    if (
      current.projectRoot !== lease.projectRoot ||
      current.revision !== lease.revision ||
      this.activeProjectInstanceId !== lease.openInstanceId ||
      savedRevision !== lease.revision + 1
    ) {
      throw new Error('The saved character result no longer matches the leased Project revision.');
    }
    if (sameSerializedValue(project, current.project)) {
      throw new Error('The saved character result no longer matches the leased Project revision.');
    }
    this.savedProject = project;
    this.lastSavedRevision = savedRevision;
    this.snapshot = {
      ...current,
      project,
      dirty: false,
      revision: savedRevision,
    };
    active.committed = true;
    this.history.recordApplied(
      new ProjectCommand(
        label,
        current.project,
        project,
        (next) => this.applyHistoryProject(next),
      ),
    );
    this.emit();
  }

  releaseProjectOperationLease(lease: EditorProjectOperationLease): void {
    if (this.activeProjectOperation?.lease !== lease) {
      throw new Error('The Project operation lease is no longer active.');
    }
    this.activeProjectOperation = null;
  }

  assertProjectOperationIdle(): void {
    this.assertNoProjectOperation();
  }

  applyAssetImport(
    rawSavedProject: Project,
    importedAssets: readonly Asset[],
    baseRevision: number,
    savedRevision: number,
  ): SaveAcknowledgement {
    const current = this.requireSnapshot();
    const savedProject = tryParseImageAppend(current.project, rawSavedProject) ?? ProjectSchema.parse(rawSavedProject);
    this.assertSameProject(current.project, savedProject);
    if (
      !Number.isInteger(baseRevision) ||
      baseRevision < 0 ||
      savedRevision !== baseRevision + 1
    ) {
      throw new Error(
        `Invalid asset import revisions: base=${baseRevision}, saved=${savedRevision}.`,
      );
    }
    if (current.revision < baseRevision) {
      throw new Error(
        `Asset import base revision ${baseRevision} is ahead of current editor revision ${current.revision}.`,
      );
    }
    this.history.clear();
    if (current.revision === baseRevision) {
      this.savedProject = savedProject;
      this.lastSavedRevision = savedRevision;
      this.snapshot = {
        ...current,
        project: savedProject,
        dirty: false,
        revision: savedRevision,
      };
      this.emit();
      return 'current';
    }

    const existingIds = new Set(
      current.project.assets.map((asset) => asset.id),
    );
    const project = ProjectSchema.parse({
      ...current.project,
      assets: [
        ...current.project.assets,
        ...importedAssets.filter((asset) => !existingIds.has(asset.id)),
      ],
    });
    this.snapshot = {
      ...current,
      project,
      dirty: true,
      revision: current.revision + 1,
    };
    this.emit();
    return 'stale';
  }

  applyAssetMetadata(
    rawSavedProject: Project,
    rawRefreshedAsset: Asset,
    baseRevision: number,
    savedRevision: number,
  ): SaveAcknowledgement {
    const current = this.requireSnapshot();
    const savedProject = ProjectSchema.parse(rawSavedProject);
    const refreshedAsset = savedProject.assets.find(
      (asset) => asset.id === rawRefreshedAsset.id,
    );
    this.assertSameProject(current.project, savedProject);
    if (
      !refreshedAsset ||
      !Number.isInteger(baseRevision) ||
      baseRevision < 0 ||
      savedRevision !== baseRevision + 1
    ) {
      throw new Error(
        `Invalid asset metadata acknowledgement: base=${baseRevision}, saved=${savedRevision}.`,
      );
    }
    if (current.revision < baseRevision) {
      throw new Error(
        `Asset metadata base revision ${baseRevision} is ahead of current editor revision ${current.revision}.`,
      );
    }
    this.history.clear();
    if (current.revision === baseRevision) {
      this.savedProject = savedProject;
      this.lastSavedRevision = savedRevision;
      this.snapshot = {
        ...current,
        project: savedProject,
        dirty: false,
        revision: savedRevision,
      };
      this.emit();
      return 'current';
    }

    const assetIndex = current.project.assets.findIndex(
      (asset) => asset.id === refreshedAsset.id,
    );
    if (assetIndex < 0) return 'stale';
    const assets = [...current.project.assets];
    assets[assetIndex] = refreshedAsset;
    this.snapshot = {
      ...current,
      project: ProjectSchema.parse({
        ...current.project,
        assets,
      }),
      dirty: true,
      revision: current.revision + 1,
    };
    this.emit();
    return 'stale';
  }

  applyAssetDelete(
    rawSavedProject: Project,
    deletedAssetId: string,
    baseRevision: number,
    savedRevision: number,
  ): SaveAcknowledgement {
    return this.applyAssetsBatchDelete(
      rawSavedProject,
      [deletedAssetId],
      baseRevision,
      savedRevision,
    );
  }

  applyAssetsBatchDelete(
    rawSavedProject: Project,
    deletedAssetIds: readonly string[],
    baseRevision: number,
    savedRevision: number,
  ): SaveAcknowledgement {
    const current = this.requireSnapshot();
    const savedProject = ProjectSchema.parse(rawSavedProject);
    this.assertSameProject(current.project, savedProject);
    const deletedSet = new Set(deletedAssetIds);
    if (deletedSet.size === 0) {
      return current.revision === baseRevision ? 'current' : 'stale';
    }
    if (
      !Number.isInteger(baseRevision) ||
      baseRevision < 0 ||
      savedRevision !== baseRevision + 1 ||
      savedProject.assets.some((asset) => deletedSet.has(asset.id))
    ) {
      throw new Error(
        `Invalid asset delete acknowledgement: base=${baseRevision}, saved=${savedRevision}.`,
      );
    }
    if (current.revision < baseRevision) {
      throw new Error(
        `Asset delete base revision ${baseRevision} is ahead of current editor revision ${current.revision}.`,
      );
    }
    if (current.revision === baseRevision) {
      this.history.clear();
      this.savedProject = savedProject;
      this.lastSavedRevision = savedRevision;
      this.snapshot = {
        ...current,
        project: savedProject,
        dirty: false,
        revision: savedRevision,
      };
      this.emit();
      return 'current';
    }

    for (const deletedId of deletedSet) {
      if (scanAssetReferences(current.project, deletedId).length > 0) {
        throw new Error(
          'Newer editor changes reference the deleted asset and cannot be merged safely.',
        );
      }
    }
    const project = ProjectSchema.parse({
      ...current.project,
      assets: current.project.assets.filter(
        (asset) => !deletedSet.has(asset.id),
      ),
    });
    this.history.clear();
    this.snapshot = {
      ...current,
      project,
      dirty: true,
      revision: current.revision + 1,
    };
    this.emit();
    return 'stale';
  }

  markSaved(
    rawProject: Project,
    savedRevision: number,
  ): SaveAcknowledgement {
    if (this.activeProjectOperation?.committed) return 'stale';
    const current = this.requireSnapshot();
    const project = rawProject === current.project ? current.project : ProjectSchema.parse(rawProject);
    this.assertSameProject(current.project, project);
    if (!Number.isInteger(savedRevision) || savedRevision < 0) {
      throw new Error(
        `Saved revision must be a non-negative integer: ${savedRevision}.`,
      );
    }
    if (savedRevision > current.revision) {
      throw new Error(
        `Saved revision ${savedRevision} is ahead of current editor revision ${current.revision}.`,
      );
    }
    // A native history warning can delay acknowledgement beyond a newer save.
    // Keep the newer disk baseline even if the editor has since changed again.
    if (savedRevision < this.lastSavedRevision) return 'stale';
    this.lastSavedRevision = savedRevision;
    if (savedRevision < current.revision) {
      this.savedProject = project;
      this.snapshot = {
        ...current,
        dirty: true,
      };
      this.emit();
      return 'stale';
    }
    this.savedProject = sameSerializedValue(project, current.project) ? current.project : project;
    this.snapshot = {
      ...current,
      // An acknowledgement still creates a new snapshot wrapper for stale
      // guards, but identical canonical data need not discard runtime inputs.
      project: this.savedProject,
      dirty: false,
    };
    this.emit();
    return 'current';
  }

  clear(): void {
    this.assertNoProjectOperation();
    this.history.clear();
    this.savedProject = null;
    this.lastSavedRevision = 0;
    this.compositionScopes.length = 0;
    this.compositionViewCache = null;
    this.snapshot = null;
    this.assetDeletion = null;
    this.activeProjectInstanceId = null;
    this.emit();
  }

  private requireSnapshot(message = 'No project is open.'): EditorProjectSnapshot {
    if (!this.snapshot) throw new Error(message);
    return this.snapshot;
  }

  private assertSameProject(current: Project, next: Project): void {
    if (current.id !== next.id) {
      throw new Error(
        `Editor project identity mismatch: ${current.id} !== ${next.id}.`,
      );
    }
  }

  private assertNoProjectOperation(): void {
    if (this.activeProjectOperation) {
      throw new Error('The Project is busy with a confirmed operation. Try the edit again after it finishes.');
    }
  }

  private assertAssetDeleteCompatible(current: Project, next: Project): void {
    const pending = this.assetDeletion;
    if (!pending) return;
    for (const assetId of pending.assetIds) {
      const before = current.assets.find((asset) => asset.id === assetId);
      const after = next.assets.find((asset) => asset.id === assetId);
      // Rollback or undo may restore a reference while a delete receipt is in flight.
      if (JSON.stringify(before) !== JSON.stringify(after) ||
        scanAssetReferences(next, assetId).length > scanAssetReferences(current, assetId).length) {
        this.assertAssetNotDeleting(assetId);
      }
    }
  }

  private applyHistoryProject(project: Project): void {
    const current = this.requireSnapshot();
    this.assertSameProject(current.project, project);
    while (this.compositionScopes.length && !project.compositions?.some(item => item.id === this.compositionScopes.at(-1)?.definitionId))
      this.compositionScopes.pop();
    this.assertAssetDeleteCompatible(current.project, project);
    this.snapshot = {
      ...current,
      project,
      dirty: !sameSerializedValue(project, this.savedProject),
      revision: current.revision + 1,
    };
    this.emit();
  }

  private emit(): void {
    const before = this.publishedSnapshot;
    const beforeInstanceId = this.publishedInstanceId;
    this.publishedSnapshot = this.snapshot;
    if (this.snapshot) bindEditorSnapshot(this.snapshot.project, this.ownsValidatedSnapshot);
    this.publishedInstanceId = this.activeProjectInstanceId;
    if (this.changeListeners.size) {
      const change = describeProjectChangeSet(
        before, beforeInstanceId, this.snapshot, this.activeProjectInstanceId,
      );
      for (const listener of this.changeListeners) listener(change);
    }
    this.notifyListeners();
  }
}

export const editorProjectStore = new EditorProjectStore();
export const historyStore = editorProjectStore.history;
