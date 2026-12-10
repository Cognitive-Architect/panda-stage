import { useState } from 'react';
import { getActionPreset, type ActionPresetId, type CreatePresetEventsParams, type Project, type Shot } from '../../../domain';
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
  const [replace, setReplace] = useState(false);
  const [extend, setExtend] = useState(false);
  const [required, setRequired] = useState<number | undefined>();
  const [problem, setProblem] = useState('');
  const preset = getActionPreset(draft.presetId);
  const targets = shot.layers.filter(({ id }) => draft.layerIds.includes(id));
  const run = (params: CreatePresetEventsParams, preview: boolean) => {
    const request = {
      shotId: draft.shotId, projectInstanceId: draft.instanceId,
      layerIds: draft.layerIds, presetId: preset.id, params,
      conflict: replace ? 'replace' as const : 'preserve' as const, extendShot: extend,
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
    else { if (skipped) onStatus(`部分目标未应用：${skipped}`); onClose(); }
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
        <label><input type="checkbox" checked={replace} onChange={(event) => setReplace(event.currentTarget.checked)} />替换指定区间内的同属性冲突</label>
        {required !== undefined && required > shot.durationMs && !extend
          ? <label><input type="checkbox" checked={extend} onChange={(event) => setExtend(event.currentTarget.checked)} />允许延长镜头至动作结束</label>
          : extend ? <label><input type="checkbox" checked onChange={() => setExtend(false)} />允许延长镜头至动作结束</label> : null}
      </>} />
    {problem && <p role="status">{problem}</p>}
  </section>;
}
