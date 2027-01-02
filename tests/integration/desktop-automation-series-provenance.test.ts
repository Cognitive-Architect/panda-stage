import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { applyActionRecipe, ProjectSchema, saveActionRecipe, ShotService } from '../../src/domain';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopSeriesCommandSchema, SeriesEpisodeSchema, SeriesResourceSchema, SeriesPerformanceHandoffPacketSchema, WorkbenchPerformanceRequestSchema, type DesktopSeriesCommand, type SeriesPerformanceSearchRow, type SeriesStyleSuggestion } from '../../src/shared/desktop-automation-series-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from '../unit/domain/testProject';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), fstatSync: vi.fn(actual.fstatSync) };
});
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

type Spec = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;

async function stagePerformance(projects: ProjectService, root: string) {
  const created = await projects.create(root, { name: '话剧试镜' });
  const fixture = graphicFaceProject();
  const image = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
  const sha256 = createHash('sha256').update(image).digest('hex');
  const project = ProjectSchema.parse({ ...fixture,
    assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + path.basename(asset.relativePath),
      sha256 })),
    animations: fixture.animations.map(animation => 'kind' in animation && animation.kind === 'fla-graphic'
      ? { ...animation, frames: animation.frames.map(frame => ({ ...frame, sha256 })) } : animation),
  });
  const actor = project.characters[0]!;
  if (actor.mode !== 'single-image') throw new Error('Expected single-image fixture');
  const actionId = randomUUID();
  const stepId = randomUUID();
  const action = { id: actionId, name: '指门', animationId: FACE_GRAPHIC_ID,
    placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  const library = saveActionRecipe(ProjectSchema.parse({ ...project, id: created.project.id,
    characters: [{ ...actor, actions: [action] }, ...project.characters.slice(1)] }),
  { name: '舞台动作', steps: [{ id: stepId, kind: 'action', offsetMs: 0, durationMs: 500 }] });
  const staged = applyActionRecipe(library, library.actionRecipes![0]!.id, { shotId: IDS.shot, layerId: IDS.layerChar, startMs: 0 }, { [stepId]: actionId });
  const event = staged.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!;
  await projects.save(root, staged);
  return { actor, actionId, action, event, staged, image };
}

