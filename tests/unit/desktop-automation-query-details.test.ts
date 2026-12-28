import { extractSharedSceneFromShot, updateSharedSceneMember } from '../../src/domain/services/SharedSceneService';
import { projectShotAssetClosure } from '../../src/domain/services/ProjectResourceImportPlanner';
import { inspectProductionCheck } from '../../src/domain/scene/productionCheck';
import { afterEach, expect, it } from 'vitest';
import { CharacterBoneService, CharacterService, DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildVectorSkinFixture, withVectorSkin, withVectorSkinClip } from '../helpers/vectorSkinFixtures';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';

const fixtureId = (id: number) => `72900000-0000-4000-8000-${String(id).padStart(12, '0')}`;
function parseQuery(target: unknown) {
  return DesktopAutomationRendererRequestSchema.parse({ requestId: fixtureId(1), sessionId: fixtureId(2),
    appVersion: '0.1.0', deadlineMs: Date.now() + 5_000, command: { name: 'query', target } });
}
function query(target: unknown) {
  return executeDesktopAutomation(parseQuery(target), () => false);
}

afterEach(() => editorProjectStore.clear());

it('reports evaluated vector skin deformation only at the addressed time without changing the project', () => {
  const fixture = buildVectorSkinFixture();
  const { project, skin } = withVectorSkin(fixture);
  const { shotId, layerId, boneIds } = fixture;
  const posed = new CharacterBoneService().applyBonePose(withVectorSkinClip(project, fixture),
    { shotId, layerId, boneId: boneIds[1], timeMs: 1000 }, { 'transform.rotationDeg': 38 });
  editorProjectStore.open('C:/example/skin.pandastage', posed);
  const before = editorProjectStore.getSnapshot();
  const read = (timeMs: number) => query({ kind: 'vector-skin-status', shotId, layerId, timeMs });
  for (const timeMs of [0, 1000]) {
    expect(read(timeMs)).toMatchObject({ ok: true, data: { total: 1, items: [{ skinId: skin.id, boneIds,
      partId: fixture.sleevePartId, requiresAnimationClip: false, status: { deformed: timeMs === 1000 } }] } });
  }
  expect(read(1)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('paginates explicit Shot dialogues, events, audio and track summaries without navigating or editing', () => {
  const shotId = fixtureId(3);
  const layerId = fixtureId(4);
  const voiceId = fixtureId(5);
  const voiceClipId = fixtureId(6);
  const firstLine = fixtureId(7);
  const secondLine = fixtureId(8);
  const opacityEvent = fixtureId(9);
  const pointEvent = fixtureId(10);
  const created = new ShotService({ createId: () => shotId }).create(buildProject(), { name: 'Offstage', durationMs: 2500 });
  const first = new DialogueService({ createId: () => firstLine }).create(created, {
    shotId, text: 'A'.repeat(199) + '😋' + ' findme', pointTimeMs: 1200, speakerType: 'narrator',
  });
  const second = new DialogueService({ createId: () => secondLine }).create(first, {
    shotId, text: 'Next line', pointTimeMs: 1500, speakerType: 'narrator',
  });
  const target = { kind: 'layer', layerId };
  const project = ProjectSchema.parse({ ...second,
    assets: [...second.assets, { id: voiceId, kind: 'audio', durationMs: 1000, name: 'Voice',
      mimeType: 'audio/wav', relativePath: 'assets/private-voice.wav' }],
    shots: second.shots.map(shot => shot.id !== shotId ? shot : { ...shot,
      layers: [{ ...created.shots[0]!.layers[1], id: layerId, shotMotion: { tracks: [
        { target, property: 'transform.offsetX', keys: [{ timeMs: 0, value: 1, interpolationToNext: 'linear' }, { timeMs: 500, value: 50, interpolationToNext: 'linear' }] },
        { target, property: 'transform.offsetY', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }] },
      ] } }],
      timelineEvents: [
        { id: opacityEvent, layerId, type: 'opacity', startMs: 1000, endMs: 1200, from: 0, to: 1 },
        { id: pointEvent, layerId, type: 'visibility', startMs: 1200, endMs: 1200, visible: false },
      ],
      audioClips: [{ id: voiceClipId, name: 'Voice', role: 'bgm', assetId: voiceId, startMs: 900, endMs: 1400 }],
    }),
  });
  editorProjectStore.open('C:/private/cli-query.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.select(IDS.layerAsset);
  const before = editorProjectStore.getSnapshot();
  const history = editorProjectStore.history.getSnapshot();
  const targetDialogue = { kind: 'dialogues', shotId };
  expect(query({ ...targetDialogue, limit: 1 })).toMatchObject({ ok: true, data: { shotId, total: 2, nextOffset: 1,
    items: [{ id: firstLine, textPreview: 'A'.repeat(199), textTruncated: true,
      speakerType: 'narrator', audioState: 'unbound', startMs: 1200, endMs: 1200 }] } });
  expect(query({ ...targetDialogue, offset: 1, limit: 1 })).toMatchObject({ ok: true, data: { nextOffset: null,
    items: [{ id: secondLine, textPreview: 'Next line', textTruncated: false }] } });
  expect(query({ ...targetDialogue, search: 'findme' })).toMatchObject({ ok: true, data: { total: 1, items: [{ id: firstLine }] } });
  expect(query({ ...targetDialogue, fromMs: 1190, toMs: 1200 })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(query({ ...targetDialogue, fromMs: 1200, toMs: 1500 })).toMatchObject({ ok: true, data: { total: 1, items: [{ id: firstLine }] } });
  expect(query({ ...targetDialogue, fromMs: 1200, toMs: 1200 })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(() => parseQuery({ ...targetDialogue, limit: 101 })).toThrow();

  expect(query({ kind: 'timeline-events', shotId, layerId, toMs: 1200 })).toMatchObject({ ok: true, data: {
    timeDomain: 'shot-local', items: [{ id: opacityEvent, type: 'opacity' }], total: 1,
  } });
  expect(query({ kind: 'timeline-events', shotId, layerId, fromMs: 1200 })).toMatchObject({ ok: true, data: {
    timeDomain: 'shot-local', items: [{ id: pointEvent, type: 'visibility' }], total: 1,
  } });
  expect(query({ kind: 'timeline-events', shotId, layerId: IDS.layerAsset })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(query({ kind: 'audio-clips', shotId, fromMs: 1150, toMs: 1250 })).toMatchObject({ ok: true,
    data: { items: [{ id: voiceClipId, assetId: voiceId, role: 'bgm', offsetMs: 0 }], total: 1 } });
  expect(query({ kind: 'layer-tracks', shotId, layerId, search: 'transform.offsetX' })).toMatchObject({ ok: true,
    data: { items: [{ target, property: 'transform.offsetX', keyCount: 2, firstTimeMs: 0, lastTimeMs: 500 }], total: 1 } });
  const keyQuery = { kind: 'track-keys', shotId, layerId, trackTarget: target, property: 'transform.offsetX' };
  expect(query({ ...keyQuery, toMs: 500 })).toMatchObject({ ok: true, data: {
    timeDomain: 'shot-local', items: [{ timeMs: 0, value: 1, interpolationToNext: 'linear' }], total: 1,
  } });
  expect(query({ ...keyQuery, fromMs: 1, toMs: 501 })).toMatchObject({ ok: true, data: {
    timeDomain: 'shot-local', items: [{ timeMs: 500, value: 50, interpolationToNext: 'linear' }], total: 1,
  } });
  expect(query({ ...keyQuery, fromMs: 500, toMs: 500 })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(query({ ...keyQuery, trackTarget: { kind: 'layer', layerId: IDS.layerAsset } })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot()).toBe(history);
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(selectionStore.getSelectedLayerId()).toBe(IDS.layerAsset);
});

it('locates typed asset and character definition summaries by stable ID without exposing source paths', () => {
  const characterId = fixtureId(11);
  const rootBoneId = fixtureId(12);
  const parts = adaptivePartsFixture(IDS.assetChar);
  const actionId = fixtureId(15);
  const base = buildProjectWithAnimation();
  const withBaked = ProjectSchema.parse({ ...base, characters: base.characters.map(character => character.id !== IDS.character
    ? character
    : { ...character, actions: [{ id: actionId, name: 'Walk', animationId: IDS.animation,
      placement: { offsetX: 0, offsetY: 0, scale: 1 } }] }),
  });
  const built = new CharacterService({ createId: () => characterId }).createAdaptiveParts(withBaked, { name: '熊猫 骨架', parts });
  const rig = new CharacterBoneService({ createId: () => rootBoneId }).createBone(built, characterId, {
    parentBoneId: null, name: 'Root', partId: parts[0]!.partId, restLocal: { x: 12, y: 34, rotationDeg: 0 },
  });
  const project = ProjectSchema.parse({ ...rig, assets: rig.assets.map(asset => asset.id === IDS.assetChar
    ? { ...asset, metadata: { status: 'error', code: 'ASSET_METADATA_FILE_UNREADABLE',
      message: 'Failed C:/private/full-path.png' } } : asset) });
  editorProjectStore.open('C:/private/cli-query.pandastage', project);

  expect(query({ kind: 'characters', search: '熊猫' })).toMatchObject({ ok: true,
    data: { total: 2, items: [{ id: IDS.character }, { id: characterId }] } });
  const asset = query({ kind: 'asset', assetId: IDS.assetChar });
  expect(asset).toMatchObject({ ok: true, data: { asset: { id: IDS.assetChar, kind: 'image', width: 640, height: 640,
    metadataStatus: 'error', metadataCode: 'ASSET_METADATA_FILE_UNREADABLE' } } });
  expect(JSON.stringify(asset)).not.toMatch(/private|relativePath|char\.png/u);
  expect(query({ kind: 'asset', assetId: fixtureId(13) })).toMatchObject({ ok: false, code: 'NOT_FOUND' });

  expect(query({ kind: 'character', characterId })).toMatchObject({ ok: true, data: { character: { id: characterId,
    mode: 'adaptive-parts', partCount: parts.length, boneCount: 1, expressionCount: 0 } } });
  const part = query({ kind: 'character', characterId, section: 'parts', limit: 1 });
  expect(part).toMatchObject({ ok: true, data: { section: 'parts', nextOffset: 1,
    items: [{ id: parts[0]!.partId, source: { kind: 'image', assetId: IDS.assetChar } }] } });
  expect(JSON.stringify(part)).not.toMatch(/sourceId|imageMapping|restTransform/u);
  expect(query({ kind: 'character', characterId, section: 'assembly', limit: 1 })).toMatchObject({
    ok: true, data: { items: [{ id: parts[0]!.partId, restTransform: parts[0]!.restTransform }] },
  });
  expect(query({ kind: 'character', characterId, section: 'bones' })).toMatchObject({ ok: true, data: {
    section: 'bones', items: [{ id: rootBoneId, parentBoneId: null, partId: parts[0]!.partId, restLocal: { x: 12, y: 34 } }],
  } });
  expect(query({ kind: 'character', characterId: IDS.character, section: 'expressions', search: '正常' })).toMatchObject({
    ok: true, data: { character: { id: IDS.character, mode: 'single-image', baseAssetId: IDS.assetChar },
      total: 1, items: [{ id: IDS.expressionNormal, source: { kind: 'image', assetId: IDS.assetChar } }] },
  });
  expect(query({ kind: 'character', characterId: IDS.character, section: 'actions' })).toMatchObject({ ok: true,
    data: { items: [{ id: actionId, name: 'Walk', kind: 'baked' }], total: 1 } });
  expect(query({ kind: 'character', characterId: fixtureId(14) })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
});


it('returns task-scoped context from one snapshot, independently paging and reporting invalid sections', () => {
  editorProjectStore.open('C:/example/context.pandastage', buildProject());
  const before = editorProjectStore.getSnapshot();
  const navigation = shotStore.getCurrentShotId();
  const result = query({ kind: 'production-context', sections: {
    shots: { limit: 1 }, assets: { assetKind: 'image', limit: 1 }, layers: { shotId: IDS.shot, limit: 1 },
    events: { shotId: fixtureId(903) },
  } });
  expect(result).toMatchObject({ ok: true, data: {
    contextMode: 'snapshot', revision: before!.revision, project: { id: IDS.project },
    sections: {
      shots: { ok: true, items: [{ id: IDS.shot }] },
      assets: { ok: true, items: [{ id: IDS.assetBg }], total: 3, nextOffset: 1 },
      layers: { ok: true, shotId: IDS.shot, items: [{ id: IDS.layerBg }] },
      events: { ok: false, code: 'NOT_FOUND' },
    },
  } });
  expect(JSON.stringify(result)).not.toContain('context.pandastage');
  if (!result.ok) throw new Error(result.message);
  expect(result.data.sections).not.toHaveProperty('characters');
  expect(result.data.sections).not.toHaveProperty('assets.revision');
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(shotStore.getCurrentShotId()).toBe(navigation);
});


it('projects exact independent Shot pages in a single revision and sends only changed Shot pages on refill', () => {
  const id = fixtureId(904), missing = fixtureId(905);
  const project = new ShotService({ createId: () => id }).create(buildProject(), { name: '第16镜', durationMs: 2000 });
  editorProjectStore.open('C:/example/sequence-context.pandastage', project);
  const before = editorProjectStore.getSnapshot();
  const shotPages = [
    { kind: 'layers', shotId: IDS.shot, limit: 1 },
    { kind: 'layers', shotId: id, limit: 1 },
    { kind: 'dialogues', shotId: missing, limit: 1 },
  ];
  const read = (since?: string) => query({ kind: 'production-context', sections: { shotPages }, incremental: since ? { since } : {} });
  const first = read();
  expect(first).toMatchObject({ ok: true, data: { revision: before!.revision, sections: {
    ['shot-page:layers:' + IDS.shot]: { ok: true, shotId: IDS.shot, items: [{ id: IDS.layerBg }] },
    ['shot-page:layers:' + id]: { ok: true, shotId: id, items: [] },
    ['shot-page:dialogues:' + missing]: { ok: false, code: 'NOT_FOUND' },
  } } });
  if (!first.ok) throw new Error(first.message);
  expect(editorProjectStore.getSnapshot()).toBe(before);
  const token = first.data.contextToken as string;
  expect(read(token)).toMatchObject({ ok: true, data: { contextMode: 'delta', sections: {} } });
  editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(shot => shot.id === IDS.shot ?
    { ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerBg ? { ...layer, name: '新背景' } : layer) } : shot) }));
  const refill = read(token);
  expect(refill).toMatchObject({ ok: true, data: { contextMode: 'delta', sections: {
    ['shot-page:layers:' + IDS.shot]: { items: [{ name: '新背景' }] },
  } } });
  if (!refill.ok) throw new Error(refill.message);
  expect(Object.keys(refill.data.sections as object)).toEqual(['shot-page:layers:' + IDS.shot]);
  expect(() => parseQuery({ kind: 'production-context', sections: { shotPages: [shotPages[0], shotPages[0]] } })).toThrow();
});

it('groups exact asset dependency pages in one revision and returns only changed sections', () => {
  editorProjectStore.open('C:/private/dependency-context.pandastage', buildProject());
  const missing = fixtureId(932);
  const requested = { shots: { limit: 1 }, assetReferences: { assetIds: [IDS.assetBg, IDS.assetChar, missing], limit: 1 } };
  const scopedRead = (since?: string) => query({ kind: 'production-context',
    sections: requested, incremental: since ? { since } : {},
  });
  const before = editorProjectStore.getSnapshot()!;
  const first = scopedRead();
  expect(first).toMatchObject({ ok: true, data: { revision: before.revision, contextMode: 'snapshot',
    sections: { assetReferences: { ok: true, items: [
      { ok: true, assetId: IDS.assetBg, referenceCount: 2, nextOffset: 1,
        items: [{ path: 'shots[0].layers[0].source.assetId', kind: 'shot-background' }] },
      { ok: true, assetId: IDS.assetChar, referenceCount: 2, nextOffset: 1,
        items: [{ path: 'characters[0].baseAssetId', kind: 'character-base' }] },
      { ok: false, assetId: missing, code: 'NOT_FOUND' },
    ] } },
  } });
  expect(JSON.stringify(first)).not.toContain('dependency-context.pandastage');
  expect(editorProjectStore.getSnapshot()).toBe(before);
  if (!first.ok) throw new Error(first.message);
  const token = first.data.contextToken as string;
  expect(scopedRead(token)).toMatchObject({ ok: true, data: { contextMode: 'delta', sections: {} } });
  editorProjectStore.editProject(current => ({
    ...current,
    shots: current.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
      layer.id === IDS.layerAsset ? { ...layer, source: { kind: 'asset', assetId: IDS.assetChar } } : layer) })),
  }));
  const after = editorProjectStore.getSnapshot()!;
  const delta = scopedRead(token);
  expect(delta).toMatchObject({ ok: true, data: { contextMode: 'delta', revision: after.revision,
    sections: { assetReferences: { items: [
      { assetId: IDS.assetBg, referenceCount: 1, nextOffset: null },
      { assetId: IDS.assetChar, referenceCount: 3 },
      { assetId: missing, code: 'NOT_FOUND' },
    ] } },
  } });
  if (!delta.ok) throw new Error(delta.message);
  expect(delta.data.sections).not.toHaveProperty('shots');
  expect(() => parseQuery({ kind: 'production-context', sections: { assetReferences: { assetIds: [IDS.assetBg, IDS.assetBg] } } })).toThrow();
});

