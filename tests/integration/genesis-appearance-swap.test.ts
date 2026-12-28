import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ProjectSchema, type ImageAsset, type Project } from '../../src/domain';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { upsertExpressionEventAtTime } from '../../src/domain/services/ExpressionEventService';
import { setManualMouthPose } from '../../src/domain/services/mouthPoses';
import { CharacterBoneService } from '../../src/domain/services/CharacterBoneService';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { createGenesisActor, GENESIS_ACTOR_COLORS, GENESIS_ACTOR_TEMPLATES } from '../../src/domain/services/GenesisActorService';
import { LayerService } from '../../src/domain/services/LayerService';
import { createPresetEvents } from '../../src/domain/actions/createPresetEvents';
import { applyPresetEvents } from '../../src/domain/actions/applyPresetEvents';
import { ShotService } from '../../src/domain/services/ShotService';
import { resolveLayerAttachmentTargets } from '../../src/domain/layer-attachment';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { assertCharacterAppearanceConfirmed, planCharacterAppearance, type CharacterAppearanceInput } from '../../src/domain/services/CharacterAppearanceService';
import { resolveShotVisualParts } from '../../src/domain/selectors/visualParts';
import { scanAssetReferences } from '../../src/domain/validators/referenceScanner';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { isBundledGenesisFace } from '../../src/domain/services/genesis-face-art';
import { renderGenesisActorImages } from '../../src/main/services/genesis-actor-art';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { readImageSourceEvidence, recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectResourceImportService } from '../../src/main/services/ProjectResourceImportService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

// Reuse immutable pixels but keep real, separately written assets in each project.
const fixtureActorArt = new Map<'rig' | 'image', ReturnType<typeof renderGenesisActorImages>>();

async function scene() {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-appearance-'));
  folders.push(folder);
  const root = path.join(folder, 'scene.pandastage');
  const service = new ProjectService();
  let project = (await service.create(root, { name: '测试换源' })).project;
  const pendingAssets: ImageAsset[] = [];
  const registerArt = () => {
    project = ProjectSchema.parse({ ...project, assets: [...project.assets, ...pendingAssets.splice(0)] });
  };
  const writeArt = async (name: string, width: number, height: number, bytes: Uint8Array) => {
    const id = randomUUID();
    const relativePath = `assets/${id}.png`;
    const asset: ImageAsset = { id, relativePath, width, height, kind: 'image', name,
      mimeType: 'image/png', usage: 'uncategorized', keywords: [],
      sha256: createHash('sha256').update(bytes).digest('hex') };
    await writeFile(path.join(root, relativePath), bytes);
    pendingAssets.push(asset);
    return asset;
  };
  const rigs = new Map<string, ImageAsset>(), images = new Map<string, ImageAsset>();
  const load = async (template: 'rig' | 'image', collection: typeof rigs) => {
    const actor = { name: template === 'rig' ? '骨骼替身' : '整图替身', template,
      placeholder: true, color: 'jade' as const };
    let art = fixtureActorArt.get(template);
    if (!art) {
      art = renderGenesisActorImages(actor);
      fixtureActorArt.set(template, art);
    }
    for (const [key, bytes] of art) {
      const buffer = Buffer.from(bytes);
      collection.set(key, await writeArt(`${template}-${key}`, buffer.readUInt32BE(16), buffer.readUInt32BE(20), bytes));
    }
    registerArt();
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
  const rigHead = rig.parts.find(p => p.source.sourceId === 'genesis:v1:head')!;
  if (!rigHead.imageMapping) throw new Error("Expected registered head image");
  const newHead = await createSolid('真实头部', rigHead.imageMapping.crop.width, rigHead.imageMapping.crop.height, [216, 143, 121, 255]);
  const realSmile = await createSolid('正式微笑', 228, 508, [131, 178, 230, 255]);
  const ownTorso = await createSolid('实例私有躯干', 72, 69, [200, 150, 40, 255]);
  registerArt();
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
  return { folder, root, service, project, rig, whole, torso, newWhole, newTorso, ownTorso, r1, w1, r2, w2, rigHead, newHead, realSmile };
}

it('swaps compatible art across shots without rebinding, thawing keys or inserting history on preview', async () => {
  const { folder, root, service, project, rig, whole, torso, newWhole, newTorso, ownTorso, r1, w1, r2, w2 } = await scene();
  const files = await readdir(path.join(root, 'assets'));
  const projectFile = path.join(root, 'project.json');
  for (const schemaVersion of [56, 57, 58, 59, 60]) {
    await writeFile(projectFile, JSON.stringify({ ...project, schemaVersion }));
    expect((await service.openReadOnly(root)).project).toEqual(project);
    expect(JSON.parse(await readFile(projectFile, 'utf8')).schemaVersion).toBe(schemaVersion);
  }
  const store = new EditorProjectStore();
  store.open(root, project);
  const model = store.getSnapshot()!;
  const rigInput = { characterId: rig.id, choices: [{ slot: { kind: 'part' as const, partId: torso.partId }, assetId: newTorso.id }] };
  const wholeInput = { characterId: whole.id, choices: [{ slot: { kind: 'whole' as const }, assetId: newWhole.id }], promote: true };
  const unconfirmed = planCharacterAppearance(project, wholeInput);
  expect(() => assertCharacterAppearanceConfirmed(unconfirmed)).toThrow('旧替身表情和口型');
  const resolvedWhole = { ...wholeInput, legacyFaceChoices: Object.fromEntries(
    unconfirmed.legacyFaces.map(row => [row.sourceAssetId, 'default'])) };
  const rigPlan = planCharacterAppearance(model.project, rigInput);
  const candidate = planCharacterAppearance(rigPlan.project, resolvedWhole);
  assertCharacterAppearanceConfirmed(candidate);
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
  expect(() => store.editProject(p => planCharacterAppearance(p, resolvedWhole).project, { guard })).toThrow('stale');
  store.editProject(p => planCharacterAppearance(p, resolvedWhole).project, '兼容换源');
  expect(store.history.getSnapshot().undoCount).toBe(2);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()?.project.characters.find(c => c.id === whole.id)).toEqual(whole);
  expect(store.redo()).toBe(true);
  expect(store.getSnapshot()?.project.characters).toEqual(candidate.project.characters);
  await service.save(root, store.getSnapshot()!.project);
  const moved = path.join(folder, 'moved.pandastage');
  await rename(root, moved);
  expect(JSON.parse(await readFile(path.join(moved, 'project.json'), 'utf8')).schemaVersion).toBe(project.schemaVersion);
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
}, 20_000);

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
    const firstApply = { ...input, name: 'character.appearance.apply', expectedRevision: before.revision };
    expect(await execute({ ...firstApply, requireCompletePerformance: true })).toMatchObject({ ok: false, message: expect.stringContaining('单个骨骼出场') });
    expect(live.getSnapshot()).toBe(before);
    expect(await execute(firstApply)).toMatchObject({ ok: false, message: expect.stringContaining('旧替身表情和口型') });
    const { legacyFaces } = planCharacterAppearance(project, input as Parameters<typeof planCharacterAppearance>[1]);
    expect(legacyFaces).toHaveLength(2);
    const apply = { ...firstApply, legacyFaceChoices: Object.fromEntries(legacyFaces.map(row => [row.sourceAssetId, 'default'])) };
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

it('uses explicit corresponding art or default on formal mouth and expression tracks without replacing independent art', async () => {
  const { root, service, project: base, rig, whole, rigHead, newHead, newWhole, newTorso, realSmile, r1, w1, w2 } = await scene();
  const ownExpression = { id: randomUUID(), name: '我的笑', assetId: newTorso.id };
  const ownMouth = { id: randomUUID(), name: '我的口型', target: { kind: 'face' as const },
    source: { kind: 'image' as const, assetId: newTorso.id } };
  const happy = whole.expressions.find(entry => entry.name === '高兴')!;
  const second = base.shots[1]!;
  const project = ProjectSchema.parse({
    ...base,
    characters: base.characters.map(c => c.id === whole.id ? { ...whole, expressions: [...whole.expressions, ownExpression],
      mouthPoseSet: { ...whole.mouthPoseSet!, poses: [...whole.mouthPoseSet!.poses, ownMouth] } } : c),
    shots: base.shots.map(shot => shot.id === second.id ? { ...shot,
      layers: shot.layers.map(layer => layer.id === w2 ? { ...layer, source: { ...layer.source, expressionId: happy.id } } : layer),
    } : shot),
  });
  const first = planCharacterAppearance(project, {
    characterId: whole.id, choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }], promote: true,
    legacyFaceChoices: { [happy.assetId!]: realSmile.id, [whole.mouthOpenAssetId!]: 'default' },
  });
  assertCharacterAppearanceConfirmed(first);
  const face = planCharacterAppearance(first.project, {
    characterId: rig.id, choices: [{ slot: { kind: 'part', partId: rigHead.partId }, assetId: newHead.id }],
    legacyFaceChoices: { [rig.expressions!.find(e => e.name === '高兴')!.assetId!]: 'default',
      [rig.mouthOpenAssetId!]: 'default' },
  });
  assertCharacterAppearanceConfirmed(face);
  await service.save(root, face.project);
  const saved = (await service.openReadOnly(root)).project;
  const draw = (shotIndex: number, time: number, layer: string) => {
    const shot = saved.shots[shotIndex]!;
    return resolveShotVisualParts(saved, shot, evaluateExportShotAtTime(saved, shot, time))
      .find(value => value.ownerLayerId === layer)!;
  };
  expect(draw(0, 1042, w1).activeFace).toMatchObject({ source: 'mouth' });
  expect(draw(0, 1042, w1).parts[0]?.assetId).toBe(newWhole.id);
  expect(draw(1, 10, w2).parts[0]?.assetId).toBe(realSmile.id);
  expect(draw(0, 542, r1).activeFace).toMatchObject({ source: 'mouth' });
  expect(draw(0, 542, r1).parts.some(part => part.assetId === newHead.id)).toBe(true);
  expect(saved.characters.find(c => c.id === whole.id)?.expressions).toContainEqual(ownExpression);
  expect(saved.characters.find(c => c.id === whole.id)?.mouthPoseSet?.poses).toContainEqual(ownMouth);
  expect(saved.shots.map(s => s.dialogues)).toEqual(project.shots.map(s => s.dialogues));
  expect(saved.shots.map(s => s.timelineEvents)).toEqual(project.shots.map(s => s.timelineEvents));
  expect(saved.assets).toEqual(project.assets);
});


