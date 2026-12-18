import { summarizeCreativeActionBinding } from '../../domain/services/CreativeIntentService';
import { applyGenesisCompletion } from '../../domain/services/GenesisCompletionService';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { inspectGenesisCompletionSources, planAvailableGenesisCompletion } from '../features/assets/inspectGenesisFiles';
import { editorProjectStore } from '../stores/EditorProjectStore';

export async function executeGenesisCompletionCommand(
  request: DesktopAutomationRendererRequest, canCommit: () => boolean,
): Promise<DesktopAutomationResult> {
  const { command } = request;
  const fail = (message: string): DesktopAutomationResult => ({ ok: false, code: 'COMMAND_FAILED', message });
  if (command.name !== 'completion.plan' && command.name !== 'completion.apply') return fail('无效的完善命令。');
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  if (!snapshot || instance === null || command.session.instanceId !== instance ||
    command.session.projectId !== snapshot.project.id || command.session.sessionId !== request.sessionId) {
    return { ok: false, code: 'STALE_SESSION', message: '工程会话已变化，请重读。' };
  }
  if (command.name === 'completion.apply' && command.expectedRevision !== snapshot.revision) return fail('工程已变更，请重新检查。');
  try {
    editorProjectStore.assertProjectOperationIdle();
    const { available, unavailable } = await inspectGenesisCompletionSources(snapshot, instance, command.choices);
    if (Date.now() >= request.deadlineMs) return { ok: false, code: 'TIMEOUT', message: '检查已超时。' };
    const plan = planAvailableGenesisCompletion(snapshot.project, available);
    const skipped = [
      ...unavailable.map(index => ({ index, message: '来源文件不可用。' })),
      ...plan.skipped,
    ];
    const included = plan.included.map(item => item.index);
    const retained = plan.retained;
    const actionBindings = plan.included.flatMap(item => item.actionBinding
      ? [{ index: item.index, binding: item.actionBinding, outcome: summarizeCreativeActionBinding(item.actionBinding) }] : []);
    const actionDetails = actionBindings.length ? { actionBindings } : {};
    if (command.name === 'completion.plan') return { ok: true, data: { included, skipped, retained, ...actionDetails,
      changed: false, revision: snapshot.revision } };
    if (!canCommit() || editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) {
      return fail('工程已变化，请重新检查。');
    }
    if ((skipped.length || retained.length) && !command.allowPartial) return fail('部分项目不可用，请查看计划或明确确认合法子集。');
    if (included.length) editorProjectStore.updateProject(
      applyGenesisCompletion(snapshot.project, plan, command.acceptActionChanges), '批量完善创作素材');
    return { ok: true, data: { included, skipped, retained, ...actionDetails, changed: included.length > 0,
      revision: editorProjectStore.getSnapshot()?.revision } };
  } catch (error) { return fail(error instanceof Error ? error.message : '未能完善，工程未修改。'); }
}
