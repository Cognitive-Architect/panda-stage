import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../../src/domain';
import { CameraBorrowSourceSchema } from '../../../src/domain/models/cameraBorrow';
import { cameraBorrowCatalog, cameraBorrowReference, planCameraBorrow } from '../../../src/domain/services/CameraBorrowService';
import { editShotTake } from '../../../src/domain/services/ShotTakeService';
import { editorialClock, editorialView } from '../../../src/domain/selectors/editorialClock';
import { evaluateManualCamera, prepareShotCamera, setShotCameraKey } from '../../../src/domain/shot-camera';
import { frameIndexForTimeMs, frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { cameraBorrowFixture } from '../../helpers/cameraBorrowFixture';
import { IDS } from './testProject';

it('reads source framing and two hard cuts from a saved native order; reanchors only an editable target camera take across different lengths and aspect', async () => {
  const { old, target, source, match } = cameraBorrowFixture();
  const original = structuredClone(old), targetBefore = structuredClone(target);
  const savedOld = await saveAndReopenProject(old);
  expect(cameraBorrowCatalog(savedOld).sequences.find(row => row.sequenceId === source.sequenceId)?.entries).toHaveLength(3);
  const reference = cameraBorrowReference(savedOld, source);
  expect(reference).toMatchObject({ provenance: { kind: 'saved-camera', projectId: savedOld.id },
    anchorMs: 1500, cuts: [1000, 2200], labels: ['旧 · 建立', '旧 · 脚步', '旧 · 反应'] });
  const plan = planCameraBorrow(target, reference, match);
  if (plan.status !== 'planned') throw new Error(plan.reason);
  expect(plan.targetCuts).toEqual([frameTimeMs(26), frameTimeMs(55)]);
  expect(plan.targetAnchorMs).toBe(frameTimeMs(38));
  expect(plan.aspectChanged).toBe(true);
  expect(plan.project.shots).toEqual(targetBefore.shots);
  expect(plan.project.characters).toEqual(targetBefore.characters);
  expect(plan.project.assets).toEqual(targetBefore.assets);
  expect(plan.project.voiceProfiles).toEqual(targetBefore.voiceProfiles);
  expect(plan.project.editorialSequences![0]).toEqual(targetBefore.editorialSequences![0]);
  expect(old).toEqual(original);
  const reopened = await saveAndReopenProject(plan.project);
  const seq = reopened.editorialSequences!.find(row => row.id === plan.sequenceId)!;
  expect(seq.cameraBorrow).toMatchObject({ source: reference.provenance, referenceDigest: reference.referenceDigest,
    targetMarkerId: match.markerId, sourceEntryIds: reference.anchors, targetCuts: plan.targetCuts, alignment: 'exact-event' });
  const materialized = editorialClock(editorialView(reopened, seq.id)).spans;
  expect(materialized).toHaveLength(3);
  expect(materialized.map(row => row.occurrence?.takeId)).toEqual(Array.from({ length: 3 }, () => plan.takeId));
  expect(materialized.map(row => row.sourceInMs)).toEqual([500, ...plan.targetCuts]);
  expect(materialized.map(row => row.sourceOutMs)).toEqual([...plan.targetCuts, 3100]);
  expect(materialized.every(row => row.shot.timelineEvents.length === target.shots[0]!.timelineEvents.length)).toBe(true);
  const lens = materialized[0]!.shot;
  expect(evaluateManualCamera(lens, frameTimeMs(14))).toMatchObject({ centerX: expect.any(Number) });
  expect(evaluateManualCamera(lens, 500)).toMatchObject({ centerX: 524, centerY: 901, zoom: 1, rotationDeg: 11 });
  expect(evaluateManualCamera(lens, plan.targetCuts[0]!).zoom).toBeGreaterThan(evaluateManualCamera(lens, plan.targetCuts[0]! - 1).zoom);
  const active = editShotTake(reopened, IDS.shot, { kind: 'switch', takeId: plan.takeId });
  const changed = setShotCameraKey(active, IDS.shot, plan.targetCuts[0]!, { zoom: 1.9 });
  expect(changed.shots[0]!.camera?.keys.find(key => key.timeMs === plan.targetCuts[0])?.zoom).toBe(1.9);
  expect(changed.shots[1]).toEqual(reopened.shots[1]);
});

it('keeps an unmatched source legible and records authorized external marks without importing any source content', () => {
  const { target, match } = cameraBorrowFixture(), id = randomUUID();
  const withVideo = ProjectSchema.parse({ ...target, assets: [...target.assets, { id, kind: 'video', name: '授权参考',
    sha256: 'b'.repeat(64), relativePath: 'assets/fixture.mp4', mimeType: 'video/mp4', width: 1920, height: 1080, durationMs: 3000,
    videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 72,
      presentationTicks: [0, 1], hasAudio: false } },
  ] });
  const source = CameraBorrowSourceSchema.parse({ kind: 'manual-video', assetId: id, authorizedReference: true,
    startMs: 0, eventMs: 1300, endMs: 3000, cuts: [800, 1800], labels: ['全景', '门', '反应'],
    samples: [{ timeMs: 0, u: .5, v: .5, zoom: 1, rotationDeg: 0 }, { timeMs: 800, u: .7, v: .5, zoom: 1.4, rotationDeg: 0 },
      { timeMs: 1800, u: .3, v: .5, zoom: 1.7, rotationDeg: 0 }] });
  expect(CameraBorrowSourceSchema.safeParse({ ...source, authorizedReference: false }).success).toBe(false);
  const ref = cameraBorrowReference(withVideo, source);
  const notFound = planCameraBorrow(withVideo, ref, { ...match, markerId: randomUUID() });
  expect(notFound).toMatchObject({ status: 'unmatched', cutOffsetsMs: [-500, 500], sourceOrder: ['全景', '门', '反应'] });
  expect(withVideo.editorialSequences).toHaveLength(1);
  const result = planCameraBorrow(withVideo, ref, { ...match, markerId: undefined, manualTargetMs: 1500 });
  if (result.status !== 'planned') throw new Error(result.reason);
  expect(result.project.editorialSequences!.at(-1)?.cameraBorrow).toMatchObject({
    source: { kind: 'manual-video', assetId: id, sha256: 'b'.repeat(64) }, alignment: 'manual', targetCuts: [1000, 2000],
  });
  expect(result.project.shots).toEqual(withVideo.shots);
  expect(result.project.assets).toEqual(withVideo.assets);
});

