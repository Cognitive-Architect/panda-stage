import { afterEach, expect, it } from 'vitest';
import { frameTimeMs, exportFrameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { evaluateShotAtTime, LayerService, ProjectSchema, setGraphicFrameAtTime, ShotService } from '../../../src/domain';
import { evaluateExportShotAtTime } from '../../../src/export-renderer/evaluateExportShotAtTime';
import { evaluatedLayerWorldMatrix } from '../../../src/domain/layer-parent-space';
import { resolveLayerContactMarkStagePoint, editLayerContactMark } from '../../../src/domain/services/LayerContactMarkService';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';

afterEach(() => editorProjectStore.clear());
import { handoffFixture } from '../../helpers/propHandoffFixture';

it('holds independently authored prop artwork states on one attached animation layer and undoes the final repair', () => {
  const fixture = handoffFixture(), layers = new LayerService();
  const names = ['收起.png', '展开.png', '破损.png', '修复.png'];
  const assets = names.map((name, i) => ({
    id: crypto.randomUUID(), kind: 'image' as const, name, relativePath: 'assets/' + name,
    width: 80, height: 64, mimeType: 'image/png' as const, sha256: String(i+1).repeat(64), usage: 'uncategorized' as const, keywords: [],
  }));
  const animationId = crypto.randomUUID(), sha256 = 'a'.repeat(64);
  const canvas = { width: 80, height: 64 };
  const animation = {
    id: animationId, name: '演出道具四态', source: { basename: names[0], frameNames: names, sha256,
      renderTargetId: 'image-sequence:' + sha256, targetKind: 'image-sequence', targetName: '演出道具四态',
      startFrameIndex: 0, endFrameIndex: 3, sourceFps: 24, canvas, documentCanvas: canvas, anchor: { x: 0, y: 0 } },
    durationMs: 4000 / 24, frames: assets.map((asset, ordinal) => ({
      ordinal, sourceFrameIndex: ordinal, assetId: asset.id, sha256: asset.sha256,
      sourceViewport: { x: 0, y: 0, ...canvas }, offset: { x: 0, y: 0 },
      startMs: ordinal * 1000 / 24, durationMs: 1000 / 24, createdBySequenceImport: true,
    })),
  };
  const prepared = ProjectSchema.parse({ ...fixture.project, assets: [...fixture.project.assets, ...assets],
    animations: [...fixture.project.animations, animation] });
  const created = layers.createFromAnimation(prepared, fixture.shotId, { animationId, startTimeMs: 0,
    position: { x: 540, y: 420 }, playback: { mode: 'single-frame', endBehavior: 'hold' } });
  const propId = created.layer.id, shotId = fixture.shotId;
  const attached = layers.setParent(created.project, shotId, propId, fixture.input.first.actorId, 0,
    { kind: 'character-part', partId: fixture.handPart });
  const withContact = editLayerContactMark(attached, shotId, propId,
    { kind: 'contact.mark', timeMs: 0, mark: { kind: 'grip', name: '作者登记的共同握点', start: { x: 540, y: 420 } } });
  const copy = ProjectSchema.parse(JSON.parse(JSON.stringify(new ShotService().duplicate(withContact, shotId))));
  const untouched = copy.shots.find(row => row.id !== shotId)!;
  const editor = editorProjectStore;
  editor.open('D:/prop-state-test', copy);
  const choose = (sourceFrameIndex: number, frame: number) => {
    const current = editor.getSnapshot()!.project;
    editor.updateProject(setGraphicFrameAtTime(current, shotId, propId, animationId, sourceFrameIndex, frameTimeMs(frame)), '切换道具画稿');
  };
  const sample = (project: typeof copy, frame: number, exporting = false) => {
    const shot = project.shots.find(row => row.id === shotId)!;
    return (exporting ? evaluateExportShotAtTime(project, shot, exportFrameTimeMs(frame))
      : evaluateShotAtTime(shot, frameTimeMs(frame), project)).layers.find(row => row.id === propId)!;
  };
  const grip = (project: typeof copy, frame: number) => {
    const layer = project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === propId)!;
    return resolveLayerContactMarkStagePoint(layer, sample(project, frame), layer.contactMarks![0]!);
  };
  const sessionId = crypto.randomUUID();
  const session = { sessionId, projectId: copy.id, instanceId: editor.getProjectInstanceId()! };
  const command = { name: 'layer.temporal.edit', session, shotId, layerId: propId,
    expectedRevision: editor.getSnapshot()!.revision,
    edit: { kind: 'graphic-frame.set', animationId, sourceFrameIndex: 1, timeMs: frameTimeMs(1) } };
  const execute = () => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: '0.1.0', command,
  }), () => false);
  expect(execute()).toMatchObject({ ok: true, data: { changed: true, event: { sourceFrameIndex: 1 } } });
  expect(execute()).toMatchObject({ ok: false });
  choose(2, 4);
  const broken = editor.getSnapshot()!.project;
  choose(3, 7);
  const current = editor.getSnapshot()!.project;
  const repaired = ProjectSchema.parse(JSON.parse(JSON.stringify(current)));
  expect(current.shots.find(row => row.id === untouched.id)).toEqual(untouched);
  expect(repaired.shots.find(row => row.id === untouched.id)).toEqual(untouched);
  expect(repaired.animations).toEqual(copy.animations);
  expect(repaired.assets).toEqual(copy.assets);
  expect(repaired.shots.find(row => row.id === shotId)!.layers).toEqual(copy.shots.find(row => row.id === shotId)!.layers);
  for (const [frame, state] of [[0,0],[1,1],[2,1],[3,1],[4,2],[5,2],[6,2],[7,3],[8,3]]) {
    for (const exporting of [false, true]) {
      const actual = sample(repaired, frame!, exporting), before = sample(copy, frame!, exporting);
      expect(actual.id).toBe(propId);
      expect(actual.assetId).toBe(assets[state!]!.id);
      expect(actual.visible).toBe(true);
      expect(actual.parentAttachmentFallback).toBeUndefined();
      expect(evaluatedLayerWorldMatrix(actual)).toEqual(evaluatedLayerWorldMatrix(before));
      expect(actual.effectiveDepth).toBe(before.effectiveDepth);
      expect(actual.zIndex).toBe(before.zIndex);
    }
    expect(grip(repaired, frame!)).toEqual(grip(copy, frame!));
  }
  expect(editor.history.getSnapshot().undoCount).toBe(3);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(broken);
  expect(sample(editor.getSnapshot()!.project, 7).assetId).toBe(assets[2]!.id);
  expect(editor.redo()).toBe(true);
  expect(sample(editor.getSnapshot()!.project, 7).assetId).toBe(assets[3]!.id);
});
