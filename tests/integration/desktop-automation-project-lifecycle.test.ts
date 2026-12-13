import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectSessionController } from '../../src/renderer/features/recovery/ProjectSessionController';
import { executeDesktopProjectLifecycle, type DesktopProjectLifecycle } from '../../src/renderer/shell/desktopAutomationLifecycle';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

it('creates and switches real project directories through the shared session guard', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'Panda Animator 项目 '));
  const service = new ProjectService();
  const sessionId = randomUUID();
  const store = editorProjectStore;
  const save = vi.fn(service.save.bind(service));
  const controller = new ProjectSessionController({
    open: async (root) => ({ ok: true, value: await service.open(root) }),
    openRecent: async () => { throw new Error('Unexpected recent action'); },
    track: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    detect: async () => ({ ok: true, candidate: null }),
    confirmSwitch: async ({ choice, projectRoot, project, revision }) => {
      if (choice !== 'save') throw new Error('Expected explicit save');
      await save(projectRoot, project, revision);
      return { outcome: 'saved' };
    },
  }, store);
  const actions: DesktopProjectLifecycle = {
    create: async (parentDirectory, projectName) => {
      const doc = await service.createAt(parentDirectory, projectName, { name: projectName });
      return { ok: true, projectRoot: doc.projectRoot };
    },
    open: async (root, choice, check) => {
      await controller.switchProject(root, { check, ...(choice === 'cancel' ? {} : { choice }) });
      return true;
    },
    close: async (_choice, check) => {
      await controller.closeProject(check);
      return true;
    },
  };
  const send = (wire: Record<string, unknown>) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId,
      appVersion: '0.1.0', deadlineMs: Date.now() + 3000, command: { sessionId, ...wire } });
    const { command } = request;
    if (command.name !== 'project.create' && command.name !== 'project.open' && command.name !== 'project.close') throw new Error();
    return executeDesktopProjectLifecycle(request, command, actions, () => true);
  };
  const expected = () => {
    const current = store.getSnapshot()!;
    return { projectId: current.project.id, instanceId: store.getProjectInstanceId(), revision: current.revision };
  };
  try {
    const created = await send({ name: 'project.create', expected: null, parentDirectory: directory, projectName: '开场 第一幕' });
    if (!created.ok) throw new Error(created.message);
    expect(created.data).toMatchObject({ changed: true });
    const first = store.getSnapshot()!.projectRoot;
    store.editProjectWithResult(project => ({ project: { ...project, name: '画完的第一幕' }, value: null }), '改名');
    const dirtyIdentity = expected();
    const next = await service.createAt(directory, '第二幕', { name: '第二幕' });
    await expect(send({ name: 'project.open', expected: dirtyIdentity, projectRoot: next.projectRoot }))
      .resolves.toMatchObject({ ok: false, code: 'UNSAVED_CHANGES' });
    expect(store.getSnapshot()?.projectRoot).toBe(first);
    await expect(send({ name: 'project.open', expected: dirtyIdentity, projectRoot: next.projectRoot, onDirty: 'save' }))
      .resolves.toMatchObject({ ok: true, data: { changed: true } });
    expect(save).toHaveBeenCalledTimes(1);
    expect((await service.open(first)).project.name).toBe('画完的第一幕');
    expect(store.getSnapshot()?.project.id).toBe(next.project.id);
    await expect(send({ name: 'project.close', expected: dirtyIdentity })).resolves.toMatchObject({ ok: false, code: 'STALE_SESSION' });
    await expect(send({ name: 'project.close', expected: expected() })).resolves.toMatchObject({ ok: true, data: { project: null } });
    expect(store.getSnapshot()).toBeNull();
  } finally {
    await controller.dispose();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
