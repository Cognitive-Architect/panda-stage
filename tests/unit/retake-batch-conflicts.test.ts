import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DialogueService,
  ProjectSchema,
  ShotService,
  type MouthPoseSet,
  type Project,
  type RecordingSteps,
} from '../../src/domain';
import { MOUTH_POSE_RULE_VERSION } from '../../src/domain/services/MouthPoseRuleService';
import {
  planRetakeBatch,
  applyRetakeBatch,
  detectManualMouthCollisions,
} from '../../src/domain/services/RetakeBatchService';
import { prepareEpisodeAudio } from '../../src/renderer/shell/desktopAutomationEpisode';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => { store.clear(); vi.unstubAllGlobals(); });

function makePoseSet(): MouthPoseSet {
  const restId = 'f1000000-0000-4000-8000-000000000001';
  const openId = 'f1000000-0000-4000-8000-000000000002';
  const wideId = 'f1000000-0000-4000-8000-000000000003';
  const roundId = 'f1000000-0000-4000-8000-000000000004';
  const closedId = 'f1000000-0000-4000-8000-000000000005';
  return {
    driveMode: 'mouth-poses',
    restPoseId: restId,
    poses: [
      { id: restId, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: openId, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
      { id: wideId, name: '重音大张', source: { kind: 'image', assetId: IDS.assetBg }, target: { kind: 'face' } },
      { id: roundId, name: '圆嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
      { id: closedId, name: '微闭', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
    ],
    analyzerMapping: { rest: restId, open: openId, wide: wideId, round: roundId, closed: closedId },
  };
}

function makeAudioAsset(name: string, durationMs: number, fillChar: string) {
  return {
    id: randomUUID(),
    kind: 'audio' as const,
    name,
    mimeType: 'audio/wav' as const,
    durationMs,
    relativePath: `assets/${name}.wav`,
    sha256: fillChar.repeat(64),
  };
}

function makeSteps(sha256: string, steps: string): RecordingSteps {
  return { kind: 'recording', sha256, steps, mode: 'energy', ruleVersion: MOUTH_POSE_RULE_VERSION };
}

function runRetakeCmd(
  command: object,
  audioMs: ReadonlyMap<string, number>,
  recordingSteps?: ReadonlyMap<string, RecordingSteps>,
  sessionId = randomUUID(),
) {
  const snapshot = store.getSnapshot()!;
  const session = { sessionId, instanceId: store.getProjectInstanceId(), projectId: snapshot.project.id };
  return executeDesktopAutomation(
    {
      ...DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(),
        sessionId,
        appVersion: 'test',
        deadlineMs: Date.now() + 5000,
        command: { session, expectedRevision: snapshot.revision, ...command },
      }),
      episodeAudioMs: audioMs,
      recordingSteps,
    },
    () => false,
  );
}

describe('#2753 batch retake conflict aggregation, subtitle & manual-mouth preservation, subset adoption', () => {
  it('AC1: aggregates corrupt audio, locked speaker, manual closed-mouth collision, and valid line in one pass without auto-partial-commit', async () => {
    const poseSet = makePoseSet();
    const oldAudio = makeAudioAsset('old', 1000, '1');
    const corruptAudio = makeAudioAsset('corrupt', 1000, '2');
    const lockedNewAudio = makeAudioAsset('locked-new', 1000, '3');
    const collideNewAudio = makeAudioAsset('collide-new', 1000, '4');
    const validNewAudio = makeAudioAsset('valid-new', 1000, '5');

    const base = buildProject();
    let project: Project = ProjectSchema.parse({
      ...base,
      characters: base.characters.map(c => ({ ...c, mouthOpenAssetId: IDS.assetChar2, mouthPoseSet: poseSet })),
      assets: [...base.assets, oldAudio, corruptAudio, lockedNewAudio, collideNewAudio, validNewAudio],
    });
    const shots = new ShotService();
    for (let i = 0; i < 3; i++) project = shots.duplicate(project, IDS.shot);

    const dialogue = new DialogueService();
    const [shotCorrupt, shotLocked, shotCollide, shotValid] = project.shots;
    for (const s of [shotCorrupt!, shotLocked!, shotCollide!, shotValid!]) {
      project = dialogue.createManyTimedWithAudio(project, {
        shotId: s.id,
        lines: [{ characterId: IDS.character, speakerLayerId: s.layers.find(l => l.source.kind === 'character')!.id, text: '原词', audioAssetId: oldAudio.id, startMs: 200, endMs: 1200 }],
      }).project;
    }

    // Lock speaker in shot 1; add manual closed mouth at 400..600ms in shot 2
    const manualCloseId = randomUUID();
    project = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((s, idx) => {
        if (idx === 1) {
          return { ...s, layers: s.layers.map(l => l.source.kind === 'character' ? { ...l, locked: true } : l) };
        }
        if (idx === 2) {
          const speakerId = s.dialogues[0]!.speakerLayerId!;
          return {
            ...s,
            timelineEvents: [
              ...s.timelineEvents,
              {
                id: manualCloseId,
                type: 'mouth-pose' as const,
                origin: 'manual' as const,
                layerId: speakerId,
                dialogueId: s.dialogues[0]!.id,
                poseId: poseSet.restPoseId,
                startMs: 400,
                endMs: 600,
              },
            ],
          };
        }
        return s;
      }),
    });

    const lines = [
      { shotId: project.shots[0]!.id, dialogueId: project.shots[0]!.dialogues[0]!.id, expectedText: '原词', expectedAssetId: oldAudio.id, text: '坏录音句', assetId: corruptAudio.id },
      { shotId: project.shots[1]!.id, dialogueId: project.shots[1]!.dialogues[0]!.id, expectedText: '原词', expectedAssetId: oldAudio.id, text: '锁定句', assetId: lockedNewAudio.id },
      { shotId: project.shots[2]!.id, dialogueId: project.shots[2]!.dialogues[0]!.id, expectedText: '原词', expectedAssetId: oldAudio.id, text: '撞手调闭嘴句', assetId: collideNewAudio.id },
      { shotId: project.shots[3]!.id, dialogueId: project.shots[3]!.dialogues[0]!.id, expectedText: '原词', expectedAssetId: oldAudio.id, text: '有效正常句', assetId: validNewAudio.id },
    ];

    // Corrupt audio is absent from decoded map (unplayable/corrupt)
    const decoded = new Map<string, number>([
      [lockedNewAudio.id, 1000],
      [collideNewAudio.id, 1000],
      [validNewAudio.id, 1000],
    ]);
    // 25 frames of 40ms = 1000ms. Frames 5..10 (200..400ms inside clip = 400..600ms shot time) have stress '2'!
    const stressSteps = '0'.repeat(5) + '2'.repeat(5) + '1'.repeat(10) + '0'.repeat(5);
    const calmSteps = '0'.repeat(5) + '1'.repeat(15) + '0'.repeat(5);
    const stepsMap = new Map<string, RecordingSteps>([
      [collideNewAudio.id, makeSteps(collideNewAudio.sha256, stressSteps)],
      [validNewAudio.id, makeSteps(validNewAudio.sha256, calmSteps)],
    ]);

    const batchPlan = planRetakeBatch(project, { lines }, () => undefined, decoded, stepsMap);
    // All 3 conflicts aggregated in one single pass (not fail-fast on #1!)
    expect(batchPlan.canApplyWholeBatch).toBe(false);
    expect(batchPlan.conflicts.map(c => c.kind).sort()).toEqual([
      'corrupt-or-missing-audio',
      'locked-speaker',
      'manual-mouth-collision',
    ]);
    // Valid line remains auditionable via read-only preview even though batch has conflicts
    expect(batchPlan.auditionableDialogueIds).toEqual([lines[3]!.dialogueId]);
    expect(batchPlan.auditionCandidateProject).not.toBeNull();
    expect(batchPlan.auditionCandidateProject!.shots[3]!.dialogues[0]!.text).toBe('有效正常句');
    // Colliding line surfaces targeted comparison window
    const collideReport = batchPlan.lineReports.find(r => r.dialogueId === lines[2]!.dialogueId)!;
    expect(collideReport.mouthCollisions).toHaveLength(1);
    expect(collideReport.mouthCollisions[0]).toMatchObject({
      eventId: manualCloseId,
      manualWindow: { startMs: 400, endMs: 600 },
    });

    // Attempting whole-batch apply via store MUST NOT auto-partial-commit!
    store.open('C:/tmp/retake-2753-ac1.pandastage', project);
    const before = store.getSnapshot()!;
    const planResp = runRetakeCmd({ name: 'episode.retake', mode: 'plan', inspectBatch: true, lines }, decoded, stepsMap);
    expect(planResp).toMatchObject({
      ok: true,
      data: {
        status: 'conflicts',
        canApplyWholeBatch: false,
        auditionableDialogueIds: [lines[3]!.dialogueId],
      },
    });
    expect((planResp.ok && (planResp.data.conflicts as unknown[]).length)).toBe(3);

    const applyResp = runRetakeCmd({ name: 'episode.retake', mode: 'apply', lines }, decoded, stepsMap);
    expect(applyResp.ok).toBe(false);
    expect(store.getSnapshot()).toBe(before);
    expect(store.getSnapshot()!.project).toEqual(project);

    // Include the real command parser, preflight and history, with only native audio I/O substituted.
    const reads: string[] = [];
    const modes: string[] = [];
    vi.stubGlobal('window', { pandaStage: { assets: {
      getAudioInfo: async ({ assetId }: { assetId: string }) => {
        reads.push(assetId);
        return { ok: assetId !== corruptAudio.id, byteLength: 1 };
      },
      readAudio: async ({ assetId }: { assetId: string }) => ({ ok: true, assetId, bytes: new Uint8Array(1) }),
      analyzeMouthPoses: async ({ mode }: { mode: string }) => {
        modes.push(mode);
        return [{ startMs: 0, endMs: 1000, category: mode === 'open-close' ? 'open' : 'wide' }];
      },
    } } });
    vi.stubGlobal('OfflineAudioContext', class { async decodeAudioData() { return { length: 48000, sampleRate: 48000 }; } });
    const preview = vi.fn<Parameters<typeof executeDesktopAutomation>[1]>(() => true);
    const dispatch = (extra: object) => {
      const sessionId = randomUUID();
      const request = DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
        command: { name: 'episode.retake', expectedRevision: store.getSnapshot()!.revision, lines,
          session: { sessionId, instanceId: store.getProjectInstanceId(), projectId: project.id }, ...extra },
      });
      if (request.command.name !== 'episode.retake') throw Error('wrong command');
      return prepareEpisodeAudio(request, request.command, () => true, (episodeAudioMs, recordingSteps) =>
        executeDesktopAutomation({ ...request, episodeAudioMs, recordingSteps }, preview));
    };
    expect(await dispatch({ mode: 'plan' })).toMatchObject({ ok: true, data: { status: 'conflicts',
      auditionableDialogueIds: [lines[3]!.dialogueId] } });
    const planned = await dispatch({ mode: 'plan', auditionDialogueId: lines[3]!.dialogueId });
    expect(planned).toMatchObject({ ok: true, data: { status: 'conflicts', conflicts: [
      { kind: 'corrupt-or-missing-audio' }, { kind: 'locked-speaker' }, { kind: 'manual-mouth-collision' },
    ], auditionableDialogueIds: [lines[3]!.dialogueId] } });
    expect(preview.mock.calls[0]?.[3]?.soundAudition?.variants.map(v => v.project.shots[0]!.dialogues[0]!.text))
      .toEqual(['原词', '有效正常句']);
    expect(await dispatch({ mode: 'plan', auditionDialogueId: lines[2]!.dialogueId, comparisonEventId: manualCloseId }))
      .toMatchObject({ ok: true, data: { audition: { window: { startMs: 200, endMs: 800 } } } });
    expect(store.getSnapshot()).toBe(before);
    const invalidHead = { ...lines[3]!, headPartIds: [randomUUID()] };
    const invalid = planRetakeBatch(project, { lines: [{ ...lines[0]!, assetId: validNewAudio.id }, invalidHead] },
      () => undefined, decoded, stepsMap);
    expect(invalid.conflicts[0]?.dialogueId).toBe(invalidHead.dialogueId);
    expect(invalid.auditionableDialogueIds).toEqual([lines[0]!.dialogueId]);
    expect(invalid.auditionCandidateProject).not.toBeNull();
    reads.length = 0;
    expect(await dispatch({ mode: 'apply', selectedDialogueIds: [lines[3]!.dialogueId] })).toMatchObject({ ok: true });
    expect(reads).toEqual([validNewAudio.id]);
    expect(store.getSnapshot()!.project.shots.slice(0, 3)).toEqual(project.shots.slice(0, 3));
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(project);

    const shared = ProjectSchema.parse({ ...project, shots: project.shots.map((shot, i) => i < 2 ? shot : {
      ...shot, dialogues: shot.dialogues.map(d => ({ ...d, speechSteps: {
        ...makeSteps(oldAudio.sha256, calmSteps), mode: i === 3 ? 'open-close' : 'energy',
      } })),
    }) });
    store.open('C:/tmp/retake-shared.pandastage', shared);
    modes.length = 0;
    reads.length = 0;
    const reusedAudio = [lines[3]!, { ...lines[2]!, assetId: validNewAudio.id }];
    expect(await dispatch({ mode: 'plan', lines: reusedAudio })).toMatchObject({ ok: true, data: {
      conflicts: [{ kind: 'manual-mouth-collision', dialogueId: lines[2]!.dialogueId }],
      auditionableDialogueIds: [lines[3]!.dialogueId],
    } });
    expect(modes).toEqual(['open-close', 'energy']);
    expect(reads).toEqual([validNewAudio.id]);
  });

  it('AC2: preserves non-colliding independent subtitles & manual mouth cues on equal-length retake; compares only real stress-vs-manual-close collisions and keeps formal project intact on cancel', () => {
    const poseSet = makePoseSet();
    const oldAudio = makeAudioAsset('old2', 1000, 'a');
    const quietNewAudio = makeAudioAsset('quiet-new', 1000, 'b');
    const stressNewAudio = makeAudioAsset('stress-new', 1000, 'c');

    const base = buildProject();
    let project: Project = ProjectSchema.parse({
      ...base,
      characters: base.characters.map(c => ({ ...c, mouthOpenAssetId: IDS.assetChar2, mouthPoseSet: poseSet })),
      assets: [...base.assets, oldAudio, quietNewAudio, stressNewAudio],
    });
    const dialogue = new DialogueService();
    project = dialogue.createManyTimedWithAudio(project, {
      shotId: IDS.shot,
      lines: [{ characterId: IDS.character, speakerLayerId: IDS.layerChar, text: '独立字幕原词', audioAssetId: oldAudio.id, startMs: 200, endMs: 1200 }],
    }).project;
    const dialogueId = project.shots[0]!.dialogues[0]!.id;
    // Author independent subtitle window + manual closed mouth at 400..600ms (200..400ms into clip)
    project = dialogue.update(project, {
      shotId: IDS.shot,
      dialogueId,
      audioDurationMode: 'manual',
      subtitleWindow: { startMs: 160, endMs: 1320 },
    });
    const manualCloseId = randomUUID();
    project = ProjectSchema.parse({
      ...project,
      shots: project.shots.map(s => ({
        ...s,
        timelineEvents: [
          ...s.timelineEvents,
          {
            id: manualCloseId,
            type: 'mouth-pose' as const,
            origin: 'manual' as const,
            layerId: IDS.layerChar,
            dialogueId,
            poseId: poseSet.restPoseId,
            startMs: 400,
            endMs: 600,
          },
        ],
      })),
    });

    // Case 2a: Equal-length retake where frames 5..10 (400..600ms) are quiet ('0') -> NO collision!
    // Independent subtitle and manual mouth pose MUST be preserved verbatim.
    const nonCollidingSteps = '1'.repeat(5) + '0'.repeat(5) + '1'.repeat(10) + '0'.repeat(5);
    const decoded = new Map<string, number>([
      [quietNewAudio.id, 1000],
      [stressNewAudio.id, 1000],
    ]);
    const quietStepsMap = new Map<string, RecordingSteps>([
      [quietNewAudio.id, makeSteps(quietNewAudio.sha256, nonCollidingSteps)],
    ]);
    const nonCollideLine = {
      shotId: IDS.shot,
      dialogueId,
      expectedText: '独立字幕原词',
      expectedAssetId: oldAudio.id,
      text: '等时新词',
      assetId: quietNewAudio.id,
    };

    const quietPlan = planRetakeBatch(project, { lines: [nonCollideLine] }, () => undefined, decoded, quietStepsMap);
    expect(quietPlan.canApplyWholeBatch).toBe(true);
    expect(quietPlan.conflicts).toEqual([]);
    expect(quietPlan.lineReports[0]).toMatchObject({
      status: 'valid',
      preservedIndependentSubtitle: true,
      preservedManualMouthEventIds: [manualCloseId],
      mouthCollisions: [],
    });

    const appliedQuiet = applyRetakeBatch(project, { lines: [nonCollideLine] }, () => undefined, decoded, quietStepsMap);
    const afterLine = appliedQuiet.project.shots[0]!.dialogues[0]!;
    const afterClip = appliedQuiet.project.shots[0]!.audioClips.find(c => c.id === afterLine.audioClipId)!;
    const afterManual = appliedQuiet.project.shots[0]!.timelineEvents.find(e => e.id === manualCloseId);
    expect(afterLine.text).toBe('等时新词');
    expect(afterLine.subtitleWindow).toEqual({ startMs: 160, endMs: 1320 });
    expect(afterLine.audioDurationMode).toBe('manual');
    expect(afterClip).toMatchObject({ assetId: quietNewAudio.id, startMs: 200, endMs: 1200 });
    expect(afterManual).toMatchObject({ id: manualCloseId, startMs: 400, endMs: 600, poseId: poseSet.restPoseId });

    // Case 2b: New stress ('2') hits manual closed mouth at 400..600ms -> real collision surfaced with comparison window; cancel leaves formal project unchanged
    const stressSteps = '1'.repeat(5) + '2'.repeat(5) + '1'.repeat(10) + '0'.repeat(5);
    const collisions = detectManualMouthCollisions(
      project,
      project.shots[0]!,
      project.shots[0]!.dialogues[0]!,
      200,
      1200,
      makeSteps(stressNewAudio.sha256, stressSteps),
    );
    expect(collisions).toHaveLength(1);
    expect(collisions[0]).toMatchObject({
      eventId: manualCloseId,
      manualWindow: { startMs: 400, endMs: 600 },
      stressWindow: { startMs: 400, endMs: 600 },
    });
    expect(collisions[0]!.comparisonWindow.startMs).toBeLessThanOrEqual(400);
    expect(collisions[0]!.comparisonWindow.endMs).toBeGreaterThanOrEqual(600);

    const stressStepsMap = new Map<string, RecordingSteps>([
      [stressNewAudio.id, makeSteps(stressNewAudio.sha256, stressSteps)],
    ]);
    store.open('C:/tmp/retake-2753-ac2.pandastage', project);
    const beforeCancel = store.getSnapshot()!;
    const compareResp = runRetakeCmd(
      {
        name: 'episode.retake',
        mode: 'plan',
        inspectBatch: true,
        lines: [{ ...nonCollideLine, assetId: stressNewAudio.id }],
      },
      decoded,
      stressStepsMap,
    );
    expect(compareResp).toMatchObject({
      ok: true,
      data: {
        status: 'conflicts',
        canApplyWholeBatch: false,
      },
    });
    // Cancelling (not adopting) leaves formal project completely unchanged
    expect(store.getSnapshot()).toBe(beforeCancel);
    expect(store.getSnapshot()!.project).toEqual(project);
  });

  it('requires confirmation per dialogue for a single rest cue spanning two lines', () => {
    const old = makeAudioAsset('old', 1000, '1');
    const next = makeAudioAsset('new', 1000, '2');
    const base = buildProject();
    const voiced = new DialogueService().createManyTimedWithAudio(
      { ...base, assets: [...base.assets, old, next] }, {
        shotId: IDS.shot,
        lines: [200, 1400].map(startMs => ({ characterId: IDS.character, speakerLayerId: IDS.layerChar,
          text: '原词', audioAssetId: old.id, startMs, endMs: startMs + 1000 })),
      }).project;
    const eventId = randomUUID();
    const project = ProjectSchema.parse({ ...voiced, shots: voiced.shots.map(shot => ({ ...shot,
      timelineEvents: [...shot.timelineEvents, { id: eventId, type: 'mouth-cue', layerId: IDS.layerChar,
        startMs: 0, endMs: 0, state: 'rest' }] })) });
    const lines = project.shots[0]!.dialogues.map(d => ({ shotId: IDS.shot, dialogueId: d.id,
      text: '换录', expectedText: d.text, expectedAssetId: old.id, assetId: next.id }));
    const confirmations = lines.map(({ dialogueId }) => ({ dialogueId, eventId }));
    const plan = (count: number) => planRetakeBatch(project, { lines, confirmManualMouthCollisions: confirmations.slice(0, count) },
      () => undefined, new Map([[next.id, 1000]]), new Map([[next.id, makeSteps(next.sha256, '2'.repeat(25))]]));
    expect(plan(0).conflicts).toHaveLength(2);
    expect(plan(1).conflicts.map(item => item.dialogueId)).toEqual([lines[1]!.dialogueId]);
    expect(plan(2).canApplyWholeBatch).toBe(true);
  });

  it('AC3 & AC4: explicitly adopts a valid subset without touching unselected lines, supports whole-batch adoption once fixed, single Undo/Redo without extra history, and blocks overwriting post-rehearsal manual edits', async () => {
    const oldAudio = makeAudioAsset('old3', 1000, '6');
    const newAudioA = makeAudioAsset('newA', 1000, '7');
    const newAudioB = makeAudioAsset('newB', 1000, '8');
    const badAudioC = makeAudioAsset('badC', 1000, '9');
    const fixedAudioC = makeAudioAsset('fixedC', 1000, '0');

    const base = buildProject();
    let project: Project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, oldAudio, newAudioA, newAudioB, badAudioC, fixedAudioC],
    });
    const shots = new ShotService();
    project = shots.duplicate(project, IDS.shot);
    project = shots.duplicate(project, IDS.shot);
    const dialogue = new DialogueService();
    for (const s of project.shots) {
      project = dialogue.createManyTimedWithAudio(project, {
        shotId: s.id,
        lines: [{ characterId: IDS.character, speakerLayerId: s.layers.find(l => l.source.kind === 'character')!.id, text: '旧词', audioAssetId: oldAudio.id, startMs: 200, endMs: 1200 }],
      }).project;
    }

    const [lineA, lineB, lineC] = project.shots.map((s, i) => ({
      shotId: s.id,
      dialogueId: s.dialogues[0]!.id,
      expectedText: '旧词',
      expectedAssetId: oldAudio.id,
      text: `新词${i}`,
      assetId: [newAudioA.id, newAudioB.id, badAudioC.id][i]!,
    })) as [
      { shotId: string; dialogueId: string; expectedText: string; expectedAssetId: string; text: string; assetId: string },
      { shotId: string; dialogueId: string; expectedText: string; expectedAssetId: string; text: string; assetId: string },
      { shotId: string; dialogueId: string; expectedText: string; expectedAssetId: string; text: string; assetId: string },
    ];

    const decodedInitial = new Map<string, number>([
      [newAudioA.id, 1000],
      [newAudioB.id, 1000],
      // badAudioC intentionally missing (corrupt)
    ]);

    store.open('C:/tmp/retake-2753-ac3.pandastage', project);
    const before = store.getSnapshot()!;

    // 1. Explicitly adopt valid subset [lineA] ONLY -> lineB & lineC keep original voice, subtitle, performance!
    const subsetResp = runRetakeCmd(
      {
        name: 'episode.retake',
        mode: 'apply',
        lines: [lineA, lineB, lineC],
        selectedDialogueIds: [lineA.dialogueId],
      },
      decodedInitial,
    );
    expect(subsetResp).toMatchObject({ ok: true, data: { status: 'applied' } });
    const afterSubset = store.getSnapshot()!;
    expect(afterSubset.revision).toBe(before.revision + 1);
    expect(afterSubset.project.shots[0]!.dialogues[0]!.text).toBe('新词0');
    expect(afterSubset.project.shots[0]!.audioClips[0]!.assetId).toBe(newAudioA.id);
    // Unselected lines untouched
    expect(afterSubset.project.shots[1]).toEqual(before.project.shots[1]);
    expect(afterSubset.project.shots[2]).toEqual(before.project.shots[2]);

    // Single Undo restores entire subset; Redo produces zero extra history
    const historyDepthBeforeUndo = store.history.getSnapshot().undoCount;
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()!.project.shots).toEqual(afterSubset.project.shots);
    expect(store.history.getSnapshot().undoCount).toBe(historyDepthBeforeUndo);

    // Undo back to original so we can test fixing the whole batch + post-rehearsal manual edit protection
    expect(store.undo()).toBe(true);
    const resetRev = store.getSnapshot()!.revision;

    // 2. Fix lineC -> whole-batch apply commits ALL 3 lines in 1 single atomic transaction
    const fixedLines = [lineA, lineB, { ...lineC, assetId: fixedAudioC.id }];
    const decodedFixed = new Map<string, number>([
      [newAudioA.id, 1000],
      [newAudioB.id, 1000],
      [fixedAudioC.id, 1000],
    ]);
    const planFixed = runRetakeCmd({ name: 'episode.retake', mode: 'plan', inspectBatch: true, lines: fixedLines }, decodedFixed);
    expect(planFixed).toMatchObject({ ok: true, data: { status: 'planned', canApplyWholeBatch: true } });

    // Post-rehearsal manual edit by director BEFORE applying the rehearsed plan -> stale revision/text must NOT be overwritten!
    store.editProject(
      current => dialogue.update(current, { shotId: lineB.shotId, dialogueId: lineB.dialogueId, text: '导演排练后手改台词' }),
      '排练后手改',
    );
    const afterManualEdit = store.getSnapshot()!;
    // Try applying with stale expectedRevision (from rehearsal)
    const staleRevResp = executeDesktopAutomation(
      {
        ...DesktopAutomationRendererRequestSchema.parse({
          requestId: randomUUID(),
          sessionId: randomUUID(),
          appVersion: 'test',
          deadlineMs: Date.now() + 5000,
          command: {
            session: { sessionId: randomUUID(), instanceId: store.getProjectInstanceId(), projectId: project.id },
            expectedRevision: resetRev,
            name: 'episode.retake',
            mode: 'apply',
            lines: fixedLines,
          },
        }),
        episodeAudioMs: decodedFixed,
      },
      () => false,
    );
    expect(staleRevResp.ok).toBe(false);
    // Even if caller updates expectedRevision, expectedText mismatch protects the director's manual edit!
    const staleTextResp = runRetakeCmd({ name: 'episode.retake', mode: 'apply', lines: fixedLines }, decodedFixed);
    expect(staleTextResp.ok).toBe(false);
    expect(store.getSnapshot()!.project.shots[1]!.dialogues[0]!.text).toBe('导演排练后手改台词');
    expect(store.getSnapshot()).toBe(afterManualEdit);

    // Undo the manual edit, then apply whole batch cleanly -> 1 single Undo + save & reopen
    expect(store.undo()).toBe(true);
    const beforeBatch = store.getSnapshot()!;
    const wholeBatchResp = runRetakeCmd({ name: 'episode.retake', mode: 'apply', lines: fixedLines }, decodedFixed);
    expect(wholeBatchResp).toMatchObject({ ok: true, data: { status: 'applied' } });
    const afterBatch = store.getSnapshot()!;
    expect(afterBatch.project.shots.map(s => s.dialogues[0]!.text)).toEqual(['新词0', '新词1', '新词2']);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project.shots).toEqual(beforeBatch.project.shots);
    expect(store.redo()).toBe(true);
    const reopened = await saveAndReopenProject(store.getSnapshot()!.project);
    expect(reopened.shots.map(s => s.dialogues[0]!.text)).toEqual(['新词0', '新词1', '新词2']);
  });
});