it('does not disclose withdrawn recommendations from a combined story evidence query at its final series read', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-story-recommendation-race-')));
  try {
    const projects = new ProjectService(), root = path.join(folder, 'episode.pandastage');
    const { actor, actionId, event, staged } = await stagePerformance(projects, root);
    const series = createDesktopAutomationSeries({ userData: folder });
    // The production owner rechecks saved records, including mutations by a
    // separately opened owner on the same durable profile.
    const writer = createDesktopAutomationSeries({ userData: folder });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 'story-race', ...command });
    const data = async (command: Spec) => {
      const result = await send(command);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    await data({ action: 'link-episode', episode: { episodeId: 'e1', projectId: staged.id, projectRoot: root,
      productionOrder: 1, label: '单集', story: { start: 0, end: 1000 } } });
    await data({ action: 'bind', binding: { identityId: 'hero', label: '角色', kind: 'character', episodeId: 'e1', objectId: actor.id } });
    const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 300 };
    await data({ action: 'save-resource', resource: { selection, id: 'private-action', episodeId: 'e1',
      kind: 'character-action', resourceId: actionId, status: 'unused-candidate', recordedBy: '导演', suitability: '表演' },
      sourceLocation: { shotId: IDS.shot, timeMs: 0 } });
    const { definitionHash, performanceHash } = await data({ action: 'review-performance', resourceRecordId: 'private-action' });
    const note = '未授权后不可泄漏的审核理由';
    await data({ action: 'approve-resource', resourceRecordId: 'private-action', expectedDefinitionHash: String(definitionHash),
      expectedPerformanceHash: String(performanceHash), approval: { director: '导演', scope: { kind: 'work', episodeId: 'e1' },
        performance: { ...selection, reasonAuthor: '导演', purpose: '表演', conditions: '原速', comparisonId: 'review', usage: 'example' }, note } });
    const query: Spec = { action: 'query', episodeId: 'e1', storyTime: 150, identityIds: ['hero'],
      storyEvidencePin: true, recommendResources: true };
    expect(await send(query)).toMatchObject({ ok: true, data: { storyEvidenceToken: expect.any(String),
      recommendations: [{ approval: { note } }] } });
    const storage = await import('../../src/main/services/fla-commit-primitives');
    const original = storage.readBoundedJsonFile;
    let reads = 0, withdrew = false;
    const read = vi.spyOn(storage, 'readBoundedJsonFile').mockImplementation((async (...args: Parameters<typeof original>) => {
      // Read #1 starts the query, #2 checks the approved presentation, #3
      // is the final story barrier that used to forget that earlier approval.
      if (String(args[0]).endsWith('creative-studio-continuity.json') && ++reads === 3) {
        const result = await writer({ name: 'series.continuity', seriesId: 'story-race', action: 'withdraw-approval',
          resourceRecordId: 'private-action' });
        expect(result).toMatchObject({ ok: true, data: { withdrawn: true } });
        withdrew = true;
      }
      return original(...args);
    }) as typeof original);
    try {
      const stale = await send(query);
      expect(withdrew).toBe(true);
      expect(stale).toMatchObject({ ok: false });
      expect(JSON.stringify(stale)).not.toContain(note);
    } finally { read.mockRestore(); }
    expect(await send(query)).toMatchObject({ ok: true, data: { storyEvidenceToken: expect.any(String), recommendations: [] } });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('proves a real saved Action use and preserves it across approval withdrawal, source changes and migration', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-provenance-'));
  try {
    const projects = new ProjectService();
    const root = path.join(folder, 'episode.pandastage');
    const { actor, actionId, action, event, staged, image } = await stagePerformance(projects, root);
    const savedFile = path.join(root, 'project.json');
    const userData = path.join(folder, 'app');
    let openEditor = { project: staged, revision: 2, openInstanceId: 17, dirty: false };
    let series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 'series', ...command });
    const data = async (command: Spec) => {
      const result = await send(command);
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    const episode = { episodeId: 'e1', projectId: staged.id, projectRoot: root, name: '话剧试镜',
      productionOrder: 1, label: '一集', story: { start: 0, end: 1000 } };
    const link = (projectRoot: string) => data({ action: 'link-episode', episode: {
      episodeId: episode.episodeId, projectId: episode.projectId, projectRoot, productionOrder: 1, label: episode.label, story: episode.story,
    } });
    await link(root);
    const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 300 };
    const resource = { selection, id: 'door', episodeId: episode.episodeId, kind: 'character-action' as const, resourceId: actionId,
      status: 'unused-candidate' as const, recordedBy: 'Editor', suitability: '开门表演' };
    const firstPin = (await data({ action: 'save-resource', resource, sourceLocation: { shotId: IDS.shot, timeMs: 0 } })).sourcePin as { definitionHash: string };
    expect(await data({ action: 'performance-context', projectId: staged.id })).toMatchObject({
      links: [{ seriesId: 'series', episodeId: 'e1' }],
    });
    const use = { episodeId: episode.episodeId, shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id };
    expect(await send({ action: 'record-resource-use', resourceRecordId: resource.id, use: { ...use, eventId: randomUUID() } })).toMatchObject({ ok: false });
    expect(await data({ action: 'query', resourceStatus: 'unused-candidate' })).toMatchObject({
      resources: [{ id: 'door', useStatus: 'not-recorded', actualUses: [] }],
    });
    expect(await data({ action: 'record-resource-use', resourceRecordId: resource.id, use })).toMatchObject({
      status: 'recorded', use: { ...use, startMs: 0, endMs: 500, actionId },
    });
    expect(await data({ action: 'record-resource-use', resourceRecordId: resource.id, use })).toMatchObject({ status: 'already-recorded' });
    const suggestions = (recommendationStyle?: string) => data({
      action: 'query', episodeId: 'e1', recommendResources: true, recommendationStyle,
    });
    expect(await suggestions()).toMatchObject({ recommendations: [], counterexamples: [] });
    const performance = { ...selection, reasonAuthor: 'Agent draft', purpose: '开门表演', conditions: '普通戏不要僵直',
      comparisonId: 'compare-ab', usage: 'example' as const };
    const approval = { director: 'Director', scope: { kind: 'work' as const, episodeId: 'e1' }, performance, note: '后脚先抬跟' };
    const otherRoot = path.join(folder, 'other.pandastage');
    const otherProject = (await projects.create(otherRoot, { name: '另一集' })).project;
    await data({ action: 'link-episode', episode: { episodeId: 'e2', projectId: otherProject.id, projectRoot: otherRoot,
      productionOrder: 2, label: '第二集', story: { start: 1000, end: 2000 } } });
    const review = async () => {
      const { definitionHash, performanceHash } = await data({ action: 'review-performance', resourceRecordId: resource.id });
      return { expectedDefinitionHash: definitionHash as string, expectedPerformanceHash: performanceHash as string };
    };
    const tokens = await review();
    expect(tokens.expectedDefinitionHash).toBe(firstPin.definitionHash);
    expect(await send({ action: 'approve-resource', resourceRecordId: resource.id,
      ...tokens, approval: { ...approval, performance: { ...performance, endMs: 501 } },
    })).toMatchObject({ ok: false });
    const uiScope = { episodeId: 'e1', projectRoot: root, projectId: staged.id, revision: 2, openInstanceId: 17 };
    const uiApproval = { name: 'series.continuity', seriesId: 'series', action: 'approve-resource', resourceRecordId: resource.id,
      ...tokens, approval: { ...approval, retainMethodText: true } } as const;
    expect(await send({ action: 'approve-resource', resourceRecordId: resource.id, ...tokens,
      approval: { ...approval, retainMethodText: true, performance: { ...performance, usage: 'counterexample' } },
    })).toMatchObject({ ok: false });
    expect(await series(uiApproval, { ...uiScope, revision: 3 })).toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect(await series(uiApproval, { ...uiScope, projectRoot: otherRoot })).toMatchObject({ ok: false });
    const editorAlias = path.join(folder, 'editor-project-alias');
    await symlink(root, editorAlias, 'junction');
    expect(await series(uiApproval, { ...uiScope, projectRoot: editorAlias })).toMatchObject({ ok: true });
    const exact = { seriesId: 'series', resourceRecordId: resource.id, ...selection };
    expect(await series.searchApprovedRange(exact, otherProject, otherRoot)).toBeNull();
    expect(await series.searchApprovedRange({ ...exact, startMs: 99 }, staged, root)).toBeNull();
    expect(await series.searchApprovedRange(exact, staged, otherRoot)).toBeNull();
    const canonicalRoot = await realpath(root);
    for (const currentRoot of [root, canonicalRoot, editorAlias]) {
      expect(await series.searchApprovedRange(exact, staged, currentRoot)).toMatchObject({
        root: canonicalRoot, resourceId: actionId, episodeId: 'e1',
      });
    }
    await rm(editorAlias);

    expect(await suggestions()).toMatchObject({ recommendations: [{ resourceRecordId: resource.id,
      sourcePin: { definitionHash: firstPin.definitionHash }, approval: { performance } }], counterexamples: [],
      retainedMethods: [{ resourceRecordId: resource.id, sourceEpisodeId: 'e1', scope: approval.scope,
        text: approval.note, sourceEvidence: 'verified' }],
    });
    expect(await data({ action: 'query', episodeId: 'e2', recommendResources: true })).toMatchObject({ retainedMethods: [] });
    const styledApproval = { director: 'Director', scope: { kind: 'style' as const, label: '机器人戏' }, performance,
      note: '可借僵硬节奏', retainMethodText: true as const };
    await data({ action: 'approve-resource', resourceRecordId: resource.id, ...tokens,
      approval: { ...approval, performance: { ...performance, usage: 'counterexample' } } });
    await data({ action: 'withdraw-approval', resourceRecordId: resource.id, approvalScope: approval.scope, performanceUsage: 'example' });
    expect(await suggestions()).toMatchObject({ recommendations: [],
      retainedMethods: [{ text: approval.note, sourceEvidence: 'withdrawn' }],
    });
    expect(await data({ action: 'query', episodeId: 'e1', resourceRecordId: resource.id })).toMatchObject({
      resources: [{ approvalHistory: [expect.objectContaining({ outcome: 'withdrawn', note: approval.note,
        performance: expect.objectContaining({ conditions: '' }) })] }],
    });
    const archivedInAnotherEpisode = await data({ action: 'query', episodeId: 'e2', resourceRecordId: resource.id });
    expect(JSON.stringify(archivedInAnotherEpisode.resources)).not.toContain(approval.note);
    expect(await series.searchApprovedRange(exact, staged, root)).toBeNull();
    await data({ action: 'approve-resource', resourceRecordId: resource.id, ...tokens, approval: styledApproval });
    await data({ action: 'save-resource', resource: { ...resource, selection: { ...selection, comparisonId: 'updated-reference-note' } } });
    expect(await suggestions()).toMatchObject({ recommendations: [], counterexamples: [{ resourceRecordId: resource.id }] });
    expect(await suggestions('机器人戏')).toMatchObject({
      recommendations: [{ resourceRecordId: resource.id, approval: { note: '可借僵硬节奏' } }],
      counterexamples: [{ resourceRecordId: resource.id }],
    });
    const receivingScope = { episodeId: 'e2', projectRoot: otherRoot, projectId: otherProject.id, revision: 2, openInstanceId: 17 };
    openEditor = { ...openEditor, project: otherProject };
    const offline = path.join(folder, 'offline-episode.pandastage');
    await rename(root, offline);
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor });
    const receivingQuery = WorkbenchPerformanceRequestSchema.parse({ editor: receivingScope, command: {
      name: 'series.continuity', seriesId: 'series', action: 'query', episodeId: 'e2', recommendResources: true,
      recommendationStyle: '机器人戏', resourceRecordId: resource.id,
    } });
    const whileOffline = await series(receivingQuery.command, receivingQuery.editor);
    expect(whileOffline).toMatchObject({ ok: true, data: { recommendations: [], styleSuggestions: [],
      resources: [{ approval: { note: styledApproval.note } }],
      retainedMethods: [{ resourceRecordId: resource.id, sourceEpisodeId: 'e1', scope: styledApproval.scope,
        text: styledApproval.note, sourceEvidence: 'unavailable' }],
    } });
    if (!whileOffline.ok) throw new Error(whileOffline.message);
    expect(whileOffline.data.retainedMethods).toEqual([{ resourceRecordId: resource.id, sourceEpisodeId: 'e1', scope: styledApproval.scope,
      text: styledApproval.note, sourceEvidence: 'unavailable' }]);
    expect(await data({ action: 'locate-resource', resourceRecordId: resource.id })).toEqual({ evidenceStatus: 'unavailable' });
    expect(await projects.openReadOnly(otherRoot)).toMatchObject({ project: { shots: otherProject.shots } });
    await rename(offline, root);
    const excludeCommand = { name: 'series.continuity' as const, seriesId: 'series', action: 'exclude-resource' as const,
      resourceRecordId: resource.id, scope: { kind: 'work' as const, episodeId: 'e2' }, excluded: true };
    expect(await series({ ...excludeCommand, scope: { kind: 'work', episodeId: 'e1' } }, receivingScope)).toMatchObject({ ok: false });
    expect(await series(excludeCommand, receivingScope)).toMatchObject({ ok: true });
    expect(await data({ action: 'query', episodeId: 'e2', recommendResources: true, recommendationStyle: '机器人戏' })).toMatchObject({
      recommendations: [], excludedRecommendations: [{ resourceRecordId: 'door', excludedInCurrentWork: true }],
      retainedMethods: [{ text: styledApproval.note, sourceEvidence: 'excluded' }],
    });
    expect(await suggestions('机器人戏')).toMatchObject({ recommendations: [{ resourceRecordId: resource.id }] });

    expect(await series({ ...excludeCommand, excluded: false }, receivingScope)).toMatchObject({ ok: true });
    expect(await data({ action: 'query', episodeId: 'e2', recommendResources: true, recommendationStyle: '机器人戏' })).toMatchObject({
      recommendations: [{ resourceRecordId: 'door' }], excludedRecommendations: [],
    });
    await data({ action: 'withdraw-approval', resourceRecordId: resource.id, approvalScope: approval.scope, performanceUsage: 'counterexample' });
    const archived = ((await data({ action: 'query', resourceRecordId: resource.id })).resources as
      { approvalHistory: { outcome: string; performance?: { usage: string } }[] }[])[0]!.approvalHistory;
    const historyIndex = archived.findIndex(item => item.outcome === 'withdrawn' && item.performance?.usage === 'counterexample');
    expect(historyIndex).toBeGreaterThanOrEqual(0);
    const partial = await data({ action: 'preview-performance-removal', resourceRecordId: resource.id, historyIndex });
    expect(partial).toMatchObject({ currentlyApproved: true, approvalCount: 1, canClear: true });
    expect(await send({ action: 'clear-performance-history', resourceRecordId: resource.id, historyIndex: historyIndex - 1,
      expectedHistoryHash: partial.historyHash as string })).toMatchObject({ ok: false });
    await data({ action: 'clear-performance-history', resourceRecordId: resource.id, historyIndex, expectedHistoryHash: partial.historyHash as string });
    const olderAfterClear = ((await data({ action: 'query', resourceRecordId: resource.id })).resources as
      { approvalHistory: unknown[] }[])[0]!.approvalHistory;
    expect(olderAfterClear).toEqual(archived.filter((_, index) => index !== historyIndex));
    expect(await suggestions('机器人戏')).toMatchObject({ recommendations: [{ approval: { note: '可借僵硬节奏' } }], counterexamples: [] });

    await projects.save(root, {
      ...staged, shots: staged.shots.map(shot => ({ ...shot,
        layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, x: layer.x + 17 } : layer),
      })),
    });
    expect(await send({ action: 'approve-resource', resourceRecordId: resource.id, ...tokens, approval })).toMatchObject({ ok: false });
    expect((await review()).expectedPerformanceHash).not.toBe(tokens.expectedPerformanceHash);
    expect(await suggestions('机器人戏')).toMatchObject({ recommendations: [] });
    await projects.save(root, {
      ...staged, shots: staged.shots.map(shot => ({ ...shot,
        timelineEvents: shot.timelineEvents.map(row => row.id === event.id ? { ...row, endMs: 501 } : row),
      })),
    });
    expect(await send({ action: 'approve-resource', resourceRecordId: resource.id, ...tokens, approval })).toMatchObject({ ok: false });
    expect((await review()).expectedPerformanceHash).not.toBe(tokens.expectedPerformanceHash);
    expect(await suggestions('机器人戏')).toMatchObject({ recommendations: [], counterexamples: [] });
    await projects.save(root, staged);
    const restored = await readFile(savedFile, 'utf8');
    expect(await data({ action: 'query', resourceStatus: 'director-approved' })).toMatchObject({
      resources: [{ id: 'door', useStatus: 'recorded-from-native', approval: { director: 'Director' }, actualUses: [{ evidenceStatus: 'verified' }] }],
    });
    expect(await data({ action: 'withdraw-approval', resourceRecordId: resource.id })).toMatchObject({ withdrawn: true, actualUseCount: 1 });
    series = createDesktopAutomationSeries({ userData });
    expect(await data({ action: 'query', resourceStatus: 'director-approved' })).toMatchObject({ resources: [] });
    const uses = () => data({ action: 'query', resourceStatus: 'used' });
    expect(await uses()).toMatchObject({ resources: [{ id: 'door', actualUses: [{ evidenceStatus: 'verified' }] }] });
    expect(await readFile(savedFile, 'utf8')).toBe(restored);

    const moved = path.join(folder, 'moved.pandastage');
    await rename(root, moved);
    expect(await uses()).toMatchObject({ resources: [{ id: 'door', evidenceStatus: 'unavailable', actualUses: [{ evidenceStatus: 'unavailable' }] }] });
    await link(moved);
    expect(await uses()).toMatchObject({ resources: [{ id: 'door', evidenceStatus: 'verified', actualUses: [{ evidenceStatus: 'verified' }] }] });
    await data({ action: 'approve-resource', resourceRecordId: resource.id, ...(await review()),
      approval: { ...approval, scope: { kind: 'series' }, note: '稳住上身' } });
    const otherAlias = path.join(folder, 'receiving-project-alias');
    await symlink(otherRoot, otherAlias, 'junction');
    for (const currentRoot of [otherRoot, await realpath(otherRoot), otherAlias]) {
      const choices = await series.prepareSearchRanges(otherProject, currentRoot);
      expect(choices).toMatchObject([{ range: exact, label: '一集 · 开门表演' }]);
      const proofs = choices.map(choice => choice.presentation);
      expect(await series.currentPresentations(proofs)).toEqual(new Set(proofs));
    }
    expect(await series.prepareSearchRanges(otherProject, moved)).toEqual([]);
    await rm(otherAlias);
    // Both workbench and CLI now locate the same saved occurrence without
    // knowing its project name or selecting a prior fragment by hand.
    const renders: { projectId: string; shotId: string; timeMs: number; frameIndexes?: number[]; soundScope?: 'approved-range' | 'none' }[] = [];
    let readStill = async () => 'data:image/png;base64,fixture';
    openEditor = { ...openEditor, project: otherProject };
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor,
      frameObservation: {
        requestSaved: ({ project, shotId, timeMs, frameIndexes, soundScope }) => {
          renders.push({ projectId: project.id, shotId, timeMs, ...(frameIndexes && { frameIndexes }), ...(soundScope && { soundScope }) });
          return { ok: true, data: { status: 'queued' } };
        },
        readSavedStill: () => readStill(),
        readSavedFrameWindow: async () => [{ shotTimeMs: frameTimeMs(3, staged.fps), png: 'data:image/png;base64,fixture' }],
      },
    });
    const targetScope = { ...uiScope, episodeId: 'e2', projectRoot: otherRoot, projectId: otherProject.id };
    await data({ action: 'bind', binding: { identityId: 'shared-actor', kind: 'character', label: '原演员',
      episodeId: 'e1', objectId: actor.id } });
    const search = { name: 'series.continuity', seriesId: 'series', action: 'search-performances',
      episodeId: 'e2', terms: ['开门', '原演员'] } as const;
    const mainSearch = { ...search, terms: [...search.terms] };
    // The old actor-only approval is still searchable but does not authorize
    // rendering its neighbors or disclosing their camera/audio context.
    const actorOnly = await series(mainSearch);
    expect(actorOnly.ok && (actorOnly.data.rows as SeriesPerformanceSearchRow[])[0]?.source?.context).toBeUndefined();
    expect(await series.searchFrameProof(exact, otherProject, otherRoot)).toBeUndefined();
    expect(await series({ name: 'series.continuity', action: 'observe-performance', seriesId: 'series', episodeId: 'e2',
      occurrence: { ...selection, sourceEpisodeId: 'e1', resourceRecordId: resource.id, token: '0'.repeat(64) },
      timeMs: 200, jobId: randomUUID() })).toMatchObject({ ok: false });
    expect(renders).toHaveLength(0);
    expect(await series({ ...mainSearch, terms: ['稳住上身'] }, targetScope)).toMatchObject({
      ok: true, data: { rows: [{ reason: '稳住上身', status: 'verified' }] },
    });
    const unavailableRoot = path.join(folder, 'checking-offline-performance.pandastage');
    await rename(moved, unavailableRoot);
    try {
      expect(await series({ ...mainSearch, terms: ['稳住上身'] }, targetScope)).toMatchObject({ ok: true, data: { rows: [] } });
      expect(await series.prepareSearchRanges(otherProject, otherRoot)).toEqual([]);
      const currentRecord = await data({ action: 'query', resourceRecordId: resource.id });
      const [row] = currentRecord.resources as { approval: { note?: string; performance: { conditions: string } }; evidenceStatus: string }[];
      expect(row).toMatchObject({ evidenceStatus: 'unavailable', approval: { performance: { conditions: '' } } });
      expect(row?.approval).not.toHaveProperty('note');
    } finally {
      await rename(unavailableRoot, moved);
    }
    const sceneProof = await data({ action: 'review-performance', resourceRecordId: resource.id });
    await data({ action: 'approve-resource', resourceRecordId: resource.id, ...(await review()),
      expectedSceneContextHash: sceneProof.sceneContextHash as string,
      approval: { ...approval, scope: { kind: 'series' }, note: '稳住上身', retainMethodText: true } });
    await mkdir(path.join(moved, 'assets'), { recursive: true });
    for (const item of staged.assets) await writeFile(path.join(moved, item.relativePath), image);
    const beforePreview = await readFile(path.join(moved, 'project.json'), 'utf8');
    const cliSearch = await series(mainSearch);
    expect(cliSearch.ok).toBe(true);
    if (!cliSearch.ok) throw new Error(cliSearch.message);
    const uiSearch = WorkbenchPerformanceRequestSchema.parse({ editor: targetScope, command: mainSearch });
    expect(await series(uiSearch.command, uiSearch.editor)).toEqual(cliSearch);
    expect(await series(mainSearch, { ...targetScope, episodeId: 'e1' })).toMatchObject({ ok: false });
    expect(await series({ ...mainSearch, episodeId: 'unlinked-episode' })).toMatchObject({ ok: false });
    const results = cliSearch.data.rows as SeriesPerformanceSearchRow[];
    expect(results).toMatchObject([{ projectId: staged.id, resourceRecordId: resource.id, purpose: '开门表演', conditions: '普通戏不要僵直',
      status: 'verified', source: { characterId: actor.id, identities: [{ identityId: 'shared-actor', label: '原演员' }],
        context: { occurrence: { sourceEpisodeId: 'e1', ...selection } } } }]);
    const [preparedChoice] = await series.prepareSearchRanges(otherProject, otherRoot);
    expect(preparedChoice?.range).toEqual(exact);
    expect(await series.currentPresentations([preparedChoice!.presentation])).toEqual(new Set([preparedChoice!.presentation]));
    const occurrence = results[0]!.source!.context!.occurrence;
    const view = { name: 'series.continuity', seriesId: 'series', action: 'observe-performance',
      episodeId: 'e2', occurrence, timeMs: 200, jobId: randomUUID() } as const;
    const uiView = WorkbenchPerformanceRequestSchema.parse({ editor: targetScope, command: view });
    expect(await series.searchFrameProof(exact, otherProject, otherRoot)).toEqual(occurrence.token);
    expect(await series({ ...view, jobId: randomUUID() }))
      .toMatchObject({ ok: true, data: { status: 'queued' } });
    expect(renders.pop()).toEqual({ projectId: staged.id, shotId: IDS.shot, timeMs: 200 });
    expect(await series(uiView.command, uiView.editor)).toMatchObject({ ok: true, data: { png: expect.stringContaining('data:image/png') } });
    expect(renders).toEqual([{ projectId: staged.id, shotId: IDS.shot, timeMs: 200 }]);
    const window = { ...view, jobId: randomUUID(), timeMs: frameTimeMs(3, staged.fps),
      frameWindow: { startFrame: 3, count: 1 } };
    const olderObserver = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor,
      frameObservation: { requestSaved: () => { throw new Error('Unsupported window must not start a capture.'); } },
    });
    expect(await olderObserver(window, uiView.editor)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    const range = await series(window, uiView.editor);
    expect(range).toMatchObject({ ok: true, data: { sourceToken: occurrence.token, audio: { status: 'not-rendered' },
      frames: [{ shotTimeMs: window.timeMs }] } });
    expect(renders.pop()).toMatchObject({ frameIndexes: [3] });
    expect(await series({ ...window, jobId: randomUUID(), frameWindow: { startFrame: 3, count: 6 } }, uiView.editor))
      .toMatchObject({ ok: false });
    expect(await series({ ...window, jobId: randomUUID(), timeMs: frameTimeMs(4, staged.fps),
      frameWindow: { startFrame: 4, count: 1, sound: 'approved-range' } }, uiView.editor))
      .toMatchObject({ ok: false, message: expect.stringContaining('第一个获准') });
    expect(await series({ ...window, jobId: randomUUID(), frameWindow: { startFrame: 3, count: 1, sound: 'approved-range' } }, uiView.editor))
      .toMatchObject({ ok: true, data: { sourceToken: occurrence.token, audio: { status: 'not-rendered' } } });
    expect(renders.pop()).toMatchObject({ frameIndexes: [3], soundScope: 'approved-range' });
    expect(renders).toHaveLength(1);

    expect(await readFile(path.join(moved, 'project.json'), 'utf8')).toBe(beforePreview);
    let signalStillRead!: () => void;
    let finishStill!: (png: string) => void;
    const reading = new Promise<void>(resolve => { signalStillRead = resolve; });
    const readyStill = new Promise<string>(resolve => { finishStill = resolve; });
    readStill = () => { signalStillRead(); return readyStill; };
    const pendingStill = series({ ...view, jobId: randomUUID() }, uiView.editor);
    await reading;
    expect(await data({ action: 'withdraw-approval', resourceRecordId: resource.id,
      approvalScope: { kind: 'series' }, performanceUsage: 'example' })).toMatchObject({ withdrawn: true });
    finishStill('data:image/png;base64,fixture');
    expect(await pendingStill).toEqual({ ok: false, code: 'REVISION_CONFLICT', message: '表演认可或保存来源已变化，请重新查找。' });
    expect(await series.currentPresentations([preparedChoice!.presentation])).toEqual(new Set());
    expect(await series.searchFrameProof(exact, otherProject, otherRoot)).toBeUndefined();
    expect(await series({ ...view, jobId: randomUUID() }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(await series(mainSearch, targetScope)).toMatchObject({ ok: true, data: { rows: [] } });
    readStill = async () => 'data:image/png;base64,fixture';
    await data({ action: 'approve-resource', resourceRecordId: resource.id, ...(await review()),
      expectedSceneContextHash: sceneProof.sceneContextHash as string,
      approval: { ...approval, scope: { kind: 'series' }, note: '稳住上身', retainMethodText: true } });
    expect(await series({ ...view, timeMs: selection.endMs })).toMatchObject({ ok: false });
    expect(await series({ ...view, occurrence: { ...occurrence, eventId: randomUUID() } })).toMatchObject({ ok: false });
    const neighboringPicture = path.join(moved, staged.assets.find(asset => asset.id === IDS.assetBg)!.relativePath);
    await writeFile(neighboringPicture, image + '<!-- changed bytes -->');
    expect(await series({ ...view, jobId: randomUUID() })).toMatchObject({ ok: false });
    await writeFile(neighboringPicture, image);
    const nearbyAudioAssetId = randomUUID();
    const withNeighborChanges = ProjectSchema.parse({ ...staged, name: '新版本同名表演',
      assets: [...staged.assets, { id: nearbyAudioAssetId, kind: 'audio', mimeType: 'audio/wav',
        name: '未批准的后景录音', relativePath: 'assets/unapproved.wav', durationMs: 800 }],
      shots: staged.shots.map(shot => ({ ...shot, camera: { mode: 'manual',
        keys: [{ timeMs: 0, centerX: 535, centerY: 140, zoom: 1.75, rotationDeg: 0, interpolationToNext: 'linear' }] },
        audioClips: [{ id: randomUUID(), name: '未批准的后景录音', assetId: nearbyAudioAssetId, startMs: 100, endMs: 400, role: 'sfx' }],
      })),
    });
    await projects.save(moved, withNeighborChanges);
    expect(await series({ ...view, jobId: randomUUID() })).toMatchObject({ ok: false });
    const changed = await series(mainSearch);
    expect(changed).toMatchObject({ ok: true, data: { rows: [{ status: 'verified', source: { startMs: 100, endMs: 300 } }] } });
    expect(changed.ok && (changed.data.rows as SeriesPerformanceSearchRow[])[0]?.source?.context).toBeUndefined();
    expect(JSON.stringify(changed)).not.toContain('未批准的后景录音');
    expect(await send({ action: 'approve-resource', resourceRecordId: resource.id, ...(await review()),
      expectedSceneContextHash: sceneProof.sceneContextHash as string,
      approval: { ...approval, scope: { kind: 'series' }, note: '稳住上身' } })).toMatchObject({ ok: false });
    expect(renders).toHaveLength(2);
    await projects.save(moved, {
      ...staged, characters: staged.characters.map(item => item.id === actor.id ? { ...actor, actions: [{ ...action, placement: { ...action.placement, offsetX: 3 } }] } : item),
    });
    expect(await data({ action: 'locate-resource', resourceRecordId: resource.id })).toMatchObject({ evidenceStatus: 'stale' });
    expect(await series({ ...mainSearch, terms: ['开门'] })).toMatchObject({ ok: true, data: { rows: [] } });
    const staleSearch = await series({ ...mainSearch, terms: ['稳住上身'] });
    expect(staleSearch).toMatchObject({ ok: true, data: { rows: [
      { status: 'stale', purpose: '', reason: '稳住上身', conditions: '' },
    ] } });
    expect(staleSearch.ok && (staleSearch.data.rows as SeriesPerformanceSearchRow[])[0]?.source).toBeUndefined();
    await rename(moved, unavailableRoot);
    try {
      const retained = await series({ ...mainSearch, terms: ['稳住上身'] }, targetScope);
      expect(retained).toMatchObject({ ok: true, data: { rows: [
        { status: 'unavailable', purpose: '', reason: '稳住上身', conditions: '' },
      ] } });
      expect(retained.ok && (retained.data.rows as SeriesPerformanceSearchRow[])[0]?.source).toBeUndefined();
    } finally {
      await rename(unavailableRoot, moved);
    }

    expect(await data({ action: 'query', episodeId: 'e1', recommendResources: true })).toMatchObject({ recommendations: [] });
    const secondPin = (await data({ action: 'save-resource', resource })).sourcePin as { definitionHash: string };
    expect(secondPin.definitionHash).not.toBe(firstPin.definitionHash);
    expect(await suggestions('机器人戏')).toMatchObject({ recommendations: [],
      retainedMethods: expect.arrayContaining([{ resourceRecordId: resource.id, sourceEpisodeId: 'e1',
        scope: { kind: 'series' }, text: '稳住上身', sourceEvidence: 'stale' }]),
    });
    expect(await send({ action: 'approve-resource', resourceRecordId: resource.id,
      ...tokens, approval })).toMatchObject({ ok: false });
    series = createDesktopAutomationSeries({ userData });
    expect(await data({ action: 'query', resourceStatus: 'director-approved' })).toMatchObject({ resources: [] });
    expect(await data({ action: 'query', resourceStatus: 'used' })).toMatchObject({
      resources: [{ id: 'door', approvalHistory: expect.arrayContaining([expect.objectContaining({ director: 'Director', note: '稳住上身', outcome: 'source-replaced' })]) }],
    });
    const impact = await data({ action: 'preview-performance-removal', resourceRecordId: resource.id });
    expect(impact).toMatchObject({ canClear: true, actualUseCount: 1, affectsSavedProjects: false });
    expect(await send({ action: 'clear-performance-history', resourceRecordId: resource.id,
      expectedHistoryHash: 'f'.repeat(64) })).toMatchObject({ ok: false });
    await data({ action: 'clear-performance-history', resourceRecordId: resource.id, expectedHistoryHash: impact.historyHash as string });
    expect(await data({ action: 'query', resourceRecordId: resource.id })).toMatchObject({
      resources: [{ id: 'door', actualUses: [{ eventId: event.id }] }],
    });
    const afterClear = (await data({ action: 'query', resourceRecordId: resource.id })).resources as object[];
    expect(afterClear[0]).not.toHaveProperty('approvalHistory');
    expect(await suggestions('机器人戏')).toMatchObject({ retainedMethods: [] });
    // The exact-workbench and Agent query agree, without installing a style.
    const occasions = [500, 1000, 1500, 2000, 2500, 3000, 3500].map(startMs => ({ ...event, id: randomUUID(), startMs, endMs: startMs + 500 }));
    const rehearsal = ProjectSchema.parse({ ...staged, shots: staged.shots.map(shot => shot.id === IDS.shot ?
      { ...shot, durationMs: Math.max(shot.durationMs, 4000), timelineEvents: [...shot.timelineEvents, ...occasions] } : shot) });
    await projects.save(moved, rehearsal);
    openEditor = { ...openEditor, project: rehearsal };
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor });
    const shotSelection = (index: number) => ({ ...selection, eventId: occasions[index]!.id,
      startMs: occasions[index]!.startMs + 100, endMs: occasions[index]!.startMs + 300 });
    const recordStyle = async (id: string, index: number, motive: 'intentional' | 'constraint',
      usage: 'example' | 'counterexample' = 'example', purpose = '慢慢揭晓', note = '理由 ' + id) => {
      const selected = shotSelection(index);
      await data({ action: 'save-resource', resource: { ...resource, id, selection: selected } });
      const proof = await data({ action: 'review-performance', resourceRecordId: id });
      await data({ action: 'approve-resource', resourceRecordId: id, expectedDefinitionHash: proof.definitionHash as string,
        expectedPerformanceHash: proof.performanceHash as string,
        approval: { ...styledApproval, retainMethodText: undefined, note, performance: {
          ...selected, conditions: '避免突然特写', reasonAuthor: motive === 'intentional' ? 'Director' : 'Assistant',
          usage, styleChoice: { ...(purpose ? { purpose } : {}), motive, ...(usage === 'counterexample' ? { exception: '对方已正面发现' } : {}) },
        } } });
    };
    const wish = () => data({ action: 'query', episodeId: 'e1', recommendResources: true, recommendationStyle: '机器人戏' });
    await recordStyle('style-1', 0, 'intentional');
    await recordStyle('style-alias', 0, 'intentional');
    await recordStyle('style-forced', 2, 'constraint');
    await recordStyle('forced-no-purpose', 2, 'constraint', 'example', '');
    expect((await wish()).recommendations).not.toContainEqual(expect.objectContaining({ resourceRecordId: 'forced-no-purpose' }));
    expect(await wish()).toMatchObject({ styleSuggestions: [] });
    await recordStyle('style-2', 1, 'intentional');
    await recordStyle('style-counter', 3, 'intentional', 'counterexample');
    await recordStyle('style-disputed-positive', 4, 'intentional');
    await recordStyle('style-disputed-constraint', 4, 'constraint');
    await recordStyle('style-old-withdrawn', 6, 'intentional');
    await data({ action: 'withdraw-approval', resourceRecordId: 'style-old-withdrawn',
      approvalScope: { kind: 'style', label: '机器人戏' }, performanceUsage: 'example' });
    const grouped = await wish();
    expect(grouped).toMatchObject({ styleSuggestions: [{
      status: 'pending-review', style: '机器人戏', purpose: '慢慢揭晓', conditions: '避免突然特写',
      examples: [{ resourceRecordId: 'style-1', reasonAuthor: 'Director' }, { resourceRecordId: 'style-2' }],
      counterexamples: [{ resourceRecordId: 'style-counter', exception: '对方已正面发现' }],
      constraints: [{ resourceRecordId: 'style-forced', reasonAuthor: 'Assistant' },
        { resourceRecordId: 'style-disputed-constraint' }],
    }] });
    expect(grouped.recommendations).not.toContainEqual(expect.objectContaining({ resourceRecordId: 'style-forced' }));
    const fromEditor = await series({ name: 'series.continuity', seriesId: 'series', action: 'query',
      episodeId: 'e1', recommendResources: true, recommendationStyle: '机器人戏' }, { ...uiScope, projectRoot: moved });
    expect(fromEditor).toMatchObject({ ok: true, data: { styleSuggestions: grouped.styleSuggestions } });
    expect(await data({ action: 'query', episodeId: 'e1', recommendResources: true, recommendationStyle: '别的风格' }))
      .toMatchObject({ styleSuggestions: [] });
    const selectedQuery = WorkbenchPerformanceRequestSchema.parse({ editor: { ...uiScope, projectRoot: moved }, command: {
      name: 'series.continuity', seriesId: 'series', action: 'query', episodeId: 'e1', resourceRecordId: 'style-forced',
      recommendResources: true, recommendationStyle: '机器人戏',
    } });
    expect(await send({ action: 'query', episodeId: 'e1', resourceRecordId: 'style-forced',
      recommendResources: true, recommendationStyle: '机器人戏', limit: 1 })).toMatchObject({
      ok: true, data: { styleSuggestions: grouped.styleSuggestions },
    });
    const selectedPage = await series(selectedQuery.command, selectedQuery.editor);
    expect(selectedPage).toMatchObject({ ok: true, data: { styleSuggestions: grouped.styleSuggestions } });
    if (!selectedPage.ok) throw new Error(selectedPage.message);
    const staleToken = (selectedPage.data.styleSuggestions as SeriesStyleSuggestion[])[0]!.reviewToken;
    await recordStyle('style-counter', 3, 'intentional', 'counterexample', '慢慢揭晓', '复核后的反例说明');
    const amended = await wish();
    const originalToken = (amended.styleSuggestions as SeriesStyleSuggestion[])[0]!.reviewToken;
    expect(originalToken).not.toBe(staleToken);
    const rejectSuggestion = { name: 'series.continuity' as const, seriesId: 'series', action: 'reject-style-suggestion' as const,
      episodeId: 'e1', recommendationStyle: '机器人戏', reviewToken: originalToken };
    expect(await series({ ...rejectSuggestion, reviewToken: staleToken })).toMatchObject({ ok: false });
    expect(await series({ ...rejectSuggestion, episodeId: 'e2' }, { ...uiScope, projectRoot: moved })).toMatchObject({ ok: false });
    expect(await series({ ...rejectSuggestion, reviewToken: 'f'.repeat(64) })).toMatchObject({ ok: false });
    // Import representative old store records beyond the supported verification window.
    // Their source roots needn't open: returning a suggestion from a prefix would make a reordered old source look new.
    const continuityFile = path.join(userData, 'creative-studio-continuity.json');
    const originalStore = await readFile(continuityFile, 'utf8');
    const enlarged = JSON.parse(originalStore) as { series: { id: string; resources: unknown[]; episodes: unknown[] }[] };
    const recordSet = enlarged.series.find(row => row.id === 'series')!;
    const firstResource = recordSet.resources.map(row => SeriesResourceSchema.parse(row)).find(row => row.id === 'style-1')!;
    const firstEpisode = recordSet.episodes.map(row => SeriesEpisodeSchema.parse(row)).find(row => row.episodeId === 'e1')!;
    for (let no = 1; no <= 24; no++) {
      const episodeId = 'old-style-source-' + no;
      const projectId = randomUUID();
      recordSet.episodes.push({ ...firstEpisode, episodeId, projectId, projectRoot: path.join(folder, episodeId),
        productionOrder: 20 + no });
      recordSet.resources.push({ ...firstResource, id: 'old-style-choice-' + no, episodeId,
        sourcePin: { ...firstResource.sourcePin, projectId } });
    }
    await writeFile(continuityFile, JSON.stringify(enlarged));
    expect(await wish()).toMatchObject({ styleSuggestions: [], styleEvidenceStatus: 'source-limit' });
    recordSet.resources.reverse();
    await writeFile(continuityFile, JSON.stringify(enlarged));
    expect(await series(selectedQuery.command, selectedQuery.editor)).toMatchObject({
      ok: true, data: { styleSuggestions: [], styleEvidenceStatus: 'source-limit' },
    });
    expect(await series(rejectSuggestion)).toMatchObject({ ok: false });
    // No style approvals on these sources: exhaust the separate ordinary resource page without affecting the style receipt.
    recordSet.resources = recordSet.resources.map(row => SeriesResourceSchema.parse(row)).sort((left, right) =>
      Number(right.id.startsWith('old-style-choice-')) - Number(left.id.startsWith('old-style-choice-'))).map(row =>
      row.id.startsWith('old-style-choice-') ? { ...row, status: 'used', approval: undefined, scopedApprovals: undefined } : row);
    await writeFile(continuityFile, JSON.stringify(enlarged));
    expect(await data({ action: 'query', episodeId: 'e1', recommendResources: true, recommendationStyle: '机器人戏',
      resourceStatus: 'used', limit: 24 })).toMatchObject({ styleSuggestions: amended.styleSuggestions });
    await writeFile(continuityFile, originalStore);
    const uiRejection = WorkbenchPerformanceRequestSchema.parse({ editor: { ...uiScope, projectRoot: moved }, command: rejectSuggestion });
    expect(await series(uiRejection.command, uiRejection.editor)).toMatchObject({ ok: true, data: { status: 'rejected', affectsSavedProjects: false } });
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor });
    expect(await wish()).toMatchObject({ styleSuggestions: [], recommendations: grouped.recommendations });
    expect(await series(rejectSuggestion)).toMatchObject({ ok: false });
    // Resaving an old record changes traversal order and a new label aliases the same occurrence.
    await recordStyle('style-1', 0, 'intentional', 'example', '慢慢揭晓', '同一次表演补记理由');
    await recordStyle('style-late-alias', 1, 'intentional');
    expect(await wish()).toMatchObject({ styleSuggestions: [] });
    await recordStyle('style-old-withdrawn', 6, 'intentional');
    expect(await wish()).toMatchObject({ styleSuggestions: [] });
    await data({ action: 'withdraw-approval', resourceRecordId: 'style-disputed-constraint',
      approvalScope: { kind: 'style', label: '机器人戏' }, performanceUsage: 'example' });
    expect(await wish()).toMatchObject({ styleSuggestions: [] });
    expect(await data({ action: 'query', episodeId: 'e2', recommendResources: true, recommendationStyle: '机器人戏' }))
      .toMatchObject({ styleSuggestions: [{ status: 'pending-review' }] });
    await recordStyle('style-truly-new', 5, 'intentional');
    const reappeared = (await wish()).styleSuggestions as SeriesStyleSuggestion[];
    expect(reappeared).toHaveLength(1);
    expect(reappeared[0]).toMatchObject({ status: 'pending-review', examples: expect.arrayContaining([
      expect.objectContaining({ resourceRecordId: 'style-truly-new' }),
    ]) });
    expect(reappeared[0]!.reviewToken).not.toBe(originalToken);
    expect(await series({ ...rejectSuggestion, reviewToken: reappeared[0]!.reviewToken })).toMatchObject({ ok: true });
    expect(await wish()).toMatchObject({ styleSuggestions: [] });
    expect(await projects.openReadOnly(moved)).toMatchObject({ project: { shots: rehearsal.shots } });
    await projects.save(moved, { ...rehearsal, shots: rehearsal.shots.map(shot => shot.id === IDS.shot ? { ...shot,
      timelineEvents: shot.timelineEvents.filter(item => item.id !== occasions[1]!.id) } : shot) });
    expect(await wish()).toMatchObject({ styleSuggestions: [] });

    const current = (await projects.openReadOnly(moved)).project;
    const receiver = ProjectSchema.parse({ ...current, id: otherProject.id });
    await projects.save(otherRoot, receiver);
    await data({ action: 'bind', binding: { episodeId: 'e1', identityId: 'shared-actor', objectId: actor.id, label: '原演员', kind: 'character' } });
    const chosen = shotSelection(0);
    for (const id of ['handoff-picked', 'handoff-alias']) {
      await data({ action: 'save-resource', resource: { ...resource, id, selection: chosen } });
      const proof = await data({ action: 'review-performance', resourceRecordId: id });
      await data({ action: 'approve-resource', resourceRecordId: id,
        expectedDefinitionHash: proof.definitionHash as string, expectedPerformanceHash: proof.performanceHash as string,
        approval: { scope: { kind: 'series' }, director: 'Director', note: '私有理由，不应打包', performance: { ...performance, ...chosen } },
      });
    }
    await mkdir(path.join(moved, 'assets'), { recursive: true });
    for (const item of current.assets) if (item.id !== IDS.assetBg) await writeFile(path.join(moved, item.relativePath), image);
    const manifest = await data({ action: 'prepare-performance-handoff', episodeId: 'e1',
      resourceRecordIds: ['handoff-picked', 'style-1'], shareMetadata: true });
    expect(manifest).toMatchObject({ blocked: ['style-1'], includesMedia: false, wroteProject: false });
    const packet = SeriesPerformanceHandoffPacketSchema.parse(manifest.packet);
    expect(packet.performances).toHaveLength(1);
    expect(JSON.stringify(packet)).not.toContain(moved);
    expect(JSON.stringify(packet)).not.toContain('私有理由');
    expect(await data({ action: 'preview-performance-handoff', episodeId: 'e2', packet }))
      .toMatchObject({ rows: [{ status: 'missing-target' }] });
    await data({ action: 'bind', binding: { episodeId: 'e2', identityId: 'shared-actor', objectId: actor.id, label: '接收演员', kind: 'character' } });
    const receiverBefore = await readFile(path.join(otherRoot, 'project.json'), 'utf8');
    openEditor = { ...openEditor, project: receiver };
    const check = { name: 'series.continuity' as const, seriesId: 'series', action: 'preview-performance-handoff' as const, episodeId: 'e2', packet };
    expect(await series(check, receivingScope)).toMatchObject({ ok: true, data: {
      rows: [{ status: 'mapping-ready', resourceRecordId: 'handoff-picked', characterId: actor.id }], wroteProject: false,
    } });
    const portrait = path.join(moved, current.assets.find(item => item.id === IDS.assetChar)!.relativePath);
    await rm(portrait);
    expect(await series(check, receivingScope)).toMatchObject({ ok: true, data: {
      rows: [{ status: 'missing-media', mediaIssues: [{ assetId: IDS.assetChar, health: 'missing' }] }],
    } });
    await writeFile(portrait, image);
    const otherVersion = { ...packet, performances: packet.performances.map(row => ({ ...row, performanceHash: 'f'.repeat(64) })) };
    expect(await series({ ...check, packet: otherVersion }, receivingScope)).toMatchObject({ ok: true, data: {
      rows: [{ status: 'stale-or-not-approved' }],
    } });
    await data({ action: 'withdraw-approval', resourceRecordId: 'handoff-picked' });
    expect(await series(check, receivingScope)).toMatchObject({ ok: true, data: {
      rows: [{ status: 'stale-or-not-approved' }],
    } });
    const alias = await data({ action: 'prepare-performance-handoff', episodeId: 'e1',
      resourceRecordIds: ['handoff-alias'], shareMetadata: true });
    expect(await series({ ...check, packet: SeriesPerformanceHandoffPacketSchema.parse(alias.packet) }, receivingScope))
      .toMatchObject({ ok: true, data: { rows: [{ status: 'mapping-ready', resourceRecordId: 'handoff-alias' }] } });
    expect(await readFile(path.join(otherRoot, 'project.json'), 'utf8')).toBe(receiverBefore);
    expect(await series({ ...mainSearch, terms: ['开门表演'] })).toMatchObject({ ok: true, data: {
      rows: expect.arrayContaining([expect.objectContaining({ sourceEpisodeId: 'e1', resourceRecordId: 'handoff-alias', status: 'verified' })]),
    } });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

