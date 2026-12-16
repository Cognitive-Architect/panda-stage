import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Window } from 'happy-dom';
import { planEditableSvg, exportNativeGraphicSvg } from '../../src/domain/native-graphic-svg';
import { createNativeGraphicFromSvgPlan, setNativeGraphicDrawing } from '../../src/domain/services/NativeGraphicDefinitionService';
import { FlaGraphicDefinitionSchema } from '../../src/domain/models/animation';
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
    const eye = a.structure!.frames[0]!.layers[0]!.nodes[0]!;
    const contours = structuredClone(plan.shapes[0]!.region.contours);
    const point = contours[0]!.commands[1]!;
    if (point.type !== 'Q') throw new Error('Quadratic handle did not survive SVG import');
    point.cy = 20;
    const edit = setNativeGraphicDrawing(installed.project, {
      animationId: a.id, frameOrdinal: 0, nodePath: [eye.id], geometryOnly: true,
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
});
