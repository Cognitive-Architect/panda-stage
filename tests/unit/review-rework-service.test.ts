import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  evaluateShotAtTime,
  frameTimeMs,
  ProjectSchema,
  type Project,
} from '../../src/domain';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { editReviewMarks } from '../../src/domain/services/ReviewMarkService';
import { editArsenalNote, readArsenalNotes } from '../../src/domain/services/ArsenalNotes';
import { captureShotInputs } from '../../src/domain/services/ShotFinalService';
import { planEditorialCueRetime } from '../../src/domain/services/EditorialCueRetimeService';
import {
  parseReworkDelayFrames,
  planReviewDelayRework,
} from '../../src/domain/services/ReviewReworkService';
import { shotVisualCommon, visualManifest } from '../../src/main/services/export-visual-inputs';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

function buildDelayedBagProject() {
  const base = buildProject();
  const bagAssetId = randomUUID();
  const soundAssetId = randomUUID();
  const bagId = randomUUID();
  const adjacentShotId = randomUUID();
  const landingClipId = randomUUID();
  const shellCrackClipId = randomUUID();
  const musicClipId = randomUUID();
  const landFrame = 12;
  const landMs = frameTimeMs(landFrame); // 500 ms at 24 fps
  const delayedMs = frameTimeMs(landFrame + 3); // 625 ms (+125 ms)

  let project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: bagAssetId,
        kind: 'image',
        name: '袋子素材',
        relativePath: 'bag.png',
        mimeType: 'image/png',
        width: 240,
        height: 240,
        usage: 'uncategorized',
        keywords: [],
      },
      {
        id: soundAssetId,
        kind: 'audio',
        name: '音效素材',
        relativePath: 'fx.wav',
        mimeType: 'audio/wav',
        durationMs: 2_000,
        usage: 'uncategorized',
        keywords: [],
      },
    ],
    shots: [
      {
        ...base.shots[0]!,
        durationMs: 2_000,
        layers: [
          ...base.shots[0]!.layers,
          {
            id: bagId,
            name: '袋子',
            source: { kind: 'asset', assetId: bagAssetId },
            anchor: 'center',
            x: 800,
            y: 500,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 2,
          },
        ],
        audioClips: [
          {
            id: landingClipId,
            assetId: soundAssetId,
            name: '落地声',
            role: 'sfx',
            startMs: landMs,
            endMs: landMs + 120,
            offsetMs: 0,
            volume: 1,
          },
          {
            id: shellCrackClipId,
            assetId: soundAssetId,
            name: '开壳声',
            role: 'sfx',
            startMs: 900,
            endMs: 1_050,
            offsetMs: 0,
            volume: 1,
          },
          {
            id: musicClipId,
            assetId: soundAssetId,
            name: '背景音乐',
            role: 'bgm',
            startMs: 0,
            endMs: 1_500,
            offsetMs: 0,
            volume: 0.6,
          },
        ],
      },
      {
        ...base.shots[0]!,
        id: adjacentShotId,
        name: '下一镜',
        durationMs: 1_200,
        layers: [base.shots[0]!.layers[0]!],
        audioClips: [],
      },
    ],
  });

  // Hand-tuned landing pose on the bag at frame 12 (offsetX: 64, offsetY: 112).
  const motion = new LayerMotionService();
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: bagId, timeMs: landMs },
    { 'transform.offsetX': 64, 'transform.offsetY': 112 },
  );

  // Bind the bag and its independent landing sound to a beat marker at frame 12.
  const marked = setEffectMarker(project, IDS.shot, { name: '袋子落地', timeMs: landMs });
  const bound = bindEffectCue(marked.project, IDS.shot, {
    name: '袋子落地节拍',
    driver: { kind: 'marker', id: marked.marker.id },
    sourceLayerId: bagId,
    layerIds: [bagId],
    eventIds: [],
    audioClipIds: [landingClipId],
  });

  // Add a review mark initially pointing at the frontmost layer, then re-bind to the occluded bag.
  let annotated = editReviewMarks(bound.project, IDS.shot, {
    action: 'add',
    tool: 'ellipse',
    points: [{ x: 760, y: 460 }, { x: 840, y: 540 }],
    timeMs: landMs,
    layerId: IDS.layerAsset,
  });
  const markId = annotated.shots[0]!.reviewMarks![0]!.id;
  annotated = editReviewMarks(annotated, IDS.shot, {
    action: 'target',
    id: markId,
    layerId: bagId,
  });
  annotated = editReviewMarks(annotated, IDS.shot, {
    action: 'text',
    id: markId,
    text: '被遮挡的袋子晚三帧落地',
  });

  return {
    project: annotated,
    markId,
    bagId,
    cueId: bound.cue.id,
    markerId: marked.marker.id,
    landingClipId,
    shellCrackClipId,
    musicClipId,
    adjacentShotId,
    landMs,
    delayedMs,
  };
}

