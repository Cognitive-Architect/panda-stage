import type { Project } from '../../domain/models/project';
import { inspectProductionSceneNeeds } from '../../domain/scene/productionSceneNeeds';
import { parseScriptSceneInput } from '../../domain/scene/scriptPerformanceInput';
import { planSeriesEpisode, seriesEpisodeScriptDefaults, seriesSlotValues } from '../../domain/services/SeriesTemplateService';
import type { SeriesProductionBrief, SeriesProductionPlan } from '../../shared/series-production-api';
import type { z } from 'zod';
import type { SeriesEpisodeProductionInputSchema } from '../../shared/series-production-api';

type EpisodeInput = z.infer<typeof SeriesEpisodeProductionInputSchema>;
type PlannedEpisode = SeriesProductionPlan['episodes'][number];
type Resolved = Record<string, string>;

export function inspectPlannedEpisode(template: Project, row: EpisodeInput): { episode: PlannedEpisode; resolved?: Resolved } {
  const slots = planSeriesEpisode(template, row.episode, { deferUnboundVoice: row.input.allowPartial });
  const shots = parseScriptSceneInput(row.input.script).blocks
    .filter(block => !block.invalidHeader && row.input.scene?.[block.index]?.included !== false)
    .map(block => ({ block: block.index, label: row.input.scene?.[block.index]?.shotName ?? block.shotName }));
  const notices = [...slots.issues, ...slots.missing.map(slot => `缺少“${slot.label}”`)];
  if (!slots.project || !shots.length) return { episode: { episodeId: row.episode.episodeId, name: row.name, productionPolicy: row.productionPolicy,
    status: 'blocked', shots, notices: shots.length ? notices : [...notices, '没有可编辑的正式镜头。'], resourceNeeds: [] } };
  const audio: NonNullable<EpisodeInput['input']['audioByOrdinal']> = { ...seriesEpisodeScriptDefaults(slots.project, Boolean(row.input.update)).audioByOrdinal };
  for (const slot of slots.project.seriesTemplate!.spec.slots)
    if (slot.kind === 'voice' && slot.required && slot.dialogueOrdinal !== undefined && !slots.resolved[slot.id] && !row.input.update)
      audio[slot.dialogueOrdinal] = { audioAssetId: null };
  for (const [ordinal, override] of Object.entries(row.input.audioByOrdinal ?? {}))
    audio[ordinal] = { ...audio[ordinal], ...override };
  const inspected = inspectProductionSceneNeeds(slots.project, row.input.script, row.input.scene, audio);
  const resourceNeeds = inspected.needs.slice(0, 60).map(({ kind, name, status }) => ({ kind, name: name?.slice(0, 300) ?? null, status }));
  const partial = inspected.needs.some(need => need.status !== 'matched') || inspected.unresolvedTemplates.length > 0 ||
    inspected.parseIssues.length > 0 || notices.length > 0;
  notices.push(...inspected.parseIssues.slice(0, 10).map(issue => issue.message.slice(0, 500)));
  if (inspected.unresolvedTemplates.length) notices.push('有未定位的镜头模板。');
  return { episode: { episodeId: row.episode.episodeId, name: row.name, productionPolicy: row.productionPolicy, status: partial ? 'partial' : 'ready',
    shots, notices, resourceNeeds }, resolved: slots.resolved };
}

export function inspectSavedEpisode(project: Project, episodeId: string, name: string,
  productionPolicy?: PlannedEpisode['productionPolicy']) {
  const state = project.seriesTemplate!;
  const resolved = Object.fromEntries(state.spec.slots.flatMap(slot => {
    const id = state.resolved?.[slot.id];
    return id && seriesSlotValues(project, slot.kind).some(item => item.id === id) ? [[slot.id, id]] : [];
  }));
  const notices = state.spec.slots.filter(slot => slot.required && !resolved[slot.id]).map(slot => `缺少“${slot.label}”`);
  const resourceNeeds = project.shots.flatMap(shot => shot.dialogues.filter(line =>
    !line.preparedAudio && !shot.audioClips.some(clip => clip.id === line.audioClipId))
    .map(() => ({ kind: 'dialogue-audio', name: shot.name, status: 'missing' })));
  const episode: PlannedEpisode = { episodeId, name, productionPolicy, status: notices.length || resourceNeeds.length ? 'partial' : 'ready',
    shots: project.shots.map((shot, index) => ({ block: index + 1, label: shot.name, shotId: shot.id })), notices,
    resourceNeeds: resourceNeeds.slice(0, 60) };
  return { episode, resolved };
}

