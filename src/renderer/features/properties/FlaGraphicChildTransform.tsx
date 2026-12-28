import { useState } from 'react';
import Konva from 'konva';
import { FLA_STATIC_TEXT_LIMITS } from '../../../shared/fla-static-text';
import {
  composeAffineMatrix,
  decomposeAffineMatrix,
  findFlaShapeTweenTrackForTarget,
  FLA_SHAPE_TWEEN_MAX_HINTS,
  isAffineMatrixTimelineRepresentable,
  listFlaShapeRegionVertices,
  listFlaShapeTweenHintAnchors,
  resolveFlaGraphicInternalAuthoringState,
  resolveFlaGraphicTimelineTarget,
  resolveFlaShapeTweenPoseEdit,
  unapplyFlaGraphicSubtreeViewBox,
  type EvaluatedFlaGraphicNode,
  type FlaShapeTweenEasing,
  type FlaShapeTweenHintLocation,
} from '../../../domain';
import { commitNestedCharacterPartGraphicTransform } from '../characters/characterPartGraphicEdit';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { useTimelineSettings } from '../timeline/timelineUiStore';
import { getCachedFlaSvgAssetText } from '../canvas/canvasImageResources';
import { evaluateFlaGraphicProjectionVisual } from '../canvas/FlaGraphicStructureProjection';
import {
  getFlaGraphicNodeAtPath,
  flaGraphicNodeCanTransform,
  resolveFlaGraphicExitScopeTransition,
  resolveFlaGraphicNodeShapeInfo,
} from '../canvas/flaGraphicEditScope';
import { useStructuredGraphicSelection } from './useStructuredGraphicSelection';

