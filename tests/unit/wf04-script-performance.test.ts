import { directorPreviewProject, summarizeDirectorIntent } from '../../src/domain/scene/director-intent-report';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { applyDirectorStylePass, saveDirectorStyle, BUILTIN_DIRECTOR_STYLES } from '../../src/domain/scene/director-style-pass';
import { prepareShotCamera } from '../../src/domain/shot-camera';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { scriptReworkDialogueOptions } from '../../src/domain/scene/scriptReworkDialogueOptions';
import { captureGenesisScriptSource, planGenesisScriptUpdate } from '../../src/domain/scene/genesisScriptUpdate';
import { TimelineEventBatchService } from '../../src/domain/services/TimelineEventBatchService';
import { describe, expect, it } from 'vitest';
import {
  CharacterService, DialogueService, LayerMotionService,
  ProjectSchema,
  applyScriptPerformancePlan,
  createDraftRowIdGenerator,
  dialogueDraftSpeakerKey,
  isScriptPerformancePlanStale,
  planScriptPerformance,
  saveActionRecipe,
  type AudioAsset,
  type Character,
  type Project,
} from '../../src/domain';
import { IDS } from './domain/testProject';
import { characterActionGraphicFixture } from '../helpers/characterActionGraphicFixture';

const AUDIO_IDS = {
  a1: '14140000-0000-4000-8000-000000000001',
  a2: '14140000-0000-4000-8000-000000000002',
  a3: '14140000-0000-4000-8000-000000000003',
  a4: '14140000-0000-4000-8000-000000000004',
  a5: '14140000-0000-4000-8000-000000000005',
  a6: '14140000-0000-4000-8000-000000000006',
  a7: '14140000-0000-4000-8000-000000000007',
  a8: '14140000-0000-4000-8000-000000000008',
};

const CHAR2_ID = '14140000-0000-4000-8000-000000000101';
const CHAR2_EXPR_NORMAL = '14140000-0000-4000-8000-000000000102';
const CHAR2_EXPR_ANGRY = '14140000-0000-4000-8000-000000000103';
const CHAR2_VOICE_ID = '14140000-0000-4000-8000-000000000104';
const RECIPE_STEP_ID = '14140000-0000-4000-8000-000000000301';

function makeAudioAsset(
  id: string,
  name: string,
  durationMs: number,
): AudioAsset {
  return {
    id,
    kind: 'audio',
    name,
    relativePath: `assets/audio/${name}.wav`,
    mimeType: 'audio/wav',
    sha256: id.replaceAll('-', '').padEnd(64, 'a').slice(0, 64),
    durationMs,
  };
}

function buildWf04Project(): Project {
  const base = characterActionGraphicFixture(false);
  const baseChar = base.characters[0]!;
  const char1: Character = {
    ...baseChar,
    name: '师兄',
  };

  const char2: Character = {
    id: CHAR2_ID,
    name: '小师妹',
    mode: 'single-image',
    baseAssetId: IDS.assetChar,
    defaultVoiceProfileId: CHAR2_VOICE_ID,
    defaultScale: 1,
    defaultFlipX: false,
    defaultExpressionId: CHAR2_EXPR_NORMAL,
    expressions: [
      {
        id: CHAR2_EXPR_NORMAL,
        name: '开心',
        assetId: IDS.assetChar,
      },
      {
        id: CHAR2_EXPR_ANGRY,
        name: '生气',
        assetId: IDS.assetChar2,
      },
    ],
  };

  const audioAssets: AudioAsset[] = [
    makeAudioAsset(AUDIO_IDS.a1, '1_师兄', 1_800),
    makeAudioAsset(AUDIO_IDS.a2, '2_小师妹', 2_400),
    makeAudioAsset(AUDIO_IDS.a3, '3_小师妹', 1_600),
    makeAudioAsset(AUDIO_IDS.a4, '4_师兄', 1_500),
    makeAudioAsset(AUDIO_IDS.a5, '5_师兄', 1_200),
    makeAudioAsset(AUDIO_IDS.a6, '6_小师妹', 1_200),
    makeAudioAsset(AUDIO_IDS.a7, '7_师兄', 1_200),
    makeAudioAsset(AUDIO_IDS.a8, '8_小师妹', 1_200),
  ];

  const withAssets = ProjectSchema.parse({
    ...base,
    assets: [...base.assets, ...audioAssets],
    characters: [char1, char2],
    voiceProfiles: [
      ...base.voiceProfiles,
      {
        id: CHAR2_VOICE_ID,
        name: '小师妹配音',
        characterId: CHAR2_ID,
        locale: 'zh-CN',
        rate: 1,
        pitch: 0,
      },
    ],
  });

  return saveActionRecipe(withAssets, {
    name: '强调登场',
    steps: [
      {
        id: RECIPE_STEP_ID,
        kind: 'preset',
        presetId: 'scale-emphasis',
        offsetMs: 0,
        durationMs: 500,
        parameters: { scaleFactor: 1.25 },
      },
    ],
  });
}

function buildMotionRecipeProject(): Project {
  const base = buildWf04Project();
  const presetId = crypto.randomUUID();
  return saveActionRecipe(ProjectSchema.parse({
    ...base,
    assets: base.assets.map((asset) => asset.id === AUDIO_IDS.a1 ? { ...asset, durationMs: 800 } : asset),
    userMotionPresets: [{
      id: presetId, name: '长位移', durationFrames: 48,
      tracks: [{
        property: 'transform.offsetX',
        keys: [
          { frameOffset: 0, value: 0, interpolationToNext: 'linear' },
          { frameOffset: 48, value: 100, interpolationToNext: 'step' },
        ],
      }],
    }],
  }), {
    name: '移动配方',
    steps: [{ id: crypto.randomUUID(), kind: 'motion', presetId, offsetMs: 0 }],
  });
}

const MOTION_RECIPE_SCRIPT = [
  '镜头：运动配方', '时长：1500ms', '出场：师兄', '对白：',
  '师兄：第一句。', '表演：', '1｜配方｜移动配方',
].join('\n');

