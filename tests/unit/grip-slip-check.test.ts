import { createHash, randomUUID } from 'node:crypto';
import { readRigidOcclusionContour } from '../../src/main/ipc/desktop-automation-occlusion-contour';
import { recordRetainedOcclusionPicture } from '../../src/domain/services/ReviewMarkService';
import { readRehearsalPerformanceReview } from '../../src/main/ipc/desktop-automation-performance-review';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { RehearsalPerformanceReviewSchema } from '../../src/shared/rehearsal-observation-audit';
import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { planOccurrenceKeyRework } from '../../src/domain/services/ShotTakeComposeService';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';
import { inspectGripSlip, inspectGripSlipVersions } from '../../src/domain/services/GripSlipCheckService';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';
import { buildNativeBitmapOnlyProject, buildSourceGraphicFixture, placeGraphicLayer } from '../helpers/nativeGraphicProject';
import { contactRun, performanceCheckpoints, trialFootTimeline } from '../../src/domain/scene/performanceReview';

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
                { timeMs: frameTimeMs(4, 24), value: 200 * frameTimeMs(4, 24) / frameTimeMs(10, 24), interpolationToNext: 'linear' as const },
                { timeMs: frameTimeMs(5, 24), value: 100, interpolationToNext: 'linear' as const },
                { timeMs: frameTimeMs(6, 24), value: 200 * frameTimeMs(6, 24) / frameTimeMs(10, 24), interpolationToNext: 'linear' as const },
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

it('checks independent palm and hilt marks on FLA instances with no baked frame, preserving hidden frames and source identity', () => {
  const native = buildNativeBitmapOnlyProject();
  const imported = buildSourceGraphicFixture();
  const both = { ...imported.project, animations: [...imported.project.animations, ...native.project.animations] };
  const { shotId } = imported;
  const hand = placeGraphicLayer(both, shotId, imported.definitionId);
  const hilt = placeGraphicLayer(hand.project, shotId, native.animationId);
  const shot = hilt.project.shots[0]!;
  const mark = (layerId: string, name: string) => {
    const markId = randomUUID();
    shot.layers.find(row => row.id === layerId)!.contactMarks = [{ id: markId, name, kind: 'grip', start: { x: 2, y: 0 } }];
    return { layerId, markId };
  };
  const input = { shotId, handPoint: mark(hand.layerId, '右手'), propPoint: mark(hilt.layerId, '断剑'),
    gripStartFrame: 0, releaseFrame: 4, occludedFrames: [1] };
  const baseline = { project: hilt.project, shot, id: randomUUID() };
  const candidate = { ...baseline, id: randomUUID(), shot: structuredClone(shot) };
  const check = () => inspectGripSlipVersions(baseline, candidate, input);
  expect(check()).toMatchObject({ status: 'partial-unverifiable', verifiableRanges: [
    { firstFrame: 0, lastFrame: 0 }, { firstFrame: 2, lastFrame: 3 },
  ] });
  const sword = candidate.shot.layers.find(row => row.id === hilt.layerId)!;
  sword.x += 8;
  expect(check().slipFrames.map(row => [row.frame, row.addedSlipPx])).toEqual([[0,8], [2,8], [3,8]]);
  sword.source = { kind: 'animation', animationId: imported.definitionId };
  expect(check()).toMatchObject({ status: 'unverifiable', samples: [] });
});

it('checks the hand above a native sword and its hilt, then detects when the sword changes owners', () => {
  const native = buildNativeBitmapOnlyProject();
  const place = (project: Project) => placeGraphicLayer(project, IDS.shot, native.animationId);
  const hero = place(native.project);
  const blade = place(hero.project);
  const hilt = place(blade.project);
  const shot = hilt.project.shots[0]!;
  const actor = shot.layers.find(l => l.id === hero.layerId)!;
  const sword = shot.layers.find(l => l.id === blade.layerId)!;
  const handle = shot.layers.find(l => l.id === hilt.layerId)!;
  const mark = { id: randomUUID(), kind: 'grip' as const, name: '右手', start: { x: 0, y: 0 } };
  actor.contactMarks = [mark];
  handle.contactMarks = [{ ...mark, id: randomUUID(), name: '剑柄' }];
  handle.parentLayerId = sword.id;
  sword.parentLayerId = actor.id;
  handle.x = handle.y = sword.x = sword.y = 0;
  const input = { first: 0, last: 2, hand: { layerId: actor.id, markId: mark.id },
    prop: { layerId: handle.id, markId: handle.contactMarks[0]!.id } };
  expect(contactRun(hilt.project, shot, input)[0]).toMatchObject({ status: 'confirmed', gap: 0 });
  sword.parentLayerId = IDS.layerChar;
  expect(contactRun(hilt.project, shot, input)[0]).toMatchObject({ status: 'conflict', reason: 'wrong-owner' });
});

