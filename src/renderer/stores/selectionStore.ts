import { eligibleSelectionIds, sameSelectionIds, toggleSelectionId } from '../ui/selectionIds';
import {
  EditorProjectStore,
  editorProjectStore,
} from './EditorProjectStore';
import {
  animationTargetIdentity,
  discretePropertyKeyId,
  isCharacterActionInstanceCopyForLayer,
  layerCompositeKeyTimes,
  resolveCharacterBoneTree,
  resolveCharacterArmChains,
  resolveSemanticLayerIdsInShot,
  stagePickEditingScope,
  sameAnimationTarget,
  type AnimationProperty,
  type AnimationTargetRef,
  type DiscretePropertyKeyRef,
  type FlaShapeVertexTarget,
  type SemanticSelectionKind,
  type SemanticSelectionOptions,
  type Shot,
  type Project,
} from '../../domain';
import { stagePickGroupCandidates } from '../../domain/services/StagePickService';
import { adaptivePartIdForNodeId, characterPartNodeId, resolveCharacterView, type CharacterNodeId } from '../features/characters/characterView';
import type { FlaGraphicEditScopeState } from '../features/canvas/flaGraphicEditScope';
import {
  shotStore,
  type ShotStore,
} from './shotStore';

export type TimelineTimeSelectionRef =
  | {
      readonly kind: 'property-key';
      readonly layerId: string;
      readonly target: AnimationTargetRef;
      readonly property: AnimationProperty;
      readonly timeMs: number;
    }
  | {
      readonly kind: 'opacity-endpoint';
      readonly layerId: string;
      readonly eventId: string;
      readonly endpoint: 'start' | 'end';
      readonly timeMs: number;
    }
  | {
      readonly kind: 'parent-key';
      readonly layerId: string;
      readonly timeMs: number;
    }
  | {
      readonly kind: 'depth-key';
      readonly layerId: string;
      readonly timeMs: number;
    }
  | {
      readonly kind: 'camera-key';
      readonly timeMs: number;
    }
  | {
      readonly kind: 'character-source-key';
      readonly layerId: string;
      readonly eventId: string;
      readonly copyId?: string;
      readonly target: AnimationTargetRef;
      readonly sourceFrame: number;
      readonly cycle: number;
      readonly projectedTimeMs: number;
    }
  | {
      readonly kind: 'part-attachment';
      readonly layerId: string;
      readonly partId: string;
      readonly eventId: string;
    }
  | {
      readonly kind: 'clip';
      readonly clipKind: 'character-action' | 'dialogue' | 'dialogue-audio' | 'bgm' | 'sfx';
      readonly clipId: string;
      readonly layerId?: string;
    };

export function timelineTimeSelectionKey(ref: TimelineTimeSelectionRef): string {
  switch (ref.kind) {
    case 'property-key':
      return `prop:${discretePropertyKeyId(ref)}`;
    case 'opacity-endpoint':
      return `opacity:${ref.layerId}:${ref.eventId}:${ref.endpoint}:${ref.timeMs}`;
    case 'parent-key':
      return `parent:${ref.layerId}:${ref.timeMs}`;
    case 'depth-key':
      return `depth:${ref.layerId}:${ref.timeMs}`;
    case 'camera-key':
      return `camera:${ref.timeMs}`;
    case 'character-source-key':
      return `src:${ref.layerId}:${ref.eventId}:${ref.copyId ?? ''}:${animationTargetIdentity(ref.target)}:${ref.sourceFrame}:${ref.cycle}`;
    case 'part-attachment':
      return `attachment:${ref.layerId}:${ref.partId}:${ref.eventId}`;
    case 'clip':
      return `clip:${ref.clipKind}:${ref.clipId}`;
  }
}

export function isTimelineTimeItemValidInShot(shot: Shot, ref: TimelineTimeSelectionRef): boolean {
  switch (ref.kind) {
    case 'property-key': {
      const layer = shot.layers.find((l) => l.id === ref.layerId);
      const track = layer?.shotMotion?.tracks.find(
        (t) => t.property === ref.property && sameAnimationTarget(t.target, ref.target),
      );
      return Boolean(track?.keys.some((k) => k.timeMs === ref.timeMs));
    }
    case 'opacity-endpoint': {
      const event = shot.timelineEvents.find(
        (e) => e.id === ref.eventId && e.layerId === ref.layerId && e.type === 'opacity',
      );
      if (!event || event.type !== 'opacity') return false;
      return ref.endpoint === 'start' ? event.startMs === ref.timeMs : event.endMs === ref.timeMs;
    }
    case 'parent-key': {
      const layer = shot.layers.find((l) => l.id === ref.layerId);
      return Boolean(layer?.parentKeys?.some((k) => k.timeMs === ref.timeMs));
    }
    case 'depth-key': {
      const layer = shot.layers.find((l) => l.id === ref.layerId);
      return Boolean(layer?.depthKeys?.some((k) => k.timeMs === ref.timeMs));
    }
    case 'camera-key':
      return Boolean(shot.camera?.keys?.some((k) => k.timeMs === ref.timeMs));
    case 'character-source-key': {
      return shot.timelineEvents.some(
        (e) => e.id === ref.eventId && e.type === 'character-action' && e.layerId === ref.layerId,
      );
    }
    case 'part-attachment':
      return shot.timelineEvents.some((event) => event.type === 'character-part-attachment' &&
        event.id === ref.eventId && event.layerId === ref.layerId && event.partId === ref.partId);
    case 'clip': {
      if (ref.clipKind === 'character-action') {
        return shot.timelineEvents.some(
          (e) => e.type === 'character-action' && e.id === ref.clipId,
        );
      }
      if (ref.clipKind === 'dialogue') {
        return shot.dialogues.some((d) => d.id === ref.clipId);
      }
      if (ref.clipKind === 'dialogue-audio') {
        return shot.audioClips.some((c) => c.id === ref.clipId && c.role === 'dialogue');
      }
      return shot.audioClips.some((c) => c.id === ref.clipId && c.role === ref.clipKind);
    }
  }
}

type Listener = () => void;

