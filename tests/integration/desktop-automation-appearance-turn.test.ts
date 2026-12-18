import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AppearanceTurnInput } from '../../src/domain/models/appearanceTurn';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { appearanceTurnFixture } from '../helpers/appearanceTurnFixture';

it('Agent preflights a bounded real art switch, retimes both events, and preserves native undo and reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-appearance-turn-'));
  const root = path.join(dir, '转面.pandastage');
  try {
    const service = new ProjectService();
    const created = await service.create(root, { name: '转面' });
    const { project, input, shotId } = appearanceTurnFixture();
    await service.save(root, { ...project, id: created.project.id });
    editor.open(root, (await service.openReadOnly(root)).project);
    const baseline = editor.getSnapshot()!;
    const sessionId = randomUUID(), preview = vi.fn(() => true);
    const run = (name: 'character.appearance-turn.plan' | 'character.appearance-turn.apply',
      values: AppearanceTurnInput, expectedRevision: number) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
        command: { name, shotId, input: values, expectedRevision,
          session: { sessionId, projectId: baseline.project.id, instanceId: editor.getProjectInstanceId() },
          ...(name.endsWith('.plan') && { previewInEditor: true }) },
      }), preview);
    expect(run('character.appearance-turn.plan', { ...input, skinId: undefined }, baseline.revision)).toMatchObject({
      ok: true, data: { status: 'missing-angle' },
    });
    expect(run('character.appearance-turn.plan', input, baseline.revision)).toMatchObject({
      ok: true, data: { status: 'planned', previewed: true },
    });
    expect(editor.getSnapshot()).toBe(baseline);
    const commit = run('character.appearance-turn.apply', input, baseline.revision);
    if (!commit.ok) throw new Error(commit.message);
    expect(commit.data.status).toBe('applied');
    expect(run('character.appearance-turn.apply', input, baseline.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const retime = { ...input, switchFrame: 8, endFrame: 15,
      retime: { oldSwitchFrame: 7, oldEndFrame: 13, switchEventId: String(commit.data.switchEventId), restoreEventId: String(commit.data.restoreEventId) } };
    expect(run('character.appearance-turn.apply', retime, editor.getSnapshot()!.revision)).toMatchObject({ ok: true });
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    expect(editor.undo()).toBe(true);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await service.openReadOnly(root)).project;
    const shot = reopened.shots.find(row => row.id === shotId)!;
    expect(shot.timelineEvents.filter(row => row.type === 'character-skin').map(row => row.startMs))
      .toEqual([frameTimeMs(8), frameTimeMs(15)]);
    expect(shot.layers).toEqual(baseline.project.shots.find(row => row.id === shotId)?.layers);
    expect(reopened.characters).toEqual(baseline.project.characters);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