async function linkedPerformancePair(folder: string) {
  const projects = new ProjectService();
  const root = path.join(folder, 'source.pandastage');
  const { actionId, event, staged } = await stagePerformance(projects, root);
  const otherRoot = path.join(folder, 'other.pandastage');
  const otherProject = (await projects.create(otherRoot, { name: '另一集' })).project;
  const series = createDesktopAutomationSeries({ userData: folder });
  const data = async (command: Spec) => {
    const result = await series({ name: 'series.continuity', seriesId: 'series', ...command });
    if (!result.ok) throw new Error(result.message);
    return result.data;
  };
  await data({ action: 'link-episode', episode: { episodeId: 'e1', projectId: staged.id, projectRoot: root,
    productionOrder: 1, label: '第一集', story: { start: 0, end: 1000 } } });
  await data({ action: 'link-episode', episode: { episodeId: 'e2', projectId: otherProject.id, projectRoot: otherRoot,
    productionOrder: 2, label: '第二集', story: { start: 1000, end: 2000 } } });
  const resource = { episodeId: 'e1', kind: 'character-action' as const, resourceId: actionId,
    status: 'unused-candidate' as const, recordedBy: 'Editor', suitability: '开门表演' };
  const chosen = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 300 };
  const mainSearch = { name: 'series.continuity', seriesId: 'series', action: 'search-performances', episodeId: 'e2' } as const;
  return { projects, root, staged, otherRoot, otherProject, series, data, resource, chosen, mainSearch };
}

// The pagination proof creates and approves 25 real disk-backed sources.
// Keep the exact boundary and phase timing; allow Windows disk contention.
it('finds the later approved performance beyond the first 24 saved sources', async () => {
  const started = performance.now();
  const phases: Record<string, number> = {};
  const measure = async <T>(name: string, action: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try { return await action(); }
    finally { phases[name] = (phases[name] ?? 0) + performance.now() - start; }
  };
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-paging-'));
  try {
    const { projects, staged: current, series, data, resource, chosen, mainSearch } = await measure('setup', () => linkedPerformancePair(folder));
    const performance = { ...chosen, reasonAuthor: 'Agent draft', purpose: '开门表演', conditions: '普通戏不要僵直', usage: 'example' as const };
    const id = 'handoff-alias';
    await measure('record', () => data({ action: 'save-resource', resource: { ...resource, id, selection: chosen } }));
    const proof = await measure('review', () => data({ action: 'review-performance', resourceRecordId: id }));
    await measure('approve', () => data({ action: 'approve-resource', resourceRecordId: id,
      expectedDefinitionHash: proof.definitionHash as string, expectedPerformanceHash: proof.performanceHash as string,
      approval: { scope: { kind: 'series' }, director: 'Director', note: '开门', performance } }));
    // A fixed per-request I/O window must not bury later approved works.
    // All are real saved sources linked by exact identity; no paths come from the search input.
    for (let index = 0; index < 24; index++) {
      const episodeId = 'a-' + String(index).padStart(2, '0');
      const otherSource = path.join(folder, 'historical-' + episodeId + '.pandastage');
      const saved = await measure('create', () => projects.create(otherSource, { name: episodeId }));
      await measure('save', () => projects.save(otherSource, { ...current, id: saved.project.id, name: episodeId }));
      await measure('link', () => data({ action: 'link-episode', episode: { episodeId, projectRoot: otherSource, projectId: saved.project.id,
        productionOrder: index + 3, label: episodeId, story: { start: 2000 + index, end: 2001 + index } } }));
      await measure('record', () => data({ action: 'save-resource', resource: { ...resource, id: episodeId, episodeId,
        suitability: '普通驻足', selection: chosen } }));
      const checked = await measure('review', () => data({ action: 'review-performance', resourceRecordId: episodeId }));
      await measure('approve', () => data({ action: 'approve-resource', resourceRecordId: episodeId,
        expectedDefinitionHash: checked.definitionHash as string, expectedPerformanceHash: checked.performanceHash as string,
        approval: { scope: { kind: 'series' }, director: 'Director', note: '停步', performance: { ...performance, ...chosen, purpose: '驻足', conditions: '普通驻足' } } }));
    }
    const beyond = { ...mainSearch, terms: ['开门表演'] };
    expect(await measure('first-query', () => series(beyond))).toMatchObject({ ok: true, data: { rows: [], nextOffset: null, sourceOffset: 0, nextSourceOffset: 24 } });
    expect(await measure('second-query', () => series({ ...beyond, sourceOffset: 24 }))).toMatchObject({ ok: true, data: {
      sourceOffset: 24, nextSourceOffset: null, rows: expect.arrayContaining([
        expect.objectContaining({ sourceEpisodeId: 'e1', resourceRecordId: 'handoff-alias', status: 'verified' }),
      ]),
    } });
    const noMatch = { ...mainSearch, terms: ['全程不存在的检索词'] };
    expect(await measure('no-match-first', () => series(noMatch))).toMatchObject({ ok: true, data: { rows: [], nextOffset: null, sourceOffset: 0, nextSourceOffset: 24 } });
    expect(await measure('no-match-last', () => series({ ...noMatch, sourceOffset: 24 }))).toMatchObject({ ok: true, data: { rows: [], nextOffset: null, sourceOffset: 24, nextSourceOffset: null } });
  } finally {
    await rm(folder, { recursive: true, force: true });
    console.info('CI phases #2199', JSON.stringify({ totalMs: Math.round(performance.now() - started),
      ...Object.fromEntries(Object.entries(phases).map(([name, ms]) => [name, Math.round(ms)])) }));
  }
}, 10_000);

