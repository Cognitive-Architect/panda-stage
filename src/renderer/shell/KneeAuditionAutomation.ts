import { kneeAuditionReceipt, planKneeAudition, planKneePlaceholder } from '../../domain/services/KneeAuditionService';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { applyVerifiedKneePatch } from '../features/characters/applyVerifiedKneePatch';
import { editorProjectStore } from '../stores/EditorProjectStore';

export async function executeKneeAuditionApply(request: DesktopAutomationRendererRequest, canCommit: () => boolean,
  readImage?: Parameters<typeof applyVerifiedKneePatch>[6]): Promise<DesktopAutomationResult> {
  const { command } = request;
  if (command.name !== 'character.knee-audition.apply') return { ok: false, code: 'INVALID_REQUEST', message: '需要膝关节补图应用请求。' };
  const snapshot = editorProjectStore.getSnapshot();
  if (!snapshot || request.sessionId !== command.session.sessionId ||
    command.session.projectId !== snapshot.project.id || command.session.instanceId !== editorProjectStore.getProjectInstanceId()) {
    return { ok: false, code: 'STALE_SESSION', message: '请从正在打开的工程重新验证关节。' };
  }
  if (command.expectedRevision !== snapshot.revision) return { ok: false, code: 'REVISION_CONFLICT', message: '原工程已变更。' };
  const assertAllowed = () => {
    if (!canCommit() || Date.now() >= request.deadlineMs) throw new Error('应用已暂停、过期或过时，未采用补图。');
  };
  try {
    assertAllowed();
    editorProjectStore.assertProjectOperationIdle();
    if (command.placeholder) {
      const { project, ...receipt } = planKneePlaceholder(snapshot.project, command.shotId, command.input, command.placeholder);
      assertAllowed();
      editorProjectStore.updateProject(project, '放置单帧屈膝占位');
      return { ok: true, data: { ...receipt, changed: true, revision: editorProjectStore.getSnapshot()!.revision } };
    }
    const plan = planKneeAudition(snapshot.project, command.shotId, command.input);
    const receipt = kneeAuditionReceipt(plan);
    if (plan.status !== 'compatible') return { ok: true, data: { ...receipt, changed: false, revision: snapshot.revision } };
    await applyVerifiedKneePatch(snapshot, command.session.instanceId, command.shotId, command.input.layerId, plan, assertAllowed, readImage);
    return { ok: true, data: { ...receipt, status: 'applied', changed: true, revision: editorProjectStore.getSnapshot()!.revision } };
  } catch (error) {
    return { ok: false, code: Date.now() >= request.deadlineMs ? 'TIMEOUT' : 'COMMAND_FAILED',
      message: error instanceof Error ? error.message : '未采用膝关节补图。' };
  }
}