it('finds a mid-hold break before the end pose, respects release and keeps separate unobserved frames', () => {
  const { project, handLayerId, bagLayerId } = buildHeldBagFixture();
  const shot = project.shots[0]!;
  const hand = shot.layers.find(row => row.id === handLayerId)!;
  const bag = shot.layers.find(row => row.id === bagLayerId)!;
  const palm = { id: randomUUID(), name: '手', kind: 'grip' as const, start: { x: 0, y: 0 } };
  const rim = { ...palm, id: randomUUID(), name: '袋口', start: { x: -25, y: -10 } };
  hand.contactMarks = [palm]; bag.contactMarks = [rim];
  bag.shotMotion!.tracks[0]!.keys[2]!.value = 160;
  const checks = performanceCheckpoints(shot, project.fps);
  expect(checks.find(row => row.frame === 5)?.layers).toContain(bagLayerId);
  const run = contactRun(project, shot, { first: 2, last: 9, hand: { layerId: handLayerId, markId: palm.id },
    prop: { layerId: bagLayerId, markId: rim.id }, hidden: [7] });
  expect(run.map(s => s.status)).toEqual(['confirmed', 'confirmed', 'confirmed', 'conflict', 'confirmed', 'unobserved', 'confirmed', 'confirmed']);
  expect(run[3]).toMatchObject({ frame: 5, neighbours: [4, 5, 6], reason: 'separation' });
  expect(run[3]!.propSpeed).toBeGreaterThan(run[3]!.handSpeed!);
  expect(run.some(row => row.frame >= 10)).toBe(false);
});

it('requires joint movement and seen frames for an inferred grip, and keeps corrections local to a frame', () => {
  const { project, handPoint, propPoint, bagLayerId, handLayerId } = buildHeldBagFixture();
  const shot = project.shots[0]!;
  const bag = shot.layers.find(layer => layer.id === bagLayerId)!;
  bag.x = 200; bag.y = 300;
  const input = { first: 2, last: 6, hand: handPoint, prop: propPoint, visible: [2,3,4,5,6] };
  expect(contactRun(project, shot, { ...input, last: 2 })[0]).toMatchObject({ status: 'unverified', reason: 'coincidence' });
  expect(contactRun(project, shot, input)[2]).toMatchObject({ status: 'likely', reason: 'co-motion' });
  expect(contactRun(project, shot, { ...input, hidden: [3] })[2]?.status).toBe('unverified');
  const checked = contactRun(project, shot, { ...input, confirmed: [3], penetration: [5] });
  expect(checked[1]).toMatchObject({ status: 'confirmed', reason: 'observed' });
  expect(checked[3]).toMatchObject({ status: 'conflict', reason: 'penetration' });
  expect(checked[0]?.status).toBe('likely');
  bag.parentLayerId = handLayerId;
  expect(contactRun(project, shot, input)[0]?.reason).toBe('attachment');
  bag.parentLayerId = IDS.layerChar;
  expect(contactRun(project, shot, input)[0]?.reason).toBe('wrong-owner');
});

it('measures foot speed only on consecutive samples and carries support until a lift', () => {
  const { project, handLayerId } = buildHeldBagFixture();
  const shot = project.shots[0]!;
  shot.timelineMarkers = [0, 1, 4].map(frame => ({
    timeMs: frameTimeMs(frame, 24), name: '左脚', id: randomUUID(),
    footContact: { layerId: handLayerId, side: 'left', occurrence: 1, phase: frame === 4 ? 'lift-off' : 'support',
      origin: 'manual', source: { version: '步子', frame, fps: 24 }, heel: { x: 5 * frame, y: 300 } },
  }));
  const [left] = trialFootTimeline(shot, 24);
  expect(left!.at(1)).toMatchObject({ support: 'left', feet: [{ heelSpeed: 120 }] });
  expect(left!.at(3)).toMatchObject({ support: 'left', feet: [] });
  expect(left!.at(4).support).toBe('airborne');
  expect(left!.at(4).feet[0]?.heelSpeed).toBeUndefined();
});

