import { operationPreferences } from '../../shell/operationPreferences';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { repeatCommandStore } from '../../stores/repeatCommandStore';
import { useState } from 'react';
import { collectScopedLayerTargets, getActionPreset, resolveDefaultPriority, transformScopedActionPresetBatch, type ActionPresetId, type CreatePresetEventsParams, type Project, type Shot } from '../../../domain';
import { actionPresetStore } from './actionPresetStore';
import { PresetParameterForm } from './PresetParameterForm';
import type { ActionScope, RequestStagePick } from './actionWorkbench';

export interface BuiltinActionDraft extends ActionScope {
  token: number;
  presetId: ActionPresetId;
  layerIds: readonly string[];
  startMs: number;
}

export function actionExpressions(project: Project, shot: Shot, layerIds: readonly string[]) {
  const layers = layerIds.flatMap((id) => shot.layers.filter((layer) => layer.id === id && !layer.locked));
  const sources = layers.flatMap((layer) => layer.source.kind === 'character' ? [layer.source.characterId] : []);
  const character = project.characters.find(({ id }) => id === sources[0]);
  return !character || (character.mode === 'adaptive-parts' && !character.faceBinding)
    ? [] : character.expressions ?? [];
}

export function BuiltinActionWorkspace({ project, shot, draft, onPreview, onClose, onStatus, onPickStage }: {
  project: Project;
  shot: Shot;
  draft: BuiltinActionDraft;
  onPreview: (project: Project, timeMs: number) => void;
  onClose: () => void;
  onStatus: (status: string) => void;
  onPickStage?: RequestStagePick;
}) {
  const [crossShot, setCrossShot] = useState(false);
  const [stagger, setStagger] = useState('');
  const [replace, setReplace] = useState(false);
  const [extend, setExtend] = useState(false);
  const [required, setRequired] = useState<number | undefined>();
  const [problem, setProblem] = useState('');
  const preset = getActionPreset(draft.presetId);
  const targets = shot.layers.filter(({ id }) => draft.layerIds.includes(id));
  const defaultStagger = resolveDefaultPriority<number>({ projectDefault: project.projectDefaults?.actionDefaultStaggerMs,
    userPreference: operationPreferences.read().actionDefaultStaggerMs, productDefault: 0 }).value;
  const liveSnapshot = editorProjectStore.getSnapshot();
  const scopedPlan = crossShot && liveSnapshot?.project === project ? collectScopedLayerTargets(project, {
    scope: { kind: 'project' }, seedTargets: draft.layerIds.map(layerId => ({ shotId: draft.shotId, layerId })),
    semantic: 'same-source', projectInstanceId: draft.instanceId, baseRevision: liveSnapshot.revision, commandKind: 'action-preset',
  }) : null;
  const run = (params: CreatePresetEventsParams, preview: boolean) => {
    const before = editorProjectStore.getSnapshot();
    if (!before || before !== liveSnapshot || editorProjectStore.getProjectInstanceId() !== draft.instanceId) {
      setProblem('工程已更新，请重新打开动作配置。');
      return;
    }
    const staggerMs = stagger === '' ? defaultStagger : Number(stagger);
    if (!Number.isSafeInteger(staggerMs) || staggerMs < 0) { setProblem('错峰间隔必须为非负整数毫秒。'); return; }
    const options = { conflict: replace ? 'replace' as const : 'preserve' as const, extendShot: extend };
    const record = () => {
      if (preview || editorProjectStore.getSnapshot()!.revision === before.revision) return;
      repeatCommandStore.record({ kind: 'action-preset', label: preset.label, presetId: preset.id, params, staggerMs, ...options });
      if (stagger !== '') operationPreferences.writePatch({ actionDefaultStaggerMs: staggerMs });
    };
    if (crossShot) {
      if (!scopedPlan) return;
      const result = preview
        ? transformScopedActionPresetBatch(project, { targets: scopedPlan.eligibleTargets, presetId: preset.id, params, staggerMs, ...options })
        : actionPresetStore.applyScopedBatch(scopedPlan, preset.id, params, staggerMs, options);
      if (!result.ok) { setProblem(result.errors.join('；')); return; }
      const skipped = result.skipped.length + result.failedShots.length + scopedPlan.skippedLocked.length;
      const receipt = skipped ? `已适用 ${result.appliedTargets.length} 项；${result.skipped.length + scopedPlan.skippedLocked.length} 项跳过，${result.failedShots.length} 个镜头未应用。` : '';
      setProblem(receipt);
      if (preview) onPreview(result.project, params.startMs ?? draft.startMs);
      else { record(); if (receipt) onStatus(receipt); onClose(); }
      return;
    }

    const request = {
      shotId: draft.shotId, projectInstanceId: draft.instanceId,
      layerIds: draft.layerIds, presetId: preset.id, params,
      staggerMs, ...options,
    };
    const result = preview ? actionPresetStore.previewBatch(request) : actionPresetStore.applyBatch(request);
    const skipped = result.skipped.map(({ name, reason }) => `${name}：${reason}`).join('；');
    setRequired(result.requiredDurationMs);
    if (!result.ok || !result.project) {
      setProblem([...(result.errors ?? []), skipped].filter(Boolean).join('；') || '没有可应用的目标。');
      return;
    }
    setProblem(skipped);
    if (preview) onPreview(result.project, params.startMs ?? draft.startMs);
    else { record(); if (skipped) onStatus(`部分目标未应用：${skipped}`); onClose(); }
  };
  return <section className="workbench-scroll" data-testid="builtin-action-workspace">
    <div className="eyebrow" title={targets.map(({ name }) => name).join('、')}>
      {targets.length === 1 ? targets[0]?.name : `${targets.length} 个目标`}
    </div>
    <PresetParameterForm
      preset={preset}
      characterExpressions={actionExpressions(project, shot, draft.layerIds)}
      initialStartMs={draft.startMs}
      onPickPoint={onPickStage ? (accept) => onPickStage('point', ({ point }) => accept(point)) : undefined}
      onApply={(params) => run(params, false)}
      onPreview={(params) => run(params, true)}
      onCancel={onClose}
      policyControls={<>
        <label><input type="checkbox" checked={crossShot} onChange={event => setCrossShot(event.currentTarget.checked)} />
          全工程同源{scopedPlan ? `（${scopedPlan.shotCount} 镜头 / ${scopedPlan.eligibleTargets.length} 项）` : ''}
        </label>
        {crossShot || draft.layerIds.length > 1
          ? <label>错峰间隔（毫秒）<input type="number" min="0" step="1" placeholder={String(defaultStagger)} value={stagger}
              onChange={event => setStagger(event.currentTarget.value)} /></label> : null}

        <label><input type="checkbox" checked={replace} onChange={(event) => setReplace(event.currentTarget.checked)} />替换指定区间内的同属性冲突</label>
        {(crossShot || (required !== undefined && required > shot.durationMs)) && !extend
          ? <label><input type="checkbox" checked={extend} onChange={(event) => setExtend(event.currentTarget.checked)} />允许延长镜头至动作结束</label>
          : extend ? <label><input type="checkbox" checked onChange={() => setExtend(false)} />允许延长镜头至动作结束</label> : null}
      </>} />
    {problem && <p role="status">{problem}</p>}
  </section>;
}
