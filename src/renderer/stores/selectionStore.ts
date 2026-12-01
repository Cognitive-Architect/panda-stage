import {
  EditorProjectStore,
  editorProjectStore,
} from './EditorProjectStore';
import { layerCompositeKeyTimes, resolveCharacterBoneTree, type FlaShapeVertexTarget, type Shot } from '../../domain';
import { adaptivePartIdForNodeId, characterPartNodeId, resolveCharacterView, type CharacterNodeId } from '../features/characters/characterView';
import type { FlaGraphicEditScopeState } from '../features/canvas/flaGraphicEditScope';
import {
  shotStore,
  type ShotStore,
} from './shotStore';

type Listener = () => void;

interface SelectionContext {
  projectInstanceId: number | null;
  projectId: string;
  projectRoot: string;
  shotId: string;
}

export class LayerSelectionStore {
  /** Ordinary layer-root keys only; never Bone/Part or action SOURCE times. */
  private selectedRootKeyTimes: readonly number[] = [];
  readonly getSelectedRootKeyTimes = (): readonly number[] => this.selectedRootKeyTimes;
  readonly selectRootKeys = (timesMs: readonly number[]): void => {
    const layer = this.currentShotValue()?.layers.find(({ id }) => id === this.selectedLayerId);
    const available = layer ? layerCompositeKeyTimes(layer) : [];
    const next = [...new Set(timesMs)].filter(time => available.includes(time)).sort((a, b) => a - b);
    if (next.length === this.selectedRootKeyTimes.length && next.every((time, i) => time === this.selectedRootKeyTimes[i])) return;
    this.selectedRootKeyTimes = next;
    if (next.length) {
      this.selectedCharacterActionId = null;
      this.selectedBoneId = null;
      this.selectedCharacterNodeId = this.characterNodeExists('root') ? 'root' : null;
    }
    for (const listener of this.listeners) listener();
  };

  private selectedCharacterActionId: string | null = null;
  readonly getSelectedCharacterActionId = (): string | null => this.selectedCharacterActionId;
  readonly selectCharacterAction = (eventId: string | null): void => {
    const next = eventId && this.currentShotValue()?.timelineEvents.some(event =>
      event.type === 'character-action' && event.id === eventId && event.layerId === this.selectedLayerId) ? eventId : null;
    if (next === this.selectedCharacterActionId) return;
    this.selectedCharacterActionId = next;
    if (next) this.selectedRootKeyTimes = [];
    if (next && this.selectedCharacterNodeId && this.selectedCharacterNodeId !== 'root') {
      this.selectedCharacterNodeId = null;
    }
    for (const listener of this.listeners) listener();
  };

  private selectedCharacterNodeId: CharacterNodeId | null = null;
  /** Selected Bone for direct Canvas posing; session-only, never Project data. */
  private selectedBoneId: string | null = null;
  readonly getSelectedCharacterNodeId = (): CharacterNodeId | null => this.selectedCharacterNodeId;
  readonly getSelectedBoneId = (): string | null => this.selectedBoneId;
  /** Direct bitmap-pin tool, scoped to the existing selection/session only. */
  private pinWarpEditActive = false;
  readonly isPinWarpEditActive = (): boolean => this.pinWarpEditActive;
  readonly setPinWarpEditActive = (active: boolean): void => {
    const shot = this.currentShotValue();
    const layer = shot?.layers.find(({ id }) => id === this.selectedLayerId);
    const next = active && Boolean(layer?.source.kind === 'asset' && layer.pinWarp &&
      layer.id !== shot?.backgroundLayerId && !layer.locked && layer.visible);
    if (next === this.pinWarpEditActive) return;
    this.pinWarpEditActive = next;
    for (const listener of this.listeners) listener();
  };
  readonly selectCharacterNode = (nodeId: CharacterNodeId | null): void => {
    if (nodeId && !this.characterNodeExists(nodeId)) throw new Error('找不到当前角色部件。');
    if (nodeId === this.selectedCharacterNodeId && this.selectedBoneId === null) return;
    this.selectedCharacterNodeId = nodeId;
    if (nodeId && nodeId !== 'root') this.selectedRootKeyTimes = [];
    if (nodeId && nodeId !== 'root') this.selectedCharacterActionId = null;
    // Selecting a Character node leaves direct Bone posing.
    this.selectedBoneId = null;
    for (const listener of this.listeners) listener();
  };
  readonly selectBone = (boneId: string | null): void => {
    if (boneId === this.selectedBoneId) return;
    if (boneId !== null && !this.characterBoneExists(boneId)) {
      throw new Error('找不到当前角色骨骼。');
    }
    this.selectedBoneId = boneId;
    if (boneId !== null) this.selectedRootKeyTimes = [];
    // A Part/Face is an actual edit target; the character root and a valid
    // action segment are context that can coexist with direct Bone posing.
    if (boneId !== null && this.selectedCharacterNodeId && this.selectedCharacterNodeId !== 'root') {
      this.selectedCharacterNodeId = this.characterNodeExists('root') ? 'root' : null;
    }
    for (const listener of this.listeners) listener();
  };
  readonly getSelectedCharacterPartId = (): string | null =>
    adaptivePartIdForNodeId(this.selectedCharacterNodeId);
  readonly selectCharacterPart = (partId: string | null): void =>
    this.selectCharacterNode(partId ? characterPartNodeId(partId) : null);
  private structuredEditScope: FlaGraphicEditScopeState | null = null;
  private selectedStructuredNodePath: readonly string[] | null = null;
  private selectedStructuredRegionRef: string | null = null;
  private flaShapeVertexEditActive = false;
  private selectedFlaShapeVertex: FlaShapeVertexTarget | null = null;
  private flaShapeTweenHintEditActive = false;
  private selectedLayerId: string | null = null;
  private batchLayerIds: readonly string[] = [];
  private batchContext: SelectionContext | null = null;
  private selectedContext: SelectionContext | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly unsubscribeEditor: () => void;
  private readonly unsubscribeShot: () => void;

