import { afterEach, expect, it, vi } from 'vitest';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema, DesktopAutomationSocketRequestSchema } from '../../src/shared/desktop-automation-api';
import { EpisodeCompileMixedSheetSchema } from '../../src/shared/episode-compile-sheet';
import { planScriptPerformance } from '../../src/domain/scene/scriptPerformancePlanner';
import * as mixedEpisode from '../../src/domain/scene/mixedEpisodeCompile';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { ShotService } from '../../src/domain/services/ShotService';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { ProjectSchema } from '../../src/domain/models/project';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';

const sessionId = crypto.randomUUID();
function setup(project = buildProject()) {
  store.open('C:/tmp/mixed.pandastage', project);
  const state = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command: { name: 'state' },
  }), () => false);
  if (!state.ok) throw Error(state.message);
  const before = store.getSnapshot()!;
  const sheet = { version: 2, source: { key: 'episode-one', version: 'v3' }, operation: 'create',
    productionMode: 'strict', authorizationRefs: [], deliveryChecks: ['1080p'],
    shots: [{ key: 'opening', fidelity: 'script-cast', script: '镜头：开场\n时长：2000ms' },
      { key: 'closeup', fidelity: 'director', script: { version: 1, shots: [{ name: '近景', durationMs: 1500 }] },
        requirements: [{ key: 'subtitle', kind: 'subtitle', detail: '保留手调字幕', required: true }],
        references: [{ key: 'cast', kind: 'character', id: IDS.character }] }] };
  const preview = vi.fn<Parameters<typeof executeDesktopAutomation>[1]>(() => true);
  const run = (input: unknown = sheet, mode = 'plan') => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
    command: DesktopAutomationSocketCommandSchema.parse({ name: 'episode.compile', mode, session: state.data.session,
      expectedRevision: store.getSnapshot()!.revision, sheet: input }),
  }), preview);
  return { before, sheet, run, preview, state: state.data };
}
afterEach(() => store.clear());

it('plans fifty staged shots with dialogue without rechecking the whole catalog for each layer', () => {
  const { before, run, sheet, preview } = setup();
  const shots = Array.from({ length: 50 }, (_, index) => ({
    key: 'row' + index, fidelity: 'storyboard-dialogue',
    script: `镜头：场景${index}\n时长：3000ms\n背景：背景\n出场：熊猫\n对白：\n旁白：出发。`,
    scene: { background: { kind: 'image', assetId: IDS.assetBg },
      cast: { 0: { characterId: IDS.character } }, castPositions: { 0: { x: 400, y: 500 } } },
  }));
  // Count full parses rather than depending on the speed of the test machine.
  const parse = vi.spyOn(ProjectSchema, 'parse');
  const planner = vi.spyOn(mixedEpisode, 'planMixedEpisodeSheet');
  try {
    const result = run({ ...sheet, shots, deliveryChecks: [], previewShotKey: 'row49' });
    expect(result).toMatchObject({ ok: true, data: { status: 'planned', changed: false, previewed: true,
      strictReady: true, impact: { candidateNewShots: 50, writtenShots: 0, externalOrders: 0 } } });
    expect(store.getSnapshot()).toBe(before);
    const planned = planner.mock.results[0];
    if (planned?.type !== 'return' || !planned.value.preview) throw Error('Missing planned candidate');
    const candidate = planned.value.preview.project;
    const added = candidate.shots.slice(before.project.shots.length);
    expect(added).toHaveLength(50);
    expect(preview.mock.calls[0]![0].shots.map(shot => shot.id)).toEqual([added[49]!.id]);
    for (const shot of added) {
      expect(shot.layers.find(layer => layer.id === shot.backgroundLayerId)?.source).toMatchObject({ assetId: IDS.assetBg });
      expect(shot.layers.find(layer => layer.x === 400)?.source).toMatchObject({ characterId: IDS.character });
      expect(shot.dialogues).toMatchObject([{ text: '出发。' }]);
    }
    // At most one full check per Shot creation and dialogue batch, plus the two final candidates.
    expect(parse.mock.calls.length).toBeLessThanOrEqual(2 * shots.length + 2);
  } finally { planner.mockRestore(); parse.mockRestore(); }
});

it('plans a mixed sheet through native scene planning with stable source keys and explicit unsupported strict requirements', () => {
  const { before, run } = setup();
  const first = run();
  if (!first.ok) throw Error(first.message);
  expect(first).toMatchObject({ ok: true, data: { changed: false, status: 'planned', complete: false,
    shots: [{ key: 'opening', fidelity: 'script-cast' }, { key: 'closeup', fidelity: 'director',
      references: [{ key: 'cast', status: 'resolved' }], requirements: [{ key: 'subtitle', status: 'unsupported' }] }] } });
  expect(run()).toEqual(first);
  expect(store.getSnapshot()).toBe(before);
});

it('opens only the named candidate in a single-shot preview bound to the unchanged editor source', () => {
  const saved = buildProject(), sequenceId = crypto.randomUUID();
  const { before, sheet, run, preview } = setup({ ...saved, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '正式顺序', occurrences: [
      { id: crypto.randomUUID(), shotId: saved.shots[0]!.id, sourceInMs: 0, sourceOutMs: 1000 },
    ] }] });
  const request = { ...sheet, previewShotKey: 'closeup' };
  expect(run(request)).toMatchObject({ ok: true, data: { previewed: true, changed: false } });
  const [candidate, shotId, range, geometry] = preview.mock.calls[0]!;
  expect(range).toBe('shot');
  expect(geometry?.readOnlySource).toBe(before.project);
  expect(before.project.shots.some(shot => shot.id === shotId)).toBe(false);
  expect(candidate.shots).toHaveLength(1);
  expect(candidate.activeEditorialSequenceId).toBeUndefined();
  expect(before.project.activeEditorialSequenceId).toBe(sequenceId);
  expect(candidate.shots.find(shot => shot.id === shotId)?.name).toBe('近景');
  preview.mockReturnValueOnce(false);
  expect(run(request)).toMatchObject({ ok: true, data: { previewed: false, changed: false } });
  expect(store.getSnapshot()).toBe(before);
});

it('rejects v2 create apply, duplicate row identities and unknown fields before editing', () => {
  const { before, sheet, run } = setup();
  expect(() => run(sheet, 'apply')).toThrow();
  expect(() => run({ ...sheet, shots: [sheet.shots[0], sheet.shots[0]] })).toThrow();
  expect(() => run({ ...sheet, shots: [{...sheet.shots[0], cameraMagic: true}] })).toThrow();
  expect(store.getSnapshot()).toBe(before);
});

it('reuses exact saved source and shot identity, refuses stale source, and does not commit proposed rename', () => {
  const base = { ...buildProject(), shots: [] };
  const originalPlan = planScriptPerformance(base, '镜头：原镜头\n时长：2000ms');
  const project = captureGenesisScriptSource(originalPlan)!;
  const source = project.genesisScriptSources![0]!;
  const shot = project.shots[0]!;
  const { before, run, sheet, preview } = setup(project);
  const update = { ...sheet, operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: source.id }, deliveryChecks: [], shots: [{ key: 'opening',
      fidelity: 'storyboard-dialogue', targetShotId: shot.id, script: '镜头：改名不改身份\n时长：2000ms' }],
    previewShotKey: 'opening' };
  const plan = run(update);
  expect(plan).toMatchObject({ ok: true, data: { changed: false, shots: [{ targetShotId: shot.id }],
    updateRows: expect.arrayContaining([expect.objectContaining({ kind: 'shot', shotId: shot.id, status: 'update' })]), previewed: true } });
  expect(preview).toHaveBeenCalledOnce();
  expect(run({ ...update, expectedSourceOperationId: crypto.randomUUID() })).toMatchObject({
    ok: true, data: { complete: false, problems: [expect.objectContaining({ message: expect.stringMatching(/版本/) })] },
  });
  expect(preview).toHaveBeenCalledOnce();
  expect(preview.mock.calls[0]![1]).toBe(shot.id);
  expect(preview.mock.calls[0]![3]?.readOnlySource).toBe(before.project);
  expect(store.getSnapshot()).toBe(before);
});

it('locates malformed per-shot scripts and does not ambiguously reuse the next valid block', () => {
  const { run, sheet, before } = setup();
  const result = run({ ...sheet, shots: [{ ...sheet.shots[0], script: '镜头：甲\n---\n镜头：乙' }, sheet.shots[1]] });
  expect(result).toMatchObject({ ok: true, data: { complete: false, problems: expect.arrayContaining([
    expect.objectContaining({ shotKey: 'opening' })]),
    shots: [{ key: 'opening', proposed: 'unavailable' }, { key: 'closeup', proposed: 'unavailable' }] } });
  expect(store.getSnapshot()).toBe(before);
});

it('reports exact asset-version and repeated editorial occurrence identities without asserting authorization', () => {
  const base = buildProject();
  const shot = base.shots[0]!;
  const sequenceId = crypto.randomUUID(), a = crypto.randomUUID(), b = crypto.randomUUID();
  const project = { ...base, editorialSequences: [{ id: sequenceId, name: '重复剪辑', occurrences: [a, b].map(id => ({
    id, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 })) }] };
  const { run, sheet, before } = setup(project);
  const result = run({ ...sheet, shots: [{ ...sheet.shots[0], references: [
    { key: 'first', kind: 'occurrence', sequenceId, id: a, shotId: shot.id },
    { key: 'second', kind: 'occurrence', sequenceId, id: b, shotId: shot.id },
    { key: 'wrong', kind: 'occurrence', sequenceId, id: b, shotId: crypto.randomUUID() },
    { key: 'asset', kind: 'asset', id: base.assets[0]!.id, sha256: 'f'.repeat(64) },
  ] }] });
  expect(result).toMatchObject({ ok: true, data: { complete: false, shots: [{ references: [
    { key: 'first', id: a, status: 'resolved' }, { key: 'second', id: b, status: 'resolved' },
    { key: 'wrong', status: 'missing' }, { key: 'asset', status: 'version-conflict' },
  ] }] } });
  expect(store.getSnapshot()).toBe(before);
});