it('parses Chinese and numeric rework delay instructions without guessing', () => {
  expect(parseReworkDelayFrames('被遮挡的袋子晚三帧落地')).toBe(3);
  expect(parseReworkDelayFrames('袋子晚 3 帧')).toBe(3);
  expect(parseReworkDelayFrames('延后十二帧')).toBe(12);
  expect(parseReworkDelayFrames('提前两帧落地')).toBe(-2);
  expect(parseReworkDelayFrames('稍微调一下亮度和颜色')).toBeNull();
});

it('plans a 3-frame (125 ms) delayed landing preserving shell crack sound, music, adjacent shot, and manual landing coordinates', () => {
  const fixture = buildDelayedBagProject();
  const plan = planReviewDelayRework(fixture.project, {
    shotId: IDS.shot,
    markId: fixture.markId,
  });

  expect(plan.conflicts).toEqual([]);
  expect(plan.status).toBe('ready');
  expect(plan.deltaFrames).toBe(3);
  expect(plan.deltaMs).toBe(125);
  expect(plan.fromMs).toBe(fixture.landMs);
  expect(plan.toMs).toBe(fixture.delayedMs);
  expect(plan.layerId).toBe(fixture.bagId);
  expect(plan.cueId).toBe(fixture.cueId);
  expect(plan.suggestedCommand).toEqual({
    name: 'effects.retime',
    shotId: IDS.shot,
    cueId: fixture.cueId,
    targetTimeMs: fixture.delayedMs,
  });
  expect(plan.adjacentContext.projectPreviewStartMs).toBe(plan.adjacentContext.previewWindow.startMs);

  // Moving items explicitly list bag motion and independent landing sound.
  expect(plan.moving.some((item) => item.kind === 'layer' && item.id === fixture.bagId)).toBe(true);
  expect(plan.moving.some((item) => item.kind === 'audio' && item.id === fixture.landingClipId &&
    item.beforeMs === fixture.landMs && item.afterMs === fixture.delayedMs)).toBe(true);

  // Preserved items explicitly name shell crack sound, music, adjacent shot, and manual landing position.
  expect(plan.preserved.some((item) => item.kind === 'audio' && item.id === fixture.shellCrackClipId)).toBe(true);
  expect(plan.preserved.some((item) => item.kind === 'music' && item.id === fixture.musicClipId)).toBe(true);
  expect(plan.preserved.some((item) => item.kind === 'adjacent-shot' && item.id === fixture.adjacentShotId)).toBe(true);
  expect(plan.preserved.some((item) => item.kind === 'manual-position' && item.id === fixture.bagId)).toBe(true);

  // Check drafted candidate keeps hand-tuned coordinates at delayed frame (x: 800+64, y: 500+112).
  const shot = plan.project.shots.find((row) => row.id === IDS.shot)!;
  const pose = evaluateShotAtTime(shot, fixture.delayedMs, plan.project).layers.find(
    (row) => row.id === fixture.bagId,
  )!;
  expect(pose.x).toBe(864);
  expect(pose.y).toBe(612);

  // Unrelated sounds and adjacent shots remain byte-identical.
  expect(shot.audioClips.find((clip) => clip.id === fixture.shellCrackClipId)?.startMs).toBe(900);
  expect(shot.audioClips.find((clip) => clip.id === fixture.musicClipId)?.startMs).toBe(0);
  expect(plan.project.shots.find((row) => row.id === fixture.adjacentShotId))
    .toEqual(fixture.project.shots.find((row) => row.id === fixture.adjacentShotId));

  // Original project is never mutated during planning.
  expect(fixture.project.shots[0]!.audioClips.find((clip) => clip.id === fixture.landingClipId)?.startMs)
    .toBe(fixture.landMs);
});

