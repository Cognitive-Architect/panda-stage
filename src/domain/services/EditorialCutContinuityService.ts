import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { getAffineMatrixScale, type AffineMatrix2D } from '../../shared/affine-matrix';
import type { CameraView } from '../camera-projection';
import {
  EditorialCutContinuityApprovalSchema,
  EditorialCutContinuitySubjectKeySchema,
  type EditorialCutContinuityApproval,
} from '../models/editorialCutContinuity';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { resolveDirectCutOutputSamples } from '../selectors/projectTime';
import { prepareShotCamera } from '../shot-camera';
import { frameIndexForTimeMs, resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { saveEditorialSequence, sequencesReferencingShot } from './EditorialSequenceService';
import { prepareStageLayerTargets } from './StagePickService';

const digest = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const angularDeltaDeg = (a: number, b: number) => round3(Math.abs(((((b - a) % 360) + 540) % 360) - 180));

function decomposeWorldTransform(matrix: AffineMatrix2D) {
  const det = matrix.a * matrix.d - matrix.b * matrix.c;
  const flipX = det < 0;
  const { scaleX, scaleY } = getAffineMatrixScale(matrix);
  const ax = flipX ? -matrix.a : matrix.a;
  const ay = flipX ? -matrix.b : matrix.b;
  const rotationDeg = round3((Math.atan2(ay, ax) * 180) / Math.PI);
  return { scaleX: round3(scaleX), scaleY: round3(scaleY), rotationDeg, flipX };
}

export class EditorialCutContinuityConflictError extends Error {
  readonly code = 'REVISION_CONFLICT' as const;
}

export interface EditorialCutSideEndpoint {
  readonly occurrenceId: string;
  readonly shotId: string;
  readonly shotName: string;
  readonly takeId: string | null;
  readonly takeName: string;
  readonly pinnedNonActiveTake: boolean;
  readonly sharedOccurrenceCount: number;
  readonly shotFinalized: boolean;
  readonly frame: number;
  readonly timeMs: number;
  readonly sourceTimeMs: number;
  readonly sourceFrame: number;
  readonly camera: CameraView;
}

export interface EditorialCutJumpTarget {
  readonly sequenceId: string;
  readonly occurrenceId: string;
  readonly shotId: string;
  readonly shotName: string;
  readonly takeId: string | null;
  readonly takeName: string;
  readonly layerId?: string;
  readonly layerName?: string;
  readonly sourceTimeMs: number;
  readonly sourceFrame: number;
  readonly frame: number;
  readonly outputTimeMs: number;
  readonly editable: boolean;
  readonly editBlockReason?: string;
  readonly pinnedNonActiveTake: boolean;
  readonly sharedOccurrenceCount: number;
}

export interface EditorialCutLayerState {
  readonly layerId: string;
  readonly layerName: string;
  readonly visible: boolean;
  readonly opacity: number;
  readonly world: { readonly x: number; readonly y: number };
  readonly display: { readonly x: number; readonly y: number } | null;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
  readonly flipX: boolean;
  readonly expressionId?: string | null;
  readonly expressionName?: string | null;
  readonly activeSkinId?: string | null;
  readonly poseDigest?: string;
  readonly assetSha256?: string;
  readonly artworkTransformDigest?: string;
}

export interface EditorialCutSubjectMetrics {
  readonly worldDeltaPx?: number;
  readonly displayDeltaPx?: number;
  readonly rotationDeltaDeg?: number;
  readonly scaleDelta?: number;
  readonly opacityDelta?: number;
  readonly flipChanged?: boolean;
  readonly visibilityChanged?: boolean;
  readonly expressionChanged?: boolean;
  readonly skinChanged?: boolean;
  readonly assetChanged?: boolean;
  readonly artworkTransformChanged?: boolean;
  readonly poseChanged?: boolean;
  readonly centerDeltaPx?: number;
  readonly zoomDelta?: number;
}

export interface EditorialCutSubjectEvidence {
  readonly key: string;
  readonly kind: 'camera' | 'member' | 'asset' | 'character' | 'unmatched';
  readonly label: string;
  readonly status: 'within-tolerance' | 'difference' | 'unknown';
  readonly reason?: string;
  readonly scopeDigest?: string;
  readonly approvalStatus: 'none' | 'approved' | 'stale';
  readonly approvalReason?: string;
  readonly leftCamera?: CameraView;
  readonly rightCamera?: CameraView;
  readonly leftState?: EditorialCutLayerState;
  readonly rightState?: EditorialCutLayerState;
  readonly metrics?: EditorialCutSubjectMetrics;
  readonly leftTarget?: EditorialCutJumpTarget;
  readonly rightTarget?: EditorialCutJumpTarget;
}

export type EditorialCutContinuityReport =
  | {
      readonly status: 'unavailable';
      readonly sequenceId: string;
      readonly leftOccurrenceId: string;
      readonly rightOccurrenceId: string;
      readonly reason: string;
    }
  | {
      readonly status: 'ready';
      readonly sequenceId: string;
      readonly left: EditorialCutSideEndpoint;
      readonly right: EditorialCutSideEndpoint;
      readonly subjects: readonly EditorialCutSubjectEvidence[];
      readonly evidence: 'authored-stage-world-and-camera-cut';
    };

function defaultCamera(project: Project): CameraView {
  return { centerX: project.width / 2, centerY: project.height / 2, zoom: 1, rotationDeg: 0 };
}

function resolveEffectiveTake(project: Project, shotId: string, pinnedTakeId: string | undefined) {
  const set = project.shotTakes?.find(row => row.shotId === shotId);
  const takeId = pinnedTakeId ?? set?.activeId ?? null;
  const take = takeId ? set?.takes.find(row => row.id === takeId) : undefined;
  const pinnedNonActiveTake = Boolean(pinnedTakeId && set && pinnedTakeId !== set.activeId);
  return { takeId, takeName: take?.name ?? '原镜', pinnedNonActiveTake, valid: !takeId || Boolean(take) };
}

function buildJumpTarget(
  sequenceId: string,
  side: EditorialCutSideEndpoint,
  layer?: { readonly id: string; readonly name: string; readonly locked: boolean; readonly editable?: boolean; readonly blockReason?: string },
): EditorialCutJumpTarget {
  let editable = !side.shotFinalized && !side.pinnedNonActiveTake;
  let editBlockReason = side.pinnedNonActiveTake
    ? `请先切换至演法「${side.takeName}」再定位`
    : side.shotFinalized ? '该镜头已定稿' : undefined;
  if (editable && layer) {
    if (layer.locked) {
      editable = false;
      editBlockReason = '该图层已锁定';
    } else if (layer.editable === false) {
      editable = false;
      editBlockReason = layer.blockReason ?? '当前图层不可直接编辑';
    }
  }
  return {
    sequenceId,
    occurrenceId: side.occurrenceId,
    shotId: side.shotId,
    shotName: side.shotName,
    takeId: side.takeId,
    takeName: side.takeName,
    ...(layer ? { layerId: layer.id, layerName: layer.name } : {}),
    sourceTimeMs: side.sourceTimeMs,
    sourceFrame: side.sourceFrame,
    frame: side.frame,
    outputTimeMs: side.timeMs,
    editable,
    ...(editBlockReason ? { editBlockReason } : {}),
    pinnedNonActiveTake: side.pinnedNonActiveTake,
    sharedOccurrenceCount: side.sharedOccurrenceCount,
  };
}

function readLayerState(
  project: Project,
  describe: ReturnType<typeof prepareStageLayerTargets>,
  sequenceId: string,
  side: EditorialCutSideEndpoint,
  layer: Layer,
): { state?: EditorialCutLayerState; target: EditorialCutJumpTarget; unavailableReason?: string } {
  try {
    const { evaluated, description, projected, visual } = describe(layer.id);
    const blockReason = description.missingAssetIds.length
      ? '缺少所需素材'
      : description.parentSpaceUnavailable
        ? '父级坐标不可用'
        : undefined;
    const target = buildJumpTarget(sequenceId, side, {
      id: layer.id,
      name: layer.name,
      locked: layer.locked,
      editable: description.editable,
      blockReason,
    });
    if (description.missingAssetIds.length || description.parentSpaceUnavailable) {
      return { target, unavailableReason: blockReason };
    }
    const visible = projected && evaluated.visible && evaluated.opacity > 0 && !evaluated.control;
    const worldTransform = decomposeWorldTransform(description.worldMatrix);
    const charId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
    const character = charId ? project.characters.find(row => row.id === charId) : undefined;
    const expressionId = charId ? (evaluated.currentExpressionId ?? null) : undefined;
    const expressionName = charId && expressionId
      ? (character?.expressions?.find(row => row.id === expressionId)?.name ?? null)
      : charId ? null : undefined;
    const activeSkinId = charId ? (evaluated.activeSkinId ?? null) : undefined;
    const artwork = visual.resources.required.map(ref => project.assets.find(asset => asset.id === ref.assetId)?.sha256);
    if ((charId || layer.source.kind === 'asset') && (!artwork.length || artwork.some(sha => !sha))) {
      return { target, unavailableReason: '当前画稿缺少内容摘要。' };
    }
    const assetSha256 = artwork.length > 1 ? digest(artwork) : artwork[0];
    const artworkTransformDigest = digest({
      parts: visual.parts.map(({ localRect, imageTransform, rotationDeg, flipX, visible, opacity }) =>
        ({ localRect, imageTransform, rotationDeg, flipX, visible, opacity })),
      head: visual.headGroup && { pivot: visual.headGroup.pivot, transform: visual.headGroup.transform },
    });
    const poseDigest = charId && evaluated.characterBonePose?.length
      ? digest(evaluated.characterBonePose)
      : undefined;
    const state: EditorialCutLayerState = {
      layerId: layer.id,
      layerName: layer.name,
      visible,
      opacity: round3(evaluated.opacity),
      world: { x: round3(description.editablePivot.world.x), y: round3(description.editablePivot.world.y) },
      display: visible ? { x: round3(description.editablePivot.stage.x), y: round3(description.editablePivot.stage.y) } : null,
      scaleX: worldTransform.scaleX,
      scaleY: worldTransform.scaleY,
      rotationDeg: worldTransform.rotationDeg,
      flipX: worldTransform.flipX,
      ...(charId ? { expressionId, expressionName, activeSkinId } : {}),
      ...(poseDigest ? { poseDigest } : {}),
      ...(assetSha256 ? { assetSha256 } : {}),
      artworkTransformDigest,
    };
    return { state, target };
  } catch (error) {
    return {
      target: buildJumpTarget(sequenceId, side, {
        id: layer.id,
        name: layer.name,
        locked: layer.locked,
        editable: false,
        blockReason: error instanceof Error ? error.message : '图层求值失败',
      }),
      unavailableReason: error instanceof Error ? error.message : '图层求值失败',
    };
  }
}

// A rename changes the UI label, not the picture the director reviewed.
function approvalState(state: EditorialCutLayerState) {
  return { ...state, layerName: undefined, expressionName: undefined };
}

function matchApproval(
  project: Project,
  sequenceId: string,
  left: EditorialCutSideEndpoint,
  right: EditorialCutSideEndpoint,
  subjectKey: string,
  status: 'within-tolerance' | 'difference' | 'unknown',
  scopeDigest: string | undefined,
  approvals: readonly EditorialCutContinuityApproval[],
): { approvalStatus: 'none' | 'approved' | 'stale'; approvalReason?: string } {
  const saved = approvals.find(row =>
    row.leftOccurrenceId === left.occurrenceId &&
    row.rightOccurrenceId === right.occurrenceId &&
    row.subjectKey === subjectKey);
  if (!saved) return { approvalStatus: 'none' };
  const exact = status === 'difference' &&
    Boolean(scopeDigest) &&
    saved.projectId === project.id &&
    saved.sequenceId === sequenceId &&
    saved.leftShotId === left.shotId &&
    saved.rightShotId === right.shotId &&
    saved.leftTakeId === left.takeId &&
    saved.rightTakeId === right.takeId &&
    saved.leftSourceTimeMs === left.sourceTimeMs &&
    saved.rightSourceTimeMs === right.sourceTimeMs &&
    saved.scopeDigest === scopeDigest;
  return { approvalStatus: exact ? 'approved' : 'stale', approvalReason: saved.reason };
}

function compareStates(leftState: EditorialCutLayerState, rightState: EditorialCutLayerState): {
  status: 'within-tolerance' | 'difference';
  metrics: EditorialCutSubjectMetrics;
} {
  const worldDeltaPx = round3(Math.hypot(rightState.world.x - leftState.world.x, rightState.world.y - leftState.world.y));
  const displayDeltaPx = leftState.display && rightState.display
    ? round3(Math.hypot(rightState.display.x - leftState.display.x, rightState.display.y - leftState.display.y))
    : undefined;
  const rotationDeltaDeg = angularDeltaDeg(leftState.rotationDeg, rightState.rotationDeg);
  const scaleDelta = round3(Math.max(Math.abs(rightState.scaleX - leftState.scaleX), Math.abs(rightState.scaleY - leftState.scaleY)));
  const opacityDelta = round3(Math.abs(rightState.opacity - leftState.opacity));
  const flipChanged = leftState.flipX !== rightState.flipX;
  const visibilityChanged = leftState.visible !== rightState.visible || Boolean(leftState.display) !== Boolean(rightState.display);
  const expressionChanged = leftState.expressionId !== undefined && leftState.expressionId !== rightState.expressionId;
  const skinChanged = leftState.activeSkinId !== undefined && leftState.activeSkinId !== rightState.activeSkinId;
  const assetChanged = Boolean(leftState.assetSha256 && rightState.assetSha256 && leftState.assetSha256 !== rightState.assetSha256);
  const artworkTransformChanged = leftState.artworkTransformDigest !== rightState.artworkTransformDigest;
  const poseChanged = (leftState.poseDigest ?? '') !== (rightState.poseDigest ?? '');
  const changed = worldDeltaPx > 2 || (displayDeltaPx !== undefined && displayDeltaPx > 2) ||
    rotationDeltaDeg > 0.5 || scaleDelta > 0.01 || opacityDelta > 0.05 ||
    flipChanged || visibilityChanged || expressionChanged || skinChanged || assetChanged || artworkTransformChanged || poseChanged;
  return {
    status: changed ? 'difference' : 'within-tolerance',
    metrics: {
      worldDeltaPx,
      ...(displayDeltaPx !== undefined ? { displayDeltaPx } : {}),
      rotationDeltaDeg,
      scaleDelta,
      ...(opacityDelta > 0 ? { opacityDelta } : {}),
      flipChanged,
      visibilityChanged,
      ...(leftState.expressionId !== undefined ? { expressionChanged } : {}),
      ...(leftState.activeSkinId !== undefined ? { skinChanged } : {}),
      ...(assetChanged ? { assetChanged } : {}),
      ...(artworkTransformChanged ? { artworkTransformChanged } : {}),
      ...(poseChanged ? { poseChanged } : {}),
    },
  };
}

function isInspectableLayer(shot: Shot, layer: Layer) {
  return layer.id !== shot.backgroundLayerId && layer.source.kind !== 'control' && !layer.adjustment;
}

function groupLayersBy(layers: readonly Layer[], selectId: (layer: Layer) => string | undefined) {
  const map = new Map<string, Layer[]>();
  for (const layer of layers) {
    const id = selectId(layer);
    if (!id) continue;
    const list = map.get(id) ?? [];
    list.push(layer);
    map.set(id, list);
  }
  return map;
}

/** Inspect a single adjacent hard cut in an editorial sequence.
 * Uses formal camera/stage evaluation and matches only unique stable identities
 * (camera, shared scene member, shared image assetId+sha256, shared characterId). Ambiguous or
 * single-sided objects remain explicitly `unknown`. */
export function inspectEditorialCutContinuity(
  project: Project,
  sequenceId: string,
  leftOccurrenceId: string,
  rightOccurrenceId: string,
): EditorialCutContinuityReport {
  const unavailable = (reason: string): EditorialCutContinuityReport => ({
    status: 'unavailable', sequenceId, leftOccurrenceId, rightOccurrenceId, reason,
  });
  try {
    const sequence = editorialSequence(project, sequenceId);
    if (!sequence) return unavailable('找不到目标作品序列。');
    const view = editorialView(project, sequenceId);
    const clock = editorialClock(view);
    const leftSpan = clock.spans.find(row => row.occurrence?.id === leftOccurrenceId);
    const rightSpan = clock.spans.find(row => row.occurrence?.id === rightOccurrenceId);
    if (!leftSpan?.occurrence || !rightSpan?.occurrence || rightSpan.index !== leftSpan.index + 1)
      return unavailable('请选择同一序列中相邻的前后两次出场。');
    if (rightSpan.transitionMs > 0)
      return unavailable('此处有重叠转场，仅支持普通硬切。');
    if (leftSpan.reverse || rightSpan.reverse || leftSpan.occurrence.exchange?.gap || rightSpan.occurrence.exchange?.gap)
      return unavailable('倒放或占位片段暂不适用跨切连续性核对。');

    const directCut = resolveDirectCutOutputSamples(view, leftSpan, rightSpan, project.fps);
    if (!directCut) return unavailable('切点两侧缺少独立可核对的源/输出画格。');
    const { lastOutgoing: leftMap, firstIncoming: rightMap } = directCut;
    const leftFrame = frameIndexForTimeMs(leftMap.projectTimeMs, project.fps);
    const rightFrame = frameIndexForTimeMs(rightMap.projectTimeMs, project.fps);

    const leftTake = resolveEffectiveTake(project, leftSpan.shot.id, leftSpan.occurrence.takeId);
    const rightTake = resolveEffectiveTake(project, rightSpan.shot.id, rightSpan.occurrence.takeId);
    if (!leftTake.valid || !rightTake.valid) return unavailable('切点所选演法已失效。');

    const countRefs = (shotId: string) =>
      sequencesReferencingShot(project, shotId).reduce((sum, item) => sum + item.occurrenceIds.length, 0);
    const isFinalized = (shotId: string) => Boolean(project.shotFinals?.some(row => row.shotId === shotId));

    const leftEvalTimeMs = resolveExportFrameAuthoringTime(leftMap.shotLocalTimeMs, leftSpan.shot.durationMs);
    const rightEvalTimeMs = resolveExportFrameAuthoringTime(rightMap.shotLocalTimeMs, rightSpan.shot.durationMs);
    const leftCamRaw = prepareShotCamera(view, leftSpan.shot, 'static')(leftEvalTimeMs) ?? defaultCamera(project);
    const rightCamRaw = prepareShotCamera(view, rightSpan.shot, 'static')(rightEvalTimeMs) ?? defaultCamera(project);
    const normCam = (cam: CameraView): CameraView => ({
      centerX: round3(cam.centerX), centerY: round3(cam.centerY),
      zoom: round3(cam.zoom), rotationDeg: round3(cam.rotationDeg ?? 0),
    });
    const leftCam = normCam(leftCamRaw);
    const rightCam = normCam(rightCamRaw);

    const left: EditorialCutSideEndpoint = {
      occurrenceId: leftOccurrenceId, shotId: leftSpan.shot.id, shotName: leftSpan.shot.name,
      takeId: leftTake.takeId, takeName: leftTake.takeName, pinnedNonActiveTake: leftTake.pinnedNonActiveTake,
      sharedOccurrenceCount: countRefs(leftSpan.shot.id), shotFinalized: isFinalized(leftSpan.shot.id),
      frame: leftFrame, timeMs: leftMap.projectTimeMs,
      sourceTimeMs: leftMap.shotLocalTimeMs, sourceFrame: frameIndexForTimeMs(leftMap.shotLocalTimeMs, project.fps),
      camera: leftCam,
    };
    const right: EditorialCutSideEndpoint = {
      occurrenceId: rightOccurrenceId, shotId: rightSpan.shot.id, shotName: rightSpan.shot.name,
      takeId: rightTake.takeId, takeName: rightTake.takeName, pinnedNonActiveTake: rightTake.pinnedNonActiveTake,
      sharedOccurrenceCount: countRefs(rightSpan.shot.id), shotFinalized: isFinalized(rightSpan.shot.id),
      frame: rightFrame, timeMs: rightMap.projectTimeMs,
      sourceTimeMs: rightMap.shotLocalTimeMs, sourceFrame: frameIndexForTimeMs(rightMap.shotLocalTimeMs, project.fps),
      camera: rightCam,
    };

    // Scope digest intentionally excludes global sequence output frame numbers so
    // trimming or inserting an unrelated earlier shot never invalidates downstream cuts.
    const cutTimingBasis = {
      leftOccurrenceId, rightOccurrenceId,
      leftShotId: left.shotId, rightShotId: right.shotId,
      leftTakeId: left.takeId, rightTakeId: right.takeId,
      leftSourceTimeMs: left.sourceTimeMs, rightSourceTimeMs: right.sourceTimeMs,
    };
    const prepareSide = (side: EditorialCutSideEndpoint, graphicFrameTimeMs: number) => {
      let describe: ReturnType<typeof prepareStageLayerTargets> | undefined;
      return (layerId: string) => {
        describe ??= prepareStageLayerTargets({
          project: view, shotId: side.shotId, timeMs: side.sourceTimeMs,
          location: { sequenceId, occurrenceId: side.occurrenceId },
        }, graphicFrameTimeMs);
        return describe(layerId);
      };
    };
    const describeLeft = prepareSide(left, leftEvalTimeMs);
    const describeRight = prepareSide(right, rightEvalTimeMs);
    const approvals = sequence.cutContinuityApprovals ?? [];
    const subjects: EditorialCutSubjectEvidence[] = [];
    const seenApprovalKeys = new Set<string>();

    // 1. Camera subject (always has stable identity across a hard cut)
    const centerDeltaPx = round3(Math.hypot(rightCam.centerX - leftCam.centerX, rightCam.centerY - leftCam.centerY));
    const zoomDelta = round3(Math.abs(rightCam.zoom - leftCam.zoom));
    const camRotDelta = angularDeltaDeg(leftCam.rotationDeg ?? 0, rightCam.rotationDeg ?? 0);
    const camStatus = centerDeltaPx > 1 || zoomDelta > 0.01 || camRotDelta > 0.5 ? 'difference' : 'within-tolerance';
    const camDigest = digest({ ...cutTimingBasis, kind: 'camera', leftCam, rightCam });
    seenApprovalKeys.add('camera');
    subjects.push({
      key: 'camera', kind: 'camera', label: '机位', status: camStatus, scopeDigest: camDigest,
      ...matchApproval(project, sequenceId, left, right, 'camera', camStatus, camDigest, approvals),
      leftCamera: leftCam, rightCamera: rightCam,
      metrics: { centerDeltaPx, zoomDelta, rotationDeltaDeg: camRotDelta },
      leftTarget: buildJumpTarget(sequenceId, left),
      rightTarget: buildJumpTarget(sequenceId, right),
    });

    const leftLayers = leftSpan.shot.layers.filter(layer => isInspectableLayer(leftSpan.shot, layer));
    const rightLayers = rightSpan.shot.layers.filter(layer => isInspectableLayer(rightSpan.shot, layer));
    const matchedLeftIds = new Set<string>();
    const matchedRightIds = new Set<string>();

    const inspectMatchedPair = (params: {
      kind: 'asset' | 'character' | 'member';
      id: string;
      label: string;
      lGroup: readonly Layer[];
      rGroup: readonly Layer[];
      unavailableReason?: string;
    }) => {
      const { kind, id, label, lGroup, rGroup, unavailableReason } = params;
      for (const layer of lGroup) matchedLeftIds.add(layer.id);
      for (const layer of rGroup) matchedRightIds.add(layer.id);
      const key = `${kind}:${id}`;
      seenApprovalKeys.add(key);
      if (lGroup.length !== 1 || rGroup.length !== 1) {
        subjects.push({
          key, kind, label, status: 'unknown',
          reason: `同镜存在多个同一${kind === 'asset' ? '素材' : '角色'}实例，缺稳定配对身份。`,
          ...matchApproval(project, sequenceId, left, right, key, 'unknown', undefined, approvals),
        });
        return;
      }
      if (unavailableReason) {
        subjects.push({
          key, kind, label, status: 'unknown', reason: unavailableReason,
          ...matchApproval(project, sequenceId, left, right, key, 'unknown', undefined, approvals),
          leftTarget: buildJumpTarget(sequenceId, left, { id: lGroup[0]!.id, name: lGroup[0]!.name, locked: lGroup[0]!.locked }),
          rightTarget: buildJumpTarget(sequenceId, right, { id: rGroup[0]!.id, name: rGroup[0]!.name, locked: rGroup[0]!.locked }),
        });
        return;
      }
      const lRead = readLayerState(project, describeLeft, sequenceId, left, lGroup[0]!);
      const rRead = readLayerState(project, describeRight, sequenceId, right, rGroup[0]!);
      if (!lRead.state || !rRead.state) {
        subjects.push({
          key, kind, label, status: 'unknown',
          reason: lRead.unavailableReason ?? rRead.unavailableReason ?? '素材或坐标不可核对。',
          ...matchApproval(project, sequenceId, left, right, key, 'unknown', undefined, approvals),
          leftTarget: lRead.target, rightTarget: rRead.target,
        });
        return;
      }
      const { status, metrics } = compareStates(lRead.state, rRead.state);
      const scopeDigest = digest({ ...cutTimingBasis, kind, id, leftState: approvalState(lRead.state), rightState: approvalState(rRead.state) });
      subjects.push({
        key, kind, label, status, scopeDigest,
        ...matchApproval(project, sequenceId, left, right, key, status, scopeDigest, approvals),
        leftState: lRead.state, rightState: rRead.state, metrics,
        leftTarget: lRead.target, rightTarget: rRead.target,
      });
    };

    // Shared scene membership disambiguates multiple copies of the same artwork.
    // A missing counterpart must not fall back to a different member with the same image.
    const leftLink = leftSpan.shot.sharedSceneLink;
    const rightLink = rightSpan.shot.sharedSceneLink;
    const scene = leftLink && leftLink.sharedSceneId === rightLink?.sharedSceneId
      ? project.sharedScenes?.find(s => s.id === leftLink.sharedSceneId)
      : undefined;
    const freeLayers = (layers: readonly Layer[], link: Shot['sharedSceneLink']) => {
      if (!scene || !link) return layers;
      const bound = new Set(Object.values(link.memberLayerIds));
      return layers.filter(layer => !bound.has(layer.id));
    };
    if (scene && leftLink && rightLink) {
      const leftById = new Map(leftLayers.map(layer => [layer.id, layer]));
      const rightById = new Map(rightLayers.map(layer => [layer.id, layer]));
      for (const member of scene.members) {
        const a = leftById.get(leftLink.memberLayerIds[member.memberId]!);
        const b = rightById.get(rightLink.memberLayerIds[member.memberId]!);
        if (!a || !b) continue;
        const supported = [a, b].every(l => l.source.kind === 'asset' || l.source.kind === 'character');
        inspectMatchedPair({
          kind: 'member', id: `${scene.id}:${member.memberId}`, label: member.name, lGroup: [a], rGroup: [b],
          unavailableReason: supported ? undefined : '当前布景成员的画稿类型无法核对。',
        });
      }
    }
    const freeLeft = freeLayers(leftLayers, leftLink);
    const freeRight = freeLayers(rightLayers, rightLink);

    // 2. Shared image assets (stable identity = assetId + sha256, unique 1-to-1 on both sides)
    const leftAssets = groupLayersBy(freeLeft, l => (l.source.kind === 'asset' ? l.source.assetId : undefined));
    const rightAssets = groupLayersBy(freeRight, l => (l.source.kind === 'asset' ? l.source.assetId : undefined));
    for (const [assetId, lGroup] of leftAssets) {
      const rGroup = rightAssets.get(assetId);
      if (!rGroup) continue;
      const asset = project.assets.find(row => row.id === assetId);
      inspectMatchedPair({
        kind: 'asset', id: assetId, label: asset?.name ?? lGroup[0]!.name, lGroup, rGroup,
        unavailableReason: !asset || asset.kind !== 'image' || !asset.sha256
          ? '素材缺少内容摘要或非普通图像，无法核对跨镜身份。' : undefined,
      });
    }

    // 3. Shared characters (stable identity = characterId, unique 1-to-1 on both sides)
    const leftChars = groupLayersBy(freeLeft, l => (l.source.kind === 'character' ? l.source.characterId : undefined));
    const rightChars = groupLayersBy(freeRight, l => (l.source.kind === 'character' ? l.source.characterId : undefined));
    for (const [characterId, lGroup] of leftChars) {
      const rGroup = rightChars.get(characterId);
      if (!rGroup) continue;
      const character = project.characters.find(row => row.id === characterId);
      inspectMatchedPair({
        kind: 'character', id: characterId, label: character?.name ?? lGroup[0]!.name, lGroup, rGroup,
        unavailableReason: !character ? '角色定义缺失。' : undefined,
      });
    }

    // 4. Single-sided / unmatched layers remain explicitly `unknown` with jump targets (never guess by name)
    const pushUnmatched = (sideKey: 'left' | 'right', side: EditorialCutSideEndpoint, layers: readonly Layer[], matched: ReadonlySet<string>) => {
      for (const layer of layers) {
        if (matched.has(layer.id)) continue;
        const read = readLayerState(project, sideKey === 'left' ? describeLeft : describeRight, sequenceId, side, layer);
        subjects.push({
          key: `unmatched:${sideKey}:${layer.id}`, kind: 'unmatched', label: layer.name, status: 'unknown',
          reason: sideKey === 'left' ? '仅切前出现，切后无同源配对。' : '仅切后出现，切前无同源配对。',
          approvalStatus: 'none',
          ...(read.state ? (sideKey === 'left' ? { leftState: read.state } : { rightState: read.state }) : {}),
          ...(sideKey === 'left' ? { leftTarget: read.target } : { rightTarget: read.target }),
        });
      }
    };
    pushUnmatched('left', left, leftLayers, matchedLeftIds);
    pushUnmatched('right', right, rightLayers, matchedRightIds);

    // 5. Surface any orphaned saved approvals on this cut seam as explicitly `stale` so they stay visible and revocable.
    for (const saved of approvals) {
      if (saved.leftOccurrenceId !== leftOccurrenceId || saved.rightOccurrenceId !== rightOccurrenceId) continue;
      if (seenApprovalKeys.has(saved.subjectKey)) continue;
      const [kind, id, memberId] = saved.subjectKey.split(':');
      const member = project.sharedScenes?.find(s => s.id === id)?.members.find(m => m.memberId === memberId);
      subjects.push({
        key: saved.subjectKey,
        kind: kind === 'asset' || kind === 'character' || kind === 'member' ? kind : 'camera',
        label: kind === 'asset' ? (project.assets.find(a => a.id === id)?.name ?? '已移除素材')
          : kind === 'character' ? (project.characters.find(c => c.id === id)?.name ?? '已移除角色')
          : kind === 'member' ? (member?.name ?? '已移除布景成员') : '机位',
        status: 'unknown',
        reason: '原认可对象不再成对出现。',
        approvalStatus: 'stale',
        approvalReason: saved.reason,
      });
    }

    return { status: 'ready', sequenceId, left, right, subjects, evidence: 'authored-stage-world-and-camera-cut' };
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : '无法核对跨切连续性。');
  }
}

