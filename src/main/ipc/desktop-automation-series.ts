import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain/models';
import { evaluateShotAtTime, type EvaluatedShot } from '../../domain/evaluate-shot-at-time';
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
import { createSavedProjectAssetGraph } from '../services/saved-project-asset-graph';
import type { createDesktopFrameObservationJobs } from './desktop-automation-frame-observation';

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
function sample(project: Project, binding: Binding, evidence: z.infer<typeof SeriesEvidenceSchema>, frame?: EvaluatedShot) {
  const shot = project.shots.find(item => item.id === evidence.shotId);
  const layer = shot?.layers.find(item => item.id === evidence.layerId);
  if (!shot || !layer || !matchesLayer(project, binding, shot, layer) || evidence.timeMs >= shot.durationMs) return null;
  const evaluated = (frame ?? evaluateShotAtTime(shot, evidence.timeMs, project)).layers.find(item => item.id === layer.id);
  if (!evaluated || evaluated.parentSpaceUnavailable || evaluated.parentAttachmentFallback) return null;
  const world = evaluatedLayerWorldMatrix(evaluated);
  return {
    assetId: evaluated.assetId, expressionId: evaluated.currentExpressionId ?? null,
    x: world.tx, y: world.ty, scaleX: evaluated.scaleX, scaleY: evaluated.scaleY,
    visible: evaluated.visible, parentLayerId: resolveLayerParentBindingAtTime(layer, evidence.timeMs)?.parentLayerId ?? null,
  };
}
type EngineeringFact = Fact & { state: Extract<Fact['state'], { kind: 'engineering-fact' }> };
type Projection = z.infer<typeof ProjectionSchema>;
type EvidenceStatus = 'declared' | 'inferred' | 'verified' | 'stale' | 'unavailable' | 'mismatched';
type EngineeringEvidence = { status: Exclude<EvidenceStatus, 'declared' | 'inferred'>; project?: Project };
type Comparison = { changes: string[]; gaps: string[] };

function isEngineering(fact: Fact): fact is EngineeringFact {
  return fact.state.kind === 'engineering-fact';
}

/** Use one topic key for lookup, peer grouping and projection selection, without changing authored labels. */
function canonicalTopic(topic: string): string {
  const normalized = topic.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
  switch (normalized) {
    case '站位': return 'position';
    case '姿态': return 'pose';
    case '可见性': return 'visibility';
    case '比例': return 'scale';
    case 'attachment': case '父子关系': return 'parent';
    case '外观': return 'appearance';
    default: return normalized;
  }
}

function peerKey(fact: Fact): string {
  return JSON.stringify([fact.context.identityId, canonicalTopic(fact.context.topic), fact.state.kind]);
}