it('publishes only the reviewed range and permitted text to another episode, preserving the local audit', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-scope-'));
  try {
    const { root, otherRoot, otherProject, series, data, resource, chosen, mainSearch } = await linkedPerformancePair(folder);
    const unavailableRoot = path.join(folder, 'offline.pandastage');
    const rangeRecordId = 'exact-range-approved-action';
    const recordedSelection = { ...chosen, comparisonId: '旧区间对照备注' };
    const updateRange = (selection: typeof recordedSelection, draft: { suitability: string; scope?: string; recordedBy?: string }) =>
      data({ action: 'save-resource', resource: { ...resource, id: rangeRecordId, selection, ...draft },
        sourceLocation: { shotId: selection.shotId, timeMs: selection.startMs } });
    const approveRange = async (selection: typeof recordedSelection, note: string,
      scope: { kind: 'series' } | { kind: 'work'; episodeId: string } = { kind: 'series' },
      conditions = '系列公开条件', purpose?: string) => {
      const proof = await data({ action: 'review-performance', resourceRecordId: rangeRecordId });
      return data({ action: 'approve-resource', resourceRecordId: rangeRecordId,
        expectedDefinitionHash: proof.definitionHash as string, expectedPerformanceHash: proof.performanceHash as string,
        approval: { director: scope.kind === 'work' ? '本集导演' : 'Director', scope, note,
          performance: { ...selection, conditions, ...(purpose && { purpose }), usage: 'example', reasonAuthor: scope.kind === 'work' ? '本集署名' : 'Author' } } });
    };
    const rangeRecord = async (episodeId = 'e2') => ((await data({ action: 'query', episodeId, resourceRecordId: rangeRecordId })).resources as
      { selection: typeof recordedSelection; approvalHistory?: { note?: string; outcome: string }[] }[])[0]!;
    await updateRange(recordedSelection, { suitability: '开门表演' });
    await approveRange(recordedSelection, '长区间首条理由');
    expect(await rangeRecord()).toMatchObject({ suitability: '系列公开条件' });
    const searchPurpose = () => series({ ...mainSearch, terms: ['开门表演'] });
    expect(await searchPurpose()).toMatchObject({ ok: true, data: { rows: [] } });
    expect(await series({ ...mainSearch, terms: ['系列公开条件'] })).toMatchObject({ ok: true, data: {
      rows: [{ purpose: '', conditions: '系列公开条件' }],
    } });
    await approveRange(recordedSelection, '稳住上身', { kind: 'series' }, '普通戏不要僵直', '开门表演');
    const published = { suitability: '开门表演', approval: { performance: { purpose: '开门表演', conditions: '普通戏不要僵直' } },
      selection: { comparisonId: recordedSelection.comparisonId },
      approvalHistory: [{ note: '长区间首条理由', outcome: 'superseded' }] };
    expect(await rangeRecord()).toMatchObject(published);
    const workDraft = { ...recordedSelection, comparisonId: '本集对照' };
    await updateRange(workDraft, { suitability: '本集评审私稿', scope: '本集试演不要拍这个', recordedBy: '本集记录人' });
    const afterDraft = await rangeRecord();
    expect(afterDraft).toMatchObject(published);
    expect(JSON.stringify(afterDraft)).not.toContain('本集');
    expect(afterDraft).not.toHaveProperty('scope');
    expect(afterDraft).not.toHaveProperty('recordedBy');
    const { comparisonId: _localComparison, ...lookup } = recordedSelection;
    void _localComparison;
    const approvedUse = await series.searchApprovedRange({ ...lookup, seriesId: 'series', resourceRecordId: rangeRecordId },
      otherProject, otherRoot);
    expect(approvedUse?.labels).toContain('开门表演');
    expect(approvedUse?.labels).toContain('普通戏不要僵直');
    expect(await searchPurpose()).toMatchObject({ ok: true, data: { rows: [
      { purpose: '开门表演', reason: '稳住上身', conditions: '普通戏不要僵直' },
    ] } });
    expect(approvedUse?.labels).not.toContain('本集评审私稿');
    expect(await series({ ...mainSearch, terms: ['本集评审私稿'] })).toMatchObject({ ok: true, data: { rows: [] } });
    await approveRange(workDraft, '本集认可理由', { kind: 'work', episodeId: 'e1' }, '本集正式条件', '本集剧情用途');
    expect(await rangeRecord('e1')).toMatchObject({ suitability: '本集剧情用途', selection: { comparisonId: '本集对照' },
      scope: '本集试演不要拍这个', recordedBy: '本集记录人', approval: { director: '本集导演', performance: { reasonAuthor: '本集署名', conditions: '本集正式条件' } } });
    const afterWorkApproval = await rangeRecord();
    expect(afterWorkApproval).toMatchObject(published);
    expect(JSON.stringify(afterWorkApproval)).not.toContain('本集');
    await data({ action: 'withdraw-approval', resourceRecordId: rangeRecordId,
      approvalScope: { kind: 'work', episodeId: 'e1' }, performanceUsage: 'example' });
    const otherWork = await rangeRecord();
    expect(otherWork).toMatchObject({ suitability: '开门表演', selection: { comparisonId: recordedSelection.comparisonId } });
    expect(await rangeRecord('e1')).toMatchObject({ approvalHistory: expect.arrayContaining([
      expect.objectContaining({ outcome: 'withdrawn', director: '本集导演', performance: expect.objectContaining({ reasonAuthor: '本集署名' }) }),
    ]) });
    expect(JSON.stringify(otherWork)).not.toContain('本集');
    expect(await series({ ...mainSearch, terms: ['本集剧情用途'] })).toMatchObject({ ok: true, data: { rows: [] } });
    expect(await series({ ...mainSearch, terms: ['本集正式条件'] })).toMatchObject({ ok: true, data: { rows: [] } });

    const shorterSelection = { ...recordedSelection, startMs: recordedSelection.startMs + 1, comparisonId: '短区间对照备注' };
    await updateRange(shorterSelection, { suitability: '未发布的评审条件' });
    const draftRange = await rangeRecord();
    expect(draftRange).not.toHaveProperty('selection');
    expect(draftRange).not.toHaveProperty('sourcePin.location');
    expect(await rangeRecord('e1')).toMatchObject({ selection: { startMs: 101 }, sourcePin: { location: { timeMs: 101 } } });
    await approveRange(shorterSelection, '短区间当前理由');
    const shorterRecord = await rangeRecord();
    expect(shorterRecord).toMatchObject({ selection: shorterSelection,
      approval: { note: '短区间当前理由' },
      approvalHistory: [{ outcome: 'superseded' }, { outcome: 'withdrawn' }, { outcome: 'source-replaced' }] });
    for (const entry of shorterRecord.approvalHistory!) expect(entry).not.toHaveProperty('note');

    await data({ action: 'withdraw-approval', resourceRecordId: rangeRecordId });
    const withdrawnRecord = await rangeRecord();
    expect(withdrawnRecord).toMatchObject({ suitability: '', selection: { startMs: shorterSelection.startMs, eventId: chosen.eventId } });
    expect(withdrawnRecord.selection).not.toHaveProperty('comparisonId');

    const legacyId = 'legacy-approved-action';
    await data({ action: 'save-resource', resource: { ...resource, id: legacyId, selection: undefined } });
    for (const note of ['旧审阅理由', '当前审阅理由']) {
      await data({ action: 'approve-resource', resourceRecordId: legacyId,
        approval: { director: 'Director', scope: { kind: 'series' }, note } });
    }
    const legacyRecord = async () => ((await data({ action: 'query', resourceRecordId: legacyId })).resources as
      { approval?: object; approvalHistory?: object[] }[])[0]!;
    expect(await legacyRecord()).toMatchObject({ approval: { note: '当前审阅理由' },
      approvalHistory: [{ note: '旧审阅理由', outcome: 'superseded' }] });
    await rename(root, unavailableRoot);
    try {
      const hidden = await legacyRecord();
      expect(hidden).toMatchObject({ approval: { scope: { kind: 'series' } },
        approvalHistory: [{ scope: { kind: 'series' }, outcome: 'superseded' }] });
      expect(hidden.approval).not.toHaveProperty('note');
      expect(hidden.approvalHistory?.[0]).not.toHaveProperty('note');
    } finally {
      await rename(unavailableRoot, root);
    }
    await data({ action: 'withdraw-approval', resourceRecordId: legacyId });
    const inactiveHistory = await legacyRecord();
    expect(inactiveHistory.approvalHistory).toEqual([
      expect.objectContaining({ outcome: 'superseded' }),
      expect.objectContaining({ outcome: 'withdrawn', director: 'Director' }),
    ]);
    expect(inactiveHistory.approvalHistory?.[0]).not.toHaveProperty('note');
    expect(inactiveHistory.approvalHistory?.[1]).not.toHaveProperty('note');

  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it('selects exact scoped habits in story time, preserving other shots and reopening the same saved source', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-habits-'));
  try {
    const projects = new ProjectService();
    const root = path.join(folder, 'source.pandastage');
    const { actor, actionId, event, staged } = await stagePerformance(projects, root);
    const otherRoot = path.join(folder, 'other.pandastage');
    const other = await stagePerformance(projects, otherRoot);
    const unplaced = Array.from({length: 25}, (_, index) => ({ ...other.actor, id: randomUUID(), name: '未出镜角色' + index, defaultVoiceProfileId: randomUUID(), actions: [] }));
    const secondLayer = { ...other.staged.shots[0]!.layers.find(row => row.id === IDS.layerChar)!, id: randomUUID(), name: '同角色的第二次出场' };
    other.staged = ProjectSchema.parse({ ...other.staged, characters: [...other.staged.characters, ...unplaced],
      voiceProfiles: [...other.staged.voiceProfiles, ...unplaced.map(actor => ({
        ...other.staged.voiceProfiles[0]!, id: actor.defaultVoiceProfileId, characterId: actor.id,
      }))],
      shots: other.staged.shots.map(shot => shot.id === IDS.shot ? { ...shot, layers: [...shot.layers, secondLayer] } : shot) });
    await projects.save(otherRoot, other.staged);
    const userData = path.join(folder, 'app');
    let series = createDesktopAutomationSeries({ userData });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 'habits', ...command });
    const data = async (command: Spec) => {
      const result = await send(command);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    await data({ action: 'link-episode', episode: { episodeId: 'first', projectId: staged.id, projectRoot: root,
      label: '第一集', productionOrder: 1, story: { start: 0, end: 100 } } });
    await data({ action: 'link-episode', episode: { episodeId: 'second', projectId: other.staged.id, projectRoot: otherRoot,
      label: '第二集', productionOrder: 2, story: { start: 100, end: 200 } } });
    // More than 24 known actors before the actual cast; only one bound
    // identity is actually present, even though it has two appearances.
    for (const [index, decoy] of unplaced.entries())
      await data({ action: 'bind', binding: { episodeId: 'second', identityId: 'decoy-' + index,
        kind: 'character', label: decoy.name, objectId: decoy.id } });
    for (const [ep, id] of [['first', actor.id], ['second', other.actor.id]] as const)
      await data({ action: 'bind', binding: { episodeId: ep, identityId: 'hero', kind: 'character', label: '主角', objectId: id } });
    const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 300 };
    await data({ action: 'save-resource', resource: { id: 'habit-source', episodeId: 'first', resourceId: actionId,
      kind: 'character-action', status: 'unused-candidate', recordedBy: 'Director', suitability: '抱臂', selection } });
    const proof = await data({ action: 'review-performance', resourceRecordId: 'habit-source' });
    type Scope = import('../../src/shared/desktop-automation-series-api').SeriesHabitScope;
    const make = (target: Scope['target'], start: number, end: number): Scope => ({ kind: 'habit', key: 'rest-hands', target, story: { start, end } });
    const approve = (scope: Scope, note: string, usage: 'example'|'counterexample' = 'example') => data({
      action: 'approve-resource', resourceRecordId: 'habit-source', expectedDefinitionHash: proof.definitionHash as string,
      expectedPerformanceHash: proof.performanceHash as string, approval: { director: 'Director', scope, note,
        performance: { ...selection, reasonAuthor: 'Director', conditions: '具体故事条件', usage } },
    });
    await approve(make({ kind: 'series' }, 0, 200), '通用');
    await approve(make({ kind: 'character', identityId: 'hero' }, 0, 120), '旧习惯：抱臂');
    await approve(make({ kind: 'character', identityId: 'hero' }, 120, 200), '新习惯：垂手');
    await approve(make({ kind: 'work', episodeId: 'first' }, 0, 100), '本集');
    const exception = make({ kind: 'shot', episodeId: 'first', shotId: IDS.shot }, 0, 100);
    await approve(exception, '拿蛋糕', 'counterexample');
    const query = (episodeId: string, storyTime: number) => data({ action: 'query', episodeId, openingShotId: IDS.shot,
      storyTime, habitKey: 'rest-hands', recommendResources: true });
    expect(await query('first', 50)).toMatchObject({ recommendations: [], habit: { status: 'exception',
      candidates: [{ approval: { note: '拿蛋糕' } }], yielded: expect.arrayContaining([
        expect.objectContaining({ recommendation: expect.objectContaining({ approval: expect.objectContaining({ note: '旧习惯：抱臂' }) }) }),
      ]) } });
    expect(await query('second', 120)).toMatchObject({ habit: { status: 'recommended', candidates: [{ approval: { note: '新习惯：垂手' } }] } });
    const firstBytes = await readFile(path.join(root, 'project.json'));
    const otherBytes = await readFile(path.join(otherRoot, 'project.json'));
    const editorScope = { projectRoot: otherRoot, projectId: other.staged.id, revision: 3, openInstanceId: 9, episodeId: 'second' };
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => ({
      project: other.staged, revision: 3, openInstanceId: 9, dirty: false,
    }) });
    expect(await query('second', 119)).toMatchObject({ habit: { status: 'recommended', candidates: [{ approval: { note: '旧习惯：抱臂' } }] } });
    const workbench = WorkbenchPerformanceRequestSchema.parse({ editor: editorScope, command: {
      name: 'series.continuity', seriesId: 'habits', action: 'query', episodeId: 'second',
      openingShotId: IDS.shot, storyTime: 119, habitKey: 'rest-hands', recommendResources: true,
    } });
    expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: {
      habit: { status: 'recommended', candidates: [{ approval: { note: '旧习惯：抱臂' } }] },
    } });
    let liveRevision = 3;
    let changed = false;
    const queryLive = () => data({ action: 'query', episodeId: 'second', openingShotId: IDS.shot,
      storyTime: 119, habitKey: 'rest-hands',
      openingSession: { sessionId: randomUUID(), projectId: other.staged.id, instanceId: 9, expectedRevision: 3 } });
    // Source reads can yield while the user's editor or saved opening changes.
    // A same-byte rewrite still changes the exact pinned opening file version.
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => ({
      project: other.staged, revision: liveRevision, openInstanceId: 9, dirty: false,
    }), projectService: { openReadOnly: async rootPath => {
      if (!changed && rootPath === await realpath(root)) {
        changed = true;
        await writeFile(path.join(otherRoot, 'project.json'), otherBytes);
      }
      return projects.openReadOnly(rootPath);
    } } });
    expect(await queryLive()).toMatchObject({ habit: { status: 'opening-unverified', candidates: [] } });
    expect(changed).toBe(true);
    changed = false;
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => ({
      project: other.staged, revision: liveRevision, openInstanceId: 9, dirty: false,
    }), projectService: { openReadOnly: async rootPath => {
      if (!changed && rootPath === await realpath(root)) { changed = true; liveRevision++; }
      return projects.openReadOnly(rootPath);
    } } });
    expect(await queryLive()).toMatchObject({ habit: { status: 'opening-unverified', candidates: [] } });
    expect(changed).toBe(true);
    series = createDesktopAutomationSeries({ userData });
    await data({ action: 'withdraw-approval', resourceRecordId: 'habit-source', approvalScope: exception, performanceUsage: 'counterexample' });
    expect(await query('first', 50)).toMatchObject({ habit: { status: 'recommended', candidates: [{ approval: { note: '本集' } }] } });
    expect(await readFile(path.join(root, 'project.json'))).toEqual(firstBytes);
    expect(await readFile(path.join(otherRoot, 'project.json'))).toEqual(otherBytes);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('keeps suggestion conjectures inert, approves only reviewed local scope, explicitly activates and withdraws the same native habit', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-style-decisions-'));
  try {
    const projects = new ProjectService();
    const userData = path.join(folder, 'app');
    const stages = await Promise.all(['one','two','rush','counter','target','another'].map(async (id, index) => {
      const root = path.join(folder, id + '.pandastage');
      const stage = await stagePerformance(projects, root);
      return { ...stage, id, root, productionOrder: index + 1, bytes: await readFile(path.join(root, 'project.json')) };
    }));
    const target = stages[4]!, editor = { project: target.staged, revision: 2, openInstanceId: 8, dirty: false };
    const editorScope = { projectRoot: target.root, projectId: target.staged.id, revision: 2, openInstanceId: 8, episodeId: target.id };
    const session = () => createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => editor });
    let series = session();
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 'choices', ...command });
    const data = async (command: Spec) => {
      const result = await send(command);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    for (const stage of stages) {
      await data({ action: 'link-episode', episode: { episodeId: stage.id, projectId: stage.staged.id, projectRoot: stage.root,
        label: stage.id, productionOrder: stage.productionOrder, story: { start: 0, end: 500 } } });
    }
    for (const stage of stages.slice(0, 4)) {
      const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: stage.event.id, startMs: 100, endMs: 300 };
      await data({ action: 'save-resource', resource: { id: stage.id, episodeId: stage.id, resourceId: stage.actionId,
        kind: 'character-action', status: 'unused-candidate', recordedBy: '导演', suitability: '停顿', selection } });
      const proof = await data({ action: 'review-performance', resourceRecordId: stage.id });
      await data({ action: 'approve-resource', resourceRecordId: stage.id, expectedDefinitionHash: proof.definitionHash as string,
        expectedPerformanceHash: proof.performanceHash as string, approval: { director: '导演', scope: { kind: 'style', label: '慢揭晓' },
          note: '原始理由 ' + stage.id, performance: { ...selection, reasonAuthor: stage.id === 'rush' ? '代拟者' : '导演',
            conditions: '普通戏', usage: stage.id === 'counter' ? 'counterexample' : 'example',
            styleChoice: { purpose: '揭晓', motive: stage.id === 'rush' ? 'constraint' : 'intentional' } } } });
    }
    const lookup = async () => {
      const result = await data({ action: 'query', episodeId: 'target', recommendResources: true, recommendationStyle: '慢揭晓' });
      return (result.styleSuggestions as SeriesStyleSuggestion[])[0]!;
    };
    const opening = (episodeId: string) => data({ action: 'query', episodeId, openingShotId: IDS.shot,
      storyTime: 100, habitKey: '揭晓停顿', recommendResources: true });
    const first = await lookup();
    expect(first.examples.map(row => row.resourceRecordId)).toEqual(['one','two']);
    expect(first.constraints.map(row => row.resourceRecordId)).toEqual(['rush']);
    expect(first.counterexamples.map(row => row.resourceRecordId)).toEqual(['counter']);
    expect(await opening('target')).toMatchObject({ habit: { status: 'no-applicable', candidates: [] } });
    const draft = { action: 'decide-style-suggestion' as const, episodeId: 'target', recommendationStyle: '慢揭晓',
      reviewToken: first.reviewToken, director: '导演本人', method: '等半拍再揭晓' };
    const workbench = WorkbenchPerformanceRequestSchema.parse({ editor: editorScope, command: {
      name: 'series.continuity', seriesId: 'choices', ...draft, decision: 'hold',
    } });
    const continuityFile = path.join(userData, 'creative-studio-continuity.json');
    const continuityBefore = await readFile(continuityFile);
    const handle = await open(continuityFile, 'r');
    const prototype = Object.getPrototypeOf(handle) as { sync: (this: typeof handle) => Promise<void> };
    const sync = prototype.sync;
    await handle.close();
    const atSync = async (change: () => void | Promise<void>) => {
      let gated = 0;
      const gate = vi.spyOn(prototype, 'sync').mockImplementation(async function (this: typeof handle) {
        await sync.call(this);
        const pending = (await readdir(userData)).filter(name => name.startsWith('.continuity-') && name.endsWith('.tmp'));
        if (pending.length !== 1) return;
        const [temporary, current] = await Promise.all([
          stat(path.join(userData, pending[0]!), { bigint: true }), this.stat({ bigint: true }),
        ]);
        if (temporary.dev !== current.dev || temporary.ino !== current.ino) return;
        gated++;
        await change();
      });
      try {
        expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: false });
        expect(gated).toBe(1);
        expect(await readFile(continuityFile)).toEqual(continuityBefore);
      } finally { gate.mockRestore(); }
    };
    const source = stages[0]!;
    await atSync(() => writeFile(path.join(source.root, 'project.json'), source.bytes));
    await atSync(() => writeFile(path.join(target.root, 'project.json'), target.bytes));
    await atSync(() => { editor.openInstanceId++; });
    editor.openInstanceId = editorScope.openInstanceId;
    expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: { status: 'held' } });
    series = session();
    const held = await lookup();
    expect(held.disposition).toMatchObject({ state: 'held', method: '等半拍再揭晓' });
    expect(await opening('target')).toMatchObject({ habit: { status: 'no-applicable', candidates: [] } });
    expect(await send({ ...draft, decision: 'hold' })).toMatchObject({ ok: false });
    const scope = { kind: 'habit' as const, key: '揭晓停顿', story: { start: 0, end: 500 },
      target: { kind: 'work' as const, episodeId: 'target' } };
    const local = { ...draft, expectedDispositionHash: held.dispositionHash, decision: 'local-approve' as const,
      representativeResourceId: 'one', habitScope: scope };
    expect(await send({ ...local, representativeResourceId: 'rush' })).toMatchObject({ ok: false });
    expect(await send({ ...local, habitScope: { ...scope, target: {kind:'work', episodeId:'another'} } })).toMatchObject({ ok: false });
    expect(await send(local)).toMatchObject({ ok: true, data: { status: 'local-approved' } });
    expect(await opening('target')).toMatchObject({ habit: { status: 'recommended', candidates: [{ approval: { note: '等半拍再揭晓' } }] } });
    expect(await opening('another')).toMatchObject({ habit: { status: 'no-applicable' } });
    const approved = await lookup();
    expect(approved.disposition).toMatchObject({ state: 'local-approved', examples: [{reason:'原始理由 one'}, {reason:'原始理由 two'}] });
    expect(await send({ ...draft, expectedDispositionHash: approved.dispositionHash, decision: 'activate',
      representativeResourceId: 'one', habitScope: { ...scope, target: {kind:'series'} } })).toMatchObject({ ok: true, data: { status:'activated' } });
    expect(await opening('another')).toMatchObject({ habit: { status:'recommended', candidates: [{approval:{note:'等半拍再揭晓'}}] } });
    const another = stages[5]!;
    const priorShots = (await projects.openReadOnly(another.root)).project.shots;
    const nextWork = new ShotService().create((await projects.openReadOnly(another.root)).project,
      { name: '明确认可后新开镜头', durationMs: 900 });
    await projects.save(another.root, nextWork);
    const newShot = nextWork.shots.at(-1)!;
    series = session();
    expect(await data({ action: 'query', episodeId: another.id, openingShotId: newShot.id, storyTime: 100, habitKey: '揭晓停顿' }))
      .toMatchObject({ habit: { status: 'recommended', candidates: [{ approval: { note:'等半拍再揭晓' } }] } });
    expect(await opening('target')).toMatchObject({ habit: { status:'recommended', candidates: [{approval:{scope:{target:{kind:'series'}}}}] } });
    const activated = await lookup();
    expect(activated.disposition?.state).toBe('activated');
    expect(await send({ action:'withdraw-style-decision', episodeId:'target', decisionKey: activated.disposition!.key,
      expectedReviewToken: activated.reviewToken, expectedDispositionHash: activated.dispositionHash! })).toMatchObject({ ok: true });
    expect(await opening('another')).toMatchObject({ habit: { status:'no-applicable' } });
    expect(await data({ action: 'query', episodeId: another.id, openingShotId: newShot.id, storyTime: 100, habitKey: '揭晓停顿' }))
      .toMatchObject({ habit: { status: 'no-applicable' } });
    expect(await lookup()).toBeUndefined();
    expect((await projects.openReadOnly(another.root)).project.shots.slice(0, priorShots.length)).toEqual(priorShots);
    expect((await projects.openReadOnly(another.root)).project.shots).toEqual(nextWork.shots);
    for (const stage of stages.filter(stage => stage !== another)) expect(await readFile(path.join(stage.root, 'project.json'))).toEqual(stage.bytes);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('relinks retained approved prose to exact new positive and counter evidence without reviving borrowing or modifying saved projects', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-relink-method-'));
  try {
    const projects = new ProjectService(), userData = path.join(folder,'app');
    const stages = await Promise.all(['old','positive','counter','alternate','target'].map(async (id, index) => {
      const root=path.join(folder,id+'.pandastage'), stage=await stagePerformance(projects,root);
      for(const asset of stage.staged.assets) await writeFile(path.join(root,asset.relativePath),stage.image);
      return {...stage,id,root,order:index+1,bytes:await readFile(path.join(root,'project.json'))};
    }));
    const target=stages[4]!, live={project:target.staged,revision:3,openInstanceId:4,dirty:false};
    const session=()=>createDesktopAutomationSeries({userData,readLiveOpeningSnapshot:()=>live});
    let series=session();
    const send=(command:Spec)=>series({name:'series.continuity',seriesId:'method',...command});
    const data=async(command:Spec)=>{const result=await send(command);if(!result.ok)throw Error(result.message);return result.data;};
    const scope={kind:'series' as const};
    for(const stage of stages){await data({action:'link-episode',episode:{episodeId:stage.id,projectId:stage.staged.id,projectRoot:stage.root,label:stage.id,productionOrder:stage.order,story:{start:0,end:500}}});}
    for(const stage of stages.slice(0,4)){
      const selection={shotId:IDS.shot,layerId:IDS.layerChar,eventId:stage.event.id,startMs:100,endMs:300};
      await data({action:'save-resource',resource:{id:stage.id,episodeId:stage.id,resourceId:stage.actionId,kind:'character-action',status:'unused-candidate',recordedBy:'导演',suitability:'停顿',selection}});
      const proof=await data({action:'review-performance',resourceRecordId:stage.id});
      await data({action:'approve-resource',resourceRecordId:stage.id,expectedDefinitionHash:proof.definitionHash as string,expectedPerformanceHash:proof.performanceHash as string,
        approval:{director:'导演',scope,note:stage.id==='old'?'保留揭晓停顿':stage.id+'的独立原理由',performance:{...selection,reasonAuthor:'导演',conditions:stage.id==='counter'?'急事不适用':'普通戏',usage:stage.id==='counter'?'counterexample':'example'},
          ...(stage.id==='old'&&{retainMethodText:true as const})}});
    }
    await rename(stages[0]!.root,path.join(folder,'missing-old.pandastage'));
    const query=await data({action:'query',episodeId:'target',recommendResources:true,includeMethodReferences:true});
    const method=(query.retainedMethods as {methodRef:string}[])[0]!;
    expect(query.retainedMethods).toMatchObject([{text:'保留揭晓停顿',sourceEvidence:'unavailable',methodRef:expect.any(String)}]);
    const base={episodeId:'target',resourceRecordId:'old',methodRef:method.methodRef};
    const pick={...base,positiveId:'positive',counterexampleId:'counter'};
    const inspect=()=>data({...base,action:'inspect-method-evidence'});
    expect(await inspect()).toMatchObject({status:'unlinked'});
    expect(await data({...pick,action:'preview-method-evidence',counterexampleId:'alternate'})).toMatchObject({status:'blocked'});
    const preview=await data({...pick,action:'preview-method-evidence'});
    expect(preview).toMatchObject({status:'review-ready',text:'保留揭晓停顿',evidence:[{status:'verified',conditions:'普通戏'},{status:'verified',conditions:'急事不适用'}]});
    expect(await inspect()).toMatchObject({status:'unlinked'});
    const confirm={...pick,action:'confirm-method-evidence' as const,expectedToken:preview.token as string,director:'作者亲自确认'};
    const editorScope={projectRoot:target.root,projectId:target.staged.id,revision:live.revision,openInstanceId:live.openInstanceId,episodeId:'target'};
    const workbench=WorkbenchPerformanceRequestSchema.parse({editor:editorScope,command:{name:'series.continuity',seriesId:'method',...confirm}});
    const commitWorkbench=()=>series(workbench.command,workbench.editor);
    expect(await series({name:'series.continuity',seriesId:'method',...confirm,episodeId:'old'},workbench.editor)).toMatchObject({ok:false});
    const positive=stages[1]!, mediaFile=path.join(positive.root,positive.staged.assets.find(asset=>asset.id===IDS.assetChar)!.relativePath);
    const originalMedia=await readFile(mediaFile);
    await rm(mediaFile);
    expect(await data(confirm)).toMatchObject({status:'blocked'});
    expect(await inspect()).toMatchObject({status:'unlinked'});
    await writeFile(mediaFile,originalMedia);
    const continuity=path.join(userData,'creative-studio-continuity.json'), priorBytes=await readFile(continuity);
    const handle=await open(continuity,'r'), prototype=Object.getPrototypeOf(handle) as {sync:(this:typeof handle)=>Promise<void>}, sync=prototype.sync;
    await handle.close();
    let gated=0;
    const gate=vi.spyOn(prototype,'sync').mockImplementation(async function(this:typeof handle){
      await sync.call(this);
      const files=(await readdir(userData)).filter(name=>name.startsWith('.continuity-')&&name.endsWith('.tmp'));
      if(files.length!==1)return;
      const [pending,current]=await Promise.all([stat(path.join(userData,files[0]!),{bigint:true}),this.stat({bigint:true})]);
      if(pending.dev===current.dev&&pending.ino===current.ino){gated++;await rm(mediaFile);}
    });
    try{expect(await commitWorkbench()).toMatchObject({ok:false});expect(gated).toBe(1);expect(await readFile(continuity)).toEqual(priorBytes);}finally{gate.mockRestore();await writeFile(mediaFile,originalMedia);}
    expect(await commitWorkbench()).toMatchObject({ok:true,data:{status:'linked',affectsSavedProjects:false}});
    series=session();
    expect(await inspect()).toMatchObject({status:'linked',confirmedBy:'作者亲自确认',text:'保留揭晓停顿',evidence:[{status:'verified'},{status:'verified'}]});
    const searched=await data({action:'search-performances',episodeId:'target',terms:['counter'],performanceUsage:'counterexample'});
    expect(searched.rows).toHaveLength(1);
    expect((searched.rows as SeriesPerformanceSearchRow[]).every(row=>!row.source?.borrowOccurrence)).toBe(true);
    await data({action:'withdraw-approval',resourceRecordId:'positive',approvalScope:scope,performanceUsage:'example'});
    const withdrawn=await inspect();
    expect(withdrawn).toMatchObject({status:'linked',evidence:[{status:'withdrawn'}, {status:'verified'}]});
    expect(JSON.stringify(withdrawn)).not.toContain('positive的独立原理由');
    const alternate=await data({...pick,positiveId:'alternate',action:'preview-method-evidence'});
    expect(alternate).toMatchObject({status:'review-ready',previous:['positive','counter']});
    expect(await data({...confirm,positiveId:'alternate',expectedToken:alternate.token as string})).toMatchObject({status:'linked'});
    await data({action:'withdraw-approval',resourceRecordId:'old',approvalScope:scope,performanceUsage:'example'});
    expect(await inspect()).toMatchObject({status:'linked',text:'保留揭晓停顿'});
    const removal=await data({action:'preview-performance-removal',resourceRecordId:'old'});
    await data({action:'clear-performance-history',resourceRecordId:'old',expectedHistoryHash:removal.historyHash as string});
    expect(await send({...base,action:'inspect-method-evidence'})).toMatchObject({ok:false});
    expect(await data({action:'query',episodeId:'target',recommendResources:true})).toMatchObject({retainedMethods:[]});
    expect((await readFile(continuity,'utf8')).includes(method.methodRef)).toBe(false);
    for(const stage of stages.slice(1))expect(await readFile(path.join(stage.root,'project.json'))).toEqual(stage.bytes);
    expect(await readFile(path.join(folder,'missing-old.pandastage','project.json'))).toEqual(stages[0]!.bytes);
  }finally{await rm(folder,{recursive:true,force:true});}
});

