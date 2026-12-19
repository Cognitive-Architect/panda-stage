import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../../src/domain';
import { editSceneCut, loadSceneCutComparison, locateSceneCut, planSceneCuts, sceneCutPlanDigest } from '../../../src/domain/services/EditorialCameraCutService';
import { editShotTake } from '../../../src/domain/services/ShotTakeService';
import { shotTakeOverrides } from '../../../src/domain/services/RehearsalChanges';
import { frameTimeMs, resolveExportFrameAuthoringTime } from '../../../src/domain/timeline/frame-grid';
import { editorialClock, editorialView } from '../../../src/domain/selectors/editorialClock';
import { selectExportAudioGroups } from '../../../src/domain/selectors/editorialMix';
import { mapProjectTime } from '../../../src/domain/selectors/projectTime';
import { evaluateManualCamera, prepareShotCamera } from '../../../src/domain/shot-camera';
import { resolveExportScope } from '../../../src/shared/export-types';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { sceneCameraCutFixture } from '../../helpers/sceneCameraCutFixture';

it('keeps the original occurrence clock, transition lanes, source performance, subtitle and native audio schedule over all three native edits', async () => {
  const { base, input, previousId, targetId } = sceneCameraCutFixture();
  const result = planSceneCuts(base, input);
  expect(result.project.shots).toEqual(base.shots);
  expect(result.project.editorialSequences![0]).toEqual(base.editorialSequences![0]);
  const reopened = await saveAndReopenProject(result.project);
  const group = loadSceneCutComparison(reopened, result.sequenceIds[0]);
  expect(group.variants.map(row => row.mood)).toEqual(['comedy', 'suspense', 'action']);
  expect(group.durationMs).toBe(4500);
  expect(group.variants[0]!.soundNotes[0]).toMatchObject({ kind: 'sound-first' });
  const sound = (id: string) => {
    const view = editorialView(reopened, id);
    return selectExportAudioGroups(view, resolveExportScope(view, { kind: 'sequence', sequenceId: id }));
  };
  const originalSound = sound(input.sourceSequenceId);
  expect(originalSound.some(row => row.clips.length)).toBe(true);
  for (const id of result.sequenceIds) {
    const view = editorialView(reopened, id);
    expect(sound(id)).toEqual(originalSound);
    expect(view.editorialSequences!.find(row => row.id === id)?.subtitleCues).toEqual(base.editorialSequences![0]!.subtitleCues);
    const locations = [800, 1150, 1580, 1600, 2300, 4300].map(ms => mapProjectTime(view, ms));
    expect(locations.map(row => [row.occurrenceId, row.shotLocalTimeMs, row.transition?.outgoingOccurrenceId])).toEqual(
      [800, 1150, 1580, 1600, 2300, 4300].map(ms => {
        const old = mapProjectTime(editorialView(reopened, input.sourceSequenceId), ms);
        return [old.occurrenceId, old.shotLocalTimeMs, old.transition?.outgoingOccurrenceId];
      }));
    expect(locations[0]!.occurrenceId).toBe(previousId);
    expect(locations[1]!.transition).toMatchObject({ kind: 'dissolve', outgoingOccurrenceId: previousId });
    expect(locations[2]!.occurrenceId).toBe(targetId);
  }
  const samples = result.sequenceIds.map(id => {
    const view = editorialView(reopened, id);
    const sample = mapProjectTime(view, 1675);
    return prepareShotCamera(view, sample.shot!, 'static')(sample.shotLocalTimeMs)?.zoom;
  });
  expect(samples).toEqual([1.2, 1, 1.65]);
  expect(editorialClock(editorialView(reopened, result.sequenceIds[0])).durationMs).toBe(group.durationMs);
});

