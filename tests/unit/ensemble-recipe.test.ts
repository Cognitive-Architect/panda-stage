import { CharacterMotionService, LayerService } from '../../src/domain';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { snapToFrame } from '../../src/domain/timeline/frame-grid';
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
import { DialogueService } from '../../src/domain/services/DialogueService';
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
  const withCamera = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot,
    camera: { mode: 'manual', keys: [{ timeMs: 500, centerX: 550, centerY: 300, zoom: 1.5,
      rotationDeg: 0, interpolationToNext: 'linear' }] },
  })) });
  const cameraOnly = extractEnsembleRecipe(withCamera, { ...base, kinds: ['camera'],
    reference: { ...base.reference, primaryLayerId: IDS.layerChar } });
  expect(cameraOnly.ensemble.reference).toBeDefined();
  expect(cameraOnly.ensemble.referenceTargets).toBe('evidence-only');
  const cameraDestination = ProjectSchema.parse({ ...cameraOnly.project, shots: cameraOnly.project.shots.map(shot => ({
    ...shot, camera: undefined, timelineEvents: [], effectCues: [], timelineMarkers: [],
  })) });
  const cameraReplay = applyEnsembleRecipe(cameraDestination, { shotId: IDS.shot, recipeId: cameraOnly.recipeId,
    startMs: 1000, slotBindings: { 'actor-1': IDS.layerChar } });
  expect(cameraReplay.applied).toBe(1);
  expect(cameraReplay.referenceTargets).toBeUndefined();
  expect(cameraReplay.project.shots[0]!.layers).toEqual(cameraDestination.shots[0]!.layers);
  expect(cameraReplay.project.shots[0]!.timelineEvents).toEqual([]);
  expect(cameraReplay.project.shots[0]!.timelineMarkers).toEqual([]);
  const pauseOnly = extractEnsembleRecipe(project, { ...base, endMs: 250, kinds: ['pause'],
    reference: { ...base.reference, primaryLayerId: IDS.layerChar } });
  expect(pauseOnly.ensemble.referenceTargets).toBe('evidence-only');
  const actorMove = { id: id(990), layerId: IDS.layerChar, type: 'move' as const, startMs: 1000, endMs: 1250,
    from: { x: 300, y: 300 }, to: { x: 400, y: 300 }, easing: 'linear' as const };
  const pauseDestination = ProjectSchema.parse({ ...pauseOnly.project, shots: pauseOnly.project.shots.map(shot => ({
    ...shot, timelineEvents: [actorMove], effectCues: [], timelineMarkers: [], dialogues: [], audioClips: [],
  })) });
  const pauseReplay = applyEnsembleRecipe(pauseDestination, { shotId: IDS.shot, recipeId: pauseOnly.recipeId,
    startMs: 1000, slotBindings: { 'actor-1': IDS.layerChar } });
  expect(pauseReplay.applied).toBe(1);
  expect(pauseReplay.referenceTargets).toBeUndefined();
  expect(pauseReplay.project.shots[0]!.layers).toEqual(pauseDestination.shots[0]!.layers);
  expect(pauseReplay.project.shots[0]!.timelineEvents).toEqual([{ ...actorMove, startMs: 1250, endMs: 1500 }]);
  expect(() => planEnsembleExtraction(project, { ...base, reference: { ...base.reference, expectedSha256: 'f'.repeat(64) } })).toThrow('可信版本');
  expect(() => planEnsembleExtraction(project, { ...base, reference: { ...base.reference, handoffFrames: [3] } })).toThrow('握点');
});

it('continues the native recipe at the exact same-clock boundary, exposes the independent camera tail and only carries each page’s sound', () => {
  const { registered, actors } = setup();
  const sample = registered.shots[0]!;
  const first = IDS.layerChar, second = actors[0]!.layerId;
  const expressions = Array.from({ length: 51 }, (_, index) => ({
    id: id(500 + index), type: 'expression' as const, layerId: index === 48 ? second : first,
    expressionId: index === 48 ? actors[0]!.expressionId : IDS.expressionAngry,
    startMs: index === 48 ? 4700 : index * 100, endMs: index === 48 ? 4742 : index * 100 + 42,
  }));
  const clipId = id(751), privateClip = id(752), mutedClip = id(753);
  const shot = { ...sample, durationMs: 72000, timelineEvents: [...expressions],
    camera: { mode: 'manual', keys: [{ timeMs: 71000, centerX: 520, centerY: 300, zoom: 1.8,
      rotationDeg: 0, interpolationToNext: 'linear' }] },
    audioClips: [{ id: clipId, name: 'tail', assetId: id(9), startMs: 71500, endMs: 71600, role: 'sfx' },
      { id: privateClip, name: 'unselected', assetId: id(9), startMs: 100, endMs: 142, role: 'sfx' },
      { id: mutedClip, name: 'selected but muted', assetId: id(9), startMs: 750, endMs: 792, role: 'sfx', muted: true }],
  };
  const project = ProjectSchema.parse({ ...registered, shots: [shot] });
  const input = { name: '长反应', shotId: sample.id, layerIds: [first, second], startMs: 0, endMs: 72000,
    kinds: ['expression', 'sound'] as const, audioClipIds: [clipId, mutedClip] };
  const before = JSON.stringify(project);
  const page = planEnsembleExtraction(project, input);
  expect(page.ensemble.steps).toHaveLength(48);
  expect(page.ensemble.steps.every(step => step.kind === 'expression')).toBe(true);
  expect(page.dependencies).toEqual([]);
  expect(page.receipt).toMatchObject({ pageStartMs: 0, totalSteps: 52, remaining: { steps: 4, fromMs: 4700 },
    omissions: [{ kind: 'sound', objectId: mutedClip, fromMs: 750, reason: 'muted-source' },
      { kind: 'camera-key', objectId: sample.id, fromMs: 71000, reason: 'unportable-key' }],
  });
  const firstMark = page.receipt.provenance[0]!;
  const lastInFirst = page.receipt.provenance[47]!;
  expect(firstMark).toMatchObject({ ordinal: 0, source: { objectId: expressions[0]!.id } });
  expect(lastInFirst).toMatchObject({ ordinal: 47, atMs: 4700, source: { objectId: expressions[47]!.id } });
  const continuation = page.receipt.remaining!.continuation;
  expect(() => planEnsembleExtraction(project, { ...input, continuation: { ...continuation, offset: 47 } }))
    .toThrow('不是该来源的精确分批边界');
  const saved = extractEnsembleRecipe(project, { ...input, expectedSourceHash: page.receipt.sourceHash });
  expect(saved.project.shots).toEqual(project.shots);
  expect(JSON.stringify(project)).toBe(before);
  const draft = ProjectSchema.parse(JSON.parse(JSON.stringify(saved.project)));
  const resumed = planEnsembleExtraction(draft, { ...input, continuation });
  expect(resumed.receipt.provenance[0]).toMatchObject({ ordinal: 48, atMs: 4700, source: { objectId: expressions[48]!.id } });
  expect(resumed.receipt.remaining).toMatchObject({ steps: 1, fromMs: 71500 });
  expect(resumed.ensemble.steps.map(step => step.offsetMs)).toEqual([0, 200, 300]);
  const last = extractEnsembleRecipe(draft, { ...input, name: '最后声音', continuation: resumed.receipt.remaining!.continuation });
  expect(last.receipt).toMatchObject({ pageStartMs: 71500, remaining: null,
    provenance: [{ ordinal: 51, atMs: 71500, source: { objectId: clipId } }] });
  expect(last.dependencies).toEqual([{ assetId: id(9), name: 'Tap' }]);
  expect(last.ensemble.steps).toMatchObject([{ kind: 'sound', offsetMs: 0 }]);
  expect(last.project.shots).toEqual(project.shots);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(last.project)));
  const replay = applyEnsembleRecipe(reopened, { shotId: sample.id, recipeId: last.recipeId, startMs: 800,
    slotBindings: { 'actor-1': first, 'actor-2': second }, tempo: 1, spacing: 1, strength: 1 });
  expect(replay.steps).toMatchObject([{ kind: 'sound', status: 'applied' }]);
  expect(replay.project.shots[0]!.camera).toEqual(shot.camera);
  const snappedStart = snapToFrame(800, project.fps);
  expect(replay.project.shots[0]!.audioClips.filter(clip => clip.id !== clipId && clip.id !== privateClip && clip.id !== mutedClip)
    .map(clip => [clip.startMs, clip.endMs])).toEqual([[snappedStart, snapToFrame(snappedStart + 100, project.fps)]]);
  const changed = ProjectSchema.parse({ ...project, shots: [{ ...shot,
    camera: { ...shot.camera, keys: [{ ...shot.camera.keys[0]!, zoom: 2 }] } }] });
  expect(() => planEnsembleExtraction(changed, { ...input, continuation })).toThrow('来源或提取条件已变化');
  expect(() => planEnsembleExtraction(project, { ...input, kinds: ['sound'], audioClipIds: [] }))
    .toThrow('没有可提取并保存的步骤');
});

