import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Copy, Diamond, Folder, Image, Layers, Link2, LockKeyhole, Plus, X } from 'lucide-react';
import {
  assessFlaGraphicSubtreeCandidate,
  buildAdaptivePartsFromFlaGraphicSubtrees,
  canCopyGraphicStructure,
  describeNativeGraphicNodeSource,
  doFlaGraphicSubtreeSelectionsOverlap,
  flaGraphicNodePathsEqual,
  isFlaGraphicDefinition,
  isFlaGraphicEditableSubtreeShapeNode,
  isFlaGraphicNodeTransformable,
  isNativeFlaGraphicDefinition,
  type FlaEditableShapeRegion,
  type FlaGraphicStructureFrame,
  type FlaGraphicStructureNode,
  type FlaGraphicSubtreeCandidateAssessment,
  type NativeGraphicNodeSource,
} from '../../../domain';
import { characterAssemblySessionStore } from '../../stores/characterAssemblySessionStore';
import { characterStore } from '../../stores/characterStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import { getCachedFlaSvgAssetText } from '../canvas/canvasImageResources';
import {
  getFlaGraphicNodeAtPath,
  isFlaGraphicNodeEnterable,
  revalidateFlaGraphicNodePathWithParentFallback,
  resolveEffectiveFlaShapeFrameOverrides,
  resolveFlaGraphicEditTarget,
  resolveFlaGraphicExitScopeTransition,
  resolveFlaGraphicNodeShapeInfo,
} from '../canvas/flaGraphicEditScope';
import { NativeGraphicContentPicker } from './NativeGraphicContentPicker';
import { projectStructureTree, structureAncestorKeys, type StructureTreeRow } from './flaGraphicStructureTreeModel';
import { useStructuredGraphicSelection } from './useStructuredGraphicSelection';
import './structuredGraphicInspector.css';

interface StagedSubtreeSelection {
  readonly key: string;
  readonly nodePath: readonly string[];
  readonly label: string;
  readonly regionRef?: string;
  readonly regionVector?: FlaEditableShapeRegion;
}

/**
 * Issue #1510 U5 — the authored frame's layers have no persisted identity, so an
 * add draft captures the target layer's name and root node ids and re-resolves
 * that identity against the live frame on confirm. Deleting/reordering sibling
 * layers may only retarget the captured layer itself; an ambiguous or missing
 * identity invalidates the draft instead of writing a neighbouring layer.
 */
interface NativeTargetLayerIdentity {
  readonly index: number;
  readonly name: string;
  readonly nodeIds: readonly string[];
  readonly projectRevision: number;
}

function captureNativeTargetLayer(
  layer: FlaGraphicStructureFrame['layers'][number],
  index: number,
  projectRevision: number,
): NativeTargetLayerIdentity {
  return { index, name: layer.name, nodeIds: layer.nodes.map((node) => node.id), projectRevision };
}

function nativeTargetLayerMatches(
  layer: FlaGraphicStructureFrame['layers'][number],
  identity: NativeTargetLayerIdentity,
): boolean {
  if (layer.name !== identity.name) return false;
  const currentIds = layer.nodes.map((node) => node.id);
  if (currentIds.length !== identity.nodeIds.length) return false;
  const sortedCurrent = [...currentIds].sort();
  const sortedCaptured = [...identity.nodeIds].sort();
  return sortedCaptured.every((id, idIndex) => id === sortedCurrent[idIndex]);
}

