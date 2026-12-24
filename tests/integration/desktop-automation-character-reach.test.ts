import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { characterReachFixture, walkingReachFixture } from '../helpers/characterReachFixture';
import { FOOT } from '../helpers/seatSupportFixture';

it('previews reach through the same formal command, then saves, reopens and undoes only the chosen instance action', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-reach-'));
  const root = path.join(folder, '伸手.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '伸手取物' });
    const fixture = characterReachFixture({ x: -30, y: 50 });
    await projects.save(root, { ...fixture.project, id: created.project.id });
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const { shotId, ...input } = fixture.input;
    const preview = vi.fn(() => true), sessionId = randomUUID();
    const run = (name: 'character.reach.plan' | 'character.reach.apply') => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name, session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: before.revision, shotId, input, ...(name.endsWith('.plan') && { previewInEditor: true }) },
    }), preview);
    expect(run('character.reach.plan')).toMatchObject({ ok: true, data: { status: 'planned', tier: 'arm', previewed: true } });
    expect(editor.getSnapshot()).toBe(before);
    expect(preview).toHaveBeenCalledOnce();
    expect(run('character.reach.apply')).toMatchObject({ ok: true, data: { status: 'applied', changed: true } });
    expect(run('character.reach.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const after = editor.getSnapshot()!.project;
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, after);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(after.shots);
    expect(fixture.sample(reopened, 6).x).toBeCloseTo(fixture.hand.x - 30, 0);
    expect(fixture.sample(reopened, 6).y).toBeCloseTo(fixture.hand.y + 50, 0);
    expect(fixture.sample(reopened, 6, FOOT)).toEqual(fixture.foot);
    expect(fixture.sample(reopened, 10)).toEqual(fixture.sample(before.project, 10));
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});


it('previews the walk candidate without writing, adopts it once and preserves original blocking on Undo and saved reopen', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-walk-reach-'));
  const root = path.join(folder, '走近.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '走近' });
    const fixture = walkingReachFixture();
    await projects.save(root, { ...fixture.project, id: created.project.id });
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const { shotId, ...input } = fixture.input;
    const preview = vi.fn(() => true), sessionId = randomUUID();
    const run = (name: 'character.reach.plan' | 'character.reach.apply') => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name, session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: before.revision, shotId, input, ...(name.endsWith('.plan') && { previewInEditor: true }) },
    }), preview);
    expect(run('character.reach.plan')).toMatchObject({ ok: true, data: { status: 'planned', tier: 'walk', support: 'unknown', previewed: true } });
    expect(editor.getSnapshot()).toBe(before);
    expect(preview).toHaveBeenCalledOnce();
    expect(run('character.reach.apply')).toMatchObject({ ok: true, data: { status: 'applied', changed: true } });
    expect(run('character.reach.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const after = editor.getSnapshot()!.project;
    expect(after.shots[0]!.timelineEvents.filter(event => event.type === 'move' && event.layerId === fixture.layerId)).toHaveLength(4);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, after);
    editor.clear();
    expect((await projects.openReadOnly(root)).project.shots).toEqual(after.shots);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});
