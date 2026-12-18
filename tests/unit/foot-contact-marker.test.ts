import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { setFootContactMarker } from '../../src/domain/services/EffectCueService';
import { buildProject, IDS } from './domain/testProject';

it('includes the last selected frame, corrects only one occurrence, and preserves source data through reopen', () => {
  const input = {
    layerId: IDS.layerChar, side: 'left' as const, occurrence: 2, phase: 'landing' as const,
    origin: 'inferred' as const, range: { first: 20, last: 38 }, source: { version: 'reference-A', frame: 20, fps: 30 },
  };
  const add = (project: ReturnType<typeof buildProject>, frame: number, patch: Partial<typeof input> = {}) =>
    setFootContactMarker(project, IDS.shot, { ...input, ...patch, frame });
  const base = buildProject();
  const nearby = add(base, 33, { occurrence: 1 });
  const last = add(nearby.project, 38);
  const result = setFootContactMarker(last.project, IDS.shot, {
    ...input, frame: 38, markerId: last.marker.id, side: 'right', origin: 'manual',
    heel: { x: 480, y: 390 }, forefoot: { x: 510, y: 390 },
  });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
  expect(result.range).toEqual({ first: 20, last: 38, count: 19 });
  expect(result.marker.timeMs).toBe(1583);
  expect(result.marker.id).toBe(last.marker.id);
  expect(result.marker.footContact?.source).toEqual(input.source);
  expect(reopened.shots[0]!.timelineMarkers).toEqual([nearby.marker, result.marker]);
  expect(reopened.shots[0]!.timelineEvents).toEqual(base.shots[0]!.timelineEvents);
  expect(() => add(reopened, 39)).toThrow();
  expect(() => setFootContactMarker(reopened, IDS.shot, { ...input, frame: 38, markerId: randomUUID() })).toThrow();
  expect(add(base, 36, {source: { version: 'reference-A', frame: 16, fps: 24 }}).sourceTimeMs).toBeCloseTo(result.sourceTimeMs);
});

it('does not use opposite-foot anchors to bound a correction and leaves other loops unchanged', () => {
  const base = buildProject();
  const input = { layerId: IDS.layerChar, occurrence: 2, side: 'left' as const,
    origin: 'observed' as const, source: { version: 'source-v1', frame: 7, fps: 30 },
    range: { first: 20, last: 38 } };
  const a = setFootContactMarker(base, IDS.shot, { ...input, phase: 'support', frame: 22 });
  const b = setFootContactMarker(a.project, IDS.shot, { ...input, phase: 'heel-lift', frame: 25, origin: 'inferred' });
  const c = setFootContactMarker(b.project, IDS.shot, { ...input, phase: 'passing', frame: 31 });
  const d = setFootContactMarker(c.project, IDS.shot, { ...input, phase: 'pause', frame: 29, occurrence: 3 });
  const edit = { ...input, side: 'right' as const, phase: 'heel-lift' as const, frame: 27, markerId: b.marker.id,
    origin: 'manual' as const, source: { version: 'not-the-original', frame: 18, fps: 24 } };
  const result = setFootContactMarker(d.project, IDS.shot, edit);
  expect(result.range).toEqual({ first: 20, last: 38, count: 19 });
  expect(result.marker.footContact?.source).toEqual(input.source);
  expect(result.project.shots[0]!.timelineMarkers).toEqual([a.marker, result.marker, c.marker, d.marker]);
  expect(setFootContactMarker(result.project, IDS.shot, edit).project).toBe(result.project);
});

it('refreshes known point estimates adjacent to the corrected point without inventing missing evidence', () => {
  const basis = { layerId: IDS.layerChar, occurrence: 2, side: 'right' as const,
    origin: 'observed' as const, source: { version: 'source-v1', frame: 9, fps: 30 },
    range: { first: 20, last: 38 } };
  const a = setFootContactMarker(buildProject(), IDS.shot, { ...basis, phase: 'support', frame: 24, heel: { x: 10, y: 4 } });
  const b = setFootContactMarker(a.project, IDS.shot, { ...basis, phase: 'passing', frame: 30, origin: 'inferred', heel: { x: 100, y: 2 } });
  const c = setFootContactMarker(b.project, IDS.shot, { ...basis, phase: 'landing', frame: 36, heel: { x: 20, y: 4 } });
  const result = setFootContactMarker(c.project, IDS.shot, { ...basis, phase: 'landing', frame: 36,
    markerId: c.marker.id, origin: 'manual', heel: { x: 30, y: 4 } });
  expect(result.refreshedEstimateCount).toBe(1);
  const estimate = result.project.shots[0]!.timelineMarkers?.find(row => row.id === b.marker.id)?.footContact;
  expect(estimate?.heel).toEqual({ x: 20, y: 4 });
  expect(estimate?.forefoot).toBeUndefined();
  expect(estimate?.origin).toBe('inferred');
  expect(result.project.shots[0]!.timelineEvents).toEqual(a.project.shots[0]!.timelineEvents);
});

