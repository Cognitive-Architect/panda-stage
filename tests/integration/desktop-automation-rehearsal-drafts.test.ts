import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { ShotService } from '../../src/domain/services/ShotService';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

it('explicitly keeps a native Project draft across a server restart without exposing or editing the Project', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rehearsal-draft-wire-'));
  const root = path.join(dir, 'story.pandastage');
  const copy = path.join(dir, 'copy.pandastage');
  const projects = new ProjectService();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 2 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  let close: () => void = () => undefined;
  const connect = async () => {
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    return desktopAutomationSocket(path.join(dir, file));
  };
  try {
    const initial = await projects.create(root, { name: '原始工程' });
    const project = new ShotService().create(initial.project, { name: '原镜头', durationMs: 3000 });
    const shotId = project.shots[0]!.id;
    await projects.save(root, project);
    const documentFile = path.join(root, 'project.json');
    const saved = await readFile(documentFile);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    let run = await connect();
    const readState = async () => (await run('query', { target: { kind: 'project' } })).data;
    const submit = async (action: object) => {
      const { session, revision } = await readState();
      return (await run('rehearsal', { session, action: { ...action, expectedRevision: revision } })).data;
    };
    const begin = await submit({ kind: 'start', goal: '保留一个草稿', shotIds: [shotId], variants: [
      { label: '备选标题', operations: [{ name: 'shot.rename', shotId, title: '候选镜头' },
        { name: 'camera.edit', shotId, edit: { kind: 'mode', mode: 'manual' } }] },
      { label: '不兼容备选', operations: [{ name: 'shot.rename', shotId, title: '另一标题' }] },
    ] });
    const draftId = randomUUID();
    const retain = { kind: 'retain', setId: begin.setId, candidateId: begin.candidates[0].id, draftId };
    const { session, revision } = await readState();
    const descriptor = JSON.parse(await readFile(path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!), 'utf8'));
    // Lose the first reply deliberately: drain bytes without decoding/revealing the receipt.
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: descriptor.port });
      socket.setTimeout(3000, () => socket.destroy(new Error('Draft wire request timed out')));
      socket.once('error', reject);
      socket.once('connect', () => socket.write(JSON.stringify({ protocol: descriptor.protocol, credential: descriptor.credential,
        command: { name: 'rehearsal', session, action: { ...retain, expectedRevision: revision } } }) + '\n'));
      socket.once('end', resolve);
      socket.resume();
    });
    const draftsDirectory = path.join(dir, 'rehearsal-drafts');
    const [draftScope] = await readdir(draftsDirectory);
    const storedFile = path.join(draftsDirectory, draftScope!, draftId + '.json');
    const stored = JSON.parse(await readFile(storedFile, 'utf8'));
    expect(stored.changes).toEqual(expect.arrayContaining([expect.objectContaining({ before: '原镜头', after: '候选镜头' })]));
    const storedCamera = stored.changes.find((change: { path: Array<{ field?: string }> }) => change.path.some(part => part.field === 'camera'));
    expect(storedCamera).toMatchObject({ after: { mode: 'manual' } });
    expect(storedCamera).not.toHaveProperty('before');
    expect(stored).not.toHaveProperty('project');
    expect(stored).not.toHaveProperty('assets');

    const retained = await submit(retain);
    expect(retained).toMatchObject({ status: 'retained', draftId, revision: begin.revision, reused: true });
    expect(retained).not.toHaveProperty('retainedDraft');
    await expect(submit({ ...retain, candidateId: begin.candidates[1].id })).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(await readdir(path.dirname(storedFile))).toEqual([draftId + '.json']);
    expect(JSON.parse(await readFile(storedFile, 'utf8'))).toEqual(stored);
    const oldClient = await submit({ kind: 'retain', setId: begin.setId, candidateId: begin.candidates[1].id });
    expect(oldClient).toMatchObject({ status: 'retained', draftId: expect.any(String), reused: false });
    await submit({ kind: 'discard-draft', draftId: oldClient.draftId });
    expect(await readFile(documentFile)).toEqual(saved);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    // Same Project UUID copied elsewhere may not borrow the draft. Restart the server
    // so the success path also proves that neither renderer session nor memory is sufficient.
    close();
    await cp(root, copy, { recursive: true });
    editorProjectStore.open(copy, (await projects.openReadOnly(copy)).project);
    run = await connect();
    await expect(submit({ kind: 'resume', draftId: retained.draftId })).rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });

    const later = { ...project, name: '保留后来人工编辑' };
    await projects.save(root, later);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const resumed = await submit({ kind: 'resume', draftId: retained.draftId });
    expect(resumed).toMatchObject({ status: 'resumed', candidate: { version: 2, parentIds: [begin.candidates[0].id] } });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('原镜头');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(shot => ({ ...shot, name: '不同的人工精修' })) }), '人工编辑');
    expect(await submit({ kind: 'resume', draftId: retained.draftId })).toMatchObject({ status: 'conflict' });
    expect(editorProjectStore.undo()).toBe(true);
    expect(await submit({ kind: 'confirm', setId: resumed.setId, candidateId: resumed.candidate.id })).toMatchObject({ status: 'confirmed', changed: true });
    expect(editorProjectStore.getSnapshot()!.project).toMatchObject({ name: later.name, shots: [{ name: '候选镜头', camera: { mode: 'manual' } }] });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('原镜头');

    expect(await submit({ kind: 'discard-draft', draftId: retained.draftId })).toMatchObject({ status: 'discarded' });
    await expect(submit({ kind: 'resume', draftId: retained.draftId })).rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });
  } finally {
    close();
    await rm(dir, { force: true, recursive: true });
  }
}, 10_000);