it('reports the specific conflicting operation and offers independent continuations without mutating the project', () => {
  const fixture = buildDelayedBagProject();
  // Move the landing sound to collide with a locked shot boundary (duration - 50 ms)
  // so shifting the cue by +3 frames (125 ms) conflicts on the sound clip while the bag motion can still move!
  const tight = ProjectSchema.parse({
    ...fixture.project,
    shots: fixture.project.shots.map((shot) =>
      shot.id !== IDS.shot
        ? shot
        : {
            ...shot,
            audioClips: shot.audioClips.map((clip) =>
              clip.id === fixture.landingClipId
                ? { ...clip, startMs: shot.durationMs - 100, endMs: shot.durationMs - 20 }
                : clip,
            ),
          },
    ),
  });

  const plan = planReviewDelayRework(tight, {
    shotId: IDS.shot,
    markId: fixture.markId,
  });

  expect(plan.status).toBe('partial-conflict');
  expect(plan.conflicts.length).toBeGreaterThan(0);
  expect(plan.conflicts[0]!.actionLabel).toBeTruthy();
  expect(plan.conflicts[0]!.actionLabel).not.toMatch(/effects\.retime|editorial\.cue-retime/);
  expect(plan.conflicts[0]!.scope).toBe('cue');
  expect(plan.independentOptions.length).toBeGreaterThan(0);
  const lockOption = plan.independentOptions.find((option) => option.audioPolicy?.some((p) => p.clipId === fixture.landingClipId && p.mode === 'lock'))!;
  expect(lockOption).toBeDefined();
  const audioOnlyOption = plan.independentOptions.find((option) => option.standaloneAudioMove?.clipId === fixture.landingClipId);
  expect(audioOnlyOption).toBeUndefined(); // Moving past shot duration is blocked too.

  // Picking the lock option records the sound under preserved as locked-audio.
  const lockedPlan = planReviewDelayRework(tight, {
    shotId: IDS.shot,
    markId: fixture.markId,
    audioPolicy: lockOption.audioPolicy,
  });
  expect(lockedPlan.status).toBe('ready');
  expect(lockedPlan.preserved.some((item) => item.kind === 'locked-audio' && item.id === fixture.landingClipId)).toBe(true);
  // Input project untouched.
  expect(tight.shots[0]!.timelineMarkers?.[0]?.timeMs).toBe(fixture.landMs);
});

it('handles standaloneAudioMove on both source shots and occurrence-scoped marks without mutating the source shot', () => {
  const fixture = buildDelayedBagProject();
  const targetStartMs = fixture.landMs + 125;
  const sourcePlan = planReviewDelayRework(fixture.project, {
    shotId: IDS.shot,
    markId: fixture.markId,
    standaloneAudioMove: { clipId: fixture.landingClipId, startMs: targetStartMs },
  });
  expect(sourcePlan.status).toBe('ready');
  expect(sourcePlan.deltaMs).toBe(125);
  expect(sourcePlan.moving).toEqual([
    expect.objectContaining({ kind: 'audio', id: fixture.landingClipId, beforeMs: fixture.landMs, afterMs: targetStartMs }),
  ]);
  expect(sourcePlan.preserved.some((item) => item.kind === 'audio' && item.id === fixture.shellCrackClipId)).toBe(true);
  expect(sourcePlan.suggestedCommand).toEqual({
    name: 'audio.edit',
    shotId: IDS.shot,
    clipId: fixture.landingClipId,
    startMs: targetStartMs,
  });

  // Occurrence-scoped standalone move forks a take and leaves source shot untouched.
  const sequenceId = randomUUID();
  const occ1 = randomUUID();
  const occ2 = randomUUID();
  const withSequence = ProjectSchema.parse({
    ...fixture.project,
    activeEditorialSequenceId: sequenceId,
    editorialSequences: [{
      id: sequenceId,
      name: '两次出场',
      occurrences: [
        { id: occ1, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_500 },
        { id: occ2, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_500 },
      ],
    }],
    shots: fixture.project.shots.map((shot) =>
      shot.id !== IDS.shot ? shot : {
        ...shot,
        reviewMarks: shot.reviewMarks?.map((mark) =>
          mark.id === fixture.markId ? { ...mark, occurrence: { sequenceId, occurrenceId: occ2 } } : mark,
        ),
      },
    ),
  });
  const occPlan = planReviewDelayRework(withSequence, {
    shotId: IDS.shot,
    markId: fixture.markId,
    standaloneAudioMove: { clipId: fixture.landingClipId, startMs: targetStartMs },
  });
  expect(occPlan.status).toBe('ready');
  expect(occPlan.takeId).toBeTruthy();
  expect(occPlan.adjacentContext.projectPreviewStartMs).toBe(1_500 + occPlan.adjacentContext.previewWindow.startMs);
  expect(occPlan.project.shots[0]).toEqual(withSequence.shots[0]);
  expect(occPlan.project.editorialSequences![0]!.occurrences[0]!.takeId).toBeUndefined();
  expect(occPlan.project.editorialSequences![0]!.occurrences[1]!.takeId).toBe(occPlan.takeId);
});

it('rejects shifting a shotMotion key when its adjacent non-step segment crosses a transition overlap', () => {
  const fixture = buildDelayedBagProject();
  const sequenceId = randomUUID();
  const occLead = randomUUID();
  const occTarget = randomUUID();
  // Add a smooth linear anchor at frame 33 (1375 ms, inside outgoing dissolve overlap) and a dissolve transition out.
  let project = new LayerMotionService().applyKeys(
    fixture.project,
    { shotId: IDS.shot, layerId: fixture.bagId, timeMs: frameTimeMs(33) },
    { 'transform.offsetX': 180, 'transform.offsetY': 112 },
  );
  project = ProjectSchema.parse({
    ...project,
    activeEditorialSequenceId: sequenceId,
    editorialSequences: [{
      id: sequenceId,
      name: '带转场序列',
      occurrences: [
        { id: occTarget, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_500 },
        {
          id: occLead,
          shotId: fixture.adjacentShotId,
          sourceInMs: 0,
          sourceOutMs: 800,
          transitionIn: { kind: 'dissolve', durationMs: 400 },
        },
      ],
    }],
  });
  expect(() =>
    planEditorialCueRetime(project, {
      sequenceId,
      occurrenceId: occTarget,
      cueId: fixture.cueId,
      deltaFrames: 3,
    }),
  ).toThrow(/转场独占范围/);
});

