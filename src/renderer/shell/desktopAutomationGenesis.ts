import { directorPreviewProject, summarizeDirectorIntent } from '../../domain/scene/director-intent-report';
import type { ProductionSavedSlot } from '../../shared/structured-script-input';
import type { GenesisScriptCommitResponse } from '../../shared/genesis-script-api';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import { summarizeScriptPlan } from './desktopAutomationCommands';

const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult =>
  ({ ok: false, code, message });

type Recovery = {
  requestId: string;
  operationId: string;
  session: Extract<DesktopAutomationRendererRequest['command'], { name: 'script.apply' }>['session'];
  token?: string;
  result?: DesktopAutomationResult;
};
// Main dispatches at most one production write at a time. Keep the latest
// real dispatch, bound to its request and instance, not a second save ledger.
let lastProduction: Recovery | undefined;

export async function reconcileGenesisProduction(request: DesktopAutomationRendererRequest,
  actions: GenesisScriptActions): Promise<DesktopAutomationResult> {
  const { command, productionRecoveryRequestId } = request;
  const record = lastProduction;
  const snapshot = editorProjectStore.getSnapshot();
  if (command.name !== 'production.reconcile' || !productionRecoveryRequestId || !record ||
      record.requestId !== productionRecoveryRequestId || record.operationId !== command.operationId ||
      request.sessionId !== command.session.sessionId || record.session.sessionId !== command.session.sessionId ||
      record.session.projectId !== command.session.projectId || record.session.instanceId !== command.session.instanceId ||
      snapshot?.project.id !== command.session.projectId || editorProjectStore.getProjectInstanceId() !== command.session.instanceId) {
    return fail('UNAVAILABLE', 'The original production dispatch is not available in this live Project instance.');
  }
  if (!record.result && record.token) await actions.reconcile?.(record.token);
  return { ok: true, data: { ...(record.result ? { receipt: record.result } : {}) } };
}

export async function executeGenesisScriptCommand(
  request: DesktopAutomationRendererRequest, actions: GenesisScriptActions, canCommit: () => boolean = () => true,
): Promise<DesktopAutomationResult> {
  const { command, productionOperationId } = request;
  const recovery: Recovery | undefined = command.name === 'script.apply' && productionOperationId ? {
    requestId: request.requestId, operationId: productionOperationId, session: command.session,
  } : undefined;
  if (recovery) lastProduction = recovery;
  const result = await executeGenesisScript(request, actions, canCommit, recovery);
  if (recovery && (result.ok || !result.outcomeUnknown)) recovery.result ??= result;
  return result;
}

