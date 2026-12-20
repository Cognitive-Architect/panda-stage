import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { type SeriesProductionBrief } from '../../src/shared/series-production-api';
import { ProjectService } from '../../src/main/services/ProjectService';
import { assessSeriesProduction } from '../../src/main/services/SeriesProductionPlan';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { seriesPlanFocus, visibleSeriesPlan } from '../../src/renderer/shell/series-production-view';
import { SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';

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
      freedom: 'faithful', mustKeep: ['放下工资条'], deliverables: ['editable-cut', 'preview'],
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
