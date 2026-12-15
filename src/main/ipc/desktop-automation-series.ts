import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain/models';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { lastValidFrameTime, snapToFrame } from '../../domain/timeline/frame-grid';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../domain/layer-parent-space';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import {
  DesktopSeriesCommandSchema, SeriesBindingSchema, SeriesEpisodeSchema, SeriesEvidenceSchema, SeriesFactContextSchema, SeriesResourceSchema,
  type DesktopSeriesCommand,
} from '../../shared/desktop-automation-series-api';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';
import { PathService } from '../services/PathService';
import { ProjectService } from '../services/ProjectService';

const ProjectionSchema = z.strictObject({
  assetId: z.string(), expressionId: z.string().nullable(), x: z.number(), y: z.number(),
  scaleX: z.number(), scaleY: z.number(), visible: z.boolean(), parentLayerId: z.string().nullable(),
});
const FactSchema = z.strictObject({
  id: z.string(), context: SeriesFactContextSchema,
  state: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('engineering-fact'), evidence: SeriesEvidenceSchema, projection: ProjectionSchema }),
    z.strictObject({ kind: z.literal('story-declaration'), declaredBy: z.string(), value: z.string() }),
    z.strictObject({ kind: z.literal('creative-inference'), declaredBy: z.string(), value: z.string() }),
  ]),
});
const SeriesStoreSchema = z.strictObject({
  version: z.literal(1),
  series: z.array(z.strictObject({
    id: z.string(), episodes: z.array(SeriesEpisodeSchema), bindings: z.array(SeriesBindingSchema),
    facts: z.array(FactSchema), resources: z.array(SeriesResourceSchema).default([]),
  })),
});
type Store = z.infer<typeof SeriesStoreSchema>;
type Series = Store['series'][number];
type Binding = Series['bindings'][number];
type Fact = Series['facts'][number];
type Episode = Series['episodes'][number];

const MAX_STORE_BYTES = 4 * 1024 * 1024;
const projectPath = new PathService();
const samePath = (left: string, right: string) =>
  projectPath.comparisonKey(left) === projectPath.comparisonKey(right);
const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const reject = (message: string): DesktopAutomationResult => ({ ok: false, code: 'INVALID_REQUEST', message });

function matchesLayer(project: Project, binding: Binding, shot: Project['shots'][number],
  layer: Project['shots'][number]['layers'][number]) {
  switch (binding.kind) {
    case 'character': return layer.source.kind === 'character' &&
      (binding.objectId === layer.id || binding.objectId === layer.source.characterId);
    case 'prop': return shot.backgroundLayerId !== layer.id && layer.source.kind === 'asset' &&
      (binding.objectId === layer.id || binding.objectId === layer.source.assetId);
    case 'scene': return (layer.id === shot.backgroundLayerId && layer.id === binding.objectId) ||
      (shot.sharedSceneLink?.sharedSceneId === binding.objectId && layer.id === shot.backgroundLayerId &&
        project.sharedScenes?.some(item => item.id === binding.objectId));
  }
}
function bindingExists(project: Project, binding: Binding): boolean {
  return (binding.kind === 'character' && project.characters.some(item => item.id === binding.objectId)) ||
    (binding.kind === 'scene' && Boolean(project.sharedScenes?.some(item => item.id === binding.objectId))) ||
    project.shots.some(shot => shot.layers.some(layer => matchesLayer(project, binding, shot, layer)));
}
function sample(project: Project, binding: Binding, evidence: z.infer<typeof SeriesEvidenceSchema>) {
  const shot = project.shots.find(item => item.id === evidence.shotId);
  const layer = shot?.layers.find(item => item.id === evidence.layerId);
  if (!shot || !layer || !matchesLayer(project, binding, shot, layer) || evidence.timeMs >= shot.durationMs) return null;
  const evaluated = evaluateShotAtTime(shot, evidence.timeMs, project).layers.find(item => item.id === layer.id);
  if (!evaluated || evaluated.parentSpaceUnavailable || evaluated.parentAttachmentFallback) return null;
  const world = evaluatedLayerWorldMatrix(evaluated);
  return {
    assetId: evaluated.assetId, expressionId: evaluated.currentExpressionId ?? null,
    x: world.tx, y: world.ty, scaleX: evaluated.scaleX, scaleY: evaluated.scaleY,
    visible: evaluated.visible, parentLayerId: resolveLayerParentBindingAtTime(layer, evidence.timeMs)?.parentLayerId ?? null,
  };
}
function withFact(series: Series, fact: Fact): void {
  const index = series.facts.findIndex(item => item.id === fact.id);
  if (index >= 0) series.facts[index] = fact;
  else series.facts.push(fact);
}

