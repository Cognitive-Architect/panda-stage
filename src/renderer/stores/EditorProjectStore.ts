import {
  ProjectSchema,
  pruneFlaGraphicInstanceTransformOverrides,
  scanAssetReferences,
  type Asset,
  type Project,
} from '../../domain';
import type {
  ExecuteHistoryOptions,
  HistoryReplayEffects,
} from '../../history/HistoryCommand';
import { HistoryStore } from '../../history/HistoryStore';
import { ProjectCommand } from '../../history/commands/ProjectCommand';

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

type Listener = () => void;

function reconcileFlaGraphicLayerOverrides(
  previous: Project,
  next: Project,
): Project {
  const previousLayers = new Map(
    previous.shots.flatMap((shot) => shot.layers.map((layer) => [layer.id, layer] as const)),
  );
  const nextAnimations = new Map(next.animations.map((animation) => [animation.id, animation]));
  const previousAnimations = new Map(previous.animations.map((animation) => [animation.id, animation]));
  let projectChanged = false;
  const shots = next.shots.map((shot) => {
    let shotChanged = false;
    const layers = shot.layers.map((layer) => {
      const overrides = layer.flaGraphicInstanceTransformOverrides;
      const shapeOverrides = layer.flaGraphicInstanceShapeOverrides;
      if (!overrides && !shapeOverrides) return layer;
      const prior = previousLayers.get(layer.id);
      if (prior && JSON.stringify(prior.source) !== JSON.stringify(layer.source)) {
        projectChanged = true;
        shotChanged = true;
        const withoutOverrides = { ...layer };
        delete withoutOverrides.flaGraphicInstanceTransformOverrides;
        delete withoutOverrides.flaGraphicInstanceShapeOverrides;
        return withoutOverrides;
      }
      if (layer.source.kind !== 'animation') return layer;
      const definition = nextAnimations.get(layer.source.animationId);
      if (!definition || !('kind' in definition) || definition.kind !== 'fla-graphic' || !definition.structure) {
        projectChanged = true;
        shotChanged = true;
        const withoutOverrides = { ...layer };
        delete withoutOverrides.flaGraphicInstanceTransformOverrides;
        delete withoutOverrides.flaGraphicInstanceShapeOverrides;
        return withoutOverrides;
      }
      if (!overrides) return layer;
      const previousDefinition = previousAnimations.get(layer.source.animationId);
      if (
        JSON.stringify(previousDefinition && 'kind' in previousDefinition
          ? previousDefinition.structure
          : undefined) === JSON.stringify(definition.structure) &&
        JSON.stringify(previousDefinition && 'kind' in previousDefinition
          ? previousDefinition.flaGraphicSharedShapeOverrides
          : undefined) === JSON.stringify(definition.flaGraphicSharedShapeOverrides) &&
        JSON.stringify(prior?.flaGraphicInstanceShapeOverrides) ===
          JSON.stringify(shapeOverrides)
      ) {
        return layer;
      }
      const pruned = pruneFlaGraphicInstanceTransformOverrides(
        overrides,
        definition.structure,
        {
          instanceShapeOverrides: shapeOverrides,
          sharedShapeOverrides: definition.flaGraphicSharedShapeOverrides,
        },
      );
      if (pruned === overrides) return layer;
      projectChanged = true;
      shotChanged = true;
      const withoutOverrides = { ...layer };
      delete withoutOverrides.flaGraphicInstanceTransformOverrides;
      return pruned
        ? { ...withoutOverrides, flaGraphicInstanceTransformOverrides: pruned }
        : withoutOverrides;
    });
    return shotChanged ? { ...shot, layers } : shot;
  });
  return projectChanged ? { ...next, shots } : next;
}

export class EditorProjectStore {
  private snapshot: EditorProjectSnapshot | null = null;
  private savedProjectJson: string | null = null;
  private cachedSavedProjectJson: string | null = null;
  private cachedSavedProject: Project | null = null;
  /** Runtime-only identity for one open Project instance. */
  private nextProjectInstanceId = 0;
  private activeProjectInstanceId: number | null = null;
  private activeProjectOperation: ActiveEditorProjectOperation | null = null;
  private pendingCommitJson: { readonly project: Project; readonly json: string } | null = null;
  private readonly listeners = new Set<Listener>();

  constructor(readonly history = new HistoryStore()) {}

  readonly getSnapshot = (): EditorProjectSnapshot | null => this.snapshot;

