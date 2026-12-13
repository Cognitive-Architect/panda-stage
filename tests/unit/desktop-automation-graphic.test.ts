import { afterEach, expect, it } from 'vitest';
import { isNativeFlaGraphicDefinition, ShotService } from '../../src/domain';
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