it('uses trusted Main reference details, not caller data, for the Agent renderer path and one undoable write', () => {
  const { old, target, source, match } = cameraBorrowFixture();
  const ref = cameraBorrowReference(old, source);
  editorProjectStore.open('camera-borrow.pandastage', target);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: target.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object, verified?: typeof ref) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'editorial.camera-borrow', session, expectedRevision: before.revision, action }, cameraBorrowReference: verified,
    }), (project, _shot, mode) => !!project.activeEditorialSequenceId && mode === 'project');
    expect(run({ kind: 'plan', source, target: match })).toMatchObject({ ok: false });
    const planned = run({ kind: 'plan', source, target: match, previewInEditor: true }, ref);
    expect(planned).toMatchObject({
      ok: true, data: { status: 'planned', previewed: true, referenceDigest: ref.referenceDigest },
    });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    if (!planned.ok) throw new Error(planned.message);
    const apply = (requestTarget: typeof match | Record<string, unknown>, expectedPlanDigest = planned.data.planDigest) =>
      run({ kind: 'apply', source, target: requestTarget, expectedPlanDigest }, ref);
    expect(apply(match, 'a'.repeat(64))).toMatchObject({ ok: false });
    expect(apply({ ...match, markerId: undefined, manualTargetMs: 1500 })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(apply({ ...match, output: { width: 1080, height: 1080, fit: 'crop' } })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(apply({ ...match, occurrenceId: randomUUID() })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(apply(match)).toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally { editorProjectStore.clear(); }
});

it('refuses synthetic gaps, lost editorial sound overrides and a nonintegral split clock without creating an approximate timing draft', () => {
  const { old, target, source, match } = cameraBorrowFixture();
  const reference = cameraBorrowReference(old, source);
  const sourceGap = structuredClone(old);
  sourceGap.editorialSequences![0]!.occurrences[1]!.exchange = { gap: true };
  expect(() => cameraBorrowReference(sourceGap, source)).toThrow('占位');
  const copy = (edit: (occurrence: NonNullable<typeof target.editorialSequences>[number]['occurrences'][number]) => void) => {
    const snapshot = structuredClone(target);
    edit(snapshot.editorialSequences![0]!.occurrences[0]!);
    return ProjectSchema.parse(snapshot);
  };
  const offset = copy(row => { row.dialogueOffsetMs = 125; });
  expect(planCameraBorrow(offset, reference, match)).toMatchObject({
    status: 'unmatched', reason: expect.stringContaining('对白偏移'),
  });
  expect(offset.editorialSequences![0]!.occurrences[0]!.dialogueOffsetMs).toBe(125);
  expect(offset.shotTakes).toBeUndefined();
  const rate = copy(row => { row.rate = 1.3; });
  expect(planCameraBorrow(rate, reference, match)).toMatchObject({
    status: 'unmatched', reason: expect.stringContaining('原播放时钟'),
  });
  const gap = copy(row => { row.exchange = { gap: true }; });
  expect(planCameraBorrow(gap, reference, match)).toMatchObject({
    status: 'unmatched', reason: expect.stringContaining('占位'),
  });
});


it.each(['manual', 'hybrid'] as const)('preserves a %s fully manual camera step when samples share an output frame', (mode) => {
  const { old, target, source, match } = cameraBorrowFixture();
  const withStep = ProjectSchema.parse({ ...old, shots: old.shots.map((shot, i) => i ? shot : { ...shot,
    camera: { mode, ...(mode === 'hybrid' && { overrides: [
      { id: randomUUID(), startMs: 0, endMs: 1000, blendInMs: 0, blendOutMs: 0 },
    ] }), keys: [
      { timeMs: 0, centerX: 640, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'step' },
      { timeMs: 500, centerX: 860, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
    ] } }) });
  const reference = cameraBorrowReference(withStep, source);
  const plan = planCameraBorrow(target, reference, match);
  if (plan.status !== 'planned') throw new Error(plan.reason);
  const span = editorialClock(editorialView(plan.project, plan.sequenceId)).spans[0]!;
  const cut = frameTimeMs(14);
  const at = (timeMs: number) => evaluateManualCamera(span.shot, timeMs).centerX;
  expect(at(span.sourceInMs)).toBe(at(542));
  expect(at(cut - 1)).toBe(at(span.sourceInMs));
  expect(at(cut)).toBeGreaterThan(at(cut - 1));
  expect(at(cut + 1)).toBe(at(cut));
});


it('does not author pure holds while the hybrid camera is fading', () => {
  const { old, source } = cameraBorrowFixture();
  const fixture = ProjectSchema.parse({ ...old, shots: old.shots.map((shot, i) => i ? shot : { ...shot,
    camera: { mode: 'hybrid', overrides: [{ id: randomUUID(), startMs: 0, endMs: 1000,
      blendInMs: 700, blendOutMs: 0, easingIn: 'linear' }], keys: [
      { timeMs: 0, centerX: 740, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'step' },
      { timeMs: 500, centerX: 860, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
    ] } }) });
  const samples = cameraBorrowReference(fixture, source).segmentSamples[0];
  const before = samples.filter(sample => sample.timeMs < 500);
  expect(before.length).toBeGreaterThan(1);
  expect(before.every(sample => !sample.holdToNext)).toBe(true);
  expect(new Set(before.map(sample => sample.u)).size).toBeGreaterThan(1);
});

it.each([125, 134])('keeps a hybrid hold after the %s ms fade-in and before the cut', blendInMs => {
  const { old, target, source, match } = cameraBorrowFixture();
  const fixture = ProjectSchema.parse({ ...old, shots: old.shots.map((shot, i) => i ? shot : { ...shot,
    camera: { mode: 'hybrid', overrides: [{ id: randomUUID(), startMs: 0, endMs: 1000,
      blendInMs, blendOutMs: 0, easingIn: 'linear' }], keys: [
      { timeMs: 0, centerX: 740, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'step' },
      { timeMs: 500, centerX: 860, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
    ] } }) });
  const reference = cameraBorrowReference(fixture, source);
  const first = reference.segmentSamples[0];
  expect(first.find(sample => sample.timeMs === 0)?.holdToNext).toBeUndefined();
  expect(first.find(sample => sample.timeMs === blendInMs)?.holdToNext).toBe(true);
  const destination = structuredClone(target);
  destination.editorialSequences![0]!.occurrences[0]!.sourceInMs = 0;
  const plan = planCameraBorrow(destination, reference, { ...match, markerId: undefined, manualTargetMs: 1500 });
  if (plan.status !== 'planned') throw new Error(plan.reason);
  const span = editorialClock(editorialView(plan.project, plan.sequenceId)).spans[0]!;
  const phase = plan.targetAnchorMs - reference.anchorMs;
  const at = (timeMs: number) => evaluateManualCamera(span.shot, timeMs);
  const hold = at(phase + 250).centerX;
  const cut = frameTimeMs(12);
  expect(at(span.sourceInMs).centerX).not.toBe(hold);
  if (blendInMs > 125) expect(at(phase + 125).centerX).not.toBe(hold);
  expect(at(phase + 167).centerX).toBe(hold);
  expect(at(phase + 458).centerX).toBe(hold);
  expect(at(cut - 1).centerX).toBe(hold);
  expect(at(cut).centerX).toBeGreaterThan(hold);
});

it.each([
  { blendInMs: 125, endMs: 750, cut: 750 },
  { blendInMs: 700, endMs: 1000, cut: 500 },
])('samples the rendered camera on both sides of hybrid cut $cut', ({ blendInMs, endMs, cut }) => {
  const { old, target, source, match } = cameraBorrowFixture();
  const from = ProjectSchema.parse({ ...old, shots: old.shots.map((shot, i) => i ? shot : { ...shot,
    camera: { mode: 'hybrid', overrides: [{ id: randomUUID(), startMs: 0, endMs,
      blendInMs, blendOutMs: 0, easingIn: 'linear' }], keys: [
      { timeMs: 0, centerX: 740, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'step' },
      { timeMs: 500, centerX: 860, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
    ] } }) });
  const ref = cameraBorrowReference(from, source);
  const destination = structuredClone(target);
  destination.editorialSequences![0]!.occurrences[0]!.sourceInMs = 0;
  const plan = planCameraBorrow(destination, ref, { ...match, output: undefined, markerId: undefined, manualTargetMs: 1500 });
  if (plan.status !== 'planned') throw new Error(plan.reason);
  const take = editorialClock(editorialView(plan.project, plan.sequenceId)).spans[0]!.shot;
  const native = prepareShotCamera(from, from.shots[0]!, 'static');
  const phase = plan.targetAnchorMs - ref.anchorMs;
  const prior = frameTimeMs(frameIndexForTimeMs(cut) - 1);
  const delta = (ms: number) => evaluateManualCamera(take, ms + phase).centerX - evaluateManualCamera(take, phase).centerX;
  const sourceDelta = (ms: number) => native(ms)!.centerX - native(0)!.centerX;
  if (cut === 750) expect(delta(542)).toBeCloseTo(sourceDelta(542));
  expect(delta(prior)).toBeCloseTo(sourceDelta(prior));
  expect(delta(cut)).toBeCloseTo(sourceDelta(cut));
  expect(delta(prior)).not.toBeCloseTo(delta(cut));
});

it('keeps the bounded reference usable with eleven authored hybrid keys', () => {
  const { old, target, source, match } = cameraBorrowFixture();
  const frames = [0, 4, 5, 6, 7, 8, 10, 13, 16, 19, 21];
  const from = ProjectSchema.parse({ ...old, shots: old.shots.map((shot, i) => i ? shot : { ...shot,
    camera: { mode: 'hybrid', overrides: [{ id: randomUUID(), startMs: 0, endMs: 1000,
      blendInMs: 125, blendOutMs: 0 }], keys: frames.map((frame, index) => ({
      timeMs: frameTimeMs(frame), centerX: 760 + (index % 2) * 100, centerY: 540, zoom: 1,
      rotationDeg: 0, interpolationToNext: 'linear',
    })) } }) });
  const ref = cameraBorrowReference(from, source);
  expect(ref.segmentSamples[0].length).toBeLessThanOrEqual(24);
  expect(ref.segmentSamples[0].map(sample => sample.timeMs)).toEqual(expect.arrayContaining(frames.map(frame => frameTimeMs(frame))));
  const destination = structuredClone(target);
  destination.editorialSequences![0]!.occurrences[0]!.sourceInMs = 0;
  const plan = planCameraBorrow(destination, ref, { ...match, markerId: undefined, manualTargetMs: 1500 });
  if (plan.status !== 'planned') throw new Error(plan.reason);
  const take = editorialClock(editorialView(plan.project, plan.sequenceId)).spans[0]!.shot;
  expect(take.camera!.keys.map(key => key.timeMs)).toEqual(expect.arrayContaining(frames.map(frame => frameTimeMs(frame))));
});

it('preserves the exact adjacent export frames of a hard cut in a retimed hybrid source', () => {
  const { old, target, source, match } = cameraBorrowFixture();
  const sequence = old.editorialSequences![0]!;
  const from = ProjectSchema.parse({ ...old,
    editorialSequences: [{ ...sequence, occurrences: sequence.occurrences.map((item, i) => i ? item : { ...item, rate: 4 }) }],
    shots: old.shots.map((shot, i) => i ? shot : { ...shot, camera: { mode: 'hybrid',
      overrides: [{ id: randomUUID(), startMs: 0, endMs: 1000, blendInMs: 900, blendOutMs: 0, easingIn: 'linear' }],
      keys: [
        { timeMs: 0, centerX: 720, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'step' },
        { timeMs: 667, centerX: 1060, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
      ] } }),
  });
  const ref = cameraBorrowReference(from, source);
  const native = prepareShotCamera(from, from.shots[0]!, 'static');
  const pre = ref.segmentSamples[0].find(row => row.beforeHardCut);
  const post = ref.segmentSamples[0].find(row => row.hardCut);
  expect(pre).toMatchObject({ timeMs: 166 });
  expect(post).toMatchObject({ timeMs: 208 });
  expect(pre!.u * from.width).toBeCloseTo(native(664)!.centerX);
  expect(post!.u * from.width).toBeCloseTo(native(832)!.centerX);
  expect(ref.segmentSamples[0].some(row => row.timeMs === 167)).toBe(false);

  const destination = structuredClone(target);
  destination.editorialSequences![0]!.occurrences[0]!.sourceInMs = 0;
  const plan = planCameraBorrow(destination, ref, { ...match, output: undefined, markerId: undefined, manualTargetMs: ref.anchorMs });
  if (plan.status !== 'planned') throw new Error(plan.reason);
  const take = editorialClock(editorialView(plan.project, plan.sequenceId)).spans[0]!.shot;
  expect(evaluateManualCamera(take, 208).centerX - evaluateManualCamera(take, 167).centerX)
    .toBeCloseTo(native(832)!.centerX - native(664)!.centerX);
});

it('does not reserve a target cut for a visually unchanged hybrid boundary', () => {
  const { old, source, target, match } = cameraBorrowFixture();
  const from = ProjectSchema.parse({ ...old, shots: old.shots.map((shot, i) => i ? shot : { ...shot,
    camera: { mode: 'hybrid', overrides: [{ id: randomUUID(), startMs: 0, endMs: 125, blendInMs: 0, blendOutMs: 0 }],
      keys: [{ timeMs: 0, centerX: old.width / 2, centerY: old.height / 2, zoom: 1, rotationDeg: 0,
        interpolationToNext: 'step' }] } }) });
  const ref = cameraBorrowReference(from, source);
  expect(ref.segmentSamples[0].some(row => row.beforeHardCut || row.hardCut)).toBe(false);
  expect(planCameraBorrow(target, ref, match)).toMatchObject({ status: 'planned' });
});
