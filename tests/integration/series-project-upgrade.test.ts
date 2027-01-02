import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, expect, beforeAll, afterAll } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { SeriesBatchActionSchema, SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';

let full = false;
let root: string;
let fixture: Awaited<ReturnType<typeof prepareEpisodes>>;

async function prepareEpisodes() {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'series-upgrade-')));
  const projects = new ProjectService({ fileSystem: new ProjectFileSystemService({
    beforeAtomicReplace: ({ targetPath }) => {
      if (full && targetPath.includes('分集2-新版')) throw Object.assign(Error('空间不足'), { code: 'ENOSPC' });
    },
  }) });
  const pilot = await projects.createAt(root, '样片', { name: '样片' });
  const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: pilot.project, revision: 0,
    parentDirectory: root, templateName: '模板', series: {
      seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [],
    } });
  const directory = path.join(root, 'journal');
  const batchId = randomUUID();
  const episodes = [1, 2, 3, 4].map(index => ({ name: '分集' + index, episode: { episodeId: randomUUID(),
    operationId: randomUUID(), productionOrder: index, storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
    input: { script: '镜头：门口\n时长：3s\n出场：张三\n对白：\n张三：开门。', allowPartial: true } }));
  const worker = new SeriesProductionService(directory, projects);
  await worker.command({ kind: 'submit', value: { batchId, parentDirectory: root, templateRoot: template.projectRoot, episodes } });
  await worker.settled(batchId);
  const originals = (await worker.command({ kind: 'status', batchId })).episodes;
  const files = originals.map(row => path.join(row.projectRoot!, 'project.json'));
  const bytes = await Promise.all(files.map(file => readFile(file)));
  const action = SeriesBatchActionSchema.parse({ batchId, kind: 'upgrade-projects', episodeIds: originals.slice(0, 3).map(row => row.episodeId) });
  // Prepare a real interrupted batch. The restart case must also be able
  // to run alone; no other test is responsible for advancing its journal.
  full = true;
  await writeFile(files[2]!, '{');
  const first = SeriesBatchReceiptSchema.parse(await worker.command(action));
  full = false;
  await writeFile(files[2]!, bytes[2]!);
  const interrupted = path.join(root, '分集2-新版.pandastage');
  await mkdir(interrupted);
  await writeFile(path.join(interrupted, 'local-note.txt'), '保留');
  const conflict = new SeriesProductionService(directory, projects, source => source === originals[2]!.projectRoot);
  const retry = await conflict.command(action);
  return { projects, directory, batchId, originals, files, bytes, action, first, retry };
}

beforeAll(async () => { fixture = await prepareEpisodes(); });
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
});

it('publishes only selected episodes and isolates space, corrupt-source and active-editor failures', () => {
  const { originals, first, retry } = fixture;
  expect(originals.map(row => row.state)).toEqual(Array(4).fill('completed'));
  expect(first.episodes.map(row => row.projectUpgrade?.state)).toEqual(['published', 'blocked', 'blocked', undefined]);
  expect(retry.episodes.map(row => row.projectUpgrade?.state)).toEqual(['reused', 'published', 'blocked', undefined]);
  expect(retry.episodes[2]!.projectUpgrade).toMatchObject({ state: 'blocked', message: expect.stringContaining('关闭') });
});

it('reopens the interrupted batch, reuses completed upgrades and guards a later source change', async () => {
  const { projects, directory, batchId, originals, files, bytes, action } = fixture;
  const restarted = new SeriesProductionService(directory, projects);
  const result = await restarted.command(action);
  expect(result.episodes.map(row => row.projectUpgrade?.state)).toEqual(['reused', 'reused', 'published', undefined]);
  expect(result.episodes[1]!.projectUpgrade!.destination).toBe(path.join(root, '分集2-新版-2.pandastage'));
  expect(await readFile(path.join(root, '分集2-新版.pandastage', 'local-note.txt'), 'utf8')).toBe('保留');
  expect((await restarted.command({ kind: 'status', batchId })).episodes).toEqual(result.episodes);
  expect((await readdir(root)).filter(name => name.endsWith('-新版.pandastage'))).toHaveLength(3);
  expect(await Promise.all(files.map(file => readFile(file)))).toEqual(bytes);
  const target = result.episodes[0]!.projectUpgrade!.destination!;
  expect((await projects.openReadOnly(target)).project.id).toBe(originals[0]!.projectId);
  await writeFile(files[0]!, Buffer.concat([bytes[0]!, Buffer.from(' ')]));
  expect((await restarted.command(action)).episodes[0]!.projectUpgrade).toMatchObject({ state: 'blocked', destination: target });
});