it('expires a planned selected Action when its same-name native placement or referenced animation changes', () => {
  const { registered, run, actors } = setup();
  const source = applyEnsembleRecipe(registered, run).project;
  const input = { name: '只提动作', shotId: IDS.shot, layerIds: [IDS.layerChar, actors[0]!.layerId],
    startMs: 0, endMs: 1100, kinds: ['action'] as const };
  const plan = planEnsembleExtraction(source, input);
  expect(plan.ensemble.steps).toHaveLength(2);
  const changedAction = ProjectSchema.parse({ ...source, characters: source.characters.map(actor => actor.id !== IDS.character ? actor : {
    ...actor, actions: actor.actions?.map(action => action.id === id(12) && 'placement' in action ?
      { ...action, placement: { ...action.placement, offsetX: 19 } } : action),
  }) });
  const changedAnimation = ProjectSchema.parse({ ...source, animations: source.animations.map(animation => animation.id !== IDS.animation ||
    !('frames' in animation) ? animation : { ...animation, source: { ...animation.source, sha256: 'f'.repeat(64) } }) });
  for (const changed of [changedAction, changedAnimation]) {
    expect(changed.shots).toEqual(source.shots);
    expect(planEnsembleExtraction(changed, input).ensemble.steps.map(step => ({ ...step, id: undefined })))
      .toEqual(plan.ensemble.steps.map(step => ({ ...step, id: undefined })));
    expect(() => extractEnsembleRecipe(changed, { ...input, expectedSourceHash: plan.receipt.sourceHash }))
      .toThrow('来源或提取条件已变化');
  }
});

it('never revives a silent, attenuated or short dialogue clip when saving or replaying explicit text and sound', () => {
  const { registered, actors } = setup();
  const initial = new DialogueService().createManyTimed(registered, { shotId: IDS.shot, lines: [{
    speakerLayerId: IDS.layerChar, characterId: IDS.character, text: '这句保留', startMs: 125, endMs: 375,
    durationMode: 'manual', audioAssetId: id(9), offsetMs: 25,
  }] }).project;
  const shot = initial.shots[0]!;
  const line = shot.dialogues[0]!;
  const clip = shot.audioClips.find(row => row.id === line.audioClipId)!;
  const input = { name: '带声音的对白', shotId: IDS.shot, layerIds: [IDS.layerChar, actors[0]!.layerId],
    startMs: 0, endMs: 750, kinds: ['dialogue', 'sound'] as const, audioClipIds: [clip.id] };
  const positive = planEnsembleExtraction(initial, input);
  expect(positive.ensemble.steps).toMatchObject([{ kind: 'dialogue', text: line.text, durationMs: 250,
    audioAssetId: clip.assetId, sourceOffsetMs: 25 }]);
  const variants = [{ change: { volume: 0 }, reason: 'muted-source' },
    { change: { volume: 0.7 }, reason: 'unportable-dialogue-audio' },
    { change: { endMs: 250 }, reason: 'unportable-dialogue-audio' },
    { change: { startMs: 83, endMs: 417 }, reason: 'unportable-dialogue-audio' }] as const;
  for (const variant of variants) {
    const source = ProjectSchema.parse({ ...initial, shots: [{ ...shot, audioClips: shot.audioClips.map(row =>
      row.id === clip.id ? { ...row, ...variant.change } : row) }] });
    const extracted = extractEnsembleRecipe(source, input);
    expect(extracted.project.shots).toEqual(source.shots);
    expect(extracted.ensemble.steps).toMatchObject([{ kind: 'dialogue', text: line.text }]);
    expect(extracted.ensemble.steps[0]).not.toHaveProperty('audioAssetId', clip.assetId);
    expect(extracted.dependencies).toEqual([]);
    expect(extracted.receipt.omissions).toMatchObject([{ kind: 'sound', objectId: clip.id, reason: variant.reason }]);
    const preview = applyEnsembleRecipe(extracted.project, { shotId: IDS.shot, recipeId: extracted.recipeId, startMs: 1250,
      slotBindings: { 'actor-1': IDS.layerChar, 'actor-2': actors[0]!.layerId }, tempo: 1, spacing: 1, strength: 1 });
    expect(preview.steps).toMatchObject([{ kind: 'dialogue', status: 'applied' }]);
    expect(preview.project.shots[0]!.audioClips).toEqual(source.shots[0]!.audioClips);
    expect(preview.project.shots[0]!.dialogues.at(-1)).toMatchObject({ text: line.text, startMs: 1375 });
  }
});