  constructor(
    private readonly editorStore: EditorProjectStore,
    private readonly currentShot: Pick<
      ShotStore,
      'getCurrentShotId' | 'subscribe'
    >,
  ) {
    this.unsubscribeEditor = editorStore.subscribe(() =>
      this.reconcileSelection(),
    );
    this.unsubscribeShot = currentShot.subscribe(() =>
      this.reconcileSelection(),
    );
  }

  readonly getSelectedLayerId = (): string | null =>
    this.selectedLayerId;

  readonly getBatchLayerIds = (): readonly string[] => this.batchLayerIds;

  readonly toggleBatchLayer = (layerId: string): void => {
    const context = this.currentContext();
    if (!context || context.shot.backgroundLayerId === layerId ||
      !context.shot.layers.some(({ id }) => id === layerId)) return;
    this.batchContext = context;
    this.batchLayerIds = this.batchLayerIds.includes(layerId)
      ? this.batchLayerIds.filter((id) => id !== layerId)
      : [...this.batchLayerIds, layerId];
    for (const listener of this.listeners) listener();
  };

  readonly clearBatchLayers = (): void => {
    if (!this.batchLayerIds.length) return;
    this.batchContext = null;
    this.batchLayerIds = [];
    for (const listener of this.listeners) listener();
  };

  readonly getStructuredEditScope = (): FlaGraphicEditScopeState | null => this.structuredEditScope;
  readonly getSelectedStructuredNodePath = (): readonly string[] | null => this.selectedStructuredNodePath;
  readonly getSelectedStructuredRegionRef = (): string | null => this.selectedStructuredRegionRef;
  readonly isFlaShapeVertexEditActive = (): boolean => this.flaShapeVertexEditActive;
  readonly getSelectedFlaShapeVertex = (): FlaShapeVertexTarget | null => this.selectedFlaShapeVertex;
  readonly isFlaShapeTweenHintEditActive = (): boolean => this.flaShapeTweenHintEditActive;

  readonly setStructuredEditScope = (scope: FlaGraphicEditScopeState | null): void => {
    if (this.structuredEditScope === scope) return;
    this.structuredEditScope = scope;
    if (!scope || scope.editMode !== 'definition') {
      this.flaShapeTweenHintEditActive = false;
    }
    for (const listener of this.listeners) listener();
  };

  readonly setSelectedStructuredNodePath = (path: readonly string[] | null): void => {
    this.setSelectedStructuredNodeSelection(path, null);
  };

