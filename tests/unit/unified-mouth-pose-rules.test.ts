import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DialogueService,
  ProjectSchema,
  evaluateShotAtTime,
  projectShotDialogueVisual,
  type MouthPoseSet,
  type Project,
  type Shot,
} from '../../src/domain';
import { planMixedEpisodeSheet } from '../../src/domain/scene/mixedEpisodeCompile';
import { previewSpeechConversion } from '../../src/domain/scene/episodePerformance';
import {
  MOUTH_POSE_RULE_VERSION,
  buildUnifiedRecordingSpeechSteps,
  classifyEnergyLevelsToMouthSegments,
  resolveMouthAnalysisWithFallback,
  resolveStoryMouthException,
} from '../../src/domain/services/MouthPoseRuleService';
import { analyzeMouthPosePcm, dialogueEnergy } from '../../src/main/services/analyze-mouth-pose-pcm';
import { applyDesktopSoundEdit } from '../../src/renderer/shell/desktopAutomationAudio';
import { prepareRecordingSteps } from '../../src/renderer/features/dialogue/recordingSpeechSteps';
import { prepareScriptLineVoiceComparison, prepareScriptLineVoiceAdoption } from '../../src/renderer/shell/desktopAutomationScriptLineVoiceRevision';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { EpisodeCompileMixedSheetSchema } from '../../src/shared/episode-compile-sheet';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => {
  editorProjectStore.clear();
  vi.unstubAllGlobals();
});

function synthesizeSignal(durationMs: number, sampleRate: number, segments: readonly { startMs: number; endMs: number; amplitude: number }[]) {
  const sampleCount = Math.ceil((durationMs * sampleRate) / 1000);
  const stereo = new Float32Array(sampleCount * 2);
  const monoPcm16 = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const tMs = (i * 1000) / sampleRate;
    const active = segments.find(seg => tMs >= seg.startMs && tMs < seg.endMs);
    const amp = active ? active.amplitude : 0;
    const wave = amp * (i % 2 === 0 ? 1 : -1);
    stereo[i * 2] = wave;
    stereo[i * 2 + 1] = wave;
    monoPcm16.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(wave * 32767))), i * 2);
  }
  return { stereo, sampleRate, monoPcm16 };
}