it('captures authored independent camera tail as editable keys without binding or borrowing actors', () => {
  const { registered, actors } = setup();
  const sample = registered.shots[0]!;
  const second = actors[0]!.layerId;
  const sourceKeys = [{ timeMs: 71000, centerX: 520, centerY: 300, zoom: 1.8,
    rotationDeg: 0, interpolationToNext: 'linear' as const },
  { timeMs: 71500, centerX: 620, centerY: 320, zoom: 2, rotationDeg: 12, interpolationToNext: 'step' as const }];
  const project = ProjectSchema.parse({ ...registered, shots: [{ ...sample, durationMs: 72000,
    timelineEvents: Array.from({ length: 49 }, (_, i) => ({
      id: id(900 + i), layerId: IDS.layerChar, type: 'expression', expressionId: IDS.expressionAngry,
      startMs: i * 100, endMs: i * 100 + 42,
    })), camera: { mode: 'manual', keys: sourceKeys } }] });
  const input = { name: '动作与独立运镜', shotId: sample.id, layerIds: [IDS.layerChar, second],
    startMs: 0, endMs: 72000, kinds: ['expression', 'camera'] as const };
  const first = extractEnsembleRecipe(project, input);
  const middle = extractEnsembleRecipe(first.project, { ...input, continuation: first.receipt.remaining!.continuation });
  const last = extractEnsembleRecipe(middle.project, { ...input, continuation: middle.receipt.remaining!.continuation });
  expect(last.receipt).toMatchObject({ pageStartMs: 71000, remaining: null, omittedCount: 0,
    provenance: [{ ordinal: 49, source: { kind: 'camera-key', fromMs: 71000 } },
      { ordinal: 50, source: { kind: 'camera-key', fromMs: 71500 } }] });
  expect(last.project.shots).toEqual(project.shots);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(last.project)));
  const target = { ...reopened.shots[0]!, camera: undefined, timelineEvents: [], audioClips: [] };
  const result = applyEnsembleRecipe({ ...reopened, shots: [target] }, { shotId: sample.id, recipeId: last.recipeId,
    startMs: 1000, slotBindings: {} });
  expect(result.applied).toBe(2);
  expect(result.project.shots[0]!.camera?.keys).toEqual(sourceKeys.map((key, i) => ({ ...key, timeMs: 1000 + i * 500 })));
  expect(result.project.shots[0]!.layers).toEqual(target.layers);
  expect(result.project.shots[0]!.timelineEvents).toEqual([]);
  expect(result.project.shots[0]!.audioClips).toEqual([]);
});

it('extracts a manually selected pause without source appearance/audio/camera and inserts only selected actor timing', () => {
  const { registered, actors } = setup();
  const source = registered.shots[0]!;
  const actorId = IDS.layerChar, otherId = actors[0]!.layerId;
  const input = { name: '只借停顿', shotId: source.id, layerIds: [actorId, otherId],
    startMs: 0, endMs: 250, kinds: ['pause'] as const };
  const saved = extractEnsembleRecipe(registered, input);
  expect(saved.ensemble.steps.map(step => step.kind)).toEqual(['pause', 'pause']);
  expect(saved.dependencies).toEqual([]);
  expect(saved.project.shots).toEqual(registered.shots);
  const event = { id: id(980), layerId: actorId, type: 'move' as const,
    startMs: 500, endMs: 750, from: { x: 300, y: 300 }, to: { x: 400, y: 300 }, easing: 'linear' as const };
  const target = { ...source, timelineEvents: [event, { ...event, id: id(981), layerId: otherId }] };
  const replay = applyEnsembleRecipe({ ...saved.project, shots: [target] }, {
    shotId: source.id, recipeId: saved.recipeId, startMs: 500, slotBindings: { 'actor-1': actorId } });
  expect(replay.steps.map(step => step.status), JSON.stringify(replay.steps)).toEqual(['applied', 'skipped']);
  expect(replay.project.shots[0]!.timelineEvents).toEqual([{ ...event, startMs: 750, endMs: 1000 }, target.timelineEvents[1]]);
  expect(replay.project.shots[0]!.layers).toEqual(target.layers);
  expect(replay.project.shots[0]!.camera).toEqual(target.camera);
  expect(replay.project.shots[0]!.audioClips).toEqual(target.audioClips);
});

it('extracts the source body pose as independently editable native keys on a compatible actor', () => {
  const fixture = buildBoneFixture(2);
  const destination = new LayerService().createFromAdaptiveCharacter(fixture.project, fixture.shotId, fixture.characterId, { x: 850, y: 450 });
  const poseTime = 500, partId = fixture.partIds[0]!;
  const address = { shotId: fixture.shotId, layerId: fixture.layerId, partId, timeMs: poseTime, autoKey: true, editScope: 'instance' as const };
  const source = new CharacterMotionService().apply(destination.project, address, { 'transform.rotationDeg': 24 });
  const input = { name: '独立姿势', shotId: fixture.shotId, layerIds: [fixture.layerId, destination.layer.id],
    startMs: poseTime, endMs: 1000, kinds: ['pose'] as const };
  const lockedSource = ProjectSchema.parse({ ...source, shots: source.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === fixture.layerId ? { ...layer, locked: true } : layer),
  })) });
  const single = extractEnsembleRecipe(lockedSource, { ...input, layerIds: [fixture.layerId] });
  expect(single.ensemble.roles).toHaveLength(1);
  expect(single.ensemble.steps).toMatchObject([{ kind: 'pose', slot: 'actor-1' }]);
  const singleReplay = applyEnsembleRecipe(single.project, { shotId: fixture.shotId, recipeId: single.recipeId,
    startMs: 1000, slotBindings: { 'actor-1': destination.layer.id } });
  expect(singleReplay.applied).toBe(1);
  const extracted = extractEnsembleRecipe(lockedSource, input);
  expect(extracted.ensemble.steps.map(step => step.kind)).toEqual(['pose', 'pose']);
  expect(extracted.project.characters).toEqual(source.characters);
  expect(extracted.project.shots).toEqual(lockedSource.shots);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(extracted.project)));
  const trial = applyEnsembleRecipe(reopened, { shotId: fixture.shotId, recipeId: extracted.recipeId,
    startMs: 1000, slotBindings: { 'actor-1': destination.layer.id } });
  expect(trial.steps.map(step => step.status), JSON.stringify(trial.steps)).toEqual(['applied', 'skipped']);
  expect(trial.project.characters).toEqual(source.characters);
  expect(trial.project.shots[0]!.layers.find(row => row.id === fixture.layerId)).toEqual(lockedSource.shots[0]!.layers.find(row => row.id === fixture.layerId));
  const copied = trial.project.shots[0]!.layers.find(row => row.id === destination.layer.id)!;
  expect(copied.shotMotion!.tracks.some(track => track.target.kind === 'character-part' && track.target.partId === partId &&
    track.property === 'transform.rotationDeg' && track.keys.some(key => key.timeMs === 1000 && Math.abs(key.value - 24) < 1e-6))).toBe(true);
});

