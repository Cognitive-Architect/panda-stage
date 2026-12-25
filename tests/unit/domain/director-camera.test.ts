import { ProjectSchema } from '../../../src/domain';
import { resolveLayerCameraTransform } from '../../../src/domain/shot-camera';
import { measureShotLayerWorldBounds } from '../../../src/domain/layout/layerAlignDistribute';
import { evaluateLayerEffectStack } from '../../../src/domain/layer-effect-stack';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { sceneCameraCutFixture } from '../../helpers/sceneCameraCutFixture';
import { IDS } from './testProject';
import { directorCameraDigest, planDirectorCamera } from '../../../src/domain/services/DirectorCameraTakeService';
import { editorialClock, editorialView } from '../../../src/domain/selectors/editorialClock';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { selectExportAudioGroups } from '../../../src/domain/selectors/editorialMix';
import { resolveExportScope } from '../../../src/shared/export-types';
import { prepareShotCamera, setShotCameraKey, setShotCameraMode } from '../../../src/domain/shot-camera';
import { mapProjectTime } from '../../../src/domain/selectors/projectTime';
import { exportFrameTimeMs } from '../../../src/domain/timeline/frame-grid';

it('makes a true independently editable camera for only the selected second occurrence while retaining its original audio and first camera', () => {
  const { base, input, previousId, targetId } = sceneCameraCutFixture();
  const request = { sequenceId: input.sourceSequenceId, occurrenceId: targetId, actorLayerId: IDS.layerChar,
    startMs: 1000, endMs: 2000, framing: 'medium' as const, horizontal: 'left' as const, followDelayFrames: 0, focus: false };
  const plan = planDirectorCamera(base, request);
  expect(plan.project.shots).toEqual(base.shots);
  const before = editorialClock(editorialView(base, request.sequenceId));
  const after = editorialClock(editorialView(plan.project, request.sequenceId));
  expect(after.spans.find(row => row.occurrence?.id === previousId)).toEqual(before.spans[0]);
  const previous = before.spans[1]!, target = after.spans[1]!;
  expect(target.shot.layers).toEqual(previous.shot.layers);
  expect(target.shot.audioClips).toEqual(previous.shot.audioClips);
  expect(target.occurrence?.takeId).not.toBe(previous.occurrence?.takeId);
  expect(prepareShotCamera(plan.project, target.shot, 'static')(1500)?.zoom).toBeGreaterThan(1);
  expect(prepareShotCamera(plan.project, target.shot, 'static')(2200)).toBeUndefined();
});

it('native Agent plan is read-only, stale plan rejects, only one undo after explicit adoption, saved camera and audio render schedule persist', async () => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const request = { sequenceId: input.sourceSequenceId, occurrenceId: targetId, actorLayerId: IDS.layerChar,
    startMs: 1000, endMs: 2000, framing: 'wide' as const, horizontal: 'right' as const, followDelayFrames: 4, focus: true };
  editorProjectStore.open('director-camera.pandastage', base);
  try {
    const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
    const session = { sessionId, projectId: base.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'editorial.camera-cut', session, expectedRevision: before.revision, action },
    }), (project, shot, mode) => mode === 'project' && shot === IDS.shot && !!project.activeEditorialSequenceId);
    expect(run({ kind: 'director.plan', request, preview: true })).toMatchObject({ ok: true, data: { status: 'planned', previewed: true } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    const expectedDigest = directorCameraDigest(before.revision, request, session);
    expect(run({ kind: 'director.apply', request: { ...request, horizontal: 'left' }, expectedDigest })).toMatchObject({ ok: false });
    expect(run({ kind: 'director.apply', request, expectedDigest })).toMatchObject({ ok: true, data: { status: 'applied' } });
    const updated = await saveAndReopenProject(editorProjectStore.getSnapshot()!.project);
    const after = editorialView(updated, request.sequenceId);
    const original = editorialView(base, request.sequenceId);
    expect(selectExportAudioGroups(after, resolveExportScope(after, { kind: 'sequence', sequenceId: request.sequenceId })))
      .toEqual(selectExportAudioGroups(original, resolveExportScope(original, { kind: 'sequence', sequenceId: request.sequenceId })));
    const target = editorialClock(after).spans[1]!.shot;
    const adjustment = target.layers.find(row => row.adjustment)!;
    expect(adjustment.adjustment?.scope).toEqual({ kind: 'objects', layerIds: [IDS.layerChar] });
    expect(evaluateLayerEffectStack(adjustment.effectStack, 999)).toBeUndefined();
    expect(evaluateLayerEffectStack(adjustment.effectStack, 1500)).toMatchObject([{ settings: { kind: 'grade', brightness: 1.12 } }]);
    expect(evaluateLayerEffectStack(adjustment.effectStack, 2000)).toBeUndefined();
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally { editorProjectStore.clear(); }
});