describe('WF-04 shared script & performance planner and applier', () => {
  it('claims per-property recipe artifacts created at an already-keyed timestamp', () => {
    let project = buildMotionRecipeProject();
    project = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === IDS.layerChar
            ? { ...layer, cameraSpace: 'screen' as const }
            : layer,
        ),
      })),
    });
    project = new LayerMotionService().applyKeys(
      project,
      { shotId: IDS.shot, layerId: IDS.layerChar, timeMs: 0 },
      { 'transform.scaleX': 1.5 },
    );
    const plan = planScriptPerformance(project, MOTION_RECIPE_SCRIPT, {
      extendShotForPerformance: true,
    });
    const row = plan.performances.find(
      (performance) => performance.status === 'ready',
    )!;
    expect(row).toBeDefined();
    expect(row.motionKeyTimes).toContain(0);
    const identity = row.motionKeys?.find((entry) => entry.timeMs === 0);
    expect(identity).toBeDefined();
    expect(identity!.properties).toContain('transform.offsetX');
    expect(identity!.properties).not.toContain('transform.scaleX');
  });

  it('extends a 1500ms shot only to a 48-frame recipe motion end and persists the same preview keys', () => {
    const project = buildMotionRecipeProject();
    const script = MOTION_RECIPE_SCRIPT;
    const bounded = planScriptPerformance(project, script);
    expect(bounded.performances[0]).toMatchObject({
      issueCode: 'OUT_OF_SHOT_BOUNDS', startMs: 0, endMs: 2_000, requiredShotDurationMs: 2_000,
    });
    expect(bounded.blocks[0]!.finalDurationMs).toBe(1_500);
    const plan = planScriptPerformance(project, script, { extendShotForPerformance: true });
    expect(plan.performances[0]).toMatchObject({ status: 'ready', startMs: 0, endMs: 2_000 });
    expect(plan.performances[0]!.motionKeyTimes?.length).toBeGreaterThan(0);
    const applied = applyScriptPerformancePlan(project, plan, { allowPartialConfirm: false });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.message);
    const shot = applied.project.shots.at(-1)!;
    expect(shot).toEqual(plan.candidateProject!.shots.at(-1));
    expect(shot.durationMs).toBe(2_000);
    expect(shot.layers[0]!.shotMotion?.tracks?.[0]?.keys.map((key) => key.timeMs)).toEqual([0, 2_000]);
    expect(plan.performances[0]!.anchorCoverage).toEqual({ linked: 1, total: 2, protectedBase: 1 });
  });

  it('reports actual offset and restore frames in motion-only and mixed recipes', () => {
    const project = buildMotionRecipeProject();
    const recipe = project.actionRecipes!.at(-1)!;
    const motion = { ...recipe.steps[0]!, offsetMs: 100 };
    const fade = {
      id: crypto.randomUUID(), kind: 'preset', presetId: 'fade-in',
      offsetMs: 300, durationMs: 500,
    } as const;
    const script = MOTION_RECIPE_SCRIPT.replace('1500ms', '3000ms') + '｜偏移=+60ms';
    for (const steps of [[motion], [motion, fade]]) {
      const library = saveActionRecipe(project, { name: recipe.name, steps }, recipe.id);
      const plan = planScriptPerformance(library, script);
      const shot = plan.candidateProject!.shots.at(-1)!;
      const layer = shot.layers[0]!;
      expect(shot.durationMs).toBe(3_000);
      // 160ms rounds to frame 4; the 48-frame segment ends at frame 52.
      expect(layer.shotMotion?.tracks?.[0]?.keys.map((key) => key.timeMs)).toEqual([0, 167, 2167, 2208]);
      expect(plan.performances[0]).toMatchObject({ status: 'ready', startMs: 167, endMs: 2208 });
      expect(shot.timelineEvents).toHaveLength(steps.length - 1);
    }

    const offsetRecipe = saveActionRecipe(project, {
      name: recipe.name, steps: [{ ...motion, offsetMs: 1_600 }],
    }, recipe.id);
    const late = planScriptPerformance(offsetRecipe, MOTION_RECIPE_SCRIPT + '｜偏移=+60ms', {
      extendShotForPerformance: true,
    });
    const shot = late.candidateProject!.shots.at(-1)!;
    expect(late.performances[0]).toMatchObject({ status: 'ready', startMs: 1667, endMs: 3667 });
    expect(shot.durationMs).toBe(3667);
    expect(shot.layers[0]!.shotMotion?.tracks?.[0]?.keys.map((key) => key.timeMs)).toEqual([0, 1667, 3667]);
  });

  it('moves a complete anchored motion group when only one of its keys is selected with its dialogue', () => {
    const source = buildMotionRecipeProject();
    const plan = planScriptPerformance(source, MOTION_RECIPE_SCRIPT.replace('1500ms', '3500ms') + '｜偏移=+167ms');
    const project = plan.candidateProject!;
    const shot = project.shots.at(-1)!;
    const layer = shot.layers[0]!;
    const input = { shotId: shot.id, dialogueIds: [shot.dialogues[0]!.id], deltaMs: 42 };
    const batch = new TimelineEventBatchService();
    const single = batch.applyCrossTypeShift(project, { ...input, deltaMs: 41 });
    const keys = layer.shotMotion!.tracks[0]!.keys;
    expect(keys.map(key => key.timeMs)).toEqual([0, 167, 2167, 2208]);
    for (const selected of [[167], [167, 2167, 2208]]) {
      const mixed = batch.applyCrossTypeShift(project, { ...input, layerMotionSpans: [{
        id: 'chosen', layerId: layer.id, startMs: selected[0]!, endMs: selected.at(-1)!, keyTimesMs: selected,
      }] });
      const after = ProjectSchema.parse(JSON.parse(JSON.stringify(mixed))).shots.at(-1)!;
      expect(after.layers[0]!.shotMotion!.tracks[0]!.keys.map(key => key.timeMs)).toEqual([0, 208, 2208, 2250]);
      expect(after.layers).toEqual(single.shots.at(-1)!.layers);
      expect(after.dialogueAnchors).toEqual(single.shots.at(-1)!.dialogueAnchors);
    }
    const spacer = batch.applyInsertGap(project, { shotId: shot.id, atMs: 0, durationMs: 42 });
    expect(spacer.shots.at(-1)!.layers).toEqual(single.shots.at(-1)!.layers);
    const editor = new EditorProjectStore();
    editor.open('/anchor-example.pandastage', project);
    editor.editProject(before => batch.applyCrossTypeShift(before, { ...input, layerMotionSpans: [{
      id: 'one', layerId: layer.id, startMs: 167, endMs: 167, keyTimesMs: [167],
    }] }), '混合整体移动');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots.at(-1)!.layers).toEqual(single.shots.at(-1)!.layers);
    editor.clear();

    const withManual = ProjectSchema.parse({ ...project, shots: project.shots.map(item => item.id !== shot.id ? item : {
      ...shot, layers: shot.layers.map(item => item.id !== layer.id ? item : { ...item, shotMotion: {
        ...layer.shotMotion!, tracks: [...layer.shotMotion!.tracks, {
          target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetY',
          keys: [{ timeMs: 0, value: 0, interpolationToNext: 'step' }, { timeMs: 2167, value: 60, interpolationToNext: 'step' }],
        }],
      } }),
    }) });
    expect(() => batch.applyCrossTypeShift(withManual, { ...input, layerMotionSpans: [{
      id: 'one', layerId: layer.id, startMs: 167, endMs: 167, keyTimesMs: [167],
    }] })).toThrow('未选手工属性');
    expect(withManual.shots.at(-1)!.layers[0]!.shotMotion!.tracks[1]!.keys[1]!.timeMs).toBe(2167);
  });

  it.each([false, true])('updates clean owned motion in place (mixed recipe: %s)', (mixed) => {
    const base = buildMotionRecipeProject();
    const recipe = base.actionRecipes!.at(-1)!;
    const empty = saveActionRecipe({ ...base, shots: [] }, {
      name: recipe.name,
      steps: [...recipe.steps, ...(mixed ? [{
        id: crypto.randomUUID(), kind: 'preset' as const, presetId: 'fade-in' as const, offsetMs: 300, durationMs: 400,
      }] : [])],
    }, recipe.id);
    const input = MOTION_RECIPE_SCRIPT.replace('1500ms', '4000ms') + '｜偏移=+167ms';
    const initial = planScriptPerformance(empty, input, { bindSpeakerInstances: true });
    const live = ProjectSchema.parse(JSON.parse(JSON.stringify(captureGenesisScriptSource(initial))));
    const source = live.genesisScriptSources![0]!;
    const before = live.shots[0]!;
    const revised = input.replace('+167ms', '+500ms');
    const fresh = planScriptPerformance({ ...live, shots: [] }, revised, { bindSpeakerInstances: true });
    const request = { sourceId: source.id, revisionKey: 'g4-motion-update',
      blocks: { 1: before.id }, dialogues: { 1: before.dialogues[0]!.id },
      performances: { [fresh.performances[0]!.directiveId]: source.shots[0]!.performances[0]!.id } };
    const planned = planGenesisScriptUpdate(live, fresh, request);
    expect(planned.rows.find(row => row.kind === 'performance')).toMatchObject({ status: 'update' });
    const after = ProjectSchema.parse(JSON.parse(JSON.stringify(planned.project))).shots[0]!;
    expect(after.layers[0]!.shotMotion!.tracks[0]!.keys.map(key => key.timeMs)).toEqual([0, 500, 2500, 2542]);
    expect(after.layers[0]!.id).toBe(before.layers[0]!.id);
    expect(after.timelineEvents.map(event => event.id)).toEqual(before.timelineEvents.map(event => event.id));
    expect(after.dialogueAnchors?.map(anchor => anchor.id).sort()).toEqual(before.dialogueAnchors?.map(anchor => anchor.id).sort());
    expect(planGenesisScriptUpdate(planned.project, fresh, request).changed).toBe(false);
    const sample = (project: Project) => evaluateExportShotAtTime(project, project.shots[0]!, 417).layers
      .find(item => item.id === before.layers[0]!.id);
    expect(sample(planned.project)).not.toEqual(sample(live));
    if (!mixed) {
      const scoped = planGenesisScriptUpdate(live, fresh, { ...request, scope: { window: { startMs: 500, endMs: 2600 } } });
      expect(scoped.rows.find(row => row.kind === 'performance')).toMatchObject({ status: 'conflict',
        details: [expect.stringContaining('旧关键帧')] });
      expect(scoped.project.shots[0]!.layers[0]!.shotMotion).toEqual(before.layers[0]!.shotMotion);
      expect(sample(scoped.project)).toEqual(sample(live));
    }
    const layer = before.layers[0]!;
    const manual = ProjectSchema.parse({ ...live, shots: [{ ...before, layers: before.layers.map(item => item.id !== layer.id ? item : {
      ...item, shotMotion: { ...layer.shotMotion!, tracks: [...layer.shotMotion!.tracks, {
        target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetY',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'step' }, { timeMs: 500, value: 80, interpolationToNext: 'step' }],
      }] },
    }) }] });
    const protectedPlan = planGenesisScriptUpdate(manual, fresh, request);
    expect(protectedPlan.rows.find(row => row.kind === 'performance')?.status).toBe('conflict');
    expect(protectedPlan.project).toBe(manual);
  });

  it('skips bound-out motion, rejects missing or overlapping steps atomically, and catches preset changes', () => {
    const project = buildMotionRecipeProject();
    const recipe = project.actionRecipes!.at(-1)!;
    const motion = recipe.steps[0]!;
    const script = MOTION_RECIPE_SCRIPT + '\n1｜抖动｜时长=300ms';
    const plan = planScriptPerformance(project, script, { extendShotForPerformance: true });
    const preset = project.userMotionPresets![0]!;
    const updated = ProjectSchema.parse({
      ...project,
      userMotionPresets: [{
        ...preset,
        tracks: preset.tracks.map((track) => ({
          ...track, keys: track.keys.map((key, index) => index === 1 ? { ...key, value: 120 } : key),
        })),
      }],
    });
    expect(applyScriptPerformancePlan(updated, plan)).toMatchObject({ ok: false, errorCode: 'STALE_PLAN' });

    const skipped = planScriptPerformance(project, script, {
      overrides: { recipeBindingsByDirectiveId: { [plan.performances[0]!.directiveId]: { [motion.id]: null } } },
      extendShotForPerformance: true,
    });
    expect(skipped.performances[0]).toMatchObject({ status: 'ready', endMs: 0 });
    expect(skipped.blocks[0]!.finalDurationMs).toBe(1_500);
    expect(skipped.candidateProject!.shots.at(-1)!.layers[0]!.shotMotion?.tracks).toBeUndefined();
    expect(isScriptPerformancePlanStale(updated, skipped).stale).toBe(false);

    const conflict = saveActionRecipe(project, {
      name: recipe.name, steps: [motion, { ...motion, id: crypto.randomUUID(), offsetMs: 100 }],
    }, recipe.id);
    const missing = ProjectSchema.parse({ ...project, userMotionPresets: [] });
    for (const [input, message] of [[conflict, '重叠'], [missing, '找不到选择的运动预设']] as const) {
      const rejected = planScriptPerformance(input, script, { extendShotForPerformance: true });
      expect(rejected.performances[0]).toMatchObject({ issueCode: 'VALIDATION_FAILED', issueMessage: expect.stringContaining(message) });
      expect(rejected.performances[1]!.status).toBe('ready');
      expect(applyScriptPerformancePlan(input, rejected, { allowPartialConfirm: false }).ok).toBe(false);
      const result = applyScriptPerformancePlan(input, rejected, { allowPartialConfirm: true });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      const shot = result.project.shots.at(-1)!;
      expect(shot.durationMs).toBe(1_500);
      expect(shot.layers[0]!.shotMotion?.tracks).toBeUndefined();
      expect(shot.timelineEvents.map((event) => event.type)).toEqual(['shake']);
    }
  });

  it('U3 diagnoses recipe duration overrides and uses the authored range for extension and apply', () => {
    const project = saveActionRecipe(buildWf04Project(), {
      name: '长淡入',
      steps: [{
        id: crypto.randomUUID(), kind: 'preset', presetId: 'fade-in',
        offsetMs: 0, durationMs: 2_000, parameters: {},
      }],
    });
    const script = [
      '镜头：配方长度', '时长：1900ms', '出场：师兄',
      '对白：', '师兄：第一句。', '表演：',
      '1｜配方｜长淡入', '1｜抖动｜时长=300ms',
    ].join('\n');
    const overridden = planScriptPerformance(project, script.replace('｜长淡入', '｜长淡入｜时长=500ms'),
      { extendShotForPerformance: true });
    expect(overridden.performances[0]).toMatchObject({
      status: 'issue', issueCode: 'RECIPE_DURATION_OVERRIDE_UNSUPPORTED',
      startMs: 0, endMs: 2_000, eventIds: [],
    });
    expect(overridden.blocks[0]).toMatchObject({ finalDurationMs: 1900, extendedForPerformance: false });
    expect(overridden.readyPerformanceCount).toBe(1);
    expect(applyScriptPerformancePlan(project, overridden, { allowPartialConfirm: false }).ok).toBe(false);
    const partial = applyScriptPerformancePlan(project, overridden, { allowPartialConfirm: true });
    expect(partial.ok).toBe(true);
    if (!partial.ok) throw new Error('Could not apply the valid subset');
    expect(partial.project.shots.at(-1)!.timelineEvents.map((event) => event.type)).toEqual(['shake']);

    const bounded = planScriptPerformance(project, script);
    expect(bounded.performances[0]).toMatchObject({ issueCode: 'OUT_OF_SHOT_BOUNDS', requiredShotDurationMs: 2_000 });
    const extended = planScriptPerformance(project, script, { extendShotForPerformance: true });
    expect(extended.performances[0]).toMatchObject({ status: 'ready', startMs: 0, endMs: 2_000 });
    const applied = applyScriptPerformancePlan(project, extended);
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error('Could not apply the authored recipe');
    const shot = applied.project.shots.at(-1)!;
    expect(shot).toEqual(extended.candidateProject!.shots.at(-1));
    expect(shot.durationMs).toBe(2_000);
    expect(shot.timelineEvents.find((event) => event.type === 'opacity')).toMatchObject({ startMs: 0, endMs: 2_000 });
  });

  it('commits four unvoiced lines to formal timed dialogue without creating audio media', () => {
    const seed = buildWf04Project();
    const project = ProjectSchema.parse({
      ...seed, assets: seed.assets.filter((asset) => asset.kind !== 'audio'),
    });
    const script = [
      '镜头：先排字幕', '背景：背景', '出场：师兄、小师妹', '对白：',
      '师兄：等等。', '小师妹：我明白了，今天就出发！',
      '旁白：天亮了。', '师兄：好。', '表演：', '1｜抖动',
    ].join('\n');
    const plan = planScriptPerformance(project, script);
    expect(plan.scheduledDialogueCount).toBe(4);
    expect(plan.unreadyDialogueCount).toBe(0);
    expect(plan.performances[0]).toMatchObject({ status: 'ready', startMs: 0 });
    expect(plan.dialogues.every((row) => row.dialogueId && row.audioClipId === null)).toBe(true);
    const result = applyScriptPerformancePlan(project, plan);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Could not apply unvoiced script');
    const shot = result.project.shots.at(-1)!;
    expect(shot.audioClips).toEqual([]);
    expect(shot.dialogues.map((line) => line.text)).toEqual([
      '等等。', '我明白了，今天就出发！', '天亮了。', '好。',
    ]);
    expect(shot.dialogues[0]!.startMs).toBe(0);
    expect(shot.dialogues[1]!.startMs).toBe(shot.dialogues[0]!.endMs);
    expect(shot.dialogues[1]!.endMs - shot.dialogues[1]!.startMs).toBeGreaterThan(shot.dialogues[0]!.endMs);
    expect(shot.dialogues[2]).toMatchObject({ speakerType: 'narrator' });
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)))).toEqual(result.project);
  });

  it('plans and applies 2 shots with 4 real-audio lines, auto-extending shot without clipping, and >=3 editable actions in one commit', () => {
    const project = buildWf04Project();
    const script = [
      '镜头：宗门大厅',
      '背景：背景',
      '出场：师兄、小师妹',
      '站位：双人对话',
      '对白：',
      '师兄：听我解释。',
      '小师妹：你又偷懒了！',
      '表演：',
      '1｜抖动',
      '2｜表情｜生气',
      '---',
      '镜头：花园',
      '背景：背景',
      '出场：师兄、小师妹',
      '站位：双人对话',
      '对白：',
      '小师妹：快去修炼。',
      '师兄：知道了。',
      '表演：',
      '3｜淡入',
      '4｜移动｜x=1260｜y=760',
    ].join('\n');

    const plan = planScriptPerformance(project, script);
    expect(plan.applicableBlockCount).toBe(2);
    expect(plan.scheduledDialogueCount).toBe(4);
    expect(plan.readyPerformanceCount).toBe(4);
    expect(plan.issuePerformanceCount).toBe(0);
    expect(plan.hasIssues).toBe(false);

    // Shot 1 total real audio = 1800 + 2400 = 4200ms > default 3000ms -> extended cleanly!
    expect(plan.blocks[0]!.extendedForAudio).toBe(true);
    expect(plan.blocks[0]!.finalDurationMs).toBe(4_200);
    // Shot 2 total real audio = 1600 + 1500 = 3100ms > default 3000ms -> extended cleanly!
    expect(plan.blocks[1]!.extendedForAudio).toBe(true);
    expect(plan.blocks[1]!.finalDurationMs).toBe(3_100);

    // Dialogue ordinal -> draftRowId -> formal Dialogue.id mapping
    for (const perf of plan.performances) {
      expect(perf.status).toBe('ready');
      expect(perf.draftRowId).toBeTruthy();
      expect(perf.dialogueId).toBe(plan.dialogueIdByDraftRowId[perf.draftRowId!]);
      expect(perf.eventIds.length).toBeGreaterThanOrEqual(1);
    }

    const applied = applyScriptPerformancePlan(project, plan, {
      allowPartialConfirm: false,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    // Input project was never mutated
    expect(project.shots).toHaveLength(1);

    const shot1 = applied.project.shots.find((s) => s.name === '宗门大厅')!;
    const shot2 = applied.project.shots.find((s) => s.name === '花园')!;
    expect(shot1.durationMs).toBe(4_200);
    expect(shot1.dialogues).toHaveLength(2);
    expect(shot1.audioClips).toHaveLength(2);
    expect(shot1.dialogues[0]).toMatchObject({ startMs: 0, endMs: 1_800 });
    expect(shot1.dialogues[1]).toMatchObject({ startMs: 1_800, endMs: 4_200 });
    expect(shot1.timelineEvents.map((e) => e.type)).toEqual(['shake', 'expression']);

    expect(shot2.durationMs).toBe(3_100);
    expect(shot2.dialogues).toHaveLength(2);
    expect(shot2.audioClips).toHaveLength(2);
    expect(shot2.timelineEvents.map((e) => e.type)).toEqual(['opacity', 'move']);
    const moveEvt = shot2.timelineEvents.find((e) => e.type === 'move');
    expect(moveEvt?.type === 'move' && moveEvt.to).toEqual({ x: 1260, y: 760 });
  });

  it('supports all 8 basic performance directives plus official CharacterActionEvent and ActionRecipe', () => {
    const project = buildWf04Project();
    const script = [
      '镜头：全动作验证一',
      '背景：背景',
      '出场：师兄、小师妹',
      '站位：双人对话',
      '对白：',
      '师兄：第一句。',
      '小师妹：第二句。',
      '小师妹：第三句。',
      '师兄：第四句。',
      '表演：',
      '1｜左入场',
      '1｜角色动作｜挥手',
      '2｜右入场',
      '2｜配方｜强调登场',
      '3｜淡入',
      '4｜淡出',
      '---',
      '镜头：全动作验证二',
      '背景：背景',
      '出场：师兄、小师妹',
      '站位：双人对话',
      '对白：',
      '师兄：第五句。',
      '小师妹：第六句。',
      '师兄：第七句。',
      '小师妹：第八句。',
      '表演：',
      '5｜移动｜x=900｜y=640',
      '6｜放大｜1.4',
      '7｜抖动',
      '8｜表情｜生气',
    ].join('\n');

    const plan = planScriptPerformance(project, script);
    expect(plan.hasIssues).toBe(false);
    expect(plan.scheduledDialogueCount).toBe(8);
    expect(plan.readyPerformanceCount).toBe(10);

    const shot1 = plan.candidateProject!.shots.find((s) => s.name === '全动作验证一')!;
    const shot2 = plan.candidateProject!.shots.find((s) => s.name === '全动作验证二')!;

    expect(shot1.timelineEvents.map((e) => e.type)).toEqual([
      'move',
      'character-action',
      'move',
      'scale',
      'opacity',
      'opacity',
    ]);
    expect(shot2.timelineEvents.map((e) => e.type)).toEqual([
      'move',
      'scale',
      'shake',
      'expression',
    ]);
  });

  it('preserves stable draftRowId across dialogue edits/inserts and supports anchor offset/end timing', () => {
    const project = buildWf04Project();
    const initialScript = [
      '镜头：锚点测试',
      '出场：师兄、小师妹',
      '对白：',
      '师兄：听我解释。',
      '小师妹：你又偷懒了！',
      '表演：',
      '1｜抖动｜偏移=+200ms｜时长=400ms',
      '2｜淡出｜锚点=结尾｜偏移=-300ms｜时长=300ms',
    ].join('\n');

    const firstPlan = planScriptPerformance(project, initialScript);
    expect(firstPlan.hasIssues).toBe(false);
    expect(firstPlan.performances[0]).toMatchObject({ startMs: 200, endMs: 600 });
    expect(firstPlan.performances[1]).toMatchObject({ startMs: 3_900, endMs: 4_200 });

    const originalRow1Id = firstPlan.dialogues[0]!.draftRowId;
    const originalRow2Id = firstPlan.dialogues[1]!.draftRowId;

    // Insert a new line before row 2 and re-plan with previousDialogueRows
    const editedScript = [
      '镜头：锚点测试',
      '出场：师兄、小师妹',
      '对白：',
      '师兄：听我解释。',
      '师兄：新增的一句。',
      '小师妹：你又偷懒了！',
      '表演：',
      '1｜抖动',
    ].join('\n');

    const secondPlan = planScriptPerformance(project, editedScript, {
      previousDialogueRows: firstPlan.dialogueDraftRows,
    });
    expect(secondPlan.dialogues[0]!.draftRowId).toBe(originalRow1Id);
    expect(secondPlan.dialogues[2]!.draftRowId).toBe(originalRow2Id);
    expect(secondPlan.dialogues[1]!.draftRowId).not.toBe(originalRow1Id);
    expect(secondPlan.dialogues[1]!.draftRowId).not.toBe(originalRow2Id);
  });

  it('reports row-level feedback for missing actions, same-property conflicts, and shot-bounds overflow while allowing valid subset confirmation', () => {
    const project = buildWf04Project();
    const script = [
      '镜头：冲突与反馈',
      '背景：背景',
      '出场：师兄、小师妹',
      '站位：双人对话',
      '对白：',
      '师兄：第一句。',
      '小师妹：第二句。',
      '表演：',
      '1｜左入场',
      '1｜抖动',
      '1｜瞬移',
      '2｜表情｜不存在的表情',
      '2｜淡出｜锚点=结尾｜时长=500ms',
    ].join('\n');

    const plan = planScriptPerformance(project, script);
    expect(plan.hasIssues).toBe(true);
    expect(plan.readyPerformanceCount).toBe(1); // 1｜左入场 succeeds
    expect(plan.issuePerformanceCount).toBe(4);

    // 1｜抖动 conflicts on `position` with 1｜左入场
    expect(plan.performances[1]).toMatchObject({
      status: 'issue',
      issueCode: 'PROPERTY_CONFLICT',
    });
    // 1｜瞬移 is unknown action
    expect(plan.performances[2]).toMatchObject({
      status: 'issue',
      issueCode: 'PARSE_ISSUE',
    });
    // 2｜表情｜不存在的表情
    expect(plan.performances[3]).toMatchObject({
      status: 'issue',
      issueCode: 'EXPRESSION_NOT_FOUND',
    });
    // 2｜淡出 at endMs (4200..4700) overflows 4200ms shot
    expect(plan.performances[4]).toMatchObject({
      status: 'issue',
      issueCode: 'OUT_OF_SHOT_BOUNDS',
      requiredShotDurationMs: 4_700,
    });

    // Strict confirmation refuses without writing Project
    const refused = applyScriptPerformancePlan(project, plan, {
      allowPartialConfirm: false,
    });
    expect(refused).toMatchObject({ ok: false, errorCode: 'HAS_ISSUES' });

    // Explicit partial confirmation commits valid subset
    const partial = applyScriptPerformancePlan(project, plan, {
      allowPartialConfirm: true,
    });
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      const shot = partial.project.shots.find((s) => s.name === '冲突与反馈')!;
      expect(shot.timelineEvents).toHaveLength(1);
      expect(shot.timelineEvents[0]!.type).toBe('move');
    }

    // Opting in to extendShotForPerformance resolves the overflow row cleanly
    const extendedPlan = planScriptPerformance(project, script, {
      extendShotForPerformance: true,
    });
    expect(extendedPlan.performances[4]).toMatchObject({
      status: 'ready',
      startMs: 4_200,
      endMs: 4_700,
    });
    expect(extendedPlan.blocks[0]!.finalDurationMs).toBe(4_700);
    expect(extendedPlan.blocks[0]!.extendedForPerformance).toBe(true);

    // Stale check detects audio deletion before apply
    const mutatedProject = ProjectSchema.parse({
      ...project,
      assets: project.assets.filter((a) => a.id !== AUDIO_IDS.a1),
    });
    expect(isScriptPerformancePlanStale(mutatedProject, plan).stale).toBe(true);
    expect(applyScriptPerformancePlan(mutatedProject, plan)).toMatchObject({
      ok: false,
      errorCode: 'STALE_PLAN',
    });
  });

  it('R3: preserves deterministic audioAssetId and source ranges across same-speaker swap/insert, speaker change, manual swap/clear, and delete->add', () => {
    const base = buildWf04Project();
    // Give 师兄 two distinct numbered audio files: 1_师兄 (1800ms) and 2_师兄 (2200ms)
    const audio1 = makeAudioAsset(AUDIO_IDS.a1, '1_师兄', 1_800);
    const audio2 = makeAudioAsset(AUDIO_IDS.a2, '2_师兄', 2_200);
    const audioAlt = makeAudioAsset(AUDIO_IDS.a5, '5_师兄', 1_400);
    const project = ProjectSchema.parse({
      ...base,
      assets: [
        ...base.assets.filter((a) => a.kind !== 'audio'),
        audio1,
        audio2,
        audioAlt,
      ],
    });

    const nextDraftId = createDraftRowIdGenerator();
    const initialScript = [
      '镜头：同角色对白',
      '背景：背景',
      '出场：师兄、小师妹',
      '对白：',
      '师兄：先说第一句。',
      '师兄：再说第二句。',
    ].join('\n');

    const plan1 = planScriptPerformance(project, initialScript, {
      createDraftRowId: nextDraftId,
    });
    const rowA = plan1.dialogues[0]!;
    const rowB = plan1.dialogues[1]!;
    expect(rowA.audioMatch?.audioAssetId).toBe(audio1.id);
    expect(rowB.audioMatch?.audioAssetId).toBe(audio2.id);

    // Apply explicit source range on rowA via manual override
    const plan1WithRange = planScriptPerformance(project, initialScript, {
      previousDialogueRows: plan1.dialogueDraftRows,
      createDraftRowId: nextDraftId,
      overrides: {
        audioByDraftRowId: {
          [rowA.draftRowId]: {
            audioAssetId: audio1.id,
            sourceStartMs: 200,
            sourceEndMs: 1_200,
            speakerKey: dialogueDraftSpeakerKey({
              speakerType: 'character',
              characterId: project.characters[0]!.id,
            }),
          },
        },
      },
    });
    expect(plan1WithRange.dialogues[0]).toMatchObject({
      startMs: 0,
      endMs: 1_000,
    });
    expect(plan1WithRange.dialogueDraftRows[0]).toMatchObject({
      draftRowId: rowA.draftRowId,
      confirmedAudioAssetId: audio1.id,
      sourceStartMs: 200,
      sourceEndMs: 1_200,
    });

    // Swap the two lines of the same character AND insert a new line at the top!
    const swappedAndInserted = [
      '镜头：同角色对白',
      '背景：背景',
      '出场：师兄、小师妹',
      '对白：',
      '师兄：新插入的台词。',
      '师兄：再说第二句。',
      '师兄：先说第一句。',
    ].join('\n');

    const plan2 = planScriptPerformance(project, swappedAndInserted, {
      previousDialogueRows: plan1WithRange.dialogueDraftRows,
      createDraftRowId: nextDraftId,
    });
    // Row 2 (再说第二句) kept audio2; Row 3 (先说第一句) kept audio1 + source range [200, 1200)!
    expect(plan2.dialogues[1]!.draftRowId).toBe(rowB.draftRowId);
    expect(plan2.dialogues[1]!.audioMatch?.audioAssetId).toBe(audio2.id);
    expect(plan2.dialogues[2]!.draftRowId).toBe(rowA.draftRowId);
    expect(plan2.dialogues[2]!.audioMatch?.audioAssetId).toBe(audio1.id);
    expect(plan2.dialogues[2]!.audioMatch?.sourceStartMs).toBe(200);
    expect(plan2.dialogues[2]!.audioMatch?.sourceEndMs).toBe(1_200);
    // Newly inserted line at ordinal 1 must NOT steal audio1 (`1_师兄`)!
    expect(plan2.dialogues[0]!.draftRowId).not.toBe(rowA.draftRowId);
    expect(plan2.dialogues[0]!.draftRowId).not.toBe(rowB.draftRowId);
    expect(plan2.dialogues[0]!.status).toBe('draft-unready');
    expect(plan2.dialogues[0]!.issueCode).toBe('AUDIO_AMBIGUOUS');

    // Manual audio swap onto a different asset resets old source range, and explicit clear drops binding
    const plan3 = planScriptPerformance(project, swappedAndInserted, {
      previousDialogueRows: plan2.dialogueDraftRows,
      createDraftRowId: nextDraftId,
      overrides: {
        audioByDraftRowId: {
          [rowA.draftRowId]: {
            audioAssetId: audioAlt.id,
            speakerKey: dialogueDraftSpeakerKey({
              speakerType: 'character',
              characterId: project.characters[0]!.id,
            }),
          },
          [rowB.draftRowId]: {
            audioAssetId: null,
            speakerKey: dialogueDraftSpeakerKey({
              speakerType: 'character',
              characterId: project.characters[0]!.id,
            }),
          },
        },
      },
    });
    expect(plan3.dialogues[2]!.audioMatch).toMatchObject({
      audioAssetId: audioAlt.id,
      sourceStartMs: 0,
      sourceEndMs: 1_400,
    });
    expect(plan3.dialogues[1]).toMatchObject({ status: 'scheduled', audioClipId: null });
    expect(plan3.dialogueDraftRows[1]!.confirmedAudioAssetId).toBeUndefined();

    // Changing speaker on an existing line must NOT inherit old character's audio or manual override
    const speakerChanged = [
      '镜头：同角色对白',
      '背景：背景',
      '出场：师兄、小师妹',
      '对白：',
      '小师妹：先说第一句。',
    ].join('\n');
    const plan4 = planScriptPerformance(project, speakerChanged, {
      previousDialogueRows: plan3.dialogueDraftRows,
      createDraftRowId: nextDraftId,
      overrides: {
        audioByDraftRowId: {
          [rowA.draftRowId]: {
            audioAssetId: audioAlt.id,
            speakerKey: dialogueDraftSpeakerKey({
              speakerType: 'character',
              characterId: project.characters[0]!.id,
            }),
          },
        },
      },
    });
    expect(plan4.dialogues[0]!.draftRowId).not.toBe(rowA.draftRowId);
    expect(plan4.dialogues[0]!.audioMatch?.audioAssetId).toBeNull();
  });

  it('stale-plan audit: detects same-ID ActionRecipe content edits and refuses bypassing allowPartialConfirm', () => {
    const project = buildWf04Project();
    const script = [
      '镜头：配方校验',
      '背景：背景',
      '出场：师兄、小师妹',
      '对白：',
      '师兄：第一句。',
      '小师妹：第二句。',
      '表演：',
      '2｜配方｜强调登场',
    ].join('\n');

    const plan = planScriptPerformance(project, script);
    expect(plan.hasIssues).toBe(false);
    expect(plan.readyPerformanceCount).toBe(1);

    // Mutate the SAME-ID recipe's step duration so it now overflows the 4200ms shot!
    const mutatedRecipeProject = ProjectSchema.parse({
      ...project,
      actionRecipes: (project.actionRecipes ?? []).map((recipe) => ({
        ...recipe,
        steps: recipe.steps.map((step) =>
          step.kind === 'preset' ? { ...step, durationMs: 5_000 } : step,
        ),
      })),
    });

    const stale = isScriptPerformancePlanStale(mutatedRecipeProject, plan);
    expect(stale.stale).toBe(true);
    const applied = applyScriptPerformancePlan(mutatedRecipeProject, plan, {
      allowPartialConfirm: false,
    });
    expect(applied).toMatchObject({ ok: false, errorCode: 'STALE_PLAN' });
  });

  it('applies one existing camera preset from the script and reports real camera key times', () => {
    const base = buildWf04Project();
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) => ({
        ...shot,
        camera: { mode: 'manual' as const, keys: [] },
      })),
    });
    const script = [
      '镜头：运镜测试',
      '时长：3000ms',
      '出场：师兄',
      '对白：',
      '师兄：第一句。',
      '表演：',
      '1｜运镜｜预设=推近｜时长=600ms',
    ].join('\n');

    const plan = planScriptPerformance(project, script);
    expect(plan.performances[0]).toMatchObject({
      status: 'ready',
      property: 'camera',
      startMs: 0,
      // 600ms snaps to the 583ms frame boundary; the report follows the real key.
      endMs: 583,
      cameraPreset: 'push-in',
    });
    expect(plan.performances[0]!.cameraKeyTimes).toEqual([0, 583]);

    expect(plan.performances[0]!.anchorCoverage).toEqual({
      linked: 1, total: 2, protectedBase: 1,
    });
    const original = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.candidateProject)));
    const shotId = original.shots.at(-1)!.id;
    const moved = new DialogueService().move(original, {
      shotId, dialogueId: original.shots.at(-1)!.dialogues[0]!.id, deltaMs: 42,
    });
    expect(moved.shots.at(-1)!.camera!.keys.map(key => key.timeMs)).toEqual([0, 625]);

    const applied = applyScriptPerformancePlan(project, plan, {
      allowPartialConfirm: false,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.message);
    const shot = applied.project.shots.at(-1)!;
    expect(shot.camera?.mode).toBe('manual');
    expect(shot.camera?.keys.length).toBeGreaterThan(0);
    expect(shot.timelineEvents).toHaveLength(0);
  });

  it('reports the snapped camera keys for a non-frame-aligned anchor', () => {
    const base = buildWf04Project();
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) => ({
        ...shot,
        camera: { mode: 'manual' as const, keys: [] },
      })),
    });
    const script = [
      '镜头：运镜测试',
      '时长：3000ms',
      '出场：师兄',
      '对白：',
      '师兄：第一句。',
      '表演：',
      '1｜运镜｜预设=推近｜时长=500ms｜偏移=100ms',
    ].join('\n');

    const plan = planScriptPerformance(project, script);
    expect(plan.performances[0]).toMatchObject({
      status: 'ready',
      property: 'camera',
      // 100ms snaps to 83ms on the 24fps grid; the un-snapped 600ms end is not
      // the real range end either.
      startMs: 83,
      endMs: 583,
    });
    expect(plan.performances[0]!.cameraKeyTimes).toEqual([83, 583]);

    const applied = applyScriptPerformancePlan(project, plan, {
      allowPartialConfirm: false,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.message);
    const shot = applied.project.shots.at(-1)!;
    expect(
      [...(shot.camera?.keys ?? [])].map((key) => key.timeMs).sort((a, b) => a - b),
    ).toEqual([83, 583]);
    const link = shot.dialogueAnchors![0]!;
    expect(link.target.kind).toBe('camera');
    const moved = new DialogueService().move(applied.project, {
      shotId: shot.id, dialogueId: shot.dialogues[0]!.id, deltaMs: 42,
    });
    const next = moved.shots.at(-1)!;
    expect(next.camera?.keys.map(key => key.timeMs)).toEqual([125, 625]);
    expect(next.dialogueAnchors![0]!.offsetMs).toBe(125 - next.dialogues[0]!.startMs);
    const detached = ProjectSchema.parse({ ...moved, shots: moved.shots.map(item => item.id === next.id
      ? { ...item, camera: { ...next.camera!, keys: next.camera!.keys.slice(1) } } : item) });
    expect(detached.shots.at(-1)!.dialogueAnchors).toBeUndefined();
    expect(detached.shots.at(-1)!.camera?.keys[0]?.dialogueAnchorId).toBeUndefined();

  });

  it('refuses an overflowing camera directive without authorization and keeps the shot intact', () => {
    const base = buildWf04Project();
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) => ({
        ...shot,
        camera: { mode: 'manual' as const, keys: [] },
      })),
    });
    const script = [
      '镜头：运镜测试',
      '时长：3000ms',
      '出场：师兄',
      '对白：',
      '师兄：第一句。',
      '表演：',
      '1｜运镜｜预设=推近｜时长=600ms｜偏移=2800ms',
    ].join('\n');

    const plan = planScriptPerformance(project, script);
    const row = plan.performances[0]!;
    expect(row.status).toBe('issue');
    expect(row.issueCode).toBe('OUT_OF_SHOT_BOUNDS');
    expect(row.requiredShotDurationMs).toBe(row.endMs);

    const applied = applyScriptPerformancePlan(project, plan, {
      allowPartialConfirm: true,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.message);
    // Unauthorized overflow never grows the shot.
    expect(applied.project.shots.at(-1)!.durationMs).toBe(3_000);
    expect(applied.project.shots.at(-1)!.camera?.keys ?? []).toHaveLength(0);
  });

  it('extends the shot for an authorized camera directive using the real snapped range', () => {
    const base = buildWf04Project();
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) => ({
        ...shot,
        camera: { mode: 'manual' as const, keys: [] },
      })),
    });
    const script = [
      '镜头：运镜测试',
      '时长：3000ms',
      '出场：师兄',
      '对白：',
      '师兄：第一句。',
      '表演：',
      '1｜运镜｜预设=推近｜时长=600ms｜偏移=2800ms',
    ].join('\n');

    const plan = planScriptPerformance({
      ...project,
    }, script, { extendShotForPerformance: true });
    const row = plan.performances[0]!;
    expect(row.status).toBe('ready');
    expect(row.requiredShotDurationMs).toBeGreaterThan(3_000);
    expect(row.requiredShotDurationMs).toBe(row.endMs);
    expect(row.cameraKeyTimes).toEqual([row.startMs, row.endMs]);

    const applied = applyScriptPerformancePlan(project, plan, {
      allowPartialConfirm: false,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.message);
    const shot = applied.project.shots.at(-1)!;
    // The extension equals the preset plan's real (snapped) end, not the raw
    // 3400ms request.
    expect(shot.durationMs).toBe(row.requiredShotDurationMs);
    expect(
      [...(shot.camera?.keys ?? [])].map((key) => key.timeMs).sort((a, b) => a - b),
    ).toEqual([row.startMs, row.endMs]);
  });

  it('extends a 1000ms shot to 1042ms when upward start snapping (21ms -> 42ms) pushes 21+979ms past the shot end (R3-P2-02)', () => {
    const base = buildWf04Project();
    const audio1000 = makeAudioAsset(AUDIO_IDS.a1, '1_师兄', 1_000);
    const project = ProjectSchema.parse({
      ...base,
      assets: [
        ...base.assets.filter((asset) => asset.id !== AUDIO_IDS.a1),
        audio1000,
      ],
      shots: base.shots.map((shot) => ({
        ...shot,
        camera: { mode: 'manual' as const, keys: [] },
      })),
    });
    const script = [
      '镜头：向上吸附越界测试',
      '时长：1000ms',
      '出场：师兄',
      '对白：',
      '师兄：正好一秒。',
      '表演：',
      '1｜运镜｜预设=推近｜偏移=21ms｜时长=979ms',
    ].join('\n');

    // Unauthorized: raw end is 1000ms, but snapped start 42ms + 979ms -> 1042ms
    // overflows the 1000ms shot; must diagnose OUT_OF_SHOT_BOUNDS and not grow.
    const unauthorized = planScriptPerformance(project, script);
    expect(unauthorized.performances[0]).toMatchObject({
      status: 'issue',
      issueCode: 'OUT_OF_SHOT_BOUNDS',
      startMs: 42,
      endMs: 1_042,
      requiredShotDurationMs: 1_042,
    });
    const partialApplied = applyScriptPerformancePlan(project, unauthorized, {
      allowPartialConfirm: true,
    });
    expect(partialApplied.ok).toBe(true);
    if (!partialApplied.ok) throw new Error(partialApplied.message);
    const untouchedShot = partialApplied.project.shots.at(-1)!;
    expect(untouchedShot.durationMs).toBe(1_000);
    expect(untouchedShot.camera?.keys ?? []).toHaveLength(0);

    // Authorized: extends shot to 1042ms and writes real keys at [42, 1042].
    const authorized = planScriptPerformance(project, script, {
      extendShotForPerformance: true,
    });
    expect(authorized.performances[0]).toMatchObject({
      status: 'ready',
      property: 'camera',
      startMs: 42,
      endMs: 1_042,
      requiredShotDurationMs: 1_042,
      cameraKeyTimes: [42, 1_042],
    });
    expect(authorized.blocks[0]).toMatchObject({
      finalDurationMs: 1_042,
      extendedForPerformance: true,
    });

    const applied = applyScriptPerformancePlan(project, authorized, {
      allowPartialConfirm: false,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.message);
    const extendedShot = applied.project.shots.at(-1)!;
    expect(extendedShot.durationMs).toBe(1_042);
    expect(
      [...(extendedShot.camera?.keys ?? [])]
        .map((key) => key.timeMs)
        .sort((a, b) => a - b),
    ).toEqual([42, 1_042]);
  });

  it('does not extend the shot on downward snap that fits inside duration and leaves no partial extension on camera key conflict (R3-P2-02)', () => {
    const base = buildWf04Project();
    const audio1000 = makeAudioAsset(AUDIO_IDS.a1, '1_师兄', 1_000);
    const project = ProjectSchema.parse({
      ...base,
      assets: [
        ...base.assets.filter((asset) => asset.id !== AUDIO_IDS.a1),
        audio1000,
      ],
      shots: base.shots.map((shot) => ({
        ...shot,
        camera: { mode: 'manual' as const, keys: [] },
      })),
    });

    // Downward snap: start=20ms snaps down to 0ms, 0+985ms snaps to 1000ms -> fits without extension.
    const downwardScript = [
      '镜头：向下吸附不延长',
      '时长：1000ms',
      '出场：师兄',
      '对白：',
      '师兄：正好一秒。',
      '表演：',
      '1｜运镜｜预设=推近｜偏移=20ms｜时长=985ms',
    ].join('\n');
    const downwardPlan = planScriptPerformance(project, downwardScript);
    expect(downwardPlan.performances[0]).toMatchObject({
      status: 'ready',
      startMs: 0,
      endMs: 1_000,
      requiredShotDurationMs: null,
      cameraKeyTimes: [0, 1_000],
    });
    expect(downwardPlan.blocks[0]!.finalDurationMs).toBe(1_000);
    expect(downwardPlan.blocks[0]!.extendedForPerformance).toBe(false);

    // Conflicting second camera directive that also overflows: even with
    // extendShotForPerformance=true, the conflict fails without growing the shot.
    const conflictScript = [
      '镜头：运镜冲突不留半成品',
      '时长：1000ms',
      '出场：师兄',
      '对白：',
      '师兄：正好一秒。',
      '表演：',
      '1｜运镜｜预设=推近｜偏移=0ms｜时长=500ms',
      '1｜运镜｜预设=拉远｜偏移=21ms｜时长=979ms',
    ].join('\n');
    const conflictPlan = planScriptPerformance(project, conflictScript, {
      extendShotForPerformance: true,
    });
    expect(conflictPlan.performances[0]).toMatchObject({
      status: 'ready',
      startMs: 0,
      endMs: 500,
    });
    expect(conflictPlan.performances[1]).toMatchObject({
      status: 'issue',
      issueCode: 'CAMERA_PRESET_FAILED',
    });
    expect(conflictPlan.blocks[0]!.finalDurationMs).toBe(1_000);
    expect(conflictPlan.blocks[0]!.extendedForPerformance).toBe(false);
  });

  it('reports an unsupported camera parameter locally without blocking other directives', () => {
    const base = buildWf04Project();
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) => ({
        ...shot,
        camera: { mode: 'manual' as const, keys: [] },
      })),
    });
    const script = [
      '镜头：运镜测试',
      '时长：3000ms',
      '出场：师兄',
      '对白：',
      '师兄：第一句。',
      '表演：',
      '1｜运镜｜乱写=1',
    ].join('\n');
    const plan = planScriptPerformance(project, script);
    expect(plan.performances[0]).toMatchObject({
      status: 'issue',
      issueCode: 'PARSE_ISSUE',
    });
  });
});