it('extracts independently authored camera and actor posture on a single-actor source without expanding interaction or empty recipes', () => {
  const { registered } = setup();
  const sample = registered.shots[0]!;
  const camera = { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 520, centerY: 300, zoom: 1.8,
    rotationDeg: 0, interpolationToNext: 'linear' as const }] };
  const source = ProjectSchema.parse({ ...registered, shots: [{ ...sample, layers: sample.layers.filter(layer =>
    layer.source.kind !== 'character' || layer.id === IDS.layerChar), camera, timelineEvents: [], dialogues: [], audioClips: [] }] });
  const base = { name: '独立素材', shotId: sample.id, startMs: 0, endMs: 250 };
  const extracted = extractEnsembleRecipe(source, { ...base, layerIds: [], kinds: ['camera'] });
  expect(extracted.ensemble.roles).toEqual([]);
  expect(extracted.ensemble.steps).toMatchObject([{ kind: 'camera-key', slot: 'camera' }]);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(extracted.project)));
  const target = { ...reopened.shots[0]!, camera: undefined };
  const replay = applyEnsembleRecipe({ ...reopened, shots: [target] }, { shotId: sample.id, recipeId: extracted.recipeId, startMs: 500, slotBindings: {} });
  expect(replay.applied).toBe(1);
  expect(replay.project.shots[0]!.camera?.keys).toEqual(camera.keys.map(key => ({ ...key, timeMs: 500 })));
  expect(replay.project.shots[0]!.layers).toEqual(target.layers);
  const pause = extractEnsembleRecipe(source, { ...base, layerIds: [IDS.layerChar], kinds: ['pause'] });
  expect(pause.ensemble.roles).toMatchObject([{ id: 'actor-1', kind: 'actor' }]);
  expect(pause.ensemble.steps).toMatchObject([{ kind: 'pause', slot: 'actor-1' }]);
  expect(EnsembleRecipeSchema.safeParse({ ...pause.ensemble, steps: [{ id: randomUUID(), slot: 'actor-1',
    offsetMs: 0, kind: 'preset', presetId: 'move-to', durationMs: 42, relativeTarget: { x: 0, y: 0 } }] }).success).toBe(false);
  expect(EnsembleRecipeSchema.safeParse({ ...extracted.ensemble, steps: [] }).success).toBe(false);
  expect(planEnsembleExtraction(source, { ...base, layerIds: [IDS.layerChar], kinds: ['camera'] }).ensemble.roles).toEqual([]);
  expect(() => planEnsembleExtraction({ ...source, shots: [{ ...source.shots[0]!, layers: [] }] },
    { ...base, layerIds: [], kinds: ['camera'] })).toThrow();

  for (const layerIds of [[], [IDS.layerChar]]) {
    expect(() => planEnsembleExtraction(source, { ...base, layerIds })).toThrow();
    expect(() => planEnsembleExtraction(source, { ...base, layerIds, kinds: ['prop'] })).toThrow();
  }
  expect(() => planEnsembleExtraction(source, { ...base, layerIds: [], kinds: ['pause'] })).toThrow();
  expect(() => planEnsembleExtraction({ ...source, shots: [{ ...source.shots[0]!, camera: undefined }] },
    { ...base, layerIds: [], kinds: ['camera'] })).toThrow('没有可提取并保存的步骤');
});

it('extracts only the selected actor categories and independently selected sound, including the exact tail', () => {
  const { registered, run } = setup();
  const performed = applyEnsembleRecipe(registered, run).project;
  const sample = performed.shots[0]!;
  const selected = sample.timelineEvents.find(event => event.type === 'character-action' && event.layerId === IDS.layerChar);
  expect(selected).toBeDefined();
  const expressions = Array.from({ length: 50 }, (_, i) => ({
    id: id(900 + i), layerId: IDS.layerChar, type: 'expression' as const,
    expressionId: IDS.expressionAngry, startMs: 1000 + i * 100, endMs: 1042 + i * 100,
  }));
  const soundId = id(980), otherId = id(981);
  const shot = { ...sample, durationMs: 8000, timelineEvents: [selected!, ...expressions],
    effectCues: [], dialogues: [], audioClips: [
      { id: soundId, name: 'picked', role: 'bgm', assetId: id(9), startMs: 7000, endMs: 7100 },
      { id: otherId, name: 'not picked', role: 'sfx', assetId: id(9), startMs: 500, endMs: 600 },
    ] };
  const project = ProjectSchema.parse({ ...performed, shots: [shot] });
  const input = { name: '独立分类', shotId: sample.id, layerIds: [IDS.layerChar], startMs: 0, endMs: 8000,
    kinds: ['action', 'expression', 'sound'] as const, audioClipIds: [soundId] };
  const first = extractEnsembleRecipe(project, input);
  expect(first.ensemble.roles).toMatchObject([{ id: 'actor-1', kind: 'actor' }]);
  expect(first.ensemble.steps).toHaveLength(48);
  const tail = extractEnsembleRecipe(first.project, { ...input, continuation: first.receipt.remaining!.continuation });
  expect([...first.receipt.provenance, ...tail.receipt.provenance].map(row => row.source.objectId))
    .toEqual([selected!.id, ...expressions.map(row => row.id), soundId]);
  expect(tail.project.shots).toEqual(project.shots);
  expect(tail.ensemble.steps.at(-1)).toMatchObject({ kind: 'sound', slot: 'sound' });
  const sound = extractEnsembleRecipe(tail.project, { ...input, layerIds: [], kinds: ['sound'] });
  expect(sound.ensemble.roles).toEqual([]);
  expect(sound.ensemble.steps).toMatchObject([{ kind: 'sound', slot: 'sound', assetId: id(9), role: 'bgm' }]);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(sound.project)));
  const replay = applyEnsembleRecipe(reopened, { shotId: sample.id, recipeId: sound.recipeId, startMs: 0, slotBindings: {} });
  expect(replay.applied).toBe(1);
  expect(replay.project.shots[0]!.layers).toEqual(reopened.shots[0]!.layers);
  expect(replay.project.shots[0]!.audioClips).toHaveLength(3);
  expect(replay.project.shots[0]!.audioClips.find(clip => clip.id !== soundId && clip.id !== otherId))
    .toMatchObject({ role: 'bgm' });
  for (const [startMs, endMs] of [[selected!.startMs + 42, selected!.endMs], [selected!.startMs, selected!.endMs - 42]] as const) {
    const clipped = planEnsembleExtraction(project, { ...input, startMs, endMs, kinds: ['action', 'pause'] });
    expect(clipped.ensemble.steps.map(step => step.kind)).toEqual(['pause']);
    expect(clipped.receipt.omissions).toContainEqual(expect.objectContaining({
      objectId: selected!.id, reason: 'needs-target-source',
    }));
  }

  const partlyOutside = planEnsembleExtraction(project, { ...input, layerIds: [], kinds: ['sound'],
    startMs: 6000, audioClipIds: [soundId, otherId] });
  expect(partlyOutside.receipt.omissions).toEqual([{ kind: 'sound', objectId: otherId, fromMs: 500, toMs: 600,
    reason: 'outside-selection' }]);
  expect(partlyOutside.ensemble.steps).toHaveLength(1);
  expect(() => planEnsembleExtraction(project, { ...input, kinds: ['sound'], audioClipIds: [], layerIds: [] }))
    .toThrow('没有可提取');
});

