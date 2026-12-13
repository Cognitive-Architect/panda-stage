import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { editorProjectStore } from '../stores/EditorProjectStore';

export type LifecycleCommand = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'project.create' | 'project.open' | 'project.close';
}>;
type DirtyChoice = 'cancel' | 'save' | 'discard';
export interface DesktopProjectLifecycle {
  begin?: () => () => void;
  create(parentDirectory: string, projectName: string): Promise<
    { ok: true; projectRoot: string } | { ok: false; message: string }>;
  open(projectRoot: string, onDirty: DirtyChoice, check: () => void): Promise<boolean>;
  close(onDirty: DirtyChoice, check: () => void): Promise<boolean>;
}

/** A CLI lifecycle decision belongs to the exact editor instance/revision it observed. */
export async function executeDesktopProjectLifecycle(
  request: DesktopAutomationRendererRequest,
  command: LifecycleCommand,
  actions: DesktopProjectLifecycle,
  canStart: () => boolean,
  stillAllowed: () => boolean = () => true,
): Promise<DesktopAutomationResult> {
  const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult =>
    ({ ok: false, code, message });
  if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The desktop command expired.');
  if (command.sessionId !== request.sessionId) return fail('STALE_SESSION', 'Read the current desktop session.');
  if (!canStart()) return fail('UNAVAILABLE', 'The desktop is not ready for a project change.');
  const current = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (current?.project.id !== command.expected?.projectId || (current && instanceId !== command.expected?.instanceId)) {
    return fail('STALE_SESSION', 'The original Project session is no longer active. Query the active Project again.');
  }
  if (current?.revision !== command.expected?.revision) return fail('REVISION_CONFLICT', 'Project changed. Read its revision again.');
  if (!current && command.name === 'project.close') return { ok: true, data: { changed: false, project: null } };
  const onDirty = command.onDirty ?? 'cancel';
  if (current?.dirty && onDirty === 'cancel') return fail('UNSAVED_CHANGES', 'The Project has unsaved changes. Select save or discard explicitly.');
  const check = () => {
    const latest = editorProjectStore.getSnapshot();
    if (!stillAllowed() || Date.now() >= request.deadlineMs || latest?.revision !== current?.revision ||
        latest?.project.id !== current?.project.id || editorProjectStore.getProjectInstanceId() !== instanceId) {
      throw new Error('The Project or request changed during the operation. Query the editor before retrying.');
    }
  };
  let createdRoot: string | undefined;
  const failAfterCreate = (code: 'UNAVAILABLE' | 'COMMAND_FAILED', message: string): DesktopAutomationResult => {
    if (createdRoot === undefined) return fail(code, message);
    const opened = editorProjectStore.getSnapshot()?.projectRoot === createdRoot;
    return {
      ok: false, code,
      message: opened ? `Project created and now open at ${createdRoot}. ${message}`
        : `Project created at ${createdRoot} but not opened. ${message}`,
      partial: { kind: 'project.create', created: true, opened, createdRoot },
    };
  };
  const finish = actions.begin?.();
  try {
    if (command.name === 'project.create') {
      const created = await actions.create(command.parentDirectory, command.projectName);
      if (!created.ok) return fail('COMMAND_FAILED', created.message);
      createdRoot = created.projectRoot;
      check();
    }
    const done = command.name === 'project.close' ? await actions.close(onDirty, check)
      : await actions.open(createdRoot ?? (command.name === 'project.open' ? command.projectRoot : ''), onDirty, check);
    if (!done) return failAfterCreate('UNAVAILABLE',
      'The editor declined the project change. Read the current session before retrying.');
    const next = editorProjectStore.getSnapshot();
    return { ok: true, data: { changed: instanceId !== editorProjectStore.getProjectInstanceId(),
      ...(createdRoot ? { createdRoot } : {}), project: next ? { id: next.project.id, root: next.projectRoot,
        instanceId: editorProjectStore.getProjectInstanceId(), revision: next.revision, dirty: next.dirty } : null } };
  } catch (error) {
    return failAfterCreate('COMMAND_FAILED',
      error instanceof Error ? error.message : 'Project operation failed. Read the current editor state.');
  } finally {
    finish?.();
  }
}