it.each(['corresponding image', 'new default'] as const)('replaces the original neutral face using %s after changing the default', async (choice) => {
  const { root, service, project: base, whole, newWhole, realSmile, w1 } = await scene();
  const neutral = whole.expressions.find(entry => entry.name === '默认')!;
  const happy = whole.expressions.find(entry => entry.name === '高兴')!;
  const restPoseId = whole.mouthPoseSet!.restPoseId;
  const shotId = base.shots[0]!.id;
  let project = new CharacterService().setDefaultExpression(base, whole.id, happy.id);
  project = upsertExpressionEventAtTime(project, shotId, w1, happy.id, 0);
  project = upsertExpressionEventAtTime(project, shotId, w1, neutral.id, 250);
  project = setManualMouthPose(project, shotId, w1, randomUUID(), { poseId: restPoseId, startMs: 1125, endMs: 1250 });
  await service.save(root, project);
  const draw = (p: Project, timeMs: number) => {
    const shot = p.shots[0]!;
    const layer = resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, timeMs))
      .find(value => value.ownerLayerId === w1)!;
    return { assetId: layer.parts[0]?.assetId, source: layer.activeFace?.source };
  };
  expect(draw(project, 42)).toEqual({ assetId: happy.assetId, source: 'expression' });
  expect(draw(project, 292)).toEqual({ assetId: neutral.assetId, source: 'expression' });
  expect(draw(project, 1167)).toEqual({ assetId: neutral.assetId, source: 'mouth' });

  const input = { characterId: whole.id, choices: [{ slot: { kind: 'whole' as const }, assetId: newWhole.id }], promote: true };
  const preview = planCharacterAppearance(project, input);
  expect(preview.legacyFaces).toHaveLength(2);
  expect(preview.legacyFaces).toContainEqual({
    sourceAssetId: neutral.assetId, labels: ['表情「默认」', '口型「闭嘴」'], selection: null,
  });
  expect(preview.legacyFaces.map(row => row.sourceAssetId)).not.toContain(happy.assetId);
  expect(() => assertCharacterAppearanceConfirmed(preview)).toThrow('旧替身表情和口型');
  expect(draw(preview.project, 292).assetId).toBe(newWhole.id);
  const keepNeutral = planCharacterAppearance(project, { ...input,
    choices: [{ slot: { kind: 'whole' }, assetId: neutral.assetId! }] });
  expect(keepNeutral.legacyFaces.map(row => row.sourceAssetId)).toEqual([whole.mouthOpenAssetId]);
  expect((await service.openReadOnly(root)).project).toEqual(project);

  const confirmed = planCharacterAppearance(project, { ...input, legacyFaceChoices: {
    [neutral.assetId!]: choice === 'new default' ? 'default' : realSmile.id,
    [whole.mouthOpenAssetId!]: 'default',
  } });
  assertCharacterAppearanceConfirmed(confirmed);
  const expectedNeutral = choice === 'new default' ? newWhole.id : realSmile.id;
  const assertFaces = (p: Project) => {
    expect(draw(p, 42)).toEqual({ assetId: newWhole.id, source: 'expression' });
    expect(draw(p, 292)).toEqual({ assetId: expectedNeutral, source: 'expression' });
    expect(draw(p, 1042)).toEqual({ assetId: newWhole.id, source: 'mouth' });
    expect(draw(p, 1167)).toEqual({ assetId: expectedNeutral, source: 'mouth' });
    expect(p.shots).toEqual(project.shots);
    expect(p.assets).toEqual(project.assets);
    expect(p.characters.find(c => c.id === whole.id)).toMatchObject({
      id: whole.id, defaultExpressionId: happy.id,
      expressions: [{ ...neutral, assetId: expectedNeutral }, { ...happy, assetId: newWhole.id }],
      mouthPoseSet: { restPoseId },
    });
  };
  assertFaces(confirmed.project);
  await service.save(root, confirmed.project);
  assertFaces((await service.openReadOnly(root)).project);
});

it('identifies only the shipped face artwork across every built-in palette', () => {
  for (const template of GENESIS_ACTOR_TEMPLATES) for (const color of GENESIS_ACTOR_COLORS) {
    const images = renderGenesisActorImages({ name: '校验来源', template, color, placeholder: true });
    for (const [kind, pixels] of images) {
      const sha256 = createHash('sha256').update(pixels).digest('hex');
      const supplied = { id: randomUUID(), kind: 'image' as const, name: '改名后的素材',
        relativePath: 'assets/test.png', mimeType: 'image/png', sha256,
        width: 1, height: 1, usage: 'uncategorized' as const, keywords: [] };
      expect(isBundledGenesisFace(supplied, template)).toBe(kind === 'open' || kind === 'happy' || kind === 'neutral');
    }
  }
});
it('persists scoped swaps, does not rebind Art or Dialogue, and protects a private appearance from subsequent shared swaps', async () => {
  const { folder, root, service, project: base, whole, newWhole, realSmile, w1, w2 } = await scene();
  const first = base.shots[0]!, second = base.shots[1]!;
  const placement = new LayerService().createFromAsset(base, first.id, { version: 2, type: 'character-expression',
    characterId: whole.id, expressionId: whole.defaultExpressionId, assetId: whole.baseAssetId!,
    position: { x: 115, y: 380 } });
  const thirdLayer = placement.layer.id;
  const project = placement.project;
  const draw = (p: Project, shotIndex: number, layerId: string, time = 42) => {
    const shot = p.shots[shotIndex]!;
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, time))
      .find(visual => visual.ownerLayerId === layerId)?.parts[0];
  };
  const makePlan = (p: Project, scope: NonNullable<CharacterAppearanceInput['scope']>, id: string, fit?: 'height') => {
    const input = { characterId: whole.id, scope, choices: [{ slot: { kind: 'whole' as const }, assetId: id }],
      ...(fit ? { wholeAdjustment: { fit, scale: 1, offsetX: 7, offsetY: 0 } } : {}) };
    const preview = planCharacterAppearance(p, input);
    const confirmed = planCharacterAppearance(p, { ...input,
      legacyFaceChoices: Object.fromEntries(preview.legacyFaces.map(row => [row.sourceAssetId, 'default'])) });
    assertCharacterAppearanceConfirmed(confirmed);
    return confirmed;
  };
  const stageOnly = makePlan(project, { kind: 'instance', shotId: first.id, layerId: w1 }, newWhole.id, 'height');
  expect(stageOnly.layerIds).toEqual([w1]);
  expect(stageOnly.project.characters).toEqual(project.characters);
  expect(draw(stageOnly.project, 0, w1)?.assetId).toBe(newWhole.id);
  expect(draw(stageOnly.project, 0, w1)?.localRect.width).toBe(114);
  expect(draw(stageOnly.project, 0, w1, 1042)?.assetId).toBe(newWhole.id);
  expect(draw(stageOnly.project, 0, thirdLayer)?.assetId).toBe(whole.baseAssetId);
  expect(draw(stageOnly.project, 1, w2)?.assetId).toBe(whole.baseAssetId);
  expect(stageOnly.project.shots[0]?.dialogues).toEqual(project.shots[0]?.dialogues);
  expect(stageOnly.project.shots[0]?.timelineEvents).toEqual(project.shots[0]?.timelineEvents);
  expect(scanAssetReferences(stageOnly.project, newWhole.id).some(ref => ref.path.includes('characterAppearance'))).toBe(true);

  const shotOnly = makePlan(project, { kind: 'shot', shotId: first.id }, realSmile.id);
  expect(new Set(shotOnly.layerIds)).toEqual(new Set([w1, thirdLayer]));
  expect(draw(shotOnly.project, 0, w1)?.assetId).toBe(realSmile.id);
  expect(draw(shotOnly.project, 0, thirdLayer)?.assetId).toBe(realSmile.id);
  expect(draw(shotOnly.project, 1, w2)?.assetId).toBe(whole.baseAssetId);
  expect(shotOnly.project.characters).toEqual(project.characters);
  expect(() => makePlan(project, { kind: 'instance', shotId: second.id, layerId: w1 }, newWhole.id)).toThrow('出场');

  const shared = makePlan(stageOnly.project, { kind: 'project' }, realSmile.id);
  expect(shared.overriddenLayers).toBe(1);
  expect(draw(shared.project, 0, w1)?.assetId).toBe(newWhole.id);
  expect(draw(shared.project, 1, w2)?.assetId).toBe(realSmile.id);
  const store = new EditorProjectStore();
  store.open(root, project);
  store.editProject(() => stageOnly.project, '单个出场换源');
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true);
  expect(draw(store.getSnapshot()!.project, 0, w1)?.assetId).toBe(whole.baseAssetId);
  expect(store.redo()).toBe(true);
  await service.save(root, store.getSnapshot()!.project);
  const reopened = (await service.openReadOnly(root)).project;
  expect(draw(reopened, 0, w1)?.assetId).toBe(newWhole.id);
  expect(draw(reopened, 0, w1, 1042)?.assetId).toBe(newWhole.id);
  expect(draw(reopened, 0, thirdLayer)?.assetId).toBe(whole.baseAssetId);

  const savedTemplate = new ShotService().saveShotTemplate(reopened, first.id, { name: '局部换源模板' });
  await service.save(root, savedTemplate);
  const destination = path.join(folder, 'scoped-copy.pandastage');
  const opening = await service.create(destination, { name: '换源复制' });
  const context = { projectRoot: destination, project: opening.project, baseRevision: 0, openInstanceId: 2 };
  const transfer = new ProjectResourceImportService({ projectService: service, getCurrentProjectSnapshot: () =>
    ({ project: opening.project, revision: 0, openInstanceId: 2 }) });
  const selection = await transfer.selectSourceProject(context, root);
  if (!selection.ok || selection.status !== 'selected') throw new Error('Expected cross-project source selection');
  const template = savedTemplate.shotTemplates!.find(entry => entry.name === '局部换源模板')!;
  const result = await transfer.importResources({ ...context, sourceToken: selection.sourceToken, resources: [{ kind: 'shot-template', id: template.id }] });
  const copied = (await service.openReadOnly(destination)).project;
  const copiedShotIndex = copied.shots.findIndex(shot => shot.id === result.createdShotIds[0]);
  const copiedLayer = copied.shots[copiedShotIndex]?.layers.find(layer => layer.characterAppearance);
  const copiedAsset = copied.assets.find(asset => asset.sha256 === newWhole.sha256);
  expect(copiedAsset?.id).not.toBe(newWhole.id);
  expect(draw(copied, copiedShotIndex, copiedLayer!.id)?.assetId).toBe(copiedAsset!.id);
});

it('swaps compatible fitted rig Art only in the selected instance without touching the private source on another', async () => {
  const { project, rig, torso, ownTorso, newTorso, r1, r2 } = await scene();
  const input = { characterId: rig.id, choices: [{ slot: { kind: 'part' as const, partId: torso.partId }, assetId: newTorso.id }] };
  const plan = planCharacterAppearance(project, { ...input, scope: { kind: 'instance', shotId: project.shots[0]!.id, layerId: r1 } });
  expect(plan.layerIds).toEqual([r1]);
  expect(plan.project.characters).toEqual(project.characters);
  expect(plan.project.shots[1]).toEqual(project.shots[1]);
  const drawTorso = (p: Project, shotIndex: number, layerId: string) => {
    const shot = p.shots[shotIndex]!;
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, 250))
      .find(visual => visual.ownerLayerId === layerId)?.parts.find(part =>
        part.source.kind === 'adaptive-part' && part.source.characterPartId === torso.partId);
  };
  expect(drawTorso(plan.project, 0, r1)?.assetId).toBe(newTorso.id);
  expect(drawTorso(plan.project, 1, r2)?.assetId).toBe(ownTorso.id);
  const retained = planCharacterAppearance(project, { ...input, scope: { kind: 'shot', shotId: project.shots[1]!.id } });
  expect(retained.overriddenLayers).toBe(1);
  expect(retained.project).toBe(project);
});