it('keeps an ordinary marker when deleting the actor it once described', async () => {
  const { LayerService } = await import('../../src/domain/services/LayerService');
  const base = buildProject();
  const placed = setFootContactMarker(base, IDS.shot, {
    layerId: IDS.layerChar, occurrence: 1, side: 'right', origin: 'manual', phase: 'landing',
    source: { version: 'reference', frame: 1, fps: 24 }, frame: 1, range: { first: 1, last: 1 },
  });
  const removed = new LayerService().deleteLayer(placed.project, IDS.shot, IDS.layerChar);
  expect(removed.shots[0]!.timelineMarkers).toEqual([{
    id: placed.marker.id, timeMs: placed.marker.timeMs, name: placed.marker.name,
  }]);
});

it('maps the same occurrence from 20/30 and 16/24 to the same authoring frame, with an explicit override', () => {
  const project = buildProject();
  const basis = { layerId: IDS.layerChar, side: 'right' as const, occurrence: 2, phase: 'landing' as const,
    origin: 'manual' as const, range: { first: 15, last: 38 } };
  const a = setFootContactMarker(project, IDS.shot, { ...basis, source: { version: 'reference-A', frame: 20, fps: 30 } });
  const b = setFootContactMarker(a.project, IDS.shot, { ...basis, markerId: a.marker.id,
    source: { version: 'reference-B', frame: 16, fps: 24 } });
  expect(a.authoringFrame).toBe(16);
  expect(b.authoringFrame).toBe(16);
  expect(b.marker).toEqual(a.marker);
  expect(b.project).toBe(a.project);
  const offset = setFootContactMarker(project, IDS.shot, { ...basis, source: { version: 'offset', frame: 42, fps: 30 },
    alignment: { sourceStartFrame: 22, shotStartFrame: 4 } });
  expect(offset.authoringFrame).toBe(20);
  const explicit = setFootContactMarker(b.project, IDS.shot, { ...basis, markerId: b.marker.id, frame: 38,
    source: { version: 'reference-B', frame: 16, fps: 24 } });
  expect(explicit.authoringFrame).toBe(38);
  expect(explicit.sourceAlignedFrame).toBe(16);
  expect(explicit.marker.id).toBe(a.marker.id);
  expect(explicit.marker.footContact?.source).toEqual(a.marker.footContact?.source);
});

it('recomputes between reliable same-foot points even with an intervening opposite-foot observation', () => {
  const basis = { layerId: IDS.layerChar, occurrence: 2, side: 'right' as const,
    origin: 'observed' as const, source: { version: 'source-v1', frame: 9, fps: 30 },
    range: { first: 20, last: 38 } };
  const a = setFootContactMarker(buildProject(), IDS.shot, { ...basis, phase: 'support', frame: 20, heel: { x: 10, y: 0 } });
  const b = setFootContactMarker(a.project, IDS.shot, { ...basis, phase: 'passing', frame: 24, origin: 'inferred', heel: { x: 90, y: 0 } });
  const c = setFootContactMarker(b.project, IDS.shot, { ...basis, phase: 'support', side: 'left', frame: 26 });
  const d = setFootContactMarker(c.project, IDS.shot, { ...basis, phase: 'landing', side: 'left', frame: 30, heel: { x: 30, y: 0 } });
  const fixed = setFootContactMarker(d.project, IDS.shot, { ...basis, phase: 'landing', frame: 30,
    markerId: d.marker.id, origin: 'manual' });
  expect(fixed.refreshedEstimateCount).toBe(1);
  expect(fixed.marker.footContact?.heel).toEqual({ x: 30, y: 0 });
  const [rightAnchor, estimate, leftAnchor] = fixed.project.shots[0]!.timelineMarkers!;
  expect(rightAnchor).toEqual(a.marker);
  expect(estimate?.footContact?.heel?.x).toBeCloseTo(18, 1);
  expect(leftAnchor).toEqual(c.marker);
});

it.each(['heel', 'forefoot'] as const)('uses reliable %s only as that point’s boundary and preserves occlusion', point => {
  const other = point === 'heel' ? 'forefoot' : 'heel';
  const basis = { layerId: IDS.layerChar, occurrence: 2, side: 'right' as const,
    origin: 'observed' as const, source: { version: 'reference-A', frame: 7, fps: 24 },
    range: { first: 20, last: 38 } };
  const a = setFootContactMarker(buildProject(), IDS.shot, { ...basis, phase: 'support', frame: 20, [point]: { x: 10, y: 0 } });
  const b = setFootContactMarker(a.project, IDS.shot, { ...basis, phase: 'passing', frame: 24, origin: 'inferred', [point]: { x: 90, y: 0 } });
  const c = setFootContactMarker(b.project, IDS.shot, { ...basis, phase: 'heel-lift', frame: 26, [other]: { x: 100, y: 0 } });
  const d = setFootContactMarker(c.project, IDS.shot, { ...basis, phase: 'landing', frame: 30, side: 'left', [point]: { x: 30, y: 0 } });
  const repaired = setFootContactMarker(d.project, IDS.shot, { ...basis, phase: 'landing', frame: 30, markerId: d.marker.id, origin: 'manual' });
  const marks = repaired.project.shots[0]!.timelineMarkers!;
  expect(repaired.refreshedEstimateCount).toBe(1);
  expect(marks.find(row => row.id === b.marker.id)?.footContact?.[point]?.x).toBeCloseTo(18, 1);
  expect(marks.find(row => row.id === c.marker.id)).toEqual(c.marker);
});