function findResource(project: Project, record: Series['resources'][number]) {
  const items = record.kind === 'recipe' ? project.actionRecipes :
    record.kind === 'animation-segment' ? project.animationSegments : project.shotTemplates;
  return items?.find(item => item.id === record.resourceId);
}

/** App-local continuity metadata; native projects are opened only through the read-only service. */
export function createDesktopAutomationSeries(options: {
  userData: string; projectService?: Pick<ProjectService, 'openReadOnly'>;
}): (command: DesktopSeriesCommand) => Promise<DesktopAutomationResult> {
  const projectService = options.projectService ?? new ProjectService();
  const filename = path.join(options.userData, 'creative-studio-continuity.json');
  let tail: Promise<unknown> = Promise.resolve();
  const read = async () => await readBoundedJsonFile(filename, MAX_STORE_BYTES, SeriesStoreSchema, 'Series continuity') ??
    { version: 1 as const, series: [] };
  const verify = async (episode: Episode) => {
    try {
      if (!path.isAbsolute(episode.projectRoot)) return { status: 'unavailable' as const };
      const root = await realpath(episode.projectRoot);
      const document = await projectService.openReadOnly(root);
      return document.project.id !== episode.projectId ? { status: 'mismatched' as const } :
        { status: 'verified' as const, root, project: document.project };
    } catch {
      return { status: 'unavailable' as const };
    }
  };

  return async (raw) => {
    const parsed = DesktopSeriesCommandSchema.safeParse(raw);
    if (!parsed.success) return reject('Invalid series continuity command.');
    const command = parsed.data;
    if (command.action === 'query') {
      const precedingWrites = tail;
      return precedingWrites.then(() => execute(command)).catch(() =>
        ({ ok: false, code: 'COMMAND_FAILED', message: 'Unable to read series continuity records.' }));
    }
    const run = tail.then(() => execute(command)).catch((): DesktopAutomationResult =>
      ({ ok: false, code: 'COMMAND_FAILED', message: 'Unable to update series continuity records.' }));
    tail = run;
    return run;
  };

  async function execute(command: DesktopSeriesCommand): Promise<DesktopAutomationResult> {
    const store = await read();
    let series = store.series.find(item => item.id === command.seriesId);
    if (command.action === 'link-episode') {
      const verified = await verify(command.episode);
      if (verified.status !== 'verified') return reject('Select an existing local project with the declared project ID.');
      if (!series) {
        series = { id: command.seriesId, episodes: [], bindings: [], facts: [], resources: [] };
        store.series.push(series);
      }
      const prior = series.episodes.find(item => item.episodeId === command.episode.episodeId);
      if (prior && prior.projectId !== command.episode.projectId) return reject('An episode keeps its original native project identity.');
      if (series.episodes.some(item => item.episodeId !== command.episode.episodeId &&
        (item.projectId === command.episode.projectId || samePath(item.projectRoot, verified.root) ||
          item.productionOrder === command.episode.productionOrder))) {
        return reject('Episode project identity, directory and production order must be unique in a series.');
      }
      series.episodes = series.episodes.filter(item => item !== prior);
      series.episodes.push({ ...command.episode, projectRoot: verified.root });
      await save(store);
      return ok({ episodeId: command.episode.episodeId, projectId: command.episode.projectId });
    }
    if (!series) return reject('Link at least one episode before using its continuity.');
    if (command.action === 'bind') {
      const episode = series.episodes.find(item => item.episodeId === command.binding.episodeId);
      if (!episode) return reject('Episode is not linked.');
      const verified = await verify(episode);
      if (verified.status !== 'verified' || !bindingExists(verified.project, command.binding)) {
        return reject('The saved episode does not contain that exact object and kind.');
      }
      const binding = command.binding;
      const identity = series.bindings.find(item => item.identityId === binding.identityId);
      if (identity && identity.kind !== binding.kind) return reject('An existing series identity keeps its object kind.');
      const prior = series.bindings.find(item => item.identityId === binding.identityId && item.episodeId === binding.episodeId);
      if (prior && prior.objectId !== binding.objectId) return reject('An episode identity already has a different binding.');
      if (series.bindings.some(item => item.episodeId === binding.episodeId && item.kind === binding.kind &&
        item.objectId === binding.objectId && item.identityId !== binding.identityId)) {
        return reject('That object is already bound to another series identity in this episode.');
      }
      if (!prior) {
        series.bindings.push(binding);
        await save(store);
      }
      return ok({ binding: prior ?? binding });
    }
    if (command.action === 'withdraw') {
      const previousCount = series.facts.length;
      series.facts = series.facts.filter(item => item.id !== command.factId);
      if (previousCount !== series.facts.length) await save(store);
      return ok({ factId: command.factId, withdrawn: previousCount !== series.facts.length });
    }
    if (command.action === 'query') return query(series, command);
    if (command.action === 'save-resource') {
      const resource = command.resource;
      const episode = series.episodes.find(item => item.episodeId === resource.episodeId);
      if (!episode) return reject('The resource must come from a linked episode.');
      const verified = await verify(episode);
      if (verified.status !== 'verified' || !findResource(verified.project, resource)) {
        return reject('No formal saved resource matches the chosen episode, kind and resource ID.');
      }
      const prior = series.resources.find(item => item.id === resource.id);
      if (prior && (prior.resourceId !== resource.resourceId || prior.episodeId !== resource.episodeId || prior.kind !== resource.kind)) {
        return reject('A provenance record keeps its original resource and episode.');
      }
      series.resources = series.resources.filter(item => item !== prior);
      series.resources.push(resource);
      await save(store);
      return ok({ resourceRecordId: resource.id });
    }
    if (command.action === 'withdraw-resource') {
      const previousCount = series.resources.length;
      series.resources = series.resources.filter(item => item.id !== command.resourceRecordId);
      if (series.resources.length !== previousCount) await save(store);
      return ok({ resourceRecordId: command.resourceRecordId, withdrawn: series.resources.length !== previousCount });
    }
    const context = command.context;
    const episode = series.episodes.find(item => item.episodeId === context.episodeId);
    const binding = series.bindings.find(item => item.episodeId === context.episodeId && item.identityId === context.identityId);
    if (!episode || !binding) return reject('The fact must refer to an explicitly bound identity in a linked episode.');
    const existing = series.facts.find(item => item.id === command.factId);
    if (existing && (existing.context.episodeId !== context.episodeId || existing.context.identityId !== context.identityId)) {
      return reject('A fact ID cannot overwrite evidence for a different episode or object.');
    }
    if (command.action === 'record') {
      withFact(series, { id: command.factId, context, state: {
        kind: command.kind, declaredBy: command.declaredBy, value: command.value,
      } });
    } else {
      const verified = await verify(episode);
      if (verified.status !== 'verified') return reject('The source project could not be verified.');
      const shot = verified.project.shots.find(item => item.id === command.evidence.shotId);
      if (!shot || command.evidence.timeMs >= shot.durationMs) return reject('Evidence must fall within the saved shot.');
      const evidence = { ...command.evidence,
        timeMs: Math.min(lastValidFrameTime(shot.durationMs - 1), snapToFrame(command.evidence.timeMs)),
      };
      const projection = sample(verified.project, binding, evidence);
      if (!projection) return reject('No formal pose was found for the bound object at that time.');
      withFact(series, { id: command.factId, context, state: { kind: 'engineering-fact', evidence, projection } });
    }
    await save(store);
    return ok({ factId: command.factId });
  }

  async function query(series: Series, command: Extract<DesktopSeriesCommand, {action: 'query'}>) {
    const current = series.episodes.find(item => item.episodeId === command.episodeId);
    if (command.episodeId && !current) return reject('The requested episode is not linked.');
    const identities = new Set(command.identityIds ?? (current ?
      series.bindings.filter(item => item.episodeId === current.episodeId).map(item => item.identityId) : []));
    const byEpisode = new Map(series.episodes.map(item => [item.episodeId, item]));
    const relevant = series.facts.filter(({ context }) =>
      ((!current && !command.identityIds) || identities.has(context.identityId)) &&
      (!command.topic || context.topic === command.topic) &&
      (command.storyTime === undefined || (context.story.start <= command.storyTime && command.storyTime < context.story.end))
    ).sort((a, b) => b.context.story.start - a.context.story.start || a.id.localeCompare(b.id));
    const offset = command.offset ?? 0;
    const page = relevant.slice(offset, offset + (command.limit ?? 12));
    const examined = new Map<string, ReturnType<typeof verify>>();
    const groups = new Map<string, Fact[]>();
    for (const fact of relevant) {
      const key = JSON.stringify([fact.context.identityId, fact.context.topic, fact.state.kind]);
      const group = groups.get(key) ?? [];
      group.push(fact);
      groups.set(key, group);
    }
    const facts = [];
    for (const fact of page) {
      const { context, state } = fact;
      const episode = byEpisode.get(context.episodeId)!;
      let evidenceStatus: 'declared' | 'inferred' | 'verified' | 'stale' | 'unavailable' | 'mismatched' =
        state.kind === 'story-declaration' ? 'declared' : state.kind === 'creative-inference' ? 'inferred' : 'unavailable';
      if (state.kind === 'engineering-fact') {
        let check = examined.get(episode.episodeId);
        if (!check) examined.set(episode.episodeId, check = verify(episode));
        const verified = await check;
        evidenceStatus = verified.status;
        if (verified.status === 'verified') {
          const binding = series.bindings.find(item => item.episodeId === context.episodeId && item.identityId === context.identityId);
          const latest = binding && sample(verified.project, binding, state.evidence);
          if (JSON.stringify(latest) !== JSON.stringify(state.projection)) evidenceStatus = 'stale';
        }
      }
      const value = (f: Fact) => f.state.kind === 'engineering-fact' ? f.state.projection : f.state.value;
      const conflicts = state.kind === 'creative-inference' ? [] :
        (groups.get(JSON.stringify([context.identityId, context.topic, state.kind])) ?? [])
          .filter(other => other.id !== fact.id && other.context.story.start < context.story.end &&
            context.story.start < other.context.story.end && JSON.stringify(value(other)) !== JSON.stringify(value(fact)))
          .slice(0, 12).map(other => other.id);
      facts.push({ ...fact, evidenceStatus, conflicts, projectId: episode.projectId });
    }
    const resources = [];
    let resourceNextOffset: number | null = null;
    if (command.resourceStatus) {
      const relevantResources = series.resources.filter(item => item.status === command.resourceStatus);
      const pageResources = relevantResources.slice(offset, offset + (command.limit ?? 12));
      if (offset + pageResources.length < relevantResources.length) resourceNextOffset = offset + pageResources.length;
      for (const resource of pageResources) {
        const episode = byEpisode.get(resource.episodeId)!;
        let check = examined.get(episode.episodeId);
        if (!check) examined.set(episode.episodeId, check = verify(episode));
        const verified = await check;
        const formal = verified.status === 'verified' && findResource(verified.project, resource);
        const evidenceStatus = verified.status === 'verified' && !formal ? 'stale' : verified.status;
        resources.push({ ...resource, statusSource: 'explicit-record', projectId: episode.projectId, evidenceStatus, name: formal ? formal.name : null });
      }
    }
    const previous = current ? series.episodes.filter(item => item.episodeId !== current.episodeId && item.story.end <= current.story.start)
      .sort((a, b) => b.story.end - a.story.end)[0] : undefined;
    const describe = (item: Episode) => ({
      episodeId: item.episodeId, projectId: item.projectId, label: item.label,
      productionOrder: item.productionOrder, story: item.story,
    });
    return ok({
      seriesId: series.id, episode: current && describe(current), previousEpisode: previous && describe(previous),
      ...(current ? {} : { episodes: series.episodes.slice(offset, offset + (command.limit ?? 12)).map(describe) }),
      facts, resources, resourceNextOffset, nextOffset: offset + page.length < relevant.length ? offset + page.length : null,
    });
  }

  async function save(store: Store): Promise<void> {
    await writeDurableJsonFile(store, {
      targetPath: filename, temporaryPath: path.join(options.userData, `.continuity-${randomUUID()}.tmp`),
      maxBytes: MAX_STORE_BYTES, label: 'Series continuity',
    });
  }
}
