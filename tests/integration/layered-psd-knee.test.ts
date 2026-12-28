import { planKneeAudition, planKneePlaceholder } from '../../src/domain/services/KneeAuditionService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../../src/domain/selectors/visualParts';
import { decodePngBufferToRgba } from '../../src/main/services/autorig/RgbaImageCodec';
import { previewPsd } from '../../src/main/services/autorig/PsdLibraryPreview';
import { ShotService } from '../../src/domain/services/ShotService';
import { createHash, randomUUID } from 'node:crypto';
import { selectedSourceVersion, withSelectedSourceDigest } from '../../src/main/services/selected-source-version';
import { lstat, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writePsdBuffer, type Layer } from 'ag-psd';
import { expect, it, vi } from 'vitest';
import { CharacterBoneService } from '../../src/domain/services/CharacterBoneService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { AssetCanvasImageService } from '../../src/main/services/AssetCanvasImageService';
import { executeKneeAuditionApply } from '../../src/renderer/shell/KneeAuditionAutomation';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { AutoRigWorkerFailure } from '../../src/main/services/autorig/AutoRigWorkerClient';
import { AutoRigJobService } from '../../src/main/services/autorig/AutoRigJobService';
import { importLayeredPsd, readLayeredPsd } from '../../src/main/services/autorig/LayeredPsdImport';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

const pixels = (width: number, height: number, color: number) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = color; data[i + 1] = 86; data[i + 2] = color / 2; const x = i / 4 % width, y = Math.floor(i / 4 / width); data[i + 3] = x > 1 && y > 1 && x < width - 2 && y < height - 2 ? 255 : 0; }
  return { width, height, data };
};
const section = (name: string, left: number, top: number, w: number, h: number, color: number): Layer =>
  ({ name, left, top, imageData: pixels(w, h, color) });

function layeredFixture(color: number, hiddenShin = false) {
  return writePsdBuffer({ width: 128, height: 144, imageData: pixels(128, 144, 9), children: [
    section('Torso', 45, 26, 37, 44, 80), section('Head', 52, 3, 24, 23, 110),
    section('Left Thigh', 49, 62, 14, 30, 122), { ...section('Left Shin', 50, 91, 13, 30, color), hidden: hiddenShin },
    section('Left Foot', 50, 122, 19, 10, 70), section('Right Upper Arm', 78, 37, 13, 25, 180),
    { hidden: true, name: 'Original guide group', children: [section('Internal guides', 0, 0, 9, 9, 30)] },
  ] });
}

