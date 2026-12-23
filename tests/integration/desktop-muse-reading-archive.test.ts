import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { createMuseReadingArchive } from '../../src/main/ipc/desktop-muse-reading-archive';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

it('durably continues across chapters, scans bounded directory pages, and returns only selected allowed text or citation through Main', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-reading-'));
  const userData = path.join(directory, 'profile'), root = path.join(directory, '作品.pandastage');
  await mkdir(userData);
  const projects = new ProjectService();
  const created = await projects.create(root, { name: '阅读' });
  editor.open(root, created.project);
  const senderFrame = { routingId: 23 };
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const sender = { id: 23, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const queried = executeDesktopAutomation(request, () => false);
      const result = queried.ok ? { ok: true, data: { ...queried.data, desktopAvailability: {
        hasProject: true, dirty: Boolean(editor.getSnapshot()?.dirty), paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      } } } : queried;
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: 'test',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const wire = await desktopAutomationSocket(path.join(userData, (await readdir(userData)).find(name => name.startsWith('desktop-automation-'))!));
    const run = (...args: Parameters<typeof wire>) => wire(...args).catch((error: { stdout?: string }) => {
      if (typeof error.stdout !== 'string') throw error;
      return JSON.parse(error.stdout);
    });
    const workId = randomUUID(), title = '获准小样';
    const scope = () => ({ workId, version: 'v1', expectedRevision: editor.getSnapshot()!.revision,
      session: { sessionId, projectId: editor.getSnapshot()!.project.id, instanceId: editor.getProjectInstanceId()! } });
    const sessionId = (await run('session.info', {})).data.sessionId;
    const at = (chapter: string, start: number, end: number) => ({ volume: '卷一', chapter, scene: '表铺', start, end });
    const a = { retain: 'excerpt', authorized: true, at: at('第一章', 1, 4), text: '刻痕😀在' };
    const b = { retain: 'citation', authorized: true, at: at('第十二章', 5, 8), citation: '许可引用：第12章位置5–8' };
    const c = { retain: 'excerpt', authorized: true, at: at('第三十五章', 9, 11), text: '见旧表' };
    const append = (expectedRevision: number, segment: unknown) => run('source.archive', {
      ...scope(), action: { kind: 'append', expectedRevision, title, segment },
    });
    const initial = editor.getSnapshot()!;
    expect(await run('source.archive', { ...scope(), action: { kind: 'list' } })).toMatchObject({ ok: true, data: { count: 0, beyondReadThrough: 'unknown' } });
    expect(await append(0, a)).toMatchObject({ ok: true, data: { revision: 1, readThrough: a.at } });
    expect(await append(0, a)).toMatchObject({ ok: false });
    expect(await append(1, { ...b, at: at('跳段', 7, 8) })).toMatchObject({ ok: false });
    expect(await append(1, { retain: 'excerpt', authorized: true, at: at('截断', 5, 5), text: String.fromCharCode(0xd83d) })).toMatchObject({ ok: false });
    expect(await append(1, { ...b, text: '不该保留的受限原文' })).toMatchObject({ ok: false });
    const workbench = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
    const appendB = await workbench({ sender, senderFrame }, { name: 'source.archive', ...scope(), action: { kind: 'append', expectedRevision: 1, title, segment: b } });
    expect(appendB).toMatchObject({ ok: true, data: { readThrough: b.at } });
    expect(await append(2, c)).toMatchObject({ ok: true, data: { revision: 3, readThrough: c.at, beyondReadThrough: 'unknown' } });
    expect(editor.getSnapshot()).toBe(initial);
    const first = await run('source.archive', { ...scope(), action: { kind: 'list', offset: 0, limit: 2 } });
    expect(first).toMatchObject({ ok: true, data: { rows: [{ key: 'segment-1' }, { key: 'segment-5' }], nextOffset: 2 } });
    expect(JSON.stringify(first)).not.toContain(a.text);
    expect(JSON.stringify(first)).not.toContain(b.citation);
    const search = await run('source.archive', { ...scope(), action: { kind: 'list', offset: 2, search: '旧表' } });
    expect(search).toMatchObject({ ok: true, data: { rows: [{ key: 'segment-9' }], nextOffset: null } });
    expect(JSON.stringify(search)).not.toContain(c.text);
    const selected = await run('source.archive', { ...scope(), action: { kind: 'select', keys: ['segment-5', 'segment-9'] } });
    expect(selected).toMatchObject({ ok: true, data: { excerpts: [{ key: 'segment-9', text: c.text }],
      citations: [{ key: 'segment-5', citation: b.citation }], readThrough: c.at } });
    expect(JSON.stringify(selected)).not.toContain(a.text);
    expect(await run('source.archive', { ...scope(), version: 'v2', action: { kind: 'list' } })).toMatchObject({ ok: true, data: { count: 0 } });
    expect(await run('source.archive', { ...scope(), action: { kind: 'select', keys: ['segment-999'] } })).toMatchObject({ ok: false });
    editor.open(root, (await projects.openReadOnly(root)).project);
    expect(await run('source.archive', { ...scope(), action: { kind: 'select', keys: ['segment-1'] } })).toMatchObject({
      ok: true, data: { excerpts: [{ key: 'segment-1', text: a.text }] },
    });
    const stale = scope();
    const otherRoot = path.join(directory, '同号副本.pandastage');
    await projects.create(otherRoot, { name: '副本' });
    editor.open(otherRoot, { ...created.project });
    expect(await run('source.archive', { ...stale, action: { kind: 'list' } })).toMatchObject({ ok: false });
    expect(await run('source.archive', { ...scope(), action: { kind: 'list' } })).toMatchObject({ ok: true, data: { count: 0 } });
    // A versioned segment never silently adapts replaced bytes.
    const dir = path.join(userData, 'muse-reading', (await readdir(path.join(userData, 'muse-reading')))[0]!);
    const file = path.join(dir, (await readdir(dir)).find(name => name.startsWith('segment-1-'))!);
    const saved = await readFile(file);
    await writeFile(file, JSON.stringify({ ...a, text: '替换😀了' }));
    editor.open(root, (await projects.openReadOnly(root)).project);
    expect(await run('source.archive', { ...scope(), action: { kind: 'select', keys: ['segment-1'] } })).toMatchObject({ ok: false });
    await writeFile(file, saved);
  } finally { close(); editor.clear(); await rm(directory, { recursive: true, force: true }); }
});

