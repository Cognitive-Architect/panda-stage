import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Window } from 'happy-dom';
import { planEditableSvg, exportNativeGraphicSvg } from '../../src/domain/native-graphic-svg';
import { createNativeGraphicFromSvgPlan, setNativeGraphicDrawing } from '../../src/domain/services/NativeGraphicDefinitionService';
import { FlaGraphicDefinitionSchema } from '../../src/domain/models/animation';
import { pickFlaShapeRegionAtPoint } from '../../src/domain/fla-shape-vector';
import { ProjectSchema } from '../../src/domain/models/project';
import { buildProject } from './domain/testProject';

const source = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="10 20 80 60">' +
  '<script>void 0</script><foreignObject/><image href="https://example.invalid/no-fetch"/>' +
  '<g transform="translate(2 3)" fill="#d24" stroke="rgb(12,40,60)" stroke-width="2">' +
  '<path id="eye" onclick="void 0" fill-rule="evenodd" fill-opacity=".7" stroke-opacity=".4" stroke-linejoin="bevel" ' +
  'd="M20 35 Q30 23 40 35 C45 45 32 56 20 35Z M24 37 L30 38 L30 42Z"/>' +
  '<path fill="url(#gradient)" d="M10 10L20 20L20 10Z"/></g>' +
  '<path fill="none" stroke="#ff0" d="M10 30 A7 7 0 0 1 24 30"/></svg>';

beforeAll(() => vi.stubGlobal('DOMParser', new Window().DOMParser));
afterAll(() => vi.unstubAllGlobals());