it('projects transitive live Shot resource impact and invalidates it when the exact animation dependency changes', () => {
  const source = buildProjectWithAnimation();
  const frameId = fixtureId(955);
  const missingShot = fixtureId(956);
  const sourceFrame = source.assets.find(asset => asset.id === IDS.assetChar)!;
  const project = ProjectSchema.parse({
    ...source,
    assets: [...source.assets, { ...sourceFrame, id: frameId, relativePath: 'assets/private-frame.png' }],
    animations: source.animations.map(animation => ({
      ...animation, frames: animation.frames.map(frame => ({ ...frame, assetId: frameId })),
    })),
    characters: source.characters.map(character => ({
      ...character, actions: [...character.actions ?? [], { id: fixtureId(957), name: 'Transitive', animationId: IDS.animation,
        placement: { offsetX: 0, offsetY: 0, scale: 1 } }],
    })),
  });
  const beforeClosure = projectShotAssetClosure(project, IDS.shot);
  expect(beforeClosure?.assetIds.has(frameId)).toBe(true);
  expect(projectShotAssetClosure({ ...project, name: 'A different title' }, IDS.shot)).toBe(beforeClosure);
  editorProjectStore.open('C:/private/live-impact.pandastage', project);
  const before = editorProjectStore.getSnapshot()!;
  const read = (since?: string) => query({
    kind: 'production-context', incremental: since ? { since } : {},
    sections: { assetReferences: { assetIds: [frameId], impactShotIds: [IDS.shot, missingShot], limit: 1 } },
  });
  const first = read();
  expect(first).toMatchObject({ ok: true, data: { revision: before.revision, sections: {
    assetReferences: { impactScope: 'whole-shot-resource-closure', mediaFilesChecked: false, visualFramesChecked: false,
      items: [{ assetId: frameId, items: [{ kind: 'animation-frame' }] }],
      impacts: [
        { ok: true, shotId: IDS.shot, assetIds: [frameId], complete: true, issueCount: 0 },
        { ok: false, shotId: missingShot, code: 'NOT_FOUND' },
      ] },
  } } });
  expect(JSON.stringify(first)).not.toContain('private-frame.png');
  if (!first.ok) throw new Error(first.message);
  const token = first.data.contextToken as string;
  expect(read(token)).toMatchObject({ ok: true, data: { contextMode: 'delta', sections: {} } });
  editorProjectStore.editProject(current => ProjectSchema.parse({
    ...current,
    animations: current.animations.map(animation => ({
      ...animation, frames: animation.frames.map(frame => ({ ...frame, assetId: IDS.assetChar })),
    })),
  }));
  expect(read(token)).toMatchObject({ ok: true, data: { contextMode: 'delta', sections: { assetReferences: {
    items: [{ assetId: frameId, referenceCount: 0 }], impacts: [
      { ok: true, shotId: IDS.shot, assetIds: [], complete: true },
      { ok: false, shotId: missingShot, code: 'NOT_FOUND' },
    ],
  } } } });
  expect(projectShotAssetClosure(project, IDS.shot)).toBe(beforeClosure);
});

