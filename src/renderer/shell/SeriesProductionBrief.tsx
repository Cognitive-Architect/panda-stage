import { useState } from 'react';
import type { SeriesProductionBrief as Brief, SeriesProductionPlan } from '../../shared/series-production-api';

const metrics = [['timeMs', '时间（毫秒）'], ['cost', '费用（最小货币单位）'], ['calls', '调用数'],
  ['visibleQuotaUnits', '可见额度（额度单位）']] as const;
const amounts = [['limit', '上限'], ['spent', '已花'], ['estimated', '预计新增'], ['reserve', '预留']] as const;

export const seriesAssistantModeLabels = {
  assist: '辅助（只拟计划）', collaborate: '协作（明确任务后提交）', autonomous: '自主（继续已提交的本地任务）',
} as const;

export function blankSeriesBrief(): Brief {
  return { source: 'saved-episodes', goal: '', freedom: 'faithful', mustKeep: [],
    deliverables: ['editable-cut', 'preview'], priority: { kind: 'rough-cuts' }, budget: {} };
}

export function SeriesProductionBrief({ value, change, episodes, saved }: {
  value: Brief; change: (next: Brief) => void; episodes: { episodeId: string; name: string }[]; saved: boolean;
}) {
  const [mustKeep, setMustKeep] = useState(value.mustKeep.join('\n'));
  const [deadline, setDeadline] = useState('');
  const priority = value.priority;
  return <>
    <label>制作目标<input maxLength={2000} value={value.goal} onChange={event => change({ ...value, goal: event.target.value })} /></label>
    {!saved && <label>助手制作模式<select value={value.assistantMode ?? ''} onChange={event => {
      const mode = event.target.value;
      change({ ...value, assistantMode: mode === 'assist' || mode === 'collaborate' || mode === 'autonomous' ? mode : undefined });
    }}>
      <option value="">未指定（按原提交行为）</option>
      {Object.entries(seriesAssistantModeLabels).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
    </select></label>}
    <label>改编范围<select value={value.freedom} onChange={event =>
      change({ ...value, freedom: event.target.value === 'adaptable' ? 'adaptable' : 'faithful' })}>
      <option value="faithful">忠于原文</option><option value="adaptable">必留项以外可调整</option>
    </select></label>
    <label>必留剧情<textarea rows={2} value={mustKeep} onChange={event => {
      setMustKeep(event.target.value); change({ ...value, mustKeep: event.target.value.split('\n').map(line => line.trim()).filter(Boolean) });
    }} /></label>
    <label>先做<select value={priority.kind === 'rough-cuts' ? '' : priority.episodeId} onChange={event =>
      change({ ...value, priority: event.target.value ? { kind: 'episode', episodeId: event.target.value } : { kind: 'rough-cuts' } })}>
      <option value="">各集有声粗剪</option>
      {episodes.map(row => <option key={row.episodeId} value={row.episodeId}>{row.name}</option>)}
    </select></label>
    {priority.kind !== 'rough-cuts' && <label>优先镜头序号（可选）<input type="number" min={1}
      value={priority.kind === 'shot' ? priority.block : ''} onChange={event => {
        const block = event.target.valueAsNumber;
        change({ ...value, priority: Number.isSafeInteger(block) && block > 0
          ? { kind: 'shot', episodeId: priority.episodeId, block } : { kind: 'episode', episodeId: priority.episodeId } });
      }} /></label>}
    <details>
      <summary>期限、交付与预算</summary>
      <label>截止（本地时间）<input type="datetime-local" value={deadline} onChange={event => {
        const next = event.target.value, timestamp = Date.parse(next);
        setDeadline(next); change({ ...value, deadline: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined });
      }} /></label>
      <label><input type="checkbox" checked={value.deliverables.includes('final-delivery')} onChange={event =>
        change({ ...value, deliverables: event.target.checked ? ['editable-cut', 'preview', 'final-delivery'] : ['editable-cut', 'preview'] })} />
        粗剪与预览之后安排成片交付</label>
      <table>
        <thead><tr><th>预算项</th>{amounts.map(([key, label]) => <th key={key}>{label}</th>)}</tr></thead>
        <tbody>{metrics.map(([key, label]) => <tr key={key}>
          <th scope="row">{label}{key === 'cost' && <input aria-label="费用币种（例如 CNY）"
            maxLength={3} value={value.budget.cost?.currency ?? ''} placeholder="CNY"
            onChange={event => change({ ...value, budget: { ...value.budget,
              cost: { ...value.budget.cost, currency: event.target.value.toUpperCase() } } })} />}</th>
          {amounts.map(([amount, caption]) => <td key={amount}><input aria-label={label + caption} type="number" min={0}
            placeholder={key === 'timeMs' && amount === 'reserve' ? '120000' : '未知'} value={value.budget[key]?.[amount] ?? ''}
            onChange={event => {
              const n = event.target.valueAsNumber;
              const next = { ...(key === 'cost' ? { currency: 'CNY' } : {}), ...value.budget[key],
                [amount]: Number.isSafeInteger(n) && n >= 0 ? n : undefined };
              change({ ...value, budget: { ...value.budget, [key]: next } });
            }} /></td>)}
        </tr>)}</tbody>
      </table>
    </details>
    {!saved && <label><input type="checkbox" required checked={value.source === 'authorized-text'} onChange={event =>
      change({ ...value, source: event.target.checked ? 'authorized-text' : 'saved-episodes' })} />所填文本已授权在本机制作，不外发</label>}
  </>;
}

export const seriesPolicyLabels = { quality: '质量优先', balanced: '均衡', deadline: '截止优先' } as const;
const nextSteps = {
  'resolve-required-input': '先补齐必需输入', 'review-timing': '时间尚未确定，先核对',
  'protect-quality-allow-delay': '保留正式质量，必要时延后交付',
  'prioritize-key-performance': '保留正式质量，先做关键表演',
  'cover-story-preview': '先交可检查的剧情样片，保留待精修项',
  'resolve-production-gaps': '先解决已列缺项', 'continue-refining': '按计划继续精修',
} as const;

export function SeriesProductionPlanSummary({ plan }: { plan: SeriesProductionPlan }) {
  return <section aria-label="制作计划">
    <p>{plan.brief.goal} · {plan.brief.freedom === 'faithful' ? '忠于原文' : '必留项以外可调整'}
      {plan.brief.assistantMode && ' · ' + seriesAssistantModeLabels[plan.brief.assistantMode]}</p>
    {plan.brief.mustKeep.length > 0 && <p>必留：{plan.brief.mustKeep.join('；')}</p>}
    <p>预算{plan.budgetStatus === 'limited' ? '吃紧' : plan.budgetStatus === 'unknown' ? '未完全确定' : '暂充足'} ·
      {plan.refine === 'defer' ? '保留保存和预览，暂缓精修' : plan.refine === 'priority-first' ? '指定项优先' : '先粗剪，后精修'} ·
      一版可编辑粗剪，外部调用暂停</p>
    <dl>{metrics.map(([key, label]) => {
      const metric = plan.brief.budget[key];
      return <div key={key}><dt>{label}{key === 'cost' && metric && 'currency' in metric && ' · ' + metric.currency}</dt>
        <dd>上限 {metric?.limit ?? '未知'} · 已花 {metric?.spent ?? '未知'} · 预计 {metric?.estimated ?? '未知'} · 预留 {
          metric?.reserve ?? (key === 'timeMs' && (metric || plan.brief.deadline) ? 120000 : '未设')}</dd></div>;
    })}</dl>
    {plan.commonSlots.length > 0 && <p>共用：{plan.commonSlots.map(slot => slot.label).join('、')}</p>}
    <ol>{plan.episodes.map(episode => <li key={episode.episodeId}>
      {episode.name} · {{ ready: '可做', partial: '可先做粗剪，尚有缺项', blocked: '待补输入' }[episode.status]}
      {episode.productionPolicy && <span> · {seriesPolicyLabels[episode.productionPolicy]}</span>}
      {episode.policyNextStep && <p>建议：{nextSteps[episode.policyNextStep]}</p>}
      {episode.shots.length > 0 && <span> · {episode.shots.map(shot => shot.label).join('、')}</span>}
      {episode.notices.length > 0 && <p>{episode.notices.join('；')}</p>}
      {episode.resourceNeeds.some(need => need.status !== 'matched') && <p>待核对：{
        episode.resourceNeeds.filter(need => need.status !== 'matched').map(need => need.name || need.kind).join('、')}</p>}
    </li>)}</ol>
  </section>;
}