it('binds a local assembly only to its exact character definition in the final candidate', () => {
  const base = buildProjectWithAnimation();
  const skin = { id: crypto.randomUUID(), name: '备用', expressionImages: { [IDS.expressionNormal]: IDS.assetChar2 } };
  const project = ProjectSchema.parse({ ...base, characters: [{ ...base.characters[0], skins: [skin] }] });
  const version = project.assets.find(asset => asset.id === IDS.assetChar)!.sha256!;
  const { sheet, run, before } = setup(recordPartSourceEvidence(project, IDS.assetChar, version,
    { use: 'external-distribution', decision: 'restricted', basis: '限内部使用' }));
  const assembly = { kind: 'assembly', key: 'actor', id: IDS.character, characterId: IDS.character };
  const row = { key: 'scene', fidelity: 'structured', script: '镜头：开场\n时长：2000ms\n出场：熊猫',
    scene: { cast: { 0: { characterId: IDS.character } } }, references: [assembly] };
  const request = { ...sheet, deliveryChecks: [], shots: [row] };
  expect(run(request)).toMatchObject({ ok: true, data: { strictReady: true, changed: false, shots: [{
    references: [{ ...assembly, status: 'resolved', binding: 'candidate-bound' }],
    materialAuthorization: [{ role: 'nested-image', authorization: 'unknown' }],
  }] } });
  expect(run({ ...request, shots: [{ ...row, references: [
    { ...assembly, id: skin.id }, { ...assembly, key: 'foreign', id: crypto.randomUUID() },
    { ...assembly, key: 'missing', characterId: crypto.randomUUID() },
  ] }] })).toMatchObject({ ok: true, data: { strictReady: false, shots: [{ references: [
    { status: 'unsupported', binding: 'unverified' }, { status: 'unsupported', binding: 'unverified' },
    { status: 'missing', binding: 'unverified' },
  ] }] } });
  expect(run({ ...request, shots: [{ ...sheet.shots[0], references: [assembly] }] })).toMatchObject({
    ok: true, data: { strictReady: false, shots: [{ references: [{ status: 'resolved', binding: 'unverified' }] }] } });
  expect(store.getSnapshot()).toBe(before);
});

it('plans an explicitly pinned actor and a typed camera beat through the native planner', () => {
  const { run, sheet, before, preview } = setup();
  const request = { ...sheet, deliveryChecks: [], previewShotKey: 'closeup', shots: [{
    key: 'closeup', fidelity: 'structured', script: { version: 1, shots: [{ name: '精准镜头', durationMs: 3000,
      cast: [{ name: '熊猫' }], beats: [{ atMs: 500, action: { kind: 'camera', preset: 'push-in' }, durationMs: 800 }] }] },
    scene: { cast: { 0: { characterId: IDS.character } }, castPositions: { 0: { x: 400, y: 500 } } },
    references: [{ key: 'panda', kind: 'character', id: IDS.character }],
  }] };
  const result = run(request);
  expect(result).toMatchObject({ ok: true, data: { previewed: true, shots: [{
    references: [{ status: 'resolved', binding: 'candidate-bound' }],
    sceneBindings: [{ kind: 'cast', binding: 'candidate-bound' }, { kind: 'cast-position', binding: 'candidate-bound' }],
    performances: [expect.objectContaining({ status: 'ready' })],
  }] } });
  expect(preview).toHaveBeenCalledOnce();
  expect(store.getSnapshot()).toBe(before);
  expect(run(request)).toEqual(result);
});

it('does not report a scratch replacement actor as bound when native source update keeps A for the unchanged script slot', () => {
  const base = { ...buildProject(), shots: [] };
  const a = base.characters[0]!;
  const actorB = { ...a, name: '替身熊猫', id: crypto.randomUUID(), defaultVoiceProfileId: crypto.randomUUID() };
  const script = '镜头：双身份\n时长：2000ms\n出场：熊猫';
  const original = planScriptPerformance(base, script, { overrides: { scene: { 1: { cast: { 0: { characterId: a.id } } } } } });
  const saved = captureGenesisScriptSource(original)!;
  const project = { ...saved, characters: [...saved.characters, actorB],
    voiceProfiles: [...saved.voiceProfiles, { ...saved.voiceProfiles[0]!, id: actorB.defaultVoiceProfileId, characterId: actorB.id }] };
  const shot = project.shots[0]!;
  const source = project.genesisScriptSources![0]!;
  const { before, run, sheet, preview } = setup(project);
  const request = { ...sheet, operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: source.id }, deliveryChecks: [], previewShotKey: 'opening',
    shots: [{ key: 'opening', fidelity: 'structured', targetShotId: shot.id, script,
      scene: { cast: { 0: { characterId: actorB.id } } },
      references: [{ key: 'replace', kind: 'character', id: actorB.id }] }] };
  const result = run(request);
  expect(result).toMatchObject({ ok: true, data: { complete: false, strictReady: false, changed: false,
    shots: [{ references: [{ id: actorB.id, status: 'resolved', binding: 'unverified' }],
      mapping: { basis: 'scratch-proposal', cast: [expect.objectContaining({ selected: expect.objectContaining({ characterId: actorB.id }) })], formalTarget: { shotId: shot.id,
        layers: expect.arrayContaining([expect.objectContaining({ source: expect.objectContaining({ kind: 'character', characterId: a.id }) })]) } } }] } });
  expect(preview).toHaveBeenCalledOnce();
  // The explicit native slot override is authoritative even when the optional
  // metadata references array is absent.
  const noRefs = run({ ...request, shots: request.shots.map(row => ({ ...row, references: undefined })) });
  expect(noRefs).toMatchObject({ ok: true, data: { complete: false, strictReady: false,
    shots: [{ references: [], sceneBindings: [{ kind: 'cast', slot: '0', requested: { characterId: actorB.id },
      binding: 'unverified' }] }] } });
  expect(store.getSnapshot()).toBe(before);
});

it('does not mark an excluded strict shot complete', () => {
  const { before, run, sheet } = setup();
  const result = run({ ...sheet, deliveryChecks: [], shots: [{ ...sheet.shots[0], scene: { included: false } }] });
  expect(result).toMatchObject({ ok: true, data: { complete: false, strictReady: false,
    shots: [{ key: 'opening', proposed: 'skipped' }], impact: { candidateNewShots: 0 } } });
  expect(store.getSnapshot()).toBe(before);
});

it('reports existing and new rows retained by native selection instead of claiming additions or updates', () => {
  const base = { ...buildProject(), shots: [] };
  const original = planScriptPerformance(base, '镜头：原镜\n时长：2000ms');
  const project = captureGenesisScriptSource(original)!;
  const shot = project.shots[0]!;
  const source = project.genesisScriptSources![0]!;
  const { run, sheet, before } = setup(project);
  const result = run({ ...sheet, operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: source.id, selected: [] }, deliveryChecks: [], shots: [
      { key: 'opening', fidelity: 'script-cast', targetShotId: shot.id, script: '镜头：故意不采纳\n时长：2000ms' },
      { key: 'newshot', fidelity: 'script-cast', targetShotId: null, script: '镜头：暂不新增\n时长：2000ms' },
    ] });
  expect(result).toMatchObject({ ok: true, data: { complete: false, strictReady: false, shots: [
    { key: 'opening', proposed: 'retained', title: '原镜' }, { key: 'newshot', proposed: 'retained' },
  ], impact: { candidateNewShots: 0 } } });
  expect(store.getSnapshot()).toBe(before);
});

it('checks scene-only background and prop bindings against the native final candidate, not scratch matches', () => {
  const seed = buildProject();
  const originalBg = seed.assets.find(asset => asset.id === IDS.assetBg)!;
  const secondBg = { ...originalBg, id: crypto.randomUUID(), name: '替换背景', relativePath: 'bg2.png' };
  const propA = { ...originalBg, id: crypto.randomUUID(), name: '箱子', relativePath: 'prop-a.png' };
  const propB = { ...originalBg, id: crypto.randomUUID(), name: '替换箱子', relativePath: 'prop-b.png' };
  const base = { ...seed, shots: [], assets: [...seed.assets, secondBg, propA, propB] };
  const script = '镜头：布景身份\n时长：2000ms\n背景：背景\n道具：箱子';
  const initialBindings = { background: { kind: 'image' as const, assetId: IDS.assetBg },
    props: { 0: { kind: 'image' as const, assetId: propA.id } } };
  const original = planScriptPerformance(base, script, { overrides: { scene: { 1: initialBindings } } });
  const project = captureGenesisScriptSource(original)!;
  const source = project.genesisScriptSources![0]!;
  const shot = project.shots[0]!;
  const { before, run, sheet } = setup(project);
  const replacement = { background: { kind: 'image', assetId: secondBg.id },
    props: { 0: { kind: 'image', assetId: propB.id } } };
  const result = run({ ...sheet, operation: 'update', expectedSourceOperationId: null, update: { sourceId: source.id },
    deliveryChecks: [], shots: [{ key: 'opening', fidelity: 'structured', targetShotId: shot.id, script, scene: replacement }] });
  expect(result).toMatchObject({ ok: true, data: { complete: false, strictReady: false, shots: [{ sceneBindings: [
    { kind: 'background', requested: replacement.background, binding: 'unverified' },
    { kind: 'prop', slot: '0', requested: replacement.props[0], binding: 'unverified' },
  ], mapping: { background: { selected: replacement.background }, props: [{ selected: replacement.props[0] }],
    formalTarget: { layers: expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ assetId: originalBg.id }) }),
      expect.objectContaining({ source: expect.objectContaining({ assetId: propA.id }) }),
    ]) } } }] } });
  const fresh = run({ ...sheet, deliveryChecks: [], shots: [{ key: 'opening', fidelity: 'structured',
    script: script.replace('布景身份', '新布景身份'), scene: initialBindings }] });
  expect(fresh).toMatchObject({ ok: true, data: { complete: true, strictReady: true, shots: [{ sceneBindings: [
    { kind: 'background', binding: 'candidate-bound', authorization: 'unknown' },
    { kind: 'prop', slot: '0', binding: 'candidate-bound', authorization: 'unknown' },
  ], materialAuthorization: [
    { role: 'background', assetId: originalBg.id, authorization: 'unknown' },
    { role: 'direct-image', assetId: propA.id, authorization: 'unknown' },
  ] }] } });
  expect(store.getSnapshot()).toBe(before);
});

