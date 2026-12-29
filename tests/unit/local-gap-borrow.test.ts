import { expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import type { ImageAsset } from '../../src/domain/models/asset';
import { gapPatchDerivedSource, listGapBorrowDonors, resolveGapPatchSource, stageGapPatch, type GapPatchEdit } from '../../src/domain/services/LocalGapPatchService';
import { readShotTake, shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { buildProject, IDS } from './domain/testProject';

function fixture() {
  const p = buildProject(), shot = p.shots[0]!;
  const source = p.assets[0] as ImageAsset;
  source.sha256 = 'a'.repeat(64);
  const layer = shot.layers[1]!;
  const local: GapPatchEdit = { kind: 'gap-patch', shotId: shot.id, layerId: layer.id, sourceSha256: source.sha256,
    crop: { x: 700, y: 500, width: 128, height: 128 }, fill: { kind: 'nearby', sourceX: 500, sourceY: 500 } };
  function stage(project: Project, edit: GapPatchEdit) {
    const id = crypto.randomUUID();
    const image = { ...source, id, relativePath: 'assets/' + id + '.png', width: edit.crop.width, height: edit.crop.height,
      sha256: 'c'.repeat(64), derivedSource: gapPatchDerivedSource(project, edit) };
    return stageGapPatch({ ...project, assets: [...project.assets, image] }, edit, image, crypto.randomUUID());
  }
  return { p, shot, source, layer, local, stage };
}

it('prefers a registered shot and its compatible alternate to a similar item without switching either version', () => {
  const { p, shot, layer, source, local, stage } = fixture();
  const donor = { ...source, id: crypto.randomUUID(), relativePath: 'donor.png', sha256: 'b'.repeat(64) };
  p.assets.push(donor);
  const aligned = { ...layer, id: crypto.randomUUID(), source: { kind: 'asset' as const, assetId: donor.id } };
  const other = { ...shot, id: crypto.randomUUID(), name: '原地板', backgroundLayerId: null,
    layers: [{ ...aligned, id: crypto.randomUUID(), x: 640, zIndex: 3 }, aligned] };
  p.shots.push(other);
  const alternate = { ...shot, layers: shot.layers.map(row => row === layer ? { ...layer, source: aligned.source } : row) };
  const firstId = crypto.randomUUID(), secondId = crypto.randomUUID();
  p.shotTakes = [{ shotId: shot.id, activeId: firstId, takes: [
    { id: firstId, name: '当前', overrides: [] },
    { id: secondId, name: '旧地板', overrides: shotTakeOverrides(shot, alternate) },
  ] }];
  const project = ProjectSchema.parse(p);
  const candidates = listGapBorrowDonors(project, shot.id, layer.id);
  expect(candidates.map(row => row.route)).toEqual(['registered-shot', 'registered-version', 'similar']);
  const fill = { kind: 'borrowed' as const, route: 'registered-version' as const, shotId: shot.id, takeId: secondId,
    layerId: layer.id, sourceSha256: donor.sha256, sourceX: 30, sourceY: 40 };
  const applied = stage(project, { ...local, fill });
  expect(readShotTake(applied.project.shots[0]!, applied.project.shotTakes![0]!.takes[1]!.overrides)).toEqual(alternate);
  expect(applied.project.shots[1]).toEqual(other);
  const image = applied.project.assets.at(-1) as ImageAsset;
  expect(image.derivedSource?.gapPatch).toMatchObject({ basis: 'borrowed', donorShotId: shot.id, takeId: secondId, sourceX: 30, sourceY: 40 });
  expect(() => resolveGapPatchSource(project, { ...local, fill: { ...fill, sourceSha256: 'f'.repeat(64) } })).toThrow(/位置已变/);
  expect(() => resolveGapPatchSource(project, { ...local, fill: { ...fill, sourceY: 1060 } })).toThrow(/超出/);
  const restricted = recordPartSourceEvidence(project, donor.id, donor.sha256,
    { use: 'adaptation', decision: 'restricted', basis: '样本不允许改编' });
  expect(listGapBorrowDonors(restricted, shot.id, layer.id)).toEqual([]);
  expect(() => resolveGapPatchSource(restricted, { ...local, fill })).toThrow(/借用/);
});

it('uses mutually exclusive intervals under the same mask, keeps alignment under a parent and reports static fallback', () => {
  const { p, shot, layer, local, stage } = fixture();
  const mask = { ...layer, id: crypto.randomUUID(), zIndex: 4, name: '门框', maskTargets: [layer.id] };
  shot.layers.push(mask);
  const first = stage(ProjectSchema.parse(p), { ...local, follow: { layerId: IDS.layerChar, timeMs: 500 },
    interval: { startMs: 0, endMs: 1000 } });
  expect(first.layer.parentLayerId).toBe(IDS.layerChar);
  expect(() => stage(first.project, { ...local, interval: { startMs: 900, endMs: 1300 } })).toThrow(/已有补片/);
  const second = stage(first.project, { ...local, interval: { startMs: 1000, endMs: 2000 },
    follow: { layerId: IDS.layerChar, timeMs: 1200, attachment: 'part:missing' } });
  expect(second.note).toContain('1000–2000 ms 保留静态');
  expect(second.layer.parentLayerId).toBeUndefined();
  const result = ProjectSchema.parse(JSON.parse(JSON.stringify(second.project)));
  expect(result.shots[0]!.layers.find(row => row.id === mask.id)?.maskTargets).toEqual([layer.id, first.layer.id, second.layer.id]);
  const visible = (timeMs: number) => evaluateShotAtTime(result.shots[0]!, timeMs, result).layers
    .filter(row => [first.layer.id, second.layer.id].includes(row.id) && row.visible).map(row => row.id);
  expect(visible(500)).toEqual([first.layer.id]);
  expect(visible(1000)).toEqual([second.layer.id]);
  expect(visible(2500)).toEqual([]);
});
