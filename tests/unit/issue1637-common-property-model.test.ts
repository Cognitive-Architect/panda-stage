import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime, LayerMotionService, LayerService, type Project } from '../../src/domain';
import {
  applyBatchPropertyEdit,
  projectBatchPropertyRows,
  type BatchProperty,
} from '../../src/renderer/features/properties/batchPropertyEditing';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { buildProject, IDS } from './domain/testProject';

const C = '91000000-0000-4000-8000-0000000000aa';
const layers = [IDS.layerAsset, IDS.layerChar, C] as const;
const shotOf = (p: Project) => p.shots.find(({ id }) => id === IDS.shot)!;
const byId = (p: Project, id: string) => shotOf(p).layers.find(layer => layer.id === id)!;
const xValues = (p: Project) => layers.map(id => byId(p, id).x);
const row = (p: Project, property: BatchProperty, time = 0, key = false) =>
  projectBatchPropertyRows(p, IDS.shot, layers, layers[0], time, key).find(item => item.property === property)!;
const edit = (
  p: Project, property: BatchProperty, mode: 'absolute' | 'relative', value: number, time = 0, key = false,
) => applyBatchPropertyEdit(p, IDS.shot, layers, layers[0], time, key, property, mode, value);

function makeProject(): Project {
  const project = buildProject();
  const first = byId(project, layers[0]);
  const second = byId(project, layers[1]);
  first.x = 100.12345678901;
  second.x = 200;
  shotOf(project).layers.push({ ...first, id: C, name: '第三个', x: 300, y: 777.33333333, zIndex: 3 });
  return project;
}

