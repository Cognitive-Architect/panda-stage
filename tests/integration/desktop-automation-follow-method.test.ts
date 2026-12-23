import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { readFollowMethodLibrary } from '../../src/domain/services/FollowMethodLibrary';
import type { RehearsalFollowMethod } from '../../src/domain/models/rehearsalFollowMethod';

it('persists separate proposal, trial approval, explicit activation and old method restoration without changing the performance', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-follow-method-'));
  const root = path.join(folder, 'method.pandastage');
  const projects = new ProjectService();
  const method: RehearsalFollowMethod = { version: 1, kind: 'three-view-foot-follow', widthRatio: .4, heightRatio: .5 };
  try {
    const created = await projects.create(root, { name: '排练方法' });
    editor.open(root, created.project);
    const run = (action: unknown, revision = editor.getSnapshot()!.revision) => {
      const sessionId = randomUUID();
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
        command: { name: 'rehearsal.follow-method', session: {
          sessionId, projectId: editor.getSnapshot()!.project.id, instanceId: editor.getProjectInstanceId()!,
        }, expectedRevision: revision, action },
      }), () => false);
    };
    const shots = editor.getSnapshot()!.project.shots;
    const propose = { kind: 'propose', method, condition: '三版同镜支撑脚', occludedAdvice: '先手标遮挡帧' };
    expect(run({ kind: 'list' })).toMatchObject({ ok: true, data: { library: null } });
    expect(run(propose)).toMatchObject({ ok: true, data: { library: { proposal: { method, trialApproved: false } } } });
    let library = readFollowMethodLibrary(editor.getSnapshot()!.project)!;
    const first = library.proposal!.id;
    const beforeApproval = editor.getSnapshot()!;
    expect(run({ kind: 'activate', proposalId: first })).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(beforeApproval);
    expect(run({ kind: 'approve-trial', proposalId: first })).toMatchObject({ ok: true });
    library = readFollowMethodLibrary(editor.getSnapshot()!.project)!;
    expect(library.active).toBeUndefined();
    expect(library.proposal!.trialApproved).toBe(true);
    expect(run({ kind: 'activate', proposalId: first }, beforeApproval.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(run({ kind: 'activate', proposalId: first })).toMatchObject({ ok: true });
    expect(run({ ...propose, method: { ...method, widthRatio: .6 }, condition: '换演员后再核对' })).toMatchObject({ ok: true });
    library = readFollowMethodLibrary(editor.getSnapshot()!.project)!;
    expect(library.active?.id).toBe(first);
    const second = library.proposal!.id;
    expect(run({ kind: 'approve-trial', proposalId: second })).toMatchObject({ ok: true });
    expect(run({ kind: 'activate', proposalId: second })).toMatchObject({ ok: true });
    expect(editor.getSnapshot()!.project.shots).toEqual(shots);
    await projects.save(root, editor.getSnapshot()!.project);
    const reopened = (await projects.openReadOnly(root)).project;
    editor.open(root, reopened);
    expect(readFollowMethodLibrary(reopened)).toMatchObject({ active: { id: second }, previous: { id: first } });
    expect(run({ kind: 'restore', previousId: first })).toMatchObject({ ok: true });
    expect(readFollowMethodLibrary(editor.getSnapshot()!.project)).toMatchObject({ active: { id: first }, previous: { id: second } });
    expect(run({ kind: 'disable', activeId: first })).toMatchObject({ ok: true });
    expect(readFollowMethodLibrary(editor.getSnapshot()!.project)).toMatchObject({ paused: { id: first }, previous: { id: second } });
    expect(run({ kind: 'resume', pausedId: first })).toMatchObject({ ok: true });
    expect(readFollowMethodLibrary(editor.getSnapshot()!.project)).toMatchObject({ active: { id: first }, previous: { id: second } });
    expect(editor.undo()).toBe(true);
    expect(editor.undo()).toBe(true);
    const active = editor.getSnapshot()!.project;
    expect(editor.undo()).toBe(true);
    expect(readFollowMethodLibrary(editor.getSnapshot()!.project)?.active?.id).toBe(second);
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(active);
    // A project copy cannot silently acquire the first project's active method.
    editor.open(path.join(folder, 'copy.pandastage'), { ...active, id: randomUUID() });
    expect(run({ kind: 'list' })).toMatchObject({ ok: true, data: { library: null } });
    expect(run({ kind: 'disable', activeId: first })).toMatchObject({ ok: false });
    expect(editor.getSnapshot()!.project.shots).toEqual(shots);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});
