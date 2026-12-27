import { planKneeAudition, planKneePlaceholder } from '../../src/domain/services/KneeAuditionService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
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
