import { describe, expect, it } from 'vitest';
import {
  AnimationTrackSchema, CharacterMotionService, LayerService, ProjectSchema,
  applyCharacterActionEventSourceMapping, characterPartAppearanceValues, duplicateCharacterActionForInstance,
  buildCoverageMaskClips, evaluateShotAtTime, resolveLayerVisualParts, saveLayeredCharacterAction, upsertCharacterActionEvent,
  type Project,
} from '../../src/domain';
import { exportFrameTimeMs, frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { IDS } from './domain/testProject';

const motion = new CharacterMotionService();
const instance = new CharacterPartInstanceService();

function shotLayer(project: Project, layerId: string) {
  return project.shots[0]!.layers.find(layer => layer.id === layerId)!;
}
function display(project: Project, layerId: string, partId: string, timeMs: number) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find(layer => layer.id === layerId)!;
  return resolveLayerVisualParts(project, shot, evaluated, timeMs).parts.find(part => part.partId.endsWith(partId))!;
}

describe('#1641 formal Character Part appearance', () => {
  it('preserves appearance through source edits, independent mirrored affine TRS, and one instance history transaction', () => {
    const fixture = characterPartAnimationFixture();
    const { characterId, layerId, imagePartId: partId } = fixture;
    const mirrored = structuredClone(fixture.project);
    const definition = mirrored.characters.find(character => character.id === characterId);
    if (definition?.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character');
    definition.parts[0]!.restTransform.a = -1;
    const placed = new LayerService().createFromAdaptiveCharacter(mirrored, IDS.shot, characterId, { x: 690, y: 640 });
    const base = ProjectSchema.parse(placed.project);
    const target = { shotId: IDS.shot, layerId, partId, timeMs: 0, autoKey: false, editScope: 'instance' as const };
    const initialB = display(base, placed.layer.id, partId, 0);
    const store = new EditorProjectStore();
    store.open('/tmp/part-appearance-test', base);
    store.editProject(before => {
      let after = motion.editPartAppearance(before, { ...target, appearance: { opacity: 0, visible: false } });
      after = motion.apply(after, target, { 'transform.scaleX': 2, 'transform.scaleY': 0.5 });
      after = instance.replace(after, {
        ...target,
        source: {
          kind: 'image', assetId: IDS.assetChar2,
          imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
        },
      });
      return instance.restore(after, target);
    }, '编辑角色实例属性');
    const edited = store.getSnapshot()!.project;
    const part = display(edited, layerId, partId, 0);
    const initialA = display(base, layerId, partId, 0);
    expect(part).toMatchObject({ assetId: initialA.assetId, opacity: 0, visible: false });
    expect(part.imageTransform?.a).toBeCloseTo(initialA.imageTransform!.a * 2);
    expect(part.imageTransform?.d).toBeCloseTo(initialA.imageTransform!.d * 0.5);
    expect(display(edited, placed.layer.id, partId, 0)).toEqual(initialB);
    expect(edited.characters).toEqual(base.characters);
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(edited)))).toEqual(edited);
    expect(motion.editPartAppearance(edited, { ...target, appearance: { opacity: 0, visible: false } })).toBe(edited);
    expect(store.history.getSnapshot().undoCount).toBe(1);
    store.undo();
    expect(display(store.getSnapshot()!.project, layerId, partId, 0)).toEqual(initialA);
    store.redo();
    expect(display(store.getSnapshot()!.project, layerId, partId, 0)).toEqual(part);
  });

  it('interpolates opacity, holds visibility, and switches the exact shared Preview/Export raster frame', () => {
    const { project, layerId, imagePartId: partId } = characterPartAnimationFixture();
    const target = { shotId: IDS.shot, layerId, partId };
    const base = motion.editPartAppearance(project, { ...target, timeMs: 0, autoKey: false, appearance: { opacity: 0.6, visible: false } });
    const animated = motion.editPartAppearance(base, {
      ...target, timeMs: frameTimeMs(1), autoKey: true, appearance: { opacity: 0.2, visible: true },
    });
    const layer = shotLayer(animated, layerId);
    expect(layer.characterPartOverrides?.[partId]).toEqual({ opacity: 0.6, visible: false });
    expect(layer.shotMotion?.tracks).toHaveLength(2);
    expect(layer.shotMotion?.tracks.find(track => track.property === 'appearance.visible')?.keys).toEqual([
      { timeMs: 0, value: 0, interpolationToNext: 'step' },
      { timeMs: 42, value: 1, interpolationToNext: 'step' },
    ]);
    expect(display(animated, layerId, partId, 21).opacity).toBeCloseTo(0.4);
    expect(display(animated, layerId, partId, 41).visible).toBe(false);
    expect(display(animated, layerId, partId, 42).visible).toBe(true);
    expect(characterPartAppearanceValues(animated, { ...target, timeMs: 42, autoKey: true })).toEqual({ visible: true, opacity: 0.2 });
    const shot = animated.shots[0]!;
    const sample = exportFrameTimeMs(1);
    const evaluation = evaluateFormalExportFrame(animated, shot, sample, []).evaluatedShot;
    const urls = Object.fromEntries(animated.assets.map(asset => [asset.id, 'appearance-fixture:' + asset.id]));
    const renderPart = (evaluated: ReturnType<typeof evaluateShotAtTime>) => buildStageRenderModel(animated, evaluated, urls)
      .layers.find(item => item.id === layerId)?.parts?.find(item => item.id.endsWith(partId))?.render;
    expect(renderPart(evaluateShotAtTime(shot, 0, animated))).toMatchObject({ visible: false, opacity: 0.6 });
    expect(renderPart(evaluation)?.visible).toBe(true);
    expect(renderPart(evaluation)?.opacity).toBeCloseTo(0.2, 1);
    expect(display(animated, layerId, partId, 0).visible).toBe(false);
  });

  it('writes authored action-space appearance through a privately retimed copy and leaves the shared action and Shot intact', () => {
    const { project, layerId, characterId, imagePartId: partId } = characterPartAnimationFixture();
    const target = { shotId: IDS.shot, layerId, partId };
    const actionId = 'a6201641-0000-4000-8000-000000000001';
    const copyId = 'a6201641-0000-4000-8000-000000000002';
    const eventId = 'a6201641-0000-4000-8000-000000000003';
    const animated = motion.apply(project, { ...target, timeMs: 1000, autoKey: true }, { 'transform.offsetX': 40 });
    const saved = saveLayeredCharacterAction(animated, IDS.shot, layerId, {
      startMs: 0, endMs: 1000, partIds: [partId], name: '动作来源',
    }, () => actionId);
    const events = upsertCharacterActionEvent(saved, IDS.shot, layerId, { actionId, startMs: 2000, endMs: 3000 }, () => eventId);
    const copied = duplicateCharacterActionForInstance(events, { ...target, eventId }, () => copyId).project;
    const retimed = applyCharacterActionEventSourceMapping(copied, { ...target, eventId }, {
      sourceStartMs: 250, sourceEndMs: 750, playbackRate: 2, loop: true,
    });
    const authored = motion.editPartAppearance(retimed, {
      ...target, timeMs: 2125, autoKey: true, appearance: { opacity: 0.2, visible: false },
    });
    const shared = (value: Project) => value.characters.find(character => character.id === characterId)?.actions?.find(action => action.id === actionId);
    expect(shared(authored)).toEqual(shared(retimed));
    expect(shotLayer(authored, layerId).shotMotion).toEqual(shotLayer(retimed, layerId).shotMotion);
    const action = authored.characters.find(character => character.id === characterId)?.actions?.find(candidate => candidate.id === copyId);
    expect(action && 'tracks' in action && action.tracks.find(track => track.property === 'appearance.visible')?.keys).toEqual([
      { timeMs: 0, value: 1, interpolationToNext: 'step' },
      { timeMs: 500, value: 0, interpolationToNext: 'step' },
    ]);
    expect(display(authored, layerId, partId, 2124).visible).toBe(true);
    expect(display(authored, layerId, partId, 2125)).toMatchObject({ opacity: 0.2, visible: false });
    expect(display(authored, layerId, partId, 2375)).toMatchObject({ opacity: 0.2, visible: false });
  });

  it('uses only the drawable Parts of an actual Character coverage mask and never resurrects empty coverage', () => {
    const { project, layerId, graphicPartId, imagePartId } = characterPartAnimationFixture();
    const mask = new LayerService().setMaskTargets(project, IDS.shot, layerId, [IDS.layerAsset]);
    const base = { shotId: IDS.shot, layerId, timeMs: 0, autoKey: false };
    const urls = Object.fromEntries(project.assets.map(asset => [asset.id, 'mask-fixture:' + asset.id]));
    const sizes = new Map(project.assets.flatMap(asset => asset.kind === 'image' && asset.width && asset.height
      ? [[asset.id, { width: asset.width, height: asset.height }] as const] : []));
    const clipAtZero = (value: Project) => {
      const shot = value.shots[0]!;
      const model = buildStageRenderModel(value, evaluateShotAtTime(shot, 0, value), urls);
      return buildCoverageMaskClips({
        width: model.width, height: model.height,
        layers: model.layers.map(layer => ({ evaluated: layer, render: layer.render, visual: layer.visual })),
      }, undefined, sizes).clips.get(IDS.layerAsset);
    };
    const withGraphic = clipAtZero(mask);
    expect(withGraphic).toMatchObject({ empty: false, issues: [] });
    const transparentGraphic = motion.editPartAppearance(mask, { ...base, partId: graphicPartId, appearance: { opacity: 0 } });
    const imageOnly = clipAtZero(transparentGraphic);
    expect(imageOnly).toMatchObject({ empty: false, issues: [] });
    expect(imageOnly?.paths).not.toEqual(withGraphic?.paths);
    const noParts = motion.editPartAppearance(transparentGraphic, { ...base, partId: imagePartId, appearance: { visible: false } });
    expect(clipAtZero(noParts)).toMatchObject({ empty: true, paths: [], issues: [] });
    const bitmapCharacter = structuredClone(mask);
    const character = bitmapCharacter.characters.find(entry => entry.id !== IDS.character && entry.mode === 'adaptive-parts' &&
      entry.parts.some(part => part.partId === graphicPartId));
    if (character?.mode !== 'adaptive-parts') throw new Error('Expected mask Character');
    character.parts.find(part => part.partId === graphicPartId)!.visualSource = {
      kind: 'image', assetId: IDS.assetChar,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
    };
    const noBitmaps = motion.editPartAppearance(
      motion.editPartAppearance(bitmapCharacter, { ...base, partId: graphicPartId, appearance: { visible: false } }),
      { ...base, partId: imagePartId, appearance: { visible: false } },
    );
    expect(clipAtZero(noBitmaps)).toMatchObject({ empty: true, paths: [], issues: [] });
  });

  it('rejects invalid property targets, visibility interpolation and a locked layer write', () => {
    const { project, layerId, imagePartId: partId } = characterPartAnimationFixture();
    const key = { timeMs: 0, value: 0.5, interpolationToNext: 'linear' };
    expect(AnimationTrackSchema.safeParse({ target: { kind: 'layer', layerId }, property: 'appearance.opacity', keys: [key] }).success).toBe(false);
    const target = { kind: 'character-part', layerId, partId };
    expect(AnimationTrackSchema.safeParse({ target, property: 'appearance.visible', keys: [key] }).success).toBe(false);
    expect(AnimationTrackSchema.safeParse({ target, property: 'appearance.opacity', keys: [{ ...key, value: 2 }] }).success).toBe(false);
    const locked = structuredClone(project);
    shotLayer(locked, layerId).locked = true;
    expect(() => motion.editPartAppearance(locked, {
      shotId: IDS.shot, layerId, partId, timeMs: 0, autoKey: false, appearance: { visible: false },
    })).toThrow('锁定');
  });
});
