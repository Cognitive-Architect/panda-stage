import { expect, it } from 'vitest';
import { LayerProceduralControllersSchema } from '../../src/domain/models/layerProceduralMotion';
import { sampleLayerProceduralRoot } from '../../src/domain/layer-procedural-motion';
import { ProjectSchema } from '../../src/domain/models/project';
import { LayerService } from '../../src/domain/services/LayerService';
import { bakeLayerMotionRange, editLayerMotionBake } from '../../src/domain/services/ProceduralMotionBakeService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ProjectService } from '../../src/main/services/ProjectService';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import pathNode from 'node:path';
import { buildProject, IDS } from './domain/testProject';
import { exportFrameTimeMs, frameTimeMs } from '../../src/domain/timeline/frame-grid';

const id = 'ca310000-0000-4000-8000-000000000001';
const path = {
  id, kind: 'path' as const, startMs: 0, endMs: frameTimeMs(40), enabled: true, strength: 1, speed: 'constant' as const,
  curve: { p0: { x: 0, y: 0 }, p1: { x: 100, y: 0 }, p2: { x: 100, y: 100 }, p3: { x: 0, y: 0 } },
};
it('preflight: existing closed path traverses once; spring decays rather than sustaining identical ten-frame cycles', () => {
  const existing = LayerProceduralControllersSchema.parse([path]);
  const sample = (frame: number) => sampleLayerProceduralRoot({ x: 0, y: 0 }, existing, frameTimeMs(frame));
  expect(sample(2)).not.toEqual(sample(12));
  const spring = LayerProceduralControllersSchema.parse([{ id, kind: 'spring', startMs: 0, endMs: frameTimeMs(40),
    displacement: { x: 100, y: 0 }, cycles: 4, decay: 0 }]);
  expect(sampleLayerProceduralRoot({ x: 0, y: 0 }, spring, frameTimeMs(2)).x)
    .not.toBeCloseTo(sampleLayerProceduralRoot({ x: 0, y: 0 }, spring, frameTimeMs(12)).x);
  expect(LayerProceduralControllersSchema.safeParse([{ ...path, repeat: { periodFrames: 10, phaseFrames: 10 } }]).success).toBe(false);
});

