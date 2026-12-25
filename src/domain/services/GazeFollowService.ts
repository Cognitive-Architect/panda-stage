import { invertAffineMatrix, multiplyAffineMatrices, projectAffinePoint, type AffineMatrix2D } from '../../shared/affine-matrix';
import { isZeroAlphaFlaInstanceColor } from '../../shared/fla-instance-color';
import { evaluateTargetMotionValues, upsertTargetKeyValues } from '../animation-track-ops';
import { characterBonePartDeltas, characterBonePoseMap, characterBoneProtectedPartIds } from '../character-bone-pose';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluateFlaGraphicNodeCompositePlan, type EvaluatedFlaGraphicNode } from '../evaluate-fla-graphic';
import { measureFlaGraphicSubtreeBounds } from '../fla-graphic-subtree';
import { transformRectToWorldBounds } from '../layout/excalidrawBoundsMath';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Project } from '../models/project';
import { findParticleAnchoredToParts } from '../models/particleEmitter';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { resolveLayerVisualParts, transformPointByVisualPart, visualPartRenderTransform } from '../selectors/visualParts';
import { prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { replaceLayerAnimation } from './replaceLayerAnimation';
import { konvaTransformToMatrix } from './StagePickService';

export interface GazeFollowInput {
  layerId: string;
  targetLayerId: string;
  originPartId: string;
  /** Empty selects the whole-face / head group fallback. */
  eyePartIds: readonly string[];
  headPartIds: readonly string[];
  headStartFrame: number;
  /** First frame restored to the authored neutral position. */
  endFrame: number;
  leadFrames: number;
  /** Creator-calibrated movement limits in character-local pixels. */
  eyeTravel: number;
  headTravel: number;
  unavailable: 'hold' | 'release';
  /** Current playback preference, used unless the shot has its own camera mode. */
  cameraMode?: 'static' | 'speaker-focus';
  /** Explicitly marked occlusion intervals; not a pixel visibility assertion. */
  covered?: readonly { fromFrame: number; toFrame: number }[];
}

const zero = { x: 0, y: 0 };
const translateChannels = new Set(['transform.offsetX', 'transform.offsetY']);
const integer = (n: number) => Number.isSafeInteger(n);

/** Exclude fully transparent Graphic leaves before measuring their formal geometry. */
function visibleGraphicNodes(nodes: readonly EvaluatedFlaGraphicNode[]): EvaluatedFlaGraphicNode[] {
  return nodes.flatMap(node => {
    if (!node.renderable) return [];
    const composite = evaluateFlaGraphicNodeCompositePlan(node);
    if (composite.rgbaTransform ? isZeroAlphaFlaInstanceColor({ rgbaTransform: composite.rgbaTransform }) : composite.opacity <= 0) return [];
    return [{ ...node, children: visibleGraphicNodes(node.children) }];
  });
}

/** Visible projected geometry only, not per-pixel alpha/occluder recognition. */
function targetScreenPoint(project: Project, shot: Shot, prop: EvaluatedLayer, time: number, projection: AffineMatrix2D) {
  const visual = resolveLayerVisualParts(project, shot, prop, time, undefined, { omitTemporalEffects: true });
  const display = multiplyAffineMatrices(projection, resolveVisualWorldMatrix(prop, visual));
  type Rect = { x: number; y: number; width: number; height: number };
  const candidates: { rect: Rect; matrix: AffineMatrix2D }[] = [];
  const graphic = visual.flaGraphic;
  if (graphic?.structureFrame) {
    if (graphic.instanceColor && isZeroAlphaFlaInstanceColor(graphic.instanceColor)) return undefined;
    const geometry = measureFlaGraphicSubtreeBounds({ ...graphic,
      layers: graphic.layers?.map(layer => ({ ...layer, nodes: visibleGraphicNodes(layer.nodes) })) ?? null,
    }, project.assets);
    // Structured Graphics draw about the centered owner; the subtree helper
    // measures relative to the authored anchor, before the half-canvas shift.
    if (geometry) candidates.push({ rect: { ...geometry, x: geometry.x - graphic.canvas.width / 2,
      y: geometry.y - graphic.canvas.height / 2 }, matrix: display });
  } else {
    if (graphic?.instanceColor && isZeroAlphaFlaInstanceColor(graphic.instanceColor)) return undefined;
    for (const part of visual.parts) {
      if (part.visible === false || (part.opacity ?? 1) <= 0.01 || part.localRect.width <= 0 || part.localRect.height <= 0) continue;
      const rect = part.imageTransform ? part.localRect : { x: 0, y: 0, width: part.localRect.width, height: part.localRect.height };
      candidates.push({ rect, matrix: multiplyAffineMatrices(display, konvaTransformToMatrix(visualPartRenderTransform(part))) });
    }
  }
  let largest = 0;
  let point: typeof zero | undefined;
  for (const { rect, matrix } of candidates) {
    const bounds = transformRectToWorldBounds(rect, matrix);
    if (!bounds) continue;
    const left = Math.max(0, bounds.minX), right = Math.min(project.width, bounds.maxX);
    const top = Math.max(0, bounds.minY), bottom = Math.min(project.height, bounds.maxY);
    if (left >= right || top >= bottom) continue;
    const area = (right - left) * (bottom - top);
    if (area > largest) { largest = area; point = { x: (left + right) / 2, y: (top + bottom) / 2 }; }
  }
  return point;
}

/** Generate an editable, finite 2-D cutout look; no generated art or runtime aim system. */
export function planGazeFollow(project: Project, shotId: string, input: GazeFollowInput) {
  assertShotEditable(project, shotId);
  const shot = project.shots.find(row => row.id === shotId);
  const actor = shot?.layers.find(row => row.id === input.layerId);
  const target = shot?.layers.find(row => row.id === input.targetLayerId);
  const characterId = actor?.source.kind === 'character' ? actor.source.characterId : undefined;
  const character = project.characters.find(row => row.id === characterId);
  if (!shot || shot.sharedSceneLink || !actor || actor.locked || !target || target.id === actor.id || target.id === shot.backgroundLayerId || (target.source.kind !== 'asset' && target.source.kind !== 'animation') ||
    character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, actor)) throw new Error('请选择独立镜头的可编辑分件角色和另一道具图层。');
  if (project.shotTakes?.some(row => row.shotId === shotId) ||
    (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shotId)).length > 1) {
    throw new Error('此镜头被共用，请先为这次出镜另留独立镜头。');
  }
  const lead = input.eyePartIds.length ? input.leadFrames : 0;
  const start = input.headStartFrame - lead;
  if (![input.headStartFrame, input.endFrame, input.leadFrames].every(integer) || lead < 0 || lead > 24 || start < 1 ||
    input.endFrame <= input.headStartFrame || input.endFrame - start > 120 || frameTimeMs(input.endFrame) > lastValidFrameTime(shot.durationMs) ||
    ![input.eyeTravel, input.headTravel].every(n => Number.isFinite(n) && n >= 0 && n <= 200) ||
    (input.headTravel === 0 && (!input.eyePartIds.length || input.eyeTravel === 0)) || !['hold', 'release'].includes(input.unavailable)) throw new Error('请选择有效区段、移动幅度和消失策略，保留区段两端且不超过 120 帧。');
  const covered = input.covered ?? [];
  if (covered.some(r => !integer(r.fromFrame) || !integer(r.toFrame) || r.fromFrame >= r.toFrame || r.fromFrame < start || r.toFrame > input.endFrame)) {
    throw new Error('遮挡标记必须位于本次试演范围。');
  }
  const eyeIds = new Set(input.eyePartIds), headIds = new Set(input.headPartIds);
  const ids = new Set([...eyeIds, ...headIds]);
  const movingIds = input.headTravel === 0 ? eyeIds : ids;
  const anchored = findParticleAnchoredToParts(shot, actor.id, movingIds);
  if (anchored) throw new Error(`粒子「${anchored.name}」绑定到将移动的部件，不能单独改变其出生姿态或尾部；请保留原演法。`);
  if (!headIds.has(input.originPartId) || !headIds.size || [...eyeIds].some(id => headIds.has(id))) {
    throw new Error('请明确选择头部参考、随头部件和不重叠的独立眼睛。');
  }
  const rig = resolveEffectiveRig(character, actor);
  const mouthParts = new Set(character.mouthPoseSet?.poses.flatMap(({ target: poseTarget }) => poseTarget.kind === 'mouth' ? [poseTarget.partId] : []) ?? []);
  if ([...eyeIds].some(id => mouthParts.has(id) || id === character.faceBinding?.targetPartId || character.faceBinding?.replacePartIds.includes(id))) {
    throw new Error('独立眼睛不能使用口型或整脸替代部件；可改选整脸。');
  }
  if ([...ids].some(id => !rig.parts.some(p => p.partId === id && p.visible) || rig.vectorSkins?.some(s => s.partId === id) || rig.bitmapSkins?.some(s => s.partId === id))) {
    throw new Error('所选部件不可见、缺失或使用变形蒙皮；请改选普通分件。');
  }
  const clip = createCharacterPartAnimationClip(project, shotId, actor.id);
  if ([...ids].some(id => !clip.adaptiveBasis.parts.some(p => p.target.partId === id && p.visible))) {
    throw new Error('所选部件缺少固定部件基准。');
  }
  // The planner writes one neutral guard before the first look and one restore
  // key at its end. Existing tracks are not ownership of the entire Shot:
  // a flat hold can safely carry an additive look, but authored keys or a
  // changing interpolation crossing either guard cannot be replaced.
  const fromMs = frameTimeMs(start - 1), toMs = frameTimeMs(input.endFrame);
  const selectedTracks = clip.tracks.filter(track => track.target.kind === 'character-part' &&
    movingIds.has(track.target.partId) && translateChannels.has(track.property));
  const stepRestore = new Set<string>();
  const trackKey = (partId: string, property: string) => `${partId}:${property}`;
  for (const track of selectedTracks) {
    if (track.target.kind !== 'character-part') continue;
    const { partId } = track.target;
    const name = rig.parts.find(part => part.partId === partId)?.displayName ?? partId;
    const channel = track.property === 'transform.offsetX' ? '水平位移' : '垂直位移';
    const conflict = track.keys.find(key => key.timeMs >= fromMs && key.timeMs <= toMs);
    if (conflict) throw new Error(`${name} · ${channel} 第 ${frameIndexForTimeMs(conflict.timeMs)} 帧已有位移关键帧，包含恢复边界；原动作保留。`);
    if (track.localControllerBakeId) throw new Error(`${name} · ${channel} 由控制器烘焙持有，请在正式控制器入口调整。`);
    for (let i = 0; i < track.keys.length - 1; i++) {
      const left = track.keys[i]!, right = track.keys[i + 1]!;
      if (left.timeMs >= toMs || right.timeMs <= fromMs || left.value === right.value) continue;
      if (left.interpolationToNext === 'step' && !left.curveToNext?.bezier) {
        // Preserve the future authored step jump after the restored look.
        stepRestore.add(trackKey(partId, track.property));
      } else throw new Error(`${name} · ${channel} 第 ${frameIndexForTimeMs(left.timeMs)} 帧至第 ${frameIndexForTimeMs(right.timeMs)} 帧已有位移关键帧插值，与本次区段重叠；原动作保留。`);
    }
  }
  // A live controller or layered character action may already own a Part channel. Do not silently switch its owner.
  const controllerIds = new Set([...Object.keys(actor.controllerValues ?? {}), ...actor.controllerTracks?.map(t => t.controllerId) ?? []]);
  if (character.controllers?.some(controller => controllerIds.has(controller.id) && controller.samples.some(s => [...movingIds].some(id =>
    s.parts?.[id]?.offsetX !== undefined || s.parts?.[id]?.offsetY !== undefined)))) {
    throw new Error('所选部件已有控制器驱动位移。');
  }
  const protectedParts = characterBoneProtectedPartIds(rig);
  const camera = prepareShotCamera(project, shot, input.cameraMode ?? 'static');
  const directions = new Map<number, { x: number; y: number }>();
  const unavailableFrames: number[] = [];
  const boneInverses = new Map<number, ReturnType<typeof characterBonePartDeltas>>();
  let last = zero;
  for (let frame = start; frame < input.endFrame; frame++) {
    const time = frameTimeMs(frame);
    const evaluated = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, time, project)).layers;
    const node = evaluated.find(row => row.id === actor.id);
    const prop = evaluated.find(row => row.id === target.id);
    if (!node?.visible || node.opacity <= 0.01 || node.parentSpaceUnavailable || node.parentAttachmentFallback || node.characterAction || node.layeredCharacterAction) {
      throw new Error('当前角色不可见、空间失效或已有动作段；请在独立可编辑区段试演。');
    }
    if (shot.layers.some(layer => {
      const parent = resolveLayerParentBindingAtTime(layer, time);
      return parent.parentLayerId === actor.id && parent.parentAttachment?.target.kind === 'character-part' && movingIds.has(parent.parentAttachment.target.partId);
    })) throw new Error('所选部件已有其他图层挂接，不能单独移动。');
    if (node.characterBonePose?.length) boneInverses.set(frame, characterBonePartDeltas({ character: rig, values: node.animationValues ?? [],
      layerId: actor.id, fixedCharacterCenter: clip.adaptiveBasis.fixedCharacterCenter, protectedPartIds: protectedParts,
      poses: characterBonePoseMap(node.characterBonePose) }));
    const parts = resolveLayerVisualParts(project, shot, node, time, undefined, { omitTemporalEffects: true }).parts;
    const origin = parts.find(part => (part.source.kind === 'adaptive-part' || part.source.kind === 'adaptive-part-fla-graphic') && part.source.characterPartId === input.originPartId);
    if (!origin || origin.visible === false || (origin.opacity ?? 1) <= 0.01 || !origin.localRect.width || !origin.localRect.height) throw new Error('无法定位当前头部参考图像。');
    const reference = transformPointByVisualPart({ x: origin.localRect.x + origin.localRect.width / 2, y: origin.localRect.y + origin.localRect.height / 2 }, origin);
    const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(node));
    if (!inverse) throw new Error('角色空间不可逆。');
    const coveredNow = covered.some(range => frame >= range.fromFrame && frame < range.toFrame);
    let aim: typeof zero | undefined;
    if (!coveredNow && prop?.visible && prop.opacity > 0.01 && !prop.control && !prop.parentSpaceUnavailable && !prop.parentAttachmentFallback) {
      const view = camera(time);
      const projection = resolveLayerCameraTransform(prop, view, project.width, project.height);
      const actorProjection = resolveLayerCameraTransform(node, view, project.width, project.height);
      if (projection && actorProjection) {
        const screen = targetScreenPoint(project, shot, prop, time, konvaTransformToMatrix(projection));
        const actorCameraInverse = invertAffineMatrix(konvaTransformToMatrix(actorProjection));
        if (screen && actorCameraInverse) {
          const local = projectAffinePoint(inverse, projectAffinePoint(actorCameraInverse, screen));
          const dx = local.x - reference.x, dy = local.y - reference.y, norm = Math.hypot(dx, dy);
          if (norm > 1e-6) aim = { x: dx / norm, y: dy / norm };
        }
      }
    }
    if (!aim) { unavailableFrames.push(frame); aim = input.unavailable === 'hold' ? last : zero; }
    last = aim;
    directions.set(frame, aim);
  }
  if (unavailableFrames.length === input.endFrame - start) throw new Error('整个区段均无法定位目标，未生成试演。');
  let tracks = clip.tracks;
  for (const id of movingIds) {
    const ref = { kind: 'character-part' as const, layerId: actor.id, partId: id };
    for (let frame = start - 1; frame <= input.endFrame; frame++) {
      const current = directions.get(frame) ?? zero;
      const delayed = frame >= input.headStartFrame && frame < input.endFrame ? directions.get(frame - lead) ?? zero : zero;
      const delta = { x: delayed.x * input.headTravel + (eyeIds.has(id) ? current.x * input.eyeTravel : 0),
        y: delayed.y * input.headTravel + (eyeIds.has(id) ? current.y * input.eyeTravel : 0) };
      const matrix = boneInverses.get(frame)?.get(id);
      const correction = matrix && invertAffineMatrix(matrix);
      if (matrix && !correction) throw new Error('部件的骨骼变换不可逆。');
      const local = correction ? { x: correction.a * delta.x + correction.c * delta.y, y: correction.b * delta.x + correction.d * delta.y } : delta;
      const timeMs = frameTimeMs(frame);
      const baseline = evaluateTargetMotionValues(clip.tracks, ref, timeMs);
      tracks = upsertTargetKeyValues(tracks, ref, timeMs, { 'transform.offsetX': baseline['transform.offsetX'] + local.x,
        'transform.offsetY': baseline['transform.offsetY'] + local.y }, { forceWrite: true });
    }
  }
  tracks = tracks.map(track => track.target.kind === 'character-part' && stepRestore.has(trackKey(track.target.partId, track.property))
    ? { ...track, keys: track.keys.map(key => key.timeMs === toMs ? { ...key, interpolationToNext: 'step' as const } : key) } : track);
  const candidate = replaceLayerAnimation(project, shotId, actor.id, { ...clip, tracks });
  return { project: candidate, startFrame: start, endFrame: input.endFrame, unavailableFrames, wholeFace: !eyeIds.size };
}