it('rehearses the same voiced dialogue with contrasting real framing, blocking and timed reactions before applying one style', () => {
  const project = buildWf04Project();
  const originalJson = JSON.stringify(project);
  const script = [
    '镜头：门口交接', '时长：6000ms', '背景：背景', '出场：师兄、小师妹', '站位：双人对话',
    '对白：', '师兄：你怎么把包裹送来了？', '小师妹：你自己刚才签收了。', '表演：', '1｜抖动｜时长=300ms',
  ].join('\n');
  const quiet = planScriptPerformance(project, script, { direction: { styleId: 'restrained' }, bindSpeakerInstances: true });
  const broad = planScriptPerformance(project, script, { direction: { styleId: 'exaggerated', alternateStyleId: 'restrained', keepTake: true, beats: [
    { ordinal: 1, kind: 'pause', pauseMs: 460 }, { ordinal: 2, kind: 'punchline', importance: 1.5 },
  ] }, bindSpeakerInstances: true });
  const quietShot = quiet.candidateProject!.shots.find(row => row.id === quiet.createdShotIds[0])!;
  const broadShot = broad.candidateProject!.shots.find(row => row.id === broad.createdShotIds[0])!;
  expect(quietShot.direction?.style.name).toBe('克制');
  expect(broadShot.direction?.style.name).toBe('夸张');
  expect(quietShot.audioClips.map(row => row.assetId)).toEqual(broadShot.audioClips.map(row => row.assetId));
  expect(quietShot.audioClips.length).toBe(2);
  expect(broadShot.dialogues[1]!.startMs).toBeGreaterThan(quietShot.dialogues[1]!.startMs + 200);
  const quietZoom = prepareShotCamera(quiet.candidateProject!, quietShot, 'static')(3_000)?.zoom;
  const broadZoom = prepareShotCamera(broad.candidateProject!, broadShot, 'static')(3_000)?.zoom;
  expect(broadZoom).toBeGreaterThan(quietZoom ?? 0);
  const castX = (shot: typeof quietShot) => shot.layers.filter(layer => layer.source.kind === 'character').map(layer => layer.x);
  expect(castX(quietShot)).not.toEqual(castX(broadShot));
  expect(quiet.performances.some(row => row.directiveId.startsWith('director:') && row.status === 'ready')).toBe(true);
  expect(broad.performances.find(row => row.directiveId === 'director:1:reaction')?.startMs).not
    .toBe(quiet.performances.find(row => row.directiveId === 'director:1:reaction')?.startMs);
  expect(JSON.stringify(project)).toBe(originalJson);
  const chosen = applyScriptPerformancePlan(project, broad);
  if (!chosen.ok) throw new Error(chosen.message);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(chosen.project)));
  expect(reopened.shots.filter(row => row.direction?.style.id === 'exaggerated')).toHaveLength(1);
  expect(reopened.shots.some(row => row.direction?.style.id === 'restrained')).toBe(false);
  const takes = reopened.shotTakes?.find(row => row.shotId === broadShot.id);
  if (!takes) throw new Error('No saved alternate take.');
  const quietTake = takes.takes.find(row => row.name === '克制')!;
  const switched = editShotTake(reopened, broadShot.id, { kind: 'switch', takeId: quietTake.id });
  expect(switched.shots.find(row => row.id === broadShot.id)?.direction?.style.id).toBe('restrained');
  expect(reopened.shots.find(row => row.id === broadShot.id)?.direction?.style.id).toBe('exaggerated');
});