it('invalidates only the retimed shot visual manifest inputs so adjacent shots stay reusable', () => {
  const fixture = buildDelayedBagProject();
  const plan = planReviewDelayRework(fixture.project, {
    shotId: IDS.shot,
    markId: fixture.markId,
  });
  expect(plan.status).toBe('ready');

  const sha = 'a'.repeat(64);
  const mediaManifest = fixture.project.assets
    .filter((asset) => asset.kind === 'image')
    .map((asset) => ({
      assetId: asset.id,
      kind: 'image' as const,
      mimeType: asset.mimeType === 'image/jpeg' ? ('image/jpeg' as const) : ('image/png' as const),
      sha256: sha,
    }));
  const makeCandidate = (project: Project) => ({
    dirtyAtCapture: false,
    projectRoot: 'D:/mock/bag-delay.pandastage',
    projectId: project.id,
    mediaManifest,
    cameraMode: 'static' as const,
    project,
  }) as Parameters<typeof visualManifest>[0];

  const beforeCand = makeCandidate(fixture.project);
  const afterCand = makeCandidate(plan.project);
  const beforeManifest = visualManifest(beforeCand, fixture.project.shots);
  const afterManifest = visualManifest(afterCand, plan.project.shots);
  expect('reason' in beforeManifest).toBe(false);
  expect('reason' in afterManifest).toBe(false);
  if ('reason' in beforeManifest || 'reason' in afterManifest) return;

  // Retimed shot's visual entry changes; adjacent shot stays identical and keeps the same per-shot common hash.
  expect(beforeManifest.visualShots[0]).not.toEqual(afterManifest.visualShots[0]);
  expect(beforeManifest.visualShots[1]).toEqual(afterManifest.visualShots[1]);
  expect(shotVisualCommon(beforeCand, beforeManifest, fixture.project.shots[1]!))
    .toBe(shotVisualCommon(afterCand, afterManifest, plan.project.shots[1]!));
});

it('isolates an occurrence-scoped review mark so only the annotated replay shifts', () => {
  const fixture = buildDelayedBagProject();
  const sequenceId = randomUUID();
  const occ1 = randomUUID();
  const occ2 = randomUUID();
  const withSequence = ProjectSchema.parse({
    ...fixture.project,
    activeEditorialSequenceId: sequenceId,
    editorialSequences: [
      {
        id: sequenceId,
        name: '两次出场',
        occurrences: [
          { id: occ1, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_500 },
          { id: occ2, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_500 },
        ],
      },
    ],
    shots: fixture.project.shots.map((shot) =>
      shot.id !== IDS.shot
        ? shot
        : {
            ...shot,
            reviewMarks: shot.reviewMarks?.map((mark) =>
              mark.id === fixture.markId ? { ...mark, occurrence: { sequenceId, occurrenceId: occ2 } } : mark,
            ),
          },
    ),
  });

  const plan = planReviewDelayRework(withSequence, {
    shotId: IDS.shot,
    markId: fixture.markId,
  });
  expect(plan.conflicts).toEqual([]);
  expect(plan.status).toBe('ready');
  expect(plan.deltaMs).toBe(125);
  expect(plan.occurrence?.occurrenceId).toBe(occ2);
  expect(plan.suggestedCommand).toEqual({
    name: 'editorial.cue-retime',
    sequenceId,
    occurrenceId: occ2,
    cueId: fixture.cueId,
    deltaFrames: 3,
  });
  expect(plan.adjacentContext.fullProjectPreview).toBe(true);
  expect(plan.adjacentContext.projectPreviewStartMs).toBe(1_500 + plan.adjacentContext.previewWindow.startMs);
  // Source shot stays untouched; only occurrence 2 gets a forked take.
  expect(plan.project.shots.find((row) => row.id === IDS.shot)).toEqual(
    withSequence.shots.find((row) => row.id === IDS.shot),
  );
  const seq = plan.project.editorialSequences![0]!;
  expect(seq.occurrences[0]!.takeId).toBeUndefined();
  expect(seq.occurrences[1]!.takeId).toBe(plan.takeId);
});

