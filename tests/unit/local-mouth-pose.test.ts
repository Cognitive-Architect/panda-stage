import { expect, it } from 'vitest';
import {
  CharacterService, LayerService, ProjectSchema, evaluateShotAtTime, projectShotDialogueVisual,
  resolveLayerVisualParts, upsertMouthCueEventAtTime,
} from '../../src/domain';
import { measureFlaGraphicSubtreeBounds } from '../../src/domain/fla-graphic-subtree';
import { resolveCharacterFaceSource } from '../../src/domain/selectors/characterFaceSource';
import { adoptLocalMouthPose, localMouthPoseChoices } from '../../src/domain/services/LocalMouthPoseService';
import { addNativeGraphicNode, createBlankNativeGraphicDefinition, groupNativeGraphicNodes, setNativeGraphicDrawing } from '../../src/domain/services/NativeGraphicDefinitionService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildProject, IDS } from './domain/testProject';

function fixture() {
  const face = createBlankNativeGraphicDefinition(buildProject(), { name: '原脸', width: 400, height: 400 });
  const base = setNativeGraphicDrawing(face.project, { animationId: face.animationId, frameOrdinal: 0, drawing: {
    geometry: { kind: 'ellipse', x: 0, y: 0, width: 400, height: 400 }, fill: '#fecca0', stroke: null, opacity: 1,
  } });
  const leaf = setNativeGraphicDrawing(base.project, { animationId: face.animationId, frameOrdinal: 0, drawing: {
    geometry: { kind: 'ellipse', x: 174, y: 251, width: 52, height: 22 }, fill: '#552233', stroke: null, opacity: 1,
  } });
  const blank = createBlankNativeGraphicDefinition(leaf.project, { name: '独立嘴', width: 160, height: 100 });
  const drawn = setNativeGraphicDrawing(blank.project, { animationId: blank.animationId, frameOrdinal: 0, drawing: {
    geometry: { kind: 'ellipse', x: 12, y: 45, width: 120, height: 10 }, fill: '#552233', stroke: null, opacity: 1,
  } });
  const actor = new CharacterService();
  const partId = crypto.randomUUID(), faceId = crypto.randomUUID(), rest = crypto.randomUUID();
  const parts = [faceId, partId].map((id, i) => ({
    partId: id, displayName: i ? '嘴' : '脸', source: { kind: 'manual' as const, sourceId: id },
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: i ? 120 : 0, ty: i ? 212 : 0 },
    drawOrder: i, visible: true,
    visualSource: { kind: 'fla-graphic' as const, animationId: i ? blank.animationId : face.animationId,
      ...(!i && { nodePath: [...base.nodePath], poseFrameOrdinal: 0 }) },
  }));
  let project = actor.createAdaptiveParts(drawn.project, { name: '小橙', parts });
  const characterId = project.characters.at(-1)!.id;
  project = actor.setAdaptivePartsFaceBinding(project, characterId, { targetPartId: faceId, keepBase: true });
  project = actor.setMouthPoseSet(project, characterId, {
    poses: [{ id: rest, name: '闭嘴', target: { kind: 'mouth', partId },
      source: { kind: 'fla-graphic', animationId: blank.animationId, firstFrame: 0 } }],
    driveMode: 'mouth-poses', restPoseId: rest, analyzerMapping: { rest, open: rest, closed: rest, round: rest, wide: rest },
  });
  const placed = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 960, y: 540 });
  return { ...placed, partId, faceId, characterId, rest, face, base, leaf };
}

it.each([false, true])('rejects an alias of the entire face but keeps a separate mouth inside the group (separate=%s)', separate => {
  const { project, characterId, partId, faceId, face, base, leaf } = fixture();
  const { animationId } = face;
  const grouped = groupNativeGraphicNodes(project, { animationId, frameOrdinal: 0,
    nodePaths: separate ? [base.nodePath, leaf.nodePath] : [base.nodePath] });
  const child = [...grouped.groupPath, ...(separate ? leaf : base).nodePath];
  const scoped = ProjectSchema.parse({ ...grouped.project, characters: grouped.project.characters.map(actor =>
    actor.id === characterId && actor.mode === 'adaptive-parts' ? { ...actor, parts: actor.parts.map(part => ({
      ...part, visualSource: { kind: 'fla-graphic', animationId, poseFrameOrdinal: 0,
        nodePath: part.partId === faceId ? grouped.groupPath : child },
    })) } : actor) });
  expect(localMouthPoseChoices(scoped, characterId, partId).some(row => row.kind === 'part')).toBe(separate);
});

