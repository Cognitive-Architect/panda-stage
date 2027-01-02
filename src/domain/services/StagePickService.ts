import {
  invertAffineMatrix,
  multiplyAffineMatrices,
  projectAffinePoint,
  type AffineMatrix2D,
} from '../../shared/affine-matrix';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import type { Point } from '../geometry/viewportTransform';
import { canInsertLayerRootMotion, findLayerMotionGraphic, layerRootMotionClip, rootMotionLocalPivot } from '../layer-animation';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { composeAffineMatrix } from '../models/flaGraphicTimeline';
import type { Layer, Project, Shot } from '../models';
import { evaluateExportShotAtTime } from '../selectors/formalShotFrame';
import { editorialClock, editorialView } from '../selectors/editorialClock';
import {
  resolveLayerVisualParts,
  visualHeadGroupRenderTransform,
  visualPartRenderTransform,
  type LayerVisualParts,
} from '../selectors/visualParts';
import { compareCameraDrawingLayers, prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { frameIndexForTimeMs } from '../timeline/frame-grid';

export interface StagePickOccurrenceLocation {
  readonly sequenceId: string;
  readonly occurrenceId: string;
}

export interface StagePickOccurrence extends StagePickOccurrenceLocation {
  readonly index: number;
  readonly takeId?: string;
  readonly sourceInMs: number;
  readonly sourceOutMs: number;
  readonly rate: number;
  readonly reverse: boolean;
}

export type StagePickBlockedReason =
  | 'background'
  | 'locked'
  | 'missing-asset'
  | 'parent-space-unavailable'
  | 'unsupported-root-motion';

const STAGE_PICK_BLOCKED_META: Record<
  StagePickBlockedReason,
  { readonly hardBlocked: boolean; readonly label: string; readonly reason: string }
> = {
  background: { hardBlocked: true, label: '背景', reason: '背景图层不可移动或打键。' },
  locked: { hardBlocked: true, label: '已锁定', reason: '图层已锁定，请先解锁或改选可编辑层。' },
  'missing-asset': { hardBlocked: true, label: '缺素材', reason: '素材缺失或异常，请先补齐素材或改选其他层。' },
  'parent-space-unavailable': { hardBlocked: true, label: '父级异常', reason: '父级坐标不可用，请先核对父级绑定。' },
  'unsupported-root-motion': { hardBlocked: false, label: '不支持根关键帧', reason: '当前图层不支持原生根关键帧。' },
};

export function formatStagePickBlockedLabel(reasons: readonly StagePickBlockedReason[]): string {
  const firstHard = reasons.find((reason) => STAGE_PICK_BLOCKED_META[reason].hardBlocked);
  const chosen = firstHard ?? reasons[0];
  return chosen ? STAGE_PICK_BLOCKED_META[chosen].label : '不可直接编辑';
}

export interface StagePickEditOption {
  readonly command: 'layer.keyframe.place-points' | 'layer.keyframe.upsert' | 'layer.transform' | 'character.bone.keyframe' | 'layer.unlock';
  readonly enabled: boolean;
  readonly reason?: string;
}

export interface StagePickAlternative {
  readonly layerId: string;
  readonly name: string;
  readonly relation: 'same-spot' | 'parent' | 'other';
}

export interface StageLayerTargetDescription {
  readonly shotId: string;
  readonly layerId: string;
  readonly name: string;
  readonly zIndex: number;
  readonly effectiveDepth: number | null;
  readonly cameraSpace: 'world' | 'screen';
  readonly timeMs: number;
  readonly frame: number;
  readonly duplicateNameCount: number;
  readonly occurrence?: StagePickOccurrence;
  readonly parentLayerId: string | null;
  readonly parentSpaceUnavailable: boolean;
  readonly flipX: boolean;
  readonly worldMatrix: AffineMatrix2D;
  readonly displayMatrix: AffineMatrix2D;
  readonly parentSpace: AffineMatrix2D | null;
  readonly editablePivot: {
    readonly local: Point;
    readonly world: Point;
    readonly stage: Point;
  };
  readonly editable: boolean;
  readonly blockedReasons: StagePickBlockedReason[];
  readonly missingAssetIds: string[];
  readonly availableEdits: StagePickEditOption[];
  readonly editableAlternatives: StagePickAlternative[];
}

export interface StagePickStackResult {
  readonly shotId: string;
  readonly timeMs: number;
  readonly frame: number;
  readonly point: Point;
  readonly throughCamera: boolean;
  readonly occurrence?: StagePickOccurrence;
  readonly items: StageLayerTargetDescription[];
}

export interface StagePickToken {
  readonly projectId: string;
  readonly instanceId: number;
  readonly shotId: string;
  readonly layerId: string;
  readonly timeMs: number;
  readonly sequenceId?: string;
  readonly occurrenceId?: string;
  readonly takeId?: string;
  readonly throughCamera: boolean;
}

export type StagePickVerifyReason =
  | 'project-changed'
  | 'instance-changed'
  | 'shot-changed'
  | 'target-changed'
  | 'sequence-changed'
  | 'occurrence-changed'
  | 'take-changed'
  | 'frame-changed'
  | 'camera-mode-changed'
  | 'layer-missing';

export function stagePickTakeId(project: Project, shotId: string, occurrence?: Pick<StagePickOccurrence, 'takeId'>) {
  return occurrence?.takeId ?? project.shotTakes?.find(set => set.shotId === shotId)?.activeId;
}

/** Build a stable StagePickToken for automation queries and stale-target verification. */
export function buildStagePickToken(input: {
  readonly project: Project;
  readonly instanceId: number;
  readonly shotId: string;
  readonly layerId: string;
  readonly timeMs: number;
  readonly throughCamera: boolean;
  readonly occurrence?: Pick<StagePickOccurrence, 'sequenceId' | 'occurrenceId' | 'takeId'>;
}): StagePickToken {
  const takeId = stagePickTakeId(input.project, input.shotId, input.occurrence);
  return {
    projectId: input.project.id,
    instanceId: input.instanceId,
    shotId: input.shotId,
    layerId: input.layerId,
    timeMs: input.timeMs,
    ...(input.occurrence ? {
      sequenceId: input.occurrence.sequenceId,
      occurrenceId: input.occurrence.occurrenceId,
    } : {}),
    ...(takeId ? { takeId } : {}),
    throughCamera: input.throughCamera,
  };
}

export type StagePickVerifyResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: StagePickVerifyReason };

