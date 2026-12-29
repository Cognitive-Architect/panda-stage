import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { traceImageDerivation } from '../../src/domain/services/PartSourceEvidenceService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { planAppearanceTurn } from '../../src/domain/services/AppearanceTurnService';
import { listWorkshopTargets } from '../../src/domain/services/GraphicWorkshopBatch';
import { appearanceTurnFixture } from '../helpers/appearanceTurnFixture';
import { buildProject, IDS } from './domain/testProject';

it('finds both ends of borrowed pixels, original crop and hand finish with the actual scoped note and changed versions', () => {
  const seed = buildProject();
  const shot = seed.shots[0]!;
  const patchId = crypto.randomUUID();
  const assets = seed.assets.map((row, index) => ({ ...row, sha256: String(index + 1).repeat(64) }));
  const project = ProjectSchema.parse({ ...seed, assets: [...assets, {
    ...assets[0], id: patchId, name: '门槛补片', width: 8, height: 6, relativePath: 'patch.png', sha256: 'a'.repeat(64),
    derivedSource: { origin: 'gap-patch', sourceAssetId: IDS.assetChar, originalFormat: 'png', gapPatch: {
      projectId: seed.id, shotId: shot.id, targetLayerId: IDS.layerAsset, targetAssetId: IDS.assetBg,
      sourceSha256: assets[1]!.sha256, targetSha256: assets[0]!.sha256, basis: 'borrowed', route: 'similar',
      donorShotId: shot.id, donorLayerId: IDS.layerChar, sourceX: 22, sourceY: 14,
      crop: { x: 12, y: 38, width: 8, height: 6 },
      finish: { feather: 1, direction: 'original', red: 2, green: 0, blue: 0, note: '补回门槛暗边' },
    } },
  }] });
  const noted = editArsenalNote(project, shot.id, { kind: 'add', layerId: IDS.layerAsset, timeMs: 500,
    category: 'repair', text: '移桌后露了缝' }, 'agent').project;
  for (const assetId of [patchId, IDS.assetChar, IDS.assetBg]) {
    const trace = traceImageDerivation(noted, assetId, 'project-use');
    expect(trace.patches).toMatchObject([{ patchId, donor: { assetId: IDS.assetChar, status: 'matched' },
      target: { assetId: IDS.assetBg, status: 'matched' }, evidence: { notes: [{ text: '移桌后露了缝' }] },
      gap: { sourceX: 22, sourceY: 14, crop: { x: 12, y: 38 }, finish: { note: '补回门槛暗边' } } }]);
    expect(trace.patches[0]!.evidence.approval).toBeUndefined();
  }
  noted.assets[0]!.sha256 = 'b'.repeat(64);
  expect(traceImageDerivation(noted, IDS.assetBg, 'project-use').patches[0]!.target.status).toBe('changed');
});

it('distinguishes on-screen character use, hidden intervals, unused expressions and an inactive take', () => {
  const seed = buildProject();
  const shot = seed.shots[0]!;
  shot.timelineEvents.push({ id: crypto.randomUUID(), type: 'expression', layerId: IDS.layerChar,
    startMs: 500, endMs: 500, expressionId: IDS.expressionAngry },
    { id: crypto.randomUUID(), type: 'visibility', layerId: IDS.layerChar, startMs: 1000, endMs: 1000, visible: false });
  const original = editShotTake(seed, shot.id, { kind: 'fork', name: '停顿' });
  const trace = traceImageDerivation(original, IDS.assetChar2, 'project-use');
  expect(trace.uses).toMatchObject([
    { shotId: shot.id, layerId: IDS.layerChar, via: 'character', status: 'visible',
      spans: [{ from: 12, until: 24, state: 'visible' }, { from: 24, until: 72, state: 'hidden' }] },
    { status: 'alternate', takeName: '原版' },
  ]);
  const unused = traceImageDerivation(buildProject(), IDS.assetChar2, 'project-use');
  expect(unused.uses).toMatchObject([{ layerId: IDS.layerChar, status: 'unused' }]);
});

it('locates a six-frame costume change during an action and excludes a shot using the other costume', () => {
  const { project, input, shotId } = appearanceTurnFixture();
  const plan = planAppearanceTurn(project, shotId, input);
  if (plan.status !== 'planned') throw Error('Missing appearance turn');
  const shot = plan.project.shots.find(row => row.id === shotId)!;
  const actor = shot.layers.find(row => row.id === input.layerId)!;
  if (actor.source.kind !== 'character') throw Error('Missing actor');
  const animationId = actor.source.characterId, character = project.characters.find(row => row.id === animationId)!;
  if (character.mode !== 'adaptive-parts') throw Error('Missing parts');
  const partId = character.parts[0]!.partId, actionId = crypto.randomUUID();
  const action = { id: actionId, name: '回头', kind: 'layered', tracks: [{ partId, property: 'transform.rotationDeg',
    keys: [0, 750].map(timeMs => ({ timeMs, value: 0, interpolationToNext: 'linear' })) }] };
  const event = { id: crypto.randomUUID(), name: '回头', actionId, type: 'character-action',
    layerId: actor.id, startMs: 0, endMs: 750 };
  const other = { ...shot, id: crypto.randomUUID(), name: '正面', timelineEvents: [], layers: [
    { ...actor, id: crypto.randomUUID(), shotMotion: undefined }], backgroundLayerId: null };
  const active = ProjectSchema.parse({ ...plan.project, shots: [{ ...shot, timelineEvents: [...shot.timelineEvents, event] }, other],
    characters: plan.project.characters.map(row => row.id === animationId ? { ...row, actions: [action] } : row) });
  const trace = traceImageDerivation(active, IDS.assetChar2, 'project-use');
  const usage = trace.uses.find(row => row.layerId === actor.id)!;
  expect(usage).toMatchObject({ costumes: ['侧脸'], actions: [{ name: '回头' }] });
  expect(usage.spans[0]).toMatchObject({ from: 7, until: 13 });
  const targets = listWorkshopTargets(active, { shotId, layerId: actor.id, animationId }, { assetId: IDS.assetChar2, partId });
  expect(targets[0]!.reason).toBeUndefined();
  expect(targets[1]!.reason).toContain('未出场');
});

it('marks intervening full foreground extents as occlusion review rather than confirmed pixel visibility', () => {
  const project = buildProject();
  const shot = project.shots[0]!;
  shot.layers[1]!.zIndex = 6;
  const result = traceImageDerivation(project, IDS.assetChar, 'project-use');
  expect(result.uses[0]).toMatchObject({ layerId: IDS.layerChar, status: 'occlusion' });
});