it('blocks strict readiness for each explicitly restricted current image even without metadata references', () => {
  const seed = buildProject();
  const image = seed.assets.find(asset => asset.id === IDS.assetBg)!;
  const background = { ...image, id: crypto.randomUUID(), sha256: 'a'.repeat(64), name: '受限原画', relativePath: 'restricted-bg.png' };
  const prop = { ...image, id: crypto.randomUUID(), sha256: 'b'.repeat(64), name: '受限道具', relativePath: 'restricted-prop.png' };
  const declaration = { use: 'project-use' as const, decision: 'restricted' as const, basis: '原作者禁止此项目使用' };
  const saved = recordPartSourceEvidence(recordPartSourceEvidence(
    { ...seed, assets: [...seed.assets, background, prop] }, background.id, background.sha256, declaration,
  ), prop.id, prop.sha256, declaration);
  const { run, sheet, before, preview } = setup(saved);
  const backgroundResult = run({ ...sheet, deliveryChecks: [], shots: [{
    key: 'opening', fidelity: 'structured', script: '镜头：受限背景测试\n时长：2000ms\n背景：受限原画',
    scene: { background: { kind: 'image', assetId: background.id } },
  }] });
  expect(backgroundResult).toMatchObject({ ok: true, data: { complete: false, strictReady: false, changed: false,
    shots: [{ references: [], sceneBindings: [{ kind: 'background', binding: 'candidate-bound', authorization: 'restricted' }] }] } });
  const propResult = run({ ...sheet, deliveryChecks: [], shots: [{
    key: 'prop-shot', fidelity: 'structured', script: '镜头：受限道具测试\n时长：2000ms\n道具：受限道具',
    scene: { props: { 0: { kind: 'image', assetId: prop.id } } },
  }] });
  expect(propResult).toMatchObject({ ok: true, data: { complete: false, strictReady: false, changed: false,
    shots: [{ references: [], sceneBindings: [{ kind: 'prop', slot: '0', binding: 'candidate-bound', authorization: 'restricted' }] }] } });
  // Native inference from text alone is still a real direct image placement.
  for (const [key, script, assetId, role] of [
    ['inferred-bg', '镜头：推断受限背景\n时长：2000ms\n背景：受限原画', background.id, 'background'],
    ['inferred-prop', '镜头：推断受限道具\n时长：2000ms\n道具：受限道具', prop.id, 'direct-image'],
  ] as const) {
    const inferred = run({ ...sheet, deliveryChecks: [], previewShotKey: key,
      shots: [{ key, fidelity: 'script-cast', script }] });
    expect(inferred).toMatchObject({ ok: true, data: { complete: false, strictReady: false, changed: false, previewed: false,
      shots: [{ references: [], sceneBindings: [], proposed: 'add-candidate',
        materialAuthorization: [{ role, assetId, authorization: 'restricted' }] }] } });
  }
  expect(preview).not.toHaveBeenCalled();
  const neighbor = run({ ...sheet, previewShotKey: 'allowed', shots: [
    { key: 'restricted', fidelity: 'structured', script: '镜头：受限背景测试\n时长：2000ms\n背景：受限原画' },
    { key: 'allowed', fidelity: 'script-cast', script: '镜头：可看\n时长：2000ms' },
  ] });
  expect(neighbor).toMatchObject({ ok: true, data: { previewed: true, complete: false } });
  expect(preview.mock.calls[0]![0].shots.map(shot => shot.name)).toEqual(['可看']);
  expect(store.getSnapshot()).toBe(before);
});

it.each(['actor', 'animation'])('blocks a restricted image used inside a planned %s before preview', kind => {
  const base = buildProjectWithAnimation();
  const version = base.assets.find(asset => asset.id === IDS.assetChar)!.sha256!;
  const { run, sheet, before, preview } = setup(recordPartSourceEvidence(base, IDS.assetChar, version,
    { use: 'project-use', decision: 'restricted', basis: '本镜无使用许可' }));
  const row = kind === 'actor'
    ? { script: '镜头：人物\n时长：2000ms\n出场：熊猫' }
    : { script: '镜头：动画\n时长：2000ms\n道具：动画',
      scene: { props: { 0: { kind: 'animation', animationId: IDS.animation } } } };
  const result = run({ ...sheet, deliveryChecks: [], previewShotKey: 'chosen',
    shots: [{ key: 'chosen', fidelity: 'script-cast', ...row }] });
  expect(result).toMatchObject({ ok: true, data: { complete: false, strictReady: false, changed: false,
    previewed: false, previewBlockedReason: 'restricted-material', shots: [{ proposed: 'add-candidate',
      materialAuthorization: [{ role: 'nested-image', assetId: IDS.assetChar, version, authorization: 'restricted' }] }] } });
  expect(preview).not.toHaveBeenCalled();
  expect(store.getSnapshot()).toBe(before);
});

it('checks used expressions per shot and keeps unselected actor artwork out of the preview decision', () => {
  const base = buildProjectWithAnimation(), version = 'b'.repeat(64);
  const saved = recordPartSourceEvidence({ ...base, assets: base.assets.map(asset =>
    asset.id === IDS.assetChar2 ? { ...asset, sha256: version } : asset) }, IDS.assetChar2, version,
  { use: 'project-use', decision: 'restricted', basis: '此表情未许可' });
  const { run, sheet, before, preview } = setup(saved);
  const appearance = (key: string, expressionId: string) => ({ key, fidelity: 'structured',
    script: '镜头：' + key + '\n时长：2000ms\n出场：熊猫', scene: { cast: { 0: { characterId: IDS.character, expressionId } } } });
  const normal = appearance('normal', IDS.expressionNormal), other = appearance('other', IDS.expressionAngry);
  const request = { ...sheet, deliveryChecks: [], previewShotKey: normal.key, shots: [normal] };
  expect(run(request)).toMatchObject({ ok: true, data: { previewed: true, strictReady: true,
    shots: [{ materialAuthorization: [{ role: 'nested-image', assetId: IDS.assetChar, authorization: 'unknown' }] }] } });
  const mixed = { ...request, shots: [normal, other] };
  expect(run(mixed)).toMatchObject({ ok: true, data: { strictReady: false, previewed: true } });
  expect(run({ ...mixed, previewShotKey: other.key })).toMatchObject({ ok: true,
    data: { strictReady: false, previewed: false, previewBlockedReason: 'restricted-material' } });
  expect(preview).toHaveBeenCalledTimes(2);
  expect(store.getSnapshot()).toBe(before);
});

it('rechecks a retained actor before previewing or applying a draft update', () => {
  const script = '镜头：原名\n时长：2000ms\n出场：熊猫';
  const base = captureGenesisScriptSource(planScriptPerformance({ ...buildProjectWithAnimation(), shots: [] }, script))!;
  const version = base.assets.find(asset => asset.id === IDS.assetChar)!.sha256!;
  const saved = recordPartSourceEvidence(base, IDS.assetChar, version,
    { use: 'project-use', decision: 'restricted', basis: '原演员图片已限制使用' });
  const { run, sheet, before, preview } = setup(saved);
  const request = { ...sheet, operation: 'update', productionMode: 'draft', expectedSourceOperationId: null,
    update: { sourceId: saved.genesisScriptSources![0]!.id }, deliveryChecks: [], previewShotKey: 'update',
    shots: [{ key: 'update', fidelity: 'script-cast', targetShotId: saved.shots[0]!.id, script: script.replace('原名', '新名') }] };
  expect(run(request)).toMatchObject({ ok: true, data: { executionSupported: false, previewed: false,
    previewBlockedReason: 'restricted-material', shots: [{ materialAuthorization: [{ assetId: IDS.assetChar, authorization: 'restricted' }] }] } });
  expect(run(request, 'apply')).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(preview).not.toHaveBeenCalled();
  expect(store.getSnapshot()).toBe(before);
});

it('checks current bitmap versions inside a Graphic and bounds repeated permission evidence', () => {
  const original = graphicFaceProject(), version = 'f'.repeat(64);
  const project = recordPartSourceEvidence({ ...original, assets: original.assets.map(asset =>
    asset.id === IDS.assetChar2 ? { ...asset, sha256: version } : asset) }, IDS.assetChar2, version,
  { use: 'project-use', decision: 'restricted', basis: '动画中的位图受限' });
  const { run, sheet, preview } = setup(project);
  const request = { ...sheet, deliveryChecks: [], previewShotKey: 'graphic', shots: [{ key: 'graphic', fidelity: 'structured',
    script: '镜头：图形\n时长：2000ms\n背景：动画', scene: { background: { kind: 'graphic', animationId: FACE_GRAPHIC_ID } } }] };
  expect(run(request)).toMatchObject({ ok: true, data: { previewed: false, previewBlockedReason: 'restricted-material',
    shots: [{ materialAuthorization: expect.arrayContaining([expect.objectContaining({
      assetId: IDS.assetChar2, version, role: 'nested-image', authorization: 'restricted' })]) }] } });
  expect(preview).not.toHaveBeenCalled();
  const changed = { ...project, assets: project.assets.map(asset =>
    asset.id === IDS.assetChar2 ? { ...asset, sha256: 'e'.repeat(64) } : asset) };
  expect(setup(changed).run(request)).toMatchObject({ ok: true, data: { previewed: true,
    shots: [{ materialAuthorization: [{ role: 'nested-image', authorization: 'unknown', omittedCount: 1 }] }] } });
});

it('uses current recording permission on the actual automatically matched dialogue audio', () => {
  const seed = buildProject();
  const audio = { id: crypto.randomUUID(), kind: 'audio' as const, name: '1_熊猫', relativePath: 'assets/audio/line.wav',
    mimeType: 'audio/wav', durationMs: 1000, sha256: 'e'.repeat(64) };
  const saved = recordPartSourceEvidence({ ...seed, assets: [...seed.assets, audio] }, audio.id, audio.sha256,
    { use: 'project-use', decision: 'restricted', basis: '录音未许可此工程' });
  const { run, sheet, before, preview } = setup(saved);
  const result = run({ ...sheet, deliveryChecks: [], previewShotKey: 'voice',
    shots: [{ key: 'voice', fidelity: 'storyboard-dialogue',
      script: '镜头：录音许可测试\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：你好。' }] });
  expect(result).toMatchObject({ ok: true, data: { complete: false, strictReady: false, changed: false, previewed: false,
    shots: [{ proposed: 'add-candidate', references: [], sceneBindings: [],
      materialAuthorization: [{ role: 'audio', assetId: audio.id, authorization: 'restricted' },
        { role: 'nested-image', assetId: IDS.assetChar, authorization: 'unknown' }] }] } });
  expect(preview).not.toHaveBeenCalled();
  expect(store.getSnapshot()).toBe(before);
});


