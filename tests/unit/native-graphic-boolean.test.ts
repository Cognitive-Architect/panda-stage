import { expect, it } from 'vitest';
import { computeNativeGraphicBoolean, type NativeGraphicBooleanOperation } from '../../src/domain/native-graphic-boolean';
import { nativeGraphicContours } from '../../src/domain/native-graphic-drawing';
import { computeFlaShapeRegionBounds, pickFlaShapeRegionAtPoint, type FlaEditableShapeRegion } from '../../src/domain/fla-shape-vector';
import { createBlankNativeGraphicDefinition, setNativeGraphicDrawing } from '../../src/domain/services/NativeGraphicDefinitionService';
import { nativeGraphicBoolean } from '../../src/domain/native-graphic-geometry';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { isNativeFlaGraphicDefinition } from '../../src/domain/models/animation';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

const rect = (x: number, y: number, width: number, height: number) =>
  nativeGraphicContours({ kind: 'rectangle', x, y, width, height })[0]!;
const region = (regionRef: string, contours: FlaEditableShapeRegion['contours'], color: string): FlaEditableShapeRegion => ({
  regionRef, contours, fill: { kind: 'solid', fillRule: 'evenodd', color, opacity: 1 }, strokes: [],
  bounds: computeFlaShapeRegionBounds({ contours, strokes: [] }),
});
const hit = (regions: FlaEditableShapeRegion[], point: readonly [number, number]) =>
  Boolean(pickFlaShapeRegionAtPoint(regions, point[0], point[1], 0));

it('performs all four true Boolean fills with a hole and a second disjoint contour', () => {
  const a = region('left', [rect(0, 0, 100, 100), rect(30, 30, 40, 40), rect(150, 10, 20, 20)], '#00ff99');
  const b = region('right', [rect(50, 10, 65, 80)], '#9911ff');
  const expected: Record<NativeGraphicBooleanOperation, boolean[]> = {
    union: [true, false, true, true, true, true],
    difference: [true, false, false, false, false, true],
    intersect: [false, false, false, true, false, false],
    exclude: [true, false, true, false, true, true],
  };
  const points = [[10, 10], [40, 40], [60, 50], [85, 50], [111, 50], [160, 15]] as const;
  for (const operation of Object.keys(expected) as NativeGraphicBooleanOperation[]) {
    const result = computeNativeGraphicBoolean([a], [b], operation);
    expect(points.map(point => hit(result, point))).toEqual(expected[operation]);
    expect(result.every(shape => shape.contours.every(contour => contour.commands.at(-1)?.type === 'Z'))).toBe(true);
  }
  expect(computeNativeGraphicBoolean([a], [region('hole', [rect(40, 40, 10, 10)], '#000000')], 'intersect')).toEqual([]);
  const styles = computeNativeGraphicBoolean([a], [b], 'union');
  expect(pickFlaShapeRegionAtPoint(styles, 85, 50)?.fill.color).toBe('#00ff99');
  expect(pickFlaShapeRegionAtPoint(styles, 111, 50)?.fill.color).toBe('#9911ff');
});

