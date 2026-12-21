import type { ApprovedHistoryRange, PerformancePresentation } from './desktop-automation-series';
import { defaultLibraryVersion } from '../../shared/resource-library-api';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { matchesSelectedSource, selectedSourceVersion } from '../services/selected-source-version';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { resolveCharacterPartVisualSource, type Project, type Shot } from '../../domain/models';
import { resolveLayerVisualParts } from '../../domain/selectors/visualParts';
import { effectDriverTime } from '../../domain/models/effectCue';
import { lastValidFrameTime } from '../../domain/timeline/frame-grid';
import type { ActionReferenceRegion } from '../../domain/models/actionReference';
import type { MuseHistorySelection, MuseSearchBasis, MuseSearchRequest, MuseSearchResult, MuseSearchRow } from '../../shared/muse-search-api';
import type { ResourceLibraryAccess } from './resource-library-access';
import { searchDesktopLibrary } from './desktop-automation-library';

export type MuseUse = Extract<MuseSearchRow['locator'], { scope: 'project' }>['uses'][number];
type Use = MuseUse;
type Hit = Pick<MuseSearchRow, 'key' | 'name' | 'kind' | 'labels' | 'locator'> & {
  media?: { project: Project; root: string; assetId: string };
  marks?: number[];
  presentation?: PerformancePresentation;
};
type Current = { projectRoot: string; project: Project; revision: number; openInstanceId?: number | null };
type HistoryReceipt = Pick<ApprovedHistoryRange, 'occurrence' | 'labels'> & {
  range: MuseHistorySelection; episodeId: string; saved: PerformancePresentation['saved'];
};
export type MuseSearchReaders = {
  historyChoices?(project: Project, root: string): Promise<(MuseSearchResult['historyChoices'][number] & { presentation: PerformancePresentation })[]>;
  currentPresentations?(records: readonly PerformancePresentation[]): Promise<Set<PerformancePresentation>>;
  history?(range: MuseHistorySelection, project: Project, root: string): Promise<ApprovedHistoryRange | null>;
  appearance?(project: Project, root: string, assetId: string, region?: ActionReferenceRegion): Promise<{ verified: true; feature?: readonly number[] } | undefined>;
};
const fold = (text: string) => text.normalize('NFKC').trim().toLocaleLowerCase();
const limit = 48;
const MAX_HITS = 480;
const MAX_VISUAL_CHECKS = 20;
const MAX_LIBRARY_VERSIONS = 16;
const MAX_LIBRARY_CHILDREN = 24;
const MAX_SHOT_SAMPLES = 720;
const partUseKey = (actorId: string, partId: string, source: { kind: string; id: string }) =>
  JSON.stringify([actorId, partId, source.kind, source.id]);
const isTimedVisual = (view: ReturnType<typeof evaluateShotAtTime>['layers'][number]) =>
  view.visible && !!view.opacity && !view.parentSpaceUnavailable && view.coverageMask?.role !== 'mask-layer';
type LibraryRow = MuseSearchRow & { locator: Extract<MuseSearchRow['locator'], { scope: 'library' }> };
function libraryPreviewRow(row: MuseSearchRow): row is LibraryRow {
  return row.locator.scope === 'library' && !!row.locator.subObjectId &&
    (row.kind === 'character-action' || row.kind === 'part' || row.kind === 'interaction');
}

// An end driver can sit on the exclusive Shot boundary. Keep its identity
// while showing the last authorable frame inside the Shot.
function interactionFrame(time: number, durationMs: number, fps: number) {
  return time === durationMs ? lastValidFrameTime(durationMs - 1, fps) : time;
}