function structuralUpdate(manual = false) {
  const original = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    '镜头：保留\n时长：2000ms\n---\n镜头：撤掉\n时长：2000ms'))!;
  const [keep, drop] = original.shots, source = original.genesisScriptSources![0]!;
  const current = manual ? new ShotService().rename(original, drop!.id, '导演保留') : original;
  const { before, run, sheet } = setup(current);
  const request = { ...sheet, deliveryChecks: [], operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: source.id, removals: [drop!.id] }, shots: [
      { key: 'keep', fidelity: 'script-cast', targetShotId: keep!.id, script: '镜头：保留\n时长：2000ms' },
      { key: 'newShot', fidelity: 'script-cast', targetShotId: null, script: '镜头：补拍\n时长：1500ms\n出场：熊猫' },
    ] };
  return { current, keep: keep!, drop: drop!, run, before, request };
}

function repeatedShotUpdate(withVoice = false, includeThird = false) {
  const source = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    '镜头：甲\n时长：2000ms\n---\n镜头：乙\n时长：2000ms' + (includeThird ? '\n---\n镜头：丙\n时长：2000ms' : '')))!;
  const audioAssetId = crypto.randomUUID();
  const original = withVoice ? new DialogueService().createManyTimed(ProjectSchema.parse({ ...source,
    assets: [...source.assets, { id: audioAssetId, kind: 'audio', name: '原声', relativePath: 'assets/dialogue.wav',
      mimeType: 'audio/wav', durationMs: 1000 }] }), { shotId: source.shots[0]!.id, lines: [
    { text: '提前说', speakerType: 'narrator', audioAssetId, startMs: 100, endMs: 900, offsetMs: 0,
      audioEndMs: 800, durationMode: 'auto' },
  ] }).project : source;
  const [a, b] = original.shots;
  const sequence = { id: crypto.randomUUID(), name: '连用', occurrences: [a!, b!, a!].map((shot, index) => ({
    id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000,
    ...(withVoice && index === 2 && { dialogueOffsetMs: -500 }) })) };
  const [first, middle, last] = sequence.occurrences;
  const { sheet, run, before } = setup({ ...original, editorialSequences: [sequence] });
  const input = { ...sheet, deliveryChecks: [], operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: original.genesisScriptSources![0]!.id },
    shots: [
      { key: 'a', fidelity: 'script-cast', targetShotId: a!.id, script: '镜头：甲\n时长：2000ms',
        references: [{ key: 'again', kind: 'occurrence', id: last!.id, sequenceId: sequence.id, shotId: a!.id }] },
      { key: 'b', fidelity: 'script-cast', targetShotId: b!.id, script: '镜头：乙\n时长：2000ms' },
    ], moveOccurrence: { shotKey: 'a', referenceKey: 'again', expectedOrder: sequence.occurrences.map(item => item.id),
      beforeOccurrenceId: middle!.id } };
  return { before, run, input, first: first!, middle: middle!, last: last!, sequence };
}

it('moves only a named repeated occurrence, keeping the shared shot and its other uses intact', () => {
  const { before, run, input, first, middle, last, sequence } = repeatedShotUpdate();
  const move = { sequenceId: sequence.id, occurrenceId: last.id, shotId: last.shotId, fromIndex: 2, toIndex: 1 };
  expect(run(input)).toMatchObject({ ok: true, data: { changed: false, strictReady: true, occurrenceMove: { ...move, status: 'move' } } });
  expect(store.getSnapshot()).toBe(before);
  expect(run(input, 'apply')).toMatchObject({ ok: true, data: { status: 'applied', impact: {
    writtenShots: 0, affectedOccurrences: [], movedOccurrence: move } } });
  const saved = store.getSnapshot()!;
  expect(saved.project.shots).toEqual(before.project.shots);
  expect(saved.project.editorialSequences![0]!.occurrences).toEqual([first, last, middle]);
  expect(saved.project.genesisScriptSources![0]!.shots[0]!.episodeBinding).toMatchObject({ shotKey: 'a' });
  expect(run(input, 'apply')).toMatchObject({ ok: true, data: { status: 'reused', changed: false,
    currentPlan: { complete: true, occurrenceMove: { status: 'unchanged' } } } });
  expect(store.getSnapshot()).toBe(saved);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project).toEqual(before.project);
});

it('recognizes both appearances, and reports a later manual reorder even when the target pair stays together', () => {
  const { run, input, first, middle, last, sequence } = repeatedShotUpdate();
  const a = input.shots[0]!;
  const move = { ...input, shots: [{ ...a, references: [
    { ...a.references![0], key: 'original', id: first.id }, ...a.references!,
  ] }, input.shots[1]] };
  expect(run(move, 'apply')).toMatchObject({ ok: true, data: { status: 'applied', complete: true } });
  const current = store.getSnapshot()!.project;
  expect(current.editorialSequences![0]!.occurrences).toEqual([first, last, middle]);
  const manual = setup({ ...current, editorialSequences: [{ ...sequence, occurrences: [last, middle, first] }] });
  expect(manual.run(move, 'apply')).toMatchObject({ ok: true, data: { status: 'reused', changed: false,
    currentPlan: { complete: false, occurrenceMove: { status: 'conflict' } } } });
  expect(store.getSnapshot()).toBe(manual.before);
});

