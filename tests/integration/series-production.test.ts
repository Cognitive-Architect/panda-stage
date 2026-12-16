import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { resolveExportScope } from '../../src/shared/export-types';

function script(index: number, partial = false, revised = false) {
  return `镜头：第 ${index} 集的门口\n时长：3s\n出场：张三\n对白：\n张三：${revised ? '已修正这句对白。' : '第 ' + index + ' 集开场。'}${partial ? '\n表演：\n1｜角色动作｜不存在的动作' : ''}`;
}

it('creates five real projects, durably retains an incomplete third, and resumes only its selected dialogue after manual camera edits', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-production-'));
  try {
    const projects = new ProjectService();
    const source = await projects.createAt(parent, '系列起始', { name: '系列起始' });
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [] };
    const template = await projects.saveAsTemplate({ projectRoot: source.projectRoot, project: source.project, revision: 0,
      parentDirectory: parent, templateName: '可续作的系列', series });
    const batchId = randomUUID();
    const journalDirectory = path.join(parent, 'journal');
    const worker = new SeriesProductionService(journalDirectory, projects);
    const value = { batchId, parentDirectory: parent, templateRoot: template.projectRoot, episodes: Array.from({ length: 5 }, (_, i) => ({
      name: `分集 ${i + 1}`, episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
        productionOrder: i + 1, storyStart: i, storyEnd: i + 1, resourceMode: 'frozen' as const },
      input: { script: script(i + 1, i === 2), allowPartial: true },
    })) };
    await worker.command({ kind: 'submit', value });
    await worker.settled(batchId);
    const result = await worker.command({ kind: 'status', batchId });
    expect(result.episodes.map(row => [row.state, row.notices])).toEqual([
      ['completed', []], ['completed', []], ['partial', expect.arrayContaining([expect.stringContaining('动作')])],
      ['completed', []], ['completed', []],
    ]);
    expect(new Set(result.episodes.map(row => row.projectId)).size).toBe(5);
    const [one, two, three, four, five] = result.episodes;
    const rest = [one!, two!, four!, five!];
    const otherSaved = await Promise.all(rest.map(row => projects.openReadOnly(row.projectRoot!)));
    const third = (await projects.openReadOnly(three!.projectRoot!)).project;
    const original = third.shots[0]!;
    const camera = { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 600, centerY: 550, zoom: 1.4,
      rotationDeg: 0, interpolationToNext: 'linear' as const }] };
    const edited = await projects.save(three!.projectRoot!, ProjectSchema.parse({ ...third,
      shots: third.shots.map(row => row.id === original.id ? { ...row, camera } : row) }));
    const recovery = new SeriesProductionService(journalDirectory, projects);
    const operationId = randomUUID();
    const continuation = { batchId, episodeId: three!.episodeId, operationId, expectedProjectUpdatedAt: edited.project.updatedAt,
      input: { script: script(3, false, true), allowPartial: true, update: { sourceId: three!.sourceId!,
        blocks: { '1': original.id }, dialogues: { '1': original.dialogues[0]!.id },
        scope: { shotIds: [original.id], dialogueIds: [original.dialogues[0]!.id], properties: ['dialogue'], operationId } } } };
    await recovery.command({ kind: 'continue', value: continuation });
    await recovery.settled(batchId);
    const completed = await recovery.command({ kind: 'status', batchId });
    expect(completed.episodes.map(row => row.state)).toEqual(Array(5).fill('completed'));
    expect(completed.episodes[2]?.projectId).toBe(three!.projectId);
    const modified = (await projects.openReadOnly(three!.projectRoot!)).project;
    expect(modified.shots).toHaveLength(1);
    expect(modified.shots[0]).toMatchObject({ id: original.id, camera, dialogues: [{ id: original.dialogues[0]!.id, text: '已修正这句对白。' }] });
    for (const [index, row] of rest.entries()) {
      const actual = await projects.openReadOnly(row.projectRoot!);
      expect(actual.project).toEqual(otherSaved[index]!.project);
      expect(resolveExportScope(actual.project, { kind: 'project' }).durationMs).toBeGreaterThan(0);
    }
    await recovery.command({ kind: 'continue', value: continuation });
    await recovery.settled(batchId);
    await recovery.command({ kind: 'submit', value });
    await recovery.settled(batchId);
    expect((await projects.openReadOnly(three!.projectRoot!)).project).toEqual(modified);
    expect((await readdir(parent)).filter(name => name.startsWith('分集 ') && name.endsWith('.pandastage'))).toHaveLength(5);
  } finally { await rm(parent, { recursive: true, force: true }); }
}, 30000);
