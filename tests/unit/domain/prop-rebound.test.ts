import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../../src/domain/layer-parent-space';
import { LayerService } from '../../../src/domain/services/LayerService';
import { ProjectSchema } from '../../../src/domain/models/project';
import { planPropRebound } from '../../../src/domain/services/PropReboundService';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { propReboundFixture as fixture, propReboundDraft as draft } from '../../helpers/propReboundFixture';

function point(project: ReturnType<typeof fixture>, frame: number) {
  const layer = evaluateShotAtTime(project.shots[0]!, frameTimeMs(frame), project).layers.find(layer => layer.id === draft.layerId)!;
  const matrix = evaluatedLayerWorldMatrix(layer);
  return { x: matrix.tx, y: matrix.ty };
}

describe('formal staged prop rebound', () => {
  it('keeps an existing release pose through a five-frame delay and bounces once into the exact locked landing', () => {
    const source = fixture(), result = planPropRebound(source, draft);
    expect(result.status).toBe('planned');
    if (result.status !== 'planned') return;
    expect(point(result.project, 5)).toEqual(point(source, 0));
    expect(result.contactFrame).toBeGreaterThan(5);
    expect(point(result.project, result.contactFrame!)).toMatchObject({ y: 600 });
    expect(point(result.project, result.apexFrame!).y).toBeLessThan(520);
    expect(point(result.project, result.apexFrame! + 1)).toEqual(point(result.project, result.apexFrame!));
    const sampledY = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => point(result.project, from + i).y);
    const rising = sampledY(result.contactFrame!, result.apexFrame!);
    const falling = sampledY(result.apexFrame! + 1, 24);
    expect(rising.every((y, i) => i === 0 || y < rising[i - 1]!)).toBe(true);
    expect(falling.every((y, i) => i === 0 || y > falling[i - 1]!)).toBe(true);
    expect(point(result.project, 24)).toEqual({ x: 650, y: 520 });
    expect(point(result.project, 25)).toEqual({ x: 650, y: 520 });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
    expect(point(reopened, 24)).toEqual({ x: 650, y: 520 });
    const layer = reopened.shots[0]!.layers.find(item => item.id === draft.layerId)!;
    expect(layer.shotMotion?.tracks.find(track => track.property === 'transform.offsetY')?.keys).toContainEqual(
      expect.objectContaining({ timeMs: frameTimeMs(result.contactFrame!) }),
    );
    expect(reopened.shots[0]!.layers.filter(item => item.id !== draft.layerId)).toEqual(source.shots[0]!.layers.filter(item => item.id !== draft.layerId));
  });

  it('ignores a named table on another depth rather than forcing a collision', () => {
    const result = planPropRebound(fixture(30), draft);
    expect(result).toMatchObject({ status: 'planned', ignored: 'different-depth', contactFrame: null });
    if (result.status === 'planned') expect(point(result.project, 24)).toEqual({ x: 650, y: 520 });
  });

  it('does not silently relax a fixed contact beat or protected apex pause', () => {
    const source = fixture();
    expect(planPropRebound(source, { ...draft, lockedContactFrame: 22, holdFrames: 2, keepHold: true })).toEqual({
      status: 'constraint', minimumFlightFrames: 3, missingFrames: 2, relaxation: null,
    });
    const feasible = planPropRebound(source, { ...draft, lockedContactFrame: 22, holdFrames: 2 });
    expect(feasible).toMatchObject({ status: 'constraint', relaxation: { holdFrames: 0, releaseDelayFrames: 5 } });
  });

  it('starts from an authored position key and keeps earlier/later native keys', () => {
    const source = fixture(), shot = source.shots[0]!;
    const withKeys = ProjectSchema.parse({ ...source, shots: [{ ...shot, layers: shot.layers.map(layer => layer.id !== draft.layerId ? layer : {
      ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
        keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs: frameTimeMs(4), value: 70, interpolationToNext: 'ease-in-out' },
          { timeMs: frameTimeMs(30), value: 200, interpolationToNext: 'linear' },
        ],
      }] },
    }) }] });
    const planned = planPropRebound(withKeys, { ...draft, startFrame: 4 });
    expect(planned.status).toBe('planned');
    if (planned.status !== 'planned') return;
    expect(point(planned.project, 2)).toEqual(point(withKeys, 2));
    expect(point(planned.project, 4)).toEqual({ x: 220, y: 320 });
    expect(point(planned.project, 9)).toEqual({ x: 220, y: 320 });
    expect(point(planned.project, 24)).toEqual({ x: 650, y: 520 });
    for (const frame of [0, 1, 2, 3, 25, 26, 27, 29, 30, 31]) {
      expect(point(planned.project, frame).x).toBeCloseTo(point(withKeys, frame).x);
      expect(point(planned.project, frame).y).toBeCloseTo(point(withKeys, frame).y);
    }
  });

  it('holds the release pose throughout non-linear parent motion, not only its endpoints', () => {
    const source = fixture(), shot = source.shots[0]!;
    const parentId = 'cf990000-0000-4000-8000-000000000005';
    const prop = shot.layers.find(layer => layer.id === draft.layerId)!;
    const animated = ProjectSchema.parse({ ...source, shots: [{ ...shot, layers: [
      ...shot.layers, { ...prop, id: parentId, name: '手部挂点', x: 70, y: 30, zIndex: 12,
        shotMotion: { tracks: [
          { target: { kind: 'layer', layerId: parentId }, property: 'transform.offsetX',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(3), value: 190, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(5), value: 25, interpolationToNext: 'linear' }] },
          { target: { kind: 'layer', layerId: parentId }, property: 'transform.rotationDeg',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(4), value: 42, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(5), value: 15, interpolationToNext: 'linear' }] },
        ] } },
    ] }] });
    const parented = new LayerService().setParent(animated, shot.id, prop.id, parentId, 0);
    expect(point(parented, 3).x).not.toBeCloseTo(point(parented, 0).x);
    const plan = planPropRebound(parented, draft);
    expect(plan.status).toBe('planned');
    if (plan.status !== 'planned') return;
    for (let frame = 0; frame <= draft.releaseDelayFrames; frame++) {
      expect(point(plan.project, frame).x).toBeCloseTo(point(parented, 0).x);
      expect(point(plan.project, frame).y).toBeCloseTo(point(parented, 0).y);
    }
  });

  it.each([false, true])('does not promise a landing on a plate moved by the candidate (animated parent %s)', dynamic => {
    const source = fixture(), shot = source.shots[0]!;
    const service = new LayerService();
    const linked = dynamic ? service.setParentKey(source, shot.id, draft.plate.layerId, frameTimeMs(10), draft.layerId)
      : service.setParent(source, shot.id, draft.plate.layerId, draft.layerId, 0);
    expect(() => planPropRebound(linked, draft)).toThrow('候选后盘点已移动');
    expect(linked.shots[0]!.layers.find(layer => layer.id === draft.layerId)?.shotMotion).toBeUndefined();
  });

  it('proposes the smallest unlocked reduction without mutating the source when landing is too soon', () => {
    const source = fixture();
    const result = planPropRebound(source, { ...draft, landingFrame: 9, holdFrames: 3 });
    expect(result).toEqual({ status: 'constraint', minimumFlightFrames: 3, missingFrames: 2,
      relaxation: { holdFrames: 1, releaseDelayFrames: 5, reactionDelayFrames: 0 } });
    expect(source.shots[0]!.layers.find(item => item.id === draft.layerId)?.shotMotion).toBeUndefined();
  });
});
