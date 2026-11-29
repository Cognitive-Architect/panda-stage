import { afterEach, describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterService,
  CharacterVectorSkinService,
  ProjectSchema,
  characterBoneProtectedPartIds,
  evaluateShotAtTime,
  resolveLayerVisualParts,
  type AdaptivePartsCharacter,
  type CharacterPart,
  type FlaEditableShapeRegion,
  type LayerVisualPart,
  type LayerVisualParts,
  type Project,
} from '../../src/domain';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import {
  VECTOR_SKIN_BONE_A_ID,
  VECTOR_SKIN_BONE_B_ID,
  buildVectorSkinFixture,
  withVectorSkinClip,
  type VectorSkinFixture,
} from '../helpers/vectorSkinFixtures';

/**
 * Issue #1510 U6 — a vector skin authored before a Part is marked face/mouth or
 * head-follow must stay stored but stop deforming the protected Part. The
 * formal visual evaluation re-reads `characterBoneProtectedPartIds` every frame;
 * removing the head binding reactivates the same persisted binding.
 */

const SECOND_SLEEVE_PART_ID = 'a2000000-0000-4000-8000-0000000000f2';
const FIRST_SKIN_ID = 'a4000000-0000-4000-8000-0000000000a1';
const SECOND_SKIN_ID = 'a4000000-0000-4000-8000-0000000000a2';

function characterOf(project: Project, characterId: string): AdaptivePartsCharacter {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('Expected an adaptive-parts Character.');
  }
  return character;
}

function cloneSleevePart(parts: readonly CharacterPart[]): CharacterPart {
  const sleeve = parts.find((part) => part.partId === 'a2000000-0000-4000-8000-000000000001');
  if (!sleeve) throw new Error('Expected the fixture sleeve Part.');
  return {
    ...sleeve,
    partId: SECOND_SLEEVE_PART_ID,
    displayName: '袖子 2',
    drawOrder: 2,
    // A Part source instance must be unique even when the visual source matches.
    source: { kind: 'manual', sourceId: 'manual:sleeve-2' },
  };
}

/**
 * Fixture with the editable sleeve, an image Part, and a second copy of the
 * sleeve that shares the same authored vector content. Each sleeve owns its own
 * two-Bone skin, so an unprotected skin can prove the protection skip is local.
 */
function projectWithTwoSkinnedSleeves(fixture: VectorSkinFixture): Project {
  const characterService = new CharacterService();
  const definition = characterService.getAdaptivePartsDefinition(
    fixture.project,
    fixture.characterId,
  );
  const withSecondPart = characterService.applyAdaptivePartsDefinition(
    fixture.project,
    fixture.characterId,
    { ...definition, parts: [...definition.parts, cloneSleevePart(definition.parts)] },
  );
  const skinIds = [FIRST_SKIN_ID, SECOND_SKIN_ID];
  const skinService = new CharacterVectorSkinService({
    createId: () => skinIds.shift()!,
  });
  let project = skinService.create(withSecondPart, fixture.characterId, {
    partId: fixture.sleevePartId,
    boneIds: fixture.boneIds,
  });
  project = skinService.create(project, fixture.characterId, {
    partId: SECOND_SLEEVE_PART_ID,
    boneIds: fixture.boneIds,
  });
  return project;
}

/** Character Clip plus authored Bone poses at 1s. */
function posedProject(fixture: VectorSkinFixture, project: Project): Project {
  let next = withVectorSkinClip(project, fixture);
  const boneService = new CharacterBoneService();
  next = boneService.applyBonePose(
    next,
    {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      boneId: VECTOR_SKIN_BONE_A_ID,
      timeMs: 1_000,
    },
    { 'transform.rotationDeg': 30 },
  );
  next = boneService.applyBonePose(
    next,
    {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      boneId: VECTOR_SKIN_BONE_B_ID,
      timeMs: 1_000,
    },
    { 'transform.rotationDeg': -10 },
  );
  return next;
}

function setHeadFollow(project: Project, fixture: VectorSkinFixture, partIds: string[] | null): Project {
  return new CharacterService().setAdaptivePartsHeadMotionBinding(
    project,
    fixture.characterId,
    partIds,
  );
}

interface EvaluatedFrame {
  readonly visual: LayerVisualParts;
  readonly sleeve: LayerVisualPart;
  readonly secondSleeve: LayerVisualPart;
  readonly image: LayerVisualPart;
}

/** Same shape the Dialogue projection writes onto an evaluated Layer. */
type HeadGroupDelta = {
  readonly translateX: number;
  readonly translateY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
};