it('rolls back cancellation during PSD skin generation, preserving the source for retry', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-psd-cancel-'));
  try {
    const service = new ProjectService();
    const projectRoot = path.join(dir, 'actor.pandastage');
    const initial = await service.create(projectRoot, { name: '原稿' });
    const scene = new ShotService().create(initial.project, { name: '拆件', durationMs: 3000 });
    const { project } = await service.save(projectRoot, scene, 1);
    const snapshot = { project, revision: 1, openInstanceId: 2 };
    const importer = new AssetImportService({ projectService: service, getCurrentProjectSnapshot: () => snapshot });
    const sourcePath = path.join(dir, 'actor.psd');
    const bytes = layeredFixture(200);
    await writeFile(sourcePath, bytes);
    const request = { sourcePath, projectRoot, project, shotId: scene.shots[0]!.id, baseRevision: 1,
      openInstanceId: 2, operationId: randomUUID(), name: '角色' };
    const controller = new AbortController();
    await expect(importLayeredPsd(request, importer, () => false, () => snapshot, {
      async generateAndAttachBitmapSkin() {
        controller.abort();
        throw controller.signal.reason;
      },
    }, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect((await service.openReadOnly(projectRoot)).project).toEqual(project);
    expect(await readFile(sourcePath)).toEqual(bytes);
    await expect(importLayeredPsd({ ...request, operationId: randomUUID() }, importer, () => false, () => snapshot, {
      async generateAndAttachBitmapSkin() { throw new AutoRigWorkerFailure('worker exited'); },
    })).rejects.toMatchObject({ cause: { message: 'worker exited' } });
    expect((await service.openReadOnly(projectRoot)).project).toEqual(project);
    const rig = new AutoRigJobService({ disableWorkerThreads: true });
    let active = snapshot;
    await expect(importLayeredPsd({ ...request, operationId: randomUUID() }, importer, () => false, () => active, {
      async generateAndAttachBitmapSkin(input) {
        const result = await rig.generateAndAttachBitmapSkin(input);
        active = { ...snapshot, openInstanceId: snapshot.openInstanceId + 1 };
        return result;
      },
    })).rejects.toMatchObject({ cause: { message: expect.stringContaining('会话已变化') } });
    expect((await service.openReadOnly(projectRoot)).project).toEqual(project);
    const retried = await importLayeredPsd({ ...request, operationId: randomUUID() }, importer,
      () => false, () => snapshot, new AutoRigJobService({ disableWorkerThreads: true }));
    expect(retried.skinPartIds).toHaveLength(1);
    expect(retried.project.assets).toHaveLength(6);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('selects original PSD layer paths in paint order and rejects stale sources or unavailable layers', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-psd-pick-'));
  try {
    const service = new ProjectService();
    const projectRoot = path.join(dir, '分层选材.pandastage');
    const initial = await service.create(projectRoot, { name: '选中图层' });
    const scene = new ShotService().create(initial.project, { name: '拆件', durationMs: 3000 });
    const saved = await service.save(projectRoot, scene, 1);
    const snapshot = { project: saved.project, revision: 1, openInstanceId: 2 };
    const importer = new AssetImportService({ projectService: service, getCurrentProjectSnapshot: () => snapshot });
    const sourcePath = path.join(dir, '两组同名.psd');
    const bytes = writePsdBuffer({ width: 80, height: 80, imageData: pixels(80, 80, 5), children: [
      { name: '近景', children: [section('手', 35, 20, 16, 18, 190)] },
      { name: '远景', children: [section('手', 18, 20, 16, 18, 160), section('袖', 10, 25, 25, 26, 35)] },
      { ...section('草稿', 3, 4, 30, 30, 20), hidden: true },
    ] });
    await writeFile(sourcePath, bytes);
    const meta = selectedSourceVersion(await lstat(sourcePath, { bigint: true }));
    const version = withSelectedSourceDigest(meta, createHash('sha256').update(bytes).digest('hex'));
    const pick = (layerPaths: number[][], expectedSourceVersion = version) =>
      importLayeredPsd({ sourcePath, projectRoot, project: snapshot.project, shotId: scene.shots[0]!.id, baseRevision: 1,
        openInstanceId: 2, operationId: randomUUID(), name: '远景人物', expectedSourceVersion, layerPaths },
      importer, () => false, () => snapshot);
    await expect(pick([[1, 0]], withSelectedSourceDigest(meta, 'a'.repeat(64)))).rejects.toThrow('变化');
    await expect(pick([[1, 0]], 'old')).rejects.toThrow('变化');
    await expect(pick([[1, 0], [2]])).rejects.toThrow('图层');
    expect((await service.openReadOnly(projectRoot)).project.assets).toHaveLength(0);
    const result = await pick([[1, 0], [1, 1]]);
    const disk = (await service.openReadOnly(projectRoot)).project;
    expect(disk.assets).toHaveLength(2);
    // The visible drawing spans x=10..51. The two rear layers only span x=10..35.
    // Using their own center would shift both eight pixels to the right.
    expect(disk.shots[0]!.layers[0]).toMatchObject({ x: disk.width / 2 - 8, y: disk.height / 2 });
    const actor = disk.characters.find(c => c.id === result.characterId);
    if (actor?.mode !== 'adaptive-parts') throw Error('expected native parts');
    expect(actor.parts).toMatchObject([
      { displayName: '袖', restTransform: { tx: 10, ty: 25 }, drawOrder: 0 },
      { displayName: '手', restTransform: { tx: 18, ty: 20 }, drawOrder: 1 },
    ]);
    expect(disk.assets.find(a => a.id === actor.parts[1]!.assetId)).toMatchObject({
      derivedSource: { origin: 'psd-layer', psd: { layerPath: [1, 0] } },
    });
    expect(await readFile(sourcePath)).toEqual(bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('reads a real layered PSD, imports native original-position parts and safely auditions/borrows only one compatible knee art', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-layered-psd-'));
  try {
    const service = new ProjectService();
    const pathRoot = path.join(dir, '关节.pandastage');
    const initial = await service.create(pathRoot, { name: '从分层画稿验收' });
    const scene = new ShotService().create(initial.project, { name: '原镜', durationMs: 3000 });
    const saved = await service.save(pathRoot, scene, 1);
    let snapshot = { project: saved.project, revision: 1, openInstanceId: 3 };
    const importer = new AssetImportService({ projectService: service, getCurrentProjectSnapshot: () => snapshot });
    const autoRig = new AutoRigJobService({ disableWorkerThreads: true });
    const shotId = scene.shots[0]!.id;
    const importFixture = async (name: string, color: number, hidden = false) => {
      const operationId = randomUUID();
      const cleanupBlocked = name === '原画';
      const sourcePath = path.join(dir, name + '.psd'), bytes = layeredFixture(color, hidden);
      await writeFile(sourcePath, bytes);
      const read = readLayeredPsd(bytes);
      expect(read.cuts.some(row => row.name === 'Left Shin')).toBe(!hidden);
      const result = await importLayeredPsd({ sourcePath, projectRoot: pathRoot, project: snapshot.project, shotId,
        baseRevision: snapshot.revision, openInstanceId: 3, operationId, name }, importer, () => false, () => snapshot, autoRig, { async removeTemporary(directory, options) {
          await rm(directory, options);
          if (cleanupBlocked) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        } });
      expect(result.characterId).toBe(operationId);
      if (cleanupBlocked) expect(result.warnings).toContain('临时拆件清理延迟；不影响本次保存结果。');
      const disk = (await service.openReadOnly(pathRoot)).project;
      expect(disk.characters.filter(row => row.id === operationId)).toHaveLength(1);
      expect(await readFile(sourcePath)).toEqual(bytes);
      expect(result.omitted.some(row => row.name === 'Original guide group')).toBe(true);
      snapshot = { ...snapshot, project: result.project, revision: result.savedRevision };
      return result;
    };
    await expect(importLayeredPsd({ sourcePath: path.join(dir, '尚不可读取.psd'), projectRoot: pathRoot, project: snapshot.project,
      shotId, baseRevision: snapshot.revision + 1, openInstanceId: 3, operationId: randomUUID(), name: '过期' }, importer,
    () => false, () => snapshot, autoRig)).rejects.toThrow('尚未读取原稿');
    const source = await importFixture('原画', 150), independent = await importFixture('相同像素的独立 PSD', 150), donor = await importFixture('兼容补图', 218), absent = await importFixture('厚裙缺件', 190, true);
    const sourceRig = snapshot.project.characters.find(row => row.id === source.characterId)!;
    if (sourceRig.mode !== 'adaptive-parts') throw new Error('expected adaptive source');
    expect(sourceRig.parts.find(row => row.displayName === 'Left Shin')?.restTransform).toMatchObject({ tx: 50, ty: 91 });
    expect(sourceRig.parts.find(row => row.displayName === 'Left Thigh')!.drawOrder)
      .toBeGreaterThan(sourceRig.parts.find(row => row.displayName === 'Left Shin')!.drawOrder);
    expect(source.matchedSlots).toEqual(expect.arrayContaining(['upperLeg.L', 'lowerLeg.L']));
    expect(source.skinPartIds, source.warnings.join(';')).toHaveLength(1);
    const partAsset = (characterId: string) => {
      const actor = snapshot.project.characters.find(row => row.id === characterId);
      const partId = actor?.mode === 'adaptive-parts' ? actor.parts.find(row => row.displayName === 'Left Shin')?.assetId : undefined;
      return snapshot.project.assets.find(row => row.kind === 'image' && row.id === partId)!;
    };
    const a = partAsset(source.characterId), b = partAsset(independent.characterId);
    expect(a.id).not.toEqual(b.id);
    expect(a.sha256).toEqual(b.sha256);
    expect(a).toMatchObject({ derivedSource: { origin: 'psd-layer',
      psd: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/u), layerPath: [3] } } });
    expect(b).toMatchObject({ derivedSource: a.kind === 'image' ? a.derivedSource : undefined });
    const manual = sourceRig.bones!.find(row => row.semanticSlot === 'upperArm.R')!;
    const withManual = new CharacterBoneService().applyBonePose(snapshot.project, { shotId, layerId: source.layerId,
      boneId: manual.id, timeMs: frameTimeMs(10), autoKey: true }, { 'transform.rotationDeg': 17 });
    await service.save(pathRoot, withManual);
    editor.open(pathRoot, (await service.openReadOnly(pathRoot)).project);
    const before = editor.getSnapshot()!, sessionId = randomUUID(), preview = vi.fn(() => true);
    const request = (name: 'character.knee-audition.plan' | 'character.knee-audition.apply', layerId: string, donorId?: string) =>
      DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10000, sessionId,
        command: { name, shotId, expectedRevision: editor.getSnapshot()!.revision,
          session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
          input: { layerId, side: 'L', frame: 8, bendDegrees: 32, ...(donorId && { donorCharacterId: donorId }) },
          ...(name.endsWith('.plan') && { preview: donorId ? 'candidate' : 'original' }) },
      });
    const run = (name: 'character.knee-audition.plan', layerId: string, donorId?: string) =>
      executeDesktopAutomation(request(name, layerId, donorId), preview);
    const disk = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => editor.getSnapshot() });
    const apply = () => executeKneeAuditionApply(request('character.knee-audition.apply', source.layerId, donor.characterId), () => true,
      image => disk.read(image));
    expect(run('character.knee-audition.plan', absent.layerId)).toMatchObject({ ok: true, data: { status: 'approximate' } });
    expect(run('character.knee-audition.plan', source.layerId, donor.characterId)).toMatchObject({
      ok: true, data: { status: 'compatible', previewed: true, skinned: true },
    });
    expect(preview).toHaveBeenCalledOnce();
    expect(editor.getSnapshot()).toBe(before);
    const donorFile = path.join(pathRoot, partAsset(donor.characterId).relativePath);
    const donorBytes = await readFile(donorFile);
    await unlink(donorFile);
    expect(await apply()).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editor.getSnapshot()).toBe(before);
    await writeFile(donorFile, Buffer.from('原路径已被替换成不匹配内容'));
    expect(await apply()).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editor.getSnapshot()).toBe(before);
    await writeFile(donorFile, donorBytes);
    expect(await apply()).toMatchObject({ ok: true, data: { status: 'applied' } });
    const observed = editor.getSnapshot()!.project;
    expect(observed.characters).toEqual(before.project.characters);
    const layer = (p: typeof observed) => p.shots[0]!.layers.find(row => row.id === source.layerId)!;
    expect(layer(observed).shotMotion?.tracks).toEqual(layer(before.project).shotMotion?.tracks);
    expect(Object.keys(layer(observed).characterAppearance?.partImages ?? {})).toHaveLength(1);
    expect(editor.undo()).toBe(true);
    expect(layer(editor.getSnapshot()!.project)).toEqual(layer(before.project));
    expect(editor.redo()).toBe(true);
    await service.save(pathRoot, editor.getSnapshot()!.project);
    const reopened = (await service.openReadOnly(pathRoot)).project;
    expect(layer(reopened).characterAppearance).toEqual(layer(observed).characterAppearance);
    expect(layer(reopened).shotMotion).toEqual(layer(observed).shotMotion);
    expect(layer(reopened).shotMotion?.tracks).toEqual(layer(before.project).shotMotion?.tracks);
    editor.open(pathRoot, reopened);
    const originalRequest = request('character.knee-audition.apply', absent.layerId);
    const placement = DesktopAutomationRendererRequestSchema.parse({ ...originalRequest,
      command: { ...originalRequest.command, placeholder: { assetId: a.id, x: 420, y: 300 } },
    });
    expect(await executeKneeAuditionApply(placement, () => false)).toMatchObject({ ok: false });
    expect(editor.getSnapshot()!.project).toEqual(reopened);
    const applied = await executeKneeAuditionApply(placement, () => true);
    expect(applied).toMatchObject({ ok: true, data: { status: 'placeholder-applied', contactVerified: false, changed: true } });
    if (!applied.ok) throw new Error('placeholder not placed');
    const placeholderLayerId = applied.data.layerId;
    const withPlaceholder = editor.getSnapshot()!.project;
    expect(withPlaceholder.characters).toEqual(reopened.characters);
    expect(withPlaceholder.assets).toEqual(reopened.assets);
    const approximateShot = withPlaceholder.shots.find(row => row.id === shotId)!;
    const originalShot = reopened.shots.find(row => row.id === shotId)!;
    expect(approximateShot.layers.filter(row => row.id !== placeholderLayerId)).toEqual(originalShot.layers);
    expect(approximateShot.timelineEvents.filter(row => row.layerId !== placeholderLayerId)).toEqual(originalShot.timelineEvents);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots.find(row => row.id === shotId)?.layers).toEqual(originalShot.layers);
    expect(editor.redo()).toBe(true);
    await service.save(pathRoot, editor.getSnapshot()!.project);
    const reopenedPlacement = (await service.openReadOnly(pathRoot)).project;
    const reopenedShot = reopenedPlacement.shots.find(row => row.id === shotId)!;
    expect(reopenedShot.layers.find(row => row.id === placeholderLayerId)).toMatchObject({ x: 420, y: 300, visualPlaceholder: true });
    const onFrame = (frame: number) => evaluateShotAtTime(reopenedShot, frameTimeMs(frame), reopenedPlacement).layers
      .find(row => row.id === placeholderLayerId)?.visible ?? false;
    expect([onFrame(7), onFrame(8), onFrame(9)]).toEqual([false, true, false]);
    const offGrid = new ShotService().setDuration(reopened, shotId, 3001);
    for (const frame of [0, 72]) {
      const input = { layerId: absent.layerId, side: 'L' as const, bendDegrees: 32, frame };
      expect(planKneeAudition(reopened, shotId, input)).toMatchObject({ status: 'approximate', frame, preservesTiming: true });
      expect(planKneeAudition(reopened, shotId, { ...input, layerId: source.layerId }))
        .toMatchObject({ status: 'approximate', frame, reason: expect.stringContaining('前后帧') });
      const boundary = planKneePlaceholder(offGrid, shotId, input, { assetId: a.id, x: 420, y: 300 });
      const boundaryShot = boundary.project.shots.find(row => row.id === shotId)!;
      const visible = (timeMs: number) => evaluateShotAtTime(boundaryShot, timeMs, boundary.project).layers
        .find(row => row.id === boundary.layerId)?.visible;
      expect(visible(frameTimeMs(frame))).toBe(true);
      expect(visible(frameTimeMs(frame === 0 ? 1 : frame - 1))).toBe(false);
      expect(boundaryShot.layers.filter(row => row.id !== boundary.layerId)).toEqual(originalShot.layers);
      const extended = new ShotService().setDuration(boundary.project, shotId, 3200);
      const extendedShot = extended.shots.find(row => row.id === shotId)!;
      expect(evaluateShotAtTime(extendedShot, frameTimeMs(frame + 1), extended).layers
        .find(row => row.id === boundary.layerId)?.visible).toBe(false);
    }
    expect(() => planKneePlaceholder(reopened, shotId, { layerId: absent.layerId, side: 'L', bendDegrees: 32, frame: 72 },
      { assetId: a.id, x: 420, y: 300 })).toThrow('镜头结束点');
    expect(() => planKneeAudition(reopened, shotId, { layerId: absent.layerId, side: 'L', bendDegrees: 32, frame: 73 }))
      .toThrow('超出镜头');


  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);

