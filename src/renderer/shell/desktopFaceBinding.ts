import type { CharacterPart, Project } from '../../domain';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { facePartImageId, measureFaceBindingImages, type FaceImageBounds } from '../features/characters/faceBindingImageBounds';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { readRehearsalDerivationSource } from './desktopAutomationRehearsal';

type Command = DesktopAutomationRendererRequest['command'];
type Step = Extract<Command, { name: 'character.definition.edit' }> |
  Extract<Command, { name: 'batch' | 'sequence' }>['operations'][number] |
  Extract<Extract<Command, { name: 'rehearsal' }>['action'], { kind: 'start' }>['variants'][number]['operations'][number];

export type MeasuredEditRequest = DesktopAutomationRendererRequest & { readonly faceImageBounds?: FaceImageBounds };

// A sequence may undo a swap or continue after a failed step. Keep each
// possible original for the selected members and resolve by actual ID at use.
function collectImageIds(project: Project, steps: readonly Step[], ids: Set<string>): void {
  const selected = new Map<string, Set<string>>();
  const actorKey = (id: string | { ref: string }) => typeof id === 'string' ? id : 'ref:' + id.ref;
  for (const step of steps) {
    if (step.name !== 'character.definition.edit' || step.edit.kind !== 'face.binding' || !step.edit.binding) continue;
    const key = actorKey(step.characterId);
    const parts = selected.get(key) ?? new Set<string>();
    parts.add(step.edit.binding.targetPartId);
    for (const id of step.edit.binding.replacePartIds ?? []) parts.add(id);
    selected.set(key, parts);
  }
  if (!selected.size) return;
  const include = (key: string, part: CharacterPart) => {
    if (!selected.get(key)?.has(part.partId)) return;
    const id = facePartImageId(part);
    if (id) ids.add(id);
  };
  const originals = (base: Project) => {
    for (const actor of base.characters) {
      if (actor.mode === 'adaptive-parts' && selected.has(actor.id)) actor.parts.forEach(p => include(actor.id, p));
    }
  };
  originals(project);
  let undoDepth = 0;
  for (const step of steps) {
    if (step.name === 'undo') {
      const restored = editorProjectStore.history.projectBeforeUndo(++undoDepth);
      if (restored?.id === project.id) originals(restored);
    }
    if (step.name === 'character.parts.create' && 'as' in step && step.as) {
      const key = actorKey({ ref: step.as });
      step.parts.forEach(p => include(key, p));
    }
    if (step.name !== 'character.definition.edit') continue;
    const key = actorKey(step.characterId), { edit } = step;
    if (edit.kind === 'part.add') include(key, edit.part);
    if (edit.kind === 'part.source' && edit.source.kind === 'image' && selected.get(key)?.has(edit.partId)) {
      ids.add(edit.source.assetId);
    }
  }
}

/** Renderer-only measurements. Leave the public command, candidate plans
 * and synchronous transaction (including Undo and batch receipts) intact. */
export function prepareDesktopFaceBinding(
  request: DesktopAutomationRendererRequest,
  canCommit: () => boolean,
  execute: (prepared: MeasuredEditRequest) => DesktopAutomationResult,
): Promise<DesktopAutomationResult> | undefined {
  const { command } = request;
  if (command.name !== 'character.definition.edit' && command.name !== 'batch' && command.name !== 'sequence' &&
      command.name !== 'rehearsal') return;
  const snapshot = editorProjectStore.getSnapshot();
  const remaining = request.deadlineMs - Date.now();
  if (!snapshot || remaining <= 0 || command.session.sessionId !== request.sessionId ||
    command.session.projectId !== snapshot.project.id || command.session.instanceId !== editorProjectStore.getProjectInstanceId()) return;
  const ids = new Set<string>();
  let source = snapshot.project;
  if (command.name === 'rehearsal') {
    const { action } = command;
    if (action.kind === 'derive') {
      const parent = readRehearsalDerivationSource(command.session, action);
      if (!parent) return;
      source = parent;
      collectImageIds(parent, action.variant.operations, ids);
    } else {
      if (action.kind !== 'start' || action.expectedRevision !== snapshot.revision) return;
      for (const { operations } of action.variants) collectImageIds(snapshot.project, operations, ids);
    }
  } else {
    if (command.expectedRevision !== snapshot.revision) return;
    collectImageIds(snapshot.project, command.name === 'character.definition.edit' ? [command] : command.operations, ids);
  }
  if (!ids.size) return;
  const bounds = measureFaceBindingImages({ ...snapshot, project: source }, ids, undefined, Math.min(remaining, 3000));
  return Promise.resolve(bounds).then(faceImageBounds => {
    if (!canCommit()) return { ok: false, code: 'PAUSED', message: 'Desktop edit interrupted. Read state again.' };
    if (editorProjectStore.getSnapshot() !== snapshot ||
        (command.name === 'rehearsal' && command.action.kind === 'derive' &&
         readRehearsalDerivationSource(command.session, command.action) !== source)) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'Project changed. Read its revision again.' };
    }
    return execute({ ...request, faceImageBounds });
  });
}