it('returns only changed context pages against an exact scope and falls back on reopen', () => {
  const project = buildProject(), root = 'C:/example/context-delta.pandastage';
  editorProjectStore.open(root, project);
  const sections = { shots: { limit: 1 }, assets: { assetKind: 'image' as const, limit: 1 } };
  const read = (since?: string, requested = sections) => query({
    kind: 'production-context', sections: requested, incremental: since ? { since } : {},
  });
  const first = read();
  if (!first.ok) throw new Error(first.message);
  const token = first.data.contextToken as string;
  expect(token).toMatch(/^[0-9a-f-]{36}$/u);
  expect(read(token)).toMatchObject({ ok: true, data: {
    contextMode: 'delta', baseContextToken: token, baseRevision: first.data.revision, sections: {},
  } });
  editorProjectStore.editProject(current => ({ ...current,
    shots: current.shots.map(shot => ({ ...shot, name: '只改镜头名' })),
  }));
  const delta = read(token);
  expect(delta).toMatchObject({ ok: true, data: {
    contextMode: 'delta', baseContextToken: token, sections: { shots: { items: [{ name: '只改镜头名' }] } },
  } });
  if (!delta.ok) throw new Error(delta.message);
  expect(delta.data.sections).not.toHaveProperty('assets');
  expect(read(token, { ...sections, shots: { limit: 2 } })).toMatchObject({ ok: true, data: { contextMode: 'snapshot' } });
  editorProjectStore.open(root, project);
  expect(read(token)).toMatchObject({ ok: true, data: { contextMode: 'snapshot', sections: { assets: { ok: true } } } });
});