it('rejects a transition-overlapping request and an unknown higher occluder rather than inventing visible targeting', () => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const request = { sequenceId: input.sourceSequenceId, occurrenceId: targetId, actorLayerId: IDS.layerChar,
    startMs: 1000, endMs: 2000, framing: 'medium' as const, horizontal: 'left' as const, followDelayFrames: 0, focus: false };
  expect(() => planDirectorCamera(base, { ...request, startMs: 500 })).toThrow('无转场');
  const changed = { ...base, shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot, layers: shot.layers.map(layer =>
    layer.id !== IDS.layerAsset ? layer : { ...layer, zIndex: 99 }) }) };
  expect(() => planDirectorCamera(changed, request)).toThrow('没有可核对');
});

it('actual native layer projection follows moving actor while a held framing remains still', () => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const moving = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== IDS.layerChar ? layer : { ...layer,
      shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 0, interpolationToNext: 'linear' }, { timeMs: 2000, value: 200, interpolationToNext: 'linear' },
      ] }] } })
  }) });
  const request = { sequenceId: input.sourceSequenceId, occurrenceId: targetId, actorLayerId: IDS.layerChar,
    startMs: 1000, endMs: 2000, framing: 'wide' as const, horizontal: 'center' as const, focus: false };
  const follow = planDirectorCamera(moving, { ...request, followDelayFrames: 0 });
  const hold = planDirectorCamera(moving, request);
  const x = (candidate: typeof follow, time: number) => {
    const shot = editorialClock(editorialView(candidate.project, request.sequenceId)).spans[1]!.shot;
    const measurement = measureShotLayerWorldBounds(candidate.project, shot, time, [IDS.layerChar]).measurements.get(IDS.layerChar)!;
    const transform = resolveLayerCameraTransform(measurement.evaluated, prepareShotCamera(candidate.project, shot, 'static')(time), base.width, base.height)!;
    return transform.x + (measurement.worldBounds.centerX - transform.offsetX) * transform.scaleX;
  };
  expect(x(follow, 1000)).toBeCloseTo(960);
  expect(x(follow, 1500)).toBeCloseTo(960);
  expect(x(hold, 1500)).toBeGreaterThan(1000);
});

it.each([{ cameraSpace: 'screen' as const }, { depth: -100 }])(
  'falls back for the front overlay which renders above the actor despite lower authored z-order (%j)', (camera) => {
    const { base, input, targetId } = sceneCameraCutFixture();
    const changed = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : {
      ...shot, layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : { ...layer, ...camera })
    }) });
    const request = { sequenceId: input.sourceSequenceId, occurrenceId: targetId, actorLayerId: IDS.layerChar,
      startMs: 1000, endMs: 2000, framing: 'medium' as const, horizontal: 'left' as const, followDelayFrames: 0, focus: false };
    expect(() => planDirectorCamera(changed, request)).toThrow('没有可核对');
  },
);

