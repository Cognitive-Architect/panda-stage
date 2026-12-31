import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { type SeriesProductionBrief } from '../../src/shared/series-production-api';
import { ProjectService } from '../../src/main/services/ProjectService';
import { assessSeriesProduction } from '../../src/main/services/SeriesProductionPlan';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { seriesPlanFocus, visibleSeriesPlan } from '../../src/renderer/shell/series-production-view';
import { SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';

it('plans an assisted production without admitting a batch or creating any output', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-assist-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '试播', { name: '试播' });
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: pilot.project, revision: 0,
      parentDirectory: root, templateName: '系列样例', series });
    const main = new SeriesProductionService(path.join(root, 'journal'), projects);
    const value = { batchId: randomUUID(), templateRoot: template.projectRoot, parentDirectory: root,
      episodes: [{ name: '第一集', episode: { episodeId: randomUUID(), operationId: randomUUID(), productionOrder: 1,
        storyStart: 0, storyEnd: 1, resourceMode: 'frozen' as const },
      input: { script: '镜头：到家\n时长：3s', allowPartial: true } }],
      brief: { source: 'authorized-text' as const, goal: '先核对分镜', freedom: 'faithful' as const, mustKeep: [],
        priority: { kind: 'rough-cuts' as const }, deliverables: ['editable-cut' as const], budget: {},
        assistantMode: 'assist' as const } };
    const original = await readFile(path.join(template.projectRoot, 'project.json'));
    const before = await readdir(root);
    for (const kind of ['plan', 'submit'] as const) {
      const command = DesktopAutomationSocketCommandSchema.parse({ name: 'series.production', sessionId: randomUUID(), action: { kind, value } });
      if (command.name !== 'series.production') throw Error('wrong route');
      if (kind === 'plan') {
        const result = SeriesBatchReceiptSchema.parse(await main.command(command.action));
        expect(result.episodes).toEqual([]);
        expect(result.planning?.brief.assistantMode).toBe('assist');
        expect(result.planning?.episodes[0]?.shots.map(shot => shot.label)).toEqual(['到家']);
      } else {
        await expect(main.command(command.action)).rejects.toThrow('辅助模式');
      }
    }
    expect(await readdir(root)).toEqual(before);
    expect(await readFile(path.join(template.projectRoot, 'project.json'))).toEqual(original);
    await expect(main.command({ kind: 'status', batchId: value.batchId })).rejects.toThrow();
    // Other explicitly submitted modes retain the same read-only planning route;
    // no mode can manufacture authority or external execution.
    for (const assistantMode of ['collaborate', 'autonomous'] as const) {
      const planned = await main.command({ kind: 'plan', value: { ...value, brief: { ...value.brief, assistantMode } } });
      expect(planned.planning?.brief.assistantMode).toBe(assistantMode);
      expect(planned.planning?.external).toBe('paused');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('plans both local voiced cuts, prioritizes a requested shot without reordering the cut, and re-plans saved originals', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'muse-rough-cuts-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '系列试播', { name: '系列试播' });
    const office = { id: randomUUID(), name: '办公室', kind: 'image' as const, relativePath: 'assets/office.svg',
      mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'background' as const, keywords: [] };
    const actorArt = { ...office, id: randomUUID(), name: '示意演员', relativePath: 'assets/actor.svg', usage: 'character' as const };
    await Promise.all([office, actorArt].map(asset => writeFile(path.join(pilot.projectRoot, asset.relativePath),
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')));
    const recording = { id: randomUUID(), name: '样片对白', kind: 'audio' as const, durationMs: 1000,
      relativePath: 'assets/voice.wav', mimeType: 'audio/wav' };
    const wav = Buffer.alloc(16_044);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(16000, 40);
    for (let i = 0; i < 8000; i++) wav.writeInt16LE(Math.round(2000 * Math.sin(i / 4)), 44 + i * 2);
    await writeFile(path.join(pilot.projectRoot, recording.relativePath), wav);
    let project = { ...pilot.project, assets: [...pilot.project.assets, office, actorArt, recording] };
    const characters = new CharacterService();
    for (const name of ['老板', '老板娘']) project = characters.create(project, { name, expressions: [{ name: '默认', assetId: actorArt.id }] });
    await projects.save(pilot.projectRoot, project);
    const end = project.characters.length;
    const slots = [
      { id: randomUUID(), label: '老板', kind: 'actor' as const, defaultId: project.characters[end - 2]!.id, required: true },
      { id: randomUUID(), label: '老板娘', kind: 'actor' as const, defaultId: project.characters[end - 1]!.id, required: true },
      { id: randomUUID(), label: '办公室', kind: 'background' as const, defaultId: office.id, required: true },
      { id: randomUUID(), label: '试播录音', kind: 'voice' as const, defaultId: recording.id, dialogueOrdinal: 1, required: true },
    ];
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project, revision: 0,
      parentDirectory: root, templateName: '办公室系列', series });
    const batchId = randomUUID();
    const episodes = ['谁敢管我', '谁动了我的工资条'].map((name, index) => ({
      name, productionPolicy: index === 0 ? 'quality' as const : 'deadline' as const, episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
        productionOrder: index + 1, storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
      input: { script: `镜头：开门\n时长：3s\n背景：办公室\n出场：老板、老板娘\n对白：\n老板：${name}。\n---\n镜头：放下工资条\n时长：2s\n背景：办公室\n出场：老板娘`, allowPartial: true },
    }));
    const brief: SeriesProductionBrief = { source: 'authorized-text', goal: '两集先出可编辑有声粗剪',
      freedom: 'faithful', assistantMode: 'collaborate', mustKeep: ['放下工资条'], deliverables: ['editable-cut', 'preview'],
      priority: { kind: 'shot', episodeId: episodes[1]!.episode.episodeId, block: 2 },
      budget: { timeMs: { limit: 160_000, spent: 25_000, estimated: 20_000 }, calls: { limit: 10, spent: 3 },
        visibleQuotaUnits: { limit: 500 }, cost: { currency: 'CNY', spent: 0 } } };
    const main = new SeriesProductionService(path.join(root, 'journal'), projects);
    const value = { batchId, parentDirectory: root, templateRoot: template.projectRoot, episodes, brief };
    const before = await readdir(root);
    const command = DesktopAutomationSocketCommandSchema.parse({ name: 'series.production', sessionId: randomUUID(), action: { kind: 'plan', value } });
    if (command.name !== 'series.production') throw new Error('wrong route');
    const reviewed = SeriesBatchReceiptSchema.parse(await main.command(command.action)).planning!;
    expect(await readdir(root)).toEqual(before);
    expect(reviewed).toMatchObject({ budgetStatus: 'limited', external: 'paused', refine: 'defer', candidateLimit: 1 });
    expect(reviewed.brief.budget).toEqual(brief.budget);
    expect(reviewed.commonSlots.map(slot => slot.label)).toEqual(['老板', '老板娘', '办公室', '试播录音']);
    expect(reviewed.episodes.map(row => row.name)).toEqual(['谁动了我的工资条', '谁敢管我']);
    expect(reviewed.episodes.map(row => [row.productionPolicy, row.policyNextStep])).toEqual([
      ['deadline', 'cover-story-preview'], ['quality', 'protect-quality-allow-delay'],
    ]);
    expect(reviewed.episodes[0]!.shots.map(row => row.label)).toEqual(['放下工资条', '开门']);
    await main.command({ kind: 'submit', value });
    await main.settled(batchId);
    const done = SeriesBatchReceiptSchema.parse(await main.command({ kind: 'status', batchId }));
    expect(done.planning?.brief.assistantMode).toBe('collaborate');
    const stale = { ...reviewed, brief: { ...reviewed.brief, priority: { kind: 'rough-cuts' as const } } };
    expect(visibleSeriesPlan({ draftPlanInput: 'changed story range', previewPlan: { input: 'original input', plan: stale } })).toBeUndefined();
    expect(visibleSeriesPlan({ draftPlanInput: 'edited script', previewPlan: { input: 'edited script', plan: stale }, receipt: done }))
      .toBe(done.planning);
    expect(seriesPlanFocus(reviewed, done.episodes[0])).toBeUndefined();
    const originalFocus = seriesPlanFocus(done.planning, done.episodes[0]);
    expect(originalFocus?.shotId).toBe(done.episodes[0]?.resultingShotIds?.[1]);
    expect(done.episodes.map(row => [row.name, row.state])).toEqual([['谁动了我的工资条', 'completed'], ['谁敢管我', 'completed']]);
    const savedBytes = await Promise.all(done.episodes.map(row => readFile(path.join(row.projectRoot!, 'project.json'))));
    for (const row of done.episodes) {
      const saved = (await projects.openReadOnly(row.projectRoot!)).project;
      expect(saved.shots.map(shot => shot.name)).toEqual(['开门', '放下工资条']);
      expect(saved.editorialSequences?.[0]?.occurrences.map(occurrence => occurrence.shotId)).toEqual(saved.shots.map(shot => shot.id));
      expect(saved.shots[0]!.audioClips[0]).toMatchObject({ assetId: recording.id, endMs: 1000 });
    }
    const restarted = new SeriesProductionService(path.join(root, 'journal'), projects);
    const changed = await restarted.command({ kind: 'plan-existing', batchId, brief: { ...brief, source: 'saved-episodes',
      priority: { kind: 'episode', episodeId: episodes[0]!.episode.episodeId }, budget: {} } });
    expect(changed.planning?.budgetStatus).toBe('unknown');
    expect(changed.planning?.episodes[0]?.name).toBe('谁敢管我');
    expect(changed.planning?.episodes.map(row => [row.productionPolicy, row.policyNextStep])).toEqual([
      ['quality', 'review-timing'], ['deadline', 'review-timing'],
    ]);
    expect(changed.episodes.map(row => row.productionPolicy)).toEqual(['deadline', 'quality']);
    expect(changed.planning?.commonSlots.map(slot => slot.label)).toEqual(['老板', '老板娘', '办公室', '试播录音']);
    await expect(restarted.command({ kind: 'plan-existing', batchId, brief: { ...brief, source: 'saved-episodes',
      priority: { kind: 'shot', episodeId: episodes[0]!.episode.episodeId, block: 30 } } })).rejects.toThrow('优先镜头');
    expect(await Promise.all(done.episodes.map(row => readFile(path.join(row.projectRoot!, 'project.json'))))).toEqual(savedBytes);
    const original = done.episodes[0]!;
    const originalProject = (await projects.openReadOnly(original.projectRoot!)).project;
    const currentPlan = (await restarted.command({ kind: 'plan-existing', batchId, brief: { ...brief, source: 'saved-episodes' } })).planning;
    const [first, second] = originalProject.shots;
    const renamedAndReordered = [{ ...second!, name: '保留原镜头新名' }, { ...first!, name: '放下工资条' }];
    await projects.save(original.projectRoot!, { ...originalProject, shots: renamedAndReordered });
    // Name reuse and changed order must never rebind a prepared priority target.
    expect(seriesPlanFocus(currentPlan, original)?.shotId).toBe(second!.id);
    expect(seriesPlanFocus(currentPlan, { ...original, episodeId: randomUUID() })).toBeUndefined();
    const rechecked = await restarted.command({ kind: 'plan-existing', batchId, brief: { ...brief, source: 'saved-episodes' } });
    expect(seriesPlanFocus(rechecked.planning, original)?.shotId).toBe(first!.id);

  } finally { await rm(root, { recursive: true, force: true }); }
});