export function verifyMuseLibraryUse(project: Project, row: LibraryRow, use: Use): number | undefined {
  const shot = project.shots.find(shot => shot.id === use.shotId);
  const time = use.frameMs ?? use.startMs;
  if (!shot || time >= shot.durationMs) return;
  const layer = shot.layers.find(layer => layer.id === use.layerId);
  if (row.kind === 'character-action') {
    const event = shot.timelineEvents.find(event => event.id === use.eventId && event.type === 'character-action');
    if (event && event.id === row.locator.subObjectId && layer?.source.kind === 'character' &&
        event.layerId === layer.id && event.startMs === use.startMs && event.endMs === use.endMs &&
        event.startMs < event.endMs && event.endMs <= shot.durationMs) return event.startMs;
  } else if (row.kind === 'interaction') {
    const cue = shot.effectCues?.find(cue => cue.id === row.locator.subObjectId);
    if (cue && cue.anchorLayerId === use.layerId && cue.lastDriverMs === use.startMs &&
        effectDriverTime(shot, cue.driver) === use.startMs && interactionFrame(use.startMs, shot.durationMs, project.fps) === time) return time;
  } else if (row.kind === 'part' && layer?.source.kind === 'character') {
    const actorId = layer.source.characterId;
    const view = evaluateShotAtTime(shot, time, project).layers.find(view => view.id === layer.id);
    if (!view || !isTimedVisual(view)) return;
    const { parts } = resolveLayerVisualParts(project, shot, view, time, undefined, { omitTemporalEffects: true });
    if (parts.some(part => part.visible !== false && part.opacity !== 0 && 'characterPartId' in part.source &&
        row.locator.subObjectId === partUseKey(actorId, part.source.characterPartId, part.source.kind === 'adaptive-part'
          ? { kind: 'image', id: part.source.assetId } : { kind: 'fla-graphic', id: part.source.animationId }))) return time;
  }
}
const matchesText = (labels: readonly string[], filters: MuseSearchRequest['filters']) => {
  const values = labels.map(fold);
  return filters.include.every(word => values.some(value => value.includes(fold(word)))) &&
    !filters.exclude.some(word => values.some(value => value.includes(fold(word))));
};

function rhythmMarks(shot: Shot | undefined, range: { layerId: string; startMs: number; endMs: number }): number[] | undefined {
  if (!shot || range.endMs > shot.durationMs || !shot.layers.some(layer => layer.id === range.layerId)) return;
  const contacts = shot.timelineMarkers?.filter(marker => marker.footContact?.layerId === range.layerId &&
    marker.footContact.phase === 'landing' && marker.footContact.origin !== 'inferred' &&
    marker.timeMs >= range.startMs && marker.timeMs < range.endMs) ?? [];
  const times = [...new Set(contacts.map(marker => marker.timeMs))].sort((a, b) => a - b);
  return times.length < 2 ? undefined : times.slice(1, 33).map((time, index) => time - times[index]!);
}
function rhythmGapDistance(a: readonly number[], b: readonly number[]) {
  const n = Math.min(a.length, b.length);
  if (!n) return undefined;
  const gap = a.slice(0, n).reduce((sum, left, i) => sum + Math.abs(left - b[i]!) / Math.max(left, b[i]!), 0) / n;
  return 1 - Math.min(1, gap + Math.abs(a.length - b.length) / Math.max(a.length, b.length) / 2);
}

