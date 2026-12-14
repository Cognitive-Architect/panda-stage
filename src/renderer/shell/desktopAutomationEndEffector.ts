import { CharacterEndEffectorLockService, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'character.end-effector.edit' }>;

export function applyDesktopEndEffector(project: Project, { shotId, layerId, edit }: Command) {
  const address = { shotId, layerId };
  const id = edit.kind === 'add' ? crypto.randomUUID() : undefined;
  const service = new CharacterEndEffectorLockService(id ? { createId: () => id } : {});
  let updated: Project;
  let lockId: string | undefined;
  switch (edit.kind) {
    case 'pin': {
      const result = service.pinFromCurrentPose(project, { ...address, timeMs: edit.timeMs }, edit.lock);
      updated = result.project;
      lockId = result.lock.id;
      break;
    }
    case 'add':
      updated = service.addLock(project, address, edit.lock);
      lockId = id;
      break;
    case 'update':
      updated = service.updateLock(project, address, edit.lockId, edit.patch);
      lockId = edit.lockId;
      break;
    case 'remove':
      updated = service.removeLock(project, address, edit.lockId);
      lockId = edit.lockId;
      break;
    case 'solve':
      updated = service.solveAtFrame(project, { ...address, timeMs: edit.timeMs });
      break;
  }
  const lock = updated.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId)
    ?.endEffectorLocks?.find(item => item.id === lockId);
  return { project: updated, value: { ...address, editKind: edit.kind, lockId: lockId ?? null, lock: lock ?? null,
    ...('timeMs' in edit ? { timeMs: edit.timeMs } : {}) } };
}