it('does not deduct spent workload again from the independent deadline clock', () => {
  const now = Date.parse('2026-01-01T08:00:00Z');
  const deadline = new Date(now + 20 * 60_000).toISOString();
  const timeMs = { limit: 60 * 60_000, spent: 30 * 60_000, reserve: 2 * 60_000, estimated: 10 * 60_000 };
  const metric = { limit: 10, spent: 1, estimated: 1 };
  const brief: SeriesProductionBrief = { source: 'authorized-text', goal: '粗剪', freedom: 'faithful', mustKeep: [],
    deliverables: ['editable-cut'], priority: { kind: 'rough-cuts' }, deadline,
    budget: { timeMs, cost: { ...metric, currency: 'CNY' }, calls: metric, visibleQuotaUnits: metric } };
  const check = (est: number, limit: number = timeMs.limit, current = now) => assessSeriesProduction({
    ...brief, budget: { ...brief.budget, timeMs: { ...timeMs, estimated: est * 60_000, limit } },
  }, [], [], current).budgetStatus;
  expect(check(10)).toBe('within-plan');
  expect(check(19)).toBe('limited'); // Deadline allows only eighteen more minutes.
  expect(check(10, 40 * 60_000)).toBe('limited'); // Total workload allows eight.
  expect(check(10, timeMs.limit, now + 21 * 60_000)).toBe('limited');
});

