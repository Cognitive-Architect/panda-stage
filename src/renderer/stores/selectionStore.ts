import { eligibleSelectionIds, sameSelectionIds, toggleSelectionId } from '../ui/selectionIds';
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

const EMPTY_LAYER_IDS: readonly string[] = [];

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
  private selectedLayerIds: readonly string[] = [];
  private selectionAnchorLayerId: string | null = null;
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

  /** Unified formal layer selection set (primary + multi-select; background is always singleton). */
  readonly getSelectedLayerIds = (): readonly string[] => this.selectedLayerIds;

  /** Stable range anchor for Shift+Click range selection. */
  readonly getSelectionAnchorLayerId = (): string | null => this.selectionAnchorLayerId;

  /**
   * Non-background layer IDs in the unified formal selection set.
   * Shared by batch parenting and inspector batch tools (no second selection owner).
   */
  readonly getBatchLayerIds = (): readonly string[] => {
    const bgId = this.currentContext()?.shot.backgroundLayerId;
    if (bgId && this.selectedLayerIds.length === 1 && this.selectedLayerIds[0] === bgId) {
      return EMPTY_LAYER_IDS;
    }
    return this.selectedLayerIds;
  };

  /** Ctrl/Cmd+Click toggle: adds/removes a layer in the unified selection set. */
  readonly toggleLayerSelection = (layerId: string): void => {
    const context = this.currentContext();
    if (!context || !context.shot.layers.some(({ id }) => id === layerId)) return;
    if (context.shot.backgroundLayerId === layerId) {
      if (this.selectedLayerId === layerId) {
        this.clear();
      } else {
        this.applySelection([layerId], layerId, null, context);
      }
      return;
    }
    const baseIds = this.selectedLayerIds.filter((id) => id !== context.shot.backgroundLayerId);
    const wasSelected = baseIds.includes(layerId);
    const nextIds = toggleSelectionId(baseIds, layerId);
    if (nextIds.length === 0) {
      this.clear();
      return;
    }
    const nextPrimary = wasSelected
      ? this.selectedLayerId === layerId
        ? nextIds[nextIds.length - 1] ?? null
        : this.selectedLayerId && nextIds.includes(this.selectedLayerId)
          ? this.selectedLayerId
          : nextIds[nextIds.length - 1] ?? null
      : layerId;
    const nextAnchor = !wasSelected
      ? layerId
      : this.selectionAnchorLayerId && context.shot.layers.some(({ id }) => id === this.selectionAnchorLayerId && id !== context.shot.backgroundLayerId)
        ? this.selectionAnchorLayerId
        : nextPrimary;
    this.applySelection(nextIds, nextPrimary, nextAnchor, context);
  };

  /**
   * Shift+Click range selection along the caller's visible layer order.
   * Excludes the formal background layer and keeps the range anchor stable.
   */
  readonly selectLayerRange = (
    targetLayerId: string,
    orderedVisibleLayerIds: readonly string[],
    additive = false,
  ): void => {
    const context = this.currentContext();
    if (!context || !context.shot.layers.some(({ id }) => id === targetLayerId)) return;
    if (context.shot.backgroundLayerId === targetLayerId) {
      this.applySelection([targetLayerId], targetLayerId, null, context);
      return;
    }
    const validContentIds = new Set(
      context.shot.layers
        .filter((layer) => layer.id !== context.shot.backgroundLayerId)
        .map((layer) => layer.id),
    );
    const visibleContentIds = orderedVisibleLayerIds.filter((id) => validContentIds.has(id));
    const targetIndex = visibleContentIds.indexOf(targetLayerId);
    if (targetIndex < 0) {
      this.applySelection([targetLayerId], targetLayerId, targetLayerId, context);
      return;
    }
    const anchorCandidate =
      this.selectionAnchorLayerId && visibleContentIds.includes(this.selectionAnchorLayerId)
        ? this.selectionAnchorLayerId
        : this.selectedLayerId && visibleContentIds.includes(this.selectedLayerId)
          ? this.selectedLayerId
          : targetLayerId;
    const anchorIndex = visibleContentIds.indexOf(anchorCandidate);
    const start = Math.min(anchorIndex, targetIndex);
    const end = Math.max(anchorIndex, targetIndex);
    const rangeIds = visibleContentIds.slice(start, end + 1);
    const nextIds = additive
      ? eligibleSelectionIds(
          [...this.selectedLayerIds.filter((id) => id !== context.shot.backgroundLayerId), ...rangeIds],
          validContentIds,
        )
      : rangeIds;
    this.applySelection(nextIds, targetLayerId, anchorCandidate, context);
  };

  /** Ctrl+A: selects all currently visible ordinary (non-background) layers. */
  readonly selectAllVisibleLayers = (orderedVisibleLayerIds: readonly string[]): void => {
    const context = this.currentContext();
    if (!context) return;
    const validContentIds = new Set(
      context.shot.layers
        .filter((layer) => layer.id !== context.shot.backgroundLayerId)
        .map((layer) => layer.id),
    );
    const nextIds = eligibleSelectionIds(orderedVisibleLayerIds, validContentIds);
    if (nextIds.length === 0) {
      this.clear();
      return;
    }
    const nextPrimary =
      this.selectedLayerId && nextIds.includes(this.selectedLayerId)
        ? this.selectedLayerId
        : nextIds[0]!;
    const nextAnchor =
      this.selectionAnchorLayerId && nextIds.includes(this.selectionAnchorLayerId)
        ? this.selectionAnchorLayerId
        : nextPrimary;
    this.applySelection(nextIds, nextPrimary, nextAnchor, context);
  };

  /** Replaces the unified selection with an explicit list of content layer IDs. */
  readonly setSelectedLayerIds = (layerIds: readonly string[], primaryLayerId?: string | null): void => {
    const context = this.currentContext();
    if (!context) return;
    const validContentIds = new Set(
      context.shot.layers
        .filter((layer) => layer.id !== context.shot.backgroundLayerId)
        .map((layer) => layer.id),
    );
    const nextIds = eligibleSelectionIds(layerIds, validContentIds);
    if (nextIds.length === 0) {
      this.clear();
      return;
    }
    const nextPrimary =
      primaryLayerId && nextIds.includes(primaryLayerId)
        ? primaryLayerId
        : this.selectedLayerId && nextIds.includes(this.selectedLayerId)
          ? this.selectedLayerId
          : nextIds[nextIds.length - 1]!;
    const nextAnchor =
      this.selectionAnchorLayerId && nextIds.includes(this.selectionAnchorLayerId)
        ? this.selectionAnchorLayerId
        : nextPrimary;
    this.applySelection(nextIds, nextPrimary, nextAnchor, context);
  };

  /** Compatibility adapter: toggles a content layer inside the unified formal selection. */
  readonly toggleBatchLayer = (layerId: string): void => {
    const context = this.currentContext();
    if (!context || context.shot.backgroundLayerId === layerId) return;
    this.toggleLayerSelection(layerId);
  };

  /** Compatibility adapter: clears the unified formal selection. */
  readonly clearBatchLayers = (): void => {
    this.clear();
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
    const isBackground = context.shot.backgroundLayerId === layer.id;
    this.applySelection([layer.id], layer.id, isBackground ? null : layer.id, context);
  }

  clear(): void {
    this.applySelection([], null, null, null);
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
    if (this.selectedLayerIds.length === 0 && !this.selectedLayerId && !this.selectionAnchorLayerId) {
      return;
    }
    // Switching project, switching shot, or reopening the same path (new projectInstanceId)
    // clears all stale selection, range anchor, and sub-selection session state.
    if (
      !context ||
      !this.selectedContext ||
      context.projectInstanceId !== this.selectedContext.projectInstanceId ||
      context.projectId !== this.selectedContext.projectId ||
      context.projectRoot !== this.selectedContext.projectRoot ||
      context.shotId !== this.selectedContext.shotId
    ) {
      this.applySelection([], null, null, null);
      return;
    }

    const existingIds = new Set(context.shot.layers.map((layer) => layer.id));
    const bgId = context.shot.backgroundLayerId;
    let remainingIds = this.selectedLayerIds.filter((id) => existingIds.has(id));
    // Formal background cannot coexist with content layers in multi-selection.
    if (bgId && remainingIds.length > 1 && remainingIds.includes(bgId)) {
      remainingIds = remainingIds.filter((id) => id !== bgId);
    }

    if (remainingIds.length === 0) {
      this.applySelection([], null, null, null);
      return;
    }

    const nextPrimary =
      this.selectedLayerId && remainingIds.includes(this.selectedLayerId)
        ? this.selectedLayerId
        : remainingIds[remainingIds.length - 1] ?? null;
    const nextAnchor =
      this.selectionAnchorLayerId &&
      existingIds.has(this.selectionAnchorLayerId) &&
      this.selectionAnchorLayerId !== bgId
        ? this.selectionAnchorLayerId
        : nextPrimary && nextPrimary !== bgId
          ? nextPrimary
          : null;

    if (
      !sameSelectionIds(remainingIds, this.selectedLayerIds) ||
      nextPrimary !== this.selectedLayerId ||
      nextAnchor !== this.selectionAnchorLayerId
    ) {
      this.applySelection(remainingIds, nextPrimary, nextAnchor, context);
      return;
    }

    if (
      this.selectedCharacterNodeId &&
      !this.characterNodeExists(this.selectedCharacterNodeId)
    ) {
      this.selectCharacterNode(this.characterNodeExists('root') ? 'root' : null);
    } else if (this.selectedBoneId && !this.characterBoneExists(this.selectedBoneId)) {
      this.selectBone(null);
    }
    if (this.selectedCharacterActionId && !context.shot.timelineEvents.some(event =>
      event.type === 'character-action' && event.id === this.selectedCharacterActionId && event.layerId === this.selectedLayerId)) {
      this.selectCharacterAction(null);
    }
    // Removing/replacing the deformation leaves the tool, not a latent mode
    // that could unexpectedly hide object handles after a later bind/Undo.
    if (this.pinWarpEditActive) this.setPinWarpEditActive(true);
    if (this.selectedRootKeyTimes.length) this.selectRootKeys(this.selectedRootKeyTimes);
  }

  private applySelection(
    layerIds: readonly string[],
    primaryLayerId: string | null,
    anchorLayerId: string | null,
    context: SelectionContext | null,
  ): void {
    const primaryChanged = primaryLayerId !== this.selectedLayerId;
    const setChanged = !sameSelectionIds(layerIds, this.selectedLayerIds);
    const anchorChanged = anchorLayerId !== this.selectionAnchorLayerId;
    if (!primaryChanged && !setChanged && !anchorChanged) return;

    this.selectedLayerIds = layerIds;
    this.selectedLayerId = primaryLayerId;
    this.selectionAnchorLayerId = anchorLayerId;
    this.selectedContext = context;

    if (primaryChanged) {
      this.selectedRootKeyTimes = [];
      this.selectedCharacterActionId = null;
      this.selectedCharacterNodeId = primaryLayerId && this.characterNodeExists('root') ? 'root' : null;
      this.selectedBoneId = null;
      this.pinWarpEditActive = false;
      this.structuredEditScope = null;
      this.selectedStructuredNodePath = null;
      this.selectedStructuredRegionRef = null;
      this.flaShapeVertexEditActive = false;
      this.flaShapeTweenHintEditActive = false;
      this.selectedFlaShapeVertex = null;
    }

    for (const listener of this.listeners) listener();
  }
}

export const selectionStore = new LayerSelectionStore(
  editorProjectStore,
  shotStore,
);