describe('grip slip inspection (#2140)', () => {
  it('pinpoints mid-hold bag slip frame while ignoring intentional baseline offset and post-release free-fall', () => {
    const f = buildHeldBagFixture();
    const palm = { id: randomUUID(), kind: 'grip' as const, name: '掌心', start: { x: 0, y: 0 } };
    const rim = { ...palm, id: randomUUID(), name: '袋口' };
    const wrong = { ...palm, id: randomUUID(), kind: 'mouth' as const };
    const missingBone = { ...palm, id: randomUUID(), anchorBoneId: randomUUID() };
    f.project.shots[0]!.layers.find(row => row.id === f.handLayerId)!.contactMarks = [palm, wrong, missingBone];
    f.project.shots[0]!.layers.find(row => row.id === f.bagLayerId)!.contactMarks = [rim];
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

    // Two distinct versions of identical content are valid; same-version self-comparison is not.
    const duplicate = editShotTake(f.project, f.shotId, { kind: 'fork', name: '相同版' });
    const duplicates = listShotTakes(duplicate, f.shotId)!;
    const clean = inspectGripSlip(duplicate, {
      shotId: f.shotId,
      handPoint: f.handPoint,
      propPoint: f.propPoint,
      gripStartFrame: 0,
      releaseFrame: 10,
      baselineTakeId: duplicates.find(t => !t.active)!.id,
      candidateTakeId: duplicates.find(t => t.active)!.id,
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
    expect(slipped.peakNeighborFrames).toEqual([4, 5, 6]);
    expect(slipped.slipFrames.map(row => row.frame)).toEqual([5]);
    expect(slipped.worstSlipFrame!.addedSlipPx).toBeCloseTo(60, 1);
    expect(slipped.worstSlipFrame!.baseline.offset.dx).toBeCloseTo(25, 0);
    expect(slipped.worstSlipFrame!.baseline.offset.dy).toBeCloseTo(10, 5);
    expect(slipped.worstSlipFrame!.candidate.offset.dx).toBeCloseTo(85, 0);
    expect(slipped.worstSlipFrame!.candidate.offset.dy).toBeCloseTo(10, 5);

    // Local fix of frame 5 clears slip while preserving dialogues/unrelated layers, and undo reproduces the slip
    editorProjectStore.open('C:/synthetic-grip-slip.pandastage', withTakes);
    try {
      const snapshot = editorProjectStore.getSnapshot()!;
      const before = snapshot.project;
      const sessionId = '12900000-0000-4000-8000-000000000001';
      const preview = vi.fn<Parameters<typeof executeDesktopAutomation>[1]>(() => true);
      const run = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        requestId: '12900000-0000-4000-8000-000000000002', sessionId, deadlineMs: Date.now() + 5000,
        appVersion: 'test', command,
      }), preview);
      const state = run({ name: 'state' });
      if (!state.ok) throw new Error(state.message);
      const command = { name: 'review.grip-slip.check', session: state.data.session, expectedRevision: snapshot.revision,
        shotId: f.shotId, handPoint: f.handPoint, propPoint: f.propPoint, gripStartFrame: 0, releaseFrame: 10,
        baselineTakeId: origTakeId, candidateTakeId: slipTakeId };
      const marked = { ...command, handPoint: { layerId: f.handLayerId, markId: palm.id },
        propPoint: { layerId: f.bagLayerId, markId: rim.id } };
      const expected = { ok: true, data: { status: 'slip-detected', samples: slipped.samples,
        worstSlipFrame: { frame: 5, addedSlipPx: 60 } } };
      expect(run(marked)).toMatchObject(expected);
      expect(run({ ...marked, propPoint: f.propPoint })).toMatchObject(expected);
      expect(run({ ...marked, handPoint: f.handPoint })).toMatchObject(expected);
      for (const markId of [randomUUID(), wrong.id, missingBone.id, rim.id]) {
        expect(run({ ...marked, handPoint: { layerId: f.handLayerId, markId } })).toMatchObject({
          ok: true, data: { status: 'unverifiable', samples: [], worstSlipFrame: null },
        });
      }
      for (const version of ['baseline', 'candidate']) {
        expect(run({ ...command, preview: version })).toMatchObject({ ok: true, data: { previewed: true, previewFrame: 5 } });
      }
      expect(preview.mock.calls.map(call => call[3]?.startTimeMs)).toEqual([frameTimeMs(5, 24), frameTimeMs(5, 24)]);
      expect(preview.mock.calls.map(call => call[0].shots.find(row => row.id === f.shotId)?.layers
        .find(row => row.id === f.bagLayerId)?.shotMotion?.tracks[0]?.keys.find(key => key.timeMs === frameTimeMs(5, 24))?.value)).toEqual([100, 160]);
      expect(run({ ...command, preview: 'candidate', previewFrameOffset: 1 })).toMatchObject({ ok: true, data: { previewFrame: 6 } });
      expect(run({ ...command, occludedFrames: [5] })).toMatchObject({ ok: true, data: {
        status: 'partial-unverifiable', verifiableRanges: [{ firstFrame: 0, lastFrame: 4 }, { firstFrame: 6, lastFrame: 9 }],
      } });
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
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
      const afterShot = editorProjectStore.getSnapshot()!.project.shots[0]!;
      expect(afterShot.dialogues).toEqual(before.shots[0]!.dialogues);
      expect(afterShot.audioClips).toEqual(before.shots[0]!.audioClips);
      expect(afterShot.layers.filter(row => row.id !== f.bagLayerId)).toEqual(before.shots[0]!.layers.filter(row => row.id !== f.bagLayerId));
      expect(afterShot.layers.find(row => row.id === f.bagLayerId)?.shotMotion?.tracks[0]?.keys.at(-1))
        .toEqual(before.shots[0]!.layers.find(row => row.id === f.bagLayerId)?.shotMotion?.tracks[0]?.keys.at(-1));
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
    const versions = editShotTake(hiddenBag, f.shotId, { kind: 'fork', name: '隐藏版' });
    const baselineTakeId = listShotTakes(versions, f.shotId)!.find(t => !t.active)!.id;
    const report = inspectGripSlip(versions, {
      baselineTakeId,
      shotId: f.shotId,
      handPoint: f.handPoint,
      propPoint: f.propPoint,
      gripStartFrame: 0,
      releaseFrame: 6,
    });
    expect(report.status).toBe('unverifiable');
    expect(report.verifiableRanges).toEqual([]);
    expect(report.unverifiableRanges).toEqual([{ firstFrame: 0, lastFrame: 5, reason: expect.stringContaining('不可见') }]);
  });
  it('rejects self-comparison and uses the strict native command with partial evidence and bounded tails', () => {
    const f = buildHeldBagFixture();
    const project = editShotTake(f.project, f.shotId, { kind: 'fork', name: '候选' });
    const takes = listShotTakes(project, f.shotId)!;
    const baselineTakeId = takes.find(t => !t.active)!.id;
    const activeId = takes.find(t => t.active)!.id;
    const fields = { shotId: f.shotId, handPoint: f.handPoint, propPoint: f.propPoint, gripStartFrame: 0, releaseFrame: 10 };
    expect(() => inspectGripSlip(project, fields)).toThrow();
    expect(() => inspectGripSlip(project, { ...fields, candidateTakeId: activeId })).toThrow();
    expect(() => inspectGripSlip(project, { ...fields, baselineTakeId, candidateTakeId: baselineTakeId })).toThrow();
    expect(() => inspectGripSlip(project, { ...fields, candidateTakeId: IDS.unknownExpression })).toThrow();
    expect(inspectGripSlip(project, { ...fields, candidateTakeId: baselineTakeId }).status).toBe('clear');
    const sessionId = '12900000-0000-4000-8000-000000000001';
    const preview = vi.fn<(project: Project, shotId: string) => boolean>(() => true);
    const run = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: '12900000-0000-4000-8000-000000000002', sessionId, deadlineMs: Date.now() + 5000,
      appVersion: 'test', command,
    }), preview);
    editorProjectStore.open('C:/synthetic-grip-command.pandastage', project);
    try {
      const state = run({ name: 'state' });
      if (!state.ok) throw new Error(state.message);
      const before = editorProjectStore.getSnapshot()!;
      const command = { name: 'review.grip-slip.check', session: state.data.session, expectedRevision: before.revision,
        ...fields, baselineTakeId };
      expect(run({ ...command, occludedFrames: [2, 3] })).toMatchObject({ ok: true, data: {
        status: 'partial-unverifiable', verifiableRanges: [{ firstFrame: 0, lastFrame: 1 }, { firstFrame: 4, lastFrame: 9 }],
        unverifiableRanges: [{ firstFrame: 2, lastFrame: 3, reason: expect.stringContaining('遮挡') }],
      } });
      expect(run({ ...command, propPoint: { ...f.propPoint, partId: 'missing' } })).toMatchObject({ ok: true, data: {
        status: 'unverifiable', unverifiableRanges: [{ firstFrame: 0, lastFrame: 9, reason: expect.stringContaining('缺失') }],
      } });
      expect(run({ ...command, gripStartFrame: 78, releaseFrame: Number.MAX_SAFE_INTEGER })).toMatchObject({ ok: true, data: {
        status: 'unverifiable', verifiableRanges: [], unverifiableRanges: [{ firstFrame: 78, lastFrame: Number.MAX_SAFE_INTEGER - 1,
          reason: expect.stringContaining('超出镜头') }],
      } });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(preview).not.toHaveBeenCalled();
      expect(run({ ...command, gripStartFrame: 78, releaseFrame: 82, preview: 'candidate' })).toMatchObject({
        ok: true, data: { status: 'unverifiable' },
      });
      expect(preview).not.toHaveBeenCalled();
      const unmarked = { ...command, handPoint: { layerId: f.handLayerId, markId: randomUUID() },
        gripStartFrame: 3, releaseFrame: 5, preview: 'candidate' };
      expect(run(unmarked)).toMatchObject({ ok: true, data: { status: 'unverifiable', previewed: true, previewFrame: 3 } });
      expect(run({ ...unmarked, previewFrameOffset: -1 })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(preview).toHaveBeenCalledTimes(1);
      expect(editorProjectStore.getSnapshot()).toBe(before);
      editorProjectStore.editProject(source => ProjectSchema.parse({ ...source, shots: source.shots.map(row => row.id !== f.shotId ? row : {
        ...row, layers: row.layers.map(layer => layer.id === f.bagLayerId ? { ...layer, visible: false } : layer),
      }) }), '隐藏握点');
      const hiddenSnapshot = editorProjectStore.getSnapshot()!;
      expect(run({ ...command, expectedRevision: hiddenSnapshot.revision })).toMatchObject({ ok: true, data: {
        status: 'unverifiable', unverifiableRanges: [{ firstFrame: 0, lastFrame: 9, reason: expect.stringContaining('不可见') }],
      } });
      expect(editorProjectStore.getSnapshot()).toBe(hiddenSnapshot);
    } finally { editorProjectStore.clear(); }
  });

});


