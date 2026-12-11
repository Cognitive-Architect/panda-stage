import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { editorProjectStore } from '../stores/EditorProjectStore';

export async function executeGenesisVisualCommand(
  request: DesktopAutomationRendererRequest, actions: GenesisScriptActions, canCommit: () => boolean,
): Promise<DesktopAutomationResult> {
  const command = request.command;
  const fail = (message: string): DesktopAutomationResult => ({ ok: false, code: 'COMMAND_FAILED', message });
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  if ((command.name !== 'visual.plan' && command.name !== 'visual.apply') || !actions.planVisual || !actions.commitVisual) {
    return fail('视觉编辑入口不可用。');
  }
  if (!snapshot || instance === null || command.session.instanceId !== instance ||
    command.session.projectId !== snapshot.project.id || command.session.sessionId !== request.sessionId) {
    return { ok: false, code: 'STALE_SESSION', message: '工程会话已变更，请重新读取。' };
  }
  if (Date.now() >= request.deadlineMs) return { ok: false, code: 'TIMEOUT', message: '视觉编辑请求已过期。' };
  try {
    editorProjectStore.assertProjectOperationIdle();
    const scope = { project: snapshot.project, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision, openInstanceId: instance };
    if (command.name === 'visual.plan') {
      const plan = await actions.planVisual({ ...scope, edit: command.edit });
      if (!plan.ok) return fail(plan.message);
      if (editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) return fail('工程已变更。');
      return { ok: true, data: { changed: false, token: plan.token, shotId: plan.shotId, layerId: plan.layerId,
        note: plan.note, revision: snapshot.revision, dirty: snapshot.dirty } };
    }
    if (command.expectedRevision !== snapshot.revision || !canCommit()) return fail('工程已变更，请重新预演。');
    const result = await actions.commitVisual({ ...scope, token: command.planToken });
    if (!result.ok) return fail(result.message);
    return { ok: true, data: { changed: true, shotId: result.shotId, layerId: result.visualLayerId,
      revision: result.savedRevision, dirty: false } };
  } catch (error) {
    return fail(error instanceof Error ? error.message : '无法完成视觉编辑。');
  }
}