it('borrows a foreign image through a read-only candidate and one formal file/appearance transaction', async () => {
  const target = await scene();
  const source = await scene();
  // Two independently sourced pictures have equal bytes. Approval is for the
  // target-local A only and may not be inherited by the selected source B.
  expect(target.newWhole.sha256).toBe(source.newWhole.sha256);
  const version = target.newWhole.sha256!;
  await target.service.save(target.root, recordPartSourceEvidence(target.project, target.newWhole.id, version,
    { use: 'project-use', decision: 'allowed', basis: '仅本工程原图的使用许可' }));
  const project = (await target.service.openReadOnly(target.root)).project;
  const context = { projectRoot: target.root, project, baseRevision: 0, openInstanceId: 12 };
  let active = project, revision = 0;
  const snapshot = () => ({ project: active, revision, openInstanceId: 12 });
  const { AssetImportService } = await import('../../src/main/services/AssetImportService');
  const importer = new AssetImportService({ projectService: target.service, getCurrentProjectSnapshot: snapshot });
  const transfer = new ProjectResourceImportService({ projectService: target.service, getCurrentProjectSnapshot: snapshot,
    appearanceTransactions: { importer, getSavedProject: () => active, settleRecoveredSave: () => true } });
  const targetFiles = await readdir(path.join(target.root, 'assets'));
  const sourceFiles = await readdir(path.join(source.root, 'assets'));
  const selection = await transfer.selectSourceProject({ ...context, forAppearance: true }, source.root);
  if (!selection.ok || selection.status !== 'selected') throw new Error('Expected cross-project source selection');
  const image = selection.appearanceImages?.find(entry => entry.sha256 === source.newWhole.sha256);
  if (!image?.sha256) throw new Error('Expected the verified source image');
  expect(image.id).not.toBe(source.newWhole.id);

  const read = await transfer.readAppearanceImage({ projectRoot: target.root,
    sourceToken: selection.sourceToken, assetId: image.id, sha256: image.sha256 });
  expect(read).toMatchObject({ ok: true, assetId: image.id, width: source.newWhole.width, height: source.newWhole.height });
  const input = { characterId: target.whole.id, choices: [{ assetId: image.id, slot: { kind: 'whole' as const } }],
    scope: { kind: 'instance' as const, shotId: project.shots[0]!.id, layerId: target.w1 } };
  const request = { ...context, sourceToken: selection.sourceToken, input };
  const plan = transfer.planExternalAppearance(request);
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.layerIds).toEqual([target.w1]);
  expect(plan.legacyFaces).toHaveLength(2);
  expect(await readdir(path.join(target.root, 'assets'))).toEqual(targetFiles);
  expect((await target.service.openReadOnly(target.root)).project).toEqual(project);
  const operationId = randomUUID();
  const confirmed = { ...request, operationId, input: { ...input,
    legacyFaceChoices: Object.fromEntries(plan.legacyFaces.map(row => [row.sourceAssetId, 'default'])) } };
  const result = await transfer.applyExternalAppearance(confirmed);
  if (!result.ok) throw new Error(result.message);
  const reopened = (await target.service.openReadOnly(target.root)).project;
  const imported = reopened.assets.find(asset => asset.sha256 === image.sha256 && asset.id !== target.newWhole.id);
  expect(imported).toMatchObject({ importedImageOrigin: { projectId: source.project.id, assetId: source.newWhole.id, version } });
  expect(readImageSourceEvidence(reopened, imported!.id, 'project-use')).toMatchObject({ status: 'unknown' });
  expect(readImageSourceEvidence(reopened, target.newWhole.id, 'project-use')).toMatchObject({ status: 'allowed' });
  expect(imported?.id).not.toBe(image.id);
  expect(imported?.id).not.toBe(source.newWhole.id);
  expect(reopened.characters).toEqual(project.characters);
  expect(reopened.shots[1]).toEqual(project.shots[1]);
  const chosen = reopened.shots[0]!.layers.find(layer => layer.id === target.w1);
  expect(chosen?.characterAppearance?.whole?.assetId).toBe(imported?.id);
  expect(reopened.shots[0]?.dialogues).toEqual(project.shots[0]?.dialogues);
  expect(await readdir(path.join(target.root, 'assets'))).toHaveLength(targetFiles.length + 1);
  expect(await readdir(path.join(source.root, 'assets'))).toEqual(sourceFiles);
  expect((await source.service.openReadOnly(source.root)).project).toEqual(source.project);
  expect(await transfer.applyExternalAppearance(confirmed)).toEqual(result);

  active = reopened; revision = result.savedRevision;
  const current = { ...context, project: active, baseRevision: revision };
  const again = await transfer.selectSourceProject({ ...current, forAppearance: true }, source.root);
  if (!again.ok || again.status !== 'selected') throw new Error('Expected refreshed source selection');
  const sameOrigin = again.appearanceImages!.find(row => row.sha256 === image.sha256)!;
  const scoped = { ...input, choices: [{ ...input.choices[0]!, assetId: sameOrigin.id }],
    scope: { ...input.scope, shotId: project.shots[1]!.id, layerId: target.w2 } };
  const next = { ...current, input: scoped, sourceToken: again.sourceToken };
  const nextPlan = transfer.planExternalAppearance(next);
  if (!nextPlan.ok) throw new Error(nextPlan.message);
  const reused = await transfer.applyExternalAppearance({ ...next, operationId: randomUUID(),
    input: { ...scoped, legacyFaceChoices: Object.fromEntries(nextPlan.legacyFaces.map(row => [row.sourceAssetId, 'default'])) } });
  if (!reused.ok) throw new Error(reused.message);
  expect(reused.project.shots[1]!.layers.find(row => row.id === target.w2)?.characterAppearance?.whole?.assetId).toBe(imported!.id);
  expect(await readdir(path.join(target.root, 'assets'))).toHaveLength(targetFiles.length + 1);
});

it('parks a rig during a scoped whole-image swap, preserves the root and voice, then restores after reopening', async () => {
  const { folder, root, service, project: base, rig, newWhole, newTorso, torso, r1, r2, w1 } = await scene();
  const shotId = base.shots[0]!.id;
  let project = applyPresetEvents(base, shotId, createPresetEvents(base, shotId, r1, 'move-to', {
    startMs: 0, durationMs: 500, targetX: 712, targetY: 510,
  }));
  project = new CharacterPartInstanceService().replace(project, {
    shotId, layerId: r1, partId: torso.partId, source: {
      kind: 'image', assetId: newTorso.id,
      imageMapping: { sourceWidth: 144, sourceHeight: 138, crop: { x: 0, y: 0, width: 144, height: 138 }, exportScale: 1 },
    },
  });
  project = new LayerService().setParent(project, shotId, w1, r1, 0, { kind: 'character-part', partId: torso.partId });
  const getShot = (p: Project) => p.shots.find(shot => shot.id === shotId)!;
  const getLayer = (p: Project, id: string) => getShot(p).layers.find(layer => layer.id === id)!;
  const draw = (p: Project, time: number) => {
    const shot = getShot(p);
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, time)).find(part => part.ownerLayerId === r1)!;
  };
  const scope = { kind: 'instance' as const, shotId, layerId: r1 };
  const pauseInput = { characterId: rig.id, scope, rigAppearance: 'whole' as const,
    choices: [{ slot: { kind: 'whole' as const }, assetId: newWhole.id }] };
  const paused = planCharacterAppearance(project, pauseInput);
  expect(paused.performance).toMatchObject({ pausedActions: 1, pausedAttachments: 1, conflicts: [] });
  expect(paused.performance!.pausedTracks).toBeGreaterThan(0);
  expect(getLayer(paused.project, r1).shotMotion?.adaptiveBasis).toBeUndefined();
  expect(getShot(paused.project).timelineEvents.some(event => event.type === 'character-action' && event.layerId === r1)).toBe(false);
  expect(getLayer(paused.project, w1).parentAttachment).toBeUndefined();
  expect(getLayer(paused.project, w1).parkedRigParents?.[0]?.parentId).toBe(r1);
  expect(getLayer(paused.project, r1).source).toEqual(getLayer(project, r1).source);
  expect(getShot(paused.project).dialogues).toEqual(getShot(project).dialogues);
  expect(getShot(paused.project).camera).toEqual(getShot(project).camera);
  expect(paused.project.shots[1]?.layers.find(layer => layer.id === r2)).toEqual(base.shots[1]?.layers.find(layer => layer.id === r2));
  expect(draw(paused.project, 542).parts.map(part => part.assetId)).toEqual([newWhole.id]);
  expect(draw(paused.project, 250).ownerTransform).toEqual(draw(project, 250).ownerTransform);
  expect(scanAssetReferences(paused.project, newTorso.id).some(ref => ref.path.includes('parkedRigPerformance'))).toBe(true);
  const repeat = planCharacterAppearance(paused.project, pauseInput);
  expect(repeat.project).toBe(paused.project);
  const store = new EditorProjectStore();
  store.open(root, project);
  store.editProject(() => paused.project, '切换整图');
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true);
  expect(getLayer(store.getSnapshot()!.project, r1).parkedRigPerformance).toBeUndefined();
  expect(store.redo()).toBe(true);

  const afterRootEdit = new LayerService().updateTransform(store.getSnapshot()!.project, shotId, r1,
    { x: 676, y: 518, scale: 1.25, rotationDeg: 0, opacity: 1, flipX: false });
  const shotService = new ShotService();
  const copiedTemplate = shotService.saveShotTemplate(afterRootEdit, shotId, { name: '待恢复段落' });
  await service.save(root, copiedTemplate);
  const reopened = (await service.openReadOnly(root)).project;
  expect(draw(reopened, 42).parts[0]?.assetId).toBe(newWhole.id);
  const recovery = planCharacterAppearance(reopened, { characterId: rig.id, scope, choices: [], rigAppearance: 'restore' });
  expect(recovery.performance).toMatchObject({ restoredActions: 1, conflicts: [] });
  expect(recovery.performance!.restoredTracks).toBe(paused.performance!.pausedTracks);
  expect(getLayer(recovery.project, r1).x).toBe(676);
  expect(getLayer(recovery.project, r1).parkedRigPerformance).toBeUndefined();
  expect(getLayer(recovery.project, r1).shotMotion?.adaptiveBasis).toEqual(getLayer(project, r1).shotMotion?.adaptiveBasis);
  expect(getLayer(recovery.project, r1).characterPartOverrides).toEqual(getLayer(project, r1).characterPartOverrides);
  expect(getLayer(recovery.project, w1).parentAttachment).toEqual(getLayer(project, w1).parentAttachment);
  expect(draw(recovery.project, 250).parts.some(part => part.assetId === newTorso.id)).toBe(true);
  expect(getShot(recovery.project).dialogues).toEqual(getShot(project).dialogues);
  const editedParent = new LayerService().setParent(reopened, shotId, w1, null, 250);
  const withConflict = planCharacterAppearance(editedParent, { characterId: rig.id, scope, choices: [], rigAppearance: 'restore' });
  expect(withConflict.performance?.retainedAttachments).toBe(1);
  expect(getLayer(withConflict.project, w1).parentLayerId).toBeUndefined();
  expect(getLayer(withConflict.project, w1).parkedRigParents).toHaveLength(1);
  const template = reopened.shotTemplates!.find(template => template.name === '待恢复段落')!;
  const destination = path.join(folder, 'parked-copy.pandastage');
  const opened = await service.create(destination, { name: '恢复复制' });
  const context = { projectRoot: destination, project: opened.project, baseRevision: 0, openInstanceId: 1 };
  const transfer = new ProjectResourceImportService({ projectService: service, getCurrentProjectSnapshot: () =>
    ({ project: opened.project, revision: 0, openInstanceId: 1 }) });
  const selected = await transfer.selectSourceProject(context, root);
  if (!selected.ok || selected.status !== 'selected') throw new Error('Expected project source');
  const copied = await transfer.importResources({ ...context, sourceToken: selected.sourceToken,
    resources: [{ kind: 'shot-template', id: template.id }] });
  const copiedShot = copied.project.shots.find(shot => shot.id === copied.createdShotIds[0])!;
  const copiedRig = copiedShot.layers.find(layer => layer.parkedRigPerformance)!;
  if (copiedRig.source.kind !== 'character') throw new Error('Expected logical Character');
  expect(copiedRig.id).not.toBe(r1);
  expect(copiedRig.parkedRigPerformance?.events[0]?.layerId).toBe(copiedRig.id);
  const recoveredCopy = planCharacterAppearance(copied.project, { characterId: copiedRig.source.characterId, choices: [],
    scope: { kind: 'instance', shotId: copiedShot.id, layerId: copiedRig.id }, rigAppearance: 'restore' });
  expect(recoveredCopy.performance).toMatchObject({ restoredActions: 1, conflicts: [] });
  expect(recoveredCopy.project.shots.find(shot => shot.id === copiedShot.id)?.layers.find(layer => layer.id === copiedRig.id)
    ?.shotMotion?.adaptiveBasis).toBeDefined();

  const sample = process.env.PANDA_G2_FIXTURE_OUTPUT;
  if (sample) {
    await service.save(root, project);
    await cp(root, path.join(sample, 'before.pandastage'), { recursive: true, force: false, errorOnExist: true });
    await service.save(root, reopened);
    await cp(root, path.join(sample, 'parked.pandastage'), { recursive: true, force: false, errorOnExist: true });
    await service.save(root, recovery.project);
    await cp(root, path.join(sample, 'recovered.pandastage'), { recursive: true, force: false, errorOnExist: true });
  }
});