it('saves a reusable directing rule without replacing the built-in profiles or the legacy script path', () => {
  const project = buildWf04Project();
  const style = { ...BUILTIN_DIRECTOR_STYLES[0]!, id: 'local-quiet-comedy', name: '慢热喜剧', reactionMs: 310 };
  const saved = saveDirectorStyle(project, style);
  const script = '镜头：单人\n出场：师兄\n对白：\n师兄：先等一会。';
  expect(planScriptPerformance(saved, script).direction).toBeUndefined();
  expect(planScriptPerformance(saved, script, { direction: { styleId: style.id } }).candidateProject?.shots.at(-1)?.direction?.style)
    .toEqual(style);
  expect(project.directorStyles).toBeUndefined();
});

it('translates structured director intent into bounded, voiced candidates without reauthoring the camera', () => {
  const project = buildWf04Project();
  const before = JSON.stringify(project);
  const input = [
    '镜头：交接', '时长：6000ms', '背景：背景', '出场：师兄、小师妹', '站位：双人对话',
    '对白：', '师兄：你送到哪儿了？', '小师妹：就是这里。', '表演：', '1｜抖动｜时长=300ms',
  ].join('\n');
  const direction = { styleId: 'exaggerated', alternateStyleId: 'restrained', keepTake: true,
    intent: { focus: '师兄抢笑点，小师妹只探身，保留运镜', mood: 'comic' as const, rhythm: 'snappy' as const,
      preserve: ['camera', 'audio', 'blocking'] as const, roles: [
        { actor: '师兄', mode: 'accent' as const }, { actor: '小师妹', mode: 'lean' as const, amount: 0.3 },
      ] } };
  const plan = planScriptPerformance(project, input, { bindSpeakerInstances: true,
    direction: { ...direction, intent: { ...direction.intent, preserve: [...direction.intent.preserve] } } });
  const firstId = plan.createdShotIds[0]!;
  const report = summarizeDirectorIntent(plan, [firstId], [1500, 2700])!;
  const [summary] = report.shots;
  const [primary, alternate] = summary!.candidates;
  expect(summary!.actors.map(actor => [actor.name, actor.mode])).toEqual([['师兄', 'accent'], ['小师妹', 'lean']]);
  expect(primary?.cameraKeys).toEqual([]);
  expect(alternate?.cameraKeys).toEqual([]);
  expect(primary?.audio).toHaveLength(2);
  expect(primary?.audio).toEqual(alternate?.audio);
  expect(primary?.poses).toHaveLength(2);
  const primaryShot = plan.candidateProject!.shots.find(row => row.id === firstId)!;
  const alternateShot = directorPreviewProject(plan.candidateProject!, firstId, 'alternate')!.shots.find(row => row.id === firstId)!;
  const primaryGuard = { id: summary!.actors[0]!.layerId };
  const partner = { id: summary!.actors[1]!.layerId };
  const gain = (shot: typeof primaryShot, layerId: string) => Math.max(...shot.timelineEvents.flatMap(row => row.layerId === layerId && row.type === 'scale' ?
    [row.to.x / row.from.x, row.from.x / row.to.x] : []));
  expect(gain(primaryShot, primaryGuard.id)).toBeGreaterThan(gain(alternateShot, primaryGuard.id));
  expect(gain(primaryShot, primaryGuard.id)).toBeGreaterThan(gain(primaryShot, partner.id));
  expect(gain(primaryShot, partner.id)).toBeLessThan(1.08);
  expect(JSON.stringify(project)).toBe(before);
});