describe('editable SVG geometry, not imported markup', () => {
  it('warns on unsafe and unsupported content while normalizing compatible geometry', () => {
    const plan = planEditableSvg(source);
    expect(plan).toMatchObject({ width: 160, height: 120 });
    expect(plan.shapes).toHaveLength(2);
    expect(plan.shapes[0]?.matrix).toEqual({ a: 2, b: 0, c: 0, d: 2, tx: -16, ty: -34 });
    expect(plan.shapes[0]?.region.fill).toMatchObject({ color: '#dd2244', opacity: 0.7, fillRule: 'evenodd' });
    expect(plan.shapes[0]?.region.strokes[0]).toMatchObject({ color: '#0c283c', opacity: 0.4, lineJoin: 'bevel', lineWidth: 2 });
    expect(plan.shapes[1]?.region.contours[0]?.commands.some(command => command.type === 'C')).toBe(true);
    expect(plan.warnings).toHaveLength(5);
    expect(() => planEditableSvg('<!DOCTYPE svg><svg/>')).toThrow(/DTD/);
  });

  it('preserves native structure, stroke and holes through point edit, project reopen and exported SVG reimport', () => {
    const original = buildProject();
    const originalJson = JSON.stringify(original);
    const plan = planEditableSvg(source);
    expect(JSON.stringify(original)).toBe(originalJson);
    const installed = createNativeGraphicFromSvgPlan(original, plan, { name: 'Vector eye' });
    const a = FlaGraphicDefinitionSchema.parse(installed.project.animations.find(row => row.id === installed.animationId));
    const wrapper = a.structure!.frames[0]!.layers[0]!.nodes[0]!;
    if (wrapper.type !== 'group') throw Error('Missing anonymous SVG group');
    const eye = wrapper.children[0]!;
    const contours = structuredClone(plan.shapes[0]!.region.contours);
    const point = contours[0]!.commands[1]!;
    if (point.type !== 'Q') throw new Error('Quadratic handle did not survive SVG import');
    point.cy = 20;
    const edit = setNativeGraphicDrawing(installed.project, {
      animationId: a.id, frameOrdinal: 0, nodePath: [wrapper.id, eye.id], geometryOnly: true,
      drawing: { geometry: { kind: 'pen', contours }, fill: "#dd2244", stroke: null, opacity: 1 },
    });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(edit.project)));
    const b = FlaGraphicDefinitionSchema.parse(reopened.animations.find(row => row.id === a.id));
    const out = exportNativeGraphicSvg(b, 0);
    expect(out).toMatchObject({ elements: 2, warnings: [] });
    expect(out.svg).not.toMatch(/script|foreignObject|example\.invalid|onclick/);
    const roundtrip = planEditableSvg(out.svg);
    expect(roundtrip.shapes[0]!.matrix).toEqual(plan.shapes[0]!.matrix);
    expect(roundtrip.shapes[0]!.region.contours).toEqual(contours);
    expect(roundtrip.shapes[0]!.region.fill).toEqual(plan.shapes[0]!.region.fill);
    expect(roundtrip.shapes[0]!.region.strokes[0]!.commands).toEqual(contours[0]!.commands);
    expect(roundtrip.shapes[0]!.region.strokes[0]).toMatchObject({ lineJoin: 'bevel', opacity: 0.4 });
    expect(reopened.assets).toEqual(original.assets);
    expect(JSON.stringify(original)).toBe(originalJson);
  });

  it('normalizes one, two or capped corner radii into editable curves and keeps the stroke closed', () => {
    const plan = planEditableSvg('<svg width="100" height="80"><g id="印框">' +
      '<rect x="10" y="12" width="64" height="24" rx="9" fill="#a8312b" stroke="#663311"/>' +
      '<rect width="60" height="30" ry="7"/><rect width="50" height="24" rx="99" ry="5"/>' +
      '<rect width="20" height="16" rx="8" ry="0"/></g></svg>');
    expect(plan.warnings).toEqual([]);
    expect(plan.shapes).toHaveLength(4);
    const first = plan.shapes[0]!.region;
    expect(first.contours[0]!.closed).toBe(true);
    expect(first.strokes[0]).toMatchObject({ closed: true, color: '#663311' });
    expect(first.contours[0]!.commands.filter(c => c.type === 'C')).toHaveLength(4);
    expect(first.contours[0]!.commands).toContainEqual(expect.objectContaining({ x: 19, y: 12 }));
    expect(plan.shapes[1]!.region.contours[0]!.commands).toContainEqual(expect.objectContaining({ x: 7, y: 0 }));
    expect(plan.shapes[2]!.region.contours[0]!.commands).toContainEqual(expect.objectContaining({ x: 25, y: 0 }));
    expect(plan.shapes[2]!.region.contours[0]!.commands).toContainEqual(expect.objectContaining({ x: 50, y: 5 }));
    expect(plan.shapes[3]!.region.contours[0]!.commands.some(c => c.type === 'C')).toBe(false);
    const bad = planEditableSvg('<svg width="100" height="80"><rect width="50" height="30" ry="-4"/></svg>');
    expect(bad.shapes).toEqual([]);
    expect(bad.warnings).toHaveLength(1);
  });

  it('keeps nested groups distinct, preserves their transforms and edits just one wing through SVG round-trip', () => {
    const plan = planEditableSvg('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="0 0 80 60">' +
      '<g id="风筝" transform="translate(30 4)"><path d="M0 2L0 45" stroke="black" fill="none"/>' +
      '<g aria-label="翼 &amp; 线" transform="scale(2)"><rect width="7" height="9" transform="translate(2 3)" fill="#ea2211"/>' +
      '<rect width="5" height="5" fill="#13a479"/></g><g aria-label="翼 &amp; 线"><circle r="5"/></g></g>' +
      '<g><image/></g><rect width="2" height="2"/></svg>');
    const added = createNativeGraphicFromSvgPlan(buildProject(), plan, { name: '纸鸢' });
    const read = (project: typeof added.project) => FlaGraphicDefinitionSchema.parse(project.animations.find(row => row.id === added.animationId));
    const roots = read(added.project).structure!.frames[0]!.layers[0]!.nodes;
    expect(roots.map(node => node.type)).toEqual(['group', 'opaque']);
    const kite = roots[0]!;
    if (kite.type !== 'group') throw Error('Missing kite');
    expect(kite).toMatchObject({ groupId: '风筝', localTransform: { tx: 60, ty: 8, a: 2, d: 2 } });
    expect(kite.children.map(node => node.drawOrder)).toEqual([0, 1, 2]);
    const wing = kite.children[1]!;
    if (wing.type !== 'group') throw Error('Missing wing');
    expect(wing).toMatchObject({ groupId: '翼 & 线', localTransform: { a: 2, d: 2 } });
    expect(kite.children[2]!).toMatchObject({ groupId: '翼 & 线' });
    expect(wing.id).not.toBe(kite.children[2]!.id);
    expect(wing.children[0]!.localTransform).toMatchObject({ tx: 2, ty: 3 });
    const nodePath = [kite.id, wing.id, wing.children[0]!.id];
    const region = plan.shapes[1]!.region;
    const edit = setNativeGraphicDrawing(added.project, { animationId: added.animationId, frameOrdinal: 0, nodePath,
      regionRef: region.regionRef, paintEdits: ['fill'], drawing: { geometry: { kind: 'pen', contours: region.contours },
        fill: '#ff9933', stroke: null, opacity: 1 } });
    const result = exportNativeGraphicSvg(read(ProjectSchema.parse(JSON.parse(JSON.stringify(edit.project)))), 0);
    expect(result).toMatchObject({ elements: 5, warnings: [] });
    const roundtrip = planEditableSvg(result.svg);
    expect(roundtrip.warnings).toEqual([]);
    expect(roundtrip.shapes.map(shape => shape.matrix)).toEqual(plan.shapes.map(shape => shape.matrix));
    expect(roundtrip.shapes[1]!.region.fill).toMatchObject({ color: '#ff9933' });
    expect(roundtrip.shapes[2]!.region.fill).toEqual(plan.shapes[2]!.region.fill);
    const restored = createNativeGraphicFromSvgPlan(buildProject(), roundtrip);
    const restoredRoot = FlaGraphicDefinitionSchema.parse(restored.project.animations.find(row => row.id === restored.animationId));
    expect(restoredRoot.structure!.frames[0]!.layers[0]!.nodes[0]).toMatchObject({
      groupId: '风筝', children: [{ type: 'opaque' }, { groupId: '翼 & 线' }, { groupId: '翼 & 线' }],
    });
  });

  it('recolors fill and stroke separately with an even-odd hole and dissimilar opacity and joins', () => {
    const plan = planEditableSvg('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80">' +
      '<path d="M5 5H75V75H5Z M30 30H50V50H30Z" fill="#dd2244" fill-rule="evenodd" fill-opacity=".7" ' +
      'stroke="#244464" stroke-opacity=".4" stroke-width="3" stroke-linejoin="bevel" stroke-linecap="square"/></svg>');
    const installed = createNativeGraphicFromSvgPlan(buildProject(), plan);
    const read = (project: typeof installed.project) => FlaGraphicDefinitionSchema.parse(project.animations.find(row => row.id === installed.animationId));
    const nodePath = [read(installed.project).structure!.frames[0]!.layers[0]!.nodes[0]!.id];
    const original = plan.shapes[0]!.region;
    const base = { animationId: installed.animationId, frameOrdinal: 0, nodePath, regionRef: original.regionRef };
    const drawing = { geometry: { kind: 'pen' as const, contours: original.contours }, fill: '#28ff16',
      stroke: { color: '#8100ff', width: 12 }, opacity: 1 };
    const recolorStroke = setNativeGraphicDrawing(installed.project, { ...base, drawing, paintEdits: ['stroke-color'] });
    const afterStroke = planEditableSvg(exportNativeGraphicSvg(read(recolorStroke.project), 0).svg).shapes[0]!.region;
    expect(afterStroke.fill).toEqual(original.fill);
    expect(afterStroke.strokes).toEqual(original.strokes.map(row => ({ ...row, color: '#8100ff' })));
    const recolorFill = setNativeGraphicDrawing(recolorStroke.project, { ...base, drawing, paintEdits: ['fill'] });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(recolorFill.project)));
    const afterFill = planEditableSvg(exportNativeGraphicSvg(read(reopened), 0).svg).shapes[0]!.region;
    expect(afterFill.fill).toMatchObject({ fillRule: 'evenodd', opacity: 0.7, color: '#28ff16' });
    expect(afterFill.strokes).toEqual(afterStroke.strokes);
    expect(pickFlaShapeRegionAtPoint([afterFill], 40, 40, 0)).toBeFalsy();
    expect(pickFlaShapeRegionAtPoint([afterFill], 18, 18, 0)).toBeTruthy();
  });
});
