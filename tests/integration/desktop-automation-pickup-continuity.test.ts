import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import type { Layer } from '../../src/domain/models/layer';
import { LayerService } from '../../src/domain/services/LayerService';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { exportFrameTimeMs, frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { appearanceTurnFixture } from '../helpers/appearanceTurnFixture';
import { withClip } from '../helpers/boneTreeFixtures';
import { IDS } from '../unit/domain/testProject';

it('reads a grounded gap or an authored pickup on exact adjacent occurrences without touching footage, audio or history', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-pickup-proof-'));
  const root = path.join(directory, 'pickup.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '切镜之间' });
    const fixture = appearanceTurnFixture();
    const shot = fixture.project.shots.find(row => row.id === fixture.shotId)!;
    const ground = shot.layers.find(row => row.id === fixture.input.supports[0]!.layerId)!;
    const actor = shot.layers.find(row => row.id === fixture.input.layerId)!;
    const prop = shot.layers.find(row => row.id === fixture.input.grip.propLayerId)!;
    if (actor.source.kind !== 'character' || prop.source.kind !== 'asset') throw new Error('Missing test rig');
    const rig = fixture.project.characters.find(row => row.id === (actor.source.kind === 'character' ? actor.source.characterId : ''));
    const handPartId = rig?.mode === 'adaptive-parts' && rig.bones?.find(bone => bone.id === fixture.input.grip.handBoneId)?.partId;
    if (!handPartId) throw new Error('Missing named hand part');
    const assetId = prop.source.assetId;
    const asset = fixture.project.assets.find(row => row.id === assetId);
    if (asset?.kind !== 'image') throw new Error('Missing source bitmap');
    const bytes = encodeRgbaPng({ width: asset.width, height: asset.height, data: new Uint8Array(asset.width * asset.height * 4).fill(110) });
    const localFile = path.join(root, asset.relativePath);
    await mkdir(path.dirname(localFile), { recursive: true });
    await writeFile(localFile, bytes);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const detach = { ...prop, parentKeys: undefined, parentAttachment: undefined, parentLayerId: undefined, parentSpaceOffset: undefined };
    const left = { ...shot, name: '漏接落地', durationMs: 1000, audioClips: [], dialogues: [], timelineEvents: [], backgroundLayerId: null,
      layers: [actor, { ...detach, x: ground.x, y: ground.y }, { ...ground, source: { kind: 'asset' as const, assetId: IDS.assetChar2 } }] };
    const rightActor = { ...actor, id: randomUUID(), shotMotion: undefined }, rightProp = { ...detach, id: randomUUID() };
    const right = { ...left, id: randomUUID(), name: '抱着站定', layers: [rightActor, rightProp] };
    const sequenceId = randomUUID(), outgoingOccurrenceId = randomUUID(), incomingOccurrenceId = randomUUID(), sourceId = randomUUID();
    const input = { sequenceId, outgoingOccurrenceId, incomingOccurrenceId, sourceId, outcomeLabel: '故意漏接',
      outgoingPropId: prop.id, incomingPropId: rightProp.id, landingFrame: 14,
      ground: { layerId: ground.id, markId: fixture.input.supports[0]!.markId },
      incomingHand: { actorLayerId: rightActor.id, handBoneId: fixture.input.grip.handBoneId, gripMarkId: fixture.input.grip.markId },
      outgoingHand: { actorLayerId: actor.id, handBoneId: fixture.input.grip.handBoneId, gripMarkId: fixture.input.grip.markId },
    };
    const frames = [{ id: outgoingOccurrenceId, shotId: left.id, sourceInMs: 0, sourceOutMs: 1000 },
      { id: incomingOccurrenceId, shotId: right.id, sourceInMs: 0, sourceOutMs: 1000 }];
    const at = { chapter: '1', start: 1, end: 1 };
    const baseline = ProjectSchema.parse({ ...fixture.project, id: created.project.id, shots: [left, right],
      assets: fixture.project.assets.map(row => row.id === assetId ? { ...row, sha256: sha } : row),
      editorialSequences: [{ id: sequenceId, name: '切镜两场', occurrences: frames }],
      genesisScriptSources: [{ id: sourceId, name: '片段', shots: [{ shotId: left.id, scriptName: 'A', name: left.name,
        durationMs: 1000, stagingIntent: '原文保留漏接', layerIds: left.layers.map(layer => layer.id), dialogues: [], performances: [] }],
      adaptation: { workId: randomUUID(), title: '片段', version: '1', readThrough: at, excerpts: [{ key: 'line', at, text: '物件漏接落地。' }],
        links: [{ block: 1, sourceKeys: ['line'], action: 'keep', reason: '保留结果',
          actionOutcome: { label: input.outcomeLabel, original: 'miss', candidate: 'miss', mustKeep: true } }] },
      adaptationBindings: [{ index: 0, shotId: left.id }] }],
    });
    const layers = new LayerService();
    const target = { target: { kind: 'character-part' as const, partId: handPartId }, depthMode: 'preserve' as const };
    const wrist = (project: Project, shotId: string, layerId: string) => {
      const contents = project.shots.find(row => row.id === shotId)!;
      const native = evaluateShotAtTime(contents, 0, project).layers.find(row => row.id === layerId)!;
      const bone = native.characterBonePose!.find(row => row.boneId === fixture.input.grip.handBoneId)!.world;
      const center = createCharacterPartAnimationClip(project, shotId, layerId).adaptiveBasis.fixedCharacterCenter;
      return pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(native, center), { x: bone.tx, y: bone.ty });
    };
    const native = withClip(baseline, right.id, rightActor.id);
    const rightFitted = layers.updatePosition(native, right.id, rightProp.id, wrist(native, right.id, rightActor.id));
    const grounded = layers.setParentKey(rightFitted, right.id, rightProp.id, 0, rightActor.id, target);
    const run = (project: Project, edits: Partial<typeof input> = {}) => {
      editor.open(root, project);
      const saved = editor.getSnapshot()!;
      const sessionId = randomUUID();
      const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000,
        command: { name: 'editorial.sequence', session: { projectId: project.id, sessionId, instanceId: editor.getProjectInstanceId() },
          action: { kind: 'pickup.inspect', expectedRevision: saved.revision, input: { ...input, ...edits } } },
      }), () => { throw new Error('inspection must not start playback'); });
      expect(editor.getSnapshot()).toBe(saved);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      return result;
    };
    expect(run(grounded)).toMatchObject({ ok: true, data: { status: 'candidate-only',
      reason: expect.stringContaining('此前未核到') } });
    const movingFloor = new LayerMotionService().applyStagedPositionSamples(grounded, { shotId: left.id, layerId: ground.id }, [
      { timeMs: frameTimeMs(12), point: { x: ground.x, y: ground.y + 40 } },
      { timeMs: frameTimeMs(13), point: { x: ground.x, y: ground.y + 20 } },
      { timeMs: frameTimeMs(14), point: { x: ground.x, y: ground.y } },
    ], false);
    expect(run(movingFloor)).toMatchObject({ ok: true, data: { status: 'candidate-only',
      reason: expect.stringContaining('此前未核到') } });
    const flight = new LayerMotionService().applyStagedPositionSamples(grounded, { shotId: left.id, layerId: prop.id }, [
      { timeMs: frameTimeMs(11), point: { x: ground.x, y: ground.y - 60 } },
      { timeMs: frameTimeMs(12), point: { x: ground.x, y: ground.y - 40 } },
      { timeMs: frameTimeMs(13), point: { x: ground.x, y: ground.y - 20 } },
      { timeMs: frameTimeMs(14), point: { x: ground.x, y: ground.y } },
    ], false);
    await projects.save(root, flight);
    const file = await readFile(path.join(root, 'project.json'));
    const reopened = (await projects.openReadOnly(root)).project;
    expect(run(reopened)).toMatchObject({ ok: true, data: { changed: false, status: 'missing-pickup',
      outcome: { outcome: 'miss', basis: 'authored-outcome-only' }, assetId,
      evidence: { assetBasis: 'same-registered-project-asset', assetBytesVerified: false, poseBasis: 'native-model-samples',
        approach: [{ aboveMarkerPx: 40 }, { aboveMarkerPx: 20 }] },
      incomingHeld: { basis: 'single-native-model-sample' } } });
    expect(run(reopened, { outcomeLabel: '误改成接住' })).toMatchObject({ ok: true, data: { status: 'candidate-only' } });
    const cutLocked = ProjectSchema.parse({ ...reopened, editorialSequences: [{ ...reopened.editorialSequences![0],
      occurrences: [frames[0], { ...frames[1], transitionIn: { kind: 'cut', durationMs: 0, preserveTiming: true } }] }] });
    expect(run(cutLocked)).toMatchObject({ ok: true, data: { status: 'candidate-only', reason: expect.stringContaining('锁定') } });
    const changeProp = (change: (row: Layer) => Layer) => ProjectSchema.parse({ ...reopened, shots: reopened.shots.map(shot => shot.id !== right.id
      ? shot : { ...shot, layers: shot.layers.map(layer => layer.id === rightProp.id ? change(layer) : layer) }) });
    expect(run(changeProp(row => ({ ...row, source: { kind: 'asset', assetId: IDS.assetChar2 } })))).toMatchObject({
      ok: true, data: { status: 'candidate-only', reason: expect.stringContaining('同一有登记摘要的项目素材') },
    });
    const hidePalm = (project: Project, shotId: string, actorId: string) => ProjectSchema.parse({ ...project,
      shots: project.shots.map(shot => shot.id !== shotId ? shot : { ...shot, layers: shot.layers.map(layer =>
        layer.id !== actorId ? layer : {
          ...layer, characterPartOverrides: { ...layer.characterPartOverrides, [handPartId]: { visible: false } },
        }) }),
    });
    const hiddenIncoming = hidePalm(reopened, right.id, rightActor.id);
    expect(wrist(hiddenIncoming, right.id, rightActor.id)).toEqual(wrist(reopened, right.id, rightActor.id));
    expect(run(hiddenIncoming)).toMatchObject({ ok: true, data: { status: 'candidate-only',
      reason: expect.stringContaining('可见手掌') } });
    const pickup = frameTimeMs(17), lift = frameTimeMs(22);
    const startWrist = wrist(reopened, left.id, actor.id);
    const reach = new LayerMotionService().applyStagedPositionSamples(reopened, { shotId: left.id, layerId: actor.id }, [
      { timeMs: frameTimeMs(14), point: { x: actor.x + ground.x - startWrist.x, y: actor.y + ground.y - startWrist.y } },
      { timeMs: pickup, point: { x: actor.x + ground.x - startWrist.x, y: actor.y + ground.y - startWrist.y } },
      { timeMs: lift, point: { x: actor.x, y: actor.y } },
    ], false);
    const already = layers.setParentKey(reach, left.id, prop.id, pickup, actor.id, target);
    expect(run(already)).toMatchObject({ ok: true, data: { status: 'already-authored', pickupAtMs: pickup,
      pickupEvidence: { basis: 'authored-attachment-and-lift-endpoints', continuousGripVerified: false } } });
    expect(run(hidePalm(already, left.id, actor.id))).toMatchObject({ ok: true, data: {
      status: 'candidate-only', reason: expect.stringContaining('核对现有过渡及手掌'),
    } });
    const repeated = randomUUID();
    const authoredReach = new LayerMotionService().applyStagedPositionSamples(reopened, { shotId: left.id, layerId: actor.id }, [
      { timeMs: frameTimeMs(16), point: { x: actor.x, y: actor.y } },
      { timeMs: pickup, point: { x: actor.x + ground.x - startWrist.x, y: actor.y + ground.y - startWrist.y } },
      { timeMs: lift, point: { x: actor.x, y: actor.y } },
    ], false);
    const reusedSource = ProjectSchema.parse({ ...authoredReach, editorialSequences: [{ ...authoredReach.editorialSequences![0],
      occurrences: [...frames, { ...frames[0], id: repeated }] }] });
    const runCompare = (project: Project, preview?: 'original' | 'proposal', expectedOffset = 0, pickupFrame = 17) => {
      editor.open(root, project);
      const before = editor.getSnapshot()!;
      const sessionId = randomUUID();
      const show = vi.fn<Parameters<typeof executeDesktopAutomation>[1]>(() => true);
      const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000,
        command: { name: 'editorial.sequence', session: { projectId: project.id, sessionId, instanceId: editor.getProjectInstanceId() },
          action: { kind: 'pickup.compare', expectedRevision: before.revision + expectedOffset,
            input: { ...input, pickupFrame }, preview } },
      }), show);
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      if (show.mock.calls.length) expect(show.mock.calls[0]?.[3]?.readOnlySource).toBe(before.project);
      return { result, show };
    };
    const baselineComparison = runCompare(reusedSource, 'original');
    expect(baselineComparison.result).toMatchObject({ ok: true, data: {
      status: 'pickup-comparison', changed: false, applied: false, landingMs: frameTimeMs(14), pickupAtMs: pickup,
      cutMs: 1000, outcome: { outcome: 'miss' }, previewed: true,
    } });
    const basePreview = baselineComparison.show.mock.calls[0]!;
    expect(basePreview[3]).toMatchObject({ startTimeMs: frameTimeMs(12) });
    expect(editorialClock(basePreview[0]).spans.map(span => span.occurrence?.takeId)).toEqual([undefined, undefined, undefined]);

    const trial = runCompare(reusedSource, 'proposal');
    expect(trial.result).toMatchObject({ ok: true, data: { status: 'pickup-comparison', changed: false,
      previewed: true, sourceShotUnchanged: true, nativeModelOnly: true } });
    const proposal = trial.show.mock.calls[0]!;
    expect(proposal.slice(1, 3)).toEqual([left.id, 'project']);
    expect(proposal[3]).toMatchObject({ startTimeMs: frameTimeMs(12) });
    const transient = proposal[0];
    expect(transient.shots).toEqual(reusedSource.shots);
    expect(transient.genesisScriptSources).toEqual(reusedSource.genesisScriptSources);
    const clock = editorialClock(transient);
    expect(clock.spans.map(span => [span.occurrence?.id, span.startMs, span.endMs])).toEqual([
      [outgoingOccurrenceId, 0, 1000], [incomingOccurrenceId, 1000, 2000], [repeated, 2000, 3000],
    ]);
    const held = clock.spans[0]!.shot.layers.find(row => row.id === prop.id)!;
    expect(resolveLayerParentBindingAtTime(held, frameTimeMs(14)).parentLayerId).toBeUndefined();
    expect(resolveLayerParentBindingAtTime(held, pickup).parentLayerId).toBe(actor.id);
    expect(resolveLayerParentBindingAtTime(held, 999).parentLayerId).toBe(actor.id);
    expect(clock.spans[1]!.shot).toEqual(reusedSource.shots[1]);
    expect(clock.spans[2]!.shot).toEqual(reusedSource.shots[0]);

    const noPlayback = runCompare(reusedSource);
    expect(noPlayback.result).toMatchObject({ ok: true, data: { status: 'pickup-comparison', previewed: false } });
    expect(noPlayback.show).not.toHaveBeenCalled();
    const stale = runCompare(reusedSource, 'proposal', 1);
    expect(stale.result).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(stale.show).not.toHaveBeenCalled();
    for (const blockedProject of [reopened, cutLocked, hidePalm(reusedSource, right.id, rightActor.id),
      hidePalm(reusedSource, left.id, actor.id)]) {
      const blocked = runCompare(blockedProject, 'proposal');
      expect(blocked.result).toMatchObject({ ok: true, data: { status: 'candidate-only' } });
      expect(blocked.show).not.toHaveBeenCalled();
    }
    // A native endpoint still exists at 1000 ms, but the preceding frame
    // is the last delivered picture from the outgoing occurrence.
    const latePickupFrame = 23;
    const latePickup = frameTimeMs(latePickupFrame);
    const lateLift = frameTimeMs(24);
    const leftHandAtGround = { x: actor.x + ground.x - startWrist.x, y: actor.y + ground.y - startWrist.y };
    const lateReach = new LayerMotionService().applyStagedPositionSamples(reopened, { shotId: left.id, layerId: actor.id }, [
      { timeMs: frameTimeMs(22), point: { x: actor.x, y: actor.y } },
      { timeMs: latePickup, point: leftHandAtGround },
      { timeMs: lateLift, point: { x: actor.x, y: actor.y } },
    ], false);
    const lateAuthored = layers.setParentKey(lateReach, left.id, prop.id, latePickup, actor.id, target);
    const directCut = { ...lateAuthored, activeEditorialSequenceId: sequenceId };
    expect(mapProjectTime(directCut, exportFrameTimeMs(23))).toMatchObject({ occurrenceId: outgoingOccurrenceId, shotLocalTimeMs: 958 });
    expect(mapProjectTime(directCut, exportFrameTimeMs(24))).toMatchObject({ occurrenceId: incomingOccurrenceId, shotLocalTimeMs: 0 });
    expect(run(lateAuthored)).toMatchObject({ ok: true, data: { status: 'candidate-only' } });
    const beyondCut = runCompare(lateReach, 'proposal', 0, latePickupFrame);
    expect(beyondCut.result).toMatchObject({ ok: true, data: { status: 'candidate-only' } });
    expect(beyondCut.show).not.toHaveBeenCalled();
    const spedUp = ProjectSchema.parse({ ...lateAuthored, editorialSequences: [
      { ...lateAuthored.editorialSequences![0], occurrences: [{ ...frames[0], rate: 2 }, frames[1]] },
    ] });
    expect(run(spedUp)).toMatchObject({ ok: true, data: { status: 'candidate-only', reason: expect.stringContaining('变速') } });
    const retimed = runCompare(spedUp, 'proposal', 0, latePickupFrame);
    expect(retimed.result).toMatchObject({ ok: true, data: { status: 'candidate-only' } });
    expect(retimed.show).not.toHaveBeenCalled();

    expect(trial.result).toMatchObject({ ok: true, data: { heldUntilFrame: 23, outgoingLastSourceMs: 958 } });
    const previouslyPicked = runCompare(already, 'proposal');
    expect(previouslyPicked.result).toMatchObject({ ok: true, data: { status: 'already-authored' } });
    expect(previouslyPicked.show).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, 'project.json'))).toEqual(file);
  } finally {
    editor.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
