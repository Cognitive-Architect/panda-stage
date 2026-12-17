import { expect, it } from 'vitest';
import { CharacterBoneService, CharacterVectorSkinService, ProjectSchema, autoVectorSkinInfluences,
  setNativeGraphicDrawing, type FlaGraphicDefinition } from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import {
  buildVectorSkinFixture, evaluateVectorSkinVisual, VECTOR_SKIN_BONE_A_ID, VECTOR_SKIN_BONE_B_ID,
  VECTOR_SKIN_DEFINITION_ID, withVectorSkinClip,
} from '../helpers/vectorSkinFixtures';

const THIRD = 'a3000000-0000-4000-8000-000000000003';
const SKIN = 'a4000000-0000-4000-8000-000000000003';
const service = new CharacterVectorSkinService({ createId: () => SKIN });

function setup() {
  const fixture = buildVectorSkinFixture();
  const project = ProjectSchema.parse({ ...fixture.project, characters: fixture.project.characters.map(character =>
    character.id === fixture.characterId && character.mode === 'adaptive-parts' ? { ...character,
      bones: [...character.bones!, { id: THIRD, name: '肘辅助', parentBoneId: VECTOR_SKIN_BONE_A_ID,
        restLocal: { x: 0, y: 20, rotationDeg: 0 }, length: 100 }],
    } : character) });
  const skinned = service.create(project, fixture.characterId, {
    partId: fixture.sleevePartId, boneIds: [VECTOR_SKIN_BONE_A_ID, VECTOR_SKIN_BONE_B_ID, THIRD],
  });
  return { fixture, skinned };
}

it('keeps the legacy two-weight default and supports three normalized influences in a multi-bone bind', () => {
  const segments = [VECTOR_SKIN_BONE_A_ID, VECTOR_SKIN_BONE_B_ID, THIRD]
    .map(boneId => ({ boneId, head: { x: 0, y: 0 }, tail: { x: 80, y: 0 } }));
  const position = { x: 40, y: 10 };
  expect(autoVectorSkinInfluences(segments, position)).toHaveLength(2);
  const after = autoVectorSkinInfluences(segments, position, 4);
  expect(after).toHaveLength(3);
  expect(after.reduce((total, row) => total + row.weight, 0)).toBeCloseTo(1, 14);
});

it('brushes the elbow locally, rebinding only that area while retaining a hand-tuned wrist after reopen', () => {
  const { fixture, skinned } = setup();
  const brush = service.brushSource(skinned, fixture.characterId, SKIN);
  const elbow = brush.anchors.find(anchor => anchor.legacyKey === '0:0:2')!;
  const wrist = brush.anchors.find(anchor => anchor.legacyKey === '0:0:3')!;
  const originalWrist = service.paint(skinned, fixture.characterId, SKIN, {
    points: [wrist.point], radius: 2, strength: 1, mode: 'add', boneId: VECTOR_SKIN_BONE_A_ID,
  }).project;
  const editor = new EditorProjectStore();
  editor.open('/tmp/vector-elbow.pandastage', originalWrist);
  const painted = editor.editProject(current => service.paint(current, fixture.characterId, SKIN, {
    points: [elbow.point], radius: 2, strength: 1, mode: 'add', boneId: THIRD,
  }).project, 'Brush elbow');
  const paintedMap = service.brushSource(painted, fixture.characterId, SKIN).overrides;
  expect(paintedMap.get(elbow.key)).toEqual([{ boneId: THIRD, weight: 1 }]);
  expect(paintedMap.get(wrist.key)).toEqual([{ boneId: VECTOR_SKIN_BONE_A_ID, weight: 1 }]);
  expect(editor.undo()).toBe(true);
  expect(service.brushSource(editor.getSnapshot()!.project, fixture.characterId, SKIN).overrides.has(elbow.key)).toBe(false);
  expect(editor.redo()).toBe(true);
  const rebound = service.paint(editor.getSnapshot()!.project, fixture.characterId, SKIN, {
    points: [elbow.point], radius: 2, strength: 1, mode: 'local-rebind',
  }).project;
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(rebound)));
  const result = service.brushSource(reopened, fixture.characterId, SKIN);
  expect(result.overrides.get(wrist.key)).toEqual(paintedMap.get(wrist.key));
  expect(result.overrides.get(elbow.key)!.length).toBeGreaterThan(1);
  expect(result.overrides.get(elbow.key)!.reduce((sum, weight) => sum + weight.weight, 0)).toBeCloseTo(1);
});