function frameAt(
  project: Project,
  fixture: VectorSkinFixture,
  timeMs: number,
  headDelta?: HeadGroupDelta,
): EvaluatedFrame {
  const shot = project.shots.find((candidate) => candidate.id === fixture.shotId)!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find(
    (candidate) => candidate.id === fixture.layerId,
  )!;
  const visual = resolveLayerVisualParts(
    project,
    shot,
    headDelta ? { ...evaluated, headGroupTransform: headDelta } : evaluated,
    timeMs,
  );
  const flaGraphicPart = (partId: string): LayerVisualPart => {
    const part = visual.parts.find(
      (candidate) =>
        candidate.source.kind === 'adaptive-part-fla-graphic' &&
        candidate.source.characterPartId === partId,
    );
    if (!part) throw new Error(`Missing vector Part ${partId}`);
    return part;
  };
  const image = visual.parts.find(
    (candidate) =>
      candidate.source.kind === 'adaptive-part' &&
      candidate.source.characterPartId === fixture.imagePartId,
  );
  if (!image) throw new Error('Missing image Part');
  return {
    visual,
    sleeve: flaGraphicPart(fixture.sleevePartId),
    secondSleeve: flaGraphicPart(SECOND_SLEEVE_PART_ID),
    image,
  };
}

function sleeveRegion(part: LayerVisualPart): FlaEditableShapeRegion {
  const node = part.flaGraphic?.layers
    ?.flatMap((layer) => layer.nodes)
    .find((candidate) => candidate.vectorVisual);
  const region = node?.vectorVisual?.regions[0];
  if (!region) throw new Error('Expected the sleeve vector region.');
  return region;
}

afterEach(() => {
  editorProjectStore.clear();
});