it('extracts only an explicitly selected comedic beat, rebinds the visual cue and sound independently, and leaves the ninth-shot performance intact', async () => {
  const { rehearseComicPerfCue } = await import('../../src/domain/services/ComicPerfCueService');
  const { AudioClipService } = await import('../../src/domain/services/AudioClipService');
  const { registered, actors, prop, seen } = setup();
  const original = new DialogueService().createManyTimed(registered, { shotId: IDS.shot, lines: [{
    speakerLayerId: IDS.layerChar, characterId: registered.characters[0]!.id, text: '线索', startMs: 0, endMs: 1000,
    durationMode: 'manual', presentation: { autoSpeechDisabled: true },
  }] }).project;
  const line = original.shots[0]!.dialogues[0]!;
  const vis = rehearseComicPerfCue(original, IDS.shot, { cue: { dialogueId: line.id, token: '线索', offsetFrames: 2, durationFrames: 4 },
    target: { kind: 'visibility', layerId: prop, visible: false, scope: 'style' } });
  const sfx = new AudioClipService().create(vis, { shotId: IDS.shot, assetId: id(9), role: 'sfx', startMs: 500, endMs: 750 });
  const withController = new LayerService().setProceduralMotion(sfx, IDS.shot, actors[0]!.layerId, [{
    id: id(99), kind: 'spring', startMs: 500, endMs: 750, enabled: true, strength: 1,
    displacement: { x: 5, y: 0 }, cycles: 1, decay: 2,
  }]);
  const source = withController.shots[0]!;
  const begin = source.timelineEvents.find(row => row.type === 'visibility' && row.comicCue)!;
  const sourceClip = source.audioClips[0]!;
  const input = { shotId: source.id, name: '明确包袱', layerIds: [IDS.layerChar, actors[0]!.layerId, prop], startMs: 0, endMs: 1000,
    kinds: ['dialogue', 'effect', 'sound', 'preset', 'pause'] as const, audioClipIds: [sourceClip.id],
    comic: { occurrence: { kind: 'dialogue' as const, id: line.id, edge: 'start' as const }, trigger: '发现假线索', purpose: '保持心声而切换画风', proceduralIds: [id(99)], roles: [
      { layerId: IDS.layerChar, label: '知情者', knowledge: 'saw' as const },
      { layerId: actors[0]!.layerId, label: '不知情者', knowledge: 'unaware' as const },
      { layerId: prop, label: '简笔替图' }], eventIds: [begin.id], dialogueIds: [line.id], cueIds: [] },
  };
  const before = JSON.stringify(withController);
  const planned = planEnsembleExtraction(withController, input);
  expect(JSON.stringify(withController)).toEqual(before);
  const stored = extractEnsembleRecipe(withController, { ...input, expectedSourceHash: planned.receipt.sourceHash });
  expect(stored.ensemble.steps.map(row => row.kind)).toEqual(['dialogue', 'comic-visual', 'comic-controller', 'sound']);
  expect(stored.ensemble.roles.map(role => role.knowledge)).toEqual(['saw', 'unaware', undefined]);
  const duplicated = new ShotService().duplicate(stored.project, IDS.shot);
  const copied = duplicated.shots.at(-1)!;
  const target = { ...copied, layers: copied.layers.map(layer => ({ ...layer, proceduralMotion: undefined })), timelineEvents: copied.timelineEvents.filter(row => row.id === seen), dialogues: copied.dialogues, audioClips: [] };
  const destination = ProjectSchema.parse({ ...duplicated, shots: [duplicated.shots[0]!, target] });
  const roles = stored.ensemble.roles;
  const bindings = Object.fromEntries(roles.map(role => [role.id, target.layers.find(layer => layer.name === (
    role.label === '知情者' ? source.layers.find(layer => layer.id === IDS.layerChar)?.name :
    role.label === '不知情者' ? 'Alternate' : 'Parcel'))!.id]));
  const run = { shotId: target.id, recipeId: stored.recipeId, startMs: 0, slotBindings: bindings, comicTrigger: { kind: 'dialogue' as const, id: target.dialogues[0]!.id, edge: 'start' as const }, comicKnowledge: { 'actor-1': 'saw' as const, 'actor-2': 'unaware' as const } };
  const missing = applyEnsembleRecipe(destination, run);
  expect(missing.steps.find(row => row.kind === 'sound')?.status).toEqual('skipped');
  const soundStep = stored.ensemble.steps.find(row => row.kind === 'sound')!;
  const visualStep = stored.ensemble.steps.find(row => row.kind === 'comic-visual')!;
  const result = applyEnsembleRecipe(destination, { ...run, stepBindings: { [soundStep.id]: id(9), [visualStep.id]: IDS.assetChar2 } });
  expect(result.applied, JSON.stringify(result.steps)).toBe(4);
  expect(result.project.shots[0]).toEqual(source);
  expect(result.project.shots[1]!.dialogues[0]!.autoSpeechDisabled).toBe(true);
  expect(result.project.shots[1]!.timelineEvents.filter(row => row.type === 'visibility')).toHaveLength(2);
  expect(result.project.shots[1]!.audioClips).toHaveLength(1);
  const reboundController = result.project.shots[1]!.layers.find(row => row.name === 'Alternate')!.proceduralMotion![0]!;
  expect(reboundController).toMatchObject({ kind: 'spring', startMs: 500, endMs: 750, displacement: { x: 5, y: 0 } });
  expect(reboundController.id).not.toBe(id(99));
  const { planComicInstanceEdit } = await import('../../src/domain/actions/comic-instance');
  const controllerStep = stored.ensemble.steps.find(row => row.kind === 'comic-controller')!;
  const strengthEdit = planComicInstanceEdit(result.project, { shotId: target.id, instanceId: result.comicInstanceId!, stepId: controllerStep.id,
    operation: { kind: 'strength', value: 0.5 } });
  expect(strengthEdit.project.shots[1]!.layers.find(row => row.name === 'Alternate')!.proceduralMotion![0]).toEqual({ ...reboundController, strength: 0.5 });
  expect(strengthEdit.project.shots[1]!.timelineEvents).toEqual(result.project.shots[1]!.timelineEvents);
  expect(strengthEdit.project.actionRecipes).toEqual(result.project.actionRecipes);
  expect(() => applyEnsembleRecipe(destination, { ...run, shotId: source.id })).toThrow(/源镜/);
  const editor = new EditorProjectStore();
  editor.open('/tmp/comic-ensemble.pandastage', destination);
  editor.editProject(() => result.project, '采用包袱');
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  editor.undo();
  expect(editor.getSnapshot()!.project.shots).toEqual(destination.shots);
});