it('schedules the compared voiced takes on their own clocks and reopens the chosen timing and reaction keys', () => {
  const project = buildWf04Project();
  const script = ['镜头：两人接话', '时长：7000ms', '背景：背景', '出场：师兄、小师妹', '站位：双人对话',
    '对白：', '师兄：你先说吧。', '小师妹：那我就不客气了。', '表演：', '2｜抖动｜时长=300ms'].join('\n');
  const intent = { focus: '第二句接得很快', preserve: ['camera'] as ['camera'] };
  const base = { bindSpeakerInstances: true };
  const plan = planScriptPerformance(project, script, { ...base,
    direction: { styleId: 'restrained', alternateStyleId: 'exaggerated', keepTake: true, intent } });
  const id = plan.createdShotIds[0]!;
  const primary = plan.candidateProject!.shots.find(shot => shot.id === id)!;
  const displayed = directorPreviewProject(plan.candidateProject!, id, 'alternate')!.shots.find(shot => shot.id === id)!;
  const separate = planScriptPerformance(project, script, { ...base, direction: { styleId: 'exaggerated', intent } });
  const direct = separate.candidateProject!.shots.find(shot => shot.id === separate.createdShotIds[0])!;
  const clock = (shot: typeof primary) => ({
    dialogue: shot.dialogues.map(row => [row.startMs, row.endMs, Boolean(row.audioClipId)]),
    audio: shot.audioClips.map(row => [row.startMs, row.endMs, row.assetId]),
    reactions: shot.timelineEvents.filter(row => row.type === 'scale' || row.type === 'shake').map(row => [row.type, row.startMs, row.endMs]),
  });
  expect(clock(primary).dialogue).toHaveLength(2);
  expect(clock(primary).audio).toHaveLength(2);
  expect(clock(displayed).dialogue[1]![0]).not.toBe(clock(primary).dialogue[1]![0]);
  expect(clock(displayed)).toEqual(clock(direct));
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.candidateProject)));
  const takes = reopened.shotTakes!.find(row => row.shotId === id)!;
  const alternate = takes.takes.find(row => row.id !== takes.activeId)!;
  const switched = editShotTake(reopened, id, { kind: 'switch', takeId: alternate.id });
  expect(clock(switched.shots.find(shot => shot.id === id)!)).toEqual(clock(displayed));
  const pair = script + '\n---\n' + script.replace('两人接话', '保留原时间')
    .replace('师兄：你先说吧。', '小师妹：你先说吧。').replace('小师妹：那我就不客气了。', '师兄：那我就不客气了。');
  const undirected = planScriptPerformance(project, pair, base);
  const scoped = planScriptPerformance(project, pair, { ...base,
    direction: { styleId: 'restrained', intent: { ...intent, blocks: [1] } } });
  const undirectedShots = undirected.createdShotIds.map(shotId => undirected.candidateProject!.shots.find(shot => shot.id === shotId)!);
  const scopedShots = scoped.createdShotIds.map(shotId => scoped.candidateProject!.shots.find(shot => shot.id === shotId)!);
  expect(clock(scopedShots[1]!).audio).toHaveLength(2);
  expect(clock(scopedShots[1]!)).toEqual(clock(undirectedShots[1]!));
  expect(clock(scopedShots[0]!).audio).not.toEqual(clock(undirectedShots[0]!).audio);
});

