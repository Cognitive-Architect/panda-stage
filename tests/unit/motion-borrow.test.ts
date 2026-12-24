import { describe, expect, it } from 'vitest';
import { LayerMotionService, ProjectSchema } from '../../src/domain';
import {
  applyMotionBorrow,
  applyMotionBorrowReapply,
  inspectBorrowedMotionManualEdits,
  planMotionBorrow,
  planMotionBorrowReapply,
} from '../../src/domain/services/MotionBorrowService';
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

  it('reapplies updated source bounce only to selected targets without delay stacking, preserves manual edits unless explicitly overwritten, persists provenance, and supports single undo (#2142)', () => {
    const f = buildThreeSporesFixture();
    const spore4Id = '20000000-0000-4000-8000-000000009005';
    const baseWith4 = ProjectSchema.parse({
      ...f.project,
      shots: f.project.shots.map(s => s.id !== f.shotId ? s : {
        ...s,
        layers: [
          ...s.layers,
          {
            id: spore4Id, name: '孢子', zIndex: 54, visible: true, locked: false,
            x: 1100, y: 510, scaleX: 1, scaleY: 1, anchor: 'center' as const, flipX: false, opacity: 1,
            source: { kind: 'asset' as const, assetId: f.sporeAssetB },
          },
        ],
      }),
    });

    editorProjectStore.open('C:/synthetic-motion-reapply.pandastage', baseWith4);
    try {
      // 1. First borrow to 3 targets: spore2 (+2f), spore3 (+4f), spore4 (+2f)
      editorProjectStore.editProject(project => applyMotionBorrow(project, {
        shotId: f.shotId,
        sourceLayerId: f.spore1Id,
        targets: [
          { layerId: f.spore2Id, directionX: -1, heightScale: 0.5, delayFrames: 2 },
          { layerId: f.spore3Id, directionX: 1, heightScale: 1, delayFrames: 4 },
          { layerId: spore4Id, directionX: 1, heightScale: 1, delayFrames: 2 },
        ],
      }).project, '首次借用弹跳');

      // 2. Director manually tweaks spore2 at frame 6 (250ms)
      const manualTimeMs = frameTimeMs(6, 24);
      editorProjectStore.editProject(project => new LayerMotionService().applyTransform(
        project,
        { shotId: f.shotId, layerId: f.spore2Id, timeMs: manualTimeMs, autoKey: true },
        { x: 520, y: 400 },
      ), '手调第二颗孢子峰值点');

      // Verify provenance persists across save/reopen and distinguishes borrowed vs manual point
      const reopenedAfterManual = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
      const diff2 = inspectBorrowedMotionManualEdits(reopenedAfterManual.shots[0]!.layers.find(l => l.id === f.spore2Id)!);
      expect(diff2.hasReceipt).toBe(true);
      expect(diff2.sourceLayerId).toBe(f.spore1Id);
      expect(diff2.manuallyModifiedTimesMs).toEqual([manualTimeMs]);

      // 3. Update source bounce height (frame 4: -100 -> -200, frame 12: -50 -> -80)
      editorProjectStore.editProject(project => ProjectSchema.parse({
        ...project,
        shots: project.shots.map(s => s.id !== f.shotId ? s : {
          ...s,
          layers: s.layers.map(l => l.id !== f.spore1Id ? l : {
            ...l,
            shotMotion: {
              tracks: l.shotMotion!.tracks.map(t => t.property !== 'transform.offsetY' ? t : {
                ...t,
                keys: t.keys.map(k => k.timeMs === frameTimeMs(4, 24) ? { ...k, value: -200 } : k.timeMs === frameTimeMs(12, 24) ? { ...k, value: -80 } : k),
              }),
            },
          }),
        }),
      }), '调整源孢子弹高');

      const beforeReapply = editorProjectStore.getSnapshot()!.project;

      // 4. Reapply ONLY to spore3 and spore4 (spore2 untouched, bgSpore untouched, no delay stacking or duplicate keys)
      editorProjectStore.editProject(project => applyMotionBorrowReapply(project, {
        shotId: f.shotId,
        sourceLayerId: f.spore1Id,
        targets: [{ layerId: f.spore3Id }, { layerId: spore4Id }],
      }).project, '仅重套后两颗孢子');

      const afterReapply = editorProjectStore.getSnapshot()!.project;
      const shotAfter = afterReapply.shots[0]!;
      expect(shotAfter.layers.find(l => l.id === f.spore2Id)).toEqual(beforeReapply.shots[0]!.layers.find(l => l.id === f.spore2Id));
      expect(shotAfter.layers.find(l => l.id === f.bgSporeId)).toEqual(beforeReapply.shots[0]!.layers.find(l => l.id === f.bgSporeId));
      // Spore 3 still has +4f delay (NOT +8f) and updated Y peaks (-200, -80)
      const s3Y = shotAfter.layers.find(l => l.id === f.spore3Id)!.shotMotion!.tracks.find(t => t.property === 'transform.offsetY')!.keys.filter(k => k.timeMs >= frameTimeMs(4, 24));
      expect(s3Y.map(k => k.timeMs)).toEqual([4, 8, 12, 16, 20].map(fr => frameTimeMs(fr, 24)));
      expect(s3Y.map(k => k.value)).toEqual([0, -200, 0, -80, 0]);

      // 5. Reapply to spore2 (which has manual edit at frame 6) preserves frame 6 while updating frame 14 (-25 -> -40)
      const preservePlan = planMotionBorrowReapply(afterReapply, {
        shotId: f.shotId,
        sourceLayerId: f.spore1Id,
        targets: [{ layerId: f.spore2Id }],
      });
      expect(preservePlan.appliedTargets[0]!.preservedManualTimesMs).toEqual([manualTimeMs]);
      expect(preservePlan.appliedTargets[0]!.overwrittenManualTimesMs).toEqual([]);
      const s2PreservedY = preservePlan.candidateProject!.shots[0]!.layers.find(l => l.id === f.spore2Id)!.shotMotion!.tracks.find(t => t.property === 'transform.offsetY')!.keys;
      expect(s2PreservedY.find(k => k.timeMs === manualTimeMs)!.value).toBe(-120); // manual y=400 vs base y=520 => offsetY=-120 preserved
      expect(s2PreservedY.find(k => k.timeMs === frameTimeMs(14, 24))!.value).toBe(-40); // updated from -80 * 0.5

      // Explicitly approving overwriteManualTimesMs replaces the manual edit too
      const overwritePlan = planMotionBorrowReapply(afterReapply, {
        shotId: f.shotId,
        sourceLayerId: f.spore1Id,
        targets: [{ layerId: f.spore2Id, overwriteManualTimesMs: [manualTimeMs] }],
      });
      expect(overwritePlan.appliedTargets[0]!.overwrittenManualTimesMs).toEqual([manualTimeMs]);
      expect(overwritePlan.candidateProject!.shots[0]!.layers.find(l => l.id === f.spore2Id)!.shotMotion!.tracks.find(t => t.property === 'transform.offsetY')!.keys.find(k => k.timeMs === manualTimeMs)!.value).toBe(-100);

      // Unreliable provenance (bgSpore has no receipt) is skipped cleanly
      const unreliablePlan = planMotionBorrowReapply(afterReapply, {
        shotId: f.shotId,
        sourceLayerId: f.spore1Id,
        targets: [{ layerId: f.bgSporeId }],
      });
      expect(unreliablePlan.canApply).toBe(false);
      expect(unreliablePlan.skippedTargets).toEqual([expect.objectContaining({ layerId: f.bgSporeId, code: 'unreliable-provenance' })]);

      // 6. Single undo restores spore3 & spore4 to pre-reapply state while keeping manual edit on spore2 and first borrow intact
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(beforeReapply.shots);

      // 7. Even if source layer is deleted, existing position keys on spore2 remain editable
      const withoutSource = ProjectSchema.parse({
        ...afterReapply,
        shots: afterReapply.shots.map(s => s.id !== f.shotId ? s : {
          ...s,
          layers: s.layers.filter(l => l.id !== f.spore1Id),
        }),
      });
      const editedWithoutSource = new LayerMotionService().applyTransform(
        withoutSource,
        { shotId: f.shotId, layerId: f.spore2Id, timeMs: frameTimeMs(10, 24), autoKey: true },
        { x: 500, y: 450 },
      );
      expect(editedWithoutSource.shots[0]!.layers.find(l => l.id === f.spore2Id)!.shotMotion!.tracks.find(t => t.property === 'transform.offsetX')!.keys.find(k => k.timeMs === frameTimeMs(10, 24))!.value).toBe(-100);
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

it('protects step, curve and delayed collisions through repeated reapply (#2153 R7)', () => {
  const f = buildThreeSporesFixture();
  const input = { shotId: f.shotId, sourceLayerId: f.spore1Id, targets: [{ layerId: f.spore3Id }] };
  let project = planMotionBorrow(f.project, input).candidateProject!;
  const keys = () => project.shots[0]!.layers.find(l => l.id === f.spore3Id)!.shotMotion!.tracks.find(a => a.property === 'transform.offsetX')!.keys;
  keys()[1]!.interpolationToNext = 'step';
  keys()[2]!.curveToNext = { bezier: { x1: 0.1, y1: 0.2, x2: 0.5, y2: 0.8 } };
  keys().push({ timeMs: frameTimeMs(20, 24), value: 312, interpolationToNext: 'linear' });
  const manual = structuredClone([keys()[1]!, keys()[2]!, keys().at(-1)!]);
  for (const delayFrames of [4, 4]) {
    const plan = planMotionBorrowReapply(ProjectSchema.parse(project), { ...input, targets: [{ layerId: f.spore3Id, delayFrames }] });
    expect(plan.appliedTargets[0]!.preservedManualTimesMs).toEqual(manual.map(k => k.timeMs));
    project = plan.candidateProject!;
    expect(keys()).toEqual(expect.arrayContaining(manual));
  }
});

it('protects manual easing on the zero key when removing a borrow delay', () => {
  const f = buildThreeSporesFixture();
  const layerId = f.spore3Id;
  const input = { shotId: f.shotId, sourceLayerId: f.spore1Id, targets: [{ layerId, delayFrames: 2 }] };
  let project = applyMotionBorrow(f.project, input).project;
  const first = () => project.shots[0]!.layers.find(l => l.id === layerId)!.shotMotion!.tracks
    .find(t => t.property === 'transform.offsetX')!.keys[0]!;
  expect(first()).toMatchObject({ timeMs: 0, value: 0, interpolationToNext: 'step' });
  first().interpolationToNext = 'ease-in';
  for (const overwrite of [false, false, true]) {
    const result = applyMotionBorrowReapply(ProjectSchema.parse(project), {
      ...input, targets: [{ layerId, delayFrames: 0, overwriteManualTimesMs: overwrite ? [0] : [] }],
    });
    project = result.project;
    expect(first().interpolationToNext).toBe(overwrite ? 'linear' : 'ease-in');
    expect(result.plan.appliedTargets[0]!.preservedManualTimesMs).toEqual(overwrite ? [] : [0]);
  }
});