it('supports preview without writes, single undo/redo, save, and reopen through review.rework automation commands', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-review-rework-'));
  const root = path.join(dir, 'bag-delay.pandastage');
  try {
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '袋子返工' });
    const fixture = buildDelayedBagProject();
    const project = ProjectSchema.parse({ ...fixture.project, id: created.id });
    editorProjectStore.open(root, project);
    const initialSnapshot = editorProjectStore.getSnapshot()!;
    const sessionId = randomUUID();
    const call = (name: 'review.rework.plan' | 'review.rework.apply', expectedRevision = editorProjectStore.getSnapshot()!.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test',
        requestId: randomUUID(),
        deadlineMs: Date.now() + 5_000,
        sessionId,
        command: {
          name,
          session: { sessionId, projectId: created.id, instanceId: editorProjectStore.getProjectInstanceId() },
          expectedRevision,
          shotId: IDS.shot,
          markId: fixture.markId,
        },
      }), () => false);

    // Preview does not write or dirty history.
    const planned = call('review.rework.plan');
    expect(planned).toMatchObject({ ok: true, data: { status: 'ready', deltaFrames: 3, deltaMs: 125 } });
    expect(editorProjectStore.getSnapshot()).toBe(initialSnapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    // Apply writes exactly one history entry and updates only the bag beat & landing sound.
    const applied = call('review.rework.apply');
    expect(applied).toMatchObject({ ok: true, data: { status: 'ready', changed: true, deltaMs: 125 } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(call('review.rework.apply', initialSnapshot.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });

    const verifyUpdated = (target: Project) => {
      const shot = target.shots.find((row) => row.id === IDS.shot)!;
      expect(shot.audioClips.find((c) => c.id === fixture.landingClipId)?.startMs).toBe(fixture.delayedMs);
      expect(shot.audioClips.find((c) => c.id === fixture.shellCrackClipId)?.startMs).toBe(900);
      expect(shot.audioClips.find((c) => c.id === fixture.musicClipId)?.startMs).toBe(0);
      const bagPose = evaluateShotAtTime(shot, fixture.delayedMs, target).layers.find((l) => l.id === fixture.bagId)!;
      expect(bagPose.x).toBe(864);
      expect(bagPose.y).toBe(612);
    };
    verifyUpdated(editorProjectStore.getSnapshot()!.project);

    // Undo restores cleanly; Redo re-applies cleanly.
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips.find((c) => c.id === fixture.landingClipId)?.startMs)
      .toBe(fixture.landMs);
    expect(editorProjectStore.redo()).toBe(true);
    verifyUpdated(editorProjectStore.getSnapshot()!.project);

    // Save + reopen preserves the exact change.
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    verifyUpdated((await projects.openReadOnly(root)).project);
  } finally {
    editorProjectStore.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

it('creates a director mark from a live pick in one undo step and feeds it to rework', async () => {
  const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
  const f = buildDelayedBagProject();
  const project = { ...f.project, shots: f.project.shots.map(shot => ({ ...shot, reviewMarks: undefined })) };
  editorProjectStore.open('director.pandastage', project);
  try {
    const sessionId = randomUUID();
    const shotId = IDS.shot;
    const result = queryDesktopProject(sessionId, { kind: 'object', shotId, layerId: f.bagId, timeMs: 500 });
    if (!result.ok) throw new Error(result.message);
    const { pickToken } = (result.data.object as { pick: { pickToken: Record<string, unknown> } }).pick;
    const call = (fields: Record<string, unknown>) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { shotId, session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId() },
        expectedRevision: editorProjectStore.getSnapshot()!.revision, ...fields },
    }), () => false);
    const command = { name: 'review.mark.create', text: '麻袋晚三帧落地', expectedPick: pickToken };
    expect(call({ ...command, expectedPick: { ...pickToken, instanceId: 999999 } })).toMatchObject({ ok: false });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const created = call(command);
    if (!created.ok) throw new Error(created.message);
    const markId = created.data.markId;
    const marks = () => editorProjectStore.getSnapshot()!.project.shots[0]!.reviewMarks;
    expect(marks()).toMatchObject([{ id: markId, timeMs: 500, text: command.text, target: { layerId: f.bagId } }]);
    expect(call({ name: 'review.rework.plan', markId })).toMatchObject({ ok: true, data: { status: 'ready', toMs: 625 } });
    expect(editorProjectStore.undo()).toBe(true);
    expect(marks()).toBeUndefined();
  } finally {
    editorProjectStore.clear();
  }
});

