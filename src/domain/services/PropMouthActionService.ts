import { contactHandBones } from '../character-semantic-slots';
import { CHARACTER_END_EFFECTOR_LOCK_TOLERANCE, characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { frameTimeMs, lastValidFrameTime, resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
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

const findVisible = (sample: readonly EvaluatedLayer[], layer: Layer) => {
  const row = sample.find(item => item.id === layer.id);
  if (!row?.visible || row.opacity <= 0.01 || row.control || row.parentSpaceUnavailable || row.parentAttachmentFallback || row.effectiveCameraSpace === 'screen') {
    throw new Error(`${layer.name}在嘴边动作区间内没有可用的世界姿态。`);
  }
  return row;
};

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
) {
  const visible = sample.filter(row => row.visible && row.opacity > 0.01 && !row.control && copies.has(row.id) &&
    !propCopyOutsideFrame(view.project, view.shot, view.timeMs, row, view.outputFrame));
  if (visible.length !== 1 || visible[0]?.id !== expectedId) {
    throw new Error(`第 ${frame} 帧必须只有一个可见的道具实例。`);
  }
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
  input: PropMouthActionInput,
  createId: () => string = () => crypto.randomUUID(),
): PropMouthActionResult {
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