it('rebinds parked Part and Bone tracks to changed IDs only when semantic registration and rest still match', async () => {
  const { project, rig, newWhole, torso, r1 } = await scene();
  const shotId = project.shots[0]!.id;
  const scope = { kind: 'instance' as const, shotId, layerId: r1 };
  const freeBone = rig.bones!.find(bone => bone.partId && bone.partId !== torso.partId && bone.parentBoneId === null) ??
    rig.bones!.find(bone => bone.partId && bone.partId !== torso.partId)!;
  const extra = new CharacterBoneService().applyBonePose(project, { shotId, layerId: r1,
    boneId: freeBone.id, timeMs: 250 }, { 'transform.rotationDeg': 8 });
  const first = planCharacterAppearance(extra, { characterId: rig.id, scope, rigAppearance: 'whole',
    choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }] }).project;
  const oldBone = rig.bones!.find(bone => bone.partId === torso.partId)!;
  const newPartId = randomUUID();
  const newBoneId = randomUUID();
  const remapPart = (id: string) => id === torso.partId ? newPartId : id;
  const remapBone = (id: string) => id === oldBone.id ? newBoneId : id;
  const remapped = {
    ...rig,
    parts: rig.parts.map(part => ({ ...part, partId: remapPart(part.partId) })),
    bones: rig.bones!.map(bone => ({
      ...bone, id: remapBone(bone.id), partId: bone.partId ? remapPart(bone.partId) : undefined,
      parentBoneId: bone.parentBoneId ? remapBone(bone.parentBoneId) : null,
    })),
    bodyPoses: rig.bodyPoses?.map(pose => ({ ...pose,
      parts: pose.parts.map(item => ({ ...item, partId: remapPart(item.partId) })),
      ...(pose.bones ? { bones: pose.bones.map(item => ({ ...item, boneId: remapBone(item.boneId) })) } : {}),
    })),
    actions: rig.actions?.map(action => 'kind' in action ? { ...action,
      tracks: action.tracks.map(track => ({ ...track, partId: remapPart(track.partId) })),
    } : action),
  };
  const rebuilt = (changeBasis = false) => ProjectSchema.parse({ ...first, shots: [first.shots[0]], shotTemplates: [],
    characters: first.characters.map(character => character.id !== rig.id ? character : {
      ...remapped,
      parts: remapped.parts.map(part => changeBasis && part.partId === newPartId ? {
        ...part, sourceRestTransform: { ...(part.sourceRestTransform ?? part.restTransform), tx: 123 },
      } : part),
    }),
  });
  const input = { characterId: rig.id, scope, rigAppearance: 'restore' as const, choices: [] };
  const mapped = planCharacterAppearance(rebuilt(), input);
  expect(mapped.performance).toMatchObject({ mappedParts: 1, mappedBones: 1, conflicts: [] });
  const layer = mapped.project.shots[0]!.layers.find(item => item.id === r1)!;
  expect(layer.shotMotion?.adaptiveBasis?.parts.some(entry => entry.target.partId === newPartId)).toBe(true);
  expect(layer.shotMotion?.tracks.some(entry => entry.target.kind === 'character-bone' && entry.target.boneId === newBoneId)).toBe(true);
  const shot = mapped.project.shots[0]!;
  expect(resolveShotVisualParts(mapped.project, shot, evaluateExportShotAtTime(mapped.project, shot, 250))
    .find(item => item.ownerLayerId === r1)?.parts.some(part =>
      part.source.kind === 'adaptive-part' && part.source.characterPartId === newPartId)).toBe(true);
  const conflict = planCharacterAppearance(rebuilt(true), input);
  expect(conflict.performance?.conflicts).toHaveLength(1);
  expect(conflict.performance?.restoredTracks).toBeGreaterThan(0);
  const partial = conflict.project.shots[0]!.layers.find(item => item.id === r1);
  expect(partial?.parkedRigPerformance?.motion?.tracks.some(item => item.target.kind === 'character-bone' &&
    item.target.boneId === oldBone.id)).toBe(true);
  expect(partial?.shotMotion?.tracks.some(item => item.target.kind === 'character-bone' && item.target.boneId === freeBone.id)).toBe(true);
});

it('replaces an already flattened appearance without changing the other rig in a mixed shot', async () => {
  const { root, service, project, rig, r1, newWhole, realSmile, newTorso, torso } = await scene();
  const shotId = project.shots[0]!.id;
  const placement = new LayerService().createFromAdaptiveCharacter(project, shotId, rig.id, { x: 420, y: 490 });
  const scope = { kind: 'instance' as const, shotId, layerId: r1 };
  const whole = (assetId: string) => [{ slot: { kind: 'whole' as const }, assetId }];
  const first = planCharacterAppearance(placement.project, { characterId: rig.id, scope, rigAppearance: 'whole', choices: whole(newWhole.id) });
  await service.save(root, first.project);
  const reopened = (await service.openReadOnly(root)).project;
  const second = planCharacterAppearance(reopened, { characterId: rig.id, scope, choices: whole(realSmile.id) });
  expect(second.layerIds).toEqual([r1]);
  const flat = second.project.shots[0]!.layers.find(layer => layer.id === r1)!;
  expect(flat.characterAppearance?.rigless).toMatchObject({ assetId: realSmile.id });
  expect(flat.characterAppearance?.whole).toBeUndefined();
  expect(flat.parkedRigPerformance).toEqual(reopened.shots[0]!.layers.find(layer => layer.id === r1)?.parkedRigPerformance);
  const mixed = planCharacterAppearance(second.project, { characterId: rig.id, scope: { kind: 'shot', shotId },
    choices: [{ slot: { kind: 'part', partId: torso.partId }, assetId: newTorso.id }] });
  expect(mixed.layerIds).toEqual([placement.layer.id]);
  expect(mixed.overriddenLayers).toBe(1);
  const shot = mixed.project.shots[0]!;
  const view = resolveShotVisualParts(mixed.project, shot, evaluateExportShotAtTime(mixed.project, shot, 100));
  expect(view.find(layer => layer.ownerLayerId === r1)?.parts.map(part => part.assetId)).toEqual([realSmile.id]);
  expect(view.find(layer => layer.ownerLayerId === placement.layer.id)?.parts.some(part => part.assetId === newTorso.id)).toBe(true);
  expect(shot.dialogues).toEqual(project.shots[0]!.dialogues);
  expect(mixed.project.shots[1]).toEqual(project.shots[1]);
  const locked = new LayerService().setLocked(second.project, shotId, placement.layer.id, true);
  const shared = planCharacterAppearance(locked, { characterId: rig.id,
    choices: [{ slot: { kind: 'part', partId: torso.partId }, assetId: newTorso.id }] });
  expect(shared.layerIds).not.toContain(placement.layer.id);
  expect(shared.layerIds).not.toContain(r1);
  const lockedShot = shared.project.shots[0]!;
  const current = resolveShotVisualParts(shared.project, lockedShot, evaluateExportShotAtTime(shared.project, lockedShot, 100));
  expect(current.find(layer => layer.ownerLayerId === placement.layer.id)?.parts.some(part => part.assetId === torso.assetId)).toBe(true);
  expect(current.find(layer => layer.ownerLayerId === r1)?.parts.map(part => part.assetId)).toEqual([realSmile.id]);
});

it('archives a fresh edit without consuming a prior unresolved track across another downgrade and reopen', async () => {
  const { root, service, project, rig, r1, newWhole, torso } = await scene();
  const shotId = project.shots[0]!.id;
  const scope = { kind: 'instance' as const, shotId, layerId: r1 };
  const down = { characterId: rig.id, scope, rigAppearance: 'whole' as const,
    choices: [{ slot: { kind: 'whole' as const }, assetId: newWhole.id }] };
  const up = { characterId: rig.id, scope, rigAppearance: 'restore' as const, choices: [] };
  const pause = planCharacterAppearance(project, down).project;
  const changed = ProjectSchema.parse({ ...pause, characters: pause.characters.map(character => character.id === rig.id
    ? { ...rig, parts: rig.parts.map(part => part.partId === torso.partId ? { ...part, restTransform: { ...part.restTransform, tx: 20 } } : part) }
    : character) });
  const partial = planCharacterAppearance(changed, up);
  const owner = (p: Project) => p.shots[0]!.layers.find(item => item.id === r1)!;
  expect(owner(partial.project).parkedRigPerformance?.motion?.tracks.length).toBeGreaterThan(0);
  const fresh = rig.bones!.find(bone => bone.partId && bone.partId !== torso.partId)!;
  const edited = new CharacterBoneService().applyBonePose(partial.project, { shotId, layerId: r1, boneId: fresh.id, timeMs: 500 },
    { 'transform.rotationDeg': 11 });
  const again = planCharacterAppearance(edited, down);
  expect(owner(again.project).characterAppearance?.rigless).toBeTruthy();
  expect(owner(again.project).parkedRigBacklog).toHaveLength(1);
  expect(owner(again.project).shotMotion?.adaptiveBasis).toBeUndefined();
  await service.save(root, again.project);
  const reopened = (await service.openReadOnly(root)).project;
  const restored = planCharacterAppearance(reopened, up);
  expect(owner(restored.project).shotMotion?.tracks.some(track => track.target.kind === 'character-bone' &&
    track.target.boneId === fresh.id && track.keys.some(key => key.value === 11))).toBe(true);
  expect(owner(restored.project).parkedRigPerformance?.motion?.tracks.length).toBeGreaterThan(0);
  expect(restored.project.shots[0]!.dialogues).toEqual(project.shots[0]!.dialogues);
});

it('uses captured compatibility on parent links even when the owner has no parked tracks', async () => {
  const { root, service, project, rig, torso, newWhole, w2 } = await scene();
  const shotId = project.shots[1]!.id;
  const placement = new LayerService().createFromAdaptiveCharacter(project, shotId, rig.id, { x: 411, y: 490 });
  const child = new LayerService().createFromAsset(placement.project, shotId, { version: 2, type: 'asset-image',
    assetId: newWhole.id, position: { x: 580, y: 470 } });
  const otherPart = rig.parts.find(item => item.partId !== torso.partId)!;
  const serviceLayer = new LayerService();
  const linked = serviceLayer.setParent(
    serviceLayer.setParent(child.project, shotId, w2, placement.layer.id, 0, { kind: 'character-part', partId: torso.partId }),
    shotId, child.layer.id, placement.layer.id, 0, { kind: 'character-part', partId: otherPart.partId });
  const original = serviceLayer.setParentKey(linked, shotId, child.layer.id, 250, placement.layer.id,
    { target: { kind: 'character-part', partId: torso.partId } });
  const scope = { kind: 'instance' as const, shotId, layerId: placement.layer.id };
  const paused = planCharacterAppearance(original, { characterId: rig.id, scope, rigAppearance: 'whole',
    choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }] });
  expect(paused.project.shots[1]!.layers.find(item => item.id === placement.layer.id)?.parkedRigPerformance).toBeUndefined();
  const adjusted = ProjectSchema.parse({ ...paused.project, characters: paused.project.characters.map(character => character.id === rig.id
    ? { ...rig, parts: rig.parts.map(part => part.partId === torso.partId ? { ...part, restTransform: { ...part.restTransform, tx: 30 } } : part) }
    : character) });
  await service.save(root, adjusted);
  const restored = planCharacterAppearance((await service.openReadOnly(root)).project, { characterId: rig.id, scope, rigAppearance: 'restore', choices: [] });
  const view = restored.project.shots[1]!;
  expect(view.layers.find(item => item.id === w2)?.parkedRigParents).toHaveLength(1);
  expect(view.layers.find(item => item.id === w2)?.parentAttachment).toBeUndefined();
  const childResult = view.layers.find(item => item.id === child.layer.id);
  expect(childResult?.parentAttachment?.target).toEqual({ kind: 'character-part', partId: otherPart.partId });
  expect(childResult?.parentKeys?.[0]?.parentAttachment).toBeUndefined();
  expect(childResult?.parkedRigParents?.[0]?.timeMs).toBe(250);
  expect(evaluateExportShotAtTime(restored.project, view, 0).layers.find(item => item.id === w2)?.parentSpace).toBeDefined();
});