it('flags a facing discontinuity at a real adjacent cut even when actor positions do not change', () => {
  const base = buildWf04Project();
  const script = ['镜头：第一视角', '出场：师兄、小师妹', '站位：双人对话', '对白：', '师兄：前一镜。', '---',
    '镜头：第二视角', '出场：师兄、小师妹', '站位：双人对话', '对白：', '小师妹：后一镜。'].join('\n');
  const plan = planScriptPerformance(base, script);
  const [firstId, secondId] = plan.createdShotIds;
  const first = plan.candidateProject!.shots.find(row => row.id === firstId)!;
  const second = plan.candidateProject!.shots.find(row => row.id === secondId)!;
  const actor = first.layers.find(row => row.source.kind === 'character')!;
  const character = actor.source.kind === 'character' ? actor.source.characterId : '';
  const next = second.layers.find(row => row.source.kind === 'character' && row.source.characterId === character)!;
  expect(next.x).toBe(actor.x);
  const staged = ProjectSchema.parse({ ...plan.candidateProject, shots: plan.candidateProject!.shots.map(row => row.id !== firstId ? row : {
    ...row, timelineEvents: [...row.timelineEvents, { id: crypto.randomUUID(), type: 'flip', layerId: actor.id,
      startMs: 500, endMs: 542, axis: 'horizontal', flipped: !next.flipX }],
  }) });
  const directed = applyDirectorStylePass(staged, plan.createdShotIds, script,
    { styleId: 'restrained', intent: { focus: '检查后一镜', blocks: [2], preserve: ['blocking'] } },
    BUILTIN_DIRECTOR_STYLES.find(row => row.id === 'restrained')!, plan.dialogues, () => crypto.randomUUID()).project;
  expect(directed.shots.find(row => row.id === firstId)?.direction).toBeUndefined();
  expect(directed.shots.find(row => row.id === secondId)?.direction?.continuityWarnings).toEqual([expect.stringContaining('朝向改变')]);
});

it('reports which actors were actually affected by a whole-shot style', () => {
  const base = buildWf04Project();
  const script = '镜头：关系变化\n出场：师兄、小师妹\n站位：双人对话';
  const plan = planScriptPerformance(base, script, { direction: { styleId: 'exaggerated', intent: { focus: '拉开两人' } } });
  const [shotId] = plan.createdShotIds;
  const report = summarizeDirectorIntent(plan, [shotId!])!;
  expect(report.shots[0]?.actors.map(row => row.mode)).toEqual(['directed', 'directed']);
  const retained = planScriptPerformance(base, script, { direction: { styleId: 'exaggerated',
    intent: { focus: '只调师兄', roles: [{ actor: '师兄', mode: 'accent' }, { actor: '小师妹', mode: 'retain' }] } } });
  expect(summarizeDirectorIntent(retained, retained.createdShotIds)?.shots[0]?.actors.map(row => row.mode))
    .toEqual(['accent', 'retain']);
});

it.each(['movement', 'camera'] as const)('limits director blocking and measures %s at a cut', crossing => {
  const base = buildWf04Project();
  const script = ['镜头：出画', '出场：师兄、小师妹', '对白：', '师兄：前一镜。', '---',
    '镜头：入画', '出场：师兄、小师妹', '对白：', '小师妹：后一镜。'].join('\n');
  const plan = planScriptPerformance(base, script);
  const [firstId, secondId] = plan.createdShotIds;
  const staged = ProjectSchema.parse({ ...plan.candidateProject, shots: plan.candidateProject!.shots.map(shot => {
    if (shot.id !== firstId && shot.id !== secondId) return shot;
    const cast = shot.layers.filter(layer => layer.source.kind === 'character');
    const actor = cast[0]!;
    return { ...shot, layers: shot.layers.map(layer => layer.id === actor.id ? { ...layer, x: 200 }
      : layer.id === cast[1]?.id ? { ...layer, x: 600 } : layer),
      ...(shot.id === firstId && crossing === 'camera' ? { camera: { mode: 'manual', keys: [
        { timeMs: 0, centerX: base.width - 100, centerY: base.height / 2, zoom: 2, rotationDeg: 0, interpolationToNext: 'linear' },
      ] } } : {}),
      timelineEvents: shot.id === firstId && crossing === 'movement'
      ? [...shot.timelineEvents, { id: crypto.randomUUID(), type: 'move', layerId: actor.id, startMs: 100, endMs: 300,
        easing: 'linear', from: { x: 200, y: actor.y }, to: { x: base.width + 200, y: actor.y } }] : shot.timelineEvents };
  }) });
  const actorName = staged.shots.find(row => row.id === secondId)!.layers.find(row => row.source.kind === 'character')!.id;
  const directed = applyDirectorStylePass(staged, plan.createdShotIds, script,
    { styleId: 'exaggerated', intent: { focus: '只调整师兄', roles: [{ actor: actorName, mode: 'accent' }] } },
    BUILTIN_DIRECTOR_STYLES.find(row => row.id === 'exaggerated')!, plan.dialogues, () => crypto.randomUUID()).project;
  const next = directed.shots.find(row => row.id === secondId)!;
  const cast = next.layers.filter(layer => layer.source.kind === 'character');
  expect(cast[0]!.x).not.toBe(200);
  expect(cast[1]!.x).toBe(600);
  expect(next.direction?.continuityWarnings).toContainEqual(expect.stringContaining('在画状态改变'));
});

it('previews a native multi-actor handoff with its prop, sound and effect in both director takes', () => {
  const base = buildWf04Project();
  const handoff = crypto.randomUUID(), propId = crypto.randomUUID();
  const step = () => crypto.randomUUID();
  const project = saveActionRecipe(ProjectSchema.parse({ ...base, assets: [...base.assets, { id: propId, name: '测试包裹', kind: 'image', width: 160, height: 160,
      relativePath: 'parcel.png', mimeType: 'image/png', sha256: 'f'.repeat(64), usage: 'uncategorized', keywords: [] }] }), {
    name: '多人递包裹', steps: [], ensemble: {
      roles: [{ id: 'giver', label: '交出', kind: 'actor' }, { id: 'receiver', label: '接收', kind: 'actor' },
        { id: 'parcel', label: '包裹', kind: 'prop' }],
      markers: [{ id: 'exchange', label: '交接点', offsetMs: 0 }],
      steps: [
        { id: handoff, kind: 'action', slot: 'giver', preferredName: '挥手', offsetMs: 0, syncId: 'exchange', durationMs: 250 },
        { id: step(), kind: 'expression', slot: 'receiver', preferredName: '开心', offsetMs: 0, syncId: 'exchange', durationMs: 250 },
        { id: step(), kind: 'prop', slot: 'receiver', propSlot: 'parcel', offsetMs: 0, syncId: 'exchange', requires: [handoff] },
        { id: step(), kind: 'sound', slot: 'receiver', assetId: AUDIO_IDS.a7, offsetMs: 0, syncId: 'exchange', durationMs: 125 },
        { id: step(), kind: 'effect', slot: 'receiver', style: 'flash', radius: 22, count: 2, offsetMs: 83,
          templateSlot: 'parcel', syncId: 'exchange', durationMs: 250 },
      ],
    },
  });
  const script = ['镜头：交接', '时长：7500ms', '背景：背景', '出场：师兄、小师妹', '道具：测试包裹', '站位：双人对话',
    '对白：', '师兄：接着。', '小师妹：我接到了。', '表演：', '2｜配方｜多人递包裹｜槽=giver:角色1｜槽=receiver:角色2｜槽=parcel:道具1'].join('\n');
  const options = { bindSpeakerInstances: true, direction: {
    styleId: 'restrained', alternateStyleId: 'exaggerated', keepTake: true,
  } };
  const original = JSON.stringify(project);
  const plan = planScriptPerformance(project, script, options);
  expect(JSON.stringify(project)).toBe(original);
  const performance = plan.performances.find(row => row.property === 'ensemble-recipe');
  expect(performance).toMatchObject({ status: 'ready', issueMessage: null, dialogueId: null, layerId: null });
  expect(performance?.eventIds.length).toBeGreaterThanOrEqual(2);
  const id = plan.createdShotIds[0]!;
  const verify = (take: Project) => {
    const shot = take.shots.find(row => row.id === id)!;
    const parcel = shot.layers.find(row => row.source.kind === 'asset' && row.source.assetId === propId)!;
    const mark = shot.timelineMarkers!.find(row => row.name.includes('交接点'))!;
    const receiver = shot.layers.find(row => row.source.kind === 'character' && row.source.characterId === CHAR2_ID)!;
    const trigger = shot.effectCues!.find(row => row.anchorLayerId === receiver.id);
    expect(shot.dialogues).toHaveLength(2);
    expect(shot.audioClips.find(row => row.assetId === AUDIO_IDS.a7)?.startMs).toBe(mark.timeMs);
    expect(parcel.parentKeys?.find(row => row.parentLayerId === receiver.id)?.timeMs).toBe(mark.timeMs);
    expect(trigger?.anchorLayerId).toBe(receiver.id);
    return mark.timeMs;
  };
  const primary = verify(plan.candidateProject!);
  const alternate = verify(directorPreviewProject(plan.candidateProject!, id, 'alternate')!);
  expect(alternate).not.toBe(primary);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.candidateProject)));
  const take = reopened.shotTakes!.find(row => row.shotId === id)!;
  expect(verify(editShotTake(reopened, id, { kind: 'switch', takeId: take.takes.find(row => row.id !== take.activeId)!.id }))).toBe(alternate);
  const saved = captureGenesisScriptSource(plan)!;
  const source = saved.genesisScriptSources!.at(-1)!;
  expect(source.shots[0]?.performances.some(row => row.events.some(event => performance!.eventIds.includes(event.id)))).toBe(false);
  const revised = planScriptPerformance({ ...saved, shots: [] }, script, options);
  const mapping = { sourceId: source.id, blocks: { 1: id },
    dialogues: Object.fromEntries(source.shots[0]!.dialogues.map((line, index) => [index + 1, line.dialogueId])) };
  const patch = planGenesisScriptUpdate(saved, revised, { ...mapping,
    scope: { shotIds: [id] } });
  const ensemble = (result: typeof patch) => result.rows.find(row => row.kind === 'performance' && row.label.includes('多人递包裹'));
  expect(ensemble(patch)).toMatchObject({ status: 'noop' });
  const revisedBindings = planScriptPerformance({ ...saved, shots: [] }, script
    .replace('giver:角色1', 'giver:角色2').replace('receiver:角色2', 'receiver:角色1'), options);
  const changedGroup = planGenesisScriptUpdate(saved, revisedBindings, { ...mapping, scope: { shotIds: [id] } });
  expect(ensemble(changedGroup)).toMatchObject({ status: 'conflict' });
  const pickupPlan = planScriptPerformance({ ...saved, shots: [] }, script, { ...options,
    previousDialogueRows: revised.dialogueDraftRows, previousDialogueRowsAreMapped: true,
    overrides: { audioByDraftRowId: { [revised.dialogueDraftRows[0]!.draftRowId]: { audioAssetId: AUDIO_IDS.a1 } } },
  });
  const pickupOnly = planGenesisScriptUpdate(saved, pickupPlan, { ...mapping,
    scope: { shotIds: [id], properties: ['dialogue'] } });
  expect(ensemble(pickupOnly)).toMatchObject({ status: 'retained' });
  expect(pickupOnly.hasIssues).toBe(false);
  const originalShot = saved.shots.find(row => row.id === id)!;
  const newShot = pickupOnly.project.shots.find(row => row.id === id)!;
  expect(newShot.audioClips.find(clip => clip.id === newShot.dialogues[0]!.audioClipId)?.assetId).toBe(AUDIO_IDS.a1);
  expect(newShot.camera).toEqual(originalShot.camera);
  expect(newShot.timelineMarkers).toEqual(originalShot.timelineMarkers);
  expect(newShot.layers.map(layer => layer.parentKeys)).toEqual(originalShot.layers.map(layer => layer.parentKeys));
  for (const result of [patch, changedGroup, pickupOnly]) {
    expect(result.project.shots.find(row => row.id === id)?.effectCues).toEqual(saved.shots.find(row => row.id === id)?.effectCues);
  }
  const bad = planScriptPerformance(project, script.replace('receiver:角色2', 'receiver:角色1'), options);
  expect(bad.performances.find(row => row.property === 'ensemble-recipe')).toMatchObject({ status: 'issue', issueCode: 'TARGET_LAYER_UNRESOLVED' });
  expect(bad.candidateProject?.shots.find(row => row.id === bad.createdShotIds[0])?.timelineMarkers ?? []).toHaveLength(0);
});

