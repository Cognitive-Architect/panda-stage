import { afterEach, expect, it } from 'vitest';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { defaultLayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

const sessionId = '72300000-0000-4000-8000-000000000001';
afterEach(() => editorProjectStore.clear());
function setup(project = buildProject()) {
  editorProjectStore.open('C:/temp/visual-contract.pandastage', project);
  const session = { sessionId, instanceId: editorProjectStore.getProjectInstanceId()!, projectId: project.id };
  const execute = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: sessionId, appVersion: '0.1.0', sessionId, deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const run = (layerId: string, edit: unknown, expectedRevision = editorProjectStore.getSnapshot()!.revision) =>
    execute({ name: 'layer.visual.edit', session, expectedRevision, shotId: IDS.shot, layerId, edit });
  const query = (layerId: string, timeMs?: number) =>
    execute({ name: 'query', target: { kind: 'layer-visual', shotId: IDS.shot, layerId, timeMs } });
  return { run, query, execute, session };
}

it('uses the real coverage graph and formal effect/depth projection for an explicit layer', () => {
  const { run, query } = setup();
  const start = editorProjectStore.getSnapshot()!;
  expect(run(IDS.layerAsset, { kind: 'coverage-mask', targetLayerIds: [IDS.layerAsset] })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(start);
  expect(run(IDS.layerAsset, { kind: 'coverage-mask', targetLayerIds: [IDS.layerChar] }))
    .toMatchObject({ ok: true, data: { changed: true, authored: { maskTargets: [IDS.layerChar] } } });
  expect(query(IDS.layerChar, 0)).toMatchObject({ ok: true, data: { evaluated: {
    coverageMask: { role: 'masked-target', maskLayerId: IDS.layerAsset },
  } } });
  expect(run(IDS.layerAsset, { kind: 'coverage-mask', targetLayerIds: [IDS.layerChar] }))
    .toMatchObject({ ok: true, data: { changed: false } });
  const effects = { ...defaultLayerVisualEffects, blend: 'screen', glow: { radius: 9, color: '#aa7733' } };
  expect(run(IDS.layerChar, { kind: 'effects', effects })).toMatchObject({ ok: true, data: { changed: true } });
  expect(run(IDS.layerChar, { kind: 'depth.base', depth: 40 })).toMatchObject({ ok: true, data: { changed: true } });
  expect(run(IDS.layerChar, { kind: 'depth.key', timeMs: 500, depth: 100 }))
    .toMatchObject({ ok: true, data: { evaluated: { depth: 100, effects }, authored: { depth: 40 } } });
  expect(query(IDS.layerChar, 250)).toMatchObject({ ok: true, data: { evaluated: { depth: 70, effects } } });
  expect(run(IDS.layerChar, { kind: 'camera-attachment', attached: true })).toMatchObject({ ok: true, data: { changed: true } });
  expect(query(IDS.layerChar, 500)).toMatchObject({ ok: true, data: { evaluated: { cameraSpace: 'screen' } } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(5);
  expect(editorProjectStore.undo()).toBe(true);
  expect(query(IDS.layerChar, 500)).toMatchObject({ ok: true, data: { evaluated: { cameraSpace: 'world', depth: 100 } } });
});

it('keys source-pixel pins on the native mesh and leaves a neighbouring layer unchanged', () => {
  const { run, query } = setup();
  const start = editorProjectStore.getSnapshot()!;
  expect(run(IDS.layerBg, { kind: 'warp.bind', timeMs: 0 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(start);
  const bound = run(IDS.layerAsset, { kind: 'warp.bind', timeMs: 0 });
  if (!bound.ok) throw new Error(bound.message);
  expect(bound.data).toMatchObject({ evaluated: { warp: { status: 'valid' } } });
  const pin = (bound.data.authored as { warp: { restPins: { x: number; y: number }[] } }).warp.restPins[0]!;
  const point = { x: pin.x + 16, y: pin.y + 12 };
  expect(run(IDS.layerAsset, { kind: 'warp.pin', timeMs: 500, pinIndex: 0, point }))
    .toMatchObject({ ok: true, data: { timeMs: 500, authored: { warp: { poseTimesMs: [0, 500] } },
      evaluated: { warp: { status: 'valid', pins: expect.arrayContaining([point]) } } } });
  expect(query(IDS.layerAsset, 0)).toMatchObject({ ok: true, data: { evaluated: { warp: { pins: expect.arrayContaining([pin]) } } } });
  expect(query(IDS.layerChar, 500)).toMatchObject({ ok: true, data: { authored: { warp: null }, evaluated: { warp: null } } });
  expect(run(IDS.layerAsset, { kind: 'warp.density', density: { columns: 12, rows: 9 } })).toMatchObject({
    ok: true, data: { changed: true, authored: { warp: { density: { columns: 12, rows: 9 }, poseTimesMs: [0, 500] } } },
  });
  expect(run(IDS.layerAsset, { kind: 'warp.clear' })).toMatchObject({ ok: true, data: { authored: { warp: null } } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(query(IDS.layerAsset, 500)).toMatchObject({ ok: true, data: { evaluated: { warp: { status: 'valid', pins: expect.arrayContaining([point]) } } } });
});

it('rejects stale point ordinals after a topology edit and accepts the surviving stable identity', () => {
  const { run, query } = setup();
  expect(run(IDS.layerAsset, { kind: 'warp.bind', timeMs: 0 })).toMatchObject({ ok: true });
  const before = editorProjectStore.getSnapshot()!.revision;
  expect(run(IDS.layerAsset, { kind: 'warp.pin.remove', pinId: 'legacy-pin-2' })).toMatchObject({
    ok: true, data: { authored: { warp: { topologyVersion: 1, handles: expect.arrayContaining([{ id: 'legacy-pin-3', index: 1, rest: expect.any(Object) }]) } } },
  });
  const changed = editorProjectStore.getSnapshot();
  const point = { x: 6, y: 12 };
  expect(run(IDS.layerAsset, { kind: 'warp.pin', timeMs: 500, pinIndex: 1, topologyVersion: 0, point }, before))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run(IDS.layerAsset, { kind: 'warp.pin', timeMs: 500, pinIndex: 1, topologyVersion: 0, point }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(changed);
  expect(run(IDS.layerAsset, { kind: 'warp.pin', timeMs: 500, pinId: 'legacy-pin-3', point })).toMatchObject({ ok: true });
  expect(query(IDS.layerAsset, 500)).toMatchObject({ ok: true, data: { evaluated: { warp: { pins: expect.arrayContaining([point]) } } } });
});

it('configures or disables one live contact controller without baking the layer tracks', () => {
  const { run, query } = setup();
  const id = '72300000-0000-4000-8000-000000000005';
  const controller = { kind: 'contact', id, enabled: true, startMs: 250, endMs: 750, anchor: { x: 410, y: 360 } };
  expect(run(IDS.layerChar, { kind: 'motion.controllers', controllers: [controller] })).toMatchObject({
    ok: true, data: { changed: true, authored: { proceduralMotion: [{ id }] } },
  });
  expect(query(IDS.layerChar, 500)).toMatchObject({ ok: true, data: { evaluated: { proceduralMotion: { activeIds: [id], contactId: id } } } });
  expect(run(IDS.layerChar, { kind: 'motion.controllers', controllers: [{ ...controller, enabled: false }] })).toMatchObject({ ok: true });
  expect(query(IDS.layerChar, 500)).toMatchObject({ ok: true, data: { evaluated: { proceduralMotion: null } } });
});

it('reports actual object restrictions separately without blocking other legal appearance operations', () => {
  const { run, query } = setup();
  const before = editorProjectStore.getSnapshot()!;
  expect(query(IDS.layerBg, 0)).toMatchObject({ ok: true, data: { capabilities: {
    warp: { available: false, reason: expect.stringContaining('背景') },
    coverageMask: { create: { available: false }, clear: { available: false } },
  } } });
  expect(query(IDS.layerChar, 0)).toMatchObject({ ok: true, data: { capabilities: {
    warp: { available: false, reason: expect.stringContaining('仅普通位图') },
    coverageMask: { create: { available: true }, clear: { available: true } },
  } } });
  expect(query(IDS.layerAsset, 0)).toMatchObject({ ok: true, data: { capabilities: {
    warp: { available: true }, coverageMask: { create: { available: true }, clear: { available: true } },
  } } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(run(IDS.layerAsset, { kind: 'coverage-mask', targetLayerIds: [IDS.layerChar] })).toMatchObject({ ok: true });
  expect(query(IDS.layerChar, 0)).toMatchObject({ ok: true, data: { capabilities: {
    coverageMask: { create: { available: false, reason: expect.stringContaining('其他遮罩覆盖') }, clear: { available: true } },
  } } });
});

it('reports final-shot authoring restrictions without suggesting a preview is a writable edit', () => {
  const { run, query } = setup(editShotApproval(buildProject(), IDS.shot, 'finalize'));
  const before = editorProjectStore.getSnapshot()!;
  expect(query(IDS.layerAsset, 0)).toMatchObject({ ok: true, data: { capabilities: {
    warp: { available: false, reason: expect.stringContaining('定稿') },
    coverageMask: { create: { available: false, reason: expect.stringContaining('定稿') }, clear: { available: false } },
  } } });
  expect(run(IDS.layerAsset, { kind: 'warp.bind', timeMs: 0 })).toMatchObject({ ok: false });
  expect(run(IDS.layerAsset, { kind: 'coverage-mask', targetLayerIds: [IDS.layerChar] })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('reads the native ordered adjustment values immediately after keyed edit, undo and reopened project', () => {
  const { execute, query, session } = setup();
  const effectId = '72300000-0000-4000-8000-000000000006';
  const create = execute({ name: 'effects.adjustment.set', session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    shotId: IDS.shot, title: 'Prop grade', adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [IDS.layerAsset] } },
    effectStack: [{ id: effectId, enabled: true, settings: { kind: 'grade', hue: 0, brightness: 1, saturation: 1, contrast: 1 },
      keys: [{ property: 'brightness', timeMs: 0, value: 1, interpolation: 'linear' },
        { property: 'brightness', timeMs: 1000, value: 2, interpolation: 'linear' }] }],
  });
  if (!create.ok) throw Error(create.message);
  const sourceLayerId = create.data.layerId;
  const read = (timeMs: number, brightness: number) => expect(query(IDS.layerAsset, timeMs)).toMatchObject({
    ok: true, data: { timeMs, evaluated: { adjustmentCount: 1, adjustmentsTruncated: false,
      adjustments: [{ sourceLayerId, effectCount: 1, effects: [{ id: effectId, settings: { kind: 'grade', brightness } }] }] } },
  });
  read(0, 1); read(500, 1.5);
  expect(query(IDS.layerChar, 500)).toMatchObject({ ok: true, data: { evaluated: { adjustmentCount: 0, adjustments: [] } } });
  expect(execute({ name: 'effects.stack.edit', session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    shotId: IDS.shot, layerIds: [sourceLayerId], edit: { kind: 'key.set', effectId,
      key: { property: 'brightness', timeMs: 1000, value: 3, interpolation: 'linear' } },
  })).toMatchObject({ ok: true });
  read(500, 2);
  expect(editorProjectStore.undo()).toBe(true);
  read(500, 1.5);
  expect(editorProjectStore.redo()).toBe(true);
  read(500, 2);
  const reopened = JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project));
  editorProjectStore.open('C:/temp/reopened-adjustment.pandastage', reopened);
  read(500, 2); read(0, 1);
});