it('rejects standalone audio moves outside occurrence trim, unrelated clips, and mismatched explicit cueId', () => {
  const fixture = buildDelayedBagProject();
  const sequenceId = randomUUID();
  const occTrimmed = randomUUID();
  const trimmed = ProjectSchema.parse({
    ...fixture.project,
    activeEditorialSequenceId: sequenceId,
    editorialSequences: [{
      id: sequenceId,
      name: '短裁切',
      occurrences: [{ id: occTrimmed, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 625 }],
    }],
    shots: fixture.project.shots.map((shot) =>
      shot.id !== IDS.shot ? shot : {
        ...shot,
        reviewMarks: shot.reviewMarks?.map((mark) =>
          mark.id === fixture.markId ? { ...mark, occurrence: { sequenceId, occurrenceId: occTrimmed } } : mark,
        ),
      },
    ),
  });

  // Whole-cue delay pushes 500 ms -> 625 ms outside [0, 625); bogus standalone 625 ms option must NOT be offered.
  const trimmedPlan = planReviewDelayRework(trimmed, { shotId: IDS.shot, markId: fixture.markId });
  expect(trimmedPlan.status).not.toBe('ready');
  expect(trimmedPlan.independentOptions.some((opt) => opt.standaloneAudioMove?.clipId === fixture.landingClipId)).toBe(false);
  const directOutOfTrim = planReviewDelayRework(trimmed, {
    shotId: IDS.shot,
    markId: fixture.markId,
    standaloneAudioMove: { clipId: fixture.landingClipId, startMs: 625 },
  });
  expect(directOutOfTrim.status).toBe('blocked');
  expect(directOutOfTrim.conflicts[0]?.message).toContain('[0, 505]');

  // Unrelated shell crack sound and BGM cannot be moved via the annotated bag mark.
  const moveCrack = planReviewDelayRework(fixture.project, {
    shotId: IDS.shot,
    markId: fixture.markId,
    standaloneAudioMove: { clipId: fixture.shellCrackClipId, startMs: 1_025 },
  });
  expect(moveCrack.status).toBe('blocked');
  const moveMusic = planReviewDelayRework(fixture.project, {
    shotId: IDS.shot,
    markId: fixture.markId,
    standaloneAudioMove: { clipId: fixture.musicClipId, startMs: 125 },
  });
  expect(moveMusic.status).toBe('blocked');

  // Explicit cueId bound to a different layer must be rejected against the mark's target layer.
  const otherMarker = setEffectMarker(fixture.project, IDS.shot, { name: '其他图层节拍', timeMs: fixture.landMs });
  const otherBound = bindEffectCue(otherMarker.project, IDS.shot, {
    name: '其他图层节拍',
    driver: { kind: 'marker', id: otherMarker.marker.id },
    sourceLayerId: IDS.layerAsset,
    layerIds: [IDS.layerAsset],
    eventIds: [],
    audioClipIds: [fixture.shellCrackClipId],
  });
  const wrongCue = planReviewDelayRework(otherBound.project, {
    shotId: IDS.shot,
    markId: fixture.markId,
    cueId: otherBound.cue.id,
  });
  expect(wrongCue.status).toBe('blocked');
  expect(wrongCue.conflicts[0]?.message).toContain('不属于当前批注目标图层');
});

it('rejects a trimmed-out cue even when its delayed sound is still in the occurrence', () => {
  const f = buildDelayedBagProject();
  const location = { sequenceId: randomUUID(), occurrenceId: randomUUID() };
  const project = ProjectSchema.parse({
    ...f.project,
    activeEditorialSequenceId: location.sequenceId,
    editorialSequences: [{ id: location.sequenceId, name: '剪掉落地动作', occurrences: [
      { id: location.occurrenceId, shotId: IDS.shot, sourceInMs: 550, sourceOutMs: 1500 },
    ] }],
    shots: f.project.shots.map(shot => ({
      ...shot,
      audioClips: shot.audioClips.map(clip => clip.id === f.landingClipId
        ? { ...clip, startMs: 600, endMs: 720 } : clip),
    })),
  });
  const input = { shotId: IDS.shot, markId: f.markId, location };
  expect(planReviewDelayRework(project, input).independentOptions).toEqual([]);
  const direct = planReviewDelayRework(project, {
    ...input, standaloneAudioMove: { clipId: f.landingClipId, startMs: 725 },
  });
  expect(direct.status).toBe('blocked');
  expect(direct.project).toBe(project);
});

it.each([[2, 750], [0.5, 563]])('reports three editing frames when moving only the sound at %sx', (rate, startMs) => {
  const f = buildDelayedBagProject();
  const location = { sequenceId: randomUUID(), occurrenceId: randomUUID() };
  const project = ProjectSchema.parse({
    ...f.project,
    activeEditorialSequenceId: location.sequenceId,
    editorialSequences: [{ id: location.sequenceId, name: '变速出场', occurrences: [
      { id: location.occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000, rate },
    ] }],
  });
  const input = { shotId: IDS.shot, markId: f.markId, location };
  if (rate === 2) {
    expect(planReviewDelayRework(project, input)).toMatchObject({ status: 'ready', deltaFrames: 3, deltaMs: 125 });
  }
  const locked = { ...project, shots: project.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === f.bagId ? { ...layer, locked: true } : layer),
  })) };
  const option = planReviewDelayRework(locked, input).independentOptions.find(o => o.standaloneAudioMove);
  expect(option?.standaloneAudioMove).toEqual({ clipId: f.landingClipId, startMs });
  const receipt = planReviewDelayRework(locked, { ...input, standaloneAudioMove: option!.standaloneAudioMove });
  expect(receipt).toMatchObject({ status: 'ready', deltaFrames: 3, deltaMs: 125, fromMs: 500, toMs: startMs });
});

