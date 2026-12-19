import { describe, expect, it } from 'vitest';
import { characterEndEffectorLayerStageMatrix } from '../../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../../src/domain/character-part-animation';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../../src/domain/layer-parent-space';
import { ProjectSchema, type Project } from '../../../src/domain/models/project';
import { pointThroughContactMatrix } from '../../../src/domain/services/LayerContactMarkService';
import { LayerService } from '../../../src/domain/services/LayerService';
import { planSeatSupport } from '../../../src/domain/services/SeatSupportService';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { FLOOR, FOOT, FOOT_REST, SEAT, seatSupportFixture } from '../../helpers/seatSupportFixture';

const pose = (project: Project, id: string, frame: number) =>
  evaluateShotAtTime(project.shots[0]!, frameTimeMs(frame), project).layers.find(row => row.id === id)!;
const coords = (project: Project, id: string, frame: number) => evaluatedLayerWorldMatrix(pose(project, id, frame));

describe('bounded seat support', () => {
  it('sits on the marked surface, tracks the rolling chair, releases no later than the trigger, and recovers the original', () => {
    const { project, input } = seatSupportFixture();
    const hover = planSeatSupport(project, input).project;
    const stumble = planSeatSupport(project, { ...input, reaction: 'stumble' }).project;
    expect(coords(hover, input.layerId, 1)).toEqual(coords(project, input.layerId, 1));
    const sat = coords(hover, input.layerId, 5), rolled = coords(hover, input.layerId, 12);
    expect(sat).toMatchObject({ tx: 401, ty: 500 });
    expect(rolled).toMatchObject({ tx: 415, ty: 500 });
    expect(coords(hover, input.layerId, 13)).toEqual(rolled);
    expect(coords(hover, input.layerId, 15)).toEqual(rolled);
    expect(coords(hover, input.layerId, 17).tx).toBeLessThan(coords(hover, SEAT, 17).tx - 100);
    expect(coords(stumble, input.layerId, 19).ty).toBeGreaterThan(coords(hover, input.layerId, 19).ty + 30);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(hover)));
    const layer = reopened.shots[0]!.layers.find(row => row.id === input.layerId)!;
    expect(resolveLayerParentBindingAtTime(layer, frameTimeMs(12)).parentLayerId).toBe(SEAT);
    expect(resolveLayerParentBindingAtTime(layer, frameTimeMs(13)).parentLayerId).toBeUndefined();
    expect(coords(reopened, input.layerId, 23)).toEqual(coords(project, input.layerId, 23));
    expect(coords(reopened, input.layerId, 29)).toEqual(coords(project, input.layerId, 29));
    expect(reopened.characters).toEqual(project.characters);
    expect(reopened.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
    expect(layer.shotMotion).toEqual(project.shots[0]!.layers.find(row => row.id === input.layerId)!.shotMotion);
  });

  it('tracks an alternative chair attached to a moving parent without following anything after release', () => {
    const { project, input } = seatSupportFixture();
    const shot = project.shots[0]!;
    const support = shot.layers.find(row => row.id === SEAT)!;
    const parentId = 'cf990000-0000-4000-8100-000000000030';
    const sofaId = 'cf990000-0000-4000-8100-000000000031';
    const scene = ProjectSchema.parse({ ...project, shots: [{ ...shot, layers: [...shot.layers,
      { ...support, id: parentId, name: '椅子滑行父级', x: 0, y: 0, zIndex: 20, contactMarks: undefined,
        shotMotion: { tracks: [{ target: { kind: 'layer', layerId: parentId }, property: 'transform.offsetX',
          keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: frameTimeMs(12), value: 16, interpolationToNext: 'linear' },
            { timeMs: frameTimeMs(18), value: 120, interpolationToNext: 'linear' }] }] },
      },
      { ...support, id: sofaId, name: '沙发', zIndex: 21, shotMotion: undefined },
    ] }] });
    const moving = new LayerService().setParent(scene, shot.id, SEAT, parentId, 0);
    const onSofa = planSeatSupport(moving, { ...input, seatLayerId: sofaId }).project;
    const onChair = planSeatSupport(moving, input).project;
    expect(coords(onSofa, input.layerId, 12).tx).toBe(401);
    expect(coords(onChair, input.layerId, 12).tx).toBe(coords(onChair, SEAT, 12).tx);
    expect(coords(onChair, input.layerId, 12).tx).toBeGreaterThan(coords(onChair, input.layerId, 5).tx + 20);
    expect(coords(onChair, input.layerId, 13).tx).toBe(coords(onChair, input.layerId, 15).tx);
    expect(coords(onChair, input.layerId, 15).tx).toBeLessThan(coords(onChair, SEAT, 15).tx);
  });

  it('solves a real planted foot while the seat moves without overwriting authored poses', () => {
    const { project, input, foot } = seatSupportFixture();
    const final = planSeatSupport(project, { ...input, limbs: [{ boneId: FOOT, layerId: FLOOR, markId: FOOT_REST, phase: 'seated' }] }).project;
    const layer = final.shots[0]!.layers.find(row => row.id === input.layerId)!;
    const center = createCharacterPartAnimationClip(final, input.shotId, input.layerId).adaptiveBasis.fixedCharacterCenter;
    expect(layer.endEffectorLocks?.[0]).toMatchObject({ boneId: FOOT, activeRange: { startMs: frameTimeMs(5), endMs: frameTimeMs(13) } });
    const at = (frame: number) => {
      const evaluated = pose(final, input.layerId, frame);
      const bone = evaluated.characterBonePose!.find(row => row.boneId === FOOT)!.world;
      return pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(evaluated, center), { x: bone.tx, y: bone.ty });
    };
    for (const frame of [5, 9, 12]) {
      expect(Math.hypot(at(frame).x - foot.x, at(frame).y - foot.y)).toBeLessThan(1);
    }
    expect(at(13).x).toBeGreaterThan(foot.x + 10);
    expect(layer.shotMotion).toEqual(project.shots[0]!.layers.find(row => row.id === input.layerId)!.shotMotion);
    const broken = ProjectSchema.parse({ ...project, shots: project.shots.map(row => ({ ...row,
      layers: row.layers.map(layer => layer.id === FLOOR ? { ...layer, x: 50, y: 0 } : layer),
    })) });
    expect(() => planSeatSupport(broken, { ...input, limbs: [{ boneId: FOOT, layerId: FLOOR, markId: FOOT_REST, phase: 'seated' }] }))
      .toThrow('无法维持');
    expect(broken.shots[0]!.layers.find(row => row.id === input.layerId)?.parentKeys).toBeUndefined();
  });
});