it('keeps editable cubic curves across a real mirrored and scaled Graphic Boolean and undoes both operands together', () => {
  const art = createBlankNativeGraphicDefinition(buildProject(), { name: 'Boolean example', width: 240, height: 200 });
  const ellipse = setNativeGraphicDrawing(art.project, { animationId: art.animationId, frameOrdinal: 0, drawing: {
    geometry: { kind: 'ellipse', x: 25, y: 25, width: 110, height: 100 }, fill: '#2288dd', stroke: null, opacity: 1,
  } });
  const cutter = setNativeGraphicDrawing(ellipse.project, { animationId: art.animationId, frameOrdinal: 0, drawing: {
    geometry: { kind: 'rectangle', x: 0, y: 0, width: 30, height: 140 }, fill: '#ffee66', stroke: null, opacity: 1,
  } });
  const definition = (project: Project) => {
    const row = project.animations.find(row => row.id === art.animationId);
    if (!row || !isNativeFlaGraphicDefinition(row)) throw new Error('Missing native Graphic');
    return row;
  };
  const withFlip = ProjectSchema.parse({ ...cutter.project, animations: cutter.project.animations.map(row => {
    if (row.id !== art.animationId || !isNativeFlaGraphicDefinition(row)) return row;
    return { ...row, structure: { ...row.structure!, frames: row.structure!.frames.map(frame => ({ ...frame,
      layers: frame.layers.map(layer => ({ ...layer, nodes: layer.nodes.map(node => node.id === cutter.nodePath[0]
        ? { ...node, localTransform: { a: -1.5, b: 0, c: 0, d: 1, tx: 160, ty: 0 } } : node) })),
    })) } };
  }) });
  const args = { animationId: art.animationId, frameOrdinal: 0, leftPath: ellipse.nodePath,
    rightPath: cutter.nodePath, operation: 'difference' as const };
  const preview = nativeGraphicBoolean(withFlip, args);
  expect(preview.project).toBe(withFlip);
  expect(preview.regions[0]?.contours.some(row => row.commands.some(command => command.type === 'C'))).toBe(true);
  expect(hit(preview.regions, [55, 65])).toBe(true);
  expect(hit(preview.regions, [125, 65])).toBe(false);
  const editor = new EditorProjectStore();
  editor.open('edit-boolean', withFlip);
  const committed = editor.editProject(project => nativeGraphicBoolean(project, { ...args, apply: true }).project);
  expect(definition(committed).structure?.frames[0]?.layers[0]?.nodes).toHaveLength(1);
  expect(definition(committed).structure?.frames[0]?.layers[0]?.nodes[0]?.id).toBe(ellipse.nodePath[0]);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(committed)));
  expect(definition(reopened).flaGraphicSharedShapeOverrides?.['0']?.[JSON.stringify(ellipse.nodePath)]?.regions).toEqual(preview.regions);
  expect(editor.undo()).toBe(true);
  expect(definition(editor.getSnapshot()!.project).structure?.frames[0]?.layers[0]?.nodes).toHaveLength(2);
});

it('edits each styled region of a union by stable identity without changing its sibling', () => {
  const art = createBlankNativeGraphicDefinition(buildProject(), { name: 'Two-color union', width: 100, height: 100 });
  const common = { animationId: art.animationId, frameOrdinal: 0 };
  const shape = (x: number, fill: string) =>
    ({ geometry: { kind: 'rectangle' as const, x, y: 10, width: 40, height: 50 }, fill, stroke: null, opacity: 1 });
  const a = setNativeGraphicDrawing(art.project, { ...common, drawing: shape(10, '#ff0044') });
  const b = setNativeGraphicDrawing(a.project, { ...common, drawing: shape(30, '#0099ff') });
  const union = nativeGraphicBoolean(b.project, { ...common, leftPath: a.nodePath, rightPath: b.nodePath, operation: 'union', apply: true });
  const regions = (project: Project) => {
    const node = project.animations.find(row => row.id === art.animationId);
    if (!node || !isNativeFlaGraphicDefinition(node)) throw new Error('Missing Graphic');
    return node.flaGraphicSharedShapeOverrides!['0']![JSON.stringify(a.nodePath)]!.regions;
  };
  expect(union.regions).toHaveLength(2);
  const editor = new EditorProjectStore();
  editor.open('region-undo', union.project);
  for (const [index, region] of union.regions.entries()) {
    const before = regions(editor.getSnapshot()!.project);
    const contours = structuredClone(region.contours);
    const point = contours[0]!.commands[0]!;
    if (point.type !== 'M') throw new Error('Missing outline start');
    point.y += 3;
    const after = editor.editProject(project => setNativeGraphicDrawing(project, {
      ...common, nodePath: a.nodePath, regionRef: region.regionRef, paintEdits: [],
      drawing: { geometry: { kind: 'pen', contours }, fill: region.fill.color!, stroke: null, opacity: 1 },
    }).project);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(after)));
    expect(regions(reopened)[index]).toMatchObject({ regionRef: region.regionRef, fill: region.fill, contours });
    expect(regions(reopened)[1 - index]).toEqual(before[1 - index]);
  }
  expect(editor.undo()).toBe(true);
  expect(regions(editor.getSnapshot()!.project)[1]).toEqual(union.regions[1]);
});
