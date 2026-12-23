import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime, LayerMotionService, ProjectSchema } from '../../src/domain';
import { editReviewMarks } from '../../src/domain/services/ReviewMarkService';
import { planReviewNeighborTween, reviewNeighborFrames } from '../../src/domain/services/ReviewNeighborTweenService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { buildProject, IDS } from './domain/testProject';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { CharacterMotionService } from '../../src/domain/services/CharacterMotionService';

function setup() {
  const service = new LayerMotionService();
  let project = buildProject();
  for (const [frame, x, y] of [[4, 20, 0], [10, 120, 50], [16, 220, 20], [24, 300, 50]]) {
    project = service.applyKeys(project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: frameTimeMs(frame!) },
      { 'transform.offsetX': x, 'transform.offsetY': y });
  }
  project = service.applyKeys(project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: frameTimeMs(10) }, { 'transform.rotationDeg': 30 });
  project = editReviewMarks(project, IDS.shot, { action: 'add', tool: 'ellipse', layerId: IDS.layerAsset, timeMs: frameTimeMs(10),
    points: [{ x: 580, y: 600 }, { x: 650, y: 660 }] });
  const markId = project.shots[0]!.reviewMarks![0]!.id;
  const at = (p: typeof project, i: number) => evaluateShotAtTime(p.shots[0]!, frameTimeMs(i), p).layers.find(l => l.id === IDS.layerAsset)!;
  return { project, markId, at };
}

describe('review-mark side interpolation', () => {
  it('preserves the hand-set center and all frames on the opposite side, while smoothing the chosen neighboring interval', () => {
    const f = setup();
    expect(reviewNeighborFrames(f.project, IDS.shot, f.markId)).toEqual({ centerMs: frameTimeMs(10), beforeMs: frameTimeMs(9), afterMs: frameTimeMs(11) });
    const before = planReviewNeighborTween(f.project, { shotId: IDS.shot, markId: f.markId, side: 'before' });
    const after = planReviewNeighborTween(f.project, { shotId: IDS.shot, markId: f.markId, side: 'after' });
    expect(f.at(before.project, 9).x).toBeGreaterThan(f.at(f.project, 9).x);
    expect(f.at(after.project, 11).x).toBeLessThan(f.at(f.project, 11).x);
    expect(f.at(before.project, 4).x).toBe(f.at(f.project, 4).x);
    for (let frame = 10; frame <= 24; frame++) expect(f.at(before.project, frame)).toEqual(f.at(f.project, frame));
    for (let frame = 0; frame <= 10; frame++) expect(f.at(after.project, frame)).toEqual(f.at(f.project, frame));
    expect(before.project.shots[0]!.reviewMarks).toEqual(f.project.shots[0]!.reviewMarks);
    expect(before.project.shots[0]!.layers.filter(l => l.id !== IDS.layerAsset)).toEqual(f.project.shots[0]!.layers.filter(l => l.id !== IDS.layerAsset));
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(before.project)));
    expect(reviewNeighborFrames(reopened, IDS.shot, f.markId)).toEqual(reviewNeighborFrames(f.project, IDS.shot, f.markId));
    expect(f.at(reopened, 9)).toEqual(f.at(before.project, 9));
  });

  it('requires the exact marked layer and an authored center on the selected channel, never spills into an adjacent key or another layer', () => {
    const f = setup();
    const stale = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(s => ({ ...s, reviewMarks: s.reviewMarks!.map(mark => ({ ...mark, timeMs: frameTimeMs(9) })) })) });
    expect(() => planReviewNeighborTween(stale, { shotId: IDS.shot, markId: f.markId, side: 'after' })).toThrow(/中心/);
    expect(() => planReviewNeighborTween(f.project, { shotId: IDS.shot, markId: crypto.randomUUID(), side: 'before' })).toThrow(/批注/);
    const plan = planReviewNeighborTween(f.project, { shotId: IDS.shot, markId: f.markId, side: 'before' });
    expect(planReviewNeighborTween(plan.project, { shotId: IDS.shot, markId: f.markId, side: 'before' }).project).toBe(plan.project);
  });

  it('can smooth one selected character Part track without changing the adjacent part, shared character or center pose', () => {
    const f = buildBoneFixture();
    let project = f.project;
    const motion = new CharacterMotionService();
    for (const [frame, value] of [[4, 10], [10, 100], [16, 20]]) {
      project = motion.apply(project, { shotId: f.shotId, layerId: f.layerId, partId: f.partIds[0]!, timeMs: frameTimeMs(frame!), autoKey: true }, { 'transform.offsetX': value });
      project = motion.apply(project, { shotId: f.shotId, layerId: f.layerId, partId: f.partIds[1]!, timeMs: frameTimeMs(frame!), autoKey: true }, { 'transform.offsetX': value! / 2 });
    }
    project = editReviewMarks(project, f.shotId, { action: 'add', tool: 'box', layerId: f.layerId, timeMs: frameTimeMs(10), points: [{ x: 500, y: 400 }, { x: 600, y: 500 }] });
    const markId = project.shots[0]!.reviewMarks![0]!.id;
    const plan = planReviewNeighborTween(project, { shotId: f.shotId, markId, partId: f.partIds[0], side: 'after' });
    const tracks = (p: typeof project) => p.shots[0]!.layers.find(l => l.id === f.layerId)!.shotMotion!.tracks;
    expect(tracks(plan.project).filter(t => t.target.kind === 'character-part' && t.target.partId === f.partIds[1])).toEqual(tracks(project).filter(t => t.target.kind === 'character-part' && t.target.partId === f.partIds[1]));
    expect(plan.project.characters).toEqual(project.characters);
    const at = (p: typeof project, frame: number) => evaluateShotAtTime(p.shots[0]!, frameTimeMs(frame), p).layers.find(l => l.id === f.layerId)!.animationValues;
    expect(at(plan.project, 10)).toEqual(at(project, 10));
    expect(at(plan.project, 9)).toEqual(at(project, 9));
    expect(at(plan.project, 11)).not.toEqual(at(project, 11));
  });
});
