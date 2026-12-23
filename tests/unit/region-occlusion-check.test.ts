import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { inspectRegionOcclusion } from '../../src/domain/services/RegionOcclusionCheckService';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function buildBagFlightFixture() {
  const base = buildProject();
  const bagAssetId = '10000000-0000-4000-8000-000000007001';
  const bagLayerId = '20000000-0000-4000-8000-000000007001';
  const project = ProjectSchema.parse({
    ...base,
    fps: 24,
    assets: [
      ...base.assets,
      { id: bagAssetId, kind: 'image' as const, usage: 'prop' as const, keywords: [], name: '麻袋', relativePath: 'assets/bag.png', mimeType: 'image/png' as const, width: 200, height: 200, sha256: 'a'.repeat(64) },
    ],
    shots: base.shots.map((s, idx) => idx !== 0 ? s : {
      ...s,
      name: '16 我刚提的新门',
      durationMs: 3208,
      layers: [
        ...s.layers,
        {
          id: bagLayerId,
          name: '麻袋',
          zIndex: 50,
          visible: true,
          locked: false,
          x: 200,
          y: 300,
          scaleX: 1,
          scaleY: 1,
          anchor: 'center' as const,
          flipX: false,
          opacity: 1,
          source: { kind: 'asset' as const, assetId: bagAssetId },
          shotMotion: {
            tracks: [
              {
                target: { kind: 'layer' as const, layerId: bagLayerId },
                property: 'transform.offsetX' as const,
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                  { timeMs: frameTimeMs(10, 24), value: 300, interpolationToNext: 'linear' as const },
                  { timeMs: frameTimeMs(20, 24), value: 600, interpolationToNext: 'linear' as const },
                ],
              },
              {
                target: { kind: 'layer' as const, layerId: bagLayerId },
                property: 'transform.offsetY' as const,
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                  // Mid-flight at frame 10 crosses eye region (500, 300)
                  { timeMs: frameTimeMs(10, 24), value: 0, interpolationToNext: 'linear' as const },
                  { timeMs: frameTimeMs(20, 24), value: 300, interpolationToNext: 'linear' as const },
                ],
              },
            ],
          },
        },
      ],
    }),
  });
  return { project, shotId: IDS.shot, bagLayerId, bagAssetId };
}

