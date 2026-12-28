import { describe, expect, it } from 'vitest';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { parseScriptSceneInput } from '../../src/domain/scene/scriptPerformanceInput';
import { CharacterService, evaluateShotAtTime, planScriptPerformance, ProjectSchema, saveActionRecipe } from '../../src/domain';
import { evaluateManualCamera } from '../../src/domain/shot-camera';
import { applyCameraMotionPreset } from '../../src/domain/camera-motion-presets';
import { applyScriptPerformancePlan } from '../../src/domain/scene/scriptPerformancePlanner';
import { summarizeScriptPlan } from '../../src/renderer/shell/desktopAutomationCommands';
import { buildProject, IDS } from './domain/testProject';

const sessionId = '438cef40-68eb-4749-a252-725deb0282c3';
const session = { sessionId, projectId: sessionId, instanceId: 1 };
const structured = { version: 1, shots: [
  { name: 'Start', cast: [{ name: '李四', appearance: 'image' }], durationMs: 2000,
    beats: [{ dialogue: 'hello', action: '淡入' }],
    dialogue: [{ key: 'hello', speaker: '李四', text: '台词：镜头开了。' }] },
  { name: 'End', dialogue: [{ key: 'bye', speaker: '旁白', text: '结束。' }],
    beats: [{ dialogue: 'bye', action: '淡出' }, { atMs: 500, action: '淡出' }] },
] };
const parse = (script: unknown) => DesktopAutomationSocketCommandSchema.safeParse({ name: 'script.plan', session, script });

describe('C09 versioned structure at the existing script command boundary', () => {
  it('lowers multi-shot input through the existing grammar with real forward dialogue references', () => {
    const value = parse(structured);
    expect(value.success).toBe(true);
    if (!value.success || value.data.name !== 'script.plan') throw Error('Expected a script plan');
    const scenes = parseScriptSceneInput(value.data.script);
    expect(scenes).toMatchObject({ ok: true, blocks: [
      { shotName: 'Start', durationMs: 2000, cast: [{ name: '李四', genesisTemplate: 'image' }],
        extraSections: { 表演: [{ text: '1｜淡入' }], 对白: [{ text: '李四：台词：镜头开了。' }] } },
      { shotName: 'End', durationExplicit: false,
        extraSections: { 表演: [{ text: '2｜淡出' }, { text: '镜头时间=500ms｜淡出' }] } },
    ] });
    expect(parse(value.data.script)).toMatchObject({ success: true, data: { script: value.data.script } });
  });

  it('rejects unknown scope references, ambiguous row identities and section-breaking speaker text', () => {
    const shot = structured.shots[0]!;
    for (const invalid of [
      { ...shot, beats: [{ dialogue: 'typo', action: '淡入' }] },
      { ...shot, dialogue: [...shot.dialogue, ...shot.dialogue] },
      { ...shot, dialogue: [{ key: 'hello', speaker: '镜头', text: '改写' }] },
      { ...shot, dialogue: [{ key: 'hello', speaker: '李四', text: '第一行\n---\n镜头：越界' }] },
    ]) expect(parse({ version: 1, shots: [invalid] }).success).toBe(false);
  });
});

it('compiles a typed target to a declared slot and rejects wrong-kind and conflicting references', () => {
  const shot = { name: 'Target', cast: [{ key: 'actor', name: '李四' }],
    props: [{ key: 'chair', name: '圆凳' }], beats: [{ atMs: 200, action: '淡入', target: { kind: 'prop', ref: 'chair' } }] };
  const valid = parse({ version: 1, shots: [shot] });
  expect(valid).toMatchObject({ success: true, data: { script: expect.stringContaining('镜头时间=200ms｜淡入｜目标=草稿道具1') } });
  for (const target of [{ kind: 'cast', ref: 'chair' }, { kind: 'prop', ref: 'missing' }]) {
    expect(parse({ version: 1, shots: [{ ...shot, beats: [{ ...shot.beats[0], target }] }] }).success).toBe(false);
  }
  expect(parse({ version: 1, shots: [{ ...shot, beats: [{ ...shot.beats[0], parameters: ['目标=角色1'] }] }] }).success).toBe(false);
});

