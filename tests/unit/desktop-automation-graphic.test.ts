import { afterEach, expect, it } from 'vitest';
import { isFlaGraphicDefinition, isNativeFlaGraphicDefinition, ProjectSchema, ShotService } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import {
  buildNativeBitmapOnlyProject,
  buildSourceGraphicFixture,
  placeGraphicLayer,
  SOURCE_CIRCLE_PATH,
  SOURCE_GRAPHIC_ID,
  SOURCE_RECT_PATH,
  UNUSED_MEDIA_ASSET_ID,
} from '../helpers/nativeGraphicProject';
import { IDS } from './domain/testProject';

const sessionId = 'ca010000-0000-4000-8000-000000000001';
const requestId = 'ca010000-0000-4000-8000-000000000002';
const secondShotId = 'ca010000-0000-4000-8000-000000000003';

function command(raw: Record<string, unknown>) {
  return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, deadlineMs: Date.now() + 5_000, appVersion: '0.1.0', command: raw,
  }), () => false);
}

function edit(raw: Record<string, unknown>) {
  const snapshot = editorProjectStore.getSnapshot()!;
  return command({
    session: { sessionId, projectId: snapshot.project.id, instanceId: editorProjectStore.getProjectInstanceId() },
    expectedRevision: snapshot.revision, ...raw,
  });
}