it('does not treat a legacy dependency without an approved content digest as an exact handoff, even after same-path byte replacement', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-handoff-historical-digest-'));
  try {
    const projects = new ProjectService();
    const hashedRoot = path.join(folder, 'hashed.pandastage'), legacyRoot = path.join(folder, 'legacy.pandastage'), targetRoot = path.join(folder, 'target.pandastage');
    const hashed = await stagePerformance(projects, hashedRoot), legacy = await stagePerformance(projects, legacyRoot);
    const legacyProject = ProjectSchema.parse({ ...legacy.staged, assets: legacy.staged.assets.map(asset => asset.id === IDS.assetChar
      ? { ...asset, sha256: undefined } : asset) });
    await projects.save(legacyRoot, legacyProject);
    const target = await projects.create(targetRoot, { name: '接收分集' });
    const receiver = ProjectSchema.parse({ ...hashed.staged, id: target.project.id });
    await projects.save(targetRoot, receiver);
    for (const [root, fixture] of [[hashedRoot, hashed], [legacyRoot, legacy]] as const) {
      await mkdir(path.join(root, 'assets'), { recursive: true });
      for (const asset of fixture.staged.assets) await writeFile(path.join(root, asset.relativePath), fixture.image);
    }
    const selectFlashback = vi.fn(async () => { throw Error('Unverified handoff must not open an import source'); });
    const series = createDesktopAutomationSeries({ userData: path.join(folder, 'app'),
      readLiveOpeningSnapshot: () => ({ project: receiver, revision: 1, openInstanceId: 7, dirty: false }), selectFlashback });
    const data = async (command: Spec) => {
      const result = await series({ name: 'series.continuity', seriesId: 'series', ...command });
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    for (const [index, episodeId, projectRoot, projectId, actorId] of [
      [1, 'hashed', hashedRoot, hashed.staged.id, hashed.actor.id], [2, 'legacy', legacyRoot, legacy.staged.id, legacy.actor.id],
      [3, 'target', targetRoot, receiver.id, hashed.actor.id],
    ] as const) {
      await data({ action: 'link-episode', episode: { episodeId, projectRoot, projectId, productionOrder: index, label: episodeId, story: { start: index * 1000, end: (index + 1) * 1000 } } });
      await data({ action: 'bind', binding: { episodeId, identityId: 'same-actor', objectId: actorId, label: '同一角色', kind: 'character' } });
    }
    const packets = [];
    for (const [episodeId, fixture] of [['hashed', hashed], ['legacy', legacy]] as const) {
      const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: fixture.event.id, startMs: 100, endMs: 300 };
      await data({ action: 'save-resource', resource: { id: episodeId, episodeId, kind: 'character-action', resourceId: fixture.actionId,
        status: 'unused-candidate', recordedBy: 'Editor', suitability: '开门', selection } });
      const proof = await data({ action: 'review-performance', resourceRecordId: episodeId });
      await data({ action: 'approve-resource', resourceRecordId: episodeId, expectedDefinitionHash: String(proof.definitionHash), expectedPerformanceHash: String(proof.performanceHash),
        approval: { scope: { kind: 'series' }, director: 'Director', note: '只用于交接', performance: { ...selection,
          reasonAuthor: 'Director', purpose: '开门', conditions: '正常', comparisonId: 'same', usage: 'example' } } });
      const prepared = await data({ action: 'prepare-performance-handoff', episodeId, resourceRecordIds: [episodeId], shareMetadata: true });
      packets.push(SeriesPerformanceHandoffPacketSchema.parse(prepared.packet));
    }
    const packet = { ...packets[0]!, performances: packets.flatMap(item => item.performances) };
    const legacyFile = path.join(legacyRoot, legacyProject.assets.find(asset => asset.id === IDS.assetChar)!.relativePath);
    const projectFile = path.join(legacyRoot, 'project.json'), originalJson = await readFile(projectFile);
    expect((await projects.openReadOnly(legacyRoot)).project.assets.find(asset => asset.id === IDS.assetChar)?.sha256).toBeUndefined();
    const verify = async () => expect(await data({ action: 'preview-performance-handoff', episodeId: 'target', packet })).toMatchObject({
      rows: [{ status: 'mapping-ready', resourceRecordId: 'hashed' }, { status: 'unverified-media', mediaIssues: [{ assetId: IDS.assetChar, health: 'unavailable', reasonCode: 'missing-historical-digest' }] }],
      wroteProject: false,
    });
    await verify();
    await writeFile(legacyFile, legacy.image.replace('rect', 'circle'));
    await verify();
    const ref = packet.performances[1]!;
    const search = await data({ action: 'search-performances', episodeId: 'target', terms: ['开门'] });
    const occurrence = (search.rows as SeriesPerformanceSearchRow[]).find(row => row.resourceRecordId === 'legacy')?.source?.borrowOccurrence;
    expect(occurrence).toBeDefined();
    expect(await series({ name: 'series.continuity', seriesId: 'series', action: 'prepare-flashback', episodeId: 'target',
      occurrence: occurrence!, currentCharacterId: hashed.actor.id, handoffReference: ref })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(selectFlashback).not.toHaveBeenCalled();
    expect(await readFile(projectFile)).toEqual(originalJson);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('searches every fully authorized dialogue in a saved range and retains late joint matches within the bounded evidence page', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-late-dialogue-'));
  try {
    const projects = new ProjectService(), root = path.join(folder, 'source.pandastage'), targetRoot = path.join(folder, 'target.pandastage');
    const { actionId, event, staged } = await stagePerformance(projects, root);
    const target = await projects.create(targetRoot, { name: '接收分集' });
    const shot = staged.shots[0]!;
    const line = (text: string, startMs: number, endMs: number) => ({ id: randomUUID(), text, startMs, endMs,
      speakerType: 'narrator' as const, subtitleStyleId: shot.defaultSubtitleStyleId });
    const dialogues = [line('不可泄露的半句之前', 95, 105),
      ...Array.from({ length: 24 }, (_, index) => line('共有证据甲' + index, 110 + index * 7, 115 + index * 7)),
      line('唯一深处台词乙', 300, 308), line('另一个晚到的台词乙', 310, 318),
      line('不可泄露的半句之后', 390, 410)];
    await projects.save(root, ProjectSchema.parse({ ...staged, shots: [{ ...shot, dialogues }] }));
    const series = createDesktopAutomationSeries({ userData: path.join(folder, 'app') });
    const data = async (command: Spec) => {
      const result = await series({ name: 'series.continuity', seriesId: 'series', ...command });
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    await data({ action: 'link-episode', episode: { episodeId: 'source', projectRoot: root, projectId: staged.id, productionOrder: 1,
      label: '原分集', story: { start: 0, end: 1000 } } });
    await data({ action: 'link-episode', episode: { episodeId: 'target', projectRoot: targetRoot, projectId: target.project.id, productionOrder: 2,
      label: '新分集', story: { start: 1000, end: 2000 } } });
    const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 400 };
    await data({ action: 'save-resource', resource: { id: 'dialogue-range', episodeId: 'source', kind: 'character-action', resourceId: actionId,
      status: 'unused-candidate', recordedBy: 'Editor', suitability: '开门', selection } });
    const review = await data({ action: 'review-performance', resourceRecordId: 'dialogue-range' });
    await data({ action: 'approve-resource', resourceRecordId: 'dialogue-range', expectedDefinitionHash: String(review.definitionHash),
      expectedPerformanceHash: String(review.performanceHash), expectedSceneContextHash: String(review.sceneContextHash),
      approval: { scope: { kind: 'series' }, director: 'Director', note: '导演理由丙', performance: { ...selection,
        reasonAuthor: 'Director', purpose: '开门', conditions: '正常', comparisonId: 'scope', usage: 'example' } } });
    const sourceJson = await readFile(path.join(root, 'project.json'));
    const result = await data({ action: 'search-performances', episodeId: 'target', terms: ['共有证据甲', '唯一深处台词乙', '导演理由丙'] });
    const rows = result.rows as SeriesPerformanceSearchRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: '导演理由丙', source: { dialogueEvidenceOmitted: 2,
      dialogueEvidence: expect.arrayContaining([{ text: '唯一深处台词乙', startMs: 300, endMs: 308 }]) } });
    expect(rows[0]!.source?.dialogueEvidence).toHaveLength(24);
    expect(JSON.stringify(rows)).not.toContain('不可泄露的半句');
    expect(await data({ action: 'search-performances', episodeId: 'target', terms: ['不可泄露的半句'] })).toMatchObject({ rows: [] });
    expect(await readFile(path.join(root, 'project.json'))).toEqual(sourceJson);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('keeps historical style decisions retractable while revoked and excluded example details obey current authorization', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-style-history-scope-'));
  try {
    const projects = new ProjectService();
    const stages = await Promise.all(['a', 'b', 'c', 'd', 'target'].map(async (episodeId, index) => {
      const root = path.join(folder, episodeId + '.pandastage'), stage = await stagePerformance(projects, root);
      return { ...stage, episodeId, root, index };
    }));
    const userData = path.join(folder, 'app');
    let series = createDesktopAutomationSeries({ userData });
    const data = async (command: Spec) => {
      const result = await series({ name: 'series.continuity', seriesId: 'series', ...command });
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    for (const stage of stages) await data({ action: 'link-episode', episode: { episodeId: stage.episodeId, projectRoot: stage.root,
      projectId: stage.staged.id, productionOrder: stage.index + 1, label: stage.episodeId, story: { start: 0, end: 500 } } });
    const scope = { kind: 'style' as const, label: '同一风格' };
    for (const stage of stages.slice(0, 4)) {
      const id = stage.episodeId, selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: stage.event.id, startMs: 100, endMs: 300 };
      await data({ action: 'save-resource', resource: { id, episodeId: id, resourceId: stage.actionId, kind: 'character-action',
        recordedBy: '记录者', status: 'unused-candidate', suitability: '慢下来', selection } });
      const review = await data({ action: 'review-performance', resourceRecordId: id });
      await data({ action: 'approve-resource', resourceRecordId: id, expectedDefinitionHash: String(review.definitionHash), expectedPerformanceHash: String(review.performanceHash),
        approval: { scope, director: '导演', note: '例片私有理由-' + id, ...(id === 'b' ? { retainMethodText: true as const } : {}),
          performance: { ...selection, reasonAuthor: '私人署名-' + id, conditions: '普通戏', usage: 'example', styleChoice: { purpose: '揭晓', motive: 'intentional' } } } });
    }
    const query = () => data({ action: 'query', episodeId: 'target', recommendResources: true, recommendationStyle: scope.label });
    const first = (await query()).styleSuggestions as SeriesStyleSuggestion[];
    expect(first[0]?.examples).toHaveLength(4);
    const habitScope = { kind: 'habit' as const, key: '本人习惯', story: { start: 0, end: 500 }, target: { kind: 'series' as const } };
    await data({ action: 'decide-style-suggestion', episodeId: 'target', recommendationStyle: scope.label, reviewToken: first[0]!.reviewToken,
      director: '接收导演', method: '本人确认的手法', decision: 'activate', representativeResourceId: 'a', habitScope });
    const initial = await query();
    expect(initial.styleDecisions).toMatchObject([{ state: 'activated', hadHabit: true, habit: { resourceRecordId: 'a' }, examples: [{ reason: '例片私有理由-a' }, { reason: '例片私有理由-b' }, { reason: '例片私有理由-c' }, { reason: '例片私有理由-d' }] }]);
    // One combined recommendation/habit read builds all the presentation
    // branches before the later habit proof. Withdraw on that last read:
    // neither style history nor any previously built recommendation branch
    // can return the earlier authorization.
    const extra = stages[3]!;
    const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: extra.event.id, startMs: 100, endMs: 300 };
    const proof = await data({ action: 'review-performance', resourceRecordId: 'd' });
    await data({ action: 'approve-resource', resourceRecordId: 'd', expectedDefinitionHash: String(proof.definitionHash),
      expectedPerformanceHash: String(proof.performanceHash), approval: { scope, director: '导演', note: '反例私有理由',
        performance: { ...selection, reasonAuthor: '私人署名-d', conditions: '普通戏', usage: 'counterexample' } } });
    await data({ action: 'exclude-resource', resourceRecordId: 'c', scope: { kind: 'work', episodeId: 'target' }, excluded: true });
    const combined: Spec = { action: 'query', episodeId: 'target', openingShotId: IDS.shot, storyTime: 100, habitKey: '本人习惯',
      recommendResources: true, recommendationIntent: 'stable', recommendationStyle: scope.label, resourceRecordId: 'a' };
    const present = await data(combined);
    expect(present).toMatchObject({ resources: expect.arrayContaining([expect.objectContaining({ id: 'a' })]),
      recommendations: expect.arrayContaining([expect.objectContaining({ resourceRecordId: 'a', approval: expect.objectContaining({ note: '例片私有理由-a' }) })]),
      retainedMethods: expect.arrayContaining([expect.objectContaining({ resourceRecordId: 'b' })]),
      counterexamples: expect.arrayContaining([expect.objectContaining({ resourceRecordId: 'd' })]),
      excludedRecommendations: expect.arrayContaining([expect.objectContaining({ resourceRecordId: 'c' })]),
      styleSuggestions: expect.arrayContaining([expect.objectContaining({ examples: expect.arrayContaining([
        expect.objectContaining({ resourceRecordId: 'a', reason: '例片私有理由-a' }),
      ]) })]),
      styleDecisions: expect.arrayContaining([expect.objectContaining({ examples: expect.arrayContaining([
        expect.objectContaining({ resourceRecordId: 'a', reason: '例片私有理由-a' }),
      ]) })]) });
    const writer = createDesktopAutomationSeries({ userData });
    const storage = await import('../../src/main/services/fla-commit-primitives');
    const original = storage.readBoundedJsonFile;
    let reads = 0, withdrew = false;
    const hook = vi.spyOn(storage, 'readBoundedJsonFile').mockImplementation((async (...args: Parameters<typeof original>) => {
      if (String(args[0]).endsWith('creative-studio-continuity.json') && ++reads === 4) {
        const result = await writer({ name: 'series.continuity', seriesId: 'series', action: 'withdraw-approval',
          resourceRecordId: 'a', approvalScope: scope, performanceUsage: 'example' });
        expect(result).toMatchObject({ ok: true, data: { withdrawn: true } });
        withdrew = true;
      }
      return original(...args);
    }) as typeof original);
    try {
      const stale = await series({ name: 'series.continuity', seriesId: 'series', ...combined });
      expect(withdrew).toBe(true);
      expect(stale).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(stale).not.toHaveProperty('data');
      expect(JSON.stringify(stale)).not.toContain('例片私有理由-a');
    } finally { hook.mockRestore(); }
    await data({ action: 'exclude-resource', resourceRecordId: 'c', scope: { kind: 'work', episodeId: 'target' }, excluded: false });
    await data({ action: 'withdraw-approval', resourceRecordId: 'd', approvalScope: scope, performanceUsage: 'counterexample' });
    const lostSource = await query();
    expect(lostSource.styleDecisions).toMatchObject([{ state: 'activated', hadHabit: true, habitRecordStatus: 'recorded' }]);
    expect((lostSource.styleDecisions as Record<string, unknown>[])[0]).not.toHaveProperty('habit');
    expect((lostSource.styleSuggestions as SeriesStyleSuggestion[])[0]?.disposition).not.toHaveProperty('habit');
    await data({ action: 'withdraw-approval', resourceRecordId: 'a', approvalScope: habitScope, performanceUsage: 'example' });
    await data({ action: 'exclude-resource', resourceRecordId: 'b', scope: { kind: 'work', episodeId: 'target' }, excluded: true });
    series = createDesktopAutomationSeries({ userData });
    const result = await query();
    const history = (result.styleDecisions as { key: string; reviewToken: string; dispositionHash: string; examples: unknown[] }[])[0]!;
    const historical = { examples: [
      { evidenceStatus: 'withdrawn' }, { evidenceStatus: 'excluded', reason: '例片私有理由-b' },
      { evidenceStatus: 'verified', reason: '例片私有理由-c' }, { evidenceStatus: 'verified', reason: '例片私有理由-d' },
    ] };
    expect(history).toMatchObject({ ...historical, method: '本人确认的手法', hadHabit: true, habitRecordStatus: 'withdrawn' });
    expect(history).not.toHaveProperty('habit');
    expect(JSON.stringify(history)).not.toContain('"resourceRecordId":"a"');
    expect(history.examples[0]).toEqual({ evidenceStatus: 'withdrawn' });
    expect(history.examples[1]).toEqual({ evidenceStatus: 'excluded', reason: '例片私有理由-b' });
    const nested = (result.styleSuggestions as SeriesStyleSuggestion[])[0]?.disposition;
    expect(nested).toMatchObject({ ...historical, hadHabit: true });
    expect(nested).not.toHaveProperty('habit');
    expect(JSON.stringify(nested)).not.toContain('"resourceRecordId":"a"');
    expect(JSON.stringify(nested)).not.toContain('例片私有理由-a');
    expect(JSON.stringify(nested)).not.toContain('私人署名-b');
    // The new approval supersedes the previously retained text permission.
    // Withdrawing this newer, unretained approval cannot revive the older permission.
    const newBReview = await data({ action: 'review-performance', resourceRecordId: 'b' });
    await data({ action: 'approve-resource', resourceRecordId: 'b', expectedDefinitionHash: String(newBReview.definitionHash),
      expectedPerformanceHash: String(newBReview.performanceHash), approval: { scope, director: '导演', note: '例片私有理由-b',
        performance: { shotId: IDS.shot, layerId: IDS.layerChar, eventId: stages[1]!.event.id, startMs: 100, endMs: 300,
          reasonAuthor: '私人署名-b', conditions: '普通戏', usage: 'example', styleChoice: { purpose: '揭晓', motive: 'intentional' } } } });
    await data({ action: 'withdraw-approval', resourceRecordId: 'b', approvalScope: scope, performanceUsage: 'example' });
    series = createDesktopAutomationSeries({ userData });
    const revokedRetention = await query();
    expect((revokedRetention.styleDecisions as { examples: unknown[] }[])[0]?.examples[1]).toEqual({ evidenceStatus: 'excluded' });
    expect((revokedRetention.styleSuggestions as SeriesStyleSuggestion[])[0]?.disposition?.examples[1]).toEqual({ evidenceStatus: 'excluded' });
    expect(JSON.stringify(revokedRetention.styleDecisions)).not.toContain('例片私有理由-b');
    const changedSource = stages[2]!;
    const changed = (await projects.openReadOnly(changedSource.root)).project;
    await projects.save(changedSource.root, { ...changed, shots: changed.shots.map(shot => ({ ...shot,
      timelineEvents: shot.timelineEvents.filter(row => row.id !== changedSource.event.id) })) });
    const afterChange = await query();
    expect(afterChange.styleSuggestions).toEqual([]);
    expect(afterChange.styleDecisions).toMatchObject([{ examples: [
      { evidenceStatus: 'withdrawn' }, { evidenceStatus: 'excluded' },
      { evidenceStatus: 'stale' }, { evidenceStatus: 'verified', reason: '例片私有理由-d' },
    ] }]);
    expect(JSON.stringify(afterChange.styleDecisions)).not.toContain('例片私有理由-c');
    expect(await data({ action: 'withdraw-style-decision', episodeId: 'target', decisionKey: history.key,
      expectedReviewToken: history.reviewToken, expectedDispositionHash: history.dispositionHash })).toMatchObject({ status: 'discarded' });
    const discarded = await query();
    expect(discarded.styleDecisions).toMatchObject([{state:'discarded', hadHabit:true, habitRecordStatus:'withdrawn'}]);
    expect((discarded.styleDecisions as Record<string, unknown>[])[0]).not.toHaveProperty('habit');
    const saved = JSON.parse(await readFile(path.join(userData, 'creative-studio-continuity.json'), 'utf8'));
    expect(saved.series[0].styleDecisions[0]).toMatchObject({ state: 'discarded', hadHabit: true, examples: [{ reason: '例片私有理由-a' }, { reason: '例片私有理由-b' }, { reason: '例片私有理由-c' }, { reason: '例片私有理由-d' }] });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('orders only verified approved experience by explicit repetition intent and never substitutes a requested echo', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-repetition-'));
  try {
    const projects = new ProjectService();
    const live: { editor?: { project: Awaited<ReturnType<typeof stagePerformance>>['staged']; revision: number; openInstanceId: number; dirty: boolean } } = {};
    const series = createDesktopAutomationSeries({ userData: path.join(folder, 'app'), projectService: projects, readLiveOpeningSnapshot: () => live.editor ?? null });
    // Exercise the real command schema, as CLI and Workbench both do before dispatch.
    const send = async (command: Record<string, unknown>) => {
      const result = await series(DesktopSeriesCommandSchema.parse({ name: 'series.continuity', seriesId: 'series', ...command }));
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    const add = async (id: string, count: number, approved: boolean | 'generic') => {
      const root = path.join(folder, id + '.pandastage');
      const { staged, actionId, event } = await stagePerformance(projects, root);
      const again = { ...event, id: randomUUID(), startMs: 500, endMs: 900 };
      const project = count === 2 ? ProjectSchema.parse({ ...staged, shots: staged.shots.map(
        (shot, n) => n === 0 ? { ...shot, timelineEvents: [...shot.timelineEvents, again] } : shot) }) : staged;
      if (count === 2) await projects.save(root, project);
      await send({ action: 'link-episode', episode: { episodeId: id, projectId: project.id, projectRoot: root,
        label: id, productionOrder: id === 'fresh' ? 1 : id === 'repeat' ? 2 : id === 'unknown' ? 3 : id === 'aaa-generic' ? 4 : id === 'aa-tie' ? 6 : 5, story: { start: 0, end: 1000 } } });
      const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 100, endMs: 300 };
      await send({ action: 'save-resource', resource: { id, episodeId: id, kind: 'character-action', resourceId: actionId,
        status: 'unused-candidate', recordedBy: 'Editor', suitability: '开门', ...(approved !== 'generic' && { selection }) } });
      if (approved === 'generic') {
        await send({ action: 'approve-resource', resourceRecordId: id, approval: { director: 'Director', scope: { kind: 'series' }, note: '普通定义认可，未复看片段' } });
      } else if (approved) {
        const proof = await send({ action: 'review-performance', resourceRecordId: id });
        await send({ action: 'approve-resource', resourceRecordId: id, expectedDefinitionHash: proof.definitionHash,
          expectedPerformanceHash: proof.performanceHash, approval: { director: 'Director', scope: { kind: 'series' },
            note: id + '-reason', performance: { ...selection, reasonAuthor: 'Director', conditions: '开门场景', usage: 'example' } } });
      }
      for (const item of [event, ...(count === 2 ? [again] : [])].slice(0, count))
        await send({ action: 'record-resource-use', resourceRecordId: id, use: { episodeId: id, shotId: IDS.shot,
          layerId: IDS.layerChar, eventId: item.id } });
      return { root, project, event, again, selection };
    };
    const fresh = await add('fresh', 1, true);
    const repeat = await add('repeat', 2, true);
    await add('unknown', 0, true);
    await add('unapproved', 0, false);
    await add('aaa-generic', 2, 'generic');
    live.editor = { project: fresh.project, revision: 1, openInstanceId: 1, dirty: false };
    const freshBytes = await readFile(path.join(fresh.root, 'project.json'));
    const repeatBytes = await readFile(path.join(repeat.root, 'project.json'));
    const query = (intent: string, extra: Record<string, unknown> = {}) => send({ action: 'query', episodeId: 'fresh',
      recommendResources: true, recommendationIntent: intent, ...extra });
    const legacy = await send({ action: 'query', episodeId: 'fresh', recommendResources: true });
    expect((legacy.recommendations as { resourceRecordId: string }[]).map(row => row.resourceRecordId)).toContain('aaa-generic');
    expect(await send({ action: 'query', episodeId: 'fresh', resourceRecordId: 'aaa-generic' })).toMatchObject({ resources: [{ id: 'aaa-generic' }] });
    const stable = await query('stable', { limit: 1 });
    expect(stable).toMatchObject({ recommendations: [{ resourceRecordId: 'repeat', sourceDetails: { episodeLabel: 'repeat' },
      approval: { note: 'repeat-reason', performance: repeat.selection }, usageEvidence: { verifiedCount: 2, status: 'recorded-checked' }, cost: 'unmeasured',
      adjustmentCost: { elapsed: 'unknown', estimate: { status: 'unknown' },
        observed: { status: 'measured', sampleCount: 2, changedDuration: 1, changedPlayback: 0, borrowEvidenceUnknown: 2 } } }] });
    expect((stable.recommendations as { adjustmentCost: { observed: object } }[])[0]!.adjustmentCost.observed).not.toHaveProperty('modifiedBorrow');
    const target = { ...fresh.selection, endMs: 350 };
    const estimated = await query('stable', { recommendationTarget: target });
    const economical = await query('least-adjustment', { recommendationTarget: target, limit: 1 });
    expect(economical).toMatchObject({ recommendations: [{ resourceRecordId: 'fresh',
      adjustmentCost: { estimate: { status: 'estimated', stepCount: 3 } } }] });
    const rows = estimated.recommendations as { resourceRecordId: string; adjustmentCost: unknown }[];
    expect(rows.find(row => row.resourceRecordId === 'fresh')).toMatchObject({ adjustmentCost: { elapsed: 'unknown',
      estimate: { status: 'estimated', stepCount: 3, steps: [{ kind: 'review-conditions' },
        { kind: 'fit-duration', differenceMs: 50 }, { kind: 'rehearse' }] } } });
    expect(rows.find(row => row.resourceRecordId === 'repeat')).toMatchObject({ adjustmentCost: { elapsed: 'unknown',
      estimate: { status: 'estimated', stepCount: 4, steps: [{ kind: 'review-conditions' },
        { kind: 'fit-duration', differenceMs: 50 }, { kind: 'check-actor-compatibility' }, { kind: 'rehearse' }] } } });
    const differentOccurrence = await send({ action: 'query', episodeId: 'repeat', recommendResources: true, recommendationIntent: 'stable',
      recommendationTarget: { ...repeat.selection, eventId: repeat.again.id, startMs: 600, endMs: 800 } });
    expect((differentOccurrence.recommendations as typeof rows).find(row => row.resourceRecordId === 'repeat'))
      .toMatchObject({ adjustmentCost: { estimate: { status: 'estimated', steps: expect.arrayContaining([
        { kind: 'check-actor-compatibility', mapping: 'unknown' },
      ]) } } });
    expect(JSON.stringify(differentOccurrence)).not.toContain('"matched"');
    const unavailableTarget = await query('stable', { recommendationTarget: { ...target, eventId: randomUUID() } });
    expect((unavailableTarget.recommendations as typeof rows).find(row => row.resourceRecordId === 'repeat'))
      .toMatchObject({ adjustmentCost: { estimate: { status: 'unknown' } } });
    const explore = await query('explore', { limit: 1 });
    expect(explore).toMatchObject({ recommendations: [{ resourceRecordId: 'fresh', usageEvidence: { verifiedCount: 1 } }] });
    const balanced = await query('balanced');
    expect((balanced.recommendations as { resourceRecordId: string }[]).map(row => row.resourceRecordId)).toEqual(['repeat','fresh','unknown']);
    expect((balanced.recommendations as typeof rows).find(row => row.resourceRecordId === 'unknown')).toMatchObject({
      usageEvidence: { scope: 'action-resource', verifiedCount: 0, status: 'not-recorded' },
      adjustmentCost: { observed: { status: 'unknown' }, elapsed: 'unknown' } });
    const echo = (stable.recommendations as { echoRef: { resourceRecordId: string; version: string } }[])[0]!.echoRef;
    expect(await query('intentional-echo', { recommendationEcho: { ...echo, version: 'f'.repeat(64) } })).toMatchObject({
      recommendationEchoStatus: 'unavailable', recommendations: [],
    });
    const exact = await query('intentional-echo', { recommendationEcho: echo, limit: 1 });
    expect(exact).toMatchObject({ recommendationEchoStatus: 'selected', recommendations: [{ resourceRecordId: 'repeat' }] });
    const workbench = WorkbenchPerformanceRequestSchema.parse({ editor: { episodeId: 'fresh', projectRoot: fresh.root,
      projectId: fresh.project.id, revision: 1, openInstanceId: 1 }, command: {
      name: 'series.continuity', seriesId: 'series', action: 'query', episodeId: 'fresh', recommendResources: true,
      recommendationIntent: 'intentional-echo', recommendationEcho: echo,
    } });
    expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: {
      recommendationEchoStatus: 'selected', recommendations: [{ resourceRecordId: 'repeat' }],
    } });
    expect(await readFile(path.join(fresh.root, 'project.json'))).toEqual(freshBytes);
    expect(await readFile(path.join(repeat.root, 'project.json'))).toEqual(repeatBytes);
    const pick = (preference: string, ref = echo) => ({
      action: 'set-repetition', episodeId: 'fresh', reference: ref, preference,
    });
    const order = (result: Record<string, unknown>) =>
      (result.recommendations as { resourceRecordId: string }[]).map(row => row.resourceRecordId);
    const discounted = WorkbenchPerformanceRequestSchema.parse({
      ...workbench, command: { name: 'series.continuity', seriesId: 'series', ...pick('avoid-repeat') },
    });
    expect(await series(discounted.command, workbench.editor)).toMatchObject({ ok: true });
    expect(order(await query('stable'))).toEqual(['fresh', 'unknown', 'repeat']);
    expect(order(await query('intentional-echo', { recommendationEcho: echo }))).toEqual(['repeat']);
    const reopened = createDesktopAutomationSeries({ userData: path.join(folder, 'app'), projectService: projects });
    const readBack = (episodeId: string) => reopened(DesktopSeriesCommandSchema.parse({
      name: 'series.continuity', seriesId: 'series', action: 'query', episodeId,
      recommendResources: true, recommendationIntent: 'balanced',
    }));
    const local = await readBack('fresh'), elsewhere = await readBack('repeat');
    if (!local.ok || !elsewhere.ok) throw Error('failed to reopen the saved preference');
    expect(order(local.data).at(-1)).toBe('repeat');
    expect(JSON.stringify(elsewhere.data)).not.toContain('avoid-repeat');
    expect(order(elsewhere.data)[0]).toBe('repeat');
    const wrongWork = DesktopSeriesCommandSchema.parse({ ...discounted.command, episodeId: 'repeat' });
    expect(await series(wrongWork, workbench.editor)).toMatchObject({ ok: false });
    await expect(send(pick('signature', { ...echo, version: 'f'.repeat(64) }))).rejects.toThrow();
    const freshEcho = (explore.recommendations as { echoRef: typeof echo }[])[0]!.echoRef;
    await send(pick('occasional', freshEcho));
    expect(order(await query('balanced'))).toEqual(['unknown', 'fresh', 'repeat']);
    await send(pick('signature'));
    expect(order(await query('stable'))[0]).toBe('repeat');
    expect(order(await query('least-adjustment', { recommendationTarget: target, limit: 2 }))).toEqual(['fresh', 'repeat']);
    expect(order(await query('least-adjustment'))[0]).toBe('repeat');
    const mute = { action: 'exclude-resource', resourceRecordId: 'repeat', scope: { kind: 'work', episodeId: 'fresh' } };
    await send({ ...mute, excluded: true });
    await expect(send(pick('signature'))).rejects.toThrow();
    expect(order(await query('intentional-echo', { recommendationEcho: echo }))).toEqual([]);
    await send({ ...mute, excluded: false });
    await send(pick('auto'));
    await send(pick('auto', freshEcho));
    expect(order(await query('balanced'))).toEqual(['repeat', 'fresh', 'unknown']);
    expect(await readFile(path.join(fresh.root, 'project.json'))).toEqual(freshBytes);
    // A target edit during a later source read must not publish the old
    // estimate. Source recommendation remains available and no false zero.
    const readOriginal = projects.openReadOnly.bind(projects);
    // The production owner resolves the episode path before openReadOnly.
    // On Windows TEMP may be an 8.3 alias for the canonical project path.
    // Match the same realpath so the injected target edit actually fires.
    const canonicalRepeatRoot = await realpath(repeat.root);
    let changedTarget = false;
    const race = vi.spyOn(projects, 'openReadOnly').mockImplementation(async (root, ...options) => {
      // Keep the native open's disk evidence when the injected target edit saves.
      const value = await readOriginal(root, ...options);
      if (!changedTarget && root === canonicalRepeatRoot) {
        changedTarget = true;
        await projects.save(fresh.root, ProjectSchema.parse({ ...fresh.project, name: '目标新修订' }));
      }
      return value;
    });
    try {
      const stale = await query('stable', { recommendationTarget: target });
      expect(changedTarget).toBe(true);
      expect((stale.recommendations as typeof rows).find(row => row.resourceRecordId === 'repeat'))
        .toMatchObject({ adjustmentCost: { estimate: { status: 'unknown' } } });
    } finally { race.mockRestore(); }
    const changed = ProjectSchema.parse({ ...repeat.project, shots: repeat.project.shots.map((shot,n) => n === 0 ?
      { ...shot, timelineEvents: shot.timelineEvents.filter(event => event.id !== repeat.again.id) } : shot) });
    await projects.save(repeat.root, changed);
    expect(await query('stable')).toMatchObject({ recommendations: expect.arrayContaining([
      expect.objectContaining({ resourceRecordId: 'repeat', usageEvidence: { scope: 'action-resource', verifiedCount: 1, status: 'partial' } }),
    ]) });
    // An equally approved, equally repeated candidate with the same saved
    // target actor needs fewer known review categories than a foreign actor.
    await add('aa-tie', 1, true);
    const tie = await query('stable', { recommendationTarget: target });
    const tieRows = (tie.recommendations as typeof rows).map(row => row.resourceRecordId);
    expect(tieRows.indexOf('fresh')).toBeLessThan(tieRows.indexOf('aa-tie'));
    await send({ action: 'withdraw-approval', resourceRecordId: 'repeat', approvalScope: { kind: 'series' }, performanceUsage: 'example' });
    expect(await query('intentional-echo', { recommendationEcho: echo })).toMatchObject({ recommendationEchoStatus: 'unavailable', recommendations: [] });
    expect(await send({ action: 'query', episodeId: 'fresh', resourceRecordId: 'unapproved' })).toMatchObject({
      resources: [{ id: 'unapproved' }],
    });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('borrows only the three actual saved camera spans of the exact approved scene through the native session', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-approved-camera-')));
  const { startDesktopAutomation } = await import('../../src/main/ipc/desktop-automation');
  const { executeDesktopAutomation } = await import('../../src/renderer/shell/desktopAutomationCommands');
  const { editorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
  const { IPC_CHANNELS } = await import('../../src/shared/ipc/channels');
  const { desktopAutomationSocket } = await import('../helpers/desktopAutomationSocket');
  const { cameraBorrowFixture } = await import('../helpers/cameraBorrowFixture');
  const { saveEditorialSequence } = await import('../../src/domain/services/EditorialSequenceService');
  const { EventEmitter } = await import('node:events');
  const windowsVolume = await import('../../src/main/services/windows-volume');
  // The fixture writes local files itself. Exercise the actual native socket,
  // camera authority and source-byte checks using a deterministic availability
  // boundary; windows-volume.test.ts separately exercises the real helper.
  // Its cold compiler/process startup is not part of the 3s socket fixture.
  const sourceFile = path.join(folder, 'source.pandastage', 'project.json');
  const localProbe = async (file: string) => {
    expect(file).toBe(sourceFile);
    return 'local' as const;
  };
  const availability = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(localProbe);
  const timings: Record<string, number[]> = {};
  let close: (() => void) | undefined;
  try {
    const projects = new ProjectService();
    const root = path.join(folder, 'source.pandastage'), targetRoot = path.join(folder, 'target.pandastage');
    const { actionId, event, staged, image } = await stagePerformance(projects, root);
    for (const item of staged.assets) await writeFile(path.join(root, item.relativePath), image);
    const mark = randomUUID(), sequenceId = randomUUID();
    const spans = [0, frameTimeMs(4), frameTimeMs(8), 500];
    // These are genuinely authored stepped camera views and saved editorial
    // references, not a fabricated catalog split of one source occurrence.
    let source = ProjectSchema.parse({ ...staged, shots: staged.shots.map(shot => shot.id !== IDS.shot ? shot : {
      ...shot, timelineMarkers: [{ id: mark, name: '门边反应', timeMs: 250 }],
      camera: { mode: 'manual', keys: spans.slice(0, -1).map((timeMs, index) => ({
        timeMs, centerX: 320 + 40 * index, centerY: 240, zoom: 1 + .2 * index, rotationDeg: 0, interpolationToNext: 'step',
      })) },
    }) });
    source = saveEditorialSequence(source, { id: sequenceId, name: '已剪三段原戏', occurrences: spans.slice(0, -1).map((sourceInMs, i) => ({
      id: randomUUID(), shotId: IDS.shot, sourceInMs, sourceOutMs: spans[i + 1]!,
    })) });
    const entries = source.editorialSequences!.find(row => row.id === sequenceId)!.occurrences;
    // Another genuinely saved edit contains an incomplete range and may not
    // be offered by the approved-only catalog.
    source = saveEditorialSequence(source, { id: randomUUID(), name: '不获准的额外范围', occurrences: [
      { id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 167 },
      { id: randomUUID(), shotId: IDS.shot, sourceInMs: 167, sourceOutMs: 333 },
      { id: randomUUID(), shotId: IDS.shot, sourceInMs: 333, sourceOutMs: 667 },
    ] });
    await projects.save(root, source);
    const { target, match } = cameraBorrowFixture();
    const created = await projects.create(targetRoot, { name: target.name });
    await projects.save(targetRoot, { ...target, id: created.project.id });
    const persisted = (await projects.openReadOnly(targetRoot)).project;
    editorProjectStore.open(targetRoot, persisted);
    const live = () => ({ ...editorProjectStore.getSnapshot()!, openInstanceId: editorProjectStore.getProjectInstanceId() });
    const series = createDesktopAutomationSeries({ userData: folder, readLiveOpeningSnapshot: live });
    const data = async (command: Spec) => {
      const result = await series({ name: 'series.continuity', seriesId: 'camera-series', ...command });
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    await data({ action: 'link-episode', episode: { episodeId: 'source', projectId: source.id, projectRoot: root,
      productionOrder: 1, label: '原戏', story: { start: 0, end: 100 } } });
    await data({ action: 'link-episode', episode: { episodeId: 'recipient', projectId: persisted.id, projectRoot: targetRoot,
      productionOrder: 2, label: '新戏', story: { start: 100, end: 200 } } });
    const selected = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 0, endMs: 500 };
    await data({ action: 'save-resource', resource: { selection: selected, id: 'camera-scene', episodeId: 'source',
      kind: 'character-action', resourceId: actionId, status: 'unused-candidate', recordedBy: '导演', suitability: '门边摄影' } });
    const proof = await data({ action: 'review-performance', resourceRecordId: 'camera-scene' });
    const approval = { scope: { kind: 'series' as const }, director: '导演', note: '反应时切近景',
      performance: { ...selected, reasonAuthor: '导演', purpose: '门边摄影', conditions: '仅手动三段', usage: 'example' as const } };
    const tokens = { expectedDefinitionHash: String(proof.definitionHash), expectedPerformanceHash: String(proof.performanceHash) };
    await data({ action: 'approve-resource', resourceRecordId: 'camera-scene', ...tokens, approval });
    const search = () => data({ action: 'search-performances', episodeId: 'recipient', terms: ['门边摄影'] });
    expect((await search()).rows).toMatchObject([{ source: { actionName: expect.any(String) } }]);
    expect((await search()).rows).not.toMatchObject([{ source: { context: expect.anything() } }]);
    await data({ action: 'approve-resource', resourceRecordId: 'camera-scene', ...tokens,
      expectedSceneContextHash: String(proof.sceneContextHash), approval });
    const result = (await search()).rows as SeriesPerformanceSearchRow[];
    const occurrence = result[0]!.source!.context!.occurrence;
    const approvedHistory = { seriesId: 'camera-series', ...occurrence };
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const senderFrame = { routingId: 2 };
    const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const reply = executeDesktopAutomation(request, () => true);
      if (reply.ok && request.command.name === 'query') reply.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result: reply });
    } };
    close = await startDesktopAutomation({ ipcMain: ipc as never, cliFile: 'panda-live.cjs', userData: folder, appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as never, seriesContinuity: series,
      readLiveProjectSnapshot: () => live() });
    const send = await desktopAutomationSocket(path.join(folder, (await readdir(folder)).find(name => name.startsWith('desktop-automation-'))!));
    const timed = async (phase: string, request: () => ReturnType<typeof send>) => {
      const start = performance.now();
      const samples = timings[phase] ??= [];
      try { return await request(); }
      catch (error) {
        if (error instanceof Error && error.message.includes('timed out')) {
          error.message += ' (camera ' + phase + ' #' + (samples.length + 1) + ', ' + Math.round(performance.now() - start) + ' ms)';
        }
        throw error;
      } finally { samples.push(Math.round(performance.now() - start)); }
    };
    const state = await timed('query', () => send('query', { target: { kind: 'project' } }));
    const borrow = <T extends { kind: string }>(action: T, expectedRevision = state.data.revision) =>
      timed(action.kind, () => send('editorial.camera-borrow', { session: state.data.session, expectedRevision, action }));
    const catalog = await borrow({ kind: 'source', approvedHistory });
    expect(availability.mock.calls.map(([file]) => file)).toEqual([sourceFile, sourceFile]);
    expect(catalog.data).toMatchObject({ approvedHistory: { selection: approvedHistory, reason: '反应时切近景', conditions: '仅手动三段' },
      sequences: [{ sequenceId, eligibleFirstIds: [entries[0]!.id], entries: entries.map(row => ({ id: row.id })) }] });
    for (const unavailable of ['cloud-only', 'unknown'] as const) {
      availability.mockClear();
      availability.mockResolvedValueOnce(unavailable);
      await expect(borrow({ kind: 'source', approvedHistory })).rejects.toThrow('权限已变更');
      expect(availability.mock.calls.map(([file]) => file)).toEqual([sourceFile]);
    }
    for (const altered of [{ ...approvedHistory, token: '0'.repeat(64) }, { ...approvedHistory, endMs: 333 },
      { ...approvedHistory, sourceEpisodeId: 'other' }]) {
      await expect(borrow({ kind: 'source', approvedHistory: altered })).rejects.toThrow('权限已变更');
    }
    const selector = { kind: 'saved-camera', approvedHistory, sequenceId, firstId: entries[0]!.id,
      anchorEntryId: entries[1]!.id, markerId: mark };
    await expect(borrow({ kind: 'plan', source: { ...selector, sequenceId: source.editorialSequences![1]!.id,
      firstId: source.editorialSequences![1]!.occurrences[0]!.id }, target: match })).rejects.toThrow('认可区间');
    const request = { source: selector, target: match };
    const plan = await borrow({ kind: 'plan', ...request, previewInEditor: true });
    expect(plan.data).toMatchObject({ status: 'planned', previewed: true });
    expect(live().project).toEqual(persisted);
    const sourceBytes = await readFile(path.join(root, 'project.json'));
    const applied = await borrow({ kind: 'apply', ...request, expectedPlanDigest: plan.data.planDigest });
    expect(applied.data).toMatchObject({ status: 'applied' });
    const after = live();
    expect(after.project.shots).toEqual(persisted.shots);
    expect(after.project.assets).toEqual(persisted.assets);
    const savedPlan = after.project.editorialSequences!.find(row => row.id === applied.data.sequenceId)!;
    expect(savedPlan.cameraBorrow?.source).toMatchObject({ approvedHistory: { selection: approvedHistory,
      reason: '反应时切近景', conditions: '仅手动三段', sourceProjectSha256: createHash('sha256').update(sourceBytes).digest('hex') } });
    expect(await readFile(path.join(root, 'project.json'))).toEqual(sourceBytes);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(live().project).toEqual(persisted);
    const latest = live();
    const again = await borrow({ kind: 'plan', ...request }, latest.revision);
    // Simulate a timestamp/inode collision on the source project while the
    // final local availability check yields: unchanged size/metadata but new
    // actual camera bytes. No metadata-only version check can detect this.
    const fs = await import('node:fs'), fsp = await import('node:fs/promises');
    const file = path.join(root, 'project.json');
    const stable = fs.lstatSync(file, { bigint: true });
    const { lstatSync: originalSyncStat, fstatSync: originalFdStat } = await vi.importActual<typeof import('node:fs')>('node:fs');
    const { lstat: originalAsyncStat } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const syncStat = vi.mocked(fs.lstatSync).mockImplementation(((p: Parameters<typeof fs.lstatSync>[0], options?: { bigint?: boolean }) =>
      String(p) === file && options?.bigint ? stable : originalSyncStat(p, options as never)) as typeof fs.lstatSync);
    const asyncStat = vi.mocked(fsp.lstat).mockImplementation(((p: Parameters<typeof fsp.lstat>[0], options?: { bigint?: boolean }) =>
      String(p) === file && options?.bigint ? Promise.resolve(stable) : originalAsyncStat(p, options as never)) as typeof fsp.lstat);
    const fdStat = vi.mocked(fs.fstatSync).mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
      const actual = originalFdStat(fd, { bigint: true });
      return options?.bigint && actual.dev === stable.dev && actual.ino === stable.ino ? stable : originalFdStat(fd, options as never);
    }) as typeof fs.fstatSync);
    const original = await readFile(file);
    const modified = Buffer.from(original.toString('utf8').replace(/("zoom"\s*:\s*)1(?=\s*[,}])/u, '$12'));
    expect(modified.length).toBe(original.length);
    expect(modified).not.toEqual(original);
    expect(JSON.parse(modified.toString('utf8')).shots[0].camera.keys[0].zoom).toBe(2);
    let probes = 0;
    availability.mockImplementation(async selectedFile => {
      expect(selectedFile).toBe(file);
      if (++probes === 2) await writeFile(file, modified);
      return 'local';
    });
    try {
      for (const action of [{ kind: 'source', approvedHistory }, { kind: 'plan', ...request },
        { kind: 'apply', ...request, expectedPlanDigest: again.data.planDigest }]) {
        await writeFile(file, original); probes = 0;
        await expect(borrow(action, latest.revision)).rejects.toThrow('权限已变更');
        expect(probes).toBe(2);
        expect(live().project).toEqual(persisted);
      }
    } finally {
      await writeFile(file, original);
      availability.mockImplementation(localProbe); fdStat.mockImplementation(originalFdStat); asyncStat.mockImplementation(originalAsyncStat); syncStat.mockImplementation(originalSyncStat);
    }
    const reapprove = async () => {
      const fresh = await data({ action: 'review-performance', resourceRecordId: 'camera-scene' });
      await data({ action: 'approve-resource', resourceRecordId: 'camera-scene', expectedDefinitionHash: String(fresh.definitionHash),
        expectedPerformanceHash: String(fresh.performanceHash), expectedSceneContextHash: String(fresh.sceneContextHash), approval });
      const freshRows = (await search()).rows as SeriesPerformanceSearchRow[];
      return { ...request, source: { ...selector, approvedHistory: { seriesId: 'camera-series', ...freshRows[0]!.source!.context!.occurrence } } };
    };
    const versionRequest = await reapprove();
    const versionPlan = await borrow({ kind: 'plan', ...versionRequest }, latest.revision);
    const changed = (await projects.openReadOnly(root)).project;
    changed.shots[0]!.camera!.keys[0]!.zoom = 1.13;
    await projects.save(root, changed);
    await expect(borrow({ kind: 'apply', ...versionRequest, expectedPlanDigest: versionPlan.data.planDigest }, latest.revision)).rejects.toThrow('权限已变更');
    const freshRequest = await reapprove();
    const finalPlan = await borrow({ kind: 'plan', ...freshRequest }, latest.revision);
    await data({ action: 'withdraw-approval', resourceRecordId: 'camera-scene' });
    await expect(borrow({ kind: 'apply', ...freshRequest, expectedPlanDigest: finalPlan.data.planDigest }, latest.revision)).rejects.toThrow('权限已变更');
    expect(live().project).toEqual(persisted);
  } finally {
    console.log('Camera borrow request durations (ms)', JSON.stringify(timings));
    availability.mockRestore(); close?.(); editorProjectStore.clear(); await rm(folder, { recursive: true, force: true });
  }
}, 20_000);


