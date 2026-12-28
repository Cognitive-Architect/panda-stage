import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { crowdReactionFixture } from '../helpers/crowdReactionFixture';
import { crowdMembers } from '../../src/domain/actions/crowd-reaction';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';

it('uses the guarded native automation edit, locally extracts a member after real save/reopen and leaves sound independently editable', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-crowd-'));
  const root = path.join(folder, 'crowd.pandastage');
  try {
    const files = new ProjectService();
    const created = await files.create(root, { name: '群演拍摄' });
    const { project, ids, actionId, shotId, clipId } = crowdReactionFixture(7);
    await files.save(root, { ...project, id: created.project.id });
    editor.open(root, (await files.openReadOnly(root)).project);
    const sessionId = randomUUID();
    const run = (name: string, edit: object, revision = editor.getSnapshot()!.revision) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { name: 'crowd.reaction.' + name, shotId, edit, session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() }, expectedRevision: revision },
    }), () => false);
    const arrange = { kind: 'arrange', members: ids.map((layerId, i) => ({ layerId, actionId: i === 2 || i === 6 ? null : actionId,
      ...(i === 6 ? { excluded: true } : i === 5 ? { delayFrames: 2, amplitudeScale: 0.4, directionSign: -1 } : {}) })), firstFrame: 8, gapFrames: 2, durationFrames: 6, direction: 'right-left' };
    const before = editor.getSnapshot()!;
    expect(run('plan', arrange)).toMatchObject({ ok: true, data: { reactions: expect.any(Array) } });
    expect(editor.getSnapshot()).toBe(before);
    const applied = run('apply', arrange);
    expect(applied).toMatchObject({ ok: true, data: { controllerId: expect.any(String) } });
    if (!applied.ok) throw Error(applied.message);
    const controllerId = String(applied.data.controllerId);
    expect(run('apply', { kind: 'sound', clipId, muted: true }, before.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await files.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await files.openReadOnly(root)).project);
    const reopened = editor.getSnapshot()!.project;
    expect(reopened.shots[0]!.layers.find(row => row.id === ids[6])).toEqual(project.shots[0]!.layers.find(row => row.id === ids[6]));
    expect(reopened.shots[0]!.timelineEvents.find(row => row.layerId === ids[5] && row.type === 'character-action'))
      .toMatchObject({ startMs: frameTimeMs(10), amplitudeScale: 0.4, directionSign: -1 });
    expect(crowdMembers(reopened.shots[0]!, controllerId, frameTimeMs(10))).toHaveLength(6);
    expect(run('apply', { kind: 'extract', controllerId, layerId: ids[0], frame: 10 })).toMatchObject({ ok: true });
    expect(run('apply', { kind: 'sound', clipId, muted: true })).toMatchObject({ ok: true });
    const after = editor.getSnapshot()!.project;
    expect(after.shots[0]!.timelineEvents).toEqual(reopened.shots[0]!.timelineEvents);
    expect(crowdMembers(after.shots[0]!, controllerId, frameTimeMs(10))).toHaveLength(5);
    expect(after.shots[0]!.audioClips[0]!.muted).toBe(true);
    await files.save(root, after);
    expect((await files.openReadOnly(root)).project.shots[0]).toEqual(after.shots[0]);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});