export function konvaTransformToMatrix(transform: {
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  skewX?: number;
}): AffineMatrix2D {
  const placed = composeAffineMatrix({
    tx: transform.x,
    ty: transform.y,
    rotationDeg: transform.rotation,
    scaleX: 1,
    scaleY: 1,
  });
  const skew = transform.skewX
    ? { a: 1, b: 0, c: transform.skewX, d: 1, tx: 0, ty: 0 }
    : undefined;
  const scaled: AffineMatrix2D = {
    a: transform.scaleX,
    b: 0,
    c: 0,
    d: transform.scaleY,
    tx: 0,
    ty: 0,
  };
  const centered: AffineMatrix2D = {
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    tx: -transform.offsetX,
    ty: -transform.offsetY,
  };
  const skewed = skew ? multiplyAffineMatrices(placed, skew) : placed;
  return multiplyAffineMatrices(multiplyAffineMatrices(skewed, scaled), centered);
}

function pointInRect(point: Point, rect: { x: number; y: number; width: number; height: number }): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

/** List all active non-gap occurrences of `shotId` in the project's active editorial sequence. */
export function listShotOccurrences(project: Project, shotId: string): StagePickOccurrence[] {
  const sequenceId = project.activeEditorialSequenceId;
  if (!sequenceId) return [];
  try {
    const takeSet = project.shotTakes?.find((row) => row.shotId === shotId);
    return editorialClock(editorialView(project, sequenceId)).spans.flatMap((span) => {
      const occ = span.occurrence;
      if (!occ || occ.exchange?.gap || span.shot.id !== shotId) return [];
      const takeId = occ.takeId ?? takeSet?.activeId;
      return [{
        sequenceId,
        occurrenceId: occ.id,
        index: span.index + 1,
        ...(takeId ? { takeId } : {}),
        sourceInMs: span.sourceInMs,
        sourceOutMs: span.sourceOutMs,
        rate: span.rate,
        reverse: span.reverse,
      }];
    });
  } catch {
    return [];
  }
}

