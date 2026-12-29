import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { shotStore } from '../stores/shotStore';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { inspectGapTarget, listGapBorrowDonors, listRegisteredGapDonors, listRegisteredGapFrameDonors } from '../../domain/services/LocalGapPatchService';

export async function executeGenesisVisualCommand(
  request: DesktopAutomationRendererRequest, actions: GenesisScriptActions, canCommit: () => boolean,
): Promise<DesktopAutomationResult> {
  const command = request.command;
  const fail = (message: string): DesktopAutomationResult => ({ ok: false, code: 'COMMAND_FAILED', message });
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  if ((command.name !== 'visual.plan' && command.name !== 'visual.apply' && command.name !== 'visual.supplement') || !actions.planVisual || !actions.commitVisual) {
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
      if (command.edit.kind === 'gap-sources') {
        const { shotId, layerId } = command.edit;
        const { project, revision } = snapshot;
        const target = inspectGapTarget(project, shotId, layerId);
        if (!target) return fail('请先选择可补片的底图。');
        const sources = [
          ...listRegisteredGapDonors(project, shotId, layerId).map(row => ({ ...row, route: 'registered-hidden' })),
          ...listRegisteredGapFrameDonors(project, shotId, layerId).map(row => ({ ...row, route: 'registered-frame' })),
          ...listGapBorrowDonors(project, shotId, layerId),
        ].map(({ asset, ...row }) => ({ ...row, assetId: asset.id, sourceSha256: asset.sha256, width: asset.width, height: asset.height }));
        return { ok: true, data: { changed: false, revision, shotId, layerId, sourceSha256: target.original.sha256,
          width: target.original.width, height: target.original.height, sources } };
      }
      const navigation = shotStore.getNavigationGeneration();
      const plan = await actions.planVisual({ ...scope, edit: command.edit });
      if (!plan.ok) return { ok: false, code: 'COMMAND_FAILED', message: plan.message, ...(plan.localTrialBudget ? { localTrialBudget: plan.localTrialBudget } : {}) };
      if (editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) return fail('工程已变更。');
      if ((plan.supplementReview || plan.supplementCandidates) && navigation !== shotStore.getNavigationGeneration()) return fail('镜头已切换，请重新核对。');
      if (plan.supplementReview) return { ok: true, data: { changed: false, revision: snapshot.revision,
        shotId: plan.shotId, brief: command.edit.kind === 'supplement-review' ? command.edit.brief : undefined,
        supplementReview: plan.supplementReview } };
      if (plan.externalReview) return { ok: true, data: { changed: false, revision: snapshot.revision, externalReview: plan.externalReview } };
      const proposed = plan.project.shots.find(shot => shot.id === plan.shotId)?.layers.find(layer => layer.id === plan.layerId);
      const proposedAssetId = proposed?.source.kind === 'asset' ? proposed.source.assetId : undefined;
      const proposedAsset = plan.project.assets.find(asset => asset.id === proposedAssetId);
      return { ok: true, data: { changed: false, token: plan.token, shotId: plan.shotId, layerId: plan.layerId,
        ...(plan.supplementCandidates ? { supplementCandidates: plan.supplementCandidates } : {}),
        note: plan.note, ...(plan.localTrialBudget ? { localTrialBudget: plan.localTrialBudget } : {}), ...(plan.skinId ? { skinId: plan.skinId } : {}), revision: snapshot.revision, dirty: snapshot.dirty,
        ...(proposed?.localProp ? { prop: proposed.localProp, position: { x: proposed.x, y: proposed.y } } : {}),
        ...(command.edit.kind === 'gap-patch' && proposedAsset?.kind === 'image' && proposedAsset.derivedSource?.gapPatch
          ? { gapPatch: proposedAsset.derivedSource.gapPatch } : {}) } };
    }
    if (command.expectedRevision !== snapshot.revision || !canCommit()) return fail('工程已变更，请重新预演。');
    if (command.name === 'visual.supplement') {
      const response = await window.pandaStage.assets.supplementShelf({ ...scope, shotId: command.shotId,
        action: { kind: 'order', command: command.order } });
      if (!response.ok) return fail(response.message);
      return { ok: true, data: { changed: false, revision: snapshot.revision, shotId: command.shotId, orders: response.orders } };
    }
    const result = await actions.commitVisual({ ...scope, token: command.planToken });
    if (!result.ok) return fail(result.message);
    return { ok: true, data: { changed: true, shotId: result.shotId, layerId: result.visualLayerId, ...(result.removed ? { removed:true } : {}),
      revision: result.savedRevision, dirty: false } };
  } catch (error) {
    return fail(error instanceof Error ? error.message : '无法完成视觉编辑。');
  }
}
