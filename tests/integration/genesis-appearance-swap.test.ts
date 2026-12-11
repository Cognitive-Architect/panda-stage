import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ProjectSchema, type ImageAsset, type Project } from '../../src/domain';
import { CharacterBoneService } from '../../src/domain/services/CharacterBoneService';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { createGenesisActor } from '../../src/domain/services/GenesisActorService';
import { LayerService } from '../../src/domain/services/LayerService';
import { createPresetEvents } from '../../src/domain/actions/createPresetEvents';
import { applyPresetEvents } from '../../src/domain/actions/applyPresetEvents';
import { ShotService } from '../../src/domain/services/ShotService';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { planCharacterAppearance } from '../../src/domain/services/CharacterAppearanceService';
import { resolveShotVisualParts } from '../../src/domain/selectors/visualParts';
import { scanAssetReferences } from '../../src/domain/validators/referenceScanner';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { renderGenesisActorImages } from '../../src/main/services/genesis-actor-art';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectResourceImportService } from '../../src/main/services/ProjectResourceImportService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

async function scene() {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-appearance-'));
  folders.push(folder);
  const root = path.join(folder, 'scene.pandastage');
  const service = new ProjectService();
  let project = (await service.create(root, { name: '测试换源' })).project;
  const writeArt = async (name: string, width: number, height: number, bytes: Uint8Array) => {
    const id = randomUUID();
    const relativePath = `assets/${id}.png`;
    const asset: ImageAsset = { id, relativePath, width, height, kind: 'image', name,
      mimeType: 'image/png', usage: 'uncategorized', keywords: [],
      sha256: createHash('sha256').update(bytes).digest('hex') };
    await writeFile(path.join(root, relativePath), bytes);
    project = ProjectSchema.parse({ ...project, assets: [...project.assets, asset] });
    return asset;
  };
  const rigs = new Map<string, ImageAsset>(), images = new Map<string, ImageAsset>();
  const load = async (template: 'rig' | 'image', collection: typeof rigs) => {
    const actor = { name: template === 'rig' ? '骨骼替身' : '整图替身', template,
      placeholder: true, color: 'jade' as const };
    for (const [key, bytes] of renderGenesisActorImages(actor)) {
      const buffer = Buffer.from(bytes);
      collection.set(key, await writeArt(`${template}-${key}`, buffer.readUInt32BE(16), buffer.readUInt32BE(20), bytes));
    }
    const result = createGenesisActor(project, actor, collection);
    project = result.project;
    return result.character;
  };
  const rig = await load('rig', rigs), whole = await load('image', images);
  if (rig.mode !== 'adaptive-parts' || whole.mode !== 'single-image') throw new Error('Unexpected fixture character');
  const createSolid = async (name: string, width: number, height: number, color: number[]) => {
    const data = new Uint8Array(width * height * 4);
    for (let index = 0; index < data.length; index += 4) data.set(color, index);
    return writeArt(name, width, height, encodeRgbaPng({ width, height, data }));
  };
  const newWhole = await createSolid('真实整图', 228, 508, [241, 119, 46, 255]);
  const newTorso = await createSolid('真实加倍躯干', 144, 138, [102, 40, 220, 255]);
  const ownTorso = await createSolid('实例私有躯干', 72, 69, [200, 150, 40, 255]);
  const torso = rig.parts.find(p => p.displayName === '躯干')!;
  const torsoBone = rig.bones!.find(b => b.partId === torso.partId)!;
  expect(torsoBone).toBeDefined();
  const shots = new ShotService();
  project = shots.create(shots.create(project, { name: '双人开场', durationMs: 1500 }), { name: '回声', durationMs: 1500 });
  const [first, second] = project.shots;
  if (!first || !second) throw new Error('Expected shots');
  const place = new LayerService();
  const addWhole = (shotId: string) => {
    const result = place.createFromAsset(project, shotId, { version: 2, type: 'character-expression',
      characterId: whole.id, expressionId: whole.defaultExpressionId, assetId: whole.baseAssetId!,
      position: { x: 1170, y: 490 },
    });
    project = result.project;
    return result.layer.id;
  };
  const addRig = (shotId: string) => {
    const result = place.createFromAdaptiveCharacter(project, shotId, rig.id, { x: 665, y: 500 });
    project = result.project;
    return result.layer.id;
  };
  const r1 = addRig(first.id), w1 = addWhole(first.id), r2 = addRig(second.id), w2 = addWhole(second.id);
  project = new CharacterBoneService().applyBonePose(project, { shotId: first.id, layerId: r1,
    boneId: torsoBone.id, timeMs: 250 }, { 'transform.rotationDeg': 18 });
  project = place.updateTransform(project, first.id, w1, { x: 1170, y: 490, scale: 1.15, rotationDeg: 9, opacity: 1, flipX: false });
  project = applyPresetEvents(project, first.id, createPresetEvents(project, first.id, w1, 'move-to', {
    startMs: 0, durationMs: 500, targetX: 1212, targetY: 510,
  }));
  project = upsertCharacterActionEvent(project, first.id, r1, { actionId: rig.actions![0]!.id, startMs: 0, endMs: 1000 });
  project = new CharacterPartInstanceService().replace(project, {
    shotId: second.id, layerId: r2, partId: torso.partId, source: {
      kind: 'image', assetId: ownTorso.id, imageMapping: {
        sourceWidth: 72, sourceHeight: 69, crop: { x: 0, y: 0, width: 72, height: 69 }, exportScale: 1,
      },
    },
  });
  const privateClip = createCharacterPartAnimationClip(project, second.id, r2);
  privateClip.adaptiveBasis.parts = privateClip.adaptiveBasis.parts.map(part =>
    part.target.partId === torso.partId && part.visualSource.kind === 'image'
      ? { ...part, visualSource: { ...part.visualSource, assetId: ownTorso.id } } : part);
  project = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id === second.id
    ? { ...shot, layers: shot.layers.map(layer => layer.id === r2 ? { ...layer, shotMotion: privateClip } : layer) }
    : shot) });
  project = new DialogueService().createManyTimed(project, { shotId: first.id, lines: [
    { characterId: rig.id, speakerLayerId: r1, text: '镜头开始。', startMs: 500, endMs: 1000, durationMode: 'manual' },
    { characterId: whole.id, speakerLayerId: w1, text: '收到。', startMs: 1000, endMs: 1500, durationMode: 'manual' },
  ] }).project;
  project = shots.saveShotTemplate(project, first.id, { name: '同一角色模板' });
  await service.save(root, project);
  return { folder, root, service, project, rig, whole, torso, newWhole, newTorso, ownTorso, r1, w1, r2, w2 };
}