  /** Read the last acknowledged save from this store's existing saved baseline. */
  readonly getSavedProjectSnapshot = (): SavedEditorProjectSnapshot | null => {
    const snapshot = this.snapshot;
    const savedProjectJson = this.savedProjectJson;
    if (!snapshot || !savedProjectJson) return null;
    if (this.cachedSavedProjectJson !== savedProjectJson || !this.cachedSavedProject) {
      this.cachedSavedProjectJson = savedProjectJson;
      this.cachedSavedProject = ProjectSchema.parse(
        JSON.parse(savedProjectJson),
      );
    }
    return {
      projectRoot: snapshot.projectRoot,
      project: this.cachedSavedProject,
    };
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

  open(projectRoot: string, rawProject: Project): void {
    this.assertNoProjectOperation();
    this.history.clear();
    const project = ProjectSchema.parse(rawProject);
    this.activeProjectInstanceId = ++this.nextProjectInstanceId;
    this.savedProjectJson = JSON.stringify(project);
    this.snapshot = {
      projectRoot,
      project,
      dirty: false,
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
    const result = transform(current.project, current);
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
      result.project,
      result.label ?? opts.label ?? 'Edit project',
      result.history ?? opts.history,
      result.replayEffects ?? opts.replayEffects,
      beforeJson,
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
    this.commitProject(current, rawProject, label, options, replayEffects);
  }

  private commitProject(
    current: EditorProjectSnapshot,
    rawProject: Project,
    label: string,
    options: ExecuteHistoryOptions = {},
    replayEffects: HistoryReplayEffects = {},
    beforeJson?: string,
  ): { project: Project; changed: boolean } {
    if (rawProject === current.project) {
      return { project: current.project, changed: false };
    }
    const parsedProject = ProjectSchema.parse(rawProject);
    this.assertSameProject(current.project, parsedProject);
    const project = reconcileFlaGraphicLayerOverrides(current.project, parsedProject);
    const nextJson = JSON.stringify(project);
    if (nextJson === (beforeJson ?? JSON.stringify(current.project))) {
      return { project: current.project, changed: false };
    }
    this.pendingCommitJson = { project, json: nextJson };
    try {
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
    } finally {
      this.pendingCommitJson = null;
    }
    return { project, changed: true };
  }

  restore(rawProject: Project): void {
    this.assertNoProjectOperation();
    const current = this.requireSnapshot();
    const parsedProject = ProjectSchema.parse(rawProject);
    this.assertSameProject(current.project, parsedProject);
    const project = reconcileFlaGraphicLayerOverrides(current.project, parsedProject);
    this.history.clear();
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
      savedRevision !== lease.revision + 1 ||
      JSON.stringify(project) === JSON.stringify(current.project)
    ) {
      throw new Error('The saved character result no longer matches the leased Project revision.');
    }
    this.savedProjectJson = JSON.stringify(project);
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
    const savedProject = ProjectSchema.parse(rawSavedProject);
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
      this.savedProjectJson = JSON.stringify(savedProject);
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
      this.savedProjectJson = JSON.stringify(savedProject);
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
    const current = this.requireSnapshot();
    const savedProject = ProjectSchema.parse(rawSavedProject);
    this.assertSameProject(current.project, savedProject);
    if (
      !Number.isInteger(baseRevision) ||
      baseRevision < 0 ||
      savedRevision !== baseRevision + 1 ||
      savedProject.assets.some((asset) => asset.id === deletedAssetId)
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
    this.history.clear();
    if (current.revision === baseRevision) {
      this.savedProjectJson = JSON.stringify(savedProject);
      this.snapshot = {
        ...current,
        project: savedProject,
        dirty: false,
        revision: savedRevision,
      };
      this.emit();
      return 'current';
    }

    if (
      scanAssetReferences(current.project, deletedAssetId).length > 0
    ) {
      throw new Error(
        'Newer editor changes reference the deleted asset and cannot be merged safely.',
      );
    }
    const project = ProjectSchema.parse({
      ...current.project,
      assets: current.project.assets.filter(
        (asset) => asset.id !== deletedAssetId,
      ),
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

  markSaved(
    rawProject: Project,
    savedRevision: number,
  ): SaveAcknowledgement {
    if (this.activeProjectOperation?.committed) return 'stale';
    const current = this.requireSnapshot();
    const project = ProjectSchema.parse(rawProject);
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
    if (savedRevision < current.revision) {
      this.savedProjectJson = JSON.stringify(project);
      this.snapshot = {
        ...current,
        dirty: true,
      };
      this.emit();
      return 'stale';
    }
    this.snapshot = {
      ...current,
      project,
      dirty: false,
    };
    this.savedProjectJson = JSON.stringify(project);
    this.emit();
    return 'current';
  }

  clear(): void {
    this.assertNoProjectOperation();
    this.history.clear();
    this.savedProjectJson = null;
    this.cachedSavedProjectJson = null;
    this.cachedSavedProject = null;
    this.snapshot = null;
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

  private applyHistoryProject(project: Project): void {
    const current = this.requireSnapshot();
    this.assertSameProject(current.project, project);
    const pending = this.pendingCommitJson;
    this.pendingCommitJson = null;
    const projectJson = pending && pending.project === project ? pending.json : JSON.stringify(project);
    this.snapshot = {
      ...current,
      project,
      dirty: projectJson !== this.savedProjectJson,
      revision: current.revision + 1,
    };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const editorProjectStore = new EditorProjectStore();
export const historyStore = editorProjectStore.history;