function resolveNativeTargetLayerIndex(
  frame: FlaGraphicStructureFrame,
  identity: NativeTargetLayerIdentity,
  projectRevision: number,
): number | null {
  // Empty layers have no node identity. After a Project edit, an identically
  // named empty layer may be a different layer (including delete/recreate).
  // Invalidate only this add draft; nonempty targets still re-resolve by IDs.
  if (identity.nodeIds.length === 0 && identity.projectRevision !== projectRevision) return null;
  const captured = frame.layers[identity.index];
  if (captured && nativeTargetLayerMatches(captured, identity)) return identity.index;
  const matches = frame.layers.flatMap((layer, index) =>
    nativeTargetLayerMatches(layer, identity) ? [index] : [],
  );
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Issue #1488 — one confirmed content-add/replace gesture. The target identity
 * and authored frame are captured when the picker opens; confirm re-resolves
 * them against the live Project so a stale or switched target never writes.
 */
interface NativePickerState {
  readonly mode: 'add' | 'replace';
  readonly sessionKey: string;
  readonly shotId: string;
  readonly layerId: string;
  readonly animationId: string;
  readonly authoredFrameOrdinal: number;
  readonly exposureFrameOrdinal: number;
  readonly targetLayer: NativeTargetLayerIdentity;
  readonly nodePath?: readonly string[];
}

function layerIndexOfNodePath(
  frame: FlaGraphicStructureFrame,
  path: readonly string[],
): number | null {
  if (path.length === 0) return null;
  const contains = (
    nodes: readonly FlaGraphicStructureNode[],
    rest: readonly string[],
  ): boolean => {
    if (rest.length === 0) return false;
    const [head, ...next] = rest;
    for (const node of nodes) {
      if (node.id !== head) continue;
      if (next.length === 0) return true;
      return node.type === 'group' ? contains(node.children, next) : false;
    }
    return false;
  };
  for (const [index, layer] of frame.layers.entries()) {
    if (contains(layer.nodes, path)) return index;
  }
  return null;
}

export function FlaGraphicStructureTree({
  defaultOpen = true,
  forceOpen = false,
  onOpenChange,
}: {
  defaultOpen?: boolean;
  forceOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
} = {}): React.JSX.Element | null {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const { snapshot, target, scope, path, regionRef } = useStructuredGraphicSelection();
  const frameShapeOverrides = useMemo(
    () =>
      target
        ? resolveEffectiveFlaShapeFrameOverrides(
            target.animation,
            target.layer,
            target.frameOrdinal,
            scope?.editMode ?? 'instance',
          )
        : undefined,
    [scope?.editMode, target],
  );
  const occurrence = target?.partOccurrence;
  const rows = useMemo(
    () =>
      target?.animation.structure
        ? (() => {
          const allRows = projectStructureTree(target.frame, target.animation.structure, frameShapeOverrides);
          if (!occurrence?.rootPath.length) return allRows;
          const find = (rows: readonly StructureTreeRow[]): StructureTreeRow | undefined => {
            for (const row of rows) {
              if (flaGraphicNodePathsEqual(row.path, occurrence!.rootPath)) return row;
              const found = find(row.children);
              if (found) return found;
            }
          };
          const root = find(allRows);
          return root ? [root] : [];
        })()
        : [],
    [frameShapeOverrides, occurrence, target?.animation, target?.frame],
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [stagedSubtrees, setStagedSubtrees] = useState<readonly StagedSubtreeSelection[]>([]);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [nativeNotice, setNativeNotice] = useState<string | null>(null);
  // The independent-copy confirmation describes a Definition switch that the
  // target/session reset below would otherwise clear immediately.
  const [instanceCopyNotice, setInstanceCopyNotice] = useState<string | null>(null);
  const [copyRequest, setCopyRequest] = useState<{ targetKey: string; revision: number; instance: number | null } | null>(null);
  const copyTrigger = useRef<HTMLButtonElement>(null);
  const [nativePicker, setNativePicker] = useState<NativePickerState | null>(null);
  const [nativePickerError, setNativePickerError] = useState<string | null>(null);
  const [targetLayerIndex, setTargetLayerIndex] = useState<number | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const selectedKey = path ? JSON.stringify(path) : null;
  const revealPath = path ?? scope?.path;
  const revealKey = revealPath ? JSON.stringify(revealPath) : null;
  useEffect(() => {
    setExpanded(new Set(rows.map(row => row.key)));
  }, [target?.sessionKey]);
  useEffect(() => {
    setStagedSubtrees([]);
    setExtractError(null);
    setNativeNotice(null);
    setNativePicker(null);
    setNativePickerError(null);
    setTargetLayerIndex(null);
    setCopyRequest(null);
  }, [target?.sessionKey, target?.frameOrdinal]);
  useEffect(() => {
    // A different instance/layer no longer owns the last copy notice.
    setInstanceCopyNotice(null);
  }, [target?.layerId]);
  useEffect(() => {
    if (!revealPath?.length) return;
    setExpanded(current => new Set([...current, ...rows.map(row => row.key), ...structureAncestorKeys(revealPath), ...(scope && !path ? [JSON.stringify(scope.path)] : [])]));
  }, [revealKey, scope?.path]);
  useEffect(() => {
    const tree = treeRef.current;
    const row = tree?.querySelector('[aria-selected="true"], [data-current-scope="true"]');
    if (!tree || !row) return;
    const viewport = tree.getBoundingClientRect();
    const selected = row.getBoundingClientRect();
    if (selected.top < viewport.top) tree.scrollTop -= viewport.top - selected.top;
    else if (selected.bottom > viewport.bottom) tree.scrollTop += selected.bottom - viewport.bottom;
    const drawer = tree.closest<HTMLElement>('.right-inspector-drawer');
    const visible = drawer?.getBoundingClientRect();
    const revealed = row.getBoundingClientRect();
    if (drawer && visible) {
      if (revealed.bottom > visible.bottom) drawer.scrollTop += revealed.bottom - visible.bottom;
      else if (revealed.top < visible.top) drawer.scrollTop -= visible.top - revealed.top;
    }
  }, [revealKey, expanded]);
  const flatten = (items: readonly StructureTreeRow[]): StructureTreeRow[] => items.flatMap(row => [row, ...flatten(row.children)]);
  const allRows = useMemo(() => flatten(rows), [rows]);
  const selectedSvgText = useMemo(() => {
    if (!target?.animation.structure || !path?.length || !snapshot) return undefined;
    const node = getFlaGraphicNodeAtPath(
      target.frame,
      path,
      target.animation.structure,
      {
        shared: target.animation.flaGraphicSharedShapeOverrides,
        instance:
          scope?.editMode === 'definition'
            ? undefined
            : target.layer.flaGraphicInstanceShapeOverrides,
      },
    );
    const assetId = node?.type === 'opaque' ? node.fallbackAssetId : undefined;
    if (!assetId) return undefined;
    const asset = snapshot.project.assets.find(
      (candidate) => candidate.id === assetId && candidate.kind === 'image',
    );
    return getCachedFlaSvgAssetText(assetId, asset?.sha256);
  }, [path, scope?.editMode, snapshot, target]);
  const shapeEditInfo = useMemo(() => {
    if (!target || !path?.length) return null;
    return resolveFlaGraphicNodeShapeInfo({
      target,
      editMode: scope?.editMode ?? 'instance',
      path,
      regionRef,
      svgText: selectedSvgText,
    });
  }, [path, regionRef, scope?.editMode, selectedSvgText, target]);
  const activeRegionForSelection = useMemo(() => {
    if (!shapeEditInfo) return null;
    if (shapeEditInfo.isExtractedSibling) return shapeEditInfo.activeRegion;
    if (!regionRef) return null;
    return (
      shapeEditInfo.regions.find((candidate) => candidate.regionRef === regionRef) ??
      null
    );
  }, [regionRef, shapeEditInfo]);
  const selectedRegionIdx =
    shapeEditInfo && activeRegionForSelection
      ? shapeEditInfo.regions.findIndex(
          (candidate) => candidate.regionRef === activeRegionForSelection.regionRef,
        )
      : -1;
  const activeRegionKey =
    !shapeEditInfo?.isExtractedSibling && activeRegionForSelection && path?.length
      ? JSON.stringify([...path, '::region::', activeRegionForSelection.regionRef])
      : null;
  const selectedAssessment = useMemo<FlaGraphicSubtreeCandidateAssessment | null>(() => {
    if (!target?.animation.structure || !path?.length) return null;
    return assessFlaGraphicSubtreeCandidate({
      definition: target.animation,
      frameOrdinal: target.frameOrdinal,
      nodePath: path,
      ...(!shapeEditInfo?.isExtractedSibling && activeRegionForSelection
        ? {
            regionRef: activeRegionForSelection.regionRef,
            regionVector: activeRegionForSelection,
          }
        : {}),
      instanceTransformOverrides: target.layer.flaGraphicInstanceTransformOverrides,
      instanceShapeOverrides: target.layer.flaGraphicInstanceShapeOverrides,
      assets: snapshot?.project.assets,
    });
  }, [activeRegionForSelection, path, shapeEditInfo?.isExtractedSibling, snapshot?.project.assets, target?.animation, target?.frameOrdinal, target?.layer.flaGraphicInstanceShapeOverrides, target?.layer.flaGraphicInstanceTransformOverrides]);
  const stagedAssessments = useMemo(() => {
    if (!target?.animation.structure) return [];
    return stagedSubtrees.map((item) => ({
      item,
      assessment: assessFlaGraphicSubtreeCandidate({
        definition: target.animation,
        frameOrdinal: target.frameOrdinal,
        nodePath: item.nodePath,
        regionRef: item.regionRef,
        regionVector: item.regionVector,
        instanceTransformOverrides: target.layer.flaGraphicInstanceTransformOverrides,
        instanceShapeOverrides: target.layer.flaGraphicInstanceShapeOverrides,
        assets: snapshot?.project.assets,
      }),
    }));
  }, [snapshot?.project.assets, stagedSubtrees, target?.animation, target?.frameOrdinal, target?.layer.flaGraphicInstanceShapeOverrides, target?.layer.flaGraphicInstanceTransformOverrides]);

  if (!target?.animation.structure) return null;
  const frameLayers = target.frame.layers;
  const selectedNodeLayerIndex = path?.length
    ? layerIndexOfNodePath(target.frame, path)
    : null;
  const effectiveTargetLayerIndex =
    frameLayers.length === 0
      ? 0
      : Math.min(
          Math.max(0, targetLayerIndex ?? selectedNodeLayerIndex ?? 0),
          frameLayers.length - 1,
        );
  const effectiveTargetLayerName =
    frameLayers[effectiveTargetLayerIndex]?.name || `图层 ${effectiveTargetLayerIndex + 1}`;
  // The open draft follows its captured layer while that identity still
  // resolves, so a sibling layer change can never silently relabel the target.
  const pendingTargetLayerIndex = nativePicker && snapshot
    ? resolveNativeTargetLayerIndex(target.frame, nativePicker.targetLayer, snapshot.revision)
    : null;
  const pendingTargetLayerName =
    (pendingTargetLayerIndex !== null
      ? frameLayers[pendingTargetLayerIndex]?.name
      : nativePicker?.targetLayer.name) ||
    `图层 ${(pendingTargetLayerIndex ?? nativePicker?.targetLayer.index ?? 0) + 1}`;
  const setScope = (
    scopePath: readonly string[],
    selectedPath: readonly string[] | null,
    selectedRegion: string | null = null,
  ) => {
    selectionStore.setStructuredEditScope({ targetKey: target.key, sessionKey: target.sessionKey,
      editMode: scope?.editMode ?? 'instance', frameOrdinal: target.frameOrdinal, path: scopePath,
      ...(occurrence ? { partOccurrence: { partId: occurrence.partId, sourceIdentity: occurrence.sourceIdentity } } : {}),
    });
    selectionStore.setSelectedStructuredNodeSelection(selectedPath, selectedRegion);
  };
  const returnToParentScope = (): void => {
    if (!scope || selectionStore.getStructuredEditScope() !== scope) return;
    const next = resolveFlaGraphicExitScopeTransition(target.frame, scope.path, target.animation.structure);
    if (next.nextScopePath && scope.path.length > (occurrence?.rootPath.length ?? 0)) setScope(next.nextScopePath, next.nextSelectedNodePath);
    else {
      selectionStore.setStructuredEditScope(null);
      selectionStore.setSelectedStructuredNodeSelection(null, null);
      setNativeNotice(null);
    }
  };
  const renderRow = (row: StructureTreeRow, depth: number): React.JSX.Element => {
    const open = expanded.has(row.key);
    const selected = selectedKey === row.key;
    const currentScope = scope && JSON.stringify(scope.path) === row.key;
    const isTargetLayer =
      row.type === 'layer' && row.layerIndex === effectiveTargetLayerIndex;
    const icon = row.type === 'layer' ? Layers : row.type === 'group' ? Folder : row.type === 'bitmap' ? Image : Diamond;
    return <div role="none" key={row.key}>
      <div role="treeitem" aria-label={row.label} aria-selected={selected}
        aria-expanded={row.children.length ? open : undefined} aria-level={depth + 1}
        tabIndex={0} className="fla-structure-row" data-current-scope={currentScope || undefined}
        data-target-layer={isTargetLayer || undefined}
        style={{ paddingInlineStart: depth * 16 }}
        onClick={() => {
          if (row.type === 'layer') {
            if (row.layerIndex !== undefined) setTargetLayerIndex(row.layerIndex);
            selectionStore.setSelectedStructuredNodeSelection(null, null);
            return;
          }
          if (row.node) {
            if (!scope) setScope([], row.path, row.regionRef ?? null);
            else selectionStore.setSelectedStructuredNodeSelection(row.path, row.regionRef ?? null);
            const layerIndex = layerIndexOfNodePath(target.frame, row.path);
            if (layerIndex !== null) setTargetLayerIndex(layerIndex);
          } else selectionStore.setSelectedStructuredNodeSelection(null, null);
        }}
        onDoubleClick={() => { if (row.node && isFlaGraphicNodeEnterable(row.node, target.animation.structure)) setScope(row.path, null); }}
        onKeyDown={event => {
          if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && row.children.length) {
            event.preventDefault();
            setExpanded(current => { const next = new Set(current); if (event.key === 'ArrowRight') next.add(row.key); else next.delete(row.key); return next; });
          }
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.currentTarget.click(); }
          if (event.key === 'Escape' && scope) {
            event.stopPropagation();
            returnToParentScope();
          }
        }}>
        {row.children.length ? <button type="button" tabIndex={-1} aria-label={`${open ? '收起' : '展开'}${row.label}`}
          className="fla-structure-chevron" onClick={event => { event.stopPropagation(); setExpanded(current => {
            const next = new Set(current); if (next.has(row.key)) next.delete(row.key); else next.add(row.key); return next;
          }); }} onDoubleClick={event => event.stopPropagation()}><ChevronRight size={14} style={{ transform: open ? 'rotate(90deg)' : undefined }} /></button>
          : <span className="fla-structure-chevron" />}
        <DecorativeIcon icon={icon} size={15} />
        <span
          className="fla-structure-label"
          title={row.node && isFlaGraphicEditableSubtreeShapeNode(row.node) ? '可整块变换，并可编辑内部区域、填充与路径节点' : undefined}
        >
          {row.label}
        </span>
        {isTargetLayer ? (
          <small className="fla-structure-layer-target" data-testid={`native-target-layer-badge-${row.layerIndex}`}>
            目标层
          </small>
        ) : null}
        {row.type === 'opaque' && (!row.node || !isFlaGraphicNodeTransformable(row.node)) &&
          !(scope?.editMode === 'instance' && row.node?.type === 'opaque' && row.node.editableText)
          ? <span title={row.node?.type === 'opaque' && row.node.reason ? '当前对象只读：' + row.node.reason : '当前对象只读'}
            aria-label="当前对象只读"><LockKeyhole size={12} /></span> : null}
      </div>
      {row.children.length && open ? <div role="group">{row.children.map(child => renderRow(child, depth + 1))}</div> : null}
    </div>;
  };

  const currentSelectionRegionRef =
    !shapeEditInfo?.isExtractedSibling && activeRegionForSelection
      ? activeRegionForSelection.regionRef
      : undefined;
  const selectedStagedIndex = path?.length
    ? stagedSubtrees.findIndex(
        (item) =>
          flaGraphicNodePathsEqual(item.nodePath, path) &&
          item.regionRef === currentSelectionRegionRef,
      )
    : -1;
  const overlappingStaged =
    path?.length && selectedStagedIndex < 0
      ? stagedSubtrees.find((item) =>
          doFlaGraphicSubtreeSelectionsOverlap(item, {
            nodePath: path,
            regionRef: currentSelectionRegionRef,
          }),
        )
      : undefined;
  const selectedRowLabel = selectedKey
    ? allRows.find((row) => row.key === selectedKey)?.label
    : undefined;
  const selectedDisplayLabel =
    currentSelectionRegionRef && selectedRegionIdx >= 0
      ? `${selectedRowLabel ?? selectedAssessment?.label ?? '形状'} · 区域 ${selectedRegionIdx + 1}`
      : selectedRowLabel ?? selectedAssessment?.label ?? '零件';
  const regionAmbiguousReason =
    currentSelectionRegionRef && shapeEditInfo?.hasUnrenderableResidue
      ? '当前形状包含位图填充或受保护的复杂绘制残留，暂不支持拆区或内部矢量编辑；请选择更外层组合。'
      : currentSelectionRegionRef && shapeEditInfo?.bitmapFillRegionRefs.has(currentSelectionRegionRef)
        ? '当前区域包含位图填充，暂不支持单独提取；请选择更外层组合。'
        : currentSelectionRegionRef && shapeEditInfo?.ambiguousRegionRefs.has(currentSelectionRegionRef)
          ? '当前区域的描边与相邻形状共用且无法明确归属，暂不支持单独提取；请选择更外层组合。'
          : null;
  const canToggleSelected =
    selectedStagedIndex >= 0 ||
    Boolean(selectedAssessment?.extractable && !overlappingStaged && !regionAmbiguousReason);
  const canExtractIndependentRegion = Boolean(
    path?.length &&
      shapeEditInfo &&
      !shapeEditInfo.isExtractedSibling &&
      !shapeEditInfo.hasUnrenderableResidue &&
      activeRegionForSelection &&
      !target.layer.locked,
  );
  const selectedHint = selectedStagedIndex >= 0
    ? null
    : regionAmbiguousReason ??
      (overlappingStaged
        ? `与已选零件“${overlappingStaged.label}”存在包含关系，请选择独立部位。`
        : selectedAssessment?.extractable
          ? selectedAssessment.warning ?? null
          : selectedAssessment?.reason ?? null);
  const hasInvalidStaged = stagedAssessments.some((entry) => !entry.assessment.extractable);
  const canCreateAdaptiveCharacter = stagedSubtrees.length >= 2 && !hasInvalidStaged;
  const isNativeDefinition = isNativeFlaGraphicDefinition(target.animation);
  const canCopyInstance = canCopyGraphicStructure(target.animation);
  const stagedHasRegionSelection = stagedSubtrees.some(
    (item) => item.regionRef !== undefined || item.regionVector !== undefined,
  );
  const canCreateNativeGraphic =
    stagedSubtrees.length >= 2 && !hasInvalidStaged && !stagedHasRegionSelection;
  const selectedStructureNode = path?.length
    ? getFlaGraphicNodeAtPath(target.frame, path, target.animation.structure)
    : null;
  const selectedNativeNodeEditable =
    isNativeDefinition &&
    selectedStructureNode !== null &&
    selectedStructureNode.authored === 'native' &&
    !target.layer.locked;
  const selectedNativeGroupEditable =
    selectedNativeNodeEditable &&
    selectedStructureNode?.type === 'group';
  const isDefinitionEditing = scope?.editMode === 'definition';
  const selectedNativeLeafEditable =
    isNativeDefinition &&
    isDefinitionEditing &&
    selectedStructureNode !== null &&
    selectedStructureNode.authored === 'native' &&
    (selectedStructureNode.type === 'opaque' || selectedStructureNode.type === 'bitmap') &&
    !target.layer.locked;

  /**
   * Instance structure edits are never implicit: the creator explicitly enters
   * the shared Definition, where one confirmed edit updates every shared
   * instance (and an independent copy stays independent).
   */
  const enterSharedDefinitionEditing = (): void => {
    selectionStore.setStructuredEditScope({
      targetKey: target.key,
      sessionKey: target.sessionKey,
      editMode: 'definition',
      frameOrdinal: target.frameOrdinal,
      path: path ? [...path] : (scope?.path ?? []),
    });
    setNativeNotice('已进入共享编辑：结构修改会同步到所有实例。');
    setExtractError(null);
  };

  /**
   * #1488 entry: explicitly make the *current instance* independent by copying
   * its shared Definition through the existing independent-copy capability and
   * re-pointing only this layer. Nothing else is changed implicitly; the legal
   * scope/selection is re-resolved onto the private copy and shared editing is
   * then safe because the copy is no longer shared with other instances.
   */
  const confirmingCopy = copyRequest?.targetKey === target.key &&
    copyRequest.revision === snapshot?.revision && copyRequest.instance === editorProjectStore.getProjectInstanceId() &&
    scope?.editMode !== 'definition' && !target.layer.locked;
  const handleMakeInstanceDefinitionIndependent = (): void => {
    const currentScope = selectionStore.getStructuredEditScope();
    const currentSnapshot = editorProjectStore.getSnapshot();
    const currentLayer = currentSnapshot?.project.shots
      .find((candidate) => candidate.id === target.shotId)
      ?.layers.find((candidate) => candidate.id === target.layerId);
    if (currentScope?.editMode === 'definition') {
      setCopyRequest(null);
      setExtractError('当前处于共享编辑，请先退出共享编辑，再为实例建立独立副本。');
      return;
    }
    if (currentLayer?.locked) {
      setCopyRequest(null);
      setExtractError('当前实例图层已锁定，无法建立独立副本。');
      return;
    }
    if (!confirmingCopy || !copyTrigger.current?.isConnected || copyTrigger.current.closest('[inert], [hidden]') ||
      currentSnapshot !== snapshot ||
      shotStore.getCurrentShotId() !== target.shotId ||
      selectionStore.getSelectedLayerId() !== target.layerId ||
      currentScope !== scope ||
      !currentLayer) return;
    setCopyRequest(null);
    setExtractError(null);
    setNativeNotice(null);
    setNativePickerError(null);
    if (!canCopyInstance) return;
    let copied: { animationId: string; name: string };
    try {
      copied = layerStore.duplicateNativeGraphicDefinitionForInstance({
        animationId: target.animation.id,
        shotId: target.shotId,
        layerId: target.layerId,
      });
    } catch (error) {
      setExtractError(
        error instanceof Error ? error.message : '建立实例独立副本失败。',
      );
      return;
    }
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveShot = liveSnapshot?.project.shots.find(
      (candidate) => candidate.id === target.shotId,
    ) ?? null;
    const liveTarget = resolveFlaGraphicEditTarget({
      project: liveSnapshot?.project ?? null,
      projectRoot: liveSnapshot?.projectRoot ?? null,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: liveShot,
      layerId: target.layerId,
    });
    if (liveTarget) {
      const structure = liveTarget.animation.structure;
      const nextScopePath =
        revalidateFlaGraphicNodePathWithParentFallback(
          liveTarget.frame,
          scope?.path ?? [],
          structure,
        ).path ?? [];
      selectionStore.setStructuredEditScope({
        targetKey: liveTarget.key,
        sessionKey: liveTarget.sessionKey,
        editMode: 'definition',
        frameOrdinal: liveTarget.frameOrdinal,
        path: nextScopePath,
      });
      const nextSelection = revalidateFlaGraphicNodePathWithParentFallback(
        liveTarget.frame,
        path,
        structure,
      ).path;
      if (nextSelection) {
        selectionStore.setSelectedStructuredNodeSelection(nextSelection, regionRef);
      }
    }
    setInstanceCopyNotice(
      `已为当前实例建立独立副本「${copied.name}」，后续内容修改只影响此实例；其他共享实例仍使用原元件。`,
    );
  };

  const openNativeContentPicker = (mode: 'add' | 'replace'): void => {
    if (!snapshot) return;
    setExtractError(null);
    setNativeNotice(null);
    setNativePickerError(null);
    if (!isDefinitionEditing) {
      setExtractError('结构修改需要先进入共享编辑，避免默默影响所有实例。');
      return;
    }
    if (target.layer.locked) {
      setExtractError('当前实例图层已锁定，无法修改共享元件内容。');
      return;
    }
    if (mode === 'add' && frameLayers.length === 0) {
      setExtractError('当前作者帧没有内容图层，请先新增图层再添加内容。');
      return;
    }
    if (mode === 'replace' && (!path?.length || !selectedNativeLeafEditable)) {
      return;
    }
    const targetLayer = frameLayers[effectiveTargetLayerIndex];
    if (!targetLayer) {
      setExtractError('当前作者帧找不到目标内容层，请重新选择目标层。');
      return;
    }
    setNativePicker({
      mode,
      sessionKey: target.sessionKey,
      shotId: target.shotId,
      layerId: target.layerId,
      animationId: target.animation.id,
      authoredFrameOrdinal: target.frameOrdinal,
      exposureFrameOrdinal: target.exposureFrameOrdinal,
      targetLayer: captureNativeTargetLayer(targetLayer, effectiveTargetLayerIndex, snapshot.revision),
      ...(mode === 'replace' && path ? { nodePath: [...path] } : {}),
    });
  };

  /**
   * One confirmation = one History step. The target and the source are both
   * re-resolved from the live Project before writing, so a cancelled picker or a
   * target/frame/instance switch can never write into the wrong Definition.
   */
  const confirmNativeContentPicker = (source: NativeGraphicNodeSource): void => {
    const pending = nativePicker;
    if (!pending) return;
    setNativePickerError(null);
    const liveSnapshot = editorProjectStore.getSnapshot();
    if (!liveSnapshot) {
      setNativePickerError('当前项目未打开，无法写入。');
      return;
    }
    const liveShot = liveSnapshot.project.shots.find(
      (candidate) => candidate.id === pending.shotId,
    );
    const liveTarget = resolveFlaGraphicEditTarget({
      project: liveSnapshot.project,
      projectRoot: liveSnapshot.projectRoot,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: liveShot ?? null,
      layerId: pending.layerId,
      exposure: {
        animationId: pending.animationId,
        exposureFrameOrdinal: pending.exposureFrameOrdinal,
      },
    });
    if (
      !liveTarget ||
      liveTarget.animation.id !== pending.animationId ||
      liveTarget.layerId !== pending.layerId ||
      liveTarget.sessionKey !== pending.sessionKey
    ) {
      setNativePickerError('目标元件或实例已变化，请重新选择内容。');
      return;
    }
    if (liveTarget.frameOrdinal !== pending.authoredFrameOrdinal) {
      setNativePickerError('目标作者帧已切换，请重新选择内容。');
      return;
    }
    const liveScope = selectionStore.getStructuredEditScope();
    if (!liveScope || liveScope.editMode !== 'definition') {
      setNativePickerError('请先进入共享编辑，避免默默影响所有实例。');
      return;
    }
    if (liveScope.frameOrdinal !== pending.authoredFrameOrdinal) {
      setNativePickerError('目标作者帧已切换，请重新选择内容。');
      return;
    }
    if (liveTarget.layer.locked) {
      setNativePickerError('当前实例图层已锁定，无法修改共享元件内容。');
      return;
    }
    try {
      describeNativeGraphicNodeSource(liveSnapshot.project, source);
    } catch (error) {
      setNativePickerError(
        error instanceof Error ? error.message : '所选内容已不可用，请重新选择。',
      );
      return;
    }
    try {
      if (pending.mode === 'add') {
        const targetLayerIndex = resolveNativeTargetLayerIndex(
          liveTarget.frame,
          pending.targetLayer,
          liveSnapshot.revision,
        );
        if (targetLayerIndex === null) {
          setNativePickerError('目标内容层已变化，请重新选择目标层。');
          return;
        }
        const createdPath = layerStore.addNativeGraphicNode({
          animationId: pending.animationId,
          frameOrdinal: liveTarget.frameOrdinal,
          layerIndex: targetLayerIndex,
          source,
        });
        if (createdPath.length > 0) {
          selectionStore.setSelectedStructuredNodeSelection(createdPath, null);
        }
        setNativeNotice(
          `已添加内容到「${liveTarget.frame.layers[targetLayerIndex]?.name || `图层 ${targetLayerIndex + 1}`}」。`,
        );
      } else {
        if (!pending.nodePath?.length) {
          setNativePickerError('缺少要替换的节点，请重新选择。');
          return;
        }
        const liveNode = getFlaGraphicNodeAtPath(
          liveTarget.frame,
          pending.nodePath,
          liveTarget.animation.structure,
        );
        if (
          !liveNode ||
          liveNode.authored !== 'native' ||
          liveNode.type === 'group' ||
          liveNode.type === 'symbol'
        ) {
          setNativePickerError('目标节点已变化，请重新选择要替换的节点。');
          return;
        }
        layerStore.replaceNativeGraphicNode({
          animationId: pending.animationId,
          frameOrdinal: liveTarget.frameOrdinal,
          nodePath: pending.nodePath,
          source,
        });
        setNativeNotice('已替换所选节点内容，节点身份与位置保持不变。');
      }
      setNativePicker(null);
    } catch (error) {
      setNativePickerError(
        error instanceof Error ? error.message : '写入原生内容失败。',
      );
    }
  };

  const handleCreateNativeGraphic = (): void => {
    if (!canCreateNativeGraphic) return;
    setExtractError(null);
    setNativeNotice(null);
    try {
      const result = layerStore.createNativeGraphicFromSelection({
        shotId: target.shotId,
        layerId: target.layerId,
        frameOrdinal: target.frameOrdinal,
        nodePaths: stagedSubtrees.map((item) => item.nodePath),
      });
      setStagedSubtrees([]);
      setNativeNotice(`已创建原生元件“${result.name}”，可在素材库中放置多个实例。`);
    } catch (error) {
      setExtractError(
        error instanceof Error ? error.message : '创建原生元件失败。',
      );
    }
  };

  const handleNativeNodeDelete = (): void => {
    if (!path?.length) return;
    setExtractError(null);
    setNativeNotice(null);
    try {
      layerStore.removeNativeGraphicNode(target.animation.id, target.frameOrdinal, path);
      selectionStore.setSelectedStructuredNodeSelection(null, null);
      setNativeNotice('已删除节点及其子节点。');
    } catch (error) {
      setExtractError(error instanceof Error ? error.message : '删除节点失败。');
    }
  };

  const handleNativeNodeMove = (direction: 1 | -1): void => {
    if (!path?.length) return;
    setExtractError(null);
    setNativeNotice(null);
    try {
      layerStore.moveNativeGraphicNode(target.animation.id, target.frameOrdinal, path, direction);
      setNativeNotice(direction > 0 ? '已前移节点。' : '已后移节点。');
    } catch (error) {
      setExtractError(error instanceof Error ? error.message : '调整节点顺序失败。');
    }
  };

  const handleNativeNodeDuplicate = (): void => {
    if (!path?.length) return;
    setExtractError(null);
    setNativeNotice(null);
    const duplicateLayerIndex = layerIndexOfNodePath(target.frame, path) ?? 0;
    try {
      const createdPath = layerStore.addNativeGraphicNode({
        animationId: target.animation.id,
        frameOrdinal: target.frameOrdinal,
        layerIndex: duplicateLayerIndex,
        source: {
          animationId: target.animation.id,
          frameOrdinal: target.frameOrdinal,
          nodePath: path,
        },
        afterNodePath: path,
      });
      if (createdPath.length > 0) {
        selectionStore.setSelectedStructuredNodeSelection(createdPath, null);
      }
      setNativeNotice('已把所选节点复制为新节点。');
    } catch (error) {
      setExtractError(error instanceof Error ? error.message : '复制节点失败。');
    }
  };

  const handleNativeNodeUngroup = (): void => {
    if (!path?.length) return;
    setExtractError(null);
    setNativeNotice(null);
    try {
      const nodePaths = layerStore.ungroupNativeGraphicNode(
        target.animation.id,
        target.frameOrdinal,
        path,
      );
      const firstPath = nodePaths[0];
      selectionStore.setSelectedStructuredNodeSelection(firstPath ?? null, null);
      setNativeNotice('已解组所选节点。');
    } catch (error) {
      setExtractError(error instanceof Error ? error.message : '解组节点失败。');
    }
  };

  const canGroupStagedNodes =
    isNativeDefinition &&
    isDefinitionEditing &&
    stagedSubtrees.length >= 2 &&
    stagedSubtrees.every(
      (item) =>
        item.nodePath.length === 1 &&
        item.regionRef === undefined &&
        item.regionVector === undefined,
    );

  const handleNativeGroupStagedNodes = (): void => {
    if (!canGroupStagedNodes) return;
    setExtractError(null);
    setNativeNotice(null);
    try {
      const groupPath = layerStore.groupNativeGraphicNodes({
        animationId: target.animation.id,
        frameOrdinal: target.frameOrdinal,
        nodePaths: stagedSubtrees.map((item) => item.nodePath),
      });
      setStagedSubtrees([]);
      const groupId = groupPath[0];
      selectionStore.setSelectedStructuredNodeSelection(groupId ? [groupId] : null, null);
      setNativeNotice('已将所选节点组合为分组。');
    } catch (error) {
      setExtractError(error instanceof Error ? error.message : '组合节点失败。');
    }
  };

  const handleExtractIndependentRegion = (): void => {
    if (!path?.length || !activeRegionForSelection || shapeEditInfo?.isExtractedSibling) {
      return;
    }
    setExtractError(null);
    try {
      const result = layerStore.extractFlaGraphicShapeRegion({
        layerId: target.layerId,
        frameOrdinal: target.frameOrdinal,
        nodePath: path,
        regionRef: activeRegionForSelection.regionRef,
        mode: scope?.editMode ?? 'instance',
        svgText: selectedSvgText,
        displayName:
          selectedRegionIdx >= 0 ? `区域 ${selectedRegionIdx + 1}` : undefined,
      });
      selectionStore.setSelectedStructuredNodeSelection(
        result.extractedNodePath,
        result.region.regionRef,
      );
    } catch (error) {
      setExtractError(
        error instanceof Error ? error.message : '独立区域提取失败。',
      );
    }
  };

  const toggleSelectedSubtree = (): void => {
    if (!path?.length) return;
    setExtractError(null);
    if (selectedStagedIndex >= 0) {
      setStagedSubtrees((current) => current.filter((_, index) => index !== selectedStagedIndex));
      return;
    }
    if (!selectedAssessment?.extractable || overlappingStaged || regionAmbiguousReason) return;
    const key = activeRegionKey ?? JSON.stringify(path);
    setStagedSubtrees((current) => [
      ...current,
      {
        key,
        nodePath: [...path],
        label: selectedDisplayLabel,
        ...(currentSelectionRegionRef ? { regionRef: currentSelectionRegionRef } : {}),
        ...(!shapeEditInfo?.isExtractedSibling && activeRegionForSelection
          ? { regionVector: activeRegionForSelection }
          : {}),
      },
    ]);
  };

  const handleCreateAdaptiveCharacter = (): void => {
    const liveSnapshot = editorProjectStore.getSnapshot() ?? snapshot;
    if (!liveSnapshot) {
      setExtractError('当前项目未打开，无法创建角色。');
      return;
    }
    const liveDefinition = liveSnapshot.project.animations.find(
      (candidate) => candidate.id === target.animation.id,
    );
    if (!liveDefinition || !isFlaGraphicDefinition(liveDefinition) || !liveDefinition.structure) {
      setExtractError('当前元件结构已变更，请重新选择零件。');
      return;
    }
    const liveShot = liveSnapshot.project.shots.find((shot) => shot.id === target.shotId);
    const liveLayer = liveShot?.layers.find((layer) => layer.id === target.layerId);
    try {
      const input = buildAdaptivePartsFromFlaGraphicSubtrees({
        project: liveSnapshot.project,
        definition: liveDefinition,
        frameOrdinal: target.frameOrdinal,
        selections: stagedSubtrees.map((item) => ({
          nodePath: item.nodePath,
          label: item.label,
          ...(item.regionRef ? { regionRef: item.regionRef } : {}),
          ...(item.regionVector ? { regionVector: item.regionVector } : {}),
        })),
        instanceTransformOverrides:
          liveLayer?.flaGraphicInstanceTransformOverrides ??
          target.layer.flaGraphicInstanceTransformOverrides,
        instanceShapeOverrides:
          liveLayer?.flaGraphicInstanceShapeOverrides ??
          target.layer.flaGraphicInstanceShapeOverrides,
      });
      const updatedProject = characterStore.createAdaptiveParts(input, liveSnapshot);
      const createdPartId = input.parts[0]?.partId;
      const createdCharacter =
        (createdPartId
          ? updatedProject.characters.find(
              (candidate) =>
                candidate.mode === 'adaptive-parts' &&
                candidate.parts.some((part) => part.partId === createdPartId),
            )
          : undefined) ?? updatedProject.characters.at(-1);
      setStagedSubtrees([]);
      setExtractError(null);
      if (createdCharacter?.mode === 'adaptive-parts') {
        characterAssemblySessionStore.beginAdaptiveParts(createdCharacter.id);
      }
    } catch (error) {
      setExtractError(
        error instanceof Error ? error.message : '创建独立零件角色失败。',
      );
    }
  };

  if (occurrence) return <section className="right-inspector-section fla-structure-section" data-testid="nested-graphic-structure">
    <div className="fla-subtree-action-row" data-testid="graphic-structure-context">
      <IconButton aria-label={scope && scope.path.length > occurrence.rootPath.length ? '返回上一级元件结构' : '返回角色部件'}
        icon={<DecorativeIcon icon={ArrowLeft} size={14} />} variant="secondary" onClick={returnToParentScope} />
      <span>部件 Graphic 实例</span>
      <span>{target.heldExposure
        ? `显示第 ${target.exposureFrameOrdinal + 1} 帧 · 编辑第 ${target.frameOrdinal + 1} 帧`
        : `第 ${target.frameOrdinal + 1} 帧`}</span>
    </div>
    <div role="tree" aria-label="部件元件结构" className="fla-structure-tree" ref={treeRef}>{rows.map(row => renderRow(row, 0))}</div>
  </section>;

  const sectionOpen = forceOpen || (onOpenChange ? defaultOpen : uncontrolledOpen);
  return <details
    className="right-inspector-section fla-structure-section"
    open={sectionOpen}
    onToggle={(event) => {
      const next = event.currentTarget.open;
      if (forceOpen) return;
      if (onOpenChange) onOpenChange(next);
      else setUncontrolledOpen(next);
    }}
    data-testid="fla-structure-inspector"
  >
    <summary>结构</summary>
    {scope && <div className="fla-subtree-action-row" data-testid="graphic-structure-context">
      <IconButton aria-label={scope.path.length ? '返回上一级元件结构' : '返回元件实例属性'}
        icon={<DecorativeIcon icon={ArrowLeft} size={14} />} variant="secondary" onClick={returnToParentScope} />
      <span>{isDefinitionEditing ? '共享定义' : '实例内部'}</span>
      <span>{target.heldExposure
        ? `显示第 ${target.exposureFrameOrdinal + 1} 帧 · 编辑第 ${target.frameOrdinal + 1} 帧`
        : `第 ${target.frameOrdinal + 1} 帧`}</span>
    </div>}
    {scope && scope.path.length > 0 ? <nav aria-label="元件层级" className="fla-structure-breadcrumb">
      <button type="button" onClick={() => setScope([], null)}>{target.animation.name}</button>
      {scope.path.map((_, index) => { const ancestor = scope.path.slice(0, index + 1); return <span key={JSON.stringify(ancestor)}> › <button type="button"
        aria-current={index === scope.path.length - 1 ? 'location' : undefined} onClick={() => setScope(ancestor, null)}>
        {allRows.find(row => row.key === JSON.stringify(ancestor))?.label ?? '组'}</button></span>; })}
    </nav> : null}
    <div role="tree" aria-label="元件结构" className="fla-structure-tree" ref={treeRef}>{rows.map(row => renderRow(row, 0))}</div>
    {isNativeDefinition || (canCopyInstance && !isDefinitionEditing) ? (
      isDefinitionEditing ? (
        <div className="native-content-authoring" data-testid="native-content-authoring">
          <div className="native-content-authoring-head">
            <DecorativeIcon icon={Link2} size={14} />
            <strong>共享元件内容</strong>
            <small>修改同步到所有实例</small>
          </div>
          <div className="native-content-layer-row" role="group" aria-label="目标内容层">
            {frameLayers.length === 0 ? (
              <span className="native-content-layer-empty">当前作者帧没有内容图层</span>
            ) : (
              frameLayers.map((layer, index) => (
                <button
                  aria-pressed={index === effectiveTargetLayerIndex}
                  className={`native-content-layer-chip${index === effectiveTargetLayerIndex ? ' is-selected' : ''}`}
                  data-testid={`native-target-layer-${index}`}
                  key={`${layer.name}:${index}`}
                  onClick={() => setTargetLayerIndex(index)}
                  title={`添加到「${layer.name || `图层 ${index + 1}`}」`}
                  type="button"
                >
                  {layer.name || `图层 ${index + 1}`}
                </button>
              ))
            )}
          </div>
          <div className="native-content-authoring-actions">
            <button
              className="fla-subtree-stage-button"
              data-testid="native-content-add"
              disabled={target.layer.locked || frameLayers.length === 0}
              onClick={() => openNativeContentPicker('add')}
              type="button"
            >
              <Plus aria-hidden="true" size={14} />
              添加内容
            </button>
            <button
              className="fla-subtree-stage-button"
              data-testid="native-content-replace"
              disabled={!selectedNativeLeafEditable}
              onClick={() => openNativeContentPicker('replace')}
              title={
                selectedNativeLeafEditable
                  ? `替换「${selectedStructureNode?.id ?? ''}」的内容`
                  : '请先选择一个原生叶节点'
              }
              type="button"
            >
              替换内容
            </button>
            <span className="fla-subtree-create-hint">
              目标：{effectiveTargetLayerName}
              {path?.length ? ` · ${selectedNativeLeafEditable ? '可替换所选节点' : '所选节点不可替换'}` : ''}
            </span>
          </div>
        </div>
      ) : (
        <div className="native-content-enter-shared" data-testid="native-content-instance-note">
          {isNativeDefinition && <p className="fla-subtree-note">
            当前为实例编辑。结构修改会同步到所有共享实例，请先进入共享编辑。
          </p>}
          <div className="fla-subtree-action-row">
            {isNativeDefinition && <button
              className="fla-subtree-stage-button"
              data-testid="native-enter-shared-edit"
              onClick={enterSharedDefinitionEditing}
              type="button"
            >
              <Link2 aria-hidden="true" size={14} />
              进入共享编辑
            </button>}
            <button
              className="fla-subtree-stage-button"
              data-testid="native-definition-copy-for-instance"
              ref={copyTrigger}
              aria-expanded={confirmingCopy}
              disabled={target.layer.locked}
              onClick={() => {
                if (!snapshot) return;
                setCopyRequest({ targetKey: target.key, revision: snapshot.revision, instance: editorProjectStore.getProjectInstanceId() });
              }}
              title="复制当前共享元件为一个只属于此实例的独立副本，之后可安全添加或替换内容"
              type="button"
            >
              <Copy aria-hidden="true" size={14} />
              {isNativeDefinition ? '为此实例建立独立副本' : '建立可编辑副本'}
            </button>
          </div>
          {confirmingCopy && <div className="fla-subtree-note" role="group" aria-label="确认建立独立副本">
            <p>仅将「{target.layer.name}」改为引用新副本。其他实例继续使用原定义。</p>
            <div className="fla-subtree-action-row">
              <Button type="button" data-testid="native-definition-confirm-copy" onClick={handleMakeInstanceDefinitionIndependent}>建立副本</Button>
              <Button type="button" variant="secondary" data-testid="native-definition-cancel-copy" onClick={() => {
                setCopyRequest(null);
                copyTrigger.current?.focus();
              }}>取消</Button>
            </div>
          </div>}
        </div>
      )
    ) : null}
    {isNativeDefinition && nativePicker && snapshot ? (
      <NativeGraphicContentPicker
        error={nativePickerError}
        mode={nativePicker.mode}
        onCancel={() => {
          setNativePicker(null);
          setNativePickerError(null);
        }}
        onConfirm={confirmNativeContentPicker}
        project={snapshot.project}
        projectRoot={snapshot.projectRoot}
        targetDefinitionId={target.animation.id}
        targetFrameOrdinal={nativePicker.authoredFrameOrdinal}
        targetLayerName={pendingTargetLayerName}
        {...(nativePicker.mode === 'replace' && nativePicker.nodePath
          ? {
              targetNodeLabel:
                allRows.find((row) => row.key === JSON.stringify(nativePicker.nodePath))?.label ??
                '所选节点',
            }
          : {})}
      />
    ) : null}
    {instanceCopyNotice ? (
      <p
        className="fla-subtree-note"
        data-testid="native-instance-copy-notice"
        role="status"
      >
        {instanceCopyNotice}
      </p>
    ) : null}
    {path?.length || stagedSubtrees.length > 0 || extractError ? (
      <div className="fla-subtree-panel" data-testid="fla-subtree-panel">
        {path?.length ? (
          <div className="fla-subtree-action-row">
            <button
              type="button"
              className="fla-subtree-stage-button"
              data-testid="fla-subtree-stage-toggle"
              disabled={!canToggleSelected}
              onClick={toggleSelectedSubtree}
            >
              <Plus aria-hidden="true" size={14} />
              <span>{selectedStagedIndex >= 0 ? '移出零件列表' : '加入角色零件'}</span>
            </button>
            {canExtractIndependentRegion ? (
              <button
                type="button"
                className="fla-subtree-stage-button"
                data-testid="fla-shape-extract-region-button"
                onClick={handleExtractIndependentRegion}
              >
                提取为独立区域
              </button>
            ) : null}
            {isNativeDefinition && selectedNativeNodeEditable && isDefinitionEditing ? (
              <>
                <button
                  type="button"
                  className="fla-subtree-stage-button"
                  data-testid="native-node-move-backward"
                  onClick={() => handleNativeNodeMove(-1)}
                >
                  后移
                </button>
                <button
                  type="button"
                  className="fla-subtree-stage-button"
                  data-testid="native-node-move-forward"
                  onClick={() => handleNativeNodeMove(1)}
                >
                  前移
                </button>
                <button
                  type="button"
                  className="fla-subtree-stage-button"
                  data-testid="native-node-duplicate"
                  onClick={handleNativeNodeDuplicate}
                >
                  复制为节点
                </button>
                <button
                  type="button"
                  className="fla-subtree-stage-button"
                  data-testid="native-node-delete"
                  onClick={handleNativeNodeDelete}
                >
                  删除节点
                </button>
                {selectedNativeGroupEditable ? (
                  <button
                    type="button"
                    className="fla-subtree-stage-button"
                    data-testid="native-node-ungroup"
                    onClick={handleNativeNodeUngroup}
                  >
                    解组
                  </button>
                ) : null}
              </>
            ) : null}
            <span className="fla-subtree-selection-name" title={selectedDisplayLabel}>
              {selectedDisplayLabel}
            </span>
          </div>
        ) : null}
        {selectedHint ? (
          <p className="fla-subtree-note" role="status">{selectedHint}</p>
        ) : null}
        {stagedSubtrees.length > 0 ? (
          <div className="fla-subtree-staged-group">
            <ul className="fla-subtree-staged-list" data-testid="fla-subtree-staged-list" aria-label="已选拆件零件">
              {stagedAssessments.map(({ item, assessment }) => (
                <li className="fla-subtree-staged-item" key={item.key}>
                  <span className="fla-subtree-staged-label" title={item.label}>{item.label}</span>
                  {!assessment.extractable ? (
                    <span className="fla-subtree-staged-badge">已失效</span>
                  ) : null}
                  <button
                    type="button"
                    className="fla-subtree-remove-button"
                    aria-label={`移除 ${item.label}`}
                    onClick={() => {
                      setExtractError(null);
                      setStagedSubtrees((current) =>
                        current.filter((candidate) => candidate.key !== item.key),
                      );
                    }}
                  >
                    <X aria-hidden="true" size={14} />
                  </button>
                </li>
              ))}
            </ul>
            <div className="fla-subtree-create-row">
              <button
                type="button"
                className="fla-subtree-create-button"
                data-testid="fla-subtree-create-character"
                disabled={!canCreateAdaptiveCharacter}
                onClick={handleCreateAdaptiveCharacter}
              >
                创建角色
              </button>
              <button
                type="button"
                className="fla-subtree-create-button"
                data-testid="native-graphic-create"
                disabled={!canCreateNativeGraphic}
                onClick={handleCreateNativeGraphic}
              >
                创建原生元件
              </button>
              <button
                type="button"
                className="fla-subtree-create-button"
                data-testid="native-group-staged"
                disabled={!canGroupStagedNodes}
                onClick={handleNativeGroupStagedNodes}
              >
                组合为分组
              </button>
              <span className="fla-subtree-create-hint">
                {stagedSubtrees.length < 2
                  ? '再选 1 个零件即可创建'
                  : stagedHasRegionSelection
                    ? '创建原生元件需选择整节点，不支持区域级选择'
                    : hasInvalidStaged
                      ? '请先移除失效节点'
                      : `已选 ${stagedSubtrees.length} 个独立零件`}
              </span>
            </div>
          </div>
        ) : null}
        {extractError ? (
          <p className="fla-subtree-error" role="alert">{extractError}</p>
        ) : null}
        {nativeNotice ? (
          <p className="fla-subtree-note" role="status" data-testid="native-graphic-notice">
            {nativeNotice}
          </p>
        ) : null}
      </div>
    ) : null}
  </details>;
}
