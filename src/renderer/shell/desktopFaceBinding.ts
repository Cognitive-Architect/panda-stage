import type { CharacterPart, Project } from '../../domain';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { facePartImageId, measureFaceBindingImages, type FaceImageBounds } from '../features/characters/faceBindingImageBounds';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Command = DesktopAutomationRendererRequest['command'];
type Step = Extract<Command, { name: 'character.definition.edit' }> |
  Extract<Command, { name: 'batch' | 'sequence' }>['operations'][number] |
  Extract<Extract<Command, { name: 'rehearsal' }>['action'], { kind: 'start' }>['variants'][number]['operations'][number];

export type MeasuredEditRequest = DesktopAutomationRendererRequest & { readonly faceImageBounds?: FaceImageBounds };

// Each rehearsal option starts from its own copy of the original sources.
// The actual edit still resolves the final Asset ID, including after Undo.
function collectImageIds(project: Project, steps: readonly Step[], ids: Set<string>): void {
  if (!steps.some(s => s.name === 'character.definition.edit' && s.edit.kind === 'face.binding' && s.edit.binding)) return;
  const byActor = new Map<string, Map<string, string | undefined>>();
  const images = (parts: readonly CharacterPart[]) => new Map(parts.map(p => [p.partId, facePartImageId(p)]));
  for (const step of steps) {
    if (step.name === 'character.parts.create' && 'as' in step && step.as) {
      byActor.set('ref:' + step.as, images(step.parts));
    }
    if (step.name !== 'character.definition.edit') continue;
    const { characterId, edit } = step;
    const key = typeof characterId === 'string' ? characterId : 'ref:' + characterId.ref;
    let parts = byActor.get(key);
    if (!parts) {
      const actor = project.characters.find(c => c.id === characterId);
      if (actor?.mode !== 'adaptive-parts') continue;
      parts = images(actor.parts);
      byActor.set(key, parts);
    }
    if (edit.kind === 'part.add') parts.set(edit.part.partId, facePartImageId(edit.part));
    if (edit.kind === 'part.source') parts.set(edit.partId, edit.source.kind === 'image' ? edit.source.assetId : undefined);
    if (edit.kind === 'face.binding' && edit.binding) {
      for (const member of [edit.binding.targetPartId, ...(edit.binding.replacePartIds ?? [])]) {
        const id = parts.get(member);
        if (id) ids.add(id);
      }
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
  if (command.name === 'rehearsal') {
    const { action } = command;
    if (action.kind !== 'start' || action.expectedRevision !== snapshot.revision) return;
    for (const { operations } of action.variants) collectImageIds(snapshot.project, operations, ids);
  } else {
    if (command.expectedRevision !== snapshot.revision) return;
    collectImageIds(snapshot.project, command.name === 'character.definition.edit' ? [command] : command.operations, ids);
  }
  if (!ids.size) return;
  const bounds = measureFaceBindingImages(snapshot, ids, undefined, Math.min(remaining, 3000));
  return Promise.resolve(bounds).then(faceImageBounds => {
    if (!canCommit()) return { ok: false, code: 'PAUSED', message: 'Desktop edit interrupted. Read state again.' };
    if (editorProjectStore.getSnapshot() !== snapshot) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'Project changed. Read its revision again.' };
    }
    return execute({ ...request, faceImageBounds });
  });
}