const EMPTY_LAYER_IDS: readonly string[] = [];

interface SelectionContext {
  projectInstanceId: number | null;
  projectId: string;
  projectRoot: string;
  shotId: string;
  editingScope: string;
  takeId: string | null;
  /** Remember a proven source-base materialization for its Undo. */
  materializedBaseTakeId?: string;
  /** Explicit appearance/group selection; ordinary single picks remain source-layer selection. */
  scopeBound?: boolean;
}

/** A single remembered group per shot in the current editor instance.
 * This is a return address owned by the selection store, never another
 * editable selection or persistent project record. */
export interface RememberedLayerGroup {
  readonly layerIds: readonly string[];
  readonly primaryLayerId: string;
  readonly anchorLayerId: string | null;
  readonly timeItems: readonly TimelineTimeSelectionRef[];
  readonly timeAnchorId: string | null;
  readonly timeMs: number;
  readonly takeId: string | null;
}
type RememberedGroupRecord = { context: SelectionContext; group: RememberedLayerGroup };

function timelineItemBelongsToLayer(ref: TimelineTimeSelectionRef, layerIds: readonly string[]) {
  return 'layerId' in ref && ref.layerId !== undefined && layerIds.includes(ref.layerId);
}

function groupCandidateIds(project: Project, shot: Shot, timeMs: number): ReadonlySet<string> {
  try { return new Set(stagePickGroupCandidates(project, shot, timeMs).map(row => row.id)); }
  // An unresolvable evaluated address is not safe to restore; it must not
  // interrupt the ordinary editor's actual Project update.
  catch { return new Set(); }
}

export interface CharacterInstanceEditScope {
  readonly projectInstanceId: number;
  readonly shotId: string;
  readonly layerId: string;
  readonly characterId: string;
}

export type CharacterInstanceTool = 'parts' | 'bones';

export interface CharacterInstanceItemSelection {
  readonly kind: 'part' | 'bone';
  readonly ids: readonly string[];
  readonly primaryId: string;
  readonly anchorId: string;
}

interface CharacterInstanceOuterSelection {
  readonly layerIds: readonly string[];
  readonly primaryLayerId: string | null;
  readonly anchorLayerId: string | null;
  readonly timeItems: readonly TimelineTimeSelectionRef[];
  readonly timeAnchorId: string | null;
}

export class LayerSelectionStore {
  private characterInstanceEditScope: CharacterInstanceEditScope | null = null;
  private characterInstanceTool: CharacterInstanceTool = 'parts';
  private characterInstanceSelection: CharacterInstanceItemSelection | null = null;
  private characterInstanceOuterSelection: CharacterInstanceOuterSelection | null = null;
  readonly getCharacterInstanceEditScope = (): CharacterInstanceEditScope | null =>
    this.characterInstanceEditScope;

  readonly getCharacterInstanceTool = (): CharacterInstanceTool => this.characterInstanceTool;

  readonly setCharacterInstanceTool = (tool: CharacterInstanceTool): void => {
    if (!this.characterInstanceEditScope || this.characterInstanceTool === tool) return;
    const kind = tool === 'bones' ? 'bone' : 'part';
    const firstId = this.characterInstanceItemIds(kind)[0];
    if (firstId) {
      this.selectCharacterInstanceItem(kind, firstId);
    } else if (tool === 'bones' && this.characterInstanceHasArmChain()) {
      this.characterInstanceTool = 'bones';
      if (this.characterInstanceSelection || this.selectedCharacterNodeId || this.selectedBoneId) {
        this.applyCharacterInstanceSelection(null);
      } else {
        for (const listener of this.listeners) listener();
      }
    }
  };

  readonly getCharacterInstanceSelection = (): CharacterInstanceItemSelection | null =>
    this.characterInstanceSelection;

  readonly clearCharacterInstanceSelection = (): void => {
    if (this.characterInstanceEditScope) this.applyCharacterInstanceSelection(null);
  };

  readonly selectCharacterInstanceItem = (
    kind: CharacterInstanceItemSelection['kind'],
    id: string,
    options: { toggle?: boolean; extend?: boolean; visibleIds?: readonly string[] } = {},
  ): void => {
    if (!this.characterInstanceEditScope) return;
    const eligible = this.characterInstanceItemIds(kind);
    if (!eligible.includes(id)) return;
    const existing = this.characterInstanceSelection?.kind === kind ? this.characterInstanceSelection : null;
    if (options.extend && existing) {
      const ordered = options.visibleIds ? eligibleSelectionIds(options.visibleIds, new Set(eligible)) : eligible;
      const at = ordered.indexOf(id);
      const anchor = ordered.indexOf(existing.anchorId);
      if (at >= 0 && anchor >= 0) {
        this.applyCharacterInstanceSelection({
          kind, primaryId: id, anchorId: existing.anchorId,
          ids: [...new Set([...(options.toggle ? existing.ids : []), ...ordered.slice(Math.min(at, anchor), Math.max(at, anchor) + 1)])],
        });
        return;
      }
    }
    if (options.toggle && existing) {
      const ids = toggleSelectionId(existing.ids, id);
      const added = ids.includes(id);
      const primaryId = added ? id : ids.includes(existing.primaryId) ? existing.primaryId : ids.at(-1);
      if (!primaryId) this.applyCharacterInstanceSelection(null);
      else this.applyCharacterInstanceSelection({
        kind, ids, primaryId, anchorId: added ? id : ids.includes(existing.anchorId) ? existing.anchorId : primaryId,
      });
      return;
    }
    this.applyCharacterInstanceSelection({ kind, ids: [id], primaryId: id, anchorId: id });
  };

