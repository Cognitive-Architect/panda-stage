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
import { prepareShotCamera } from '../../../src/domain/shot-camera';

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
  expect(prepareShotCamera(plan.project, target.shot, 'static')(2200)).toEqual({ centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0 });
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