it('unifies declared needs across shots while preserving project matches and external gaps', () => {
  editorProjectStore.open('C:/example/needs.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot();
  const result = query({ kind: 'production-needs', script: { version: 1, shots: [
    { name: '第一场', cast: [{ name: '熊猫' }], props: ['旧木箱'] },
    { name: '第二场', cast: [{ name: '熊猫' }], props: ['旧木箱'] },
    { name: '跳过', props: ['未选'] },
  ] }, scene: { 3: { included: false } } });
  expect(result).toMatchObject({ ok: true, data: { total: 2, items: [
    { kind: 'cast', name: '熊猫', status: 'matched', selected: { characterId: IDS.character },
      occurrences: [{ blockIndex: 1, index: 0 }, { blockIndex: 2, index: 0 }] },
    { kind: 'prop', name: '旧木箱', status: 'missing', selected: null, externalSearch: { search: '旧木箱' },
      occurrences: [{ blockIndex: 1, index: 0 }, { blockIndex: 2, index: 0 }] },
  ] } });
  if (!result.ok) throw Error(result.message);
  expect((result.data.items as unknown[])[0]).not.toHaveProperty('externalSearch');
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
});

it('orders deduplicated episode preparation by explicit shoot order without merging a distinct selected appearance', () => {
  const project = buildProject();
  editorProjectStore.open('C:/example/ordered-needs.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot();
  const request = { kind: 'production-needs', script: { version: 1, shots: [
    { name: '第一镜', cast: [{ name: '熊猫' }], props: ['旧木箱'] },
    { name: '第二镜', cast: [{ name: '熊猫' }], props: ['旧木箱'] },
    { name: '第三镜', cast: [{ name: '熊猫' }], props: ['缺失的杯'] },
    { name: '不拍', cast: [{ name: '熊猫' }] },
  ] }, scene: { 3: { cast: { 0: { characterId: IDS.character, expressionId: IDS.expressionAngry } } }, 4: { included: false } } };
  const result = query({ ...request, shootOrder: [3, 2, 1] });
  expect(result).toMatchObject({ ok: true, data: { shootOrder: [3, 2, 1], total: 4, items: [
    { kind: 'cast', selected: { characterId: IDS.character, expressionId: IDS.expressionAngry }, occurrences: [{ blockIndex: 3 }] },
    { kind: 'prop', name: '缺失的杯', status: 'missing', occurrences: [{ blockIndex: 3 }] },
    { kind: 'cast', selected: { characterId: IDS.character, expressionId: IDS.expressionNormal }, occurrences: [{ blockIndex: 2 }, { blockIndex: 1 }] },
    { kind: 'prop', name: '旧木箱', status: 'missing', occurrences: [{ blockIndex: 2 }, { blockIndex: 1 }] },
  ] } });
  expect(query({ ...request, script: { version: 1, shots: [
    { name: '第一镜', template: '尚无模板甲' }, { name: '第二镜', cast: [{ name: '熊猫' }] },
    { name: '第三镜', template: '尚无模板乙' }, { name: '不拍', cast: [{ name: '熊猫' }] },
  ] }, scene: { 4: { included: false } }, shootOrder: [3, 2, 1] })).toMatchObject({ ok: true, data: {
    unresolvedTemplates: [{ blockIndex: 3, templateName: '尚无模板乙' }, { blockIndex: 1, templateName: '尚无模板甲' }],
    items: [{ kind: 'cast', occurrences: [{ blockIndex: 2 }] }],
  } });
  expect(query({ ...request, shootOrder: [3, 2] })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(query({ ...request, shootOrder: [3, 2, 4] })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(() => parseQuery({ ...request, shootOrder: [3, 3, 1] })).toThrow();
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
});

it('separates authored production gaps from schema errors and never inspects frames or edits the project', () => {
  const shotId = fixtureId(27);
  const dialogueId = fixtureId(28);
  const base = new ShotService({ createId: () => shotId }).create(buildProject(), { name: 'Offstage', durationMs: 2500 });
  const project = new DialogueService({ createId: () => dialogueId }).create(base, {
    shotId, text: 'Deliberately quiet narration', pointTimeMs: 1000, speakerType: 'narrator',
  });
  editorProjectStore.open('C:/example/production-check.pandastage', project);
  const before = editorProjectStore.getSnapshot();
  const result = query({ kind: 'production-check', shotId, limit: 1 });
  expect(result).toMatchObject({ ok: true, data: { shotId, total: 1, counts: { error: 0, review: 0, pending: 1 },
    stateChecksCompleted: true, mediaFilesChecked: false, visualFramesChecked: false,
    items: [{ severity: 'pending', code: 'UNVOICED_DIALOGUE', targetId: dialogueId, timeMs: 1000 }] } });
  expect(query({ kind: 'production-check', shotId, severity: 'error' })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(query({ kind: 'production-check', shotId: IDS.shot })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(query({ kind: 'production-check', shotId: fixtureId(29) })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(editorProjectStore.getSnapshot()).toBe(before);

  // Corrupt an existing layer reference without using the schema-validating service.
  const badShot = project.shots.find(shot => shot.id === IDS.shot)!;
  const corrupt = { ...project, shots: project.shots.map(shot => shot === badShot
    ? { ...shot, backgroundLayerId: fixtureId(29) } : shot) };
  expect(inspectProductionCheck(corrupt, IDS.shot)).toMatchObject({
    stateChecksCompleted: false, findings: [{ severity: 'error', code: 'PROJECT_SCHEMA', shotId: IDS.shot }],
  });
  expect(inspectProductionCheck(corrupt, shotId)).toEqual({ stateChecksCompleted: false, findings: [] });
});

it('uses the formal dialogue matcher to separate available, silent, ambiguous and missing recordings', () => {
  const project = buildProject();
  const audio = (id: number, name: string) => ({ kind: 'audio' as const, id: fixtureId(id), name,
    relativePath: `assets/voice${id}.wav`, mimeType: 'audio/wav', durationMs: 1000 });
  editorProjectStore.open('C:/example/voice-needs.pandastage', { ...project,
    assets: [...project.assets, audio(35, '1_旁白'), audio(36, '2_旁白'), audio(37, '3_旁白'), audio(38, '3_旁白')] });
  const snapshot = editorProjectStore.getSnapshot();
  const script = '镜头：测试\n对白：\n旁白：找到。\n旁白：静音。\n旁白：两个候选。\n旁白：尚无。';
  const input = { kind: 'production-needs', script, audioByOrdinal: { 2: { audioAssetId: null } } };
  expect(query(input)).toMatchObject({ ok: true, data: { total: 4, items: [
    { kind: 'dialogue-audio', status: 'matched', selected: { assetId: fixtureId(35) }, sourceEndMs: 1000 },
    { kind: 'dialogue-audio', status: 'explicit-silent', selected: null },
    { kind: 'dialogue-audio', status: 'ambiguous', selected: null, candidateCount: 2 },
    { kind: 'dialogue-audio', status: 'missing', externalSearch: { search: '4_旁白' } },
  ] } });
  expect(query({ ...input, limit: 1, audioByOrdinal: { 1: { audioAssetId: fixtureId(35), sourceEndMs: 1200 } } }))
    .toMatchObject({ ok: true, data: { items: [{ status: 'unusable', issueCode: 'SOURCE_RANGE_INVALID' }] } });
  expect(query({ kind: 'production-needs', script })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
});

it('checks explicit authored visibility separately from export support and leaves deliberate hiding alone', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, visible: false } : layer),
  })) });
  editorProjectStore.open('C:/example/expected-visibility.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot();
  const check = { kind: 'production-check', shotId: IDS.shot };
  expect(query({ ...check, search: 'EXPECTED_LAYER_NOT_DRAWN' })).toMatchObject({ ok: true, data: { total: 0 } });
  expect(query({ ...check, search: 'EXPECTED_LAYER_NOT_DRAWN',
    expectedVisible: { timeMs: 100, layerIds: [IDS.layerAsset] }, exportSupport: { kind: 'video' } })).toMatchObject({
    ok: true, data: { visualFramesChecked: false, mediaFilesChecked: false, exportSupportChecked: true, total: 1,
      items: [{ severity: 'review', code: 'EXPECTED_LAYER_NOT_DRAWN', targetId: IDS.layerAsset, timeMs: 100 }] },
  });
  expect(query({ ...check, expectedVisible: { timeMs: project.shots[0]!.durationMs, layerIds: [IDS.layerAsset] } }))
    .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
});

it('previews truly affected shared-scene Shots and stays within the observation budget', () => {
  const extracted = extractSharedSceneFromShot(buildProject(), IDS.shot, {
    name: '街景', layerIds: [IDS.layerBg],
  });
  const linked = new ShotService().duplicate(extracted.project, IDS.shot, { preserveSharedSceneLink: true });
  const twice = new ShotService().duplicate(linked, IDS.shot, { preserveSharedSceneLink: true });
  const [first, follow, local] = twice.shots;
  const member = extracted.sharedScene.members[0]!;
  const project = ProjectSchema.parse({ ...twice, shots: [
    first, follow, { ...local, sharedSceneLink: { ...local!.sharedSceneLink!,
      memberOverrides: { [member.memberId]: ['transform'] },
    } },
  ] });
  editorProjectStore.open('C:/example/impact.pandastage', project);
  const before = editorProjectStore.getSnapshot()!;
  const op = { kind: 'update-member', sharedSceneId: extracted.sharedScene.id, memberId: member.memberId, patch: { x: 711 } };
  expect(query({ kind: 'production-impact', operation: op, frameBudget: 1 })).toMatchObject({ ok: true, data: {
    revision: before.revision, previewOnly: true, visualFramesChecked: false, total: 2, unplannedCount: 1,
    items: [{ shotId: first!.id, layerIds: [IDS.layerBg], cameraChanged: false, frameIndexes: [0] },
      { shotId: follow!.id, cameraChanged: false }],
  } });
  const later = query({ kind: 'production-impact', operation: op, frameBudget: 1, offset: 1, limit: 1 });
  if (!later.ok) throw Error(later.message);
  expect(later.data.items).toMatchObject([{ shotId: follow!.id }]);
  expect(later.data.items).not.toHaveProperty('0.frameIndexes');
  expect(query({ kind: 'production-impact', operation: { ...op, patch: { x: member.x } } })).toMatchObject({
    ok: true, data: { total: 0, unplannedCount: 0 },
  });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  const after = updateSharedSceneMember(project, extracted.sharedScene.id, member.memberId, op.patch).project;
  expect(after.shots.map(shot => shot.layers.find(layer => layer.id === shot.backgroundLayerId)?.x)).toEqual([711, 711, member.x]);
});

it('previews the exact bound-voice timing fit and returns a revision-guarded single Undo edit', () => {
  const shots = new ShotService({ createId: () => fixtureId(951) });
  const ids = [fixtureId(952), fixtureId(955)];
  const dialogue = new DialogueService({ createId: () => ids.shift()! });
  const empty = buildProject();
  const assetId = fixtureId(953);
  const staged = shots.create({ ...empty, assets: [...empty.assets, {
    id: assetId, name: '录音', relativePath: 'voice.wav', mimeType: 'audio/wav', kind: 'audio',
    durationMs: 700, sha256: '1'.repeat(64),
  }] }, { name: '对白对齐', durationMs: 2800 });
  const shotId = fixtureId(951), dialogueId = fixtureId(952);
  const pending = dialogue.create(staged, { shotId, speakerType: 'narrator', text: '保持文本', pointTimeMs: 500 });
  const timed = dialogue.setTiming(pending, { shotId, dialogueId, startMs: 500, endMs: 720 });
  const bound = dialogue.bindAudio(timed, { shotId, dialogueId, assetId, sourceStartMs: 0, sourceEndMs: 500,
    preserveRecordingLength: true });
  const anchorId = fixtureId(954);
  const project = ProjectSchema.parse({ ...bound, shots: bound.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, dialogues: shot.dialogues.map(line => ({ ...line, startMs: 550, endMs: 750, audioDurationMode: 'manual' })),
    dialogueAnchors: [{ id: anchorId, dialogueId, edge: 'end', offsetMs: 0, target: { kind: 'camera', keyCount: 1 } }],
    camera: { mode: 'manual', keys: [{ timeMs: 750, centerX: 960, centerY: 540, rotationDeg: 0, zoom: 1,
      interpolationToNext: 'linear', dialogueAnchorId: anchorId }] },
  }) });
  editorProjectStore.open('C:/example/fit-bound-voice.pandastage', project);
  const current = editorProjectStore.getSnapshot()!;
  const target = { kind: 'production-repair', repair: 'fit-dialogue-to-bound-voice', shotId, dialogueId };
  const planned = query(target);
  if (!planned.ok) throw Error(planned.message);
  expect(planned.data).toMatchObject({ previewOnly: true, changed: true, before: { startMs: 550, endMs: 750 },
    after: { startMs: 500, endMs: 1000, audioDurationMode: 'auto' },
    mediaFilesChecked: false, visualFramesChecked: false, frameIndexes: expect.arrayContaining([18, 24]),
    changedAnchorCount: 1, anchors: [{ id: anchorId, kind: 'camera', fromFirst: 750, toFirst: 1000 }],
  });
  expect(editorProjectStore.getSnapshot()).toBe(current);
  const execute = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: fixtureId(1), sessionId: fixtureId(2), appVersion: '0.1.0', deadlineMs: Date.now() + 5_000, command,
  }), () => false);
  expect(execute(planned.data.apply)).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const after = editorProjectStore.getSnapshot()!.project;
  expect(after.shots[0]).toEqual(project.shots[0]);
  expect(after.shots.at(-1)!.camera?.keys[0]?.timeMs).toBe(1000);
  expect(after.shots.at(-1)!.audioClips).toEqual(project.shots.at(-1)!.audioClips);
  expect(after.shots.at(-1)!.dialogues[0]).toMatchObject({ text: '保持文本', startMs: 500, endMs: 1000 });
  expect(query(target)).toMatchObject({ ok: true, data: { changed: false, apply: null, frameIndexes: [] } });
  expect(execute(planned.data.apply)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(project.shots);
});