it('moves only an explicitly proven listener gaze to the selected native target dialogue occurrence and compatible calibrated parts', async () => {
  const { currentComicGazeOwnership, rehearseComicPerfCue } = await import('../../src/domain/services/ComicPerfCueService');
  const fixture = buildBoneFixture(), [eye, head] = fixture.partIds;
  const dialogueId = randomUUID(), assetId = randomUUID(), clipId = randomUUID();
  const project = ProjectSchema.parse({ ...fixture.project,
    characters: fixture.project.characters.map(row => row.id === fixture.characterId ? { ...row, headMotionBinding: { partIds: [head] } } : row),
    assets: [...fixture.project.assets, { id: assetId, kind: 'audio', name: '原声', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: fixture.project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] },
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
      dialogues: [{ id: dialogueId, text: '先看这边', startMs: 500, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clipId }],
      audioClips: [{ id: clipId, role: 'dialogue', assetId, startMs: 500, endMs: 1000, name: '原声', offsetMs: 0, volume: 1 }],
    })),
  });
  const source = rehearseComicPerfCue(project, IDS.shot, { listenerGaze: { dialogueId,
    listenerLayerId: fixture.layerId, targetLayerId: IDS.layerAsset, originPartId: head!, eyePartId: eye!,
    knowledge: 'heard', holdFrames: 4, travel: 6, mode: 'pause-two',
  } });
  const shot = source.shots[0]!;
  const provenance = currentComicGazeOwnership(source, shot, fixture.layerId)!;
  expect(provenance.input.mode).toBe('pause-two');
  const { observePairContinuity } = await import('../../src/main/ipc/desktop-automation-series-opening');
  const pair = [{ identityId: 'listener', layerId: fixture.layerId }, { identityId: 'peer', layerId: IDS.layerChar }];
  expect(observePairContinuity(source, shot, 500, pair).gaze[0]).toMatchObject({ status: 'unknown' });
  expect(observePairContinuity(source, shot, 625, pair).gaze[0]).toMatchObject({
    status: 'authored-gaze-receipt', target: 'other', dialogueId, basis: 'verified-authored-keys-not-perceived-line-of-sight',
  });
  expect(observePairContinuity(source, shot, 850, pair).gaze[0]).toMatchObject({ status: 'unknown' });
  const input = { shotId: IDS.shot, name: '听懂笑点', layerIds: [IDS.layerChar, fixture.layerId, IDS.layerAsset], startMs: 0, endMs: 1000,
    kinds: ['dialogue'] as const,
    comic: { occurrence: { kind: 'dialogue' as const, id: dialogueId, edge: 'start' as const }, trigger: '听到提示', purpose: '停顿后看道具',
      roles: [{ layerId: IDS.layerChar, label: '说话人' }, { layerId: fixture.layerId, label: '听者', knowledge: 'heard' as const },
        { layerId: IDS.layerAsset, label: '道具' }], gazeIds: [provenance.id], eventIds: [], dialogueIds: [dialogueId], cueIds: [] } };
  const saved = extractEnsembleRecipe(source, input);
  const gaze = saved.ensemble.steps.find(step => step.kind === 'comic-gaze')!;
  expect(gaze).toBeDefined();
  const outdated = ProjectSchema.parse({ ...source, shots: source.shots.map(row => ({ ...row, layers: row.layers.map(layer =>
    layer.id === fixture.layerId ? { ...layer, x: layer.x + 1 } : layer) })) });
  expect(planEnsembleExtraction(outdated, input).ensemble.steps.some(step => step.kind === 'comic-gaze')).toBe(false);
  const replacedBytes = ProjectSchema.parse({ ...source, assets: source.assets.map(asset => asset.id === IDS.assetChar ? { ...asset, sha256: 'b'.repeat(64) } : asset) });
  expect(currentComicGazeOwnership(replacedBytes, replacedBytes.shots[0]!, fixture.layerId)).toBeUndefined();
  expect(observePairContinuity(replacedBytes, replacedBytes.shots[0]!, 625, pair).gaze[0]).toMatchObject({ status: 'unknown' });
  expect(planEnsembleExtraction(replacedBytes, input).ensemble.steps.some(step => step.kind === 'comic-gaze')).toBe(false);
  const duplicate = new ShotService().duplicate(saved.project, IDS.shot);
  const copy = duplicate.shots.at(-1)!;
  const listener = copy.layers.find(layer => layer.source.kind === 'character' && layer.source.characterId === fixture.characterId)!;
  const speaker = copy.layers.find(layer => layer.id === copy.dialogues[0]!.speakerLayerId)!;
  const prop = copy.layers.find(layer => layer.name === shot.layers.find(old => old.id === IDS.layerAsset)?.name)!;
  const secondId = randomUUID(), secondClip = randomUUID();
  const target = { ...copy, layers: copy.layers.map(layer => layer.id === listener.id ? { ...layer, shotMotion: undefined, comicGazeOwnership: undefined } : layer),
    dialogues: [...copy.dialogues, { ...copy.dialogues[0]!, id: secondId, startMs: 1000, endMs: 1500, audioClipId: secondClip }],
    audioClips: [...copy.audioClips, { ...copy.audioClips[0]!, id: secondClip, startMs: 1000, endMs: 1500 }] };
  const destination = ProjectSchema.parse({ ...duplicate, shots: [shot, target] });
  const roles = Object.fromEntries(saved.ensemble.roles.map(role => [role.id, role.label === '说话人' ? speaker.id : role.label === '听者' ? listener.id : prop.id]));
  const gazeSlot = gaze.slot;
  const run = { shotId: target.id, recipeId: saved.recipeId, startMs: 0, slotBindings: roles,
    comicTrigger: { kind: 'dialogue' as const, id: secondId, edge: 'start' as const }, comicKnowledge: { [gazeSlot]: 'heard' as const },
    comicGazeParts: { [gaze.id]: { originPartId: head!, eyePartId: eye! } } };
  const result = applyEnsembleRecipe(destination, run);
  expect(result.applied, JSON.stringify(result.steps)).toBe(2);
  expect(result.project.shots[0]).toEqual(shot);
  expect(result.project.shots[1]!.dialogues).toEqual(target.dialogues);
  expect(result.project.shots[1]!.audioClips).toEqual(target.audioClips);
  const rebound = result.project.shots[1]!.layers.find(layer => layer.id === listener.id)!;
  expect(rebound.comicGazeOwnership?.input.dialogueId).toBe(secondId);
  expect(rebound.shotMotion?.tracks.some(track => track.keys.some(key => key.timeMs === 1083))).toBe(true);
  expect(applyEnsembleRecipe(destination, { ...run, comicGazeParts: {} }).steps.find(step => step.kind === 'comic-gaze')?.status).toBe('skipped');
});

