import { useState } from 'react';
import {
  CAMERA_MOTION_PRESET_LABELS,
  PERFORMANCE_ACTION_LABELS,
  type PerformanceDirectiveAction,
  type Project,
  type ScriptPerformanceBlockSummary,
} from '../../../domain';

interface Props {
  readonly block: ScriptPerformanceBlockSummary;
  readonly project: Project;
  readonly disabled: boolean;
  readonly onAppend: (section: '对白' | '表演', text: string) => void;
}

const safeText = (value: FormDataEntryValue | null) => String(value ?? '').replace(/[\r\n]+/gu, ' ').trim();

export function QuickScenePerformance({ block, project, disabled, onAppend }: Props) {
  const [action, setAction] = useState<PerformanceDirectiveAction>('shake');
  const [timing, setTiming] = useState('shot');
  const [target, setTarget] = useState('');
  const [recipeId, setRecipeId] = useState('');
  const cast = block.scene.cast;
  const targets = [
    ...cast.filter(item => item.layerId).map(item => ({
      key: `角色${item.index + 1}`, label: item.match.queryName, characterId: item.match.selectedRef?.characterId,
    })),
    ...block.scene.props.filter(item => item.layerId).map(item => ({
      key: `道具${item.index + 1}`, label: item.match.queryName, characterId: undefined,
    })),
  ];
  const actor = project.characters.find(item => item.id === targets.find(item => item.key === target)?.characterId);
  const activeRecipe = project.actionRecipes?.find(item => item.id === recipeId);
  const camera = action === 'camera-motion';
  const ensemble = action === 'action-recipe' ? activeRecipe?.ensemble : undefined;
  const anchored = timing !== 'shot';
  return <>
    <details>
      <summary>添加对白</summary>
      <form className="quick-scene-fields" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const text = safeText(data.get('text'));
        if (!text) return;
        onAppend('对白', `${safeText(data.get('speaker'))}：${text}`);
        const field = event.currentTarget.elements.namedItem('text');
        if (field instanceof HTMLInputElement) field.value = '';
      }}>
        <label>说话人 <select name="speaker" disabled={disabled}>
          <option value="旁白">旁白</option>
          {cast.filter(item => item.layerId).map(item => <option key={item.index} value={item.match.queryName}>{item.match.queryName}</option>)}
        </select></label>
        <input required name="text" aria-label="台词" placeholder="台词" disabled={disabled} />
        <button type="submit" disabled={disabled} className="auto-scene-secondary-btn">加入对白</button>
      </form>
    </details>
    <details>
      <summary>添加表演或运镜</summary>
      <form className="quick-scene-fields" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const time = safeText(data.get('time'));
        const duration = safeText(data.get('duration'));
        const cue = safeText(data.get('dialogue'));
        if ((!anchored && !time) || (anchored && !cue) || (!camera && !ensemble && !target && !anchored)) return;
        const parts = [anchored ? cue : `镜头时间=${time}ms`, PERFORMANCE_ACTION_LABELS[action]];
        if (anchored) parts.push(`锚点=${timing === 'end' ? '结尾' : '起点'}`);
        if (anchored && time) parts.push(`偏移=${time}ms`);
        if (!camera && !ensemble && target) parts.push(`目标=${target}`);
        if (duration) parts.push(`时长=${duration}ms`);
        if (action === 'move') {
          const x = safeText(data.get('x')), y = safeText(data.get('y'));
          if (!x || !y) return;
          parts.push(`x=${x}`, `y=${y}`);
        }
        if (action === 'scale') parts.push(safeText(data.get('scale')));
        if (action === 'shake') {
          for (const key of ['幅度X', '幅度Y', '频率']) {
            const value = safeText(data.get(key));
            if (value) parts.push(`${key}=${value}`);
          }
        }
        if (action === 'expression' || action === 'character-action' || action === 'action-recipe' || camera) {
          const choice = safeText(data.get('resource'));
          if (!choice) return;
          parts.push(choice);
        }
        if (ensemble) for (const role of ensemble.roles) {
          const slot = safeText(data.get(`slot:${role.id}`));
          if (!slot) return;
          parts.push(`槽=${role.id}:${slot}`);
        }
        if (activeRecipe && action === 'action-recipe' && !ensemble) for (const step of activeRecipe.steps) {
          const binding = safeText(data.get(step.id));
          if (binding) parts.push(`绑定=${step.id}:${binding}`);
        }
        onAppend('表演', parts.join('｜'));
      }}>
        <label>动作 <select value={action} disabled={disabled}
          onChange={event => setAction(event.currentTarget.value as PerformanceDirectiveAction)}>
          {Object.entries(PERFORMANCE_ACTION_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {!camera && !ensemble && <label>目标 <select value={target} disabled={disabled} onChange={event => setTarget(event.currentTarget.value)}>
          <option value="">{anchored ? '随说话角色' : '选择舞台对象'}</option>
          {targets.map(item => <option key={item.key} value={item.key}>{item.label}{targets.filter(other => other.label === item.label).length > 1 ? ` · ${item.key}` : ''}</option>)}
        </select></label>}
        <label>时间基准 <select value={timing} disabled={disabled} onChange={event => setTiming(event.currentTarget.value)}>
          <option value="shot">镜头时间</option><option value="start">对白起点</option><option value="end">对白结尾</option>
        </select></label>
        {anchored && <label>对白 <select name="dialogue" required disabled={disabled}><option value="">选择一句</option>
          {block.dialogues.filter(row => row.status !== 'parse-issue').map(line =>
            <option key={line.draftRowId} value={line.ordinal}>{line.speakerName}：{line.text}</option>)}
        </select></label>}
        <label>{anchored ? '偏移（ms）' : '开始（ms）'} <input name="time" type="number" step={1} min={anchored ? undefined : 0}
          defaultValue={0} required={!anchored} disabled={disabled} /></label>
        {action !== 'action-recipe' && <label>时长（ms） <input name="duration" type="number" step={1} min={1} disabled={disabled} /></label>}
        {action === 'move' && <><label>X <input name="x" type="number" step="any" required disabled={disabled} /></label>
          <label>Y <input name="y" type="number" step="any" required disabled={disabled} /></label></>}
        {action === 'scale' && <label>倍率 <input name="scale" type="number" step="any" min={0.01} defaultValue={1.25} required disabled={disabled} /></label>}
        {action === 'shake' && <details><summary>抖动参数</summary>{['幅度X', '幅度Y', '频率'].map(label =>
          <label key={label}>{label} <input name={label} type="number" step="any" min={0.01} disabled={disabled} /></label>)}</details>}
        {camera && <label>运镜 <select name="resource" disabled={disabled}>
          {Object.entries(CAMERA_MOTION_PRESET_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>}
        {action === 'character-action' && <label>角色动作 <select name="resource" required disabled={disabled}>
          <option value="">先选择角色</option>{actor?.actions?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
        {action === 'expression' && <label>表情 <select name="resource" required disabled={disabled}>
          <option value="">先选择角色</option>{actor?.expressions?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
        {action === 'action-recipe' && <><label>配方 <select name="resource" required value={recipeId} disabled={disabled}
          onChange={event => setRecipeId(event.currentTarget.value)}>
          <option value="">选择配方</option>
          {project.actionRecipes?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
          {ensemble?.roles.map(role => <label key={`${recipeId}:${role.id}`}>{role.label} <select
            name={`slot:${role.id}`} required disabled={disabled}>
            <option value="">{role.kind === 'actor' ? '选择此演员' : '选择此道具'}</option>
            {targets.filter(item => item.key.startsWith(role.kind === 'actor' ? '角色' : '道具')).map(item =>
              <option key={item.key} value={item.key}>{item.label} · {item.key}</option>)}
          </select></label>)}
          {!ensemble && activeRecipe?.steps.map((step, index) => <label key={step.id}>步骤 {index + 1} <select name={step.id} disabled={disabled}>
            <option value="">使用配方默认绑定</option><option value="skip">跳过</option>
            {(step.kind === 'expression' ? actor?.expressions : step.kind === 'action' ? actor?.actions : [])?.map(item =>
              <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>)}
        </>}
        <button type="submit" disabled={disabled} className="auto-scene-secondary-btn">加入表演</button>
      </form>
    </details>
  </>;
}
