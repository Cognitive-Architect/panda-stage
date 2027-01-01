import { describe, expect, it } from 'vitest';
import { prepareNativeActionLayers } from '../../src/domain/selectors/nativeActionLayers';
import { nativeFaceRegion } from '../../src/domain/selectors/nativeFaceRegion';
import { nativeActionFace, nativeActionFaceFromVisual } from '../../src/domain/selectors/nativeActionFace';
import { evaluateFlaGraphicVisual } from '../../src/domain/evaluate-fla-graphic';
import { isFlaGraphicDefinition } from '../../src/domain/models/animation';
import { graphicFaceProject } from '../helpers/graphicFaceProject';
import type { FlaGraphicStructureFrame, FlaGraphicStructureNode } from '../../src/domain/models/flaGraphicStructure';
import { invertAffineMatrix, multiplyAffineMatrices, projectAffinePoint } from '../../src/shared/affine-matrix';
import { buildProject, IDS } from './domain/testProject';

const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
function shape(id: string, width = 100, height = 120, path = 'M 0 0 L 100 0 L 50 120 Z') {
  return {
    id, drawOrder: 0, type: 'opaque', opaqueKind: 'shape', localTransform: identity,
    fallbackScope: 'subtree', fallbackAssetId: id,
    fallbackViewBox: { x: 10, y: -20, width, height }, coveragePathData: [path],
  } satisfies FlaGraphicStructureNode;
}
function group(id: string, children: FlaGraphicStructureNode[], localTransform = identity) {
  return { type: 'group', groupId: id, id, drawOrder: 0, localTransform, children } satisfies FlaGraphicStructureNode;
}
function frame(name: string, ...nodes: FlaGraphicStructureNode[]): FlaGraphicStructureFrame {
  return { ordinal: 0, layers: [{ name, nodes }] };
}

