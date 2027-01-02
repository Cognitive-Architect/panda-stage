import { effectEnabledAt } from '../../../domain/layer-effect-stack';
import { useState } from 'react';
import type { Layer } from '../../../domain';
import { LayerEffectSettingsSchema, orderedEffectDefaults, type LayerEffectKey, type LayerEffectSettings } from '../../../domain/models/layerEffectStack';
import { editLayerEffectStack, type LayerEffectStackEdit } from '../../../domain/services/LayerEffectStackService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button } from '../../ui';

const titles: Record<LayerEffectSettings['kind'], string> = {
  'path-glow': '局部路径光效', glow: '发光', outline: '描边', blur: '高斯模糊', feather: '羽化', silhouette: '剪影',
  shadow: '阴影', 'directional-blur': '方向模糊', grade: '调色', ripple: '波纹', jitter: '抖动', distort: '扭曲', blend: '混合', afterimage: '实时残影', trail: '时间拖尾', 'motion-blur': '运动模糊',
};
const properties: Record<string, string> = {
  progress: '生长进度', width: '光线宽度', radius: '半径', color: '颜色', x: '水平', y: '垂直', strength: '强度', angle: '角度', hue: '色调',
  saturation: '饱和度', brightness: '亮度', contrast: '对比度', amplitude: '幅度', period: '周期',
  phase: '相位', seed: '种子', mode: '混合模式', enabled: '启用', count: '样本数', tint: '着色',
  offsetMs: '回采偏移（ms）', intervalMs: '采样间隔（ms）', decay: '衰减',
};
const modes = { normal: '正常', multiply: '正片叠底', screen: '滤色', overlay: '叠加', add: '相加' };