it('limits classified habits to exact explicitly selected works without sharing private reasons or restoring a revoked scope', async () => {
  const folder=await mkdtemp(path.join(tmpdir(),'panda-classified-habits-'));
  try {
    const projects=new ProjectService();
    const sourceRoot=path.join(folder,'source.pandastage'), targetRoot=path.join(folder,'target.pandastage'),
      otherRoot=path.join(folder,'other.pandastage');
    const source=await stagePerformance(projects,sourceRoot), target=await stagePerformance(projects,targetRoot), other=await stagePerformance(projects,otherRoot);
    const userData=path.join(folder,'app');
    let series=createDesktopAutomationSeries({userData,readLiveOpeningSnapshot:()=>({project:source.staged,revision:1,openInstanceId:1,dirty:false})});
    const send=(command:Spec)=>series({name:'series.continuity',seriesId:'classified',...command});
    const data=async(command:Spec)=>{const result=await send(command);if(!result.ok)throw Error(result.message);return result.data;};
    for(const [episodeId,root,project,order] of [['src',sourceRoot,source.staged,1],['target',targetRoot,target.staged,2],['other',otherRoot,other.staged,3]] as const)
      await data({action:'link-episode',episode:{episodeId,projectId:project.id,projectRoot:root,label:'同名作品',productionOrder:order,story:{start:0,end:200}}});
    const contextCommand={name:'series.continuity' as const,seriesId:'classified',action:'performance-context' as const,projectId:source.staged.id};
    const context=await series(contextCommand,{projectRoot:sourceRoot,projectId:source.staged.id,revision:1,openInstanceId:1});
    expect(context).toMatchObject({ok:true,data:{links:[{habitRecipients:[
      {episodeId:'src',projectId:source.staged.id,label:'同名作品 · 制作顺序 1'},
      {episodeId:'target',projectId:target.staged.id,label:'同名作品 · 制作顺序 2'},
      {episodeId:'other',projectId:other.staged.id,label:'同名作品 · 制作顺序 3'},
    ]}]}});
    expect(await series(contextCommand)).toMatchObject({ok:true,data:{links:[{episodeId:'src'}]}});
    const publicContext=await series(contextCommand);
    if(publicContext.ok) expect(publicContext.data.links).not.toContainEqual(expect.objectContaining({habitRecipients:expect.anything()}));
    const selection={shotId:IDS.shot,layerId:IDS.layerChar,eventId:source.event.id,startMs:100,endMs:300};
    await data({action:'save-resource',resource:{id:'recipe',episodeId:'src',resourceId:source.actionId,kind:'character-action',
      status:'unused-candidate',recordedBy:'Director',suitability:'私人适合度',selection}});
    const proof=await data({action:'review-performance',resourceRecordId:'recipe'});
    const scope:import('../../src/shared/desktop-automation-series-api').SeriesHabitScope={kind:'habit',key:'共同节奏',story:{start:0,end:100},
      target:{kind:'genre',label:'喜剧作品',members:[{episodeId:'target',projectId:target.staged.id}]}};
    const approve=(scope:import('../../src/shared/desktop-automation-series-api').SeriesHabitScope):Spec=>({action:'approve-resource',resourceRecordId:'recipe',
      expectedDefinitionHash:String(proof.definitionHash),expectedPerformanceHash:String(proof.performanceHash), approval:{director:'Director',
        scope,note:'绝不外传的私人理由',performance:{...selection,usage:'example',reasonAuthor:'私有署名',conditions:'未来剧情秘密'}}});
    expect(await send(approve({...scope,target:{kind:'studio',label:'工作室',members:[{episodeId:'target',projectId:other.staged.id}]}}))).toMatchObject({ok:false});
    await data(approve(scope));
    const query=(episodeId:string,storyTime=50)=>data({action:'query',episodeId,openingShotId:IDS.shot,storyTime,habitKey:'共同节奏',recommendResources:true});
    const matched=await query('target');
    expect(matched.habit).toMatchObject({status:'recommended',candidates:[],classifiedHints:[{kind:'genre',label:'喜剧作品',usage:'example',yielded:false,motionAccess:'not-granted'}]});
    expect(JSON.stringify(matched)).not.toMatch(/绝不外传的私人理由|私有署名|未来剧情秘密/u);
    expect(await query('other')).toMatchObject({habit:{status:'no-applicable',candidates:[],classifiedHints:[]}});
    expect(await query('target',100)).toMatchObject({habit:{status:'no-applicable',classifiedHints:[]}});
    expect(await send({action:'prepare-performance-handoff',episodeId:'src',recipientEpisodeId:'target',resourceRecordIds:['recipe'],shareMetadata:true})).toMatchObject({ok:true,data:{packet:null,blocked:['recipe']}});
    const studio:typeof scope={...scope,target:{kind:'studio',label:'个人工作室',members:[{episodeId:'other',projectId:other.staged.id}]}};
    await data(approve(studio));
    expect(await query('other')).toMatchObject({habit:{status:'recommended',classifiedHints:[{kind:'studio',motionAccess:'not-granted'}]}});
    await data({action:'withdraw-approval',resourceRecordId:'recipe',approvalScope:scope,performanceUsage:'example'});
    series=createDesktopAutomationSeries({userData});
    expect(await query('target')).toMatchObject({habit:{status:'no-applicable',classifiedHints:[]}});
    expect(await query('other')).toMatchObject({habit:{status:'recommended',classifiedHints:[{kind:'studio'}]}});
  } finally {await rm(folder,{recursive:true,force:true});}
});

