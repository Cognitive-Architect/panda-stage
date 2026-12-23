import { editLayerContactMark } from '../../domain/services/LayerContactMarkService';
import { legacyCharacterBakeExpressions } from '../../domain/services/CharacterControllerService';
import { bakeLayerMotionRange, editLayerMotionBake } from '../../domain/services/ProceduralMotionBakeService';
import { LayerService, evaluateShotAtTime, type Layer, type Project, type Shot } from '../../domain';
import { removeLayerDepthKey, setLayerDepth, setLayerDepthKey } from '../../domain/layer-depth';
import { listPinWarpHandles, readPinWarpTopology, resolvePinWarpAuthoringTimeMs } from '../../domain/pin-warp';
import { resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'layer.visual.edit' }>;

export function summarizeDesktopLayerVisual(project: Project, shot: Shot, layer: Layer, timeMs?: number) {
  const sampled = timeMs === undefined ? undefined : evaluateShotAtTime(shot, timeMs, project, { observeActionMix: true });
  const active = sampled?.layers.find(item => item.id === layer.id);
  const warp = active?.pinWarp;
  const passes = active?.adjustments ?? [];
  let remainingEffects = 32;
  let adjustmentsTruncated = passes.length > 16;
  const adjustments = passes.slice(0, 16).map(pass => {
    const effects = pass.effects.slice(0, remainingEffects);
    remainingEffects -= effects.length;
    adjustmentsTruncated ||= effects.length !== pass.effects.length;
    return { sourceLayerId: pass.id, ...(pass.maskLayerId && { maskLayerId: pass.maskLayerId }),
      effectCount: pass.effects.length, effects };
  });
  return {
    shotId: shot.id, layerId: layer.id,
    capabilities: new LayerService().inspectVisualEditCapabilities(project, shot.id, layer.id),
    authored: { contactMarks: layer.contactMarks ?? [],
      ...(layer.doorGrip && { doorGrip: { actorLayerId: layer.doorGrip.actorLayerId, sourceEventId: layer.doorGrip.sourceEventId,
        hingeMarkId: layer.doorGrip.hingeMarkId, gripMarkId: layer.doorGrip.gripMarkId, handBoneId: layer.doorGrip.handBoneId,
        gripFrame: layer.doorGrip.gripFrame, handoffFrame: layer.doorGrip.handoffFrame, releaseFrame: layer.doorGrip.releaseFrame,
        recoveryFrame: layer.doorGrip.recoveryFrame, eventId: layer.doorGrip.eventId, releaseMarkerId: layer.doorGrip.releaseMarkerId } }),
 maskTargets: layer.maskTargets ?? null, effects: layer.visualEffects ?? null,
      proceduralMotion: layer.proceduralMotion ?? [],
      characterBakeRanges: (layer.controllerUnboundRanges ?? []).map(range => ({ ...range,
        legacyExpressions: legacyCharacterBakeExpressions(project, shot, layer, range.controllerId, range.startMs),
      })),
      depth: layer.depth ?? null, cameraSpace: layer.cameraSpace ?? null, depthKeys: layer.depthKeys ?? [],
      warp: layer.pinWarp ? { density: layer.pinWarp.mesh, restPins: listPinWarpHandles(layer.pinWarp).map(handle => handle.rest),
        topologyVersion: readPinWarpTopology(layer.pinWarp).version, handles: listPinWarpHandles(layer.pinWarp).map((handle, index) => ({ ...handle, index })),
        poseTimesMs: layer.pinWarp.poses.map(pose => pose.timeMs) } : null },
    ...(active ? { timeDomain: 'shot-local', timeMs: sampled?.timeMs,
      evaluated: { proceduralMotion: active.proceduralMotion ?? null, coverageMask: active.coverageMask ?? null, effects: active.visualEffects ?? null,
        adjustmentCount: passes.length, adjustments, adjustmentsTruncated,
        depth: active.effectiveDepth ?? 0, cameraSpace: active.effectiveCameraSpace ?? 'world',
        ...(active.layeredCharacterAction?.mix ? {
          actionContributions: active.layeredCharacterAction.mix.map(({ action, eventId, weight, localTimeMs }) =>
            ({ actionId: action.id, eventId, weight, localTimeMs })),
        } : {}),
        ...(active.layeredCharacterAction?.channelMix ? { actionChannels: active.layeredCharacterAction.channelMix } : {}),
        warp: warp?.status === 'valid' && layer.pinWarp ? { status: warp.status, pins: listPinWarpHandles(layer.pinWarp).map(handle => warp.pins[handle.index]), poseMode: warp.mode,
          flippedTriangleCount: warp.mesh.flippedTriangleCount } : warp ?? null } } : {}),
  };
}