describe('native action face placement', () => {
  it('retains a moving hand between foreground runs and reuses only the same pose', () => {
    const project = graphicFaceProject();
    const definition = project.animations.find(isFlaGraphicDefinition)!;
    const pose = frame('身体', shape('body'));
    for (const name of ['底稿', '刘海', '抬手', '斗笠']) pose.layers.push({ name, nodes: [shape(name)] });
    definition.structure!.frames[0] = pose;
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' })!;
    const prepared = prepareNativeActionLayers(visual, ['底稿'])!;
    expect(prepared.counts).toEqual({ backStaticCount: 1, dynamicCount: 2, frontOccluderCount: 2 });
    expect(prepared.front.map(run => run.layers?.map(layer => layer.name))).toEqual([['刘海'], ['抬手'], ['斗笠']]);
    expect(prepareNativeActionLayers(visual, ['底稿'])).toBe(prepared);
    const turned = { ...visual, layers: visual.layers!.filter(row => row.name !== '抬手') };
    expect(prepareNativeActionLayers(turned, ['底稿'])?.counts.dynamicCount).toBe(1);
  });

  it('fits the uncovered profile in face space before applying rotation, mirror and viewBox once', () => {
    const project = graphicFaceProject();
    const definition = project.animations.find(isFlaGraphicDefinition)!;
    const turn = { a: 0, b: -1, c: -1, d: 0, tx: 200, ty: 100 };
    const profile = shape('skin', 100, 100, 'M 10 -20 H 85 V 80 H 10 Z');
    const beard = shape('beard', 100, 100, 'M 10 30 H 110 V 80 H 10 Z');
    const full = shape('back', 100, 100, 'M 10 -20 H 110 V 80 H 10 Z');
    const pose = frame('右侧脸', group('head', [profile], turn));
    pose.layers.unshift({ name: '头发', nodes: [group('hair', [full], turn)] });
    pose.layers.push({ name: '胡子', nodes: [group('chin', [beard], turn)] });
    definition.structure!.frames[0] = pose;
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' })!;
    const face = nativeActionFaceFromVisual(visual, project.assets)!;
    expect(face.path).toEqual(['head', 'skin']);
    // Back hair cannot occlude. The beard covers the bottom half, not the side.
    expect(nativeFaceRegion(visual, face)).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, tx: 0.25, ty: 0 });
    expect(nativeFaceRegion({ ...visual, layers: visual.layers!.slice(0, 2) }, face))
      .toEqual({ a: 0.75, b: 0, c: 0, d: 0.75, tx: 0, ty: 0.125 });
    const held = structuredClone(visual);
    for (const layer of held.layers!) {
      const leaf = layer.nodes[0]!.children[0]!.source;
      if (leaf.type === 'opaque') delete leaf.coveragePathData;
    }
    const heldFace = nativeActionFaceFromVisual(held, project.assets, face)!;
    expect(nativeFaceRegion(held, heldFace, definition.structure)).toEqual(nativeFaceRegion(visual, face));
  });

  it('locates the face base inside a named layer before the same-layer occluder and hat', () => {
    const pose = frame('脸', group('base', [shape('skin')], { ...identity, tx: 50, ty: 30 }),
      { ...shape('fringe', 100, 10, 'M 0 0 L 100 0 L 0 10 Z'), drawOrder: 1 });
    pose.layers.unshift({ name: '头发', nodes: [shape('back', 400, 400)] });
    pose.layers.push({ name: '帽子', nodes: [shape('hat', 300, 300)] });
    expect(nativeActionFace(pose, [])).toMatchObject({
      layerIndex: 1, nodeIndex: 0, matrix: { a: 100, b: 0, c: 0, d: 120, tx: 60, ty: 10 },
    });
  });

  it('tracks the same contour across anonymous later frames with new ids, scaling, rotation and a flip', () => {
    const rest = nativeActionFace(frame('头部', shape('base')), [])!;
    const pose = frame('图层_2', shape('other', 300, 240, 'M 0 0 L 300 0 L 0 240 Z'), {
      ...group('outer', [group('inner', [shape('new-id')], { ...identity, tx: 5 })],
        { a: 0, b: -2, c: -3, d: 0, tx: 200, ty: 400 }), drawOrder: 1,
    });
    pose.ordinal = 4;
    expect(nativeActionFace(pose, [])).toBeUndefined();
    const current = nativeActionFace(pose, [], rest)!;
    expect(current.nodeIndex).toBe(1);
    const transform = multiplyAffineMatrices(current.matrix, invertAffineMatrix(rest.matrix)!);
    expect(projectAffinePoint(transform, { x: 60, y: 40 })).toEqual({ x: 80, y: 270 });
  });

  it('tracks shared bitmap assets, without matching unrelated images of the same size', () => {
    const assets = buildProject().assets;
    const image = { type: 'bitmap', bitmapRef: 'A', assetId: IDS.assetChar, localTransform: identity,
      drawOrder: 0, id: 'A' } satisfies FlaGraphicStructureNode;
    const rest = nativeActionFace(frame('face_base', image), assets)!;
    expect(rest.matrix.a).toBe(640);
    expect(nativeActionFace(frame('Other', { ...image, id: 'B' }), assets, rest)?.nodeIndex).toBe(0);
    expect(nativeActionFace(frame('Other', { ...image, assetId: IDS.assetChar2 }), assets, rest)).toBeUndefined();
  });

  it('does not guess between repeated copies of the same contour without a name or binding', () => {
    const rest = nativeActionFace(frame('脸', shape('base')), [])!;
    const next = frame('图层', shape('a'), group('small', [shape('b')], { ...identity, a: 0.7, d: 0.7 }));
    expect(nativeActionFace(next, [], rest)).toBeUndefined();
    expect(nativeActionFace(next, [], rest, ['small'])?.nodeIndex).toBe(1);
    next.layers.push({ name: '图层_2', nodes: [{
      type: 'symbol', symbolRef: '演员/脸底', id: 'head', localTransform: identity, drawOrder: 0,
      children: [shape('c')],
    }] });
    expect(nativeActionFace(next, [], rest)?.layerIndex).toBe(1);
  });

  it('uses expanded symbol paths and evaluated transforms, including the SVG origin exactly once', () => {
    const project = graphicFaceProject();
    const definition = project.animations.find(isFlaGraphicDefinition)!;
    const structure = definition.structure!;
    structure.frames[0] = frame('anonymous',
      { ...shape('foreground', 40, 10), drawOrder: 2 },
      { type: 'symbol', symbolRef: '头部', nestedDefinitionId: 'head', id: 'instance',
        localTransform: { ...identity, tx: 40, ty: 70 }, drawOrder: 1 },
      { ...shape('background', 180, 180), drawOrder: 0 });
    structure.symbolDefinitions = {
      head: {
        symbolRef: '头部', sourceFrameCount: 13,
        children: [{ ...shape('skin'), sourceAddress: 'head/skin', fallbackAssetId: IDS.assetChar }],
        timeline: { tracks: [{
          trackId: 'addr:head/skin',
          keyframes: [0, 250].map(timeMs => ({
            timeMs, easing: 'linear' as const,
            transform: { tx: timeMs / 5, ty: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 },
          })),
        }] },
      },
    };
    const at = (internalTimeMs: number) => evaluateFlaGraphicVisual({
      definition, frameOrdinal: 0, mode: 'instance', internalTimeMs,
    })!;
    const first = nativeActionFaceFromVisual(at(0), project.assets)!;
    expect(first).toMatchObject({
      layerIndex: 0, nodeIndex: 1, path: ['instance', 'skin'],
      matrix: { a: 100, b: 0, c: 0, d: 120, tx: 50, ty: 50 },
    });
    const later = at(250);
    const current = nativeActionFaceFromVisual(later, project.assets, first, ['instance'])!;
    expect(current.matrix.tx).toBeCloseTo(100);
    expect(current.path).toEqual(later.layers![0]!.nodes[1]!.children[0]!.path);
    expect(nativeActionFaceFromVisual({ ...later, layers: null }, project.assets, first)).toBeUndefined();
  });

  it('honors a manual subtree path only within its own hierarchy', () => {
    const pose = frame('图层', group('parent', [shape('larger', 400), shape('chosen')]));
    expect(nativeActionFace(pose, [], undefined, ['parent', 'chosen'])?.matrix.a).toBe(100);
    expect(nativeActionFace(pose, [], undefined, ['wrong', 'chosen'])).toBeUndefined();
    expect(nativeActionFace(pose, [], undefined, ['parent', 'missing'])).toBeUndefined();
  });

  it('declines ambiguous, invisible, singular or frame-cropped artwork', () => {
    expect(nativeActionFace(frame('脸', shape('a'), shape('b')), [])).toBeUndefined();
    expect(nativeActionFace(frame('头发', shape('hair')), [])).toBeUndefined();
    expect(nativeActionFace(frame('face', { ...group('hidden', [shape('base')]), opacity: 0 }), [])).toBeUndefined();
    expect(nativeActionFace(frame('head', group('g', [shape('x')], { ...identity, d: 0 })), [])).toBeUndefined();
    expect(nativeActionFace(frame('脸底', { ...shape('crop'), fallbackScope: 'frame-crop' }), [])).toBeUndefined();
  });
});