it('keeps three independent preparation policies when time pressure or temporary priority changes', () => {
  const now = Date.parse('2026-01-01T08:00:00Z');
  const metric = { limit: 20, spent: 1, estimated: 1 };
  const brief: SeriesProductionBrief = { source: 'authorized-text', goal: '剧情与正式画质不降',
    freedom: 'faithful', mustKeep: ['原对白'], deliverables: ['editable-cut', 'preview'], priority: { kind: 'rough-cuts' },
    deadline: new Date(now + 5 * 60_000).toISOString(),
    budget: { timeMs: { limit: 900_000, spent: 0, estimated: 10_000 }, calls: metric, visibleQuotaUnits: metric,
      cost: { ...metric, currency: 'CNY' } } };
  const rows = (['quality', undefined, 'deadline'] as const).map((productionPolicy, index) => ({ episode: {
    episodeId: randomUUID(), name: String(index), status: 'partial' as const, productionPolicy,
    shots: [{ block: 1, label: '关键戏' }], notices: ['待精修'], resourceNeeds: [],
  } }));
  const enough = assessSeriesProduction(brief, [], rows, now);
  expect(enough.episodes.map(row => [row.productionPolicy, row.policyNextStep]))
    .toEqual([['quality', 'resolve-production-gaps'], ['balanced', 'resolve-production-gaps'], ['deadline', 'resolve-production-gaps']]);
  const budgetOnly = assessSeriesProduction({ ...brief, budget: { ...brief.budget, calls: { limit: 0, spent: 0, estimated: 1 } } }, [], rows, now);
  expect(budgetOnly.budgetStatus).toBe('limited');
  expect(budgetOnly.episodes.map(row => row.policyNextStep)).toEqual(enough.episodes.map(row => row.policyNextStep));
  const pressure = { ...brief, budget: { ...brief.budget, timeMs: { limit: 130_000, spent: 0, estimated: 20_000 } } };
  const prioritize = { ...pressure, priority: { kind: 'episode' as const, episodeId: rows[2]!.episode.episodeId } };
  expect(assessSeriesProduction(prioritize, [], rows, now)).toMatchObject({
    brief: { mustKeep: ['原对白'], deliverables: ['editable-cut', 'preview'] }, external: 'paused', budgetStatus: 'limited',
    episodes: [
      { productionPolicy: 'deadline', policyNextStep: 'cover-story-preview', status: 'partial' },
      { productionPolicy: 'quality', policyNextStep: 'protect-quality-allow-delay', status: 'partial' },
      { productionPolicy: 'balanced', policyNextStep: 'prioritize-key-performance', status: 'partial' },
    ],
  });
  expect(assessSeriesProduction(pressure, [], rows, now).episodes.map(row => row.name)).toEqual(['0', '1', '2']);
});