export function assessSeriesProduction(brief: SeriesProductionBrief, slots: NonNullable<Project['seriesTemplate']>['spec']['slots'],
  rows: { episode: PlannedEpisode; resolved?: Resolved }[], now = Date.now()): SeriesProductionPlan {
  const { priority, budget } = brief;
  const selected = priority.kind === 'rough-cuts' ? undefined : rows.find(row => row.episode.episodeId === priority.episodeId);
  if (priority.kind !== 'rough-cuts' && !selected) throw new Error('优先分集不属于这份制作计划。');
  if (priority.kind === 'shot' && !selected?.episode.shots.some(shot => shot.block === priority.block))
    throw new Error('优先镜头不属于指定分集。');
  const timeAvailable = brief.deadline === undefined ? undefined : Math.max(0, Date.parse(brief.deadline) - now);
  const time = budget.timeMs;
  // Time spent counts against total allowance, not against the separately
  // measured wall-clock interval from now to the deadline.
  const timeRemainder = Math.min((time?.limit ?? Infinity) - (time?.spent ?? 0), timeAvailable ?? Infinity);
  let limited = false, unknown = false;
  const assess = (remaining: number, spent: number | undefined, estimated: number | undefined) => {
    if (!Number.isFinite(remaining)) { unknown = true; return; }
    if (spent === undefined || estimated === undefined) unknown = true;
    if (remaining <= 0 || estimated !== undefined && estimated > remaining) limited = true;
  };
  // Keep the editable default planning reserve, not a runtime estimate.
  assess(timeRemainder - (time?.reserve ?? 120_000), time?.spent, time?.estimated);
  // External/cost limits remain part of the batch budget, but do not turn
  // a proven local schedule into a deadline recommendation.
  const timeStatus = limited ? 'limited' : unknown ? 'unknown' : 'within-plan';
  for (const metric of [budget.cost, budget.calls, budget.visibleQuotaUnits])
    assess((metric?.limit ?? Infinity) - (metric?.spent ?? 0) - (metric?.reserve ?? 0), metric?.spent, metric?.estimated);
  const budgetStatus = limited ? 'limited' : unknown ? 'unknown' : 'within-plan';
  const episodes = (selected ? [selected, ...rows.filter(row => row !== selected)] : rows).map(({ episode }): PlannedEpisode => {
    const productionPolicy = episode.productionPolicy ?? 'balanced';
    const policyNextStep = episode.status === 'blocked' ? 'resolve-required-input'
      : timeStatus === 'unknown' ? 'review-timing'
      : timeStatus === 'limited' ? (productionPolicy === 'quality' ? 'protect-quality-allow-delay'
        : productionPolicy === 'deadline' ? 'cover-story-preview' : 'prioritize-key-performance')
      : episode.status === 'partial' ? 'resolve-production-gaps' : 'continue-refining';
    const shots = priority.kind === 'shot' && episode === selected?.episode
      ? [...episode.shots].sort((a, b) => Number(b.block === priority.block) - Number(a.block === priority.block)) : episode.shots;
    return { ...episode, shots, productionPolicy, policyNextStep };
  });
  return { brief, budgetStatus,
    refine: limited || unknown ? 'defer' : priority.kind === 'rough-cuts' ? 'after-rough-cuts' : 'priority-first',
    candidateLimit: 1, external: 'paused',
    commonSlots: rows.length > 1 ? slots.flatMap(({ id, label, kind }) => {
      const resourceId = rows[0]?.resolved?.[id];
      return resourceId && rows.every(row => row.resolved?.[id] === resourceId) ? [{ id, label, kind, resourceId }] : [];
    }) : [], episodes };
}