  readonly setSelectedStructuredNodeSelection = (
    path: readonly string[] | null,
    regionRef: string | null = null,
  ): void => {
    const samePath =
      this.selectedStructuredNodePath === path ||
      (this.selectedStructuredNodePath !== null &&
        path !== null &&
        this.selectedStructuredNodePath.length === path.length &&
        this.selectedStructuredNodePath.every((entry, i) => entry === path[i]));
    if (samePath && this.selectedStructuredRegionRef === regionRef) return;
    this.selectedStructuredNodePath = path;
    this.selectedStructuredRegionRef = regionRef;
    this.selectedFlaShapeVertex = null;
    if (!path) this.flaShapeVertexEditActive = false;
    if (!path) this.flaShapeTweenHintEditActive = false;
    for (const listener of this.listeners) listener();
  };

  readonly setSelectedStructuredRegionRef = (regionRef: string | null): void => {
    if (this.selectedStructuredRegionRef === regionRef) return;
    this.selectedStructuredRegionRef = regionRef;
    this.selectedFlaShapeVertex = null;
    for (const listener of this.listeners) listener();
  };

  readonly setFlaShapeVertexEditActive = (active: boolean): void => {
    if (this.flaShapeVertexEditActive === active) return;
    this.flaShapeVertexEditActive = active;
    if (!active) this.selectedFlaShapeVertex = null;
    // Vertex dragging and hint dragging share the same overlay space; only one
    // direct-authoring mode may be active at a time.
    if (active) this.flaShapeTweenHintEditActive = false;
    for (const listener of this.listeners) listener();
  };

  /**
   * Canvas Shape Tween hint authoring mode (#1489). Transient session state: no
   * project revision, no history entry, and nothing is written until a gesture
   * completes.
   */
  readonly setFlaShapeTweenHintEditActive = (active: boolean): void => {
    if (this.flaShapeTweenHintEditActive === active) return;
    this.flaShapeTweenHintEditActive = active;
    if (active) {
      this.flaShapeVertexEditActive = false;
      this.selectedFlaShapeVertex = null;
    }
    for (const listener of this.listeners) listener();
  };

  readonly setSelectedFlaShapeVertex = (target: FlaShapeVertexTarget | null): void => {
    this.selectedFlaShapeVertex = target;
    for (const listener of this.listeners) listener();
  };

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  select(layerId: string): void {
    const shot = this.currentShotValue();
    const layer = shot?.layers.find((candidate) => candidate.id === layerId);
    if (!shot || !layer) {
      throw new Error(`找不到当前镜头中的图层：${layerId}`);
    }
    if (shot.backgroundLayerId === layer.id) {
      this.clear();
      return;
    }
    this.selectExplicit(layer.id);
  }

  /**
   * Backgrounds are intentionally not hit-testable in the ordinary canvas
   * path. The inspector calls this explicit entry point to enter background
   * management mode without weakening the default anti-misclick contract.
   */
  selectBackground(): void {
    const shot = this.currentShotValue();
    const layerId = shot?.backgroundLayerId;
    if (!shot || !layerId) {
      throw new Error('当前镜头没有可管理的正式背景。');
    }
    this.selectExplicit(layerId);
  }

  selectExplicit(layerId: string): void {
    const context = this.currentContext();
    const layer = context?.shot.layers.find(
      (candidate) => candidate.id === layerId,
    );
    if (!context || !layer) {
      throw new Error(`找不到当前镜头中的图层：${layerId}`);
    }
    this.setSelectedLayerId(layer.id, context);
  }

  clear(): void {
    this.setSelectedLayerId(null, null);
  }

  dispose(): void {
    this.unsubscribeEditor();
    this.unsubscribeShot();
    this.listeners.clear();
  }

  private currentShotValue(): Shot | null {
    return this.currentContext()?.shot ?? null;
  }

  private characterNodeExists(nodeId: CharacterNodeId): boolean {
    const project = this.editorStore.getSnapshot()?.project;
    const layer = this.currentShotValue()?.layers.find((entry) => entry.id === this.selectedLayerId);
    return Boolean(project && resolveCharacterView(project, layer)?.nodes.some((node) => node.id === nodeId));
  }

  private characterBoneExists(boneId: string): boolean {
    const project = this.editorStore.getSnapshot()?.project;
    const layer = this.currentShotValue()?.layers.find((entry) => entry.id === this.selectedLayerId);
    if (!project || layer?.source.kind !== 'character') return false;
    const characterId = layer.source.characterId;
    const character = project.characters.find(
      (candidate) => candidate.id === characterId,
    );
    if (character?.mode !== 'adaptive-parts') return false;
    const tree = resolveCharacterBoneTree(character);
    return tree.ok && tree.byId.has(boneId);
  }