it('reuses immutable local production choices across reopen without carrying over task authority or past work', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-presets-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '本机样例', { name: '本机样例' });
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const saveTemplate = (name: string, spec = series) => projects.saveAsTemplate({ projectRoot: pilot.projectRoot,
      project: pilot.project, revision: 0, parentDirectory: root, templateName: name, series: spec });
    const template = await saveTemplate('系列样例');
    const different = await saveTemplate('其他系列', { ...series, seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID() });
    const templateRoot = template.projectRoot;
    const journal = path.join(root, 'journal');
    const main = new SeriesProductionService(journal, projects);
    const personal = { id: randomUUID(), name: '创作者选择', scope: { kind: 'personal' as const },
      choices: { freedom: 'adaptable' as const, deliverables: ['final-delivery' as const], productionPolicy: 'deadline' as const } };
    const scoped = { id: randomUUID(), name: '系列风格', scope: { kind: 'series' as const, seriesId: series.seriesId },
      choices: { freedom: 'faithful' as const, deliverables: ['editable-cut' as const], productionPolicy: 'quality' as const } };
    const save = { kind: 'save-preset' as const, templateRoot, preset: scoped };
    expect(SeriesBatchReceiptSchema.parse(await main.command(save)).preset).toEqual(scoped);
    expect(await main.command(save)).toMatchObject({ preset: scoped });
    expect(await main.command({ ...save, preset: personal })).toMatchObject({ preset: personal });
    await expect(main.command({ ...save, preset: { ...scoped, name: '误覆盖' } })).rejects.toThrow('另存');
    const restarted = new SeriesProductionService(journal, projects);
    const contestedId = randomUUID();
    const competing = [{ ...scoped, id: contestedId }, { ...personal, id: contestedId }];
    const contenders = [main, restarted];
    const race = await Promise.allSettled(contenders.map((service, index) => service.command({ ...save, preset: competing[index]! })));
    expect(race.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const winner = race.findIndex(result => result.status === 'fulfilled');
    expect(await restarted.command({ kind: 'read-preset', templateRoot, presetId: contestedId }))
      .toMatchObject({ preset: competing[winner] });
    if (winner === 0) await expect(restarted.command({ kind: 'read-preset', templateRoot: different.projectRoot,
      presetId: contestedId })).rejects.toThrow('系列');
    const duplicate = { ...personal, id: randomUUID() };
    expect(await Promise.all(contenders.map(service => service.command({ ...save, preset: duplicate }))))
      .toEqual(contenders.map(() => ({ batchId: duplicate.id, templateVersionId: series.versionId, episodes: [], preset: duplicate })));
    expect((await readdir(path.join(journal, 'presets'))).every(file => file.endsWith('.json'))).toBe(true);
    expect(await restarted.command({ kind: 'read-preset', templateRoot: different.projectRoot, presetId: personal.id }))
      .toMatchObject({ preset: personal });
    await expect(restarted.command({ kind: 'read-preset', templateRoot: different.projectRoot, presetId: scoped.id })).rejects.toThrow('系列');

    const brief = { source: 'authorized-text' as const, goal: '制作样片', mustKeep: [], priority: { kind: 'rough-cuts' as const },
      budget: { cost: { currency: 'CNY', limit: 100 }, calls: { limit: 9 } } };
    const makeEpisode = (name: string, order: number) => ({
      name, episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
        productionOrder: order, storyStart: order - 1, storyEnd: order, resourceMode: 'frozen' as const },
      input: { script: '镜头：开始\n时长：2s', allowPartial: true },
    });
    const value = { batchId: randomUUID(), parentDirectory: root, templateRoot, presetId: scoped.id, brief,
      episodes: [makeEpisode('第一集', 1), { ...makeEpisode('第二集', 2), productionPolicy: 'balanced' as const }] };
    const action = { kind: 'plan' as const, value };
    const socket = { name: 'series.production', sessionId: randomUUID(), action };
    expect(DesktopAutomationSocketCommandSchema.safeParse(socket).success).toBe(true);
    for (const extra of [{ serviceAccount: 'previous' }, { allowUpload: true }, { credentials: { secret: 'test-only' } },
      { paidGeneration: true }, { publish: true }, { budget: brief.budget }, { media: ['/tmp/input.png'] }]) {
      expect(DesktopAutomationSocketCommandSchema.safeParse({ ...socket, action: { ...save,
        preset: { ...scoped, choices: { ...scoped.choices, ...extra } } } }).success).toBe(false);
    }
    const plan = SeriesBatchReceiptSchema.parse(await restarted.command(action)).planning;
    expect(plan).toMatchObject({ brief: { freedom: 'faithful', deliverables: ['editable-cut'], budget: brief.budget }, external: 'paused',
      episodes: [{ productionPolicy: 'quality' }, { productionPolicy: 'balanced' }] });
    await expect(restarted.command({ kind: 'plan', value: { ...value, brief: { ...brief, source: 'saved-episodes' } } })).rejects.toThrow();
    const one = { ...value, batchId: randomUUID(), presetId: personal.id, episodes: [makeEpisode('独立一集', 1)],
      brief: { ...brief, deliverables: ['preview' as const], budget: {} } };
    await restarted.command({ kind: 'submit', value: one });
    await restarted.settled(one.batchId);
    const completed = await restarted.command({ kind: 'status', batchId: one.batchId });
    expect(completed.planning).toMatchObject({ brief: { freedom: 'adaptable', deliverables: ['preview'], budget: {} }, external: 'paused' });
    expect(completed.episodes[0]).toMatchObject({ productionPolicy: 'deadline', state: 'completed' });
    const before = await readFile(path.join(completed.episodes[0]!.projectRoot!, 'project.json'));
    const legacy = await restarted.command({ kind: 'plan', value: { ...one, presetId: undefined,
      brief: { ...one.brief, freedom: 'faithful' }, episodes: [makeEpisode('不选预设', 1)] } });
    expect(legacy.planning).toMatchObject({ brief: { freedom: 'faithful' }, episodes: [{ productionPolicy: 'balanced' }] });
    expect(await restarted.command({ kind: 'status', batchId: one.batchId })).toEqual(completed);
    expect(await readFile(path.join(completed.episodes[0]!.projectRoot!, 'project.json'))).toEqual(before);
  } finally { await rm(root, { recursive: true, force: true }); }
});


