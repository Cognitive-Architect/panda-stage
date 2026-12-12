import type { Project, Shot } from '../models';
import { ProjectSchema } from '../models/project';
import { dialogueAnchorTargetTimes, type DialogueAnchor } from '../models/dialogueAnchor';
import type { PlannedPerformanceRow } from '../scene/scriptPerformancePlanner';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { isBatchShiftableEvent, TimelineEventBatchService } from './TimelineEventBatchService';

export interface DialogueAnchorEdit {
  shotId: string;
  dialogueId: string;
  edge: DialogueAnchor['edge'];
  eventId?: string;
  anchorId?: string;
  offsetMs?: number;
}

const anchorTime = (line: Shot['dialogues'][number], edge: DialogueAnchor['edge']) => edge === 'start' ? line.startMs : line.endMs;
const putShot = (project: Project, shot: Shot): Project => ({
  ...project, shots: project.shots.map(row => row.id === shot.id ? shot : row),
});
const update = (project: Project, shot: Shot) => ProjectSchema.parse({ ...putShot(project, shot), updatedAt: new Date().toISOString() });

function moveGroup(project: Project, shotId: string, anchor: DialogueAnchor, deltaMs: number): Project {
  const shot = project.shots.find(row => row.id === shotId)!;
  const times = dialogueAnchorTargetTimes(shot, anchor);
  if (!times.length || !deltaMs) return project;
  const target = anchor.target;
  const batch = new TimelineEventBatchService();
  if (target.kind === 'event') {
    const plan = batch.plan(project, { shotId, eventIds: [target.eventId], edit: { action: 'shift', deltaMs } });
    if (plan.entries.length !== 1) throw new Error('关联动作无法移动。');
    return batch.apply(project, { shotId, eventIds: [target.eventId], edit: { action: 'shift', deltaMs } });
  }
  const first = times[0]!;
  const wanted = first + deltaMs;
  if (wanted < 0 || wanted > shot.durationMs) throw new Error('关联关键帧超出镜头范围。');
  const frames = frameIndexForTimeMs(wanted) - frameIndexForTimeMs(first);
  if (!frames) return project;
  if (target.kind === 'motion') {
    const layer = shot.layers.find(row => row.id === target.layerId)!;
    if (layer.locked) throw new Error('关联表演图层已锁定。');
    const uniqueTimes = [...new Set(times)];
    for (const track of layer.shotMotion?.tracks ?? []) {
      if (track.target.kind === 'layer' && track.keys.some(key => uniqueTimes.includes(key.timeMs) && key.dialogueAnchorId !== anchor.id)) {
        throw new Error('关联关键帧与手工属性共享同一帧，未修改原表演。');
      }
    }
    // Ask the actual composite key planner for frame-relative moves.
    const layerMotionSpans = [{ id: anchor.id, layerId: layer.id, startMs: first, endMs: times.at(-1)!, keyTimesMs: uniqueTimes }];
    return batch.apply(project, { shotId, layerMotionSpans, edit: { action: 'shift', deltaMs: frameTimeMs(frameIndexForTimeMs(wanted)) - first } });
  }
  const camera = shot.camera!;
  const unselected = camera.keys.filter(key => key.dialogueAnchorId !== anchor.id).map(key => key.timeMs);
  const last = lastValidFrameTime(shot.durationMs);
  const keys = camera.keys.map(key => {
    if (key.dialogueAnchorId !== anchor.id) return key;
    const index = frameIndexForTimeMs(key.timeMs) + frames;
    const timeMs = frameTimeMs(index);
    if (index <= 0 || timeMs > last || unselected.some(time => time >= Math.min(key.timeMs, timeMs) && time <= Math.max(key.timeMs, timeMs))) {
      throw new Error('关联运镜关键帧遇到镜头边界或已有关键帧。');
    }
    return { ...key, timeMs };
  }).sort((a, b) => a.timeMs - b.timeMs);
  return update(project, { ...shot, camera: { ...camera, keys } });
}

