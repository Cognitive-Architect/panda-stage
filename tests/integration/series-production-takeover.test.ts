import { cp, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { ProjectService } from '../../src/main/services/ProjectService';
import { HashService } from '../../src/main/services/HashService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { PortableEpisodeCheckPacketSchema, SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';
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

it('compares opt-in metadata with an isolated receiver without granting access to the original journal or rewriting either Project', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'series-portable-episode-'));
  try {
    const folder = await realpath(directory);
    const projects = new ProjectService();
    const producer = new SeriesProductionService(path.join(folder, 'sender-journal'), projects);
    const pilot = await projects.createAt(folder, '本机样例', { name: '本机样例' });
    const rows = await Promise.all(['red', 'yellow', 'blue', 'green', 'purple'].map(async (color, index) => {
      const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="' + color + '"/></svg>');
      const relativePath = 'assets/source-' + index + '.svg';
      await writeFile(path.join(pilot.projectRoot, relativePath), bytes);
      return { id: randomUUID(), name: '内部素材 ' + color, kind: 'image' as const, relativePath, mimeType: 'image/svg+xml',
        width: 1, height: 1, usage: 'background' as const, keywords: [],
        ...(index !== 3 ? { sha256: createHash('sha256').update(bytes).digest('hex') } : {}) };
    }));
    const author = await projects.save(pilot.projectRoot, { ...pilot.project, assets: rows });
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: author.project,
      revision: 0, parentDirectory: folder, templateName: '版本化样例', series });
    const batchId = randomUUID(), episodeId = randomUUID(), operationId = randomUUID();
    await producer.command({ kind: 'submit', value: { batchId, parentDirectory: folder, templateRoot: template.projectRoot, episodes: [{
      name: '本机送出原件', episode: { episodeId, operationId, productionOrder: 1,
        storyStart: 0, storyEnd: 1, resourceMode: 'frozen' },
      input: { script: '镜头：仅本机剧本文字\n时长：1s', allowPartial: true },
    }] } });
    await producer.settled(batchId);
    const row = (await producer.command({ kind: 'status', batchId })).episodes[0]!;
    expect(row.state).toBe('completed');
    const originalRoot = row.projectRoot!, projectId = row.projectId!;
    const originalFile = path.join(originalRoot, 'project.json');
    const earlier = await readFile(originalFile);
    const journal = path.join(folder, 'sender-journal', batchId + '.json'), originalJournal = await readFile(journal);
    const copyRoot = path.join(folder, '接收端实际目录.pandastage');
    await cp(originalRoot, copyRoot, { recursive: true });
    const prepare = { kind: 'prepare-portable-episode-check' as const, batchId, episodeId, projectId, projectRoot: originalRoot,
      shareMetadata: true as const, assetIds: rows.slice(0, 4).map(asset => asset.id) };
    await expect(producer.command({ ...prepare, projectRoot: copyRoot })).rejects.toThrow('原保存位置');
    const issued = SeriesBatchReceiptSchema.parse(await producer.command(prepare)).portablePacket!;
    expect(issued.assets).toEqual(rows.slice(0, 4).map(row => ({ assetId: row.id, ...(row.sha256 ? { sha256: row.sha256 } : {}) })));
    expect(JSON.stringify(issued)).not.toMatch(/内部素材|仅本机剧本|source-|sender-journal|next|authorization/u);
    expect(JSON.stringify(issued)).not.toContain(operationId);
    expect(JSON.stringify(issued)).not.toContain(batchId);
    expect(PortableEpisodeCheckPacketSchema.safeParse({ ...issued, grant: 'upload' }).success).toBe(false);

    const readerJournal = path.join(folder, 'receiver-does-not-have-journal');
    const receiver = new SeriesProductionService(readerJournal, new ProjectService());
    const check = { kind: 'inspect-portable-episode-check' as const, projectRoot: copyRoot, packet: issued };
    const checkReceipt = async () => SeriesBatchReceiptSchema.parse(await receiver.command(check)).portableCheck!;
    expect(await checkReceipt()).toMatchObject({ authority: 'metadata-comparison-only', saved: 'same-saved-manifest',
      assets: [{ status: 'verified-bytes' }, { status: 'verified-bytes' }, { status: 'verified-bytes' }, { status: 'not-verified' }], wroteProject: false,
    });
    await rm(path.join(copyRoot, rows[0]!.relativePath));
    await writeFile(path.join(copyRoot, rows[1]!.relativePath), await readFile(path.join(copyRoot, rows[4]!.relativePath)));
    const incoming = path.join(copyRoot, rows[2]!.relativePath);
    const cleanBytes = await readFile(incoming);
    const preHash = HashService.prototype.hashFile;
    let swapped = false;
    const swapOnBoundRead = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (
      this: HashService, file, signal, version,
    ) {
      if (!swapped && file === incoming && version) {
        swapped = true;
        // Simulate a legitimate local update replacing the selected storage
        // while its metadata is being checked. It is no longer a trusted read.
        await writeFile(incoming + '.new', 'changed during bound check');
        await rename(incoming + '.new', incoming);
      }
      return preHash.call(this, file, signal, version);
    });
    try {
      expect(await checkReceipt()).toMatchObject({ assets: [
        { status: 'missing' }, { status: 'different' }, { status: 'not-verified' }, { status: 'not-verified' },
      ] });
      expect(swapped).toBe(true);
    } finally {
      swapOnBoundRead.mockRestore();
      await writeFile(incoming, cleanBytes);
    }
    if (process.platform !== 'win32') {
      const localAssets = path.join(copyRoot, 'assets');
      const savedAssets = path.join(copyRoot, 'retained-assets');
      await rename(localAssets, savedAssets);
      await symlink(savedAssets, localAssets, 'dir');
      try {
        expect((await checkReceipt()).assets.every(asset => asset.status === 'not-verified')).toBe(true);
      } finally {
        await rm(localAssets);
        await rename(savedAssets, localAssets);
      }
    }
    const copied = (await projects.openReadOnly(copyRoot)).project;
    const local = await projects.save(copyRoot, { ...copied, shots: copied.shots.map(shot => ({ ...shot, name: '接收端已手修' })) });
    const edited = await readFile(path.join(copyRoot, 'project.json'));
    expect(await checkReceipt()).toMatchObject({ saved: 'local-saved-version-differs',
      assets: [{ status: 'missing' }, { status: 'different' }, { status: 'verified-bytes' }, { status: 'not-verified' }],
    });
    await expect(receiver.command({ ...check, packet: { ...issued, projectId: randomUUID() } })).rejects.toThrow('同一原生分集');
    await expect(receiver.command({ ...check, packet: { ...issued, templateVersionId: randomUUID() } })).rejects.toThrow('同一原生分集');
    expect(await readFile(path.join(copyRoot, 'project.json'))).toEqual(edited);
    expect((await projects.openReadOnly(copyRoot)).project).toEqual(local.project);
    expect(await readFile(originalFile)).toEqual(earlier);
    expect(await readFile(journal)).toEqual(originalJournal);
    expect(await readdir(folder)).not.toContain('receiver-does-not-have-journal');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('admits only one continuation of the same saved dialogue and reopens each accepted operation with its own result', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'series-continuation-receipt-'));
  try {
    const directory = path.join(folder, 'journal'), batchId = randomUUID(), episodeId = randomUUID();
    const projects = new ProjectService();
    let production = new SeriesProductionService(directory, projects);
    const pilot = await projects.createAt(folder, '续作先导集', { name: '续作先导集' });
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: pilot.project, revision: 0,
      parentDirectory: folder, templateName: '续作系列', series: {
        seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [],
        retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
      } });
    const script = (first: string) => '镜头：原镜\n时长：3s\n对白：\n旁白：' + first + '\n旁白：第二句保留。';
    await production.command({ kind: 'submit', value: { batchId, parentDirectory: folder, templateRoot: template.projectRoot,
      episodes: [{ name: '原分集', episode: { episodeId, operationId: randomUUID(), productionOrder: 1,
        storyStart: 0, storyEnd: 1, resourceMode: 'frozen' }, input: { script: script('故事原句。'), allowPartial: true } }],
    } });
    await production.settled(batchId);
    const readStatus = async () => SeriesBatchReceiptSchema.parse(await production.command({ kind: 'status', batchId })).episodes[0]!;
    const original = await readStatus();
    const root = original.projectRoot!;
    const saved = (await projects.openReadOnly(root)).project;
    const shot = saved.shots[0]!;
    const [target, untouched] = shot.dialogues;
    const makeRequest = (text: string, expectedProjectUpdatedAt: string) => {
      const operationId = randomUUID();
      return { batchId, episodeId, operationId, expectedProjectUpdatedAt, input: {
        script: script(text), allowPartial: true,
        update: { sourceId: original.sourceId!, blocks: { '1': shot.id },
          dialogues: { '1': target!.id, '2': untouched!.id },
          scope: { shotIds: [shot.id], dialogueIds: [target!.id], properties: ['dialogue'], operationId } },
      } };
    };
    const preview = async (value: ReturnType<typeof makeRequest>) =>
      (await production.command({ kind: 'preview-continue', value })).continuation;
    const submit = async (value: ReturnType<typeof makeRequest>) =>
      SeriesBatchReceiptSchema.parse(await production.command({ kind: 'continue', value })).episodes[0]!;
    const first = makeRequest('第一份修改。', saved.updatedAt);
    const candidate = makeRequest('第二份建议。', saved.updatedAt);
    expect(await preview(first)).toMatchObject({ changed: true, hasConflicts: false });
    expect(await preview(candidate)).toMatchObject({ changed: true, hasConflicts: false });
    const [accepted, denied] = await Promise.allSettled([submit(first), submit(candidate)]);
    expect(accepted).toMatchObject({ status: 'fulfilled', value: { operationId: first.operationId, state: 'pending' } });
    expect(denied).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/仍在结算|已保存工程已变化/u) }) });
    await production.settled(batchId);
    const checked = await readStatus();
    expect(checked).toMatchObject({ operationId: first.operationId, state: 'completed' });
    const firstSave = (await projects.openReadOnly(root)).project;
    expect(firstSave.shots[0]!.dialogues).toMatchObject([{ id: target!.id, text: '第一份修改。' }, untouched!]);

    // The other proposal is still in the caller's hands. Only a new preview
    // against the now-saved version may replace the first edit.
    await expect(submit(candidate)).rejects.toThrow('已保存工程已变化');
    const second = makeRequest('第二份建议。', firstSave.updatedAt);
    expect(await preview(second)).toMatchObject({ changed: true, hasConflicts: false });
    await submit(second);
    await production.settled(batchId);
    const latest = await readStatus();
    expect(latest).toMatchObject({ operationId: second.operationId, state: 'completed' });
    const secondSave = (await projects.openReadOnly(root)).project;
    expect(secondSave.shots[0]!.dialogues).toMatchObject([{ id: target!.id, text: '第二份建议。' }, untouched!]);

    const journalFile = path.join(directory, batchId + '.json');
    const projectFile = path.join(root, 'project.json');
    const before = await readFile(projectFile);
    const journal = await readFile(journalFile);
    production = new SeriesProductionService(directory, projects);
    expect(await submit(first)).toMatchObject({ operationId: first.operationId, state: checked.state,
      projectUpdatedAt: checked.projectUpdatedAt, sourceId: checked.sourceId });
    expect(await submit(second)).toEqual(latest);
    expect(await readStatus()).toEqual(latest);
    await expect(submit({ ...first, input: { ...first.input, script: script('不属于该回执。') } })).rejects.toThrow('请求内容不同');
    await production.settled(batchId);
    expect(await readFile(projectFile)).toEqual(before);
    expect(await readFile(journalFile)).toEqual(journal);

    const legacy = JSON.parse(journal.toString());
    delete legacy.episodes[0].pastOperations.find((operation: { id: string }) => operation.id === first.operationId).result;
    const legacyBytes = JSON.stringify(legacy);
    await writeFile(journalFile, legacyBytes);
    await expect(submit(first)).rejects.toThrow('旧记录没有该操作的保存回执');
    expect(await readStatus()).toEqual(latest);
    expect(await readFile(projectFile)).toEqual(before);
    expect(await readFile(journalFile, 'utf8')).toBe(legacyBytes);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 30_000);