it('adapts actual frozen rehearsal lanes to the same native occlusion and grip checks without editing the project', async () => {
  const f = buildHeldBagFixture();
  const bag = f.project.shots[0]!.layers.find(row => row.id === f.bagLayerId)!;
  const rim = { id: randomUUID(), name: '袋口', kind: 'grip' as const, start: { x: -12, y: 6 } };
  bag.contactMarks = [rim];
  if (bag.source.kind !== 'asset') throw new Error('fixture');
  // Source has only the bottom half opaque. Authored layer rectangle alone
  // intersects the eye ROI, while the actual transparent top does not.
  const pixels = new Uint8Array(120 * 120 * 4);
  pixels.fill(255, 120 * 60 * 4);
  const bytes = encodeRgbaPng({ width: 120, height: 120, data: pixels });
  const project = ProjectSchema.parse({ ...f.project, assets: f.project.assets.map(asset =>
    asset.id === (bag.source as { assetId: string }).assetId ? { ...asset, sha256: createHash('sha256').update(bytes).digest('hex') } : asset) });
  const before = JSON.stringify(project);
  const candidate = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== f.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== f.bagLayerId ? layer : { ...layer,
      shotMotion: { tracks: layer.shotMotion!.tracks.map(track => ({ ...track, keys: track.keys.map(key =>
        key.timeMs === frameTimeMs(5, 24) ? { ...key, value: 160 } : key) })) },
    }),
  }) });
  const reference = { id: randomUUID(), version: 1, project, shot: project.shots[0]! };
  const lane = { id: randomUUID(), version: 2, project: candidate, shot: candidate.shots[0]! };
  const media = { getByteLength: async () => bytes.length, read: async () => ({ bytes, mimeType: 'image/png' }) };
  const rules = {
    eyeOcclusion: { occluderLayerId: f.bagLayerId, subjectLayerId: f.handLayerId,
      eyeRegion: { x: 220, y: 252, width: 10, height: 10 }, ignoredFrames: [1] },
    gripSlip: { referenceId: reference.id, handPoint: f.handPoint, propPoint: f.propPoint,
      gripStartFrame: 0, releaseFrame: 10, occludedFrames: [3], intentionalOffsetFrames: [5] },
  };
  const report = await readRehearsalPerformanceReview('', media, rules, lane, 0, 10, reference, 'static');
  expect(RehearsalPerformanceReviewSchema.parse(report)).toEqual(report);
  expect(report.eye).toMatchObject({ status: 'clear', ignoredFrames: [], evidence: 'geometric-suspicion', unverifiedRanges: [] });
  expect(report.grip).toMatchObject({ status: 'slip-detected', referenceVersion: 1, peak: { frame: 5 },
    peakNeighborFrames: [4, 5, 6], slipFrames: [{ frame: 5 }], input: { intentionalOffsetFrames: [5] },
    unverifiableRanges: [{ firstFrame: 3, lastFrame: 3 }],
    verifiableRanges: [{ firstFrame: 0, lastFrame: 2 }, { firstFrame: 4, lastFrame: 9 }] });
  const marked = { gripSlip: { ...rules.gripSlip, propPoint: { layerId: bag.id, markId: rim.id } } };
  const reuse = await readRehearsalPerformanceReview('', media, marked, lane, 0, 10, reference, 'static');
  expect(RehearsalPerformanceReviewSchema.parse(reuse).grip).toMatchObject({
    status: 'slip-detected', peak: { frame: 5, addedSlipPx: 60 }, input: marked.gripSlip,
  });
  const rebound = structuredClone(lane);
  rebound.shot.layers.find(row => row.id === bag.id)!.contactMarks![0]!.start.x += 30;
  const changed = await readRehearsalPerformanceReview('', media, marked, rebound, 0, 10, reference, 'static');
  expect(changed.grip).toMatchObject({ status: 'unverifiable', slipFrames: [], verifiableRanges: [] });
  expect(changed.grip?.unverifiableRanges[0]?.reason).toContain('已变化');
  const corrected = await readRehearsalPerformanceReview('', media, rules,
    { ...lane, project, shot: project.shots[0]!, version: 3 }, 0, 10, reference, 'static');
  expect(corrected.grip?.status).toBe('partial-unverifiable');
  expect(corrected.grip?.checkDigest).not.toBe(report.grip?.checkDigest);
  const missing = await readRehearsalPerformanceReview('', { ...media, read: async () => { throw new Error('missing'); } },
    rules, lane, 0, 10, undefined, 'static');
  expect(missing.eye?.status).toBe('unverified');
  expect(missing.grip).toMatchObject({ status: 'unverifiable', unverifiableRanges: [{ firstFrame: 0, lastFrame: 9 }] });
  // An acTL chunk before IDAT disqualifies the same otherwise valid alpha
  // source. Match the actual bytes' hash to exercise the still-image guard.
  const animated = Buffer.alloc(20); animated.writeUInt32BE(8); animated.write('acTL', 4); animated.writeUInt32BE(2, 8);
  const animatedBytes = Buffer.concat([bytes.subarray(0, 33), animated, bytes.subarray(33)]);
  const moving = ProjectSchema.parse({ ...candidate, assets: candidate.assets.map(asset =>
    asset.id === (bag.source as { assetId: string }).assetId ? { ...asset, sha256: createHash('sha256').update(animatedBytes).digest('hex') } : asset) });
  const animatedReport = await readRehearsalPerformanceReview('', { getByteLength: async () => animatedBytes.length,
    read: async () => ({ bytes: animatedBytes, mimeType: 'image/png' }) }, rules,
    { ...lane, project: moving, shot: moving.shots[0]! }, 0, 10, reference, 'static');
  expect(animatedReport.eye?.status).toBe('unverified');
  expect(JSON.stringify(project)).toBe(before);
});

