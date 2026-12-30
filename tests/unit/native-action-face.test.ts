import { describe, expect, it } from 'vitest';
import { nativeActionFace } from '../../src/domain/selectors/nativeActionFace';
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