function compareProjections(series: Series,
  left: { context: Fact['context']; project: Project; projection: Projection; evidence: z.infer<typeof SeriesEvidenceSchema> },
  right: typeof left,
): Comparison {
  const changes: string[] = [];
  const gaps: string[] = [];
  const a = left.projection, b = right.projection;
  const close = (l: number, r: number) => Math.abs(l - r) <= 1e-6;
  const positions = () => {
    if (left.project.width !== right.project.width || left.project.height !== right.project.height) {
      gaps.push('different-canvas');
    } else {
      if (!close(a.x, b.x)) changes.push('x');
      if (!close(a.y, b.y)) changes.push('y');
    }
  };
  const scales = () => {
    if (!close(a.scaleX, b.scaleX)) changes.push('scaleX');
    if (!close(a.scaleY, b.scaleY)) changes.push('scaleY');
  };
  const visibility = () => { if (a.visible !== b.visible) changes.push('visible'); };
  const parents = () => {
    if (!a.parentLayerId || !b.parentLayerId || left.project.id === right.project.id) {
      if (a.parentLayerId !== b.parentLayerId) changes.push('parent');
      return;
    }
    const mapParent = (side: typeof left) => {
      const shot = side.project.shots.find(item => item.id === side.evidence.shotId);
      const layer = shot?.layers.find(item => item.id === side.projection.parentLayerId);
      if (!shot || !layer) return undefined;
      const matches = series.bindings.filter(item => item.episodeId === side.context.episodeId &&
        matchesLayer(side.project, item, shot, layer));
      return matches.length === 1 ? matches[0]!.identityId : undefined;
    };
    const leftParent = mapParent(left), rightParent = mapParent(right);
    if (!leftParent || !rightParent) gaps.push('unbound-parent-identity');
    else if (leftParent !== rightParent) changes.push('parent');
  };
  const appearance = () => {
    if (left.project.id === right.project.id) {
      if (a.assetId !== b.assetId) changes.push('asset');
      if (a.expressionId !== b.expressionId) changes.push('expression');
      return;
    }
    const hash = (project: Project, assetId: string) =>
      project.assets.find(item => item.id === assetId)?.sha256;
    const l = hash(left.project, a.assetId), r = hash(right.project, b.assetId);
    // Identical bound actor and known bitmap digest prove this observation's visible source only.
    // Different/missing digests or local expression IDs do not determine fictional costume or mood.
    if (!l || l !== r) gaps.push('cross-project-appearance-unverified');
  };
  switch (canonicalTopic(left.context.topic)) {
    case 'position': positions(); break;
    case 'pose': positions(); scales(); visibility(); break;
    case 'visibility': visibility(); break;
    case 'scale': scales(); break;
    case 'parent': parents(); break;
    case 'appearance': appearance(); break;
    default: gaps.push('unsupported-engineering-topic');
  }
  return { changes, gaps };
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
  frameObservation?: Pick<ReturnType<typeof createDesktopFrameObservationJobs>, 'requestSaved'>;
  exportUsesJobId?: (jobId: string) => boolean;
}): (command: DesktopSeriesCommand) => Promise<DesktopAutomationResult> {
  const projectService = options.projectService ?? new ProjectService();
  const assetGraph = createSavedProjectAssetGraph(options.userData);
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

  const projectFileVersion = async (root: string) => {
    const stat = await lstat(path.join(root, 'project.json'), { bigint: true });
    return stat.isFile() ? createHash('sha256')
      .update([stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':')).digest('hex') : undefined;
  };

  return async (raw) => {
    const parsed = DesktopSeriesCommandSchema.safeParse(raw);
    if (!parsed.success) return reject('Invalid series continuity command.');
    const command = parsed.data;
    if (command.action === 'query' || command.action === 'locate-evidence' || command.action === 'locate-resource' ||
      command.action === 'observe-evidence' || command.action === 'observe-history' || command.action === 'asset-references') {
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
    if (command.action === 'asset-references') {
      const episode = series.episodes.find(item => item.episodeId === command.episodeId);
      if (!episode) return reject('Link the exact saved episode before reading its asset references.');
      const verified = await verify(episode);
      if (verified.status !== 'verified') return { ok: false, code: 'NOT_FOUND',
        message: 'The saved source project is unavailable or has a different identity.' };
      const { edges, indexMode } = await assetGraph.read(verified.root, verified.project);
      const present = new Set(verified.project.assets.map(asset => asset.id));
      const { offset = 0, limit = 5 } = command;
      return ok({ scope: 'saved-project', episodeId: episode.episodeId, projectId: episode.projectId, indexMode,
        items: command.assetIds.map(assetId => {
          if (!present.has(assetId)) return { ok: false, code: 'NOT_FOUND', assetId };
          const uses = edges.get(assetId) ?? [];
          return { ok: true, assetId, referenceCount: uses.length, offset,
            nextOffset: offset + limit < uses.length ? offset + limit : null,
            references: uses.slice(offset, offset + limit),
          };
        }),
      });
    }
    if (command.action === 'observe-history') {
      const episode = series.episodes.find(item => item.episodeId === command.episodeId);
      if (!episode) return reject('The historical episode is not linked.');
      return observeSaved(episode, command);
    }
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
    if (command.action === 'locate-evidence' || command.action === 'observe-evidence') {
      const fact = series.facts.find(item => item.id === command.factId);
      if (!fact || !isEngineering(fact)) return reject('No formal saved observation belongs to this fact.');
      const episode = series.episodes.find(item => item.episodeId === fact.context.episodeId)!;
      const verified = await verify(episode);
      if (verified.status !== 'verified') return command.action === 'observe-evidence'
        ? { ok: false, code: 'NOT_FOUND', message: 'The saved source project is unavailable or has a different identity.' }
        : ok({ evidenceStatus: verified.status });
      const binding = series.bindings.find(item => item.episodeId === episode.episodeId && item.identityId === fact.context.identityId);
      const projection = binding && sample(verified.project, binding, fact.state.evidence);
      if (JSON.stringify(projection) !== JSON.stringify(fact.state.projection)) return command.action === 'observe-evidence'
        ? { ok: false, code: 'REVISION_CONFLICT', message: 'Saved frame evidence is stale; recapture it explicitly before observing.' }
        : ok({ evidenceStatus: 'stale' });
      const { shotId, timeMs } = fact.state.evidence;
      if (command.action === 'observe-evidence') {
        return observeSaved(episode, { jobId: command.jobId, shotId, timeMs }, project =>
          Boolean(binding && JSON.stringify(sample(project, binding, fact.state.evidence)) === JSON.stringify(fact.state.projection)));
      }
      return ok({ evidenceStatus: 'verified', projectId: episode.projectId, projectRoot: verified.root, shotId, timeMs,
        observe: { name: 'observe.frames', shotId, samples: { kind: 'times', timesMs: [timeMs] } },
        requiresMatchingOpenProject: true });
    }
    if (command.action === 'locate-resource') {
      const resource = series.resources.find(item => item.id === command.resourceRecordId);
      if (!resource) return reject('The selected resource provenance record was not found.');
      const episode = series.episodes.find(item => item.episodeId === resource.episodeId)!;
      const verified = await verify(episode);
      if (verified.status !== 'verified') return ok({ evidenceStatus: verified.status });
      if (!findResource(verified.project, resource)) return ok({ evidenceStatus: 'stale' });
      return ok({ evidenceStatus: 'verified', projectId: episode.projectId,
        source: { name: 'resource.source', sourceRoot: verified.root },
        resources: [{ kind: resource.kind === 'recipe' ? 'action-recipe' : resource.kind, id: resource.resourceId }],
        next: ['resource.source', 'resource.preview', 'resource.apply'],
      });
    }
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

  async function observeSaved(episode: Episode, request: { jobId: string; shotId: string; timeMs: number },
    matchEvidence?: (project: Project) => boolean): Promise<DesktopAutomationResult> {
    if (!options.frameObservation) {
      return { ok: false, code: 'UNAVAILABLE', message: 'The formal frame renderer is unavailable.' };
    }
    const root = await realpath(episode.projectRoot).catch(() => undefined);
    if (!root) return { ok: false, code: 'NOT_FOUND', message: 'The saved source project is unavailable.' };
    const version = await projectFileVersion(root).catch(() => undefined);
    const pinned = await verify(episode);
    if (pinned.status !== 'verified') {
      return { ok: false, code: 'NOT_FOUND', message: 'The saved source project is unavailable or has a different identity.' };
    }
    if (pinned.root !== root || !version || version !== await projectFileVersion(root).catch(() => undefined)) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'The saved project changed while loading the historical frame.' };
    }
    const shot = pinned.project.shots.find(item => item.id === request.shotId);
    if (!shot || request.timeMs >= shot.durationMs) return reject('Choose a shot and time inside the saved episode.');
    if (matchEvidence && !matchEvidence(pinned.project)) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'Saved frame evidence is stale; recapture it explicitly before observing.' };
    }
    if (options.exportUsesJobId?.(request.jobId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'This jobId belongs to another command.' };
    }
    return options.frameObservation.requestSaved({ project: pinned.project, root, sourceVersion: version,
      jobId: request.jobId, shotId: request.shotId, timeMs: request.timeMs });
  }

  async function query(series: Series, command: Extract<DesktopSeriesCommand, {action: 'query'}>) {
    const current = series.episodes.find(item => item.episodeId === command.episodeId);
    if ((command.episodeId || command.openingShotId) && !current) return reject('The requested episode is not linked.');
    const previous = current ? series.episodes.filter(item => item.episodeId !== current.episodeId && item.story.end <= current.story.start)
      .sort((a, b) => b.story.end - a.story.end)[0] : undefined;
    const identities = new Set(command.identityIds ?? (current ?
      series.bindings.filter(item => item.episodeId === current.episodeId).map(item => item.identityId) : []));
    const byEpisode = new Map(series.episodes.map(item => [item.episodeId, item]));
    const topic = command.topic && canonicalTopic(command.topic);
    const relevant = series.facts.filter(({ context }) =>
      ((!current && !command.identityIds) || identities.has(context.identityId)) &&
      (!topic || canonicalTopic(context.topic) === topic) &&
      (!command.openingShotId || !current || command.storyTime !== undefined || context.story.start <= current.story.start) &&
      (command.storyTime === undefined || (context.story.start <= command.storyTime && command.storyTime < context.story.end))
    ).sort((a, b) => b.context.story.start - a.context.story.start || a.id.localeCompare(b.id));
    const offset = command.offset ?? 0;
    const page = relevant.slice(offset, offset + (command.limit ?? 12));
    const examined = new Map<string, ReturnType<typeof verify>>();
    const groups = new Map<string, Fact[]>();
    for (const fact of relevant) {
      const key = peerKey(fact);
      const group = groups.get(key) ?? [];
      group.push(fact);
      groups.set(key, group);
    }
    const verifiedFacts = new Map<string, Promise<EngineeringEvidence>>();
    const verifyFact = (fact: EngineeringFact) => {
      const prior = verifiedFacts.get(fact.id);
      if (prior) return prior;
      const work = (async (): Promise<EngineeringEvidence> => {
        const { context, state } = fact;
        const episode = byEpisode.get(context.episodeId)!;
        let check = examined.get(episode.episodeId);
        // Bound peer verification for this request; do not scan unopened historical projects.
        if (!check && examined.size >= 24) return { status: 'unavailable' };
        if (!check) examined.set(episode.episodeId, check = verify(episode));
        const verified = await check;
        if (verified.status !== 'verified') return { status: verified.status };
        const binding = series.bindings.find(item => item.episodeId === context.episodeId && item.identityId === context.identityId);
        const latest = binding && sample(verified.project, binding, state.evidence);
        return JSON.stringify(latest) === JSON.stringify(state.projection)
          ? { status: 'verified', project: verified.project } : { status: 'stale' };
      })();
      verifiedFacts.set(fact.id, work);
      return work;
    };
    // Directly requested evidence takes precedence over off-page peer verification.
    await Promise.all(page.filter(isEngineering).map(verifyFact));
    const facts = [];
    for (const fact of page) {
      const { context, state } = fact;
      const episode = byEpisode.get(context.episodeId)!;
      const left = isEngineering(fact) ? await verifyFact(fact) : undefined;
      const evidenceStatus: EvidenceStatus = left?.status ??
        (state.kind === 'story-declaration' ? 'declared' : 'inferred');
      const conflicts: string[] = [];
      const comparisonIssues: { factId: string; reasons: string[] }[] = [];
      const peers = (groups.get(peerKey(fact)) ?? [])
        .filter(other => other.id !== fact.id && other.context.story.start < context.story.end &&
          context.story.start < other.context.story.end);
      for (const other of peers.slice(0, 24)) {
        if (isEngineering(fact) && isEngineering(other)) {
          const right = await verifyFact(other);
          if (!left?.project || !right.project) {
            comparisonIssues.push({ factId: other.id, reasons: ['unverified-source'] });
            continue;
          }
          const compared = compareProjections(series, { context, project: left.project, ...fact.state },
            { context: other.context, project: right.project, ...other.state });
          if (compared.changes.length) conflicts.push(other.id);
          if (compared.gaps.length) comparisonIssues.push({ factId: other.id, reasons: compared.gaps });
        } else if (state.kind === 'story-declaration' && other.state.kind === 'story-declaration' &&
          state.value !== other.state.value) {
          conflicts.push(other.id);
        }
      }
      facts.push({ ...fact, evidenceStatus, conflicts: conflicts.slice(0, 12), comparisonIssues,
        peerComparisonTruncated: peers.length > 24, projectId: episode.projectId });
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
    const opening = current && command.openingShotId ?
      await openingContext(current, previous, command.openingShotId, identities, series) : undefined;
    const describe = (item: Episode) => ({
      episodeId: item.episodeId, projectId: item.projectId, label: item.label,
      productionOrder: item.productionOrder, story: item.story,
    });
    return ok({
      seriesId: series.id, episode: current && describe(current), previousEpisode: previous && describe(previous),
      ...(current ? {} : { episodes: series.episodes.slice(offset, offset + (command.limit ?? 12)).map(describe) }),
      facts, resources, opening, resourceNextOffset, nextOffset: offset + page.length < relevant.length ? offset + page.length : null,
    });
  }

  async function openingContext(current: Episode, previous: Episode | undefined, shotId: string, identities: Set<string>, series: Series) {
    const target = await verify(current);
    if (target.status !== 'verified') return { status: target.status };
    const index = target.project.shots.findIndex(item => item.id === shotId);
    if (index < 0) return { status: 'shot-unavailable' };
    const shot = target.project.shots[index]!;
    const previousEpisode = index > 0 ? current : previous;
    if (!previousEpisode) return { status: 'no-previous-shot', shotId };
    const prior = previousEpisode === current ? target : await verify(previousEpisode);
    if (prior.status !== 'verified') return { status: prior.status, episodeId: previousEpisode.episodeId };
    const previousShot = previousEpisode === current ? prior.project.shots[index - 1] : prior.project.shots.at(-1);
    if (!previousShot) return { status: 'no-previous-shot', shotId };
    const previousTimeMs = lastValidFrameTime(previousShot.durationMs - 1);
    const priorFrame = evaluateShotAtTime(previousShot, previousTimeMs, prior.project);
    const currentFrame = evaluateShotAtTime(shot, 0, target.project);
    const observations = [];
    for (const identityId of [...identities].slice(0, 24)) {
      const extract = (episode: Episode, project: Project, input: typeof shot, timeMs: number, frame: EvaluatedShot) => {
        const binding = series.bindings.find(item => item.episodeId === episode.episodeId && item.identityId === identityId);
        const layers = binding ? input.layers.filter(layer => matchesLayer(project, binding, input, layer)) : [];
        if (!binding || layers.length !== 1) return null;
        const evidence = { shotId: input.id, layerId: layers[0]!.id, timeMs };
        const projection = sample(project, binding, evidence, frame);
        return projection ? { project, evidence, projection, context: {
          episodeId: episode.episodeId, identityId, topic: 'pose', story: episode.story,
        } } : null;
      };
      const before = extract(previousEpisode, prior.project, previousShot, previousTimeMs, priorFrame);
      const after = extract(current, target.project, shot, 0, currentFrame);
      if (!before || !after) {
        observations.push({ identityId, status: 'missing-or-ambiguous-appearance-in-shot' });
        continue;
      }
      const comparison = compareProjections(series, before, after);
      observations.push({
        identityId, status: 'compared',
        previous: { projectId: before.project.id, evidence: before.evidence, projection: before.projection },
        current: { projectId: after.project.id, evidence: after.evidence, projection: after.projection },
        ...comparison,
        // A cut can intentionally stage a new pose. Return a suggestion, never apply it.
        suggestion: comparison.changes.length ? 'Review the cut; keep the current staging if intentional or match the prior framing/pose.' : undefined,
      });
    }
    return { status: 'compared', shotId, previousEpisodeId: previousEpisode.episodeId,
      previousShotId: previousShot.id, previousTimeMs, observations };
  }

  async function save(store: Store): Promise<void> {
    await writeDurableJsonFile(store, {
      targetPath: filename, temporaryPath: path.join(options.userData, `.continuity-${randomUUID()}.tmp`),
      maxBytes: MAX_STORE_BYTES, label: 'Series continuity',
    });
  }
}
