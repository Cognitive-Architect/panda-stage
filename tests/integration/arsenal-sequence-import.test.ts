import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ShotService } from '../../src/domain/services/ShotService';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { executeDesktopAssetImport } from '../../src/renderer/shell/desktopAutomationAssetImport';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

it('imports a cut in explicit playback order as one undoable, portable animation, or restores an unchanged Project', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arsenal-frames-'));
  try {
    const projectService = new ProjectService();
    const doc = await projectService.createAt(root, '风车动画', { name: '风车动画' });
    const project = new ShotService().create(doc.project, { name: '街道', durationMs: 2000 });
    store.open(doc.projectRoot, project);
    const readSnapshot = () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() });
    const run = createDesktopAutomationAssetImporter(new AssetImportService({
      projectService, getCurrentProjectSnapshot: readSnapshot,
    }), readSnapshot);
    const setup = async (number: number, asset?: string) => {
      const relativePath = '风车_' + number + '.png';
      const file = path.join(root, relativePath);
      if (asset) await copyFile('tests/fixtures/assets/' + asset + '.png', file);
      else await writeFile(file, 'interrupted');
      return { relativePath, number, sourceVersion: selectedSourceVersion(await lstat(file, { bigint: true })) };
    };
    const a = await setup(8, '熊猫 图片');
    const b = await setup(10, '另一张 图片');
    const c = await setup(11);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: store.getProjectInstanceId() };
    const submit = (frames: (typeof a)[]) => {
      const request = DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(), appVersion: '0.1.0', sessionId: session.sessionId, deadlineMs: Date.now() + 15000,
        command: { name: 'asset.import', session, expectedRevision: store.getSnapshot()!.revision, paths: [root],
          imageSequence: { frames, fps: 12, placement: { shotId: project.shots[0]!.id, startTimeMs: 250 } } },
      });
      const command = request.command;
      if (command.name !== 'asset.import') throw Error('import expected');
      return executeDesktopAssetImport(request, command, { importAssets: () => run(doc.projectRoot, command) },
        async () => undefined, () => true);
    };
    const empty = async () => {
      expect((await projectService.openReadOnly(doc.projectRoot)).project.assets).toEqual([]);
      expect(await readdir(path.join(doc.projectRoot, 'assets'))).toEqual([]);
      expect(store.getSnapshot()!.project).toEqual(project);
    };
    expect(await submit([a, c])).toMatchObject({ ok: false, message: expect.stringContaining('风车_11') });
    await empty();
    await setup(11, '另一张 图片');
    expect(await submit([a, c])).toMatchObject({ ok: false });
    expect(await submit([a, { ...b, relativePath: '../' + b.relativePath }])).toMatchObject({ ok: false });
    await empty();
    const response = await submit([b, a, b]);
    expect(response).toMatchObject({ ok: true, data: {
      editorSynced: true, allSucceeded: true, animationId: expect.any(String), layerId: expect.any(String),
      results: [{ status: 'imported' }, { status: 'imported' }, { status: 'duplicate' }],
    } });
    const saved = store.getSnapshot()!.project;
    const animation = saved.animations[0]!;
    expect(animation).toMatchObject({ name: '风车', durationMs: 250, source: { targetKind: 'image-sequence',
      sourceFps: 12, frameNames: [b.relativePath, a.relativePath, b.relativePath] } });
    expect(animation.frames.map(f => f.assetId)).toEqual([saved.assets[0]!.id, saved.assets[1]!.id, saved.assets[0]!.id]);
    expect(saved.shots[0]!.layers.at(-1)).toMatchObject({ source: { kind: 'animation', animationId: animation.id }, startTimeMs: 250 });
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project.animations).toHaveLength(0);
    expect(store.getSnapshot()!.project.assets).toHaveLength(0);
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()!.project.animations).toEqual(saved.animations);
    await rm(path.join(root, a.relativePath));
    await rm(path.join(root, b.relativePath));
    const reopened = (await projectService.openReadOnly(doc.projectRoot)).project;
    expect(reopened).toEqual(saved);
    expect(JSON.stringify(reopened)).not.toContain(root);
    for (const item of reopened.assets) expect((await lstat(path.join(doc.projectRoot, item.relativePath))).isFile()).toBe(true);
  } finally {
    store.clear();
    await rm(root, { recursive: true, force: true });
  }
});