export function applyDesktopLayerVisual(project: Project, { shotId, layerId, edit }: Command) {
  const shot = project.shots.find(item => item.id === shotId);
  const layer = shot?.layers.find(item => item.id === layerId);
  if (!shot || !layer) throw new Error('The object is not in the specified Shot.');
  if ('timeMs' in edit && edit.timeMs > shot.durationMs) throw new Error('The edit time is outside the Shot.');
  const service = new LayerService();
  let updated: Project;
  let timeMs: number | undefined;
  let bakeReport: { keyCount: number; ranges: unknown } | undefined;
  switch (edit.kind) {
    case 'coverage-mask':
      updated = service.setMaskTargets(project, shotId, layerId, edit.targetLayerIds);
      break;
    case 'effects':
      updated = service.setVisualEffects(project, shotId, layerId, edit.effects ?? undefined);
      break;
    case 'camera-attachment':
      updated = service.setCameraAttachment(project, shotId, layerId, edit.attached);
      break;
    case 'depth.base':
      updated = setLayerDepth(project, shotId, layerId, edit.depth ?? undefined);
      break;
    case 'depth.key':
      timeMs = resolveTimelineFrameTime(edit.timeMs, shot.durationMs);
      updated = setLayerDepthKey(project, shotId, layerId, timeMs, edit.depth);
      break;
    case 'depth.remove-key':
      timeMs = edit.timeMs;
      updated = removeLayerDepthKey(project, shotId, layerId, timeMs);
      break;
    case 'motion.bake': {
      const baked = bakeLayerMotionRange(project, { ...edit, shotId, layerId });
      updated = baked.project;
      timeMs = edit.startMs;
      bakeReport = { keyCount: baked.keyCount, ranges: baked.ranges };
      break;
    }
    case 'motion.bake.key':
    case 'motion.bake.restore':
      updated = editLayerMotionBake(project, { ...edit, shotId, layerId });
      timeMs = edit.kind === 'motion.bake.key' ? edit.key.timeMs : edit.startMs;
      break;
    case 'contact.mark':
    case 'contact.remove':
      updated = editLayerContactMark(project, shotId, layerId, edit);
      break;
    case 'motion.controllers':
      updated = service.setProceduralMotion(project, shotId, layerId, edit.controllers);
      break;
    case 'warp.bind':
      timeMs = resolvePinWarpAuthoringTimeMs(edit.timeMs, shot.durationMs);
      updated = service.bindPinWarp(project, shotId, layerId, timeMs);
      break;
    case 'warp.pin': {
      timeMs = resolvePinWarpAuthoringTimeMs(edit.timeMs, shot.durationMs);
      const warp = layer.pinWarp;
      if (!warp) throw new Error('No active pin warp on this layer.');
      const version = readPinWarpTopology(warp).version;
      if (edit.topologyVersion !== undefined && edit.topologyVersion !== version ||
        edit.pinIndex !== undefined && version !== (edit.topologyVersion ?? 0)) {
        throw new Error('The pin list changed. Read the current topology version and stable pin ID.');
      }
      const pinId = edit.pinId ?? listPinWarpHandles(warp)[edit.pinIndex!]?.id;
      if (!pinId) throw new Error('This point ordinal is no longer present.');
      updated = service.setPinWarpControl(project, shotId, layerId, timeMs, pinId, edit.point);
      break;
    }
    case 'warp.pin.add':
      updated = service.addPinWarpControl(project, shotId, layerId, edit.rest);
      break;
    case 'warp.pin.remove':
      updated = service.removePinWarpControl(project, shotId, layerId, edit.pinId);
      break;
    case 'warp.add-pose':
      timeMs = resolvePinWarpAuthoringTimeMs(edit.timeMs, shot.durationMs);
      updated = service.addPinWarpPose(project, shotId, layerId, timeMs);
      break;
    case 'warp.remove-pose':
      timeMs = resolvePinWarpAuthoringTimeMs(edit.timeMs, shot.durationMs);
      updated = service.removePinWarpPose(project, shotId, layerId, timeMs);
      break;
    case 'warp.reset-pose':
      timeMs = resolvePinWarpAuthoringTimeMs(edit.timeMs, shot.durationMs);
      updated = service.resetPinWarpPose(project, shotId, layerId, timeMs);
      break;
    case 'warp.density':
      updated = service.setPinWarpMeshDensity(project, shotId, layerId, edit.density);
      break;
    case 'warp.clear':
      updated = service.clearPinWarp(project, shotId, layerId);
      break;
  }
  const resultShot = updated.shots.find(item => item.id === shotId)!;
  const resultLayer = resultShot.layers.find(item => item.id === layerId)!;
  return { project: updated, value: { editKind: edit.kind, ...(bakeReport ? { bake: bakeReport } : {}), ...summarizeDesktopLayerVisual(updated, resultShot, resultLayer, timeMs) } };
}
