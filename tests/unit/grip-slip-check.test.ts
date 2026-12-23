import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { inspectGripSlip } from '../../src/domain/services/GripSlipCheckService';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function buildHeldBagFixture() {
  const base = buildProject();
  const handAssetId = '10000000-0000-4000-8000-000000008001';
  const bagAssetId = '10000000-0000-4000-8000-000000008002';
  const handLayerId = '20000000-0000-4000-8000-000000008001';
  const bagLayerId = '20000000-0000-4000-8000-000000008002';

  // Frames 0..10: held together with an intentional constant offset (+25px X, +10px Y).
  // Frame 10: releaseFrame. Frames 10..20: bag flies away to landing (800, 600) while hand stays at (400, 300).
  const project = ProjectSchema.parse({
    ...base,
    fps: 24,
    assets: [
      ...base.assets,
      { id: handAssetId, kind: 'image' as const, usage: 'character' as const, keywords: [], name: '手', relativePath: 'assets/hand.png', mimeType: 'image/png' as const, width: 100, height: 100, sha256: 'a'.repeat(64) },
      { id: bagAssetId, kind: 'image' as const, usage: 'prop' as const, keywords: [], name: '麻袋', relativePath: 'assets/bag.png', mimeType: 'image/png' as const, width: 120, height: 120, sha256: 'b'.repeat(64) },
    ],
    shots: base.shots.map((s, idx) => idx !== 0 ? s : {
      ...s,
      durationMs: 3208,
      layers: [
        ...s.layers,
        {
          id: handLayerId, name: '手', zIndex: 40, visible: true, locked: false,
          x: 200, y: 300, scaleX: 1, scaleY: 1, anchor: 'center' as const, flipX: false, opacity: 1,
          source: { kind: 'asset' as const, assetId: handAssetId },
          shotMotion: {
            tracks: [{
              target: { kind: 'layer' as const, layerId: handLayerId },
              property: 'transform.offsetX' as const,
              keys: [
                { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                { timeMs: frameTimeMs(10, 24), value: 200, interpolationToNext: 'linear' as const },
                { timeMs: frameTimeMs(20, 24), value: 200, interpolationToNext: 'linear' as const },
              ],
            }],
          },
        },
        {
          id: bagLayerId, name: '麻袋', zIndex: 41, visible: true, locked: false,
          // Intentional fixed +25px X, +10px Y offset relative to hand during hold
          x: 225, y: 310, scaleX: 1, scaleY: 1, anchor: 'center' as const, flipX: false, opacity: 1,
          source: { kind: 'asset' as const, assetId: bagAssetId },
          shotMotion: {
            tracks: [{
              target: { kind: 'layer' as const, layerId: bagLayerId },
              property: 'transform.offsetX' as const,
              keys: [
                { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                { timeMs: frameTimeMs(5, 24), value: 100, interpolationToNext: 'linear' as const },
                { timeMs: frameTimeMs(10, 24), value: 200, interpolationToNext: 'linear' as const },
                // Free-fall after releaseFrame=10: flies to +575 (world x=800)
                { timeMs: frameTimeMs(20, 24), value: 575, interpolationToNext: 'linear' as const },
              ],
            }],
          },
        },
      ],
    }),
  });
  return {
    project,
    shotId: IDS.shot,
    handLayerId,
    bagLayerId,
    handPoint: { layerId: handLayerId, partId: `${handLayerId}:whole-image`, x: 0.5, y: 0.5 },
    propPoint: { layerId: bagLayerId, partId: `${bagLayerId}:whole-image`, x: 0.5, y: 0.5 },
  };
}

describe('grip slip inspection (#2140)', () => {
  it('pinpoints mid-hold bag slip frame while ignoring intentional baseline offset and post-release free-fall', () => {
    const f = buildHeldBagFixture();
    // Create candidate take where bag slips by +60px at frame 5 while keeping exact same landing at frame 20
    let withTakes = editShotTake(f.project, f.shotId, { kind: 'fork', name: '滑开版' });
    const origTakeId = listShotTakes(withTakes, f.shotId)!.find(t => t.name === '原版')!.id;
    const slipTakeId = listShotTakes(withTakes, f.shotId)!.find(t => t.name === '滑开版')!.id;
    withTakes = preserveShotTakes(withTakes, ProjectSchema.parse({
      ...withTakes,
      shots: withTakes.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        layers: s.layers.map(l => l.id !== f.bagLayerId ? l : {
          ...l,
          shotMotion: {
            tracks: l.shotMotion!.tracks.map(t => t.property !== 'transform.offsetX' ? t : {
              ...t,
              keys: t.keys.map(k => k.timeMs === frameTimeMs(5, 24) ? { ...k, value: 160 } : k),
            }),
          },
        }),
      }),
    }));

    // Comparing original vs original: intentional +25/+10 offset is NOT flagged as slip, and free-fall >= 10 is ignored
    const clean = inspectGripSlip(withTakes, {
      shotId: f.shotId,
      handPoint: f.handPoint,
      propPoint: f.propPoint,
      gripStartFrame: 0,
      releaseFrame: 10,
      baselineTakeId: origTakeId,
      candidateTakeId: origTakeId,
    });
    expect(clean.status).toBe('clear');
    expect(clean.worstSlipFrame).toBeNull();
    expect(clean.samples.every(s => s.frame < 10)).toBe(true);

    // Comparing slipTake against origTake pinpoints frame 5 with exact 60px added slip and shows both versions' positions
    const slipped = inspectGripSlip(withTakes, {
      shotId: f.shotId,
      handPoint: f.handPoint,
      propPoint: f.propPoint,
      gripStartFrame: 0,
      releaseFrame: 10,
      baselineTakeId: origTakeId,
      candidateTakeId: slipTakeId,
    });
    expect(slipped.status).toBe('slip-detected');
    expect(slipped.worstSlipFrame).not.toBeNull();
    expect(slipped.worstSlipFrame!.frame).toBe(5);
    expect(slipped.worstSlipFrame!.addedSlipPx).toBeCloseTo(60, 1);
    expect(slipped.worstSlipFrame!.baseline.offset.dx).toBeCloseTo(25, 0);
    expect(slipped.worstSlipFrame!.baseline.offset.dy).toBeCloseTo(10, 5);
    expect(slipped.worstSlipFrame!.candidate.offset.dx).toBeCloseTo(85, 0);
    expect(slipped.worstSlipFrame!.candidate.offset.dy).toBeCloseTo(10, 5);

    // Local fix of frame 5 clears slip while preserving dialogues/unrelated layers, and undo reproduces the slip
    editorProjectStore.open('C:/synthetic-grip-slip.pandastage', withTakes);
    try {
      const before = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.editProject(project => ProjectSchema.parse({
        ...project,
        shots: project.shots.map(s => s.id !== f.shotId ? s : {
          ...s,
          layers: s.layers.map(l => l.id !== f.bagLayerId ? l : {
            ...l,
            shotMotion: {
              tracks: l.shotMotion!.tracks.map(t => t.property !== 'transform.offsetX' ? t : {
                ...t,
                keys: t.keys.map(k => k.timeMs === frameTimeMs(5, 24) ? { ...k, value: 100 } : k),
              }),
            },
          }),
        }),
      }), '修正握持第 5 帧袋口滑动');
      const fixedReport = inspectGripSlip(editorProjectStore.getSnapshot()!.project, {
        shotId: f.shotId, handPoint: f.handPoint, propPoint: f.propPoint,
        gripStartFrame: 0, releaseFrame: 10, baselineTakeId: origTakeId,
      });
      expect(fixedReport.status).toBe('clear');
      expect(fixedReport.checkDigest).not.toBe(slipped.checkDigest);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toEqual(before.shots[0]!.dialogues);
      // Undo reproduces the slip
      expect(editorProjectStore.undo()).toBe(true);
      const undoneReport = inspectGripSlip(editorProjectStore.getSnapshot()!.project, {
        shotId: f.shotId, handPoint: f.handPoint, propPoint: f.propPoint,
        gripStartFrame: 0, releaseFrame: 10, baselineTakeId: origTakeId,
      });
      expect(undoneReport.status).toBe('slip-detected');
      expect(undoneReport.worstSlipFrame!.frame).toBe(5);
    } finally {
      editorProjectStore.clear();
    }
  });

  it('reports verifiable vs unverifiable ranges when grip points are missing or frames exceed shot duration', () => {
    const f = buildHeldBagFixture();
    // Hide bag layer to simulate missing/occluded grip point
    const hiddenBag = ProjectSchema.parse({
      ...f.project,
      shots: f.project.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        layers: s.layers.map(l => l.id === f.bagLayerId ? { ...l, visible: false } : l),
      }),
    });
    const report = inspectGripSlip(hiddenBag, {
      shotId: f.shotId,
      handPoint: f.handPoint,
      propPoint: f.propPoint,
      gripStartFrame: 0,
      releaseFrame: 6,
    });
    expect(report.status).toBe('unverifiable');
    expect(report.verifiableRanges).toEqual([]);
    expect(report.unverifiableRanges).toEqual([{ firstFrame: 0, lastFrame: 5, reason: expect.stringContaining('握点') }]);
  });
});