it('uses the explicitly substituted independent sound and resets its source offset in a single-actor comic template', async () => {
  const { AudioClipService } = await import('../../src/domain/services/AudioClipService');
  const { registered, actors, seen } = setup();
  const source = new AudioClipService().create(registered, { shotId: IDS.shot, assetId: id(9), role: 'sfx', startMs: 1500, endMs: 1700, offsetMs: 300 });
  const sourceShot = source.shots[0]!;
  const clip = sourceShot.audioClips.at(-1)!;
  const withReplacement = ProjectSchema.parse({ ...source, assets: [...source.assets, { id: id(98), name: '另一个拟音',
    kind: 'audio', relativePath: 'other.wav', durationMs: 800, mimeType: 'audio/wav', sha256: 'a'.repeat(64) }] });
  const extracted = extractEnsembleRecipe(withReplacement, { shotId: IDS.shot, name: '单人响点', layerIds: [actors[1]!.layerId], startMs: 1400, endMs: 1800,
    audioClipIds: [clip.id], kinds: ['sound'], comic: { occurrence: { kind: 'event', id: seen, edge: 'start' }, trigger: '移动', purpose: '响点',
      roles: [{ layerId: actors[1]!.layerId, label: '移动者' }], eventIds: [], dialogueIds: [], cueIds: [] } });
  const copy = new ShotService().duplicate(extracted.project, IDS.shot);
  const scene = copy.shots.at(-1)!;
  const target = { ...scene, audioClips: [] };
  const destination = ProjectSchema.parse({ ...copy, shots: [sourceShot, target] });
  const actor = target.layers.find(layer => layer.name === 'Alternate')!;
  const event = target.timelineEvents.find(row => row.layerId === actor.id)!;
  const step = extracted.ensemble.steps.find(row => row.kind === 'sound')!;
  expect(step.slot).toBe('sound');
  const run = { shotId: target.id, recipeId: extracted.recipeId, startMs: 0, slotBindings: { 'actor-1': actor.id },
    comicTrigger: { kind: 'event' as const, id: event.id, edge: 'start' as const } };
  expect(applyEnsembleRecipe(destination, run).applied).toBe(0);
  const applied = applyEnsembleRecipe(destination, { ...run, stepBindings: { [step.id]: id(98) } });
  expect(applied.applied, JSON.stringify(applied.steps)).toBe(1);
  expect(applied.project.shots[1]!.audioClips[0]).toMatchObject({ assetId: id(98), offsetMs: 0 });
  expect(applied.project.shots[0]).toEqual(sourceShot);
});

it('preserves two independent same-clock cue drivers and binds only the explicitly selected trigger cue to the target occurrence', async () => {
  const { AudioClipService } = await import('../../src/domain/services/AudioClipService');
  const { bindEffectCue } = await import('../../src/domain/services/EffectCueService');
  const { registered, actors, seen } = setup();
  const service = new AudioClipService();
  let project = service.create(registered, { shotId: IDS.shot, assetId: id(9), role: 'sfx', startMs: 1450, endMs: 1650 });
  project = service.create(project, { shotId: IDS.shot, assetId: id(9), role: 'sfx', startMs: 1500, endMs: 1650 });
  const [first, second] = project.shots[0]!.audioClips;
  const marker = setEffectMarker(project, IDS.shot, { name: '另一个断点', timeMs: 1400 });
  const cueA = bindEffectCue(marker.project, IDS.shot, { name: '实际触发', driver: { kind: 'event', id: seen, edge: 'start' },
    layerIds: [], eventIds: [], audioClipIds: [first!.id] });
  const cueB = bindEffectCue(cueA.project, IDS.shot, { name: '同钟独立触发', driver: { kind: 'marker', id: marker.marker.id },
    layerIds: [], eventIds: [], audioClipIds: [second!.id] });
  const source = cueB.project.shots[0]!;
  const [a, b] = source.effectCues!;
  const extracted = extractEnsembleRecipe(cueB.project, { shotId: IDS.shot, name: '同钟不同驱动', layerIds: [actors[1]!.layerId],
    startMs: 1400, endMs: 1800, kinds: ['sound'], audioClipIds: [first!.id, second!.id], comic: {
      occurrence: { kind: 'cue', id: a!.id }, trigger: '移动时的响点', purpose: '两处独立声音',
      roles: [{ layerId: actors[1]!.layerId, label: '移动者' }], eventIds: [], dialogueIds: [], cueIds: [a!.id, b!.id],
    } });
  expect(extracted.ensemble.markers.map(item => item.comicSourceCue?.id)).toEqual([a!.id, b!.id]);
  const copied = new ShotService().duplicate(extracted.project, IDS.shot);
  const target = copied.shots.at(-1)!;
  const targetA = target.effectCues!.find(row => row.name === '实际触发')!;
  const actor = target.layers.find(layer => layer.name === 'Alternate')!;
  const bindings = Object.fromEntries(extracted.ensemble.steps.map(row => [row.id, id(9)]));
  const result = applyEnsembleRecipe(copied, { shotId: target.id, recipeId: extracted.recipeId, startMs: 0,
    slotBindings: { 'actor-1': actor.id }, comicTrigger: { kind: 'cue', id: targetA.id }, stepBindings: bindings });
  expect(result.applied, JSON.stringify(result.steps)).toBe(2);
  const additional = result.project.shots.at(-1)!.effectCues!.filter(row => !target.effectCues!.some(old => old.id === row.id));
  expect(additional.find(row => row.name === '实际触发')?.driver).toEqual(targetA.driver);
  expect(additional.find(row => row.name === '同钟独立触发')?.driver.kind).toBe('marker');
  expect(additional.find(row => row.name === '同钟独立触发')?.driver).not.toEqual(targetA.driver);
  expect(result.project.shots[0]).toEqual(source);
});