/** Dialogue's own transaction is the only owner of automatic temporal changes. */
export function followDialogueAnchors(project: Project, previous: Shot, replacement: Shot, alreadyMoved?: ReadonlySet<string>): Shot {
  if (!previous.dialogueAnchors?.length) return replacement;
  let candidate = putShot(project, replacement);
  const lineById = new Map(replacement.dialogues.map(row => [row.id, row]));
  const edits = previous.dialogueAnchors.flatMap(anchor => {
    if (alreadyMoved?.has(anchor.id)) return [];
    const before = previous.dialogues.find(row => row.id === anchor.dialogueId);
    const after = lineById.get(anchor.dialogueId);
    if (!before || !after) return []; // removal unbinds without deleting performance
    const deltaMs = anchorTime(after, anchor.edge) - anchorTime(before, anchor.edge);
    const startMs = dialogueAnchorTargetTimes(previous, anchor)[0];
    return deltaMs && startMs !== undefined ? [{ anchor, deltaMs, startMs }] : [];
  });
  // Clear the leading edge before moving another group into it.
  edits.sort((a, b) => Math.sign(a.deltaMs) - Math.sign(b.deltaMs) ||
    Math.sign(a.deltaMs) * (b.startMs - a.startMs));
  for (const { anchor, deltaMs } of edits) {
    try {
      candidate = moveGroup(candidate, replacement.id, anchor, deltaMs);
    } catch (error) {
      throw new Error(`关联表演没有安全的目标位置：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return candidate.shots.find(row => row.id === replacement.id)!;
}

export function editDialogueAnchor(project: Project, input: DialogueAnchorEdit): Project {
  const shot = project.shots.find(row => row.id === input.shotId);
  const line = shot?.dialogues.find(row => row.id === input.dialogueId);
  if (!shot || !line || line.endMs <= line.startMs) throw new Error('请选择当前镜头已排轴的对白。');
  const old = shot.dialogueAnchors?.find(anchor => input.anchorId ? anchor.id === input.anchorId :
    anchor.target.kind === 'event' && anchor.target.eventId === input.eventId);
  if (input.anchorId && !old) throw new Error('关联已经失效。');
  const event = input.eventId && shot.timelineEvents.find(row => row.id === input.eventId);
  if (!old && (!event || !isBatchShiftableEvent(event))) throw new Error('这个表演不支持对白锚点。');
  if (event && shot.layers.find(row => row.id === event.layerId)?.locked) throw new Error('该表演图层已锁定。');
  const target = old?.target ?? { kind: 'event' as const, eventId: input.eventId! };
  const anchor: DialogueAnchor = { id: old?.id ?? crypto.randomUUID(), dialogueId: line.id, edge: input.edge, offsetMs: 0, target };
  const first = dialogueAnchorTargetTimes(shot, anchor)[0];
  if (first === undefined) throw new Error('关联表演已不存在。');
  const currentOffset = first - anchorTime(line, input.edge);
  if (old?.dialogueId === line.id && old.edge === input.edge && (input.offsetMs === undefined || input.offsetMs === currentOffset)) return project;
  const edited = input.offsetMs === undefined ? project : moveGroup(project, shot.id, anchor, input.offsetMs - currentOffset);
  const moved = edited.shots.find(row => row.id === shot.id)!;
  return update(edited, { ...moved, dialogueAnchors: [...(moved.dialogueAnchors ?? []).filter(row => row.id !== anchor.id), anchor] });
}

export function removeDialogueAnchor(project: Project, shotId: string, anchorId: string): Project {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot?.dialogueAnchors?.some(row => row.id === anchorId)) return project;
  return update(project, { ...shot, dialogueAnchors: shot.dialogueAnchors.filter(row => row.id !== anchorId) });
}

type ScriptAnchorRow = Pick<PlannedPerformanceRow, 'status' | 'shotId' | 'dialogueId' | 'layerId' | 'eventIds' | 'motionKeys' | 'cameraKeyTimes'> &
  { anchor: DialogueAnchor['edge'] };
export interface ScriptAnchorCoverage {
  readonly linked: number;
  readonly total: number;
  readonly protectedBase: number;
}

export function captureScriptDialogueAnchors<T extends ScriptAnchorRow>(project: Project, rows: readonly T[],
  id: () => string, report?: (row: T, coverage: ScriptAnchorCoverage) => void): Project {
  let candidate = project;
  for (const row of rows) {
    if (row.status !== 'ready' || !row.shotId || !row.dialogueId) continue;
    let shot = candidate.shots.find(item => item.id === row.shotId);
    if (!shot?.dialogues.some(line => line.id === row.dialogueId)) continue;
    const dialogueId = row.dialogueId;
    const qualifiedShot = shot;
    const anchors = [...(shot.dialogueAnchors ?? [])];
    let linked = 0;
    const total = row.eventIds.length + (row.cameraKeyTimes?.length ?? 0) +
      (row.motionKeys?.reduce((sum, key) => sum + key.properties.length, 0) ?? 0);
    const protectedBase = (row.cameraKeyTimes?.includes(0) ? 1 : 0) +
      (row.motionKeys?.find(key => key.timeMs === 0)?.properties.length ?? 0);
    const append = (target: DialogueAnchor['target'], anchorId = id()) => {
      anchors.push({ id: anchorId, dialogueId, edge: row.anchor, target, offsetMs: 0 });
    };
    for (const eventId of row.eventIds) {
      const event = qualifiedShot.timelineEvents.find(item => item.id === eventId);
      if (event && isBatchShiftableEvent(event) && !anchors.some(anchor =>
        anchor.target.kind === 'event' && anchor.target.eventId === eventId)) {
        append({ kind: 'event', eventId });
        linked++;
      }
    }
    if (row.motionKeys?.length && row.layerId) {
      const layer = shot.layers.find(item => item.id === row.layerId);
      if (layer?.shotMotion) {
        const anchorId = id();
        let keyCount = 0;
        const propertiesAt = new Map(row.motionKeys.map(key => [key.timeMs, new Set(key.properties)]));
        // Composite retiming moves all root properties at a time. Do not
        // claim a frame that would drag an existing or separately owned key.
        const sharedTimes = new Set(layer.shotMotion.tracks.flatMap(track =>
          track.target.kind !== 'layer' ? [] : track.keys.filter(key => propertiesAt.has(key.timeMs) &&
            (key.dialogueAnchorId || !propertiesAt.get(key.timeMs)!.has(track.property))).map(key => key.timeMs)));
        const tracks = layer.shotMotion.tracks.map(track => track.target.kind !== 'layer' ? track : {
          ...track, keys: track.keys.map(key => {
            if (!key.timeMs || sharedTimes.has(key.timeMs) ||
              !propertiesAt.get(key.timeMs)?.has(track.property)) return key;
            keyCount++;
            return { ...key, dialogueAnchorId: anchorId };
          }),
        });
        if (keyCount) {
          const motion = { ...layer.shotMotion, tracks };
          shot = { ...shot, layers: shot.layers.map(item => item.id === layer.id ? { ...item, shotMotion: motion } : item) };
          append({ kind: 'motion', layerId: layer.id, keyCount }, anchorId);
          linked += keyCount;
        }
      }
    }
    if (row.cameraKeyTimes?.length && shot.camera) {
      const anchorId = id();
      let keyCount = 0;
      const keys = shot.camera.keys.map(key => {
        if (!key.timeMs || key.dialogueAnchorId || !row.cameraKeyTimes!.includes(key.timeMs)) return key;
        keyCount++;
        return { ...key, dialogueAnchorId: anchorId };
      });
      if (keyCount) {
        shot = { ...shot, camera: { ...shot.camera, keys } };
        append({ kind: 'camera', keyCount }, anchorId);
        linked += keyCount;
      }
    }
    if (total) report?.(row, { linked, total, protectedBase });
    if (anchors.length) candidate = putShot(candidate, { ...shot, dialogueAnchors: anchors });
  }
  return candidate;
}