it.each(['stale order', 'missing cut', 'shared edit'])('keeps an independent draft edit despite %s', reason => {
  const { input, first, middle, last, before: initial, sequence } = repeatedShotUpdate();
  const { before, run } = setup(reason === 'missing cut' ? {
    ...initial.project, editorialSequences: [{ ...sequence, occurrences: [first, middle] }],
  } : initial.project);
  const a = reason === 'shared edit' ? { ...input.shots[0], script: '镜头：改甲\n时长：2000ms',
    scene: { durationMs: 2000 },
    references: [{ ...input.shots[0]!.references![0], key: 'first', id: first.id }, ...input.shots[0]!.references!],
  } : input.shots[0];
  const update = { ...input, shots: [a, { ...input.shots[1], script: '镜头：新乙\n时长：2000ms' }],
    moveOccurrence: reason === 'stale order' ? { ...input.moveOccurrence, expectedOrder: [middle.id, first.id, last.id] }
      : input.moveOccurrence };
  expect(run(update, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
  const draft = { ...update, productionMode: 'draft' };
  if (reason === 'shared edit') {
    expect(run(draft)).toMatchObject({ ok: true, data: {
      shots: [{ title: '甲', proposed: 'retained', references: [
        { key: 'first', binding: 'candidate-bound' }, { key: 'again', binding: 'candidate-bound' },
      ] }, { title: '新乙', proposed: 'update-candidate' }],
      updateRows: [{ status: 'retained' }, { status: 'update' }],
    } });
    const wrong = { ...a, references: [{ ...a!.references![0], sequenceId: crypto.randomUUID() }, a!.references![1]] };
    expect(run({ ...draft, shots: [wrong, draft.shots[1]] }, 'apply')).toMatchObject({ ok: false });
    expect(store.getSnapshot()).toBe(before);
  }
  expect(run(draft, 'apply')).toMatchObject({ ok: true, data: { status: 'applied', complete: false,
    occurrenceMove: { status: 'conflict' }, changedShotIds: [middle.shotId] } });
  const after = store.getSnapshot()!;
  expect(after.project.editorialSequences).toEqual(before.project.editorialSequences);
  expect(after.project.shots[0]).toEqual(before.project.shots[0]);
  expect(after.project.genesisScriptSources![0]!.shots[0]).toEqual(before.project.genesisScriptSources![0]!.shots[0]);
  expect(after.project.shots[1]?.name).toBe('新乙');
  expect(run(draft, 'apply')).toMatchObject({ ok: true, data: { status: 'reused', changed: false,
    currentPlan: { occurrenceMove: { status: 'conflict' } } } });
  expect(store.getSnapshot()).toBe(after);
});

it('reports the actual remaining name collision after a conflicted cut keeps its old shot', () => {
  const { input, before } = repeatedShotUpdate(false, true);
  const { run, preview } = setup(before.project);
  const third = before.project.shots[2]!;
  const sheet = { ...input, productionMode: 'draft', previewShotKey: 'b', shots: [
    { ...input.shots[0], script: '镜头：改甲\n时长：2000ms' },
    { ...input.shots[1], script: '镜头：甲\n时长：2000ms' },
    { ...input.shots[1], key: 'c', targetShotId: third.id, script: '镜头：改丙\n时长：2000ms' },
  ] };
  const rows = [{ status: 'retained' }, { status: 'conflict' }, { status: 'update' }];
  expect(run(sheet)).toMatchObject({ ok: true, data: { updateRows: rows, occurrenceMove: { status: 'conflict' } } });
  expect(preview.mock.calls[0]![0].shots[0]!.name).toBe('乙');
  expect(run(sheet, 'apply')).toMatchObject({ ok: true, data: { updateRows: rows, changedShotIds: [third.id] } });
  expect(store.getSnapshot()!.project.shots.map(shot => shot.name)).toEqual(['甲', '乙', '改丙']);
});

it('keeps an early voice intact when moving the repeated occurrence would cut its first 400ms', () => {
  const { before, run, input, first } = repeatedShotUpdate(true);
  const request = { ...input, productionMode: 'draft', moveOccurrence: { ...input.moveOccurrence, beforeOccurrenceId: first.id } };
  expect(run(request)).toMatchObject({ ok: true, data: { complete: false,
    occurrenceMove: { status: 'conflict', message: expect.stringContaining('1600–2000 ms') } } });
  expect(run(request, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
});

it('does not move a repeated occurrence for an unselected source row', () => {
  const { before, run, input } = repeatedShotUpdate();
  const request = { ...input, update: { ...input.update, selected: ['block:2'] } };
  expect(run(request)).toMatchObject({ ok: true, data: { complete: false,
    occurrenceMove: { status: 'conflict' } } });
  expect(run(request, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
});

it('rejects stale occurrence order and never applies a renamed shared shot as a local occurrence move', () => {
  const { before, run, input, first, middle, last } = repeatedShotUpdate();
  const draft = { ...input, productionMode: 'draft' };
  for (const move of [{ expectedOrder: [middle.id, first.id, last.id] },
    { beforeOccurrenceId: crypto.randomUUID() }, { beforeOccurrenceId: last.id }]) {
    const request = { ...draft, moveOccurrence: { ...draft.moveOccurrence, ...move } };
    expect(run(request)).toMatchObject({ ok: true, data: { complete: false,
      occurrenceMove: { status: 'conflict' } } });
    expect(run(request, 'apply')).toMatchObject({ ok: false });
  }
  expect(run({ ...input, shots: [{ ...input.shots[0], script: '镜头：改共享源\n时长：2000ms' }, input.shots[1]] },
    'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
});

it('accepts explicit reordering up to the same 128 shots as the update sheet', () => {
  const { request } = structuralUpdate();
  const shots = Array.from({ length: 128 }, (_, index) => ({ ...request.shots[1], key: 'pickup' + index }));
  const shotOrder = shots.map(row => row.key).reverse();
  const sheet = { ...request, shots, shotOrder };
  expect(EpisodeCompileMixedSheetSchema.safeParse(sheet).success).toBe(true);
  expect(EpisodeCompileMixedSheetSchema.safeParse({ ...sheet, shotOrder: [...shotOrder, shotOrder[0]] }).success).toBe(false);
  expect(EpisodeCompileMixedSheetSchema.safeParse({ ...sheet, shots: [...shots, { ...shots[0], key: 'extra' }] }).success).toBe(false);
});

it('inserts a new shot at an explicit position, then permits a second reorder against that saved baseline', () => {
  const { keep, drop, run, before, request } = structuralUpdate();
  const rows = [...request.shots, { key: 'last', fidelity: 'script-cast', targetShotId: drop.id, script: '镜头：撤掉\n时长：2000ms' }];
  const input = { ...request, update: { sourceId: request.update.sourceId }, shots: rows, shotOrder: ['keep', 'newShot', 'last'] };
  expect(run(input)).toMatchObject({ ok: true, data: { changed: false, order: { status: 'move', keys: input.shotOrder } } });
  expect(store.getSnapshot()).toBe(before);
  expect(run(input, 'apply')).toMatchObject({ ok: true, data: { status: 'applied' } });
  const first = store.getSnapshot()!.project;
  const added = first.shots[1]!;
  expect(first.shots.map(shot => shot.name)).toEqual(['保留', '补拍', '撤掉']);
  expect(first.shots[0]).toEqual(keep);
  const source = first.genesisScriptSources![0]!;
  expect(source.shots.map(shot => shot.shotId)).toEqual(first.shots.map(shot => shot.id));
  const next = { ...input, source: { ...input.source, version: 'v4' }, expectedSourceOperationId: source.lastOperationId,
    shots: rows.map(row => row.key === 'newShot' ? { ...row, targetShotId: added.id } : row), shotOrder: ['last', 'newShot', 'keep'] };
  expect(run(next, 'apply')).toMatchObject({ ok: true, data: { status: 'applied', impact: { writtenShots: 2 } } });
  const after = store.getSnapshot()!;
  expect(after.project.shots).toEqual([drop, added, keep]);
  expect(run(next, 'apply')).toMatchObject({ ok: true, data: { status: 'reused' } });
  expect(store.getSnapshot()).toBe(after);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project).toEqual(first);
});

it('moves only the requested slots without reordering or claiming content edits in an editorial sequence', () => {
  const original = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    '镜头：甲\n时长：2000ms\n---\n镜头：乙\n时长：2000ms\n---\n镜头：丙\n时长：2000ms'))!;
  const [a, b, c] = original.shots;
  const sequence = { id: crypto.randomUUID(), name: '首镜两次', occurrences: [a!, c!, a!].map(shot => ({
    id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 })) };
  const { sheet, run, before } = setup({ ...original, editorialSequences: [sequence] });
  const input = { ...sheet, deliveryChecks: [], operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: original.genesisScriptSources![0]!.id },
    shots: [c!, b!, a!].map((shot, i) => ({ key: ['c', 'b', 'a'][i], fidelity: 'script-cast', targetShotId: shot.id,
      script: '镜头：' + shot.name + '\n时长：2000ms' })) };
  expect(run(input, 'apply')).toMatchObject({ ok: true, data: { changed: false } });
  expect(store.getSnapshot()).toBe(before);
  expect(run({ ...input, shotOrder: ['c', 'a'] }, 'apply')).toMatchObject({ ok: true, data: {
    status: 'applied', order: { status: 'move' }, impact: { writtenShots: 2, affectedOccurrences: [] } } });
  const updated = store.getSnapshot()!.project;
  expect(updated.shots).toEqual([c, b, a]);
  expect(updated.editorialSequences).toEqual([sequence]);
  const reopened = setup(ProjectSchema.parse(JSON.parse(JSON.stringify(updated))));
  const source = updated.genesisScriptSources![0]!;
  expect(source.shots.map(row => row.episodeBinding?.shotKey)).toEqual(['c', undefined, 'a']);
  const reassigned = { ...input, expectedSourceOperationId: source.lastOperationId,
    shots: input.shots.map(row => ({ ...row, key: row.key === 'a' ? 'renamed' : row.key })) };
  expect(reopened.run(reassigned)).toMatchObject({ ok: true, data: { complete: false, executionSupported: false,
    problems: [expect.objectContaining({ shotKey: 'renamed' })] } });
});

it('retains a director reorder when the submission asks for a different order and adopts independent titles only', () => {
  const base = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    '镜头：甲\n时长：2000ms\n---\n镜头：乙\n时长：2000ms\n---\n镜头：丙\n时长：2000ms'))!;
  const [a, b, c] = base.shots;
  const manual = new ShotService().move(base, b!.id, 0);
  const { before, sheet, run } = setup(manual);
  const input = { ...sheet, deliveryChecks: [], operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: base.genesisScriptSources![0]!.id }, shotOrder: ['c', 'a', 'b'],
    shots: [a!, b!, c!].map((shot, i) => ({ key: ['a', 'b', 'c'][i], fidelity: 'script-cast', targetShotId: shot.id,
      script: '镜头：' + (i ? shot.name : '改甲') + '\n时长：2000ms' })) };
  expect(run(input)).toMatchObject({ ok: true, data: { complete: false, order: { status: 'conflict' } } });
  expect(run(input, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
  expect(run({ ...input, productionMode: 'draft' }, 'apply')).toMatchObject({ ok: true, data: { status: 'applied', changedShotIds: [a!.id] } });
  const updated = store.getSnapshot()!.project;
  expect(updated.shots.map(shot => shot.name)).toEqual(['乙', '改甲', '丙']);
  expect(updated.genesisScriptSources![0]!.shots.map(row => row.shotId)).toEqual(base.shots.map(row => row.id));
});

it('retains explicit sheet identities through creation and refuses to silently reassign a key or add it twice', () => {
  const initial = buildProject();
  const creation = mixedEpisode.planMixedEpisodeSheet({ ...initial, shots: [] }, {
    version: 2, source: { key: 'ep', version: 'a' }, operation: 'create', productionMode: 'strict',
    authorizationRefs: [], deliveryChecks: [], shots: [
      { key: 'opening', fidelity: 'script-cast', script: '镜头：甲\n时长：2000ms' },
      { key: 'closing', fidelity: 'script-cast', script: '镜头：乙\n时长：2000ms' },
    ],
  }, {}).creation!;
  const original = ProjectSchema.parse(creation.project);
  const source = original.genesisScriptSources![0]!;
  const { run, before, sheet } = setup(original);
  const [a, b] = creation.shots;
  const request = { ...sheet, source: { key: 'ep', version: 'b' }, operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: source.id }, productionMode: 'draft', deliveryChecks: [], shots: [
      { key: 'opening', fidelity: 'script-cast', targetShotId: a!.shotId, script: '镜头：重命名\n时长：2000ms' },
    ] };
  const wrong = { ...request.shots[0], targetShotId: b!.shotId };
  for (const input of [{ ...request, shots: [wrong] }, { ...request, source: { key: 'another', version: 'a' } },
    { ...request, shots: [{ ...request.shots[0], key: 'other' }] },
    { ...request, shots: [{ ...request.shots[0], targetShotId: null }] }]) {
    expect(run(input, 'apply')).toMatchObject({ ok: false });
    expect(store.getSnapshot()).toBe(before);
  }
  expect(source.shots.map(shot => shot.episodeBinding)).toEqual([
    { sourceKey: 'ep', shotKey: 'opening', version: 'a' }, { sourceKey: 'ep', shotKey: 'closing', version: 'a' },
  ]);
  expect(run(request, 'apply')).toMatchObject({ ok: true, data: { status: 'applied' } });
  const accepted = store.getSnapshot()!.project.genesisScriptSources![0]!;
  expect(accepted.shots.map(shot => shot.episodeBinding?.version)).toEqual(['b', 'a']);
});

it('adopts whole shot additions and explicit clean removals together with a durable ID only after apply', () => {
  const { current, keep, drop, run, before, request } = structuralUpdate();
  expect(run(request)).toMatchObject({ ok: true, data: { changed: false, strictReady: true, executionSupported: true,
    updateRows: expect.arrayContaining([expect.objectContaining({ key: 'block:2', status: 'add', shotId: null }),
      expect.objectContaining({ key: 'remove:' + drop.id, status: 'remove', shotId: drop.id })]) } });
  expect(store.getSnapshot()).toBe(before);
  const result = run(request, 'apply');
  const saved = store.getSnapshot()!;
  expect(saved.project.shots.map(shot => shot.name)).toEqual(['保留', '补拍']);
  const added = saved.project.shots[1]!;
  expect(added.layers.some(layer => layer.source.kind === 'character')).toBe(true);
  expect(added.id).not.toBe(drop.id);
  expect(saved.project.shots[0]).toEqual(keep);
  expect(saved.project.genesisScriptSources![0]!.shots.map(shot => shot.shotId)).toEqual([keep.id, added.id]);
  expect(saved.project.genesisScriptSources![0]!.shots[1]!.episodeBinding).toEqual({
    sourceKey: request.source.key, shotKey: 'newShot', version: request.source.version,
  });
  expect(result).toMatchObject({ ok: true, data: { status: 'applied', impact: { writtenShots: 2 },
    createdShots: [{ key: 'newShot', shotId: added.id }], removedShotIds: [drop.id] } });
  expect(run(request, 'apply')).toMatchObject({ ok: true, data: { status: 'reused', changed: false,
    currentPlan: { complete: true, problems: [] } } });
  expect(store.getSnapshot()).toBe(saved);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project).toEqual(current);
  expect(store.redo()).toBe(true);
  expect(store.getSnapshot()!.project).toEqual(saved.project);
});

it('requires new identities for the dialogue created within an added shot', () => {
  const { before, run, request } = structuralUpdate();
  const next = { ...request, productionMode: 'draft', shots: [request.shots[0],
    { ...request.shots[1], script: '镜头：补拍\n时长：2000ms\n对白：\n旁白：新的一句。' }] };
  const wrong = { ...next, update: { ...request.update, dialogues: { '1': crypto.randomUUID() } } };
  expect(run(wrong)).toMatchObject({ ok: true, data: { problems: [{ shotKey: 'newShot', message: expect.stringContaining('对白 1') }] } });
  expect(run(wrong, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
  const create = { ...next, update: { ...request.update, dialogues: { '1': null } } };
  expect(run(create, 'apply')).toMatchObject({ ok: true, data: { status: 'applied' } });
  const saved = store.getSnapshot()!;
  const added = saved.project.shots[1]!;
  expect(added.dialogues).toMatchObject([{ text: '新的一句。' }]);
  expect(saved.project.genesisScriptSources![0]!.shots[1]!.dialogues[0]!.dialogueId).toBe(added.dialogues[0]!.id);
});

it('never removes a shot claimed by a conflicting remap of the accepted version', () => {
  const { keep, run, request } = structuralUpdate();
  expect(run(request, 'apply')).toMatchObject({ ok: true, data: { status: 'applied' } });
  const accepted = store.getSnapshot()!;
  const claimed = accepted.project.shots[1]!.id;
  const conflict = { ...request, productionMode: 'draft',
    expectedSourceOperationId: accepted.project.genesisScriptSources![0]!.lastOperationId,
    shots: [{ ...request.shots[0], targetShotId: claimed }, { ...request.shots[1], targetShotId: keep.id }],
    update: { ...request.update, removals: [claimed] } };
  expect(run(conflict)).toMatchObject({ ok: true, data: { executionSupported: false, complete: false,
    problems: [expect.objectContaining({ shotKey: 'keep' })] } });
  expect(run(conflict, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(accepted);
});

it('does not mark an unknown removal as a complete strict plan', () => {
  const { run, input, before } = repeatedShotUpdate();
  const request = { ...input, update: { ...input.update, removals: [crypto.randomUUID()] } };
  expect(run(request)).toMatchObject({ ok: true, data: { executionSupported: false, complete: false,
    strictReady: false, problems: [expect.objectContaining({ message: expect.stringContaining('撤镜') })] } });
  expect(run(request, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
});

it('protects hand-edited shots and rejects deletions outside the exact source or also targeted for editing', () => {
  const { current, keep, drop, before, run, request } = structuralUpdate(true);
  const rename = { ...request, shots: [{ ...request.shots[0], script: '镜头：改甲\n时长：2000ms' }] };
  expect(run(rename, 'apply')).toMatchObject({ ok: false });
  for (const removals of [[crypto.randomUUID()], [keep.id], [drop.id, drop.id]]) {
    expect(run({ ...rename, productionMode: 'draft', update: { ...request.update, removals } }, 'apply')).toMatchObject({ ok: false });
  }
  expect(store.getSnapshot()).toBe(before);
  expect(run({ ...rename, productionMode: 'draft' }, 'apply')).toMatchObject({ ok: true, data: { status: 'applied',
    complete: false, changedShotIds: [keep.id], updateRows: expect.arrayContaining([
      expect.objectContaining({ key: 'remove:' + drop.id, status: 'conflict' })]) } });
  const changed = store.getSnapshot()!.project;
  expect(changed.shots[1]).toEqual(current.shots[1]);
  expect(changed.genesisScriptSources![0]!.shots[1]).toEqual(current.genesisScriptSources![0]!.shots[1]);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project).toEqual(current);
});

it('applies only the unambiguous existing generated edit, preserves a conflicting manual title, and replays after native reopen', async () => {
  const { ProjectService } = await import('../../src/main/services/ProjectService');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'panda-episode-update-'));
  try {
    const service = new ProjectService();
    const root = join(directory, 'episode.pandastage');
    const initial = await service.create(root, { name: '剧本更新测试' });
    const original = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), id: initial.project.id, shots: [] },
      '镜头：甲\n时长：2000ms\n---\n镜头：乙\n时长：2000ms'))!;
    const [a, b] = original.shots;
    const source = original.genesisScriptSources![0]!;
    const current = new ShotService().rename(original, b!.id, '导演手改乙');
    const { before, run, sheet } = setup(current);
    const request = { ...sheet, operation: 'update', expectedSourceOperationId: null, productionMode: 'draft',
      update: { sourceId: source.id }, deliveryChecks: [], shots: [
        { key: 'first', fidelity: 'script-cast', targetShotId: a!.id, script: '镜头：甲更新\n时长：2000ms' },
        { key: 'second', fidelity: 'script-cast', targetShotId: b!.id, script: '镜头：乙更新\n时长：2000ms' },
      ] };
    const planned = run(request);
    expect(planned).toMatchObject({ ok: true, data: { changed: false, executionSupported: true,
      updateRows: expect.arrayContaining([expect.objectContaining({ shotId: a!.id, status: 'update' }),
        expect.objectContaining({ shotId: b!.id, status: 'conflict' })]) } });
    expect(store.getSnapshot()).toBe(before);
    // The second baseline is omitted, not authorized for removal: strict
    // cannot present that outstanding removal candidate as complete.
    const omitted = { ...request, productionMode: 'strict', shots: [request.shots[0]] };
    expect(run(omitted)).toMatchObject({ ok: true, data: { complete: false, strictReady: false,
      updateRows: expect.arrayContaining([expect.objectContaining({ shotId: b!.id, status: 'remove-candidate' })]) } });
    expect(run(omitted, 'apply')).toMatchObject({ ok: false });
    expect(store.getSnapshot()).toBe(before);
    expect(run({ ...request, productionMode: 'strict' }, 'apply')).toMatchObject({ ok: false });
    expect(store.getSnapshot()).toBe(before);
    const applied = run(request, 'apply');
    expect(applied).toMatchObject({ ok: true, data: { changed: true, status: 'applied', sourceOperationId: expect.any(String),
      impact: { writtenShots: 1 } } });
    const after = store.getSnapshot()!;
    expect(after.project.shots).toEqual([{ ...a!, name: '甲更新' }, current.shots[1]]);
    expect(after.project.genesisScriptSources![0]!.shots.find(row => row.shotId === b!.id)!.scriptName).toBe('乙');
    expect(run(request, 'apply')).toMatchObject({ ok: true, data: { changed: false, status: 'reused',
      originalCompletion: 'unknown', currentPlan: { complete: false, updateRows: expect.arrayContaining([
        expect.objectContaining({ shotId: b!.id, status: 'conflict' }),
      ]) } } });
    expect(store.getSnapshot()).toBe(after);
    expect(run({ ...request, shots: [{ ...request.shots[0], script: '镜头：错误过期\n时长：2000ms' }, request.shots[1]] }, 'apply'))
      .toMatchObject({ ok: false });
    expect(store.getSnapshot()).toBe(after);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(before.project);
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()!.project.shots).toEqual(after.project.shots);
    await service.save(root, after.project);
    const reopened = (await service.open(root)).project;
    expect(reopened.id).toBe(after.project.id);
    expect(reopened.genesisScriptSources![0]!.shots.map(row => row.episodeBinding)).toEqual([
      { sourceKey: request.source.key, shotKey: 'first', version: request.source.version }, undefined,
    ]);
    const reopenedSetup = setup(reopened);
    expect(reopenedSetup.state).toMatchObject({ scriptSources: [{ id: source.id, shots: [
      { id: a!.id, episodeBinding: { sourceKey: request.source.key, shotKey: 'first', version: request.source.version } },
      { id: b!.id },
    ] }] });
    const reopenedBefore = store.getSnapshot()!;
    expect(reopenedSetup.run(request, 'apply')).toMatchObject({ ok: true, data: { changed: false, status: 'reused',
      originalCompletion: 'unknown', currentPlan: { complete: false, updateRows: expect.arrayContaining([
        expect.objectContaining({ shotId: b!.id, status: 'conflict' }),
      ]) } } });
    expect(store.getSnapshot()).toBe(reopenedBefore);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


it('updates only existing unrecorded mapped dialogue text on the source and reports both editorial appearances', () => {
  const raw = '镜头：原镜\n时长：3000ms\n对白：\n旁白：原句。';
  const base = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] }, raw))!;
  const shot = base.shots[0]!;
  const line = shot.dialogues[0]!;
  const source = base.genesisScriptSources![0]!;
  const sequenceId = crypto.randomUUID();
  const occurrences = [crypto.randomUUID(), crypto.randomUUID()].map(id => ({ id, shotId: shot.id, sourceInMs: 0, sourceOutMs: 2000 }));
  const current = { ...base, editorialSequences: [{ id: sequenceId, name: '同镜两次', occurrences }] };
  const { before, run, sheet } = setup(current);
  const update = { ...sheet, operation: 'update', expectedSourceOperationId: null, productionMode: 'draft',
    update: { sourceId: source.id, dialogues: { 1: line.id } }, deliveryChecks: [], shots: [
      { key: 'opening', fidelity: 'script-cast', targetShotId: shot.id, script: raw.replace('原句。', '改句。') },
    ] };
  const affectedOccurrences = occurrences.map(row => ({ sequenceId, occurrenceId: row.id, shotId: shot.id }));
  expect(run(update)).toMatchObject({ ok: true, data: { executionSupported: true, changed: false,
    impact: { writtenShots: 0, affectedOccurrences } } });
  expect(run(update, 'apply')).toMatchObject({ ok: true, data: { status: 'applied', impact: { writtenShots: 1,
    affectedOccurrences } } });
  const after = store.getSnapshot()!;
  expect(after.project.shots[0]).toEqual({ ...shot, dialogues: [{ ...line, text: '改句。' }] });
  expect(after.project.editorialSequences).toEqual(before.project.editorialSequences);
  expect(after.project.assets).toEqual(before.project.assets);
  expect(run(update, 'apply')).toMatchObject({ ok: true, data: { changed: false, status: 'reused' } });
  expect(store.getSnapshot()).toBe(after);
  const refreshed = { ...update, expectedSourceOperationId: after.project.genesisScriptSources![0]!.lastOperationId };
  expect(run(refreshed, 'apply')).toMatchObject({ ok: true, data: { changed: false } });
  expect(store.getSnapshot()).toBe(after);
});