function write(raw: Record<string, unknown>) {
  const result = edit(raw);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

function nodes(animationId: string, frameOrdinal: number, extra: Record<string, unknown> = {}) {
  return command({ name: 'query', target: { kind: 'graphic-nodes', animationId, frameOrdinal, ...extra } });
}

afterEach(() => editorProjectStore.clear());

it('takes a private editable copy of a structured imported walk and holds one step without touching the original', () => {
  const { project, shotId, definitionId } = buildSourceGraphicFixture();
  const first = placeGraphicLayer(project, shotId, definitionId);
  const second = placeGraphicLayer(first.project, shotId, definitionId);
  const base = ProjectSchema.parse({ ...second.project, shots: second.project.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, timelineEvents: [...shot.timelineEvents, {
      id: crypto.randomUUID(), type: 'graphic-frame', layerId: first.layerId, animationId: definitionId,
      startMs: 0, endMs: 0, sourceFrameIndex: 0,
    }],
  }) });
  editorProjectStore.open('C:/tmp/private-walk.pandastage', base);
  const detached = write({ name: 'graphic.instance.detach', shotId, layerId: first.layerId, animationId: definitionId, title: '走路停顿' });
  const animationId = detached.animationId;
  expect(animationId).not.toBe(definitionId);
  const once = editorProjectStore.getSnapshot()!.project;
  const current = once.animations.find(a => a.id === animationId)!;
  const source = base.animations.find(a => a.id === definitionId)!;
  expect(isNativeFlaGraphicDefinition(current)).toBe(true);
  expect(current.source).not.toHaveProperty('basename');
  expect(current.frames[0]).not.toHaveProperty('assetId');
  expect(current.source.anchor).toEqual(source.source.anchor);
  expect(current).toMatchObject({ structure: isFlaGraphicDefinition(source) && source.structure });
  expect(once.assets).toEqual(base.assets);
  expect(once.shots[0]!.timelineEvents.at(-1)).toMatchObject({ animationId });
  expect(once.shots[0]!.layers.find(l => l.id === second.layerId)?.source).toMatchObject({ animationId: definitionId });
  expect(edit({ name: 'graphic.edit', scope: 'definition', animationId: definitionId, edit: { kind: 'frame.insert-hold', frameOrdinal: 0, count: 2 } })).toMatchObject({ ok: false });
  expect(write({ name: 'graphic.edit', scope: 'definition', animationId, edit: { kind: 'frame.insert-hold', frameOrdinal: 0, count: 2 } }))
    .toMatchObject({ addedFrames: 2, insertedAtOrdinal: 1, authoredFrameOrdinal: 0 });
  const after = editorProjectStore.getSnapshot()!.project;
  expect(after.animations.find(a => a.id === definitionId)).toEqual(source);
  expect(after.animations.find(a => a.id === animationId)).toMatchObject({ structure: {
    frames: [{ ordinal: 0 }, { ordinal: 1, holdFromOrdinal: 0 }, { ordinal: 2, holdFromOrdinal: 0 }],
  } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(once);
});

it('discovers Graphic nodes, creates a formal definition, places it, and detaches only the requested instance', () => {
  const fixture = buildSourceGraphicFixture();
  const withSecond = new ShotService({ createId: () => secondShotId }).create(fixture.project, { name: 'Other', durationMs: 2400 });
  const placed = placeGraphicLayer(withSecond, secondShotId, SOURCE_GRAPHIC_ID);
  editorProjectStore.open('C:/tmp/graphic-cli.pandastage', placed.project);
  shotStore.select(fixture.shotId);
  selectionStore.select(IDS.layerAsset);
  const before = editorProjectStore.getSnapshot();
  expect(command({ name: 'query', target: { kind: 'graphics' } })).toMatchObject({ ok: true,
    data: { total: 1, items: [{ animationId: SOURCE_GRAPHIC_ID, origin: 'source-backed', structured: true }] } });
  const listed = nodes(SOURCE_GRAPHIC_ID, 0, { limit: 2 });
  expect(listed).toMatchObject({ ok: true, data: { graphic: { origin: 'source-backed', structured: true }, total: 4,
    nextOffset: 2, items: [{ nodePath: SOURCE_CIRCLE_PATH }, { nodePath: SOURCE_RECT_PATH }] } });
  expect(JSON.stringify(listed)).not.toMatch(/\.fla|sourceAddress|fallbackViewBox/u);
  expect(nodes(SOURCE_GRAPHIC_ID, 0, { parentPath: ['missing'] })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

  const raw = { name: 'graphic.create', shotId: secondShotId, layerId: placed.layerId, frameOrdinal: 0,
    nodePaths: [SOURCE_CIRCLE_PATH, SOURCE_RECT_PATH], title: 'From source without navigation' };
  const created = write(raw);
  const animationId = String(created.animationId);
  expect(created).toMatchObject({ animationId: expect.any(String), changed: true, name: raw.title });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const current = editorProjectStore.getSnapshot()!;
  expect(isNativeFlaGraphicDefinition(current.project.animations.find(entry => entry.id === animationId)!)).toBe(true);
  expect(edit({ ...raw, expectedRevision: current.revision - 1 })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(current);

  const place = () => write({ name: 'layer.place', shotId: secondShotId,
    source: { kind: 'animation', animationId, startTimeMs: 0 }, position: { x: 230, y: 340 } });
  const first = place();
  const second = place();
  const detached = write({ name: 'graphic.instance.detach', shotId: secondShotId, layerId: second.layerId, animationId, title: 'Independent' });
  expect(detached).toMatchObject({ layerId: second.layerId, name: 'Independent', changed: true });
  expect(detached.animationId).not.toBe(animationId);
  const other = editorProjectStore.getSnapshot()!.project.shots.find(shot => shot.id === secondShotId)!;
  expect(other.layers.find(layer => layer.id === first.layerId)?.source).toMatchObject({ animationId });
  expect(other.layers.find(layer => layer.id === second.layerId)?.source).toMatchObject({ animationId: detached.animationId });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots.find(shot => shot.id === secondShotId)!
    .layers.find(layer => layer.id === second.layerId)?.source).toMatchObject({ animationId });
  expect(shotStore.getCurrentShotId()).toBe(fixture.shotId);
  expect(selectionStore.getSelectedLayerId()).toBe(IDS.layerAsset);
});

it('reads held frames and edits their authored native content using formal node and exposure operations', () => {
  const { project, animationId } = buildNativeBitmapOnlyProject();
  editorProjectStore.open('C:/tmp/native-graphic-cli.pandastage', project);
  const definitionEdit = (edit: Record<string, unknown>) => write({ name: 'graphic.edit', scope: 'definition', animationId, edit });
  const duplicate = definitionEdit({ kind: 'duplicate', title: 'Copy' });
  expect(duplicate).toMatchObject({ name: 'Copy', changed: true });
  expect(duplicate.animationId).not.toBe(animationId);
  expect(definitionEdit({ kind: 'frame.extend', count: 2 })).toMatchObject({ addedFrames: 2, authoredFrameOrdinal: 0 });
  expect(nodes(animationId, 2)).toMatchObject({ ok: true, data: { frameOrdinal: 2, authoredFrameOrdinal: 0, total: 1 } });
  const added = definitionEdit({ kind: 'node.add', frameOrdinal: 2,
    source: { kind: 'media-asset', assetId: UNUSED_MEDIA_ASSET_ID } });
  expect(added).toMatchObject({ changed: true, nodePath: [expect.any(String)], authoredFrameOrdinal: 0, layerIndex: 0 });
  expect(nodes(animationId, 0)).toMatchObject({ ok: true, data: { total: 2 } });
  expect(definitionEdit({ kind: 'node.move', frameOrdinal: 2, nodePath: added.nodePath, direction: -1 }))
    .toMatchObject({ changed: true, authoredFrameOrdinal: 0 });
  expect(nodes(animationId, 2, { limit: 1 })).toMatchObject({
    ok: true, data: { items: [{ nodePath: added.nodePath, assetId: UNUSED_MEDIA_ASSET_ID }], nextOffset: 1 },
  });
  expect(definitionEdit({ kind: 'node.replace', frameOrdinal: 2, nodePath: added.nodePath,
    source: { kind: 'media-asset', assetId: IDS.assetChar } })).toMatchObject({ changed: true, authoredFrameOrdinal: 0 });
  expect(nodes(animationId, 2, { limit: 1 })).toMatchObject({ ok: true, data: { items: [{ nodePath: added.nodePath, assetId: IDS.assetChar }] } });
  expect(definitionEdit({ kind: 'node.remove', frameOrdinal: 2, nodePath: added.nodePath }))
    .toMatchObject({ changed: true, authoredFrameOrdinal: 0 });
  expect(nodes(animationId, 2)).toMatchObject({ ok: true, data: { total: 1 } });

  expect(definitionEdit({ kind: 'frame.copy', frameOrdinal: 2 })).toMatchObject({ frameOrdinal: 3 });
  expect(nodes(animationId, 3)).toMatchObject({ ok: true, data: { authoredFrameOrdinal: 3, total: 1 } });
  expect(definitionEdit({ kind: 'frame.blank', frameOrdinal: 4 })).toMatchObject({ frameOrdinal: 4 });
  expect(nodes(animationId, 4)).toMatchObject({ ok: true, data: { authoredFrameOrdinal: 4, total: 0 } });

  const before = editorProjectStore.getSnapshot();
  expect(edit({ name: 'graphic.edit', scope: 'definition', animationId: SOURCE_GRAPHIC_ID,
    edit: { kind: 'frame.extend', count: 1 } })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('separates instance transform/text from shared internal transform keys', () => {
  const base = buildNativeBitmapOnlyProject();
  const definition = base.project.animations.find(item => item.id === base.animationId)!;
  if (!isFlaGraphicDefinition(definition) || !definition.structure) throw new Error('Expected native Graphics.');
  const sourceFrame = definition.structure.frames[0]!;
  if (!('layers' in sourceFrame)) throw new Error('Expected a full frame.');
  const local = { a: 1, b: 0, c: 0, d: 1, tx: 2, ty: 3 };
  const headline = {
    type: 'opaque', id: 'headline', opaqueKind: 'text', drawOrder: 1, localTransform: local,
    fallbackAssetId: UNUSED_MEDIA_ASSET_ID, fallbackScope: 'subtree',
    fallbackViewBox: { x: 0, y: 0, width: 40, height: 24 },
    editableText: { left: 0, width: 40, height: 24, runs: [{ characters: '原文', alignment: 'left',
      size: 14, lineHeight: 16, lineSpacing: 0, letterSpacing: 0, fillColor: '#112233', alpha: 1, bold: false, italic: false }] },
  };
  const withText = ProjectSchema.parse({ ...base.project,
    animations: base.project.animations.map(item => item.id !== definition.id ? item : { ...definition,
      structure: { ...definition.structure, frames: [{ ...sourceFrame, layers: [{
        ...sourceFrame.layers[0], nodes: [...sourceFrame.layers[0]!.nodes, headline],
      }] }] } }),
  });
  const first = placeGraphicLayer(withText, IDS.shot, base.animationId);
  const second = placeGraphicLayer(first.project, IDS.shot, base.animationId);
  editorProjectStore.open('C:/tmp/graphic-native-authoring', second.project);
  const nodePath = [sourceFrame.layers[0]!.nodes[0]!.id];
  const address = { shotId: IDS.shot, layerId: first.layerId, animationId: base.animationId, frameOrdinal: 0, nodePath };
  const author = (patch: unknown, target = address) => edit({ name: 'graphic.node.author', ...target, edit: patch });
  const read = (target = address, extra: Record<string, unknown> = {}) =>
    command({ name: 'query', target: { kind: 'graphic-node-state', ...target, ...extra } });
  const another = { ...address, layerId: second.layerId };
  const initial = editorProjectStore.getSnapshot()!;
  const matrix = { ...local, tx: 33 };
  expect(author({ kind: 'transform', scope: 'instance', matrix }, { ...address, animationId: SOURCE_GRAPHIC_ID }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(author({ kind: 'transform', scope: 'instance', matrix })).toMatchObject({ ok: true, data: { instanceMatrix: matrix } });
  const textTarget = { ...address, nodePath: ['headline'] };
  expect(author({ kind: 'text', scope: 'instance', characters: '第一镜的字幕' }, textTarget))
    .toMatchObject({ ok: true, data: { definitionText: '原文', instanceText: '第一镜的字幕' } });
  expect(read({ ...textTarget, layerId: second.layerId })).toMatchObject({ ok: true, data: { definitionText: '原文', instanceText: null } });
  expect(read(another)).toMatchObject({ ok: true, data: { instanceMatrix: null } });
  expect(author({ kind: 'key.add', scope: 'definition', internalTimeMs: 0, easing: 'hold' }))
    .toMatchObject({ ok: true, data: { timeline: { totalKeys: 1, keyframes: [{ timeMs: 0, easing: 'hold' }] } } });
  expect(author({ kind: 'key.add', scope: 'definition', internalTimeMs: 42 })).toMatchObject({ ok: true });
  expect(author({ kind: 'key.transform', scope: 'definition', internalTimeMs: 42, matrix: { ...matrix, tx: 49 } }))
    .toMatchObject({ ok: true, data: { changed: true } });
  expect(read(another, { keyOffset: 1, keyLimit: 1 })).toMatchObject({
    ok: true, data: { timeDomain: 'graphic-internal', timeline: { totalKeys: 2, keyframes: [{ timeMs: 42 }], nextKeyOffset: null } },
  });
  expect(author({ kind: 'key.remove', scope: 'definition', internalTimeMs: 42 }))
    .toMatchObject({ ok: true, data: { timeline: { totalKeys: 1 } } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(read(another)).toMatchObject({ ok: true, data: { instanceMatrix: null, timeline: { totalKeys: 2 } } });
});
