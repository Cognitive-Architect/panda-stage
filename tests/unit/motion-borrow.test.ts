import { describe, expect, it } from 'vitest';
import { LayerMotionService, ProjectSchema } from '../../src/domain';
import { applyMotionBorrow, planMotionBorrow } from '../../src/domain/services/MotionBorrowService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function buildThreeSporesFixture() {
  const base = buildProject();
  const sporeAssetA = '10000000-0000-4000-8000-000000009001';
  const sporeAssetB = '10000000-0000-4000-8000-000000009002';
  const spore1Id = '20000000-0000-4000-8000-000000009001';
  const spore2Id = '20000000-0000-4000-8000-000000009002';
  const spore3Id = '20000000-0000-4000-8000-000000009003';
  const bgSporeId = '20000000-0000-4000-8000-000000009004';

  const bounceTimes = [0, 4, 8, 12, 16].map(f => frameTimeMs(f, 24));
  const bounceX = [0, 40, 80, 120, 160];
  const bounceY = [0, -100, 0, -50, 0];

  const project = ProjectSchema.parse({
    ...base,
    fps: 24,
    assets: [
      ...base.assets,
      { id: sporeAssetA, kind: 'image' as const, usage: 'prop' as const, keywords: [], name: '孢子A', relativePath: 'assets/sporeA.png', mimeType: 'image/png' as const, width: 64, height: 64, sha256: 'a'.repeat(64) },
      { id: sporeAssetB, kind: 'image' as const, usage: 'prop' as const, keywords: [], name: '孢子B', relativePath: 'assets/sporeB.png', mimeType: 'image/png' as const, width: 80, height: 80, sha256: 'b'.repeat(64) },
    ],
    shots: base.shots.map((s, idx) => idx !== 0 ? s : {
      ...s,
      name: '16 我刚提的新门',
      durationMs: 1000, // 24 frames @ 24fps
      layers: [
        ...s.layers,
        {
          id: spore1Id, name: '孢子', zIndex: 51, visible: true, locked: false,
          x: 300, y: 500, scaleX: 1, scaleY: 1, anchor: 'center' as const, flipX: false, opacity: 1,
          source: { kind: 'asset' as const, assetId: sporeAssetA },
          shotMotion: {
            tracks: [
              { target: { kind: 'layer' as const, layerId: spore1Id }, property: 'transform.offsetX' as const,
                keys: bounceTimes.map((timeMs, i) => ({ timeMs, value: bounceX[i]!, interpolationToNext: 'linear' as const })) },
              { target: { kind: 'layer' as const, layerId: spore1Id }, property: 'transform.offsetY' as const,
                keys: bounceTimes.map((timeMs, i) => ({ timeMs, value: bounceY[i]!, interpolationToNext: 'linear' as const })) },
            ],
          },
        },
        {
          id: spore2Id, name: '孢子', zIndex: 52, visible: true, locked: false,
          x: 600, y: 520, scaleX: 1.2, scaleY: 1.2, anchor: 'center' as const, flipX: true, opacity: 1,
          source: { kind: 'asset' as const, assetId: sporeAssetB },
          shotMotion: {
            tracks: [
              { target: { kind: 'layer' as const, layerId: spore2Id }, property: 'transform.rotationDeg' as const,
                keys: [{ timeMs: 0, value: 15, interpolationToNext: 'linear' as const }] },
            ],
          },
        },
        {
          id: spore3Id, name: '孢子', zIndex: 53, visible: true, locked: false,
          x: 900, y: 480, scaleX: 0.8, scaleY: 0.8, anchor: 'center' as const, flipX: false, opacity: 1,
          source: { kind: 'asset' as const, assetId: sporeAssetA },
        },
        {
          // Same-name background spore that is NOT selected and must stay completely untouched
          id: bgSporeId, name: '孢子', zIndex: 10, visible: true, locked: false,
          x: 150, y: 200, scaleX: 0.5, scaleY: 0.5, anchor: 'center' as const, flipX: false, opacity: 0.7,
          source: { kind: 'asset' as const, assetId: sporeAssetA },
        },
      ],
    }),
  });
  return { project, shotId: IDS.shot, spore1Id, spore2Id, spore3Id, bgSporeId, sporeAssetB, bounceTimes };
}