it('borrows a different project rig through the formal source transaction and retains only compatible motion', async () => {
  const target = await scene();
  const donor = await scene();
  const donorRig = { ...donor.rig, parts: donor.rig.parts.map(part => part.partId === donor.torso.partId ? {
    ...part, assetId: donor.newTorso.id, imageMapping: { ...part.imageMapping!, exportScale: 2 },
    restTransform: { ...part.restTransform, tx: 72 },
  } : part) };
  const source = ProjectSchema.parse({ ...donor.project,
    characters: donor.project.characters.map(character => character.id === donorRig.id ? donorRig : character) });
  await donor.service.save(donor.root, source);
  const shotId = target.project.shots[0]!.id;
  const compatibleBone = target.rig.bones!.find(bone => bone.partId && bone.partId !== target.torso.partId)!;
  const oldBone = target.rig.bones!.find(bone => bone.partId === target.torso.partId)!;
  const editable = ProjectSchema.parse({ ...target.project, assets: target.project.assets.filter(asset => asset.id !== target.newTorso.id) });
  const project = new CharacterBoneService().applyBonePose(editable, { shotId, layerId: target.r1, boneId: compatibleBone.id, timeMs: 250 },
    { 'transform.rotationDeg': 9 });
  await target.service.save(target.root, project);
  const context = { projectRoot: target.root, project, baseRevision: 0, openInstanceId: 15 };
  const snapshot = () => ({ project, revision: 0, openInstanceId: 15 });
  const { AssetImportService } = await import('../../src/main/services/AssetImportService');
  const importer = new AssetImportService({ projectService: target.service, getCurrentProjectSnapshot: snapshot });
  const transfer = new ProjectResourceImportService({ projectService: target.service, getCurrentProjectSnapshot: snapshot,
    appearanceTransactions: { importer, getSavedProject: () => project, settleRecoveredSave: () => true } });
  const chosen = await transfer.selectSourceProject({ ...context, forAppearance: true }, donor.root);
  if (!chosen.ok || chosen.status !== 'selected') throw new Error('Expected actual donor source');
  expect(chosen.appearanceRoles?.find(role => role.id === donorRig.id)?.rig?.parts).toHaveLength(donorRig.parts.length);
  const input = { characterId: target.rig.id, rigDonorId: donorRig.id, choices: [],
    scope: { kind: 'instance' as const, shotId, layerId: target.r1 } };
  const request = { ...context, input, sourceToken: chosen.sourceToken };
  const plan = transfer.planExternalAppearance(request);
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.performance?.restoredTracks).toBeGreaterThan(0);
  expect(plan.performance?.conflicts.length).toBeGreaterThan(0);
  expect((await target.service.openReadOnly(target.root)).project).toEqual(project);
  const beforeFiles = await readdir(path.join(target.root, 'assets'));
  const strict = { ...request, input: { ...input, requireCompletePerformance: true } };
  expect(transfer.planExternalAppearance(strict)).toMatchObject({ ok: true,
    completePerformanceProblems: expect.arrayContaining([expect.any(String)]) });
  expect(await transfer.applyExternalAppearance({ ...strict, operationId: randomUUID() })).toMatchObject({ ok: false });
  expect((await target.service.openReadOnly(target.root)).project).toEqual(project);
  expect(await readdir(path.join(target.root, 'assets'))).toEqual(beforeFiles);
  const result = await transfer.applyExternalAppearance({ ...request, operationId: randomUUID() });
  if (!result.ok) throw new Error(result.message);
  const saved = (await target.service.openReadOnly(target.root)).project;
  const shot = saved.shots[0]!, layer = shot.layers.find(item => item.id === target.r1)!;
  const imported = saved.assets.find(item => item.sha256 === donor.newTorso.sha256);
  expect(imported).toBeDefined();
  expect(layer.source).toEqual(project.shots[0]!.layers.find(item => item.id === target.r1)?.source);
  expect(layer.characterAppearance?.rig).toBeTruthy();
  expect(layer.shotMotion?.tracks.some(track => track.target.kind === 'character-bone' && track.target.boneId === compatibleBone.id)).toBe(true);
  expect(layer.parkedRigPerformance?.motion?.tracks.some(track => track.target.kind === 'character-bone' && track.target.boneId === oldBone.id)).toBe(true);
  const view = resolveShotVisualParts(saved, shot, evaluateExportShotAtTime(saved, shot, 250));
  expect(view.find(visual => visual.ownerLayerId === layer.id)?.parts.some(part => part.assetId === imported!.id)).toBe(true);
  expect(shot.dialogues).toEqual(project.shots[0]!.dialogues);
  expect(saved.shots[1]).toEqual(project.shots[1]);
  expect((await donor.service.openReadOnly(donor.root)).project).toEqual(source);
  const exportBase = process.env.PANDA_G1671_OUTPUT;
  if (exportBase) {
    await cp(target.root, path.join(exportBase, 'borrowed'), { recursive: true });
    await target.service.save(target.root, project);
    await cp(target.root, path.join(exportBase, 'before'), { recursive: true });
  }
});

it('strictly adopts one complete cross-project performance and undoes the entire native transaction', async () => {
  const target = await scene(), donor = await scene();
  const sourceRig = { ...donor.rig, parts: donor.rig.parts.map(part => part.partId === donor.torso.partId
    ? { ...part, assetId: donor.newTorso.id, imageMapping: { ...part.imageMapping!, exportScale: 2 } } : part) };
  const source = ProjectSchema.parse({ ...donor.project, characters: donor.project.characters.map(row => row.id === sourceRig.id ? sourceRig : row) });
  await donor.service.save(donor.root, source);
  // Explicitly registered distinct target expression and mouth art, rather
  // than the stock placeholder faces which cannot honestly migrate intact.
  const actor = { ...target.rig, expressions: target.rig.expressions!.map(row =>
    ({ ...row, assetId: row.id === target.rig.defaultExpressionId ? target.newHead.id : target.realSmile.id })),
    mouthOpenAssetId: target.newWhole.id,
    mouthPoseSet: { ...target.rig.mouthPoseSet!, poses: target.rig.mouthPoseSet!.poses.map(pose =>
      ({ ...pose, source: { kind: 'image' as const, assetId: target.newWhole.id } })) } };
  const shotId = target.project.shots[0]!.id;
  const smile = actor.expressions.find(row => row.id !== actor.defaultExpressionId)!;
  const initial = ProjectSchema.parse({ ...target.project,
    assets: target.project.assets.filter(asset => asset.id !== target.newTorso.id),
    characters: target.project.characters.map(row => row.id === actor.id ? actor : row),
    shots: target.project.shots.map(row => row.id !== shotId ? row : { ...row,
      camera: { mode: 'manual', keys: [
        { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
        { timeMs: 1000, centerX: 880, centerY: 520, zoom: 1.2, rotationDeg: 0, interpolationToNext: 'linear' },
      ] },
    }),
  });
  const before = setManualMouthPose(upsertExpressionEventAtTime(initial, shotId, target.r1, smile.id, 250),
    shotId, target.r1, randomUUID(), { poseId: actor.mouthPoseSet.poses.find(row => row.name === '张嘴')!.id, startMs: 500, endMs: 1000 });
  await target.service.save(target.root, before);
  const editor = new EditorProjectStore();
  editor.open(target.root, before);
  const controller = new (await import('../../src/renderer/features/characters/createGenesisActor')).GenesisActorCreationController(editor);
  const capture = () => {
    const { project, revision } = editor.getSnapshot()!;
    return { projectRoot: target.root, project, baseRevision: revision, openInstanceId: editor.getProjectInstanceId()! };
  };
  const snapshot = () => { const { project, baseRevision, openInstanceId } = capture(); return { project, revision: baseRevision, openInstanceId }; };
  const importer = new (await import('../../src/main/services/AssetImportService')).AssetImportService({ projectService: target.service, getCurrentProjectSnapshot: snapshot });
  const transfer = new ProjectResourceImportService({ projectService: target.service, getCurrentProjectSnapshot: snapshot,
    appearanceTransactions: { importer, getSavedProject: () => capture().project, settleRecoveredSave: () => true } });
  const chosen = await transfer.selectSourceProject({ ...capture(), forAppearance: true }, donor.root);
  if (!chosen.ok || chosen.status !== 'selected') throw new Error('Expected actual donor source');
  const request = { ...capture(), sourceToken: chosen.sourceToken, input: { characterId: actor.id, rigDonorId: sourceRig.id,
    choices: [], requireCompletePerformance: true, scope: { kind: 'instance' as const, shotId, layerId: target.r1 } } };
  expect(transfer.planExternalAppearance(request)).toMatchObject({ ok: true, completePerformanceProblems: [], performance: {
    pausedTracks: expect.any(Number), restoredTracks: expect.any(Number), pausedActions: 1, restoredActions: 1,
  } });
  // Materialize precisely the candidate seen by the GUI, with source-session
  // preview IDs. The formal draw evaluator must select the new donor art
  // before any native adoption, without changing the saved target.
  const previewRig = chosen.appearanceRoles?.find(row => row.id === sourceRig.id)?.rig;
  expect(previewRig).toBeDefined();
  const candidate = planCharacterAppearance({ ...before, assets: [...before.assets, ...(chosen.appearanceImages ?? [])] },
    request.input, undefined, previewRig).project;
  const previewTorso = chosen.appearanceImages?.find(row => row.sha256 === donor.newTorso.sha256);
  if (!previewTorso?.sha256) throw Error('Missing pinned donor preview art');
  const displayed = await transfer.readAppearanceImage({ projectRoot: target.root, sourceToken: chosen.sourceToken,
    assetId: previewTorso.id, sha256: previewTorso.sha256! });
  expect(displayed).toMatchObject({ ok: true, status: 'ready', assetId: previewTorso.id });
  if (!displayed.ok) throw Error('Formal candidate source read failed');
  expect(createHash('sha256').update(displayed.bytes).digest('hex')).toBe(donor.newTorso.sha256);
  const evaluatedActor = (project: Project, t: number) => {
    const shot = project.shots[0]!;
    return resolveShotVisualParts(project, shot, evaluateExportShotAtTime(project, shot, t))
      .find(row => row.ownerLayerId === target.r1)!;
  };
  for (const time of [250, 750]) {
    const old = evaluatedActor(before, time), next = evaluatedActor(candidate, time);
    expect(old.parts.some(part => part.assetId === target.torso.assetId)).toBe(true);
    expect(old.parts.some(part => part.assetId === previewTorso.id)).toBe(false);
    expect(next.parts.some(part => part.assetId === previewTorso.id)).toBe(true);
    expect(next.activeFace).toMatchObject({ source: old.activeFace?.source, assetId: old.activeFace?.assetId });
  }
  expect(candidate.shots[0]?.camera).toEqual(before.shots[0]?.camera);
  expect(candidate.shots[0]?.dialogues).toEqual(before.shots[0]?.dialogues);
  expect(candidate.shots[0]?.layers.filter(row => row.id !== target.r1)).toEqual(before.shots[0]?.layers.filter(row => row.id !== target.r1));
  expect(candidate.shots[1]).toEqual(before.shots[1]);
  expect(editor.history.getSnapshot().undoCount).toBe(0);
  expect((await target.service.openReadOnly(target.root)).project).toEqual(before);
  const result = await controller.startAppearance({ ...request, operationId: randomUUID() }, async () => {},
    next => transfer.applyExternalAppearance(next));
  if (!result.ok) throw new Error(result.message);
  const saved = (await target.service.openReadOnly(target.root)).project;
  const original = before.shots[0]!, changed = saved.shots[0]!;
  expect(changed.camera).toEqual(original.camera);
  expect(changed.dialogues).toEqual(original.dialogues);
  expect(changed.dialogues[0]).toMatchObject({ startMs: 500, endMs: 1000 });
  expect(saved.shots[1]).toEqual(before.shots[1]);
  const faceAt = (p: Project, time: number) => {
    const shot = p.shots[0]!;
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, time))
      .find(row => row.ownerLayerId === target.r1)?.activeFace;
  };
  expect(faceAt(saved, 300)).toMatchObject({ source: 'expression', assetId: target.realSmile.id });
  expect(faceAt(saved, 750)).toMatchObject({ source: 'mouth', assetId: target.newWhole.id });
  // The new donor's fallback head is allowed to differ; the actual
  // expression and mouth slots/active art must remain exactly authored.
  for (const time of [300, 750]) {
    const old = faceAt(before, time)!;
    expect(faceAt(saved, time)).toMatchObject({ source: old.source, assetId: old.assetId,
      currentExpressionId: old.currentExpressionId, configuredMouthAssetId: old.configuredMouthAssetId });
  }
  expect(changed.layers.find(row => row.id === target.r1)?.parkedRigPerformance).toBeUndefined();
  const imported = saved.assets.find(row => row.sha256 === donor.newTorso.sha256)!;
  expect(imported).toBeDefined();
  expect(resolveShotVisualParts(saved, changed, evaluateExportShotAtTime(saved, changed, 250))
    .find(row => row.ownerLayerId === target.r1)?.parts.some(part => part.assetId === imported.id)).toBe(true);
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()?.project).toEqual(before);
  expect(editor.redo()).toBe(true);
  expect(editor.getSnapshot()?.project).toEqual(saved);
  await target.service.save(target.root, editor.getSnapshot()!.project);
  expect((await target.service.openReadOnly(target.root)).project).toEqual(saved);
  expect((await donor.service.openReadOnly(donor.root)).project).toEqual(source);
}, 20_000);