/**
 * Scope represented by the ordinary editing canvas. Multiple appearances
 * sharing its active Take remain ambiguous, not independently editable.
 * The key changes when the active sequence, Take or represented source ranges
 * change; unrelated clips or their output order do not invalidate selection.
 */
export function stagePickEditingScope(project: Project, shotId: string) {
  const takeId = stagePickTakeId(project, shotId) ?? null;
  const occurrences = listShotOccurrences(project, shotId).filter(row => (row.takeId ?? null) === takeId);
  const sequenceId = project.activeEditorialSequenceId ?? null;
  const key = JSON.stringify([sequenceId, takeId, occurrences.map(row =>
    [row.occurrenceId, row.sourceInMs, row.sourceOutMs, row.rate, row.reverse]).sort()]);
  return { takeId, sequenceId, occurrences, key };
}

/** Source canvas selection never resolves one appearance of a repeated Take.
 * A unique appearance additionally needs the current source frame in range. */
export function stagePickSelectionLocation(project: Project, shotId: string, timeMs: number) {
  const scope = stagePickEditingScope(project, shotId);
  const occurrence = scope.occurrences.length === 1 ? scope.occurrences[0] : undefined;
  const represented = occurrence && timeMs >= occurrence.sourceInMs && timeMs < occurrence.sourceOutMs ? occurrence : undefined;
  return { ...scope, represented, occurrenceStatus: represented ? 'unique' as const :
    scope.occurrences.length > 1 ? 'ambiguous' as const : 'source-only' as const };
}

/** The existing ordinary group-selection contract uses actual evaluated
 * foreground visibility and opacity at the selected shot-local time.
 * This is not a compositor/occlusion proof. */
export function stagePickGroupCandidates(project: Project, shot: Shot, timeMs: number) {
  return evaluateShotAtTime(shot, timeMs, project).layers.filter(layer =>
    layer.id !== shot.backgroundLayerId && layer.visible && layer.opacity > 0);
}

