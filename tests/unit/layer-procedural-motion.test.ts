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
