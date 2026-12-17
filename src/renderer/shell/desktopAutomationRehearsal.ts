import { ProjectSchema } from '../../domain';
import { RehearsalDraftSchema, type RehearsalDraft } from '../../shared/desktop-automation-rehearsal-api';
import { applyDesktopReusableResource } from './desktopAutomationReusableResource';
import { prepareDirectorReview } from './desktopAutomationDirector';
import type { Project } from '../../domain/models/project';
import {
  analyzeRehearsalSharedImpact,
  applyRehearsalChanges,
  matchesRehearsalChangeScope,
  rehearsalChanges,
  rehearsalSharedSceneDependencyConflicts,
  retimeRehearsalChanges,
  type RehearsalChange,
  type RehearsalScopeOptions,
  type RehearsalSelector,
} from '../../domain/services/RehearsalChanges';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
type Action = Command['action'];
type Variant = Extract<Action, { kind: 'derive' }>['variant'];
type Candidate = { id: string; label: string; version: number; parentIds: string[]; project: Project; changes: RehearsalChange[]; cost: number };
type Set = {
  id: string; goal: string; shotIds: string[]; base: Project; revision: number;
  scopeOptions: RehearsalScopeOptions;
  candidates: Map<string, Candidate>;
};
type Editor = {
  current: { project: Project; revision: number };
  verifiedDraft?: RehearsalDraft;
  edit: (project: Project, operation: Variant['operations'][number]) => Project;
  preview: (project: Project, shotId: string) => boolean;
  commit: (project: Project, label?: string) => number;
};

const sets = new Map<string, Set>();
const CHANGE_BUDGET = 8 * 1024 * 1024;
let boundProject: Command['session'] | undefined;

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
      parentIds: parents.map(parent => parent.id), project, changes, cost };
    set.candidates.set(candidate.id, candidate);
    return candidate;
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

    if (action.kind === 'discard-draft') return { ok: false, code: 'UNAVAILABLE', message: 'Discard is handled by the desktop draft store.' };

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
      if (rebased.conflicts.length) return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
      if (rebased.project === editor.current.project) return result({ status: 'already-present', draftId: draft.id, revision: editor.current.revision });
      // Validate the authored data through the native Project schema, without installing it in the Editor.
      const verifiedProject = ProjectSchema.parse(rebased.project);
      const set: Set = { id: crypto.randomUUID(), goal: draft.goal, shotIds: draft.shotIds,
        revision: editor.current.revision, base: editor.current.project, scopeOptions, candidates: new Map() };
      const candidate = makeCandidate(set, draft.label, verifiedProject, []);
      candidate.parentIds = [draft.source.candidateId];
      candidate.version = draft.source.candidateVersion + 1;
      sets.set(set.id, set);
      return result({ status: 'resumed', draftId: draft.id, setId: set.id, revision: set.revision, candidate: summary(candidate, set.base) });
    }

    const set = sets.get(action.setId);
    if (!set) return { ok: false, code: 'NOT_FOUND', message: 'This rehearsal is released or belongs to another Project instance.' };
    const find = (id: string) => {
      const candidate = set.candidates.get(id);
      if (!candidate) throw new Error('Candidate not found in this rehearsal.');
      return candidate;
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
        if (!set.shotIds.includes(action.shotId)) return { ok: false, code: 'INVALID_REQUEST', message: 'The Shot is not in this rehearsal.' };
        return result({ status: 'observation-ready', setId: set.id, shotId: action.shotId, revision: set.revision,
          variants: action.candidateIds.map(id => {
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
          if (pick.retime) {
            const retimed = retimeRehearsalChanges(matched, pick.retime, { base: set.base, candidate: parent.project });
            matched = retimed.changes.map(change => change.retimeBundle ?
              { ...change, retimeBundle: JSON.stringify([i, change.retimeBundle]) } : change);
            retimeConflicts.push(...retimed.conflicts);
          }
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
          } else if (policy === 'skip-conflicts') {
            skippedConflicts.push(entries[0]!.change.path);
            conflictDetails.push({
              path: entries[0]!.change.path,
              candidates: entries.map(item => ({ candidateId: item.candidateId, before: item.change.before, after: item.change.after })),
            });
          } else {
            overlapConflictPaths.push(entries[0]!.change.path);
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
              !shot || !('id' in shot) || !value || typeof value !== 'object' ||
              !('type' in value) || !('startMs' in value) || !('endMs' in value) || !('layerId' in value) ||
              (value.type !== 'character-action' && value.type !== 'graphic-playback') ||
              typeof value.startMs !== 'number' || typeof value.endMs !== 'number') return undefined;
          return { shot: shot.id, type: value.type, layer: value.layerId, start: value.startMs, end: value.endMs };
        };
        const intervals = resolvedChanges.flatMap(change => {
          const span = interval(change);
          return span ? [{ change, span }] : [];
        });
        for (const [i, left] of intervals.entries()) {
          for (const right of intervals.slice(i + 1)) {
            if ((policy === 'prefer-first' || policy === 'prefer-last') && (blocked.has(left.change) || blocked.has(right.change))) continue;
            const { span: a } = left, { span: b } = right;
            if (a.shot !== b.shot || a.layer !== b.layer || a.type !== b.type || a.end <= b.start || b.end <= a.start) continue;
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
        if (!set.shotIds.includes(action.shotId) || !editor.preview(candidate.project, action.shotId)) {
          return { ok: false, code: 'COMMAND_FAILED', message: 'Select a Shot in this rehearsal and close any existing preview first.' };
        }
        return result({ status: 'previewed', candidateId: candidate.id, version: candidate.version, shotId: action.shotId });
      }
      case 'retain': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        const current = editor.current.project;
        const rebased = applyRehearsalChanges(current, candidate.changes, { requireSemanticBaseline: true, ...set.scopeOptions });
        if (rebased.conflicts.length) return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
        const changes = rehearsalChanges(current, rebased.project, set.shotIds, set.scopeOptions);
        if (!changes.length) return result({ status: 'nothing-to-retain', revision: editor.current.revision });
        const retainedDraft = RehearsalDraftSchema.parse({
          version: 1, id: action.draftId ?? crypto.randomUUID(), projectId: session.projectId, projectSchemaVersion: current.schemaVersion,
          goal: set.goal, label: candidate.label, shotIds: set.shotIds,
          ...(set.scopeOptions.allowSharedDefinitions ? { allowSharedDefinitions: true } : {}),
          ...(set.scopeOptions.allowSharedScenes ? { allowSharedScenes: true } : {}),
          changes,
          source: { candidateId: candidate.id, candidateVersion: candidate.version },
        });
        return result({ status: 'draft-ready', retainedDraft, revision: editor.current.revision });
      }
      case 'confirm': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        const current = editor.current.project;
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