it('does not publish a reading boundary after a stale prepublication guard and rejects oversized selected evidence', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-reading-atomic-'));
  try {
    const archive = createMuseReadingArchive(directory);
    const scope = { root: realpathSync.native(directory), projectId: randomUUID(), workId: randomUUID(), version: 'v1' };
    const other = path.join(directory, 'other'); await mkdir(other);
    const alias = path.join(directory, 'alias'); await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(archive({ ...scope, root: alias }, { kind: 'list', offset: 0, limit: 16 }, async () => true)).rejects.toThrow('目录身份');
    const chapter = '长篇';
    const make = (start: number) => ({ retain: 'excerpt' as const, authorized: true as const,
      at: { chapter, start, end: start + 4999 }, text: '字'.repeat(5000) });
    let checks = 0;
    await expect(archive(scope, { kind: 'append', expectedRevision: 0, title: '长篇', segment: make(1) },
      async () => ++checks < 3)).rejects.toThrow('工程或读取会话');
    expect(await archive(scope, { kind: 'list', offset: 0, limit: 16 }, async () => true)).toMatchObject({ count: 0 });
    for (let index = 0; index < 6; index++) await archive(scope, {
      kind: 'append', expectedRevision: index, title: '长篇', segment: make(index * 5000 + 1),
    }, async () => true);
    await expect(archive(scope, { kind: 'select', keys: Array.from({ length: 6 }, (_, index) => 'segment-' + (index * 5000 + 1)) },
      async () => true)).rejects.toThrow('75000');
    const selected = await archive(scope, { kind: 'select', keys: ['segment-25001'] }, async () => true);
    expect(selected).toMatchObject({ excerpts: [{ key: 'segment-25001', text: '字'.repeat(5000) }], readThrough: { end: 30000 } });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
