import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime, frameTimeMs, LayerMotionService, LayerService, ProjectSchema } from '../../../src/domain';
import { evaluateFormalExportFrame } from '../../../src/export-renderer/evaluateExportShotAtTime';
import { buildProject, buildProjectWithAnimation, IDS } from './testProject';

const service = new LayerService();

function reopened(project: ReturnType<typeof buildProject>) {
  return ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
}

function at(project: ReturnType<typeof buildProject>, frame: number, layerId: string) {
  return evaluateShotAtTime(project.shots[0]!, frameTimeMs(frame), project).layers.find(({ id }) => id === layerId)!;
}

describe('#1658 ordinary templates generate native editable results', () => {
  it('bakes a seeded radial burst from an ordinary image, retaining the image reference and editable keys', () => {
    const project = buildProject();
    const input = {
      count: 2, center: { x: 420, y: 320 }, radius: 140, startAngleDeg: 30, maxRotationDeg: 20,
      startFrame: 12, durationFrames: 10, staggerFrames: 2, seed: 29, fadeOut: true,
    };
    const a = service.generateRadialBurst(project, IDS.shot, IDS.layerAsset, input);
    const b = service.generateRadialBurst(project, IDS.shot, IDS.layerAsset, input);
    const restored = reopened(a.project);
    const first = a.layers[0]!;
    expect(first.source).toEqual(project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)?.source);
    expect(first.shotMotion?.graphicBasis).toBeUndefined();
    expect(first.shotMotion?.tracks.every(({ target }) => target.layerId === first.id)).toBe(true);
    expect(restored.assets).toEqual(project.assets);
    expect(at(restored, 11, first.id).visible).toBe(false);
    expect(at(restored, 12, first.id)).toMatchObject({ x: 420, y: 320, visible: true });
    expect(at(restored, 18, first.id).x).toBeCloseTo(at(b.project, 18, b.layers[0]!.id).x, 8);
    expect(at(restored, 22, first.id).opacity).toBe(0);
    const exportLayer = evaluateFormalExportFrame(restored, restored.shots[0]!, frameTimeMs(18), []).evaluatedShot.layers
      .find(({ id }) => id === first.id);
    expect(exportLayer).toEqual(at(restored, 18, first.id));
    expect(project.shots[0]!.layers).toHaveLength(3);
  });

  it('reuses an ordinary raster animation without pretending it has a Graphic basis', () => {
    const placed = service.createFromAnimation(buildProjectWithAnimation(), IDS.shot, {
      animationId: IDS.animation, position: { x: 520, y: 330 }, startTimeMs: 0,
    });
    const result = service.generateDiffusionGhosts(placed.project, IDS.shot, placed.layer.id, {
      count: 3, maxScale: 1.8, decay: 0.7, startFrame: 0, durationFrames: 12, staggerFrames: 2,
    });
    const restored = reopened(result.project);
    const first = result.layers[0]!;
    expect(first.source).toEqual(placed.layer.source);
    expect(first.shotMotion?.graphicBasis).toBeUndefined();
    expect(at(restored, 6, first.id).scaleX).toBeGreaterThan(at(placed.project, 6, placed.layer.id).scaleX);
    expect(at(restored, 13, first.id).visible).toBe(false);
  });

  it('keeps front/back orbit and converge-to-point in the formal renderer for images', () => {
    const project = buildProject();
    const orbit = service.generateOrbitFlight(project, IDS.shot, IDS.layerAsset, {
      count: 1, referenceLayerIds: [IDS.layerChar], center: { x: 500, y: 500 },
      startFrame: 12, durationFrames: 24, radiusX: 120, radiusY: 75,
      direction: 'clockwise', orientation: 'tangent', startAngleDeg: 0,
    });
    const [behind, inFront] = orbit.layers;
    const restored = reopened(orbit.project);
    const reference = restored.shots[0]!.layers.find(({ id }) => id === IDS.layerChar)!;
    expect(behind!.zIndex).toBeLessThan(reference.zIndex);
    expect(inFront!.zIndex).toBeGreaterThan(reference.zIndex);
    const visibleIds = (frame: number) => evaluateFormalExportFrame(restored, restored.shots[0]!, frameTimeMs(frame), [])
      .evaluatedShot.layers.filter(({ id }) => id === behind!.id || id === inFront!.id).map(({ id }) => id);
    expect(new Set([visibleIds(18)[0], visibleIds(30)[0]])).toEqual(new Set([behind!.id, inFront!.id]));

    const converge = service.generateConvergingFlight(project, IDS.shot, IDS.layerAsset, {
      count: 1, target: { x: 670, y: 370 }, radius: 130, bend: 40, startFrame: 0,
      durationFrames: 12, staggerFrames: 0, startAngleDeg: 0, seed: 12, orientation: 'tangent', hideAfterArrival: true,
    });
    const layer = converge.layers[0]!;
    expect(at(converge.project, 0, layer.id).x).not.toBeCloseTo(670);
    expect(at(converge.project, 12, layer.id)).toMatchObject({ x: 670, y: 370, visible: true });
    expect(at(converge.project, 13, layer.id).visible).toBe(false);
  });

  it('uses actual past positions for a moving image and keeps its parented variant outside the safe scope', () => {
    const project = buildProject();
    const source = project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
    source.shotMotion = { tracks: [{
      target: { kind: 'layer', layerId: source.id },
      property: 'transform.offsetX',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, {
        timeMs: frameTimeMs(24), value: 300, interpolationToNext: 'linear',
      }],
    }] };
    const result = service.generateAfterimages(project, IDS.shot, source.id, {
      count: 3, delayFrames: 2, decay: 0.6, startFrame: 0, endFrame: 24,
    });
    const trail = result.layers.at(-1)!;
    expect(at(result.project, 1, trail.id).visible).toBe(false);
    expect(at(result.project, 10, trail.id).x).toBeCloseTo(at(project, 8, source.id).x, 8);
    expect(at(result.project, 10, trail.id).opacity).toBeCloseTo(0.6);
    const edited = new LayerMotionService().applyKeys(result.project, {
      shotId: IDS.shot, layerId: trail.id, timeMs: frameTimeMs(10),
    }, { 'transform.offsetX': 12 });
    expect(at(edited, 10, trail.id).x).toBeCloseTo(source.x + 12);
    source.parentLayerId = IDS.layerChar;
    expect(() => service.generateAfterimages(project, IDS.shot, source.id, {
      count: 3, delayFrames: 2, decay: 0.6, startFrame: 0, endFrame: 24,
    })).toThrow(/可独立生成/);
  });
});