describe('one-time motion borrow for props (#2141)', () => {
  it('borrows 5-point bounce with per-target direction, height, and 2-frame stagger while preserving source, same-name bg spore, and target properties', () => {
    const f = buildThreeSporesFixture();
    const plan = planMotionBorrow(f.project, {
      shotId: f.shotId,
      sourceLayerId: f.spore1Id,
      targets: [
        { layerId: f.spore2Id, directionX: -1, heightScale: 0.5, delayFrames: 2 },
        { layerId: f.spore3Id, directionX: 1, heightScale: 1.5, delayFrames: 4 },
      ],
    });
    expect(plan.canApply).toBe(true);
    expect(plan.skippedTargets).toEqual([]);
    expect(plan.appliedTargets).toHaveLength(2);

    const shot = plan.candidateProject!.shots[0]!;
    // Source layer & same-name background spore untouched
    expect(shot.layers.find(l => l.id === f.spore1Id)).toEqual(f.project.shots[0]!.layers.find(l => l.id === f.spore1Id));
    expect(shot.layers.find(l => l.id === f.bgSporeId)).toEqual(f.project.shots[0]!.layers.find(l => l.id === f.bgSporeId));

    // Spore 2: reversed X, 0.5x bounce height, +2 frames (+83ms), keeps own asset/scale/flipX/rotation track
    const s2 = shot.layers.find(l => l.id === f.spore2Id)!;
    expect(s2).toMatchObject({ source: { kind: 'asset', assetId: f.sporeAssetB }, scaleX: 1.2, scaleY: 1.2, flipX: true });
    expect(s2.shotMotion!.tracks.find(t => t.property === 'transform.rotationDeg')!.keys).toEqual([{ timeMs: 0, value: 15, interpolationToNext: 'linear' }]);
    const s2X = s2.shotMotion!.tracks.find(t => t.property === 'transform.offsetX')!.keys.filter(k => k.timeMs >= frameTimeMs(2, 24));
    const s2Y = s2.shotMotion!.tracks.find(t => t.property === 'transform.offsetY')!.keys.filter(k => k.timeMs >= frameTimeMs(2, 24));
    expect(s2X.map(k => k.timeMs)).toEqual([2, 6, 10, 14, 18].map(fr => frameTimeMs(fr, 24)));
    expect(s2X.map(k => k.value)).toEqual([0, -40, -80, -120, -160]);
    expect(s2Y.map(k => k.value)).toEqual([0, -50, 0, -25, 0]);

    // Spore 3: same X, 1.5x bounce height, +4 frames
    const s3 = shot.layers.find(l => l.id === f.spore3Id)!;
    const s3Y = s3.shotMotion!.tracks.find(t => t.property === 'transform.offsetY')!.keys.filter(k => k.timeMs >= frameTimeMs(4, 24));
    expect(s3Y.map(k => k.value)).toEqual([0, -150, 0, -75, 0]);
  });

  it('skips targets with existing manual keys, missing start, or shot-duration overflow while still adopting valid targets, and supports post-adopt editing, reopen, and single undo', () => {
    const f = buildThreeSporesFixture();
    // Add a manual key on spore2 inside the borrow window, and give spore3 a delay that exceeds 1000ms (16 + 10 = 26 frames > 24 frames)
    const withManualOnSpore2 = ProjectSchema.parse({
      ...f.project,
      shots: f.project.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        layers: s.layers.map(l => l.id !== f.spore2Id ? l : {
          ...l,
          shotMotion: {
            tracks: [
              ...l.shotMotion!.tracks,
              { target: { kind: 'layer' as const, layerId: f.spore2Id }, property: 'transform.offsetX' as const,
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                  { timeMs: frameTimeMs(6, 24), value: 33, interpolationToNext: 'linear' as const },
                ] },
            ],
          },
        }),
      }),
    });
    const partialPlan = planMotionBorrow(withManualOnSpore2, {
      shotId: f.shotId,
      sourceLayerId: f.spore1Id,
      targets: [
        { layerId: f.spore2Id, delayFrames: 2 },
        { layerId: f.spore3Id, delayFrames: 10 }, // 667 + 417 = 1084 >= 1000
      ],
    });
    expect(partialPlan.canApply).toBe(false);
    expect(partialPlan.skippedTargets).toEqual(expect.arrayContaining([
      expect.objectContaining({ layerId: f.spore2Id, code: 'existing-manual-keys' }),
      expect.objectContaining({ layerId: f.spore3Id, code: 'exceeds-shot-duration' }),
    ]));

    // With spore3 valid (delayFrames: 2), spore2 is skipped while spore3 still adopts cleanly
    const mixedPlan = planMotionBorrow(withManualOnSpore2, {
      shotId: f.shotId,
      sourceLayerId: f.spore1Id,
      targets: [
        { layerId: f.spore2Id, delayFrames: 2 },
        { layerId: f.spore3Id, delayFrames: 2 },
      ],
    });
    expect(mixedPlan.canApply).toBe(true);
    expect(mixedPlan.skippedTargets).toEqual([expect.objectContaining({ layerId: f.spore2Id, code: 'existing-manual-keys' })]);
    expect(mixedPlan.appliedTargets).toEqual([expect.objectContaining({ layerId: f.spore3Id })]);

    // Adopt via EditorProjectStore, drag one generated point via native LayerMotionService, save/reopen, and single undo
    editorProjectStore.open('C:/synthetic-motion-borrow.pandastage', f.project);
    try {
      const before = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.editProject(project => applyMotionBorrow(project, {
        shotId: f.shotId,
        sourceLayerId: f.spore1Id,
        targets: [
          { layerId: f.spore2Id, directionX: -1, heightScale: 0.5, delayFrames: 2 },
          { layerId: f.spore3Id, directionX: 1, heightScale: 1.2, delayFrames: 4 },
        ],
      }).project, '借用弹跳关键帧');
      const adopted = editorProjectStore.getSnapshot()!.project;
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted)));
      // Native editing of one adopted point still works after reopen
      const edited = new LayerMotionService().applyTransform(
        reopened,
        { shotId: f.shotId, layerId: f.spore2Id, timeMs: frameTimeMs(6, 24), autoKey: true },
        { x: 540, y: 420 },
      );
      expect(edited.shots[0]!.layers.find(l => l.id === f.spore2Id)!.shotMotion!.tracks.find(t => t.property === 'transform.offsetX')!.keys.find(k => k.timeMs === frameTimeMs(6, 24))!.value).toBe(-60);
      // Single undo restores both spore2 and spore3 to their exact original trajectories
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.shots);
    } finally {
      editorProjectStore.clear();
    }
  });
});

it('retains the exact step endpoint and samples asynchronous eased axes (#2153 R6)', () => {
  const f = buildThreeSporesFixture();
  const [x, y] = f.project.shots[0]!.layers.find(l => l.id === f.spore1Id)!.shotMotion!.tracks;
  x!.keys[0]!.interpolationToNext = 'step';
  y!.keys.splice(1, 1);
  y!.keys[0]!.interpolationToNext = 'ease-in';
  y!.keys[1]!.value = -100;
  const plan = planMotionBorrow(f.project, { shotId: f.shotId, sourceLayerId: f.spore1Id, targets: [{ layerId: f.spore3Id }] });
  const tracks = plan.candidateProject!.shots[0]!.layers.find(l => l.id === f.spore3Id)!.shotMotion!.tracks;
  expect(tracks.find(a => a.property === 'transform.offsetX')!.keys.map(k => k.value)).toEqual([0, 40, 80, 120, 160]);
  const middle = tracks.find(a => a.property === 'transform.offsetY')!.keys[1]!;
  expect(middle.value).toBeGreaterThan(-50);
  expect(middle.curveToNext?.window).toBeDefined();
});