describe('region occlusion inspection (#2139)', () => {
  it('flags suspicious range, jumps to peak occluded frame, compares across takes, and excludes transparent margins', () => {
    const f = buildBagFlightFixture();
    // Eye region centered at (500, 300)
    const eyeRegion = { x: 470, y: 270, width: 60, height: 60 };

    // Fork a clear trajectory take that keeps the exact same landing point (800, 600) at frame 20
    // but arcs below the eyes (y=550) at frame 10
    let withTakes = editShotTake(f.project, f.shotId, { kind: 'fork', name: '绕眼版' });
    const origTakeId = listShotTakes(withTakes, f.shotId)!.find(t => t.name === '原版')!.id;
    const clearTakeId = listShotTakes(withTakes, f.shotId)!.find(t => t.name === '绕眼版')!.id;
    withTakes = preserveShotTakes(withTakes, ProjectSchema.parse({
      ...withTakes,
      shots: withTakes.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        layers: s.layers.map(l => l.id !== f.bagLayerId ? l : {
          ...l,
          shotMotion: {
            tracks: l.shotMotion!.tracks.map(t => t.property !== 'transform.offsetY' ? t : {
              ...t,
              keys: t.keys.map(k => k.timeMs === frameTimeMs(10, 24) ? { ...k, value: 280 } : k),
            }),
          },
        }),
      }),
    }));
    withTakes = editShotTake(withTakes, f.shotId, { kind: 'switch', takeId: origTakeId });

    // 1. Original path occludes eyes around frame 10, candidate take is clear
    const report = inspectRegionOcclusion(withTakes, {
      shotId: f.shotId,
      occluderLayerId: f.bagLayerId,
      eyeRegion,
      firstFrame: 0,
      lastFrame: 20,
      compareTakeId: clearTakeId,
    });
    expect(report.status).toBe('occluded');
    expect(report.blocksWorkflow).toBe(false);
    expect(report.suspiciousRanges.length).toBeGreaterThan(0);
    expect(report.mostObviousFrame).not.toBeNull();
    expect(report.mostObviousFrame!.frame).toBe(10);
    expect(report.mostObviousFrame!.adjacentFrames).toEqual([9, 11]);
    expect(report.comparison).toMatchObject({ takeId: clearTakeId, takeName: '绕眼版', status: 'clear', mostObviousFrame: null });

    // 2. Transparent margin exclusion: if opaque content only sits in bottom 10% (y: 0.9..1.0) of the 200x200 PNG,
    // an eye region touching only the transparent top margin is NOT falsely reported
    const topMarginEye = { x: 470, y: 205, width: 60, height: 30 };
    const withoutOpaqueBounds = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion: topMarginEye, firstFrame: 8, lastFrame: 12,
    });
    expect(withoutOpaqueBounds.status).toBe('occluded');
    const withOpaqueBounds = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion: topMarginEye, firstFrame: 8, lastFrame: 12,
      opaqueBoundsByAssetId: { [f.bagAssetId]: { x: 0.2, y: 0.85, width: 0.6, height: 0.15 } },
    });
    expect(withOpaqueBounds.status).toBe('clear');
  });

  it('marks complex camera or out-of-duration frames as unverified instead of passed, supports ignoring intentional occlusion, and invalidates digest after undoable tweak', () => {
    const f = buildBagFlightFixture();
    const eyeRegion = { x: 470, y: 270, width: 60, height: 60 };

    // Complex camera -> unverified (never reports 'clear')
    const withCam = ProjectSchema.parse({
      ...f.project,
      shots: f.project.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        camera: { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 640, centerY: 360, zoom: 1.2, rotationDeg: 0, interpolationToNext: 'linear' as const }] },
      }),
    });
    const camReport = inspectRegionOcclusion(withCam, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 0, lastFrame: 20,
    });
    expect(camReport.status).toBe('unverified');
    expect(camReport.unverifiedRanges).toEqual([{ firstFrame: 0, lastFrame: 20, reason: expect.stringContaining('机位') }]);

    // Intentional occlusion can be ignored without modifying animation
    const baseReport = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 0, lastFrame: 20,
    });
    const ignoredReport = inspectRegionOcclusion(f.project, {
      shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 0, lastFrame: 20,
      ignoredFrames: baseReport.suspiciousFrames.map(row => row.frame),
    });
    expect(ignoredReport.status).toBe('clear');
    expect(ignoredReport.ignoredFrames).toEqual(baseReport.suspiciousFrames.map(row => row.frame));

    // Tweaking mid-flight frame 10 updates checkDigest and clears occlusion while keeping landing point at frame 20 unchanged; undoable
    editorProjectStore.open('C:/synthetic-occlusion.pandastage', f.project);
    try {
      const before = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.editProject(project => ProjectSchema.parse({
        ...project,
        shots: project.shots.map(s => s.id !== f.shotId ? s : {
          ...s,
          layers: s.layers.map(l => l.id !== f.bagLayerId ? l : {
            ...l,
            shotMotion: {
              tracks: l.shotMotion!.tracks.map(t => t.property !== 'transform.offsetY' ? t : {
                ...t,
                keys: t.keys.map(k => k.timeMs === frameTimeMs(10, 24) ? { ...k, value: 280 } : k),
              }),
            },
          }),
        }),
      }), '微调麻袋途中一帧避开眼部');
      const afterTweak = inspectRegionOcclusion(editorProjectStore.getSnapshot()!.project, {
        shotId: f.shotId, occluderLayerId: f.bagLayerId, eyeRegion, firstFrame: 0, lastFrame: 20,
      });
      expect(afterTweak.status).toBe('clear');
      expect(afterTweak.checkDigest).not.toBe(baseReport.checkDigest);
      // Landing key at frame 20 untouched
      const yKeys = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === f.bagLayerId)!.shotMotion!.tracks.find(t => t.property === 'transform.offsetY')!.keys;
      expect(yKeys.find(k => k.timeMs === frameTimeMs(20, 24))!.value).toBe(300);
      // Undo restores original trajectory and digest
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.shots);
    } finally {
      editorProjectStore.clear();
    }
  });
});
