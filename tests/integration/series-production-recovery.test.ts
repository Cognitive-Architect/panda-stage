import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { GenesisScriptService } from '../../src/main/services/GenesisScriptService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';

async function episodeFixture(parentDirectory: string) {
  const projects = new ProjectService();
  const pilot = await projects.createAt(parentDirectory, '样片', { name: '样片' });
  const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: pilot.project, revision: 0,
    parentDirectory, templateName: '分集模板', series: {
      seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [],
    } });
  const journal = path.join(parentDirectory, 'journal');
  const worker = new SeriesProductionService(journal, projects);
  const batchId = randomUUID(), episodeId = randomUUID(), operationId = randomUUID();
  const submit = (script: string, service = worker) => service.command({ kind: 'submit', value: {
    batchId, parentDirectory, templateRoot: template.projectRoot,
    episodes: [{ name: '本集', episode: { episodeId, operationId, productionOrder: 1,
      storyStart: 0, storyEnd: 1, resourceMode: 'frozen' }, input: { script, allowPartial: true } }],
  } });
  return { projects, worker, journal, batchId, episodeId, submit, record: path.join(journal, batchId + '.json') };
}

it('resumes the exact newly published episode if the worker stops before acknowledging its creation', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-created-'));
  try {
    const { projects, worker, journal, batchId, submit, record } = await episodeFixture(parent);
    const create = projects.createAt.bind(projects);
    let atPublication: Buffer | undefined;
    let projectId: string | undefined;
    const interrupt = vi.spyOn(projects, 'createAt').mockImplementationOnce(async (...args) => {
      const created = await create(...args);
      projectId = created.project.id;
      atPublication = await readFile(record);
      throw new Error('建档后中断');
    });
    try {
      await submit('镜头：本集内容\n时长：2s');
      await worker.settled(batchId);
    } finally { interrupt.mockRestore(); }
    expect(projectId).toBeDefined();
    await writeFile(record, atPublication!);
    const restarted = new SeriesProductionService(journal, projects);
    const beforeRepeat = await readFile(record);
    const prior = JSON.parse(beforeRepeat.toString()).episodes[0];
    const published = path.join(parent, '本集.pandastage', 'project.json');
    const publishedBytes = await readFile(published);
    const duplicate = await submit('镜头：本集内容\n时长：2s', restarted);
    expect(duplicate.episodes[0]).toMatchObject({ operationId: prior.attempt.operationId, state: 'pending' });
    await restarted.settled(batchId);
    expect(await readFile(record)).toEqual(beforeRepeat);
    expect(await readFile(published)).toEqual(publishedBytes);
    await expect(submit('镜头：不同内容\n时长：2s', restarted)).rejects.toThrow(/另一份输入/);
    expect(await readFile(record)).toEqual(beforeRepeat);
    await restarted.command({ kind: 'recover', batchId });
    await restarted.settled(batchId);
    const [episode] = (await restarted.command({ kind: 'status', batchId })).episodes;
    expect(episode).toMatchObject({ state: 'completed', projectId });
    expect((await projects.openReadOnly(episode!.projectRoot!)).project.shots.map(shot => shot.name)).toEqual(['本集内容']);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

async function pickupFixture(parent: string, registered: boolean) {
  const fixture = await episodeFixture(parent);
  const { projects, worker, batchId, episodeId, submit } = fixture;
  const script = '镜头：门口\n时长：5s\n对白：\n旁白：第一句。\n旁白：第二句。';
  await submit(script);
  await worker.settled(batchId);
  const [episode] = (await worker.command({ kind: 'status', batchId })).episodes;
  expect(episode?.state).toBe('completed');
  const root = episode!.projectRoot!;
  const initial = (await projects.openReadOnly(root)).project;
  const shot = initial.shots[0]!;
  const [one, two] = shot.dialogues;
  const audio = Buffer.alloc(8044);
  audio.write('RIFF'); audio.writeUInt32LE(8036, 4); audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(8000, 40);
  audio.writeInt16LE(1000, 44);
  const replacement = Buffer.from(audio);
  replacement.writeInt16LE(1001, 44);
  const voice = { kind: 'audio' as const, id: randomUUID(), name: '补录', relativePath: 'assets/pickup.wav',
    mimeType: 'audio/wav', durationMs: 500,
    ...(registered ? { sha256: createHash('sha256').update(audio).digest('hex') } : {}) };
  const file = path.join(root, voice.relativePath);
  await writeFile(file, audio);
  const saved = await projects.save(root, { ...initial, assets: [...initial.assets, voice] });
  const value = { batchId, episodeId, operationId: randomUUID(), expectedProjectUpdatedAt: saved.project.updatedAt,
    input: { script, allowPartial: true, audioByOrdinal: { '1': { audioAssetId: voice.id } },
      update: { sourceId: episode!.sourceId!, blocks: { '1': shot.id }, dialogues: { '1': one!.id, '2': two!.id },
        scope: { shotIds: [shot.id], dialogueIds: [one!.id], properties: ['dialogue' as const] } } } };
  const reopen = () => projects.openReadOnly(root).then(({ project }) => project);
  return { ...fixture, value, reopen, two: two!.id, swap: () => writeFileSync(file, replacement) };
}

it('pins an unregistered pickup when accepted, including restart before planning', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-legacy-pickup-'));
  try {
    const { projects, worker, journal, batchId, value, record, reopen, swap } = await pickupFixture(parent, false);
    const before = await reopen();
    expect((await worker.command({ kind: 'preview-continue', value })).continuation)
      .toMatchObject({ hasConflicts: false, changed: true });
    const accepted = await worker.command({ kind: 'continue', value });
    expect(accepted.episodes[0]?.state).toBe('pending');
    swap();
    const pending = readFileSync(record);
    await worker.settled(batchId);
    expect((await worker.command({ kind: 'status', batchId })).episodes[0])
      .toMatchObject({ state: 'partial', notices: expect.arrayContaining([expect.stringContaining('补录')]) });
    expect(await reopen()).toEqual(before);
    await writeFile(record, pending);
    const restarted = new SeriesProductionService(journal, projects);
    await restarted.command({ kind: 'recover', batchId });
    await restarted.settled(batchId);
    expect((await restarted.command({ kind: 'status', batchId })).episodes[0]).toMatchObject({ state: 'partial' });
    expect(await reopen()).toEqual(before);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

it.each(['partial', 'atomic', 'uncertain'])('only retries independent edits after a confirmed pickup rejection (%s)', async mode => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-partial-pickup-'));
  try {
    const { worker, batchId, value, reopen, two, swap } = await pickupFixture(parent, true);
    value.input.update.scope.dialogueIds.push(two);
    value.input.script = value.input.script.replace('第二句。', '第二句已改。');
    value.input.allowPartial = mode !== 'atomic';
    const before = await reopen();
    expect((await worker.command({ kind: 'preview-continue', value })).continuation)
      .toMatchObject({ hasConflicts: false, changed: true });
    const commit = GenesisScriptService.prototype.commit;
    const change = vi.spyOn(GenesisScriptService.prototype, 'commit').mockImplementationOnce(
      async function (this: GenesisScriptService, request) {
        swap();
        const result = await commit.call(this, request);
        return !result.ok && mode === 'uncertain' ? { ...result, uncertain: true } : result;
      });
    try {
      await worker.command({ kind: 'continue', value });
      await worker.settled(batchId);
    } finally { change.mockRestore(); }
    const saved = await reopen();
    expect(saved.shots[0]!.audioClips).toEqual([]);
    expect(saved.shots[0]!.dialogues[0]).toEqual(before.shots[0]!.dialogues[0]);
    expect(saved.shots[0]!.dialogues[1]!.text).toBe(mode === 'partial' ? '第二句已改。' : '第二句。');
    if (mode !== 'partial') expect(saved).toEqual(before);
    const [result] = (await worker.command({ kind: 'status', batchId })).episodes;
    expect(result).toMatchObject({ state: mode === 'uncertain' ? 'uncertain' : 'partial', projectUpdatedAt: saved.updatedAt,
      notices: expect.arrayContaining([expect.stringContaining('确认前已变化')]) });
    if (mode === 'partial') {
      expect(result!.notices).toEqual(expect.arrayContaining([
        expect.stringMatching(/第 1 句.*待补录/u), expect.stringContaining('第 2 句已保存'),
      ]));
      await worker.command({ kind: 'continue', value });
      await worker.settled(batchId);
      expect(await reopen()).toEqual(saved);
    }
  } finally { await rm(parent, { recursive: true, force: true }); }
});