it('shows real candidate IDs on request and resolves ambiguity through the existing explicit override', () => {
  const base = buildProject();
  const duplicateId = 'e5a0bc00-95d7-4205-8c7e-e099cb02226a';
  const prop = { ...base.assets.find(asset => asset.id === IDS.assetBg)!, name: '路灯', usage: 'prop' };
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map(asset => asset.id === prop.id ? prop : asset)
    .concat({ ...prop, id: duplicateId, relativePath: 'lamp.png' } as typeof base.assets[number]) });
  const source = '镜头：夜路\n道具：路灯';
  const preview = planScriptPerformance(project, source);
  expect(summarizeScriptPlan(preview)).toMatchObject({ blocks: [expect.not.objectContaining({ bindings: expect.anything() })] });
  expect(summarizeScriptPlan(preview, project)).toMatchObject({ blocks: [{ bindings: { scope: 'plan', props: [{
    index: 0, name: '路灯', status: 'ambiguous', layerId: null, selected: null, candidateCount: 2,
    candidates: [
      { ref: { kind: 'image', assetId: prop.id } },
      { ref: { kind: 'image', assetId: duplicateId } },
    ],
  }] } }] });
  const resolved = planScriptPerformance(project, source, { overrides: { scene: { 1: { props: { 0: {
    kind: 'image', assetId: duplicateId,
  } } } } } });
  expect(summarizeScriptPlan(resolved, project)).toMatchObject({ blocks: [{ bindings: { props: [{
    status: 'matched', layerId: expect.any(String), selected: { kind: 'image', assetId: duplicateId },
  }] } }] });
});


it('rejects competing time authorities and undefined anchors in typed beats', () => {
  for (const beat of [
    { atMs: 300, anchor: 'end' },
    { atMs: 300, offsetMs: 120, parameters: ['OFFSET = 200ms'] },
    { dialogue: 'intro', durationMs: 120, parameters: ['时长=2s'] },
  ]) expect(parse({ version: 1, shots: [{ name: '测试', dialogue: [{ speaker: '旁白', key: 'intro', text: '开场' }],
    beats: [{ action: '淡入', ...beat }] }] }).success).toBe(false);
});

it.each([false, true])('keeps the previous camera still until a follow starts (reverse=%s)', reverse => {
  const project = buildProject();
  const beats = [
    { atMs: 0, durationMs: 500, action: { kind: 'camera', preset: 'push-in', amplitude: 1.2 } },
    { atMs: 1000, durationMs: 500, target: { kind: 'cast', ref: 'lead' }, action: { kind: 'camera', preset: 'follow' } },
  ];
  const planFor = (durationMs: number) => {
    const actions = [{ ...beats[0], durationMs }, beats[1]];
    const value = parse({ version: 1, shots: [{ name: '同镜', durationMs: 2000, cast: [{ name: '熊猫', key: 'lead' }],
      beats: reverse ? actions.reverse() : actions }] });
    if (!value.success || value.data.name !== 'script.plan') throw Error('Expected the formal plan.');
    return planScriptPerformance(project, value.data.script);
  };
  const plan = planFor(500);
  expect(plan.performances.map(row => row.status)).toEqual(['ready', 'ready']);
  const scene = plan.candidateProject!;
  const shot = scene.shots.at(-1)!;
  const held = evaluateManualCamera(shot, 500);
  expect(held.zoom).toBe(1.2);
  expect(evaluateManualCamera(shot, 750)).toEqual(held);
  expect(evaluateManualCamera(shot, 1750)).toEqual(held);
  expect(planFor(1750).performances.filter(row => row.status === 'issue')).toHaveLength(1);
  const manual = structuredClone(scene);
  const hand = manual.shots.at(-1)!;
  hand.camera!.keys = [0, 2000].map(timeMs => ({ ...held, timeMs, centerX: 960 + .12 * timeMs, interpolationToNext: 'linear' }));
  expect(() => applyCameraMotionPreset(manual, hand.id, {
    preset: 'follow', startTimeMs: 1000, durationMs: 500, targetLayerId: hand.layers.find(l => l.source.kind === 'character')!.id,
  })).toThrow(/运镜|构图/);
});