it('does not mark another appearance of the same Shot or a mixed transition, and retimes just one declared native cut after reopen', async () => {
  const { base, input, previousId, targetId } = sceneCameraCutFixture();
  const result = planSceneCuts(base, input);
  const reopened = await saveAndReopenProject(result.project), sequenceId = result.sequenceIds[0];
  expect(locateSceneCut(reopened, sequenceId, 800)).toMatchObject({ occurrenceId: previousId, editable: false });
  expect(locateSceneCut(reopened, sequenceId, 1150)).toMatchObject({ occurrenceId: targetId, editable: false });
  expect(() => editSceneCut(reopened, { sequenceId, occurrenceId: targetId, atMs: 800, angle: 'wide' })).toThrow('不在另一次');
  expect(locateSceneCut(reopened, sequenceId, 1724)).toMatchObject({
    occurrenceId: targetId, editable: true, cutSourceTimeMs: 1125, cutAtMs: 1725,
  });
  const moved = editSceneCut(reopened, { sequenceId, occurrenceId: targetId, atMs: 1724, angle: 'reaction', replaceSourceTimeMs: 1000 });
  expect(moved.sourceTimeMs).toBe(1125);
  const summary = loadSceneCutComparison(moved.project, sequenceId);
  expect(summary.variants[0]!.cuts[0]).toMatchObject({ sourceTimeMs: 1125, atMs: 1725 });
  expect(summary.variants[2]!.cuts).toEqual([]);
  expect(moved.project.shots).toEqual(base.shots);
  expect(moved.project.editorialSequences![0]).toEqual(base.editorialSequences![0]);
  expect(moved.project.editorialSequences![2]).toEqual(reopened.editorialSequences![2]);
});

it('rejects an alternate performance or a changed same-project transport anchor and supports Agent plan/play/apply', () => {
  const { base, input, targetId } = sceneCameraCutFixture(), plan = planSceneCuts(base, input);
  const wrong = structuredClone(plan.project);
  wrong.editorialSequences![1]!.occurrences[1]!.dialogueOffsetMs = 90;
  expect(() => loadSceneCutComparison(ProjectSchema.parse(wrong), plan.sequenceIds[0])).toThrow('引用、源时钟、录音或演员');
  const nonCamera = structuredClone(base);
  nonCamera.shotTakes![0]!.takes[1]!.overrides.push({ path: [{ field: 'durationMs' }], value: 3800 });
  expect(() => planSceneCuts(nonCamera, input)).toThrow('不同的表演');
  editorProjectStore.open('three-cuts.pandastage', base);
  try {
    const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
    const session = { sessionId, projectId: base.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object, expectedRevision = before.revision) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'editorial.camera-cut', session, expectedRevision, action },
    }), (project, _shot, mode, geometry) => mode === 'project' && geometry?.startTimeMs === 1100 && !!project.activeEditorialSequenceId);
    const inspected = run({ kind: 'three.plan', request: input, preview: true });
    expect(inspected).toMatchObject({ ok: true, data: { status: 'planned', previewed: true, occurrenceId: targetId } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(run({ kind: 'three.apply', request: { ...input, name: '未检查另一份' }, expectedDigest: sceneCutPlanDigest(before.revision, input, session) })).toMatchObject({ ok: false });
    const applied = run({ kind: 'three.apply', request: input, expectedDigest: sceneCutPlanDigest(before.revision, input, session) });
    if (!applied.ok) throw new Error(applied.message);
    const id = (applied.data.sequenceIds as string[])[0];
    const now = editorProjectStore.getSnapshot()!;
    expect(run({ kind: 'inspect', sequenceId: id, atMs: 1675 }, now.revision)).toMatchObject({
      ok: true, data: { location: { occurrenceId: targetId, editable: true } },
    });
    expect(run({ kind: 'cut.apply', request: { sequenceId: id, occurrenceId: targetId, atMs: 1725, angle: 'reaction' } }, now.revision))
      .toMatchObject({ ok: true, data: { status: 'applied', sourceTimeMs: 1125 } });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(now.project);
  } finally { editorProjectStore.clear(); }
});


it('refuses to rebase the current editable take through inactive overrides', () => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const created = planSceneCuts(base, input), sequenceId = created.sequenceIds[0];
  const active = editShotTake(created.project, created.shotId, { kind: 'switch', takeId: created.receipts[0]!.takeId });
  const before = mapProjectTime(editorialView(active, sequenceId), 1725).shot?.camera;
  expect(before).toBeDefined();
  expect(() => editSceneCut(active, { sequenceId, occurrenceId: targetId, atMs: 1725, angle: 'hand', replaceSourceTimeMs: 1000 }))
    .toThrow('直接改原生相机键');
  expect(mapProjectTime(editorialView(active, sequenceId), 1725).shot?.camera).toEqual(before);
  expect(loadSceneCutComparison(active, sequenceId).variants[0]!.cuts[0]?.sourceTimeMs).toBe(1000);
});

