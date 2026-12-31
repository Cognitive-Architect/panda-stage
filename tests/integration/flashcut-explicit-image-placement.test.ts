import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, evaluateShotAtTime, type Project } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildProject, IDS } from '../unit/domain/testProject';

it('explicit image placement uses the same source as an actor without copying or altering its other occurrences', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-explicit-image-'));
  const root = path.join(dir, 'copy.pandastage');
  const projects = new ProjectService();
  try {
    const { project: created } = await projects.create(root, { name: '同图多用途' });
    const fixture = buildProject();
    const second = randomUUID();
    const project: Project = ProjectSchema.parse({ ...fixture, id: created.id, shots: [...fixture.shots,
      { ...fixture.shots[0], id: second, name: 'Second', layers: [], timelineEvents: [], dialogues: [], audioClips: [], backgroundLayerId: null }] });
    editor.open(root, project);
    shotStore.select(IDS.shot);
    const sessionId = randomUUID();
    const current = () => editor.getSnapshot()!.project;
    const run = (shotId: string, command: Record<string, unknown>) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { ...command, shotId, expectedRevision: editor.getSnapshot()!.revision,
        session: { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId() } },
    }), () => false);
    const source = { kind: 'image', assetId: IDS.assetChar };
    const place = (shotId: string, x: number) => {
      const result = run(shotId, { name: 'layer.place', source, position: { x, y: 300 } });
      expect(result).toMatchObject({ ok: true, data: { shotId, layerId: expect.any(String) } });
      if (!result.ok) throw Error(result.message);
      return String(result.data.layerId);
    };
    const a = place(IDS.shot, 430), b = place(IDS.shot, 690), c = place(second, 810);
    expect(new Set([a,b,c]).size).toBe(3);
    expect(current().assets).toEqual(project.assets);
    expect(current().characters).toEqual(project.characters);
    const layer = (p: Project, shotId: string, layerId: string) => p.shots.find(s => s.id === shotId)!.layers.find(l => l.id === layerId);
    expect(layer(current(), IDS.shot, a)).toMatchObject({ source: { kind: 'asset', assetId: IDS.assetChar }, x: 430 });
    expect(layer(current(), IDS.shot, b)).toMatchObject({ source: { kind: 'asset', assetId: IDS.assetChar }, x: 690 });
    expect(layer(current(), second, c)).toMatchObject({ source: { kind: 'asset', assetId: IDS.assetChar }, x: 810 });
    expect(run(IDS.shot, { name: 'layer.edit', layerId: a, edit: { kind: 'transform', scope: 'base', mode: 'absolute', transform: { x: 510, opacity: 0.4 } } })).toMatchObject({ ok: true });
    expect(layer(current(), IDS.shot, b)?.x).toBe(690);
    expect(run(IDS.shot, { name: 'layer.temporal.edit', layerId: b, edit: { kind: 'visibility.set', timeMs: 500, visible: false } })).toMatchObject({ ok: true });
    const at = (time: number) => evaluateShotAtTime(current().shots[0]!, time, current()).layers;
    expect(at(0).find(l => l.id === b)?.visible).toBe(true);
    expect(at(600).find(l => l.id === b)?.visible).toBe(false);
    expect(at(600).find(l => l.id === a)?.visible).toBe(true);
    const beforeInvalid = editor.getSnapshot();
    expect(run(IDS.shot, { name: 'layer.place', source: { kind: 'character', characterId: IDS.character, expressionId: IDS.unknownExpression } })).toMatchObject({ ok: false });
    expect(run(IDS.shot, { name: 'layer.place', source: { kind: 'image', assetId: randomUUID() } })).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(beforeInvalid);
    const group = run(second, { name: 'prop.group.create', input: { assetId: IDS.assetChar, count: 2, columns: 2, spacing: 40, scale: .5, x: 500, y: 500 } });
    expect(group).toMatchObject({ ok: true, data: { memberIds: [expect.any(String), expect.any(String)] } });
    if (!group.ok) throw Error(group.message);
    const groupIds = group.data.memberIds as string[];
    expect(groupIds.map(id => layer(current(), second, id)?.source)).toEqual([source, source].map(({assetId}) => ({kind:'asset', assetId})));
    expect(run(IDS.shot, { name: 'layer.edit', layerId: a, edit: { kind: 'delete', timeMs: 0 } })).toMatchObject({ ok: true });
    expect(layer(current(), IDS.shot, a)).toBeUndefined();
    expect(editor.undo()).toBe(true);
    expect(layer(current(), IDS.shot, a)).toMatchObject({ x: 510, opacity: 0.4 });
    expect(editor.redo()).toBe(true);
    expect(layer(current(), IDS.shot, a)).toBeUndefined();
    await projects.save(root, current());
    editor.clear();
    const saved = (await projects.openReadOnly(root)).project;
    expect(saved.characters).toEqual(project.characters);
    expect(saved.assets).toEqual(project.assets);
    expect(layer(saved, IDS.shot, b)?.x).toBe(690);
    expect(layer(saved, second, c)?.x).toBe(810);
    expect(groupIds.map(id => layer(saved, second, id)?.source)).toEqual(groupIds.map(() => ({ kind: 'asset', assetId: IDS.assetChar })));
    const shot = saved.shots.find(s => s.id === IDS.shot)!;
    expect(evaluateFormalExportFrame(saved, shot, 0, []).evaluatedShot.layers).toEqual(evaluateShotAtTime(shot, 0, saved).layers);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
