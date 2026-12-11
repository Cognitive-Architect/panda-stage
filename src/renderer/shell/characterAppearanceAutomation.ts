import { assertCharacterAppearanceConfirmed, planCharacterAppearance } from '../../domain/services/CharacterAppearanceService';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { validateCharacterAppearanceFiles } from '../features/characters/validateCharacterAppearanceFiles';
import { editorProjectStore } from '../stores/EditorProjectStore';

type FailureCode = Extract<DesktopAutomationResult, { ok: false }>['code'];
const fail = (code: FailureCode, message: string): DesktopAutomationResult => ({ ok: false, code, message });

/** Uses the same definition plan, disk read guard and single History commit as the role library. */
export async function executeCharacterAppearanceAutomation(
  request: DesktopAutomationRendererRequest,
  canCommit: () => boolean,
  readImage?: Parameters<typeof validateCharacterAppearanceFiles>[3],
): Promise<DesktopAutomationResult> {
  const command = request.command;
  if (command.name !== 'character.appearance.plan' && command.name !== 'character.appearance.apply') {
    return fail('INVALID_REQUEST', 'Expected a character appearance command.');
  }
  if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The desktop command expired.');
  const snapshot = editorProjectStore.getSnapshot();
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  if (!snapshot || command.session.sessionId !== request.sessionId || command.session.projectId !== snapshot.project.id ||
    projectInstanceId !== command.session.instanceId) {
    return fail('STALE_SESSION', 'The original desktop Project session is no longer active. Read state again.');
  }
  if (command.name === 'character.appearance.apply' && snapshot.revision !== command.expectedRevision) {
    return fail('COMMAND_FAILED', '项目已变化，请重新规划换源。');
  }
  try {
    editorProjectStore.assertProjectOperationIdle();
    const effect = planCharacterAppearance(snapshot.project, command);
    const summary = { command: command.name, characterId: command.characterId, shotIds: effect.shotIds, layerIds: effect.layerIds, scope: command.scope?.kind ?? 'project',
      affectedLayers: effect.affectedLayers, templateCount: effect.templateCount,
      overriddenLayers: effect.overriddenLayers, retainedFrozenLayers: effect.retainedFrozenLayers,
      legacyFaces: effect.legacyFaces, hasChanges: effect.project !== snapshot.project };
    if (command.name === 'character.appearance.plan') {
      return { ok: true, data: { ...summary, changed: false, revision: snapshot.revision, dirty: snapshot.dirty } };
    }

    assertCharacterAppearanceConfirmed(effect);
    const changed = () => new Error('项目已变化，请重新规划换源。');
    const guard = { snapshot, projectInstanceId: command.session.instanceId, onStale: changed };
    await validateCharacterAppearanceFiles(snapshot, command, () => {
      editorProjectStore.assertSnapshotCurrent(guard);
      if (!canCommit()) throw changed();
      if (Date.now() >= request.deadlineMs) throw new Error('换源命令已过期，请重新规划。');
    }, readImage);
    editorProjectStore.editProject(() => effect.project, { guard, label: '角色兼容换源' });
    const current = editorProjectStore.getSnapshot()!;
    return { ok: true, data: {
      ...summary, changed: current !== snapshot, revision: current.revision, dirty: current.dirty,
    } };
  } catch (error) {
    if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The desktop command expired.');
    return fail('COMMAND_FAILED', error instanceof Error ? error.message : 'Unable to replace character appearance.');
  }
}
