import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, upsertCharacterActionEvent } from '../../src/domain';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { createMuseResourceSearch } from '../../src/main/ipc/muse-resource-search';
import { runDesktopLibraryOperation, runLibraryOperation, type ResourceLibraryAccess } from '../../src/main/ipc/resource-library-access';
import { LocalResourceLibraryService } from '../../src/main/services/LocalResourceLibraryService';
import { ProjectService } from '../../src/main/services/ProjectService';
import type { DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { DesktopSeriesCommandSchema } from '../../src/shared/desktop-automation-series-api';
import { MuseSearchResultSchema } from '../../src/shared/muse-search-api';
import { ResourceLibraryNativeRequestSchema, type ResourceLibraryOperation } from '../../src/shared/resource-library-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from '../unit/domain/testProject';

async function savedHistory(folder: string) {
  const projects = new ProjectService();
  const directory = path.join(folder, 'library');
  await mkdir(directory);
  const root = path.join(folder, 'one.pandastage');
  const sourceId = (await projects.create(root, { name: '第一集' })).project.id;
  const target = await projects.create(path.join(folder, 'two.pandastage'), { name: '第二集' });
  const base = graphicFaceProject();
  const image = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
  const sha256 = createHash('sha256').update(image).digest('hex');
  const actionId = randomUUID();
  const action = { id: actionId, name: '指门', animationId: FACE_GRAPHIC_ID, placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  const source = upsertCharacterActionEvent(ProjectSchema.parse({ ...base, id: sourceId,
    assets: base.assets.map(row => ({ ...row, sha256, relativePath: 'assets/' + path.basename(row.relativePath) })),
    animations: base.animations.map(row => ({ ...row, frames: row.frames.map(frame => ({ ...frame, sha256 })) })),
    characters: [{ ...base.characters[0], actions: [action] }],
  }), IDS.shot, IDS.layerChar, { actionId, startMs: 0, endMs: 500 });
  const event = source.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!;
  await projects.save(root, source);
  await Promise.all(source.assets.map(asset => writeFile(path.join(root, asset.relativePath), image)));
  const renders: number[] = [];
  const queue = vi.fn((): DesktopAutomationResult => ({ ok: true, data: { status: 'queued' } }));
  const inspectAuthorized = vi.fn(async (): Promise<DesktopAutomationResult> => ({ ok: true, data: { frames: [{ path: 'saved.png' }] } }));
  const series = createDesktopAutomationSeries({ userData: path.join(folder, 'app'), projectService: projects,
    frameObservation: { requestSaved: ({ project }) => {
      renders.push(project.shots[0]!.layers.find(row => row.id === IDS.layerChar)!.x);
      return queue();
    } },
  });
  const send = async (command: Record<string, unknown>) => {
    const reply = await series(DesktopSeriesCommandSchema.parse({ name: 'series.continuity', seriesId: 'show', ...command }));
    if (!reply.ok) throw new Error(reply.message);
    return reply.data;
  };
  await send({ action: 'link-episode', episode: { episodeId: 'e1', projectId: sourceId, projectRoot: root,
    productionOrder: 1, label: '第一集', story: { start: 0, end: 1000 } } });
  await send({ action: 'link-episode', episode: { episodeId: 'e2', projectId: target.project.id, projectRoot: target.projectRoot,
    productionOrder: 2, label: '第二集', story: { start: 1000, end: 2000 } } });
  const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 300 };
  const range = { ...selection, seriesId: 'show', resourceRecordId: 'door' };
  await send({ action: 'save-resource', resource: { id: 'door', episodeId: 'e1', kind: 'character-action', resourceId: actionId,
    selection, status: 'unused-candidate', recordedBy: 'Editor', suitability: '开门表演' }, sourceLocation: { shotId: IDS.shot, timeMs: 0 } });
  const approve = async (scene: boolean) => {
    const review = await send({ action: 'review-performance', resourceRecordId: 'door' });
    await send({ action: 'approve-resource', resourceRecordId: 'door', expectedDefinitionHash: review.definitionHash,
      expectedPerformanceHash: review.performanceHash, ...(scene && { expectedSceneContextHash: review.sceneContextHash }),
      approval: { director: 'Director', scope: { kind: 'series' }, note: '抬手开门',
        performance: { ...selection, reasonAuthor: 'Director', conditions: '开门', usage: 'example' } } });
  };
  const scope = { project: target.project, projectRoot: target.projectRoot, openInstanceId: 2, baseRevision: 1 };
  const openPath = vi.fn(async () => '');
  const access: ResourceLibraryAccess = {
    historyPreview: { series, jobs: { whenSettled: async () => undefined, inspectAuthorized }, openPath },
    library: new LocalResourceLibraryService(projects), resources: { selectSourceProject: vi.fn() },
    readSnapshot: () => ({ ...scope, revision: 1 }),
    museSearch: createMuseResourceSearch({ history: series.searchApprovedRange, historyChoices: series.prepareSearchRanges,
      currentPresentations: series.currentPresentations }),
  };
  const filters = { include: ['指门'], exclude: [], order: 'text' as const };
  const search = async (searchId?: string) => {
    const result = await runLibraryOperation(access, directory, { kind: 'muse-search',
      search: searchId ? { kind: 'continue', searchId, filters } : { kind: 'start', filters, basis: { history: [range] } } }, scope);
    if (!('museSearch' in result)) throw new Error('Expected search results');
    return MuseSearchResultSchema.parse(result.museSearch);
  };
  const desktop = (operation: Extract<ResourceLibraryOperation, { kind: 'muse-open-history' }>) =>
    runDesktopLibraryOperation(access, scope.projectRoot, {
      name: 'resource.library', expectedRevision: 1, libraryDirectory: directory,
      session: { sessionId: randomUUID(), instanceId: 2, projectId: scope.project.id }, operation,
    });
  return { approve, desktop, queue, inspectAuthorized, openPath, projects, range, renders, root, scope, search, send, source };
}

it('keeps actor-only history searchable while withholding the whole-scene frame', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-actor-history-'));
  try {
    const { approve, desktop, range, renders, search } = await savedHistory(folder);
    await approve(false);
    const found = await search();
    expect(found.historyChoices).toMatchObject([{ range }]);
    expect(found.rows.map(row => row.kind).sort()).toEqual(['character-action', 'whole-shot']);
    expect(found.rows).toMatchObject([{ locator: { canOpenFrame: false } }, { locator: { canOpenFrame: false } }]);
    expect(await desktop({ kind: 'muse-open-history', searchId: found.searchId, rowKey: found.rows[0]!.key, frameMs: 100 }))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE', message: expect.stringContaining('仍可查阅表演') });
    expect((await search(found.searchId)).rows).toHaveLength(2);
    expect(renders).toEqual([]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('allows retries on the same authorized row when the queue, frame or viewer is temporarily unavailable', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-retry-history-'));
  try {
    const { approve, desktop, queue, inspectAuthorized, openPath, search } = await savedHistory(folder);
    await approve(true);
    const found = await search();
    const original = { kind: 'muse-open-history' as const, searchId: found.searchId, rowKey: found.rows[0]!.key, frameMs: 100 };
    queue.mockReturnValueOnce({ ok: false, code: 'UNAVAILABLE', message: '队列已满' });
    inspectAuthorized.mockResolvedValueOnce({ ok: true, data: { frames: [] } });
    openPath.mockResolvedValueOnce('没有可用的查看器').mockRejectedValueOnce(new Error('打开失败'));
    for (const reason of ['queue', 'frame', 'viewer error', 'viewer rejection']) {
      expect(await desktop(original), reason).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    }
    expect(await desktop(original)).toMatchObject({ ok: true, data: { museOpened: true } });
    expect(openPath).toHaveBeenCalledTimes(3);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('rejects a desktop history locator after withdrawal and never queues a re-approved replacement at the same coordinates', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-scene-history-'));
  try {
    const { approve, desktop, openPath, projects, range, renders, root, scope, search, send, source } = await savedHistory(folder);
    await approve(true);
    const found = await search();
    const locate = (result: typeof found) => ({ kind: 'muse-open-history' as const,
      searchId: result.searchId, rowKey: result.rows[0]!.key, frameMs: 100 });
    const original = locate(found);
    const native = { scope, libraryToken: randomUUID() };
    expect(ResourceLibraryNativeRequestSchema.safeParse({ ...native, ...original }).success).toBe(true);
    expect(ResourceLibraryNativeRequestSchema.safeParse({ ...native, kind: 'muse-open-history', range, frameMs: 100 }).success).toBe(false);
    expect(await desktop({ ...original, frameMs: range.endMs })).toMatchObject({ ok: false });
    expect(await desktop(original)).toMatchObject({ ok: true, data: { museOpened: true } });
    expect(renders).toEqual([500]);
    await send({ action: 'withdraw-approval', resourceRecordId: 'door' });
    expect(await desktop(original)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', message: expect.any(String) });
    await projects.save(root, { ...source, shots: source.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, x: 517 } : layer),
    })) });
    await approve(true);
    const replaced = await desktop(original);
    expect(renders).toEqual([500]);
    expect(replaced).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(openPath).toHaveBeenCalledTimes(1);
    const fresh = await search(found.searchId);
    expect(await desktop(original)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await desktop(locate(fresh))).toMatchObject({ ok: true, data: { museOpened: true } });
    expect(renders).toEqual([500, 517]);
    await approve(false);
    expect(await desktop(locate(fresh))).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(renders).toEqual([500, 517]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
