import {
  ShotService,
  type CreateShotInput,
  type DuplicateShotOptions,
  type Project,
  type Shot,
  type ShotCameraOverride,
} from '../../domain';
import {
  EditorProjectStore,
  editorProjectStore,
} from './EditorProjectStore';

type Listener = () => void;

/**
 * Renderer-only selection policy after a Shot duplicate. It never changes the
 * duplicated content, so it stays out of the domain `DuplicateShotOptions`.
 * `'duplicate'` keeps the pre-existing behaviour for older consumers.
 */
export type ShotDuplicateSelection = 'duplicate' | 'preserve-current';

export function resolveSelectedCameraOverride(
  shot: Shot | null | undefined,
  selectedOverrideId: string | null,
  timeMs: number,
): ShotCameraOverride | undefined {
  if (!shot || shot.camera?.mode !== 'hybrid') return undefined;
  const overrides = shot.camera.overrides ?? [];
  if (selectedOverrideId) {
    const explicit = overrides.find((override) => override.id === selectedOverrideId);
    if (explicit) return explicit;
  }
  return overrides.find((override) => timeMs >= override.startMs && timeMs < override.endMs);
}

export class ShotStore {
  private currentProjectRoot: string | null = null;
  private currentShotId: string | null = null;
  private navigationGeneration = 0;
  private projectInstanceId: number | null = null;
  private selectedCameraKeyTimeMs: number | null = null;
  private selectedCameraOverrideId: string | null = null;
  private pendingRemovalFallback: {
    removedShotId: string;
    fallbackShotId: string | null;
  } | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly unsubscribeEditor: () => void;

  constructor(
    private readonly editorStore: EditorProjectStore,
    private readonly service: ShotService,
  ) {
    this.unsubscribeEditor = editorStore.subscribeChanges(change => {
      if (change.instanceChanged || change.shotListChanged || change.changedFields.includes('compositions') ||
          (this.currentShotId !== null && change.changedShotIds.includes(this.currentShotId))) {
        this.reconcileSelection();
      }
    });
    this.reconcileSelection();
  }

  readonly getCurrentShotId = (): string | null => this.currentShotId;

  /** A→B→A navigation still invalidates an in-flight target-bound gesture. */
  readonly getNavigationGeneration = (): number => this.navigationGeneration;

  readonly getSelectedCameraOverrideId = (): string | null => this.selectedCameraOverrideId;

  readonly getSelectedCameraKeyTimeMs = (): number | null => this.selectedCameraKeyTimeMs;

  selectCameraKey(timeMs: number | null): void {
    const next = this.currentShot()?.camera?.keys.some(key => key.timeMs === timeMs) ? timeMs : null;
    if (next === this.selectedCameraKeyTimeMs) return;
    this.selectedCameraKeyTimeMs = next;
    for (const listener of this.listeners) listener();
  }

  selectCameraOverride(overrideId: string | null): void {
    if (overrideId === null) {
      this.setSelectedCameraOverrideId(null);
      return;
    }
    const shot = this.currentShot();
    const valid =
      shot?.camera?.mode === 'hybrid' &&
      Boolean(shot.camera.overrides?.some((override) => override.id === overrideId));
    this.setSelectedCameraOverrideId(valid ? overrideId : null);
  }

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose(): void {
    this.unsubscribeEditor();
    this.listeners.clear();
  }

  select(shotId: string): void {
    const project = this.project();
    if (!project.shots.some((shot) => shot.id === shotId)) {
      throw new Error(`找不到镜头：${shotId}`);
    }
    this.setCurrentShotId(shotId);
  }

  create(input: CreateShotInput): Project {
    const project = this.apply(
      (current) => this.service.create(current, input),
      'Create shot',
    );
    this.setCurrentShotId(project.shots.at(-1)!.id);
    return project;
  }

  duplicate(
    shotId: string,
    options?: DuplicateShotOptions,
    selection: ShotDuplicateSelection = 'duplicate',
  ): Project {
    const sourceIndex = this.project().shots.findIndex(
      (shot) => shot.id === shotId,
    );
    const label =
      options?.mode === 'structure-only'
        ? 'Duplicate shot structure'
        : 'Duplicate shot';
    const project = this.apply(
      (current) => this.service.duplicate(current, shotId, options),
      label,
    );
    if (selection === 'duplicate') {
      this.setCurrentShotId(project.shots[sourceIndex + 1]!.id);
    }
    return project;
  }

  rename(shotId: string, name: string): Project {
    return this.apply(
      (project) => this.service.rename(project, shotId, name),
      'Rename shot',
    );
  }

  saveShotTemplate(
    shotId: string,
    name: string,
    includeNonDialogueAudio = false,
  ): Project {
    return this.apply(
      (project) =>
        this.service.saveShotTemplate(project, shotId, {
          name,
          includeNonDialogueAudio,
        }),
      'Save shot template',
    );
  }

  createFromTemplate(templateId: string, name?: string): Project {
    const project = this.apply(
      (current) =>
        this.service.createShotFromTemplate(current, templateId, { name }),
      'Create shot from template',
    );
    this.setCurrentShotId(project.shots.at(-1)!.id);
    return project;
  }