it('follows the declared actor in each Shot after planning their motion, independently of beat order', () => {
  const project = new CharacterService().create(buildProject(), { name: '听众', expressions: [{ name: '默认', assetId: IDS.assetChar }] });
  const shot = (ref: string, x: number) => ({
    name: ref, durationMs: 2000, cast: [{ name: '熊猫', key: 'lead' }, { name: '听众', key: 'other' }],
    beats: [
      { atMs: 250, durationMs: 1000, target: { kind: 'cast', ref }, action: { kind: 'camera', preset: 'follow' } },
      { atMs: 250, durationMs: 750, target: { kind: 'cast', ref }, action: '移动', parameters: ['x=' + x, 'y=540'] },
    ],
  });
  const input = { version: 1, shots: [shot('lead', 350), shot('other', 1600)] };
  const value = parse(input);
  expect(value.success).toBe(true);
  if (!value.success || value.data.name !== 'script.plan') throw Error('Expected the formal plan.');
  const plan = planScriptPerformance(project, value.data.script);
  const created = plan.candidateProject!.shots.slice(-2);
  for (const [index, target] of created.entries()) {
    const actor = target.layers.filter(layer => layer.source.kind === 'character')[index]!;
    const row = plan.performances[index * 2]!;
    expect(row).toMatchObject({ status: 'ready', cameraPreset: 'follow', layerId: actor.id, startMs: 250, endMs: 1250 });
    const keys = target.camera!.keys;
    expect(keys[0]).toMatchObject({ timeMs: 0, zoom: 1, interpolationToNext: 'step' });
    expect(keys.at(-1)).toMatchObject({ timeMs: 1250, zoom: 1 });
    expect(new Set(keys.filter(key => key.timeMs >= 250 && key.timeMs < 1250).map(key => key.centerX)).size).toBeGreaterThan(3);
    for (const key of keys) {
      const halfWidth = project.width / (2 * key.zoom);
      const halfHeight = project.height / (2 * key.zoom);
      expect(key.centerX - halfWidth).toBeGreaterThanOrEqual(-1e-5);
      expect(key.centerX + halfWidth).toBeLessThanOrEqual(project.width + 1e-5);
      expect(key.centerY - halfHeight).toBeGreaterThanOrEqual(-1e-5);
      expect(key.centerY + halfHeight).toBeLessThanOrEqual(project.height + 1e-5);
    }
  }
  const first = input.shots[0]!, follow = first.beats[0]!;
  for (const target of [undefined, { kind: 'prop', ref: 'lead' }, { kind: 'cast', ref: 'missing' }])
    expect(parse({ version: 1, shots: [{ ...first, beats: [{ ...follow, target }] }] }).success).toBe(false);
  expect(parse({ version: 1, shots: [{ ...first, beats: [{ ...follow, action: { kind: 'camera', preset: 'push-in' } }] }] }).success).toBe(false);
});

it('uses an exact recipe identity and a real camera preset in the formal timeline', () => {
  const project = saveActionRecipe(buildProject(), { name: '入场配方', steps: [{
    id: crypto.randomUUID(), kind: 'preset', presetId: 'fade-in', offsetMs: 0, durationMs: 400, parameters: {},
  }] });
  const recipe = project.actionRecipes![0]!;
  const structured = { version: 1, shots: [{ name: '工作镜头', durationMs: 3000,
    cast: [{ name: '熊猫', key: 'lead' }], beats: [
      { atMs: 0, target: { kind: 'cast', ref: 'lead' }, action: { kind: 'recipe', id: recipe.id } },
      { atMs: 1000, durationMs: 500, action: { kind: 'camera', preset: 'push-in', amplitude: 1.2 } },
    ],
  }] };
  const read = parse(structured);
  if (!read.success || read.data.name !== 'script.plan') throw Error('Expected structured script compiler success');
  const plan = planScriptPerformance(project, read.data.script);
  expect(plan.performances).toMatchObject([
    { status: 'ready', recipeId: recipe.id, eventIds: [expect.any(String)] },
    { status: 'ready', cameraPreset: 'push-in', cameraKeyTimes: expect.any(Array) },
  ]);
  const shot = plan.candidateProject!.shots.at(-1)!;
  expect(shot.timelineEvents).toHaveLength(1);
  expect(shot.camera?.keys.length).toBeGreaterThan(1);
  const misleading = ProjectSchema.parse({
    ...project, actionRecipes: [{ ...recipe, name: recipe.id, id: crypto.randomUUID() }],
  });
  expect(planScriptPerformance(misleading, read.data.script).performances[0]).toMatchObject({
    status: 'issue', issueCode: 'RECIPE_NOT_FOUND',
  });
});

it('keeps recipe step bindings explicit and rejects stale steps without guessing', () => {
  const fade = crypto.randomUUID(), reaction = crypto.randomUUID();
  const project = saveActionRecipe(buildProject(), { name: '反应配方', steps: [
    { id: fade, kind: 'preset', presetId: 'fade-in', offsetMs: 0, durationMs: 300, parameters: {} },
    { id: reaction, kind: 'expression', offsetMs: 500, durationMs: 400 },
  ] });
  const recipe = project.actionRecipes![0]!;
  const shot = { name: '试演', durationMs: 2500, cast: [{ name: '熊猫', key: 'lead' }] };
  const plan = (bindings: Record<string, string | null>) => {
    const result = parse({ version: 1, shots: [{ ...shot, beats: [
      { atMs: 0, target: { kind: 'cast', ref: 'lead' }, action: { kind: 'recipe', id: recipe.id, bindings } },
    ] }] });
    if (!result.success || result.data.name !== 'script.plan') throw Error('Expected typed recipe bindings');
    return planScriptPerformance(project, result.data.script);
  };
  const expressionId = project.characters[0]!.expressions!.at(-1)!.id;
  const bound = plan({ [reaction]: expressionId });
  expect(bound.candidateProject?.shots.at(-1)?.timelineEvents).toContainEqual(expect.objectContaining({
    type: 'expression', expressionId,
  }));
  const skipped = plan({ [reaction]: null });
  expect(skipped.performances[0]).toMatchObject({ status: 'ready', eventIds: [expect.any(String)] });
  expect(skipped.candidateProject?.shots.at(-1)?.timelineEvents).not.toContainEqual(expect.objectContaining({ type: 'expression' }));
  for (const bindings of [{ [crypto.randomUUID()]: null }, { [fade]: crypto.randomUUID() }]) {
    expect(plan(bindings).performances[0]).toMatchObject({ status: 'issue', issueCode: 'VALIDATION_FAILED' });
  }
});