it('reports reachable bounds in both directions for a cue between frame boundaries', () => {
  const f = buildDelayedBagProject();
  const project = ProjectSchema.parse({
    ...f.project,
    shots: f.project.shots.map(shot => shot.id !== IDS.shot ? shot : {
      ...shot,
      timelineMarkers: shot.timelineMarkers?.map(marker => ({ ...marker, timeMs: 510 })),
      effectCues: shot.effectCues?.map(cue => ({ ...cue, lastDriverMs: 510 })),
      layers: shot.layers.map(layer => layer.id === f.bagId ? { ...layer, shotMotion: undefined } : layer),
      audioClips: shot.audioClips.map(clip => clip.id === f.landingClipId
        ? { ...clip, startMs: 510, endMs: 530 } : clip),
    }),
  });
  const move = (deltaFrames: number) => planReviewDelayRework(project, { shotId: IDS.shot, markId: f.markId, deltaFrames });
  expect(move(36).conflicts[0]?.message).toContain('最多可延后 35 帧至 1968 ms');
  expect(move(35)).toMatchObject({ status: 'ready', toMs: 1968 });
  expect(move(-13).conflicts[0]?.message).toContain('最多可提前 12 帧至 10 ms');
  expect(move(-12)).toMatchObject({ status: 'ready', toMs: 10 });
});

it('rejects out-of-range frame shifts and clamped standalone audio moves with feasible ranges', () => {
  const fixture = buildDelayedBagProject();
  // Remove bag motion track (keeping marker & sound) and ask for -15 frames from frame 12 (500 ms).
  const noMotion = ProjectSchema.parse({
    ...fixture.project,
    shots: fixture.project.shots.map((shot) =>
      shot.id !== IDS.shot ? shot : {
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === fixture.bagId ? { ...layer, shotMotion: undefined } : layer,
        ),
      },
    ),
  });
  const tooEarly = planReviewDelayRework(noMotion, {
    shotId: IDS.shot,
    markId: fixture.markId,
    deltaFrames: -15,
  });
  expect(tooEarly.status).toBe('blocked');
  expect(tooEarly.project).toBe(noMotion);
  expect(tooEarly.conflicts[0]?.message).toContain('最多可提前 12 帧至 0 ms');

  // Moving 120 ms landing clip in a 2000 ms shot to 1990 ms must reject rather than silently clamping to 1880 ms.
  const tooLateAudio = planReviewDelayRework(fixture.project, {
    shotId: IDS.shot,
    markId: fixture.markId,
    standaloneAudioMove: { clipId: fixture.landingClipId, startMs: 1_990 },
  });
  expect(tooLateAudio.status).toBe('blocked');
  expect(tooLateAudio.project).toBe(fixture.project);
  expect(tooLateAudio.conflicts[0]?.message).toContain('[0, 1880]');
});

it('blocks whole-cue adoption when parent motion shifts the landing point while keeping standalone audio move available', () => {
  const fixture = buildDelayedBagProject();
  const parentId = randomUUID();
  let withParent = ProjectSchema.parse({
    ...fixture.project,
    shots: fixture.project.shots.map((shot) =>
      shot.id !== IDS.shot ? shot : {
        ...shot,
        layers: [
          ...shot.layers.map((layer) =>
            layer.id === fixture.bagId
              ? { ...layer, parentLayerId: parentId, parentSpaceOffset: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } }
              : layer,
          ),
          {
            id: parentId,
            name: '移动父级',
            source: { kind: 'control' as const },
            anchor: 'center' as const,
            x: 0, y: 0, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, locked: false, zIndex: 1,
          },
        ],
      },
    ),
  });
  const motion = new LayerMotionService();
  withParent = motion.applyKeys(withParent, { shotId: IDS.shot, layerId: parentId, timeMs: 0 }, { 'transform.offsetX': 0 });
  withParent = motion.applyKeys(withParent, { shotId: IDS.shot, layerId: parentId, timeMs: frameTimeMs(24) }, { 'transform.offsetX': 240 });

  const plan = planReviewDelayRework(withParent, { shotId: IDS.shot, markId: fixture.markId });
  expect(plan.manualLandingPreserved).toBe(false);
  expect(plan.status).toBe('blocked');
  expect(plan.conflicts[0]?.independentAllowed).toBe(true);
  expect(plan.independentOptions.some((opt) => opt.standaloneAudioMove?.clipId === fixture.landingClipId)).toBe(true);
  expect(plan.independentOptions.every((opt) => Boolean(opt.standaloneAudioMove))).toBe(true);
});


