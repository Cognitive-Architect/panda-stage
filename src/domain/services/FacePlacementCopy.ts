import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { resolveCharacterActionForLayer } from '../character-part-animation';
import { resolveCharacterFaceSourceOrNull } from '../selectors/characterFaceSource';
import { resolveShotCoverageMasks } from '../coverage-mask';
import { resolveExpressionVisualSource } from '../models/character';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter, singleImageArtTransform } from '../selectors/layerCharacterAppearance';
import { layerPoseMatrix } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';

export interface FaceDestination {
  shotId: string;
  bodyLayerId: string;
  /** Required to realign an existing face. Never inferred on write. */
  faceLayerId?: string;
}
export interface FacePlacementChoice extends FaceDestination {
  shotNumber: number;
  zIndex: number;
  name: string;
  action: 'add' | 'align' | 'matched' | 'skip';
  reason?: string;
}

function localFaceArt(project: Project, layer: Layer) {
  const pose = layerPoseMatrix(layer);
  const actor = resolveLayerCharacter(project, layer);
  if (layer.source.kind !== 'character' || actor?.mode !== 'single-image' || !actor.singleImageFraming) return pose;
  const id = layer.source.expressionId ?? actor.defaultExpressionId;
  const expression = actor.expressions.find(row => row.id === id);
  if (!expression) return pose;
  const source = resolveExpressionVisualSource(expression);
  const asset = resolveCharacterFaceSourceOrNull(project, source);
  if (!asset) return pose;
  const art = singleImageArtTransform(actor, source, asset);
  return multiplyAffineMatrices(pose, { a: art.scaleX, b: 0, c: 0, d: art.scaleY, tx: art.offsetX, ty: art.offsetY });
}

function relativePose(project: Project, layer: Layer) {
  const pose = localFaceArt(project, layer);
  return layer.parentSpaceOffset ? multiplyAffineMatrices(layer.parentSpaceOffset, pose) : pose;
}

function samePlacement(project: Project, a: Layer, b: Layer) {
  const left = relativePose(project, a), right = relativePose(project, b);
  return (['a', 'b', 'c', 'd', 'tx', 'ty'] as const).every(key => Math.abs(left[key] - right[key]) < 1e-7);
}

export function missingFace(choice: FacePlacementChoice) {
  return choice.action === 'add';
}

function participatesInMask(shot: Shot, ...layers: (Layer | undefined)[]) {
  if (!shot.layers.some(layer => layer.maskTargets)) return false;
  const masks = resolveShotCoverageMasks(shot);
  return layers.some(layer => layer && (masks.maskLayerIds.has(layer.id) || masks.maskLayerIdByTarget.has(layer.id)));
}

// Position and rotation follow the parent. A different drawing or crop moves
// the face *within* that parent, so an old local offset is no longer reliable.
function bodyDrawing(project: Project, shot: Shot, body: Layer, poseId: string) {
  const character = resolveLayerCharacter(project, body);
  if (character?.mode !== 'single-image') return;
  const drawing = (actor: typeof character) => {
    const pose = actor.expressions.find(row => row.id === poseId);
    return JSON.stringify([actor.baseAssetId, actor.singleImageFraming, pose && resolveExpressionVisualSource(pose)]);
  };
  const base = drawing(character);
  for (const event of shot.timelineEvents) {
    if (event.layerId !== body.id) continue;
    if (event.type === 'expression' && event.expressionId !== poseId) return;
    if (event.type === 'character-action') {
      const action = resolveCharacterActionForLayer(character, event.actionId, body.id);
      if (action && 'animationId' in action) return;
    }
    if (event.type === 'character-skin') {
      const skin = resolveActiveSkinIdAtTime(character, body, shot.timelineEvents, event.startMs);
      const changed = resolveLayerCharacter(project, body, skin);
      if (changed?.mode !== 'single-image' || drawing(changed) !== base) return;
    }
  }
  return base;
}