it('keeps manual anchor correspondence after inserting a point and deforms a handle with the final third-bone pose', () => {
  const { fixture, skinned } = setup();
  const brush = service.brushSource(skinned, fixture.characterId, SKIN);
  const wrist = brush.anchors.find(anchor => anchor.legacyKey === '0:0:3')!;
  const untouched = brush.anchors.find(anchor => anchor.legacyKey === '0:0:4')!;
  const first = service.paint(skinned, fixture.characterId, SKIN, { points: [wrist.point], radius: 2, strength: 1, mode: 'add', boneId: THIRD }).project;
  const marked = service.paint(first, fixture.characterId, SKIN, { points: [untouched.point], radius: 2, strength: 1, mode: 'unbound' }).project;
  const posed = new CharacterBoneService().applyBonePose(withVectorSkinClip(marked, fixture), {
    shotId: fixture.shotId, layerId: fixture.layerId, boneId: THIRD, timeMs: 1_000,
  }, { 'transform.rotationDeg': 32 });
  const sampled = evaluateVectorSkinVisual(posed, fixture, 1_000).sleeveRegion;
  const before = fixture.region.contours[0]!.commands;
  expect(sampled.contours[0]!.commands[3]).not.toEqual(before[3]);
  expect(sampled.contours[0]!.commands[4]).toEqual(before[4]);
  const coords = structuredClone(fixture.region.contours);
  coords[0]!.commands.splice(1, 0, { type: 'L', x: 45, y: 0 });
  const definition = posed.animations.find(row => row.id === VECTOR_SKIN_DEFINITION_ID) as FlaGraphicDefinition;
  const edited = setNativeGraphicDrawing(posed, { animationId: definition.id, frameOrdinal: 0, nodePath: ['sleeve'],
    geometryOnly: true, drawing: { geometry: { kind: 'pen', contours: coords }, fill: '#33aa66', stroke: null, opacity: 1 },
  }).project;
  const remapped = service.brushSource(edited, fixture.characterId, SKIN);
  const sameWrist = remapped.anchors.find(anchor => anchor.address.rest.x === wrist.address.rest.x &&
    anchor.address.rest.y === wrist.address.rest.y && anchor.address.lane === wrist.address.lane)!;
  expect(sameWrist.key).not.toBe(wrist.key);
  expect(remapped.overrides.get(sameWrist.key)).toEqual([{ boneId: THIRD, weight: 1 }]);
});

it('smooths from adjacent anchors without rewriting the wrist, and applies an exact 0.25 share', () => {
  const { fixture, skinned } = setup();
  const anchors = service.brushSource(skinned, fixture.characterId, SKIN).anchors;
  const at = (index: number) => anchors.find(row => row.legacyKey === `0:0:${index}`)!;
  const tune = (project: typeof skinned, anchorKey: string, boneId: string, weight: number) =>
    service.setAnchorWeight(project, fixture.characterId, SKIN, { anchorKey, boneId, weight }).project;
  let project = tune(tune(skinned, at(1).key, VECTOR_SKIN_BONE_A_ID, 1), at(3).key, VECTOR_SKIN_BONE_A_ID, 1);
  project = tune(project, at(2).key, THIRD, 1);
  const smoothed = service.paint(project, fixture.characterId, SKIN, {
    points: [at(2).point], radius: 2, strength: 0.5, mode: 'smooth',
  });
  // Fill and stroke each carry their own nearby anchor at the elbow.
  expect(smoothed.changedAnchors).toBeGreaterThan(0);
  const inspect = (p: typeof skinned, index: number) => service.brushSource(p, fixture.characterId, SKIN).overrides.get(at(index).key)!;
  expect(inspect(smoothed.project, 2)).toEqual(expect.arrayContaining([
    { boneId: THIRD, weight: 0.5 }, { boneId: VECTOR_SKIN_BONE_A_ID, weight: 0.5 },
  ]));
  const exact = ProjectSchema.parse(JSON.parse(JSON.stringify(tune(smoothed.project, at(2).key, THIRD, 0.25))));
  expect(inspect(exact, 2)).toEqual(expect.arrayContaining([
    { boneId: THIRD, weight: 0.25 }, { boneId: VECTOR_SKIN_BONE_A_ID, weight: 0.75 },
  ]));
  expect(inspect(exact, 3)).toEqual(inspect(project, 3));
});