it('keeps a ten-frame closed native repeat and explicit phase stable in forward/reverse/export/reopen, with only selected-cycle baking', async () => {
  const project = buildProject(), service = new LayerService();
  const repeat = LayerProceduralControllersSchema.parse([{ ...path, repeat: { periodFrames: 10, phaseFrames: 0 } }]);
  const phase = LayerProceduralControllersSchema.parse([{ ...path, repeat: { periodFrames: 10, phaseFrames: 3 } }]);
  const shotOf = (p: typeof project) => p.shots[0]!;
  const sample = (p: typeof project, frame: number, id: string = IDS.layerAsset) =>
    evaluateShotAtTime(shotOf(p), frameTimeMs(frame), p).layers.find(row => row.id === id)!;
  const point = (p: typeof project, frame: number) => {
    const row = sample(p, frame); return { x: row.x, y: row.y };
  };
  const editor = new EditorProjectStore();
  editor.open('/tmp/ordinary-repeat.pandastage', project);
  const changed = editor.editProject(p => service.setProceduralMotion(p, IDS.shot, IDS.layerAsset, repeat), '闭合重复');
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  const staggered = service.setProceduralMotion(changed, IDS.shot, IDS.layerAsset, phase);
  const forward = Array.from({ length: 40 }, (_, frame) => point(changed, frame));
  for (let frame = 39; frame >= 0; frame--) {
    expect(point(changed, frame)).toEqual(forward[frame % 10]);
    expect(point(staggered, frame)).toEqual(forward[(frame + 3) % 10]);
    const exp = evaluateExportShotAtTime(changed, shotOf(changed), exportFrameTimeMs(frame)).layers.find(row => row.id === IDS.layerAsset)!;
    expect({ x: exp.x, y: exp.y }).toEqual(forward[frame]);
    expect(sample(changed, frame, IDS.layerChar)).toEqual(sample(project, frame, IDS.layerChar));
  }
  expect(sample(changed, 12).proceduralMotion?.repeats).toEqual([{ id, repeatIndex: 1, phaseFrame: 2 }]);
  expect(sample(staggered, 8).proceduralMotion?.repeats).toEqual([{ id, repeatIndex: 1, phaseFrame: 1 }]);
  expect(shotOf(changed).layers.find(row => row.id === IDS.layerAsset)?.shotMotion).toBeUndefined();
  const manual = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
    layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id },
      property: 'transform.offsetX', keys: [{ timeMs: 0, value: 7, interpolationToNext: 'linear' }, { timeMs: frameTimeMs(40), value: 17, interpolationToNext: 'linear' }] }] } } : layer) })) });
  const layered = service.setProceduralMotion(manual, IDS.shot, IDS.layerAsset, repeat);
  expect(shotOf(layered).layers.find(row => row.id === IDS.layerAsset)?.shotMotion)
    .toEqual(shotOf(manual).layers.find(row => row.id === IDS.layerAsset)?.shotMotion);
  expect(point(layered, 12).x - point(manual, 12).x).toBeCloseTo(point(changed, 12).x - point(project, 12).x);

  const target = { shotId: IDS.shot, layerId: IDS.layerAsset, controllerId: id, startMs: frameTimeMs(10) };
  const baked = bakeLayerMotionRange(changed, { ...target, endMs: frameTimeMs(19), proceduralIds: [id] });
  expect(baked.keyCount).toBe(10);
  const baking = shotOf(baked.project).layers.find(row => row.id === IDS.layerAsset)!.proceduralMotion![0]!.bakedRanges![0]!;
  const key = baking.keys.find(row => row.timeMs === frameTimeMs(12))!;
  const local = editLayerMotionBake(baked.project, { ...target, key: { ...key, x: key.x + 12 } });
  expect(point(local, 12).x).toBeCloseTo(point(changed, 12).x + 12);
  for (const frame of [2, 9, 20, 22, 32, 40]) expect(point(local, frame)).toEqual(point(changed, frame));
  const regenerated = bakeLayerMotionRange(local, { ...target, endMs: frameTimeMs(19), proceduralIds: [id] });
  expect(regenerated.keyCount).toBe(10);
  for (const frame of [2, 12, 22, 32]) expect(point(regenerated.project, frame)).toEqual(point(changed, frame));

  // Actual native saved file restores both exact selected cycle and live repeat.
  const dir = await mkdtemp(pathNode.join(tmpdir(), 'panda-repeat-'));
  try {
    let first = true;
    const projects = new ProjectService({ createId: () => {
      if (first) { first = false; return local.id; }
      return crypto.randomUUID();
    } });
    const root = pathNode.join(dir, 'repeat.pandastage');
    await projects.create(root, { name: '持续重复' });
    await projects.save(root, local);
    const reopened = (await projects.openReadOnly(root)).project;
    for (let frame = 39; frame >= 0; frame--) expect(point(reopened, frame)).toEqual(point(local, frame));
    const restored = editLayerMotionBake(reopened, target);
    for (const frame of [2, 12, 22, 32]) expect(point(restored, frame)).toEqual(point(changed, frame));
  } finally { await rm(dir, { recursive: true, force: true }); }
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(project);
});

it('uses the same guarded desktop native controller edit; rejects locked, dependent or open paths', () => {
  const project = buildProject(), service = new LayerService();
  const repeat = LayerProceduralControllersSchema.parse([{ ...path, repeat: { periodFrames: 10, phaseFrames: 0 } }]);
  expect(LayerProceduralControllersSchema.safeParse([{ ...path, curve: { ...path.curve, p3: { x: 1, y: 0 } },
    repeat: { periodFrames: 10, phaseFrames: 0 } }]).success).toBe(false);
  const locked = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
    layer.id === IDS.layerAsset ? { ...layer, locked: true } : layer) })) });
  expect(() => service.setProceduralMotion(locked, IDS.shot, IDS.layerAsset, repeat)).toThrow();
  expect(() => service.setProceduralMotion(project, IDS.shot, IDS.layerChar, repeat)).toThrow(/独立普通图片/);
  editorProjectStore.open('/tmp/repeat-cli.pandastage', project);
  try {
    const revision = editorProjectStore.getSnapshot()!.revision, sessionId = crypto.randomUUID();
    const command = { name: 'layer.visual.edit', shotId: IDS.shot, layerId: IDS.layerAsset, expectedRevision: revision,
      session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! },
      edit: { kind: 'motion.controllers', controllers: repeat } };
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: crypto.randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command }), () => false);
    expect(result.ok).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(service.setProceduralMotion(project, IDS.shot, IDS.layerAsset, repeat).shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally { editorProjectStore.clear(); }
});
