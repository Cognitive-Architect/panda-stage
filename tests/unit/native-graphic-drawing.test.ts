import { expect, it } from 'vitest';
import { nativeGraphicContours } from '../../src/domain/native-graphic-drawing';
import { FlaGraphicDefinitionSchema, isNativeFlaGraphicDefinition } from '../../src/domain/models/animation';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import {
  attachNativeGraphicPart, createBlankNativeGraphicDefinition, extendNativeGraphicExposure, groupNativeGraphicNodes, setNativeGraphicDrawing,
} from '../../src/domain/services/NativeGraphicDefinitionService';
import { evaluateFlaGraphicVisual } from '../../src/domain/evaluate-fla-graphic';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { LayerService } from '../../src/domain/services/LayerService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { buildNativeBitmapOnlyProject, placeGraphicLayer } from '../helpers/nativeGraphicProject';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';

const definition = (project: Project, id: string) => FlaGraphicDefinitionSchema.parse(project.animations.find(row => row.id === id));

it('draws a clean native eye and a pen arm on a blank Graphic, grouping and holding author geometry without bitmap assets', () => {
  const base = buildProject();
  const art = createBlankNativeGraphicDefinition(base, { name: 'Eye and arm', width: 280, height: 160 });
  const id = art.animationId;
  const empty = definition(art.project, id);
  expect(isNativeFlaGraphicDefinition(empty)).toBe(true);
  expect(empty.frames[0]?.assetId).toBeUndefined();
  expect(empty.structure?.frames[0]?.layers[0]?.nodes).toEqual([]);

  const eye = setNativeGraphicDrawing(art.project, { animationId: id, frameOrdinal: 0, drawing: {
    geometry: { kind: 'ellipse', x: 30, y: 40, width: 76, height: 42 },
    fill: '#332288', stroke: { color: '#111133', width: 3 }, opacity: 0.9,
  } });
  const arm = setNativeGraphicDrawing(eye.project, { animationId: id, frameOrdinal: 0, drawing: {
    geometry: { kind: 'pen', contours: [{ closed: true, commands: [
      { type: 'M', x: 100, y: 90 }, { type: 'C', c1x: 135, c1y: 10, c2x: 183, c2y: 88, x: 226, y: 40 },
      { type: 'L', x: 240, y: 88 }, { type: 'L', x: 152, y: 117 }, { type: 'Z' },
    ] }] }, fill: '#dd8822', stroke: null, opacity: 1,
  } });
  expect(arm.project.assets).toEqual(base.assets);
  const grouped = groupNativeGraphicNodes(arm.project, { animationId: id, frameOrdinal: 0, nodePaths: [eye.nodePath, arm.nodePath] });
  const extended = extendNativeGraphicExposure(grouped.project, { animationId: id, count: 4 });
  const model = definition(extended.project, id);
  expect(model.frames).toHaveLength(5);
  expect(model.structure?.frames[4]?.holdFromOrdinal).toBe(0);
  const exposed = evaluateFlaGraphicVisual({ definition: model, frameOrdinal: 4, mode: 'definition' });
  expect(exposed?.layers?.flatMap(layer => layer.nodes)).not.toHaveLength(0);
  const stablePath = [...grouped.groupPath, eye.nodePath[0]!];
  const changed = setNativeGraphicDrawing(extended.project, { animationId: id, frameOrdinal: 4, nodePath: stablePath, drawing: {
    geometry: { kind: 'pen', contours: nativeGraphicContours({ kind: 'ellipse', x: 30, y: 40, width: 82, height: 50 }) },
    fill: '#6633dd', stroke: { color: '#112244', width: 4 }, opacity: 1,
  } });
  expect(changed.authoredFrameOrdinal).toBe(0);
  expect(definition(ProjectSchema.parse(JSON.parse(JSON.stringify(changed.project))), id).flaGraphicSharedShapeOverrides?.['0']?.[JSON.stringify(stablePath)]?.regions[0])
    .toMatchObject({ fill: { color: '#6633dd' }, strokes: [{ lineWidth: 4 }] });
});

it('renders a standalone native instance on a hold using its structured artwork without requiring a baked image', () => {
  const { project, animationId } = buildNativeBitmapOnlyProject();
  const extended = extendNativeGraphicExposure(project, { animationId, count: 3 });
  const placed = placeGraphicLayer(extended.project, project.shots[0]!.id, animationId);
  const shot = placed.project.shots[0]!;
  const stage = buildStageRenderModel(placed.project, evaluateExportShotAtTime(placed.project, shot, 83),
    Object.fromEntries(placed.project.assets.map(asset => [asset.id, 'blob:' + asset.id])));
  const instance = stage.layers.find(layer => layer.id === placed.layerId)!;
  expect(instance.visual?.flaGraphic?.structureFrame).toBeDefined();
  expect(instance.sourceUrl).toBe('');
  expect(instance.parts).toHaveLength(1);
  expect(instance.resources?.map(row => row.asset.id)).toEqual(instance.visual?.flaGraphic?.resourceAssetIds);
});

it('assembles the same editable source as a live vector part and formal output follows undoable node changes', () => {
  const actors = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Stage actor', parts: adaptivePartsFixture(IDS.assetChar).slice(0, 2),
  });
  const actor = actors.characters.at(-1)!;
  const source = createBlankNativeGraphicDefinition(actors, { name: 'Hand', width: 160, height: 120 });
  const empty = definition(source.project, source.animationId);
  const make = (width: number) => ({ geometry: { kind: 'rectangle' as const, x: 12, y: 12, width, height: 44 },
    fill: '#fcba86', stroke: { color: '#a02d39', width: 2 }, opacity: 1 });
  const initial = setNativeGraphicDrawing(source.project, { animationId: empty.id, frameOrdinal: 0, drawing: make(55) });
  const assembled = attachNativeGraphicPart(initial.project, { animationId: empty.id, characterId: actor.id,
    partName: 'Hand', x: 620, y: 340 });
  const placed = new LayerService().createFromAdaptiveCharacter(assembled.project, IDS.shot, actor.id, { x: 750, y: 400 });
  const visible = (project: Project) => {
    const shot = project.shots[0]!;
    return buildStageRenderModel(project, evaluateExportShotAtTime(project, shot, 0),
      Object.fromEntries(project.assets.map(row => [row.id, row.relativePath])))
      .layers.find(row => row.id === placed.layer.id)?.parts.find(row => row.id.includes(assembled.partId))?.flaGraphic;
  };
  const old = visible(placed.project);
  expect(old?.layers?.[0]?.nodes.some(node => node.source.authored === 'native')).toBe(true);
  const editor = new EditorProjectStore();
  editor.open('vector-assembly', placed.project);
  const changed = editor.editProject(project => setNativeGraphicDrawing(project, { animationId: empty.id, frameOrdinal: 0,
    nodePath: initial.nodePath, drawing: make(87) }).project, 'Move authored outline');
  expect(visible(changed)).not.toEqual(old);
  expect(visible(ProjectSchema.parse(JSON.parse(JSON.stringify(changed))))).toEqual(visible(changed));
  expect(editor.undo()).toBe(true);
  expect(visible(editor.getSnapshot()!.project)).toEqual(old);
  expect(editor.redo()).toBe(true);
  expect(visible(editor.getSnapshot()!.project)).toEqual(visible(changed));
  expect(changed.assets).toEqual(actors.assets);
});
