import { expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { ProjectSchema } from '../../../src/domain/models/project';
import { planEnvironment, saveEnvironment } from '../../../src/domain/services/EnvironmentTakeService';
import { editShotTake } from '../../../src/domain/services/ShotTakeService';
import { recordPartSourceEvidence } from '../../../src/domain/services/PartSourceEvidenceService';
import { LayerService } from '../../../src/domain/services/LayerService';
import { setShotCameraKey } from '../../../src/domain/shot-camera';
import { buildStageRenderModel } from '../../../src/shared/stage/render-model';
import { buildProject, IDS } from './testProject';

const testShot = () => setShotCameraKey(buildProject(), IDS.shot, 500, { centerX: 990, centerY: 465, zoom: 1.24 });
const plan = { protectedIds: [IDS.layerChar], cues: [
  { kind: 'time', from: 12, until: 52, value: 'night', layerId: IDS.layerBg },
  { kind: 'weather', value: 'rain', from: 18, until: 61, x: 56, y: 110, width: 143, height: 360 },
  { kind: 'damage', layerId: IDS.layerAsset, from: 18, until: 48, visible: false },
  { kind: 'people', layerId: IDS.layerChar, from: 10, visible: false },
  { kind: 'decor', layerId: crypto.randomUUID(), from: 10, visible: true },
] };

it('rehearses only requested beats, protects the selected actor, separates missing props and recalls the day version', () => {
  const project = testShot();
  const preview = planEnvironment(project, IDS.shot, plan);
  expect(preview.applied).toEqual([0, 1, 2]);
  expect(preview.gaps).toEqual([expect.objectContaining({ index: 4 })]);
  expect(preview.held).toEqual([expect.objectContaining({ index: 3 })]);
  expect(project.shotTakes).toBeUndefined();
  expect(project.shots[0]!.layers).toHaveLength(3);
  const adopted = saveEnvironment(project, IDS.shot, plan, preview.signature, '雨夜', true);
  const shot = adopted.shots[0]!;
  expect(shot.layers.slice(0, 3)).toEqual(project.shots[0]!.layers);
  expect(shot.camera).toEqual(project.shots[0]!.camera);
  const at = (time: number, id: string) => evaluateShotAtTime(shot, time, adopted).layers.find(row => row.id === id);
  expect(at(450, IDS.layerBg)?.adjustments).toBeUndefined();
  expect(at(500, IDS.layerBg)?.adjustments?.[0]?.effects[0]?.settings).toMatchObject({ kind: 'grade', brightness: expect.any(Number) });
  expect(at(2250, IDS.layerBg)?.adjustments).toBeUndefined();
  const background = (time: number) => buildStageRenderModel(adopted, evaluateShotAtTime(shot, time, adopted),
    Object.fromEntries(adopted.assets.map(row => [row.id, row.relativePath]))).layers.find(row => row.id === IDS.layerBg)!;
  const dark = background(500);
  expect(dark.visual?.adjustedEffects?.[0]?.settings.kind).toBe('grade');
  expect(dark.render).toEqual(background(450).render);
  // The regular effect painter owns the transform, the bitmap remains at local origin.
  expect(dark.parts[0]!.render).toMatchObject({ isBackground: false, x: -960, y: -540, scaleX: 1, scaleY: 1,
    offsetX: 0, offsetY: 0 });
  expect(background(2250).parts[0]!.render).toEqual(background(450).render);
  expect(at(1050, IDS.layerChar)?.adjustments).toBeUndefined();
  expect(at(740, IDS.layerAsset)?.visible).toBe(true);
  expect(at(750, IDS.layerAsset)?.visible).toBe(false);
  expect(at(2000, IDS.layerAsset)?.visible).toBe(true);
  expect(at(700, IDS.layerChar)?.visible).toBe(true);
  expect(shot.layers.find(row => row.particleEmitter)?.particleEmitter).toMatchObject({ startMs: 750, end: 'cut' });
  const day = adopted.shotTakes![0]!.takes[0]!.id;
  expect(editShotTake(adopted, IDS.shot, { kind: 'switch', takeId: day }).shots).toEqual(project.shots);
  const stale = setShotCameraKey(project, IDS.shot, 500, { centerX: 900, centerY: 440, zoom: 1.17 });
  expect(() => saveEnvironment(stale, IDS.shot, plan, preview.signature, '雨夜', true)).toThrow(/变化/);
});

it('keeps a protected plot change as a named alternative while leaving the active performance alone', () => {
  const project = testShot();
  const request = { criticalIds: [IDS.layerAsset], cues: [plan.cues[2]] };
  const preview = planEnvironment(project, IDS.shot, request);
  expect(preview.reviewOnly).toBe(true);
  expect(() => saveEnvironment(project, IDS.shot, request, preview.signature, '待核', true)).toThrow(/另存/);
  const saved = ProjectSchema.parse(saveEnvironment(project, IDS.shot, request, preview.signature, '待核', false));
  expect(saved.shots).toEqual(project.shots);
  expect(saved.shotTakes![0]!.takes[1]!.name).toBe('待核');
  const pinned = { ...request, protectedIds: [IDS.layerAsset] };
  const held = planEnvironment(project, IDS.shot, pinned);
  const pending = saveEnvironment(project, IDS.shot, pinned, held.signature, '留待解锁', false);
  expect(pending.shots).toEqual(project.shots);
  expect(pending.shotTakes![0]!.takes.at(-1)?.environment).toMatchObject({ applied: [], held: [{ index: 0 }] });
});

it('swaps an available prop within the window, retaining unrelated animation keys and the donor artwork', () => {
  const source = testShot(), id = crypto.randomUUID();
  const alt = { ...source.shots[0]!.layers[1]!, name: '旧凳', id, zIndex: 3, visible: false };
  const project = ProjectSchema.parse({ ...source, shots: [{ ...source.shots[0], layers: [...source.shots[0]!.layers, alt] }] });
  const input = { cues: [{ kind: 'furnishing', layerId: IDS.layerAsset, swapWith: id, visible: false, from: 6, until: 18 }] };
  const result = planEnvironment(project, IDS.shot, input);
  const visible = (time: number) => evaluateShotAtTime(result.project.shots[0]!, time, result.project).layers
    .filter(row => (row.id === id || row.id === IDS.layerAsset) && row.visible).map(row => row.id);
  expect([visible(200), visible(250), visible(725), visible(750)]).toEqual([[IDS.layerAsset], [id], [id], [IDS.layerAsset]]);
  expect(result.project.assets).toEqual(project.assets);
  const acted = new LayerService().setVisibilityAtTime(project, IDS.shot, id, 500, true);
  const blocked = planEnvironment(acted, IDS.shot, input);
  expect(blocked.gaps[0]?.reason).toContain('原动作');
  expect(blocked.project).toEqual(acted);
  const second = { ...input.cues[0]!, from: 18, until: 31 };
  const timed = planEnvironment(project, IDS.shot, { cues: [second, input.cues[0], { ...second, from: 10 }] });
  expect(timed.gaps[0]?.reason).toContain('重叠');
  expect(evaluateShotAtTime(timed.project.shots[0]!, 760, timed.project).layers.find(row => row.id === id)?.visible).toBe(true);
});

it('retains the original object on a restricted alternative and still previews available snow', () => {
  const source = testShot(), id = crypto.randomUUID(), donor = crypto.randomUUID(), sha256 = 'f'.repeat(64);
  const alt = { ...source.shots[0]!.layers[1]!, name: '旧凳', source: { kind: 'asset', assetId: donor }, id, zIndex: 3, visible: false };
  const project = ProjectSchema.parse({ ...source, assets: [...source.assets,
    { ...source.assets[0], id: donor, relativePath: 'stool.png', sha256 }],
    shots: [{ ...source.shots[0], layers: [...source.shots[0]!.layers, alt] }] });
  const input = { cues: [{ kind: 'damage', layerId: IDS.layerAsset, swapWith: id, visible: false, from: 6, until: 18 },
    { kind: 'weather', value: 'snow', x: 0, y: 0, width: 500, height: 200, from: 7 }] };
  const draft = planEnvironment(project, IDS.shot, input);
  const restricted = recordPartSourceEvidence(project, donor, sha256,
    { use: 'project-use', decision: 'restricted', basis: '该变体不可用' });
  const preview = planEnvironment(restricted, IDS.shot, input);
  expect(preview.applied).toEqual([1]);
  expect(preview.gaps[0]?.reason).toContain('受限');
  expect(preview.project.shots[0]!.timelineEvents).toEqual(source.shots[0]!.timelineEvents);
  expect(() => saveEnvironment(restricted, IDS.shot, input, draft.signature, '故地', true)).toThrow(/变化/);
});