async function executeGenesisScript(
  request: DesktopAutomationRendererRequest, actions: GenesisScriptActions, canCommit: () => boolean, recovery?: Recovery,
): Promise<DesktopAutomationResult> {
  const command = request.command;
  if (command.name !== 'script.plan' && command.name !== 'script.apply' && command.name !== 'script.compare') {
    return fail('COMMAND_FAILED', 'Expected a script planning command.');
  }
  const before = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (!before || instanceId === null || command.session.sessionId !== request.sessionId ||
    command.session.projectId !== before.project.id || command.session.instanceId !== instanceId) {
    return fail('STALE_SESSION', 'The original desktop Project session is no longer active. Read state again.');
  }
  if (command.expectedRevision !== undefined && command.expectedRevision !== before.revision) {
    return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
  }
  const expired = () => Date.now() >= request.deadlineMs;
  if (expired()) return fail('TIMEOUT', 'The desktop command expired.');
  try {
    editorProjectStore.assertProjectOperationIdle();
    const capture = { projectRoot: before.projectRoot, project: before.project,
      baseRevision: before.revision, openInstanceId: instanceId };
    if (command.name === 'script.compare') {
      if (!actions.compare) return fail('UNAVAILABLE', 'Native retained-plan comparison is unavailable.');
      const { tokenA, tokenB, blockIndex } = command;
      const result = await actions.compare({ ...capture, tokenA, tokenB, blockIndex });
      if (expired()) return fail('TIMEOUT', 'The desktop command expired.');
      if (editorProjectStore.getProjectInstanceId() !== instanceId) return fail('STALE_SESSION', 'Original project session changed.');
      if (editorProjectStore.getSnapshot() !== before) return fail('REVISION_CONFLICT', 'Project changed while comparing.');
      if (!result.ok) return fail('COMMAND_FAILED', result.message);
      return { ok: true, data: { ...result, revision: before.revision } };
    }
    const existing = command.name === 'script.apply' ? command.planToken : undefined;
    if (command.inheritDirectorPreferences === false && (existing || command.direction || command.update || command.directorPreview?.variant === 'alternate'))
      return fail('INVALID_REQUEST', '原稿排练须在不指定导演风格的新镜头计划中选择，确认已有令牌时不可另传。');
    if (existing && (command.adaptation || command.update?.sourceRevision)) return fail('INVALID_REQUEST',
      '原著证据和来源修订范围须随计划提交；确认已有令牌时不可另传。');
    const alternatePreview = command.directorPreview?.variant === 'alternate';
    const chooseAlternate = alternatePreview && command.directorPreview?.choose === true;
    const wantsAlternate = alternatePreview && (chooseAlternate || command.name === 'script.plan');
    const namedAlternate = command.direction?.alternateStyleId &&
      command.direction.alternateStyleId !== command.direction.styleId;
    const baselineChosen = wantsAlternate && !namedAlternate && command.direction?.keepTake === true;
    if (!existing && wantsAlternate && (!namedAlternate && !baselineChosen || baselineChosen && command.update))
      return fail('INVALID_REQUEST', '没有可提交的替代方案；新建镜头可开启保留备选以使用无风格基准。');
    // A preview with a named alternate returns that candidate's own token,
    // even before confirmation. Applying that token does not re-run scheduling.
    const alternateChosen = Boolean(wantsAlternate && (namedAlternate || baselineChosen));
    const direction = wantsAlternate && namedAlternate && command.direction?.alternateStyleId ? { ...command.direction,
      styleId: command.direction.alternateStyleId, alternateStyleId: command.direction.styleId, keepTake: true } : command.direction;
    const planned = existing ? undefined : await actions.plan({
      ...capture, script: command.script, scene: command.scene, defaultDurationMs: command.defaultDurationMs,
      speechPace: command.speechPace, direction, ...(command.inheritDirectorPreferences === false && { inheritDirectorPreferences: false as const }), ...(baselineChosen ? { directorBaseline: true } : {}), extendShotForPerformance: command.extendShotForPerformance,
      audioByOrdinal: command.audioByOrdinal, dialogueDurationByOrdinal: command.dialogueDurationByOrdinal,
      excludedDirectiveIds: command.excludedDirectiveIds, update: command.update, sharedBackground: command.sharedBackground,
      adaptation: command.adaptation,
    });
    if (expired()) return fail('TIMEOUT', 'The desktop command expired.');
    if (editorProjectStore.getProjectInstanceId() !== instanceId) {
      return fail('STALE_SESSION', 'Project session changed while planning. Read state and plan again.');
    }
    if (editorProjectStore.getSnapshot() !== before) {
      return fail(command.expectedRevision === undefined ? 'STALE_SESSION' : 'REVISION_CONFLICT',
        'Project changed while planning. Read state and plan again.');
    }
    if (planned && !planned.ok) return fail('COMMAND_FAILED', planned.message);
    if (command.name === 'script.plan' && planned?.ok) {
      const candidate = planned.plan.candidateProject;
      const shotIds = planned.update?.changedShotIds ?? planned.plan.createdShotIds;
      const first = command.directorPreview?.shotId ?? shotIds[0];
      if (first && !shotIds.includes(first)) return fail('INVALID_REQUEST', '预览镜头不属于这个候选。');
      const display = candidate && first ? directorPreviewProject(candidate, first, alternateChosen ? 'primary' : command.directorPreview?.variant ?? 'primary') : null;
      if (baselineChosen && first && !candidate?.shotTakes?.some(row => row.shotId === first))
        return fail('INVALID_REQUEST', '这个镜头没有可提交的无风格基准。');
      const previewed = (command.previewCandidate || command.directorPreview) && display && first ? actions.preview(display, first) : false;
      const director = summarizeDirectorIntent(planned.plan, shotIds, command.directorPreview?.sampleTimesMs);
      return { ok: true, data: { command: command.name, planToken: planned.token, previewed,
        ...(director ? { director } : {}), selectedCandidate: alternateChosen ? 'alternate' : 'primary',
        ...(planned.sharedBackground ? { sharedBackground: planned.sharedBackground } : {}),
        ...(planned.plan.adaptationPreview ? { adaptationPreview: {
          version: planned.plan.adaptationPreview.adaptation.version, provisionalBindings: planned.plan.adaptationPreview.bindings,
          mode: planned.plan.adaptationPreview.adaptation.mode, outcomeChecks: planned.plan.adaptationPreview.outcomeChecks,
          unboundLinks: planned.plan.adaptationPreview.unboundLinks,
        } } : {}),
        ...(planned.update ? { update: planned.update } : summarizeScriptPlan(planned.plan, command.includeBindings ? before.project : undefined)), changed: false, revision: before.revision, dirty: before.dirty } };
    }
    if (command.name !== 'script.apply' || (!existing && !planned?.ok)) return fail('COMMAND_FAILED', 'No valid script plan.');
    if (!canCommit()) return fail(request.productionOperationId ? 'UNAVAILABLE' : 'COMMAND_FAILED',
      'Editor became busy or automation paused while planning. Apply again when idle.');
    const receipt = (result: GenesisScriptCommitResponse): DesktopAutomationResult => {
      if (!result.ok) return { ok: false, code: 'COMMAND_FAILED', message: result.message,
        ...(result.uncertain ? { outcomeUnknown: true } : {}) };
      const created = new Set(result.createdShotIds);
      const slotAliases = Object.fromEntries(Object.entries(request.productionSlotAliases ?? {}).flatMap(([alias, address]) => {
        if (!planned?.ok) return [];
        const block = planned.plan.blocks.find(item => item.scene.blockIndex === address.blockIndex)?.scene;
        if (!block?.createdShotId || !created.has(block.createdShotId)) return [];
        const plannedSlot = (address.kind === 'cast' ? block.cast : block.props).find(item => item.index === address.index);
        const shot = result.project.shots.find(item => item.id === block.createdShotId);
        const layer = shot?.layers.find(item => item.id === plannedSlot?.layerId);
        if (!shot || !layer) return [];
        const source = layer.source;
        const binding: ProductionSavedSlot['binding'] | undefined =
          address.kind === 'cast' && source.kind === 'character' ?
            { kind: 'cast', characterId: source.characterId, ...(source.expressionId ? { expressionId: source.expressionId } : {}) }
          : address.kind === 'prop' && source.kind === 'asset' ? { kind: 'image', assetId: source.assetId }
          : address.kind === 'prop' && source.kind === 'animation' ? { kind: 'animation', animationId: source.animationId }
          : undefined;
        return binding ? [[alias, { shotId: shot.id, layerId: layer.id, binding }] as const] : [];
      }));
      const sharedSceneIds = [...new Set(result.project.shots.flatMap(shot =>
        created.has(shot.id) && shot.sharedSceneLink ? [shot.sharedSceneLink.sharedSceneId] : []))];
      return { ok: true, data: { command: command.name, ...(request.productionSlotAliases ? { slotAliases } : {}), ...(sharedSceneIds.length ? { sharedSceneIds } : {}),
        ...(planned?.ok ? planned.update ? { update: planned.update } : summarizeScriptPlan(planned.plan, command.includeBindings ? before.project : undefined) : {}),
        ...(result.project.genesisScriptSources?.some(row => row.id === result.operationId && row.adaptation)
          ? { adaptationSourceId: result.operationId } : {}),
        firstShotId: result.firstShotId, createdShotIds: result.createdShotIds,
        ...(result.receiptId ? { receiptId: result.receiptId } : {}), ...(result.replayed ? { replayed: true } : {}),
        ...(result.changedShotIds ? { changedShotIds: result.changedShotIds } : {}), changed: result.changed !== false, revision: result.savedRevision, dirty: result.changed === false ? before.dirty : false } };
    };
    const token = existing ?? (planned?.ok ? planned.token : '');
    if (recovery) recovery.token = token;
    const result = await actions.commit({
      ...capture, token, script: command.script, allowPartialConfirm: command.allowPartialConfirm ?? false,
      updateSourceId: command.update?.sourceId, sharedBackground: command.sharedBackground,
    }, command.update ? '增量更新剧本' : '剧本布景生成', firstShotId => {
      shotStore.select(firstShotId);
      return true;
    }, recovery ? settled => {
      if (settled.ok || !settled.uncertain) recovery.result = receipt(settled);
    } : undefined);
    return receipt(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The requested operation failed.';
    if (recovery?.result) return recovery.result;
    return recovery?.token ? { ok: false, code: 'COMMAND_FAILED', message, outcomeUnknown: true }
      : fail('COMMAND_FAILED', message);
  }
}
