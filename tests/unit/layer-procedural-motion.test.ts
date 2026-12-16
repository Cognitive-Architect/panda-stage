import { expect, it } from 'vitest';
import { LayerService } from '../../src/domain/services/LayerService';
import { ProjectSchema } from '../../src/domain/models/project';
import { LayerProceduralControllersSchema } from '../../src/domain/models/layerProceduralMotion';
import { sampleLayerProceduralRoot, sampleLayerProceduralSurface } from '../../src/domain/layer-procedural-motion';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildProject, IDS } from './domain/testProject';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const ID = (n: number) => `ca300000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const root = { x: 380, y: 240 };
const settings = LayerProceduralControllersSchema.parse([
  { kind: 'path', id: ID(1), startMs: 0, endMs: 700, curve: {
    p0: { x: -140, y: -100 }, p1: { x: -90, y: -100 }, p2: { x: -50, y: 0 }, p3: { x: 0, y: 0 },
  } },
  { kind: 'contact', id: ID(2), startMs: 650, endMs: 900, anchor: root },
  { kind: 'squash', id: ID(3), startMs: 600, endMs: 950, squeeze: 0.3, pivot: { x: 0, y: 42 } },
  { kind: 'spring', id: ID(4), startMs: 850, endMs: 1500, displacement: { x: 0, y: -90 }, cycles: 1.25, decay: 2 },
]);

it('retains one contact target during overlap, then applies a deterministic finite rebound', () => {
  expect(sampleLayerProceduralRoot(root, settings, 0)).toMatchObject({ x: 240, y: 140, activeIds: [ID(1)] });
  expect(sampleLayerProceduralRoot(root, settings, 880)).toMatchObject({ ...root, contactId: ID(2) });
  expect(sampleLayerProceduralRoot(root, settings, 1_010).y).toBeLessThan(root.y);
  expect(sampleLayerProceduralRoot(root, settings, 1_500)).toMatchObject(root);
});

it('preserves the visible pivot while squashing, without solving any bone pose', () => {
  const row = { ...root, scaleX: 1, scaleY: 1, rotationDeg: 0, characterBonePose: ['already solved'] };
  const scaled = sampleLayerProceduralSurface(row, settings, 775);
  expect(scaled.scaleX * scaled.scaleY).toBeCloseTo(1);
  expect(scaled.scaleY).toBeCloseTo(0.7);
  expect(scaled.y + 42 * scaled.scaleY).toBeCloseTo(row.y + 42);
  expect(scaled.characterBonePose).toBe(row.characterBonePose);
});

it('preserves original tracks and unrelated actors, with preview/export/reopen agreeing at contact and rebound', () => {
  const project = buildProject();
  const editor = new EditorProjectStore();
  editor.open('/tmp/procedural-landing.pandastage', project);
  const service = new LayerService();
  const applied = editor.editProject(current => service.setProceduralMotion(current, IDS.shot, IDS.layerChar, settings), 'Landing controllers');
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(applied)));
  const shot = (p: typeof project) => p.shots.find(candidate => candidate.id === IDS.shot)!;
  const sample = (p: typeof project, time: number, id: string = IDS.layerChar) =>
    evaluateShotAtTime(shot(p), time, p).layers.find(row => row.id === id)!;
  const landing = sample(reopened, 775);
  expect(landing.proceduralMotion?.contactId).toBe(ID(2));
  expect(landing.scaleY).toBeLessThan(sample(project, 775).scaleY);
  const frames = [1_100, 650, 900, 1_520, 775];
  for (const frame of frames) {
    expect(sample(applied, frame)).toEqual(sample(reopened, frame));
    expect(evaluateExportShotAtTime(reopened, shot(reopened), frame).layers.find(row => row.id === IDS.layerChar))
      .toEqual(sample(reopened, frame));
    expect(sample(reopened, frame, IDS.layerAsset)).toEqual(sample(project, frame, IDS.layerAsset));
  }
  expect(shot(applied).layers.find(row => row.id === IDS.layerChar)?.shotMotion)
    .toEqual(shot(project).layers.find(row => row.id === IDS.layerChar)?.shotMotion);
  const disabled = service.setProceduralMotion(applied, IDS.shot, IDS.layerChar, settings.map(row => ({ ...row, enabled: false })));
  expect(sample(disabled, 775)).toEqual(sample(project, 775));
  expect(editor.undo()).toBe(true);
  expect(sample(editor.getSnapshot()!.project, 775)).toEqual(sample(project, 775));
});

it('takes over only the selected controller range with editable frame keys and keeps the rest live', async () => {
  const { bakeLayerMotionRange, editLayerMotionBake } = await import('../../src/domain/services/ProceduralMotionBakeService');
  const project = new LayerService().setProceduralMotion(buildProject(), IDS.shot, IDS.layerChar, settings);
  const target = { shotId: IDS.shot, layerId: IDS.layerChar };
  const baked = bakeLayerMotionRange(project, { ...target, startMs: 250, endMs: 1_000, proceduralIds: [ID(1), ID(2), ID(3)] });
  expect(baked.ranges).toHaveLength(3);
  expect(baked.keyCount).toBeGreaterThan(10);
  const findLayer = (p: typeof project) => p.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
  const frame = (p: typeof project, time: number) => evaluateShotAtTime(p.shots[0]!, time, p).layers.find(row => row.id === IDS.layerChar)!;
  const controller = findLayer(baked.project).proceduralMotion!.find(row => row.id === ID(1))!;
  const range = controller.bakedRanges![0]!;
  for (const t of [0, 130, 250, 375, 500, 650, 700, 900, 950, 1_000, 1_170]) {
    const a = frame(project, t), b = frame(ProjectSchema.parse(JSON.parse(JSON.stringify(baked.project))), t);
    expect(b.x).toBeCloseTo(a.x, 4);
    expect(b.y).toBeCloseTo(a.y, 4);
    expect(b.scaleY).toBeCloseTo(a.scaleY, 4);
  }
  const key = range.keys.find(row => row.timeMs === 500)!;
  const edited = editLayerMotionBake(baked.project, { ...target, controllerId: controller.id, startMs: range.startMs, key: { ...key, x: key.x + 8 } });
  expect(frame(edited, 500).x).toBeCloseTo(frame(project, 500).x + 8);
  expect(frame(edited, 0)).toEqual(frame(project, 0));
  expect(findLayer(edited).shotMotion).toEqual(findLayer(project).shotMotion);
  const restored = editLayerMotionBake(edited, { ...target, controllerId: controller.id, startMs: range.startMs });
  expect(frame(restored, 500).x).toBeCloseTo(frame(project, 500).x);
});