it('rejects flat or oversized files and reports unhandled masked layers without flattening the assembly', () => {
  const onlyComposite = writePsdBuffer({ width: 24, height: 24, imageData: pixels(24, 24, 100) });
  expect(() => readLayeredPsd(onlyComposite)).toThrow('没有可安全导入');
  const oversized = Buffer.from(layeredFixture(90));
  oversized.writeUInt32BE(65535, 18);
  expect(() => readLayeredPsd(oversized)).toThrow('画布超出');
  const layered = writePsdBuffer({ width: 64, height: 64, imageData: pixels(64, 64, 10), children: [
    section('Head', 5, 5, 16, 16, 80),
    { ...section('复杂膝部', 5, 25, 16, 16, 80),
      mask: { top: 25, left: 5, imageData: pixels(16, 16, 120), defaultColor: 0 } },
  ] });
  const out = readLayeredPsd(layered);
  expect(out.cuts.map(row => row.name)).toEqual(['Head']);
  expect(out.skipped).toEqual([{ name: '复杂膝部', reason: expect.stringContaining('蒙版') }]);
});

it('recomposes two overlapping PSD batches into the explicit pristine instance in either import order', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-psd-batches-'));
  try {
    const service = new ProjectService();
    const sourcePath = path.join(dir, '袖口.psd');
    const bytes = writePsdBuffer({ width: 80, height: 80, imageData: pixels(80,80,5), children: [
      { name: '袖口组', children: [section('袖', 18, 20, 24, 24, 200)] },
      { name: '手组', children: [section('手', 28, 26, 24, 24, 70)] },
      { ...section('遮罩稿', 0, 0, 12, 12, 130), mask: { top: 0, left: 0, imageData: pixels(12,12,120), defaultColor: 0 } },
    ] });
    await writeFile(sourcePath, bytes);
    const sourceVersion = withSelectedSourceDigest(selectedSourceVersion(await lstat(sourcePath, { bigint: true })), createHash('sha256').update(bytes).digest('hex'));
    const full = await previewPsd(sourcePath, sourceVersion, false, new AbortController().signal);
    const reference = decodePngBufferToRgba(Buffer.from(full.pngBase64, 'base64'));
    for (const order of [[[1,0],[0,0]], [[0,0],[1,0]]]) {
      const projectRoot = path.join(dir, randomUUID() + '.pandastage');
      const initial = await service.create(projectRoot, { name: '拆件顺序' });
      const scene = new ShotService().create(initial.project, { name: '镜头', durationMs: 3000 });
      const saved = await service.save(projectRoot, scene, 1);
      let snapshot = { project: saved.project, revision: 1, openInstanceId: 7 };
      let lateTamper: string | undefined;
      const importer = new AssetImportService({ projectService: service, getCurrentProjectSnapshot: () => snapshot,
        faults: { beforeProjectBuild: async () => { if (lateTamper) await writeFile(lateTamper, 'late wrong pixels'); } } });
      const shotId = scene.shots[0]!.id;
      const add = async (layerPaths: number[][], appendLayerId?: string) => {
        const result = await importLayeredPsd({ sourcePath, expectedSourceVersion: sourceVersion, layerPaths, appendLayerId,
          projectRoot, project: snapshot.project, shotId, baseRevision: snapshot.revision, openInstanceId: 7,
          operationId: randomUUID(), name: randomUUID() }, importer, () => false, () => snapshot);
        snapshot = { ...snapshot, project: result.project, revision: result.savedRevision };
        return result;
      };
      const first = await add([order[0]!]);
      const oldActor = snapshot.project.characters.find(row => row.id === first.characterId);
      if (oldActor?.mode !== 'adaptive-parts') throw Error('expected assembly');
      const prior = oldActor.parts[0]!;
      const firstLayer = snapshot.project.shots[0]!.layers[0]!;
      const selectedAsset = snapshot.project.assets.find(row => row.id === prior.assetId)!;
      const selectedFile = path.join(projectRoot, selectedAsset.relativePath);
      const originalImage = await readFile(selectedFile);
      await writeFile(selectedFile, 'wrong pixels');
      await expect(add([order[1]!], first.layerId)).rejects.toThrow('画稿缺失或变化');
      await writeFile(selectedFile, originalImage);
      const firstProject = snapshot.project;
      lateTamper = selectedFile;
      try {
        await expect(add([order[1]!], first.layerId)).rejects.toThrow('画稿缺失或变化');
        expect((await service.openReadOnly(projectRoot)).project).toEqual(firstProject);
      } finally { lateTamper = undefined; await writeFile(selectedFile, originalImage); }
      const otherOccurrence = new ShotService().duplicate(firstProject, shotId);
      snapshot = { ...snapshot, project: otherOccurrence };
      await expect(add([order[1]!], first.layerId)).rejects.toThrow('复用');
      snapshot = { ...snapshot, project: firstProject };
      const edited = structuredClone(firstProject);
      const editedActor = edited.characters.find(row => row.id === first.characterId)!;
      if (editedActor.mode !== 'adaptive-parts') throw Error('expected assembly');
      editedActor.parts[0]!.restTransform.tx += 2;
      snapshot = { ...snapshot, project: edited };
      await expect(add([order[1]!], first.layerId)).rejects.toThrow('修改');
      snapshot = { ...snapshot, project: firstProject };
      const result = await add([order[1]!], first.layerId);
      const disk = (await service.openReadOnly(projectRoot)).project;
      expect(result).toMatchObject({ characterId: first.characterId, layerId: first.layerId });
      expect(disk.characters).toHaveLength(1);
      expect(disk.shots[0]!.layers).toHaveLength(1);
      const actor = disk.characters[0]!;
      if (actor.mode !== 'adaptive-parts') throw Error('expected adaptive parts');
      expect(actor.parts.map(p => [p.displayName, p.drawOrder, p.restTransform.tx, p.restTransform.ty])).toEqual([['手',0,28,26],['袖',1,18,20]]);
      expect(actor.parts.find(p => p.partId === prior.partId)).toMatchObject({ assetId: prior.assetId, restTransform: prior.restTransform });
      expect(disk.shots[0]!.layers[0]).toMatchObject({ id: firstLayer.id, x: disk.width/2, y: disk.height/2 });
      expect(result.omitted[0]).toMatchObject({ name: '遮罩稿', reason: expect.stringContaining('[2]') });
      const sample = (p: typeof disk) => {
        const shot = p.shots[0]!;
        const layer = evaluateShotAtTime(shot, 0, p).layers.find(row => row.id === first.layerId)!;
        return { layer, parts: resolveLayerVisualParts(p, shot, layer, 0).parts };
      };
      const oldVisual = sample(firstProject), newVisual = sample(disk);
      const oldPart = oldVisual.parts.find(row => row.partId === first.layerId + ":" + prior.partId)!;
      const newPart = newVisual.parts.find(row => row.partId === first.layerId + ":" + prior.partId)!;
      expect(newVisual.layer.x + newPart.imageTransform!.tx).toBe(oldVisual.layer.x + oldPart.imageTransform!.tx);
      expect(newVisual.layer.y + newPart.imageTransform!.ty).toBe(oldVisual.layer.y + oldPart.imageTransform!.ty);
      const reconstructed = new Uint8Array(reference.width * reference.height * 4);
      for (const part of newVisual.parts) {
        if (!part.assetId || !part.imageTransform) continue;
        const asset = disk.assets.find(row => row.id === part.assetId)!;
        const rgba = decodePngBufferToRgba(await readFile(path.join(projectRoot, asset.relativePath)));
        // Native evaluated painter order and transforms, real imported PNGs.
        const left = part.imageTransform.tx + 35, top = part.imageTransform.ty + 35;
        for (let y = 0; y < rgba.height; y++) for (let x = 0; x < rgba.width; x++) {
          const offset = (y * rgba.width + x) * 4;
          if (rgba.data[offset + 3] === 255) reconstructed.set(rgba.data.subarray(offset, offset + 4),
            ((y + top) * reference.width + x + left) * 4);
        }
      }
      expect(reconstructed).toEqual(Uint8Array.from(reference.data));
      expect(reconstructed[(35 * reference.width + 33) * 4]).toBe(200); // sleeve overlaps the hand
      await expect(add([order[1]!], first.layerId)).rejects.toThrow('已');
      expect((await service.openReadOnly(projectRoot)).project).toEqual(disk);
    }
    expect(await readFile(sourcePath)).toEqual(bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('checks the exact imported current actor, previews independent native limb trials and preserves a saved local correction', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-actor-calibration-'));
  try {
    const service = new ProjectService();
    const root = path.join(dir, '装配校准.pandastage');
    const original = await service.create(root, { name: '装配校准' });
    const scene = new ShotService().create(original.project, { name: '试演镜头', durationMs: 3000 });
    const saved = await service.save(root, scene, 1);
    const snapshot = { project: saved.project, revision: 1, openInstanceId: 3 };
    const importer = new AssetImportService({ projectService: service, getCurrentProjectSnapshot: () => snapshot });
    const autoRig = new AutoRigJobService({ disableWorkerThreads: true });
    const sourcePath = path.join(dir, '人物原稿.psd');
    const source = writePsdBuffer({ width: 200, height: 240, imageData: pixels(200, 240, 9), children: [
      section('Torso', 80, 30, 38, 60, 80), section('Head', 86, 5, 24, 24, 110),
      section('Left Upper Arm', 61, 42, 16, 34, 110), section('Left Forearm', 60, 72, 16, 33, 150),
      section('Left Hand', 60, 102, 16, 16, 180), section('Right Upper Arm', 119, 42, 16, 34, 110),
      section('Right Forearm', 119, 72, 16, 33, 150), section('Right Hand', 119, 102, 16, 16, 180),
      section('Left Thigh', 83, 89, 14, 53, 122), section('Left Shin', 83, 140, 13, 52, 150),
      section('Left Foot', 82, 190, 20, 14, 70), section('Right Thigh', 103, 89, 14, 53, 122),
      section('Right Shin', 103, 140, 13, 52, 150), section('Right Foot', 102, 190, 20, 14, 70),
    ] });
    await writeFile(sourcePath, source);
    const shotId = scene.shots[0]!.id;
    const imported = await importLayeredPsd({ sourcePath, projectRoot: root, project: snapshot.project, shotId,
      baseRevision: 1, openInstanceId: 3, operationId: randomUUID(), name: '待校准演员' },
      importer, () => false, () => snapshot, autoRig);
    const project = (await service.openReadOnly(root)).project;
    const character = project.characters.find(row => row.id === imported.characterId);
    if (character?.mode !== 'adaptive-parts') throw Error('expected imported character');
    const shot = project.shots.find(row => row.id === shotId)!;
    const layer = shot.layers.find(row => row.source.kind === 'character' && row.source.characterId === character.id)!;
    const hand = character.bones?.find(row => row.semanticSlot === 'hand.L');
    const upper = character.bones?.find(row => row.semanticSlot === 'upperArm.L');
    if (!hand || !upper) throw Error('expected exact native arm');
    const { editLayerContactMark } = await import('../../src/domain/services/LayerContactMarkService');
    const otherUpper = character.bones?.find(row => row.semanticSlot === 'upperArm.R');
    if (!otherUpper) throw Error('expected right arm');
    const prepared = new CharacterBoneService().applyBonePose(project, { shotId, layerId: layer.id, boneId: otherUpper.id,
      timeMs: frameTimeMs(10), autoKey: true }, { 'transform.rotationDeg': 10 });
    const withMark = editLayerContactMark(prepared, shotId, layer.id, {
      kind: 'contact.mark', timeMs: frameTimeMs(10), mark: { name: '手动握点', kind: 'grip', anchorBoneId: hand.id,
        start: { x: 120, y: 120 } },
    });
    await service.save(root, withMark, imported.savedRevision + 1);
    editor.open(root, (await service.openReadOnly(root)).project);
    const before = editor.getSnapshot()!, sessionId = randomUUID();
    const query = (calibration: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'query', target: { kind: 'actor-performance', shotId, layerId: layer.id,
        timeMs: frameTimeMs(10), calibration } },
    }), () => true);
    const basis = query({ kind: 'basis' });
    expect(basis).toMatchObject({ ok: true, data: { calibration: { basis: {
      status: 'sampled-geometry', fileBytesVerified: false, contactVerified: false, occlusionVerified: false,
      parts: expect.arrayContaining([expect.objectContaining({ partId: hand.partId, geometry: 'sampled', image: expect.objectContaining({ assetId: expect.any(String), recordedSha256: expect.stringMatching(/^[0-9a-f]{64}$/u), originalPsd: expect.objectContaining({sha256:createHash('sha256').update(source).digest('hex')}) }) })]),
      hands: expect.arrayContaining([expect.objectContaining({ side: 'L', boneId: hand.id, marks: [expect.objectContaining({ name: '手动握点' })] })]),
    } } } });
    const knee = query({ kind: 'knee', side: 'L' }), raise = query({ kind: 'raise-hand', side: 'L' });
    expect(knee).toMatchObject({ ok: true, data: { calibration: { trial: { status: 'native-preview-required', actualBendDeg: expect.any(Number) } } } });
    expect(raise).toMatchObject({ ok: true, data: { calibration: { trial: { status: 'native-preview-required', raisedStagePx: expect.any(Number) } } } });
    const walk = query({ kind: 'walk' });
    // A fully bone-bound turn may suppress a part-based gait. Never claim observed
    // movement if the formal evaluator cannot show it. The separate gait support
    // fixture verifies a compatible part-based route.
    expect(walk).toMatchObject({ ok: true, data: { calibration: { trial: { status: expect.stringMatching(/^(native-preview-required|unavailable)$/) } } } });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    const correction = new CharacterBoneService().applyBonePose(before.project, { shotId, layerId: layer.id,
      boneId: upper.id, timeMs: frameTimeMs(10), autoKey: true }, { 'transform.rotationDeg': 12 });
    editor.updateProject(correction, '单独校准上臂');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await service.save(root, correction, imported.savedRevision + 2);
    editor.clear();
    const reopened = (await service.openReadOnly(root)).project;
    const currentLayer = reopened.shots[0]!.layers.find(row => row.id === layer.id)!;
    expect(currentLayer.shotMotion?.tracks).toEqual(correction.shots[0]!.layers.find(row => row.id === layer.id)!.shotMotion?.tracks);
    expect(currentLayer.contactMarks).toEqual(withMark.shots[0]!.layers.find(row => row.id === layer.id)!.contactMarks);
    expect(await readFile(sourcePath)).toEqual(source);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
