import { describe, expect, it } from 'vitest';
import {
  affineRectViewportRelation,
  localizeAbsoluteLeafMatrix,
  multiplyAffineMatrices,
} from '../../src/shared/affine-matrix';

describe('shared affine matrix localization', () => {
  it('uses parent inverse times the dragged absolute leaf matrix under rotation, scale, and translation', () => {
    const parent = { a: 0, b: 2, c: -2, d: 0, tx: 20, ty: 10 };
    const childLocal = { a: 1, b: 0.25, c: 0, d: 1, tx: 2, ty: 3 };
    const draggedLocal = { ...childLocal, tx: 9, ty: -4 };
    const originalAbsolute = multiplyAffineMatrices(parent, childLocal);
    const draggedAbsolute = multiplyAffineMatrices(parent, draggedLocal);

    const localized = localizeAbsoluteLeafMatrix(parent, draggedAbsolute);

    expect(localizeAbsoluteLeafMatrix(parent, originalAbsolute)).toEqual({ ok: true, value: childLocal });
    expect(localized).toEqual({ ok: true, value: draggedLocal });
  });

  it('fails closed for a singular Group transform', () => {
    expect(localizeAbsoluteLeafMatrix(
      { a: 0, b: 0, c: 0, d: 0, tx: 5, ty: 6 },
      { a: 1, b: 0, c: 0, d: 1, tx: 8, ty: 9 },
    )).toEqual({
      ok: false,
      message: 'Cannot localize an absolute XFL child matrix under a singular parent group',
    });
  });
});


it('distinguishes viewport overlap, touching, outside and unknown, retaining the prop review margin', () => {
  const rect={x:-1,y:-1,width:2,height:2};
  const matrix={a:1,b:0,c:0,d:1,tx:-1,ty:5};
  expect(affineRectViewportRelation(matrix,rect,10,10)).toBe('touching');
  expect(affineRectViewportRelation({...matrix,tx:-0.5},rect,10,10)).toBe('overlap');
  expect(affineRectViewportRelation({...matrix,tx:-2},rect,10,10)).toBe('outside');
  expect(affineRectViewportRelation({...matrix,tx:-2},rect,10,10,1)).toBe('touching');
  expect(affineRectViewportRelation({...matrix,tx:-2.1},rect,10,10,1)).toBe('outside');
  expect(affineRectViewportRelation({...matrix,a:0},rect,10,10)).toBe('unknown');
  expect(affineRectViewportRelation({...matrix,tx:Infinity},rect,10,10)).toBe('unknown');
});