  private currentContext(): (SelectionContext & { shot: Shot }) | null {
    const snapshot = this.editorStore.getSnapshot();
    const shotId = this.currentShot.getCurrentShotId();
    const shot = snapshot?.project.shots.find(
      (candidate) => candidate.id === shotId,
    );
    if (!snapshot || !shot) return null;
    return {
      projectInstanceId: this.editorStore.getProjectInstanceId(),
      projectId: snapshot.project.id,
      projectRoot: snapshot.projectRoot,
      shotId: shot.id,
      shot,
    };
  }

  private reconcileSelection(): void {
    const context = this.currentContext();
    if (this.batchLayerIds.length) {
      if (!context || context.projectInstanceId !== this.batchContext?.projectInstanceId ||
        context.shotId !== this.batchContext?.shotId) {
        this.clearBatchLayers();
      } else {
        const remaining = this.batchLayerIds.filter((id) =>
          id !== context.shot.backgroundLayerId && context.shot.layers.some((layer) => layer.id === id));
        if (remaining.length !== this.batchLayerIds.length) {
          this.batchLayerIds = remaining;
          for (const listener of this.listeners) listener();
        }
      }
    }
    if (!this.selectedLayerId || !this.selectedContext) return;
    if (
      !context ||
      context.projectId !== this.selectedContext.projectId ||
      context.projectRoot !== this.selectedContext.projectRoot ||
      context.shotId !== this.selectedContext.shotId ||
      !context.shot.layers.some(
        (layer) => layer.id === this.selectedLayerId,
      )
    ) {
      this.setSelectedLayerId(null, null);
    } else if (context.projectInstanceId !== this.selectedContext.projectInstanceId) {
      this.selectedRootKeyTimes = [];
      this.selectedCharacterActionId = null;
      this.selectedCharacterNodeId = this.characterNodeExists('root') ? 'root' : null;
      this.selectedBoneId = null;
      this.pinWarpEditActive = false;
      this.selectedContext = context;
      this.structuredEditScope = null;
      this.selectedStructuredNodePath = null;
      this.selectedStructuredRegionRef = null;
      this.flaShapeVertexEditActive = false;
      this.flaShapeTweenHintEditActive = false;
      this.selectedFlaShapeVertex = null;
      for (const listener of this.listeners) listener();
    } else if (
      this.selectedCharacterNodeId &&
      !this.characterNodeExists(this.selectedCharacterNodeId)
    ) {
      this.selectCharacterNode(this.characterNodeExists('root') ? 'root' : null);
    } else if (this.selectedBoneId && !this.characterBoneExists(this.selectedBoneId)) {
      this.selectBone(null);
    }
    if (this.selectedCharacterActionId && !context?.shot.timelineEvents.some(event =>
      event.type === 'character-action' && event.id === this.selectedCharacterActionId && event.layerId === this.selectedLayerId)) {
      this.selectCharacterAction(null);
    }
    // Removing/replacing the deformation leaves the tool, not a latent mode
    // that could unexpectedly hide object handles after a later bind/Undo.
    if (this.pinWarpEditActive) this.setPinWarpEditActive(true);
    if (this.selectedRootKeyTimes.length) this.selectRootKeys(this.selectedRootKeyTimes);
  }

  private setSelectedLayerId(
    layerId: string | null,
    context: SelectionContext | null,
  ): void {
    if (layerId === this.selectedLayerId) return;
    this.selectedLayerId = layerId;
    this.selectedRootKeyTimes = [];
    this.selectedCharacterActionId = null;
    this.selectedCharacterNodeId = layerId && this.characterNodeExists('root') ? 'root' : null;
    this.selectedBoneId = null;
    this.pinWarpEditActive = false;
    this.selectedContext = context;
    this.structuredEditScope = null;
    this.selectedStructuredNodePath = null;
    this.selectedStructuredRegionRef = null;
    this.flaShapeVertexEditActive = false;
    this.flaShapeTweenHintEditActive = false;
    this.selectedFlaShapeVertex = null;
    for (const listener of this.listeners) listener();
  }
}

export const selectionStore = new LayerSelectionStore(
  editorProjectStore,
  shotStore,
);
