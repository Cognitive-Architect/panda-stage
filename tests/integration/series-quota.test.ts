import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { SeriesBatchReceiptSchema } from '../../src/shared/series-production-api';
import type { SeriesQuotaAmount } from '../../src/shared/series-quota-api';

const model = (units: number): SeriesQuotaAmount => ({ metric: { kind: 'model-call' }, units });
const image = (units: number): SeriesQuotaAmount => ({ metric: { kind: 'image-generation' }, units });
const money = (units: number, currency = 'USD'): SeriesQuotaAmount => ({ metric: { kind: 'money', currency }, units });

it('serializes quota allocation across Main instances and keeps receipts durable without any provider call', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'series-local-quota-'));
  try {
    const projects = new ProjectService();
    const source = await projects.createAt(folder, '额度本地样片', { name: '额度本地样片' });
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const template = await projects.saveAsTemplate({ projectRoot: source.projectRoot, project: source.project,
      revision: 0, parentDirectory: folder, templateName: '额度系列', series });
    const directory = path.join(folder, 'journal');
    let main = new SeriesProductionService(directory, projects);
    const batchId = randomUUID();
    const episodes = [0, 1, 2].map(index => ({ name: '第' + (index + 1) + '集', episode: {
      episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId, productionOrder: index + 1,
      storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const,
    }, input: { script: '镜头：静场\n时长：1s', allowPartial: true } }));
    const [a, b, denied] = episodes.map(row => row.episode.episodeId) as [string, string, string];
    const protectedId = randomUUID();
    const otherMain = new SeriesProductionService(directory, new ProjectService());
    let announceWorker!: () => void, releaseWorker!: () => void;
    const workerEntered = new Promise<void>(resolve => { announceWorker = resolve; });
    const waitForRelease = new Promise<void>(resolve => { releaseWorker = resolve; });
    const createAt = projects.createAt.bind(projects);
    const workerGate = vi.spyOn(projects, 'createAt').mockImplementation(async (...args) => {
      if (args[1] === episodes[0]!.name) {
        announceWorker();
        await waitForRelease;
      }
      return createAt(...args);
    });
    try {
      const initial = await main.command({ kind: 'submit', value: { batchId, parentDirectory: folder, templateRoot: template.projectRoot, episodes,
        quotaPolicy: { limits: [model(100), image(4), money(2000)], episodes: [
          { episodeId: a, authorizationRef: 'approved-A', limits: [model(30), image(2)] },
          { episodeId: b, authorizationRef: 'approved-B', limits: [model(100), image(1), money(1000)] },
        ], protectedHolds: [{ episodeId: a, operationId: protectedId, amounts: [model(20)] }] } } });
      expect(initial.quota?.batch[0]).toMatchObject({ reserved: 20, available: 80 });
      await Promise.race([workerEntered, main.settled(batchId).then(() => { throw new Error('worker did not reach the gate'); })]);
      expect((await otherMain.command({ kind: 'status', batchId })).episodes[0]?.state).toBe('pending');
      await expect(otherMain.command({ kind: 'quota', batchId, operation: { action: 'reserve',
        operationId: randomUUID(), executorId: 'other-main', episodeId: b, authorizationRef: 'approved-B', amounts: [model(1)],
      } })).rejects.toThrow('另一桌面实例正在写入此批次');
    } finally {
      releaseWorker();
      await main.settled(batchId);
      workerGate.mockRestore();
    }
    expect((await otherMain.command({ kind: 'status', batchId })).episodes.map(row => row.state))
      .toEqual(['completed', 'completed', 'completed']);
    const sessionId = randomUUID();
    const invoke = async (action: object) => {
      const command = DesktopAutomationSocketCommandSchema.parse({ name: 'series.production', sessionId, action });
      if (command.name !== 'series.production') throw new Error('Expected production command.');
      return SeriesBatchReceiptSchema.parse(await main.command(command.action));
    };
    const status = () => invoke({ kind: 'status', batchId });
    const quota = (operation: object, id: string = batchId) => invoke({ kind: 'quota', batchId: id, operation });
    const bounds = (operationId: string, executorId = 'writer-1', episodeId = b, authorizationRef = 'approved-B') =>
      ({ operationId, executorId, episodeId, authorizationRef });
    const consumed = bounds(randomUUID());
    const uncertain = bounds(randomUUID(), 'writer-2');
    await quota({ ...consumed, action: 'reserve', amounts: [model(35)] });
    await quota({ ...consumed, action: 'record-unknown', evidenceRef: 'simulated-provider-work-35' });
    await quota({ ...consumed, action: 'settle', evidenceRef: 'simulated-accounting-35', charged: [model(35)] });
    await quota({ ...uncertain, action: 'reserve', amounts: [model(2)] });
    const pending = await quota({ ...uncertain, action: 'record-unknown', evidenceRef: 'simulated-unconfirmed-result' });
    const same = await status();
    expect(pending.quota).toEqual(same.quota);
    expect(same.quota).toMatchObject({ authority: 'local-single-main', external: 'paused', providerInvocations: 0,
      batch: [{ metric: model(0).metric, limit: 100, used: 35, reserved: 20, unknown: 2, available: 43 },
        { metric: image(0).metric, used: 0, reserved: 0, unknown: 0, available: 4 },
        { metric: money(0).metric, used: 0, reserved: 0, unknown: 0, available: 2000 }],
      operations: [
        { episodeId: a, operationId: protectedId, executorId: 'batch-plan', state: 'reserved' },
        { episodeId: b, operationId: consumed.operationId, state: 'settled' },
        { episodeId: b, operationId: uncertain.operationId, state: 'unknown' },
      ],
    });
    expect(same.quota?.episodes[0]?.totals[0]?.available).toBe(10);
    expect(same.quota?.episodes[1]?.totals[0]).toMatchObject({ available: 43, episodeHeadroom: 63 });
    expect(JSON.stringify(same.quota)).not.toContain('approved-B');
    const journalFile = path.join(directory, batchId + '.json');
    const beforeDenied = await readFile(journalFile, 'utf8');
    await expect(quota({ ...bounds(randomUUID(), 'other', denied), action: 'reserve', amounts: [model(1)] })).rejects.toThrow('没有此分集');
    await expect(quota({ ...bounds(randomUUID(), 'other', b, 'wrong-ref'), action: 'reserve', amounts: [model(1)] })).rejects.toThrow('没有此分集');
    await expect(quota({ ...bounds(protectedId), action: 'release' })).rejects.toThrow('其他分集');
    await expect(quota({ ...bounds(randomUUID()), action: 'reserve', amounts: [money(1, 'EUR')] })).rejects.toThrow('单位或币种');
    await expect(quota({ ...bounds(randomUUID(), 'writer-1', a, 'approved-A'), action: 'reserve', amounts: [model(11)] }))
      .rejects.toThrow('没有足够');
    expect(await readFile(journalFile, 'utf8')).toBe(beforeDenied);
    const duplicateUnknown = bounds(randomUUID(), 'writer-3');
    await quota({ ...duplicateUnknown, action: 'reserve', amounts: [model(1)] });
    await expect(quota({ ...duplicateUnknown, action: 'record-unknown', evidenceRef: 'simulated-unconfirmed-result' }))
      .rejects.toThrow('这一未决回执已经用于其他操作。');
    expect((await status()).quota?.batch[0]?.unknown).toBe(2);
    await quota({ ...duplicateUnknown, action: 'release' });

    const oneLeft = bounds(randomUUID());
    await quota({ ...oneLeft, action: 'reserve', amounts: [model(42)] });
    expect((await status()).quota?.batch[0]?.available).toBe(1);
    const contenders = [bounds(randomUUID()), bounds(randomUUID(), 'writer-2')];
    const outcomes = await Promise.allSettled(contenders.map((row, index) =>
      (index ? otherMain : main).command({ kind: 'quota', batchId: index ? batchId.toUpperCase() : batchId,
        operation: { ...row, action: 'reserve', amounts: [model(1)] } })));
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
    const winner = contenders[outcomes.findIndex(outcome => outcome.status === 'fulfilled')]!;
    main = new SeriesProductionService(directory, new ProjectService());
    const reopenedAllocation = (await status()).quota;
    expect(reopenedAllocation?.batch[0]).toMatchObject({ used: 35, reserved: 63, unknown: 2, available: 0 });
    expect(reopenedAllocation?.operations.filter(entry => contenders.some(row => row.operationId === entry.operationId)))
      .toEqual([expect.objectContaining({ operationId: winner.operationId, state: 'reserved' })]);
    expect(reopenedAllocation?.providerInvocations).toBe(0);
    await quota({ ...winner, action: 'release' });
    await quota({ ...oneLeft, action: 'release' });
    const otherUnits = bounds(randomUUID());
    await quota({ ...otherUnits, action: 'reserve', amounts: [image(1), money(150)] });
    expect((await status()).quota?.batch.slice(1)).toMatchObject([
      { reserved: 1, available: 3 }, { reserved: 150, available: 1850 },
    ]);
    await expect(quota({ ...bounds(randomUUID()), action: 'reserve', amounts: [image(1), money(1)] })).rejects.toThrow('没有足够');
    expect((await status()).quota?.batch.slice(1)).toMatchObject([
      { reserved: 1, available: 3 }, { reserved: 150, available: 1850 },
    ]);
    await quota({ ...otherUnits, action: 'release' });

    // The remaining transitions are also durable after reconstructing Main.
    main = new SeriesProductionService(directory, projects);
    const afterRestart = await status();
    expect(afterRestart.quota?.batch[0]).toMatchObject({ used: 35, reserved: 20, unknown: 2, available: 43 });
    await expect(quota({ ...uncertain, action: 'release' })).rejects.toThrow('结果未知');
    expect((await quota({ ...uncertain, action: 'reserve', amounts: [model(2)] })).quota?.operations
      .find(row => row.operationId === uncertain.operationId)?.state).toBe('unknown');
    await expect(quota({ ...uncertain, action: 'settle', evidenceRef: 'simulated-accounting-35', charged: [model(2)] }))
      .rejects.toThrow('这一结算回执已经用于其他操作。');
    const result = { ...uncertain, action: 'settle', evidenceRef: 'simulated-accounting-final', charged: [model(1)] };
    const settled = await quota(result);
    expect(settled.quota?.batch[0]).toMatchObject({ used: 36, reserved: 20, unknown: 0, available: 44 });
    const finalBytes = await readFile(journalFile, 'utf8');
    expect((await quota({ ...result, operationId: uncertain.operationId.toUpperCase() })).quota).toEqual(settled.quota);
    expect(await readFile(journalFile, 'utf8')).toBe(finalBytes);
    const released = await quota({ ...bounds(protectedId, 'batch-plan', a, 'approved-A'), action: 'release' });
    expect(released.quota?.batch[0]).toMatchObject({ used: 36, reserved: 0, unknown: 0, available: 64 });
    expect(released.quota?.providerInvocations).toBe(0);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