it('restores one local style backup as held history without granting a habit or overwriting a later veto', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-style-backup-'));
  try {
    const userData = path.join(folder, 'app');
    const projects = new ProjectService();
    const stages = await Promise.all(['a', 'b', 'c', 'd', 'target'].map(async (episodeId, index) => {
      const root = path.join(folder, episodeId + '.pandastage');
      const stage = await stagePerformance(projects, root);
      return { ...stage, episodeId, root, index, bytes: await readFile(path.join(root, 'project.json')) };
    }));
    let series = createDesktopAutomationSeries({ userData });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 'series', ...command });
    const data = async (command: Spec) => {
      const result = await send(command);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    for (const stage of stages) await data({ action: 'link-episode', episode: { episodeId: stage.episodeId, projectRoot: stage.root,
      projectId: stage.staged.id, productionOrder: stage.index + 1, label: stage.episodeId, story: { start: 0, end: 500 } } });
    for (const stage of stages.slice(0, 4)) {
      const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: stage.event.id, startMs: 100, endMs: 300 };
      await data({ action: 'save-resource', resource: { id: stage.episodeId, episodeId: stage.episodeId, resourceId: stage.actionId,
        kind: 'character-action', status: 'unused-candidate', recordedBy: '导演', suitability: '停顿', selection } });
      const proof = await data({ action: 'review-performance', resourceRecordId: stage.episodeId });
      await data({ action: 'approve-resource', resourceRecordId: stage.episodeId, expectedDefinitionHash: String(proof.definitionHash),
        expectedPerformanceHash: String(proof.performanceHash), approval: { director: '导演', scope: { kind: 'style', label: stage.index < 2 ? '慢' : '快' },
          note: '私有理由', performance: { ...selection, reasonAuthor: '导演', conditions: '普通戏', usage: 'example',
            styleChoice: { purpose: '揭晓', motive: 'intentional' } } } });
    }
    const query = (recommendationStyle: string) => data({ action: 'query', episodeId: 'target', recommendResources: true, recommendationStyle });
    const [slow, fast] = await Promise.all([
      query('慢').then(result => result.styleSuggestions as SeriesStyleSuggestion[]),
      query('快').then(result => result.styleSuggestions as SeriesStyleSuggestion[]),
    ] as const);
    const a = await data({ action: 'decide-style-suggestion', episodeId: 'target', recommendationStyle: '慢', reviewToken: slow[0]!.reviewToken,
      director: '导演', method: '私有方法', decision: 'activate', representativeResourceId: 'a',
      habitScope: { kind: 'habit', key: '习惯', story: { start: 0, end: 500 }, target: { kind: 'series' } } });
    const b = await data({ action: 'decide-style-suggestion', episodeId: 'target', recommendationStyle: '快', reviewToken: fast[0]!.reviewToken,
      director: '导演', method: '另一个决定', decision: 'hold' });
    const keyA = (a.decision as { key: string }).key;
    const keyB = (b.decision as { key: string }).key;
    expect(await send({ action: 'backup-style-decisions', episodeId: 'target', decisionKeys: [keyA, keyB], titles: ['重复', '重复'] })).toMatchObject({ ok: false });
    const backup = await data({ action: 'backup-style-decisions', episodeId: 'target', decisionKeys: [keyA, keyB], titles: ['开场停顿', '离场停顿'] });
    const backupId = String(backup.backupId);
    const select = { episodeId: 'target', backupId };
    expect(await data({ action: 'list-style-decision-backups', episodeId: 'target' })).toEqual({
      backups: [{ backupId, ordinal: 1, count: 2 }], affectsSavedProjects: false,
    });
    expect(await data({ action: 'list-style-decision-backups', episodeId: 'a' })).toEqual({ backups: [], affectsSavedProjects: false });
    const preview = () => data({ action: 'preview-style-decision-backup', ...select });
    expect((await preview()).rows).toMatchObject([{ key: keyA, title: '开场停顿', restoreStatus: 'already-recorded' }, { key: keyB, title: '离场停顿', restoreStatus: 'already-recorded' }]);
    expect(await send({ action: 'preview-style-decision-backup', ...select, episodeId: 'a' })).toMatchObject({ ok: false });
    const file = path.join(userData, 'creative-studio-continuity.json');
    const backupFile = path.join(userData, 'creative-studio-continuity-style-backups.json');
    const target = stages[4]!;
    const otherRoot = target.root + '.relocated';
    const withAliasedOwner = async (operation: () => Promise<void>) => {
      const priorContinuity = await readFile(file), priorBackup = await readFile(backupFile);
      await rename(target.root, otherRoot);
      await symlink(otherRoot, target.root, 'junction');
      try {
        // The registered path still resolves to the same UUID and exact
        // project bytes, but no longer resolves to the registered root.
        expect(await readFile(path.join(target.root, 'project.json'))).toEqual(target.bytes);
        await operation();
        expect(await readFile(file)).toEqual(priorContinuity);
        expect(await readFile(backupFile)).toEqual(priorBackup);
      } finally {
        await rm(target.root);
        await rename(otherRoot, target.root);
      }
    };
    await withAliasedOwner(async () => {
      expect(await send({ action: 'backup-style-decisions', episodeId: 'target', decisionKeys: [keyA] })).toMatchObject({ ok: false });
      expect(await send({ action: 'preview-style-decision-backup', ...select })).toMatchObject({ ok: false });
      expect(await send({ action: 'list-style-decision-backups', episodeId: 'target' })).toMatchObject({ ok: false });
    });
    // Simulate a missing local record after the backup, not an undo of
    // an authored decision. The normal recovery action has no arbitrary path.
    const local = JSON.parse(await readFile(file, 'utf8'));
    local.series[0].styleDecisions = [];
    local.series[0].resources[0].scopedApprovals = local.series[0].resources[0].scopedApprovals.filter(
      (row: { scope: { kind: string } }) => row.scope.kind !== 'habit');
    await writeFile(file, JSON.stringify(local));
    series = createDesktopAutomationSeries({ userData });
    const ready = await preview();
    expect(JSON.stringify(ready)).not.toContain('私有');
    const rows = ready.rows as { key: string; token: string; restoreStatus: string }[];
    expect(rows.map(row => row.restoreStatus)).toEqual(['held-only', 'held-only']);
    await withAliasedOwner(async () => {
      expect(await send({ action: 'restore-style-decision-backup', ...select, decisionKey: keyA, expectedToken: rows[0]!.token }))
        .toMatchObject({ ok: false });
    });
    expect(await data({ action: 'restore-style-decision-backup', ...select, decisionKey: keyA, expectedToken: rows[0]!.token }))
      .toMatchObject({ status: 'restored-held', affectsSavedProjects: false });
    const restored = JSON.parse(await readFile(file, 'utf8'));
    expect(restored.series[0].styleDecisions).toMatchObject([{ key: keyA, state: 'held', hadHabit: true }]);
    expect(restored.series[0].styleDecisions[0]).not.toHaveProperty('habit');
    expect(restored.series[0].resources).toEqual(local.series[0].resources);
    expect(await send({ action: 'restore-style-decision-backup', ...select, decisionKey: keyA, expectedToken: rows[0]!.token }))
      .toMatchObject({ ok: false });
    await data({ action: 'reject-style-suggestion', episodeId: 'target', recommendationStyle: '快', reviewToken: fast[0]!.reviewToken });
    const refused = await preview();
    expect(refused.rows).toMatchObject([{ key: keyA, restoreStatus: 'already-recorded' }, { key: keyB, restoreStatus: 'denied' }]);
    const before = await readFile(file);
    expect(await send({ action: 'restore-style-decision-backup', ...select, decisionKey: keyB, expectedToken: rows[1]!.token })).toMatchObject({ ok: false });
    expect(await readFile(file)).toEqual(before);
    await rename(target.root, target.root + '.missing');
    expect(await send({ action: 'preview-style-decision-backup', ...select })).toMatchObject({ ok: false });
    await rename(target.root + '.missing', target.root);
    for (const stage of stages) expect(await readFile(path.join(stage.root, 'project.json'))).toEqual(stage.bytes);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('B54 pins the reviewed finished output and hides its identity from receiving works', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-series-finished-performance-')));
  try {
    const projects = new ProjectService(), root = path.join(folder, 'source.pandastage');
    const stage = await stagePerformance(projects, root);
    for (const item of stage.staged.assets) await writeFile(path.join(root, item.relativePath), stage.image);
    const receiverRoot = path.join(folder, 'other.pandastage');
    const other = await stagePerformance(projects, receiverRoot);
    for (const item of other.staged.assets) await writeFile(path.join(receiverRoot, item.relativePath), other.image);
    const saved = await projects.openReadOnly(root);
    const { savedDeliveryProjectDigest } = await import('../../src/main/services/delivery-provenance');
    const proof = { jobId: randomUUID(), projectSha256: savedDeliveryProjectDigest(saved.project), occurrenceId: randomUUID(),
      startFrame: 3, endFrame: 8, capturedAt: '2026-01-01T00:00:00.000Z', cameraMode: 'static' as const };
    let revision = 1;
    const verify = vi.fn(async () => proof);
    const run = createDesktopAutomationSeries({ userData: folder, performanceDeliveryEvidence: verify,
      readLiveOpeningSnapshot: rootPath => rootPath === root ? { project: saved.project, revision, dirty: false, openInstanceId: 10 } : null });
    const send = (command: Spec) => run({ name: 'series.continuity', seriesId: 'finished', ...command });
    const data = async (command: Spec) => { const result = await send(command); if (!result.ok) throw Error(result.message); return result.data; };
    await data({ action: 'link-episode', episode: { episodeId: 'e1', projectId: stage.staged.id, projectRoot: root,
      productionOrder: 1, label: '源', story: { start: 0, end: 1000 } } });
    await data({ action: 'link-episode', episode: { episodeId: 'e2', projectId: other.staged.id, projectRoot: receiverRoot,
      productionOrder: 2, label: '续集', story: { start: 1000, end: 2000 } } });
    for (const [episodeId, objectId] of [['e1', stage.actor.id], ['e2', other.actor.id]] as const)
      await data({ action: 'bind', binding: { identityId: 'hero', label: '角色', kind: 'character', episodeId, objectId } });
    const resourceRecordId = 'one';
    const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: stage.event.id, startMs: 100, endMs: 300 };
    await data({ action: 'save-resource', resource: { id: resourceRecordId, episodeId: 'e1', resourceId: stage.actionId,
      kind: 'character-action', status: 'unused-candidate', recordedBy: '导演', suitability: '表演', selection },
      sourceLocation: { shotId: IDS.shot, timeMs: 0 } });
    verify.mockImplementationOnce(async () => { revision++; return proof; });
    const ui = WorkbenchPerformanceRequestSchema.parse({ editor: { episodeId: 'e1', projectRoot: root,
      projectId: saved.project.id, revision, openInstanceId: 10 },
      command: { name: 'series.continuity', seriesId: 'finished', action: 'review-performance', resourceRecordId, finishedJobId: proof.jobId } });
    expect(await run(ui.command, ui.editor)).toMatchObject({ ok: false });
    const reviewed = await data({ action: 'review-performance', resourceRecordId, finishedJobId: proof.jobId });
    expect(reviewed.finishedEvidence).toEqual(proof);
    const command = { action: 'approve-resource' as const, resourceRecordId, finishedJobId: proof.jobId,
      expectedDefinitionHash: String(reviewed.definitionHash), expectedPerformanceHash: String(reviewed.performanceHash),
      expectedFinishedEvidenceHash: String(reviewed.finishedEvidenceHash), approval: { director: '导演',
        scope: { kind: 'series' as const }, note: '正式成片', performance: { ...selection, reasonAuthor: '导演', conditions: '原速', usage: 'example' as const } } };
    const { finishedJobId, expectedFinishedEvidenceHash, ...legacyApproval } = command;
    void finishedJobId; void expectedFinishedEvidenceHash;
    await data(legacyApproval);
    const visibleApproval = { note: '正式成片', performance: { ...selection, conditions: '原速' } };
    expect(await data({ action: 'query', episodeId: 'e2', resourceRecordId })).toMatchObject({
      resources: [{ approval: visibleApproval, scopedApprovals: [visibleApproval] }],
    });
    expect(await send({ ...command, expectedFinishedEvidenceHash: '0'.repeat(64) })).toMatchObject({ ok: false });
    expect(await data(command)).toMatchObject({ approval: { finishedEvidence: proof } });
    expect(await data({ action: 'query', episodeId: 'e1', resourceRecordId })).toMatchObject({ resources: [{ scopedApprovals: [{ ...visibleApproval, finishedEvidence: proof, finishedEvidenceSource: 'same-saved-version' }] }] });
    const receiver = await data({ action: 'query', episodeId: 'e2', resourceRecordId, recommendResources: true });
    expect(receiver).toMatchObject({ resources: [{ approval: visibleApproval, scopedApprovals: [visibleApproval] }],
      recommendations: [{ approval: visibleApproval }] });
    expect(JSON.stringify(receiver)).not.toContain(proof.jobId);
    expect(JSON.stringify(receiver)).not.toContain(proof.occurrenceId);
    for (const target of [{ kind: 'series' as const }, { kind: 'character' as const, identityId: 'hero' }])
      await data({ ...command, approval: { ...command.approval, scope: { kind: 'habit', key: 'B54-habit', target, story: { start: 1000, end: 2000 } } } });
    const habitResult = await data({ action: 'query', episodeId: 'e2', openingShotId: IDS.shot, storyTime: 1200,
      habitKey: 'B54-habit', recommendResources: true });
    expect(habitResult).toMatchObject({ habit: { status: 'recommended', candidates: [{ approval: visibleApproval }],
      yielded: [{ recommendation: { approval: visibleApproval } }] } });
    for (const privateValue of [proof.jobId, proof.projectSha256, proof.occurrenceId])
      expect(JSON.stringify(habitResult)).not.toContain(privateValue);
    await projects.save(root, { ...saved.project, name: '更新版' });
    expect(await data({ action: 'query', episodeId: 'e1', resourceRecordId })).toMatchObject({ resources: [{ scopedApprovals: expect.arrayContaining([expect.objectContaining({ finishedEvidenceSource: 'old-or-unavailable-version' })]) }] });
    await data({ action: 'withdraw-approval', resourceRecordId, approvalScope: { kind: 'series' }, performanceUsage: 'example' });
    expect(JSON.stringify(await data({ action: 'query', episodeId: 'e2', resourceRecordId, recommendResources: true }))).not.toContain(proof.jobId);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('B54 waits for the late-opened queue in the real fallback automation session', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-lazy-finished-performance-')));
  const { startDesktopAutomation } = await import('../../src/main/ipc/desktop-automation');
  const { desktopAutomationSocket } = await import('../helpers/desktopAutomationSocket');
  const { EventEmitter } = await import('node:events');
  let close: (() => void) | undefined;
  let finish!: () => void;
  const queueReady = new Promise<void>(resolve => { finish = resolve; });
  try {
    const projects = new ProjectService(), root = path.join(folder, 'source.pandastage');
    const stage = await stagePerformance(projects, root);
    for (const item of stage.staged.assets) await writeFile(path.join(root, item.relativePath), stage.image);
    const saved = await projects.openReadOnly(root);
    const { savedDeliveryProjectDigest } = await import('../../src/main/services/delivery-provenance');
    const proof = { jobId: randomUUID(), projectSha256: savedDeliveryProjectDigest(saved.project), occurrenceId: randomUUID(),
      startFrame: 3, endFrame: 8, capturedAt: '2026-01-01T00:00:00.000Z', cameraMode: 'static' as const };
    const seed = createDesktopAutomationSeries({ userData: folder });
    const call = (command: Spec) => seed({ name: 'series.continuity', seriesId: 'lazy-finished', ...command });
    expect(await call({ action: 'link-episode', episode: { episodeId: 'e1', projectId: stage.staged.id, projectRoot: root,
      productionOrder: 1, label: '源', story: { start: 0, end: 1000 } } })).toMatchObject({ ok: true });
    const resourceRecordId = 'one';
    const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: stage.event.id, startMs: 100, endMs: 300 };
    expect(await call({ action: 'save-resource', resource: { id: resourceRecordId, episodeId: 'e1', resourceId: stage.actionId,
      kind: 'character-action', status: 'unused-candidate', recordedBy: '导演', suitability: '表演', selection } })).toMatchObject({ ok: true });
    const worker = { command: vi.fn(), lookup: vi.fn(), submit: vi.fn(), submitMany: vi.fn(), derive: vi.fn(),
      performanceDeliveryEvidence: vi.fn(async () => proof) };
    let opened = false;
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    close = await startDesktopAutomation({ ipcMain: ipc as never, getWindow: () => null, userData: folder,
      cliFile: 'panda-live.cjs', appVersion: 'test', queueReady,
      get exportQueue() { return opened ? { worker, snapshot: () => null } : undefined; } });
    const send = await desktopAutomationSocket(path.join(folder, (await readdir(folder)).find(name => name.startsWith('desktop-automation-'))!));
    const pending = send('series.continuity', { seriesId: 'lazy-finished', action: 'review-performance', resourceRecordId, finishedJobId: proof.jobId });
    // Attach the handler before releasing the queue so a premature failure is observable.
    const result = pending.then(value => value, error => ({ error }));
    expect((await send('session.info')).ok).toBe(true);
    expect(worker.performanceDeliveryEvidence).not.toHaveBeenCalled();
    opened = true; finish();
    expect(await result).toMatchObject({ ok: true, data: { finishedEvidence: proof } });
    expect(worker.performanceDeliveryEvidence).toHaveBeenCalledTimes(1);
    expect(worker.performanceDeliveryEvidence).toHaveBeenCalledWith(proof.jobId, root, expect.objectContaining({ id: saved.project.id }), expect.any(Object));
  } finally { finish(); close?.(); await rm(folder, { recursive: true, force: true }); }
});