it('repairs the eight-pixel held-prop peak on only the selected occurrence and refuses stale grip evidence', () => {
  const f = buildHeldBagFixture();
  const fork = editShotTake(f.project, f.shotId, { kind: 'fork', name: '滑开版' });
  const baselineTakeId = listShotTakes(fork, f.shotId)!.find(t => !t.active)!.id;
  const candidateTakeId = listShotTakes(fork, f.shotId)!.find(t => t.active)!.id;
  const slipped = preserveShotTakes(fork, ProjectSchema.parse({ ...fork, shots: fork.shots.map(shot => shot.id !== f.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== f.bagLayerId ? layer : {
      ...layer, shotMotion: { tracks: layer.shotMotion!.tracks.map(track => ({
        ...track, keys: track.keys.map(key => key.timeMs === frameTimeMs(5, 24) ? { ...key, value: 108 } : key),
      })) },
    }),
  }) }));
  const sequenceId = randomUUID(), first = randomUUID(), last = randomUUID();
  const scoped = ProjectSchema.parse({ ...slipped, activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '双出场', occurrences: [
      { id: first, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 1000, takeId: baselineTakeId },
      { id: last, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 1000, takeId: candidateTakeId },
    ],
  }] });
  const grip = { baselineTakeId, candidateTakeId, handPoint: f.handPoint, propPoint: f.propPoint, gripStartFrame: 0, releaseFrame: 10 };
  const report = inspectGripSlip(scoped, { ...grip, shotId: f.shotId });
  expect(report.worstSlipFrame).toMatchObject({ frame: 5, addedSlipPx: 8 });
  const request = { projectId: scoped.id, sequenceId, occurrenceId: last, shotId: f.shotId, layerId: f.bagLayerId,
    property: 'transform.offsetX' as const, keyTimeMs: frameTimeMs(5, 24), startMs: frameTimeMs(4, 24),
    endMs: frameTimeMs(6, 24) + 1, value: 100,
    gripProof: { ...grip, manualVisibleMark: true as const, checkDigest: report.checkDigest } };
  const result = planOccurrenceKeyRework(scoped, scoped, request);
  expect(result.status).toBe('ready');
  if (result.status !== 'ready') throw Error(result.reason);
  const candidate = result.candidateProject;
  expect(candidate.shots).toEqual(scoped.shots);
  expect(candidate.editorialSequences![0]!.occurrences[0]).toEqual(scoped.editorialSequences![0]!.occurrences[0]);
  expect(inspectGripSlip(candidate, { ...grip, shotId: f.shotId, candidateTakeId: result.takeId }).status).toBe('clear');
  const before = editorialClock(editorialView(scoped, sequenceId)).spans[1]!.shot;
  const after = editorialClock(editorialView(candidate, sequenceId)).spans[1]!.shot;
  expect(after.layers.filter(row => row.id !== f.bagLayerId)).toEqual(before.layers.filter(row => row.id !== f.bagLayerId));
  expect(after.layers.find(row => row.id === f.bagLayerId)!.shotMotion!.tracks[0]!.keys.filter(row => row.timeMs >= frameTimeMs(10, 24)))
    .toEqual(before.layers.find(row => row.id === f.bagLayerId)!.shotMotion!.tracks[0]!.keys.filter(row => row.timeMs >= frameTimeMs(10, 24)));
  expect(planOccurrenceKeyRework(scoped, scoped, { ...request, value: 99 }).status).toBe('conflict');
  expect(planOccurrenceKeyRework(scoped, scoped, { ...request, gripProof: { ...request.gripProof, checkDigest: '0'.repeat(64) } }).status).toBe('conflict');
  const replaced = ProjectSchema.parse({ ...scoped, assets: scoped.assets.map(asset => asset.kind === 'image' &&
    asset.usage === 'prop' && asset.name === '麻袋' ? { ...asset, sha256: 'c'.repeat(64) } : asset) });
  expect(inspectGripSlip(replaced, { ...grip, shotId: f.shotId }).checkDigest).not.toBe(report.checkDigest);
  expect(planOccurrenceKeyRework(replaced, replaced, request).status).toBe('conflict');
  const masked = preserveShotTakes(scoped, ProjectSchema.parse({ ...scoped, shots: scoped.shots.map(shot => shot.id !== f.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id === f.handLayerId ? { ...layer, maskTargets: [] } : layer),
  }) }));
  const maskedReport = inspectGripSlip(masked, { ...grip, shotId: f.shotId });
  expect(planOccurrenceKeyRework(masked, masked, { ...request,
    gripProof: { ...request.gripProof, checkDigest: maskedReport.checkDigest } }).status).toBe('conflict');
  expect(planOccurrenceKeyRework(scoped, scoped, { ...request, protectedRanges: [{ startMs: 200, endMs: 210 }] }).status).toBe('conflict');
});

