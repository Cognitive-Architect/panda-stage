import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService, CharacterMotionService, LayerService, ProjectSchema, isFlaGraphicDefinition,
  evaluateShotAtTime, resolveLayerVisualParts, resolveLayerAttachmentTargets,
  type CharacterPartVisualSource, type Project,
} from '../../src/domain';
import { CharacterPartInstanceService, CharacterPartRigidFallbackRequired } from '../../src/domain/services/CharacterPartInstanceService';
import { characterMotionValues } from '../../src/domain/services/CharacterMotionService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { listShotGraphicImageAssetsAtTime, listShotRuntimeImageAssets } from '../../src/domain/selectors/temporalRender';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { withBones } from '../helpers/boneTreeFixtures';
import {
  buildVectorSkinFixture, vectorSkinBones, withVectorSkin, withVectorSkinClip,
  VECTOR_SKIN_BONE_A_ID,
  VECTOR_SKIN_DEFINITION_ID,
} from '../helpers/vectorSkinFixtures';
import { IDS } from './domain/testProject';
import { FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';

const image: CharacterPartVisualSource = {
  kind: 'image', assetId: IDS.assetChar2,
  imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
};
const instance = new CharacterPartInstanceService();
const motion = new CharacterMotionService();

function display(project: Project, layerId: string, timeMs = 0, unavailable?: (assetId: string) => boolean) {
  const shot = project.shots.find(entry => entry.id === IDS.shot)!;
  const evaluation = evaluateShotAtTime(shot, timeMs, project);
  const layer = evaluation.layers.find(entry => entry.id === layerId)!;
  return resolveLayerVisualParts(project, shot, layer, timeMs, unavailable);
}

describe('#1639 stage Character Instance Part', () => {
  it('fits a replacement to the verified ink of an isolated part rather than its shared pose canvas', () => {
    const { project, layerId, characterId, imagePartId: partId } = characterPartAnimationFixture();
    const character = project.characters.find(entry => entry.id === characterId);
    const part = character?.mode === 'adaptive-parts' && character.parts.find(entry => entry.partId === partId);
    const asset = project.assets.find(entry => entry.id === IDS.assetChar);
    if (!part || part.source.kind !== 'source-instance' || asset?.kind !== 'image') throw Error('Expected a source image');
    asset.sha256 = 'a'.repeat(64);
    part.source.semanticBounds = { x: 140, y: 120, width: 80, height: 180, imageSha256: asset.sha256 };
    const input = { shotId: IDS.shot, layerId, partId, source: image };
    expect(instance.planReplacement(project, input).alignment).toMatchObject({ a: 0.125, tx: 140, ty: 170 });
    // A fresh pixel measurement takes precedence. The source crop starts at
    // (100, 80) and is exported at 2x in this fixture.
    expect(instance.planReplacement(project, { ...input, originalVisibleBounds: { x: 0, y: 0, width: 320, height: 320 } })
      .alignment).toMatchObject({ a: 0.25, tx: 100, ty: 80 });
    asset.sha256 = 'b'.repeat(64);
    expect(instance.planReplacement(project, input).alignment).toMatchObject({ a: 0.5, tx: 100, ty: 80 });
  });

  it('fits the visible patch via the original mirrored affine map, never shifts B, and restores in one Undo', () => {
    const fixture = characterPartAnimationFixture();
    const project = structuredClone(fixture.project);
    const character = project.characters.find(entry => entry.id === fixture.characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Fixture is not adaptive');
    character.parts[0]!.restTransform = { a: 0, b: -1, c: -1, d: 0, tx: 20, ty: 30 };
    const placed = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, fixture.characterId, { x: 690, y: 640 });
    const base = ProjectSchema.parse(placed.project);
    const target = { shotId: IDS.shot, layerId: fixture.layerId, partId: fixture.imagePartId };
    const editor = new EditorProjectStore();
    editor.open('/tmp/part-instance-test', base);
    const oldA = display(base, fixture.layerId);
    const oldB = display(base, placed.layer.id);

    editor.updateProject(instance.replace(editor.getSnapshot()!.project, {
      ...target, source: image, originalVisibleBounds: { x: 80, y: 80, width: 320, height: 480 },
      visibleBounds: { x: 180, y: 80, width: 200, height: 240 },
    }), '更换部件');
    const next = editor.getSnapshot()!.project;
    const a = display(next, fixture.layerId);
    const part = a.parts[0]!;
    expect(part.assetId).toBe(IDS.assetChar2);
    expect(part.partId).toBe(oldA.parts[0]!.partId);
    expect(part.imageTransform).toMatchObject({ a: 0, b: -0.8, c: -0.8, d: 0 });
    // Visible patch center maps to the exact prior visible patch center.
    const transform = part.imageTransform!;
    const old = oldA.parts[0]!.imageTransform!;
    expect(transform.a * 280 + transform.c * 200 + transform.tx).toBeCloseTo(old.a * 240 + old.c * 320 + old.tx);
    expect(transform.b * 280 + transform.d * 200 + transform.ty).toBeCloseTo(old.b * 240 + old.d * 320 + old.ty);
    expect(a.parts[1]).toEqual(oldA.parts[1]);
    expect(display(next, placed.layer.id)).toEqual(oldB);
    expect(next.characters).toEqual(base.characters);
    expect(a.resources.required.some(resource => resource.assetId === IDS.assetChar2)).toBe(true);
    expect(display(next, fixture.layerId, 0, id => id === IDS.assetChar2).parts[0]).toEqual(oldA.parts[0]);
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(next)))).toEqual(next);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    editor.undo();
    expect(display(editor.getSnapshot()!.project, fixture.layerId)).toEqual(oldA);
    editor.redo();
    expect(display(editor.getSnapshot()!.project, fixture.layerId)).toEqual(a);
  });

  it('composes the same offset and alignment before or after first keying, and restores just the source', () => {
    const { project, layerId, imagePartId: partId } = characterPartAnimationFixture();
    const target = { shotId: IDS.shot, layerId, partId };
    const staticInput = { ...target, timeMs: 500, autoKey: false, editScope: 'instance' as const };
    const trackInput = { ...staticInput, autoKey: true };
    const replace = (before: Project) => instance.replace(before, { ...target, source: image, sizeMode: 'original' });
    const adjust = (before: Project) => motion.apply(before, staticInput, { 'transform.offsetX': 31, 'transform.offsetY': 23 });
    const animate = (before: Project) => motion.apply(before, trackInput, { 'transform.offsetX': 50 });
    const left = animate(adjust(replace(project)));
    expect(display(left, layerId, 0).parts[0]!.imageTransform)
      .toEqual(display(adjust(replace(project)), layerId, 0).parts[0]!.imageTransform);
    const authored = animate(project);
    const right = replace(adjust(authored));
    const parsed = ProjectSchema.parse(right);
    expect(replace(parsed)).toBe(parsed);
    expect(left.characters).toEqual(project.characters);
    for (const time of [1000, 0, 500, 125, 3000, 500]) {
      expect(display(left, layerId, time)).toEqual(display(right, layerId, time));
    }
    expect(characterMotionValues(right, staticInput)['transform.offsetX']).toBe(31);
    const restore = instance.restore(right, target);
    const getLayer = (value: Project) => value.shots[0]!.layers.find(layer => layer.id === layerId)!;
    expect(getLayer(restore).shotMotion).toBe(getLayer(right).shotMotion);
    expect(getLayer(restore).characterPartOverrides?.[partId]).toEqual({ adjustment: {
      offsetX: 31, offsetY: 23, rotationDeg: 0, scaleX: 1, scaleY: 1,
    } });
    const transformed = display(restore, layerId, 500).parts[0]!;
    const initial = display(authored, layerId, 500).parts[0]!;
    expect(transformed.imageTransform!.tx - initial.imageTransform!.tx).toBeCloseTo(31);
    expect(transformed.imageTransform!.ty - initial.imageTransform!.ty).toBeCloseTo(23);
    expect(instance.restore(restore, target)).toBe(restore);
  });

  it('replaces an image with a structured Graphic and samples the same authored times after saving', () => {
    const { project, layerId, imagePartId: partId } = characterPartAnimationFixture();
    const target = { shotId: IDS.shot, layerId, partId };
    const after = instance.replace(project, { ...target, source: { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID } });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(after)));
    const frame0 = display(reopened, layerId, 0).parts[0]!;
    const frame1 = display(reopened, layerId, 250).parts[0]!;
    expect(frame0.source).toEqual({ kind: 'adaptive-part-fla-graphic', characterPartId: partId, animationId: FACE_GRAPHIC_ID });
    expect(frame0.flaGraphic?.frameOrdinal).toBe(0);
    expect(frame1.flaGraphic?.frameOrdinal).toBe(1);
    expect(display(reopened, layerId, 0).parts[0]).toEqual(frame0);
  });

  it('prepares real preview and export resources for both frames of an instance-only Graphic', () => {
    const fixture = characterPartAnimationFixture();
    const project = structuredClone(fixture.project);
    const target = { shotId: IDS.shot, layerId: fixture.layerId, partId: fixture.imagePartId };
    const definition = project.animations.find(entry => entry.id === FACE_GRAPHIC_ID)!;
    if (!isFlaGraphicDefinition(definition)) throw new Error('Expected source Graphic');
    definition.source.anchor = { x: 80, y: 45 };
    definition.frames = definition.frames.map(frame => ({
      ...frame, sourceViewport: { ...frame.sourceViewport, x: frame.sourceViewport.x + 80, y: frame.sourceViewport.y + 45 },
    }));
    const assetTemplate = project.assets.find(entry => entry.id === IDS.assetChar)!;
    if (assetTemplate.kind !== 'image') throw new Error('Expected fixture image');
    const ids = [
      'a6201400-0000-4000-8000-000000000001', 'a6201400-0000-4000-8000-000000000002',
    ];
    ids.forEach((id, i) => project.assets.push({ ...assetTemplate, id, relativePath: `assets/wardrobe-${i}.png` }));
    definition.structure!.frames = definition.structure!.frames.map(frame => ({
      ...frame, layers: [{ name: 'Wardrobe source', nodes: [{
        type: 'bitmap', id: 'new-outfit-' + frame.ordinal, drawOrder: 0, bitmapRef: 'New outfits',
        assetId: ids[frame.ordinal % 2]!, localTransform: { a: 0.2, b: 0, c: 0, d: 0.2, tx: 0, ty: 0 },
      }] }],
    }));
    // Remove the definition Part's other use of this shared Graphic.
    const character = project.characters.find(entry => entry.id === fixture.characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Expected adaptive Character');
    character.parts.find(part => part.partId === fixture.graphicPartId)!.visualSource = image;
    const swapped = ProjectSchema.parse(instance.replace(ProjectSchema.parse(project), {
      ...target, source: { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID },
    }));
    const shot = swapped.shots[0]!;
    expect(listShotRuntimeImageAssets(swapped, shot).map(asset => asset.id)).toEqual(expect.arrayContaining(ids));
    expect(collectExportPreparationMedia(swapped, fixture.layerId).map(entry => entry.asset.id)).toEqual(expect.arrayContaining(ids));
    expect(listShotGraphicImageAssetsAtTime(swapped, shot, 0).map(asset => asset.id)).not.toContain(ids[1]);
    expect(listShotGraphicImageAssetsAtTime(swapped, shot, 250).map(asset => asset.id)).toContain(ids[1]);
    const render = buildStageRenderModel(swapped, evaluateShotAtTime(shot, 250, swapped),
      Object.fromEntries(swapped.assets.map(asset => [asset.id, 'fixture:' + asset.id])));
    const rendered = render.layers.find(layer => layer.id === fixture.layerId);
    expect(rendered?.parts?.find(part => part.id.endsWith(target.partId))?.flaGraphic?.resourceAssetIds).toContain(ids[1]);
    expect(rendered?.visual?.parts.find(part => part.partId.endsWith(target.partId))?.localRect)
      .toEqual({ x: -80, y: -45, width: 128, height: 128 });
  });

  it('keeps the stable attachment pose on replacement and moves it on actual instance adjustment', () => {
    const { project, layerId, imagePartId: partId } = characterPartAnimationFixture();
    const target = { shotId: IDS.shot, layerId, partId };
    const matrix = (value: Project) => {
      const shot = value.shots[0]!;
      const layer = shot.layers.find(entry => entry.id === layerId)!;
      const evaluated = evaluateShotAtTime(shot, 0, value).layers.find(entry => entry.id === layer.id)!;
      return resolveLayerAttachmentTargets(value, layer, evaluated)
        .find(entry => entry.target.kind === 'character-part' && entry.target.partId === partId)!.transform;
    };
    const before = matrix(project);
    const swapped = instance.replace(project, { ...target, source: image });
    expect(matrix(swapped)).toEqual(before);
    const moved = motion.apply(swapped, { ...target, timeMs: 0, autoKey: false, editScope: 'instance' }, { 'transform.offsetX': 42 });
    expect(matrix(moved)).toEqual({ ...before, tx: before.tx + 42 });
  });

  it('requires an explicit existing rigid binding for incompatible skin and restores the shared skin on recovery', () => {
    const fixture = buildVectorSkinFixture();
    const target = { shotId: fixture.shotId, layerId: fixture.layerId, partId: fixture.sleevePartId };
    const skinned = withVectorSkin(fixture).project;
    expect(() => instance.replace(skinned, { ...target, source: image, allowRigidFallback: true })).toThrow(/没有可用的刚性绑定/u);
    const bones = vectorSkinBones();
    bones[0] = { ...bones[0]!, partId: fixture.sleevePartId };
    const bound = withVectorSkinClip(withBones(skinned, fixture.characterId, bones), fixture);
    const animated = new CharacterBoneService().applyBonePose(bound, {
      shotId: target.shotId, layerId: target.layerId, boneId: VECTOR_SKIN_BONE_A_ID, timeMs: 1000,
    }, { 'transform.rotationDeg': 40 });
    expect(display(animated, target.layerId, 1000).parts[0]?.vectorSkin?.deformed).toBe(true);
    expect(() => instance.replace(animated, { ...target, source: image })).toThrow(CharacterPartRigidFallbackRequired);
    const replaced = instance.replace(animated, { ...target, source: image, allowRigidFallback: true });
    const frame0 = display(replaced, target.layerId, 0).parts[0]!;
    const frame1 = display(replaced, target.layerId, 1000).parts[0]!;
    expect(frame1.assetId).toBe(IDS.assetChar2);
    expect(frame1.imageTransform).not.toEqual(frame0.imageTransform);
    expect(frame1.vectorSkin).toBeUndefined();
    expect(replaced.characters).toBe(animated.characters);
    expect(display(instance.restore(replaced, target), target.layerId, 1000).parts[0]).toEqual(display(animated, target.layerId, 1000).parts[0]);
  });

  it('keeps the two-Bone skin on an alternate vector source with matching anchors and different paint', () => {
    const fixture = buildVectorSkinFixture();
    const target = { shotId: fixture.shotId, layerId: fixture.layerId, partId: fixture.sleevePartId };
    const project = structuredClone(withVectorSkinClip(withVectorSkin(fixture).project, fixture));
    const original = project.animations.find(entry => entry.id === VECTOR_SKIN_DEFINITION_ID)!;
    if (!isFlaGraphicDefinition(original)) throw new Error('Expected vector Graphic');
    const replacement = structuredClone(original);
    replacement.id = 'a6201100-0000-4000-8000-000000000001';
    replacement.name = 'Red sleeve';
    const region = replacement.flaGraphicSharedShapeOverrides!['0']!['["sleeve"]']!.regions[0]!;
    region.fill.color = '#ff0000';
    project.animations.push(replacement);
    const animated = new CharacterBoneService().applyBonePose(ProjectSchema.parse(project), {
      shotId: target.shotId, layerId: target.layerId, boneId: VECTOR_SKIN_BONE_A_ID, timeMs: 1000,
    }, { 'transform.rotationDeg': 40 });
    const swapped = ProjectSchema.parse(instance.replace(animated, {
      ...target,
      source: { kind: 'fla-graphic', animationId: replacement.id, nodePath: ['sleeve'], poseFrameOrdinal: 0 },
    }));
    const part = display(swapped, target.layerId, 1000).parts[0]!;
    expect(part.source).toMatchObject({ animationId: replacement.id, characterPartId: target.partId });
    expect(part.vectorSkin?.deformed).toBe(true);
    expect(part.vectorSkin?.anchorCount).toBe(9);
  });
});