  private applyCharacterInstanceSelection(next: CharacterInstanceItemSelection | null): void {
    const previous = this.characterInstanceSelection;
    if (next && previous && next.kind === previous.kind && next.primaryId === previous.primaryId &&
        next.anchorId === previous.anchorId && sameSelectionIds(next.ids, previous.ids)) return;
    if (!next && !previous && !this.selectedCharacterNodeId && !this.selectedBoneId) return;
    if (this.structuredEditScope?.partOccurrence &&
        (next?.kind !== 'part' || next.ids.length !== 1 || next.primaryId !== this.structuredEditScope.partOccurrence.partId)) {
      this.clearNestedCharacterGraphicScope();
    }
    this.characterInstanceSelection = next;
    if (next) this.characterInstanceTool = next.kind === 'bone' ? 'bones' : 'parts';
    this.selectedCharacterNodeId = next?.kind === 'part' ? characterPartNodeId(next.primaryId) : null;
    this.selectedBoneId = next?.kind === 'bone' ? next.primaryId : null;
    this.selectedRootKeyTimes = [];
    if (next?.kind !== 'bone' && (next?.kind !== 'part' || !this.isPrivateActionSelection())) this.selectedCharacterActionId = null;
    for (const listener of this.listeners) listener();
  }

  private clearNestedCharacterGraphicScope(): void {
    if (!this.structuredEditScope?.partOccurrence) return;
    this.structuredEditScope = null;
    this.selectedStructuredNodePath = null;
    this.selectedStructuredRegionRef = null;
    this.flaShapeVertexEditActive = false;
    this.flaShapeTweenHintEditActive = false;
    this.selectedFlaShapeVertex = null;
  }

  private characterInstanceHasArmChain(): boolean {
    const id = this.characterInstanceEditScope?.characterId;
    const character = this.editorStore.getEditingSnapshot()?.project.characters.find((entry) => entry.id === id);
    return character?.mode === 'adaptive-parts' && resolveCharacterArmChains(character).length > 0;
  }

  private characterInstanceItemIds(kind: CharacterInstanceItemSelection['kind']): string[] {
    const project = this.editorStore.getEditingSnapshot()?.project;
    const scope = this.characterInstanceEditScope;
    const layer = this.currentShotValue()?.layers.find((entry) => entry.id === scope?.layerId);
    if (!project || !scope || !layer) return [];
    if (kind === 'part') return resolveCharacterView(project, layer)?.nodes.flatMap((node) =>
      node.role === 'part' ? [node.partId] : []) ?? [];
    const character = project.characters.find(({ id }) => id === scope.characterId);
    if (character?.mode !== 'adaptive-parts') return [];
    const tree = resolveCharacterBoneTree(character);
    return tree.ok ? tree.order.map((id) => id) : [];
  }

  /** Enter only a real adaptive-parts instance, never a shared Definition. */
  readonly enterCharacterInstanceEdit = (layerId: string): boolean => {
    const context = this.currentContext();
    const layer = context?.shot.layers.find((entry) => entry.id === layerId);
    if (!context || context.projectInstanceId === null || !layer ||
        layer.locked || !layer.visible || layer.id === context.shot.backgroundLayerId ||
        layer.source.kind !== 'character') return false;
    const characterId = layer.source.characterId;
    const project = this.editorStore.getEditingSnapshot()?.project;
    const character = project?.characters.find(({ id }) => id === characterId);
    if (character?.mode !== 'adaptive-parts' || !project ||
        !resolveCharacterView(project, layer)?.nodes.some(({ role }) => role === 'part')) return false;

    if (this.characterInstanceEditScope?.layerId === layerId) return true;
    const outer = this.characterInstanceOuterSelection ?? {
      layerIds: this.selectedLayerIds,
      primaryLayerId: this.selectedLayerId,
      anchorLayerId: this.selectionAnchorLayerId,
      timeItems: this.selectedTimeItems,
      timeAnchorId: this.timeSelectionAnchorId,
    };
    this.applySelection([layerId], layerId, layerId, context);
    this.characterInstanceOuterSelection = outer;
    this.characterInstanceEditScope = {
      projectInstanceId: context.projectInstanceId,
      shotId: context.shotId,
      layerId,
      characterId,
    };
    this.characterInstanceTool = 'parts';
    this.characterInstanceSelection = null;
    this.selectedCharacterNodeId = null;
    this.selectedBoneId = null;
    this.selectedCharacterActionId = null;
    this.baseMotionLayerId = null;
    this.selectedRootKeyTimes = [];
    this.clearTimeSelection();
    for (const listener of this.listeners) listener();
    return true;
  };

