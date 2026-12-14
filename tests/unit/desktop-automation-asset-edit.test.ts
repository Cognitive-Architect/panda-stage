import { afterEach, expect, it } from 'vitest';
import { LayerService, ProjectSchema, assignCharacterSkinToTargets, upsertCharacterSkin, upsertCharacterSkinEvent } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';

const id = (n: number) => `72500000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function execute(command: unknown) {
  return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: id(1), sessionId: id(2), appVersion: '0.1.0', deadlineMs: Date.now() + 10_000, command,
  }), () => false);
}
function editAsset(edit: unknown, expectedRevision = editorProjectStore.getSnapshot()!.revision,
  instanceId = editorProjectStore.getProjectInstanceId()!) {
  return execute({
    name: 'asset.edit', edit, expectedRevision,
    session: { sessionId: id(2), projectId: editorProjectStore.getSnapshot()!.project.id, instanceId },
  });
}
function query(target: unknown) {
  return execute({ name: 'query', target });
}

afterEach(() => editorProjectStore.clear());

it('edits metadata through the formal project transaction and searches names and keywords without navigating', () => {
  editorProjectStore.open('C:/example/asset-edit.pandastage', buildProject());
  shotStore.select(IDS.shot);
  selectionStore.select(IDS.layerAsset);
  const before = editorProjectStore.getSnapshot()!;
  const edit = { kind: 'image', assetId: IDS.assetBg,
    changes: { name: '门外', usage: 'prop', keywords: ['玄关'] } };
  expect(editAsset(edit)).toMatchObject({ ok: true, data: { changed: true, revision: before.revision + 1,
    dirty: true, assetId: IDS.assetBg, name: '门外', usage: 'prop', keywords: ['玄关'] } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(query({ kind: 'assets', assetKind: 'image', usage: 'prop', search: '玄关' }))
    .toMatchObject({ ok: true, data: { total: 1, items: [{ id: IDS.assetBg, name: '门外' }] } });
  expect(query({ kind: 'assets', search: '门外', usage: 'background' })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(selectionStore.getSelectedLayerId()).toBe(IDS.layerAsset);
  const committed = editorProjectStore.getSnapshot()!;
  expect(committed.project.assets.find(asset => asset.id === IDS.assetBg)?.relativePath)
    .toBe(before.project.assets.find(asset => asset.id === IDS.assetBg)?.relativePath);
  expect(committed.project.shots).toEqual(before.project.shots);
  expect(editAsset(edit)).toMatchObject({ ok: true, data: { changed: false, revision: committed.revision } });
  expect(editorProjectStore.getSnapshot()).toBe(committed);

  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.assets).toEqual(before.project.assets);
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.assets).toEqual(committed.project.assets);
});

it('edits audio and animation-definition metadata only, rejecting empty changes, stale contexts, and pending deletion', () => {
  const fixture = buildProjectWithAnimation();
  const audioId = id(7);
  const project = ProjectSchema.parse({ ...fixture, assets: [...fixture.assets, {
    id: audioId, kind: 'audio', name: 'Original', mimeType: 'audio/wav', relativePath: 'assets/voice.wav', durationMs: 1_000,
  }] });
  editorProjectStore.open('C:/example/asset-edit.pandastage', project);
  const original = editorProjectStore.getSnapshot()!;
  const audioEdit = { kind: 'audio', assetId: audioId, changes: { usage: 'sfx', keywords: ['门铃'] } };
  const release = editorProjectStore.beginAssetDelete(audioId);
  expect(editAsset(audioEdit)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  release();
  expect(editAsset({ ...audioEdit, kind: 'image', changes: { name: 'Wrong' } }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editAsset(audioEdit, original.revision, editorProjectStore.getProjectInstanceId()! + 1))
    .toMatchObject({ ok: false, code: 'STALE_SESSION' });
  expect(editAsset(audioEdit, original.revision + 1)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(() => editAsset({ ...audioEdit, changes: {} })).toThrow(/Provide a name, usage, or keywords/);
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

  expect(editAsset(audioEdit)).toMatchObject({ ok: true, data: { name: 'Original', usage: 'sfx', keywords: ['门铃'] } });
  expect(editAsset({ kind: 'animation', animationId: IDS.animation, changes: { name: '新动画', keywords: ['巡逻'] } }))
    .toMatchObject({ ok: true, data: { kind: 'animation', name: '新动画', keywords: ['巡逻'] } });
  const renamed = editorProjectStore.getSnapshot()!.project.animations[0]!;
  expect(renamed.frames).toEqual(fixture.animations[0]!.frames);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
});

it('paginates formal reference edges without confusing filtered results with unreferenced assets', () => {
  editorProjectStore.open('C:/example/asset-edit.pandastage', buildProject());
  const before = editorProjectStore.getSnapshot();
  const first = query({ kind: 'asset-references', assetId: IDS.assetBg, limit: 1 });
  expect(first).toMatchObject({ ok: true, data: { assetId: IDS.assetBg, referenced: true,
    referenceCount: 2, total: 2, nextOffset: 1, items: [{ kind: 'shot-background' }] } });
  expect(query({ kind: 'asset-references', assetId: IDS.assetBg, offset: 1, limit: 2 }))
    .toMatchObject({ ok: true, data: { nextOffset: null, items: [{ kind: 'shot-layer' }] } });
  expect(query({ kind: 'asset-references', assetId: IDS.assetBg, search: '无匹配' }))
    .toMatchObject({ ok: true, data: { referenced: true, referenceCount: 2, items: [], total: 0 } });
  expect(query({ kind: 'asset-references', assetId: id(9) })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(JSON.stringify(first)).not.toContain('C:/example');
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

function replace(name: 'plan' | 'apply', sourceAssetId: string, replacementAssetId: string, scope: unknown,
  expectedRevision = editorProjectStore.getSnapshot()!.revision) {
  return execute({ name: `asset.replacement.${name}`, sourceAssetId, replacementAssetId, scope, expectedRevision,
    session: { sessionId: id(2), projectId: editorProjectStore.getSnapshot()!.project.id, instanceId: editorProjectStore.getProjectInstanceId()! } });
}

function withReplacement(base = buildProject(), locked = false) {
  const original = base.assets.find(asset => asset.id === IDS.assetBg && asset.kind === 'image')!;
  return ProjectSchema.parse({ ...base, assets: [...base.assets, { ...original, id: id(100),
    width: 1400, height: 900, name: 'Replacement', relativePath: 'assets/replacement.png' }],
  shots: base.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset
    ? { ...layer, locked } : layer) })) });
}

it('replaces only the selected mouth pose and preserves drive mappings and the original image', () => {
  const base = withReplacement();
  const set = { driveMode: 'mouth-poses', restPoseId: id(501),
    analyzerMapping: { rest: id(501), open: id(502), wide: id(502), round: id(502), closed: id(501) },
    poses: [501, 502].map(index => ({ id: id(index), name: String(index), target: { kind: 'face' },
      source: { kind: 'image', assetId: IDS.assetBg } })) };
  const project = ProjectSchema.parse({ ...base, characters: base.characters.map(item => ({ ...item, mouthPoseSet: set })) });
  editorProjectStore.open('C:/example/poses.pandastage', project);
  const target = { kind: 'mouth-pose', characterId: IDS.character, poseId: id(502) };
  const scope = { kind: 'selected', targets: [target] };
  expect(replace('plan', IDS.assetBg, id(100), scope)).toMatchObject({ ok: true, data: { canApply: true,
    targets: [{ target, sharedDefinition: true }] } });
  expect(replace('apply', IDS.assetBg, id(100), scope)).toMatchObject({ ok: true, data: { changed: true } });
  const saved = editorProjectStore.getSnapshot()!.project;
  expect(saved.characters.find(item => item.id === IDS.character)?.mouthPoseSet).toEqual({ ...set,
    poses: [set.poses[0], { ...set.poses[1], source: { kind: 'image', assetId: id(100) } }] });
  expect(saved.assets).toEqual(project.assets);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
});

it('plans and applies a compatible whole-project image replacement in one Undo without deleting the source', () => {
  const project = withReplacement();
  editorProjectStore.open('C:/example/replace-image.pandastage', project);
  const original = editorProjectStore.getSnapshot()!;
  const scope = { kind: 'project' };
  expect(replace('plan', IDS.assetBg, id(100), scope)).toMatchObject({ ok: true, data: { canApply: true,
    requestedTargets: 2, originalReferenceCount: 2, remainingReferenceCount: 0,
    targets: [
      { state: 'ready', target: { kind: 'layer', layerId: IDS.layerBg }, note: expect.any(String) },
      { state: 'ready', target: { kind: 'layer', layerId: IDS.layerAsset } },
    ],
  } });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(replace('apply', IDS.assetBg, id(100), scope)).toMatchObject({ ok: true, data: {
    changed: true, revision: original.revision + 1, remainingReferenceCount: 0,
  } });
  const updated = editorProjectStore.getSnapshot()!.project;
  expect(updated.assets).toEqual(project.assets);
  expect(updated.shots[0]!.backgroundLayerId).toBe(IDS.layerBg);
  for (const layer of project.shots[0]!.layers.filter(item => item.source.kind === 'asset')) {
    expect(updated.shots[0]!.layers.find(item => item.id === layer.id)).toEqual({
      ...layer, source: { kind: 'asset', assetId: id(100) },
    });
  }
  expect(replace('apply', IDS.assetBg, id(100), scope, original.revision))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(original.project);
});

it('refuses a partially blocked whole-Project request but accepts an explicitly scoped compatible subset', () => {
  const project = withReplacement(buildProject(), true);
  editorProjectStore.open('C:/example/replace-locked.pandastage', project);
  const original = editorProjectStore.getSnapshot();
  expect(replace('plan', IDS.assetBg, id(100), { kind: 'project' })).toMatchObject({
    ok: true, data: { canApply: false, remainingReferenceCount: 1,
      targets: [{ state: 'ready' }, { state: 'blocked', target: { layerId: IDS.layerAsset } }] },
  });
  expect(replace('apply', IDS.assetBg, id(100), { kind: 'project' })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  const target = { kind: 'layer', shotId: IDS.shot, layerId: IDS.layerBg };
  expect(replace('apply', IDS.assetBg, id(100), { kind: 'selected', targets: [target, { ...target, layerId: IDS.layerAsset }] }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(replace('apply', IDS.assetBg, id(100), { kind: 'selected', targets: [target] }))
    .toMatchObject({ ok: true, data: { remainingReferenceCount: 1, changed: true } });
  expect(editorProjectStore.getSnapshot()?.project.shots[0]!.layers.find(item => item.id === IDS.layerAsset)?.source)
    .toEqual({ kind: 'asset', assetId: IDS.assetBg });
});

it('plans an animation source change with media dependencies, then preserves the editable layer and playback', () => {
  const base = buildProjectWithAnimation();
  const project = ProjectSchema.parse({ ...base, animations: [...base.animations,
    { ...base.animations[0], id: id(410), name: 'Replacement' }] });
  const placed = new LayerService().createFromAnimation(project, IDS.shot, { animationId: IDS.animation,
    position: { x: 320, y: 280 }, startTimeMs: 125, playback: { mode: 'loop', endBehavior: 'hold' } });
  editorProjectStore.open('C:/example/animation.pandastage', placed.project);
  const before = editorProjectStore.getSnapshot()!;
  const replacement = { kind: 'animation', animationId: id(410) };
  const call = (name: string) => execute({ name, expectedRevision: before.revision,
    session: { sessionId: id(2), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! },
    operation: { kind: 'replace-layer-source', targets: [{ shotId: IDS.shot, layerId: placed.layer.id }], replacement } });
  expect(call('c02.batch.plan')).toMatchObject({ ok: true, data: { dependencyAssetIds: [IDS.assetChar],
    applied: [{ layerId: placed.layer.id, previous: placed.layer.source, source: replacement }] } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(call('c02.batch')).toMatchObject({ ok: true, data: { appliedCount: 1 } });
  const layer = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(item => item.id === placed.layer.id);
  expect(layer).toEqual({ ...placed.layer, source: replacement });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
});

it('keeps indirect animation dependencies and distinguishes a default face replacement from the animation frame', () => {
  const project = withReplacement(buildProjectWithAnimation());
  editorProjectStore.open('C:/example/replace-expression.pandastage', project);
  const original = editorProjectStore.getSnapshot();
  const expression = { kind: 'character-expression', characterId: IDS.character, expressionId: IDS.expressionNormal };
  expect(replace('plan', IDS.assetChar, id(100), { kind: 'project' })).toMatchObject({ ok: true, data: {
    canApply: false, remainingReferences: expect.arrayContaining([expect.objectContaining({ kind: 'animation-frame' })]),
    targets: [expect.objectContaining({ target: expression, sharedDefinition: true, state: 'ready' })],
  } });
  expect(replace('apply', IDS.assetChar, id(100), { kind: 'project' })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  const finish = editorProjectStore.beginAssetDelete(id(100));
  expect(replace('apply', IDS.assetChar, id(100), { kind: 'selected', targets: [expression] }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  finish();
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(replace('apply', IDS.assetChar, id(100), { kind: 'selected', targets: [expression] }))
    .toMatchObject({ ok: true, data: { canApply: true, changed: true } });
  const current = editorProjectStore.getSnapshot()!.project;
  expect(current.characters[0]).toMatchObject({
    id: IDS.character, baseAssetId: id(100), defaultExpressionId: IDS.expressionNormal,
    expressions: [{ id: IDS.expressionNormal, assetId: id(100) }, { id: IDS.expressionAngry, assetId: IDS.assetChar2 }],
  });
  expect(current.animations).toEqual(project.animations);
  expect(current.assets).toEqual(project.assets);
});

it('replaces all 101 project references atomically with revision protection and shared undo/redo', () => {
  const project = withReplacement();
  const shot = project.shots[0]!;
  const layer = shot.layers.find(item => item.id === IDS.layerAsset)!;
  for (let i = 0; i < 99; i++) shot.layers.push({ ...layer, id: id(1000 + i) });
  editorProjectStore.open('C:/example/many.pandastage', ProjectSchema.parse(project));
  const original = editorProjectStore.getSnapshot()!;
  const scope = { kind: 'project' };
  expect(replace('plan', IDS.assetBg, id(100), scope)).toMatchObject({ ok: true, data: {
    canApply: true, requestedTargets: 101, omittedByLimit: 0, remainingReferenceCount: 0,
  } });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(replace('apply', IDS.assetBg, id(100), scope)).toMatchObject({ ok: true, data: {
    revision: original.revision + 1, remainingReferenceCount: 0,
  } });
  const updated = editorProjectStore.getSnapshot()!;
  expect(updated.project.assets).toEqual(project.assets);
  expect(updated.project.shots[0]!.layers.filter(item =>
    item.source.kind === 'asset' && item.source.assetId === id(100))).toHaveLength(101);
  expect(replace('apply', id(100), IDS.assetBg, scope, original.revision)).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(updated);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(original.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(updated.project);
});

function withNamedSkins() {
  const fixture = buildBoneFixture(1);
  const source = IDS.assetBg;
  const skinId = id(600);
  const secondSkinId = id(601);
  const poseId = id(602);
  const partId = fixture.partIds[0]!;
  const framing = { width: 320, height: 400, scale: 0.75, offsetX: 5, offsetY: -8, fit: 'contain' as const };
  const whole = { assetId: source, framing };
  const crop = { sourceWidth: 1920, sourceHeight: 1080,
    crop: { x: 1420, y: 20, width: 300, height: 80 }, exportScale: 0.5 };
  const partImage = { kind: 'image' as const, assetId: source, imageMapping: crop };
  const faceSkin = { id: skinId, name: 'Stage', whole, mouthOpenAssetId: source,
    expressionImages: { [IDS.expressionNormal]: source }, poseImages: { [poseId]: source } };
  const partSkin = { id: skinId, name: 'Costume', partImages: { [partId]: partImage } };
  let project = withReplacement(fixture.project);
  const sourceImage = project.assets.find(item => item.id === source)!;
  project = ProjectSchema.parse({
    ...project,
    assets: [...project.assets, { ...sourceImage, id: id(101), relativePath: 'assets/same-size.png' },
      { id: id(102), kind: 'audio', name: 'Voice', mimeType: 'audio/wav', relativePath: 'voice.wav', durationMs: 1000 }],
    characters: project.characters.map(item => item.id !== IDS.character ? item : {
      ...item, mouthPoseSet: { driveMode: 'mouth-poses', restPoseId: poseId,
        analyzerMapping: { rest: poseId, open: poseId, wide: poseId, round: poseId, closed: poseId },
        poses: [{ id: poseId, name: 'Rest', target: { kind: 'face' }, source: { kind: 'image', assetId: IDS.assetChar } }] },
    }),
  });
  project = upsertCharacterSkin(project, IDS.character, faceSkin, { setAsDefault: true });
  project = upsertCharacterSkin(project, IDS.character, { id: secondSkinId, name: 'Travel', whole });
  project = upsertCharacterSkin(project, fixture.characterId, partSkin, { setAsDefault: true });
  project = assignCharacterSkinToTargets(project, [{ shotId: IDS.shot, layerId: fixture.layerId }], skinId).project;
  project = upsertCharacterSkinEvent(project, IDS.shot, fixture.layerId, 500, skinId).project;
  return { fixture, project, skinId, secondSkinId, partId, faceSkin, partSkin, crop, framing };
}

it('replaces all five named-skin slot kinds together with ordinary layers in one transaction', () => {
  const { project, fixture, skinId, secondSkinId, partId, faceSkin, partSkin, framing } = withNamedSkins();
  editorProjectStore.open('C:/example/named-skins.pandastage', project);
  const before = editorProjectStore.getSnapshot()!;
  const scope = { kind: 'project' };
  const plan = replace('plan', IDS.assetBg, id(100), scope);
  expect(plan).toMatchObject({ ok: true, data: { canApply: true, requestedTargets: 8,
    originalReferenceCount: 8, remainingReferenceCount: 0, targets: expect.arrayContaining([
      expect.objectContaining({ target: { kind: 'skin-part', characterId: fixture.characterId, skinId, partId },
        state: 'ready', sharedDefinition: true, note: expect.stringMatching(/crop/i) }),
    ]) } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(replace('apply', IDS.assetBg, id(100), scope)).toMatchObject({ ok: true, data: {
    revision: before.revision + 1, remainingReferenceCount: 0, changed: true,
  } });
  const after = editorProjectStore.getSnapshot()!.project;
  expect(after.characters[0]).toEqual({ ...project.characters[0], skins: [
    { ...faceSkin, whole: { assetId: id(100), framing }, mouthOpenAssetId: id(100),
      expressionImages: { [IDS.expressionNormal]: id(100) }, poseImages: { [id(602)]: id(100) } },
    { id: secondSkinId, name: 'Travel', whole: { assetId: id(100), framing } },
  ] });
  expect(after.characters[1]).toEqual({ ...project.characters[1], skins: [
    { ...partSkin, partImages: { [partId]: { kind: 'image', assetId: id(100), imageMapping: {
      sourceWidth: 1400, sourceHeight: 900, crop: { x: 0, y: 0, width: 1400, height: 900 }, exportScale: 1,
    } } } },
  ] });
  expect(after.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
  expect(after.shots[0]!.layers.find(item => item.id === fixture.layerId))
    .toEqual(project.shots[0]!.layers.find(item => item.id === fixture.layerId));
  expect(after.assets).toEqual(project.assets);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(after);
});

it('round-trips selected skin targets and preserves custom mapping at equal dimensions, rejecting any partial apply', () => {
  const { project, fixture, skinId, partId, crop } = withNamedSkins();
  editorProjectStore.open('C:/example/selected-skin.pandastage', project);
  const before = editorProjectStore.getSnapshot()!;
  const target = { kind: 'skin-part', characterId: fixture.characterId, skinId, partId };
  const scope = { kind: 'selected', targets: [target] };
  expect(replace('plan', IDS.assetBg, id(101), scope)).toMatchObject({ ok: true, data: {
    canApply: true, originalReferenceCount: 8, remainingReferenceCount: 7, targets: [{ target, state: 'ready' }],
  } });
  const invalid = { ...target, characterId: IDS.character };
  const mixed = { kind: 'selected', targets: [target, invalid] };
  expect(replace('plan', IDS.assetBg, id(101), mixed)).toMatchObject({ ok: true, data: {
    canApply: false, targets: [{ state: 'ready' }, { state: 'blocked', target: invalid }],
  } });
  expect(replace('apply', IDS.assetBg, id(101), mixed)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(replace('apply', IDS.assetBg, id(102), scope)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  const release = editorProjectStore.beginAssetDelete(id(101));
  try {
    expect(replace('apply', IDS.assetBg, id(101), scope)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  } finally { release(); }
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(replace('apply', IDS.assetBg, id(101), scope)).toMatchObject({ ok: true, data: {
    remainingReferenceCount: 7, changed: true,
  } });
  const after = editorProjectStore.getSnapshot()!;
  expect(after.project.characters[0]).toEqual(project.characters[0]);
  expect(after.project.characters[1]).toEqual({ ...project.characters[1], skins: [
    { id: skinId, name: 'Costume', partImages: { [partId]: { kind: 'image', assetId: id(101), imageMapping: crop } } },
  ] });
  expect(after.project.shots).toEqual(project.shots);
  expect(replace('apply', IDS.assetBg, id(101), scope, before.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(after);
});