it('temporarily promotes episode 12 at the next production boundary and restores the original three-episode policy order after reopen', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-production-priority-'));
  const projects = new ProjectService();
  let release!: () => void;
  const boundary = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const reachedBoundary = new Promise<void>(resolve => { reached = resolve; });
  let main: SeriesProductionService | undefined;
  const batchId = randomUUID();
  try {
    const pilot = await projects.createAt(root, '试播', { name: '试播' });
    const art = { id: randomUUID(), name: '小冉表情', kind: 'image' as const, relativePath: 'assets/actor.svg',
      mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'character' as const, keywords: [] };
    await writeFile(path.join(pilot.projectRoot, art.relativePath), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    const characterProject = new CharacterService().create({ ...pilot.project, assets: [...pilot.project.assets, art] },
      { name: '小冉', expressions: [{ name: '默认', assetId: art.id }] });
    const saved = await projects.save(pilot.projectRoot, characterProject);
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      slots: [{ id: randomUUID(), label: '小冉', kind: 'actor' as const, required: true,
        defaultId: saved.project.characters.at(-1)!.id },
        { id: randomUUID(), label: '必留原配音', kind: 'voice' as const, required: true, dialogueOrdinal: 1 }],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: saved.project,
      revision: 0, parentDirectory: root, templateName: '三集模板', series });
    const episodes = (['quality', 'balanced', 'deadline'] as const).map((productionPolicy, index) => ({
      name: '第' + (index + 10) + '集', productionPolicy, episode: { episodeId: randomUUID(), operationId: randomUUID(),
        templateVersionId: series.versionId, productionOrder: index + 1, storyStart: index, storyEnd: index + 1,
        resourceMode: 'frozen' as const },
      input: { script: '镜头：独立场面' + index + '\n时长：2s\n出场：小冉\n对白：\n小冉：这一句不能删。', allowPartial: true },
    }));
    const brief: SeriesProductionBrief = { source: 'authorized-text', goal: '保留原对白和画质', freedom: 'faithful',
      mustKeep: ['这一句不能删。'], deliverables: ['editable-cut', 'preview'], priority: { kind: 'rough-cuts' },
      budget: { timeMs: { limit: 130000, spent: 0, estimated: 20000 } } };
    const actualCreate = projects.createAt.bind(projects);
    const order: string[] = [];
    const create = vi.spyOn(projects, 'createAt').mockImplementation(async (...args) => {
      order.push(args[1]);
      if (order.length === 1) { reached(); await boundary; }
      return actualCreate(...args);
    });
    const journal = path.join(root, 'journal');
    main = new SeriesProductionService(journal, projects);
    const request = { name: 'series.production', sessionId: randomUUID(),
      action: { kind: 'urgent-episode', batchId, episodeId: episodes[2]!.episode.episodeId } };
    const command = DesktopAutomationSocketCommandSchema.parse(request);
    if (command.name !== 'series.production') throw new Error('wrong route');
    const submitted = await main.command({ kind: 'submit', value: { batchId, parentDirectory: root,
      templateRoot: template.projectRoot, episodes, brief } });
    await reachedBoundary;
    const promotion = main.command(command.action);
    const pause = main.command({ kind: 'pause', batchId });
    // The current episode is protected; promotion applies at the next safe boundary.
    expect(order).toEqual(['第10集']);
    release();
    expect(SeriesBatchReceiptSchema.parse(await promotion)).toMatchObject({
      urgentEpisodeId: episodes[2]!.episode.episodeId, episodes: [
        { name: '第12集', productionOrder: 3, productionPolicy: 'deadline', state: 'pending' },
        { name: '第10集', productionOrder: 1, productionPolicy: 'quality' },
        { name: '第11集', productionOrder: 2, productionPolicy: 'balanced', state: 'pending' },
      ],
    });
    expect(SeriesBatchReceiptSchema.parse(await pause)).toMatchObject({ paused: true });
    await main.settled(batchId);
    expect(order).toEqual(['第10集']);
    const reopened = new SeriesProductionService(journal, projects);
    const paused = SeriesBatchReceiptSchema.parse(await reopened.command({ kind: 'status', batchId }));
    expect(paused).toMatchObject({ paused: true, episodes: [
      { name: '第12集', state: 'pending' }, { name: '第10集', state: 'partial' }, { name: '第11集', state: 'pending' },
    ] });
    const firstBytes = await readFile(path.join(paused.episodes[1]!.projectRoot!, 'project.json'));
    expect(await reopened.command({ kind: 'submit', value: { batchId, parentDirectory: root,
      templateRoot: template.projectRoot, episodes, brief } })).toEqual(paused);
    await reopened.settled(batchId);
    expect(order).toEqual(['第10集']);
    expect(SeriesBatchReceiptSchema.parse(await reopened.command({ kind: 'recover', batchId })).paused).toBeUndefined();
    await reopened.settled(batchId);
    expect(order).toEqual(['第10集', '第12集', '第11集']);
    expect(await readFile(path.join(paused.episodes[1]!.projectRoot!, 'project.json'))).toEqual(firstBytes);
    const prioritized = SeriesBatchReceiptSchema.parse(await reopened.command({ kind: 'status', batchId }));
    expect(prioritized.urgentEpisodeId).toBe(episodes[2]!.episode.episodeId);
    expect(prioritized.episodes.map(row => row.state)).toEqual(['partial', 'partial', 'partial']);
    const reviewed = await reopened.command({ kind: 'review-cuts', batchId });
    expect(reviewed.review?.episodes).toEqual(expect.arrayContaining(episodes.map(row => expect.objectContaining({
      episodeId: row.episode.episodeId, state: 'partial',
      cut: expect.objectContaining({ kind: 'editable-rough-cut' }),
      gaps: expect.arrayContaining([expect.objectContaining({ kind: 'voice', status: 'silent-draft' })]),
    }))));
    expect(prioritized.planning?.brief).toEqual(brief);
    expect(prioritized.planning?.episodes.map(row => [row.productionPolicy, row.policyNextStep])).toEqual(
      submitted.planning!.episodes.map(row => [row.productionPolicy, row.policyNextStep]));
    const original = await Promise.all(prioritized.episodes.map(async row => {
      const saved = (await projects.openReadOnly(row.projectRoot!)).project;
      expect(saved.seriesTemplate?.episode?.productionOrder).toBe(row.productionOrder);
      expect(saved.shots.flatMap(shot => shot.dialogues.map(line => line.text))).toContain('这一句不能删。');
      return [row.episodeId, await readFile(path.join(row.projectRoot!, 'project.json'))] as const;
    }));
    const byEpisode = new Map(original);
    await expect(reopened.command({ kind: 'urgent-episode', batchId, episodeId: randomUUID() })).rejects.toThrow('分集');
    const restored = await reopened.command({ kind: 'urgent-episode', batchId, episodeId: null });
    expect(restored.urgentEpisodeId).toBeUndefined();
    expect(restored.episodes.map(row => [row.name, row.productionOrder, row.productionPolicy])).toEqual([
      ['第10集', 1, 'quality'], ['第11集', 2, 'balanced'], ['第12集', 3, 'deadline'],
    ]);
    expect(restored.planning).toEqual(prioritized.planning);
    expect((await (new SeriesProductionService(journal, projects)).command({ kind: 'status', batchId }))).toEqual(restored);
    for (const row of restored.episodes) {
      expect(await readFile(path.join(row.projectRoot!, 'project.json'))).toEqual(byEpisode.get(row.episodeId));
    }
    expect(create).toHaveBeenCalledTimes(3);
  } finally {
    release();
    await main?.settled(batchId);
    await rm(root, { recursive: true, force: true });
  }
});