  /** Exit restores only the still-legal outer selection in the same open Shot. */
  readonly exitCharacterInstanceEdit = (): boolean => {
    const scope = this.characterInstanceEditScope;
    if (!scope) return false;
    const outer = this.characterInstanceOuterSelection;
    this.characterInstanceEditScope = null;
    this.clearNestedCharacterGraphicScope();
    this.characterInstanceTool = 'parts';
    this.characterInstanceSelection = null;
    this.characterInstanceOuterSelection = null;
    this.selectedCharacterNodeId = null;
    this.selectedBoneId = null;
    this.selectedCharacterActionId = null;
    this.baseMotionLayerId = null;

    const context = this.currentContext();
    if (outer && context?.projectInstanceId === scope.projectInstanceId && context.shotId === scope.shotId) {
      const existingIds = new Set(context.shot.layers.map(({ id }) => id));
      const layerIds = outer.layerIds.filter((id) => existingIds.has(id));
      const primary = outer.primaryLayerId && layerIds.includes(outer.primaryLayerId)
        ? outer.primaryLayerId : layerIds.at(-1) ?? null;
      const anchor = outer.anchorLayerId && existingIds.has(outer.anchorLayerId) &&
        outer.anchorLayerId !== context.shot.backgroundLayerId
        ? outer.anchorLayerId
        : primary === context.shot.backgroundLayerId ? null : primary;
      const changed = this.applySelection(layerIds, primary, anchor, context);
      this.selectTimeItems(outer.timeItems, { anchorId: outer.timeAnchorId });
      if (changed) return true;
    }
    for (const listener of this.listeners) listener();
    return true;
  };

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
      this.characterInstanceSelection = null;
      this.selectedCharacterActionId = null;
      this.baseMotionLayerId = null;
      this.selectedBoneId = null;
      this.selectedCharacterNodeId = this.characterNodeExists('root') ? 'root' : null;
    }
    for (const listener of this.listeners) listener();
  };

  private selectedCharacterActionId: string | null = null;
  private baseMotionLayerId: string | null = null;
  readonly getSelectedCharacterActionId = (): string | null => this.selectedCharacterActionId;
  // undefined = automatic, null = explicit layer clip, string = explicit event.
  readonly getCharacterPartActionTarget = (): string | null | undefined =>
    this.baseMotionLayerId && this.baseMotionLayerId === this.selectedLayerId ? null : this.selectedCharacterActionId ?? undefined;
  readonly selectCharacterBaseMotion = (active: boolean): void => {
    const next = active ? this.selectedLayerId : null;
    if (this.baseMotionLayerId === next && (!active || !this.selectedCharacterActionId)) return;
    this.baseMotionLayerId = next;
    if (active) this.selectedCharacterActionId = null;
    for (const listener of this.listeners) listener();
  };
  private isPrivateActionSelection(): boolean {
    if (!this.selectedCharacterActionId || !this.selectedLayerId) return false;
    const shot = this.currentShotValue();
    const layer = shot?.layers.find(entry => entry.id === this.selectedLayerId);
    const event = shot?.timelineEvents.find(entry => entry.id === this.selectedCharacterActionId && entry.layerId === layer?.id);
    const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
    const action = event?.type === 'character-action' ? this.editorStore.getEditingSnapshot()?.project.characters
      .find(character => character.id === characterId)?.actions?.find(entry => entry.id === event.actionId) : undefined;
    return Boolean(layer && isCharacterActionInstanceCopyForLayer(action, layer.id));
  }

  readonly selectCharacterAction = (eventId: string | null): void => {
    const next = eventId && this.currentShotValue()?.timelineEvents.some(event =>
      event.type === 'character-action' && event.id === eventId && event.layerId === this.selectedLayerId) ? eventId : null;
    if (next === this.selectedCharacterActionId && !this.baseMotionLayerId) return;
    this.baseMotionLayerId = null;
    this.selectedCharacterActionId = next;
    if (next) this.selectedRootKeyTimes = [];
    if (next && this.selectedCharacterNodeId && this.selectedCharacterNodeId !== 'root' &&
      (!adaptivePartIdForNodeId(this.selectedCharacterNodeId) || !this.isPrivateActionSelection())) {
      this.characterInstanceSelection = null;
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
    if (this.characterInstanceEditScope) {
      const partId = adaptivePartIdForNodeId(nodeId);
      if (partId) { this.selectCharacterInstanceItem('part', partId); return; }
      if (!nodeId) { this.clearCharacterInstanceSelection(); return; }
      this.characterInstanceSelection = null;
    }
    if (nodeId === this.selectedCharacterNodeId && this.selectedBoneId === null) return;
    this.selectedCharacterNodeId = nodeId;
    if (nodeId && nodeId !== 'root') this.selectedRootKeyTimes = [];
    if (nodeId && nodeId !== 'root' && (!adaptivePartIdForNodeId(nodeId) || !this.isPrivateActionSelection())) this.selectedCharacterActionId = null;
    // Selecting a Character node leaves direct Bone posing.
    this.selectedBoneId = null;
    for (const listener of this.listeners) listener();
  };
  readonly selectBone = (boneId: string | null): void => {
    if (boneId !== null && !this.characterBoneExists(boneId)) {
      throw new Error('找不到当前角色骨骼。');
    }
    if (this.characterInstanceEditScope && (boneId || this.characterInstanceSelection?.kind === 'bone')) {
      if (boneId) this.selectCharacterInstanceItem('bone', boneId);
      else this.clearCharacterInstanceSelection();
      return;
    }
    if (boneId === this.selectedBoneId) return;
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
  private readonly rememberedLayerGroups = new Map<string, RememberedGroupRecord>();
  private selectedLayerIds: readonly string[] = [];
  private selectionAnchorLayerId: string | null = null;
  private selectedContext: SelectionContext | null = null;
  /** Formal discriminated timeline time-object selection (keys, endpoints, source keys, clips). */
  private selectedTimeItems: readonly TimelineTimeSelectionRef[] = [];
  private timeSelectionContext: SelectionContext | null = null;
  private timeSelectionAnchorId: string | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly editingScopeListeners = new Set<Listener>();
  private observedEditingContext: Pick<SelectionContext, 'projectInstanceId' | 'shotId' | 'editingScope'> | null = null;
  private readonly unsubscribeEditor: () => void;
  private readonly unsubscribeShot: () => void;

  constructor(
    private readonly editorStore: EditorProjectStore,
    private readonly currentShot: Pick<
      ShotStore,
      'getCurrentShotId' | 'subscribe'
    >,
  ) {
    this.observeEditingScope(this.currentContext());
    this.unsubscribeEditor = editorStore.subscribeChanges(change => {
      const allGroups = change.instanceChanged || change.shotListChanged ||
        change.changedFields.some(field => field === 'shotTakes' || field === 'editorialSequences' || field === 'activeEditorialSequenceId' ||
          field === 'characters' || field === 'animations' || field === 'assets' || field === 'compositions' || field === 'sharedScenes');
      this.reconcileRememberedGroups(allGroups ? undefined : change.changedShotIds);
      const shotId = currentShot.getCurrentShotId();
      if (change.instanceChanged || change.shotListChanged ||
          (shotId !== null && change.changedShotIds.includes(shotId)) ||
          change.changedFields.some(field => field === 'characters' || field === 'animations' || field === 'assets' || field === 'shotTakes' || field === 'editorialSequences' || field === 'activeEditorialSequenceId')) {
        this.reconcileSelection(Boolean(shotId && !change.instanceChanged &&
          change.changedFields.includes('shotTakes') && !change.changedShotIds.includes(shotId)));
      }
    });
    this.unsubscribeShot = currentShot.subscribe(() =>
      this.reconcileSelection(),
    );
  }

  /**
   * Read-only invalidation signal for view focus. The selection owner already
   * observes the editing context; consumers need no Project subscription.
   * Ordinary Shot changes retain the existing ShotStore navigation signal.
   */
  readonly subscribeEditingScopeInvalidated = (listener: Listener): (() => void) => {
    this.editingScopeListeners.add(listener);
    return () => this.editingScopeListeners.delete(listener);
  };

  readonly getSelectedLayerId = (): string | null =>
    this.selectedLayerId;

  /** Unified formal layer selection set (primary + multi-select; background is always singleton). */
  readonly getSelectedLayerIds = (): readonly string[] => this.selectedLayerIds;

  /** The existing owner distinguishes occurrence-bound and ordinary source picks. */
  readonly isLayerSelectionScopeBound = (): boolean => this.selectedContext?.scopeBound === true;

  /** Restore a previously validated task return address using the same active owner. */
  readonly restoreLayerSelection = (ids: readonly string[], primary: string, anchor: string | null, scopeBound: boolean): void => {
    const context = this.currentContext();
    if (!context || !ids.includes(primary) || !ids.every(id => context.shot.layers.some(layer => layer.id === id))) return;
    if (ids.includes(context.shot.backgroundLayerId ?? '') && ids.length !== 1) return;
    this.applySelection(ids, primary, anchor && anchor !== context.shot.backgroundLayerId && context.shot.layers.some(layer => layer.id === anchor) ? anchor : null, context, scopeBound);
  };

  readonly getRememberedLayerGroup = (): RememberedLayerGroup | null => {
    if (!this.rememberedLayerGroups.size) return null;
    const context = this.currentContext();
    if (!context) return null;
    const saved = this.rememberedLayerGroups.get(context.shotId);
    return saved && saved.context.projectInstanceId === context.projectInstanceId &&
      saved.context.editingScope === context.editingScope ? saved.group : null;
  };

  /** Store only the explicitly selected content instances and their still
   * valid native time items. A same-name query never creates a group. */
  readonly rememberLayerGroup = (timeMs: number): RememberedLayerGroup | null => {
    const context = this.currentContext();
    if (!context || !Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs > context.shot.durationMs) return null;
    const project = this.editorStore.getEditingSnapshot()?.project;
    if (!project) return null;
    const candidates = groupCandidateIds(project, context.shot, timeMs);
    const layerIds = this.selectedLayerIds.filter(id => candidates.has(id));
    const primaryLayerId = this.selectedLayerId && layerIds.includes(this.selectedLayerId) ? this.selectedLayerId : layerIds.at(-1);
    if (!primaryLayerId) return null;
    const timeItems = this.selectedTimeItems.filter(item => timelineItemBelongsToLayer(item, layerIds) &&
      isTimelineTimeItemValidInShot(context.shot, item));
    const group: RememberedLayerGroup = { layerIds, primaryLayerId,
      anchorLayerId: this.selectionAnchorLayerId && candidates.has(this.selectionAnchorLayerId) ? this.selectionAnchorLayerId : null,
      timeItems, timeAnchorId: timeItems.some(item => timelineTimeSelectionKey(item) === this.timeSelectionAnchorId)
        ? this.timeSelectionAnchorId : null,
      timeMs, takeId: context.takeId };
    const address: SelectionContext = { projectInstanceId: context.projectInstanceId, projectId: context.projectId,
      projectRoot: context.projectRoot, shotId: context.shotId, editingScope: context.editingScope, takeId: context.takeId };
    this.rememberedLayerGroups.set(context.shotId, { context: address, group });
    for (const listener of this.listeners) listener();
    return group;
  };

  /** Recall with the same validation and owner as normal GUI selection.
   * No cross-Take inference or write; a deleted member is not resurrected. */
  readonly recallLayerGroup = (): RememberedLayerGroup | null => {
    const shotId = this.currentShot.getCurrentShotId();
    if (shotId) this.reconcileRememberedGroups([shotId]);
    const group = this.getRememberedLayerGroup();
    if (!group) return null;
    this.restoreLayerSelection(group.layerIds, group.primaryLayerId, group.anchorLayerId, true);
    this.selectTimeItems(group.timeItems, { anchorId: group.timeAnchorId });
    return group;
  };

  private reconcileRememberedGroups(changedShotIds?: readonly string[]) {
    if (!this.rememberedLayerGroups.size || changedShotIds?.length === 0) return;
    const snapshot = this.editorStore.getEditingSnapshot();
    const instance = this.editorStore.getProjectInstanceId();
    let changed = false;
    for (const [id, saved] of this.rememberedLayerGroups) {
      if (changedShotIds && !changedShotIds.includes(id)) continue;
      const shot = snapshot?.project.shots.find(row => row.id === id);
      if (!snapshot || !shot || saved.context.projectInstanceId !== instance ||
          saved.context.projectRoot !== snapshot.projectRoot ||
          stagePickEditingScope(snapshot.project, id).key !== saved.context.editingScope ||
          saved.group.timeMs > shot.durationMs) {
        this.rememberedLayerGroups.delete(id); changed = true; continue;
      }
      const { group } = saved;
      const candidates = groupCandidateIds(snapshot.project, shot, group.timeMs);
      const valid = (layerId: string) => candidates.has(layerId);
      const layerIds = group.layerIds.filter(valid);
      if (!layerIds.length) { this.rememberedLayerGroups.delete(id); changed = true; continue; }
      const anchorLayerId = group.anchorLayerId && valid(group.anchorLayerId) ? group.anchorLayerId : null;
      const timeItems = group.timeItems.filter(ref => timelineItemBelongsToLayer(ref, layerIds) && isTimelineTimeItemValidInShot(shot, ref));
      if (layerIds.length === group.layerIds.length && timeItems.length === group.timeItems.length &&
          anchorLayerId === group.anchorLayerId) continue;
      changed = true;
      this.rememberedLayerGroups.set(id, { ...saved, group: { ...group, layerIds,
        primaryLayerId: layerIds.includes(group.primaryLayerId) ? group.primaryLayerId : layerIds.at(-1)!,
        anchorLayerId, timeItems, timeAnchorId: timeItems.some(item => timelineTimeSelectionKey(item) === group.timeAnchorId) ?
          group.timeAnchorId : null } });
    }
    if (changed) for (const listener of this.listeners) listener();
  }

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
    this.applySelection(nextIds, nextPrimary, nextAnchor, context, this.selectedContext?.scopeBound);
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
  readonly setSelectedLayerIds = (layerIds: readonly string[], primaryLayerId?: string | null,
    options: { readonly bindToEditingScope?: boolean } = {}): void => {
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
    this.applySelection(nextIds, nextPrimary, nextAnchor, context, options.bindToEditingScope);
  };

  /**
   * Q13: Switches the active/reference layer among the currently selected layers
   * without dropping multi-selection membership.
   */
  readonly setActiveLayer = (layerId: string): boolean => {
    const context = this.currentContext();
    if (!context || !this.selectedLayerIds.includes(layerId)) return false;
    if (this.selectedLayerId === layerId) return true;
    this.applySelection(
      this.selectedLayerIds,
      layerId,
      this.selectionAnchorLayerId ?? layerId,
      context,
      this.selectedContext?.scopeBound,
    );
    return true;
  };

  /**
   * Q13: Cycles the active reference layer through the current multi-selection
   * without changing selection membership.
   */
  readonly cycleActiveLayer = (direction: 1 | -1 = 1): string | null => {
    const context = this.currentContext();
    if (!context || this.selectedLayerIds.length === 0) return null;
    const currentIndex = this.selectedLayerId
      ? this.selectedLayerIds.indexOf(this.selectedLayerId)
      : -1;
    const length = this.selectedLayerIds.length;
    const nextIndex =
      currentIndex < 0
        ? 0
        : (currentIndex + direction + length) % length;
    const nextPrimary = this.selectedLayerIds[nextIndex] ?? null;
    if (!nextPrimary) return null;
    this.applySelection(
      this.selectedLayerIds,
      nextPrimary,
      this.selectionAnchorLayerId ?? nextPrimary,
      context,
      this.selectedContext?.scopeBound,
    );
    return nextPrimary;
  };

  /**
   * Q11: Semantic selection in the active shot based strictly on formal IDs,
   * source kinds, parent relationships, and shared-scene links.
   */
  readonly selectSemantic = (
    kind: SemanticSelectionKind,
    options: SemanticSelectionOptions & {
      readonly seedLayerIds?: readonly string[];
      readonly additive?: boolean;
    } = {},
  ): readonly string[] => {
    const context = this.currentContext();
    if (!context) return EMPTY_LAYER_IDS;
    const seeds =
      options.seedLayerIds && options.seedLayerIds.length > 0
        ? options.seedLayerIds
        : this.selectedLayerIds;
    const matched = resolveSemanticLayerIdsInShot(context.shot, seeds, kind, options);
    const merged = options.additive
      ? [...this.selectedLayerIds.filter((id) => id !== context.shot.backgroundLayerId), ...matched]
      : matched;
    const preferredPrimary =
      this.selectedLayerId && merged.includes(this.selectedLayerId)
        ? this.selectedLayerId
        : matched[0] ?? null;
    this.setSelectedLayerIds(merged, preferredPrimary);
    return this.selectedLayerIds;
  };

  /**
   * Q10: Canvas marquee (rubber-band) selection operating on the unified layer selection.
   */
  readonly selectMarqueeLayers = (
    layerIds: readonly string[],
    mode: 'replace' | 'add' | 'toggle' = 'replace',
  ): readonly string[] => {
    const context = this.currentContext();
    if (!context) return EMPTY_LAYER_IDS;
    const validContentIds = new Set(
      context.shot.layers
        .filter((layer) => layer.id !== context.shot.backgroundLayerId)
        .map((layer) => layer.id),
    );
    const hitIds = eligibleSelectionIds(layerIds, validContentIds);
    const existing = this.selectedLayerIds.filter((id) => validContentIds.has(id));
    let nextIds: readonly string[];
    if (mode === 'add') {
      nextIds = eligibleSelectionIds([...existing, ...hitIds], validContentIds);
    } else if (mode === 'toggle') {
      let current = [...existing];
      for (const id of hitIds) {
        current = toggleSelectionId(current, id);
      }
      nextIds = eligibleSelectionIds(current, validContentIds);
    } else {
      nextIds = hitIds;
    }
    if (nextIds.length === 0) {
      this.clear();
      return EMPTY_LAYER_IDS;
    }
    const nextPrimary =
      this.selectedLayerId && nextIds.includes(this.selectedLayerId)
        ? this.selectedLayerId
        : nextIds[nextIds.length - 1]!;
    this.applySelection(nextIds, nextPrimary, nextPrimary, context, mode !== 'replace' && this.selectedContext?.scopeBound);
    return this.selectedLayerIds;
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

  readonly getSelectedTimeItems = (): readonly TimelineTimeSelectionRef[] => this.selectedTimeItems;

  readonly getTimeSelectionAnchorId = (): string | null => this.timeSelectionAnchorId;

  readonly getSelectedPropertyKeys = (): readonly DiscretePropertyKeyRef[] =>
    this.selectedTimeItems.filter(
      (item): item is Extract<TimelineTimeSelectionRef, { kind: 'property-key' }> =>
        item.kind === 'property-key',
    );

  readonly getSelectedClips = (): readonly Extract<TimelineTimeSelectionRef, { kind: 'clip' }>[] =>
    this.selectedTimeItems.filter(
      (item): item is Extract<TimelineTimeSelectionRef, { kind: 'clip' }> =>
        item.kind === 'clip',
    );

  readonly isTimeItemSelected = (item: TimelineTimeSelectionRef): boolean => {
    const id = timelineTimeSelectionKey(item);
    return this.selectedTimeItems.some((candidate) => timelineTimeSelectionKey(candidate) === id);
  };

  readonly selectTimeItems = (
    items: readonly TimelineTimeSelectionRef[],
    options: { readonly anchorId?: string | null } = {},
  ): void => {
    const context = this.currentContext();
    if (!context) {
      this.clearTimeSelection();
      return;
    }
    const seen = new Set<string>();
    const valid: TimelineTimeSelectionRef[] = [];
    for (const item of items) {
      if (!isTimelineTimeItemValidInShot(context.shot, item)) continue;
      const id = timelineTimeSelectionKey(item);
      if (seen.has(id)) continue;
      seen.add(id);
      valid.push(item);
    }
    const nextAnchor =
      options.anchorId !== undefined
        ? options.anchorId && seen.has(options.anchorId)
          ? options.anchorId
          : null
        : valid.length > 0
          ? timelineTimeSelectionKey(valid[valid.length - 1]!)
          : null;
    const unchanged =
      valid.length === this.selectedTimeItems.length &&
      valid.every(
        (item, idx) =>
          timelineTimeSelectionKey(item) === timelineTimeSelectionKey(this.selectedTimeItems[idx]!),
      ) &&
      nextAnchor === this.timeSelectionAnchorId;
    if (unchanged) return;
    this.selectedTimeItems = valid;
    this.timeSelectionContext = valid.length > 0 ? context : null;
    this.timeSelectionAnchorId = nextAnchor;
    for (const listener of this.listeners) listener();
  };

  readonly toggleTimeItem = (item: TimelineTimeSelectionRef): void => {
    const id = timelineTimeSelectionKey(item);
    const exists = this.selectedTimeItems.some(
      (candidate) => timelineTimeSelectionKey(candidate) === id,
    );
    if (exists) {
      const next = this.selectedTimeItems.filter(
        (candidate) => timelineTimeSelectionKey(candidate) !== id,
      );
      this.selectTimeItems(next, {
        anchorId: this.timeSelectionAnchorId === id ? null : this.timeSelectionAnchorId,
      });
    } else {
      this.selectTimeItems([...this.selectedTimeItems, item], { anchorId: id });
    }
  };

  readonly addTimeItems = (items: readonly TimelineTimeSelectionRef[]): void => {
    if (items.length === 0) return;
    this.selectTimeItems([...this.selectedTimeItems, ...items], {
      anchorId:
        this.timeSelectionAnchorId ??
        timelineTimeSelectionKey(items[items.length - 1]!),
    });
  };

  readonly clearTimeSelection = (): void => {
    if (this.selectedTimeItems.length === 0 && this.timeSelectionAnchorId === null) return;
    this.selectedTimeItems = [];
    this.timeSelectionContext = null;
    this.timeSelectionAnchorId = null;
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
    this.editingScopeListeners.clear();
  }

  private currentShotValue(): Shot | null {
    return this.currentContext()?.shot ?? null;
  }

  private characterNodeExists(nodeId: CharacterNodeId): boolean {
    const project = this.editorStore.getEditingSnapshot()?.project;
    const layer = this.currentShotValue()?.layers.find((entry) => entry.id === this.selectedLayerId);
    return Boolean(project && resolveCharacterView(project, layer)?.nodes.some((node) => node.id === nodeId));
  }

  private characterBoneExists(boneId: string): boolean {
    const project = this.editorStore.getEditingSnapshot()?.project;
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
    const snapshot = this.editorStore.getEditingSnapshot();
    const shotId = this.currentShot.getCurrentShotId();
    const shot = snapshot?.project.shots.find(
      (candidate) => candidate.id === shotId,
    );
    if (!snapshot || !shot) return null;
    const scope = stagePickEditingScope(snapshot.project, shot.id);
    return {
      projectInstanceId: this.editorStore.getProjectInstanceId(),
      projectId: snapshot.project.id,
      projectRoot: snapshot.projectRoot,
      shotId: shot.id,
      editingScope: scope.key,
      takeId: scope.takeId,
      shot,
    };
  }

  private hasOriginalInactiveOccurrence(shotId: string): boolean {
    const project = this.editorStore.getEditingSnapshot()?.project;
    const set = project?.shotTakes?.find(item => item.shotId === shotId);
    return Boolean(set && set.takes[0]?.id === set.activeId &&
      project?.editorialSequences?.some(sequence => sequence.occurrences.some(row =>
        row.shotId === shotId && row.takeId && row.takeId !== set.activeId && !row.exchange?.gap &&
        set.takes.some(take => take.id === row.takeId))));
  }

  private observeEditingScope(context: SelectionContext | null): void {
    const previous = this.observedEditingContext;
    this.observedEditingContext = context && {
      projectInstanceId: context.projectInstanceId, shotId: context.shotId, editingScope: context.editingScope,
    };
    if (previous?.projectInstanceId !== context?.projectInstanceId ||
        (previous?.shotId === context?.shotId && previous?.editingScope !== context?.editingScope)) {
      for (const listener of this.editingScopeListeners) listener();
    }
  }

  private reconcileSelection(unchangedSourceTakeEdit = false): void {
    const context = this.currentContext();
    this.reconcileSelectionInContext(context, unchangedSourceTakeEdit);
    this.observeEditingScope(context);
  }

  private reconcileSelectionInContext(context: (SelectionContext & { shot: Shot }) | null, unchangedSourceTakeEdit: boolean): void {
    if (this.selectedTimeItems.length > 0) {
      if (
        !context ||
        context.projectInstanceId !== this.timeSelectionContext?.projectInstanceId ||
        context.shotId !== this.timeSelectionContext?.shotId ||
        context.editingScope !== this.timeSelectionContext?.editingScope
      ) {
        this.clearTimeSelection();
      } else {
        const remaining = this.selectedTimeItems.filter((item) =>
          isTimelineTimeItemValidInShot(context.shot, item),
        );
        if (remaining.length !== this.selectedTimeItems.length) {
          const remainingIds = new Set(remaining.map(timelineTimeSelectionKey));
          this.selectedTimeItems = remaining;
          if (this.timeSelectionAnchorId && !remainingIds.has(this.timeSelectionAnchorId)) {
            this.timeSelectionAnchorId = null;
          }
          if (remaining.length === 0) this.timeSelectionContext = null;
          for (const listener of this.listeners) listener();
        }
      }
    }
    if (this.selectedLayerIds.length === 0 && !this.selectedLayerId && !this.selectionAnchorLayerId) {
      return;
    }
    // Occurrence-only adoption can materialize the pre-existing live source
    // as the first active original Take and later Undo that representation.
    // This is not an A→B Take switch: require actual unchanged Shot content,
    // an inactive referenced appearance and (on Undo) the same proven base.
    const previous = this.selectedContext;
    const materializingBase = Boolean(context && previous && !previous.scopeBound &&
      unchangedSourceTakeEdit && previous.takeId === null && context.takeId &&
      this.hasOriginalInactiveOccurrence(context.shotId));
    const removingMaterializedBase = Boolean(context && previous && !previous.scopeBound &&
      unchangedSourceTakeEdit && context.takeId === null && previous.takeId !== null &&
      previous.materializedBaseTakeId === previous.takeId);
    // Switching project, Shot, real Take or bound appearance invalidates
    // old layer identities even when the new objects use the same IDs.
    if (
      !context ||
      !this.selectedContext ||
      context.projectInstanceId !== this.selectedContext.projectInstanceId ||
      context.projectId !== this.selectedContext.projectId ||
      context.projectRoot !== this.selectedContext.projectRoot ||
      context.shotId !== this.selectedContext.shotId ||
      (context.takeId !== this.selectedContext.takeId && !materializingBase && !removingMaterializedBase) ||
      (this.selectedContext.scopeBound && context.editingScope !== this.selectedContext.editingScope)
    ) {
      this.applySelection([], null, null, null);
      return;
    }

    // An ordinary single-layer pick addresses the source layer. Changing the
    // represented editorial occurrence must not disable its existing source
    // tools (which separately validate their exact occurrence/preview scope).
    // Time/action selections, unlike the source object, cannot cross scopes.
    if (context.editingScope !== this.selectedContext.editingScope) {
      this.selectedContext = { ...context, scopeBound: false,
        ...(materializingBase && context.takeId ? { materializedBaseTakeId: context.takeId } :
          !removingMaterializedBase && previous?.materializedBaseTakeId ? { materializedBaseTakeId: previous.materializedBaseTakeId } : {}) };
      // An instance tool can have a saved outer group from the previous
      // occurrence. Never restore it when exiting back to the source object.
      this.characterInstanceOuterSelection = null;
      this.selectRootKeys([]);
      this.selectCharacterAction(null);
    }

    const instanceScope = this.characterInstanceEditScope;
    if (instanceScope) {
      const layer = context.shot.layers.find(({ id }) => id === instanceScope.layerId);
      const project = this.editorStore.getEditingSnapshot()?.project;
      if (layer?.source.kind !== 'character' || layer.locked || !layer.visible ||
          layer.source.characterId !== instanceScope.characterId ||
          !project || !resolveCharacterView(project, layer)?.nodes.some(({ role }) => role === 'part')) {
        this.exitCharacterInstanceEdit();
        return;
      }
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
      this.applySelection(remainingIds, nextPrimary, nextAnchor, context, this.selectedContext.scopeBound);
      return;
    }

    if (this.characterInstanceEditScope && this.characterInstanceTool === 'bones' &&
        this.characterInstanceItemIds('bone').length === 0 && !this.characterInstanceHasArmChain()) this.setCharacterInstanceTool('parts');
    if (this.characterInstanceSelection) {
      const current = this.characterInstanceSelection;
      const eligible = new Set(this.characterInstanceItemIds(current.kind));
      const ids = current.ids.filter((id) => eligible.has(id));
      const primaryId = ids.includes(current.primaryId) ? current.primaryId : ids.at(-1);
      this.applyCharacterInstanceSelection(primaryId ? {
        kind: current.kind, ids, primaryId, anchorId: ids.includes(current.anchorId) ? current.anchorId : primaryId,
      } : null);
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
    bindToEditingScope = false,
  ): boolean {
    const primaryChanged = primaryLayerId !== this.selectedLayerId;
    const setChanged = !sameSelectionIds(layerIds, this.selectedLayerIds);
    const anchorChanged = anchorLayerId !== this.selectionAnchorLayerId;
    // Even clicking/selecting the same singleton can explicitly switch
    // between source-layer and occurrence-bound selection.
    const scopeBound = bindToEditingScope || layerIds.length > 1;
    const materializedBaseTakeId = !scopeBound && context?.takeId === this.selectedContext?.takeId &&
      context?.projectInstanceId === this.selectedContext?.projectInstanceId &&
      context?.shotId === this.selectedContext?.shotId ? this.selectedContext?.materializedBaseTakeId : undefined;
    this.selectedContext = context && { ...context, scopeBound,
      ...(materializedBaseTakeId ? { materializedBaseTakeId } : {}) };
    if (!primaryChanged && !setChanged && !anchorChanged) return false;

    if (this.characterInstanceEditScope && (primaryChanged || setChanged)) {
      this.characterInstanceEditScope = null;
      this.characterInstanceTool = 'parts';
      this.characterInstanceSelection = null;
      this.characterInstanceOuterSelection = null;
      this.clearTimeSelection();
      this.selectedCharacterNodeId = null;
      this.selectedBoneId = null;
    }
    // A withdrawn member must not contribute native time objects even
    // when it was primary. Keep deliberately selected key-only tracks outside
    // the former layer group, and do not narrow unrelated audio selections.
    if (setChanged && (this.selectedLayerIds.length > 1 || !primaryChanged)) {
      const removed = this.selectedLayerIds.filter(id => !layerIds.includes(id));
      const remaining = this.selectedTimeItems.filter(ref => !timelineItemBelongsToLayer(ref, removed));
      if (remaining.length !== this.selectedTimeItems.length) {
        this.selectedTimeItems = remaining;
        if (!remaining.some(ref => timelineTimeSelectionKey(ref) === this.timeSelectionAnchorId)) this.timeSelectionAnchorId = null;
        if (!remaining.length) this.timeSelectionContext = null;
      }
    }
    this.selectedLayerIds = layerIds;
    this.selectedLayerId = primaryLayerId;
    this.selectionAnchorLayerId = anchorLayerId;
    if (primaryChanged) {
      this.selectedRootKeyTimes = [];
      this.selectedCharacterActionId = null;
      this.baseMotionLayerId = null;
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
    return true;
  }
}

export const selectionStore = new LayerSelectionStore(
  editorProjectStore,
  shotStore,
);