function bodyHidden(shot: Shot, layer: Layer) {
  return (!layer.visible && !shot.timelineEvents.some(e => e.layerId === layer.id && e.type === 'visibility' && e.visible)) ||
    (!layer.opacity && !shot.timelineEvents.some(e => e.layerId === layer.id && e.type === 'opacity' && (e.to || e.from)));
}

function onBody(shot: Shot, body: Layer) {
  return shot.layers.filter(layer => layer.source.kind === 'character' &&
    (layer.parentLayerId === body.id || layer.parentKeys?.some(key => key.parentLayerId === body.id)));
}

/** Only share the base fitting. Expressions, dialogue, motion and timed
 * attachments belong to each individual performance. */
export function facePlacementChoices(project: Project, sourceShot: Shot, face: Layer): FacePlacementChoice[] {
  if (face.source.kind !== 'character' || !face.parentLayerId || face.parentAttachment || face.parentKeys?.length) return [];
  const body = sourceShot.layers.find(layer => layer.id === face.parentLayerId);
  if (body?.source.kind !== 'character' || !face.visible || !face.opacity || participatesInMask(sourceShot, body, face)) return [];
  const faceActorId = face.source.characterId, bodyActorId = body.source.characterId;
  const actor = project.characters.find(row => row.id === bodyActorId);
  if (actor?.mode !== 'single-image' || faceActorId === bodyActorId ||
    !project.characters.some(row => row.id === faceActorId && row.mode === 'single-image')) return [];
  const poseId = body.source.expressionId ?? actor.defaultExpressionId;
  const drawing = bodyDrawing(project, sourceShot, body, poseId);
  const choices: FacePlacementChoice[] = [];
  for (const [index, shot] of project.shots.entries()) {
    if (shot.id === sourceShot.id) continue;
    for (const other of shot.layers) {
      if (other.source.kind !== 'character' || other.source.characterId !== bodyActorId ||
        (other.source.expressionId ?? actor.defaultExpressionId) !== poseId) continue;
      const attached = onBody(shot, other);
      const existing = attached.find(layer => layer.source.kind === 'character' && layer.source.characterId === faceActorId);
      const item = { shotId: shot.id, bodyLayerId: other.id, shotNumber: index + 1, name: other.name, zIndex: other.zIndex,
        ...(existing && { faceLayerId: existing.id }) };
      const reason = project.shotFinals?.some(row => row.shotId === shot.id) ? '镜头已定稿'
        : other.locked || existing?.locked ? '图层已锁定'
        : participatesInMask(shot, other, existing) ? '请单独核对遮罩'
        : !drawing || bodyDrawing(project, shot, other, poseId) !== drawing ? '身体图像或姿态不同'
        : attached.some(row => row !== existing) ? '已有其他角色挂接'
        : existing?.parentKeys?.length || existing?.parentAttachment ? '已有分段挂接'
        : !existing && shot.layers.some(row => row.source.kind === 'character' && row.source.characterId === faceActorId &&
          !row.parentLayerId) ? '请先核对未挂接的表情'
        : !existing && bodyHidden(shot, other) ? '身体不可见'
        : undefined;
      if (reason) choices.push({ ...item, action: 'skip', reason });
      else choices.push({ ...item, action: !existing ? 'add' : samePlacement(project, face, existing) ? 'matched' : 'align' });
    }
  }
  return choices;
}

export function fitAttachedFace(project: Project, source: Layer, existing: Layer): Layer {
  // Preserve the destination's own keys, expression and ID. Only its base
  // relationship to the body changes, independent of the body's world pose.
  const inverse = invertAffineMatrix(localFaceArt(project, existing));
  if (!inverse) throw new Error('表情缩放过小，请先调整大小。');
  return { ...existing, parentSpaceOffset: multiplyAffineMatrices(relativePose(project, source), inverse) };
}
