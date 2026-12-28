import { hash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ShotService } from '../../src/domain/services/ShotService';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import type { LibraryVideoReader } from '../../src/main/ipc/desktop-automation-library';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { readFlaNativeVideoFrames, readFlaNativeVideoStream } from '../../src/main/services/fla-native-video-probe';
import { ProjectService } from '../../src/main/services/ProjectService';
import { selectedSourceVersion, withSelectedSourceDigest } from '../../src/main/services/selected-source-version';
import { executeDesktopAssetImport } from '../../src/renderer/shell/desktopAutomationAssetImport';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

it('commits a timed cut with a held first frame through the formal importer, and leaves no half-import on failure', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-video-')));
  try {
    const projectService = new ProjectService();
    const doc = await projectService.createAt(root, '光影', { name: '光影' });
    const project = new ShotService().create(doc.project, { name: '走廊', durationMs: 2000 });
    store.open(doc.projectRoot, project);
    const readSnapshot = () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() });
    const file = path.join(root, '灯.gif');
    const contents = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([8, 0, 8, 0, 0, 0, 0, 0x21, 0xff, 11]),
      Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 2, 0, 0, 0x2c])]);
    await writeFile(file, contents);
    const version = selectedSourceVersion(await lstat(file, { bigint: true }));
    const digest = hash('sha256', contents);
    const selected = withSelectedSourceDigest(version, digest);
    const range = { startMs: 750, endMs: 1750 };
    let broken = false;
    let scratch = '';
    const video: LibraryVideoReader = {
      async probeReferenceVideo(source, window) {
        expect(source).toBe(file);
        expect(window).toEqual(range);
        const stream = readFlaNativeVideoStream({ streams: [{
          index: 0, codec_type: 'video', codec_name: 'gif', width: 8, height: 8, start_pts: 10, time_base: '1/100',
        }] }, true, window);
        return readFlaNativeVideoFrames({ frames: [10, 70, 93, 164, 210].map(best_effort_timestamp =>
          ({ best_effort_timestamp, pkt_duration: 60 })) }, stream);
      },
      async decodeFlaVideoFramesSequential(input) {
        const count = input.maxFrames === 1 ? 1 : 3;
        expect(input).toMatchObject({ videoPath: file, expectedFrameCount: count, maxFrames: count,
          referenceWindow: { firstTick: 70, endTick: 185, seekSeconds: 0.7 } });
        scratch = input.outputDirectory;
        expect(scratch).toBe(await realpath(scratch));
        const framePaths = await Promise.all(['熊猫 图片', '另一张 图片', '熊猫 图片'].slice(0, count).map(async (name, index) => {
          const frame = path.join(scratch, 'frame_' + index + '.png');
          if (broken && index === 1) await writeFile(frame, 'broken');
          else await copyFile('tests/fixtures/assets/' + name + '.png', frame);
          return frame;
        }));
        return { framePaths };
      },
    };
    const importAssets = createDesktopAutomationAssetImporter(new AssetImportService({
      projectService, getCurrentProjectSnapshot: readSnapshot,
    }), readSnapshot, video);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: store.getProjectInstanceId() };
    const submit = (expectedSourceVersion = selected, still?: 'place' | 'save') => {
      const request = DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(), appVersion: '0.1.0', sessionId: session.sessionId, deadlineMs: Date.now() + 15000,
        command: { name: 'asset.import', session, expectedRevision: store.getSnapshot()!.revision, paths: [file],
          expectedSourceVersion, referenceRange: range, videoFrames: still ? {
            mode: 'still', ...(still === 'place' ? { placement: { shotId: project.shots[0]!.id } } : {}),
          } : { placement: { shotId: project.shots[0]!.id, startTimeMs: 250 } } },
      });
      const command = request.command;
      if (command.name !== 'asset.import') throw Error('expected asset.import');
      return executeDesktopAssetImport(request, command, { importAssets: () => importAssets(doc.projectRoot, command) },
        async () => undefined, () => true);
    };
    expect(await submit(withSelectedSourceDigest(version, 'b'.repeat(64)))).toMatchObject({ ok: false });
    broken = true;
    expect(await submit()).toMatchObject({ ok: false });
    expect(scratch).toBeTruthy();
    await expect(lstat(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await projectService.openReadOnly(doc.projectRoot)).project.assets).toEqual([]);
    expect(await readdir(path.join(doc.projectRoot, 'assets'))).toEqual([]);
    expect(store.getSnapshot()!.project).toEqual(project);
    broken = false;
    const animationResult = await submit();
    if (!animationResult.ok) throw Error(animationResult.message);
    expect(animationResult).toMatchObject({ ok: true, data: {
      editorSynced: true, allSucceeded: true, animationId: expect.any(String), layerId: expect.any(String),
      durationMs: 1000, frameCount: 3, results: [{ status: 'imported' }, { status: 'imported' }, { status: 'duplicate' }],
    } });
    await expect(lstat(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
    const saved = store.getSnapshot()!.project;
    const animation = saved.animations[0]!;
    expect(animation).toMatchObject({ source: { targetKind: 'video-frames', basename: '灯.gif', sha256: digest,
      sourceFps: 3, mediaRange: range, playCount: 3 }, durationMs: 1000 });
    expect(animation.frames.map(f => [f.startMs, f.durationMs])).toEqual([[0, 80], [80, 710], [790, 210]]);
    expect(saved.shots[0]!.layers.at(-1)).toMatchObject({ source: { animationId: animation.id }, startTimeMs: 250,
      animationPlayback: { mode: 'loop', playCount: 3 } });
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(project);
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(saved);
    const placed = await submit(selected, 'place');
    expect(placed).toMatchObject({ ok: true, data: { editorSynced: true, layerId: expect.any(String),
      results: [{ assetKind: 'image', status: 'imported' }] } });
    if (placed.ok) expect(placed.data).not.toHaveProperty('animationId');
    const withStill = store.getSnapshot()!;
    expect(withStill.project.animations).toEqual(saved.animations);
    const still = withStill.project.assets.at(-1)!;
    expect(still).toMatchObject({ kind: 'image', videoExtract: {
      sourceBasename: '灯.gif', sourceSha256: digest, startMs: 750, endMs: 830,
    } });
    expect(withStill.project.shots[0]!.layers.at(-1)?.source).toEqual({ kind: 'asset', assetId: still.id });
    expect(await submit(selected, 'save')).toMatchObject({ ok: true, data: {
      changed: false, results: [{ assetId: still.id, status: 'duplicate' }],
    } });
    expect(store.getSnapshot()!.revision).toBe(withStill.revision);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(saved);
    expect(store.redo()).toBe(true);
    await rm(file);
    expect((await projectService.openReadOnly(doc.projectRoot)).project).toEqual(withStill.project);
    expect(JSON.stringify(saved)).not.toContain(root);
    for (const asset of saved.assets) expect((await lstat(path.join(doc.projectRoot, asset.relativePath))).isFile()).toBe(true);
  } finally {
    store.clear();
    await rm(root, { recursive: true, force: true });
  }
});
