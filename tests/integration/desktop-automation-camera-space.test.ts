import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  evaluateShotAtTime, prepareShotCamera, resolveLayerCameraTransform, type Project,
} from '../../src/domain';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { buildProject, IDS } from '../unit/domain/testProject';

it('keeps the fixed badge complete above six moving camera-space figures through push, pull and reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-camera-space-'));
  const root = path.join(dir, '六人全景.pandastage');
  try {
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '六人全景' });
    const fixture = buildProject();
    const signAsset = randomUUID(), badgeAsset = randomUUID();
    const image = fixture.assets.find(asset => asset.id === IDS.assetChar)!;
    const base: Project = { ...fixture, id: created.id, assets: [...fixture.assets,
      { ...image, id: signAsset, name: '场内标记', relativePath: 'marker.png' },
      { ...image, id: badgeAsset, name: '直播角标', relativePath: 'badge.png' },
    ] };
    editor.open(root, base);
    shotStore.select(IDS.shot);
    const sessionId = randomUUID();
    const shot = (project: Project) => project.shots.find(item => item.id === IDS.shot)!;
    const current = () => editor.getSnapshot()!.project;
    const layer = (id: string) => shot(current()).layers.find(item => item.id === id)!;
    const run = (command: { name: string } & Record<string, unknown>, preview: (project: Project, shotId: string) => boolean = () => false) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: command.name === 'query' ? command : { ...command,
        session: { sessionId, projectId: base.id, instanceId: editor.getProjectInstanceId() } },
    }), preview);
    const edit = (command: { name: string } & Record<string, unknown>) => run({ shotId: IDS.shot, expectedRevision: editor.getSnapshot()!.revision, ...command });
    const place = (args: object) => edit({ name: 'layer.place', ...args });
    const placeId = (args: object) => {
      const placed = place(args);
      if (!placed.ok) throw new Error(placed.message);
      return String(placed.data.layerId);
    };
    for (let i = 0; i < 5; i++) {
      placeId({ source: { kind: 'character', characterId: IDS.character }, cameraSpace: 'world',
        position: { x: 530 + 170 * i, y: 580 + i * 10 }, initialScale: 0.17 });
    }
    const signId = placeId({ source: { kind: 'image', assetId: signAsset }, cameraSpace: 'world',
      position: { x: 1050, y: 600 }, initialScale: 0.2 });
    const beforeBadge = editor.getSnapshot()!;
    const placeBadge = { source: { kind: 'image', assetId: badgeAsset }, cameraSpace: 'screen',
      position: { x: 1810, y: 90 }, initialScale: 0.2, depth: { side: 'behind', layerId: signId } };
    expect(place({ ...placeBadge, source: { ...placeBadge.source, asBackground: true } }))
      .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editor.getSnapshot()).toBe(beforeBadge);
    const badgeId = placeId(placeBadge);
    expect(editor.history.getSnapshot().undoCount).toBe(7);
    expect(editor.undo()).toBe(true);
    expect(shot(current()).layers.some(item => item.id === badgeId)).toBe(false);
    expect(editor.redo()).toBe(true);
    expect(layer(badgeId).zIndex).toBeLessThan(layer(signId).zIndex);

    const cameraSpace = (layerId: string, space: 'world' | 'screen') =>
      edit({ name: 'layer.edit', layerId, edit: { kind: 'camera-space', scope: 'base', space } });
    const beforeSwitch = editor.getSnapshot()!;
    expect(cameraSpace(IDS.layerBg, 'screen')).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(cameraSpace(badgeId, 'screen')).toMatchObject({ ok: true, data: { changed: false, scope: 'base', baseCameraSpace: 'screen', preservedCameraSpaceKeyCount: 0 } });
    expect(editor.getSnapshot()).toBe(beforeSwitch);
    expect(cameraSpace(badgeId, 'world')).toMatchObject({ ok: true, data: { changed: true, scope: 'base', baseCameraSpace: 'world', preservedCameraSpaceKeyCount: 0 } });
    expect(layer(badgeId).cameraSpace).not.toBe('screen');
    layerStore.setCameraAttachment(badgeId, true); // same entry the Inspector invokes
    expect(layer(badgeId).cameraSpace).toBe('screen');
    expect(editor.undo()).toBe(true);
    expect(layer(badgeId).cameraSpace).not.toBe('screen');
    expect(editor.redo()).toBe(true);

    const beforeRehearsal = editor.getSnapshot()!;
    const started = run({ name: 'rehearsal', action: { kind: 'start', expectedRevision: beforeRehearsal.revision,
      goal: '试取消角标附着', shotIds: [IDS.shot], variants: [{ label: '场内角标', operations: [{
        name: 'layer.edit', shotId: IDS.shot, layerId: badgeId, edit: { kind: 'camera-space', scope: 'base', space: 'world' },
      }] }] } });
    if (!started.ok) throw new Error(started.message);
    const candidates: unknown = started.data.candidates;
    expect(candidates).toMatchObject([{ id: expect.any(String), changed: 1 }]);
    if (!Array.isArray(candidates)) throw new Error('missing camera-space rehearsal candidate');
    expect(run({ name: 'rehearsal', action: { kind: 'preview', setId: started.data.setId, candidateId: candidates[0].id,
      shotId: IDS.shot } }, (project, shotId) => {
      expect(shotId).toBe(IDS.shot);
      expect(shot(project).layers.find(item => item.id === badgeId)?.cameraSpace).not.toBe('screen');
      expect(shot(project).layers.filter(item => item.id !== badgeId))
        .toEqual(shot(beforeRehearsal.project).layers.filter(item => item.id !== badgeId));
      return true;
    })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(run({ name: 'rehearsal', action: { kind: 'release', setId: started.data.setId } })).toMatchObject({ ok: true });
    expect(editor.getSnapshot()).toBe(beforeRehearsal);
    expect(layer(badgeId).cameraSpace).toBe('screen');

    expect(edit({ name: 'camera.edit', edit: { kind: 'mode', mode: 'manual' } })).toMatchObject({ ok: true });
    const times = [0, 1000, 2000];
    for (const [index, timeMs] of times.entries()) {
      expect(edit({ name: 'camera.edit', edit: { kind: 'key.set', timeMs,
        changes: { centerX: index === 1 ? 1090 : 960, centerY: 540, zoom: index === 1 ? 1.5 : 1,
          rotationDeg: 0, interpolationToNext: 'linear' } } })).toMatchObject({ ok: true });
    }
    await projects.save(root, current());
    editor.clear();
    const saved = (await projects.openReadOnly(root)).project;
    const take = shot(saved);
    expect(take.layers.filter(item => item.source.kind === 'character')).toHaveLength(6);
    expect(take.layers.find(item => item.id === IDS.layerChar)?.cameraSpace).toBeUndefined();
    expect(take.layers.filter(item => item.cameraSpace === 'screen').map(item => item.id)).toEqual([badgeId]);
    const cameraAt = prepareShotCamera(saved, take, 'static');
    const urls = Object.fromEntries(saved.assets.map(asset => [asset.id, `test:${asset.id}`]));
    const samples = times.map(time => {
      const camera = cameraAt(time);
      const preview = buildStageRenderModel(saved, evaluateShotAtTime(take, time, saved), urls, undefined, { camera });
      const exportModel = buildStageRenderModel(saved, evaluateFormalExportFrame(saved, take, time, []).evaluatedShot,
        urls, undefined, { camera });
      const projection = (item: typeof preview.layers[number]) => resolveLayerCameraTransform(item, camera, saved.width, saved.height)!;
      const draw = (items: typeof preview.layers) => items.map(item => ({ id: item.id, render: item.render, camera: projection(item) }));
      expect(draw(exportModel.layers)).toEqual(draw(preview.layers));
      expect(preview.layers.at(-1)?.id).toBe(badgeId);
      const badge = preview.layers.at(-1)!;
      const r = badge.render;
      const left = r.x - r.offsetX * r.scaleX, top = r.y - r.offsetY * r.scaleY;
      const bounds = [left, top, left + r.width * r.scaleX, top + r.height * r.scaleY];
      expect(bounds[0]).toBeGreaterThan(0);
      expect(bounds[1]).toBeGreaterThan(0);
      expect(bounds[2]).toBeLessThan(saved.width);
      expect(bounds[3]).toBeLessThan(saved.height);
      const sign = preview.layers.find(item => item.id === signId)!;
      return { bounds, badgeProjection: projection(badge), signProjection: projection(sign),
        poses: preview.layers.filter(item => take.layers.some(authored => authored.id === item.id && authored.source.kind === 'character'))
          .map(item => ({ id: item.id, x: item.x, y: item.y, camera: projection(item) })) };
    });
    expect(samples.map(item => item.bounds)).toEqual([samples[0]!.bounds, samples[0]!.bounds, samples[0]!.bounds]);
    expect(samples.map(item => item.badgeProjection.scaleX)).toEqual([1, 1, 1]);
    expect(samples.map(item => item.signProjection.scaleX)).toEqual([1, 1.5, 1]);
    expect(samples[1]!.poses.map(({ id, x, y }) => ({ id, x, y }))).toEqual(
      samples[0]!.poses.map(({ id, x, y }) => ({ id, x, y })));
    expect(samples[1]!.poses.every(item => item.camera.scaleX === 1.5)).toBe(true);
    expect(samples[2]).toEqual(samples[0]);

    editor.open(root, saved);
    expect(edit({ name: 'layer.edit', layerId: badgeId, edit: { kind: 'parent-key.set', timeMs: 1000, parentLayerId: null } }))
      .toMatchObject({ ok: true, data: { parentKeys: [{ timeMs: 1000, parentLayerId: null, cameraSpace: 'screen' }] } });
    const storedKeys = layer(badgeId).parentKeys;
    const movedBase = cameraSpace(badgeId, 'world');
    if (!movedBase.ok) throw new Error(movedBase.message);
    expect(movedBase.data).toMatchObject({ changed: true, scope: 'base', baseCameraSpace: 'world', preservedCameraSpaceKeyCount: 1 });
    expect(movedBase.data).not.toHaveProperty('cameraSpace');
    expect(layer(badgeId).parentKeys).toEqual(storedKeys);
    for (const [timeMs, cameraSpace] of [[0, 'world'], [1000, 'screen']] as const) {
      const target = { shotId: IDS.shot, layerId: badgeId, timeMs };
      expect(run({ name: 'query', target: { ...target, kind: 'object' } }))
        .toMatchObject({ ok: true, data: { object: { evaluated: { cameraSpace } } } });
      expect(run({ name: 'query', target: { ...target, kind: 'layer-visual' } }))
        .toMatchObject({ ok: true, data: { evaluated: { cameraSpace } } });
    }
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