it('uses a synthetic retained visible hand pixel at the eight-pixel slip peak and rejects an unrelated/covered marker', async () => {
  const f = buildHeldBagFixture(), peakMs = frameTimeMs(5, 24);
  const red = [220, 10, 10, 255], blue = [10, 10, 220, 255];
  const handPng = encodeRgbaPng({ width: 100, height: 100, data: Uint8Array.from(Array.from({ length: 10000 }, () => red).flat()) });
  const bagPng = encodeRgbaPng({ width: 120, height: 120, data: Uint8Array.from(Array.from({ length: 14400 }, (_, i) =>
    i === 50 * 120 + 27 ? [0, 0, 0, 0] : blue).flat()) });
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const ordinary = ProjectSchema.parse({ ...f.project,
    assets: f.project.assets.map(asset => asset.name === '手' ? { ...asset, sha256: hash(handPng) } : asset.name === '麻袋'
      ? { ...asset, sha256: hash(bagPng) } : asset),
    shots: f.project.shots.map(shot => shot.id !== f.shotId ? shot : { ...shot, backgroundLayerId: null, timelineEvents: [], dialogues: [], layers:
      shot.layers.filter(row => [f.handLayerId, f.bagLayerId].includes(row.id)).map(row => row.id !== f.handLayerId ? row : { ...row,
        shotMotion: { tracks: row.shotMotion!.tracks.map(track => ({ ...track,
          keys: [track.keys[0]!, { timeMs: peakMs, value: 100, interpolationToNext: 'linear' }, ...track.keys.slice(1)] })) } }) }) });
  const fork = editShotTake(ordinary, f.shotId, { kind: 'fork', name: '滑开版' });
  const baselineTakeId = listShotTakes(fork, f.shotId)!.find(row => !row.active)!.id;
  const candidateTakeId = listShotTakes(fork, f.shotId)!.find(row => row.active)!.id;
  const slipped = preserveShotTakes(fork, ProjectSchema.parse({ ...fork, shots: fork.shots.map(shot => shot.id !== f.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== f.bagLayerId ? layer : { ...layer,
      shotMotion: { tracks: layer.shotMotion!.tracks.map(track => ({ ...track,
        keys: track.keys.map(key => key.timeMs === peakMs ? { ...key, value: 108 } : key) })) } }) }) }));
  const sequenceId = randomUUID(), first = randomUUID(), second = randomUUID();
  const scoped = ProjectSchema.parse({ ...slipped, activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '双出镜', occurrences: [
    { id: first, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 1000, takeId: baselineTakeId },
    { id: second, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 1000, takeId: candidateTakeId },
  ] }] });
  // Exact stage pixel of the authored hand grip: actual PNG exposes red hand
  // through the bag's one-pixel transparent notch.
  const pixels = new Uint8Array(scoped.width * scoped.height * 4);
  for (let y = 250; y < 350; y++) for (let x = 250; x < 350; x++) pixels.set(red, (y * scoped.width + x) * 4);
  for (let y = 250; y < 370; y++) for (let x = 273; x < 393; x++) {
    if (x !== 300 || y !== 300) pixels.set(blue, (y * scoped.width + x) * 4);
  }
  const png = encodeRgbaPng({ width: scoped.width, height: scoped.height, data: pixels });
  const media = { getByteLength: async (_root: string, asset: Project['assets'][number]) => asset.name === '手' ? handPng.length : bagPng.length,
    read: async (_root: string, _project: Project, asset: Project['assets'][number]) => ({ bytes: asset.name === '手' ? handPng : bagPng, mimeType: 'image/png' }) };
  const rule = { subjectLayerId: f.handLayerId, occluderLayerId: f.bagLayerId, regionKind: 'hand' as const, eyeRegion: { x: 300, y: 300, width: 1, height: 1 } };
  const source = scoped.shots.find(row => row.id === f.shotId)!;
  const contour = await readRigidOcclusionContour('fixture', media, scoped, source, peakMs, 29, rule, png, 'static');
  expect(contour).toMatchObject({ coveredPixels: 0, exposedPixels: 1, unknownPixels: 0 });
  const picture = { ...contour!, timeMs: 1208, sourceTimeMs: peakMs, jobId: randomUUID(), projectId: scoped.id, shotId: f.shotId, sequenceId,
    occurrenceId: second, takeId: candidateTakeId, candidateId: randomUUID(), candidateVersion: 1, revision: 1,
    subjectLayerId: f.handLayerId, occluderLayerId: f.bagLayerId, regionKind: 'hand' as const };
  const marked = recordRetainedOcclusionPicture(scoped, picture, 'visible-hand');
  const mark = marked.shots[0]!.reviewMarks!.at(-1)!;
  expect(mark.intentionalOcclusion).toBeUndefined();
  expect(mark.visibleHand?.retainedPicture.pngSha256).toBe(hash(png));
  const grip = { baselineTakeId, candidateTakeId, handPoint: f.handPoint, propPoint: f.propPoint, gripStartFrame: 0, releaseFrame: 10 };
  const report = inspectGripSlip(marked, { ...grip, shotId: f.shotId });
  expect(report.worstSlipFrame).toMatchObject({ frame: 5, addedSlipPx: 8 });
  const request = { projectId: marked.id, sequenceId, occurrenceId: second, shotId: f.shotId, layerId: f.bagLayerId,
    property: 'transform.offsetX' as const, keyTimeMs: peakMs, startMs: frameTimeMs(4, 24), endMs: frameTimeMs(6, 24) + 1, value: 100,
    gripProof: { ...grip, manualVisibleMark: true as const, visibleHandMarkId: mark.id, checkDigest: report.checkDigest } };
  const corrected = planOccurrenceKeyRework(marked, marked, request);
  expect(corrected.status).toBe('ready');
  if (corrected.status !== 'ready') throw Error(corrected.reason);
  expect(inspectGripSlip(corrected.candidateProject, { ...grip, shotId: f.shotId, candidateTakeId: corrected.takeId }).status).toBe('clear');
  expect(corrected.candidateProject.shots).toEqual(marked.shots);
  expect(corrected.candidateProject.editorialSequences![0]!.occurrences[0]).toEqual(marked.editorialSequences![0]!.occurrences[0]);
  expect(planOccurrenceKeyRework(marked, marked, { ...request, gripProof: { ...request.gripProof, visibleHandMarkId: randomUUID() } }).status).toBe('conflict');
  expect(() => recordRetainedOcclusionPicture(scoped, { ...picture, exposedPixels: 0, coveredPixels: 1 }, 'visible-hand')).toThrow();
  const shiftedGrip = { ...grip, handPoint: { ...grip.handPoint, x: 0.6 } };
  expect(planOccurrenceKeyRework(marked, marked, { ...request, gripProof: { ...request.gripProof, ...shiftedGrip,
    checkDigest: inspectGripSlip(marked, { ...shiftedGrip, shotId: f.shotId }).checkDigest } }).status).toBe('conflict');
});

