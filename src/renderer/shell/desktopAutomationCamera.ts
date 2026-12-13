import type { Project } from '../../domain';
import { resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import { moveShotCameraKey, prepareShotCamera, removeShotCameraKey, setShotCameraAutoFraming,
  setShotCameraKey, setShotCameraMode } from '../../domain/shot-camera';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type CameraCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'camera.edit' }>;

export function applyDesktopCameraEdit(project: Project, { shotId, edit }: CameraCommand): {
  project: Project; label: string; value: Record<string, unknown>;
} {
  const shot = project.shots.find(candidate => candidate.id === shotId);
  if (!shot) throw new Error('Shot not found in the current Project.');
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