it('selects a real in-project donor as a shared appearance and restores the canonical rig without editing the donor', async () => {
  const { project, rig, r1, r2 } = await scene();
  const images = new Map(project.assets.flatMap(asset => asset.kind === 'image' && asset.name.startsWith('rig-')
    ? [[asset.name.slice(4), asset] as const] : []));
  const created = createGenesisActor(project, { name: '备选演员', template: 'rig', placeholder: false, color: 'jade' }, images);
  const borrowed = planCharacterAppearance(created.project, { characterId: rig.id, rigDonorId: created.character.id, choices: [] });
  expect(borrowed.layerIds).toEqual(expect.arrayContaining([r1, r2]));
  expect(borrowed.project.characters.find(character => character.id === created.character.id)).toEqual(created.character);
  const owner = borrowed.project.characters.find(character => character.id === rig.id);
  expect(owner?.mode === 'adaptive-parts' && owner.borrowedRig?.parts).toHaveLength(rig.parts.length);
  for (const shot of borrowed.project.shots) {
    expect(shot.dialogues).toEqual(created.project.shots.find(item => item.id === shot.id)?.dialogues);
    expect(resolveShotVisualParts(borrowed.project, shot, evaluateExportShotAtTime(borrowed.project, shot, 250)).length).toBeGreaterThan(0);
  }
  const restored = planCharacterAppearance(borrowed.project, { characterId: rig.id, rigAppearance: 'restore', choices: [] });
  expect(restored.project.characters.find(character => character.id === rig.id)).toEqual(rig);
  expect(restored.project.characters.find(character => character.id === created.character.id)).toEqual(created.character);
});

async function sceneWithDistinctDonor() {
  const fixture = await scene();
  const { project, torso } = fixture;
  const images = new Map(project.assets.flatMap(asset => asset.kind === 'image' && asset.name.startsWith('rig-')
    ? [[asset.name.slice(4), asset] as const] : []));
  const created = createGenesisActor(project, { name: '有背包的备选演员', template: 'rig', placeholder: false, color: 'jade' }, images);
  if (created.character.mode !== 'adaptive-parts') throw new Error('Expected donor rig');
  const extraId = randomUUID(), extraBoneId = randomUUID();
  const rootBone = created.character.bones!.find(bone => bone.parentBoneId === null)!;
  const donor = { ...created.character, parts: [...created.character.parts, {
    ...torso, partId: extraId, displayName: '背包', source: { kind: 'manual' as const, sourceId: 'fixture:v60:pack' },
    drawOrder: created.character.parts.length,
    restTransform: { ...torso.restTransform, tx: torso.restTransform.tx + 40 },
    sourceRestTransform: { ...torso.restTransform, tx: torso.restTransform.tx + 40 },
  }], bones: [...created.character.bones!, { id: extraBoneId, parentBoneId: rootBone.id, partId: extraId,
    restLocal: { x: 12, y: 8, rotationDeg: 0 } }] };
  return { ...fixture, extraId, extraBoneId, donor, project: ProjectSchema.parse({
    ...created.project, characters: created.project.characters.map(character => character.id === donor.id ? donor : character),
  }) };
}

it('strict whole-performance adoption refuses an already supplemented rig with authored Part order', async () => {
  const { root, service, project, rig, donor, extraId, r1 } = await sceneWithDistinctDonor();
  const shotId = project.shots[0]!.id;
  const input = { characterId: rig.id, rigDonorId: donor.id, choices: [],
    scope: { kind: 'instance' as const, shotId, layerId: r1 } };
  const supplemented = planCharacterAppearance(project, { ...input, rigSupplement: { partIds: [extraId] } }).project;
  const order = { type: 'character-part-order' as const, id: randomUUID(), layerId: r1, partId: extraId,
    startMs: 250, endMs: 250, drawOrder: 0 };
  const before = ProjectSchema.parse({ ...supplemented, shots: supplemented.shots.map(shot => shot.id !== shotId ? shot
    : { ...shot, timelineEvents: [...shot.timelineEvents, order] }) });
  await service.save(root, before);
  const files = await readdir(path.join(root, 'assets'));
  const bytes = await readFile(path.join(root, 'project.json'));
  const ordinary = planCharacterAppearance(before, input);
  assertCharacterAppearanceConfirmed(ordinary);
  expect(ordinary.project).not.toBe(before);
  expect(() => planCharacterAppearance(before, { ...input, requireCompletePerformance: true })).toThrow('补装');
  expect(before.shots[0]!.timelineEvents).toContainEqual(order);
  expect((await service.openReadOnly(root)).project).toEqual(before);
  expect(await readFile(path.join(root, 'project.json'))).toEqual(bytes);
  expect(await readdir(path.join(root, 'assets'))).toEqual(files);
});

it('R01-A replaces the active shared borrowed Part through the desktop command, which does not pollute the original rig', async () => {
  const { root, service, project, rig, donor, extraId, r1, newTorso } = await sceneWithDistinctDonor();
  const adopted = planCharacterAppearance(project, { characterId: rig.id, rigDonorId: donor.id, choices: [] }).project;
  const actor = (p: Project) => p.characters.find(character => character.id === rig.id)!;
  const draw = (p: Project, id: string) => {
    const shot = p.shots[0]!;
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, 100))
      .find(item => item.ownerLayerId === r1)?.parts.find(part =>
        part.source.kind === 'adaptive-part' && part.source.characterPartId === id);
  };
  await service.save(root, adopted);
  const initial = (await service.openReadOnly(root)).project;
  const { AssetCanvasImageService } = await import('../../src/main/services/AssetCanvasImageService');
  const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
  const { executeCharacterAppearanceAutomation } = await import('../../src/renderer/shell/characterAppearanceAutomation');
  const { editorProjectStore: live } = await import('../../src/renderer/stores/EditorProjectStore');
  live.open(root, initial);
  const sessionId = randomUUID();
  const session = { sessionId, projectId: initial.id, instanceId: live.getProjectInstanceId()! };
  const reader = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => live.getSnapshot() });
  const command = { session, characterId: rig.id, choices: [{ slot: { kind: 'part', partId: extraId }, assetId: newTorso.id }] };
  const run = (request: unknown) => executeCharacterAppearanceAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test', command: request,
  }), () => true, data => reader.read(data));
  try {
    expect(await run({ ...command, name: 'character.appearance.plan' })).toMatchObject({ ok: true, data: { changed: false, hasChanges: true } });
    const before = live.getSnapshot()!;
    expect(await run({ ...command, name: 'character.appearance.apply', expectedRevision: before.revision })).toMatchObject({ ok: true });
    const changed = live.getSnapshot()!.project;
    expect(draw(changed, extraId)?.assetId).toBe(newTorso.id);
    expect(changed.characters.find(character => character.id === donor.id)).toEqual(donor);
    expect(actor(changed)).toMatchObject({ parts: rig.parts });
    expect(live.history.getSnapshot().undoCount).toBe(1);
    expect(live.undo()).toBe(true);
    expect(draw(live.getSnapshot()!.project, extraId)?.assetId).toBe(draw(before.project, extraId)?.assetId);
    expect(live.redo()).toBe(true);
    await service.save(root, live.getSnapshot()!.project);
    const reopened = (await service.openReadOnly(root)).project;
    expect(draw(reopened, extraId)?.assetId).toBe(newTorso.id);
    const restored = planCharacterAppearance(reopened, { characterId: rig.id, rigAppearance: 'restore', choices: [] }).project;
    expect(actor(restored)).toEqual(rig);
    expect(draw(restored, extraId)).toBeUndefined();
  } finally { live.clear(); }
});

it('R02-A pins the old effective geometry of protected flat, rig, and locked occurrences during a shared structural change', async () => {
  const { root, service, project, rig, donor, r1, r2, newWhole, realSmile, extraId } = await sceneWithDistinctDonor();
  const shotId = project.shots[0]!.id;
  const place = new LayerService();
  const flatArt = place.createFromAdaptiveCharacter(project, shotId, rig.id, { x: 420, y: 490 });
  const localRig = place.createFromAdaptiveCharacter(flatArt.project, shotId, rig.id, { x: 620, y: 490 });
  const locked = place.createFromAdaptiveCharacter(localRig.project, shotId, rig.id, { x: 520, y: 490 });
  const flatten = (assetId: string, scope?: CharacterAppearanceInput['scope']) => ({
    characterId: rig.id, scope, rigAppearance: 'whole' as const, choices: [{ slot: { kind: 'whole' as const }, assetId }],
  });
  const global = planCharacterAppearance(locked.project, flatten(newWhole.id)).project;
  const privateRig = planCharacterAppearance(global, { characterId: rig.id, choices: [], rigAppearance: 'restore',
    scope: { kind: 'instance', shotId, layerId: r1 } }).project;
  const ownFlat = planCharacterAppearance(privateRig, flatten(realSmile.id, { kind: 'instance', shotId, layerId: flatArt.layer.id })).project;
  const ownRig = planCharacterAppearance(ownFlat, { characterId: rig.id, choices: [], rigDonorId: donor.id,
    scope: { kind: 'instance', shotId, layerId: localRig.layer.id } }).project;
  const base = place.setLocked(ownRig, shotId, locked.layer.id, true);
  const before = base.shots[0]!;
  expect(before.layers.find(layer => layer.id === r1)?.characterAppearance?.rigless).toBe(false);
  const adopted = planCharacterAppearance(base, { characterId: rig.id, rigDonorId: donor.id, choices: [] });
  expect(adopted.layerIds).toEqual([r2]);
  expect(adopted.shotIds).toEqual([base.shots[1]!.id]);
  expect(adopted.overriddenLayers).toBe(4);
  const draw = (p: Project, shotIndex: number, id: string) => {
    const shot = p.shots[shotIndex]!;
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, 250)).find(item => item.ownerLayerId === id);
  };
  for (const id of [r1, flatArt.layer.id, locked.layer.id, localRig.layer.id]) expect(draw(adopted.project, 0, id)).toEqual(draw(base, 0, id));
  expect(draw(adopted.project, 1, r2)?.parts.some(part =>
    part.source.kind === 'adaptive-part' && part.source.characterPartId === extraId)).toBe(true);
  expect(adopted.project.shots[0]!.dialogues).toEqual(before.dialogues);
  const store = new EditorProjectStore();
  store.open(root, base); store.editProject(() => adopted.project, '共享换源');
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true); expect(store.getSnapshot()?.project).toEqual(base);
  expect(store.redo()).toBe(true);
  await service.save(root, store.getSnapshot()!.project);
  const reopened = (await service.openReadOnly(root)).project;
  expect(draw(reopened, 0, r1)).toEqual(draw(base, 0, r1));
  expect(draw(reopened, 0, locked.layer.id)).toEqual(draw(base, 0, locked.layer.id));
});