/** Return the single unambiguous active occurrence of `shotId`, or undefined when none or multiple exist. */
export function uniqueActiveOccurrence(project: Project, shotId: string): StagePickOccurrence | undefined {
  const matches = listShotOccurrences(project, shotId);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Resolve one explicit Shot or Sequence occurrence; never fall back to another appearance of the same source Shot. */
export function resolveStagePickOccurrence(
  project: Project,
  shotId: string,
  location?: Partial<StagePickOccurrenceLocation>,
): { readonly shot: Shot; readonly occurrence?: StagePickOccurrence } {
  if (location?.sequenceId || location?.occurrenceId) {
    if (!location.sequenceId || !location.occurrenceId) {
      throw new Error('需要同时指定序列与出镜编号，才能定位这次出场。');
    }
    const sequence = project.editorialSequences?.find((row) => row.id === location.sequenceId);
    if (!sequence) {
      throw new Error('找不到指定的剪辑序列。');
    }
    const span = editorialClock(editorialView(project, sequence.id)).spans.find(
      (row) => row.occurrence?.id === location.occurrenceId,
    );
    if (!span?.occurrence || span.occurrence.exchange?.gap || span.shot.id !== shotId) {
      throw new Error('指定出镜不存在或与镜头不符；未回退到同源镜头的另一次出场。');
    }
    const takeSet = project.shotTakes?.find((row) => row.shotId === shotId);
    if (span.occurrence.takeId && !takeSet?.takes.some((take) => take.id === span.occurrence!.takeId)) {
      throw new Error('指定出镜所引用的演法已不存在。');
    }
    const takeId = span.occurrence.takeId ?? takeSet?.activeId;
    return {
      shot: span.shot,
      occurrence: {
        sequenceId: sequence.id,
        occurrenceId: span.occurrence.id,
        index: span.index + 1,
        ...(takeId ? { takeId } : {}),
        sourceInMs: span.sourceInMs,
        sourceOutMs: span.sourceOutMs,
        rate: span.rate,
        reverse: span.reverse,
      },
    };
  }
  const shot = project.shots.find((row) => row.id === shotId);
  if (!shot) {
    throw new Error('找不到指定镜头。');
  }
  return { shot };
}

function validatePickTime(shot: Shot, occurrence: StagePickOccurrence | undefined, timeMs: number): void {
  if (!Number.isFinite(timeMs) || timeMs < 0 || timeMs > shot.durationMs) {
    throw new Error('点选时间不在镜头范围内。');
  }
  if (occurrence && (timeMs < occurrence.sourceInMs || timeMs >= occurrence.sourceOutMs)) {
    throw new Error('点选时间不在指定出镜的裁切范围内。');
  }
}

function collectMissingAssetIds(project: Project, layer: Layer, visual: LayerVisualParts): string[] {
  const assets = new Map(project.assets.map((asset) => [asset.id, asset]));
  const missing = new Set<string>();
  const checkAsset = (assetId: string | undefined) => {
    if (!assetId) return;
    const asset = assets.get(assetId);
    if (!asset || asset.metadata?.status === 'error') {
      missing.add(assetId);
    }
  };
  const source = layer.source;
  if (source.kind === 'asset') {
    checkAsset(source.assetId);
  } else if (source.kind === 'character') {
    const character = project.characters.find((row) => row.id === source.characterId);
    if (!character) {
      missing.add(source.characterId);
    } else {
      for (const req of visual.resources.required) {
        checkAsset(req.assetId);
      }
    }
  } else if (source.kind === 'animation') {
    if (!project.animations.some((row) => row.id === source.animationId)) {
      missing.add(source.animationId);
    }
  }
  return [...missing];
}

function computeBlockedReasons(
  project: Project,
  shot: Shot,
  layer: Layer,
  evaluated: EvaluatedLayer,
  missingAssetIds: readonly string[],
): StagePickBlockedReason[] {
  const reasons: StagePickBlockedReason[] = [];
  if (layer.id === shot.backgroundLayerId) reasons.push('background');
  if (layer.locked) reasons.push('locked');
  if (missingAssetIds.length > 0) reasons.push('missing-asset');
  if (evaluated.parentSpaceUnavailable) reasons.push('parent-space-unavailable');
  if (
    layer.id !== shot.backgroundLayerId &&
    !canInsertLayerRootMotion(shot, layer) &&
    !findLayerMotionGraphic(project, layer)
  ) {
    reasons.push('unsupported-root-motion');
  }
  return reasons;
}

function isEditableFromReasons(reasons: readonly StagePickBlockedReason[]): boolean {
  return reasons.every((reason) => !STAGE_PICK_BLOCKED_META[reason].hardBlocked);
}

function buildAvailableEdits(
  project: Project,
  layer: Layer,
  evaluated: EvaluatedLayer,
  blockedReasons: readonly StagePickBlockedReason[],
): StagePickEditOption[] {
  const firstHard = blockedReasons.find((reason) => STAGE_PICK_BLOCKED_META[reason].hardBlocked);
  const hardBlocked = Boolean(firstHard);
  const isScreenSpace = evaluated.effectiveCameraSpace === 'screen';
  const canKey = !hardBlocked && !blockedReasons.includes('unsupported-root-motion');
  const canPlacePoints = canKey && !isScreenSpace;
  const keyReason = firstHard
    ? STAGE_PICK_BLOCKED_META[firstHard].reason
    : blockedReasons.includes('unsupported-root-motion')
      ? STAGE_PICK_BLOCKED_META['unsupported-root-motion'].reason
      : undefined;
  const placeReason = keyReason ?? (isScreenSpace ? '屏幕空间图层暂不支持按世界接触点落点。' : undefined);
  const hardReason = firstHard ? STAGE_PICK_BLOCKED_META[firstHard].reason : undefined;
  const edits: StagePickEditOption[] = [
    { command: 'layer.keyframe.place-points', enabled: canPlacePoints, ...(canPlacePoints ? {} : { reason: placeReason }) },
    { command: 'layer.keyframe.upsert', enabled: canKey, ...(canKey ? {} : { reason: keyReason }) },
    { command: 'layer.transform', enabled: !hardBlocked, ...(hardBlocked ? { reason: hardReason } : {}) },
  ];
  const source = layer.source;
  if (source.kind === 'character') {
    const character = project.characters.find((row) => row.id === source.characterId);
    if (character?.mode === 'adaptive-parts' && character.bones?.length) {
      edits.push({
        command: 'character.bone.keyframe',
        enabled: !hardBlocked,
        ...(hardBlocked ? { reason: hardReason } : {}),
      });
    }
  }
  if (layer.locked) {
    edits.push({ command: 'layer.unlock', enabled: true });
  }
  return edits;
}

function collectEditableAlternatives(
  shot: Shot,
  targetLayerId: string,
  activeParentId: string | undefined,
  sameSpotEditableIds: readonly string[],
  editableById: ReadonlyMap<string, boolean>,
): StagePickAlternative[] {
  const seen = new Set<string>([targetLayerId]);
  const out: StagePickAlternative[] = [];
  const push = (layerId: string, relation: StagePickAlternative['relation']) => {
    if (seen.has(layerId) || !editableById.get(layerId)) return;
    const layer = shot.layers.find((row) => row.id === layerId);
    if (!layer) return;
    seen.add(layerId);
    out.push({ layerId, name: layer.name, relation });
  };
  for (const id of sameSpotEditableIds) push(id, 'same-spot');
  if (activeParentId) push(activeParentId, 'parent');
  for (const layer of shot.layers) {
    if (out.length >= 8) break;
    if (layer.id !== shot.backgroundLayerId) push(layer.id, 'other');
  }
  return out;
}

export function hitTestEvaluatedLayer(
  point: Point,
  displayMatrix: AffineMatrix2D,
  visual: LayerVisualParts,
  accept?: (part: LayerVisualParts['parts'][number], uv: Point) => boolean,
): boolean {
  const headPartIds = new Set(visual.headGroup?.partIds ?? []);
  const headMatrix = visual.headGroup
    ? konvaTransformToMatrix(visualHeadGroupRenderTransform(visual.headGroup))
    : undefined;
  let testedAnyPart = false;
  for (const part of visual.parts) {
    if (part.visible === false || (part.opacity ?? 1) <= 0) continue;
    const rect = part.imageTransform
      ? part.localRect
      : { x: 0, y: 0, width: part.localRect.width, height: part.localRect.height };
    if (rect.width <= 0 || rect.height <= 0) continue;
    testedAnyPart = true;
    const partLocal = konvaTransformToMatrix(visualPartRenderTransform(part));
    const inLayer = headMatrix && headPartIds.has(part.partId)
      ? multiplyAffineMatrices(headMatrix, partLocal)
      : partLocal;
    const partDisplay = multiplyAffineMatrices(displayMatrix, inLayer);
    const inverse = invertAffineMatrix(partDisplay);
    if (!inverse) continue;
    const local = projectAffinePoint(inverse, point);
    if (pointInRect(local, rect) && (!accept || accept(part, {
      x: (local.x - rect.x) / rect.width,
      y: (local.y - rect.y) / rect.height,
    }))) return true;
  }
  if (!testedAnyPart) {
    const inverse = invertAffineMatrix(displayMatrix);
    return inverse ? pointInRect(projectAffinePoint(inverse, point), visual.combinedLocalBounds) : false;
  }
  return false;
}

function collectShotEvaluations(
  project: Project, shot: Shot, timeMs: number, throughCamera: boolean,
  exportFrame?: { graphicFrameTimeMs: number; occurrenceId?: string },
) {
  const camera = throughCamera ? prepareShotCamera(project, shot, 'static')(exportFrame?.graphicFrameTimeMs ?? timeMs) : undefined;
  const evaluatedShot = exportFrame
    ? evaluateExportShotAtTime(project, shot, timeMs, undefined, undefined, undefined, undefined, exportFrame.occurrenceId)
    : evaluateShotAtTime(shot, timeMs, project);
  const layerById = new Map(shot.layers.map((row) => [row.id, row]));
  const nameCounts = new Map<string, number>();
  for (const row of shot.layers) {
    nameCounts.set(row.name, (nameCounts.get(row.name) ?? 0) + 1);
  }
  const visualsById = new Map<string, LayerVisualParts>();
  const editableById = new Map<string, boolean>();
  const missingById = new Map<string, string[]>();
  const blockedById = new Map<string, StagePickBlockedReason[]>();
  for (const pose of evaluatedShot.layers) {
    const layer = layerById.get(pose.id);
    if (!layer) continue;
    const visual = resolveLayerVisualParts(project, shot, pose, timeMs);
    const missing = collectMissingAssetIds(project, layer, visual);
    const blocked = computeBlockedReasons(project, shot, layer, pose, missing);
    visualsById.set(pose.id, visual);
    missingById.set(pose.id, missing);
    blockedById.set(pose.id, blocked);
    editableById.set(pose.id, isEditableFromReasons(blocked));
  }
  return { camera, evaluatedShot, layerById, nameCounts, visualsById, editableById, missingById, blockedById };
}

function buildDescription(input: {
  project: Project;
  shot: Shot;
  layer: Layer;
  evaluated: EvaluatedLayer;
  timeMs: number;
  projection: ReturnType<typeof resolveLayerCameraTransform>;
  occurrence?: StagePickOccurrence;
  duplicateNameCount: number;
  sameSpotEditableIds: readonly string[];
  editableById: ReadonlyMap<string, boolean>;
  missingAssetIds: string[];
  blockedReasons: StagePickBlockedReason[];
}): StageLayerTargetDescription {
  const {
    project,
    shot,
    layer,
    evaluated,
    timeMs,
    projection,
    occurrence,
    duplicateNameCount,
    sameSpotEditableIds,
    editableById,
    missingAssetIds,
    blockedReasons,
  } = input;
  const worldMatrix = evaluatedLayerWorldMatrix(evaluated);
  const displayMatrix = projection
    ? multiplyAffineMatrices(konvaTransformToMatrix(projection), worldMatrix)
    : worldMatrix;
  const clip = layerRootMotionClip(layer);
  const localPivot = clip ? rootMotionLocalPivot(clip) : { x: 0, y: 0 };
  const editable = isEditableFromReasons(blockedReasons);
  const activeParentId = resolveLayerParentBindingAtTime(layer, timeMs).parentLayerId;
  return {
    shotId: shot.id,
    layerId: layer.id,
    name: layer.name,
    zIndex: evaluated.zIndex,
    effectiveDepth: evaluated.effectiveDepth ?? null,
    cameraSpace: evaluated.effectiveCameraSpace ?? 'world',
    timeMs,
    frame: frameIndexForTimeMs(timeMs, project.fps),
    duplicateNameCount,
    ...(occurrence ? { occurrence } : {}),
    parentLayerId: activeParentId ?? null,
    parentSpaceUnavailable: Boolean(evaluated.parentSpaceUnavailable),
    flipX: evaluated.flipX,
    worldMatrix,
    displayMatrix,
    parentSpace: evaluated.parentSpace ?? null,
    editablePivot: {
      local: localPivot,
      world: projectAffinePoint(worldMatrix, localPivot),
      stage: projectAffinePoint(displayMatrix, localPivot),
    },
    editable,
    blockedReasons,
    missingAssetIds,
    availableEdits: buildAvailableEdits(project, layer, evaluated, blockedReasons),
    editableAlternatives: editable
      ? []
      : collectEditableAlternatives(shot, layer.id, activeParentId, sameSpotEditableIds, editableById),
  };
}

interface StageLayerFrame {
  readonly project: Project;
  readonly shotId: string;
  readonly timeMs: number;
  readonly throughCamera?: boolean;
  readonly location?: Partial<StagePickOccurrenceLocation>;
}

/** Evaluate the frame once for all requested layers. Keep trim validation on the
 * source clock even when export switches use the rounded authoring clock. */
export function prepareStageLayerTargets(input: StageLayerFrame, graphicFrameTimeMs?: number) {
  const { project, shotId, timeMs, throughCamera = true, location } = input;
  const { shot, occurrence } = resolveStagePickOccurrence(project, shotId, location);
  validatePickTime(shot, occurrence, timeMs);
  const { camera, evaluatedShot, layerById, visualsById, nameCounts, editableById, missingById, blockedById } =
    collectShotEvaluations(project, shot, timeMs, throughCamera, graphicFrameTimeMs === undefined
      ? undefined : { graphicFrameTimeMs, occurrenceId: occurrence?.occurrenceId });
  const evaluatedById = new Map(evaluatedShot.layers.map(row => [row.id, row]));
  return (layerId: string) => {
    const layer = layerById.get(layerId);
    if (!layer) {
      throw new Error('在指定镜头或出镜中找不到目标图层。');
    }
    const evaluated = evaluatedById.get(layerId);
    if (!evaluated) {
      throw new Error('目标图层在当前帧没有可用姿态。');
    }
    const projection = throughCamera
      ? resolveLayerCameraTransform(evaluated, camera, project.width, project.height)
      : null;
    const description = buildDescription({
      project,
      shot,
      layer,
      evaluated,
      timeMs,
      projection,
      occurrence,
      duplicateNameCount: nameCounts.get(layer.name) ?? 1,
      sameSpotEditableIds: [],
      editableById,
      missingAssetIds: missingById.get(layerId) ?? [],
      blockedReasons: blockedById.get(layerId) ?? [],
    });
    return { shot, layer, evaluated, camera, description, projected: !throughCamera || projection !== null, visual: visualsById.get(layerId)! };
  };
}

/** Describe one explicitly identified Layer using the same contract as stage picking. */
export function describeStageLayerTarget(input: StageLayerFrame & { readonly layerId: string }) {
  const { shot, layer, evaluated, camera, description } = prepareStageLayerTargets(input)(input.layerId);
  return { shot, layer, evaluated, camera, description };
}

/** Resolve all visible Layers overlapping `point`, ordered front-to-back, shared by UI picking and desktop automation. */
export function resolveStagePickStack(input: {
  readonly project: Project;
  readonly shotId: string;
  readonly timeMs: number;
  readonly point: Point;
  readonly throughCamera?: boolean;
  readonly location?: Partial<StagePickOccurrenceLocation>;
  readonly includeBackground?: boolean;
  /** Fixed framing used for A/B auditions, even while the shot camera moves. */
  readonly auditionCamera?: import('../camera-projection').CameraView;
}): StagePickStackResult {
  const {
    project,
    shotId,
    timeMs,
    point,
    throughCamera = true,
    location,
    includeBackground = false,
  } = input;
  const { shot, occurrence } = resolveStagePickOccurrence(project, shotId, location);
  validatePickTime(shot, occurrence, timeMs);
  const { camera, evaluatedShot, layerById, nameCounts, visualsById, editableById, missingById, blockedById } =
    collectShotEvaluations(project, shot, timeMs, throughCamera);

  const frontToBack = [...evaluatedShot.layers].sort((a, b) => compareCameraDrawingLayers(b, a));
  const hits: Array<{
    layer: Layer;
    evaluated: EvaluatedLayer;
    projection: ReturnType<typeof resolveLayerCameraTransform>;
  }> = [];

  for (const evaluated of frontToBack) {
    const layer = layerById.get(evaluated.id);
    const visual = visualsById.get(evaluated.id);
    if (!layer || !visual || !evaluated.visible || evaluated.opacity <= 0) continue;
    if (!includeBackground && layer.id === shot.backgroundLayerId) continue;
    const projection = throughCamera
      ? resolveLayerCameraTransform(evaluated, input.auditionCamera ?? camera, project.width, project.height)
      : null;
    if (throughCamera && !projection) continue;
    const worldMatrix = evaluatedLayerWorldMatrix(evaluated);
    const displayMatrix = projection
      ? multiplyAffineMatrices(konvaTransformToMatrix(projection), worldMatrix)
      : worldMatrix;
    if (hitTestEvaluatedLayer(point, displayMatrix, visual)) {
      hits.push({ layer, evaluated, projection });
    }
  }

  const sameSpotEditableIds = hits
    .filter(({ layer }) => editableById.get(layer.id) === true)
    .map(({ layer }) => layer.id);

  const items = hits.map(({ layer, evaluated, projection }) =>
    buildDescription({
      project,
      shot,
      layer,
      evaluated,
      timeMs,
      projection,
      occurrence,
      duplicateNameCount: nameCounts.get(layer.name) ?? 1,
      sameSpotEditableIds,
      editableById,
      missingAssetIds: missingById.get(layer.id) ?? [],
      blockedReasons: blockedById.get(layer.id) ?? [],
    }),
  );

  return {
    shotId: shot.id,
    timeMs,
    frame: frameIndexForTimeMs(timeMs, project.fps),
    point,
    throughCamera,
    ...(occurrence ? { occurrence } : {}),
    items,
  };
}

/** Cycle front-to-back through overlapping hit Layer IDs, wrapping from back to front. */
export function pickNextLayerInStack(
  stackIds: readonly string[],
  currentLayerId: string | null | undefined,
): string | undefined {
  if (stackIds.length === 0) return undefined;
  const index = currentLayerId ? stackIds.indexOf(currentLayerId) : -1;
  return stackIds[(index + 1) % stackIds.length];
}

/** Re-verify a previously captured pick before mutating or referencing it. */
export function verifyStagePickTarget(
  project: Project,
  token: StagePickToken,
  context: Omit<StagePickToken, 'layerId'> & { readonly layerId?: string },
): StagePickVerifyResult {
  if (token.projectId !== context.projectId) return { valid: false, reason: 'project-changed' };
  if (token.instanceId !== context.instanceId) return { valid: false, reason: 'instance-changed' };
  if (token.shotId !== context.shotId) return { valid: false, reason: 'shot-changed' };
  if (context.layerId !== undefined && token.layerId !== context.layerId) {
    return { valid: false, reason: 'target-changed' };
  }
  if ((token.sequenceId ?? undefined) !== (context.sequenceId ?? undefined)) {
    return { valid: false, reason: 'sequence-changed' };
  }
  if ((token.occurrenceId ?? undefined) !== (context.occurrenceId ?? undefined)) {
    return { valid: false, reason: 'occurrence-changed' };
  }
  if ((token.takeId ?? undefined) !== (context.takeId ?? undefined)) {
    return { valid: false, reason: 'take-changed' };
  }
  if (token.timeMs !== context.timeMs) return { valid: false, reason: 'frame-changed' };
  if (token.throughCamera !== context.throughCamera) {
    return { valid: false, reason: 'camera-mode-changed' };
  }
  try {
    const { shot, occurrence } = resolveStagePickOccurrence(project, token.shotId, {
      sequenceId: token.sequenceId,
      occurrenceId: token.occurrenceId,
    });
    if (stagePickTakeId(project, token.shotId, occurrence) !== token.takeId) {
      return { valid: false, reason: 'take-changed' };
    }
    if (!shot.layers.some((layer) => layer.id === token.layerId)) {
      return { valid: false, reason: 'layer-missing' };
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'occurrence-changed' };
  }
}