it('swaps compatible art across shots without rebinding, thawing keys or inserting history on preview', async () => {
  const { folder, root, service, project, rig, whole, torso, newWhole, newTorso, ownTorso, r1, w1, r2, w2 } = await scene();
  const files = await readdir(path.join(root, 'assets'));
  const projectFile = path.join(root, 'project.json');
  await writeFile(projectFile, JSON.stringify({ ...project, schemaVersion: 56 }));
  expect((await service.openReadOnly(root)).project).toEqual(project);
  expect(JSON.parse(await readFile(projectFile, 'utf8')).schemaVersion).toBe(56);
  const store = new EditorProjectStore();
  store.open(root, project);
  const model = store.getSnapshot()!;
  const rigInput = { characterId: rig.id, choices: [{ slot: { kind: 'part' as const, partId: torso.partId }, assetId: newTorso.id }] };
  const wholeInput = { characterId: whole.id, choices: [{ slot: { kind: 'whole' as const }, assetId: newWhole.id }], promote: true };
  const rigPlan = planCharacterAppearance(model.project, rigInput);
  const candidate = planCharacterAppearance(rigPlan.project, wholeInput);
  expect(rigPlan).toMatchObject({ affectedLayers: 2, templateCount: 1, overriddenLayers: 1, retainedFrozenLayers: 1 });
  expect(candidate).toMatchObject({ affectedLayers: 2, templateCount: 1 });
  const template = candidate.project.shotTemplates?.[0];
  if (!template) throw new Error('Expected the preserved shot template');
  const frozen = template.snapshot.layers.find(layer =>
    layer.source.kind === 'character' && layer.source.characterId === rig.id)!.shotMotion?.adaptiveBasis;
  expect(frozen?.parts.find(part => part.target.partId === torso.partId)?.visualSource).toMatchObject({ assetId: newTorso.id });
  expect(store.getSnapshot()).toBe(model);
  expect(store.history.getSnapshot().undoCount).toBe(0);
  expect((await service.openReadOnly(root)).project).toEqual(project);
  expect(await readdir(path.join(root, 'assets'))).toEqual(files);
  const beforeLayers = project.shots.flatMap(s => s.layers);
  const afterLayers = candidate.project.shots.flatMap(s => s.layers);
  for (const id of [r1, r2, w1, w2]) {
    const before = beforeLayers.find(layer => layer.id === id)!, after = afterLayers.find(layer => layer.id === id)!;
    expect(after.source).toEqual(before.source);
    expect(after.shotMotion?.tracks).toEqual(before.shotMotion?.tracks);
    expect(after.shotMotion?.adaptiveBasis?.fixedCharacterCenter).toEqual(before.shotMotion?.adaptiveBasis?.fixedCharacterCenter);
    expect(after.characterPartOverrides).toEqual(before.characterPartOverrides);
    expect({ ...after, shotMotion: undefined }).toEqual({ ...before, shotMotion: undefined });
  }
  expect(candidate.project.shots.map(s => s.dialogues)).toEqual(project.shots.map(s => s.dialogues));
  expect(candidate.project.shots.map(s => s.timelineEvents)).toEqual(project.shots.map(s => s.timelineEvents));
  expect(candidate.project.shots.flatMap(s => s.audioClips)).toEqual([]);
  const switchedRig = candidate.project.characters.find(c => c.id === rig.id);
  const switchedWhole = candidate.project.characters.find(c => c.id === whole.id);
  expect(switchedRig).toMatchObject({ actions: rig.actions, bones: rig.bones, appearanceStatus: 'placeholder' });
  expect(switchedWhole).toMatchObject({ baseAssetId: newWhole.id, defaultExpressionId: whole.defaultExpressionId });
  expect(switchedWhole?.appearanceStatus).toBeUndefined();
  expect(switchedWhole?.mouthPoseSet?.poses.map(p => p.id)).toEqual(whole.mouthPoseSet?.poses.map(p => p.id));

  const visuals = (p: Project, shotIndex: number, time: number) => {
    const shot = p.shots[shotIndex]!;
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, time));
  };
  const torsoVisual = (p: Project, index: number, layerId: string) =>
    visuals(p, index, 250).find(v => v.ownerLayerId === layerId)?.parts.find(
      p => p.source.kind === 'adaptive-part' && p.source.characterPartId === torso.partId);
  expect(torsoVisual(project, 0, r1)?.assetId).toBe(torso.assetId);
  const afterTorso = torsoVisual(candidate.project, 0, r1);
  expect(afterTorso?.assetId).toBe(newTorso.id);
  const oldTorso = torsoVisual(project, 0, r1);
  expect(afterTorso?.imageTransform?.a).toBeCloseTo(oldTorso!.imageTransform!.a / 2);
  expect(afterTorso?.imageTransform?.tx).toBeCloseTo(oldTorso!.imageTransform!.tx);
  expect(torsoVisual(candidate.project, 1, r2)?.assetId).toBe(ownTorso.id);
  const pickWhole = (p: Project) => visuals(p, 0, 250).find(v => v.ownerLayerId === w1)?.parts[0];
  expect(pickWhole(candidate.project)?.assetId).toBe(newWhole.id);
  expect(pickWhole(candidate.project)?.localRect).toEqual(pickWhole(project)?.localRect);
  expect(visuals(candidate.project, 0, 542).find(v => v.ownerLayerId === r1)?.activeFace?.source).toBe('mouth');
  expect(visuals(candidate.project, 0, 542).find(v => v.ownerLayerId === w1)?.activeFace?.source).toBe('expression');
  const adjusted = planCharacterAppearance(candidate.project, { ...wholeInput, wholeAdjustment: {
    scale: 1.5, offsetX: 20, offsetY: -15,
  } }).project;
  const speech = visuals(candidate.project, 0, 1042).find(v => v.ownerLayerId === w1)!;
  const adjustedSpeech = visuals(adjusted, 0, 1042).find(v => v.ownerLayerId === w1)!;
  expect(adjustedSpeech.activeFace?.source).toBe('mouth');
  expect(adjustedSpeech.parts[0]?.assetId).toBe(speech.parts[0]?.assetId);
  expect(adjustedSpeech.parts[0]?.localRect).toMatchObject({
    x: 20 - speech.parts[0]!.localRect.width * 0.75,
    y: -15 - speech.parts[0]!.localRect.height * 0.75,
  });
  expect(scanAssetReferences(candidate.project, newTorso.id).length).toBeGreaterThan(1);
  expect(scanAssetReferences(candidate.project, newWhole.id).length).toBeGreaterThan(1);

  expect(() => planCharacterAppearance(project, { ...rigInput,
    choices: [{ ...rigInput.choices[0]!, assetId: newWhole.id }],
  })).toThrow('保持原骨架和接点');
  expect(store.getSnapshot()).toBe(model);

  const guard = { snapshot: model, projectInstanceId: store.getProjectInstanceId()!, onStale: () => new Error('stale') };
  store.editProject(p => planCharacterAppearance(p, rigInput).project, { guard, label: '兼容换源' });
  expect(() => store.editProject(p => planCharacterAppearance(p, wholeInput).project, { guard })).toThrow('stale');
  store.editProject(p => planCharacterAppearance(p, wholeInput).project, '兼容换源');
  expect(store.history.getSnapshot().undoCount).toBe(2);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()?.project.characters.find(c => c.id === whole.id)).toEqual(whole);
  expect(store.redo()).toBe(true);
  expect(store.getSnapshot()?.project.characters).toEqual(candidate.project.characters);
  await service.save(root, store.getSnapshot()!.project);
  const moved = path.join(folder, 'moved.pandastage');
  await rename(root, moved);
  expect(JSON.parse(await readFile(path.join(moved, 'project.json'), 'utf8')).schemaVersion).toBe(57);
  const reopened = (await service.openReadOnly(moved)).project;
  expect(pickWhole(reopened)?.assetId).toBe(newWhole.id);
  expect(torsoVisual(reopened, 0, r1)?.assetId).toBe(newTorso.id);
  expect(await readdir(path.join(moved, 'assets'))).toEqual(files);
  const target = path.join(folder, 'copy.pandastage');
  const opening = await service.create(target, { name: '拷贝' });
  const context = { projectRoot: target, project: opening.project, baseRevision: 0, openInstanceId: 2 };
  const transfer = new ProjectResourceImportService({ projectService: service, getCurrentProjectSnapshot: () =>
    ({ project: opening.project, revision: 0, openInstanceId: 2 }) });
  const source = await transfer.selectSourceProject(context, moved);
  if (!source.ok || source.status !== 'selected') throw new Error('Unable to acquire source token');
  await transfer.importResources({ ...context, sourceToken: source.sourceToken, resources: [
    { kind: 'character', id: whole.id }, { kind: 'character', id: rig.id },
  ] });
  const copied = (await service.openReadOnly(target)).project;
  expect(copied.characters.find(c => c.mode === 'single-image')).toMatchObject({
    singleImageFraming: { width: 114, height: 254, scale: 1, offsetX: 0, offsetY: 0 },
  });
  expect(copied.assets.some(a => a.sha256 === newTorso.sha256)).toBe(true);

  const sample = process.env.PANDA_G1D_FIXTURE_OUTPUT;
  if (sample) {
    await cp(moved, sample, { recursive: true, force: false, errorOnExist: true });
    await writeFile(path.join(sample, 'appearance-before.json'), JSON.stringify(project));
    await writeFile(path.join(sample, 'appearance-after.json'), JSON.stringify(reopened));
  }
});

