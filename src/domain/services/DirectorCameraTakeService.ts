import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { solveCameraCenterForWorldPoint } from '../camera-projection';
import { measureShotLayerWorldBounds } from '../layout/layerAlignDistribute';
import { DirectorCameraRequestSchema, type DirectorCameraRequest } from '../models/editorialCameraCut';
import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import type { ShotCameraKey, ShotCameraOverride } from '../models/shotCamera';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { editorialTimeForSource } from '../selectors/editorialTiming';
import { compareCameraDrawingLayers, prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { frameIndexForTimeMs, frameTimeMs, resolveTimelineFrameTime } from '../timeline/frame-grid';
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
  const actor = shot.layers.find(row => row.id === input.actorLayerId && row.source.kind === 'character');
  if (!actor || actor.locked) throw new Error('请选择未锁定的明确演员。');
  const next = clock.spans[span.index + 1];
  const start = input.startMs, end = input.endMs;
  if (start < span.sourceInMs + span.transitionMs || end > span.sourceOutMs - (next?.transitionMs ?? 0) ||
      [start, end].some(time => resolveTimelineFrameTime(time, shot.durationMs, project.fps) !== time))
    throw new Error('构图范围须位于本次出镜无转场的正式原始画格。');
  const first = frameIndexForTimeMs(start, project.fps);
  const last = frameIndexForTimeMs(end, project.fps);
  if (last - first > 720) throw new Error('请将一次摄影候选限定在720帧以内。');
  // A camera-less Shot inherits the caller's live camera choice; no fixed
  // sample can represent that automatic base throughout the original clock.
  // Only simple explicit static/manual originals need a held fallback pose.
  const pose = automatic ? undefined : prepareShotCamera(project, shot, 'static')(start);
  const original = { centerX: pose?.centerX ?? project.width / 2, centerY: pose?.centerY ?? project.height / 2,
    zoom: pose?.zoom ?? 1, rotationDeg: 0 };
  const measure = (time: number) => {
    const all = measureShotLayerWorldBounds(project, shot, time);
    const target = all.measurements.get(actor.id);
    if (!target || target.cameraSpace !== 'world' || target.evaluated.parentSpaceUnavailable || target.evaluated.parentAttachmentFallback ||
      target.evaluated.opacity <= 0 || (target.evaluated.effectiveDepth ?? 0) !== 0) return undefined;
    // Draw order is the evaluated renderer order, not the authored Z index.
    // An unavailable visible foreground, screen-space or differently projected
    // plane is not evidence that the actor is unobstructed.
    const evaluated = evaluateShotAtTime(shot, time, project).layers;
    for (const layer of evaluated) {
      if (layer.id === actor.id || layer.control || !layer.visible || layer.opacity <= 0) continue;
      if (layer.parentSpaceUnavailable || layer.parentAttachmentFallback) return undefined;
      if (compareCameraDrawingLayers(layer, target.evaluated) < 0) continue;
      const other = all.measurements.get(layer.id);
      if (!other) return undefined;
      const a = target.worldBounds, b = other.worldBounds;
      if (other.cameraSpace !== 'world' || (other.evaluated.effectiveDepth ?? 0) !== 0 ||
        a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY) return undefined;
    }
    return target;
  };
  const fit = input.framing === 'wide' ? .4 : input.framing === 'medium' ? .72 : .9;
  const horizontal = input.horizontal === 'left' ? .35 : input.horizontal === 'right' ? .65 : .5;
  const firstTarget = measure(start);
  const keys: ShotCameraKey[] = [];
  const fallbackFrames: number[] = [];
  const overrides: ShotCameraOverride[] = [];
  let overrideStart: number | undefined;
  const closeOverride = (endMs: number) => {
    if (overrideStart === undefined) return;
    overrides.push({ id: crypto.randomUUID(), startMs: overrideStart, endMs, blendInMs: 0, blendOutMs: 0 });
    overrideStart = undefined;
  };
  if (!automatic && start > 0) keys.push({ ...original, timeMs: 0, interpolationToNext: 'step' });
  for (let frame = first; frame < last; frame++) {
    const timeMs = frameTimeMs(frame, project.fps);
    const target = measure(timeMs);
    const aim = input.followDelayFrames === undefined ? firstTarget : measure(frameTimeMs(Math.max(first, frame - input.followDelayFrames), project.fps));
    const bounds = aim?.worldBounds;
    const zoom = bounds ? Math.min(4, fit * project.height / Math.max(1, bounds.height),
      2 * Math.min(horizontal, 1 - horizontal) * project.width / Math.max(1, bounds.width)) : original.zoom;
    const center = bounds && solveCameraCenterForWorldPoint(bounds.centerX, bounds.centerY, project.width, project.height,
      zoom, 0, 'world', horizontal);
    const cameraPose = target && center ? { ...center, zoom, rotationDeg: 0 } : original;
    // If delayed aim loses the full actor from the actual camera view, retain the original.
    const transform = target && resolveLayerCameraTransform(target.evaluated, cameraPose, project.width, project.height);
    const fits = target && transform && target.worldBounds.minX * transform.scaleX + transform.x - transform.offsetX * transform.scaleX >= -1e-5 &&
      target.worldBounds.maxX * transform.scaleX + transform.x - transform.offsetX * transform.scaleX <= project.width + 1e-5 &&
      target.worldBounds.minY * transform.scaleY + transform.y - transform.offsetY * transform.scaleY >= -1e-5 &&
      target.worldBounds.maxY * transform.scaleY + transform.y - transform.offsetY * transform.scaleY <= project.height + 1e-5;
    const accepted = !!(target && center && fits);
    if (!accepted) fallbackFrames.push(timeMs);
    if (automatic) {
      if (!accepted) { closeOverride(timeMs); continue; }
      overrideStart ??= timeMs;
    }
    const key: ShotCameraKey = { ...(accepted ? cameraPose : original), timeMs, interpolationToNext: 'step' };
    const prior = keys.at(-1);
    if (!prior || prior.centerX !== key.centerX || prior.centerY !== key.centerY || prior.zoom !== key.zoom) keys.push(key);
  }
  if (fallbackFrames.length === last - first) throw new Error('所选范围没有可核对的演员构图，请保留原机位。');
  closeOverride(end);
  if (!automatic) keys.push({ ...original, timeMs: end, interpolationToNext: 'step' });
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
