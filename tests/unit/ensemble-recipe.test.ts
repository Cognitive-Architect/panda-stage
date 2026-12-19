import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../src/domain/layer-parent-space';
import { randomUUID } from 'node:crypto';
import { planEnsembleExtraction, extractEnsembleRecipe } from '../../src/domain/actions/extract-ensemble-recipe';
import { packLibraryResource } from '../../src/domain/services/ResourceLibraryCharacterPackage';
import { collectProjectResourceClosure, collectEffectiveImportScope, buildImportedProjectCandidate } from '../../src/domain/services/ProjectResourceImportPlanner';
import { installNativeLibraryDefinition } from '../../src/main/services/NativeLibraryInstallationService';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { EnsembleRecipeSchema } from '../../src/domain/models/actionRecipe';
import { applyEnsembleRecipe } from '../../src/domain/actions/ensemble-recipe';
import { saveActionRecipe } from '../../src/domain/actions/action-recipe';
import { followEffectCues, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { ShotService } from '../../src/domain/services/ShotService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

const id = (n: number) => `be410000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function setup() {
  const raw = buildProjectWithAnimation(), original = raw.characters[0]!;
  const template = raw.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
  if (original.mode !== 'single-image') throw new Error('Fixture needs a flat actor.');
  const actors = [{ characterId: id(1), expressionId: id(2), voiceId: id(3), layerId: id(4) },
    { characterId: id(5), expressionId: id(6), voiceId: id(7), layerId: id(8) }];
  const wav = id(9), prop = id(10), seen = id(11);
  const project = ProjectSchema.parse({ ...raw, characters: [
    { ...original, actions: [{ id: id(12), name: '递出', animationId: IDS.animation, placement: { offsetX: 0, offsetY: 0, scale: 1 } }] },
    ...actors.map((actor, index) => ({ ...original, id: actor.characterId, name: index ? 'Alternate receiver' : 'Receiver',
      baseAssetId: IDS.assetChar2, defaultExpressionId: actor.expressionId, defaultVoiceProfileId: actor.voiceId,
      expressions: [{ id: actor.expressionId, name: 'Rest', assetId: IDS.assetChar2 }],
      actions: [{ id: id(13 + index), name: '接住', animationId: IDS.animation, placement: { offsetX: 0, offsetY: 0, scale: 1 } }],
    })),
  ], voiceProfiles: [...raw.voiceProfiles, ...actors.map(actor => ({ ...raw.voiceProfiles[0]!, id: actor.voiceId, characterId: actor.characterId }))],
  assets: [...raw.assets, { id: wav, name: 'Tap', kind: 'audio', relativePath: 'tap.wav', durationMs: 1200, mimeType: 'audio/wav', sha256: 'c'.repeat(64) }],
  shots: raw.shots.map(shot => ({ ...shot, layers: [...shot.layers, ...actors.map((actor, index) => ({ ...template, id: actor.layerId, name: index ? 'Alternate' : 'Receiver', x: 520 + index * 280, zIndex: 4 + index,
    source: { kind: 'character', characterId: actor.characterId, expressionId: actor.expressionId } })),
    { ...template, id: prop, name: 'Parcel', x: 510, zIndex: 7, source: { kind: 'asset', assetId: IDS.assetChar2 } },
  ], timelineEvents: [{ id: seen, type: 'move', layerId: actors[1]!.layerId, startMs: 1_400, endMs: 1_700, from: { x: 420, y: 260 },
    to: { x: 500, y: 260 }, easing: 'linear' }] })) });
  const ensemble = EnsembleRecipeSchema.parse({
    roles: [{ id: 'giver', label: '递出者', kind: 'actor' }, { id: 'receiver', label: '接包裹者', kind: 'actor' }, { id: 'parcel', label: '包裹', kind: 'prop' }],
    markers: [{ id: 'handoff', label: '交接', offsetMs: 500 }],
    steps: [
      { id: id(20), kind: 'action', slot: 'giver', preferredName: '递出', syncId: 'handoff', durationMs: 250 },
      { id: id(21), kind: 'action', slot: 'receiver', preferredName: '接住', syncId: 'handoff', durationMs: 250 },
      { id: id(22), kind: 'expression', slot: 'receiver', preferredName: 'Missing smile', syncId: 'handoff', durationMs: 200 },
      { id: id(23), kind: 'prop', slot: 'receiver', propSlot: 'parcel', syncId: 'handoff', requires: [id(20), id(21)] },
      { id: id(24), kind: 'dialogue', slot: 'receiver', text: 'Thanks!', syncId: 'handoff', durationMs: 300 },
      { id: id(25), kind: 'sound', slot: 'receiver', assetId: wav, syncId: 'handoff', durationMs: 200 },
      { id: id(26), kind: 'effect', slot: 'receiver', style: 'flash', radius: 18, count: 3, syncId: 'handoff', offsetMs: 83, durationMs: 250 },
    ],
  });
  const registered = saveActionRecipe(project, { name: 'Handoff', steps: [], ensemble });
  const run = { shotId: IDS.shot, recipeId: registered.actionRecipes!.at(-1)!.id, startMs: 0,
    slotBindings: { giver: IDS.layerChar, receiver: actors[0]!.layerId, parcel: prop }, spacing: 1, tempo: 1, strength: 1 };
  return { registered, run, actors, seen, prop };
}

it('rebinds the receiver, keeps sibling steps when a face is missing, and moves the marker-owned sound and dialogue together', () => {
  const { registered, run, actors, seen, prop } = setup();
  const original = JSON.stringify(registered);
  const preview = applyEnsembleRecipe(registered, run);
  expect(JSON.stringify(registered)).toBe(original);
  expect(preview.steps.find(row => row.stepId === id(22))).toMatchObject({ status: 'skipped', slot: 'receiver' });
  expect(preview.steps.filter(row => row.status === 'applied'), JSON.stringify(preview.steps)).toHaveLength(6);
  expect(preview.warnings).toEqual([]);
  const result = applyEnsembleRecipe(registered, { ...run, slotBindings: { ...run.slotBindings, receiver: actors[1]!.layerId }, tempo: 2 });
  const out = result.project.shots[0]!;
  const actions = out.timelineEvents.filter(row => row.type === 'character-action');
  expect(actions.map(row => [row.layerId, row.startMs])).toEqual([[IDS.layerChar, 250], [actors[1]!.layerId, 250]]);
  expect(out.timelineEvents.find(row => row.id === seen)).toEqual(registered.shots[0]!.timelineEvents.find(row => row.id === seen));
  expect(out.layers.find(row => row.id === prop)?.parentKeys?.some(row => row.parentLayerId === actors[1]!.layerId) ||
    out.layers.find(row => row.id === prop)?.parentLayerId === actors[1]!.layerId).toBe(true);
  expect(out.dialogues[0]).toMatchObject({ speakerLayerId: actors[1]!.layerId, startMs: 250 });
  expect(out.audioClips[0]).toMatchObject({ startMs: 250 });
  expect(out.effectCues?.length).toBeGreaterThan(1);
  const marker = out.timelineMarkers![0]!;
  const moved = setEffectMarker(result.project, IDS.shot, { ...marker, timeMs: 500 }).project;
  const synced = followEffectCues(result.project, moved).shots[0]!;
  expect(synced.timelineEvents.filter(row => row.type === 'character-action').map(row => row.startMs)).toEqual([500, 500]);
  expect(synced.audioClips[0]!.startMs).toBe(500);
  expect(synced.dialogues[0]!.startMs).toBe(500);
  expect(synced.layers.find(row => row.id === prop)?.parentKeys?.find(row => row.parentLayerId === actors[1]!.layerId)?.timeMs).toBe(500);
  const duplicated = new ShotService().duplicate(result.project, IDS.shot);
  const copy = duplicated.shots[1]!;
  const copyMarker = copy.timelineMarkers![0]!;
  const copyMoved = followEffectCues(duplicated, setEffectMarker(duplicated, copy.id, { ...copyMarker, timeMs: 500 }).project);
  expect(copyMoved.shots[1]?.dialogues[0]?.startMs).toBe(500);
  expect(copyMoved.shots[1]?.layers.find(layer => layer.name === 'Parcel')?.parentKeys?.some(key => key.timeMs === 500)).toBe(true);
  expect(copyMoved.shots[1]?.audioClips[0]?.startMs).toBe(500);
  expect(copyMoved.shots[0]?.dialogues[0]?.startMs).toBe(250);
  const editor = new EditorProjectStore();
  editor.open('/tmp/ensemble.pandastage', registered);
  editor.editProject(() => result.project, 'Apply ensemble once');
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project.shots).toEqual(registered.shots);
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(result.project))).shots[0]?.effectCues).toEqual(out.effectCues);
});

it('extracts and packages a performed handoff without copying actor IDs, then binds different actors after import', () => {
  const { registered, run, actors, prop } = setup();
  const performed = applyEnsembleRecipe(registered, run).project;
  const before = JSON.stringify(performed);
  const input = { name: 'Reusable handoff', shotId: IDS.shot, layerIds: [IDS.layerChar, actors[0]!.layerId], startMs: 0, endMs: 1_100 };
  const preview = planEnsembleExtraction(performed, input);
  expect(preview.ensemble.roles.map(row => row.kind)).toEqual(['actor', 'actor', 'prop']);
  const props = preview.ensemble.steps.filter(row => row.kind === 'prop');
  expect(props).toHaveLength(1);
  expect(preview.ensemble.markers).toHaveLength(1);
  expect(preview.ensemble.steps.find(row => row.kind === 'effect')).toMatchObject({
    slot: 'actor-2', offsetMs: 83, templateSlot: 'prop-1',
  });
  expect(preview.ensemble.steps.map(row => row.kind)).toEqual(expect.arrayContaining(['action', 'dialogue', 'sound', 'effect', 'prop']));
  expect(preview.dependencies).toHaveLength(2);
  expect(JSON.stringify(performed)).toBe(before);
  const saved = extractEnsembleRecipe(performed, input);
  expect(saved.project.shots).toEqual(performed.shots);
  const when = '2026-12-16T18:50:00.000Z';
  const item = { kind: 'action-recipe' as const, id: saved.recipeId };
  const packed = packLibraryResource(saved.project, item, randomUUID(), when);
  expect(packed.shots).toHaveLength(0);
  expect(packed.characters).toHaveLength(0);
  expect(packed.assets).toHaveLength(2);
  expect(packed.actionRecipes![0]?.ensemble?.roles).toEqual(preview.ensemble.roles);
  const destination = { ...registered, id: randomUUID() };
  const selections = [item];
  const closure = collectProjectResourceClosure(packed, selections);
  expect(closure.issues).toEqual([]);
  const scope = collectEffectiveImportScope(packed, selections, closure);
  const result = buildImportedProjectCandidate({ sourceProject: packed, targetProject: destination, closure, selections,
    plannedAssets: scope.assetsToTransfer.map(sourceAsset => ({ sourceAsset, targetId: randomUUID(), reused: false,
      sha256: sourceAsset.sha256, targetRelativePath: `assets/${sourceAsset.id}.${sourceAsset.kind === 'audio' ? 'wav' : 'png'}` })),
    createId: randomUUID, updatedAtIso: when });
  const installed = installNativeLibraryDefinition(destination, result, item.kind, item,
    { entryId: randomUUID(), versionId: randomUUID(), mode: 'independent' }, packed);
  const recipeId = installed.libraryInstallations![0]!.targetId;
  const importedRecipe = installed.actionRecipes?.find(row => row.id === recipeId)?.ensemble;
  const sound = importedRecipe?.steps.find(step => step.kind === 'sound');
  expect(sound && sound.kind === 'sound' && sound.assetId).not.toBe(id(9));
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(installed)));
  const replay = applyEnsembleRecipe(reopened, { ...run, recipeId, tempo: 1.25, strength: 0.75,
    slotBindings: { 'actor-1': IDS.layerChar, 'actor-2': actors[1]!.layerId, 'prop-1': prop } });
  expect(replay.steps.some(row => row.kind === 'effect' && row.status === 'applied')).toBe(true);
  expect(replay.steps.some(row => row.kind === 'sound' && row.status === 'applied')).toBe(true);
  expect(replay.project.shots[0]!.layers.find(row => row.id === prop)?.parentKeys?.find(row => row.parentLayerId === actors[1]!.layerId)?.timeMs).toBe(417);
  expect(JSON.stringify(performed)).toBe(before);
  expect(packed.shots).toHaveLength(0);
});

it('keeps crossing identities and every original frame when borrowing just one performer (#1843)', () => {
  const { registered, run, actors, prop } = setup();
  const prepared = applyEnsembleRecipe(registered, run).project;
  const videoId = id(30), sha256 = 'e'.repeat(64), receiver = actors[0]!.layerId;
  const project = ProjectSchema.parse({ ...prepared, shots: prepared.shots.map(shot => ({ ...shot,
    timelineEvents: [...shot.timelineEvents, { id: id(31), type: 'move', layerId: IDS.layerChar,
      startMs: 42, endMs: 333, from: { x: 330, y: 300 }, to: { x: 810, y: 300 }, easing: 'linear' }],
  })), assets: [...prepared.assets, {
    id: videoId, kind: 'video', name: 'Crossing (fixture)', relativePath: 'crossing.mp4', mimeType: 'video/mp4', sha256,
    width: 640, height: 480, videoTiming: { codec: 'h264', streamIndex: 0, timeBase: { numerator: 1, denominator: 1000 },
      startTick: 0, endTick: 250, presentationTicks: [0, 43, 86, 100, 170, 210], hasAudio: false },
  }] });
  const point = (frame: number, x: number) => ({ kind: 'point' as const, frame, point: { x, y: 0.42 } });
  const region = (x: number) => ({ x, y: 0.2, width: 0.18, height: 0.55 });
  const base = { name: '交叉递包裹', shotId: IDS.shot, layerIds: [IDS.layerChar, receiver, prop], startMs: 0, endMs: 1100,
    reference: { assetId: videoId, expectedSha256: sha256, firstFrame: 1, lastFrame: 5, handoffFrames: [2], subjects: [
      { layerId: IDS.layerChar, region: region(0.15), regionFrame: 1, marks: [point(1, 0.2), point(2, 0.48), point(4, 0.68), point(5, 0.8)] },
      { layerId: receiver, region: region(0.65), regionFrame: 1, marks: [point(1, 0.8), point(2, 0.52), { kind: 'occluded' as const, frame: 3 }, point(4, 0.32), point(5, 0.25)] },
      { layerId: prop, region: region(0.48), regionFrame: 2, marks: [point(2, 0.5), { kind: 'missing' as const, frame: 4 }] },
    ] } };
  const full = planEnsembleExtraction(project, base);
  expect(full.ensemble.steps.some(step => step.slot === 'actor-2' && step.kind === 'action')).toBe(true);
  expect(full.ensemble.reference).toMatchObject({ frameTimesMs: [43, 86, 100, 170, 210], handoffFrames: [2],
    source: { sourceHashes: [sha256], firstFrame: 1, lastFrame: 5 } });
  expect(full.ensemble.markers).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'handoff-1', offsetMs: 43 })]));

  // Replay the identical source with A alone, B alone, and both bound.
  // The selected target actor is already at the replay origin; never add
  // that actor's captured formation offset a second time.
  for (const primaryLayerId of [IDS.layerChar, receiver, undefined]) {
    const captured = extractEnsembleRecipe(project, { ...base, name: '分别借演员', reference: { ...base.reference, primaryLayerId } });
    const clean = ProjectSchema.parse({ ...captured.project, shots: captured.project.shots.map(shot => ({
      ...shot, timelineEvents: [], effectCues: [],
    })) });
    const replay = applyEnsembleRecipe(clean, { shotId: IDS.shot, recipeId: captured.recipeId, startMs: 1000,
      tempo: 1, spacing: 1, strength: 1, slotBindings: {
        ...(primaryLayerId !== receiver && { 'actor-1': IDS.layerChar }),
        ...(primaryLayerId !== IDS.layerChar && { 'actor-2': receiver }),
      } });
    const read = (shotProject: typeof clean, layerId: string, at: number) =>
      evaluatedLayerWorldMatrix(evaluateShotAtTime(shotProject.shots[0]!, at, shotProject)
        .layers.find(row => row.id === layerId)!).tx;
    for (const chosen of primaryLayerId ? [primaryLayerId] : [IDS.layerChar, receiver]) {
      const starting = read(clean, chosen, 1000);
      expect(read(replay.project, chosen, 1000)).toBeCloseTo(starting);
      expect(read(replay.project, chosen, 1042)).toBeCloseTo(starting);
    }
  }

  const saved = extractEnsembleRecipe(project, { ...base, reference: { ...base.reference, primaryLayerId: IDS.layerChar } });
  expect(saved.project.shots).toEqual(project.shots);
  expect(saved.ensemble.steps.every(step => step.slot === 'actor-1')).toBe(true);
  expect(saved.ensemble.reference?.subjects[1]?.marks[2]).toEqual({ kind: 'occluded', frame: 3 });
  const item = { kind: 'action-recipe' as const, id: saved.recipeId };
  const when = '2026-12-16T18:50:00.000Z';
  const packed = packLibraryResource(saved.project, item, randomUUID(), when);
  expect(packed.assets.some(asset => asset.id === videoId)).toBe(false);
  expect(packed.characters).toEqual([]);
  const target = { ...registered, id: randomUUID() };
  const closure = collectProjectResourceClosure(packed, [item]);
  const scope = collectEffectiveImportScope(packed, [item], closure);
  const imported = buildImportedProjectCandidate({ sourceProject: packed, targetProject: target, closure, selections: [item],
    plannedAssets: scope.assetsToTransfer.map(sourceAsset => ({ sourceAsset, targetId: randomUUID(), reused: false,
      sha256: sourceAsset.sha256, targetRelativePath: `assets/${sourceAsset.id}.${sourceAsset.kind === 'audio' ? 'wav' : 'png'}` })),
    createId: randomUUID, updatedAtIso: when });
  const installed = installNativeLibraryDefinition(target, imported, item.kind, item,
    { entryId: randomUUID(), versionId: randomUUID(), mode: 'independent' }, packed);
  const recipeId = installed.libraryInstallations!.at(-1)!.targetId;
  const reloaded = ProjectSchema.parse(JSON.parse(JSON.stringify(installed)));
  expect(reloaded.actionRecipes?.find(recipe => recipe.id === recipeId)?.ensemble?.reference).toEqual(saved.ensemble.reference);
  const dest = new ShotService().duplicate(reloaded, IDS.shot);
  const destination = dest.shots.at(-1)!;
  const newGiver = destination.layers.find(layer => layer.name === project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.name)!;
  const newPartner = destination.layers.find(layer => layer.name === 'Receiver')!;
  const cleaned = { ...dest, shots: dest.shots.map(shot => shot.id === destination.id
    ? { ...shot, timelineEvents: [], effectCues: [] } : shot) };
  const result = applyEnsembleRecipe(cleaned, { shotId: destination.id, recipeId, startMs: 1000, tempo: 1, strength: 1,
    spacing: 1, slotBindings: { 'actor-1': newGiver.id, 'actor-2': newPartner.id } });
  const out = result.project.shots.at(-1)!;
  expect(result.referenceTargets?.map(target => target.frames), result.warnings.join("; ")).toEqual([[1, 2], [4, 5]]);
  expect(out.timelineEvents.some(event => event.layerId === newPartner.id)).toBe(false);
  expect(out.timelineEvents.filter(event => event.type === 'visibility' && result.referenceTargets?.some(target => target.layerId === event.layerId))
    .map(event => event.type === 'visibility' && [event.startMs, event.visible])).toEqual([
    [0, false], [1000, true], [1083, false], [0, false], [1125, true], [1208, false],
  ]);
  const [before, after] = result.referenceTargets!;
  const keys = (layerId: string) => out.layers.find(layer => layer.id === layerId)?.shotMotion?.tracks
    .find(track => track.property === 'transform.offsetX')?.keys.filter(key => key.timeMs > 0);
  expect(keys(before!.layerId)?.map(key => key.timeMs)).toEqual([1000, 1042]);
  expect(keys(after!.layerId)?.map(key => key.timeMs)).toEqual([1125, 1167]);
  const worldX = (layerId: string, time: number) => evaluatedLayerWorldMatrix(
    evaluateShotAtTime(out, time, result.project).layers.find(row => row.id === layerId)!).tx;
  expect(worldX(newGiver.id, 1167)).toBeGreaterThan(worldX(newGiver.id, 1000));
  expect(worldX(before!.layerId, 1000) - worldX(newGiver.id, 1000)).toBeCloseTo((0.8 - 0.2) * project.width);
  expect(worldX(before!.layerId, 1042) - worldX(newGiver.id, 1042)).toBeCloseTo((0.52 - 0.48) * project.width);
  expect(worldX(after!.layerId, 1167) - worldX(newGiver.id, 1167)).toBeCloseTo((0.25 - 0.8) * project.width);
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(result.project))).shots.at(-1)?.layers.find(layer => layer.id === after!.layerId))
    .toMatchObject({ source: { kind: 'control' } });
  expect(() => planEnsembleExtraction(project, { ...base, reference: { ...base.reference, expectedSha256: 'f'.repeat(64) } })).toThrow('可信版本');
  expect(() => planEnsembleExtraction(project, { ...base, reference: { ...base.reference, handoffFrames: [3] } })).toThrow('握点');
});
