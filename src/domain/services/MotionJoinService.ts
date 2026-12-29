import { evaluateAnimationTrackAtExactTime, insertAnimationTrackSample } from '../evaluate-animation-core';
import type { AnimationKey, AnimationTrack } from '../models/animationCore';
import { MotionJoinSchema } from '../models/motionJoin';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { handoffCheckpoints } from '../scene/handoffContactRole';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { shotTakeOverrides } from './RehearsalChanges';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import { locateActionJoin, actionBridge } from './LayeredActionJoin';

const order = ['pause', 'free', 'adjacent', 'trim'] as const;

function getTrack(project: Project, shotId: string, layerId: string, index: number) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const track = layer?.shotMotion?.tracks[index];
  if (!shot || !layer || !track || !track.property.startsWith('transform.')) {
    throw Error('请选当前镜头上的位置、旋转或缩放轨。');
  }
  return { shot, layer, track };
}

function protectedBeats(shot: Shot, layerId: string, track: AnimationTrack, fps: number) {
  const frame = (ms: number) => frameIndexForTimeMs(ms, fps);
  const beats = new Set([
    ...shot.timelineMarkers?.map(row => frame(row.timeMs)) ?? [],
    ...shot.effectCues?.map(row => frame(row.lastDriverMs)) ?? [],
    ...shot.dialogues.flatMap(row => [frame(row.startMs), frame(row.endMs)]),
    ...shot.audioClips.flatMap(row => [frame(row.startMs), frame(row.endMs)]),
    ...track.keys.filter(key => key.dialogueAnchorId).map(key => frame(key.timeMs)),
  ]);
  for (const layer of shot.layers) {
    for (const pass of layer.contactPasses ?? []) {
      const timing = pass.handoffTiming;
      if (pass.kind === 'handoff' && timing &&
        [layer.id, timing.first.actorId, timing.second.actorId].includes(layerId)) {
        handoffCheckpoints(timing).forEach(item => beats.add(item.frame));
      }
    }
  }
  return beats;
}

/** Reuse the selected timing/overshoot profile, not the other actor's
 * coordinates. End poses remain those of the receiving track. */
function timingProfile(track: AnimationTrack, start: number, end: number) {
  if (start < track.keys[0]!.timeMs || start >= end || end > track.keys.at(-1)!.timeMs)
    throw Error('过渡来源超出原轨，请重选两端。');
  const a = evaluateAnimationTrackAtExactTime(track, start);
  const b = evaluateAnimationTrackAtExactTime(track, end);
  if (Math.abs(a - b) < 1e-6) throw Error('这段首尾相同，请另选有位移的过渡。');
  return (u: number) => (evaluateAnimationTrackAtExactTime(track, start + (end - start) * u) - a) / (b - a);
}