it('compares real grip samples by explicitly aligned phase rather than charging the old released frame to a shifted hold', () => {
  const f = buildHeldBagFixture(), before = f.project.shots.find(shot => shot.id === f.shotId)!;
  const shifted = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => shot.id !== f.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => ![f.handLayerId, f.bagLayerId].includes(layer.id) ? layer : {
      ...layer, shotMotion: { ...layer.shotMotion!, tracks: layer.shotMotion!.tracks.map(track => ({ ...track,
        keys: [track.keys[0]!, ...track.keys.map(key => ({ ...key, timeMs: frameTimeMs(Math.round(key.timeMs * 24 / 1000) + 2, 24) }))] })) },
    }),
  }) });
  const after = shifted.shots.find(shot => shot.id === f.shotId)!;
  const report = inspectGripSlipVersions({ id: 'before', project: f.project, shot: before },
    { id: 'shifted', project: shifted, shot: after }, { shotId: f.shotId, handPoint: f.handPoint, propPoint: f.propPoint,
      gripStartFrame: 2, releaseFrame: 12 }, { baselineFrameOffset: -2 });
  expect(report.status).toBe('clear');
  expect(report.baselineFrameOffset).toBe(-2);
  expect(report.samples.map(row => row.baselineTimeMs)).toEqual(Array.from({ length: 10 }, (_, frame) => frameTimeMs(frame, 24)));
  expect(report.samples.every(row => row.frame < 12)).toBe(true);
});