export interface ApproveEditorialCutContinuityInput {
  readonly sequenceId: string;
  readonly leftOccurrenceId: string;
  readonly rightOccurrenceId: string;
  readonly subjectKey: string;
  readonly reason: string;
  readonly expectedScopeDigest?: string;
}

/** Record an author's intentional jump-cut / camera-cut approval for ONE subject
 * on ONE exact cut seam and version digest. Never mutates shots, takes, or shared scenes. */
export function approveEditorialCutContinuity(
  project: Project,
  input: ApproveEditorialCutContinuityInput,
): Project {
  const subjectKey = EditorialCutContinuitySubjectKeySchema.parse(input.subjectKey);
  const reason = input.reason.trim();
  if (!reason) throw new Error('请填写跳切或机位变化的认可理由。');
  const report = inspectEditorialCutContinuity(project, input.sequenceId, input.leftOccurrenceId, input.rightOccurrenceId);
  if (report.status !== 'ready') throw new Error(report.reason);
  const subject = report.subjects.find(row => row.key === subjectKey);
  if (!subject || subject.status !== 'difference' || !subject.scopeDigest) {
    throw new Error('仅可对已核实存在跨切差异且身份明确的对象记录有意跳切认可；未知或无差异项不可认可。');
  }
  if (input.expectedScopeDigest && input.expectedScopeDigest !== subject.scopeDigest) {
    throw new EditorialCutContinuityConflictError('相关对象或切点已变化，请重新核对后再认可。');
  }
  const sequence = editorialSequence(project, input.sequenceId);
  if (!sequence) throw new Error('找不到目标作品序列。');
  const approval = EditorialCutContinuityApprovalSchema.parse({
    projectId: project.id,
    sequenceId: input.sequenceId,
    leftOccurrenceId: report.left.occurrenceId,
    rightOccurrenceId: report.right.occurrenceId,
    leftShotId: report.left.shotId,
    rightShotId: report.right.shotId,
    leftTakeId: report.left.takeId,
    rightTakeId: report.right.takeId,
    leftSourceTimeMs: report.left.sourceTimeMs,
    rightSourceTimeMs: report.right.sourceTimeMs,
    subjectKey,
    scopeDigest: subject.scopeDigest,
    reason,
  });
  const prior = sequence.cutContinuityApprovals ?? [];
  const sameSlot = (row: EditorialCutContinuityApproval) =>
    row.leftOccurrenceId === approval.leftOccurrenceId &&
    row.rightOccurrenceId === approval.rightOccurrenceId &&
    row.subjectKey === approval.subjectKey;
  const existing = prior.find(sameSlot);
  if (existing && stableReceiptJson(existing) === stableReceiptJson(approval)) return project;
  const nextApprovals = [...prior.filter(row => !sameSlot(row)), approval];
  return saveEditorialSequence(project, {
    ...sequence,
    cutContinuityApprovals: nextApprovals,
  });
}

export interface RevokeEditorialCutContinuityInput {
  readonly sequenceId: string;
  readonly leftOccurrenceId: string;
  readonly rightOccurrenceId: string;
  readonly subjectKey: string;
}

/** Remove one scoped cut-continuity approval without touching any shot or other approval. */
export function revokeEditorialCutContinuityApproval(
  project: Project,
  input: RevokeEditorialCutContinuityInput,
): Project {
  const sequence = editorialSequence(project, input.sequenceId);
  if (!sequence) throw new Error('找不到目标作品序列。');
  const prior = sequence.cutContinuityApprovals ?? [];
  const nextApprovals = prior.filter(row => !(
    row.leftOccurrenceId === input.leftOccurrenceId &&
    row.rightOccurrenceId === input.rightOccurrenceId &&
    row.subjectKey === input.subjectKey
  ));
  if (nextApprovals.length === prior.length) throw new Error('未找到对应的跨切认可记录。');
  return saveEditorialSequence(project, {
    ...sequence,
    cutContinuityApprovals: nextApprovals.length ? nextApprovals : undefined,
  });
}