it('keeps both coincident ellipse endpoints assigned after reopening and remeshing, with no seam when the elbow bends', () => {
  const { fixture, skinned } = setup();
  const address = { animationId: VECTOR_SKIN_DEFINITION_ID, frameOrdinal: 0, nodePath: ['sleeve'] };
  const ellipse = setNativeGraphicDrawing(skinned, { ...address, drawing: {
    geometry: { kind: 'ellipse', x: 10, y: 5, width: 100, height: 60 }, fill: '#33aa66', stroke: null, opacity: 1,
  } }).project;
  const source = service.brushSource(ellipse, fixture.characterId, SKIN);
  const first = source.anchors.find(row => row.legacyKey === '0:0:0')!;
  const last = source.anchors.find(row => row.key === first.seamPeerKey)!;
  expect(last.point).toEqual(first.point);
  const written = service.setAnchorWeight(ellipse, fixture.characterId, SKIN, { anchorKey: first.key, boneId: THIRD, weight: 1 });
  expect(written.changedAnchors).toBe(2);
  const authored = written.project.animations.find(row => row.id === VECTOR_SKIN_DEFINITION_ID) as FlaGraphicDefinition;
  const region = authored.flaGraphicSharedShapeOverrides!['0']![JSON.stringify(address.nodePath)]!.regions[0]!;
  const contours = structuredClone(region.contours);
  contours[0]!.commands.splice(1, 0, { type: 'L', x: 110, y: 45 });
  const inserted = setNativeGraphicDrawing(written.project, { ...address, geometryOnly: true, drawing: {
    geometry: { kind: 'pen', contours }, fill: '#33aa66', stroke: null, opacity: 1,
  } }).project;
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(inserted)));
  const remapped = service.brushSource(reopened, fixture.characterId, SKIN);
  const start = remapped.anchors.find(anchor => anchor.address.anchorIndex === 0)!;
  const end = remapped.anchors.find(anchor => anchor.key === start.seamPeerKey)!;
  expect(end.key).not.toBe(last.key);
  expect(remapped.overrides.get(start.key)).toEqual([{ boneId: THIRD, weight: 1 }]);
  expect(remapped.overrides.get(end.key)).toEqual([{ boneId: THIRD, weight: 1 }]);
  const current = remapped.anchors.find(anchor => anchor.address.anchorIndex === 4)!;
  const secondEdit = service.setAnchorWeight(reopened, fixture.characterId, SKIN, { anchorKey: current.key, boneId: THIRD, weight: 0.25 });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(secondEdit.project)));
  const final = service.brushSource(saved, fixture.characterId, SKIN).overrides;
  const thirdWeight = (key: string) => final.get(key)?.find(row => row.boneId === THIRD)?.weight;
  expect([thirdWeight(start.key), thirdWeight(current.key), thirdWeight(end.key)]).toEqual([1, 0.25, 1]);
  const posed = new CharacterBoneService().applyBonePose(withVectorSkinClip(saved, fixture), {
    shotId: fixture.shotId, layerId: fixture.layerId, boneId: THIRD, timeMs: 1_000,
  }, { 'transform.rotationDeg': 32 });
  const commands = evaluateVectorSkinVisual(posed, fixture, 1_000).sleeveRegion.contours[0]!.commands;
  expect(commands[0]!.type).toBe('M');
  expect(commands.at(-2)!.type).toBe('C');
  const startPoint = commands[0]!, endPoint = commands.at(-2)!;
  if (startPoint.type !== 'M' || endPoint.type !== 'C') throw new Error('Missing closed ellipse');
  expect(endPoint.x).toBeCloseTo(startPoint.x);
  expect(endPoint.y).toBeCloseTo(startPoint.y);
});
