import { describe, expect, it } from 'vitest';
import {
  CharacterPartAttachmentEventService, CharacterMotionService, LayerService, ProjectSchema,
  createCharacterPartAnimationClip, upsertCharacterActionEvent,
  evaluateShotAtTime, resolveLayerVisualParts, type FlaGraphicDefinition, type Project,
} from '../../src/domain';
import { resolveCharacterPartGraphicOccurrence, updateCharacterPartGraphicTransform } from '../../src/domain/character-part-graphic-occurrence';
import { resolveFlaGraphicEditTarget } from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const path = (n: number) => [`group-${n}`, `arm-${n}`, `leaf-${n}`];
const moved = { a: 2, b: 0, c: 0, d: 3, tx: 85, ty: 7 };
function formalX(project: Project, layerId: string, partId: string, time: number) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, time, project).layers.find(layer => layer.id === layerId)!;
  const part = resolveLayerVisualParts(project, shot, evaluated, time).parts.find(part =>
    part.source.kind === 'adaptive-part-fla-graphic' && part.source.characterPartId === partId);
  return part?.flaGraphic?.layers?.[0]?.nodes[0]?.children[0]?.children[0]?.localTransform.tx;
}

describe('#1641 real Part Graphic occurrences', () => {
  it('writes a sparse inherited visual only to the addressed instance and authored frame; formal playback and reopen agree', () => {
    const fixture = characterPartAnimationFixture();
    const { project, layer: other } = new LayerService().createFromAdaptiveCharacter(
      fixture.project, IDS.shot, fixture.characterId, { x: 600, y: 450 },
    );
    const shot = project.shots[0]!;
    const layer = shot.layers.find(item => item.id === fixture.layerId)!;
    const occurrence = resolveCharacterPartGraphicOccurrence(project, shot, layer, fixture.graphicPartId, 300)!;
    expect(occurrence).toMatchObject({ exposureFrameOrdinal: 1, frameOrdinal: 1, internalTimeMs: 300, inherited: true });
    const input = {
      shotId: shot.id, layerId: layer.id, partId: fixture.graphicPartId, shotTimeMs: 300,
      sourceIdentity: occurrence.sourceIdentity, frameOrdinal: occurrence.frameOrdinal, nodePath: path(1), matrix: moved,
    };
    expect(updateCharacterPartGraphicTransform(project, {
      ...input, matrix: { ...moved, tx: 5 },
    })).toBe(project);
    const next = updateCharacterPartGraphicTransform(project, input);
    expect(next.animations).toBe(project.animations);
    expect(next.characters).toBe(project.characters);
    expect(next.shots[0]!.timelineEvents).toBe(shot.timelineEvents);
    expect(updateCharacterPartGraphicTransform(next, input)).toBe(next);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(next)));
    expect(formalX(reopened, layer.id, input.partId, 300)).toBe(85);
    expect(formalX(reopened, layer.id, input.partId, 0)).toBe(5);
    expect(formalX(reopened, other.id, input.partId, 300)).toBe(5);
  });

  it('writes an active source point, not base or a second equal-animation source point, and rejects a stale address', () => {
    const { project, layerId, graphicPartId } = characterPartAnimationFixture();
    const service = new CharacterPartAttachmentEventService();
    const address = { shotId: IDS.shot, layerId, partId: graphicPartId };
    const source = { kind: 'fla-graphic' as const, animationId: FACE_GRAPHIC_ID };
    const first = service.setSource(project, { ...address, source, timeMs: 250 });
    const events = service.setSource(first, { ...address, source, timeMs: 500 });
    const shot = events.shots[0]!;
    const layer = shot.layers.find(layer => layer.id === layerId)!;
    const firstOccurrence = resolveCharacterPartGraphicOccurrence(events, shot, layer, graphicPartId, 300)!;
    const input = {
      ...address, shotTimeMs: 300, sourceIdentity: firstOccurrence.sourceIdentity,
      frameOrdinal: firstOccurrence.frameOrdinal, nodePath: path(1), matrix: moved,
    };
    const next = updateCharacterPartGraphicTransform(events, input);
    expect(next.shots[0]!.layers).toBe(shot.layers);
    expect(next.shots[0]!.timelineEvents[1]).toBe(shot.timelineEvents[1]);
    expect(formalX(next, layerId, graphicPartId, 300)).toBe(85);
    expect(formalX(next, layerId, graphicPartId, 550)).toBe(5);
    expect(updateCharacterPartGraphicTransform(next, { ...input, shotTimeMs: 550, nodePath: path(2) })).toBe(next);
    expect(resolveFlaGraphicEditTarget({
      project: next, projectRoot: '/p', projectInstanceId: 1, shot: next.shots[0]!, layerId,
      partOccurrence: firstOccurrence, shotTimeMs: 550,
    })).toBeNull();
  });


  it('uses the played cell and original internal clock, but only edits its held authored frame', () => {
    const fixture = characterPartAnimationFixture();
    const project = structuredClone(fixture.project);
    const definition = project.animations[0] as FlaGraphicDefinition;
    definition.source.origin = 'native';
    delete definition.source.basename;
    delete definition.source.sha256;
    delete definition.source.renderTargetId;
    for (const frame of definition.frames) {
      delete frame.assetId;
      delete frame.sha256;
    }
    definition.structure!.frames[1] = { ordinal: 1, holdFromOrdinal: 0, layers: [] };
    const saved = ProjectSchema.parse(project);
    const shot = saved.shots[0]!;
    const args = { project: saved, projectRoot: '/held', projectInstanceId: 1, shot,
      layerId: fixture.layerId, partOccurrence: { partId: fixture.graphicPartId }, shotTimeMs: 300 };
    const target = resolveFlaGraphicEditTarget(args)!;
    expect(target).toMatchObject({ exposureFrameOrdinal: 1, frameOrdinal: 0, heldExposure: true,
      partOccurrence: { internalTimeMs: 300 } });
    const next = updateCharacterPartGraphicTransform(saved, {
      shotId: shot.id, layerId: fixture.layerId, partId: fixture.graphicPartId,
      shotTimeMs: 300, frameOrdinal: 0, sourceIdentity: target.partOccurrence!.sourceIdentity, nodePath: path(0), matrix: moved,
    });
    expect(formalX(next, fixture.layerId, fixture.graphicPartId, 300)).toBe(85);
    expect(next.shots[0]!.layers.find(layer => layer.id === fixture.layerId)?.characterPartOverrides?.[fixture.graphicPartId]?.visual)
      .toMatchObject({ source: { instanceTransformOverrides: { '0': { [JSON.stringify(path(0))]: moved } } } });
    expect(next.animations).toBe(saved.animations);
  });


  it('uses the live Stage occurrence of a frozen-only Part and never rewrites its captured basis', () => {
    const fixture = characterPartAnimationFixture();
    const project = structuredClone(fixture.project);
    const { layerId, graphicPartId } = fixture;
    const shot = project.shots[0]!;
    const layer = shot.layers.find(item => item.id === layerId)!;
    layer.shotMotion = createCharacterPartAnimationClip(project, IDS.shot, layerId);
    const character = project.characters.find(entry => entry.id === fixture.characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Expected adaptive fixture');
    character.parts = character.parts.filter(part => part.partId !== graphicPartId);
    const reopened = ProjectSchema.parse(project);
    const savedShot = reopened.shots[0]!;
    const savedLayer = savedShot.layers.find(item => item.id === layerId)!;
    const occurrence = resolveCharacterPartGraphicOccurrence(reopened, savedShot, savedLayer, graphicPartId, 300)!;
    expect(occurrence).toMatchObject({ partId: graphicPartId, frameOrdinal: 1, inherited: true });
    const next = updateCharacterPartGraphicTransform(reopened, {
      shotId: savedShot.id, layerId, partId: graphicPartId, shotTimeMs: 300,
      sourceIdentity: occurrence.sourceIdentity, frameOrdinal: 1, nodePath: path(1), matrix: moved,
    });
    expect(next.shots[0]!.layers.find(item => item.id === layerId)?.shotMotion).toBe(savedLayer.shotMotion);
    expect(formalX(next, layerId, graphicPartId, 300)).toBe(85);
  });

  it('rejects effectively hidden and baked-covered Part sources until the underlying Graphic reappears', () => {
    const { project, layerId, characterId, graphicPartId } = characterPartAnimationFixture();
    const address = { shotId: IDS.shot, layerId, partId: graphicPartId };
    const hidden = new CharacterMotionService().editPartAppearance(project, {
      ...address, timeMs: 250, autoKey: true, appearance: { visible: false },
    });
    const resolveAt = (project: Project, timeMs: number) => {
      const shot = project.shots[0]!;
      return resolveCharacterPartGraphicOccurrence(project, shot, shot.layers.find(item => item.id === layerId)!, graphicPartId, timeMs);
    };
    expect(resolveAt(hidden, 249)).not.toBeNull();
    expect(resolveAt(hidden, 250)).toBeNull();
    const baked = structuredClone(project);
    const actionId = 'ad164100-0000-4000-8000-000000000001';
    baked.characters.find(entry => entry.id === characterId)!.actions = [{
      id: actionId, name: 'Baked original', animationId: FACE_GRAPHIC_ID,
      placement: { offsetX: 0, offsetY: 0, scale: 1 },
    }];
    const action = upsertCharacterActionEvent(ProjectSchema.parse(baked), IDS.shot, layerId, {
      actionId, startMs: 500, endMs: 1000,
    });
    expect(resolveAt(action, 499)).not.toBeNull();
    expect(resolveAt(action, 500)).toBeNull();
    expect(resolveAt(action, 1000)).not.toBeNull();
  });

  it('keeps the pinned subtree address when open project identities differ and rejects writes outside its root', () => {
    const { project, layerId, graphicPartId } = characterPartAnimationFixture();
    const service = new CharacterPartAttachmentEventService();
    const address = { shotId: IDS.shot, layerId, partId: graphicPartId };
    const pinned = service.setSource(project, { ...address, timeMs: 0, source: {
      kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID, poseFrameOrdinal: 1, nodePath: path(1).slice(0, 2),
    } });
    const shot = pinned.shots[0]!;
    const args = {
      project: pinned, projectRoot: '/same', shot, layerId,
      partOccurrence: { partId: graphicPartId }, shotTimeMs: 550,
    };
    const first = resolveFlaGraphicEditTarget({ ...args, projectInstanceId: 1 })!;
    const reopened = resolveFlaGraphicEditTarget({ ...args, projectInstanceId: 2 })!;
    expect(first.partOccurrence).toMatchObject({ rootPath: path(1).slice(0, 2) });
    expect(first.frameOrdinal).toBe(1);
    expect(first.sessionKey).not.toBe(reopened.sessionKey);
    const input = {
      ...address, shotTimeMs: 550, sourceIdentity: first.partOccurrence!.sourceIdentity,
      frameOrdinal: first.frameOrdinal, matrix: moved,
    };
    expect(updateCharacterPartGraphicTransform(pinned, { ...input, nodePath: path(1).slice(0, 1) })).toBe(pinned);
    expect(formalX(updateCharacterPartGraphicTransform(pinned, { ...input, nodePath: path(1) }), layerId, graphicPartId, 550)).toBe(85);
  });
});