it('ranks project casting references by explicit binding and authored evidence without changing production choices', () => {
  const project = buildProject();
  const base = project.characters[0]!;
  const card = { id: fixtureId(53), kind: 'image' as const, name: '道具001',
    relativePath: 'assets/prop.png', mimeType: 'image/png', width: 100, height: 100, keywords: [] };
  editorProjectStore.open('C:/example/casting.pandastage', ProjectSchema.parse({
    ...project,
    characters: [...project.characters, { ...base, id: fixtureId(51), name: '熊猫替角',
      defaultVoiceProfileId: fixtureId(56), defaultExpressionId: fixtureId(52), expressions: [{ id: fixtureId(52), assetId: IDS.assetChar, name: '受惊' }] }],
    voiceProfiles: [...project.voiceProfiles, { ...project.voiceProfiles[0], id: fixtureId(56), characterId: fixtureId(51) }],
    assets: [...project.assets,
      { ...card, usage: 'prop', keywords: ['旧木箱'] },
      { ...card, id: fixtureId(54), name: '道具002', relativePath: 'assets/prop2.png', usage: 'prop' },
      { ...card, id: fixtureId(55), name: '背景001', relativePath: 'assets/new-bg.png', usage: 'background' }],
  }));
  const before = editorProjectStore.getSnapshot();
  const input = { kind: 'production-needs', script: '镜头：测试\n出场：熊猫@受惊\n道具：旧木箱' };
  const plain = query(input);
  const result = query({ ...input, includeCastingCandidates: true });
  expect(result).toMatchObject({ ok: true, data: { items: [
    {
      kind: 'cast', selected: { characterId: IDS.character },
      casting: { scope: 'current-project', mode: 'read-only', mediaFilesChecked: false, candidateCount: 2, candidates: [
        { ref: { characterId: IDS.character }, evidence: ['existing-binding', 'exact-name'], compatibility: 'unverified',
          capabilities: { scenePlacement: 'supported', articulatedParts: { status: 'unsupported' },
            expressionFallback: expect.stringContaining('受惊') } },
        { ref: { characterId: fixtureId(51), expressionId: fixtureId(52) }, evidence: ['partial-name'], compatibility: 'supported' },
      ] },
    },
    {
      kind: 'prop', status: 'missing', selected: null, externalSearch: { search: '旧木箱' },
      casting: { candidateCount: 2, candidates: [
        { ref: { assetId: fixtureId(53) }, evidence: ['authored-usage', 'authored-keyword'] },
        { ref: { assetId: fixtureId(54) }, evidence: ['authored-usage'] },
      ] },
    },
  ] } });
  if (!plain.ok || !result.ok) throw new Error('Expected read-only casting results');
  const enriched = result.data.items as Array<Record<string, unknown>>;
  expect(enriched.map(({ casting, ...need }) => { expect(casting).toBeDefined(); return need; })).toEqual(plain.data.items);
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('keeps explicit per-shot effect, audio and actor-action needs alongside exact scene matches and shoot order without guessing readiness', () => {
  const base = buildProjectWithAnimation(), actionId = fixtureId(810), soundA = fixtureId(811), soundB = fixtureId(812),
    effect = fixtureId(813), bgm = fixtureId(814);
  const project = ProjectSchema.parse({ ...base, characters: base.characters.map(character => character.id === IDS.character ?
    { ...character, actions: [{ id: actionId, name: '倚靠', animationId: IDS.animation, placement: { offsetX: 0, offsetY: 0, scale: 1 } }] } : character),
    assets: [...base.assets,
      { id: soundA, name: '脚步', kind: 'audio', usage: 'sfx', relativePath: 'assets/step-a.wav', mimeType: 'audio/wav', durationMs: 1000 },
      { id: soundB, name: '脚步', kind: 'audio', usage: 'sfx', relativePath: 'assets/step-b.wav', mimeType: 'audio/wav', durationMs: 2000 },
      { id: effect, name: '冷光', kind: 'image', usage: 'effect', keywords: [], relativePath: 'assets/cold.png', mimeType: 'image/png', width: 100, height: 100 },
      { id: bgm, name: '破庙环境', kind: 'audio', usage: 'bgm', relativePath: 'assets/ambience.wav', mimeType: 'audio/wav' },
    ] });
  editorProjectStore.open('C:/example/declared-material-needs.pandastage', project);
  const before = editorProjectStore.getSnapshot();
  const input = { kind: 'production-needs', script: { version: 1, shots: [
    { name: '第一镜', cast: [{ name: '熊猫' }], props: ['缺碗'] },
    { name: '第二镜', cast: [{ name: '熊猫' }] },
  ] }, shootOrder: [2, 1], includeCastingCandidates: true, declaredMaterialNeeds: [
    { blockIndex: 1, kind: 'action', name: '倚靠', castIndex: 0, actionId },
    { blockIndex: 1, kind: 'effect', name: '冷光', assetId: effect },
    { blockIndex: 1, kind: 'sfx', name: '脚步' },
    { blockIndex: 2, kind: 'effect', name: '冷光', assetId: effect },
    { blockIndex: 2, kind: 'effect', name: '烛火' },
    { blockIndex: 2, kind: 'sfx', name: '风声' },
    { blockIndex: 2, kind: 'sfx', name: '脚步', assetId: fixtureId(999) },
    { blockIndex: 2, kind: 'bgm', name: '破庙环境', assetId: bgm },
  ] };
  const result = query(input);
  if (!result.ok) throw Error(result.message);
  expect(result.data).toMatchObject({ shootOrder: [2,1], items: expect.arrayContaining([
    expect.objectContaining({ kind: 'cast', selected: expect.objectContaining({ characterId: IDS.character }) }),
    expect.objectContaining({ kind: 'action', status: 'matched', selected: { characterId: IDS.character, actionId }, mediaFilesChecked: false, compatibility: 'unverified' }),
    expect.objectContaining({ kind: 'effect', name: '冷光', status: 'matched', selected: { assetId: effect },
      occurrences: [{ blockIndex: 2 }, { blockIndex: 1 }], mediaFilesChecked: false, compatibility: 'unverified' }),
    expect.objectContaining({ kind: 'effect', name: '烛火', status: 'missing', externalSearch: expect.objectContaining({ search: '烛火' }) }),
    expect.objectContaining({ kind: 'sfx', name: '风声', status: 'missing' }),
    expect.objectContaining({ kind: 'sfx', name: '脚步', status: 'ambiguous', candidateCount: 2, selected: null }),
    expect.objectContaining({ kind: 'sfx', name: '脚步', requestedId: fixtureId(999), status: 'missing', selected: null }),
    expect.objectContaining({ kind: 'bgm', name: '破庙环境', status: 'unverified', selected: { assetId: bgm } }),
  ]) });
  const items = result.data.items as Array<{ id: string; name: string; occurrences: { blockIndex: number }[] }>;
  expect(items.findIndex(row => row.name === '烛火')).toBeLessThan(items.findIndex(row => row.name === '倚靠'));
  const canonical = query({ ...input, shootOrder: [1,2] });
  if (!canonical.ok) throw Error(canonical.message);
  expect((canonical.data.items as typeof items).map(row => row.id).sort()).toEqual(items.map(row => row.id).sort());
  expect(editorProjectStore.getSnapshot()).toBe(before);
});
