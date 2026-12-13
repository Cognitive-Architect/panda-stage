import { afterEach, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';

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