export function planMotionJoin(project: Project, shotId: string, raw: unknown) {
  const input = MotionJoinSchema.parse(raw);
  const { layerId, trackIndex, atFrame, frames, style, intent, donor } = input;
  const action = input.actionEventId ? locateActionJoin(project, shotId, input) : undefined;
  const { shot, layer, track } = action ?? getTrack(project, shotId, layerId, trackIndex);
  const time = (frame: number) => frameTimeMs(frame, project.fps);
  if (time(atFrame) >= shot.durationMs || atFrame < 1) throw Error('请在镜头内选择接缝帧。');
  const beats = protectedBeats(shot, layerId, track, project.fps);
  input.protectedFrames?.forEach(f => beats.add(f));
  const used = new Set<typeof order[number]>();
  let available = 0;
  for (let f = atFrame - 1; f >= 0 && available < frames; f--) {
    const kind = order.find(k => input.space.some(space =>
      space.kind === k && space.fromFrame <= f && space.untilFrame > f));
    if (!kind || time(f) < track.keys[0]!.timeMs) break;
    used.add(kind);
    available++;
    if (beats.has(f)) break;
  }
  const gapFrames = frames - available;
  const from = time(atFrame - available), until = time(atFrame);
  const reasons = [
    ...(style === 'cut' && beats.has(atFrame) ? ['切点有指定节拍'] : []),
    ...(intent ? ['已标表演意图'] : []),
    ...(layer.locked || project.shotFinals?.some(s => s.shotId === shotId) ? ['已锁定或定稿'] : []),
    ...(shot.sharedSceneLink ? ['共享场景'] : []),
    ...(shot.creativeIntents?.some(item => item.kind === 'action' && item.layerId === layerId &&
      item.startMs < until && item.endMs > from) ? ['已编排动作'] : []),
    ...(layer.endEffectorLocks?.some(lock => !lock.activeRange ||
      (lock.activeRange.startMs < until && lock.activeRange.endMs > from)) ? ['末端锁'] : []),
  ];
  const signature = bytesToHex(sha256(stableReceiptJson([project.id, shotId, input, track, reasons, available,
    action && [action.actor.actions, layer, shot.timelineEvents.filter(e => 'layerId' in e && e.layerId === layerId)],
    donor && getTrack(project, donor.shotId, donor.layerId, donor.trackIndex).track])));
  const meta = { style, signature, available, gapFrames, used: [...used], fromFrame: atFrame - available, atFrame,
    reasons, reviewOnly: reasons.length > 0 };
  if (style === 'original') return { ...meta, status: 'original' as const, project };
  if (gapFrames) return { ...meta, status: 'short' as const, project };
  const gesture = action && actionBridge(project, action, from, until);
  const keys = gesture ? [] : insertAnimationTrackSample(insertAnimationTrackSample(track.keys, from), until);
  const first: Pick<AnimationKey, 'value' | 'dialogueAnchorId'> = gesture?.first ?? keys.find(k => k.timeMs === from)!;
  const last = gesture?.last ?? keys.find(k => k.timeMs === until)!;
  let profile: ((u: number) => number) | undefined;
  if (donor) {
    const source = getTrack(project, donor.shotId, donor.layerId, donor.trackIndex);
    if (source.track.property !== track.property || time(donor.untilFrame) >= source.shot.durationMs)
      throw Error('请选相同属性的有效过渡。');
    profile = timingProfile(source.track, time(donor.fromFrame), time(donor.untilFrame));
  }
  const bridge: AnimationKey[] = [];
  const delta = last.value - first.value;
  if (style === 'cut' && (input.advance ?? 1) >= frames) throw Error('切点需要留在所选范围内。');
  for (let i = 0; i < frames; i++) {
    const u = i / frames;
    const p = profile ? profile(u) : u * u * (3 - 2 * u);
    // A short anticipation moves opposite the intended direction and
    // converges on the same hit, never introducing a later settling beat.
    const amount = style === 'cut' ? Number(i >= frames - (input.advance ?? 1))
      : style === 'exaggerated' ? p - 0.16 * Math.sin(2 * Math.PI * u) : p;
    const value = first.value + delta * amount;
    if (track.property.startsWith('transform.scale') && value <= 0) throw Error('本次预备会翻转形体，请缩短或换自然过渡。');
    bridge.push({ timeMs: time(atFrame - frames + i), value, interpolationToNext: style === 'cut' ? 'step' : 'linear',
      ...(i === 0 && first.dialogueAnchorId ? { dialogueAnchorId: first.dialogueAnchorId } : {}) });
  }
  if (gesture) return { ...meta, status: 'planned' as const, project: gesture.overlay(bridge) };
  const motion = layer.shotMotion!;
  const nextKeys = [...keys.filter(k => k.timeMs < from), ...bridge, ...keys.filter(k => k.timeMs >= until)];
  const changed = { ...layer, shotMotion: { ...motion, tracks: motion.tracks.map(t =>
    t === track ? { ...track, keys: nextKeys } : t) } };
  const candidate = ProjectSchema.parse({ ...project, shots: project.shots.map(s => s === shot
    ? { ...s, layers: shot.layers.map(l => l === layer ? changed : l) } : s) });
  return { ...meta, status: 'planned' as const, project: candidate };
}

/** A protected gesture may be retained as an inactive take. Switching to
 * that take still goes through the regular locked-layer checks. */
export function adoptMotionJoin(project: Project, shotId: string, input: unknown, signature: string, saveAs?: string) {
  const trial = planMotionJoin(project, shotId, input);
  if (trial.signature !== signature) throw Error('过渡来源或目标已变化，请重试。');
  if (trial.status !== 'planned') throw Error('请先试演放得下的过渡。');
  if (!saveAs) {
    if (trial.reviewOnly) throw Error('涉及已有表演或保护，请另存镜头方案。');
    return trial.project;
  }
  const base = project.shots.find(s => s.id === shotId)!;
  const proposed = trial.project.shots.find(s => s.id === shotId)!;
  const stored = project.shotTakes?.find(row => row.shotId === shotId);
  const activeId = stored?.activeId ?? crypto.randomUUID();
  const old = stored?.takes ?? [{ id: activeId, name: '原版', overrides: [] }];
  if (old.some(t => t.name === saveAs.trim())) throw Error('已有同名方案，请换一个名称。');
  const extra = { id: crypto.randomUUID(), name: saveAs.trim(), overrides: shotTakeOverrides(base, proposed) };
  return ProjectSchema.parse({ ...project, characters: trial.project.characters, shotTakes: [
    ...(project.shotTakes ?? []).filter(row => row.shotId !== shotId),
    { shotId, activeId, takes: [...old, extra] },
  ] });
}