it('strictly applies a complete existing title update without changing whole-project assets or timing', () => {
  const original = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    '镜头：原镜\n时长：2000ms'))!;
  const { run, sheet, before } = setup(original);
  const request = { ...sheet, operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: original.genesisScriptSources![0]!.id }, deliveryChecks: [], shots: [{
      key: 'opening', fidelity: 'script-cast', targetShotId: original.shots[0]!.id, script: '镜头：新镜\n时长：2000ms',
    }] };
  expect(run(request)).toMatchObject({ ok: true, data: { executionSupported: true, strictReady: true } });
  expect(run(request, 'apply')).toMatchObject({ ok: true, data: { changed: true, status: 'applied' } });
  expect(store.getSnapshot()!.project.shots).toEqual([{ ...before.project.shots[0]!, name: '新镜' }]);
  expect(store.getSnapshot()!.project.assets).toEqual(before.project.assets);
});

it('does not apply a changed recorded line through the local metadata-only lane', () => {
  const raw = '镜头：原镜\n时长：3000ms\n对白：\n旁白：原句。';
  const base = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] }, raw))!;
  const shot = base.shots[0]!;
  const line = shot.dialogues[0]!;
  const asset = { id: crypto.randomUUID(), kind: 'audio', name: '原录音', mimeType: 'audio/wav',
    relativePath: 'assets/original.wav', durationMs: 800, sha256: 'f'.repeat(64) };
  const original = new DialogueService().bindAudio(ProjectSchema.parse({ ...base, assets: [...base.assets, asset] }),
    { shotId: shot.id, dialogueId: line.id, assetId: asset.id });
  const { run, sheet, before } = setup(original);
  const request = { ...sheet, operation: 'update', expectedSourceOperationId: null, productionMode: 'draft',
    update: { sourceId: original.genesisScriptSources![0]!.id, dialogues: { 1: line.id } }, deliveryChecks: [], shots: [{
      key: 'opening', fidelity: 'script-cast', targetShotId: shot.id, script: raw.replace('原句。', '不能保留旧声的新句。'),
    }] };
  expect(run(request)).toMatchObject({ ok: true, data: { executionSupported: false, changed: false } });
  expect(run(request, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
  expect(before.project.shots[0]!.dialogues[0]!.audioClipId).toBeTruthy();
});

