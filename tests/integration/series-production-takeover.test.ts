import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

it('reads exactly one saved episode after restarting the authenticated desktop socket without changing any project, candidate or quota', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'series-takeover-'));
  const directory = path.join(folder, 'journal'), batchId = randomUUID();
  const projects = new ProjectService();
  let main = new SeriesProductionService(directory, projects, undefined, undefined, folder);
  let stop: (() => void) | undefined;
  const connect = async () => {
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const contents = { id: 12, mainFrame: { routingId: 2 }, isLoadingMainFrame: () => false, send: vi.fn() };
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: folder, cliFile: 'test', appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: contents }) as unknown as BrowserWindow, seriesProduction: main });
    return desktopAutomationSocket(path.join(folder, (await readdir(folder)).find(file => file.startsWith('desktop-automation-'))!));
  };

  try {
    const pilot = await projects.createAt(folder, '先导集', { name: '先导集' });
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: pilot.project,
      revision: 0, parentDirectory: folder, templateName: '交接系列', series });
    const episodes = [0, 1].map(index => ({ name: '第' + (index + 1) + '集',
      episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId, productionOrder: index + 1,
        storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
      input: { script: '镜头：' + (index ? '隔离剧本' : '原要求静场') + '\n时长：1s', allowPartial: true } }));
    const [a, b] = episodes;
    const metric = { kind: 'model-call' } as const;
    await main.command({ kind: 'submit', value: { batchId, parentDirectory: folder, templateRoot: template.projectRoot, episodes,
      brief: { source: 'authorized-text', goal: '保留原音画', freedom: 'faithful', mustKeep: ['原结尾'],
        deliverables: ['editable-cut'], priority: { kind: 'rough-cuts' }, budget: {} },
      quotaPolicy: { limits: [{ metric, units: 8 }], episodes: [
        { episodeId: a!.episode.episodeId, authorizationRef: 'private-A', limits: [{ metric, units: 8 }] },
        { episodeId: b!.episode.episodeId, authorizationRef: 'private-B', limits: [{ metric, units: 8 }] },
      ] } } });
    await main.settled(batchId);
    const batch = await main.command({ kind: 'status', batchId });
    const [first, second] = batch.episodes;
    const firstRoot = first!.projectRoot!, projectId = first!.projectId!, episodeId = first!.episodeId;
    const firstSaved = (await projects.openReadOnly(firstRoot)).project;
    const shotId = first!.resultingShotIds![0]!;
    const retained = randomUUID();
    const retainedStore = createRehearsalDraftStore(folder);
    expect(await retainedStore.retain(projectId, firstRoot, { version: 1, id: retained, projectId,
      projectSchemaVersion: firstSaved.schemaVersion, source: { candidateId: randomUUID(), candidateVersion: 1 },
      goal: '未采纳', label: '保留候选', retainedForConfirmation: true, shotIds: [shotId],
      changes: [{ path: [{ field: 'shots' }, { id: shotId }, { field: 'name' }], before: '原要求静场', after: '候选镜头' }],
    })).toBe('stored');
    for (const [current, authorizationRef] of [[first!, 'private-A'], [second!, 'private-B']] as const) {
      const operation = { operationId: randomUUID(), executorId: 'local-executor', episodeId: current.episodeId, authorizationRef };
      await main.command({ kind: 'quota', batchId, operation: { ...operation, action: 'reserve', amounts: [{ metric, units: 2 }] } });
      await main.command({ kind: 'quota', batchId, operation: { ...operation, action: 'record-unknown', evidenceRef: randomUUID() } });
    }

    const action = { kind: 'takeover' as const, batchId, episodeId, projectId, projectRoot: firstRoot };
    const firstSocket = await connect();
    const { data: identity } = await firstSocket('session.info');
    const before = SeriesBatchReceiptSchema.parse((await firstSocket('series.production', { sessionId: identity.sessionId, action })).data);
    expect(before).toMatchObject({ episodes: [], takeover: { originalOperationId: a!.episode.operationId, originalInput: a!.input,
      next: 'skip-completed', brief: { goal: '保留原音画' }, plan: { episodeId }, saved: { sourceId: first!.sourceId, shotIds: [shotId] },
      candidates: { scope: 'retained-preview-only', adoption: 'unverified', entries: [{ id: retained, label: '保留候选' }] },
      quota: { external: 'paused', totals: [{ unknown: 2, available: 4 }], operations: [{ episodeId, state: 'unknown' }] } } });
    expect(JSON.stringify(before)).not.toMatch(/private-[AB]|隔离剧本|候选镜头/u);
    expect(before.takeover?.quota?.operations).toHaveLength(1);
    expect(before.takeover?.saved.shotIds).toHaveLength(1);
    expect(before.quota).toBeUndefined();

    stop?.(); stop = undefined;
    const projectFile = path.join(firstRoot, 'project.json');
    const nativeSaved = JSON.parse(await readFile(projectFile, 'utf8'));
    await writeFile(projectFile, JSON.stringify({ ...nativeSaved, shots: firstSaved.shots.map(shot =>
      shot.id === shotId ? { ...shot, name: '人工手修' } : shot) }));
    expect((await projects.openReadOnly(firstRoot)).project.updatedAt).toBe(firstSaved.updatedAt);
    const copy = path.join(folder, '副本.pandastage');
    await cp(firstRoot, copy, { recursive: true });
    expect((await projects.openReadOnly(copy)).project.id).toBe(projectId);
    const file = path.join(directory, batchId + '.json');
    const journalBytes = await readFile(file, 'utf8');
    const projectBytes = await readFile(projectFile);
    const draftBefore = await retainedStore.get(projectId, firstRoot, retained);

    main = new SeriesProductionService(directory, projects, undefined, undefined, folder);
    const secondSocket = await connect();
    const { data: later } = await secondSocket('session.info');
    expect(later.sessionId).not.toBe(identity.sessionId);
    await expect(secondSocket('series.production', { sessionId: identity.sessionId, action })).rejects.toThrow('current desktop session');
    const request = (target: object) => secondSocket('series.production', { sessionId: later.sessionId, action: target });
    await expect(request({ ...action, projectRoot: copy })).rejects.toThrow('原保存位置');
    await expect(request({ ...action, episodeId: second!.episodeId })).rejects.toThrow('原保存位置');
    const results = await Promise.all([request(action), request(action)]);
    for (const result of results) {
      const adopted = SeriesBatchReceiptSchema.parse(result.data);
      expect(adopted.takeover).toMatchObject({ originalOperationId: a!.episode.operationId, next: 'review-saved-edits',
        saved: { state: 'changed-since-receipt', sourceId: first!.sourceId }, candidates: before.takeover!.candidates, quota: before.takeover!.quota });
    }
    expect(await readFile(projectFile)).toEqual(projectBytes);
    expect(await readFile(file, 'utf8')).toBe(journalBytes);
    expect(await retainedStore.get(projectId, firstRoot, retained)).toEqual(draftBefore);

    const legacy = JSON.parse(journalBytes);
    delete legacy.episodes[0].savedManifest;
    delete legacy.episodes[0].canonicalRootSignature;
    await writeFile(file, JSON.stringify(legacy));
    expect(SeriesBatchReceiptSchema.parse((await request(action)).data).takeover).toMatchObject({
      next: 'verify-original-first', saved: { state: 'legacy-unverified' },
    });

    const old = JSON.parse(journalBytes);
    old.episodes[0].state = 'uncertain';
    old.episodes[0].pendingToken = randomUUID();
    const uncertain = JSON.stringify(old);
    await writeFile(file, uncertain);
    const recovered = SeriesBatchReceiptSchema.parse((await request(action)).data).takeover;
    expect(recovered).toMatchObject({ next: 'verify-original-first', saved: { shotIds: [] } });
    expect(recovered?.saved.sourceId).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe(uncertain);
    expect(await readFile(projectFile)).toEqual(projectBytes);
  } finally {
    stop?.();
    await rm(folder, { recursive: true, force: true });
  }
}, 30_000);