it('opens the editable contour inside the mouth canvas without shrinking the corners, then reopens and plays it', async () => {
  const { project, characterId, partId, faceId, rest, layer } = fixture();
  const before = structuredClone(project);
  const options = localMouthPoseChoices(project, characterId, partId);
  expect(options.map(row => row.kind)).toEqual(['vector']);
  expect(localMouthPoseChoices(project, characterId, faceId)).toEqual([]);
  const adopted = adoptLocalMouthPose(project, characterId, partId, options[0]!);
  expect(project).toEqual(before);
  expect(adopted.assets).toEqual(before.assets);
  expect(adopted.animations.slice(0, -1)).toEqual(before.animations);
  const set = adopted.characters.at(-1)!.mouthPoseSet!;
  expect(set.analyzerMapping).toMatchObject({ rest, closed: rest, round: rest, wide: rest });
  expect(set.analyzerMapping.open).toBe(set.poses[1]!.id);
  const opened = upsertMouthCueEventAtTime(adopted, IDS.shot, layer.id, 'open', 250);
  const saved = await saveAndReopenProject(opened);
  const shot = saved.shots.find(row => row.id === IDS.shot)!;
  const at = (time: number) => {
    const frame = projectShotDialogueVisual(saved, shot, evaluateShotAtTime(shot, time, saved));
    const visual = resolveLayerVisualParts(saved, shot, frame.layers.find(row => row.id === layer.id)!, time);
    const mouth = visual.parts.find(row => row.partId === layer.id + ':' + partId)!;
    const bounds = measureFlaGraphicSubtreeBounds(mouth.flaGraphic!, saved.assets)!;
    const matrix = mouth.imageTransform!;
    return { left: matrix.tx + matrix.a * bounds.x, right: matrix.tx + matrix.a * (bounds.x + bounds.width),
      height: matrix.d * bounds.height, editable: mouth.flaGraphic?.layers?.[0]?.nodes[0]?.vectorVisual?.regions.length };
  };
  const closed = at(0), open = at(250);
  expect(open.editable).toBe(1);
  expect(open.left).toBeCloseTo(closed.left);
  expect(open.right).toBeCloseTo(closed.right);
  expect(open.height).toBeGreaterThan(closed.height * 2);
});

it('isolates only the chosen mouth subtree, even when an opening already exists, and rejects stale choices', () => {
  const { project, characterId, partId, face, leaf } = fixture();
  const initial = adoptLocalMouthPose(project, characterId, partId, localMouthPoseChoices(project, characterId, partId)[0]!);
  const scoped = ProjectSchema.parse({ ...initial, characters: initial.characters.map(actor =>
    actor.id === characterId && actor.mode === 'adaptive-parts' ? { ...actor, parts: actor.parts.map(part =>
      part.partId === partId ? { ...part, visualSource: { kind: 'fla-graphic', animationId: face.animationId,
        nodePath: leaf.nodePath, poseFrameOrdinal: 0 } } : part) } : actor) });
  const options = localMouthPoseChoices(scoped, characterId, partId);
  expect(options[0]?.kind).toBe('part');
  expect(() => adoptLocalMouthPose(project, characterId, partId, options[0]!)).toThrow();
  const result = adoptLocalMouthPose(scoped, characterId, partId, options[0]!);
  const poses = result.characters.at(-1)!.mouthPoseSet!;
  expect(poses.poses.slice(0, -1)).toEqual(initial.characters.at(-1)!.mouthPoseSet!.poses);
  const graphic = resolveCharacterFaceSource(result, poses.poses.at(-1)!.source).flaGraphic!;
  expect(graphic.layers?.[0]?.nodes).toHaveLength(1);
  expect(measureFlaGraphicSubtreeBounds(graphic, result.assets)).toEqual({ x: 0, y: 0, width: 52, height: 22 });
});

it('extracts a real bitmap mouth but rejects any stale choice after its permission or receipt changes', () => {
  const { project, characterId, partId, face, layer } = fixture();
  const assetId = crypto.randomUUID(), sha256 = 'b'.repeat(64);
  const withImage = ProjectSchema.parse({ ...project, assets: [...project.assets, {
    kind: 'image', id: assetId, name: '原嘴', relativePath: 'assets/mouth.png', mimeType: 'image/png',
    width: 40, height: 14, usage: 'character', keywords: [], sha256,
  }] });
  const original = addNativeGraphicNode(withImage, {
    animationId: face.animationId, frameOrdinal: 0, source: { kind: 'media-asset', assetId },
  });
  const scoped = ProjectSchema.parse({ ...original.project, characters: original.project.characters.map(actor =>
    actor.id === characterId && actor.mode === 'adaptive-parts' ? { ...actor, parts: actor.parts.map(part =>
      part.partId === partId ? { ...part, visualSource: { kind: 'fla-graphic', animationId: face.animationId,
        nodePath: original.nodePath, poseFrameOrdinal: 0 } } : part) } : actor) });
  const choice = localMouthPoseChoices(scoped, characterId, partId).find(row => row.kind === 'part')!;
  const adopted = adoptLocalMouthPose(scoped, characterId, partId, choice);
  const pose = adopted.characters.at(-1)!.mouthPoseSet!.poses.at(-1)!;
  expect(resolveCharacterFaceSource(adopted, pose.source).flaGraphic?.resourceAssetIds).toEqual([assetId]);
  const restricted = recordPartSourceEvidence(scoped, assetId, sha256,
    { use: 'project-use', decision: 'restricted', basis: '仅供对照' });
  const receipt = ProjectSchema.parse({ ...scoped, supplementPlacements: [{
    id: crypto.randomUUID(), layerId: layer.id, shotId: IDS.shot, characterId, withdrawn: true, switches: [],
    sources: [{ dx: 0, dy: 0, feather: 0, applied: brief(), candidate: {
      id: crypto.randomUUID(), brief: brief(), reviewId: sha256, origin: 'manual', layout: 'native', sha256, createdAt: project.updatedAt,
    } }], slots: [{ partId, skinId: null, assetId, sha256 }],
  }] });
  function brief() {
    return { shotId: IDS.shot, first: 0, last: 10, purpose: 'profile', must: '补嘴', free: '', protect: [], references: [],
      target: { kind: 'part', layerId: layer.id, characterId, partId, skinId: null, assetId, sha256,
        crop: { x: 0, y: 0, width: 40, height: 14 } } };
  }
  for (const denied of [restricted, receipt]) {
    expect(localMouthPoseChoices(denied, characterId, partId).some(row => row.kind === 'part')).toBe(false);
    expect(() => adoptLocalMouthPose(denied, characterId, partId, choice)).toThrow();
  }
});
