import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { LayerService, ProjectSchema, evaluateShotAtTime, type Project } from '../../src/domain';
import { listPinWarpHandles, readPinWarpTopology } from '../../src/domain/pin-warp';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('previews exact stable pin topology and a single appearance mask, then reopens and preserves source bytes and the other instance', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-visual-rehearsal-'));
  const root = path.join(directory, 'visual.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '两次出场' });
    const base = buildProject(), shot = base.shots[0]!;
    const actor = shot.layers.find(row => row.id === IDS.layerChar)!;
    const prop = shot.layers.find(row => row.id === IDS.layerAsset)!;
    const otherActor = { ...actor, id: randomUUID(), zIndex: 3 };
    const otherProp = { ...prop, id: randomUUID(), zIndex: 4 };
    const asset = base.assets.find(row => row.id === IDS.assetBg)!;
    // A controlled actual image is sufficient to exercise the native source grid.
    if (asset.kind !== 'image') throw Error('Expected an image');
    const bytes = encodeRgbaPng({ width: 64, height: 64,
      data: Uint8Array.from({ length: 64 * 64 * 4 }, (_, index) => index % 4 === 3 ? 255 : 90) });
    const file = path.join(root, asset.relativePath);
    await writeFile(file, bytes);
    const project = ProjectSchema.parse({ ...base, id: created.project.id,
      assets: base.assets.map(row => row.id === asset.id ? { ...asset, width: 64, height: 64 } : row),
      shots: [{ ...shot, layers: [...shot.layers, otherActor, otherProp] }] });
    const bound = new LayerService().bindPinWarp(project, shot.id, prop.id, 0);
    await projects.save(root, bound);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: before.project.id, instanceId: editor.getProjectInstanceId()! };
    let preview: Project | undefined;
    const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId: session.sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'rehearsal', session, action },
    }), candidate => { preview = candidate; return true; });
    const edit = (edit: unknown) => ({ name: 'layer.visual.edit', shotId: shot.id, layerId: prop.id, edit });
    // Changing the topology and reusing a legacy ordinal is rejected inside the
    // detached candidate, even when the original project revision still matches.
    const invalid = run({ kind: 'start', expectedRevision: before.revision, goal: '过期点序号', shotIds: [shot.id],
      variants: [{ label: '错点', operations: [edit({ kind: 'warp.pin.remove', pinId: 'legacy-pin-2' }),
        edit({ kind: 'warp.pin', pinIndex: 1, topologyVersion: 0, point: { x: 5, y: 8 }, timeMs: 500 })] }] });
    expect(invalid).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(before);
    const originalWarp = before.project.shots[0]!.layers.find(row => row.id === prop.id)!.pinWarp!;
    const survivor = listPinWarpHandles(originalWarp).find(row => row.id === 'legacy-pin-3')!;
    const point = { x: survivor.rest.x - 3, y: survivor.rest.y + 2 };
    const result = run({ kind: 'start', expectedRevision: before.revision, goal: '局部变形和遮罩', shotIds: [shot.id],
      variants: [{ label: '指定实例', operations: [
        edit({ kind: 'warp.pin.remove', pinId: 'legacy-pin-2' }),
        edit({ kind: 'warp.pin.add', rest: { x: 23, y: 21 } }),
        edit({ kind: 'warp.pin', pinId: survivor.id, topologyVersion: 2, timeMs: 500, point }),
        edit({ kind: 'coverage-mask', targetLayerIds: [actor.id] }),
      ] }] });
    if (!result.ok) throw Error(result.message);
    const { setId, candidates } = result.data as { setId: string; candidates: { id: string; changed: number }[] };
    const selected = candidates.find(row => row.changed > 0)!;
    expect(run({ kind: 'preview', setId, candidateId: selected.id, shotId: shot.id })).toMatchObject({ ok: true });
    expect(editor.getSnapshot()).toBe(before);
    const candidateShot = preview!.shots[0]!;
    const candidateLayer = candidateShot.layers.find(row => row.id === prop.id)!;
    expect(readPinWarpTopology(candidateLayer.pinWarp!).version).toBe(2);
    expect(listPinWarpHandles(candidateLayer.pinWarp!).some(row => row.id === 'legacy-pin-2')).toBe(false);
    const evaluated = evaluateShotAtTime(candidateShot, 500, preview!);
    expect(evaluated.layers.find(row => row.id === prop.id)?.pinWarp).toMatchObject({ status: 'valid', pins: expect.arrayContaining([point]) });
    expect(evaluated.layers.find(row => row.id === actor.id)?.coverageMask).toMatchObject({ role: 'masked-target', maskLayerId: prop.id });
    expect(evaluated.layers.find(row => row.id === otherActor.id)?.coverageMask).toBeUndefined();
    expect(candidateShot.layers.find(row => row.id === otherProp.id)).toEqual(before.project.shots[0]!.layers.find(row => row.id === otherProp.id));
    expect(run({ kind: 'confirm', setId, candidateId: selected.id, expectedRevision: before.revision })).toMatchObject({ ok: true, data: { changed: true } });
    const adopted = editor.getSnapshot()!.project;
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(before.project);
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(adopted);
    await projects.save(root, adopted);
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots[0]).toEqual(adopted.shots[0]);
    expect(await readFile(file)).toEqual(Buffer.from(bytes));
  } finally {
    editor.clear(); await rm(directory, { recursive: true, force: true });
  }
});
