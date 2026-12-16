import { useState } from 'react';
import { actionRecipeBindingOptions, saveActionRecipe } from '../../../domain/actions/action-recipe';
import { applyEnsembleRecipe } from '../../../domain/actions/ensemble-recipe';
import { EnsembleRecipeSchema, type EnsembleRecipe, type EnsembleRecipeRun } from '../../../domain/models/actionRecipe';
import type { Project, Shot } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { useTimelineUi } from '../timeline/timelineUiStore';
import { Button } from '../../ui';

function parcelTemplate(): EnsembleRecipe {
  const give = crypto.randomUUID(), receive = crypto.randomUUID();
  return EnsembleRecipeSchema.parse({
    roles: [{ id: 'giver', label: '递出者', kind: 'actor', offset: { x: -110, y: 0 } },
      { id: 'receiver', label: '接收者', kind: 'actor', offset: { x: 110, y: 0 } },
      { id: 'witness', label: '围观者', kind: 'actor' }, { id: 'parcel', label: '包裹', kind: 'prop' }],
    markers: [{ id: 'handoff', label: '交接', offsetMs: 700 }],
    steps: [{ id: crypto.randomUUID(), slot: 'giver', kind: 'preset', presetId: 'move-to', relativeTarget: { x: 0, y: 0 }, durationMs: 500 },
      { id: crypto.randomUUID(), slot: 'receiver', kind: 'preset', presetId: 'move-to', relativeTarget: { x: 0, y: 0 }, durationMs: 500 },
      { id: give, slot: 'giver', kind: 'action', preferredName: '递出', fallback: 'scale-emphasis', durationMs: 500, syncId: 'handoff' },
      { id: receive, slot: 'receiver', kind: 'action', preferredName: '接住', fallback: 'scale-emphasis', durationMs: 500, syncId: 'handoff' },
      { id: crypto.randomUUID(), slot: 'receiver', kind: 'prop', propSlot: 'parcel', syncId: 'handoff', requires: [give, receive] },
      { id: crypto.randomUUID(), slot: 'witness', kind: 'expression', preferredName: '惊讶', durationMs: 500, syncId: 'handoff' }],
  });
}