describe('issue #1510 U6 vector skin evaluation honours current part protection', () => {
  it('skips LBS for a Part that became head-bound after its skin was created', () => {
    const fixture = buildVectorSkinFixture();
    const withSkins = projectWithTwoSkinnedSleeves(fixture);
    const posed = posedProject(fixture, withSkins);
    const withHeadFollow = setHeadFollow(posed, fixture, [fixture.sleevePartId]);
    const protectedIds = characterBoneProtectedPartIds(
      characterOf(withHeadFollow, fixture.characterId),
    );
    expect(protectedIds.has(fixture.sleevePartId)).toBe(true);
    expect(protectedIds.has(SECOND_SLEEVE_PART_ID)).toBe(false);

    const frame = frameAt(withHeadFollow, fixture, 1_000);
    // The protected Part keeps its authored geometry and reports why it skipped.
    expect(frame.sleeve.vectorSkin).toMatchObject({
      fallback: 'protected-part',
      deformed: false,
    });
    expect(JSON.stringify(sleeveRegion(frame.sleeve))).toBe(
      JSON.stringify(fixture.region),
    );
    // The other skin on identical content still deforms, so the skip is local.
    expect(frame.secondSleeve.vectorSkin).toMatchObject({ deformed: true });
    expect(frame.secondSleeve.vectorSkin!.fallback).toBeUndefined();
    const secondAnchors = sleeveRegion(frame.secondSleeve).contours[0]!.commands;
    expect(JSON.stringify(secondAnchors)).not.toBe(
      JSON.stringify(fixture.region.contours[0]!.commands),
    );

    // Head follow still translates the protected Part by its own delta only.
    const headDelta: HeadGroupDelta = {
      translateX: 12,
      translateY: -7,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
    };
    const headFrame = frameAt(withHeadFollow, fixture, 1_000, headDelta);
    const restTransform = frame.sleeve.imageTransform!;
    const headTransform = headFrame.sleeve.imageTransform!;
    expect(headTransform.a).toBeCloseTo(restTransform.a, 9);
    expect(headTransform.b).toBeCloseTo(restTransform.b, 9);
    expect(headTransform.c).toBeCloseTo(restTransform.c, 9);
    expect(headTransform.d).toBeCloseTo(restTransform.d, 9);
    expect(headTransform.tx - restTransform.tx).toBeCloseTo(12, 9);
    expect(headTransform.ty - restTransform.ty).toBeCloseTo(-7, 9);
    // The protected Part still stays on its authored geometry while following.
    expect(JSON.stringify(sleeveRegion(headFrame.sleeve))).toBe(
      JSON.stringify(fixture.region),
    );
    // The unbound second skin and the healthy image Part ignore the head delta.
    expect(JSON.stringify(headFrame.secondSleeve.imageTransform)).toBe(
      JSON.stringify(frame.secondSleeve.imageTransform),
    );
    expect(JSON.stringify(headFrame.image.imageTransform)).toBe(
      JSON.stringify(frame.image.imageTransform),
    );
  });

  it('restores the stored skin when the head-follow binding is removed, and round-trips', () => {
    const fixture = buildVectorSkinFixture();
    const withSkins = projectWithTwoSkinnedSleeves(fixture);
    const posed = posedProject(fixture, withSkins);
    const withHeadFollow = setHeadFollow(posed, fixture, [fixture.sleevePartId]);
    const withoutHeadFollow = setHeadFollow(withHeadFollow, fixture, null);

    const protectedFrame = frameAt(withHeadFollow, fixture, 1_000);
    const restoredFrame = frameAt(withoutHeadFollow, fixture, 1_000);
    expect(restoredFrame.sleeve.vectorSkin).toMatchObject({ deformed: true });
    expect(restoredFrame.sleeve.vectorSkin!.fallback).toBeUndefined();
    // Restored LBS geometry matches the identical unprotected second skin.
    expect(JSON.stringify(sleeveRegion(restoredFrame.sleeve))).toBe(
      JSON.stringify(sleeveRegion(restoredFrame.secondSleeve)),
    );
    expect(JSON.stringify(sleeveRegion(restoredFrame.sleeve))).not.toBe(
      JSON.stringify(sleeveRegion(protectedFrame.sleeve)),
    );
    // The stored binding data itself is never rewritten by evaluation.
    expect(characterOf(withHeadFollow, fixture.characterId).vectorSkins).toEqual([
      { id: FIRST_SKIN_ID, partId: fixture.sleevePartId, boneIds: fixture.boneIds },
      { id: SECOND_SKIN_ID, partId: SECOND_SLEEVE_PART_ID, boneIds: fixture.boneIds },
    ]);
    expect(characterOf(withoutHeadFollow, fixture.characterId).vectorSkins).toEqual(
      characterOf(withHeadFollow, fixture.characterId).vectorSkins,
    );

    // Save/reopen keeps the same protection decision and geometry.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(withHeadFollow)));
    const reopenedFrame = frameAt(reopened, fixture, 1_000);
    expect(reopenedFrame.sleeve.vectorSkin).toMatchObject({
      fallback: 'protected-part',
      deformed: false,
    });
    expect(JSON.stringify(sleeveRegion(reopenedFrame.sleeve))).toBe(
      JSON.stringify(fixture.region),
    );
    expect(characterOf(reopened, fixture.characterId).vectorSkins).toEqual(
      characterOf(withHeadFollow, fixture.characterId).vectorSkins,
    );
  });

  it('keeps Undo/Redo and one History step per head-binding change', () => {
    const fixture = buildVectorSkinFixture();
    const posed = posedProject(fixture, projectWithTwoSkinnedSleeves(fixture));
    editorProjectStore.open('D:/issue-1510-u6-undo', posed);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    const protectedProject = setHeadFollow(posed, fixture, [fixture.sleevePartId]);
    editorProjectStore.updateProject(protectedProject, '设为随头');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const liveProtected = frameAt(
      editorProjectStore.getSnapshot()!.project,
      fixture,
      1_000,
    );
    expect(liveProtected.sleeve.vectorSkin!.fallback).toBe('protected-part');

    editorProjectStore.undo();
    const undone = frameAt(editorProjectStore.getSnapshot()!.project, fixture, 1_000);
    expect(undone.sleeve.vectorSkin!.fallback).toBeUndefined();
    expect(undone.sleeve.vectorSkin!.deformed).toBe(true);

    editorProjectStore.redo();
    const redone = frameAt(editorProjectStore.getSnapshot()!.project, fixture, 1_000);
    expect(redone.sleeve.vectorSkin).toMatchObject({
      fallback: 'protected-part',
      deformed: false,
    });
    expect(JSON.stringify(sleeveRegion(redone.sleeve))).toBe(
      JSON.stringify(sleeveRegion(liveProtected.sleeve)),
    );
  });

  it('still refuses skin creation once the Part is already protected', () => {
    const fixture = buildVectorSkinFixture();
    const headBound = setHeadFollow(fixture.project, fixture, [fixture.sleevePartId]);
    const service = new CharacterVectorSkinService({
      createId: () => FIRST_SKIN_ID,
    });
    expect(() =>
      service.create(headBound, fixture.characterId, {
        partId: fixture.sleevePartId,
        boneIds: fixture.boneIds,
      }),
    ).toThrow('不能创建矢量蒙皮');

    // Control: removing the protection makes the same creation legal again.
    const unbound = setHeadFollow(headBound, fixture, null);
    const created = service.create(unbound, fixture.characterId, {
      partId: fixture.sleevePartId,
      boneIds: fixture.boneIds,
    });
    expect(characterOf(created, fixture.characterId).vectorSkins).toHaveLength(1);
  });
});
