import {
  characterFaceAndMouthPartIds, characterPartPivotInClip, createCharacterPartAnimationClip,
} from '../character-part-animation';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluateLayerMotionAtTime } from '../evaluate-layer-motion';
import { measuredPartSourceBounds } from '../geometry/characterPartLayout';
import { solveRigidArm, type ArmPoint } from '../geometry/rigidArmIk';
import type { AdaptiveShotMotion, CharacterPartTargetBasis } from '../models/animationCore';
import {
  LayeredCharacterActionSchema, type AdaptivePartsCharacter, type LayeredCharacterAction,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { frameTimeMs, isValidFrameTime, TIMELINE_FPS } from '../timeline/frame-grid';
import { upsertCharacterActionEvent } from './CharacterActionEventService';
import { setFootContactMarker } from './EffectCueService';
import { gaitRhythmOptions } from './CharacterGaitRhythm';
import { MAX_GAIT_STEPS } from '../models/gaitRhythm';

export type CharacterGait = 'walk' | 'run';
export type GaitLegParts = { thigh: string; shin: string; foot: string; footFollower?: string };
export type GaitParts = { left: GaitLegParts; right: GaitLegParts };

export interface GaitInput {
  shotId: string;
  layerId: string;
  gait: CharacterGait;
  startMs: number;
  endMs: number;
  cycles: number;
  direction: 1 | -1;
  travel: boolean;
  parts: GaitParts;
}

export interface CharacterStepsInput extends Omit<GaitInput, 'cycles' | 'travel'> {
  steps: number;
  firstSide: 'left' | 'right';
  distance?: number;
  /** Optional measured step lengths in source-frame units; only ratios are borrowed. */
  rhythm?: readonly number[];
  /** Read the selected local or borrowed source from the current formal project. */
  rhythmSourceId?: string;
}

type Leg = {
  bases: CharacterPartTargetBasis[];
  rest: [ArmPoint, ArmPoint, ArmPoint];
  length: number;
};

export function gaitPartOptions(character: AdaptivePartsCharacter, clip?: AdaptiveShotMotion) {
  const protectedParts = characterFaceAndMouthPartIds(character);
  return character.parts.flatMap((part, index) => part.visible && !protectedParts.has(part.partId) &&
    (!clip || clip.adaptiveBasis.parts.some((basis) => basis.visible && basis.target.partId === part.partId))
    ? [{ id: part.partId, name: part.displayName ?? `部件 ${index + 1}` }]
    : []);
}

const angle = (a: ArmPoint, b: ArmPoint) => Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
const wrappedAngle = (degrees: number) => ((degrees + 180) % 360 + 360) % 360 - 180;

function calibrateLeg(project: Project, character: AdaptivePartsCharacter, clip: AdaptiveShotMotion, ids: GaitLegParts): Leg {
  const readPart = (partId: string) => {
    const part = character.parts.find((entry) => entry.partId === partId);
    const basis = clip.adaptiveBasis.parts.find((entry) => entry.target.partId === partId);
    const bounds = part && basis && measuredPartSourceBounds(project, { ...part, visualSource: basis.visualSource });
    if (!basis || !bounds || bounds.height <= 0 || bounds.width <= 0) throw new Error('无法读取腿部尺寸。');
    const m = basis.baseTransform;
    const center = clip.adaptiveBasis.fixedCharacterCenter;
    return {
      basis,
      point: (heightFraction: number): ArmPoint => {
        const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height * heightFraction;
        return { x: m.a * x + m.c * y + m.tx - center.x, y: m.b * x + m.d * y + m.ty - center.y };
      },
    };
  };
  const [thigh, shin, foot] = [readPart(ids.thigh), readPart(ids.shin), readPart(ids.foot)];
  const midpoint = (a: ArmPoint, b: ArmPoint) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const rest: Leg['rest'] = [thigh.point(0.12), midpoint(thigh.point(0.88), shin.point(0.12)),
    midpoint(shin.point(0.88), foot.point(0.23))];
  const [hip, knee, ankle] = rest;
  const thighLength = Math.hypot(knee.x - hip.x, knee.y - hip.y);
  const shinLength = Math.hypot(ankle.x - knee.x, ankle.y - knee.y);
  if (knee.y <= hip.y || ankle.y <= knee.y || Math.min(thighLength, shinLength) < 3 ||
    Math.max(thighLength, shinLength) > 3 * Math.min(thighLength, shinLength)) {
    throw new Error('腿部需要按站立姿势选择大腿、小腿和脚。');
  }
  const follower = ids.footFollower && clip.adaptiveBasis.parts.find((entry) => entry.target.partId === ids.footFollower);
  return { rest, bases: [thigh.basis, shin.basis, foot.basis, ...(follower ? [follower] : [])],
    length: thighLength + shinLength };
}

function cycleTracks(legs: readonly Leg[], clip: AdaptiveShotMotion, input: GaitInput, frames: number, distance: number,
  stepClock?: (frame: number) => number, firstSide: 'left' | 'right' = 'right'):
  LayeredCharacterAction['tracks'] {
  const running = input.gait === 'run';
  const duty = running ? 0.38 : 0.58;
  // A bounded walk with at least one step per foot starts and ends in the
  // authored stance. Its first and last support points are not mid-stride.
  const plantedEnds = !!stepClock && !running && input.cycles >= 1;
  const landing = (cycle: number) => cycle <= 0 ? 0 : cycle >= input.cycles - 0.5 ? input.cycles : cycle + duty / 2;
  const transitionFrames = Math.min(4, Math.floor(frames / input.cycles / 4));
  const properties = ['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg'] as const;
  return legs.flatMap((leg, legIndex) => {
    const restBend = wrappedAngle(angle(leg.rest[1], leg.rest[2]) - angle(leg.rest[0], leg.rest[1]));
    const knees = input.direction === 1 ? { minDeg: -restBend, maxDeg: 145 - restBend } :
      { minDeg: -145 - restBend, maxDeg: -restBend };
    const poses = Array.from({ length: frames + 1 }, (_, frame) => {
      // Match the standing pose at both event boundaries; leave the interior cycle clock intact.
      if (frame === 0 || frame === frames) return leg.bases.map(() => [0, 0, 0]);
      const transition = Math.min(1, frame / transitionFrames, (frames - frame) / transitionFrames);
      const weight = transition * transition * (3 - 2 * transition);
      const cycle = stepClock?.(frame) ?? frame * input.cycles / frames;
      const phase = (cycle + (firstSide === 'left' ? 1 - legIndex : legIndex) / 2) % 1;
      const swing = phase >= duty ? (phase - duty) / (1 - duty) : 0;
      const progress = swing * swing * (3 - 2 * swing);
      const last = Math.round((cycle - phase) * 2) / 2;
      const stride = plantedEnds
        ? distance * (landing(last) + (landing(last + 1) - landing(last)) * progress - cycle)
        : phase < duty ? distance * (duty / 2 - phase) : distance * duty * (progress - 0.5);
      const flight = Math.sin(Math.PI * swing) ** 2 * leg.length * (running ? 0.26 : 0.14);
      // Ease the hip before solving a planted step. Easing its solved angles
      // instead would pull the supporting shoe along with the moving root.
      const target = { x: leg.rest[2].x + input.direction * stride, y: leg.rest[2].y - flight };
      const bounce = leg.length * (plantedEnds ? weight : 1) *
        ((running ? 0.10 : 0.055) + (running ? 0.05 : 0.035) * Math.cos(4 * Math.PI * cycle) ** 2);
      // A longer planted step needs a lower hip to reach the same ankle
      // without lengthening either segment or dragging the shoe.
      const verticalReach = Math.sqrt(Math.max(0, leg.length ** 2 - (target.x - leg.rest[0].x) ** 2));
      const dip = plantedEnds ? Math.max(bounce, target.y - leg.rest[0].y - verticalReach) : bounce;
      const hip = { x: leg.rest[0].x, y: leg.rest[0].y + dip };
      const knee = { x: leg.rest[1].x, y: leg.rest[1].y + dip };
      const ankle = { x: leg.rest[2].x, y: leg.rest[2].y + dip };
      const solution = solveRigidArm([hip, knee, ankle], target, [{ minDeg: -110, maxDeg: 110 }, knees],
        [0, input.direction * 18 - restBend]);
      if (solution.distance > 0.08) throw new Error('当前腿部比例无法完成此步态，请检查部件与站立姿势。');
      const rotations = solution.rotationsDeg.map((rotation) => plantedEnds ? rotation : rotation * weight);
      let joints = solution.joints;
      if (!plantedEnds && weight < 1) {
        // Rebuild the chain at the blended angles so the knee and ankle stay attached.
        joints = [{ x: hip.x, y: leg.rest[0].y + dip * weight }];
        rotations.forEach((rotation, index) => {
          const start = leg.rest[index]!, end = leg.rest[index + 1]!;
          const parent = joints[index]!;
          const radians = rotation * Math.PI / 180;
          const x = end.x - start.x, y = end.y - start.y;
          joints.push({ x: parent.x + x * Math.cos(radians) - y * Math.sin(radians),
            y: parent.y + x * Math.sin(radians) + y * Math.cos(radians) });
        });
      }
      return leg.bases.map((basis, index) => {
        const pivot = characterPartPivotInClip(basis, clip.adaptiveBasis.fixedCharacterCenter);
        const rotation = rotations[index] ?? 0;
        const radians = rotation * Math.PI / 180;
        const attachment = Math.min(index, 2);
        const rest = leg.rest[attachment]!;
        const joint = joints[attachment]!;
        const x = rest.x - pivot.x, y = rest.y - pivot.y;
        return [
          joint.x - pivot.x - x * Math.cos(radians) + y * Math.sin(radians),
          joint.y - pivot.y - x * Math.sin(radians) - y * Math.cos(radians),
          rotation,
        ];
      });
    });
    return leg.bases.flatMap((basis, index) => properties.slice(0, index < 2 ? 3 : 2)
      .map((property, channel) => ({
        partId: basis.target.partId,
        property,
        keys: poses.map((pose, frame) => ({
          timeMs: frameTimeMs(frame), value: pose[index]![channel]!, interpolationToNext: 'linear' as const,
        })),
      })));
  });
}

/** Builds an editable native action and, for travel, one ordinary Move event. */
export function planCharacterGait(project: Project, input: GaitInput, createId = () => crypto.randomUUID()): Project {
  const shot = project.shots.find(({ id }) => id === input.shotId);
  const layer = shot?.layers.find(({ id }) => id === input.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : null;
  const character = project.characters.find(({ id }) => id === characterId);
  if (!shot || !layer || layer.locked || character?.mode !== 'adaptive-parts') throw new Error('走跑需要可编辑的分件角色。');
  const { startMs, endMs, cycles } = input;
  const frames = Math.round(endMs * TIMELINE_FPS / 1000) - Math.round(startMs * TIMELINE_FPS / 1000);
  if (!isValidFrameTime(startMs) || !isValidFrameTime(endMs) || endMs > shot.durationMs ||
    !Number.isInteger(cycles) || cycles < 1 || cycles > 12 || frames < cycles * (input.gait === 'walk' ? 12 : 10) || frames > 288 ||
    (input.gait !== 'walk' && input.gait !== 'run') || (input.direction !== 1 && input.direction !== -1)) {
    throw new Error('请选择镜头内的有效区段。每周期走路至少 12 帧，跑步至少 10 帧，总长最多 288 帧。');
  }
  const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
  const permitted = new Set(gaitPartOptions(character, clip).map(({ id }) => id));
  const requiredIds = [input.parts.left, input.parts.right].flatMap(({ thigh, shin, foot }) => [thigh, shin, foot]);
  const followers = [input.parts.left.footFollower, input.parts.right.footFollower].filter(Boolean) as string[];
  const ids = [...requiredIds, ...followers];
  if (new Set(ids).size !== ids.length || ids.some((id) => !permitted.has(id))) {
    throw new Error('请选择不同且可见的大腿、小腿、脚与跟随部件。');
  }
  if (clip.tracks.some((track) => track.target.kind === 'character-part' && ids.includes(track.target.partId) &&
    track.keys.some(({ value }) => value !== (track.property.startsWith('transform.scale') ? 1 : 0)))) {
    throw new Error('所选腿部已有动画，请选未编排腿部动作的实例。');
  }
  if (shot.timelineEvents.some((event) => event.layerId === layer.id &&
    event.startMs <= endMs && startMs <= event.endMs &&
    (event.type === 'move' || event.type === 'shake' || event.type === 'scale' || event.type === 'flip'))) {
    throw new Error('所选区段已有位置或变换事件，请选择空闲区段。');
  }
  if ((character.actions?.length ?? 0) >= 64) throw new Error('角色动作库已满。');

  const legs = [calibrateLeg(project, character, clip, input.parts.left), calibrateLeg(project, character, clip, input.parts.right)];
  const distance = Math.min(...legs.map(({ length }) => length)) * (input.gait === 'walk' ? 0.44 : 0.78);
  const description = input.gait === 'walk' ? '走路' : '跑步';
  const names = new Set(character.actions?.map(({ name }) => name));
  let name = description;
  for (let suffix = 2; names.has(name); suffix += 1) name = `${description} ${suffix}`;
  const action = LayeredCharacterActionSchema.parse({ id: createId(), name, kind: 'layered',
    tracks: cycleTracks(legs, clip, input, frames, distance) });
  const authored = ProjectSchema.parse({ ...project, characters: project.characters.map((candidate) =>
    candidate === character ? { ...character, actions: [...(character.actions ?? []), action] } : candidate) });
  const planned = upsertCharacterActionEvent(authored, shot.id, layer.id, { actionId: action.id, startMs, endMs }, createId);
  if (!input.travel) return planned;
  const from = evaluateLayerMotionAtTime(layer, shot.timelineEvents, startMs).mainPosition;
  const pose = evaluateShotAtTime(shot, startMs, project).layers.find(({ id }) => id === layer.id)!;
  const radians = pose.rotationDeg * Math.PI / 180;
  const travel = input.direction * (pose.flipX ? -1 : 1) * distance * cycles * pose.scaleX;
  const to = { x: from.x + Math.cos(radians) * travel, y: from.y + Math.sin(radians) * travel };
  return ProjectSchema.parse({ ...planned, shots: planned.shots.map((candidate) => candidate.id === shot.id
    ? { ...candidate, timelineEvents: [...candidate.timelineEvents, {
        id: createId(), type: 'move', layerId: layer.id, startMs, endMs, from, to, easing: 'linear',
      }] } : candidate) });
}

/** Routes an odd or even count through the same calibrated leg solver as walk/run.
 * Each editable Action owns one native step, while the final Move endpoint holds the stop. */
export function planCharacterSteps(project: Project, input: CharacterStepsInput, createId = () => crypto.randomUUID()): Project {
  const shot = project.shots.find(({ id }) => id === input.shotId);
  const layer = shot?.layers.find(({ id }) => id === input.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : null;
  const character = project.characters.find(({ id }) => id === characterId);
  if (!shot || !layer || layer.locked || character?.mode !== 'adaptive-parts') throw new Error('分步排演需要可编辑的分件角色。');
  const { startMs, endMs, steps, firstSide, rhythmSourceId, direction } = input;
  const namedRhythm = rhythmSourceId && gaitRhythmOptions(project, steps).find(row => row.id === rhythmSourceId);
  if (rhythmSourceId && (!namedRhythm || input.rhythm)) throw new Error('所选节奏已不可用，请重新选择。');
  const rhythm = namedRhythm ? namedRhythm.rhythm : input.rhythm;
  const startFrame = Math.round(startMs * TIMELINE_FPS / 1000);
  const frames = Math.round(endMs * TIMELINE_FPS / 1000) - startFrame;
  const minFrames = input.gait === 'walk' ? 6 : 5;
  if (!isValidFrameTime(startMs) || !isValidFrameTime(endMs) || startMs < 0 || endMs >= shot.durationMs ||
      !Number.isInteger(steps) || steps < 1 || steps > MAX_GAIT_STEPS || frames < steps * minFrames || frames > 288 ||
      (direction !== 1 && direction !== -1) || (input.gait !== 'walk' && input.gait !== 'run') ||
      (firstSide !== 'left' && firstSide !== 'right') ||
      (rhythm && (rhythm.length !== steps || rhythm.some(weight => !Number.isFinite(weight) || weight <= 0 || weight > 10000)))) {
    throw new Error('请选择有效的步数、节奏和镜头内的停点。');
  }
  const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
  const permitted = new Set(gaitPartOptions(character, clip).map(({ id }) => id));
  const partIds = [input.parts.left, input.parts.right].flatMap(leg =>
    [leg.thigh, leg.shin, leg.foot, ...(leg.footFollower ? [leg.footFollower] : [])]);
  if (new Set(partIds).size !== partIds.length || partIds.some(id => !permitted.has(id))) {
    throw new Error('请选择不同且可见的大腿、小腿、脚与跟随部件。');
  }
  if (clip.tracks.some(track => track.target.kind === 'character-part' && partIds.includes(track.target.partId) &&
      track.keys.some(({ value }) => value !== (track.property.startsWith('transform.scale') ? 1 : 0)))) {
    throw new Error('原腿部已有逐键动画。选择空闲实例或先留存原表演。');
  }
  const legBoneIds = new Set<string>();
  const bones = character.bones ?? [];
  const boneById = new Map(bones.map(bone => [bone.id, bone]));
  const childrenByParent = new Map<string, string[]>();
  for (const bone of bones) {
    if (bone.parentBoneId === null) continue;
    const list = childrenByParent.get(bone.parentBoneId) ?? [];
    list.push(bone.id);
    childrenByParent.set(bone.parentBoneId, list);
  }
  const boundLegBones = bones.filter(bone => bone.partId && partIds.includes(bone.partId));
  for (const bone of boundLegBones) {
    let cursor: string | null = bone.id;
    while (cursor && !legBoneIds.has(cursor)) {
      const current = boneById.get(cursor);
      if (!current) break;
      legBoneIds.add(cursor);
      cursor = current.parentBoneId;
    }
    const queue = [...(childrenByParent.get(bone.id) ?? [])];
    while (queue.length) {
      const childId = queue.pop()!;
      if (legBoneIds.has(childId)) continue;
      legBoneIds.add(childId);
      queue.push(...(childrenByParent.get(childId) ?? []));
    }
  }
  if (shot.timelineEvents.some(event => event.layerId === layer.id && event.startMs <= endMs && event.endMs > startMs &&
    (['move', 'shake', 'scale', 'flip'].includes(event.type) ||
      (event.type === 'character-action' && character.actions?.some(action => action.id === event.actionId &&
        (!('kind' in action) || action.tracks.some(track => partIds.includes(track.partId)) ||
          (action.boneTracks?.some(track => legBoneIds.has(track.boneId)) ?? false))))))) {
    throw new Error('步态或停点与现有位移或腿部动作冲突。原表演未改。');
  }
  if ((character.actions?.length ?? 0) + steps > 64) throw new Error('角色动作库没有足够空间容纳各步。');

  const legs = [calibrateLeg(project, character, clip, input.parts.left), calibrateLeg(project, character, clip, input.parts.right)];
  const legLength = Math.min(...legs.map(leg => leg.length));
  const weights = rhythm ?? Array.from({ length: steps }, () => 1);
  const totalWeight = weights.reduce((total, value) => total + value, 0);
  let progress = 0;
  const cuts = [0, ...weights.map(weight => {
    progress += weight;
    return Math.round(frames * progress / totalWeight);
  })];
  if (cuts.some((cut, index) => index > 0 && cut - cuts[index - 1]! < minFrames)) throw new Error('某一步太短，无法保持落地。');
  const pose = evaluateShotAtTime(shot, startMs, project).layers.find(entry => entry.id === layer.id)!;
  const nominal = legLength * (input.gait === 'walk' ? 0.44 : 0.78);
  const stageScale = Math.abs(pose.scaleX);
  const stageDistance = input.distance ?? nominal * steps / 2 * stageScale;
  if (!Number.isFinite(stageDistance) || stageDistance <= 0 || stageScale <= 0 ||
      stageDistance / stageScale / (steps / 2) > legLength * 0.95) {
    throw new Error('停点超出这个角色的可达步幅；请缩短距离或增加步数。');
  }
  const clock = (frame: number) => {
    let index = 0;
    while (index < steps && frame >= cuts[index + 1]!) index++;
    return index === steps ? steps / 2 : (index + (frame - cuts[index]!) / (cuts[index + 1]! - cuts[index]!)) / 2;
  };
  const tracks = cycleTracks(legs, clip, { ...input, cycles: steps / 2, travel: true }, frames,
    stageDistance / stageScale / (steps / 2), clock, firstSide);
  const occupied = new Set(character.actions?.map(action => action.name));
  const stepSide = (index: number) => index % 2 === 0 ? firstSide : firstSide === 'left' ? 'right' : 'left';
  const actions = cuts.slice(0, -1).map((start, index) => {
    const side = stepSide(index);
    const label = `第 ${index + 1} 步 · ${side === 'left' ? '左' : '右'}脚`;
    let name = label;
    for (let suffix = 2; occupied.has(name); suffix++) name = `${label} (${suffix})`;
    occupied.add(name);
    return LayeredCharacterActionSchema.parse({ id: createId(), name, kind: 'layered',
      tracks: tracks.map(track => ({ ...track, keys: track.keys.slice(start, cuts[index + 1]! + 1)
        .map((key, frame) => ({ ...key, timeMs: frameTimeMs(frame) })) })) });
  });
  let planned = ProjectSchema.parse({ ...project, characters: project.characters.map(candidate =>
    candidate === character ? { ...character, actions: [...(character.actions ?? []), ...actions] } : candidate) });
  const from = evaluateLayerMotionAtTime(layer, shot.timelineEvents, startMs).mainPosition;
  const radians = pose.rotationDeg * Math.PI / 180;
  const signedDistance = direction * (pose.flipX ? -1 : 1) * stageDistance;
  const position = (n: number) => ({ x: from.x + Math.cos(radians) * signedDistance * n / steps,
    y: from.y + Math.sin(radians) * signedDistance * n / steps });
  const moves = actions.map((action, index) => {
    const time = { startMs: frameTimeMs(startFrame + cuts[index]!), endMs: frameTimeMs(startFrame + cuts[index + 1]!) };
    planned = upsertCharacterActionEvent(planned, shot.id, layer.id, { actionId: action.id, ...time }, createId);
    return { id: createId(), type: 'move' as const, layerId: layer.id, ...time, from: position(index),
      to: position(index + 1), easing: 'linear' as const };
  });
  planned = ProjectSchema.parse({ ...planned, shots: planned.shots.map(candidate => candidate.id === shot.id
    ? { ...candidate, timelineEvents: [...candidate.timelineEvents, ...moves] } : candidate) });
  const lastOccurrence = (side: 'left' | 'right') => Math.max(0, ...(shot.timelineMarkers ?? []).flatMap(marker =>
    marker.footContact?.layerId === layer.id && marker.footContact.side === side ? [marker.footContact.occurrence] : []));
  const occurrence = { left: lastOccurrence('left'), right: lastOccurrence('right') };
  // Timing is a proposal even when rhythm is borrowed. Leave the shoe points
  // unset rather than mislabel an ankle or unobserved pixel as a contact.
  for (const [index, action] of actions.entries()) {
    const side = stepSide(index), frame = startFrame + cuts[index + 1]!;
    planned = setFootContactMarker(planned, shot.id, { layerId: layer.id, side, occurrence: ++occurrence[side],
      phase: 'landing', origin: 'inferred', source: { kind: 'gait-action', version: action.id, frame: cuts[index + 1]! - cuts[index]!, fps: TIMELINE_FPS },
      frame, range: { first: startFrame + cuts[index]!, last: frame } }).project;
  }
  return planned;
}
