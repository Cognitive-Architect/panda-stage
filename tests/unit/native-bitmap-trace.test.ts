import { expect, it } from 'vitest';
import { traceBitmapToNativeGraphic } from '../../src/domain/native-bitmap-trace';
import { NativeBitmapTraceOptionsSchema } from '../../src/domain/models/nativeBitmapTrace';
import { attachNativeGraphicPart, createNativeGraphicFromSvgPlan, setNativeGraphicDrawing } from '../../src/domain/services/NativeGraphicDefinitionService';
import { ProjectSchema } from '../../src/domain/models/project';
import { FlaGraphicDefinitionSchema } from '../../src/domain/models/animation';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { LayerService } from '../../src/domain/services/LayerService';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';

function drawing() {
  const width = 48, height = 32, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 4; y < 28; y++) for (let x = 4; x < 44; x++) {
    if (x >= 12 && x < 17 && y >= 10 && y < 18) continue;
    data.set(x < 27 ? [204, 0, 65, 255] : [0, 130, 239, 255], 4 * (y * width + x));
  }
  return { width, height, data };
}

it('fits two reproducible colors and a transparent hole without changing source pixels', () => {
  const source = drawing(), original = source.data.slice();
  const dimensions = { width: 96, height: 64 };
  const settings = NativeBitmapTraceOptionsSchema.parse({ colors: 2 });
  const traced = traceBitmapToNativeGraphic(source, dimensions, settings);
  expect(traced).toEqual(traceBitmapToNativeGraphic(source, dimensions, settings));
  expect(traced.shapes).toHaveLength(2);
  expect(traced.shapes.some(shape => shape.region.contours.length === 2)).toBe(true);
  expect(traced.shapes[0]?.matrix).toMatchObject({ a: 2, d: 2 });
  expect(traceBitmapToNativeGraphic(source, dimensions, { ...settings, colors: 1 }).shapes).toHaveLength(1);
  expect(traceBitmapToNativeGraphic(source, dimensions, { ...settings, precision: 0.2, smoothing: 1 }).shapes)
    .not.toEqual(traced.shapes);
  expect(source.data).toEqual(original);
  expect(traced.warnings).toContainEqual(expect.objectContaining({ element: '原图' }));
});

it('commits one editable definition, then point editing undoes and redoes without changing original assets', () => {
  const source = drawing();
  const plan = traceBitmapToNativeGraphic(source, source, NativeBitmapTraceOptionsSchema.parse({ colors: 2 }));
  const project = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Trace actor', parts: adaptivePartsFixture(IDS.assetChar).slice(0, 2),
  });
  const actor = project.characters.at(-1)!;
  const editor = new EditorProjectStore();
  editor.open('C:/fixture/trace.pandastage', project);
  const result = editor.editProjectWithResult(current => {
    const created = createNativeGraphicFromSvgPlan(current, plan, { name: 'Hand-drawn eye' });
    return { project: created.project, value: created.animationId };
  }, 'Trace imported pixels');
  const attached = attachNativeGraphicPart(editor.getSnapshot()!.project, { animationId: result.value, characterId: actor.id,
    partName: 'Ink outline', x: 25, y: 40 });
  const placed = new LayerService().createFromAdaptiveCharacter(attached.project, IDS.shot, actor.id, { x: 80, y: 70 });
  editor.editProject(() => placed.project, 'Place traced part');
  const render = (p: typeof project) => buildStageRenderModel(p, evaluateExportShotAtTime(p, p.shots[0]!, 0), Object.fromEntries(p.assets.map(row => [row.id, row.relativePath])))
    .layers.find(layer => layer.id === placed.layer.id)?.parts.find(part => part.id.includes(attached.partId))?.flaGraphic;
  const originalVisible = render(placed.project);
  expect(originalVisible?.layers?.[0]?.nodes.some(node => node.source.authored === 'native')).toBe(true);
  const byId = (p: typeof project) => FlaGraphicDefinitionSchema.parse(p.animations.find(row => row.id === result.value));
  const saved = byId(editor.getSnapshot()!.project);
  const id = saved.structure!.frames[0]!.layers[0]!.nodes[0]!.id;
  const authored = saved.flaGraphicSharedShapeOverrides!['0']![JSON.stringify([id])]!.regions[0]!;
  const contours = structuredClone(authored.contours);
  const point = contours[0]!.commands[0]!;
  if (point.type === 'Z') throw new Error('No first point');
  point.x += 1;
  editor.editProject(current => setNativeGraphicDrawing(current, { animationId: result.value, frameOrdinal: 0, nodePath: [id],
    geometryOnly: true, drawing: { fill: authored.fill.color!, stroke: null, opacity: 1, geometry: { kind: 'pen', contours } },
  }).project, 'Adjust one point');
  const edited = byId(editor.getSnapshot()!.project);
  expect(edited).not.toEqual(saved);
  editor.undo();
  expect(byId(editor.getSnapshot()!.project)).toEqual(saved);
  editor.redo();
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editor.getSnapshot()!.project)));
  expect(byId(reopened)).toEqual(edited);
  expect(render(reopened)).toBeDefined();
  expect(render(reopened)).not.toEqual(originalVisible);
  expect(reopened.assets).toEqual(project.assets);
  editor.clear();
});

it('returns an empty, explicit preview for an image without visible pixels', () => {
  const pixels = { width: 12, height: 12, data: new Uint8ClampedArray(12 * 12 * 4) };
  const plan = traceBitmapToNativeGraphic(pixels, pixels, NativeBitmapTraceOptionsSchema.parse({}));
  expect(plan.shapes).toEqual([]);
  expect(plan.warnings[0]?.reason).toContain('没有');
  expect(() => createNativeGraphicFromSvgPlan(buildProject(), plan)).toThrow(/工程未更改/);
});