it('edits only the third applied gag beat and its exact linked sound, preserving earlier beats, target face and template with one undo', async () => {
  const { AudioClipService } = await import('../../src/domain/services/AudioClipService');
  const { bindEffectCue } = await import('../../src/domain/services/EffectCueService');
  const { upsertCharacterActionEvent } = await import('../../src/domain/services/CharacterActionEventService');
  const { planComicInstanceEdit } = await import('../../src/domain/actions/comic-instance');
  const { registered, actors, seen } = setup();
  const eventIds = [id(70), id(71), id(72)];
  let project = registered;
  for (const [index, eventId] of eventIds.entries()) project = upsertCharacterActionEvent(project, IDS.shot, IDS.layerChar, {
    actionId: id(12), startMs: 500 * index, endMs: 500 * index + 250,
  }, () => eventId);
  project = new AudioClipService().create(project, { shotId: IDS.shot, assetId: id(9), role: 'sfx', startMs: 1083, endMs: 1167 });
  const clip = project.shots[0]!.audioClips[0]!;
  const marked = setEffectMarker(project, IDS.shot, { name: '第三拍', timeMs: 1000 });
  const linked = bindEffectCue(marked.project, IDS.shot, { name: '第三拍拟音', driver: { kind: 'marker', id: marked.marker.id },
    layerIds: [], eventIds: [eventIds[2]!], audioClipIds: [clip.id] });
  const source = linked.project.shots[0]!;
  const extraction = extractEnsembleRecipe(linked.project, { shotId: IDS.shot, name: '三拍包袱', layerIds: [IDS.layerChar, actors[1]!.layerId],
    startMs: 0, endMs: 1800, kinds: ['action', 'sound'], audioClipIds: [clip.id], comic: {
      occurrence: { kind: 'event', id: seen, edge: 'start' }, trigger: '围观移动', purpose: '第三拍打破节奏',
      roles: [{ layerId: IDS.layerChar, label: '执行者' }, { layerId: actors[1]!.layerId, label: '围观者' }],
      eventIds, dialogueIds: [], cueIds: [linked.cue.id],
    } });
  const duplicate = new ShotService().duplicate(extraction.project, IDS.shot);
  const copied = duplicate.shots.at(-1)!;
  const leader = copied.layers.find(layer => layer.name === source.layers.find(row => row.id === IDS.layerChar)?.name)!;
  const witness = copied.layers.find(layer => layer.name === 'Alternate')!;
  const driver = copied.timelineEvents.find(row => row.layerId === witness.id && row.type === 'move')!;
  const face = { id: id(73), type: 'expression' as const, layerId: leader.id, expressionId: IDS.expressionAngry,
    startMs: 1300, endMs: 1300 };
  const target = { ...copied, timelineEvents: [driver, face], audioClips: [], effectCues: [], timelineMarkers: [] };
  const destination = ProjectSchema.parse({ ...duplicate, shots: [source, target] });
  const bindings = Object.fromEntries(extraction.ensemble.steps.map(step => [step.id, step.kind === 'sound' ? id(9) : id(12)]));
  const run = applyEnsembleRecipe(destination, { recipeId: extraction.recipeId, shotId: target.id, startMs: 0,
    slotBindings: { 'actor-1': leader.id, 'actor-2': witness.id },
    comicTrigger: { kind: 'event', id: driver.id, edge: 'start' }, stepBindings: bindings });
  expect(run.applied, JSON.stringify(run.steps)).toBe(4);
  const applied = run.project;
  const instance = applied.shots[1]!.timelineMarkers!.find(row => row.id === run.comicInstanceId)!.comicInstance!;
  const third = instance.members.find(row => row.kind === 'action' && row.timeMs === 1000)!;
  const selectedSound = instance.members.find(row => row.kind === 'sound')!;
  expect(third.cueId).toBe(selectedSound.cueId);
  const request = { shotId: target.id, instanceId: run.comicInstanceId!, stepId: third.stepId,
    operation: { kind: 'pause' as const, deltaFrames: 6 } };
  const firstStep = extraction.ensemble.steps.find(row => row.kind === 'action' && row.offsetMs === 0 && !row.syncId)!;
  const thirdStep = extraction.ensemble.steps.find(row => row.id === third.stepId)!;
  const soundStep = extraction.ensemble.steps.find(row => row.kind === 'sound')!;
  const anotherSoundId = id(74);
  const ambiguousTemplate = saveActionRecipe(destination, { name: '一组两拍与两个独立拟音', steps: [], ensemble: {
    ...extraction.ensemble, steps: [...extraction.ensemble.steps.map(row => row.id === firstStep.id
      ? { ...row, syncId: thirdStep.syncId, offsetMs: -1000 } : row), { ...soundStep, id: anotherSoundId, offsetMs: -917 }],
  } });
  const ambiguousRun = applyEnsembleRecipe(ambiguousTemplate, { recipeId: ambiguousTemplate.actionRecipes!.at(-1)!.id,
    shotId: target.id, startMs: 0, slotBindings: { 'actor-1': leader.id, 'actor-2': witness.id },
    comicTrigger: { kind: 'event', id: driver.id, edge: 'start' }, stepBindings: { ...bindings, [anotherSoundId]: id(9) } });
  expect(ambiguousRun.applied, JSON.stringify(ambiguousRun.steps)).toBe(5);
  const mixed = ambiguousRun.project.shots[1]!.timelineMarkers!.find(row => row.id === ambiguousRun.comicInstanceId)!.comicInstance!;
  const mixedThird = mixed.members.find(row => row.stepId === third.stepId)!;
  expect(mixed.members.filter(row => row.cueId === mixedThird.cueId && row.kind === 'sound')).toHaveLength(2);
  expect(mixed.members.filter(row => row.cueId === mixedThird.cueId && row.kind === 'action')).toHaveLength(2);
  const mixedBefore = JSON.stringify(ambiguousRun.project);
  expect(() => planComicInstanceEdit(ambiguousRun.project, { ...request, instanceId: ambiguousRun.comicInstanceId! })).toThrow(/多个表演拍/);
  expect(JSON.stringify(ambiguousRun.project)).toBe(mixedBefore);
  const before = JSON.stringify(applied);
  const preview = planComicInstanceEdit(applied, request);
  expect(JSON.stringify(applied)).toBe(before);
  expect(preview.memberIds.sort()).toEqual([third.stepId, selectedSound.stepId].sort());
  const changed = preview.project.shots[1]!;
  expect(changed.timelineEvents.filter(row => row.type === 'character-action').map(row => row.startMs)).toEqual([0, 500, 1250]);
  expect(changed.audioClips[0]!.startMs - 1250).toBe(applied.shots[1]!.audioClips[0]!.startMs - 1000);
  expect(changed.timelineEvents.find(row => row.id === face.id)).toEqual(applied.shots[1]!.timelineEvents.find(row => row.id === face.id));
  expect(preview.project.shots[0]).toEqual(source);
  expect(preview.project.actionRecipes).toEqual(applied.actionRecipes);
  const repeated = planComicInstanceEdit(preview.project, { ...request, operation: { kind: 'duration', frames: 5 } });
  expect(repeated.project.shots[1]!.timelineEvents.find(row => row.id === third.eventIds[0])?.endMs).toBe(1458);
  const stale = ProjectSchema.parse({ ...applied, shots: applied.shots.map(row => row.id !== target.id ? row : {
    ...row, audioClips: row.audioClips.map(sound => ({ ...sound, volume: 0.4 })),
  }) });
  expect(() => planComicInstanceEdit(stale, request)).toThrow(/手修/);
  const approved = ProjectSchema.parse({ ...applied, shotFinals: [{ shotId: target.id, shot: 'a'.repeat(64), assets: 'a'.repeat(64),
    cast: 'a'.repeat(64), dialogue: 'a'.repeat(64), scene: 'a'.repeat(64) }] });
  expect(() => planComicInstanceEdit(approved, request)).toThrow(/定稿/);
  const editor = new EditorProjectStore(); editor.open('/tmp/comic-instance.pandastage', applied);
  editor.editProject(() => preview.project, '只改第三拍');
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project.shots).toEqual(applied.shots);
});