function collectCurrent(project: Project, root: string, filters: MuseSearchRequest['filters'], libraryLabels?: readonly string[]) {
  const matchesLabels = (labels: readonly string[]) => matchesText(libraryLabels ? [...libraryLabels, ...labels] : labels, filters);
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  const characters = new Map(project.characters.map(actor => [actor.id, actor]));
  let truncated = false, sampledFrames = 0;
  const hits: Hit[] = [];
  const visuals = new Map<string, Use[]>();
  const actors = new Map<string, Use[]>();
  const observedParts = new Map<string, Map<string, { source: { kind: 'image' | 'fla-graphic'; id: string }; uses: Use[] }>>();
  const usedActions = new Set<string>();
  const actions = new Map(project.characters.map(actor => [actor.id, new Map(actor.actions?.map(action => [action.id, action]))]));
  const memo = <T>(map: Map<string, T[]>, key: string, row: T) => {
    const rows = map.get(key) ?? [];
    if (rows.length < 10) rows.push(row); else truncated = true;
    map.set(key, rows);
  };
  const add = (kind: Hit['kind'], id: string, name: string, labels: string[], uses: Use[], assetId?: string, marks?: number[]) => {
    if (libraryLabels && kind !== 'part' && kind !== 'character-action' && kind !== 'interaction') return;
    if (!matchesLabels([name, ...labels])) return;
    if (hits.length >= MAX_HITS) { truncated = true; return; }
    hits.push({ key: JSON.stringify(['project', project.id, kind, id]), kind, name, labels: labels.filter(Boolean),
      locator: { scope: 'project', projectId: project.id, objectId: id, uses },
      ...(assetId ? { media: { project, root, assetId } } : {}), marks });
  };
  const relevant = (shot: Shot) => {
    if (!filters.include.length) return false;
    const labels = [shot.name, ...(shot.effectCues ?? []).map(cue => cue.name)];
    for (const layer of shot.layers) {
      labels.push(layer.name);
      const source = layer.source;
      if (source.kind === 'asset') {
        const asset = assets.get(source.assetId);
        if (asset) labels.push(asset.name, ...('keywords' in asset ? asset.keywords ?? [] : []));
      } else if (source.kind === 'character') {
        const actor = characters.get(source.characterId);
        if (actor) labels.push(actor.name, ...(actor.actions ?? []).map(action => action.name));
        if (actor?.mode === 'adaptive-parts') labels.push(...actor.parts.flatMap(part => part.displayName ? [part.displayName] : []));
      }
    }
    return matchesLabels(labels);
  };
  // Visit native IDs and labels through all shots; the budget is for visual
  // evaluation, never a cutoff before the text/refinement filter.
  const ranked = project.shots.map(shot => ({ shot, focused: relevant(shot) }))
    .sort((a, b) => Number(b.focused) - Number(a.focused));
  for (const { shot, focused } of ranked) {
    // A point receipt is a sampled actual instance, not a claim it was visible
    // for the entire Shot. Named actions below have their own formal ranges.
    const candidates = [...new Set([0, ...shot.timelineEvents.filter(row => row.type === 'character-action' ||
      row.type === 'character-skin' || row.type === 'character-part-attachment' || row.type === 'expression')
      .map(row => row.startMs)])].sort((a, b) => a - b);
    const available = Math.min(MAX_SHOT_SAMPLES - sampledFrames, focused ? MAX_SHOT_SAMPLES : 12);
    // Keep the last sampled use as well as the early ones under the existing budget.
    const times = candidates.length > available && available > 1
      ? [...candidates.slice(0, available - 1), candidates.at(-1)!] : candidates.slice(0, available);
    sampledFrames += times.length;
    if (times.length < candidates.length) truncated = true;
    const layers = new Map(shot.layers.map(row => [row.id, row]));
    const imageAtLayerFrame = new Map<string, string>();
    for (const timeMs of times) {
      const frame = evaluateShotAtTime(shot, timeMs, project);
      for (const view of frame.layers) {
        const layer = layers.get(view.id);
        if (!layer || !isTimedVisual(view)) continue;
        const usage = { startMs: timeMs, endMs: timeMs, frameMs: timeMs, shotId: shot.id, shotName: shot.name, layerId: layer.id, layerKind: layer.source.kind };
        if (layer.source.kind === 'character') memo(actors, layer.source.characterId, usage);
        const visual = resolveLayerVisualParts(project, shot, view, timeMs, undefined, { omitTemporalEffects: true });
        const representative = visual.parts.filter(part => !!part.assetId && part.visible !== false && part.opacity !== 0)
          .sort((a, b) => b.localRect.width * b.localRect.height - a.localRect.width * a.localRect.height)[0];
        if (representative?.assetId) imageAtLayerFrame.set(JSON.stringify([layer.id, timeMs]), representative.assetId);
        for (const part of visual.parts) {
          if (part.visible === false || part.opacity === 0) continue;
          if (part.assetId) memo(visuals, part.assetId, usage);
          if (layer.source.kind !== 'character' || !('characterPartId' in part.source)) continue;
          const partKey = JSON.stringify([layer.source.characterId, part.source.characterPartId]);
          const source = part.source.kind === 'adaptive-part' ? { kind: 'image' as const, id: part.source.assetId }
            : { kind: 'fla-graphic' as const, id: part.source.animationId };
          const sourceKey = JSON.stringify(source);
          const bySource = observedParts.get(partKey) ?? new Map<string, {
            source: { kind: 'image' | 'fla-graphic'; id: string }; uses: Use[];
          }>();
          const row = bySource.get(sourceKey) ?? { source, uses: [] };
          if (row.uses.length < 10) row.uses.push(usage);
          else { row.uses[9] = usage; truncated = true; }
          bySource.set(sourceKey, row);
          observedParts.set(partKey, bySource);
        }
      }
    }
    // Formal Action events have exact ranges. Filter them before consuming
    // result capacity; frame sampling only contributes optional appearance.
    for (const event of shot.timelineEvents) {
      const layer = layers.get(event.layerId);
      if (event.type !== 'character-action' || layer?.source.kind !== 'character') continue;
      const actor = characters.get(layer.source.characterId);
      const action = actions.get(layer.source.characterId)?.get(event.actionId);
      if (!actor || !action) continue;
      usedActions.add(JSON.stringify([actor.id, action.id]));
      const labels = [actor.name, shot.name];
      if (!matchesLabels([action.name, ...labels])) continue;
      const use = { shotId: shot.id, shotName: shot.name, layerId: layer.id, layerKind: layer.source.kind,
        eventId: event.id, startMs: event.startMs, endMs: event.endMs };
      add('character-action', event.id, action.name, labels, [use],
        imageAtLayerFrame.get(JSON.stringify([layer.id, event.startMs])), rhythmMarks(shot, use));
    }
    for (const cue of shot.effectCues ?? []) {
      const time = cue.lastDriverMs;
      const subject = cue.anchorLayerId && layers.get(cue.anchorLayerId);
      add('interaction', cue.id, cue.name, [shot.name, subject ? subject.name : '场景联动'],
        [{ shotId: shot.id, shotName: shot.name, layerId: subject ? subject.id : undefined, layerKind: subject ? subject.source.kind : undefined,
          startMs: time, endMs: time, frameMs: interactionFrame(time, shot.durationMs, project.fps) }]);
    }
    add('whole-shot', shot.id, shot.name, shot.layers.map(row => row.name),
      [{ shotId: shot.id, shotName: shot.name, startMs: 0, endMs: shot.durationMs }]);
  }
  for (const actor of project.characters) {
    const use = actors.get(actor.id) ?? [];
    if (actor.mode === 'adaptive-parts') {
      for (const part of actor.parts) {
        const src = resolveCharacterPartVisualSource(part);
        const defaultSource = src.kind === 'image' ? { kind: src.kind, id: src.assetId } : { kind: src.kind, id: src.animationId };
        const partKey = JSON.stringify([actor.id, part.partId]);
        const bySource = observedParts.get(partKey) ?? new Map<string, {
            source: { kind: 'image' | 'fla-graphic'; id: string }; uses: Use[];
          }>();
        if (!bySource.has(JSON.stringify(defaultSource))) bySource.set(JSON.stringify(defaultSource), { source: defaultSource, uses: [] });
        for (const { source, uses } of bySource.values()) {
          const image = source.kind === 'image' ? source.id : undefined;
          const asset = image && assets.get(image);
          const graphic = source.kind === 'fla-graphic' && project.animations.find(row => row.id === source.id);
          const labels = [actor.name, asset ? asset.name : graphic ? graphic.name : '',
            ...(asset && asset.kind === 'image' ? asset.keywords : [])];
          add('part', partUseKey(actor.id, part.partId, source), part.displayName || '部件', labels, uses, image);
        }
      }
    }
    add('character', actor.id, actor.name, [], use, actor.mode === 'single-image' ? actor.baseAssetId : undefined);
    for (const action of actor.actions ?? []) {
      if (!usedActions.has(JSON.stringify([actor.id, action.id])))
        add('character-action', JSON.stringify([actor.id, action.id]), action.name, [actor.name], []);
    }
  }
  for (const asset of project.assets) if (asset.kind !== 'video') add(asset.kind, asset.id, asset.name,
    [...(asset.keywords ?? []), asset.usage ?? ''], visuals.get(asset.id) ?? [], asset.kind === 'image' ? asset.id : undefined);
  return { hits, truncated };
}

