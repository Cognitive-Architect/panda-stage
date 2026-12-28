import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  Bone,
  ArrowUp,
  Box,
  Check,
  Clock,
  Crosshair,
  Eye,
  EyeOff,
  Film,
  GitBranch,
  Image,
  Layers2,
  Link2,
  Lock,
  Plus,
  Scan,
  Search,
  Unlock,
  UserRound,
  X,
} from 'lucide-react';
import {
  evaluateAnimationTrackAtTime,
  findLayerMotionGraphic,
  resolveCharacterBoneTree,
  resolveLayerDepthSource,
  resolveLayerParentBindingAtTime,
  resolveTimelineFrameTime,
  validLayerParentTargets,
  type Layer,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerListUiStore, useLayerListUi } from '../../stores/layerListUiStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { DecorativeIcon, IconButton } from '../../ui';
import { hasVisibleModal } from '../../ui/hasVisibleModal';
import {
  isEditableKeyboardTarget,
  isImeComposingEvent,
  isMenuOrModalKeyboardTarget,
} from '../../ui/keyboard';
import { characterBoneDisplayName, resolveCharacterView } from '../characters/characterView';
import { timelineUiStore, useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { LayerBatchToolbar } from './LayerBatchToolbar';
import {
  analyzeLayerDeleteImpact,
  sameLayerDeleteImpact,
  type LayerDeleteImpact,
} from './layerDeleteSafety';
import { buildLayerObjectCommands } from './layerObjectCommands';
import { LayerObjectContextMenu, LayerObjectMenuTrigger } from './LayerObjectMenu';
import {
  encodeLayerDragPayload,
  getContentLayersDescending,
  isLayerDragDisallowedTarget,
  LAYER_ORDER_DRAG_TYPE,
  resolveLayerListDropTarget,
  validateLayerReorderCommit,
  type LayerDragPreview,
  type LayerDragSession,
  type LayerListRowBounds,
} from './layerReorder';
import {
  buildParentChainViewModel,
  DEFAULT_PARENT_CHAIN_ROW_HEIGHT,
  parentChainColumnX,
} from './parentChainModel';

const LAYER_TYPES = {
  background: { icon: Image, label: '背景' },
  control: { icon: Crosshair, label: '控制层' },
  character: { icon: UserRound, label: '角色' },
  asset: { icon: Box, label: '道具' },
  animation: { icon: Layers2, label: '动画' },
  graphic: { icon: Layers2, label: 'Graphic' },
  composition: { icon: Layers2, label: '合成' },
  particle: { icon: Crosshair, label: '几何粒子' },
  video: { icon: Film, label: '视频' },
} as const;

type LayerVisualKind = keyof typeof LAYER_TYPES;

interface RenameDraftSession {
  readonly projectInstanceId: number | null;
  readonly shotId: string;
  readonly layerId: string;
  readonly value: string;
  readonly error: string;
}

interface PendingDeleteSession {
  readonly projectInstanceId: number | null;
  readonly shotId: string;
  readonly layerId: string;
  readonly impact: LayerDeleteImpact;
}

interface ParentPickerSession {
  readonly projectInstanceId: number | null;
  readonly shotId: string;
  readonly layerId: string;
  readonly mode: 'base' | 'dynamic';
  readonly timeMs: number;
  readonly targetId: string;
  readonly error: string;
}

interface RowGeometry {
  readonly top: number;
  readonly height: number;
}

function resolveLayerVisualKind(
  project: Parameters<typeof findLayerMotionGraphic>[0],
  layer: Layer,
  isBackground: boolean,
): LayerVisualKind {
  if (isBackground) return 'background';
  if (findLayerMotionGraphic(project, layer)) return 'graphic';
  return layer.source.kind;
}

function formatTimeSeconds(timeMs: number): string {
  return `${(timeMs / 1000).toFixed(2)}s`;
}

export interface ShotLayerListPanelProps {
  /** Called when a user clicks a parent-chain node or chooses "父级属性" to focus parent controls. */
  onFocusParentBinding?: (layerId: string) => void;
}

export function ShotLayerListPanel({
  onFocusParentBinding,
}: ShotLayerListPanelProps = {}): React.JSX.Element | null {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getEditingSnapshot,
  );
  const shotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const selectedLayerIds = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerIds,
  );
  const instanceScope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const instanceItems = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceSelection);
  const currentTimeMs = useTimelineCurrentTime();
  const { parentChainVisible } = useLayerListUi();

  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const shot = useMemo(
    () => snapshot?.project.shots.find((candidate) => candidate.id === shotId) ?? null,
    [shotId, snapshot],
  );

  const [commandError, setCommandError] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [openMenuLayerId, setOpenMenuLayerId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<RenameDraftSession | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteSession | null>(null);
  const [parentPicker, setParentPicker] = useState<ParentPickerSession | null>(null);
  const [dragPreview, setDragPreview] = useState<LayerDragPreview | null>(null);
  const [, bumpClipboardTick] = useState(0);
  const [rowGeometries, setRowGeometries] = useState<ReadonlyMap<string, RowGeometry>>(
    () => new Map(),
  );
  const [measuredTotalHeight, setMeasuredTotalHeight] = useState<number | null>(null);

  const dragSessionRef = useRef<LayerDragSession | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const parentSelectRef = useRef<HTMLSelectElement | null>(null);
  const deleteCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const rowButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const contextKeyRef = useRef<string | null>(null);
  const outerScroll = useRef<{ context: string | null; top: number } | null>(null);

  const contextKey =
    snapshot && shot && projectInstanceId !== null
      ? `${projectInstanceId}:${snapshot.project.id}:${shot.id}`
      : null;

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || instanceScope) return;
    if (outerScroll.current?.context === contextKey) node.scrollTop = outerScroll.current.top;
    return () => { outerScroll.current = { context: contextKey, top: node.scrollTop }; };
  }, [instanceScope, contextKey]);

  // Clear transient UI sessions when switching project, reopening same path, or switching shot.
  useEffect(() => {
    if (contextKeyRef.current === contextKey) return;
    contextKeyRef.current = contextKey;
    setCommandError('');
    setSearchQuery('');
    setSearchOpen(false);
    setOpenMenuLayerId(null);
    setRenameDraft(null);
    setPendingDelete(null);
    setParentPicker(null);
    setDragPreview(null);
    dragSessionRef.current = null;
  }, [contextKey]);

  const { fullContentLayersDesc, positions, layersById } = useMemo(() => {
    const content = shot ? getContentLayersDescending(shot) : [];
    return {
      fullContentLayersDesc: content,
      positions: new Map(content.map((layer, index) => [layer.id, index])),
      layersById: new Map(shot?.layers.map(layer => [layer.id, layer])),
    };
  }, [shot]);
  const trimmedQuery = searchQuery.trim().toLowerCase();

  // Compute visible layer IDs when search is active (matches name or real layer type label).
  const visibleLayerIdSet = useMemo(() => {
    if (!snapshot || !shot || !trimmedQuery) return null;
    const matched = new Set<string>();
    for (const layer of shot.layers) {
      const isBackground = shot.backgroundLayerId === layer.id;
      const kind = resolveLayerVisualKind(snapshot.project, layer, isBackground);
      const typeLabel = LAYER_TYPES[kind].label.toLowerCase();
      if (
        layer.name.toLowerCase().includes(trimmedQuery) ||
        typeLabel.includes(trimmedQuery)
      ) {
        matched.add(layer.id);
      }
    }
    return matched;
  }, [shot, snapshot, trimmedQuery]);

  const viewModel = useMemo(
    () =>
      shot
        ? buildParentChainViewModel(shot, currentTimeMs, selectedLayerId, {
            rowHeight: DEFAULT_PARENT_CHAIN_ROW_HEIGHT,
            selectedLayerIds,
            visibleLayerIds: visibleLayerIdSet,
          })
        : null,
    [currentTimeMs, selectedLayerId, selectedLayerIds, shot, visibleLayerIdSet],
  );

  // Actually clear stale inline sessions whenever their target is deleted, locked,
  // converted to background, or context changes — so Undo restoring the same ID
  // never resurrects an old draft, confirmation, or parent picker.
  useEffect(() => {
    const isEditableLive = (layerId: string): boolean => {
      if (!shot) return false;
      const candidate = shot.layers.find((entry) => entry.id === layerId);
      return Boolean(candidate && candidate.id !== shot.backgroundLayerId && !candidate.locked);
    };
    if (
      renameDraft &&
      (renameDraft.projectInstanceId !== projectInstanceId ||
        !shot ||
        renameDraft.shotId !== shot.id ||
        !isEditableLive(renameDraft.layerId))
    ) {
      setRenameDraft(null);
    }
    if (
      pendingDelete &&
      (pendingDelete.projectInstanceId !== projectInstanceId ||
        !shot ||
        pendingDelete.shotId !== shot.id ||
        !isEditableLive(pendingDelete.layerId))
    ) {
      setPendingDelete(null);
    }
    if (
      parentPicker &&
      (parentPicker.projectInstanceId !== projectInstanceId ||
        !shot ||
        parentPicker.shotId !== shot.id ||
        !isEditableLive(parentPicker.layerId))
    ) {
      setParentPicker(null);
    }
  }, [parentPicker, pendingDelete, projectInstanceId, renameDraft, shot]);

  // Validate active inline sessions against live project/shot/layer state.
  const activeRename = useMemo(() => {
    if (!renameDraft || !shot) return null;
    if (
      renameDraft.projectInstanceId !== projectInstanceId ||
      renameDraft.shotId !== shot.id
    ) {
      return null;
    }
    const target = shot.layers.find((candidate) => candidate.id === renameDraft.layerId);
    if (!target || target.id === shot.backgroundLayerId || target.locked) return null;
    return renameDraft;
  }, [projectInstanceId, renameDraft, shot]);

  const activePendingDelete = useMemo(() => {
    if (!pendingDelete || !shot) return null;
    if (
      pendingDelete.projectInstanceId !== projectInstanceId ||
      pendingDelete.shotId !== shot.id
    ) {
      return null;
    }
    const liveImpact = analyzeLayerDeleteImpact(shot, pendingDelete.layerId);
    if (!liveImpact || !liveImpact.canDelete) return null;
    return pendingDelete;
  }, [pendingDelete, projectInstanceId, shot]);

  const activeParentPicker = useMemo(() => {
    if (!parentPicker || !shot) return null;
    if (
      parentPicker.projectInstanceId !== projectInstanceId ||
      parentPicker.shotId !== shot.id
    ) {
      return null;
    }
    const target = shot.layers.find((candidate) => candidate.id === parentPicker.layerId);
    if (!target || target.id === shot.backgroundLayerId || target.locked) return null;
    return parentPicker;
  }, [parentPicker, projectInstanceId, shot]);

  const parentPickerTargets = useMemo(() => {
    if (!activeParentPicker || !shot) return [];
    const target = shot.layers.find((candidate) => candidate.id === activeParentPicker.layerId);
    if (!target) return [];
    const parentKeys = target.parentKeys ?? [];
    if (activeParentPicker.mode === 'base') {
      return validLayerParentTargets(shot, target.id, 0, parentKeys[0]?.timeMs ?? Infinity);
    }
    const nextKeyTimeMs =
      parentKeys.find((key) => key.timeMs > activeParentPicker.timeMs)?.timeMs ?? Infinity;
    return validLayerParentTargets(shot, target.id, activeParentPicker.timeMs, nextKeyTimeMs);
  }, [activeParentPicker, shot]);

  // Measure actual rendered row positions so the parent-chain SVG stays aligned even
  // when inline rename, delete confirmation, or parent picker strips expand beneath a row.
  const measureRowGeometries = useCallback(() => {
    const container = rowsRef.current;
    if (!container || !parentChainVisible) return;
    const next = new Map<string, RowGeometry>();
    const items = container.querySelectorAll<HTMLElement>('[data-layer-item-id]');
    for (const item of items) {
      const id = item.dataset.layerItemId;
      if (!id) continue;
      const rowEl = item.querySelector<HTMLElement>('.workbench-layer-row');
      const height = rowEl ? rowEl.offsetHeight || DEFAULT_PARENT_CHAIN_ROW_HEIGHT : DEFAULT_PARENT_CHAIN_ROW_HEIGHT;
      next.set(id, { top: item.offsetTop, height });
    }
    setRowGeometries((prev) => {
      if (prev.size === next.size) {
        let identical = true;
        for (const [id, geo] of next) {
          const prevGeo = prev.get(id);
          if (!prevGeo || prevGeo.top !== geo.top || prevGeo.height !== geo.height) {
            identical = false;
            break;
          }
        }
        if (identical) return prev;
      }
      return next;
    });
    const nextTotal = container.offsetHeight || null;
    setMeasuredTotalHeight((prev) => (prev === nextTotal ? prev : nextTotal));
  }, [parentChainVisible]);

  useLayoutEffect(() => {
    measureRowGeometries();
  }, [
    // Playback changes the links and labels, not the row order or geometry.
    measureRowGeometries,
    shot?.layers,
    visibleLayerIdSet,
    instanceScope,
    activeRename?.layerId,
    activePendingDelete?.layerId,
    activeParentPicker?.layerId,
  ]);

  useEffect(() => {
    if (!parentChainVisible || !rowsRef.current || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => measureRowGeometries());
    observer.observe(rowsRef.current);
    return () => observer.disconnect();
  }, [measureRowGeometries, parentChainVisible]);

  // Focus inline rename input when opened.
  useEffect(() => {
    if (!activeRename) return;
    const frame = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeRename?.layerId]);

  // Focus inline parent selector when opened from object menu so Escape/keyboard stays scoped.
  useEffect(() => {
    if (!activeParentPicker) return;
    const frame = window.requestAnimationFrame(() => {
      parentSelectRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeParentPicker?.layerId, activeParentPicker?.mode]);

  // Focus delete confirmation cancel button when opened from object menu so Escape/Delete stays scoped.
  useEffect(() => {
    if (!activePendingDelete) return;
    const frame = window.requestAnimationFrame(() => {
      deleteCancelBtnRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activePendingDelete?.layerId]);

  if (!snapshot || !shot || !viewModel) return null;
  if (instanceScope?.shotId === shot.id && instanceScope.projectInstanceId === projectInstanceId) {
    const owner = shot.layers.find((layer) => layer.id === instanceScope.layerId);
    const character = snapshot.project.characters.find(({ id }) => id === instanceScope.characterId);
    const view = owner ? resolveCharacterView(snapshot.project, owner) : null;
    if (owner && view && character?.mode === 'adaptive-parts') {
      const parts = view.nodes.flatMap((node) => node.role === 'part' ? [{ id: node.partId, name: node.name }] : []);
      const bones = resolveCharacterBoneTree(character);
      const boneRows = bones.ok ? bones.order.flatMap((id, index) => {
        const bone = bones.byId.get(id);
        return bone ? [{ id, name: characterBoneDisplayName(bone, index) }] : [];
      }) : [];
      const rows = (kind: 'part' | 'bone', title: string, entries: readonly { id: string; name: string }[]) => {
        if (!entries.length) return null;
        const ids = entries.map(({ id }) => id);
        const current = instanceItems?.kind === kind ? instanceItems : null;
        return (
          <div role="group" aria-label={title}>
            <div className="workbench-layer-empty">{title}</div>
            {entries.map(({ id, name }) => (
              <div key={id} className="workbench-layer-row"
                data-selected={current?.primaryId === id}
                data-multi-selected={Boolean(current?.ids.includes(id) && current.primaryId !== id)}>
                <button type="button" className="workbench-layer-name"
                  aria-pressed={Boolean(current?.ids.includes(id))}
                  data-testid={`character-instance-${kind}-row`}
                  data-part-id={kind === 'part' ? id : undefined}
                  data-bone-id={kind === 'bone' ? id : undefined}
                  onClick={(event) => selectionStore.selectCharacterInstanceItem(kind, id, {
                    toggle: event.ctrlKey || event.metaKey, extend: event.shiftKey, visibleIds: ids,
                  })}>
                  <DecorativeIcon icon={kind === 'part' ? Box : Bone} />
                  <span>{name}</span>
                </button>
              </div>
            ))}
          </div>
        );
      };
      return (
        <section className="workbench-layer-panel" aria-label={`${owner.name} · 实例结构`}
          data-testid="shot-layer-list-panel" data-character-instance-structure="true">
          <div className="workbench-layer-toolbar">
            <IconButton variant="secondary" aria-label="返回镜头图层" title="返回镜头图层"
              icon={<DecorativeIcon icon={ArrowLeft} />}
              onClick={() => selectionStore.exitCharacterInstanceEdit()} />
            <span>{owner.name} · 实例结构</span>
          </div>
          <div className="workbench-layer-scroll" data-testid="character-instance-structure">
            <div className="workbench-layer-rows">
            {rows('part', '部件', parts)}
            {rows('bone', '骨骼', boneRows)}
            </div>
          </div>
        </section>
      );
    }
  }


  const visibleLayerIds = viewModel.rows.map((row) => row.layer.id);
  const selectedContentIds = selectedLayerIds.filter((id) => id !== shot.backgroundLayerId);
  const hiddenSelectedCount = visibleLayerIdSet
    ? selectedContentIds.filter((id) => !visibleLayerIdSet.has(id)).length
    : 0;

  const primaryMovableIndex = selectedLayerId ? positions.get(selectedLayerId) ?? -1 : -1;
  const primaryMovableLayer =
    primaryMovableIndex >= 0 ? fullContentLayersDesc[primaryMovableIndex]! : null;

  const isContextLive = (expectedInstanceId: number | null, expectedShotId: string): boolean =>
    editorProjectStore.getProjectInstanceId() === expectedInstanceId &&
    shotStore.getCurrentShotId() === expectedShotId;

  const execute = (command: () => void, expectedInstanceId = projectInstanceId, expectedShotId = shot.id): boolean => {
    if (!isContextLive(expectedInstanceId, expectedShotId)) {
      setCommandError('工程或镜头已变更，操作已取消。');
      return false;
    }
    try {
      command();
      setCommandError('');
      return true;
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : '图层操作失败。');
      return false;
    }
  };

  const focusRowButton = (layerId: string): void => {
    window.requestAnimationFrame(() => {
      rowButtonRefs.current.get(layerId)?.focus();
    });
  };

  const startInlineRename = (layer: Layer): boolean => {
    if (layer.id === shot.backgroundLayerId || layer.locked) return false;
    setPendingDelete((cur) => (cur?.layerId === layer.id ? null : cur));
    setParentPicker((cur) => (cur?.layerId === layer.id ? null : cur));
    setRenameDraft({
      projectInstanceId,
      shotId: shot.id,
      layerId: layer.id,
      value: layer.name,
      error: '',
    });
    return true;
  };

  const commitInlineRename = (): void => {
    if (!activeRename) return;
    if (!isContextLive(activeRename.projectInstanceId, activeRename.shotId)) {
      setRenameDraft(null);
      return;
    }
    const liveShot = editorProjectStore
      .getSnapshot()
      ?.project.shots.find((candidate) => candidate.id === activeRename.shotId);
    const target = liveShot?.layers.find((candidate) => candidate.id === activeRename.layerId);
    if (!target || target.id === liveShot?.backgroundLayerId || target.locked) {
      setRenameDraft(null);
      return;
    }
    const trimmed = activeRename.value.trim();
    if (!trimmed) {
      setRenameDraft({ ...activeRename, error: '图层名称不能为空。' });
      renameInputRef.current?.focus();
      return;
    }
    if (trimmed === target.name) {
      setRenameDraft(null);
      focusRowButton(target.id);
      return;
    }
    try {
      layerStore.rename(target.id, trimmed);
      setRenameDraft(null);
      setCommandError('');
      focusRowButton(target.id);
    } catch (error) {
      setRenameDraft({
        ...activeRename,
        error: error instanceof Error ? error.message : '图层重命名失败。',
      });
      renameInputRef.current?.focus();
    }
  };

  const cancelInlineRename = (): void => {
    const targetId = activeRename?.layerId ?? null;
    setRenameDraft(null);
    if (targetId) focusRowButton(targetId);
  };

  const requestSafeDelete = (layerId: string): boolean => {
    if (!isContextLive(projectInstanceId, shot.id)) return false;
    const impact = analyzeLayerDeleteImpact(shot, layerId);
    if (!impact) return false;
    if (!impact.canDelete) {
      setCommandError(impact.blockedReason ?? '图层当前无法删除。');
      return false;
    }
    if (impact.requiresConfirmation) {
      // Preserve an active rename draft on a different layer (R04).
      setRenameDraft((cur) => (cur?.layerId === layerId ? null : cur));
      setParentPicker((cur) => (cur?.layerId === layerId ? null : cur));
      setPendingDelete({
        projectInstanceId,
        shotId: shot.id,
        layerId,
        impact,
      });
      return true;
    }
    const deleted = execute(() =>
      layerStore.deleteLayer(layerId, timelineUiStore.getSnapshot().currentTimeMs),
    );
    if (deleted && activeRename?.layerId === layerId) {
      setRenameDraft(null);
    }
    return false;
  };

  const confirmSafeDelete = (): void => {
    if (!activePendingDelete) return;
    const { projectInstanceId: expectedInstance, shotId: expectedShot, layerId, impact } =
      activePendingDelete;
    if (!isContextLive(expectedInstance, expectedShot)) {
      setPendingDelete(null);
      return;
    }
    const liveShot = editorProjectStore
      .getSnapshot()
      ?.project.shots.find((candidate) => candidate.id === expectedShot);
    if (!liveShot) {
      setPendingDelete(null);
      return;
    }
    const liveImpact = analyzeLayerDeleteImpact(liveShot, layerId);
    if (!liveImpact || !liveImpact.canDelete) {
      setPendingDelete(null);
      if (liveImpact?.blockedReason) setCommandError(liveImpact.blockedReason);
      return;
    }
    if (liveImpact.requiresConfirmation && !sameLayerDeleteImpact(impact, liveImpact)) {
      setPendingDelete({ ...activePendingDelete, impact: liveImpact });
      return;
    }
    const ok = execute(
      () => layerStore.deleteLayer(layerId, timelineUiStore.getSnapshot().currentTimeMs),
      expectedInstance,
      expectedShot,
    );
    if (ok) {
      setPendingDelete(null);
    }
  };

  const openParentPicker = (layer: Layer, mode: 'base' | 'dynamic'): boolean => {
    if (layer.id === shot.backgroundLayerId || layer.locked) return false;
    // Preserve an active rename draft on a different layer (R04).
    setRenameDraft((cur) => (cur?.layerId === layer.id ? null : cur));
    setPendingDelete((cur) => (cur?.layerId === layer.id ? null : cur));
    const snappedTimeMs = resolveTimelineFrameTime(
      timelineUiStore.getSnapshot().currentTimeMs,
      shot.durationMs,
    );
    const initialTargetId =
      mode === 'base'
        ? (layer.parentLayerId ?? '')
        : (resolveLayerParentBindingAtTime(layer, snappedTimeMs).parentLayerId ?? '');
    setParentPicker({
      projectInstanceId,
      shotId: shot.id,
      layerId: layer.id,
      mode,
      timeMs: snappedTimeMs,
      targetId: initialTargetId,
      error: '',
    });
    return true;
  };

  const commitParentPicker = (): void => {
    if (!activeParentPicker) return;
    const { projectInstanceId: expectedInstance, shotId: expectedShot, layerId, mode, timeMs, targetId } =
      activeParentPicker;
    if (!isContextLive(expectedInstance, expectedShot)) {
      setParentPicker(null);
      return;
    }
    const liveShot = editorProjectStore
      .getSnapshot()
      ?.project.shots.find((candidate) => candidate.id === expectedShot);
    const liveTarget = liveShot?.layers.find((candidate) => candidate.id === layerId);
    if (!liveShot || !liveTarget || liveShot.backgroundLayerId === liveTarget.id || liveTarget.locked) {
      setParentPicker(null);
      return;
    }
    const nextParentId = targetId || null;
    if (mode === 'base') {
      // Unchanged base parent is a strict no-op: preserves existing parentAttachment,
      // world pose, depth, and dynamic keys with zero History writes (R05).
      if (nextParentId === (liveTarget.parentLayerId ?? null)) {
        setParentPicker(null);
        setCommandError('');
        focusRowButton(layerId);
        return;
      }
    } else {
      // Unchanged effective parent at snapped timeMs is a strict no-op: avoids inserting
      // redundant parentKeys or stripping an inherited parentAttachment (R05).
      const activeParentId =
        resolveLayerParentBindingAtTime(liveTarget, timeMs).parentLayerId ?? null;
      if (activeParentId === nextParentId) {
        setParentPicker(null);
        setCommandError('');
        focusRowButton(layerId);
        return;
      }
    }
    try {
      if (mode === 'base') {
        layerStore.setParent(layerId, nextParentId, timeMs);
      } else {
        layerStore.setParentKey(layerId, timeMs, nextParentId);
      }
      setParentPicker(null);
      setCommandError('');
      focusRowButton(layerId);
    } catch (error) {
      setParentPicker({
        ...activeParentPicker,
        error: error instanceof Error ? error.message : '无法更新父级绑定。',
      });
    }
  };

  const handleRowClick = (
    event: ReactMouseEvent<HTMLButtonElement>,
    layerId: string,
    isBackground: boolean,
  ): void => {
    if (event.shiftKey) {
      selectionStore.selectLayerRange(
        layerId,
        visibleLayerIds,
        event.ctrlKey || event.metaKey,
      );
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      selectionStore.toggleLayerSelection(layerId);
      return;
    }
    if (isBackground) {
      selectionStore.selectBackground();
    } else {
      selectionStore.select(layerId);
    }
  };

  const clearDragState = (): void => {
    dragSessionRef.current = null;
    setDragPreview(null);
  };

  const collectMovableRowBounds = (): LayerListRowBounds[] => {
    const container = rowsRef.current;
    if (!container) return [];
    const bounds: LayerListRowBounds[] = [];
    const rowElements = container.querySelectorAll<HTMLElement>('[data-layer-movable="true"]');
    for (const el of rowElements) {
      const id = el.dataset.layerId;
      if (!id) continue;
      const rect = el.getBoundingClientRect();
      bounds.push({ id, top: rect.top, bottom: rect.bottom });
    }
    return bounds;
  };

  const maybeAutoScroll = (clientY: number): void => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const rect = scrollEl.getBoundingClientRect();
    const edgeBand = 24;
    if (clientY < rect.top + edgeBand) {
      scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop - 10);
    } else if (clientY > rect.bottom - edgeBand) {
      scrollEl.scrollTop = scrollEl.scrollTop + 10;
    }
  };

  const handleListDragOver = (event: DragEvent<HTMLDivElement>): void => {
    const session = dragSessionRef.current;
    if (!session) return;
    if (!event.dataTransfer.types.includes(LAYER_ORDER_DRAG_TYPE)) return;
    maybeAutoScroll(event.clientY);
    const hit = resolveLayerListDropTarget(event.clientY, collectMovableRowBounds());
    if (!hit) {
      if (dragPreview?.targetId !== null) {
        setDragPreview({ sourceId: session.sourceId, targetId: null, edge: null });
      }
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (
      dragPreview?.sourceId !== session.sourceId ||
      dragPreview?.targetId !== hit.targetId ||
      dragPreview?.edge !== hit.edge
    ) {
      setDragPreview({
        sourceId: session.sourceId,
        targetId: hit.targetId,
        edge: hit.edge,
      });
    }
  };

  const handleListDrop = (event: DragEvent<HTMLDivElement>): void => {
    const session = dragSessionRef.current;
    if (!session) return;
    const payload = event.dataTransfer.getData(LAYER_ORDER_DRAG_TYPE);
    const hit = resolveLayerListDropTarget(event.clientY, collectMovableRowBounds());
    clearDragState();
    if (!hit) return;
    const plan = validateLayerReorderCommit(
      {
        getSnapshot: editorProjectStore.getSnapshot,
        getProjectInstanceId: editorProjectStore.getProjectInstanceId,
        getCurrentShotId: shotStore.getCurrentShotId,
      },
      session,
      hit.targetId,
      hit.edge,
      payload,
    );
    if (!plan) return;
    event.preventDefault();
    execute(
      () => layerStore.reorder(plan.sourceId, { toLayerId: plan.toLayerId }),
      session.projectInstanceId,
      session.shotId,
    );
  };

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.defaultPrevented || isImeComposingEvent(event)) return;
    if (isMenuOrModalKeyboardTarget(event.target) || hasVisibleModal()) return;

    if (event.key === 'Escape') {
      if (activePendingDelete) {
        event.preventDefault();
        const targetId = activePendingDelete.layerId;
        setPendingDelete(null);
        focusRowButton(targetId);
        return;
      }
      if (activeParentPicker) {
        event.preventDefault();
        const targetId = activeParentPicker.layerId;
        setParentPicker(null);
        focusRowButton(targetId);
        return;
      }
      if (activeRename) {
        event.preventDefault();
        cancelInlineRename();
        return;
      }
      if (dragSessionRef.current) {
        event.preventDefault();
        clearDragState();
        return;
      }
      if (searchOpen && !isEditableKeyboardTarget(event.target)) {
        event.preventDefault();
        setSearchQuery('');
        setSearchOpen(false);
        return;
      }
      return;
    }

    if (isEditableKeyboardTarget(event.target)) return;

    const mod = event.ctrlKey || event.metaKey;
    const lowerKey = event.key.toLowerCase();

    if (mod && lowerKey === 'a') {
      event.preventDefault();
      selectionStore.selectAllVisibleLayers(visibleLayerIds);
      return;
    }

    if (event.key === 'F2') {
      const target = shot.layers.find((candidate) => candidate.id === selectedLayerId);
      if (target && target.id !== shot.backgroundLayerId && !target.locked) {
        event.preventDefault();
        startInlineRename(target);
      }
      return;
    }

    if (mod && lowerKey === 'c') {
      const target = shot.layers.find((candidate) => candidate.id === selectedLayerId);
      if (target && target.id !== shot.backgroundLayerId && !target.locked) {
        event.preventDefault();
        execute(() => {
          layerStore.copyLayer(target.id, timelineUiStore.getSnapshot().currentTimeMs);
          bumpClipboardTick((tick) => tick + 1);
        });
      }
      return;
    }

    if (mod && lowerKey === 'v') {
      if (layerStore.hasLayerClipboard()) {
        event.preventDefault();
        execute(() => {
          layerStore.pasteLayer();
        });
      }
      return;
    }

    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (visibleLayerIds.length === 0) return;
      event.preventDefault();
      const currentIdx = selectedLayerId ? visibleLayerIds.indexOf(selectedLayerId) : -1;
      const nextIdx =
        event.key === 'ArrowUp'
          ? currentIdx <= 0
            ? 0
            : currentIdx - 1
          : currentIdx < 0
            ? 0
            : Math.min(visibleLayerIds.length - 1, currentIdx + 1);
      const nextId = visibleLayerIds[nextIdx];
      if (!nextId) return;
      if (event.shiftKey) {
        selectionStore.selectLayerRange(nextId, visibleLayerIds, false);
      } else if (nextId === shot.backgroundLayerId) {
        selectionStore.selectBackground();
      } else {
        selectionStore.select(nextId);
      }
      focusRowButton(nextId);
      return;
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (!selectedLayerId) return;
      event.preventDefault();
      event.stopPropagation();
      requestSafeDelete(selectedLayerId);
    }
  };

  const rowCenterY = (layerId: string, fallbackIndex: number): number => {
    const geo = rowGeometries.get(layerId);
    if (geo) return geo.top + geo.height / 2;
    return fallbackIndex * viewModel.rowHeight + viewModel.rowHeight / 2;
  };

  const rowTopY = (layerId: string, fallbackIndex: number): number => {
    const geo = rowGeometries.get(layerId);
    return geo ? geo.top : fallbackIndex * viewModel.rowHeight;
  };

  const rowHeightPx = (layerId: string): number => {
    const geo = rowGeometries.get(layerId);
    return geo ? geo.height : viewModel.rowHeight;
  };

  const svgTotalHeight = Math.max(viewModel.totalHeight, measuredTotalHeight ?? 0);

  return (
    <section
      ref={panelRef}
      aria-label="图层列表"
      className="workbench-layer-panel"
      data-layer-list-keyboard-scope="true"
      data-testid="shot-layer-list-panel"
      onKeyDown={handlePanelKeyDown}
      tabIndex={-1}
    >
      <div className="workbench-layer-toolbar">
        <IconButton
          variant="secondary"
          aria-label="新建控制层"
          data-testid="layer-create-control-button"
          icon={<DecorativeIcon icon={Plus} />}
          onClick={() => execute(() => layerStore.createControl())}
          title="新建控制层"
        />
        <IconButton
          variant="secondary"
          aria-label="上移一层"
          disabled={
            !primaryMovableLayer ||
            primaryMovableLayer.locked ||
            primaryMovableIndex <= 0
          }
          icon={<DecorativeIcon icon={ArrowUp} />}
          onClick={() =>
            primaryMovableLayer &&
            execute(() => layerStore.reorder(primaryMovableLayer.id, 'forward'))
          }
          title="上移一层"
        />
        <IconButton
          variant="secondary"
          aria-label="下移一层"
          disabled={
            !primaryMovableLayer ||
            primaryMovableLayer.locked ||
            primaryMovableIndex >= fullContentLayersDesc.length - 1
          }
          icon={<DecorativeIcon icon={ArrowDown} />}
          onClick={() =>
            primaryMovableLayer &&
            execute(() => layerStore.reorder(primaryMovableLayer.id, 'backward'))
          }
          title="下移一层"
        />
        <IconButton
          variant="secondary"
          aria-label="搜索图层"
          aria-pressed={searchOpen}
          data-testid="layer-search-toggle"
          icon={<DecorativeIcon icon={Search} />}
          onClick={() => {
            setSearchOpen((open) => {
              const next = !open;
              if (!next) {
                setSearchQuery('');
              } else {
                window.requestAnimationFrame(() => searchInputRef.current?.focus());
              }
              return next;
            });
          }}
          title="搜索图层"
        />
        <IconButton
          variant="secondary"
          aria-label="切换父链视图"
          aria-pressed={parentChainVisible}
          className="workbench-layer-toolbar-end"
          data-testid="parent-chain-toggle"
          icon={<DecorativeIcon icon={GitBranch} />}
          onClick={() => layerListUiStore.toggleParentChain()}
          title="父链与景深"
        />
      </div>

      {searchOpen ? (
        <div className="workbench-layer-search" data-testid="layer-search-bar">
          <Search aria-hidden="true" className="workbench-layer-search-icon" size={13} />
          <input
            ref={searchInputRef}
            aria-label="按名称或类型筛选图层"
            className="workbench-layer-search-input"
            data-testid="layer-search-input"
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (isImeComposingEvent(event)) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (searchQuery) {
                  setSearchQuery('');
                } else {
                  setSearchOpen(false);
                }
              }
            }}
            placeholder="筛选名称或类型…"
            type="text"
            value={searchQuery}
          />
          {searchQuery ? (
            <button
              aria-label="清除图层筛选"
              className="workbench-layer-search-clear"
              data-testid="layer-search-clear"
              onClick={() => {
                setSearchQuery('');
                searchInputRef.current?.focus();
              }}
              type="button"
            >
              <X aria-hidden="true" size={12} />
            </button>
          ) : null}
        </div>
      ) : null}

      {hiddenSelectedCount > 0 && selectedContentIds.length === 1 ? (
        <div className="workbench-layer-filter-notice" data-testid="layer-hidden-selection-notice">
          已选 1 项（已筛选隐藏）
        </div>
      ) : null}

      {commandError ? (
        <output className="workbench-layer-error" role="alert">
          {commandError}
        </output>
      ) : null}

      {selectedContentIds.length >= 2 ? (
        <LayerBatchToolbar
          key={contextKey ?? 'none'}
          hiddenSelectedCount={hiddenSelectedCount}
          projectInstanceId={projectInstanceId}
          selectedContentIds={selectedContentIds}
          shot={shot}
          snapshot={snapshot}
        />
      ) : null}

      {shot.layers.length === 0 ? (
        <div className="workbench-layer-empty" data-testid="layer-list-empty-state">
          暂无图层，拖入素材或点击 + 新建控制层
        </div>
      ) : viewModel.rows.length === 0 ? (
        <div className="workbench-layer-empty" data-testid="layer-list-no-results">
          无匹配图层
        </div>
      ) : (
        <div
          ref={scrollRef}
          className="workbench-layer-scroll"
          data-testid="shot-layer-list-scroll"
          onClick={(event) => {
            if (event.target === scrollRef.current || event.target === rowsRef.current) {
              selectionStore.clear();
            }
          }}
        >
          {parentChainVisible ? (
            <div
              aria-label="当前时刻父链列"
              className="workbench-layer-parent-chain-column"
              data-testid="parent-chain-column"
              style={{
                width: `${viewModel.columnWidth}px`,
                height: `${svgTotalHeight}px`,
              }}
            >
              <svg
                aria-hidden="true"
                height={svgTotalHeight}
                style={{ display: 'block', overflow: 'visible' }}
                width={viewModel.columnWidth}
              >
                {viewModel.edges.map((edge) => {
                  const xChild = parentChainColumnX(edge.childColumn);
                  const yChild = rowCenterY(edge.childId, edge.childRowIndex);
                  const xParent = parentChainColumnX(edge.parentColumn);
                  const yParent = rowCenterY(edge.parentId, edge.parentRowIndex);
                  const stroke = edge.highlighted
                    ? 'var(--ui-color-selected-border, #54cdf3)'
                    : 'var(--ui-color-text-muted, #8a94a2)';
                  return (
                    <path
                      key={edge.id}
                      d={`M ${xParent} ${yParent} L ${xParent} ${yChild} L ${xChild} ${yChild}`}
                      data-dynamic={edge.isDynamic ? 'true' : 'false'}
                      data-highlighted={edge.highlighted ? 'true' : 'false'}
                      fill="none"
                      stroke={stroke}
                      strokeDasharray={edge.isDynamic ? '3 2' : undefined}
                      strokeWidth={edge.highlighted ? 1.8 : 1.1}
                    />
                  );
                })}
                {viewModel.rows.map((row) => {
                  const cx = parentChainColumnX(row.columnIndex);
                  const cy = rowCenterY(row.layer.id, row.rowIndex);
                  const fill = row.parentMissing
                    ? 'var(--ui-color-action-warning, #a36d19)'
                    : row.inSelectedChain
                      ? 'var(--ui-color-selected-border, #54cdf3)'
                      : 'var(--ui-color-text-secondary, #a0a8b6)';
                  return (
                    <circle
                      key={row.layer.id}
                      cx={cx}
                      cy={cy}
                      fill={row.isHidden ? 'none' : fill}
                      r={row.isSelected ? 3.5 : 2.5}
                      stroke={fill}
                      strokeDasharray={row.parentHiddenByFilter ? '2 1' : undefined}
                      strokeWidth={1.2}
                    />
                  );
                })}
              </svg>
              {viewModel.rows.map((row) => (
                <button
                  key={row.layer.id}
                  aria-label={`${row.layer.name}：${row.tooltip}`}
                  data-testid={`parent-chain-node-${row.layer.id}`}
                  onClick={() => {
                    if (row.isBackground) {
                      selectionStore.selectBackground();
                    } else {
                      selectionStore.select(row.layer.id);
                      onFocusParentBinding?.(row.layer.id);
                    }
                  }}
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: `${rowTopY(row.layer.id, row.rowIndex)}px`,
                    width: `${viewModel.columnWidth}px`,
                    height: `${rowHeightPx(row.layer.id)}px`,
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                  }}
                  title={row.tooltip}
                  type="button"
                />
              ))}
            </div>
          ) : null}

          <div
            ref={rowsRef}
            className="workbench-layer-rows"
            onDragLeave={(event) => {
              if (!rowsRef.current?.contains(event.relatedTarget as Node | null)) {
                if (dragSessionRef.current) {
                  setDragPreview({
                    sourceId: dragSessionRef.current.sourceId,
                    targetId: null,
                    edge: null,
                  });
                }
              }
            }}
            onDragOver={handleListDragOver}
            onDrop={handleListDrop}
          >
            {viewModel.rows.map((row) => {
              const { layer } = row;
              const editable = !row.isBackground && !row.isLocked;
              const fullIndex = positions.get(layer.id) ?? -1;
              const type = resolveLayerVisualKind(snapshot.project, layer, row.isBackground);
              const { icon, label } = LAYER_TYPES[type];
              const depthSource = parentChainVisible
                ? resolveLayerDepthSource(shot, layer, currentTimeMs, layersById)
                : null;
              let depthLabel: number | string = layer.depth ?? 0;
              if (depthSource?.kind === 'dynamic-preserve') depthLabel = '保持';
              else if (depthSource?.parentLayerName) depthLabel = '继承';
              else if (layer.depthKeys?.length && parentChainVisible) {
                const depth = evaluateAnimationTrackAtTime(
                  { keys: layer.depthKeys },
                  currentTimeMs,
                );
                depthLabel = Number(depth.toFixed(2));
              }

              const commands = buildLayerObjectCommands({
                layer,
                isBackground: row.isBackground,
                isControl: row.isControl,
                isLocked: row.isLocked,
                isHidden: row.isHidden,
                canMoveForward: fullIndex > 0,
                canMoveBackward:
                  fullIndex >= 0 && fullIndex < fullContentLayersDesc.length - 1,
                hasClipboard: layerStore.hasLayerClipboard(),
                onRename: () => startInlineRename(layer),
                onCopy: () =>
                  execute(() => {
                    layerStore.copyLayer(
                      layer.id,
                      timelineUiStore.getSnapshot().currentTimeMs,
                    );
                    bumpClipboardTick((tick) => tick + 1);
                  }),
                onPaste: () => execute(() => layerStore.pasteLayer()),
                onToggleVisible: () =>
                  execute(() => layerStore.setVisible(layer.id, row.isHidden)),
                onToggleLocked: () =>
                  execute(() => layerStore.setLocked(layer.id, !row.isLocked)),
                onMoveForward: () =>
                  execute(() => layerStore.reorder(layer.id, 'forward')),
                onMoveBackward: () =>
                  execute(() => layerStore.reorder(layer.id, 'backward')),
                onBringToFront: () =>
                  execute(() => layerStore.reorder(layer.id, 'front')),
                onSendToBack: () =>
                  execute(() => layerStore.reorder(layer.id, 'back')),
                onOpenBaseParentPicker: () => openParentPicker(layer, 'base'),
                onDetachBaseParent: () =>
                  execute(() =>
                    layerStore.setParent(
                      layer.id,
                      null,
                      timelineUiStore.getSnapshot().currentTimeMs,
                    ),
                  ),
                onOpenDynamicParentPicker: () => openParentPicker(layer, 'dynamic'),
                isInMultiSelection:
                  selectedContentIds.length > 1 && selectedContentIds.includes(layer.id),
                isActiveLayer: selectedLayerId === layer.id,
                onSetActiveLayer: () => {
                  selectionStore.setActiveLayer(layer.id);
                },
                onSelectSameSource: () => {
                  selectionStore.selectSemantic('same-source', {
                    seedLayerIds: [layer.id],
                  });
                },
                onSelectSameKind: () => {
                  selectionStore.selectSemantic('same-kind', {
                    seedLayerIds: [layer.id],
                  });
                },
                onSelectChildren: () => {
                  selectionStore.selectSemantic('children', {
                    seedLayerIds: [layer.id],
                    parentMode: 'effective-at-time',
                    timeMs: timelineUiStore.getSnapshot().currentTimeMs,
                  });
                },
                onInvertSelection: () => {
                  selectionStore.selectSemantic('invert', {
                    seedLayerIds:
                      selectedContentIds.length > 0 ? selectedContentIds : [layer.id],
                  });
                },
                onFocusParentProperties: onFocusParentBinding
                  ? () => {
                      selectionStore.select(layer.id);
                      onFocusParentBinding(layer.id);
                    }
                  : undefined,
                onDelete: () => requestSafeDelete(layer.id),
              });

              const isDraggingSource = dragPreview?.sourceId === layer.id;
              const dropEdge =
                dragPreview?.targetId === layer.id ? dragPreview.edge : null;
              const isRenaming = activeRename?.layerId === layer.id;
              const isConfirmingDelete = activePendingDelete?.layerId === layer.id;
              const isPickingParent = activeParentPicker?.layerId === layer.id;

              return (
                <div
                  key={layer.id}
                  className="workbench-layer-item"
                  data-layer-item-id={layer.id}
                >
                  <LayerObjectContextMenu
                    commands={commands}
                    layerName={layer.name}
                    onOpenChange={(open) =>
                      setOpenMenuLayerId((cur) => (open ? layer.id : cur === layer.id ? null : cur))
                    }
                    onReturnFocus={() => focusRowButton(layer.id)}
                  >
                    <div
                      className="workbench-layer-row"
                      data-dragging={isDraggingSource ? 'true' : undefined}
                      data-drop-edge={dropEdge ?? undefined}
                      data-hidden={row.isHidden}
                      data-layer-id={layer.id}
                      data-layer-kind={type}
                      data-layer-movable={row.isBackground ? undefined : 'true'}
                      data-locked={row.isLocked}
                      data-menu-open={openMenuLayerId === layer.id ? 'true' : undefined}
                      data-multi-selected={row.isMultiSelected}
                      data-selected={row.isSelected}
                      data-selected-chain={row.inSelectedChain}
                      data-testid={`layer-list-row-${layer.id}`}
                      draggable={editable && !isRenaming}
                      onDragEnd={clearDragState}
                      onDragStart={(event) => {
                        if (!editable || isRenaming || isLayerDragDisallowedTarget(event.target)) {
                          event.preventDefault();
                          return;
                        }
                        if (projectInstanceId === null) {
                          event.preventDefault();
                          return;
                        }
                        const payload = encodeLayerDragPayload(
                          projectInstanceId,
                          shot.id,
                          layer.id,
                        );
                        event.dataTransfer.setData(LAYER_ORDER_DRAG_TYPE, payload);
                        event.dataTransfer.effectAllowed = 'move';
                        dragSessionRef.current = {
                          sourceId: layer.id,
                          projectInstanceId,
                          shotId: shot.id,
                          initialContentOrder: fullContentLayersDesc.map(
                            (candidate) => candidate.id,
                          ),
                        };
                        setDragPreview({
                          sourceId: layer.id,
                          targetId: null,
                          edge: null,
                        });
                      }}
                      title={row.tooltip}
                    >
                      <button
                        ref={(el) => {
                          if (el) rowButtonRefs.current.set(layer.id, el);
                          else rowButtonRefs.current.delete(layer.id);
                        }}
                        aria-label={`${layer.name}（${label}）`}
                        aria-pressed={row.isMultiSelected}
                        className="workbench-layer-name"
                        onClick={(event) =>
                          handleRowClick(event, layer.id, row.isBackground)
                        }
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          if (editable) startInlineRename(layer);
                        }}
                        title={`${layer.name} · ${label}`}
                        type="button"
                      >
                        <DecorativeIcon icon={icon} size={14} />
                        <span>{layer.name}</span>
                      </button>

                      <span className="workbench-layer-badges">
                        {parentChainVisible ? (
                          <span
                            className="workbench-layer-depth"
                            title={row.activeParentName || '无父级'}
                          >
                            {depthLabel}
                          </span>
                        ) : null}
                        {layer.maskTargets !== undefined ? (
                          <Scan
                            aria-label="遮罩图层"
                            className="workbench-layer-badge-icon"
                            size={12}
                          />
                        ) : null}
                        {row.isDynamicBinding ? (
                          <Clock
                            aria-label="动态交接"
                            className="workbench-layer-badge-icon"
                            size={12}
                          />
                        ) : null}
                        {row.parentHiddenByFilter ? (
                          <Link2
                            aria-label={`父级已筛选隐藏：${row.activeParentName ?? ''}`}
                            className="workbench-layer-badge-icon workbench-layer-badge-filtered-parent"
                            size={12}
                          />
                        ) : null}
                        {row.parentMissing ? (
                          <AlertTriangle
                            aria-label="父级缺失"
                            className="workbench-layer-badge-icon workbench-layer-badge-warning"
                            size={12}
                          />
                        ) : null}
                      </span>

                      <span
                        className="workbench-layer-actions"
                        data-layer-no-drag="true"
                      >
                        <IconButton
                          variant="secondary"
                          aria-label={row.isHidden ? '显示图层' : '隐藏图层'}
                          data-layer-no-drag="true"
                          disabled={row.isLocked || row.isBackground || row.isControl}
                          icon={<DecorativeIcon icon={row.isHidden ? EyeOff : Eye} />}
                          onClick={(event) => {
                            event.stopPropagation();
                            execute(() => layerStore.setVisible(layer.id, row.isHidden));
                          }}
                          title={row.isHidden ? '显示图层' : '隐藏图层'}
                        />
                        <IconButton
                          variant="secondary"
                          aria-label={row.isLocked ? '解锁图层' : '锁定图层'}
                          data-layer-no-drag="true"
                          disabled={row.isBackground}
                          icon={<DecorativeIcon icon={row.isLocked ? Lock : Unlock} />}
                          onClick={(event) => {
                            event.stopPropagation();
                            execute(() => layerStore.setLocked(layer.id, !row.isLocked));
                          }}
                          title={row.isLocked ? '解锁图层' : '锁定图层'}
                        />
                        <span className="workbench-layer-more-slot">
                          <LayerObjectMenuTrigger
                            commands={commands}
                            layerName={layer.name}
                            onOpenChange={(open) =>
                              setOpenMenuLayerId((cur) => (open ? layer.id : cur === layer.id ? null : cur))
                            }
                          />
                        </span>
                      </span>
                    </div>
                  </LayerObjectContextMenu>

                  {isRenaming ? (
                    <form
                      className="workbench-layer-inline-strip"
                      data-layer-inline-editor="true"
                      data-testid="layer-inline-rename-form"
                      noValidate
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onKeyDown={(event) => {
                        if (isImeComposingEvent(event)) {
                          if (event.key === 'Enter') event.preventDefault();
                          return;
                        }
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          cancelInlineRename();
                        }
                      }}
                      onSubmit={(event) => {
                        event.preventDefault();
                        commitInlineRename();
                      }}
                    >
                      <input
                        ref={renameInputRef}
                        aria-invalid={activeRename.error ? 'true' : 'false'}
                        aria-label="图层名称"
                        className="workbench-layer-inline-input"
                        data-testid="layer-inline-rename-input"
                        maxLength={200}
                        onChange={(event) =>
                          setRenameDraft({
                            ...activeRename,
                            value: event.currentTarget.value,
                            error: '',
                          })
                        }
                        type="text"
                        value={activeRename.value}
                      />
                      <button
                        aria-label="确认重命名"
                        className="workbench-layer-inline-btn"
                        data-testid="layer-inline-rename-apply"
                        type="submit"
                      >
                        <Check aria-hidden="true" size={14} />
                      </button>
                      <button
                        aria-label="取消重命名"
                        className="workbench-layer-inline-btn"
                        data-testid="layer-inline-rename-cancel"
                        onClick={cancelInlineRename}
                        type="button"
                      >
                        <X aria-hidden="true" size={14} />
                      </button>
                      {activeRename.error ? (
                        <small
                          className="workbench-layer-inline-error"
                          data-testid="layer-inline-rename-error"
                          role="alert"
                        >
                          {activeRename.error}
                        </small>
                      ) : null}
                    </form>
                  ) : null}

                  {isPickingParent ? (
                    <div
                      className="workbench-layer-inline-strip workbench-layer-parent-picker"
                      data-layer-inline-editor="true"
                      data-testid="layer-inline-parent-picker"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <span className="workbench-layer-picker-label">
                        {activeParentPicker.mode === 'base'
                          ? '基础父级'
                          : `在 ${formatTimeSeconds(activeParentPicker.timeMs)} 切换父级`}
                      </span>
                      <select
                        ref={parentSelectRef}
                        aria-label={
                          activeParentPicker.mode === 'base'
                            ? '选择基础父级图层'
                            : '选择当前帧父级图层'
                        }
                        className="workbench-layer-inline-select"
                        data-testid="layer-inline-parent-select"
                        onChange={(event) =>
                          setParentPicker({
                            ...activeParentPicker,
                            targetId: event.currentTarget.value,
                            error: '',
                          })
                        }
                        value={activeParentPicker.targetId}
                      >
                        <option value="">
                          {activeParentPicker.mode === 'base'
                            ? '无父级（解除绑定）'
                            : '解除绑定（独立）'}
                        </option>
                        {parentPickerTargets.map((target) => (
                          <option key={target.id} value={target.id}>
                            {target.name}
                          </option>
                        ))}
                      </select>
                      <button
                        aria-label="应用父级设置"
                        className="workbench-layer-inline-btn"
                        data-testid="layer-inline-parent-apply"
                        onClick={commitParentPicker}
                        type="button"
                      >
                        <Check aria-hidden="true" size={14} />
                      </button>
                      <button
                        aria-label="取消父级设置"
                        className="workbench-layer-inline-btn"
                        data-testid="layer-inline-parent-cancel"
                        onClick={() => {
                          setParentPicker(null);
                          focusRowButton(layer.id);
                        }}
                        type="button"
                      >
                        <X aria-hidden="true" size={14} />
                      </button>
                      {activeParentPicker.error ? (
                        <small className="workbench-layer-inline-error" role="alert">
                          {activeParentPicker.error}
                        </small>
                      ) : null}
                    </div>
                  ) : null}

                  {isConfirmingDelete ? (
                    <div
                      className="workbench-layer-delete-confirm"
                      data-layer-inline-editor="true"
                      data-testid={`layer-delete-confirm-${layer.id}`}
                      onClick={(event) => event.stopPropagation()}
                      role="alert"
                    >
                      <p>{activePendingDelete.impact.summary}</p>
                      <div className="workbench-layer-delete-confirm-actions">
                        <button
                          data-testid="layer-delete-confirm-apply"
                          data-ui-button
                          data-ui-variant="danger"
                          onClick={confirmSafeDelete}
                          type="button"
                        >
                          确认删除
                        </button>
                        <button
                          ref={deleteCancelBtnRef}
                          data-testid="layer-delete-confirm-cancel"
                          data-ui-button
                          data-ui-variant="secondary"
                          onClick={() => {
                            setPendingDelete(null);
                            focusRowButton(layer.id);
                          }}
                          type="button"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
