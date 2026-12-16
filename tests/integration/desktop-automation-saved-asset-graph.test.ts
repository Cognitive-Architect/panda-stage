import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { buildProject, IDS } from '../unit/domain/testProject';

const exec = promisify(execFile);

it('uses the exact saved dependency projection across desktop restarts and rebuilds stale or corrupt hints', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-series-graph-'));
  const projectRoot = path.join(directory, '原片.pandastage');
  const userData = path.join(directory, 'app-data');
  const projectFile = path.join(projectRoot, 'project.json');
  const hintFile = path.join(userData, 'saved-project-asset-graph-v1.json');
  const cli = path.resolve('scripts/panda-live.cjs');
  const episodeId = 'opening';
  const service = new ProjectService();
  await mkdir(userData);
  const created = await service.create(projectRoot, { name: '隐私镜头' });
  const project = { ...buildProject(), id: created.project.id };
  await service.save(projectRoot, project);
  const originalBytes = await readFile(projectFile, 'utf8');

  const run = async <T>(commands: (send: (params: object) => Promise<unknown>) => Promise<T>): Promise<T> => {
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const close = await startDesktopAutomation({
      ipcMain: ipc as unknown as IpcMain, getWindow: () => null, userData, appVersion: '0.1.0', cliFile: cli,
    });
    const descriptor = (await readdir(userData)).find(name => name.startsWith('desktop-automation-'))!;
    const sessionFile = path.join(userData, descriptor);
    try {
      return await commands(async params => {
        try {
          const response = await exec(process.execPath, [cli, '--session-file', sessionFile, 'series.continuity',
            JSON.stringify({ seriesId: 'graph-study', ...params })]);
          return JSON.parse(response.stdout);
        } catch (error) {
          return JSON.parse((error as { stdout: string }).stdout);
        }
      });
    } finally {
      close();
      await rm(sessionFile, { force: true });
    }
  };

  const missing = randomUUID();
  const query = { action: 'asset-references', episodeId, assetIds: [IDS.assetBg, IDS.assetChar, missing], limit: 1 };
  const priorUses = [
    { ok: true, assetId: IDS.assetBg, referenceCount: 2, nextOffset: 1, references: [
      { kind: 'shot-background', path: 'shots[0].layers[0].source.assetId' },
    ] },
    { ok: true, assetId: IDS.assetChar, referenceCount: 2, nextOffset: 1 },
    { ok: false, assetId: missing, code: 'NOT_FOUND' },
  ];
  try {
    await run(async send => {
      expect(await send({ action: 'link-episode', episode: {
        episodeId, projectId: project.id, projectRoot, productionOrder: 1,
        label: '开场', story: { start: 0, end: 1 },
      } })).toMatchObject({ ok: true });
      expect(await send({ ...query, episodeId: 'not-linked' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      expect(await send(query)).toMatchObject({ ok: true, data: {
        scope: 'saved-project', projectId: project.id, indexMode: 'live-derived', items: priorUses,
      } });
    });
    const originalHint = await readFile(hintFile, 'utf8');
    expect(originalHint).not.toContain(projectRoot);
    expect(originalHint).not.toContain('熊猫');
    expect(originalHint).not.toContain('bg.png');
    expect(await run(send => send(query))).toMatchObject({
      ok: true, data: { indexMode: 'saved-content-hit', items: priorUses },
    });
    expect(await readFile(projectFile, 'utf8')).toBe(originalBytes);
    expect(await readFile(hintFile, 'utf8')).toBe(originalHint);

    const corrupt = JSON.parse(originalHint);
    corrupt.graphs[0].entries.splice(0, 1);
    await writeFile(hintFile, JSON.stringify(corrupt), 'utf8');
    expect(await run(send => send(query))).toMatchObject({
      ok: true, data: { indexMode: 'live-derived', items: priorUses },
    });

    const changed = { ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
      layer.id === IDS.layerAsset ? { ...layer, source: { kind: 'asset' as const, assetId: IDS.assetChar } } : layer) })),
    };
    await service.save(projectRoot, changed);
    const changedBytes = await readFile(projectFile, 'utf8');
    expect(await run(send => send(query))).toMatchObject({
      ok: true, data: { indexMode: 'live-derived', items: [
        { assetId: IDS.assetBg, referenceCount: 1, nextOffset: null },
        { assetId: IDS.assetChar, referenceCount: 3 },
        { ok: false, assetId: missing, code: 'NOT_FOUND' },
      ] },
    });
    expect(await readFile(projectFile, 'utf8')).toBe(changedBytes);
    await writeFile(projectFile, JSON.stringify({ ...changed, id: randomUUID() }), 'utf8');
    expect(await run(send => send(query))).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