it('isolates ambiguous director requirements and their dependents in a draft with one editor undo', () => {
  const original = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    ['甲', '乙', '丙'].map(name => '镜头：' + name + '\n时长：2000ms').join('\n---\n')))!;
  const { run, sheet, before } = setup(original);
  const request = { ...sheet, operation: 'update', expectedSourceOperationId: null, deliveryChecks: [],
    update: { sourceId: original.genesisScriptSources![0]!.id }, shots: original.shots.map((shot, i) => ({
      targetShotId: shot.id, key: 'k' + i, script: '镜头：新' + shot.name + '\n时长：2000ms', fidelity: 'director',
      ...(i === 1 ? { dependsOn: ['k0'] } : { requirements: i === 0
        ? [{ key: 'unbound', kind: 'action', detail: '同名动作待选', required: true }]
        : [{ key: 'still', kind: 'camera', detail: '固定', required: true, edit: { mode: 'static' } }] }),
    })) };
  const response = run(request);
  if (!response.ok) throw Error(response.message);
  const digest = (response.data.shots as { currentShotDigest: string }[])[2]!.currentShotDigest;
  const confirmed = { ...request, shots: request.shots.map((shot, i) => i === 2 ? { ...shot, expectedShotDigest: digest } : shot) };
  expect(run(confirmed, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(before);
  const draft = { ...confirmed, productionMode: 'draft' };
  expect(run(draft, 'apply')).toMatchObject({ ok: true, data: { status: 'applied', complete: false,
    changedShotIds: [original.shots[2]!.id], catalogSummary: { blockedShotKeys: ['k0', 'k1'] } } });
  const next = ProjectSchema.parse(store.getSnapshot()!.project);
  expect(next.shots.slice(0, 2)).toEqual(original.shots.slice(0, 2));
  expect(next.shots[2]).toMatchObject({ name: '新丙', camera: { mode: 'static' } });
  expect(run(draft, 'apply')).toMatchObject({ ok: true, data: { status: 'reused' } });
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project).toEqual(before.project);
});

it('routes authenticated build/patch to the original grants, disallowing mismatched operations', () => {
  const { sheet, state } = setup();
  const parse = (command: unknown) => DesktopAutomationSocketRequestSchema.safeParse({
    protocol: 1, credential: 'a'.repeat(64), command });
  const editor = { session: state.session, expectedRevision: 0, mode: 'plan', sheet };
  expect(parse({ ...editor, name: 'episode.build' }).data?.command.name).toBe('episode.compile');
  expect(parse({ ...editor, name: 'episode.patch' }).success).toBe(false);
  const update = { ...sheet, operation: 'update', expectedSourceOperationId: null, update: { sourceId: crypto.randomUUID() },
    shots: [{ ...sheet.shots[0], targetShotId: crypto.randomUUID() }] };
  expect(parse({ ...editor, name: 'episode.patch', sheet: update }).data?.command.name).toBe('episode.compile');
  expect(parse({ ...editor, name: 'episode.build', sheet: update }).success).toBe(false);
  const status = { name: 'episode.build', sessionId, operationId: crypto.randomUUID(), action: { kind: 'status' } };
  expect(parse(status).data?.command.name).toBe('episode.produce');
  expect(parse({ ...status, mode: 'create' }).data?.command.name).toBe('episode.compile');
});