export function LayerEffectStackControl({ shotId, layer }: { shotId: string; layer: Layer }) {
  const stack = layer.effectStack ?? [];
  const [kind, setKind] = useState<LayerEffectSettings['kind']>('glow');
  const [checked, setChecked] = useState<string[]>([]);
  const [interpolation, setInterpolation] = useState<LayerEffectKey['interpolation']>('linear');
  const [error, setError] = useState('');
  const [drafts, setDrafts] = useState<Record<string, LayerEffectKey['value']>>({});
  const selected = stack.filter(row => checked.includes(row.id)).map(row => row.id);
  const run = (edit: LayerEffectStackEdit, allSelected = false) => {
    try {
      const layerIds = allSelected ? [...new Set([layer.id, ...selectionStore.getSelectedLayerIds()])] : [layer.id];
      editorProjectStore.editProject(project => editLayerEffectStack(project, shotId, layerIds, edit), '编辑有序图层效果');
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法保存效果。'); }
  };
  const reorder = (id: string, delta: number) => {
    const next = stack.map(effect => effect.id);
    const index = next.indexOf(id);
    [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
    run({ kind: 'order', effectIds: next });
  };
  return <details className="animation-key-selection inspector-layer-tool" data-testid="layer-effect-stack">
    <summary>有序效果（{stack.length}）</summary>
    <label>新效果<select value={kind} onChange={event => setKind(event.target.value as LayerEffectSettings['kind'])}>
      {Object.entries(titles).filter(([id]) => id !== 'path-glow').map(([id, title]) => <option key={id} value={id}>{title}</option>)}
    </select></label>
    <Button type="button" disabled={layer.locked} variant="secondary"
      onClick={() => run({ kind: 'add', settings: orderedEffectDefaults[kind] }, true)}>添加到所选图层</Button>
    <label>新关键帧缓动<select value={interpolation} onChange={event => setInterpolation(event.target.value as LayerEffectKey['interpolation'])}>
      <option value="linear">线性</option><option value="ease-in">慢入</option><option value="ease-out">慢出</option>
      <option value="ease-in-out">慢入慢出</option><option value="step">阶跃</option>
    </select></label>
    {stack.map((effect, index) => <details key={effect.id}>
      <summary>{index + 1}. {titles[effect.settings.kind]}{effect.enabled ? '' : '（禁用）'}{effect.keys?.length ? ` · ${effect.keys.length} 个键` : ''}</summary>
      {'count' in effect.settings && <p>回采此效果前的画面，不把旧拖尾再次当作素材。预览与出片使用相同的采样。</p>}
      <label><input type="checkbox" checked={selected.includes(effect.id)} onChange={event =>
        setChecked(event.target.checked ? [...checked, effect.id] : checked.filter(id => id !== effect.id))} />选中此效果</label>
      <label><input type="checkbox" checked={effect.enabled} disabled={layer.locked}
        onChange={event => run({ kind: 'enable', effectIds: [effect.id], enabled: event.target.checked })} />启用</label>
      <Button type="button" disabled={layer.locked} variant="secondary" onClick={() => run({
        kind: 'key.set', effectId: effect.id,
        key: { property: 'enabled', timeMs: timelineUiStore.commitVisibleTime(), value: !effectEnabledAt(effect, timelineUiStore.getCurrentTime()), interpolation: 'step' },
      })}>在播放头切换启用</Button>
      <Button type="button" disabled={index === 0 || layer.locked} variant="secondary" onClick={() => reorder(effect.id, -1)}>上移</Button>
      <Button type="button" disabled={index === stack.length - 1 || layer.locked} variant="secondary" onClick={() => reorder(effect.id, 1)}>下移</Button>
      {Object.entries(effect.settings).filter(([key]) => key !== 'kind' && key !== 'points').map(([property, base]) => {
        const key = effect.id + ':' + property;
        const current = drafts[key] ?? base as LayerEffectKey['value'];
        const update = (value: LayerEffectKey['value']) => setDrafts({ ...drafts, [key]: value });
        return <div className="layer-effect-property" key={key}>
          <label>{properties[property] ?? property}
            {typeof current === 'boolean' ? <input type="checkbox" checked={current} onChange={event => update(event.target.checked)} />
              : property === 'mode' ? <select value={String(current)} onChange={event => update(event.target.value as LayerEffectKey['value'])}>
              {Object.entries(modes).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}</select>
              : <input type={property === 'color' ? 'color' : 'number'} step={(property === 'seed' || property === 'count') ? 1 : 0.1}
                value={String(current)} onChange={event => update(property === 'color' ? event.target.value : Number(event.target.value))} />}
          </label>
          <Button type="button" variant="secondary" disabled={layer.locked || current === base} onClick={() => {
            const next = LayerEffectSettingsSchema.safeParse({ ...effect.settings, [property]: current });
            if (next.success) run({ kind: 'settings', effectId: effect.id, settings: next.data });
            else setError('数值超出此效果参数的范围。');
          }}>应用基值</Button>
          <Button type="button" variant="secondary" disabled={layer.locked} onClick={() => run({
            kind: 'key.set', effectId: effect.id, key: { property, timeMs: timelineUiStore.commitVisibleTime(),
              value: current, interpolation: typeof current === 'number' && property !== 'seed' && property !== 'count' ? interpolation : 'step' },
          })}>在播放头设键</Button>
        </div>;
      })}
      {effect.keys?.map(key => <div key={`${key.property}:${key.timeMs}`}>
        {properties[key.property] ?? key.property} · {key.timeMs} ms = {typeof key.value === 'boolean' ? (key.value ? '启用' : '禁用') : String(key.value)}
        <Button type="button" disabled={layer.locked} variant="secondary" onClick={() => run({
          kind: 'key.remove', effectId: effect.id, property: key.property, timeMs: key.timeMs,
        })}>删键</Button>
      </div>)}
    </details>)}
    {selected.length > 0 && <div>
      <Button type="button" disabled={layer.locked} variant="secondary" onClick={() => run({
        kind: 'copy', sourceLayerId: layer.id, effectIds: selected,
      }, true)}>复制到所选图层</Button>
      <Button type="button" disabled={layer.locked} variant="secondary" onClick={() => run({ kind: 'enable', effectIds: selected, enabled: false })}>批量禁用</Button>
      <Button type="button" disabled={layer.locked} variant="secondary" onClick={() => run({ kind: 'enable', effectIds: selected, enabled: true })}>批量启用</Button>
      <Button type="button" disabled={layer.locked} variant="secondary" onClick={() => run({ kind: 'remove', effectIds: selected })}>删除选中效果</Button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