it('retimes one of two keys without touching the other and refuses a changed originally approved lens', () => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const created = planSceneCuts(base, input), sequenceId = created.sequenceIds[0];
  const getCamera = (project: typeof base) => mapProjectTime(editorialView(project, sequenceId), 1725).shot?.camera;
  const request = { sequenceId, occurrenceId: targetId, atMs: 1725, angle: 'reaction' as const, replaceSourceTimeMs: 1000 };
  const before = getCamera(created.project)!;
  const edited = getCamera(editSceneCut(created.project, request).project)!;
  expect(edited.keys.map(row => row.timeMs)).toEqual([0, 1125, 1500]);
  expect(edited.keys[0]).toEqual(before.keys[0]);
  expect(edited.keys[2]).toEqual(before.keys[2]);

  // Widening the live source would change the closing wide cut, although the generated native take is unchanged.
  const changed = structuredClone(created.project);
  changed.shots[0]!.camera = { mode: 'manual', keys: [
    { timeMs: 0, centerX: 700, centerY: 540, zoom: 1.12, rotationDeg: 0, interpolationToNext: 'step' },
  ] };
  const revised = ProjectSchema.parse(changed);
  expect(getCamera(revised)).toEqual(before);
  expect(() => editSceneCut(revised, request)).toThrow('来源机位已改变');
  expect(getCamera(revised)).toEqual(before);
});

it('keeps a moving saved lens through the whole selected segment without altering the audio source', () => {
  const { base, input } = sceneCameraCutFixture();
  const angle = input.angles.find(row => row.angle === 'reaction')!;
  const source = base.shots[0]!;
  const lens = { ...source, camera: { mode: 'manual' as const, keys: [
    { timeMs: 0, centerX: 700, centerY: 450, zoom: 1.1, rotationDeg: 0, interpolationToNext: 'linear' as const },
    { timeMs: 1600, centerX: 1000, centerY: 480, zoom: 1.3, rotationDeg: 0, interpolationToNext: 'linear' as const },
  ] } };
  const withMotion = ProjectSchema.parse({ ...base, shotTakes: base.shotTakes!.map(row => ({
    ...row, takes: row.takes.map(take => take.id === angle.takeId ? { ...take, overrides: shotTakeOverrides(source, lens) } : take),
  })) });
  const plan = planSceneCuts(withMotion, input);
  const lensAt = (time: number) => evaluateManualCamera(mapProjectTime(editorialView(plan.project, plan.sequenceIds[0]), 1725).shot!, time);
  for (const frame of [24, 28, 32, 35]) {
    expect(lensAt(frameTimeMs(frame))).toEqual(evaluateManualCamera(lens, frameTimeMs(frame)));
  }
  expect(lensAt(1000)).not.toEqual(lensAt(1250));
  expect(plan.project.shots).toEqual(withMotion.shots);
  expect(loadSceneCutComparison(plan.project, plan.sequenceIds[0]).sharesOriginalAudioSchedule).toBe(true);
});