it('binds the seven shot-eight fields to editable native data and rejects an ambiguous action', () => {
  const base = buildProjectWithAnimation();
  const action = { id: crypto.randomUUID(), name: '转头A', animationId: IDS.animation, placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  const sha256 = 'f'.repeat(64);
  const prop = { ...base.assets.find(asset => asset.id === IDS.assetBg)!, id: crypto.randomUUID(), name: '箱子', relativePath: 'box.png' };
  const source = ProjectSchema.parse({ ...base, shots: [], assets: [...base.assets, prop, {
    id: crypto.randomUUID(), kind: 'audio', name: '拟音', relativePath: 'assets/sfx.wav', durationMs: 1200, sha256, mimeType: 'audio/wav' }],
    characters: base.characters.map(actor => ({ ...actor, actions: [action, { ...action, name: '转头Ａ', id: crypto.randomUUID() }] })) });
  const layer = { cast: 0 };
  const sheet = (ref: unknown) => EpisodeCompileMixedSheetSchema.parse({
    version: 2, source: { key: 'episode', version: '1' }, operation: 'create', productionMode: 'strict',
    authorizationRefs: [], deliveryChecks: [], shots: [{ key: 'eight', fidelity: 'director',
      script: '镜头：第八镜\n时长：3000ms\n背景：背景\n出场：熊猫\n道具：箱子\n对白：\n旁白：出发。',
      scene: { cast: { 0: { characterId: IDS.character } }, props: { 0: { kind: 'image', assetId: prop.id } } },
      requirements: Object.entries({
        camera: { mode: 'static' }, timing: { durationMs: 3000 }, action: { layer, action: ref, startMs: 0, endMs: 500 },
        subtitle: { line: { ordinal: 1 }, hidden: true }, sound: { sha256, startMs: 0, endMs: 500, volume: 1 },
        exception: { preserveLayer: { prop: 0 } }, lock: { layer, locked: true },
      }).map(([kind, edit]) => ({ key: kind, kind, required: true, detail: kind, edit })) }] });
  const failed = mixedEpisode.planMixedEpisodeSheet(source, sheet({ name: '转头A' }), {});
  expect(failed.receipt.strictReady).toBe(false);
  expect(failed.receipt.shots[0]!.requirements[2]).toMatchObject({ status: 'conflict', message: expect.stringContaining('同名'),
    candidates: source.characters[0]!.actions!.map(a => a.id) });
  expect(failed.creation?.project.shots[0]!.camera).toBeUndefined();
  const result = mixedEpisode.planMixedEpisodeSheet(source, sheet(action.id), {});
  expect(result.receipt.shots[0]!.requirements.map(r => [r.status, r.message])).toEqual(Array(7).fill(['candidate-bound', undefined]));
  const shot = ProjectSchema.parse(JSON.parse(JSON.stringify(result.creation!.project))).shots[0]!;
  expect(shot).toMatchObject({ durationMs: 3000, camera: { mode: 'static' }, dialogues: [{ subtitleHidden: true }] });
  expect(shot.audioClips).toContainEqual(expect.objectContaining({ role: 'sfx', startMs: 0, endMs: 500 }));
  expect(shot.timelineEvents).toContainEqual(expect.objectContaining({ type: 'character-action', actionId: action.id }));
  expect(shot.layers.find(l => l.source.kind === 'character')?.locked).toBe(true);
});

it('never treats a replayed null target as a fresh director edit', () => {
  const { run, request } = structuralUpdate();
  expect(run(request, 'apply')).toMatchObject({ ok: true });
  const saved = store.getSnapshot()!;
  const retry = { ...request, update: { sourceId: request.update.sourceId },
    expectedSourceOperationId: saved.project.genesisScriptSources![0]!.lastOperationId,
    shots: [request.shots[0], { ...request.shots[1], requirements: [
      { key: 'camera', kind: 'camera', detail: '固定', required: true, edit: { mode: 'static' } }] }] };
  expect(run(retry)).toMatchObject({ ok: true, data: { shots: [{}, { nativeUpdateStatus: 'noop', requirements: [{ status: 'conflict' }] }] } });
  expect(run(retry, 'apply')).toMatchObject({ ok: false });
  expect(store.getSnapshot()).toBe(saved);
});

it('rejects moving a single cut with a shared director edit, while retaining independent draft changes', () => {
  const { run, input, before } = repeatedShotUpdate();
  const row = { ...input.shots[0], requirements: [
    { key: 'camera', kind: 'camera', detail: '固定', required: true, edit: { mode: 'static' } }] };
  const plan = run({ ...input, shots: [row, input.shots[1]] });
  if (!plan.ok) throw Error(plan.message);
  const expectedShotDigest = (plan.data.shots as { currentShotDigest: string }[])[0]!.currentShotDigest;
  const edit = { ...input, shots: [{ ...row, expectedShotDigest }, { ...input.shots[1], script: '镜头：乙改\n时长：2000ms' }] };
  expect(run(edit, 'apply')).toMatchObject({ ok: false });
  expect(run({ ...edit, productionMode: 'draft' }, 'apply')).toMatchObject({ ok: true, data: { occurrenceMove: { status: 'conflict' } } });
  const saved = store.getSnapshot()!.project;
  expect(saved.editorialSequences).toEqual(before.project.editorialSequences);
  expect(saved.shots[0]).toEqual(before.project.shots[0]);
  expect(saved.shots[1]!.name).toBe('乙改');
});

it('settles out-of-order expression switches and both voice context and profile on the same line', () => {
  const layer = { cast: 0 }, line = { ordinal: 1 };
  const sheet = EpisodeCompileMixedSheetSchema.parse({
    version: 2, source: { key: 'episode', version: '1' }, operation: 'create', productionMode: 'strict',
    authorizationRefs: [], deliveryChecks: [], shots: [{ key: 'eight', fidelity: 'director',
      script: '镜头：近景\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：出发。',
      scene: { cast: { 0: { characterId: IDS.character } } },
      requirements: Object.entries({
        reaction: { layer, expressionId: IDS.expressionNormal, timeMs: 1000 },
        expression: { layer, expressionId: IDS.expressionAngry, timeMs: 500 },
        thought: { line }, voice: { line, voiceProfileId: IDS.voiceProfile },
      }).map(([kind, edit]) => ({ key: kind, kind, required: true, detail: kind, edit })) }] });
  const result = mixedEpisode.planMixedEpisodeSheet({ ...buildProject(), shots: [] }, sheet, {});
  expect(result.receipt.shots[0]!.requirements.map(r => [r.status, r.message])).toEqual(Array(4).fill(['candidate-bound', undefined]));
  const shot = result.creation!.project.shots[0]!;
  expect(shot.dialogues[0]).toMatchObject({ voiceContext: 'thought', voiceProfileId: IDS.voiceProfile });
  expect(shot.timelineEvents).toContainEqual(expect.objectContaining({ startMs: 1000, expressionId: IDS.expressionNormal }));
});

it('withholds only a conflicted shot with valid cast and appearance identity, not an independent rename', () => {
  const raw = '镜头：甲\n时长：2000ms\n出场：熊猫';
  const original = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    raw + '\n---\n镜头：乙\n时长：2000ms'))!;
  const first = original.shots[0]!;
  const layer = first.layers.find(l => l.source.kind === 'character')!;
  const { run, sheet } = setup(original);
  const request = { ...sheet, operation: 'update', expectedSourceOperationId: null, deliveryChecks: [], productionMode: 'draft',
    update: { sourceId: original.genesisScriptSources![0]!.id }, shots: [
      { key: 'left', fidelity: 'director', script: raw, targetShotId: first.id,
        references: [{ key: 'face', kind: 'appearance', id: layer.id, shotId: first.id }],
        scene: { cast: { 0: { characterId: IDS.character } } },
        requirements: [{ key: 'ambiguous', kind: 'action', required: true, detail: '同名动作待选' }] },
      { key: 'right', fidelity: 'director', script: '镜头：改乙\n时长：2000ms', targetShotId: original.shots[1]!.id },
    ] };
  expect(run(request, 'apply')).toMatchObject({ ok: true, data: { changedShotIds: [original.shots[1]!.id] } });
  expect(store.getSnapshot()!.project.shots[0]).toEqual(first);
});

it('withholds dependent draft edits when a resolved occurrence has stale ordering', () => {
  const { before, run, input, middle, first, last } = repeatedShotUpdate(false, true);
  const third = before.project.shots[2]!;
  const draft = { ...input, productionMode: 'draft',
    moveOccurrence: { ...input.moveOccurrence, expectedOrder: [middle.id, first.id, last.id] },
    shots: [input.shots[0], { ...input.shots[1], dependsOn: ['a'], script: '镜头：乙改\n时长：2000ms' },
      { key: 'c', fidelity: 'script-cast', targetShotId: third.id, script: '镜头：丙改\n时长：2000ms' }] };
  expect(run(draft, 'apply')).toMatchObject({ ok: true, data: { changedShotIds: [third.id],
    shots: [{ held: true }, { held: true, pendingDependencies: ['a'] }, {}] } });
  const saved = store.getSnapshot()!.project;
  expect(saved.editorialSequences).toEqual(before.project.editorialSequences);
  expect(saved.shots[1]).toEqual(before.project.shots[1]);
  expect(saved.shots[2]!.name).toBe('丙改');
});

it.each(['field', 'overflow', 'inline'])('isolates held camera work before capturing draft and source (%s)', mode => {
  const row = (key: string) => ({ key, fidelity: 'director', script: '镜头：' + key + '\n时长：3000ms', performance: { camera: 'push' } });
  const sheet = EpisodeCompileMixedSheetSchema.parse({ version: 2, source: { key: 'episode', version: '1' },
    operation: 'create', productionMode: 'draft', authorizationRefs: [], deliveryChecks: [],
    shots: [mode === 'overflow' ? { ...row('a'), performance: { camera: 'push', durationMs: 10000 } } :
      { ...row('a'), requirements: [{ key: 'missing', kind: 'action', detail: '待选', required: true }] },
      { ...row('b'), dependsOn: ['a'], ...(mode === 'inline' && { performance: undefined,
        script: '镜头：b\n时长：3000ms\n表演：\n镜头时间=500ms｜运镜｜预设=推近｜时长=600ms' }) }, row('c')] });
  const base = { ...buildProject(), shots: [] };
  const plan = mixedEpisode.planMixedEpisodeSheet(base, sheet, {});
  expect(plan.receipt).toMatchObject({ catalogSummary: { readyShotKeys: ['c'], blockedShotKeys: ['a', 'b'] },
    shots: [{ held: true }, { held: true, pendingDependencies: ['a'] }, {}] });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.creation!.project)));
  const preview = mixedEpisode.planMixedEpisodeSheet(base, { ...sheet, previewShotKey: 'b' }).preview;
  expect(preview?.project.shots[1]?.id).toBe(preview!.shotId);
  expect(preview!.project.shots[1]!.camera).toBeUndefined();
  if (mode === 'inline') expect(plan.receipt.shots[1]!.performances).toMatchObject([{ status: 'skipped' }]);
  expect(reopened.shots.map(s => s.camera?.keys.length)).toEqual([undefined, undefined, 2]);
  expect(reopened.genesisScriptSources![0]!.shots.map(s => {
    if (!s.snapshot) throw new Error('Missing draft source snapshot');
    return JSON.parse(s.snapshot).camera?.keys.length;
  })).toEqual([undefined, undefined, 2]);
  expect(mixedEpisode.planMixedEpisodeSheet(base, { ...sheet, productionMode: 'strict' }, {}).receipt.strictReady).toBe(false);
});

it.each(['speech', 'thought', 'dedicated-thought'])('keeps matching recorded %s and profile; refuses incompatible retakes', mode => {
  const context = mode === 'speech' ? 'speech' : 'thought';
  const voiceId = mode === 'dedicated-thought' ? crypto.randomUUID() : IDS.voiceProfile;
  const audioId = crypto.randomUUID();
  const project = buildProject();
  if (mode === 'dedicated-thought') project.voiceProfiles.push({
    ...project.voiceProfiles[0]!, id: voiceId, name: '心声', thoughtDefault: true,
  });
  const base = ProjectSchema.parse({ ...project, shots: [], assets: [...project.assets, {
    id: audioId, kind: 'audio', name: '录音', relativePath: 'assets/recording.wav', sha256: 'e'.repeat(64),
    mimeType: 'audio/wav', durationMs: 1200 }] });
  const line = { ordinal: 1 };
  const plan = (kind: string, profile: string) => mixedEpisode.planMixedEpisodeSheet(base, EpisodeCompileMixedSheetSchema.parse({
    version: 2, source: { key: 'episode', version: '1' }, operation: 'create', productionMode: 'strict',
    authorizationRefs: [], deliveryChecks: [], shots: [{ key: 'a', fidelity: 'director',
      script: '镜头：正说\n时长：3000ms\n出场：熊猫\n对白：\n熊猫：你好。',
      scene: { cast: { 0: { characterId: IDS.character } } }, ...(context === 'thought' && { performance: { mode: 'thought' } }),
      requirements: [{ kind, key: 'context', required: true, detail: kind, edit: { line } },
        { kind: 'voice', key: 'voice', required: true, detail: '声线', edit: { line, voiceProfileId: profile } }] }] }), { 1: audioId });
  const matched = plan(context, voiceId);
  expect(matched.receipt.strictReady, JSON.stringify(matched.receipt.shots[0]?.requirements)).toBe(true);
  expect(matched.creation!.project.shots[0]!.audioClips[0]).toMatchObject({ assetId: audioId, endMs: 1200 });
  const mismatch = plan(context, mode === 'dedicated-thought' ? IDS.voiceProfile : crypto.randomUUID());
  expect(mismatch.receipt.shots[0]!.requirements[1]).toMatchObject({ status: 'conflict', message: expect.stringContaining('声线') });
  expect(mismatch.creation!.project.shots[0]!.audioClips[0]!.assetId).toBe(audioId);
  if (context === 'speech') expect(plan('thought', IDS.voiceProfile).receipt.strictReady).toBe(false);
});