it('offers the speaker’s trigger line when reworking the listener only, preserving the speaker and other cues', () => {
  const project = buildWf04Project();
  const original = ['镜头：听者反应', '时长：7200ms', '背景：背景', '出场：师兄、小师妹', '站位：双人对话',
    '对白：', '师兄：第一句，不触发。', '小师妹：我听着。', '师兄：第三句，请回应。', '表演：',
    '1｜淡入｜目标=角色1｜时长=250ms', '3｜淡入｜目标=角色2｜时长=250ms'].join('\n');
  const baseOptions = { bindSpeakerInstances: true };
  const seed = planScriptPerformance(project, original, baseOptions);
  const options = { ...baseOptions, previousDialogueRows: seed.dialogueDraftRows, previousDialogueRowsAreMapped: true,
    overrides: { audioByDraftRowId: Object.fromEntries(seed.dialogueDraftRows.map((row, index) =>
      [row.draftRowId, { audioAssetId: [AUDIO_IDS.a1, AUDIO_IDS.a2, AUDIO_IDS.a5][index]! }])) } };
  const plan = planScriptPerformance(project, original, options);
  const saved = captureGenesisScriptSource(plan)!;
  const source = saved.genesisScriptSources!.at(-1)!;
  const shot = saved.shots.find(row => row.id === plan.createdShotIds[0])!;
  const listener = shot.layers.find(row => row.source.kind === 'character' && row.source.characterId === CHAR2_ID)!;
  const [first, own, trigger] = shot.dialogues;
  expect(trigger?.speakerLayerId).not.toBe(listener.id);
  expect(scriptReworkDialogueOptions(shot, listener.id, source.shots[0]!.performances).map(row => [row.line.id, row.triggerOnly]))
    .toEqual([[own!.id, false], [trigger!.id, true]]);
  expect(scriptReworkDialogueOptions(shot, listener.id).map(row => row.line.id)).toContain(trigger!.id);
  const edited = original.replace('第一句，不触发。', '第一句，尝试误改。')
    .replace('3｜淡入｜目标=角色2｜时长=250ms', '3｜淡入｜目标=角色2｜时长=500ms');
  const fresh = planScriptPerformance(project, edited, options);
  const bindings = Object.fromEntries(fresh.performances.map((row, index) => [row.directiveId, source.shots[0]!.performances[index]!.id]));
  const patch = planGenesisScriptUpdate(saved, fresh, { sourceId: source.id, blocks: { 1: shot.id },
    dialogues: { 1: first!.id, 2: own!.id, 3: trigger!.id }, performances: bindings,
    scope: { shotIds: [shot.id], layerIds: [listener.id], dialogueIds: [trigger!.id], properties: ['opacity'] } });
  const updated = patch.project.shots.find(row => row.id === shot.id)!;
  expect(patch.rows.filter(row => row.status === 'update').map(row => row.targetId), JSON.stringify(patch.rows, null, 2)).toEqual([source.shots[0]!.performances[1]!.id]);
  expect(updated.dialogues).toEqual(shot.dialogues);
  expect(updated.timelineEvents.filter(event => event.layerId !== listener.id)).toEqual(shot.timelineEvents.filter(event => event.layerId !== listener.id));
  expect(updated.timelineEvents.filter(event => event.layerId === listener.id)).not.toEqual(shot.timelineEvents.filter(event => event.layerId === listener.id));
});

it('directs six-person exchanges by line, leaving intentional stillness and native audio unchanged', () => {
  let project = buildWf04Project();
  for (const name of ['知情者', '静观者', '路人甲', '路人乙']) {
    project = new CharacterService().create(project, { name, expressions: [{ name: '默认', assetId: IDS.assetChar }] });
  }
  const script = '镜头：六人同框\n时长：12s\n出场：师兄、小师妹、知情者、静观者、路人甲、路人乙\n对白：\n师兄：我明白了。\n小师妹：那就说吧。\n---\n镜头：另一场\n时长：10s\n出场：师兄、小师妹\n对白：\n小师妹：先回去。\n师兄：好。';
  const options = { bindSpeakerInstances: true };
  const original = planScriptPerformance(project, script, options);
  const intent = { focus: '只改指定的群戏反应', exchanges: [
    { ordinal: 1, listener: { actor: '小师妹', delayMs: 50 }, observers: [{ actor: '知情者', delayMs: 430, amount: 0.25 }], still: ['静观者'] },
    { ordinal: 2, listener: { actor: '师兄', delayMs: 80 }, still: ['静观者'] },
  ] };
  const directed = planScriptPerformance(project, script, { ...options, direction: { styleId: 'absurd', intent } });
  const raw = original.candidateProject!.shots.find(shot => shot.id === original.createdShotIds[0])!;
  const shot = directed.candidateProject!.shots.find(row => row.id === directed.createdShotIds[0])!;
  const castNames = new Map(project.characters.map(character => [character.id, character.name]));
  const casts = new Map(shot.layers.flatMap(layer => layer.source.kind === 'character'
    ? [[castNames.get(layer.source.characterId)!, layer.id] as const] : []));
  expect(casts.size).toBe(6);
  const performances = directed.performances.filter(row => row.shotId === shot.id && row.directiveId.startsWith('director:'));
  expect(performances.map(row => [row.directiveId, row.layerId])).toEqual([
    ['director:1:reaction:listener', casts.get('小师妹')], ['director:1:recover:listener', casts.get('小师妹')],
    ['director:1:reaction:observer-1', casts.get('知情者')], ['director:1:recover:observer-1', casts.get('知情者')],
    ['director:2:reaction:listener', casts.get('师兄')], ['director:2:recover:listener', casts.get('师兄')],
  ]);
  expect(performances[0]!.startMs).toBeGreaterThanOrEqual(directed.dialogues[0]!.endMs! + 50);
  expect(performances[2]!.startMs).toBeGreaterThan(performances[0]!.startMs! + 300);
  expect(performances[4]!.startMs).toBeGreaterThanOrEqual(directed.dialogues[1]!.endMs! + 80);
  expect(shot.durationMs).toBe(raw.durationMs);
  expect(shot.camera).toEqual(raw.camera);
  expect(shot.layers.map(layer => [layer.name, layer.x, layer.y, layer.scaleX])).toEqual(raw.layers.map(layer => [layer.name, layer.x, layer.y, layer.scaleX]));
  const audio = (scene: typeof shot) => scene.audioClips.map(clip => [clip.assetId, clip.startMs, clip.endMs, clip.offsetMs]);
  expect(audio(shot)).toHaveLength(2);
  expect(audio(shot)).toEqual(audio(raw));
  const styledWithoutExchange = planScriptPerformance(project, script, { ...options, direction: { styleId: 'absurd', intent: { focus: intent.focus } } });
  const otherDirected = directed.candidateProject!.shots.find(row => row.id === directed.createdShotIds[1])!;
  const otherStyled = styledWithoutExchange.candidateProject!.shots.find(row => row.id === styledWithoutExchange.createdShotIds[1])!;
  expect(otherDirected.durationMs).toBe(otherStyled.durationMs);
  expect(audio(otherDirected)).toEqual(audio(otherStyled));
  expect(otherDirected.dialogues.map(line => [line.startMs, line.endMs]))
    .toEqual(otherStyled.dialogues.map(line => [line.startMs, line.endMs]));
  expect(shot.dialogues.map(line => line.speakerLayerId)).toEqual([casts.get('师兄'), casts.get('小师妹')]);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(directed.candidateProject)));
  expect(reopened.shots.find(row => row.id === shot.id)?.timelineEvents).toEqual(shot.timelineEvents);
  expect(shot.timelineEvents.filter(row => row.type === 'scale').some(row =>
    ['静观者', '路人甲', '路人乙'].some(name => casts.get(name) === row.layerId))).toBe(false);
  expect(() => planScriptPerformance(project, script, { ...options, direction: { styleId: 'absurd', intent: {
    ...intent, exchanges: [{ ...intent.exchanges[0]!, still: ['知情者'] }],
  } } })).toThrow('群戏角色重复');
  const retained = planScriptPerformance(project, script, { ...options, direction: { styleId: 'absurd', intent: {
    ...intent, roles: [{ actor: '知情者', mode: 'retain' }],
  } } });
  expect(retained.performances.some(row => row.directiveId === 'director:1:reaction:observer-1')).toBe(false);
  expect(retained.candidateProject!.shots.find(row => row.id === retained.createdShotIds[0])?.direction?.continuityWarnings)
    .toContainEqual(expect.stringContaining('保留'));
  const protectedLater = planScriptPerformance(project, script, { ...options, direction: { styleId: 'absurd', intent: {
    ...intent, exchanges: [intent.exchanges[0]!, { ...intent.exchanges[1]!, still: ['知情者', '静观者'] }],
  } } });
  expect(protectedLater.performances.some(row => row.directiveId === 'director:1:reaction:observer-1')).toBe(false);
  expect(protectedLater.performances.some(row => row.directiveId === 'director:1:recover:observer-1')).toBe(false);
  for (const phase of ['reaction', 'recover']) {
    const excluded = planScriptPerformance(project, script, { ...options, direction: { styleId: 'absurd', intent },
      overrides: { excludedDirectiveIds: [`director:1:${phase}:observer-1`] } });
    expect(excluded.performances.filter(row => row.directiveId.endsWith(':observer-1'))).toEqual([]);
    const revised = excluded.candidateProject!.shots.find(row => row.id === excluded.createdShotIds[0])!;
    const observer = revised.layers.find(layer => layer.source.kind === 'character' && castNames.get(layer.source.characterId) === '知情者')!;
    const following = evaluateExportShotAtTime(excluded.candidateProject!, revised, 3000).layers.find(layer => layer.id === observer.id);
    expect(following?.scaleX).toBe(observer.scaleX);
    expect(following?.scaleY).toBe(observer.scaleY);
  }
  expect(() => planScriptPerformance(project, script, { ...options, direction: { styleId: 'absurd', intent: {
    ...intent, exchanges: [{ ...intent.exchanges[0]!, ordinal: 9 }],
  } } })).toThrow('未选中或未排轴');
});