it('uses the same plan in the CLI and verifies actual project bytes before commit or history', async () => {
  const { root, project, whole, newWhole } = await scene();
  const { AssetCanvasImageService } = await import('../../src/main/services/AssetCanvasImageService');
  const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
  const { executeCharacterAppearanceAutomation } = await import('../../src/renderer/shell/characterAppearanceAutomation');
  const { editorProjectStore: live } = await import('../../src/renderer/stores/EditorProjectStore');
  live.open(root, project);
  const reader = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => live.getSnapshot() });
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: live.getProjectInstanceId()! };
  const input = { session, characterId: whole.id, choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }] };
  const execute = (command: unknown) => executeCharacterAppearanceAutomation(
    DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId: session.sessionId, deadlineMs: Date.now() + 15_000, appVersion: 'test', command,
    }), () => true, request => reader.read(request),
  );
  const before = live.getSnapshot()!;
  try {
    const plan = await execute({ ...input, name: 'character.appearance.plan' });
    expect(plan).toMatchObject({ ok: true, data: { changed: false, revision: before.revision, affectedLayers: 2 } });
    const apply = { ...input, name: 'character.appearance.apply', expectedRevision: before.revision };
    const assetFile = path.join(root, newWhole.relativePath);
    await rename(assetFile, `${assetFile}.hold`);
    try {
      expect(await execute(apply)).toMatchObject({ ok: false, message: expect.stringContaining('无法读取') });
      expect(live.getSnapshot()).toBe(before);
      expect(live.history.getSnapshot().undoCount).toBe(0);
    } finally {
      await rename(`${assetFile}.hold`, assetFile);
    }
    expect(await execute(apply)).toMatchObject({ ok: true, data: { changed: true, dirty: true } });
    expect(live.history.getSnapshot().undoCount).toBe(1);
    expect(await execute(apply)).toMatchObject({ ok: false, message: expect.stringContaining('项目已变化') });
    expect(live.undo()).toBe(true);
    expect(live.getSnapshot()?.project).toEqual(project);
  } finally {
    live.clear();
  }
});
