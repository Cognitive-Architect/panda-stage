import { inspectCameraBackgroundCoverage } from '../../domain/camera-background-coverage';
import type { Project } from '../../domain';
import { CAMERA_MOTION_PRESET_LABELS, planCameraMotionPreset } from '../../domain/camera-motion-presets';
import { ShotService } from '../../domain/services/ShotService';
import { resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import { moveShotCameraKey, prepareShotCamera, removeShotCameraKey, setShotCameraAutoFraming,
  setShotCameraKey, setShotCameraMode } from '../../domain/shot-camera';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

const shots = new ShotService();

type CameraCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'camera.edit' }>;

export function applyDesktopCameraEdit(project: Project, { shotId, edit }: CameraCommand): {
  project: Project; label: string; value: Record<string, unknown>;
} {
  const shot = project.shots.find(candidate => candidate.id === shotId);
  if (!shot) throw new Error('Shot not found in the current Project.');
  if (edit.kind === 'coverage.inspect') {
    return { project, label: '检查整段运镜露边', value: inspectCameraBackgroundCoverage(project, shot, edit.legacyMode, edit.output) };
  }
  if (edit.kind === 'preset.plan' || edit.kind === 'preset.apply') {
    const plan = planCameraMotionPreset(project, shotId, edit.motion);
    const anchoredKeyTimes = shot.camera?.keys.filter(key => key.dialogueAnchorId &&
      key.timeMs >= plan.startTimeMs && key.timeMs <= plan.rangeEndMs).map(key => key.timeMs) ?? [];
    const label = `应用运镜预设：${CAMERA_MOTION_PRESET_LABELS[edit.motion.preset]}`;
    const value = { shotId, preset: edit.motion.preset, ...plan, anchoredKeyTimes };
    if (edit.kind === 'preset.plan') return { project, label, value };
    if (anchoredKeyTimes.length > 0) throw new Error('Move or remove the owning Dialogue Anchor before replacing these Camera keys.');
    const next = shots.applyCameraMotionPreset(project, shotId, { ...edit.motion, overwriteExisting: edit.overwriteExisting });
    const updated = next.shots.find(candidate => candidate.id === shotId)!;
    const range = plan.createOverrideRange;
    const overrideId = range
      ? updated.camera?.overrides?.find(candidate => candidate.startMs === range.startMs && candidate.endMs === range.endMs)?.id ?? null
      : plan.reusedOverrideId;
    const keys = updated.camera?.keys.filter(key => key.timeMs >= plan.startTimeMs && key.timeMs <= plan.rangeEndMs) ?? [];
    return { project: next, label, value: { ...value, keys, overrideId } };
  }
  const frame = (requested: number) => resolveTimelineFrameTime(requested, shot.durationMs, project.fps);
  let next: Project;
  let timeMs: number | undefined;
  switch (edit.kind) {
    case 'mode':
      next = setShotCameraMode(project, shotId, edit.mode);
      break;
    case 'auto-framing':
      next = setShotCameraAutoFraming(project, shotId, edit.framing ?? undefined);
      break;
    case 'key.set':
      timeMs = frame(edit.timeMs);
      next = setShotCameraKey(project, shotId, timeMs, edit.changes);
      break;
    case 'key.move': {
      const from = frame(edit.fromTimeMs);
      const key = shot.camera?.keys.find(candidate => candidate.timeMs === from);
      if (!key) throw new Error('Camera key not found in the specified frame.');
      if (key.dialogueAnchorId) throw new Error('Move the owning Dialogue Anchor to retime this key.');
      timeMs = frame(edit.toTimeMs);
      next = moveShotCameraKey(project, shotId, from, timeMs);
      if (timeMs !== from && next === project) throw new Error('The requested frame crosses a neighboring Camera key or the Camera mode does not allow moving it.');
      break;
    }
    case 'key.remove': {
      timeMs = frame(edit.timeMs);
      const key = shot.camera?.keys.find(candidate => candidate.timeMs === timeMs);
      if (!key) throw new Error('Camera key not found in the specified frame.');
      if (key.dialogueAnchorId) throw new Error('Remove the owning Dialogue Anchor before removing this key.');
      next = removeShotCameraKey(project, shotId, timeMs);
      break;
    }
  }
  const updated = next.shots.find(candidate => candidate.id === shotId)!;
  return { project: next, label: '编辑镜头相机', value: { shotId, mode: updated.camera?.mode ?? 'static',
    ...(timeMs === undefined ? {} : { timeMs, evaluatedPose: prepareShotCamera(next, updated, 'static')(timeMs) ?? null }),
  } };
}