export function FlaGraphicChildTransform(): React.JSX.Element | null {
  const {
    snapshot,
    target,
    scope,
    path,
    regionRef,
    vertexEditActive,
    selectedVertex,
    shapeTweenHintEditActive,
  } = useStructuredGraphicSelection();
  const time = useTimelineSettings();
  const [error, setError] = useState('');
  const [tweenDurationInput, setTweenDurationInput] = useState('1000');
  const [hintFormOpen, setHintFormOpen] = useState(false);
  const [fromHintAnchor, setFromHintAnchor] = useState('');
  const [toHintAnchor, setToHintAnchor] = useState('');
  if (!target || !scope || !path?.length) return null;
  const node = getFlaGraphicNodeAtPath(
    target.frame,
    path,
    target.animation.structure,
    {
      shared: target.animation.flaGraphicSharedShapeOverrides,
      instance:
        scope.editMode === 'definition'
          ? undefined
          : target.layer.flaGraphicInstanceShapeOverrides,
    },
  );
  if (!node) return null;
  const editableText = !target.partOccurrence && scope.editMode === 'instance' && node.type === 'opaque' && node.opaqueKind === 'text'
    ? node.editableText
    : undefined;
  const textValue = editableText
    ? target.layer.flaGraphicInstanceTextOverrides?.[String(target.frameOrdinal)]?.[JSON.stringify(path)] ??
      editableText.runs[0].characters
    : undefined;
  const internal = scope.editMode === 'definition' && Boolean(time.flaGraphicInternalContext?.timelineAuthoringActive);
  const internalTimeMs = internal ? time.flaGraphicInternalContext?.internalTimeMs ?? 0 : target.partOccurrence?.internalTimeMs;
  const visual = evaluateFlaGraphicProjectionVisual({
    definition: target.animation,
    frameOrdinal: target.partOccurrence ? target.exposureFrameOrdinal : target.frameOrdinal,
    authoredFrameOrdinal: target.frameOrdinal,
    editMode: scope.editMode,
    internalTimeMs,
    timelineAuthoringActive: internal,
    instanceTransformOverrides: target.layer.flaGraphicInstanceTransformOverrides,
    instanceTextOverrides: target.layer.flaGraphicInstanceTextOverrides,
    instanceShapeOverrides:
      scope.editMode === 'definition'
        ? undefined
        : target.layer.flaGraphicInstanceShapeOverrides,
    draftMatrices: {},
  });
  const find = (nodes: readonly EvaluatedFlaGraphicNode[]): EvaluatedFlaGraphicNode | undefined => {
    for (const candidate of nodes) { if (JSON.stringify(candidate.path) === JSON.stringify(path)) return candidate; const child = find(candidate.children); if (child) return child; }
    return undefined;
  };
  const evaluatedMatrix = find(visual?.layers?.flatMap(layer => layer.nodes) ?? [])?.localTransform;
  const matrix = evaluatedMatrix ? unapplyFlaGraphicSubtreeViewBox(node, evaluatedMatrix) : node.localTransform;
  const decomposition = decomposeAffineMatrix(matrix);
  // Progressive disclosure: the shear field only appears for a sheared node, so
  // ordinary TRS nodes keep the historical five-field inspector.
  const skewFieldVisible = decomposition.skewXDeg !== undefined;
  // A base/instance matrix that is neither TRS-safe nor exactly decomposable
  // (e.g. near-singular sheared source data) keeps the historical Konva skew
  // composition so editing one field never silently drops its shear.
  const legacySkewComposition =
    !internal && !isAffineMatrixTimelineRepresentable(matrix);
  const editable = !target.layer.locked && flaGraphicNodeCanTransform(node) && (!internal || resolveFlaGraphicInternalAuthoringState({
    structure: target.animation.structure, frameOrdinal: target.frameOrdinal, nodePath: path, internalTimeMs: internalTimeMs ?? 0, timelineAuthoringActive: true,
  }).canEditTransform);

  const fallbackAssetId = node.type === 'opaque' ? node.fallbackAssetId : undefined;
  const fallbackAsset = fallbackAssetId
    ? snapshot?.project.assets.find(
        (candidate) => candidate.id === fallbackAssetId && candidate.kind === 'image',
      )
    : undefined;
  const svgText = fallbackAssetId
    ? getCachedFlaSvgAssetText(fallbackAssetId, fallbackAsset?.sha256)
    : undefined;
  const shapeEditInfo = target.partOccurrence ? null : resolveFlaGraphicNodeShapeInfo({
    target,
    editMode: scope.editMode,
    path,
    regionRef,
    svgText,
  });
  const activeRegion = shapeEditInfo?.activeRegion ?? null;
  const vertexHandles = activeRegion ? listFlaShapeRegionVertices(activeRegion) : [];
  const tweenStructure = target.animation.structure;
  const tweenTargetInfo =
    tweenStructure && activeRegion && !shapeEditInfo?.isExtractedSibling
      ? resolveFlaGraphicTimelineTarget(tweenStructure, target.frameOrdinal, path)
      : null;
  const shapeTween = tweenStructure && activeRegion && tweenTargetInfo?.trackId
    ? findFlaShapeTweenTrackForTarget(tweenStructure.shapeTweenTracks, {
        nodeTrackId: tweenTargetInfo.trackId,
        ownerKind: tweenTargetInfo.ownerKind,
        ...(tweenTargetInfo.ownerSymbolDefId
          ? { ownerSymbolDefId: tweenTargetInfo.ownerSymbolDefId }
          : {}),
        regionRef: activeRegion.regionRef,
        sourceFrameOrdinal: target.frameOrdinal,
        sourceNodePath: [...path],
      })
    : null;
  const tweenDurationMs = shapeTween
    ? shapeTween.endTimeMs - shapeTween.startTimeMs
    : 1000;
  /**
   * Direct endpoint style authoring (#1506 / #1489 entry): the Inspector exposes
   * the compatible interpolatable opacity / stroke-width channels of the *pose
   * that owns the current internal time*. A mid-tween time is not editable, so
   * an intermediate frame can never rewrite an endpoint.
   */
  const shapeTweenPose =
    shapeTween && internalTimeMs !== undefined
      ? resolveFlaShapeTweenPoseEdit(shapeTween, internalTimeMs)
      : null;
  const shapeTweenPoseEditable = shapeTweenPose === 'from' || shapeTweenPose === 'to';
  const shapeTweenPoseRegion =
    shapeTween && shapeTweenPoseEditable ? shapeTween[shapeTweenPose] : null;
  const shapeTweenPoseLabel = shapeTweenPose === 'to' ? '终点' : '起点';
  const pom = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 100);
  const shapeTweenPoseOpacityPercent = shapeTweenPoseRegion
    ? pom(shapeTweenPoseRegion.fill.opacity)
    : null;
  const shapeTweenPoseStrokeWidth = shapeTweenPoseRegion?.strokes[0]?.lineWidth ?? null;
  const canCreateTween = Boolean(
    internal &&
      activeRegion &&
      !shapeEditInfo?.isExtractedSibling &&
      tweenTargetInfo?.trackId &&
      !shapeTween &&
      !target.layer.locked,
  );
  const activeVertex =
    (selectedVertex
      ? vertexHandles.find(
          (candidate) =>
            candidate.contourIndex === selectedVertex.contourIndex &&
            candidate.commandIndex === selectedVertex.commandIndex &&
            candidate.pointKind === selectedVertex.pointKind,
        )
      : undefined) ??
    vertexHandles[0] ??
    null;

  const transformFields = [
    ['x', 'X', decomposition.tx],
    ['y', 'Y', decomposition.ty],
    ['scaleX', '缩放 X %', decomposition.scaleX * 100],
    ['scaleY', '缩放 Y %', decomposition.scaleY * 100],
    ['rotation', '旋转 °', decomposition.rotationDeg],
    ...(skewFieldVisible
      ? [['skew', '斜切 °', decomposition.skewXDeg ?? 0] as const]
      : []),
  ] as const;
  const transformFieldNames = transformFields.map(([name]) => name);
  const shapeTweenHints = shapeTween?.hints ?? [];
  const fromHintAnchors: ReturnType<typeof listFlaShapeTweenHintAnchors> = shapeTween
    ? listFlaShapeTweenHintAnchors(shapeTween.from)
    : [];
  const toHintAnchors: ReturnType<typeof listFlaShapeTweenHintAnchors> = shapeTween
    ? listFlaShapeTweenHintAnchors(shapeTween.to)
    : [];
  const hintAnchorValue = (location: FlaShapeTweenHintLocation): string =>
    JSON.stringify({
      contourIndex: location.contourIndex,
      segmentIndex: location.segmentIndex,
      t: location.t,
    });
  const hintAnchorOptions = (
    anchors: ReturnType<typeof listFlaShapeTweenHintAnchors>,
  ): readonly { readonly value: string; readonly label: string }[] =>
    anchors.map((anchor) => ({
      value: hintAnchorValue(anchor),
      label: `轮廓 ${anchor.contourIndex + 1} · (${anchor.x.toFixed(1)}, ${anchor.y.toFixed(1)})`,
    }));
  const fromHintOptions = hintAnchorOptions(fromHintAnchors);
  const toHintOptions = hintAnchorOptions(toHintAnchors);
  const resolvedFromHintAnchor =
    fromHintOptions.some((option) => option.value === fromHintAnchor)
      ? fromHintAnchor
      : fromHintOptions[0]?.value ?? '';
  const resolvedToHintAnchor =
    toHintOptions.some((option) => option.value === toHintAnchor)
      ? toHintAnchor
      : toHintOptions[0]?.value ?? '';

  const parseHintAnchorValue = (raw: string): FlaShapeTweenHintLocation | null => {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      const contourIndex = parsed?.contourIndex;
      const segmentIndex = parsed?.segmentIndex;
      const t = parsed?.t;
      if (
        typeof contourIndex !== 'number' ||
        !Number.isInteger(contourIndex) ||
        contourIndex < 0 ||
        typeof segmentIndex !== 'number' ||
        !Number.isInteger(segmentIndex) ||
        segmentIndex < 0 ||
        typeof t !== 'number' ||
        !Number.isFinite(t) ||
        t < 0 ||
        t > 1
      ) {
        return null;
      }
      return { contourIndex, segmentIndex, t };
    } catch {
      return null;
    }
  };

  const commit = (form: HTMLFormElement) => {
    if (!editable) return;
    const values = new FormData(form);
    const originals = transformFields.map(([, , value]) => value);
    const numbers = transformFieldNames.map((key, index) => {
      const raw = String(values.get(key) ?? '').trim();
      if (!raw && key === 'skew') return originals[index]!;
      const number = raw ? Number(raw) : NaN;
      return number === Number(originals[index]!.toFixed(3)) ? originals[index]! : number;
    });
    if (!numbers.every(Number.isFinite)) { setError('请输入有效数值。'); return; }
    const [x, y, scaleX, scaleY, rotation, skew = 0] = numbers as [number, number, number, number, number, number?];
    let next: { a: number; b: number; c: number; d: number; tx: number; ty: number };
    if (legacySkewComposition) {
      const konvaDecomposition = new Konva.Transform([
        matrix.a, matrix.b, matrix.c, matrix.d, matrix.tx, matrix.ty,
      ]).decompose();
      const transform = new Konva.Transform();
      transform.translate(x, y);
      transform.rotate(rotation * Math.PI / 180);
      transform.skew(konvaDecomposition.skewX, konvaDecomposition.skewY);
      transform.scale(scaleX / 100, scaleY / 100);
      const [a, b, c, d, tx, ty] = transform.getMatrix() as [number, number, number, number, number, number];
      next = { a, b, c, d, tx, ty };
    } else {
      next = composeAffineMatrix({
        tx: x,
        ty: y,
        rotationDeg: rotation,
        scaleX: scaleX / 100,
        scaleY: scaleY / 100,
        ...(skewFieldVisible || skew !== 0 ? { skewXDeg: skew } : {}),
      });
    }
    if (Object.keys(next).every(key => Math.abs(next[key as keyof typeof next] - matrix[key as keyof typeof matrix]) < 1e-9)) return;
    try {
      if (target.partOccurrence) {
        if (editorProjectStore.getSnapshot() !== snapshot || selectionStore.getStructuredEditScope() !== scope ||
          selectionStore.getSelectedStructuredNodePath() !== path) return;
        commitNestedCharacterPartGraphicTransform(target, path, next);
      } else if (scope.editMode === 'instance') layerStore.updateFlaGraphicInstanceTransform(target.layerId, target.frameOrdinal, path, next);
      else if (internal) layerStore.updateFlaGraphicTimelineKeyframeTransform(target.layerId, target.frameOrdinal, path, internalTimeMs ?? 0, next);
      else layerStore.updateFlaGraphicSharedDefinitionTransform(target.layerId, target.frameOrdinal, path, next);
      setError('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : '变换失败。'); }
  };

  const handleColorChange = (color: string) => {
    if (!activeRegion || target.layer.locked) return;
    try {
      layerStore.updateFlaGraphicShapeRegionFillColor({
        layerId: target.layerId,
        frameOrdinal: target.frameOrdinal,
        nodePath: path,
        regionRef: activeRegion.regionRef,
        mode: scope.editMode,
        color,
        svgText,
        ...(internalTimeMs !== undefined ? { internalTimeMs } : {}),
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '填充色修改失败。');
    }
  };

  const handleVertexAxisCommit = (axis: 'x' | 'y', rawValue: string) => {
    if (!activeRegion || !activeVertex || target.layer.locked) return;
    const numeric = Number(rawValue);
    if (!Number.isFinite(numeric)) {
      setError('请输入有效的顶点坐标。');
      return;
    }
    const nextX = axis === 'x' ? numeric : activeVertex.x;
    const nextY = axis === 'y' ? numeric : activeVertex.y;
    if (Math.abs(nextX - activeVertex.x) < 1e-6 && Math.abs(nextY - activeVertex.y) < 1e-6) {
      return;
    }
    try {
      layerStore.moveFlaGraphicShapeRegionVertex({
        layerId: target.layerId,
        frameOrdinal: target.frameOrdinal,
        nodePath: path,
        regionRef: activeRegion.regionRef,
        mode: scope.editMode,
        target: {
          contourIndex: activeVertex.contourIndex,
          commandIndex: activeVertex.commandIndex,
          pointKind: activeVertex.pointKind,
        },
        x: nextX,
        y: nextY,
        svgText,
        ...(internalTimeMs !== undefined ? { internalTimeMs } : {}),
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '顶点坐标修改失败。');
    }
  };

  const resolveTweenDurationMs = (raw: string): number | null => {
    const duration = Math.round(Number(raw));
    if (!Number.isFinite(duration) || duration <= 0) {
      setError('补间时长必须为正整数毫秒。');
      return null;
    }
    return duration;
  };

  const handleCreateShapeTween = () => {
    if (!activeRegion || !internal) return;
    const durationMs = resolveTweenDurationMs(tweenDurationInput);
    if (durationMs === null) return;
    try {
      layerStore.createFlaGraphicShapeTween({
        layerId: target.layerId,
        frameOrdinal: target.frameOrdinal,
        nodePath: path,
        regionRef: activeRegion.regionRef,
        mode: scope.editMode,
        svgText,
        startTimeMs: Math.max(0, Math.round(internalTimeMs ?? 0)),
        durationMs,
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '创建形状补间失败。');
    }
  };

  const handleShapeTweenDurationCommit = (raw: string) => {
    if (!shapeTween) return;
    const durationMs = resolveTweenDurationMs(raw);
    if (durationMs === null) return;
    try {
      layerStore.updateFlaGraphicShapeTween({
        layerId: target.layerId,
        tweenId: shapeTween.tweenId,
        endTimeMs: shapeTween.startTimeMs + durationMs,
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '修改补间时长失败。');
    }
  };

  const handleShapeTweenEasingChange = (easing: FlaShapeTweenEasing) => {
    if (!shapeTween) return;
    try {
      layerStore.updateFlaGraphicShapeTween({
        layerId: target.layerId,
        tweenId: shapeTween.tweenId,
        easing,
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '修改补间缓动失败。');
    }
  };

  const handleShapeTweenDelete = () => {
    if (!shapeTween) return;
    try {
      layerStore.deleteFlaGraphicShapeTween({
        layerId: target.layerId,
        tweenId: shapeTween.tweenId,
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '删除形状补间失败。');
    }
  };

  const handleShapeTweenFillOpacityCommit = (raw: string) => {
    if (!shapeTween || !shapeTweenPoseEditable || target.layer.locked) return;
    const percent = Number(raw);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      setError('请输入 0–100 的透明度。');
      return;
    }
    try {
      layerStore.updateFlaGraphicShapeRegionFillOpacity({
        layerId: target.layerId,
        frameOrdinal: target.frameOrdinal,
        nodePath: path,
        ...(activeRegion ? { regionRef: activeRegion.regionRef } : {}),
        mode: scope.editMode,
        opacity: Math.min(1, Math.max(0, percent / 100)),
        ...(svgText ? { svgText } : {}),
        ...(internalTimeMs !== undefined ? { internalTimeMs } : {}),
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '透明度修改失败。');
    }
  };

  const handleShapeTweenStrokeWidthCommit = (raw: string) => {
    if (!shapeTween || !shapeTweenPoseEditable || target.layer.locked) return;
    const lineWidth = Number(raw);
    if (!Number.isFinite(lineWidth) || lineWidth <= 0) {
      setError('请输入大于 0 的描边宽度。');
      return;
    }
    try {
      layerStore.updateFlaGraphicShapeRegionStrokeWidth({
        layerId: target.layerId,
        frameOrdinal: target.frameOrdinal,
        nodePath: path,
        ...(activeRegion ? { regionRef: activeRegion.regionRef } : {}),
        mode: scope.editMode,
        lineWidth,
        ...(svgText ? { svgText } : {}),
        ...(internalTimeMs !== undefined ? { internalTimeMs } : {}),
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '描边宽度修改失败。');
    }
  };

  const handleAddShapeTweenHint = () => {
    if (!shapeTween) return;
    const from = parseHintAnchorValue(resolvedFromHintAnchor);
    const to = parseHintAnchorValue(resolvedToHintAnchor);
    if (!from || !to) {
      setError('请选择有效的提示点位置。');
      return;
    }
    try {
      layerStore.addFlaGraphicShapeTweenHint({
        layerId: target.layerId,
        tweenId: shapeTween.tweenId,
        from,
        to,
      });
      setHintFormOpen(false);
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '添加形状提示点失败。');
    }
  };

  const handleShapeTweenHintChange = (
    hintId: string,
    side: 'from' | 'to',
    raw: string,
  ) => {
    if (!shapeTween) return;
    const location = parseHintAnchorValue(raw);
    if (!location) {
      setError('请选择有效的提示点位置。');
      return;
    }
    try {
      layerStore.updateFlaGraphicShapeTweenHint({
        layerId: target.layerId,
        tweenId: shapeTween.tweenId,
        hintId,
        ...(side === 'from' ? { from: location } : { to: location }),
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '修改形状提示点失败。');
    }
  };

  const handleRemoveShapeTweenHint = (hintId: string) => {
    if (!shapeTween) return;
    try {
      layerStore.removeFlaGraphicShapeTweenHint({
        layerId: target.layerId,
        tweenId: shapeTween.tweenId,
        hintId,
      });
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '删除形状提示点失败。');
    }
  };

  const renderHintOptions = (
    options: readonly { readonly value: string; readonly label: string }[],
    current: string,
  ): React.JSX.Element => (
    <>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
      {options.some((option) => option.value === current) ? null : (
        <option value={current}>当前位置</option>
      )}
    </>
  );

  return <div className="fla-child-transform-wrap">
    {textValue !== undefined ? (
      <label>
        文字
        <textarea
          key={JSON.stringify([target.key, target.frameOrdinal, path, textValue])}
          defaultValue={textValue}
          disabled={target.layer.locked}
          maxLength={FLA_STATIC_TEXT_LIMITS.maxCharsPerText}
          onBlur={event => {
            try {
              layerStore.updateFlaGraphicInstanceText(target.layerId, target.frameOrdinal, path, event.currentTarget.value);
              setError('');
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : '替换文字失败。');
            }
          }}
        />
      </label>
    ) : null}
    <form className="fla-child-transform" data-testid="fla-child-transform" key={`${target.key}:${JSON.stringify(path)}:${JSON.stringify(matrix)}`}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault(); event.stopPropagation();
        const transition = resolveFlaGraphicExitScopeTransition(target.frame, scope.path, target.animation.structure);
        const canPop = Boolean(transition.nextScopePath && scope.path.length > (target.partOccurrence?.rootPath.length ?? 0));
        selectionStore.setStructuredEditScope(canPop ? { ...scope, path: transition.nextScopePath! } : null);
        selectionStore.setSelectedStructuredNodePath(canPop ? transition.nextSelectedNodePath : null);
      }}
      onSubmit={event => { event.preventDefault(); commit(event.currentTarget); }}
      onBlur={event => { if (event.target instanceof HTMLInputElement) commit(event.currentTarget); }}>
      <fieldset disabled={!editable}>
        {transformFields.map(([name, label, value]) =>
          <label key={name}>{label}<input aria-label={label} name={name} type="number" step="any" defaultValue={Number(value.toFixed(3))} /></label>)}
      </fieldset>
    </form>
    {activeRegion && !target.layer.locked ? (
      <div className="fla-shape-vector-panel" data-testid="fla-shape-vector-panel">
        {shapeEditInfo?.hasUnrenderableResidue ? (
          <p className="fla-subtree-note">
            当前形状包含位图填充或受保护的复杂绘制残留，暂不支持拆区或内部矢量编辑；请选择更外层组合。
          </p>
        ) : (
          <div className="fla-shape-vector-row">
            {activeRegion.fill.kind === 'solid' && activeRegion.fill.color ? (
              <label className="fla-shape-color-field">
                <span>区域填充色</span>
                <input
                  aria-label="区域填充色"
                  data-testid="fla-shape-region-fill-color"
                  type="color"
                  value={activeRegion.fill.color}
                  onChange={(event) => handleColorChange(event.target.value)}
                />
              </label>
            ) : (
              <span className="fla-subtree-note">当前区域为非纯色填充，填充暂保持只读。</span>
            )}
            <button
              type="button"
              className="fla-subtree-stage-button"
              data-testid="fla-shape-vertex-edit-toggle"
              aria-pressed={vertexEditActive}
              disabled={activeRegion.fill.kind === 'preserved' || vertexHandles.length === 0}
              onClick={() => selectionStore.setFlaShapeVertexEditActive(!vertexEditActive)}
            >
              {vertexEditActive ? '完成路径顶点' : '编辑路径顶点'}
            </button>
          </div>
        )}
        {!shapeEditInfo?.hasUnrenderableResidue && internal && !shapeEditInfo?.isExtractedSibling && activeRegion ? (
          <div className="fla-shape-tween-row" data-testid="fla-shape-tween-row">
            {shapeTween ? (
              <>
                <output data-testid="fla-shape-tween-range">
                  形状补间 {shapeTween.startTimeMs}–{shapeTween.endTimeMs} ms
                </output>
                <label>
                  <span>时长</span>
                  <input
                    aria-label="形状补间时长"
                    data-testid="fla-shape-tween-duration"
                    key={`${shapeTween.tweenId}:${tweenDurationMs}`}
                    min={1}
                    step={1}
                    type="number"
                    defaultValue={tweenDurationMs}
                    onChange={(event) => setTweenDurationInput(event.currentTarget.value)}
                    onBlur={(event) => handleShapeTweenDurationCommit(event.currentTarget.value)}
                  />
                </label>
                <select
                  aria-label="形状补间缓动"
                  data-testid="fla-shape-tween-easing"
                  value={shapeTween.easing}
                  onChange={(event) =>
                    handleShapeTweenEasingChange(event.currentTarget.value as FlaShapeTweenEasing)
                  }
                >
                  <option value="linear">线性</option>
                  <option value="ease">平滑</option>
                  <option value="hold">保持</option>
                </select>
                <button
                  type="button"
                  className="fla-subtree-stage-button"
                  data-testid="fla-shape-tween-delete"
                  onClick={handleShapeTweenDelete}
                >
                  删除补间
                </button>
                {!!shapeTween.invalidatedHintIds?.length && <output data-testid="fla-invalidated-hints">
                  这些提示点已失效：{shapeTween.invalidatedHintIds.join('、')}。其余提示点保留。
                </output>}
                <span className="fla-subtree-note">拖到起点或终点可编辑姿态；提示点模式显示相邻作者帧和可拖动的轨迹控制柄。</span>
                <div
                  className="fla-shape-vector-row"
                  data-testid="fla-shape-tween-style-row"
                >
                  <label>
                    <span>透明度 %（{shapeTweenPoseLabel}）</span>
                    <input
                      aria-label="形状补间起终姿态透明度"
                      data-testid="fla-shape-tween-fill-opacity"
                      disabled={
                        !shapeTweenPoseEditable ||
                        shapeTweenPoseRegion?.fill.kind !== 'solid' ||
                        target.layer.locked
                      }
                      key={`tween-opacity:${shapeTween.tweenId}:${shapeTweenPose ?? 'mid'}:${shapeTweenPoseOpacityPercent ?? ''}`}
                      max={100}
                      min={0}
                      step={1}
                      type="number"
                      defaultValue={shapeTweenPoseOpacityPercent ?? 100}
                      onBlur={(event) =>
                        handleShapeTweenFillOpacityCommit(event.currentTarget.value)
                      }
                    />
                  </label>
                  <label>
                    <span>描边宽度（{shapeTweenPoseLabel}）</span>
                    <input
                      aria-label="形状补间起终姿态描边宽度"
                      data-testid="fla-shape-tween-stroke-width"
                      disabled={
                        !shapeTweenPoseEditable ||
                        shapeTweenPoseStrokeWidth === null ||
                        target.layer.locked
                      }
                      key={`tween-stroke:${shapeTween.tweenId}:${shapeTweenPose ?? 'mid'}:${shapeTweenPoseStrokeWidth ?? ''}`}
                      max={10000}
                      min={0.01}
                      step="any"
                      type="number"
                      defaultValue={shapeTweenPoseStrokeWidth ?? ''}
                      onBlur={(event) =>
                        handleShapeTweenStrokeWidthCommit(event.currentTarget.value)
                      }
                    />
                  </label>
                  {!shapeTweenPoseEditable ? (
                    <span className="fla-subtree-note">
                      补间区间内不能直接编辑端点样式，请拖到起点或终点后再编辑。
                    </span>
                  ) : shapeTweenPoseRegion?.fill.kind !== 'solid' ? (
                    <span className="fla-subtree-note">
                      当前姿态为非纯色填充，透明度暂保持只读。
                    </span>
                  ) : shapeTweenPoseStrokeWidth === null ? (
                    <span className="fla-subtree-note">
                      当前姿态没有可统一编辑的描边，宽度暂保持只读。
                    </span>
                  ) : null}
                </div>
                <div className="fla-shape-tween-hints" data-testid="fla-shape-tween-hints">
                  <div className="fla-shape-vector-row">
                    <output data-testid="fla-shape-tween-hint-count">
                      {shapeTweenHints.length > 0
                        ? `提示点 ${shapeTweenHints.length} 个`
                        : '未设置提示点'}
                    </output>
                    <button
                      type="button"
                      className="fla-subtree-stage-button"
                      data-testid="fla-shape-tween-hint-add"
                      aria-expanded={hintFormOpen}
                      disabled={
                        fromHintOptions.length === 0 ||
                        toHintOptions.length === 0 ||
                        shapeTweenHints.length >= FLA_SHAPE_TWEEN_MAX_HINTS
                      }
                      onClick={() => setHintFormOpen((open) => !open)}
                    >
                      {hintFormOpen ? '收起提示点' : '添加提示点'}
                    </button>
                    <button
                      type="button"
                      className="fla-subtree-stage-button"
                      data-testid="fla-shape-tween-hint-canvas-toggle"
                      aria-pressed={shapeTweenHintEditActive}
                      disabled={shapeTweenHints.length >= FLA_SHAPE_TWEEN_MAX_HINTS}
                      onClick={() =>
                        selectionStore.setFlaShapeTweenHintEditActive(
                          !shapeTweenHintEditActive,
                        )
                      }
                    >
                      {shapeTweenHintEditActive ? '完成画布提示点' : '画布提示点'}
                    </button>
                  </div>
                  {shapeTweenHintEditActive ? (
                    <p className="fla-subtree-note">
                      在补间起点姿态点选一个轮廓顶点，再切到终点姿态点选对应顶点即可创建提示点；拖动标记可调整对应端点。
                    </p>
                  ) : null}
                  {hintFormOpen ? (
                    <div
                      className="fla-shape-vector-row"
                      data-testid="fla-shape-tween-hint-form"
                    >
                      <label>
                        <span>起点</span>
                        <select
                          aria-label="提示点起点"
                          data-testid="fla-shape-tween-hint-from"
                          value={resolvedFromHintAnchor}
                          onChange={(event) => setFromHintAnchor(event.currentTarget.value)}
                        >
                          {renderHintOptions(fromHintOptions, resolvedFromHintAnchor)}
                        </select>
                      </label>
                      <label>
                        <span>终点</span>
                        <select
                          aria-label="提示点终点"
                          data-testid="fla-shape-tween-hint-to"
                          value={resolvedToHintAnchor}
                          onChange={(event) => setToHintAnchor(event.currentTarget.value)}
                        >
                          {renderHintOptions(toHintOptions, resolvedToHintAnchor)}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="fla-subtree-stage-button"
                        data-testid="fla-shape-tween-hint-confirm"
                        onClick={handleAddShapeTweenHint}
                      >
                        确认添加
                      </button>
                    </div>
                  ) : null}
                  {shapeTweenHints.map((hint, index) => {
                    const fromValue = hintAnchorValue(hint.from);
                    const toValue = hintAnchorValue(hint.to);
                    return (
                      <div
                        className="fla-shape-vector-row"
                        key={hint.hintId}
                        data-testid="fla-shape-tween-hint-row"
                      >
                        <label>
                          <span>起点</span>
                          <select
                            aria-label={`提示点起点 ${index + 1}`}
                            value={fromValue}
                            onChange={(event) =>
                              handleShapeTweenHintChange(
                                hint.hintId,
                                'from',
                                event.currentTarget.value,
                              )
                            }
                          >
                            {renderHintOptions(fromHintOptions, fromValue)}
                          </select>
                        </label>
                        <label>
                          <span>终点</span>
                          <select
                            aria-label={`提示点终点 ${index + 1}`}
                            value={toValue}
                            onChange={(event) =>
                              handleShapeTweenHintChange(
                                hint.hintId,
                                'to',
                                event.currentTarget.value,
                              )
                            }
                          >
                            {renderHintOptions(toHintOptions, toValue)}
                          </select>
                        </label>
                        <button
                          type="button"
                          className="fla-subtree-stage-button"
                          data-testid="fla-shape-tween-hint-delete"
                          aria-label={`删除提示点 ${index + 1}`}
                          onClick={() => handleRemoveShapeTweenHint(hint.hintId)}
                        >
                          删除
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            ) : tweenTargetInfo?.trackId ? (
              <>
                <label>
                  <span>时长</span>
                  <input
                    aria-label="形状补间时长"
                    data-testid="fla-shape-tween-duration"
                    min={1}
                    step={1}
                    type="number"
                    value={tweenDurationInput}
                    onChange={(event) => setTweenDurationInput(event.currentTarget.value)}
                  />
                </label>
                <button
                  type="button"
                  className="fla-subtree-stage-button"
                  data-testid="fla-shape-tween-create"
                  disabled={!canCreateTween}
                  onClick={handleCreateShapeTween}
                >
                  创建形状补间
                </button>
              </>
            ) : (
              <span className="fla-subtree-note">
                当前形状节点缺少稳定的跨帧身份，暂不支持形状补间。
              </span>
            )}
          </div>
        ) : null}
        {!shapeEditInfo?.hasUnrenderableResidue && vertexEditActive && activeVertex ? (
          <div className="fla-shape-vertex-fields" key={`${activeVertex.contourIndex}:${activeVertex.commandIndex}:${activeVertex.pointKind}:${activeVertex.x}:${activeVertex.y}`}>
            <label>
              <span>顶点 X</span>
              <input
                aria-label="顶点 X"
                data-testid="fla-shape-vertex-x"
                type="number"
                step="any"
                defaultValue={Number(activeVertex.x.toFixed(3))}
                onBlur={(event) => handleVertexAxisCommit('x', event.currentTarget.value)}
              />
            </label>
            <label>
              <span>顶点 Y</span>
              <input
                aria-label="顶点 Y"
                data-testid="fla-shape-vertex-y"
                type="number"
                step="any"
                defaultValue={Number(activeVertex.y.toFixed(3))}
                onBlur={(event) => handleVertexAxisCommit('y', event.currentTarget.value)}
              />
            </label>
          </div>
        ) : null}
      </div>
    ) : null}
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}
