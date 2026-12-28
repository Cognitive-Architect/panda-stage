import { CharacterAppearanceInputSchema } from '../../shared/character-appearance-api';
import type { GenesisScriptActions } from '../features/shots/GenesisScriptContext';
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
  external?: Pick<GenesisScriptActions, 'applyAppearance' | 'chooseAppearance'>,
): Promise<DesktopAutomationResult> {
  const command = request.command;
  if (command.name !== 'character.appearance.plan' && command.name !== 'character.appearance.apply' && command.name !== 'character.appearance.source') {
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
    if (command.name === 'character.appearance.source') {
      if (!external?.chooseAppearance || !canCommit()) return fail('UNAVAILABLE', '需要打开桌面选择来源工程。');
      const selection = await external.chooseAppearance({ projectRoot: snapshot.projectRoot, project: snapshot.project,
        baseRevision: snapshot.revision, openInstanceId: command.session.instanceId, forAppearance: true });
      if (!selection.ok) return fail('COMMAND_FAILED', selection.error.message);
      if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', '选择来源命令已过期。');
      if (selection.status === 'cancelled') return { ok: true, data: { cancelled: true, changed: false,
        revision: snapshot.revision, dirty: snapshot.dirty } };
      return { ok: true, data: { changed: false, revision: snapshot.revision, dirty: snapshot.dirty,
        sourceToken: selection.sourceToken, sourceProjectName: selection.sourceProjectName,
        images: selection.appearanceImages?.map(({ id, name, width, height }) => ({ id, name, width, height })),
        roles: selection.appearanceRoles } };
    }
    if (command.sourceToken) {
      if (!external?.applyAppearance || !window.pandaStage?.projectResourceImport) return fail('UNAVAILABLE', '未启用跨项目换源。');
      const { session, sourceToken, name, ...data } = command;
      const input = CharacterAppearanceInputSchema.parse(
        Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'expectedRevision')));
      const captured = { projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
        openInstanceId: session.instanceId, sourceToken, input };
      const plan = await window.pandaStage.projectResourceImport.planAppearance(captured);
      if (!plan.ok) return fail('COMMAND_FAILED', plan.message);
      if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', '换源命令已过期。');
      const summary = { shotIds: plan.shotIds, layerIds: plan.layerIds, affectedLayers: plan.affectedLayers,
        overriddenLayers: plan.overriddenLayers, retainedFrozenLayers: plan.retainedFrozenLayers,
        templateCount: plan.templateCount, legacyFaces: plan.legacyFaces, skippedLayers: plan.skippedLayers, hasChanges: plan.hasChanges, ...(plan.completePerformanceProblems ? { completePerformanceProblems: plan.completePerformanceProblems } : {}), performance: plan.performance };
      if (name === 'character.appearance.plan') return { ok: true, data: { ...summary, changed: false,
        revision: snapshot.revision, dirty: snapshot.dirty } };
      if (!canCommit() || editorProjectStore.getSnapshot() !== snapshot) return fail('COMMAND_FAILED', '项目已变化，请重新规划换源。');
      const reply = await external.applyAppearance({ ...captured, operationId: request.requestId });
      if (!reply.ok) return fail('COMMAND_FAILED', reply.message);
      const current = editorProjectStore.getSnapshot()!;
      return { ok: true, data: { ...summary, changed: current !== snapshot, revision: current.revision, dirty: current.dirty } };
    }
    const effect = planCharacterAppearance(snapshot.project, command);
    const summary = { command: command.name, characterId: command.characterId, shotIds: effect.shotIds, layerIds: effect.layerIds, scope: command.scope?.kind ?? 'project',
      affectedLayers: effect.affectedLayers, templateCount: effect.templateCount,
      overriddenLayers: effect.overriddenLayers, retainedFrozenLayers: effect.retainedFrozenLayers,
      legacyFaces: effect.legacyFaces, skippedLayers: effect.skippedLayers, hasChanges: effect.project !== snapshot.project, ...(effect.completePerformanceProblems ? { completePerformanceProblems: effect.completePerformanceProblems } : {}), performance: effect.performance };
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