function buildMultiMouthPoseSet(): MouthPoseSet {
  const restId = 'e1000000-0000-4000-8000-000000000001';
  const openId = 'e1000000-0000-4000-8000-000000000002';
  const wideId = 'e1000000-0000-4000-8000-000000000003';
  const roundId = 'e1000000-0000-4000-8000-000000000004';
  const closedId = 'e1000000-0000-4000-8000-000000000005';
  return {
    driveMode: 'mouth-poses',
    restPoseId: restId,
    poses: [
      { id: restId, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: openId, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
      { id: wideId, name: '大张嘴', source: { kind: 'image', assetId: IDS.assetBg }, target: { kind: 'face' } },
      { id: roundId, name: '圆嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
      { id: closedId, name: '微闭', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
    ],
    analyzerMapping: {
      rest: restId,
      open: openId,
      wide: wideId,
      round: roundId,
      closed: closedId,
    },
  };
}

function sampleMouthFrames(project: Project, shot: Shot, layerId: string, startMs: number, endMs: number) {
  const stepMs = Math.round(1000 / project.fps);
  const frames: Array<string | null> = [];
  for (let t = startMs; t < endMs; t += stepMs) {
    const evaluated = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, t, project));
    const layer = evaluated.layers.find(l => l.id === layerId);
    frames.push(layer?.mouthPose?.id ?? layer?.mouthOverrideAssetId ?? null);
  }
  return frames;
}

describe('#2751 unified initial vs retake mouth-pose rules', () => {
  it('AC1: matches initial voicing and retake mouth poses within <=1 frame on identical audio and preserves open-close/energy/multi-mouth modes', async () => {
    const durationMs = 1200;
    const sha256 = 'a'.repeat(64);
    const audioId = 'b1000000-0000-4000-8000-000000000101';
    const retakeAudioId = 'b1000000-0000-4000-8000-000000000102';
    const retakeSha = 'c'.repeat(64);

    // Signal with silence (0..200), quiet <0.23 (200..360), medium 0.45 (360..400),
    // single-frame dip 0.15 (400..440) that smoothing bridges, medium 0.45 (440..640),
    // stressed >=0.68 (640..920), trailing silence (920..1200).
    const pattern = [
      { startMs: 200, endMs: 360, amplitude: 0.15 },
      { startMs: 360, endMs: 400, amplitude: 0.45 },
      { startMs: 400, endMs: 440, amplitude: 0.15 },
      { startMs: 440, endMs: 640, amplitude: 0.45 },
      { startMs: 640, endMs: 920, amplitude: 0.88 },
    ];
    const clip48k = synthesizeSignal(durationMs, 48_000, pattern);
    const clip8k = synthesizeSignal(durationMs, 8_000, pattern);

    const initialLevels = dialogueEnergy({ stereo: clip48k.stereo, frameCount: clip48k.stereo.length / 2, sampleRate: clip48k.sampleRate }, durationMs);
    const retakeSegments = await analyzeMouthPosePcm(clip8k.monoPcm16, durationMs, undefined, 'energy');

    const poseSet = buildMultiMouthPoseSet();
    const base = buildProject();
    const project = ProjectSchema.parse({
      ...base,
      shots: [],
      characters: base.characters.map(c => ({ ...c, mouthOpenAssetId: IDS.assetChar2, mouthPoseSet: poseSet })),
      assets: [
        ...base.assets,
        { id: audioId, kind: 'audio', name: '初配', sha256, relativePath: 'assets/init.wav', mimeType: 'audio/wav', durationMs },
        { id: retakeAudioId, kind: 'audio', name: '换录', sha256: retakeSha, relativePath: 'assets/retake.wav', mimeType: 'audio/wav', durationMs },
      ],
    });

    const sheet = EpisodeCompileMixedSheetSchema.parse({
      version: 2,
      source: { key: 'ep2751', version: '1' },
      operation: 'create',
      productionMode: 'draft',
      authorizationRefs: [],
      deliveryChecks: [],
      shots: [{
        key: 's1',
        fidelity: 'storyboard-dialogue',
        script: '镜头：对齐测试\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：同一句台词测试。',
        scene: { cast: { 0: { characterId: IDS.character } } },
        performance: { mode: 'ordinary', mouthMode: 'energy' },
      }],
    });

    const planned = planMixedEpisodeSheet(project, sheet, { 1: audioId }, { 1: initialLevels });
    expect(planned.creation).toBeDefined();
    const initialProject = ProjectSchema.parse(planned.creation!.project);
    const initialShot = initialProject.shots[0]!;
    const initialLine = initialShot.dialogues[0]!;
    expect(initialLine.speechSteps).toMatchObject({
      kind: 'recording',
      sha256,
      mode: 'energy',
      ruleVersion: MOUTH_POSE_RULE_VERSION,
    });

    // Now run retake path on the identical waveform (under retakeAudioId)
    editorProjectStore.open('C:/tmp/unify-2751.pandastage', initialProject);
    const snapshot = editorProjectStore.getSnapshot()!;
    const retakeSteps = await prepareRecordingSteps(snapshot, initialShot, initialLine.id, retakeAudioId, {
      analyzeMouthPoses: async ({ mode }) => analyzeMouthPosePcm(clip8k.monoPcm16, durationMs, undefined, mode),
    })!;
    expect(retakeSteps).toMatchObject({
      kind: 'recording',
      sha256: retakeSha,
      mode: 'energy',
      ruleVersion: MOUTH_POSE_RULE_VERSION,
    });
    const retakenProject = new DialogueService().bindAudio(initialProject, {
      shotId: initialShot.id,
      dialogueId: initialLine.id,
      assetId: retakeAudioId,
      sourceStartMs: 0,
      sourceEndMs: durationMs,
      recordingSteps: retakeSteps,
    });
    const retakenShot = retakenProject.shots[0]!;
    const speakerId = initialLine.speakerLayerId!;

    const initialFrames = sampleMouthFrames(initialProject, initialShot, speakerId, initialLine.startMs, initialLine.endMs);
    const retakenFrames = sampleMouthFrames(retakenProject, retakenShot, speakerId, initialLine.startMs, initialLine.endMs);
    expect(initialFrames.length).toBeGreaterThan(20);
    const mismatches = initialFrames.filter((pose, i) => pose !== retakenFrames[i]).length;
    expect(mismatches).toBeLessThanOrEqual(1);
    expect(retakeSteps.steps).toBe(initialLine.speechSteps?.kind === 'recording' ? initialLine.speechSteps.steps : '');

    // Verify open-close, energy, and acoustic (multi-mouth) modes remain selectable and distinct
    const openCloseSegs = classifyEnergyLevelsToMouthSegments(initialLevels, durationMs, 'open-close');
    const energySegs = classifyEnergyLevelsToMouthSegments(initialLevels, durationMs, 'energy');
    expect(openCloseSegs.some(s => s.category === 'open')).toBe(true);
    expect(openCloseSegs.some(s => s.category === 'wide')).toBe(false);
    expect(openCloseSegs.some(s => s.category === 'closed')).toBe(false);
    expect(energySegs.some(s => s.category === 'closed')).toBe(true);
    expect(energySegs.some(s => s.category === 'wide')).toBe(true);
    expect(retakeSegments.some(s => s.category === 'wide')).toBe(true);

    const acousticSteps = buildUnifiedRecordingSpeechSteps({
      sha256: retakeSha,
      durationMs,
      mode: 'acoustic',
      segments: [
        { startMs: 0, endMs: 200, category: 'rest' },
        { startMs: 200, endMs: 600, category: 'round' },
        { startMs: 600, endMs: 1000, category: 'wide' },
        { startMs: 1000, endMs: 1200, category: 'closed' },
      ],
    });
    expect(acousticSteps).toMatchObject({ kind: 'recording', mode: 'acoustic', ruleVersion: MOUTH_POSE_RULE_VERSION });
    expect(acousticSteps?.steps.slice(5, 15)).toBe('1'.repeat(10));
    expect(acousticSteps?.steps.slice(15, 25)).toBe('2'.repeat(10));
    expect(acousticSteps?.steps.slice(25, 30)).toBe('0'.repeat(5));
  });

  it('AC2: preserves legacy, manual-authored, and finalized shots untouched across save/reopen and upgrade', async () => {
    const durationMs = 1200;
    const sha = 'd'.repeat(64);
    const audioId = 'b1000000-0000-4000-8000-000000000201';
    const poseSet = buildMultiMouthPoseSet();
    const base = buildProject();
    let project = ProjectSchema.parse({
      ...base,
      characters: base.characters.map(c => ({ ...c, mouthOpenAssetId: IDS.assetChar2, mouthPoseSet: poseSet })),
      assets: [
        ...base.assets,
        { id: audioId, kind: 'audio', name: '旧录音', sha256: sha, relativePath: 'assets/legacy.wav', mimeType: 'audio/wav', durationMs },
      ],
    });
    project = new DialogueService().createManyTimedWithAudio(project, {
      shotId: IDS.shot,
      lines: [{ characterId: IDS.character, speakerLayerId: IDS.layerChar, text: '旧稿对白', audioAssetId: audioId, startMs: 0, endMs: 1200 }],
    }).project;

    // Legacy speechSteps (no ruleVersion, no mode) + manual mouth-pose closing override + finalized shot
    const legacySteps = '000001111100000111110000011111';
    const manualCloseId = randomUUID();
    const dialogueId = project.shots[0]!.dialogues[0]!.id;
    const stamp = 'e'.repeat(64);
    const legacyProject = ProjectSchema.parse({
      ...project,
      shotFinals: [{ shotId: IDS.shot, shot: stamp, assets: stamp, dialogue: stamp, scene: stamp, cast: stamp }],
      shots: project.shots.map(s => ({
        ...s,
        dialogues: s.dialogues.map(d => ({
          ...d,
          speechSteps: { kind: 'recording' as const, sha256: sha, steps: legacySteps },
        })),
        timelineEvents: [
          ...s.timelineEvents,
          {
            id: manualCloseId,
            type: 'mouth-pose' as const,
            origin: 'manual' as const,
            layerId: IDS.layerChar,
            dialogueId,
            poseId: poseSet.restPoseId,
            startMs: 240,
            endMs: 360,
          },
        ],
      })),
    });

    const beforeFrames = sampleMouthFrames(legacyProject, legacyProject.shots[0]!, IDS.layerChar, 0, 1200);
    const reopened = await saveAndReopenProject(legacyProject);
    const afterFrames = sampleMouthFrames(reopened, reopened.shots[0]!, IDS.layerChar, 0, 1200);
    expect(afterFrames).toEqual(beforeFrames);
    // Legacy steps must not be auto-rewritten with new ruleVersion on reopen
    expect(reopened.shots[0]!.dialogues[0]!.speechSteps).toEqual({
      kind: 'recording',
      sha256: sha,
      steps: legacySteps,
    });

    // Bulk conversion must skip finalized / manual shots without calling analyzer
    const conversion = await previewSpeechConversion(reopened, [IDS.shot], false, async () => {
      throw new Error('must not analyze finalized shot');
    });
    expect(conversion.changed).toEqual([]);
    expect(conversion.skipped).toEqual([{ id: IDS.shot, reason: '已定稿' }]);
  });

  it('AC3: tries compatible fallback first; when still unanalyzable, initial keeps audio + temporary play + pending list (blocking required mouth), and retake keeps original audio/mouth while allowing candidate audition', async () => {
    // 1. Compatible fallback succeeds: acoustic fails -> energy succeeds
    const calls: string[] = [];
    const fallbackResult = await resolveMouthAnalysisWithFallback('acoustic', async (mode) => {
      calls.push(mode);
      if (mode === 'acoustic') return null;
      return [{ startMs: 0, endMs: 1000, category: 'open' as const }];
    });
    expect(calls).toEqual(['acoustic', 'energy']);
    expect(fallbackResult).toMatchObject({ ok: true, modeUsed: 'energy', fellBack: true, ruleVersion: MOUTH_POSE_RULE_VERSION });

    // 2. Initial creation with playable audio whose analysis fails completely
    const audioId = 'b1000000-0000-4000-8000-000000000301';
    const sha = '1'.repeat(64);
    const base = buildProject();
    const project = ProjectSchema.parse({
      ...base,
      shots: [],
      characters: base.characters.map(c => ({ ...c, mouthOpenAssetId: IDS.assetChar2 })),
      assets: [
        ...base.assets,
        { id: audioId, kind: 'audio', name: '可播难分析', sha256: sha, relativePath: 'assets/unanalysable.wav', mimeType: 'audio/wav', durationMs: 1200 },
      ],
    });
    const makeSheet = (requireMouth: boolean) => EpisodeCompileMixedSheetSchema.parse({
      version: 2,
      source: { key: 'ep-fallback', version: '1' },
      operation: 'create',
      productionMode: 'draft',
      authorizationRefs: [],
      deliveryChecks: [],
      shots: [{
        key: 's1',
        fidelity: 'storyboard-dialogue',
        script: '镜头：缺分析初配\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：可播但分析失败。',
        scene: { cast: { 0: { characterId: IDS.character } } },
        ...(requireMouth ? {
          requirements: [{ key: 'req-mouth', kind: 'speech' as const, detail: '明确要求口型', required: true, edit: { line: { ordinal: 1 } } }],
        } : {}),
      }],
    });

    // Pass empty levels map ({}) indicating analysis ran and produced no reliable samples for ordinal 1
    const draftPlan = planMixedEpisodeSheet(project, makeSheet(false), { 1: audioId }, {});
    expect(draftPlan.creation).toBeDefined();
    const draftShot = draftPlan.creation!.project.shots[0]!;
    const draftLine = draftShot.dialogues[0]!;
    expect(draftLine.audioClipId).toBeTruthy(); // 留声
    expect(draftLine.speechSteps).toEqual({ kind: 'temporary', reason: 'analysis-unavailable', sha256: sha }); // 暂演
    expect(draftPlan.receipt.pendingMouthAnalysis).toEqual([
      expect.objectContaining({
        shotKey: 's1',
        ordinal: 1,
        dialogueId: draftLine.id,
        audioAssetId: audioId,
        reason: 'analysis-unavailable',
        requiresMouth: false,
      }),
    ]);
    // Temporary mouth animation plays during preview even with audioClipId bound
    const atOpen = projectShotDialogueVisual(
      draftPlan.creation!.project,
      draftShot,
      evaluateShotAtTime(draftShot, draftLine.startMs + 40, draftPlan.creation!.project),
    ).layers.find(l => l.id === draftLine.speakerLayerId)!;
    const atClosed = projectShotDialogueVisual(
      draftPlan.creation!.project,
      draftShot,
      evaluateShotAtTime(draftShot, draftLine.startMs + 200, draftPlan.creation!.project),
    ).layers.find(l => l.id === draftLine.speakerLayerId)!;
    expect(atOpen.mouthOverrideAssetId).toBe(IDS.assetChar2);
    expect(atClosed.mouthOverrideAssetId).toBeNull();

    // When mouth is explicitly required, the pending line MUST stay incomplete
    const requiredPlan = planMixedEpisodeSheet(project, makeSheet(true), { 1: audioId }, {});
    expect(requiredPlan.receipt.complete).toBe(false);
    const directed = makeSheet(true);
    const guarded = planMixedEpisodeSheet(project, { ...directed, shots: directed.shots.map(row =>
      ({ ...row, performance: { mode: 'continuous' as const } })) }, { 1: audioId }, {});
    expect(guarded.receipt.pendingMouthAnalysis?.[0]?.requiresMouth).toBe(true);
    expect(guarded.receipt.complete).toBe(false);
    const elsewhere = planMixedEpisodeSheet(project, { ...directed, shots: directed.shots.map(row => ({
      ...row, requirements: [{ key: 'later', kind: 'mouth' as const, required: true, detail: '后段表演',
        edit: { layer: { cast: 0 }, timeMs: 2400, state: 'open' as const } }],
    })) }, { 1: audioId }, {});
    expect(elsewhere.receipt.pendingMouthAnalysis?.some(item => item.requiresMouth) ?? false).toBe(false);
    expect(requiredPlan.receipt.strictReady).toBe(false);
    expect(requiredPlan.receipt.pendingMouthAnalysis).toEqual([
      expect.objectContaining({ shotKey: 's1', ordinal: 1, requiresMouth: true }),
    ]);

    // 3. Retake with playable audio whose analysis fails: preserve original audio & mouth, allow audition candidate
    const retakeAudioId = 'b1000000-0000-4000-8000-000000000302';
    const retakeSha = '2'.repeat(64);
    const validLevels = Array.from({ length: 30 }, (_, i) => ({ timeMs: i * 40, level: i >= 5 && i < 20 ? 0.5 : 0 }));
    const readyPlan = planMixedEpisodeSheet(
      ProjectSchema.parse({
        ...project,
        assets: [
          ...project.assets,
          { id: retakeAudioId, kind: 'audio', name: '换录难分析', sha256: retakeSha, relativePath: 'assets/retake-fail.wav', mimeType: 'audio/wav', durationMs: 1200 },
        ],
      }),
      makeSheet(false),
      { 1: audioId },
      { 1: validLevels },
    );
    const formal = ProjectSchema.parse(readyPlan.creation!.project);
    const sourceId = formal.genesisScriptSources![0]!.id;
    const shotId = formal.shots[0]!.id;
    const dialogueId = formal.shots[0]!.dialogues[0]!.id;
    editorProjectStore.open('C:/tmp/retake-fallback.pandastage', formal);
    const snapshot = editorProjectStore.getSnapshot()!;
    const revisionInput = {
      sourceId,
      shotId,
      dialogueId,
      text: '换录新词',
      assetId: retakeAudioId,
    };
    const fakeApi = {
      readAudio: async ({ assetId: id }: { assetId: string }) => ({ ok: true as const, status: 'ready' as const, byteLength: 3, assetId: id, mimeType: 'audio/wav' as const, bytes: new Uint8Array([1, 2, 3]) }),
      analyzeMouthPoses: async () => null, // Both primary and compatible fallback fail
      cancelMouthPoseAnalysis: async () => undefined,
      analyzeDialogueSilence: async () => null,
    };
    const comparison = await prepareScriptLineVoiceComparison(
      snapshot,
      revisionInput,
      undefined,
      'original',
      'keep',
      fakeApi,
      () => true,
      randomUUID(),
    );
    // Original audio & mouth stay intact, AND playable candidate is available for audition (marked auditionOnly, not adoptable)
    expect(comparison.audition.variants.some(v => v.id === 'original')).toBe(true);
    const candidateVariant = comparison.audition.variants.find(v => v.id === 'primary:keep');
    expect(candidateVariant).toBeDefined();
    expect(candidateVariant).toMatchObject({ auditionOnly: true, mouthAnalysisStatus: 'unavailable' });
    expect(comparison.adoption.some(a => a.id === 'primary:keep')).toBe(false);

    // Formal adoption must refuse and preserve original audio & mouth
    await expect(
      prepareScriptLineVoiceAdoption(snapshot, revisionInput, 'keep', 'keep', fakeApi, () => true, randomUUID()),
    ).rejects.toThrow(/口型/);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(formal);
  });

  it('AC4: respects thought, narration, back-facing, and occluded-mouth exceptions, and single-line fill leaves other shots untouched', async () => {
    const audioId = 'b1000000-0000-4000-8000-000000000401';
    const sha = '3'.repeat(64);
    const base = buildProject();
    const project = ProjectSchema.parse({
      ...base,
      shots: [],
      characters: base.characters.map(c => ({ ...c, mouthOpenAssetId: IDS.assetChar2 })),
      assets: [
        ...base.assets,
        { id: audioId, kind: 'audio', name: '录音', sha256: sha, relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1200 },
      ],
    });
    const sheet = EpisodeCompileMixedSheetSchema.parse({
      version: 2,
      source: { key: 'ep-exc', version: '1' },
      operation: 'create',
      productionMode: 'draft',
      authorizationRefs: [],
      deliveryChecks: [],
      shots: [
        {
          key: 'normal-pending',
          fidelity: 'storyboard-dialogue',
          script: '镜头：待补句\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：需要补口型。',
          scene: { cast: { 0: { characterId: IDS.character } } },
        },
        {
          key: 'normal-done',
          fidelity: 'storyboard-dialogue',
          script: '镜头：已认可镜\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：已经定好的表演。',
          scene: { cast: { 0: { characterId: IDS.character } } },
        },
        {
          key: 'thought-shot',
          fidelity: 'storyboard-dialogue',
          script: '镜头：心声镜\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：心里想想。',
          scene: { cast: { 0: { characterId: IDS.character } } },
          performance: { mode: 'thought' },
        },
        {
          key: 'narration-shot',
          fidelity: 'storyboard-dialogue',
          script: '镜头：旁白镜\n时长：3000ms\n出场：熊猫\n对白：\n旁白：这时候天黑了。',
          scene: { cast: { 0: { characterId: IDS.character } } },
        },
      ],
    });

    const validLevels = Array.from({ length: 30 }, (_, i) => ({ timeMs: i * 40, level: i >= 4 && i < 20 ? 0.6 : 0 }));
    // Ordinal 1 lacks analysis, ordinal 2 has valid analysis, ordinal 3 is thought, ordinal 4 is narration
    const planned = planMixedEpisodeSheet(project, sheet, { 1: audioId, 2: audioId, 3: audioId, 4: audioId }, { 2: validLevels });
    expect(planned.receipt.pendingMouthAnalysis?.map(row => row.shotKey)).toEqual(['normal-pending']);

    // Verify back-facing and occluded-mouth story exceptions
    const created = ProjectSchema.parse(planned.creation!.project);
    const service = new DialogueService();
    const shot2 = created.shots[1]!;
    const line2 = shot2.dialogues[0]!;
    const backFacingProject = service.update(created, {
      shotId: shot2.id,
      dialogueId: line2.id,
      speechPerformance: 'back-facing',
    });
    const backFacingShot = backFacingProject.shots[1]!;
    expect(resolveStoryMouthException(backFacingShot.dialogues[0]!)).toEqual({
      exempt: true,
      reason: 'back-facing',
    });
    const backFacingEval = projectShotDialogueVisual(
      backFacingProject,
      backFacingShot,
      evaluateShotAtTime(backFacingShot, line2.startMs + 240, backFacingProject),
    ).layers.find(l => l.id === line2.speakerLayerId)!;
    expect(backFacingEval.mouthOverrideAssetId).toBeNull();

    const occludedProject = service.update(created, {
      shotId: shot2.id,
      dialogueId: line2.id,
      speechPerformance: 'occluded-mouth',
    });
    const occludedShot = occludedProject.shots[1]!;
    expect(resolveStoryMouthException(occludedShot.dialogues[0]!)).toEqual({
      exempt: true,
      reason: 'occluded-mouth',
    });
    const occludedEval = projectShotDialogueVisual(
      occludedProject,
      occludedShot,
      evaluateShotAtTime(occludedShot, line2.startMs + 240, occludedProject),
    ).layers.find(l => l.id === line2.speakerLayerId)!;
    expect(occludedEval.mouthOverrideAssetId).toBeNull();

    // Also verify reviewMark intentionalOcclusion with regionKind: 'mouth'
    const markShot: Shot = {
      ...shot2,
      reviewMarks: [{
        id: randomUUID(),
        timeMs: line2.startMs + 200,
        range: { startMs: line2.startMs, endMs: line2.endMs },
        tool: 'box',
        points: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
        intentionalOcclusion: [{
          evidence: 'author-intent-registration',
          scope: 'f'.repeat(64),
          authoring: {
            projectId: created.id,
            shotId: shot2.id,
            markId: randomUUID(),
            occurrence: { sequenceId: randomUUID(), occurrenceId: randomUUID(), sourceInMs: 0, sourceOutMs: shot2.durationMs, rate: 1 },
            target: { layerId: line2.speakerLayerId!, name: '熊猫', position: { x: 0, y: 0 } },
            points: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
            tool: 'box',
            timeMs: line2.startMs + 200,
            range: { startMs: line2.startMs, endMs: line2.endMs },
            camera: false,
            fps: created.fps,
            width: created.width,
            height: created.height,
          },
          pixelEvidence: 'unknown',
          retainedPicture: {
            jobId: randomUUID(),
            projectId: created.id,
            shotId: shot2.id,
            sequenceId: randomUUID(),
            occurrenceId: randomUUID(),
            candidateId: randomUUID(),
            candidateVersion: 1,
            revision: 1,
            frame: 5,
            timeMs: line2.startMs + 200,
            sourceTimeMs: line2.startMs + 200,
            subjectLayerId: line2.speakerLayerId!,
            occluderLayerId: shot2.layers[0]!.id === line2.speakerLayerId ? randomUUID() : shot2.layers[0]!.id,
            regionKind: 'mouth',
            region: { x: 10, y: 10, width: 20, height: 20 },
            pngSha256: 'a'.repeat(64),
            coveredPixels: 400,
            exposedPixels: 0,
            unknownPixels: 0,
          },
          frames: [{ frame: 5, digest: 'a'.repeat(64) }],
        }],
      }],
    };
    const sampleTime = line2.startMs + 240;
    expect(evaluateShotAtTime(markShot, sampleTime, created).layers)
      .toEqual(evaluateShotAtTime(shot2, sampleTime, created).layers);

    // Single-line fill for ONLY shot 0 leaves shots 1, 2, 3 bit-for-bit identical, with clean single Undo + save/reopen
    const filledSteps = buildUnifiedRecordingSpeechSteps({
      sha256: sha,
      durationMs: 1200,
      energyLevels: validLevels,
      mode: 'energy',
    })!;
    editorProjectStore.open('C:/tmp/single-fill-2751.pandastage', created);
    const beforeFill = editorProjectStore.getSnapshot()!;
    const filled = applyDesktopSoundEdit(beforeFill.project, {
      name: 'dialogue.edit', expectedRevision: beforeFill.revision,
      session: { sessionId: randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()!, projectId: created.id },
      shotId: created.shots[0]!.id, dialogueId: created.shots[0]!.dialogues[0]!.id,
      edit: { kind: 'voice.bind', source: { assetId: audioId } },
    }, () => undefined, new Map([[audioId, filledSteps]])).project;
    expect(filled.shots[0]!.dialogues[0]!.speechSteps).toEqual(filledSteps);
    expect(filled.shots[1]).toBe(beforeFill.project.shots[1]);
    expect(filled.shots[2]).toBe(beforeFill.project.shots[2]);
    expect(filled.shots[3]).toBe(beforeFill.project.shots[3]);

    editorProjectStore.updateProject(filled, '补单句口型');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(beforeFill.project.shots);
    expect(editorProjectStore.redo()).toBe(true);
    const reopened = await saveAndReopenProject(editorProjectStore.getSnapshot()!.project);
    expect(reopened.shots[0]!.dialogues[0]!.speechSteps).toEqual(filledSteps);
    expect(reopened.shots.slice(1)).toEqual(beforeFill.project.shots.slice(1));
  });
});
