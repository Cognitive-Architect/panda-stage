import { ProjectSchema } from '../../domain';
import { MAX_REHEARSAL_DRAFT_BYTES, RehearsalDraftSchema, retainedRehearsalCoverage, type RehearsalDraft, type RetainedRehearsalPreview } from '../../shared/desktop-automation-rehearsal-api';
import { applyDesktopReusableResource } from './desktopAutomationReusableResource';
import { prepareDirectorReview } from './desktopAutomationDirector';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import { resolveCompositionAudioClips } from '../../domain/composition-playback';
import type { Project } from '../../domain/models/project';
import {
  analyzeRehearsalSharedImpact,
  applyRehearsalChanges,
  matchesRehearsalChangeScope,
  rehearsalEventsConflict,
  rehearsalChanges,
  rehearsalSharedSceneDependencyConflicts,
  retimeRehearsalChanges,
  restoreRehearsalProjection,
  type RehearsalChange,
  type RehearsalScopeOptions,
  type RehearsalSelector,
} from '../../domain/services/RehearsalChanges';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
type Action = Command['action'];
type Variant = Extract<Action, { kind: 'derive' }>['variant'];
type Candidate = { id: string; label: string; version: number; parentIds: string[]; project: Project; changes: RehearsalChange[]; cost: number; retained?: RehearsalDraft };
type Set = {
  id: string; goal: string; shotIds: string[]; base: Project; revision: number;
  scopeOptions: RehearsalScopeOptions;
  retainedOrigin?: RehearsalDraft;
  originalAudioIds?: ReadonlySet<string>;
  candidates: Map<string, Candidate>;
};
type Editor = {
  current: { project: Project; revision: number };
  verifiedDraft?: RehearsalDraft;
  prepareConfirmation?: true;
  edit: (project: Project, operation: Variant['operations'][number]) => Project;
  preview: (project: Project, shotId: string, retained?: RetainedRehearsalPreview) => boolean;
  commit: (project: Project, label?: string) => number;
};

const sets = new Map<string, Set>();
const CHANGE_BUDGET = 8 * 1024 * 1024;
let boundProject: Command['session'] | undefined;

function imageLayerBindings(shots: Project['shots'], imageIds: ReadonlySet<string>) {
  return shots.flatMap(shot => shot.layers.flatMap(layer =>
    layer.source.kind === 'asset' && imageIds.has(layer.source.assetId)
      ? [{ shotId: shot.id, layerId: layer.id, assetId: layer.source.assetId }] : []));
}

/** Restore the retained image binding on both sides when the candidate
 * did not author a source change, so it does not become an editable delta. */
function restoreRetainedImageBindings(base: Project, projection: Project, sources: NonNullable<RehearsalDraft['imageLayerSources']>) {
  const bindings = new Map(sources.map(({ shotId, layerId, assetId }) => [shotId + '/' + layerId, assetId]));
  const projectedShots = new Map(projection.shots.map(shot => [shot.id, shot]));
  const restore = (project: Project, isBase: boolean): Project => ({
    ...project,
    shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => {
      const assetId = bindings.get(shot.id + '/' + layer.id);
      if (!assetId || layer.source.kind !== 'asset' || layer.source.assetId === assetId) return layer;
      if (isBase) {
        const candidateSource = projectedShots.get(shot.id)?.layers.find(row => row.id === layer.id)?.source;
        if (candidateSource?.kind !== 'asset' || candidateSource.assetId !== layer.source.assetId) return layer;
      }
      return { ...layer, source: { kind: 'asset', assetId } };
    }) })),
  });
  return { base: restore(base, true), projection: restore(projection, false) };
}

const result = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
function summary(candidate: Candidate, projectForImpact?: Project) {
  const impact = projectForImpact ? analyzeRehearsalSharedImpact(projectForImpact, candidate.project) : undefined;
  return {
    id: candidate.id, version: candidate.version, label: candidate.label, parentIds: candidate.parentIds,
    changed: candidate.changes.length, paths: candidate.changes.map(change => change.path),
    ...(impact?.hasSharedChanges ? { sharedImpact: impact } : {}),
  };
}

