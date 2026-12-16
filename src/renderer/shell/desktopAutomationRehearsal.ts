import { ProjectSchema } from '../../domain';
import { RehearsalDraftSchema, type RehearsalDraft } from '../../shared/desktop-automation-rehearsal-api';
import { applyDesktopReusableResource } from './desktopAutomationReusableResource';
import { prepareDirectorReview } from './desktopAutomationDirector';
import type { Project } from '../../domain/models/project';
import { applyRehearsalChanges, rehearsalChanges, type RehearsalChange } from '../../domain/services/RehearsalChanges';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
type Action = Command['action'];
type Variant = Extract<Action, { kind: 'derive' }>['variant'];
type Candidate = { id: string; label: string; version: number; parentIds: string[]; project: Project; changes: RehearsalChange[]; cost: number };
type Set = { id: string; goal: string; shotIds: string[]; base: Project; revision: number; candidates: Map<string, Candidate> };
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
function summary(candidate: Candidate) {
  return { id: candidate.id, version: candidate.version, label: candidate.label, parentIds: candidate.parentIds,
    changed: candidate.changes.length, paths: candidate.changes.map(change => change.path) };
}

export function executeDesktopRehearsal({ session, action }: Command, editor: Editor): DesktopAutomationResult {
  if (boundProject?.projectId !== session.projectId || boundProject?.instanceId !== session.instanceId || boundProject?.sessionId !== session.sessionId) {
    sets.clear();
    boundProject = session;
  }

  function makeCandidate(set: Set, label: string, project: Project, parents: Candidate[]) {
    const changes = rehearsalChanges(set.base, project, set.shotIds);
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
      const set: Set = { id: crypto.randomUUID(), goal: action.goal, shotIds: action.shotIds, base: editor.current.project,
        revision: editor.current.revision, candidates: new Map() };
      const candidates = action.variants.map(variant => summary(build(set, variant)));
      sets.set(set.id, set);
      return result({ setId: set.id, revision: set.revision, candidates });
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
      const changes = draft.changes.map(change => ({ ...change, before: change.before, after: change.after }));
      const rebased = applyRehearsalChanges(editor.current.project, changes, { requireSemanticBaseline: true });
      if (rebased.conflicts.length) return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
      if (rebased.project === editor.current.project) return result({ status: 'already-present', draftId: draft.id, revision: editor.current.revision });
      // Validate the authored data through the native Project schema, without installing it in the Editor.
      const verifiedProject = ProjectSchema.parse(rebased.project);
      const set: Set = { id: crypto.randomUUID(), goal: draft.goal, shotIds: draft.shotIds,
        revision: editor.current.revision, base: editor.current.project, candidates: new Map() };
      const candidate = makeCandidate(set, draft.label, verifiedProject, []);
      candidate.parentIds = [draft.source.candidateId];
      candidate.version = draft.source.candidateVersion + 1;
      sets.set(set.id, set);
      return result({ status: 'resumed', draftId: draft.id, setId: set.id, revision: set.revision, candidate: summary(candidate) });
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
        return result({ setId: set.id, candidate: summary(build(set, action.variant, find(action.candidateId))) });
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
            return { ...summary(candidate), ...(action.includeValues ? { details, omittedDetailCount: candidate.changes.length - details.length } : {}) };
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
        const changes = action.picks.flatMap((pick, i) => pick.paths.map(path => {
          const match = parents[i]!.changes.find(change => JSON.stringify(change.path) === JSON.stringify(path));
          if (!match) throw new Error('Choose an actual change path from the candidate comparison receipt.');
          return match;
        }));
        const combined = applyRehearsalChanges(set.base, changes);
        if (combined.conflicts.length) return result({ status: 'conflict', conflicts: combined.conflicts });
        return result({ setId: set.id, candidate: summary(makeCandidate(set, action.label, combined.project, parents)) });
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
        const rebased = applyRehearsalChanges(current, candidate.changes, { requireSemanticBaseline: true });
        if (rebased.conflicts.length) return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
        const changes = rehearsalChanges(current, rebased.project, set.shotIds);
        if (!changes.length) return result({ status: 'nothing-to-retain', revision: editor.current.revision });
        const retainedDraft = RehearsalDraftSchema.parse({
          version: 1, id: action.draftId ?? crypto.randomUUID(), projectId: session.projectId, projectSchemaVersion: current.schemaVersion,
          goal: set.goal, label: candidate.label, shotIds: set.shotIds, changes,
          source: { candidateId: candidate.id, candidateVersion: candidate.version },
        });
        return result({ status: 'draft-ready', retainedDraft, revision: editor.current.revision });
      }
      case 'confirm': {
        if (action.expectedRevision !== editor.current.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'Read the current Project revision.' };
        const candidate = find(action.candidateId);
        const rebased = applyRehearsalChanges(editor.current.project, candidate.changes);
        if (rebased.conflicts.length) return result({ status: 'conflict', conflicts: rebased.conflicts, revision: editor.current.revision });
        const directorReceipt = action.directorNote && rebased.project !== editor.current.project
          ? prepareDirectorReview(editor.current.project, rebased.project, set.shotIds, action.directorNote)
          : undefined;
        const revision = rebased.project === editor.current.project ? editor.current.revision : editor.commit(rebased.project);
        return result({ status: 'confirmed', candidateId: candidate.id, revision, changed: revision !== editor.current.revision,
          ...(directorReceipt && revision !== editor.current.revision ? { directorReceipt } : {}) });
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
