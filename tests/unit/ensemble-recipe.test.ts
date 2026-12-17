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
