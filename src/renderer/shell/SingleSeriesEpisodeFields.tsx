import type { SeriesSingleEpisodeOptions } from '../../domain/models/seriesTemplate';
import type { ProjectTemplateSummary } from '../../shared/project-api';

export type SingleEpisodeDraft = Pick<SeriesSingleEpisodeOptions, 'productionOrder' | 'storyStart' | 'storyEnd' | 'resourceMode' | 'storyNote' | 'bindings'>;
export const defaultSingleEpisodeDraft = (): SingleEpisodeDraft => ({ productionOrder: 1, storyStart: 0, storyEnd: 1 });

/** Single creation and queued batch defaults intentionally differ: omitted
 * mode selects approved cast while freezing ordinary resource versions. */
export function SingleSeriesEpisodeFields({ template, draft, busy, onChange }: {
  template: ProjectTemplateSummary; draft: SingleEpisodeDraft; busy: boolean; onChange(next: SingleEpisodeDraft): void;
}) {
  const series = template.series;
  if (series?.kind !== 'template') return null;
  return <fieldset disabled={busy}>
    <legend>从系列模板 v{series.spec.version} 创建新集</legend>
    {([['productionOrder', '制作顺序'], ['storyStart', '剧情起点'], ['storyEnd', '剧情终点']] as const).map(([key, label]) =>
      <label key={key}>{label}<input type="number" min={0} value={draft[key]} onChange={event =>
        onChange({ ...draft, [key]: Number(event.target.value) })} /></label>)}
    <label>资源方式<select value={draft.resourceMode ?? ''} onChange={event =>
      onChange({ ...draft, resourceMode: (event.target.value || undefined) as SingleEpisodeDraft['resourceMode'] })}>
      <option value="">默认选角（认可版本，其余资源冻结）</option>
      <option value="frozen">冻结当前版本</option><option value="follow">跟随资源库</option><option value="independent">独立使用</option>
    </select></label>
    <label>剧情依据<textarea value={draft.storyNote ?? ''} maxLength={4000} onChange={event =>
      onChange({ ...draft, storyNote: event.target.value })} /></label>
    {series.spec.slots.map(slot => {
      const recognized = slot.kind === 'actor' && (!draft.resourceMode || draft.resourceMode === 'follow');
      return <label key={slot.id}>{slot.label}
        <select value={draft.bindings?.[slot.id] ?? (recognized ? '' : slot.defaultId ?? '')} onChange={event => {
          const bindings = { ...draft.bindings };
          if (event.target.value) bindings[slot.id] = event.target.value; else delete bindings[slot.id];
          onChange({ ...draft, bindings });
        }}>
          <option value="">{recognized ? '默认使用认可版（无新认可版则保持模板演员）' : '使用模板默认或留空'}</option>
          {template.seriesChoices?.find(row => row.slotId === slot.id)?.values.map(row =>
            <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>;
    })}
  </fieldset>;
}
