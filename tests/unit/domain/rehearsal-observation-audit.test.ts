import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { CharacterBoneService, CharacterEndEffectorLockService, evaluatedLayerWorldMatrix } from '../../../src/domain';
import { evaluateExportShotAtTime } from '../../../src/export-renderer/evaluateExportShotAtTime';
import { multiplyAffineMatrices } from '../../../src/shared/affine-matrix';
import { adaptiveCharacterOf, buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../../helpers/boneTreeFixtures';
import { auditBoneLocation, groupRehearsalAuditSources, readAuditAudioClock, readAuditSupportPoint, rehearsalAuditReport, type AuditSample } from '../../../src/domain/services/rehearsalObservationAudit';
import { RehearsalAuditReportSchema } from '../../../src/shared/rehearsal-observation-audit';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { buildProject, IDS } from './testProject';

it('reports the first exact retained hint across chunks without converting camera motion or intentional slides to support drift', () => {
  const frames = Array.from({ length: 19 }, (_, i) => 20 + i);
  const layerId = IDS.layerChar, boneId = randomUUID();
  const sample = (frame: number): AuditSample => ({
    frameIndex: frame, shotTimeMs: frameTimeMs(frame),
    anomalies: frame === 32 ? [{ code: 'off-canvas', severity: 'info', message: 'Camera anchor projects out of the frame.', layerIds: [layerId] }] : [],
    layerIds: [layerId], truncated: false,
    // Camera projection can change while this point stays fixed in stage world.
    support: { x: frame >= 32 ? 350 : 100, y: 900 },
  });
  const samples = frames.map(sample);
  const audit = (input = samples, ignored = false) => RehearsalAuditReportSchema.parse(rehearsalAuditReport({
    shotId: IDS.shot, requestedFrames: frames, finalShotFrame: 99, samples: input,
    rules: { fixedSupport: { layerId, boneId, startFrame: 20, endFrame: 38 },
      ...(ignored && { intentionalSlide: { layerId, boneId, startFrame: 32, endFrame: 33 } }) }, soundtrack: false,
  }));
  // Chunk arrival / frame reuse isn't necessarily in presentation order.
  expect(audit([...samples].reverse())).toMatchObject({
    pictureReview: 'not-inspected', soundReview: 'not-captured', geometryIncomplete: false,
    outsideSelection: [{ startFrame: 0, endFrame: 19 }, { startFrame: 39, endFrame: 99 }],
    findings: [
      { code: 'off-canvas', frame: 32, evidence: 'geometry', firstCertainInRange: true },
      { code: 'support-drift', frame: 32, evidence: 'world-support', boneId, distance: 250, firstCertainInRange: true },
    ],
  });
  expect(audit(samples.map(row => ({ ...row, support: { x: 100, y: 900 } })))).toMatchObject({
    findings: [{ code: 'off-canvas', frame: 32 }],
  });
  expect(audit(samples, true)).toMatchObject({ findings: [{ code: 'off-canvas', frame: 32 }],
    intentionalSlide: { layerId, boneId, startFrame: 32, endFrame: 33 },
    supportEvidence: { layerId, boneId, basis: 'stage-world-bone-origin', samples: expect.arrayContaining([
      { frame: 32, timeMs: frameTimeMs(32), status: 'intentional', x: 350, y: 900 },
      { frame: 34, timeMs: frameTimeMs(34), status: 'checked', distance: 0, x: 350, y: 900 },
    ]), peakChecked: { frame: 20, distance: 0 } } });
  expect(audit(samples.filter(row => row.frameIndex !== 32), true)).toMatchObject({
    supportUnchecked: [{ startFrame: 32, endFrame: 32 }],
    supportEvidence: { samples: expect.arrayContaining([{ frame: 32, status: 'missing', intentional: true, reason: 'frame-missing' }]) },
  });
  expect(audit(samples.filter(row => row.frameIndex !== 31))).toMatchObject({
    missingFrames: [{ startFrame: 31, endFrame: 31 }], supportUnchecked: [{ startFrame: 31, endFrame: 31 }],
    findings: [{ frame: 32, firstCertainInRange: false }, { frame: 32, firstCertainInRange: false }],
  });
});

it('judges the marked contact inside trimmed audio, preserving the clip start as separate evidence', () => {
  const cueId = randomUUID(), markerId = randomUUID(), clipId = randomUUID();
  const contactSound = { cueId, clipId, expectedOffsetMs: 0, toleranceMs: 12 };
  const check = (startMs: number, syncPointSourceMs: number, trim = 0) => {
    const shot = { ...buildProject().shots[0]!,
      timelineMarkers: [{ id: markerId, name: '落点', timeMs: 958 }],
      audioClips: [{ id: clipId, assetId: IDS.assetBg, name: '落地', role: 'sfx' as const,
        startMs, endMs: startMs + 420, offsetMs: trim, syncPointSourceMs, volume: 1 }],
      effectCues: [{ id: cueId, name: '接触', driver: { kind: 'marker' as const, id: markerId },
        lastDriverMs: 958, layerIds: [], eventIds: [], audioClipIds: [clipId] }],
    };
    return RehearsalAuditReportSchema.parse(rehearsalAuditReport({
      shotId: shot.id, requestedFrames: [22, 23, 24], finalShotFrame: 76, samples: [], rules: { contactSound },
      audioClock: readAuditAudioClock(shot, 24, contactSound), soundtrack: false,
    }));
  };
  expect(check(838, 120)).toMatchObject({ soundClock: 'checked', findings: [],
    contactClockEvidence: { driverTimeMs: 958, clipStartMs: 838, syncPointMs: 958, actualOffsetMs: 0 } });
  expect(check(838, 220, 100)).toMatchObject({ findings: [], contactClockEvidence: { syncPointMs: 958 } });
  expect(check(958, 120)).toMatchObject({ contactClockEvidence: { syncPointMs: 1078 },
    findings: [{ code: 'contact-sound-clock', frame: 23, timeMs: 958, actualOffsetMs: 120, clipId }] });
  for (const point of [99, 520]) {
    expect(check(838, point, 100)).toMatchObject({ soundClock: 'unavailable', findings: [] });
  }
});

it('checks a selected clip’s real authored offset without treating it as heard audio', () => {
  const cueId = randomUUID(), markerId = randomUUID(), clipId = randomUUID();
  const base = buildProject().shots[0]!;
  const shot = { ...base, timelineMarkers: [{ id: markerId, name: '落脚', timeMs: 500 }],
    audioClips: [{ id: clipId, assetId: IDS.assetBg, name: '落脚声', role: 'sfx' as const, startMs: 750, endMs: 900, offsetMs: 0, volume: 1 }],
    effectCues: [{ id: cueId, name: '脚步', driver: { kind: 'marker' as const, id: markerId }, lastDriverMs: 500,
      layerIds: [], eventIds: [], audioClipIds: [clipId] }],
  };
  const contactSound = { cueId, clipId, expectedOffsetMs: 40, toleranceMs: 20 };
  const clock = readAuditAudioClock(shot, 24, contactSound);
  expect(clock).toMatchObject({ kind: 'checked', actualOffsetMs: 250, frame: 12 });
  expect(rehearsalAuditReport({ shotId: shot.id, requestedFrames: [11, 12, 13], finalShotFrame: 100, samples: [],
    rules: { contactSound }, audioClock: clock, soundtrack: false })).toMatchObject({
    missingFrames: [{ startFrame: 11, endFrame: 13 }], soundReview: 'not-captured', soundClock: 'checked',
    contactClockEvidence: { cueId, clipId, driver: { kind: 'marker', id: markerId }, driverTimeMs: 500, clipStartMs: 750,
      actualOffsetMs: 250, expectedOffsetMs: 40, lanePcm: 'unavailable', evidence: 'authored-clock-not-clip-audibility' },
    findings: [{ code: 'contact-sound-clock', frame: 12, timeMs: 500, clipId, evidence: 'authored-clock',
      actualOffsetMs: 250, expectedOffsetMs: 40 }],
  });
  expect(readAuditAudioClock({ ...shot, audioClips: [] }, 24, contactSound)).toEqual({ kind: 'unavailable' });
});

it('does not report a genuinely planted adaptive foot as drifting when the actor rotates and scales', () => {
  const rig = buildLegPairFixture();
  expect(Math.hypot(rig.clipCenter.x, rig.clipCenter.y)).toBeGreaterThan(1);
  const { leftFoot, leftThigh, leftShin } = LEG_PAIR_BONE_IDS;
  const address = { shotId: rig.shotId, layerId: rig.layerId, timeMs: 0 };
  const shot = rig.project.shots.find(row => row.id === rig.shotId)!;
  const locator = { timeMs: 0, layerIds: [rig.layerId], boneId: leftFoot };
  expect(auditBoneLocation(rig.project, shot, locator)).toBe('native');
  expect(auditBoneLocation(rig.project, shot, { ...locator, boneId: randomUUID() })).toBe('unavailable');
  expect(auditBoneLocation(rig.project, shot, { ...locator, clipId: randomUUID() })).toBe('unavailable');
  const character = adaptiveCharacterOf(rig.project, rig.characterId);
  const donorId = randomUUID();
  const borrowed = { ...shot, layers: shot.layers.map(layer => layer.id === rig.layerId ? {
    ...layer, characterAppearance: { rig: { parts: character.parts, sourceRootTransform: character.sourceRootTransform,
      bones: character.bones!.map(bone => bone.id === leftFoot ? { ...bone, id: donorId } : bone) } },
  } : layer) };
  expect(auditBoneLocation(rig.project, borrowed, { ...locator, boneId: donorId })).toBe('borrowed');
  expect(auditBoneLocation(rig.project, borrowed, locator)).toBe('unavailable');
  const bones = new CharacterBoneService();
  const bent = bones.applyBonePose(
    bones.applyBonePose(rig.project, { ...address, boneId: leftThigh, autoKey: false }, { 'transform.rotationDeg': 25 }),
    { ...address, boneId: leftShin, autoKey: false }, { 'transform.rotationDeg': -50 },
  );
  const pinned = new CharacterEndEffectorLockService().pinFromCurrentPose(bent, address, { boneId: leftFoot, space: 'stage' });
  const moved = structuredClone(pinned.project);
  const actor = moved.shots.find(shot => shot.id === rig.shotId)!.layers.find(layer => layer.id === rig.layerId)!;
  Object.assign(actor, { rotationDeg: 2, scaleX: 1.025, scaleY: 1.06 });
  const input = { layerId: rig.layerId, boneId: leftFoot, startFrame: 0, endFrame: 1 };
  const rawPoints = [pinned.project, moved].map((project, frame) => {
    const shot = project.shots.find(row => row.id === rig.shotId)!;
    const { layers } = evaluateExportShotAtTime(project, shot, frameTimeMs(frame, project.fps));
    const measured = readAuditSupportPoint(project, shot, layers, input);
    expect(measured).toBeDefined();
    expect(Math.hypot(measured!.x - pinned.lock.target.x, measured!.y - pinned.lock.target.y)).toBeLessThan(0.75);
    const evaluated = layers.find(row => row.id === actor.id)!;
    expect(readAuditSupportPoint(project, shot, [{ ...evaluated, parentSpaceUnavailable: true }], input)).toBeUndefined();
    const pose = evaluated.characterBonePose!.find(row => row.boneId === leftFoot)!;
    return multiplyAffineMatrices(evaluatedLayerWorldMatrix(evaluated), pose.world);
  });
  expect(Math.hypot(rawPoints[0]!.tx - rawPoints[1]!.tx, rawPoints[0]!.ty - rawPoints[1]!.ty)).toBeGreaterThan(2);
});

it('groups actual support sources across captured candidates without turning unobserved tails into coverage', () => {
  const boneId = randomUUID(), layerId = IDS.layerChar;
  const variant = (id: string, label: string, firstDrift: number) => ({
    id, label, audit: rehearsalAuditReport({
      shotId: IDS.shot, requestedFrames: [5, 6, 7], finalShotFrame: 20,
      samples: [5, 6].map(frame => ({ frameIndex: frame, shotTimeMs: frameTimeMs(frame), anomalies: [],
        layerIds: [layerId], truncated: false, support: { x: frame === firstDrift ? 120 : 100, y: 100 } })),
      rules: { fixedSupport: { layerId, boneId, startFrame: 5, endFrame: 7 },
        notes: [{ candidateId: id, layerId, category: 'seam', frame: label === '校地面' ? 5 : 7, text: '相同图层不是同一个疑点' }] },
      soundtrack: false,
    }),
  });
  const first = variant(randomUUID(), '校地面', 6), second = variant(randomUUID(), '换支点', 6);
  const groups = groupRehearsalAuditSources([first, second], { fixedSupport: { layerId, boneId, startFrame: 5, endFrame: 7 } });
  expect(groups).toHaveLength(3);
  expect(groups[0]).toMatchObject({ kind: 'support', boneId, entries: [
    { label: '校地面', frame: 6, missingFrames: [{ startFrame: 7, endFrame: 7 }], outsideSelection: [{ startFrame: 0, endFrame: 4 }, { startFrame: 8, endFrame: 20 }] },
    { label: '换支点', frame: 6 },
  ] });
  expect(groups.slice(1).every(group => group.entries.length === 1 && group.kind === 'note')).toBe(true);
  expect(groups.slice(1).map(group => ({ frame: group.entries[0]!.frame, retained: group.entries[0]!.retained })))
    .toEqual([{ frame: 5, retained: true }, { frame: 7, retained: false }]);
});

it('exempts only the chosen pair and authored overlap frames without hiding unrelated or missing evidence', () => {
  const pair = [IDS.layerChar, IDS.layerAsset] as [string, string];
  const third = randomUUID();
  const overlap = (layerIds: string[]) => ({ code: 'layer-overlap' as const, severity: 'info' as const, layerIds, message: '锚点接近' });
  const samples: AuditSample[] = [
    { frameIndex: 20, shotTimeMs: frameTimeMs(20), layerIds: [...pair, third], truncated: false,
      anomalies: [overlap([...pair].reverse()), overlap([pair[0], third]),
        { code: 'off-canvas', severity: 'info', layerIds: [pair[1]], message: '出画' }] },
    { frameIndex: 22, shotTimeMs: frameTimeMs(22), layerIds: pair, truncated: false, anomalies: [overlap(pair)] },
    { frameIndex: 23, shotTimeMs: frameTimeMs(23), layerIds: pair, truncated: false, anomalies: [overlap(pair)] },
  ];
  const rules = { stagedOverlap: { layerIds: pair, startFrame: 20, endFrame: 22, reason: '刻意把道具举到脸前' } };
  expect(RehearsalAuditReportSchema.parse(rehearsalAuditReport({ shotId: IDS.shot, requestedFrames: [20, 21, 22, 23],
    finalShotFrame: 23, samples, rules, soundtrack: false }))).toMatchObject({
    stagedOverlap: { ...rules.stagedOverlap, excluded: [{ startFrame: 20, endFrame: 20 }, { startFrame: 22, endFrame: 22 }] },
    missingFrames: [{ startFrame: 21, endFrame: 21 }],
    findings: [{ code: 'layer-overlap', frame: 20, layerIds: [pair[0], third] },
      { code: 'off-canvas', frame: 20 }, { code: 'layer-overlap', frame: 23, layerIds: pair, firstCertainInRange: false }],
    pictureReview: 'not-inspected',
  });
});


it('retains real adaptive rear-foot geometry through drift, an intentional slide and missing point, without conflating sound clock', () => {
  const rig = buildLegPairFixture(), boneId = LEG_PAIR_BONE_IDS.rightFoot;
  const frames = [0, 1, 2, 3, 4, 5];
  const rule = { layerId: rig.layerId, boneId, startFrame: 0, endFrame: 5 };
  const shifts = [0, 12, 0, 30, 30, 30];
  const samples = frames.filter(frame => frame !== 4).map(frame => {
    const project = structuredClone(rig.project);
    const shot = project.shots.find(row => row.id === rig.shotId)!;
    const layer = shot.layers.find(row => row.id === rig.layerId)!;
    layer.x += shifts[frame]!;
    const shotTimeMs = frameTimeMs(frame, project.fps);
    const { layers } = evaluateExportShotAtTime(project, shot, shotTimeMs);
    const support = readAuditSupportPoint(project, shot, layers, rule);
    expect(support).toBeDefined();
    return { frameIndex: frame, shotTimeMs, layerIds: [layer.id], anomalies: [], truncated: false, support };
  });
  const clipId = randomUUID();
  const report = RehearsalAuditReportSchema.parse(rehearsalAuditReport({ shotId: rig.shotId,
    requestedFrames: frames, finalShotFrame: 5, samples,
    rules: { fixedSupport: rule, intentionalSlide: { layerId: rig.layerId, boneId, startFrame: 3, endFrame: 4 },
      contactSound: { cueId: randomUUID(), clipId, expectedOffsetMs: 0 } },
    soundtrack: false, audioClock: { kind: 'checked', frame: 3, timeMs: frameTimeMs(3), clipId,
      layerIds: [rig.layerId], actualOffsetMs: -100, expectedOffsetMs: 0, toleranceMs: 20 },
  }));
  expect(report.supportEvidence?.samples[1]).toMatchObject({ frame: 1, status: 'checked', distance: expect.closeTo(12, 5) });
  expect(report.supportEvidence?.peakChecked).toMatchObject({ frame: 1, distance: expect.closeTo(12, 5) });
  expect(report.supportEvidence?.samples[3]).toMatchObject({ status: 'intentional', x: expect.closeTo(samples[0]!.support!.x + 30, 5) });
  expect(report.supportEvidence?.samples[4]).toMatchObject({ status: 'missing', intentional: true, reason: 'frame-missing' });
  expect(report.supportEvidence?.samples[5]).toMatchObject({ status: 'checked', distance: 0 });
  expect(report.findings).toMatchObject([{ code: 'support-drift', frame: 1, boneId },
    { code: 'contact-sound-clock', frame: 3, actualOffsetMs: -100 }]);
  expect(report.pictureReview).toBe('not-inspected');
  expect(report.soundReview).toBe('not-captured');
});

it('does not use a left-foot intentional slide to reset the measured right-foot support or suppress its sound clock', () => {
  const rig = buildLegPairFixture(), { leftFoot, rightFoot } = LEG_PAIR_BONE_IDS;
  const frames = [0, 1, 2, 3, 4, 5, 6];
  const shifts = [0, 0, 0, 30, 30, 30, 35];
  const cueId = randomUUID(), markerId = randomUUID(), clipId = randomUUID();
  const contactSound = { cueId, clipId, expectedOffsetMs: 0, toleranceMs: 20 };
  const source = rig.project.shots.find(row => row.id === rig.shotId)!;
  const clock = readAuditAudioClock({ ...source, timelineMarkers: [{ id: markerId, name: '落脚', timeMs: frameTimeMs(3) }],
    audioClips: [{ id: clipId, assetId: IDS.assetBg, name: '脚步声', role: 'sfx', startMs: 25, endMs: 200, offsetMs: 0, volume: 1 }],
    effectCues: [{ id: cueId, name: '脚步', driver: { kind: 'marker', id: markerId }, lastDriverMs: frameTimeMs(3),
      layerIds: [], eventIds: [], audioClipIds: [clipId] }] }, rig.project.fps, contactSound);
  expect(clock).toMatchObject({ kind: 'checked', frame: 3, actualOffsetMs: -100 });
  const exactLeft = { layerId: rig.layerId, boneId: leftFoot, startFrame: 3, endFrame: 4 };
  const inspect = (boneId: string, declaration: { layerId: string; boneId?: string; startFrame: number; endFrame: number }) => {
    const rule = { layerId: rig.layerId, boneId, startFrame: 0, endFrame: 6 };
    const samples = frames.map(frame => {
      const project = structuredClone(rig.project);
      const shot = project.shots.find(row => row.id === rig.shotId)!;
      shot.layers.find(layer => layer.id === rig.layerId)!.x += shifts[frame]!;
      const shotTimeMs = frameTimeMs(frame, project.fps);
      const support = readAuditSupportPoint(project, shot, evaluateExportShotAtTime(project, shot, shotTimeMs).layers, rule);
      expect(support).toBeDefined();
      return { frameIndex: frame, shotTimeMs, layerIds: [rig.layerId], anomalies: [], truncated: false, support };
    });
    return RehearsalAuditReportSchema.parse(rehearsalAuditReport({ shotId: rig.shotId, requestedFrames: frames, finalShotFrame: 6, samples,
      rules: { fixedSupport: rule, intentionalSlide: declaration, contactSound }, audioClock: clock, soundtrack: false }));
  };
  const right = inspect(rightFoot, exactLeft);
  expect(right.intentionalSlideStatus).toBe('not-applied');
  expect(right.findings).toMatchObject([
    { code: 'support-drift', frame: 3, boneId: rightFoot, distance: expect.closeTo(30, 5) },
    { code: 'contact-sound-clock', frame: 3, actualOffsetMs: -100 },
  ]);
  expect(right.supportEvidence?.samples[3]).toMatchObject({ status: 'checked', distance: expect.closeTo(30, 5) });
  expect(right.supportEvidence?.peakChecked).toMatchObject({ frame: 6, distance: expect.closeTo(35, 5) });
  const left = inspect(leftFoot, exactLeft);
  expect(left.intentionalSlideStatus).toBe('applied');
  expect(left.supportEvidence?.samples.map(row => row.status)).toEqual(['checked', 'checked', 'checked', 'intentional', 'intentional', 'checked', 'checked']);
  expect(left.supportEvidence?.samples[5]).toMatchObject({ status: 'checked', distance: 0 });
  expect(left.findings).toMatchObject([
    { code: 'contact-sound-clock', frame: 3, actualOffsetMs: -100 },
    { code: 'support-drift', frame: 6, boneId: leftFoot, distance: expect.closeTo(5, 5) },
  ]);
  // Historical layer-only declarations are readable but cannot authorize either foot.
  const { boneId: _legacyBone, ...legacy } = exactLeft;
  void _legacyBone;
  const old = inspect(leftFoot, legacy);
  expect(old.intentionalSlideStatus).toBe('not-applied');
  expect(old.supportEvidence?.samples[3]).toMatchObject({ status: 'checked', distance: expect.closeTo(30, 5) });
  expect(old.findings).toMatchObject([{ code: 'support-drift', frame: 3, boneId: leftFoot },
    { code: 'contact-sound-clock', frame: 3, actualOffsetMs: -100 }]);
});

it('preserves every separated anomaly run and its measured support peak without connecting missing frames', () => {
  const layerId = IDS.layerChar, boneId = randomUUID(), frames = [0, 1, 2, 3, 4, 5, 6, 7];
  const samples: AuditSample[] = [0, 1, 2, 4, 5, 6, 7].map(frame => ({
    frameIndex: frame, shotTimeMs: frameTimeMs(frame), layerIds: [layerId], truncated: frame === 5,
    support: { x: [0, 4, 7, 0, 15, 0, 0, 5][frame]!, y: 0 },
    anomalies: [1, 2, 4, 5, 7].includes(frame) ? [{
      code: 'off-canvas', severity: 'info', layerIds: [layerId], message: 'out of frame at x=' + frame,
    }] : [],
  }));
  const rules = { fixedSupport: { layerId, boneId, startFrame: 0, endFrame: 7 } };
  const report = RehearsalAuditReportSchema.parse(rehearsalAuditReport({ shotId: IDS.shot, requestedFrames: frames,
    finalShotFrame: 7, samples: [...samples].reverse(), rules, soundtrack: false }));
  expect(report.geometryUnchecked).toEqual([{ startFrame: 3, endFrame: 3 }, { startFrame: 5, endFrame: 5 }]);
  expect(report.findings[0]?.observedRuns).toMatchObject([
    { startFrame: 1, endFrame: 2, timeMs: frameTimeMs(1) },
    { startFrame: 4, endFrame: 4, timeMs: frameTimeMs(4) },
    { startFrame: 5, endFrame: 5, timeMs: frameTimeMs(5) },
    { startFrame: 7, endFrame: 7, timeMs: frameTimeMs(7) },
  ]);
  const support = report.findings.find(row => row.code === 'support-drift')!;
  expect(support.observedRuns).toMatchObject([
    { startFrame: 1, endFrame: 2, timeMs: frameTimeMs(1), peak: { frame: 2, timeMs: frameTimeMs(2), distance: 7 } },
    { startFrame: 4, endFrame: 4, timeMs: frameTimeMs(4), peak: { frame: 4, timeMs: frameTimeMs(4), distance: 15 } },
    { startFrame: 7, endFrame: 7, timeMs: frameTimeMs(7), peak: { frame: 7, timeMs: frameTimeMs(7), distance: 5 } },
  ]);
  const groups = groupRehearsalAuditSources([{ id: randomUUID(), label: 'A', audit: report }], rules);
  expect(groups.find(group => group.kind === 'support')?.entries.map(row => row.frame)).toEqual([2, 4, 7]);
  expect(groups.find(group => group.kind === 'layer')?.entries.map(row => [row.frame, row.message])).toEqual(
    [1, 4, 5, 7].map(frame => [frame, 'out of frame at x=' + frame]));
  expect(support.observedRuns?.[0]?.peak?.message).toBe(support.message);
});

it('compares only exact declared loop endpoints through native bone evaluation, retaining missing endpoints and locator identity', () => {
  const rig = buildLegPairFixture(), boneId = LEG_PAIR_BONE_IDS.rightFoot;
  const frames = [0, 1, 2];
  const loopSeam = { layerId: rig.layerId, boneId, startFrame: 0, endFrame: 2 };
  const inspect = (endShift: number, hideEnd = false) => {
    const samples = frames.map(frame => {
      const project = structuredClone(rig.project);
      const shot = project.shots.find(row => row.id === rig.shotId)!;
      shot.layers.find(layer => layer.id === rig.layerId)!.x += [0, 50, endShift][frame]!;
      const shotTimeMs = frameTimeMs(frame, project.fps);
      const loopPoint = frame === 2 && hideEnd ? undefined :
        readAuditSupportPoint(project, shot, evaluateExportShotAtTime(project, shot, shotTimeMs).layers, loopSeam);
      return { frameIndex: frame, shotTimeMs, layerIds: [rig.layerId], anomalies: [], truncated: false, loopPoint };
    });
    return RehearsalAuditReportSchema.parse(rehearsalAuditReport({ shotId: rig.shotId, requestedFrames: frames,
      finalShotFrame: 2, samples, rules: { loopSeam }, soundtrack: false }));
  };
  const matched = inspect(0);
  expect(matched.loopSeamEvidence?.result).toMatchObject({ status: 'checked', distance: 0 });
  expect(matched.findings).toEqual([]);
  const failed = inspect(12);
  expect(failed.loopSeamEvidence?.result).toMatchObject({ status: 'checked', start: { frame: 0 },
    end: { frame: 2 }, distance: expect.closeTo(12, 5) });
  expect(failed.findings).toMatchObject([{ code: 'loop-seam', frame: 2, boneId, layerIds: [rig.layerId] }]);
  const groups = groupRehearsalAuditSources([{ id: randomUUID(), label: 'candidate', audit: failed }], { loopSeam });
  expect(groups).toMatchObject([{ kind: 'loop', boneId, entries: [{ frame: 2, layerIds: [rig.layerId], retained: true }] }]);
  expect(failed.pictureReview).toBe('not-inspected');
  const unknown = inspect(12, true);
  expect(unknown.loopSeamEvidence?.result).toEqual({ status: 'unavailable', missingFrames: [2] });
  expect(unknown.findings).toEqual([]);
});

it('checks separate exact adjacent bone pairs, retains the true peak, and never bridges missing frames', () => {
  const rig = buildLegPairFixture(), { leftFoot, rightFoot } = LEG_PAIR_BONE_IDS;
  const frames = [0, 1, 2, 3, 4, 5, 6];
  const rules = [leftFoot, rightFoot].map(boneId => ({
    layerId: rig.layerId, boneId, startFrame: 0, endFrame: 6, maxStepPx: 8,
  }));
  const samples = frames.filter(frame => frame !== 3).map(frame => {
    const project = structuredClone(rig.project);
    const shot = project.shots.find(row => row.id === rig.shotId)!;
    shot.layers.find(layer => layer.id === rig.layerId)!.x += [0, 10, 30, 100, 100, 100, 112][frame]!;
    const shotTimeMs = frameTimeMs(frame, project.fps);
    const evaluated = evaluateExportShotAtTime(project, shot, shotTimeMs);
    const jointPoints = Object.fromEntries(rules.map(rule => {
      const point = readAuditSupportPoint(project, shot, evaluated.layers, rule);
      expect(point).toBeDefined();
      return [rule.layerId + ':' + rule.boneId, point];
    }));
    return { frameIndex: frame, shotTimeMs, layerIds: [rig.layerId], anomalies: [], truncated: false, jointPoints };
  });
  const report = RehearsalAuditReportSchema.parse(rehearsalAuditReport({
    shotId: rig.shotId, requestedFrames: frames, finalShotFrame: 6, samples, rules: { jointContinuity: rules }, soundtrack: false,
  }));
  expect(report.findings).toHaveLength(2);
  for (const [index, boneId] of [leftFoot, rightFoot].entries()) {
    expect(report.findings[index]).toMatchObject({
      code: 'joint-step', evidence: 'world-joint-step', boneId, frame: 1,
      observedRuns: [{ startFrame: 1, endFrame: 2, peak: { frame: 2, distance: expect.closeTo(20, 5) } },
        { startFrame: 6, endFrame: 6, peak: { frame: 6, distance: expect.closeTo(12, 5) } }],
    });
    expect(report.jointContinuityEvidence?.[index]).toMatchObject({
      boneId, unchecked: [{ startFrame: 3, endFrame: 4 }],
      peak: { before: { frame: 1, timeMs: frameTimeMs(1, rig.project.fps) },
        after: { frame: 2, timeMs: frameTimeMs(2, rig.project.fps) }, distance: expect.closeTo(20, 5) },
    });
  }
  const groups = groupRehearsalAuditSources([{ id: randomUUID(), label: 'candidate', audit: report }], { jointContinuity: rules });
  expect(groups).toHaveLength(2);
  expect(groups.map(row => row.boneId)).toEqual([leftFoot, rightFoot]);
  expect(report.pictureReview).toBe('not-inspected');
});