it('R04-A binds a prop to a donor-only Part without a frozen basis, then follows its evaluated joint and keeps the old binding parked after restore', async () => {
  const { root, service, project, rig, donor, extraId, extraBoneId, w1, newWhole } = await sceneWithDistinctDonor();
  const shotId = project.shots[0]!.id;
  const layers = new LayerService();
  const owner = layers.createFromAdaptiveCharacter(project, shotId, rig.id, { x: 420, y: 490 });
  const scope = { kind: 'instance' as const, shotId, layerId: owner.layer.id };
  const borrowed = planCharacterAppearance(owner.project, { characterId: rig.id, rigDonorId: donor.id, choices: [], scope }).project;
  const find = (p: Project, id: string) => p.shots[0]!.layers.find(layer => layer.id === id)!;
  expect(find(borrowed, owner.layer.id).shotMotion?.adaptiveBasis).toBeUndefined();
  const address = { kind: 'character-part' as const, partId: extraId };
  const attached = layers.setParent(borrowed, shotId, w1, owner.layer.id, 0, address);
  const keyed = layers.setParentKey(attached, shotId, w1, 250, owner.layer.id, { target: address });
  const motion = new CharacterBoneService();
  const start = motion.applyBonePose(keyed, { shotId, layerId: owner.layer.id, boneId: extraBoneId, timeMs: 250 }, { 'transform.offsetX': 4 });
  const animated = motion.applyBonePose(start, { shotId, layerId: owner.layer.id, boneId: extraBoneId, timeMs: 500 }, { 'transform.offsetX': 29 });
  const evaluated = (p: Project, time: number) => {
    const shot = p.shots[0]!;
    return evaluateExportShotAtTime(p, shot, time).layers.find(item => item.id === w1)!;
  };
  const a = evaluated(animated, 250).parentSpace!;
  const b = evaluated(animated, 500).parentSpace!;
  expect(b.tx - a.tx).toBeCloseTo(25, 4);
  expect(b.ty - a.ty).toBeCloseTo(0, 4);
  await service.save(root, animated);
  const reopened = (await service.openReadOnly(root)).project;
  expect(evaluated(reopened, 500).parentSpace).toEqual(b);
  const flattened = planCharacterAppearance(reopened, { characterId: rig.id, scope, rigAppearance: 'whole',
    choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }] }).project;
  expect(find(flattened, w1).parentAttachment).toBeUndefined();
  const flattenedShot = flattened.shots[0]!;
  const ownerPose = evaluateExportShotAtTime(flattened, flattenedShot, 500).layers.find(layer => layer.id === owner.layer.id)!;
  expect(resolveLayerAttachmentTargets(flattened, find(flattened, owner.layer.id), ownerPose)).toEqual([]);
  expect(evaluated(flattened, 500).parentSpace).toBeDefined();
  const restored = planCharacterAppearance(flattened, { characterId: rig.id, scope, rigAppearance: 'restore', choices: [] }).project;
  expect(find(restored, w1).parkedRigParents?.[0]?.attachment.target).toEqual(address);
  expect(find(restored, w1).parentAttachment).toBeUndefined();
  const output = process.env.PANDA_G1671_FOLLOW_OUTPUT;
  if (output) {
    await cp(root, path.join(output, 'borrowed'), { recursive: true });
    await service.save(root, keyed);
    await cp(root, path.join(output, 'before'), { recursive: true });
  }
});

it('R01-A lends a donor-only Part to one occurrence in a mixed shot and keeps the legal subset when a flat occurrence is also present', async () => {
  const { project, rig, donor, r1, extraId, newTorso, newWhole } = await sceneWithDistinctDonor();
  const shotId = project.shots[0]!.id;
  const layers = new LayerService();
  const native = layers.createFromAdaptiveCharacter(project, shotId, rig.id, { x: 420, y: 490 });
  const flat = layers.createFromAdaptiveCharacter(native.project, shotId, rig.id, { x: 520, y: 490 });
  const borrowed = planCharacterAppearance(flat.project, { characterId: rig.id, rigDonorId: donor.id, choices: [],
    scope: { kind: 'instance', shotId, layerId: r1 } }).project;
  const mixed = planCharacterAppearance(borrowed, { characterId: rig.id, rigAppearance: 'whole',
    choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }], scope: { kind: 'instance', shotId, layerId: flat.layer.id } }).project;
  const edited = planCharacterAppearance(mixed, { characterId: rig.id, scope: { kind: 'shot', shotId },
    choices: [{ slot: { kind: 'part', partId: extraId }, assetId: newTorso.id }] });
  expect(edited.layerIds).toEqual([r1]);
  expect(edited.skippedLayers?.map(item => item.layerId)).toEqual([native.layer.id, flat.layer.id]);
  const shot = edited.project.shots[0]!;
  const evaluated = resolveShotVisualParts(edited.project, shot, evaluateExportShotAtTime(edited.project, shot, 250));
  expect(evaluated.find(item => item.ownerLayerId === r1)?.parts.find(part =>
    part.source.kind === 'adaptive-part' && part.source.characterPartId === extraId)?.assetId).toBe(newTorso.id);
  expect(shot.layers.find(layer => layer.id === native.layer.id)).toEqual(mixed.shots[0]!.layers.find(layer => layer.id === native.layer.id));
  expect(shot.layers.find(layer => layer.id === flat.layer.id)).toEqual(mixed.shots[0]!.layers.find(layer => layer.id === flat.layer.id));
});

it('promotes the borrowed appearance in the completion service without looking up canonical part slots', async () => {
  const { project, rig, donor, extraId } = await sceneWithDistinctDonor();
  const { planGenesisCompletion } = await import('../../src/domain/services/GenesisCompletionService');
  const owner = { ...rig, appearanceStatus: 'placeholder' as const };
  const base = ProjectSchema.parse({ ...project, characters: project.characters.map(role => role.id === rig.id ? owner : role) });
  const borrowed = planCharacterAppearance(base, { characterId: rig.id, rigDonorId: donor.id, choices: [] }).project;
  const plan = planGenesisCompletion(borrowed, [{ kind: 'character', characterId: rig.id }]);
  expect(plan.skipped).toEqual([]);
  expect(plan.project.characters.find(role => role.id === rig.id)).toMatchObject({
    borrowedRig: { parts: expect.arrayContaining([expect.objectContaining({ partId: extraId })]) },
  });
  expect(plan.project.characters.find(role => role.id === rig.id)?.appearanceStatus).toBeUndefined();
  expect(plan.project.characters.find(role => role.id === donor.id)).toEqual(donor);
  expect(plan.project.shots).toEqual(borrowed.shots);
});

it('requires explicit old face choices in completion, then updates real face art without clearing independent roles', async () => {
  const { project, whole, rig, newWhole, realSmile, service, root } = await scene();
  const { completionLegacyFaces, planGenesisCompletion } = await import('../../src/domain/services/GenesisCompletionService');
  const choice = { kind: 'character' as const, characterId: whole.id, assetId: newWhole.id };
  const faces = completionLegacyFaces(project, choice);
  expect(faces.length).toBeGreaterThan(0);
  const provisional = planGenesisCompletion(project, [choice]);
  expect(provisional.project).toBe(project);
  expect(provisional.skipped[0]?.message).toContain('表情');
  const legacyFaceChoices = Object.fromEntries(faces.map((face, i) => [face.sourceAssetId, i === 0 ? realSmile.id : 'default']));
  const confirmed = planGenesisCompletion(project, [{ ...choice, legacyFaceChoices }]);
  expect(confirmed.skipped).toEqual([]);
  const next = confirmed.project.characters.find(role => role.id === whole.id)!;
  expect(next).toMatchObject({ baseAssetId: newWhole.id });
  expect(next.appearanceStatus).toBeUndefined();
  expect(next.expressions?.some(expression => expression.assetId === realSmile.id) ||
    next.mouthPoseSet?.poses.some(pose => pose.source.kind === 'image' && pose.source.assetId === realSmile.id) ||
    next.mouthOpenAssetId === realSmile.id).toBe(true);
  expect(confirmed.project.characters.find(role => role.id === rig.id)).toEqual(rig);
  await service.save(root, confirmed.project);
  expect((await service.openReadOnly(root)).project.characters.find(role => role.id === whole.id)).toEqual(next);
});