it('retains inherited speaker focus before, after and across an occluded frame run, while static caller stays static', async () => {
  const { base, input, targetId, previousId } = sceneCameraCutFixture();
  const voiceId = randomUUID(), dialogueId = randomUUID();
  const original = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : {
    ...shot, dialogues: [{ id: dialogueId, characterId: IDS.character, voiceProfileId: IDS.voiceProfile, speakerLayerId: IDS.layerChar,
      subtitleStyleId: IDS.subtitle, text: '原同期声音', startMs: 500, endMs: 2800, audioClipId: voiceId }],
    audioClips: [...shot.audioClips, { ...shot.audioClips[0]!, id: voiceId, role: 'dialogue' }],
    layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : { ...layer, zIndex: 99, visible: false }),
    timelineEvents: [
      { id: randomUUID(), type: 'visibility', layerId: IDS.layerAsset, startMs: 1250, endMs: 1250, visible: true },
      { id: randomUUID(), type: 'visibility', layerId: IDS.layerAsset, startMs: 1500, endMs: 1500, visible: false },
    ],
  }) });
  const request = { sequenceId: input.sourceSequenceId, occurrenceId: targetId, actorLayerId: IDS.layerChar,
    startMs: 1000, endMs: 2000, framing: 'wide' as const, horizontal: 'left' as const, followDelayFrames: 0, focus: false };
  // Both Agent/GUI ultimately adopt the same domain result as one Store transaction.
  editorProjectStore.open('director-camera-inherited.pandastage', original);
  let adopted: typeof original;
  try {
    const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
    const session = { sessionId, projectId: original.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'editorial.camera-cut', session, expectedRevision: before.revision, action },
    }), () => true);
    const planned = run({ kind: 'director.plan', request, preview: true });
    expect(planned).toMatchObject({ ok: true, data: { status: 'planned', previewed: true, fallbackFrames: expect.arrayContaining([1250]) } });
    if (!planned.ok) throw new Error(planned.message);
    expect(planned.data.fallbackFrames).not.toContain(1500);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(run({ kind: 'director.apply', request, expectedDigest: directorCameraDigest(before.revision, request, session) }))
      .toMatchObject({ ok: true, data: { status: 'applied' } });
    adopted = editorProjectStore.getSnapshot()!.project;
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally { editorProjectStore.clear(); }
  const reopened = await saveAndReopenProject(adopted);
  const oldView = editorialView(original, request.sequenceId), newView = editorialView(reopened, request.sequenceId);
  const oldClock = editorialClock(oldView), newClock = editorialClock(newView);
  expect(newClock.spans.find(row => row.occurrence?.id === previousId)).toEqual(oldClock.spans[0]);
  const before = oldClock.spans[1]!.shot, after = newClock.spans[1]!.shot;
  expect(after.layers).toEqual(before.layers);
  expect(after.dialogues).toEqual(before.dialogues);
  expect(after.audioClips).toEqual(before.audioClips);
  for (const mode of ['speaker-focus', 'static'] as const) {
    const oldAt = prepareShotCamera(oldView, before, mode), newAt = prepareShotCamera(newView, after, mode);
    if (mode === 'speaker-focus') expect(oldAt(900)?.zoom).toBe(1.5);
    for (const frame of [650, 900, 999, 1250, 1291, 1499, 2000, 2100, 2800]) expect(newAt(frame)).toEqual(oldAt(frame));
    expect(newAt(1000)).not.toEqual(oldAt(1000));
    expect(newAt(1500)).not.toEqual(oldAt(1500));
    // Actual output-grid positions may be shifted by trim/transition timing.
    // Audit the same original source time from each delivered editorial frame.
    let checked = 0;
    for (let frame = 0; exportFrameTimeMs(frame, original.fps) < newClock.durationMs; frame++) {
      const outputMs = exportFrameTimeMs(frame, original.fps);
      const oldPosition = mapProjectTime(oldView, outputMs), position = mapProjectTime(newView, outputMs);
      if (position.occurrenceId !== targetId || position.transition) continue;
      const at = position.shotLocalTimeMs;
      if (at >= 1000 && at < 2000 && (at < 1250 || at >= 1500)) continue;
      expect(at).toBe(oldPosition.shotLocalTimeMs);
      expect(prepareShotCamera(newView, position.shot!, mode)(at)).toEqual(prepareShotCamera(oldView, oldPosition.shot!, mode)(at));
      checked++;
    }
    expect(checked).toBeGreaterThan(10);
  }
  // Native hand edits on the candidate must not silently change its inherited base.
  const standalone = ProjectSchema.parse({ ...original, shots: original.shots.map(shot => shot.id === IDS.shot ? after : shot), shotTakes: undefined,
    editorialSequences: undefined, activeEditorialSequenceId: undefined });
  const edited = setShotCameraKey(standalone, IDS.shot, 1000, { centerX: 900 });
  expect(prepareShotCamera(edited, edited.shots[0]!, 'speaker-focus')(900)).toEqual(prepareShotCamera(oldView, before, 'speaker-focus')(900));
  expect(prepareShotCamera(edited, edited.shots[0]!, 'static')(900)).toBeUndefined();
  // Choosing the native mode explicitly supersedes the inherited auto base.
  const explicitAuto = setShotCameraMode(edited, IDS.shot, 'speaker-focus');
  const explicitHybrid = setShotCameraMode(explicitAuto, IDS.shot, 'hybrid');
  expect(explicitHybrid.shots[0]!.camera?.inheritLegacyMode).toBeUndefined();
  expect(prepareShotCamera(explicitHybrid, explicitHybrid.shots[0]!, 'static')(900))
    .toEqual(prepareShotCamera(oldView, before, 'speaker-focus')(900));
});

it.each([
  { mode: 'static' as const, keys: [] },
  { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 900, centerY: 450, zoom: 1.2, rotationDeg: 0, interpolationToNext: 'step' as const }] },
  { mode: 'speaker-focus' as const, keys: [], autoFraming: { zoom: 1.8, targetU: .6 } },
])('preserves an explicitly authored simple camera base (%j) for both caller modes', (camera) => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const original = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot, camera }) });
  const request = { sequenceId: input.sourceSequenceId, occurrenceId: targetId, actorLayerId: IDS.layerChar,
    startMs: 1000, endMs: 2000, framing: 'medium' as const, horizontal: 'left' as const, followDelayFrames: 0, focus: false };
  const result = planDirectorCamera(original, request);
  const shot = editorialClock(editorialView(result.project, request.sequenceId)).spans[1]!.shot;
  const oldShot = editorialClock(editorialView(original, request.sequenceId)).spans[1]!.shot;
  expect(shot.camera?.mode).toBe(camera.mode === 'speaker-focus' ? 'hybrid' : 'manual');
  expect(shot.camera?.inheritLegacyMode).toBeUndefined();
  if ('autoFraming' in camera) expect(shot.camera?.autoFraming).toEqual(camera.autoFraming);
  for (const mode of ['static', 'speaker-focus'] as const) {
    const before = prepareShotCamera(original, oldShot, mode), after = prepareShotCamera(result.project, shot, mode);
    // Explicit static is represented by an equivalent neutral manual pose.
    for (const at of [900, 2200]) expect(after(at)).toEqual(before(at) ?? { centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0 });
    expect(after(1500)).not.toEqual(before(1500));
  }
});