describe('#1637 common property projection and pure commands', () => {
  it('projects same vs mixed values and writes absolute values or per-object relative deltas across an image and a character', () => {
    const original = makeProject();
    expect(row(original, 'x')).toMatchObject({ value: null, editableCount: 3, lockedCount: 0, excludedCount: 0 });
    expect(row(original, 'opacity')).toMatchObject({ value: 100, editableCount: 3 });
    const equal = edit(original, 'x', 'absolute', 50);
    expect(xValues(equal)).toEqual([50, 50, 50]);
    expect(row(equal, 'x').value).toBe(50);
    expect(byId(equal, C).y).toBe(777.33333333);
    expect(edit(equal, 'x', 'absolute', 50)).toBe(equal);
    expect(edit(original, 'x', 'relative', 0)).toBe(original);
    const relative = edit(original, 'x', 'relative', 50);
    expect(xValues(relative)).toEqual([150.12345678901, 250, 350]);
    expect(xValues(original)).toEqual([100.12345678901, 200, 300]);
  });

  it('reads but never writes locked peers and distinguishes screen/world coordinates without blocking opacity', () => {
    const p = makeProject();
    byId(p, layers[1]).locked = true;
    expect(row(p, 'x')).toMatchObject({ value: null, editableCount: 2, lockedCount: 1, excludedCount: 0 });
    expect(xValues(edit(p, 'x', 'relative', 50))).toEqual([150.12345678901, 200, 350]);

    byId(p, C).cameraSpace = 'screen';
    expect(row(p, 'x')).toMatchObject({ value: null, editableCount: 1, lockedCount: 1, excludedCount: 1 });
    expect(xValues(edit(p, 'x', 'absolute', 50))).toEqual([50, 200, 300]);
    const opaque = edit(p, 'opacity', 'absolute', 55);
    expect(layers.map(id => byId(opaque, id).opacity)).toEqual([0.55, 1, 0.55]);
    expect(row(p, 'opacity', 500).editableCount).toBe(0);
  });

  it('keeps a parent-local selection separate and never edits background/other anchors through it', () => {
    const p = makeProject();
    const parented = new LayerService().setParent(p, IDS.shot, layers[1], C, 0);
    const row = projectBatchPropertyRows(parented, IDS.shot, [...layers, IDS.layerBg], layers[1], 0, false)
      .find(entry => entry.property === 'x')!;
    expect(row.scopeLabel).toContain('父级局部');
    expect(row.editableCount).toBe(1);
    expect(row.excludedCount).toBe(3);
    const edited = applyBatchPropertyEdit(parented, IDS.shot, [...layers, IDS.layerBg], layers[1], 0, false, 'x', 'relative', 5);
    const before = evaluateShotAtTime(shotOf(parented), 0, parented).layers.find(layer => layer.id === layers[1])!;
    const after = evaluateShotAtTime(shotOf(edited), 0, edited).layers.find(layer => layer.id === layers[1])!;
    expect(after.x).toBeCloseTo(before.x + 5);
    expect(after.y).toBe(before.y);
    expect(byId(edited, C)).toEqual(byId(parented, C));
    expect(byId(edited, IDS.layerBg)).toEqual(byId(parented, IDS.layerBg));
  });

  it('maintains nonuniform scale ratio and leaves scale alone while writing rotation', () => {
    const p = makeProject();
    Object.assign(byId(p, layers[0]), { scaleX: 0.5, scaleY: 0.75 });
    const rotated = edit(p, 'rotation', 'absolute', -20.12345);
    expect(byId(rotated, layers[0]).scaleY).toBe(0.75);
    const scaled = edit(p, 'scale', 'absolute', 80);
    expect(byId(scaled, layers[0]).scaleX).toBe(0.8);
    expect(byId(scaled, layers[0]).scaleY).toBeCloseTo(1.2);
    expect(byId(scaled, layers[0]).x).toBe(100.12345678901);
  });

  it('authors only legal layer-root keys at the live frame without silently mutating unsupported bases', () => {
    const p = makeProject();
    byId(p, layers[0]).depth = 0;
    byId(p, C).depth = 0;
    expect(row(p, 'x', 500, true)).toMatchObject({ editableCount: 2, excludedCount: 1 });
    const changed = edit(p, 'x', 'relative', 50, 500, true);
    expect(xValues(changed)).toEqual(xValues(p));
    expect(byId(changed, layers[1]).shotMotion).toBeUndefined();
    const poses = evaluateShotAtTime(shotOf(changed), 500, changed).layers;
    expect(poses.find(({ id }) => id === layers[0])!.x).toBeCloseTo(150.12345678901);
    expect(poses.find(({ id }) => id === C)!.x).toBe(350);
    expect(poses.find(({ id }) => id === C)!.y).toBe(byId(p, C).y);
    expect(byId(changed, C).shotMotion?.tracks.map(track => track.property)).toEqual(['transform.offsetX']);
    expect(row(p, 'x', 501, true).editableCount).toBe(0);
  });

  it('targets a Graphic instance and an ordinary root key at one Shot frame, not the shared Graphic definition', () => {
    const original = graphicFaceProject(false);
    byId(original, IDS.layerAsset).depth = 0;
    const placed = new LayerService().createFromAnimation(original, IDS.shot, {
      animationId: FACE_GRAPHIC_ID, position: { x: 200, y: 500 }, startTimeMs: 0,
      playback: { mode: 'loop', endBehavior: 'hold' },
    });
    const selected = [placed.layer.id, IDS.layerAsset, IDS.layerChar];
    const fields = projectBatchPropertyRows(placed.project, IDS.shot, selected, placed.layer.id, 500, true);
    const x = fields.find(r => r.property === 'x')!;
    expect(x).toMatchObject({ value: null, editableCount: 2, excludedCount: 1 });
    expect(x.scopeLabel).toContain('图层关键帧');
    const result = applyBatchPropertyEdit(placed.project, IDS.shot, selected, placed.layer.id, 500, true, 'x', 'absolute', 225);
    expect(result.animations).toEqual(placed.project.animations);
    expect(shotOf(result).timelineEvents).toEqual(shotOf(placed.project).timelineEvents);
    expect(byId(result, placed.layer.id).animationPlayback).toEqual(placed.layer.animationPlayback);
    const poses = evaluateShotAtTime(shotOf(result), 500, result).layers;
    expect(poses.find(({ id }) => id === placed.layer.id)!.x).toBeCloseTo(225);
    expect(poses.find(({ id }) => id === IDS.layerAsset)!.x).toBeCloseTo(225);
    expect(byId(result, IDS.layerChar)).toEqual(byId(placed.project, IDS.layerChar));
  });

  it('keeps other base fields editable when an event controls one property', () => {
    const p = makeProject();
    byId(p, C).depth = 0;
    const shot = shotOf(p);
    shot.timelineEvents.push(
      { id: '10100000-0000-4000-8000-000000001163', layerId: C, type: 'scale',
        startMs: 0, endMs: 1000, from: { x: 1, y: 1 }, to: { x: 1.5, y: 1.5 }, easing: 'linear' },
      { id: '10100000-0000-4000-8000-000000001164', layerId: C, type: 'opacity',
        startMs: 0, endMs: 1000, from: 0.7, to: 0.4, easing: 'linear' },
    );
    expect(row(p, 'scale').editableCount).toBe(2);
    expect(row(p, 'x').editableCount).toBe(3);
    expect(row(p, 'opacity').editableCount).toBe(2);
    expect(byId(edit(p, 'opacity', 'absolute', 66), C).opacity).toBe(1);
    expect(byId(edit(p, 'scale', 'absolute', 125), C).scaleX).toBe(1);
  });

  it('reads the live pose for an ineligible legacy bitmap instead of treating its stored base as a common value', () => {
    const p = makeProject();
    const editable = byId(p, IDS.layerAsset);
    editable.x = 500;
    editable.depth = 0;
    const legacy = byId(p, C);
    legacy.x = 500;
    shotOf(p).timelineEvents.push({
      id: '10100000-0000-4000-8000-000000001165', layerId: C, type: 'move',
      startMs: 0, endMs: 500, from: { x: 500, y: legacy.y }, to: { x: 900, y: legacy.y }, easing: 'linear',
    });
    const targets = [editable.id, legacy.id];
    const x = projectBatchPropertyRows(p, IDS.shot, targets, editable.id, 500, false).find(r => r.property === 'x')!;
    expect(x).toMatchObject({ value: null, editableCount: 1, excludedCount: 1 });
    const result = applyBatchPropertyEdit(p, IDS.shot, targets, editable.id, 500, false, 'x', 'absolute', 200);
    expect(byId(result, editable.id).x).toBe(200);
    expect(byId(result, legacy.id).x).toBe(500);
    expect(evaluateShotAtTime(shotOf(result), 500, result).layers.find(layer => layer.id === legacy.id)!.x).toBe(900);
  });

  it('reads event-controlled opacity as displayed while editing only other eligible base opacity', () => {
    const p = makeProject();
    const editable = byId(p, IDS.layerAsset);
    const legacy = byId(p, C);
    shotOf(p).timelineEvents.push({
      id: '10100000-0000-4000-8000-000000001166', layerId: C, type: 'opacity',
      startMs: 0, endMs: 500, from: 0.6, to: 0.2, easing: 'linear',
    });
    const targets = [editable.id, legacy.id];
    const opacity = projectBatchPropertyRows(p, IDS.shot, targets, editable.id, 0, false).find(r => r.property === 'opacity')!;
    expect(opacity).toMatchObject({ value: null, editableCount: 1, excludedCount: 1 });
    const result = applyBatchPropertyEdit(p, IDS.shot, targets, editable.id, 0, false, 'opacity', 'absolute', 45);
    expect(byId(result, editable.id).opacity).toBe(0.45);
    expect(byId(result, legacy.id).opacity).toBe(1);
    expect(evaluateShotAtTime(shotOf(result), 0, result).layers.find(layer => layer.id === legacy.id)!.opacity).toBe(0.6);
  });

  it('rejects a domain failure on a later layer rather than returning earlier successful writes', () => {
    const p = makeProject();
    byId(p, layers[0]).depth = 0;
    byId(p, C).depth = 0;
    const withLargerFutureScale = new LayerMotionService().applyKeys(p,
      { shotId: IDS.shot, layerId: C, timeMs: 500 }, { 'transform.scaleX': 15 });
    const serialized = JSON.stringify(withLargerFutureScale);
    expect(() => edit(withLargerFutureScale, 'scale', 'absolute', 200)).toThrow();
    expect(JSON.stringify(withLargerFutureScale)).toBe(serialized);
    expect(() => edit(p, 'x', 'absolute', Infinity)).toThrow(/有限/);
  });
});