it('records only an explicitly linked local repair on adoption of two actual cue edits, restores through Undo and save/reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-linked-rework-'));
  try {
    const root = path.join(dir, 'repair.pandastage');
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '修复场记' });
    const fixture = buildDelayedBagProject();
    const original = ProjectSchema.parse({ ...fixture.project, id: created.id });
    const note = editArsenalNote(original, IDS.shot, { kind: 'add', category: 'repair',
      text: '袋子落地穿插', layerId: fixture.bagId, timeMs: fixture.landMs }, 'director');
    const other = editArsenalNote(note.project, IDS.shot, { kind: 'add', category: 'repair',
      text: '无关问题', layerId: IDS.layerAsset, timeMs: fixture.landMs }, 'director');
    editorProjectStore.open(root, other.project);
    const sessionId = randomUUID();
    const call = (name: 'review.rework.plan' | 'review.rework.apply', fields: object = {}) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: created.id, instanceId: editorProjectStore.getProjectInstanceId() },
          expectedRevision: editorProjectStore.getSnapshot()!.revision, shotId: IDS.shot, markId: fixture.markId,
          deltaFrames: 1, repairNoteId: note.value, ...fields },
      }), () => true);
    const base = editorProjectStore.getSnapshot()!;
    expect(call('review.rework.plan')).toMatchObject({ ok:true, data: { repairRecording:'on-adoption' } });
    expect(call('review.rework.apply', { repairNoteId: other.value })).toMatchObject({ ok:false });
    expect(call('review.rework.apply', { deltaFrames: 240 })).toMatchObject({ ok:false });
    expect(editorProjectStore.getSnapshot()).toBe(base);

    const first = call('review.rework.apply');
    expect(first).toMatchObject({ok:true,data:{repairNoteId:note.value,pictureEvidence:'locator-only'}});
    const firstSaved=editorProjectStore.getSnapshot()!.project;
    const firstRepair=firstSaved.arsenalNotes![0]!.repairHistory![0]!;
    expect(firstRepair.before).toEqual(captureShotInputs(base.project,base.project.shots[0]!));
    expect(firstRepair.after).toEqual(captureShotInputs(firstSaved,firstSaved.shots[0]!));
    expect(firstRepair.nativeRework).toMatchObject({kind:'source-cue-retime',markId:fixture.markId,layerId:fixture.bagId,
      fromMs:fixture.landMs,toMs:frameTimeMs(13),pictureEvidence:'locator-only'});
    expect(firstRepair.outcome).toBe('unverified');
    expect(firstSaved.arsenalNotes![1]).toEqual(other.project.arsenalNotes![1]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const second = call('review.rework.apply');
    expect(second).toMatchObject({ok:true,data:{repairAttemptId:expect.any(String)}});
    const secondSaved=editorProjectStore.getSnapshot()!.project;
    const [a,b]=secondSaved.arsenalNotes![0]!.repairHistory!;
    expect(b!.before).toEqual(a!.after);
    expect(b!.nativeRework).toMatchObject({fromMs:frameTimeMs(13),toMs:frameTimeMs(14)});
    expect(secondSaved.shots[1]).toEqual(base.project.shots[1]);
    expect(secondSaved.shots[0]!.audioClips.find(c=>c.id===fixture.shellCrackClipId)?.startMs).toBe(900);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toEqual(firstSaved.arsenalNotes);
    expect(editorProjectStore.redo()).toBe(true);
    await projects.save(root,editorProjectStore.getSnapshot()!.project);
    const reopened=(await projects.openReadOnly(root)).project;
    expect(reopened.arsenalNotes).toEqual(secondSaved.arsenalNotes);
    expect(readArsenalNotes(reopened,reopened.shots[0]!)[0]!.repairHistory?.map(row=>row.currentInputs)).toEqual([false,true]);
    expect(()=>editArsenalNote(reopened,IDS.shot,{kind:'judge-repair',id:note.value,attemptId:a!.id,outcome:'director-confirmed'},'director')).toThrow();
    expect(()=>editArsenalNote(reopened,IDS.shot,{kind:'judge-repair',id:note.value,attemptId:b!.id,outcome:'director-confirmed'},'agent')).toThrow();
    const judged=editArsenalNote(reopened,IDS.shot,{kind:'judge-repair',id:note.value,attemptId:b!.id,outcome:'director-confirmed',comment:'原速回看后确认'},'director').project;
    expect(judged.arsenalNotes![0]!.repairHistory![1]).toMatchObject({outcome:'unverified',judgment:{source:'director',outcome:'director-confirmed'}});
    expect(judged.shots).toEqual(reopened.shots);
  } finally { editorProjectStore.clear(); await rm(dir,{recursive:true,force:true}); }
});