it('retains a 31-second authored lens without resampling or blocking the other two versions', () => {
  const { base, input } = sceneCameraCutFixture();
  const keys = [
    { timeMs: 0, centerX: 640, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
    { timeMs: 31000, centerX: 640, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
  ];
  const original = { ...base.shots[0]!, durationMs: 32000, camera: { mode: 'manual' as const, keys } };
  const long = ProjectSchema.parse({ ...base, shots: [original, ...base.shots.slice(1)], editorialSequences:
    base.editorialSequences?.map(sequence => ({ ...sequence, occurrences: sequence.occurrences.map(row =>
      row.id === input.occurrenceId ? { ...row, sourceInMs: 0, sourceOutMs: 31000 } : row) })) });
  const recipes = structuredClone(input);
  recipes.variants[1].cuts = [{ sourceTimeMs: frameTimeMs(730), angle: 'reaction' }];
  recipes.variants[2] = { ...recipes.variants[2], firstAngle: 'wide' };
  const result = planSceneCuts(long, recipes);
  expect(result.project.shots).toEqual(long.shots);
  expect(loadSceneCutComparison(result.project, result.sequenceIds[0]).variants).toHaveLength(3);
  for (const id of result.sequenceIds) {
    const resolve = (sequenceId: string) => {
      const view = editorialView(result.project, sequenceId);
      return selectExportAudioGroups(view, resolveExportScope(view, { kind: 'sequence', sequenceId }));
    };
    expect(resolve(id)).toEqual(resolve(input.sourceSequenceId));
  }
  const uncut = editorialClock(editorialView(result.project, result.sequenceIds[2])).spans.find(
    span => span.occurrence?.id === input.occurrenceId)!;
  expect(uncut.shot.camera?.keys).toEqual(keys);
});

it('refuses manual changes that hide a camera at 4x in the shared service and desktop apply', async () => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const source = base.editorialSequences![0]!;
  const model = ProjectSchema.parse({ ...base, editorialSequences: [{ ...source,
    occurrences: [{ ...source.occurrences[1], sourceInMs: 0, transitionIn: undefined, rate: 4 }], subtitleCues: [],
  }] });
  const recipes = structuredClone(input);
  recipes.variants[0].cuts = [{ sourceTimeMs: 500, angle: 'reaction' }, { sourceTimeMs: 1000, angle: 'hand' }];
  const saved = planSceneCuts(model, recipes);
  const project = await saveAndReopenProject(saved.project);
  const sequenceId = saved.sequenceIds[0];
  const want = { sequenceId, occurrenceId: targetId, angle: 'reaction' as const, replaceSourceTimeMs: 500 };
  expect(locateSceneCut(project, sequenceId, 240)).toMatchObject({ cutSourceTimeMs: 958, editable: true });
  expect(() => editSceneCut(project, { ...want, atMs: 240 })).toThrow('「反应」没有可见画格');
  const closer = editSceneCut(project, { ...want, atMs: 135 });
  expect(closer.sourceTimeMs).toBe(542);
  expect(() => editSceneCut(closer.project, { ...want, atMs: 145, angle: 'hand', replaceSourceTimeMs: 1000 }))
    .toThrow('「反应」没有可见画格');
  expect(loadSceneCutComparison(project, sequenceId).variants[0]!.cuts).toMatchObject(recipes.variants[0].cuts);

  editorProjectStore.open('manual-cuts.pandastage', project);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const sessionId = randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object, expectedRevision = before.revision) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'editorial.camera-cut', session, expectedRevision, action },
    }), () => false);
    expect(run({ kind: 'inspect', sequenceId, atMs: 240 }))
      .toMatchObject({ ok: true, data: { location: { cutSourceTimeMs: 958, occurrenceId: targetId } } });
    expect(run({ kind: 'cut.apply', request: { ...want, atMs: 240 } }))
      .toMatchObject({ ok: false, message: expect.stringContaining('原切点已保留') });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    expect(run({ kind: 'cut.apply', request: { ...want, atMs: 200 } }))
      .toMatchObject({ ok: true, data: { status: 'applied', sourceTimeMs: 792 } });
    const applied = await saveAndReopenProject(editorProjectStore.getSnapshot()!.project);
    const view = editorialView(applied, sequenceId);
    const center = (atMs: number) => {
      const { shot, shotLocalTimeMs } = mapProjectTime(view, atMs);
      if (!shot) throw new Error('expected a visible shot');
      const camera = prepareShotCamera(view, shot, 'static')(resolveExportFrameAuthoringTime(shotLocalTimeMs, shot.durationMs));
      if (!camera) throw new Error('expected a visible camera');
      return camera.centerX;
    };
    expect([center(166), center(208), center(250)]).toEqual([960, 940, 1100]);
    expect(loadSceneCutComparison(applied, sequenceId).variants[0]!.cuts[1]).toMatchObject(recipes.variants[0].cuts[1]!);
    expect(applied.shots).toEqual(project.shots);
    expect(selectExportAudioGroups(view)).toEqual(selectExportAudioGroups(editorialView(project, sequenceId)));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally { editorProjectStore.clear(); }
});