it('R03-A replaces effective expression and mouth art on normal and frozen occurrences only', async () => {
  const { project, rig, donor, newWhole, newHead, r1, root, service } = await sceneWithDistinctDonor();
  const { listGenesisCompletion, planGenesisCompletion, genesisExportSummary } = await import('../../src/domain/services/GenesisCompletionService');
  const layers = new LayerService();
  const shotId = project.shots[0]!.id;
  const happy = rig.expressions!.find(entry => entry.name === '高兴')!;
  const open = rig.mouthPoseSet!.poses.find(entry => entry.name === '张嘴')!;
  if (!happy.assetId || open.source.kind !== 'image') throw new Error('Expected built-in face and mouth');
  const openAssetId = open.source.assetId;
  let draft = project;
  const create = (x: number) => {
    const result = layers.createFromAdaptiveCharacter(draft, shotId, rig.id, { x, y: 460 });
    draft = result.project;
    return result.layer.id;
  };
  const plain = create(400), locked = create(520), privateLayer = create(880), flat = create(1070), borrowed = create(1250);
  const scope = (layerId: string) => ({ kind: 'instance' as const, shotId, layerId });
  draft = planCharacterAppearance(draft, { characterId: rig.id, rigAppearance: 'whole', scope: scope(flat),
    choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }] }).project;
  draft = planCharacterAppearance(draft, { characterId: rig.id, rigDonorId: donor.id, scope: scope(borrowed), choices: [] }).project;
  for (const layerId of [r1, plain, locked, privateLayer, flat, borrowed]) {
    draft = upsertExpressionEventAtTime(draft, shotId, layerId, happy.id, 250);
    draft = setManualMouthPose(draft, shotId, layerId, randomUUID(), { poseId: open.id, startMs: 500, endMs: 750 });
  }
  draft = layers.setLocked(draft, shotId, locked, true);
  draft = ProjectSchema.parse({ ...draft, shots: draft.shots.map(shot => shot.id !== shotId ? shot : { ...shot, layers: shot.layers.map(layer =>
    layer.id === privateLayer ? { ...layer, characterAppearance: {
      ...layer.characterAppearance, expressionImages: { [happy.id]: happy.assetId }, poseImages: { [open.id]: openAssetId },
    } } : layer),
  }) });
  const output = (p: Project, layerId: string, time: number) => {
    const shot = p.shots.find(entry => entry.id === shotId)!;
    return resolveShotVisualParts(p, shot, evaluateExportShotAtTime(p, shot, time)).find(item => item.ownerLayerId === layerId)!;
  };
  const artwork = (p: Project, layerId: string, time: number) => output(p, layerId, time).activeFace?.assetId;
  expect(artwork(draft, r1, 300)).toBe(happy.assetId);
  expect(artwork(draft, plain, 550)).toBe(openAssetId);
  const later = { range: { startMs: 250, endMs: 700 } };
  expect(genesisExportSummary(draft, new Set([shotId]), { ...later, layerId: flat }).faces).toBe(0);
  expect(genesisExportSummary(draft, new Set([shotId]), { ...later, layerId: borrowed }).faces).toBe(0);
  expect(genesisExportSummary(draft, new Set([shotId]), { layerId: plain, range: { startMs: 0, endMs: 125 } }).faces).toBe(0);
  expect(genesisExportSummary(draft, new Set([shotId]), { ...later, layerId: plain }).faces).toBe(2);
  const target = newHead.id;
  const batch = planGenesisCompletion(draft, [
    { kind: 'face', characterId: rig.id, sourceAssetId: happy.assetId, assetId: target },
    { kind: 'face', characterId: rig.id, sourceAssetId: openAssetId, assetId: target },
  ]);
  expect(batch.skipped).toEqual([]);
  expect(batch.included).toHaveLength(2);
  expect(batch.retained.map(item => item.message).join(' ')).toMatch(/已锁定.*保留已单独设置/);
  for (const layerId of [r1, plain]) {
    expect(artwork(batch.project, layerId, 300)).toBe(target);
    expect(artwork(batch.project, layerId, 550)).toBe(target);
    const oldLayer = draft.shots[0]!.layers.find(layer => layer.id === layerId);
    const currentLayer = batch.project.shots[0]!.layers.find(layer => layer.id === layerId);
    expect(currentLayer?.shotMotion).toEqual(oldLayer?.shotMotion);
  }
  for (const layerId of [locked, privateLayer, flat, borrowed]) for (const time of [300, 550]) {
    expect(output(batch.project, layerId, time)).toEqual(output(draft, layerId, time));
  }
  expect(batch.project.characters).toEqual(draft.characters);
  expect(batch.project.shotTemplates).toEqual(draft.shotTemplates);
  expect(batch.project.shots[0]?.timelineEvents).toEqual(draft.shots[0]?.timelineEvents);
  expect(genesisExportSummary(batch.project, new Set([shotId]), { ...later, layerId: plain }).faces).toBe(0);
  expect(genesisExportSummary(batch.project, new Set([shotId]), { ...later, layerId: locked }).faces).toBe(2);
  const editor = new EditorProjectStore();
  editor.open(root, draft);
  editor.updateProject(batch.project, '完善表情口型');
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()?.project).toEqual(draft);
  expect(editor.redo()).toBe(true);
  await service.save(root, editor.getSnapshot()!.project);
  const reopened = (await service.openReadOnly(root)).project;
  expect(artwork(reopened, plain, 550)).toBe(target);
  const flatProject = planCharacterAppearance(draft, { characterId: rig.id, rigAppearance: 'whole',
    choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }] }).project;
  // Fresh unlocked occurrence inherits the new flat display; restoring the
  // rig restores its original face choice, not stale global property metadata.
  expect(genesisExportSummary(flatProject, new Set([shotId]), { ...later, layerId: plain }).faces).toBe(0);
  const restored = planCharacterAppearance(flatProject, { characterId: rig.id, rigAppearance: 'restore',
    scope: scope(plain), choices: [] }).project;
  expect(genesisExportSummary(restored, new Set([shotId]), { ...later, layerId: plain }).faces).toBe(2);
  expect(listGenesisCompletion(restored).some(row => row.key === 'face:' + rig.id + ':' + openAssetId)).toBe(true);
});

it('R03-A formal media uses the actual spoken mouth override, not the hidden old rig on a flat occurrence', async () => {
  const { project, rig, root, r1, newHead, newWhole } = await scene();
  const { planGenesisFaceResource } = await import('../../src/domain/services/CharacterAppearanceService');
  const { collectExportPreparationMedia } = await import('../../src/domain/export-preparation');
  const shotId = project.shots[0]!.id;
  const old = rig.mouthOpenAssetId!;
  const sampleRate = 8000, durationMs = 500, samples = sampleRate * durationMs / 1000;
  const wave = Buffer.alloc(44 + samples * 2);
  wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(sampleRate, 24); wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36);
  wave.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wave.writeInt16LE(Math.round(4000 * Math.sin(Math.PI * 2 * 220 * i / sampleRate)), 44 + i * 2);
  const audioId = randomUUID(), relativePath = 'assets/voice-r03a.wav';
  await writeFile(path.join(root, relativePath), wave);
  const audio = ProjectSchema.parse({ ...project, assets: [...project.assets, {
    id: audioId, kind: 'audio', name: '有声台词', relativePath, mimeType: 'audio/wav', durationMs,
    sha256: createHash('sha256').update(wave).digest('hex'),
  }] });
  const line = audio.shots[0]!.dialogues[0]!;
  const speaking = new DialogueService().bindAudio(audio, { shotId, dialogueId: line.id, assetId: audioId });
  const resources = (p: Project) => collectExportPreparationMedia({ ...p, shots: [p.shots[0]!] }, r1).map(item => item.asset.id);
  const faceAt = (p: Project) => resolveShotVisualParts(p, p.shots[0]!, evaluateExportShotAtTime(p, p.shots[0]!, 535))
    .find(item => item.ownerLayerId === r1)?.activeFace?.assetId;
  expect(resources(speaking)).toContain(old);
  expect(faceAt(speaking)).toBe(old);
  const edited = planGenesisFaceResource(speaking, rig.id, old, newHead.id).project;
  expect(faceAt(edited)).toBe(newHead.id);
  expect(resources(edited)).toContain(newHead.id);
  expect(resources(edited)).not.toContain(old);
  const flat = planCharacterAppearance(edited, { characterId: rig.id, rigAppearance: 'whole',
    scope: { kind: 'instance', shotId, layerId: r1 }, choices: [{ slot: { kind: 'whole' }, assetId: newWhole.id }] }).project;
  expect(resources(flat)).toContain(newWhole.id);
  expect(resources(flat)).not.toContain(old);
  expect(resources(flat)).not.toContain(newHead.id);
});

it('R03-B counts only built-in faces drawn on actual short-range export frames', async () => {
  const { project, rig, r1, r2, w1 } = await scene();
  const { genesisExportSummary } = await import('../../src/domain/services/GenesisCompletionService');
  const { iterateFormalProjectFrameSchedule, planPngSequenceFrames } = await import('../../src/shared/export-types');
  const shotId = project.shots[0]!.id;
  const speaking = new DialogueService().createManyTimed(project, { shotId, lines: [
    { characterId: rig.id, speakerLayerId: r1, text: '先说一句。', startMs: 0, endMs: 450, durationMode: 'manual' },
  ] }).project;
  const open = rig.mouthOpenAssetId!;
  const evidence = (p: Project, startMs: number, endMs: number, layerId = r1) => {
    const range = { startMs, endMs };
    const schedule = planPngSequenceFrames(p, { shotId, range, transparent: true });
    const frames = [...schedule.frames()].map(({ shotLocalTimeMs: time }) => {
      const evaluated = evaluateExportShotAtTime(p, schedule.shot, time, undefined, undefined, layerId);
      const layer = evaluated.layers[0]!;
      const drawn = layer.visible && layer.opacity > 0
        ? resolveShotVisualParts(p, schedule.shot, evaluated)[0]?.activeFace?.assetId
        : undefined;
      return [time, drawn === open] as const;
    });
    return { frames, faces: genesisExportSummary(p, new Set([shotId]), { layerId, range }).faces };
  };
  expect(evidence(speaking, 310, 360)).toEqual({ frames: [[333, true]], faces: 1 });
  expect(evidence(speaking, 250, 310)).toEqual({ frames: [[250, false], [291, false]], faces: 0 });
  expect(evidence(speaking, 310, 360, w1)).toEqual({ frames: [[333, false]], faces: 0 });
  const withEvents = (...events: Project['shots'][number]['timelineEvents']) => ProjectSchema.parse({
    ...speaking,
    shots: speaking.shots.map(shot => shot.id === shotId
      ? { ...shot, timelineEvents: [...shot.timelineEvents, ...events] } : shot),
  });
  const hidden = withEvents(
    { type: 'visibility', id: randomUUID(), layerId: r1, startMs: 325, endMs: 325, visible: false },
    { type: 'visibility', id: randomUUID(), layerId: r1, startMs: 350, endMs: 350, visible: true },
  );
  expect(evidence(hidden, 310, 360)).toEqual({ frames: [[333, false]], faces: 0 });
  const transparent = withEvents(
    { type: 'opacity', id: randomUUID(), layerId: r1, startMs: 250, endMs: 325, from: 1, to: 0, easing: 'linear' },
    { type: 'opacity', id: randomUUID(), layerId: r1, startMs: 350, endMs: 390, from: 0, to: 1, easing: 'linear' },
  );
  expect(evidence(transparent, 310, 360)).toEqual({ frames: [[333, false]], faces: 0 });
  expect(evidence(transparent, 310, 400)).toEqual({ frames: [[333, false], [375, true]], faces: 1 });

  // A Project-level 24 fps clock is not reset at an off-grid Shot boundary.
  const secondId = project.shots[1]!.id;
  const shifted = new ShotService().setDuration(project, shotId, 1510);
  const twoShots = ProjectSchema.parse({
    ...shifted,
    shots: shifted.shots.map(shot => shot.id === secondId ? { ...shot, timelineEvents: [
      ...shot.timelineEvents,
      { type: 'mouth-cue', id: randomUUID(), layerId: r2, startMs: 331, endMs: 331, state: 'open' },
      { type: 'mouth-cue', id: randomUUID(), layerId: r2, startMs: 341, endMs: 341, state: 'rest' },
    ] } : shot),
  });
  const local = [...planPngSequenceFrames(twoShots, {
    shotId: secondId, range: { startMs: 310, endMs: 360 }, transparent: true,
  }).frames()];
  const global = [...iterateFormalProjectFrameSchedule(twoShots)].filter(frame => frame.shotId === secondId &&
    frame.shotLocalTimeMs >= 310 && frame.shotLocalTimeMs < 360);
  expect(local.map(frame => frame.shotLocalTimeMs)).toEqual([333]);
  expect(global.map(frame => frame.shotLocalTimeMs)).toEqual([323]);
  expect(genesisExportSummary(twoShots, new Set([secondId]), { layerId: r2 }).faces).toBe(1);
  expect(genesisExportSummary(twoShots, undefined, { layerId: r2 }).faces).toBe(0);
  expect(genesisExportSummary(twoShots, undefined, { layerId: r2, fps: 60 }).faces).toBe(1);
});

it('plans a whole-image replacement without mutating a fresh unanimated rig occurrence', () => {
  const fixture = buildBoneFixture();
  const project = ProjectSchema.parse({ ...fixture.project,
    assets: fixture.project.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })) });
  const input = { characterId: fixture.characterId, rigAppearance: 'whole' as const,
    scope: { kind: 'instance' as const, shotId: fixture.shotId, layerId: fixture.layerId },
    choices: [{ slot: { kind: 'whole' as const }, assetId: project.assets.find(asset => asset.kind === 'image')!.id }] };
  const before = JSON.stringify(project);
  const result = planCharacterAppearance(project, input);
  expect(JSON.stringify(project)).toBe(before);
  expect(result.affectedLayers).toBe(1);
  expect(result.project.shots.find(shot => shot.id === fixture.shotId)?.layers.find(layer => layer.id === fixture.layerId)
    ?.characterAppearance?.rigless).toMatchObject({ assetId: input.choices[0]!.assetId });
  expect(planCharacterAppearance(project, input).affectedLayers).toBe(1);
});