export function executeDesktopRehearsal({ session, action }: Command, editor: Editor): DesktopAutomationResult {
  if (boundProject?.projectId !== session.projectId || boundProject?.instanceId !== session.instanceId || boundProject?.sessionId !== session.sessionId) {
    sets.clear();
    boundProject = session;
  }

  function makeCandidate(set: Set, label: string, project: Project, parents: Candidate[]) {
    const changes = rehearsalChanges(set.base, project, set.shotIds, set.scopeOptions);
    const cost = JSON.stringify(changes).length * 2 + 256;
    const used = [...sets.values()].reduce((total, item) => item === set ? total : total + use(item), use(set));
    if (used + cost > CHANGE_BUDGET) throw new Error('Release unused candidates before allocating another rehearsal.');
    const candidate: Candidate = { id: crypto.randomUUID(), label, version: Math.max(0, ...parents.map(parent => parent.version)) + 1,
      parentIds: parents.map(parent => parent.id), project, changes, cost,
      retained: scopedRetainedMedia(set, project) };
    set.candidates.set(candidate.id, candidate);
    return candidate;
  }
  function scopedAudioIds(project: Project, shotIds: string[]) {
    return new Set(project.shots.filter(shot => shotIds.includes(shot.id))
      .flatMap(shot => resolveCompositionAudioClips(project, shot).map(clip => clip.assetId)));
  }
  function scopedRetainedMedia(set: Set, project: Project): RehearsalDraft | undefined {
    const origin = set.retainedOrigin;
    if (!origin) return undefined;
    // All parents of a combine are from one set; only resume can supply its
    // one retained source. Keep evidence for the final projection, not the
    // union of parent previews (which includes paths the user did not pick).
    const shots = project.shots.filter(shot => set.shotIds.includes(shot.id));
    const used = new Set(collectExportPreparationMedia({ ...project, shots }).map(({ asset }) => asset.id));
    const imageLayerSources = origin.imageLayerSources?.filter(({ shotId, layerId, assetId }) => {
      const actual = shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId)?.source;
      return used.has(assetId) && actual?.kind === 'asset' && actual.assetId === assetId;
    });
    const unfrozenMedia = origin.unfrozenMedia?.filter(asset => used.has(asset.id));
    const unknownUnfrozenCount = Math.max(0, (origin.unfrozenMediaCount ?? 0) - (origin.unfrozenMedia?.length ?? 0));
    return {
      ...origin, imageLayerSources, unfrozenMedia,
      unfrozenMediaCount: (unfrozenMedia?.length ?? 0) + unknownUnfrozenCount,
      images: origin.images?.filter(asset => used.has(asset.id)),
      audio: origin.audio?.filter(asset => used.has(asset.id)),
      missingImageIds: origin.missingImageIds?.filter(id => used.has(id)),
      missingAudioIds: origin.missingAudioIds?.filter(id => used.has(id)),
    };
  }
  function use(set: Set) {
    return [...set.candidates.values()].reduce((total, row) => total + row.cost, 512);
  }
  function build(set: Set, variant: Variant, parent?: Candidate) {
    const project = variant.operations.reduce((next, operation) => editor.edit(next, operation), parent?.project ?? set.base);
    return makeCandidate(set, variant.label, project, parent ? [parent] : []);
  }

  try {
    if (action.kind === 'start') {
      if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
      if (new Set(action.shotIds).size !== action.shotIds.length || action.shotIds.some(id => !editor.current.project.shots.some(shot => shot.id === id))) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'Declare existing unique Shots.' };
      }
      const scopeOptions: RehearsalScopeOptions = {
        allowSharedDefinitions: action.allowSharedDefinitions === true,
        allowSharedScenes: action.allowSharedScenes === true,
      };
      const set: Set = { id: crypto.randomUUID(), goal: action.goal, shotIds: action.shotIds, base: editor.current.project,
        revision: editor.current.revision, scopeOptions, candidates: new Map() };
      const candidates = action.variants.map(variant => summary(build(set, variant), set.base));
      sets.set(set.id, set);
      return result({ setId: set.id, revision: set.revision, candidates,
        ...(scopeOptions.allowSharedDefinitions || scopeOptions.allowSharedScenes ? { scopeOptions } : {}) });
    }

    if (action.kind === 'discard-draft' || action.kind === 'list-drafts') return { ok: false, code: 'UNAVAILABLE', message: 'Discard is handled by the desktop draft store.' };

    if (action.kind === 'resume') {
      const draft = editor.verifiedDraft;
      if (!draft || draft.id !== action.draftId || draft.projectId !== session.projectId) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'The desktop has not verified this draft for the active Project.' };
      }
      if (action.expectedRevision !== editor.current.revision || draft.projectSchemaVersion !== editor.current.project.schemaVersion) {
        return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current revision; drafts from another Project schema cannot be resumed.' };
      }
      if (draft.shotIds.some(id => !editor.current.project.shots.some(shot => shot.id === id))) {
        return { ok: false, code: 'REVISION_CONFLICT', message: 'A Shot in the retained draft no longer exists.' };
      }
      const scopeOptions: RehearsalScopeOptions = {
        allowSharedDefinitions: draft.allowSharedDefinitions === true,
        allowSharedScenes: draft.allowSharedScenes === true,
      };
      const changes = draft.changes.map(change => ({ ...change, before: change.before, after: change.after }));
      const rebased = applyRehearsalChanges(editor.current.project, changes, { requireSemanticBaseline: true, ...scopeOptions });
      let presentation = rebased.project;
      let base = editor.current.project;
      if (draft.baselineShots) {
        const historical = restoreRehearsalProjection(editor.current.project, draft.baselineShots, changes);
        const projection = applyRehearsalChanges(historical, changes, { requireSemanticBaseline: true, ...scopeOptions });
        if (projection.conflicts.length) return result({ status: 'conflict', conflicts: projection.conflicts,
          reason: 'historical-context-unavailable', revision: editor.current.revision });
        presentation = projection.project;
        base = !rebased.conflicts.length && rebased.project === editor.current.project ? presentation : historical;
      } else {
        if (rebased.conflicts.length) {
          return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
        }
      }
      if (draft.imageLayerSources?.length) {
        // The manifest is authoritative even for older re-retained drafts
        // whose full baseline was written with the live image binding.
        const restored = restoreRetainedImageBindings(base, presentation, draft.imageLayerSources);
        base = restored.base;
        presentation = restored.projection;
      }
      // Validate the visual candidate, including versions no longer present in
      // the live catalog, without ever installing this snapshot in the Editor.
      const pinned = new Map([...draft.images ?? [], ...draft.audio ?? []].map(asset => [asset.id, asset]));
      function parseProjection(project: Project) {
        const ids = new Set(project.assets.map(asset => asset.id));
        return ProjectSchema.parse({ ...project, assets: [...project.assets, ...[...pinned.values()].filter(asset => !ids.has(asset.id))] });
      }
      const verifiedProject = parseProjection(presentation);
      const set: Set = { id: crypto.randomUUID(), goal: draft.goal, shotIds: draft.shotIds,
        revision: editor.current.revision, base: parseProjection(base), scopeOptions, retainedOrigin: draft,
        originalAudioIds: new Set([
          ...scopedAudioIds(verifiedProject, draft.shotIds),
          ...(draft.audio ?? []).map(asset => asset.id),
          ...(draft.unfrozenMedia ?? []).filter(asset => asset.kind === 'audio').map(asset => asset.id),
        ]),
        candidates: new Map() };
      const candidate = makeCandidate(set, draft.label, verifiedProject, []);
      candidate.parentIds = [draft.source.candidateId];
      candidate.version = draft.source.candidateVersion + 1;
      sets.set(set.id, set);
      return result({ status: 'resumed', draftId: draft.id, setId: set.id, revision: set.revision, candidate: summary(candidate, set.base),
        ...retainedRehearsalCoverage(candidate.retained!), rebaseConflicts: rebased.conflicts });
    }

    const set = sets.get(action.setId);
    if (!set) return { ok: false, code: 'NOT_FOUND', message: 'This rehearsal is released or belongs to another Project instance.' };
    const find = (id: string) => {
      const candidate = set.candidates.get(id);
      if (!candidate) throw new Error('Candidate not found in this rehearsal.');
      return candidate;
    };
    function projectWithRetainedImages(candidate: Candidate) {
      const captured = new Map([...candidate.retained?.images ?? [], ...candidate.retained?.audio ?? []].map(asset => [asset.id, asset]));
      if (!captured.size) return candidate.project;
      return { ...candidate.project,
        assets: [...candidate.project.assets.filter(asset => !captured.has(asset.id)), ...captured.values()] };
    }
    const scopedShotIds = set.shotIds;
    const originalAudioIds = set.originalAudioIds;
    function changedMedia(candidate: Candidate): string[] {
      if (!candidate.retained?.images?.length && !candidate.retained?.audio?.length) return [];
      const current = new Map(editor.current.project.assets.map(asset => [asset.id, asset.sha256]));
      const view = projectWithRetainedImages(candidate);
      const scoped = view.shots.filter(shot => scopedShotIds.includes(shot.id));
      const used = new Set(collectExportPreparationMedia({ ...view, shots: scoped }).map(({ asset }) => asset.id));
      const versions = [...candidate.retained.images ?? [], ...candidate.retained.audio ?? []].filter(image => used.has(image.id) && current.get(image.id) !== image.sha256).map(image => image.id);
      for (const source of candidate.retained.imageLayerSources ?? []) {
        const actual = editor.current.project.shots.find(shot => shot.id === source.shotId)?.layers.find(layer => layer.id === source.layerId)?.source;
        if (actual?.kind !== 'asset' || actual.assetId !== source.assetId) versions.push(source.assetId);
      }
      return [...new Set(versions)];
    }
    function scopedPreviewAudio(candidate: Candidate, mediaListIncomplete = false) {
      const historicalAudioIds = new Set<string>();
      const liveAudioIds = new Set<string>();
      let historicalAudioUnavailable = mediaListIncomplete;
      const pinned = new Set(candidate.retained?.audio?.map(asset => asset.id));
      const missing = new Set(candidate.retained?.missingAudioIds);
      for (const id of scopedAudioIds(candidate.project, scopedShotIds)) {
        if (originalAudioIds?.has(id)) {
          historicalAudioIds.add(id);
          if (!pinned.has(id) || missing.has(id)) historicalAudioUnavailable = true;
        } else {
          liveAudioIds.add(id);
        }
      }
      return { historicalAudioIds, liveAudioIds, historicalAudioUnavailable };
    }
    const retainedDraft = (candidate: Candidate, changes: RehearsalChange[], draftId: string, beforeConfirmation = false, baseline = editor.current.project) => {
      // Scope the capture to assets actually used in the candidate's Shots,
      // not every library item in the Project.
      const view = projectWithRetainedImages(candidate);
      const shots = view.shots.filter(shot => set.shotIds.includes(shot.id));
      const media = collectExportPreparationMedia({ ...view, shots });
      const allImages = media.flatMap(({ asset }) => asset.kind === 'image' ? [asset] : []);
      const allAudio = media.flatMap(({ asset }) => asset.kind === 'audio' && (asset.mimeType === 'audio/mpeg' || asset.mimeType === 'audio/wav') ? [asset] : []);
      const audio = allAudio.slice(0, 128);
      const pinnedAudioIds = new Set(audio.map(asset => asset.id));
      const unfrozenMedia = media.flatMap(({ asset }) => asset.kind !== 'image' && !pinnedAudioIds.has(asset.id) ? [{
        id: asset.id, kind: asset.kind, name: asset.name.slice(0, 240),
      }] : []);
      const images = allImages.slice(0, 128);
      const assetIds = new Set(images.map(image => image.id));
      const layerSources = imageLayerBindings(shots, assetIds);
      const baselineShots = baseline.shots.filter(shot => set.shotIds.includes(shot.id));
      // Do not turn a large snapshot into a global edit gate. The delta and
      // source references can still be retained, but historical rebuilding
      // across conflicts then needs a smaller retained range.
      const keepBaseline = JSON.stringify(baselineShots).length * 4 <= MAX_REHEARSAL_DRAFT_BYTES / 2;
      return RehearsalDraftSchema.parse({
        version: 1, id: draftId, projectId: session.projectId, projectSchemaVersion: editor.current.project.schemaVersion,
        goal: set.goal, label: candidate.label, shotIds: set.shotIds,
        ...(set.scopeOptions.allowSharedDefinitions ? { allowSharedDefinitions: true } : {}),
        ...(set.scopeOptions.allowSharedScenes ? { allowSharedScenes: true } : {}),
        changes, source: { candidateId: candidate.id, candidateVersion: candidate.version },
        ...(keepBaseline ? { baselineShots } : {}),
        ...(images.length ? { images } : {}),
        ...(audio.length ? { audio } : {}),
        ...(layerSources.length ? { imageLayerSources: layerSources.slice(0, 128) } : {}),
        ...(allImages.length > 128 || layerSources.length > 128 ? { imageManifestTruncated: true } : {}),
        ...(allImages.length > 128 ? { omittedImageCount: allImages.length - images.length } : {}),
        ...(unfrozenMedia.length ? { unfrozenMedia: unfrozenMedia.slice(0, 128), unfrozenMediaCount: unfrozenMedia.length } : {}),
        ...(beforeConfirmation ? { retainedForConfirmation: true } : {}),
      });
    };
    switch (action.kind) {
      case 'derive':
        return result({ setId: set.id, candidate: summary(build(set, action.variant, find(action.candidateId)), set.base) });
      case 'compare': {
        let remaining = 64 * 1024;
        return result({ setId: set.id, goal: set.goal, shotIds: set.shotIds, baseRevision: set.revision,
          candidates: action.candidateIds.map(id => {
            const candidate = find(id);
            const details = [];
            if (action.includeValues) for (const change of candidate.changes) {
              const receipt = { ...change, beforePresent: change.before !== undefined, afterPresent: change.after !== undefined };
              const cost = JSON.stringify(receipt).length * 2;
              if (cost > remaining) continue;
              remaining -= cost;
              details.push(receipt);
            }
            return { ...summary(candidate, set.base), ...(action.includeValues ? { details, omittedDetailCount: candidate.changes.length - details.length } : {}) };
          }) });
      }
      case 'observe': {
        if (action.expectedRevision !== editor.current.revision || set.revision !== editor.current.revision) {
          return { ok: false, code: 'REVISION_CONFLICT', message: 'Rebase the rehearsal on the current revision before rendering candidates.' };
        }
        const index = set.base.shots.findIndex(shot => shot.id === action.shotId);
        const adjacentOriginal = action.continuous && action.candidateIds.length === 1 && action.candidateIds[0] === set.id &&
          index >= 0 && [set.base.shots[index - 1]?.id, set.base.shots[index + 1]?.id].some(id => id && set.shotIds.includes(id));
        if (!set.shotIds.includes(action.shotId) && !adjacentOriginal) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'The Shot is not in this rehearsal.' };
        }
        if (action.candidateIds.some(id => {
          if (action.continuous && id === set.id) return false;
          const candidate = find(id);
          const retained = candidate.retained;
          return changedMedia(candidate).length > 0 || !!retained?.imageManifestTruncated || !!retained?.unfrozenMediaCount ||
            !!retained?.missingImageIds?.length || (!!retained && scopedPreviewAudio(candidate).historicalAudioUnavailable);
        })) {
          return { ok: false, code: 'COMMAND_FAILED', message: 'Use the retained candidate preview for historical media. The live observation uses current source assets.' };
        }
        return result({ status: 'observation-ready', setId: set.id, shotId: action.shotId, revision: set.revision,
          variants: action.candidateIds.map(id => {
            if (action.continuous && id === set.id) {
              return { id, label: '原版', version: 1, changes: [] };
            }
            const { label, version, changes } = find(id);
            return { id, label, version, changes };
          }) });
      }
      case 'combine': {
        const parents = action.picks.map(pick => find(pick.candidateId));
        const retimeConflicts: RehearsalSelector[][] = [];
        const selectedByPick: Array<{ candidateId: string; changes: RehearsalChange[] }> = action.picks.map((pick, i) => {
          const parent = parents[i]!;
          let matched: RehearsalChange[];
          if (pick.paths?.length) {
            matched = pick.paths.map(path => {
              const match = parent.changes.find(change => JSON.stringify(change.path) === JSON.stringify(path));
              if (!match) throw new Error('Choose an actual change path from the candidate comparison receipt.');
              return match;
            });
          } else if (pick.scope) {
            matched = parent.changes.filter(change => matchesRehearsalChangeScope(change, pick.scope!, { base: set.base, candidate: parent.project }));
            if (!matched.length) throw new Error('No candidate changes matched the requested combine scope.');
          } else {
            throw new Error('Each pick requires paths or a scope selector.');
          }
          const retimed = retimeRehearsalChanges(matched, pick.retime ?? {}, { base: set.base, candidate: parent.project });
          matched = retimed.changes.map(change => change.retimeBundle ?
            { ...change, retimeBundle: JSON.stringify([i, change.retimeBundle]) } : change);
          retimeConflicts.push(...retimed.conflicts);
          return { candidateId: parent.id, changes: matched };
        });

        // Detect and resolve overlapping change paths across picks.
        const resolutionMap = new Map(
          (action.resolutions ?? []).map(item => [JSON.stringify(item.path), item.winnerCandidateId]),
        );
        const byPath = new Map<string, Array<{ candidateId: string; change: RehearsalChange }>>();
        for (const group of selectedByPick) {
          for (const change of group.changes) {
            const key = JSON.stringify(change.path);
            const entries = byPath.get(key) ?? [];
            entries.push({ candidateId: group.candidateId, change });
            byPath.set(key, entries);
          }
        }

        const policy = action.conflictPolicy ?? 'report';
        let resolvedChanges: RehearsalChange[] = [];
        const overlapConflictPaths: RehearsalSelector[][] = [];
        const conflictDetails: Array<{
          path: RehearsalSelector[];
          candidates: Array<{ candidateId: string; before: unknown; after: unknown }>;
        }> = [];
        const resolvedConflicts: Array<{ path: RehearsalSelector[]; winnerCandidateId: string; policy: string }> = [];
        const skippedConflicts: RehearsalSelector[][] = policy === 'skip-conflicts' ? [...retimeConflicts] : [];
        if (policy !== 'skip-conflicts') overlapConflictPaths.push(...retimeConflicts);

        for (const [key, entries] of byPath) {
          if (entries.length === 1) {
            resolvedChanges.push(entries[0]!.change);
            continue;
          }
          const distinctValues = new Set(entries.map(item => JSON.stringify(item.change.after)));
          if (distinctValues.size === 1) {
            resolvedChanges.push(entries[0]!.change);
            continue;
          }
          const explicitWinner = resolutionMap.get(key);
          if (explicitWinner) {
            const chosen = entries.find(item => item.candidateId === explicitWinner);
            if (!chosen) throw new Error('Conflict resolution winnerCandidateId does not match any conflicting pick.');
            resolvedChanges.push(chosen.change);
            resolvedConflicts.push({ path: chosen.change.path, winnerCandidateId: explicitWinner, policy: 'explicit' });
            continue;
          }
          if (policy === 'prefer-first') {
            resolvedChanges.push(entries[0]!.change);
            resolvedConflicts.push({ path: entries[0]!.change.path, winnerCandidateId: entries[0]!.candidateId, policy });
          } else if (policy === 'prefer-last') {
            const last = entries.at(-1)!;
            resolvedChanges.push(last.change);
            resolvedConflicts.push({ path: last.change.path, winnerCandidateId: last.candidateId, policy });
          } else {
            const target = policy === 'skip-conflicts' ? skippedConflicts : overlapConflictPaths;
            target.push(entries[0]!.change.path);
            conflictDetails.push({
              path: entries[0]!.change.path,
              candidates: entries.map(item => ({ candidateId: item.candidateId, before: item.change.before, after: item.change.after })),
            });
          }
        }

        // Different Event IDs can still collide on an exclusive authoring range.
        // Compare actual transformed intervals, not their ID keys.
        const blocked = new Set<RehearsalChange>();
        const interval = (change: RehearsalChange) => {
          const collection = change.path[2], shot = change.path[1], value = change.after;
          if (!collection || !('field' in collection) || collection.field !== 'timelineEvents' ||
              !shot || !('id' in shot) || !value || typeof value !== 'object' || !('type' in value)) return undefined;
          return { shot: shot.id, value };
        };
        const intervals = resolvedChanges.flatMap(change => {
          const span = interval(change);
          return span ? [{ change, span }] : [];
        });
        for (const [i, left] of intervals.entries()) {
          for (const right of intervals.slice(i + 1)) {
            if ((policy === 'prefer-first' || policy === 'prefer-last') && (blocked.has(left.change) || blocked.has(right.change))) continue;
            const { span: a } = left, { span: b } = right;
            if (a.shot !== b.shot || !rehearsalEventsConflict(set.base, a.shot, a.value, b.value)) continue;
            const candidates = [left.change, right.change].map(change => ({
              candidateId: byPath.get(JSON.stringify(change.path))?.find(entry => entry.change === change)?.candidateId ?? '',
              before: change.before, after: change.after,
            }));
            const leftWinner = resolutionMap.get(JSON.stringify(left.change.path));
            const rightWinner = resolutionMap.get(JSON.stringify(right.change.path));
            const explicit = leftWinner ?? rightWinner;
            const index = explicit ? candidates.findIndex(candidate => candidate.candidateId === explicit) :
              policy === 'prefer-first' ? 0 : policy === 'prefer-last' ? 1 : -1;
            if (index >= 0) {
              const winner = index === 0 ? left : right, loser = index === 0 ? right : left;
              blocked.add(loser.change);
              resolvedConflicts.push({ path: loser.change.path, winnerCandidateId: candidates[index]!.candidateId, policy: explicit ? 'explicit' : policy });
              if (winner === right) break;
            } else {
              blocked.add(left.change);
              blocked.add(right.change);
              const target = policy === 'skip-conflicts' ? skippedConflicts : overlapConflictPaths;
              target.push(left.change.path, right.change.path);
              conflictDetails.push({ path: right.change.path, candidates });
            }
          }
        }
        const bundles = new Map<string, RehearsalChange[]>();
        for (const pick of selectedByPick) for (const change of pick.changes) {
          if (change.retimeBundle) {
            const pair = bundles.get(change.retimeBundle) ?? [];
            pair.push(change);
            bundles.set(change.retimeBundle, pair);
          }
        }
        const resolvedSet = new Set(resolvedChanges);
        for (const pair of bundles.values()) {
          if (pair.some(change => !resolvedSet.has(change) || blocked.has(change))) {
            for (const change of pair) if (!blocked.has(change)) {
              blocked.add(change);
              skippedConflicts.push(change.path);
            }
          }
        }
        resolvedChanges = resolvedChanges.filter(change => !blocked.has(change));

        if (overlapConflictPaths.length > 0) {
          return result({
            status: 'conflict',
            conflicts: overlapConflictPaths,
            conflictDetails,
            nonConflictingCount: resolvedChanges.length,
          });
        }

        const apply = () => applyRehearsalChanges(set.base, resolvedChanges, {
          ...set.scopeOptions,
          skipConflicts: policy === 'skip-conflicts',
        });
        let combined = apply();
        if (policy === 'skip-conflicts' && combined.conflicts.length) {
          const applied = new Set(combined.appliedPaths?.map(path => JSON.stringify(path)));
          const incomplete = new Set<string>();
          for (const change of resolvedChanges) {
            if (change.retimeBundle && !applied.has(JSON.stringify(change.path))) incomplete.add(change.retimeBundle);
          }
          if (incomplete.size) {
            resolvedChanges = resolvedChanges.filter(change => {
              if (!change.retimeBundle || !incomplete.has(change.retimeBundle)) return true;
              skippedConflicts.push(change.path);
              return false;
            });
            combined = apply();
          }
        }
        if (combined.conflicts.length && policy !== 'skip-conflicts') {
          return result({ status: 'conflict', conflicts: combined.conflicts });
        }
        const validated = ProjectSchema.parse(combined.project);
        const created = makeCandidate(set, action.label, validated, parents);
        return result({
          setId: set.id,
          candidate: summary(created, set.base),
          appliedCount: combined.appliedPaths?.length ?? resolvedChanges.length,
          ...(resolvedConflicts.length ? { resolvedConflicts } : {}),
          ...(skippedConflicts.length || combined.conflicts.length ? {
            skippedConflicts: [...skippedConflicts, ...combined.conflicts],
            ...(conflictDetails.length ? { conflictDetails } : {}),
          } : {}),
        });
      }
      case 'preview': {
        const candidate = find(action.candidateId);
        const retained = candidate.retained;
        const imageIds = new Set(retained?.images?.map(image => image.id));
        const view = projectWithRetainedImages(candidate);
        const unavailable = new Set(retained?.unfrozenMedia?.map(asset => asset.id));
        const mediaListIncomplete = (retained?.unfrozenMediaCount ?? 0) > unavailable.size;
        const historicalVideoUnavailable = mediaListIncomplete || retained?.unfrozenMedia?.some(asset => asset.kind === 'video') === true;
        const preview = historicalVideoUnavailable ? { ...view,
          assets: view.assets.filter(asset => asset.kind !== 'video' || (!mediaListIncomplete && !unavailable.has(asset.id))),
        } : view;
        if (!set.shotIds.includes(action.shotId) || !editor.preview(preview, action.shotId, retained ? {
          draftId: retained.id, revision: editor.current.revision, session, imageIds,
          ...scopedPreviewAudio(candidate, mediaListIncomplete),
          unlistedImagesUnavailable: retained.imageManifestTruncated === true, historicalVideoUnavailable,
        } : undefined)) {
          return { ok: false, code: 'COMMAND_FAILED', message: 'Select a Shot in this rehearsal and close any existing preview first.' };
        }
        return result({ status: 'previewed', candidateId: candidate.id, version: candidate.version, shotId: action.shotId,
          ...(retained ? retainedRehearsalCoverage(retained) : {}) });
      }
      case 'retain': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        const current = editor.current.project;
        // A branch from a retained version is archival, not a mutation of
        // the newer edit. Keep its original baseline even when those edits
        // would make formal confirmation conflict.
        const historical = candidate.retained?.baselineShots !== undefined;
        // The preview owns the image binding even before the first retain.
        // Rebase unrelated edits on the live Shot, then apply any explicit
        // source edits to the original binding, never to a replacement image.
        let baseline = historical ? set.base : current;
        if (!historical && current !== set.base) {
          const images = new Set(set.base.assets.filter(asset => asset.kind === 'image').map(asset => asset.id));
          const sources = imageLayerBindings(set.base.shots.filter(shot => set.shotIds.includes(shot.id)), images);
          if (sources.length) baseline = restoreRetainedImageBindings(current, current, sources).base;
        }
        const anchored = historical ? { project: candidate.project, conflicts: [] } :
          applyRehearsalChanges(baseline, candidate.changes, { requireSemanticBaseline: true, ...set.scopeOptions });
        if (anchored.conflicts.length) return result({ status: 'conflict', conflicts: anchored.conflicts, revision: editor.current.revision });
        const changes = rehearsalChanges(baseline, anchored.project, set.shotIds, set.scopeOptions);
        if (!changes.length) return result({ status: 'nothing-to-retain', revision: editor.current.revision });
        const draft = retainedDraft(candidate, changes, action.draftId ?? crypto.randomUUID(), false, baseline);
        if (historical && !draft.baselineShots) return result({ status: 'conflict', reason: 'historical-context-unavailable',
          message: 'The historical branch cannot be retained without its scoped before-state.', revision: editor.current.revision });
        return result({ status: 'draft-ready', retainedDraft: draft, revision: editor.current.revision });
      }
      case 'confirm': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        const current = editor.current.project;
        const mediaChangedIds = changedMedia(candidate);
        if (mediaChangedIds.length) return result({ status: 'conflict', revision: editor.current.revision, mediaChangedIds,
          message: 'Source media changed after retention. Review the candidate with the current media before committing it.' });
        const rebased = applyRehearsalChanges(current, candidate.changes, set.scopeOptions);
        if (rebased.conflicts.length) return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
        const dependencyConflicts = rehearsalSharedSceneDependencyConflicts(set.base, current, rebased.project);
        if (dependencyConflicts.length) return result({
          status: 'conflict', conflicts: dependencyConflicts, revision: editor.current.revision,
          message: 'Shared Scene inheritance changed. Replan including the affected Shots before confirming.',
        });
        // Compare the actual rebased native result, not an old link or a path
        // whose selector may be the entire collection.
        const sharedImpact = analyzeRehearsalSharedImpact(current, rebased.project);
        if (sharedImpact.hasSharedChanges && set.revision !== editor.current.revision) {
          const planned = analyzeRehearsalSharedImpact(set.base, candidate.project);
          if (sharedImpact.affectedShotIds.some(id => !planned.affectedShotIds.includes(id))) {
            return result({ status: 'conflict', candidateId: candidate.id, revision: editor.current.revision, sharedImpact,
              message: 'New Shots depend on this edit. Rehearse again to review the expanded scope.' });
          }
        }
        if (sharedImpact.hasSharedChanges && action.authorizeSharedImpact !== true) {
          return result({
            status: 'authorization-required',
            candidateId: candidate.id,
            revision: editor.current.revision,
            sharedImpact,
            message: 'Confirming shared character, shared scene, or subtitle style changes requires authorizeSharedImpact: true.',
          });
        }
        if (editor.prepareConfirmation) {
          if (rebased.project === current) return result({ status: 'confirmed', candidateId: candidate.id,
            revision: editor.current.revision, changed: false });
          const changes = rehearsalChanges(current, rebased.project, set.shotIds, set.scopeOptions);
          return result({ status: 'confirmation-draft-ready', candidateId: candidate.id, revision: editor.current.revision,
            retainedDraft: retainedDraft(candidate, changes, candidate.id, true) });
        }
        const directorReceipt = action.directorNote && rebased.project !== editor.current.project
          ? prepareDirectorReview(editor.current.project, rebased.project, set.shotIds, action.directorNote, set.scopeOptions)
          : undefined;
        const revision = rebased.project === editor.current.project ? editor.current.revision : editor.commit(rebased.project);
        return result({
          status: 'confirmed', candidateId: candidate.id, revision, changed: revision !== editor.current.revision,
          ...(sharedImpact.hasSharedChanges ? { sharedImpact } : {}),
          ...(directorReceipt && revision !== editor.current.revision ? { directorReceipt } : {}),
        });
      }
      case 'extract-motion': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        if (!set.shotIds.includes(action.shotId)) return { ok: false, code: 'INVALID_REQUEST', message: 'The Shot is not in this rehearsal.' };
        const captured = applyDesktopReusableResource(candidate.project, { name: 'recipe.capture-motion', session,
          expectedRevision: action.expectedRevision, shotId: action.shotId, layerId: action.layerId, title: action.title,
          startMs: action.startMs, endMs: action.endMs });
        const recipe = captured.project.actionRecipes?.at(-1);
        const motion = captured.project.userMotionPresets?.at(-1);
        if (!recipe || !motion) throw new Error('The candidate did not produce a reusable native motion.');
        const current = editor.current.project;
        const revision = editor.commit({ ...current, updatedAt: new Date().toISOString(),
          actionRecipes: [...(current.actionRecipes ?? []), recipe], userMotionPresets: [...(current.userMotionPresets ?? []), motion],
        }, '提取排练动作');
        return result({ status: 'extracted', candidateId: candidate.id, revision, recipeId: recipe.id, presetId: motion.id });
      }
      case 'release':
        if (action.candidateId) set.candidates.delete(action.candidateId);
        else sets.delete(set.id);
        return result({ status: 'released' });
    }
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Rehearsal could not be completed.' };
  }
}