export function EnsembleRecipeControls({ project, shot, onPreview, initialRecipeId }: {
  project: Project; shot: Shot; onPreview?: (draft: Project, startMs: number) => void; initialRecipeId?: string;
}) {
  const { currentTimeMs } = useTimelineUi();
  const recipes = (project.actionRecipes ?? []).filter(recipe => recipe.ensemble);
  const [choice, setChoice] = useState(initialRecipeId ?? '');
  const current = recipes.find(row => row.id === choice);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState('');
  const [slots, setSlots] = useState<EnsembleRecipeRun['slotBindings']>({});
  const [actions, setActions] = useState<NonNullable<EnsembleRecipeRun['stepBindings']>>({});
  const [tempo, setTempo] = useState(1);
  const [strength, setStrength] = useState(1);
  const [spacing, setSpacing] = useState(1);
  const [report, setReport] = useState<Omit<ReturnType<typeof applyEnsembleRecipe>, 'project'>>();
  const [error, setError] = useState('');
  const run = (apply: boolean) => {
    if (!current?.ensemble) return;
    try {
      const live = editorProjectStore.getEditingSnapshot();
      if (!live || live.project !== project) throw new Error('工程已变化，请刷新配方预演。');
      const { project: next, ...result } = applyEnsembleRecipe(project, { shotId: shot.id, recipeId: current.id,
        startMs: Math.round(currentTimeMs), slotBindings: slots, stepBindings: actions, strength, tempo, spacing });
      setReport(result); setError('');
      if (!result.applied) return;
      if (apply) editorProjectStore.editProject(() => next, '应用多人表演配方');
      else onPreview?.(next, currentTimeMs);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '多人表演预演失败。'); }
  };
  return <details className="animation-key-selection">
    <summary>多人配方与角色槽</summary>
    <div className="animation-curve-fields">
      <label>多人配方<select value={choice} onChange={event => {
        setChoice(event.target.value); setSlots({}); setActions({}); setReport(undefined); setDraft('');
      }}><option value="">选择配方</option>
        {recipes.map(recipe => <option value={recipe.id} key={recipe.id}>{recipe.name}</option>)}
      </select></label>
      <Button type="button" variant="secondary" onClick={() => {
        setChoice(''); setName('递包裹'); setDraft(JSON.stringify(parcelTemplate(), null, 2)); setReport(undefined); setSlots({}); setActions({});
      }}>以递包裹样例新建</Button>
      {current?.ensemble && <Button type="button" variant="secondary" onClick={() => {
        setName(current.name); setDraft(JSON.stringify(current.ensemble, null, 2));
      }}>编辑角色槽和步骤</Button>}
    </div>
    {draft && <form onSubmit={event => {
      event.preventDefault();
      try {
        const ensemble = EnsembleRecipeSchema.parse(JSON.parse(draft));
        const edit = editorProjectStore.editProjectWithResult(p => {
          const next = saveActionRecipe(p, { name, steps: [], ensemble }, current?.id);
          return { project: next, value: current?.id ?? next.actionRecipes!.at(-1)!.id };
        }, '保存多人配方');
        setChoice(edit.value); setDraft(''); setError('');
      } catch (cause) { setError(cause instanceof Error ? cause.message : '多人配方格式无效。'); }
    }}>
      <label>配方名称<input required value={name} onChange={event => setName(event.target.value)} /></label>
      <label>角色槽、同步点与步骤（JSON）
        <textarea rows={10} value={draft} spellCheck={false} onChange={event => setDraft(event.target.value)} />
      </label>
      <Button type="submit">保存多人配方</Button>
      <Button type="button" variant="secondary" onClick={() => setDraft('')}>取消</Button>
    </form>}
    {current?.ensemble && <>
      <div className="animation-curve-fields">
        {current.ensemble.roles.map(role => <label key={role.id}>{role.label}
          <select value={slots[role.id] ?? ''} onChange={event => {
            setSlots({ ...slots, [role.id]: event.target.value || null });
            const changedSteps = new Set(current.ensemble?.steps.filter(step => step.slot === role.id).map(step => step.id));
            setActions(Object.fromEntries(Object.entries(actions).filter(([step]) => !changedSteps.has(step))));
            setReport(undefined);
          }}>
            <option value="">未绑定</option>
            {shot.layers.filter(layer => !layer.locked && layer.id !== shot.backgroundLayerId &&
              (role.kind === 'actor' ? layer.source.kind === 'character' : layer.source.kind !== 'character' && layer.source.kind !== 'control'))
              .map(layer => <option value={layer.id} key={layer.id}>{layer.name}</option>)}
          </select>
        </label>)}
        <label>距离倍率<input type="number" min={0.1} max={4} step={0.1} value={spacing} onChange={event => setSpacing(Number(event.target.value))} /></label>
        <label>节奏倍率<input type="number" min={0.25} max={4} step={0.1} value={tempo} onChange={event => setTempo(Number(event.target.value))} /></label>
        <label>力度<input type="number" min={0} max={2} step={0.1} value={strength} onChange={event => setStrength(Number(event.target.value))} /></label>
      </div>
      <details><summary>可单独补配的演员动作及表情</summary>
        {current.ensemble.steps.flatMap(step => {
          const layerId = slots[step.slot];
          if (!layerId || (step.kind !== 'action' && step.kind !== 'expression')) return [];
          const choices = actionRecipeBindingOptions(project, { shotId: shot.id, layerId }, { ...step, offsetMs: 0 });
          return <label key={step.id}>{step.slot} · {step.preferredName}
            <select value={actions[step.id] === null ? 'skip' : actions[step.id] ?? ''} onChange={event => {
              const value = event.target.value, next = { ...actions };
              if (!value) delete next[step.id]; else next[step.id] = value === 'skip' ? null : value;
              setActions(next); setReport(undefined);
            }}>
              <option value="">按名称匹配</option><option value="skip">本次跳过</option>
              {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>;
        })}
      </details>
      <Button type="button" variant="secondary" onClick={() => run(false)}>预演多人表演</Button>
      <Button type="button" onClick={() => run(true)}>一次应用到镜头</Button>
    </>}
    {report && <details open><summary>{report.applied} 步可用，其他步骤见下方</summary>
      <ul>{report.steps.map(step => <li key={step.stepId}>{step.slot} · {step.timeMs} ms · {step.kind}：{step.reason ?? '可用'}</li>)}</ul>
      {report.warnings.map(warning => <p key={warning}>{warning}</p>)}
    </details>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
