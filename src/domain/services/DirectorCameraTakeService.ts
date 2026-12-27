import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { planActorCameraKeys } from '../actor-camera-framing';
import { DirectorCameraRequestSchema, type DirectorCameraRequest } from '../models/editorialCameraCut';
import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { editorialTimeForSource } from '../selectors/editorialTiming';
import { resolveTimelineFrameTime } from '../timeline/frame-grid';
import { saveEditorialSequence } from './EditorialSequenceService';
import { setAdjustmentLayer } from './AdjustmentLayerService';
import { shotTakeOverrides } from './RehearsalChanges';

export function directorCameraDigest(revision: number, request: DirectorCameraRequest, session: { sessionId: string; projectId: string; instanceId: number }) {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify({ contract: 'director-camera-1', revision,
    session, request: DirectorCameraRequestSchema.parse(request) }))));
}

export function planDirectorCamera(project: Project, raw: DirectorCameraRequest) {
  const input = DirectorCameraRequestSchema.parse(raw);
  const sequence = editorialSequence(project, input.sequenceId);
  const clock = editorialClock(editorialView(project, input.sequenceId));
  const span = clock.spans.find(row => row.occurrence?.id === input.occurrenceId);
  const occurrence = span?.occurrence;
  const source = project.shots.find(row => row.id === occurrence?.shotId);
  if (!sequence || !span || !occurrence || !source || span.reverse || occurrence.exchange?.gap || span.rate !== 1)
    throw new Error('请选择原速向前播放的一个明确出镜。');
  assertShotEditable(project, source.id);
  if (sequence.cameraCut || sequence.cameraBorrow || sequence.verticalCut || occurrence.pickupSelection || occurrence.cueRetimeSelection ||
      occurrence.rehearsalDraft || occurrence.selectionReasonTakeId || occurrence.selectionReason || source.sharedSceneLink)
    throw new Error('已有专用试剪、共享场景或已固定演法，请保留原方案并另选普通出镜。');
  const shot = span.shot, camera = shot.camera;
  const automatic = !camera || camera.mode === 'speaker-focus';
  if (camera && (camera.mode !== 'static' && camera.mode !== 'manual' && camera.mode !== 'speaker-focus' ||
      camera.keys.length > (automatic ? 0 : 1) ||
      camera.keys.some(row => row.dialogueAnchorId) || camera.overrides?.length || camera.keys.some(row => row.rotationDeg !== 0)) ||
      shot.effectCues?.some(row => row.cameraKeyTimes?.length))
    throw new Error('当前摄影含复杂运镜或关联键，保留手调原机位；请另选简单机位。');
  const next = clock.spans[span.index + 1];
  const start = input.startMs, end = input.endMs;
  if (start < span.sourceInMs + span.transitionMs || end > span.sourceOutMs - (next?.transitionMs ?? 0) ||
      [start, end].some(time => resolveTimelineFrameTime(time, shot.durationMs, project.fps) !== time))
    throw new Error('构图范围须位于本次出镜无转场的正式原始画格。');
  const { actor, keys, overrides, fallbackFrames } = planActorCameraKeys(project, shot, input, automatic);
  let alternate: Shot = { ...shot, camera: automatic
    ? { mode: 'hybrid', keys, overrides,
      ...(camera?.autoFraming && { autoFraming: camera.autoFraming }),
      ...(!camera && { inheritLegacyMode: true as const }) }
    : { mode: 'manual', keys } };
  if (input.focus && fallbackFrames.length) throw new Error('局部焦点范围含未知遮挡；可关闭焦点保留合法摄影候选。');
  if (input.focus) {
    // Grade affects only the explicitly selected actor, from the same bounded time window.
    const layerInput = { adjustment: { enabled: true, scope: { kind: 'objects' as const, layerIds: [actor.id] } },
      title: '演员局部焦点', zIndex: Math.max(-1, ...source.layers.map(row => row.zIndex), ...alternate.layers.map(row => row.zIndex)) + 1, effectStack: [{ id: crypto.randomUUID(), enabled: true,
        settings: { kind: 'grade' as const, hue: 0, saturation: 1, brightness: 1.12, contrast: 1 },
        keys: [...(start > 0 ? [{ property: 'enabled', timeMs: 0, value: false, interpolation: 'step' as const }] : []),
          { property: 'enabled', timeMs: start, value: true, interpolation: 'step' as const },
          { property: 'enabled', timeMs: end, value: false, interpolation: 'step' as const }] }] };
    const effect = setAdjustmentLayer(project, source.id, layerInput).layer;
    alternate = { ...alternate, layers: [...alternate.layers, effect] };
  }
  const set = project.shotTakes?.find(row => row.shotId === source.id);
  const activeId = set?.activeId ?? crypto.randomUUID();
  const takes = [...(set?.takes ?? [{ id: activeId, name: '原版', overrides: [] }])];
  let name = '独立导演机位';
  for (let i = 2; takes.some(row => row.name === name); i++) name = '独立导演机位 ' + i;
  const takeId = crypto.randomUUID();
  takes.push({ id: takeId, name, overrides: shotTakeOverrides(source, alternate) });
  const candidate = ProjectSchema.parse({ ...project, shotTakes: [
    ...(project.shotTakes ?? []).filter(row => row.shotId !== source.id), { shotId: source.id, activeId, takes }] });
  const updated = saveEditorialSequence(candidate, { ...sequence,
    occurrences: sequence.occurrences.map(row => row.id === occurrence.id ? { ...row, takeId } : row) });
  return { project: updated, takeId, occurrenceId: occurrence.id, shotId: source.id, sequenceId: sequence.id,
    startAtMs: editorialTimeForSource(span, start), fallbackFrames, keyCount: keys.length, evidence: 'authored-geometry-not-pixel-proof' as const };
}
