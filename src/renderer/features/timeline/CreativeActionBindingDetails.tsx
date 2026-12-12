import type { CreativeActionBinding } from '../../../domain/models/creativeActionBinding';
import { summarizeCreativeActionBinding } from '../../../domain/services/CreativeIntentService';

const interval = (startMs: number, endMs: number) => `${startMs}–${endMs} ms`;

export function CreativeActionBindingDetails({ binding, historical = false }: {
  binding: CreativeActionBinding;
  historical?: boolean;
}) {
  const actual = summarizeCreativeActionBinding(binding);
  return <details open={historical ? undefined : true}>
    <summary>{historical ? '确认时：' : ''}{actual.converted ? '含关键帧转换' : '原位绑定'} ·
      {' '}{interval(actual.startMs, actual.endMs)} · 实际覆盖 {actual.coveredDurationMs} ms</summary>
    <p>来源：{binding.sourceName}；安排：{interval(binding.requestedStartMs, binding.requestedEndMs)}</p>
    {actual.uncovered.length > 0 && <p>不覆盖：{actual.uncovered.map(range => interval(range.startMs, range.endMs)).join('、')}</p>}
    <ul>{binding.steps.map((step, index) => <li key={index}>{step.name} · {interval(step.startMs, step.endMs)}
      {step.kind === 'keyframes' && (step.restoreAtMs === null ? ' · 镜头结束前无还原键' : ` · ${step.restoreAtMs} ms 还原`)}
    </li>)}</ul>
  </details>;
}