it('reuses one saved recipe with different episode parameters without rewriting the library or old performances', () => {
  const stepId = crypto.randomUUID();
  const project = saveActionRecipe(buildProject(), { name: '主角走位', steps: [
    { id: stepId, kind: 'preset', presetId: 'move-to', offsetMs: 0, durationMs: 400, parameters: { targetX: 500, targetY: 310 } },
  ] });
  const recipe = project.actionRecipes![0]!;
  function planFor(base: typeof project, name: string, presetOverrides: Record<string, Record<string, number>>) {
    const compiled = parse({ version: 1, shots: [{ name, durationMs: 2500,
      cast: [{ name: '熊猫', key: 'lead' }], beats: [{ atMs: 200, target: { kind: 'cast', ref: 'lead' },
        action: { kind: 'recipe', id: recipe.id, presetOverrides } }],
    }] });
    if (!compiled.success || compiled.data.name !== 'script.plan') throw Error('Expected typed preset overrides');
    return planScriptPerformance(base, compiled.data.script);
  }
  const first = applyScriptPerformancePlan(project, planFor(project, '系列一', { [stepId]: { targetX: 740 } }),
    { allowPartialConfirm: false });
  if (!first.ok) throw Error(first.message);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(first.project)));
  const second = applyScriptPerformancePlan(reopened, planFor(reopened, '系列二', { [stepId]: { targetX: 920 } }),
    { allowPartialConfirm: false });
  if (!second.ok) throw Error(second.message);
  expect(second.project.shots.slice(-2).map(shot => shot.timelineEvents[0])).toMatchObject([
    { type: 'move', to: { x: 740, y: 310 } }, { type: 'move', to: { x: 920, y: 310 } },
  ]);
  expect(second.project.actionRecipes).toEqual(project.actionRecipes);
  for (const params of [{ [stepId]: { frequencyHz: 3 } }, { [crypto.randomUUID()]: { targetX: 800 } }]) {
    expect(planFor(project, '错误参数', params).performances[0]).toMatchObject({
      status: 'issue', issueCode: 'VALIDATION_FAILED',
    });
  }
});

it('moves toward the authored pose of a separate declared object, not its name or camera coordinates', () => {
  const project = buildProject();
  const subject = { kind: 'cast', ref: 'lead' }, reference = { kind: 'cast', ref: 'listener' };
  const draft = { name: '标记舞台相对位置', durationMs: 2500,
    cast: [{ name: '熊猫', key: 'lead' }, { name: '熊猫', key: 'listener' }],
  };
  function input(dx: number, to = reference) { return parse({ version: 1, shots: [{ ...draft, beats: [
    { atMs: 300, durationMs: 400, target: reference, action: '移动', parameters: ['x=730', 'y=310'] },
    { atMs: 500, durationMs: 700, target: subject, action: { kind: 'move-relative', reference: to, dx, dy: 12 } },
  ] }] }); }
  const compiled = input(70);
  if (!compiled.success || compiled.data.name !== 'script.plan') throw Error('Expected a typed move.');
  const plan = planScriptPerformance(project, compiled.data.script);
  expect(plan.performances.map(row => row.status)).toEqual(['ready', 'ready']);
  const final = applyScriptPerformancePlan(project, plan, { allowPartialConfirm: false });
  if (!final.ok) throw Error(final.message);
  const shot = final.project.shots.at(-1)!;
  const [refMove, subjectMove] = shot.timelineEvents;
  const pose = evaluateShotAtTime(shot, 500, final.project).layers.find(item => item.id === refMove!.layerId)!;
  expect(subjectMove).toMatchObject({ type: 'move', to: { x: pose.x + 70, y: pose.y + 12 } });
  expect(subjectMove!.layerId).not.toBe(refMove!.layerId);
  expect(input(70, subject).success).toBe(false);
  expect(input(70, { kind: 'cast', ref: 'missing' }).success).toBe(false);
  const outside = input(-3000);
  if (!outside.success || outside.data.name !== 'script.plan') throw Error('Expected valid shape before planning.');
  expect(planScriptPerformance(project, outside.data.script).performances[1]).toMatchObject({
    status: 'issue', issueCode: 'VALIDATION_FAILED',
  });
});
