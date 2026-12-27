import { invertAffineMatrix } from '../../shared/affine-matrix';
import { contactHandBones } from '../character-semantic-slots';
import { evaluateAnimationEase } from '../evaluate-animation-core';
import type { LayerContactMark } from '../models/layerContactMark';
import { CHARACTER_END_EFFECTOR_LOCK_TOLERANCE, characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveActiveLayerParentScope, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { exportFrameTimeMs, frameTimeMs, lastValidFrameTime, resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { CharacterEndEffectorLockService } from './CharacterEndEffectorLockService';
import { pointThroughContactMatrix, resolveLayerContactMarkStagePoint } from './LayerContactMarkService';
import { LayerMotionService } from './LayerMotionService';
import { LayerService } from './LayerService';
import { propCopyOutsideFrame } from './prop-contact-visuals';
import type { Point } from '../geometry';

const layers = new LayerService();
const motion = new LayerMotionService();

export interface PropMouthActionInput {
  readonly propId: string;
  readonly actorId: string;
  readonly handId: string;
  readonly gripMarkId: string;
  readonly mouthMarkId: string;
  readonly graspFrame: number;
  readonly mouthFrame: number;
  readonly openEndFrame: number;
  readonly releaseFrame: number;
  readonly flightEndFrame: number;
  readonly releasePush?: Point;
  readonly depthMode?: 'preserve' | 'inherit';
}

export type AuthoredMouthInput = Pick<PropMouthActionInput, 'propId' | 'actorId' | 'gripMarkId' | 'mouthMarkId' |
  'graspFrame' | 'mouthFrame' | 'openEndFrame' | 'releaseFrame'> & {
    readonly mode: 'align-authored';
    readonly companionIds?: readonly string[];
    /** The indicated hand carries the initial placement up to, but excluding, this frame. */
    readonly palmHold?: { readonly markId: string; readonly releaseFrame: number };
  };

export interface PropMouthActionResult {
  readonly project: Project;
  readonly propId: string;
  readonly actorId: string;
  readonly handId: string;
  readonly shellOpenFrame: number;
  readonly maxMouthGapPx: number;
  readonly releaseOrigin: Point;
  readonly releaseVelocity: Point;
}

const sampleLayers = (project: Project, shot: Shot, timeMs: number, outputFrame = false) =>
  projectShotDialogueVisual(
    project,
    shot,
    evaluateShotAtTime(shot, timeMs, project, outputFrame
      ? { graphicFrameTimeMs: resolveExportFrameAuthoringTime(timeMs, shot.durationMs) }
      : undefined),
  ).layers;

const findWorldPose = (sample: readonly EvaluatedLayer[], layer: Layer, requireVisible: boolean) => {
  const row = sample.find(item => item.id === layer.id);
  if (!row || (requireVisible && (!row.visible || row.opacity <= 0.01)) || row.control || row.parentSpaceUnavailable || row.parentAttachmentFallback || row.effectiveCameraSpace === 'screen') {
    throw new Error(`${layer.name}在嘴边动作区间内没有可用的世界姿态。`);
  }
  return row;
};

const findVisible = (sample: readonly EvaluatedLayer[], layer: Layer) => findWorldPose(sample, layer, true);

const propCopies = (shot: Shot, prop: Layer) => new Set(
  shot.layers
    .filter(row => prop.source.kind === 'asset' && row.source.kind === 'asset' && row.source.assetId === prop.source.assetId)
    .map(row => row.id),
);

function assertSingleProp(
  sample: readonly EvaluatedLayer[],
  copies: ReadonlySet<string>,
  expectedId: string,
  frame: number,
  view: { project: Project; shot: Shot; timeMs: number; outputFrame?: boolean },
  allowAbsent = false,
) {
  const visible = sample.filter(row => row.visible && row.opacity > 0.01 && !row.control && copies.has(row.id) &&
    !propCopyOutsideFrame(view.project, view.shot, view.timeMs, row, view.outputFrame));
  if (allowAbsent && visible.length === 0) return;
  if (visible.length !== 1 || visible[0]?.id !== expectedId) {
    throw new Error(`第 ${frame} 帧必须只有一个可见的道具实例。`);
  }
}

function contactPair(rows: readonly EvaluatedLayer[], actor: Layer, prop: Layer, part: '手心' | '嘴边') {
  const owner = findVisible(rows, actor), held = findVisible(rows, prop);
  if (owner.effectiveDepth !== held.effectiveDepth) throw new Error(`道具与${part}不在同一景深，请先对齐景深。`);
  return { owner, held };
}

function palmContact(
  actor: Layer, prop: Layer, first: readonly EvaluatedLayer[], hold: NonNullable<AuthoredMouthInput['palmHold']>,
  start: number, bite: number,
) {
  if (!Number.isSafeInteger(hold.releaseFrame) || hold.releaseFrame <= start || hold.releaseFrame > bite) {
    throw new Error('离手帧应晚于起点，且不晚于碰嘴帧。');
  }
  const palm = actor.contactMarks?.find(mark => mark.id === hold.markId && mark.kind === 'grip');
  if (!palm) throw new Error('请选择这个角色的手心握点。');
  const hand = (row: EvaluatedLayer) => {
    if (palm.anchorBoneId && !row.characterBonePose?.some(bone => bone.boneId === palm.anchorBoneId)) {
      throw new Error('手心握点对应的骨骼已变化，请重新标定。');
    }
    return resolveLayerContactMarkStagePoint(actor, row, palm);
  };
  // The authored first frame defines the point resting in the palm. It is usually
  // the underside of the shell, distinct from the rim that touches the mouth.
  const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(findVisible(first, prop)));
  if (!inverse) throw new Error('无法读取起始帧的道具位置，请检查缩放。');
  const local = pointThroughContactMatrix(inverse, hand(findVisible(first, actor)));
  return (rows: readonly EvaluatedLayer[]) => {
    const { owner, held } = contactPair(rows, actor, prop, '手心');
    const target = hand(owner);
    const point = pointThroughContactMatrix(evaluatedLayerWorldMatrix(held), local);
    return { x: target.x - point.x, y: target.y - point.y };
  };
}

/** A previous, longer hold can leave exact hand locks in the authored keys.
 * Bridge only that consecutive run to its first moving sample. Preserve every
 * already moving key, including a departure the artist adjusted by hand. */
function resolvePalmDeparture(
  shifts: Point[], rows: readonly (readonly EvaluatedLayer[])[], firstFree: number, bite: number,
  contact: (sample: readonly EvaluatedLayer[]) => Point,
  actorFollows: ReadonlySet<number>,
): 'separated' | 'still-touching' | 'unverified' | 'actor-follows' {
  for (let index = firstFree; index <= bite; index++) {
    if (actorFollows.has(index)) return 'actor-follows';
    let locked: Point;
    try {
      locked = contact(rows[index]!);
    } catch {
      // Invisible after letting go. There is no reliable hand-relative path to infer.
      return 'unverified';
    }
    const delta = shifts[index]!;
    const dx = delta.x - locked.x, dy = delta.y - locked.y;
    if (Math.hypot(dx, dy) <= 1e-7) continue;
    for (let i = firstFree; i < index; i++) {
      const t = (i - firstFree + 1) / (index - firstFree + 1);
      shifts[i] = { x: shifts[i]!.x + dx * t, y: shifts[i]!.y + dy * t };
    }
    return 'separated';
  }
  return 'still-touching';
}

/** Correct an existing throw/bite. Keep the original launch, release and
 * relative motion of each shell half. No rig, new hand pose or flight is
 * synthesized. All positions are solved by the normal staged path editor. */
function alignAuthoredMouth(saved: Project, shot: Shot, actor: Layer, prop: Layer, input: AuthoredMouthInput,
  gripMark: LayerContactMark, mouthMark: LayerContactMark) {
  const { graspFrame: start, mouthFrame: bite, openEndFrame: end, releaseFrame: release } = input;
  if (![start, bite, end, release].every(Number.isSafeInteger) || start < 0 ||
      !(start < bite && bite <= end && end < release) || frameTimeMs(release, saved.fps) >= shot.durationMs)
    throw new Error('请在镜头内依次选定原动作起点、碰嘴、停留结束和接回原动作的帧。');
  // Use the same local edit span as the handoff planner, including both
  // guard frames. The desktop command runs synchronously on the editor.
  if (release - start > 120) throw new Error('请在碰嘴前后选取不超过 120 帧的局部动作。');
  if (actor.source.kind !== 'character') throw new Error('请选择带有嘴边标记的角色。');
  const startMs = frameTimeMs(start, saved.fps), releaseMs = frameTimeMs(release, saved.fps);
  const ids = [prop.id, ...(input.companionIds ?? [])];
  if (new Set(ids).size !== ids.length) throw new Error('同一道具图层只需选一次。');
  const targets = ids.map(id => {
    const layer = shot.layers.find(row => row.id === id);
    if (!layer || layer.locked || layer.id === shot.backgroundLayerId || layer.source.kind !== 'asset')
      throw new Error('请选择可编辑的道具图片，或取消勾选已锁定的随动图层。');
    if (layer.contactPasses?.some(pass => pass.startMs < releaseMs && pass.endMs > startMs))
      throw new Error(`「${layer.name}」这段有已编排的接触动作，请从交接结束处开始。`);
    return layer;
  });
  const contact = (rows: readonly EvaluatedLayer[]) => {
    const { owner, held } = contactPair(rows, actor, prop, '嘴边');
    const mouth = resolveLayerContactMarkStagePoint(actor, owner, mouthMark);
    const grip = resolveLayerContactMarkStagePoint(prop, held, gripMark);
    return { x: mouth.x - grip.x, y: mouth.y - grip.y };
  };
  const times = Array.from({ length: release - start + 1 }, (_, index) => frameTimeMs(start + index, saved.fps));
  const original = times.map(ms => sampleLayers(saved, shot, ms));
  const hold = input.palmHold;
  const palm = hold && palmContact(actor, prop, original[0]!, hold, start, bite);
  const held = palm && hold ? original.slice(0, hold.releaseFrame - start).map(palm) : [];
  const corrections = original.slice(bite - start, end - start + 1).map(contact);
  const maxOriginalGapPx = Math.max(...corrections.map(p => Math.hypot(p.x, p.y)));
  let project = saved;
  const displacement = times.map((_, index) => {
    const frame = start + index;
    if (index < held.length) return held[index]!;
    if (frame < bite) {
      const last = held.at(-1) ?? { x: 0, y: 0 };
      const from = Math.max(start, start + held.length - 1);
      const weight = evaluateAnimationEase((frame - from) / (bite - from), 'ease-in-out');
      const to = corrections[0]!;
      return { x: last.x + (to.x - last.x) * weight, y: last.y + (to.y - last.y) * weight };
    }
    const gap = corrections[Math.min(end, frame) - bite]!;
    const weight = frame > end ? evaluateAnimationEase((release - frame) / (release - end), 'ease-in-out') : 1;
    return { x: gap.x * weight, y: gap.y * weight };
  });
  const holdReport = hold && palm && (() => {
    const byId = new Map(shot.layers.map(row => [row.id, row]));
    const attachedAfterRelease = targets.some(layer => times.slice(held.length).some(ms =>
      resolveActiveLayerParentScope(byId, layer, ms)?.authored.has(actor.id)));
    // Moving a parent would drag the actor too, making a second pass chase
    // its own correction. Keep these keys and the author's bindings intact.
    const actorFollows = new Set<number>();
    for (let index = held.length; index < times.length; index++) {
      const parents = resolveActiveLayerParentScope(byId, actor, times[index]!)?.authored;
      if (ids.some(id => parents?.has(id))) {
        actorFollows.add(index);
        displacement[index] = { x: 0, y: 0 };
      }
    }
    const departure = resolvePalmDeparture(displacement, original, held.length, bite - start, palm, actorFollows);
    return {
      releaseFrame: hold.releaseFrame, attachedAfterRelease, departure,
      maxOriginalGapPx: Math.max(...held.map(p => Math.hypot(p.x, p.y))),
      maxEditGapPx: 0, maxExportGapPx: 0,
    };
  })();
  const cameraAt = prepareShotCamera(saved, shot, 'static');
  const shiftFor = (layer: Layer, index: number) => {
    const delta = displacement[index]!;
    const rows = original[index]!;
    const main = findWorldPose(rows, prop, false), other = findWorldPose(rows, layer, false);
    if (main.effectiveDepth === other.effectiveDepth) return delta;
    // Both planes share camera rotation. Match the projected movement, not
    // the world distance, when their magnifications differ.
    const camera = cameraAt(times[index]!);
    const a = resolveLayerCameraTransform(main, camera, saved.width, saved.height);
    const b = resolveLayerCameraTransform(other, camera, saved.width, saved.height);
    if (!a || !b) return delta; // A clipped plane has no visible projection.
    return { x: delta.x * a.scaleX / b.scaleX, y: delta.y * a.scaleY / b.scaleY };
  };
  const unchanged = displacement.every(delta => Math.hypot(delta.x, delta.y) <= 1e-7);
  if (!unchanged) for (const layer of targets) {
    const samples = times.map((timeMs, index) => {
      const pivot = evaluatedLayerWorldMatrix(findWorldPose(original[index]!, layer, false));
      const delta = shiftFor(layer, index);
      return { timeMs, point: { x: pivot.tx + delta.x, y: pivot.ty + delta.y } };
    });
    project = motion.applyStagedPositionSamples(project, { shotId: shot.id, layerId: layer.id }, samples, true, true);
  }
  const result = project.shots.find(row => row.id === shot.id)!;
  const copies = propCopies(result, prop);
  let maxEditGapPx = 0, maxExportGapPx = 0;
  const checkPose = (rows: readonly EvaluatedLayer[], frame: number, timeMs: number, outputFrame: boolean) => {
    const biting = frame >= bite && frame <= end;
    const holding = palm && holdReport && frame < holdReport.releaseFrame;
    assertSingleProp(rows, copies, prop.id, frame, { project, shot: result, timeMs, outputFrame }, !biting && !holding);
    if (holding) {
      const gap = palm(rows);
      const field = outputFrame ? 'maxExportGapPx' : 'maxEditGapPx';
      holdReport[field] = Math.max(holdReport[field], Math.hypot(gap.x, gap.y));
      if (!outputFrame && holdReport.maxEditGapPx > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE)
        throw new Error(`第 ${frame} 帧未贴合手心，请检查角色是否跟随道具，或选择沿用原轨迹。`);
    }
    if (!biting) return 0;
    const gap = contact(rows);
    return Math.hypot(gap.x, gap.y);
  };
  for (const [index, timeMs] of times.entries()) {
    const frame = start + index;
    const rows = sampleLayers(project, result, timeMs);
    for (const layer of targets) {
      const before = evaluatedLayerWorldMatrix(findWorldPose(original[index]!, layer, false));
      const after = evaluatedLayerWorldMatrix(findWorldPose(rows, layer, false));
      const delta = shiftFor(layer, index);
      if (Math.hypot(after.tx - before.tx - delta.x, after.ty - before.ty - delta.y) > 0.01)
        throw new Error(`「${layer.name}」第 ${frame} 帧受其他动作影响，请核对父级或取消随动。`);
    }
    maxEditGapPx = Math.max(maxEditGapPx, checkPose(rows, frame, timeMs, false));
    if (maxEditGapPx > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) throw new Error(`第 ${frame} 帧未贴合嘴边，请核对标记。`);
    // A local PNG/video frame floors time, whereas the editor rounds. With a
    // fast pose change even one millisecond can shift a grip visibly.
    const outputMs = exportFrameTimeMs(frame, saved.fps);
    const output = timeMs === outputMs ? rows : sampleLayers(project, result, outputMs, true);
    maxExportGapPx = Math.max(maxExportGapPx, checkPose(output, frame, outputMs, true));
  }
  return { project, mode: input.mode, actorId: actor.id, propId: prop.id, alignedLayerIds: unchanged ? [] : ids,
    shellOpenFrame: bite, releaseFrame: release, unchanged, maxEditGapPx, maxExportGapPx,
    maxMouthGapPx: Math.max(maxEditGapPx, maxExportGapPx), maxOriginalGapPx,
    ...(holdReport && { palmHold: holdReport }) };
}

/**
 * Coordinates a held prop following the actor's hand, aligning its grip mark
 * to the actor's `mouth` contact mark during the shell-opening beat (even after
 * wrist, head, or body edits), and releasing into an independent world-space
 * trajectory while preserving unrelated performances and manual timings.
 */
export function planPropMouthAction(
  saved: Project,
  shotId: string,
  input: PropMouthActionInput | AuthoredMouthInput,
  createId: () => string = () => crypto.randomUUID(),
): PropMouthActionResult | ReturnType<typeof alignAuthoredMouth> {
  assertShotEditable(saved, shotId);
  const shot = saved.shots.find(row => row.id === shotId);
  const prop = shot?.layers.find(row => row.id === input.propId);
  const actor = shot?.layers.find(row => row.id === input.actorId);
  if (!shot || !prop || !actor || prop.locked || actor.locked || prop.id === shot.backgroundLayerId) {
    throw new Error('请选择可编辑的角色与道具图层。');
  }
  const gripMark = prop.contactMarks?.find(mark => mark.id === input.gripMarkId && mark.kind === 'grip');
  const mouthMark = actor.contactMarks?.find(mark => mark.id === input.mouthMarkId && mark.kind === 'mouth');
  if (!gripMark || !mouthMark) {
    throw new Error('请先标定道具握点与角色嘴边接触标记。');
  }
  if ('mode' in input) return alignAuthoredMouth(saved, shot, actor, prop, input, gripMark, mouthMark);
  const { graspFrame, mouthFrame, openEndFrame, releaseFrame, flightEndFrame } = input;
  if (!(graspFrame < mouthFrame && mouthFrame <= openEndFrame && openEndFrame <= releaseFrame && releaseFrame < flightEndFrame)) {
    throw new Error('帧顺序须满足 抓起 < 到嘴边 ≤ 开壳结束 ≤ 放开 < 结束。');
  }
  if (frameTimeMs(flightEndFrame) > lastValidFrameTime(shot.durationMs, saved.fps)) {
    throw new Error('嘴边动作超出当前镜头时长。');
  }
  const character = actor.source.kind === 'character'
    ? saved.characters.find(row => actor.source.kind === 'character' && row.id === actor.source.characterId)
    : undefined;
  if (character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, actor)) {
    throw new Error('请选择带手部骨骼的分件角色。');
  }
  const handBone = contactHandBones(resolveEffectiveRig(character, actor)).find(bone => bone.id === input.handId);
  if (!handBone) {
    throw new Error('请选择角色已标定的手部骨骼。');
  }
  const shotNow = (p: Project) => p.shots.find(row => row.id === shotId)!;
  const center = createCharacterPartAnimationClip(saved, shotId, actor.id).adaptiveBasis.fixedCharacterCenter;
  const worldPivot = (row: EvaluatedLayer): Point => {
    const m = evaluatedLayerWorldMatrix(row);
    return { x: m.tx, y: m.ty };
  };
  const handStageOf = (actorEval: EvaluatedLayer): Point => {
    const leaf = actorEval.characterBonePose?.find(row => row.boneId === handBone.id)?.world;
    if (!leaf) throw new Error('缺少可求值手姿。');
    return pointThroughContactMatrix(
      characterEndEffectorLayerStageMatrix(actorEval, center),
      { x: leaf.tx, y: leaf.ty },
    );
  };
  const graspMs = frameTimeMs(graspFrame, saved.fps);
  const partTarget = handBone.partId ? { target: { kind: 'character-part' as const, partId: handBone.partId } } : {};
  let next: Project;
  if (graspFrame > 0) {
    // Preserve every pre-grasp frame untouched: parent at graspMs first, then
    // key [graspFrame - 1, graspFrame] in each frame's own parent space so the
    // prop's static base position and earlier trajectory never shift.
    const prevMs = frameTimeMs(graspFrame - 1, saved.fps);
    const prePrevProp = findVisible(sampleLayers(saved, shotNow(saved), prevMs), prop);
    const prevPivot = worldPivot(prePrevProp);
    next = layers.setParentKey(saved, shotId, prop.id, graspMs, actor.id, {
      ...partTarget,
      depthMode: input.depthMode ?? 'preserve',
    });
    const postParentSample = sampleLayers(next, shotNow(next), graspMs);
    const postActor = findVisible(postParentSample, actor);
    const postProp = findVisible(postParentSample, prop);
    const postHandStage = handStageOf(postActor);
    const postGripStage = pointThroughContactMatrix(evaluatedLayerWorldMatrix(postProp), gripMark.start);
    const postPivot = worldPivot(postProp);
    const snappedAtGrasp: Point = {
      x: postPivot.x + (postHandStage.x - postGripStage.x),
      y: postPivot.y + (postHandStage.y - postGripStage.y),
    };
    next = motion.applyStagedPositionSamples(
      next,
      { shotId, layerId: prop.id },
      [
        { timeMs: prevMs, point: prevPivot },
        { timeMs: graspMs, point: snappedAtGrasp },
      ],
      false,
    );
    // Keep a crisp hold ONLY on displacement tracks before graspFrame — never alter rotation/scale/opacity easing!
    next = {
      ...next,
      shots: next.shots.map(row => row.id !== shotId ? row : {
        ...row,
        layers: row.layers.map(layer => {
          if (layer.id !== prop.id || !layer.shotMotion) return layer;
          return {
            ...layer,
            shotMotion: {
              ...layer.shotMotion,
              tracks: layer.shotMotion.tracks.map(track => {
                if (track.target.kind !== 'layer' || track.target.layerId !== prop.id) return track;
                if (track.property !== 'transform.offsetX' && track.property !== 'transform.offsetY') return track;
                return {
                  ...track,
                  keys: track.keys.map(key => key.timeMs === prevMs
                    ? { ...key, interpolationToNext: 'step' as const, curveToNext: undefined }
                    : key),
                };
              }),
            },
          };
        }),
      }),
    };
  } else {
    const preSample = sampleLayers(saved, shotNow(saved), graspMs);
    const preActor = findVisible(preSample, actor);
    const preProp = findVisible(preSample, prop);
    const preHandStage = handStageOf(preActor);
    const preGripStage = pointThroughContactMatrix(evaluatedLayerWorldMatrix(preProp), gripMark.start);
    const prePivot = worldPivot(preProp);
    const snappedOrigin: Point = {
      x: prePivot.x + (preHandStage.x - preGripStage.x),
      y: prePivot.y + (preHandStage.y - preGripStage.y),
    };
    next = layers.updatePosition(saved, shotId, prop.id, snappedOrigin);
    next = layers.setParentKey(next, shotId, prop.id, graspMs, actor.id, {
      ...partTarget,
      depthMode: input.depthMode ?? 'preserve',
    });
  }
  // Align the hand bone so the prop's *actual grip mark* sits on the actor's
  // evaluated mouth mark across [mouthFrame, openEndFrame] (tracks head & body).
  const lockEndMs = Math.min(shot.durationMs, frameTimeMs(openEndFrame + 1, next.fps));
  const mouthEndMs = frameTimeMs(openEndFrame, next.fps);
  const mouthTimes = Array.from({ length: openEndFrame - mouthFrame + 1 }, (_, i) => frameTimeMs(mouthFrame + i, next.fps));
  if (lockEndMs > mouthTimes.at(-1)!) mouthTimes.push(lockEndMs);
  const beforeLock = next;
  let mouthSamples = mouthTimes.map(timeMs => {
    const sample = sampleLayers(beforeLock, shotNow(beforeLock), timeMs);
    const actorEval = findVisible(sample, actor);
    const propEval = findVisible(sample, prop);
    const mouthStage = resolveLayerContactMarkStagePoint(actor, actorEval, mouthMark);
    const gripStage = pointThroughContactMatrix(evaluatedLayerWorldMatrix(propEval), gripMark.start);
    const handStage = handStageOf(actorEval);
    return {
      timeMs,
      point: {
        x: mouthStage.x + (handStage.x - gripStage.x),
        y: mouthStage.y + (handStage.y - gripStage.y),
      },
    };
  });
  const solver = new CharacterEndEffectorLockService({ createId });
  let solved = solver.addLock(beforeLock, { shotId, layerId: actor.id }, {
    boneId: handBone.id,
    space: 'stage',
    target: mouthSamples[0]!.point,
    targetSamples: mouthSamples,
    activeRange: { startMs: mouthSamples[0]!.timeMs, endMs: lockEndMs },
  });
  // Refine target samples if IK arm rotation turns the attached prop's grip lever arm.
  for (let pass = 0; pass < 3; pass += 1) {
    const solvedShot = shotNow(solved);
    let maxErr = 0;
    const adjusted = mouthSamples.map(entry => {
      const sample = sampleLayers(solved, solvedShot, entry.timeMs);
      const actorEval = findVisible(sample, actor);
      const propEval = findVisible(sample, prop);
      const mouthStage = resolveLayerContactMarkStagePoint(actor, actorEval, mouthMark);
      const gripStage = pointThroughContactMatrix(evaluatedLayerWorldMatrix(propEval), gripMark.start);
      const dx = mouthStage.x - gripStage.x;
      const dy = mouthStage.y - gripStage.y;
      if (entry.timeMs <= mouthEndMs) {
        maxErr = Math.max(maxErr, Math.hypot(dx, dy));
      }
      return {
        timeMs: entry.timeMs,
        point: { x: entry.point.x + dx, y: entry.point.y + dy },
      };
    });
    if (maxErr <= CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) break;
    mouthSamples = adjusted;
    solved = solver.addLock(beforeLock, { shotId, layerId: actor.id }, {
      boneId: handBone.id,
      space: 'stage',
      target: mouthSamples[0]!.point,
      targetSamples: mouthSamples,
      activeRange: { startMs: mouthSamples[0]!.timeMs, endMs: lockEndMs },
    });
  }
  next = solved;

  // Ensure the held prop tracks the hand bone origin -> grip offset smoothly.
  const releaseMs = frameTimeMs(releaseFrame, next.fps);
  const beforeReleaseMs = frameTimeMs(releaseFrame - 1, next.fps);
  const solvedAt = (timeMs: number) => sampleLayers(next, shotNow(next), timeMs);
  const propRelease = worldPivot(findVisible(solvedAt(releaseMs), prop));
  const propBefore = worldPivot(findVisible(solvedAt(beforeReleaseMs), prop));
  const releaseVelocity: Point = {
    x: propRelease.x - propBefore.x + (input.releasePush?.x ?? 0),
    y: propRelease.y - propBefore.y + (input.releasePush?.y ?? 0),
  };

  next = layers.setParentKey(next, shotId, prop.id, releaseMs, null, { depthMode: input.depthMode ?? 'preserve' });
  next = motion.applyStagedPositionSamples(
    next,
    { shotId, layerId: prop.id },
    Array.from({ length: flightEndFrame - releaseFrame + 1 }, (_, i) => ({
      timeMs: frameTimeMs(releaseFrame + i, next.fps),
      point: {
        x: propRelease.x + releaseVelocity.x * i,
        y: propRelease.y + releaseVelocity.y * i,
      },
    })),
    false,
  );

  // Validate single prop continuity and actual prop grip-mark to mouth gap across the sequence.
  const finalShot = shotNow(next);
  const finalProp = finalShot.layers.find(row => row.id === prop.id)!;
  const copies = propCopies(finalShot, prop);
  let maxMouthGapPx = 0;
  for (let frame = graspFrame; frame <= flightEndFrame; frame++) {
    const timeMs = frameTimeMs(frame, next.fps);
    const binding = resolveLayerParentBindingAtTime(finalProp, timeMs);
    const target = binding.parentAttachment?.target;
    if (frame < releaseFrame) {
      if (binding.parentLayerId !== actor.id ||
          (handBone.partId && (target?.kind !== 'character-part' || target.partId !== handBone.partId))) {
        throw new Error(`第 ${frame} 帧道具未绑定到指定手部，请检查父级关键帧。`);
      }
    } else if (binding.parentLayerId) {
      throw new Error(`第 ${frame} 帧道具放开后又被绑定，请检查父级关键帧。`);
    }
    const frameSample = sampleLayers(next, finalShot, timeMs);
    if (copies.size > 0) {
      assertSingleProp(frameSample, copies, prop.id, frame, { project: next, shot: finalShot, timeMs });
    }
    if (frame >= mouthFrame && frame <= openEndFrame) {
      const actorEval = findVisible(frameSample, actor);
      const propEval = findVisible(frameSample, prop);
      const gripStage = pointThroughContactMatrix(evaluatedLayerWorldMatrix(propEval), gripMark.start);
      const mouthStage = resolveLayerContactMarkStagePoint(actor, actorEval, mouthMark);
      const gap = Math.hypot(gripStage.x - mouthStage.x, gripStage.y - mouthStage.y);
      if (gap > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) {
        throw new Error(`第 ${frame} 帧道具握点未对齐嘴边标记（差 ${gap.toFixed(1)} px）。`);
      }
      maxMouthGapPx = Math.max(maxMouthGapPx, gap);
    }
  }

  return {
    project: next,
    propId: prop.id,
    actorId: actor.id,
    handId: handBone.id,
    shellOpenFrame: mouthFrame,
    maxMouthGapPx,
    releaseOrigin: propRelease,
    releaseVelocity,
  };
}