const matches = (hit: Hit, filters: MuseSearchRequest['filters']) => matchesText([hit.name, ...hit.labels], filters);

export function createMuseResourceSearch(readers: MuseSearchReaders = {}) {
  type PresentedUse = { row: LibraryRow; sourceVersion: string };
  const sessions = new Map<string, { scope: string; basis: MuseSearchBasis; presented: Map<string, PresentedUse>; history: Map<string, HistoryReceipt> }>();
  const versionKey = (entryId: string, versionId: string) => JSON.stringify([entryId, versionId]);
  const scopeKey = (directory: string, current: Current) =>
    JSON.stringify([directory, current.projectRoot, current.project.id, current.revision, current.openInstanceId]);
  async function search(access: ResourceLibraryAccess, directory: string, current: Current, request: MuseSearchRequest): Promise<MuseSearchResult> {
    const scope = scopeKey(directory, current);
    const prior = request.kind === 'continue' ? sessions.get(request.searchId) : undefined;
    if (request.kind === 'continue' && prior?.scope !== scope) throw new Error('检索范围已变更，请重新选择来源。');
    const basis = request.kind === 'start' ? request.basis : prior!.basis;
    const filters = request.filters;
    const searchId = request.kind === 'start' ? randomUUID() : request.searchId;
    const projectPool = collectCurrent(current.project, current.projectRoot, filters);
    const libraryHits: Hit[] = [];
    const librarySourceVersions = new Map<string, string>();
    const entries = await access.library.list(directory);
    const candidates = entries.filter(entry => entry.versions.length && !filters.exclude.some(term =>
      [entry.name, entry.category, ...entry.tags].some(label => fold(label).includes(fold(term)))));
    let openedVersions = 0, libraryVersionsUnsearched = 0, libraryVersionsUnavailable = 0, libraryTruncated = false;
    for (const entry of candidates.slice(0, MAX_HITS)) {
      const version = defaultLibraryVersion(entry);
      if (!version) continue;
      const parent: Hit = { key: JSON.stringify(['library', entry.id, version.id]), name: entry.name, kind: entry.kind,
        labels: [entry.category, ...entry.tags].filter(Boolean), locator: { scope: 'library', entryId: entry.id, versionId: version.id, definitionId: entry.definitionId, uses: [] } };
      libraryHits.push(parent);
      // Open only a bounded number of visible versions, not arbitrary library
      // content paths. Metadata rows remain usable when a version is offline.
      const inheritedLabels = [...parent.labels, entry.name];
      if (entry.kind === 'audio' || !access.readLibraryProject) continue;
      if (openedVersions >= MAX_LIBRARY_VERSIONS) { libraryVersionsUnsearched++; continue; }
      try {
        openedVersions++;
        const resolved = await access.library.resolveVersion(directory, entry.id, version.id);
        const file = path.join(resolved.projectRoot, 'project.json');
        const info = await lstat(file, { bigint: true });
        if (!info.isFile()) throw new Error('Library project is unavailable');
        const sourceVersion = selectedSourceVersion(info);
        const portable = await access.readLibraryProject(resolved.projectRoot);
        if (portable.id !== version.id || !await matchesSelectedSource(file, sourceVersion))
          throw new Error('Library project changed while loading');
        librarySourceVersions.set(versionKey(entry.id, version.id), sourceVersion);
        const nested = collectCurrent(portable, resolved.projectRoot, filters, inheritedLabels);
        if (entry.kind === 'image' && portable.assets.some(row => row.kind === 'image' && row.id === entry.definitionId)) {
          parent.media = { project: portable, root: resolved.projectRoot, assetId: entry.definitionId };
        }
        libraryTruncated ||= nested.truncated || nested.hits.length > MAX_LIBRARY_CHILDREN;
        for (const row of nested.hits.slice(0, MAX_LIBRARY_CHILDREN)) {
          if (row.locator.scope !== 'project') continue;
          libraryHits.push({ ...row, key: JSON.stringify([parent.key, row.key]), labels: [...inheritedLabels, ...row.labels],
            locator: { scope: 'library', entryId: entry.id, versionId: version.id, definitionId: entry.definitionId, subObjectId: row.locator.objectId, uses: row.locator.uses } });
        }
      } catch { libraryVersionsUnavailable++; }
    }
    const historical: Hit[] = [];
    const receipts = new Map<PerformancePresentation, HistoryReceipt>();
    let historyUnavailable = 0;
    for (const candidate of basis.history ?? []) {
      const verified = await readers.history?.(candidate, current.project, current.projectRoot).catch(() => null);
      if (!verified) { historyUnavailable++; continue; }
      const shot = verified.project.shots.find(row => row.id === candidate.shotId);
      const layer = shot?.layers.find(row => row.id === candidate.layerId);
      const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
      const actor = verified.project.characters.find(row => row.id === actorId);
      const action = actor?.actions?.find(row => row.id === verified.resourceId);
      if (!shot || !layer || !actor || !action) { historyUnavailable++; continue; }
      const evaluated = evaluateShotAtTime(shot, candidate.startMs, verified.project).layers.find(row => row.id === layer.id);
      let imageId: string | undefined;
      if (evaluated?.visible && evaluated.opacity > 0 && !evaluated.parentSpaceUnavailable) {
        const visual = resolveLayerVisualParts(verified.project, shot, evaluated, candidate.startMs, undefined, { omitTemporalEffects: true });
        const visibleImages = new Set(visual.parts.filter(part => part.visible !== false && part.opacity !== 0).map(part => part.assetId).filter(Boolean));
        if (visibleImages.size === 1) imageId = [...visibleImages][0];
      }
      // Continuing a search keeps its id. Give each presentation a fresh key so
      // a prior row cannot be rebound to a newly approved version of the same range.
      receipts.set(verified.presentation, { range: candidate, episodeId: verified.presentation.work.episodeId,
        saved: verified.presentation.saved, occurrence: verified.occurrence, labels: verified.labels });
      historical.push({ key: randomUUID(), name: action.name, kind: 'character-action',
        presentation: verified.presentation, labels: [actor.name, shot.name, ...verified.labels], locator: { scope: 'history', seriesId: candidate.seriesId, resourceRecordId: candidate.resourceRecordId,
          episodeId: verified.episodeId, projectId: verified.project.id, canOpenFrame: !!verified.occurrence,
          use: { startMs: candidate.startMs, endMs: candidate.endMs, shotId: shot.id, layerId: layer.id, layerKind: layer.source.kind, eventId: candidate.eventId,
            frameMs: evaluated?.visible ? candidate.startMs : undefined, shotName: shot.name } },
        ...(imageId ? { media: { project: verified.project, root: verified.root, assetId: imageId } } : {}),
        marks: rhythmMarks(shot, candidate) });
      const matched = historical.at(-1)!;
      const known = matched.locator;
      if (known.scope !== 'history') continue;
      historical.push({ ...matched, key: JSON.stringify([matched.key, 'shot']), kind: 'whole-shot',
        name: shot.name, labels: [actor.name, action.name, ...verified.labels] });
      if (evaluated?.visible && evaluated.opacity > 0 && !evaluated.parentSpaceUnavailable) {
        const parts = resolveLayerVisualParts(verified.project, shot, evaluated, candidate.startMs, undefined, { omitTemporalEffects: true }).parts;
        for (const part of parts) {
          if (!part.assetId || part.visible === false || part.opacity === 0 || !('characterPartId' in part.source)) continue;
          const partId = part.source.characterPartId, assetId = part.assetId;
          const label = actor.mode === 'adaptive-parts' ? actor.parts.find(row => row.partId === partId)?.displayName : undefined;
          historical.push({ ...matched, key: JSON.stringify([matched.key, 'part', partId, assetId]), kind: 'part',
            name: label ?? '旧作中的已使用部件', media: { project: verified.project, root: verified.root, assetId } });
        }
      }
      for (const cue of shot.effectCues ?? []) {
        if ((cue.anchorLayerId === layer.id || cue.sourceLayerId === layer.id ||
          cue.driver.kind === 'event' && cue.driver.id === candidate.eventId) &&
          cue.lastDriverMs >= candidate.startMs && cue.lastDriverMs < candidate.endMs)
          historical.push({ ...matched, key: JSON.stringify([matched.key, 'interaction', cue.id]), kind: 'interaction', name: cue.name,
            locator: { ...known, use: { ...known.use, frameMs: cue.lastDriverMs } } });
      }
    }
    let loose: Hit[] = [];
    if (basis.looseFiles) {
      const found = await searchDesktopLibrary({ name: 'library.search', roots: [directory], search: filters.include[0], limit: 80 },
        AbortSignal.timeout(5000));
      if (found.ok) loose = (found.data.candidates as { name: string; relativePath: string; sourceVersion: string }[]).map(row => ({
        key: JSON.stringify(['folder', row.relativePath, row.sourceVersion]), name: row.name, kind: 'file',
        labels: [row.relativePath], locator: { scope: 'folder', relativePath: row.relativePath, sourceVersion: row.sourceVersion },
      }));
    }
    const image = basis.appearance && current.project.assets.find(asset =>
      asset.id === basis.appearance!.assetId && asset.sha256 === basis.appearance!.sha256 && asset.kind === 'image');
    const activation = basis.appearance;
    const visual = image && activation ? await readers.appearance?.(current.project, current.projectRoot, image.id, activation.region).catch(() => undefined) : undefined;
    const keys = basis.rhythm && rhythmMarks(current.project.shots.find(row => row.id === basis.rhythm!.shotId), basis.rhythm);
    // Let each authorized corpus contribute to the bounded visual shortlist.
    const groups = [projectPool.hits, libraryHits, historical, loose].map(group => group.filter(hit => matches(hit, filters)));
    const all: Hit[] = [];
    for (let i = 0; i < Math.max(...groups.map(group => group.length)); i++)
      for (const group of groups) if (group[i]) all.push(group[i]!);
    const rows: (MuseSearchRow & { presentation?: PerformancePresentation })[] = [];
    let sampled = 0;
    const terms = filters.include.map(fold);
    for (const hit of all) {
      const { media, marks, ...row } = hit;
      let appearance: MuseSearchRow['appearance'] = { mode: 'not-measured', reason: '未比对外观；文字和标签不是图像证据。' };
      if (image && activation && media) {
        const source = media.project.assets.find(row => row.id === media.assetId);
        if (!activation.region && source?.sha256 === image.sha256 && visual) {
          // Asset metadata alone cannot assert a same-file comparison.
          const real = sampled++ < MAX_VISUAL_CHECKS ? await readers.appearance?.(media.project, media.root, media.assetId).catch(() => undefined) : undefined;
          if (real) appearance = { mode: 'same-file-version', score: 1, reason: '两份实际读到的图片版本相同，保留各自原件和使用位置。' };
        } else if (visual?.feature?.length && sampled++ < MAX_VISUAL_CHECKS) {
          const from = visual.feature;
          const found = await readers.appearance?.(media.project, media.root, media.assetId).catch(() => undefined);
          const feature = found?.feature;
          if (feature && feature.length === from.length) appearance = { mode: 'color-layout',
            score: 1 - from.reduce((total, value, i) => total + Math.abs(value - feature[i]!), 0) / (255 * from.length),
            reason: '仅比较代表性原件图像的粗略颜色和布局；未识别整镜画风、角色或姿势。' };
        }
      }
      const timing = keys && marks ? rhythmGapDistance(keys, marks) : undefined;
      const rhythm: MuseSearchRow['rhythm'] = timing !== undefined ? {
        mode: 'marked-gaps', score: timing, reason: '依据当前使用区间已标注的落脚间距；不把步态名称、姿势或服装当作节拍证据。',
      } : { mode: 'not-measured', reason: '没有可比的已核对落脚间距；未推测姿势或动作相似。' };
      const matchedLabels = row.kind === 'whole-shot' && row.labels.length > 20 && terms.length
        ? row.labels.filter(label => terms.some(term => fold(label).includes(term))) : [];
      const labels = row.kind === 'whole-shot' ? [...new Set([...matchedLabels, ...row.labels.slice(0, 20)])].slice(0, 20) : row.labels;
      rows.push({ ...row, labels, appearance, rhythm, matches: filters.include });
    }
    rows.sort((a, b) => (filters.order === 'text' ? 0 : (b[filters.order].score ?? -1) - (a[filters.order].score ?? -1)) ||
      a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    const choices = await readers.historyChoices?.(current.project, current.projectRoot).catch(() => []) ?? [];
    const presentedHistory = [...new Set([...rows.flatMap(row => row.presentation ? [row.presentation] : []), ...choices.map(row => row.presentation)])];
    const allowed = await readers.currentPresentations?.(presentedHistory).catch(() => undefined);
    const validRows = rows.filter(row => row.locator.scope !== 'history' || !!row.presentation && allowed?.has(row.presentation));
    historyUnavailable += [...new Set(rows.flatMap(row => row.presentation && !allowed?.has(row.presentation) ? [row.presentation] : []))].length;
    const history = new Map<string, HistoryReceipt>();
    const presented = validRows.slice(0, limit).map(({ presentation, ...row }) => {
      const receipt = presentation && receipts.get(presentation);
      if (receipt) history.set(row.key, receipt);
      return row;
    });
    const previewReceipts = new Map<string, PresentedUse>();
    for (const row of presented.filter(libraryPreviewRow)) {
      const sourceVersion = librarySourceVersions.get(versionKey(row.locator.entryId, row.locator.versionId));
      if (sourceVersion) previewReceipts.set(row.key, { row, sourceVersion });
    }
    sessions.set(searchId, { scope, basis, presented: previewReceipts, history });
    while (sessions.size > 24) sessions.delete(sessions.keys().next().value!);
    return { searchId, revision: current.revision, filters, rows: presented,
      appearanceMode: !activation ? 'not-requested' : visual?.feature?.length ? 'color-layout' : 'exact-version-only',
      rhythmMode: !basis.rhythm ? 'not-requested' : keys ? 'marked-gaps' : 'not-measured',
      historyUnavailable, libraryVersionsUnsearched, libraryVersionsUnavailable, historyChoices: choices.filter(row => allowed?.has(row.presentation)).map(({ label, range }) => ({ label, range })),
      truncated: validRows.length > limit || projectPool.truncated || libraryTruncated || libraryVersionsUnsearched > 0 || candidates.length > MAX_HITS };
  }
  return Object.assign(search, {
    findHistoryUse(directory: string, current: Current, request: { searchId: string; rowKey: string }) {
      const session = sessions.get(request.searchId);
      return session?.scope === scopeKey(directory, current) ? session.history.get(request.rowKey) : undefined;
    },
    findLibraryUse(directory: string, current: Current, request: { searchId: string; rowKey: string; useIndex: number }) {
      const session = sessions.get(request.searchId);
      const receipt = session?.scope === scopeKey(directory, current) ? session.presented.get(request.rowKey) : undefined;
      const use = receipt?.row.locator.uses[request.useIndex];
      return receipt && use ? { ...receipt, use } : undefined;
    },
  });
}