  renameShotTemplate(templateId: string, name: string): Project {
    return this.apply(
      (project) => this.service.renameShotTemplate(project, templateId, name),
      'Rename shot template',
    );
  }

  deleteShotTemplate(templateId: string): Project {
    return this.apply(
      (project) => this.service.deleteShotTemplate(project, templateId),
      'Delete shot template',
    );
  }

  setDuration(shotId: string, durationMs: number, options?: { readonly nonDestructive?: boolean }): Project {
    return this.apply(
      (project) => this.service.setDuration(project, shotId, durationMs, options),
      'Change shot duration',
    );
  }

  move(shotId: string, targetIndex: number): Project {
    return this.apply(
      (current) => this.service.move(current, shotId, targetIndex),
      'Reorder shot',
    );
  }

  remove(shotId: string): Project {
    try {
      return this.editorStore.editProject(
        (current) => {
          const removedIndex = current.shots.findIndex(
            (shot) => shot.id === shotId,
          );
          const next = this.service.remove(current, shotId);
          const removedCurrent = this.currentShotId === shotId;
          const fallbackShotId = removedCurrent
            ? next.shots[removedIndex]?.id ??
              next.shots[removedIndex - 1]?.id ??
              null
            : null;
          this.pendingRemovalFallback = removedCurrent
            ? { removedShotId: shotId, fallbackShotId }
            : null;
          return next;
        },
        { label: 'Delete shot', noProjectMessage: '请先打开项目。' },
      );
    } finally {
      this.pendingRemovalFallback = null;
    }
  }

  private apply(
    mutation: (project: Project) => Project,
    label: string,
  ): Project {
    return this.editorStore.editProject(mutation, {
      label,
      noProjectMessage: '请先打开项目。',
    });
  }

  private project(): Project {
    const snapshot = this.editorStore.getEditingSnapshot();
    if (!snapshot) throw new Error('请先打开项目。');
    return snapshot.project;
  }

  private currentShot(): Shot | undefined {
    const project = this.editorStore.getEditingSnapshot()?.project;
    if (!project || !this.currentShotId) return undefined;
    return project.shots.find((shot) => shot.id === this.currentShotId);
  }

  private reconcileSelection(): void {
    const editorSnapshot = this.editorStore.getEditingSnapshot();
    const project = editorSnapshot?.project;
    const projectRoot = editorSnapshot?.projectRoot ?? null;
    const instance = this.editorStore.getProjectInstanceId();
    const projectChanged = projectRoot !== this.currentProjectRoot || instance !== this.projectInstanceId;
    this.projectInstanceId = instance;
    this.currentProjectRoot = projectRoot;
    const pendingFallback =
      !projectChanged &&
      this.pendingRemovalFallback &&
      this.pendingRemovalFallback.removedShotId === this.currentShotId
        ? this.pendingRemovalFallback
        : null;
    this.pendingRemovalFallback = null;
    let nextId: string | null;
    if (
      !projectChanged &&
      project?.shots.some((shot) => shot.id === this.currentShotId)
    ) {
      nextId = this.currentShotId;
    } else if (
      pendingFallback &&
      (pendingFallback.fallbackShotId === null ||
        project?.shots.some(
          (shot) => shot.id === pendingFallback.fallbackShotId,
        ))
    ) {
      nextId = pendingFallback.fallbackShotId;
    } else {
      nextId = project?.shots[0]?.id ?? null;
    }
    const shotChanged = nextId !== this.currentShotId;
    const nextShot = nextId ? project?.shots.find((shot) => shot.id === nextId) : undefined;
    const nextOverrideId =
      !projectChanged &&
      !shotChanged &&
      this.selectedCameraOverrideId !== null &&
      nextShot?.camera?.mode === 'hybrid' &&
      Boolean(nextShot.camera.overrides?.some((override) => override.id === this.selectedCameraOverrideId))
        ? this.selectedCameraOverrideId
        : null;
    const overrideChanged = nextOverrideId !== this.selectedCameraOverrideId;
    const nextKey = !projectChanged && !shotChanged && nextShot?.camera?.keys.some(key => key.timeMs === this.selectedCameraKeyTimeMs)
      ? this.selectedCameraKeyTimeMs : null;
    if (!shotChanged && !overrideChanged && nextKey === this.selectedCameraKeyTimeMs) return;
    this.selectedCameraKeyTimeMs = nextKey;
    this.currentShotId = nextId;
    if (shotChanged) this.navigationGeneration++;
    this.selectedCameraOverrideId = nextOverrideId;
    for (const listener of this.listeners) listener();
  }

  private setCurrentShotId(shotId: string | null): void {
    if (shotId === this.currentShotId) return;
    this.currentShotId = shotId;
    this.navigationGeneration++;
    this.selectedCameraKeyTimeMs = null;
    this.selectedCameraOverrideId = null;
    for (const listener of this.listeners) listener();
  }

  private setSelectedCameraOverrideId(overrideId: string | null): void {
    if (overrideId === this.selectedCameraOverrideId) return;
    this.selectedCameraOverrideId = overrideId;
    for (const listener of this.listeners) listener();
  }
}

export const shotStore = new ShotStore(
  editorProjectStore,
  new ShotService(),
);