it('overrides only generated cameras, traces current/shot/episode precedence and drops temporary choice from future tasks', () => {
  const project = buildWf04Project();
  const script = ['第一镜', '第二镜', '第三镜'].map((name, index) =>
    '镜头：' + name + '\n时长：12s\n出场：师兄、小师妹\n对白：\n' + (index === 0 ? '师兄' : '小师妹') + '：我的节奏不变。').join('\n---\n');
  const before = planScriptPerformance(project, script, { direction: { styleId: 'exaggerated' } });
  const request = { styleId: 'exaggerated', cameraChoices: { episode: 'keep-native' as const,
    shots: [{ block: 2, mode: 'style' as const }], current: { block: 2, mode: 'keep-native' as const } } };
  const run = (direction: typeof request | { styleId: string; cameraChoices: Omit<typeof request.cameraChoices, 'current'> }) =>
    planScriptPerformance(project, script, { direction });
  const current = run(request);
  const shots = (plan: typeof before) => plan.createdShotIds.map(id => plan.candidateProject!.shots.find(shot => shot.id === id)!);
  expect(shots(before).every(shot => shot.camera?.keys.length)).toBe(true);
  expect(shots(current).every(shot => !shot.camera?.keys.length)).toBe(true);
  expect(shots(current).map(shot => shot.direction?.cameraDecision?.source)).toEqual(['episode', 'current', 'episode']);
  const remaining = { episode: request.cameraChoices.episode, shots: request.cameraChoices.shots };
  const cancelled = run({ ...request, cameraChoices: remaining });
  expect(shots(cancelled).map(shot => [shot.direction?.cameraDecision?.source, Boolean(shot.camera?.keys.length)]))
    .toEqual([['episode', false], ['shot', true], ['episode', false]]);
  const timing = (plan: typeof before) => shots(plan).map(shot => ({
    duration: shot.durationMs, audio: shot.audioClips.map(clip => [clip.assetId, clip.startMs, clip.endMs, clip.offsetMs]),
    dialogue: shot.dialogues.map(line => [line.text, line.startMs, line.endMs]),
    events: shot.timelineEvents.map(event => [event.type, event.startMs, event.endMs]),
  }));
  expect(timing(current)).toEqual(timing(before));
  const retained = ProjectSchema.parse(captureGenesisScriptSource(current));
  expect(retained.genesisScriptSources?.at(-1)?.direction?.cameraChoices).toEqual(remaining);
  expect(retained.shots.find(shot => shot.id === current.createdShotIds[1])?.direction?.cameraDecision)
    .toMatchObject({ source: 'current', mode: 'keep-native', generated: false });
  expect(summarizeDirectorIntent(current, current.createdShotIds)?.shots[1]?.candidates[0]?.cameraDecision?.source).toBe('current');

  const exchange = { focus: '保留群戏时钟', exchanges: [{ ordinal: 1, listener: { actor: '小师妹' } }] };
  const explicit = planScriptPerformance(project, script, { bindSpeakerInstances: true,
    direction: { styleId: 'exaggerated', intent: exchange } });
  const combined = planScriptPerformance(project, script, { bindSpeakerInstances: true, direction: {
    ...request, intent: exchange, cameraChoices: { ...remaining, current: { block: 1, mode: 'style' } },
  } });
  expect(timing(combined)).toEqual(timing(explicit));
  expect(shots(combined).map(shot => [shot.direction?.cameraDecision?.source, Boolean(shot.camera?.keys.length)]))
    .toEqual([['current', false], ['shot', true], ['episode', false]]);

  const silentScript = script.split('\n---\n').map((block, index) => index === 2 ? block.split('\n对白：')[0] : block).join('\n---\n');
  const filtered = planScriptPerformance(project, silentScript, { direction: {
    styleId: 'exaggerated', intent: { focus: '只调整第一镜演员', blocks: [1] },
    cameraChoices: { shots: [{ block: 3, mode: 'style' }], current: { block: 2, mode: 'keep-native' } },
  } });
  const selective = shots(filtered);
  expect(selective).toHaveLength(3);
  expect(selective[2]!.dialogues).toHaveLength(0);
  expect(selective.slice(1).map(shot => [shot.direction?.cameraDecision, shot.timelineEvents.length, shot.camera])).toEqual([
    [{ source: 'current', mode: 'keep-native', generated: false }, 0, undefined],
    [{ source: 'shot', mode: 'style', generated: false }, 0, undefined],
  ]);

});

it('scopes six independent director preference families and applies native camera, rhythm and source receipts', () => {
  const baseline = buildWf04Project();
  const project = ProjectSchema.parse({ ...baseline, directorPreferences: {
    personal: { performance: { intensity: 1.7 }, role: { spacing: 1.2 }, editing: { tailMs: 100 } },
    series: { rhythm: { pace: 0.8, reactionMs: 390 }, camera: { mode: 'style', cameraZoom: 1.8, composition: 'speaker' } },
    episode: { camera: { mode: 'keep-native' } },
  } });
  const script = ['第一镜','第二镜','第三镜'].map((name, index) =>
    '镜头：' + name + '\n时长：12s\n出场：师兄、小师妹\n对白：\n' + (index === 0 ? '师兄' : '小师妹') + '：我的节奏不变。').join('\n---\n');
  const run = (preferences: NonNullable<import('../../src/domain/models/directorStyle').ScriptDirection['preferences']> = {}) =>
    planScriptPerformance(project, script, { direction: { styleId: 'restrained', preferences: { baseStyle: 'inherit', ...preferences } } });
  const shots = (plan: ReturnType<typeof run>) => plan.createdShotIds.map(id => plan.candidateProject!.shots.find(shot => shot.id === id)!);
  const plan = run({ shots: [{ block: 2, values: { camera: { mode: 'style', cameraZoom: 1.45 } } }],
    current: { camera: { mode: 'keep-native' } }, ignore: [{ block: 3, families: ['rhythm'] }] });
  expect(shots(plan).map(shot => shot.direction?.preferenceReceipt?.source.camera)).toEqual(['current', 'current', 'current']);
  expect(shots(plan).every(shot => !shot.camera?.keys.length)).toBe(true);
  expect(shots(plan)[0]?.direction).toMatchObject({ style: { pace: 0.8, reactionMs: 390, intensity: 1.7, spacing: 1.2, tailMs: 100 },
    preferenceReceipt: { source: { performance: 'personal', rhythm: 'series', role: 'personal', camera: 'current', soundFx: 'system', editing: 'personal' } } });
  expect(shots(plan)[2]?.direction?.preferenceReceipt).toMatchObject({ source: { rhythm: 'system' }, ignored: ['rhythm'] });
  const restored = run({ shots: [{ block: 2, values: { camera: { mode: 'style', cameraZoom: 1.45 } } }] });
  expect(shots(restored).map(shot => [shot.direction?.preferenceReceipt?.source.camera, Boolean(shot.camera?.keys.length)]))
    .toEqual([['episode', false], ['shot', true], ['episode', false]]);
  expect(shots(restored).every(shot => shot.direction?.style.reactionMs === 390)).toBe(true);
  expect(shots(restored)[1]?.camera?.keys.some(key => key.zoom === 1.45)).toBe(true);
  expect(restored.candidateProject!.shots.slice(0, baseline.shots.length)).toEqual(baseline.shots);
  const captured = ProjectSchema.parse(captureGenesisScriptSource(plan));
  expect(captured.genesisScriptSources?.at(-1)?.direction?.preferences?.ignore).toBeUndefined();
  expect(captured.genesisScriptSources?.at(-1)?.direction?.preferences?.current).toBeUndefined();
});

it('retains the actual selected whole-style A/B despite an unrelated scoped preference patch', () => {
  const project = buildWf04Project();
  const script = ['镜头：两版对照', '时长：6000ms', '背景：背景', '出场：师兄、小师妹', '站位：双人对话',
    '对白：', '师兄：你怎么把包裹送来了？', '小师妹：你自己刚才签收了。'].join('\n');
  const plan = planScriptPerformance(project, script, { direction: { styleId: 'exaggerated', alternateStyleId: 'restrained',
    keepTake: true, preferences: { current: { editing: { tailMs: 250 } } } }, bindSpeakerInstances: true });
  const native = plan.candidateProject!, id = plan.createdShotIds[0]!;
  const primary = native.shots.find(shot => shot.id === id)!;
  const alternate = directorPreviewProject(native, id, 'alternate')!.shots.find(shot => shot.id === id)!;
  expect(primary.direction?.style).toMatchObject({ pace: 0.94, reactionMs: 40, cameraZoom: 1.7, tailMs: 250 });
  expect(alternate.direction?.style).toMatchObject({ pace: 0.92, reactionMs: 230, cameraZoom: 1.14, tailMs: 250 });
  expect(primary.dialogues.map(row => [row.startMs,row.endMs])).not.toEqual(alternate.dialogues.map(row => [row.startMs,row.endMs]));
  expect(primary.camera?.keys).not.toEqual(alternate.camera?.keys);
  expect(primary.direction?.preferenceReceipt?.source.rhythm).toBe('current');
  expect(alternate.direction?.preferenceReceipt?.source.rhythm).toBe('current');
});

it('keeps both selected camera styles under a mode-only current patch and overrides only explicit camera fields', () => {
  const baseline = buildWf04Project();
  const project = ProjectSchema.parse({ ...baseline, directorPreferences: {
    series: { rhythm: { pace: 0.8, reactionMs: 390 }, camera: { mode: 'style', cameraZoom: 1.05, composition: 'wide' } },
  } });
  const script = ['镜头：两版同层机位补丁', '时长：6000ms', '背景：背景', '出场：师兄、小师妹', '站位：双人对话',
    '对白：', '师兄：你怎么把包裹送来了？', '小师妹：你自己刚才签收了。'].join('\n');
  const run = (camera: NonNullable<import('../../src/domain/models/directorStyle').DirectorPreferencePatch['camera']>) => {
    const plan = planScriptPerformance(project, script, { direction: { styleId: 'exaggerated', alternateStyleId: 'restrained',
      keepTake: true, preferences: { baseStyle: 'selected', current: { camera } } }, bindSpeakerInstances: true });
    const native = plan.candidateProject!, id = plan.createdShotIds[0]!;
    return [native.shots.find(shot => shot.id === id)!, directorPreviewProject(native, id, 'alternate')!.shots.find(shot => shot.id === id)!];
  };
  const [primary, alternate] = run({ mode: 'style' });
  expect(primary!.direction?.style).toMatchObject({ cameraZoom: 1.7, composition: 'offset' });
  expect(alternate!.direction?.style).toMatchObject({ cameraZoom: 1.14, composition: 'wide' });
  expect(primary!.camera?.keys.some(key => key.zoom === 1.7)).toBe(true);
  expect(alternate!.camera?.keys.some(key => key.zoom === 1.14)).toBe(true);
  expect(primary!.direction?.preferenceReceipt?.source.camera).toBe('current');
  expect(alternate!.direction?.preferenceReceipt?.source.camera).toBe('current');
  const zoom = run({ mode: 'style', cameraZoom: 1.3 });
  expect(zoom.map(shot => [shot.direction?.style.cameraZoom, shot.direction?.style.composition])).toEqual([[1.3, 'offset'], [1.3, 'wide']]);
  expect(zoom.every(shot => shot.camera?.keys.some(key => key.zoom === 1.3))).toBe(true);
  const composition = run({ mode: 'style', composition: 'speaker' });
  expect(composition.map(shot => [shot.direction?.style.cameraZoom, shot.direction?.style.composition])).toEqual([[1.7, 'speaker'], [1.14, 'speaker']]);
});

it('merges temporary episode camera fields with saved episode values before falling through the hierarchy', () => {
  const baseline = buildWf04Project();
  const project = ProjectSchema.parse({ ...baseline, directorPreferences: {
    series: { rhythm: { pace: 0.8, reactionMs: 390 }, camera: { mode: 'style', cameraZoom: 1.05, composition: 'wide' } },
    episode: { camera: { mode: 'keep-native', cameraZoom: 1.45, composition: 'reaction' } },
  } });
  const script = ['镜头：本集补丁', '时长：6000ms', '背景：背景', '出场：师兄、小师妹', '站位：双人对话',
    '对白：', '师兄：你怎么把包裹送来了？', '小师妹：你自己刚才签收了。'].join('\n');
  const run = (camera: NonNullable<import('../../src/domain/models/directorStyle').DirectorPreferencePatch['camera']>) => {
    const plan = planScriptPerformance(project, script, { direction: { styleId: 'restrained',
      preferences: { baseStyle: 'inherit', episode: { camera } } }, bindSpeakerInstances: true });
    expect(plan.candidateProject!.shots.slice(0, baseline.shots.length)).toEqual(baseline.shots);
    return plan.candidateProject!.shots.find(shot => shot.id === plan.createdShotIds[0])!;
  };
  const mode = run({ mode: 'style' });
  expect(mode.direction).toMatchObject({ style: { cameraZoom: 1.45, composition: 'reaction', reactionMs: 390 },
    preferenceReceipt: { mode: 'style', source: { camera: 'episode', rhythm: 'series' } } });
  expect(mode.camera?.keys.some(key => key.zoom === 1.45)).toBe(true);
  expect(run({ mode: 'style', cameraZoom: 1.6 }).direction?.style).toMatchObject({ cameraZoom: 1.6, composition: 'reaction' });
  expect(run({ mode: 'style', composition: 'offset' }).direction?.style).toMatchObject({ cameraZoom: 1.45, composition: 'offset' });
});
