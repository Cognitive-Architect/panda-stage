import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { applyActionRecipe, ProjectSchema, saveActionRecipe } from '../../src/domain';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { SeriesPerformanceHandoffPacketSchema, type DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from '../unit/domain/testProject';

it('proves a real saved Action use and preserves it across approval withdrawal, source changes and migration', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-provenance-'));
  try {
    const projects = new ProjectService();
    const root = path.join(folder, 'episode.pandastage');
    const created = await projects.create(root, { name: '话剧试镜' });
    const fixture = graphicFaceProject();
    const image = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
    const sha256 = createHash('sha256').update(image).digest('hex');
    const project = ProjectSchema.parse({ ...fixture,
      assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + path.basename(asset.relativePath),
        ...(asset.sha256 ? { sha256 } : {}) })),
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
    const savedFile = path.join(root, 'project.json');
    const userData = path.join(folder, 'app');
    let openEditor = { project: staged, revision: 2, openInstanceId: 17, dirty: false };
    let series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor });
    type Spec = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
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
    const performance = { ...selection, reasonAuthor: 'Agent draft', conditions: '普通戏不要僵直',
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
      ...tokens, approval } as const;
    expect(await series(uiApproval, { ...uiScope, revision: 3 })).toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect(await series(uiApproval, { ...uiScope, projectRoot: otherRoot })).toMatchObject({ ok: false });
    const editorAlias = path.join(folder, 'editor-project-alias');
    await symlink(root, editorAlias, 'junction');
    expect(await series(uiApproval, { ...uiScope, projectRoot: editorAlias })).toMatchObject({ ok: true });
    const exact = { seriesId: 'series', resourceRecordId: resource.id, ...selection };
    expect(await series.searchApprovedRange(exact, otherProject, otherRoot)).toBeNull();
    expect(await series.searchApprovedRange({ ...exact, startMs: 99 }, staged, root)).toBeNull();
    expect(await series.observeSearchFrame(exact, exact.endMs, randomUUID(), staged, root)).toMatchObject({ ok: false });
    expect(await series.searchApprovedRange(exact, staged, otherRoot)).toBeNull();
    const canonicalRoot = await realpath(root);
    for (const currentRoot of [root, canonicalRoot, editorAlias]) {
      expect(await series.searchApprovedRange(exact, staged, currentRoot)).toMatchObject({
        root: canonicalRoot, resourceId: actionId, episodeId: 'e1',
      });
    }
    await rm(editorAlias);

    expect(await suggestions()).toMatchObject({ recommendations: [{ resourceRecordId: resource.id,
      sourcePin: { definitionHash: firstPin.definitionHash }, approval: { performance } }], counterexamples: [] });
    const styledApproval = { director: 'Director', scope: { kind: 'style' as const, label: '机器人戏' }, performance,
      note: '可借僵硬节奏' };
    await data({ action: 'approve-resource', resourceRecordId: resource.id, ...tokens,
      approval: { ...approval, performance: { ...performance, usage: 'counterexample' } } });
    await data({ action: 'withdraw-approval', resourceRecordId: resource.id, approvalScope: approval.scope, performanceUsage: 'example' });
    await data({ action: 'approve-resource', resourceRecordId: resource.id, ...tokens, approval: styledApproval });
    await data({ action: 'save-resource', resource: { ...resource, selection: { ...selection, comparisonId: 'updated-reference-note' } } });
    expect(await suggestions()).toMatchObject({ recommendations: [], counterexamples: [{ resourceRecordId: resource.id }] });
    expect(await suggestions('机器人戏')).toMatchObject({
      recommendations: [{ resourceRecordId: resource.id, approval: { note: '可借僵硬节奏' } }],
      counterexamples: [{ resourceRecordId: resource.id }],
    });
    const receivingScope = { episodeId: 'e2', projectRoot: otherRoot, projectId: otherProject.id, revision: 2, openInstanceId: 17 };
    openEditor = { ...openEditor, project: otherProject };
    const excludeCommand = { name: 'series.continuity' as const, seriesId: 'series', action: 'exclude-resource' as const,
      resourceRecordId: resource.id, scope: { kind: 'work' as const, episodeId: 'e2' }, excluded: true };
    expect(await series({ ...excludeCommand, scope: { kind: 'work', episodeId: 'e1' } }, receivingScope)).toMatchObject({ ok: false });
    expect(await series(excludeCommand, receivingScope)).toMatchObject({ ok: true });
    expect(await data({ action: 'query', episodeId: 'e2', recommendResources: true, recommendationStyle: '机器人戏' })).toMatchObject({
      recommendations: [], excludedRecommendations: [{ resourceRecordId: 'door', excludedInCurrentWork: true }],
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
      expect(await series.listSearchRanges(otherProject, currentRoot)).toMatchObject([{ range: exact }]);
    }
    expect(await series.listSearchRanges(otherProject, moved)).toEqual([]);
    await rm(otherAlias);
    await projects.save(moved, {
      ...staged, characters: staged.characters.map(item => item.id === actor.id ? { ...actor, actions: [{ ...action, placement: { ...action.placement, offsetX: 3 } }] } : item),
    });
    expect(await data({ action: 'locate-resource', resourceRecordId: resource.id })).toMatchObject({ evidenceStatus: 'stale' });
    expect(await data({ action: 'query', episodeId: 'e1', recommendResources: true })).toMatchObject({ recommendations: [] });
    const secondPin = (await data({ action: 'save-resource', resource })).sourcePin as { definitionHash: string };
    expect(secondPin.definitionHash).not.toBe(firstPin.definitionHash);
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
    // The exact-workbench and Agent query agree, without installing a style.
    const occasions = [500, 1000, 1500, 2000, 2500].map(startMs => ({ ...event, id: randomUUID(), startMs, endMs: startMs + 500 }));
    const rehearsal = ProjectSchema.parse({ ...staged, shots: staged.shots.map(shot => shot.id === IDS.shot ?
      { ...shot, timelineEvents: [...shot.timelineEvents, ...occasions] } : shot) });
    await projects.save(moved, rehearsal);
    openEditor = { ...openEditor, project: rehearsal };
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => openEditor });
    const shotSelection = (index: number) => ({ ...selection, eventId: occasions[index]!.id,
      startMs: occasions[index]!.startMs + 100, endMs: occasions[index]!.startMs + 300 });
    const recordStyle = async (id: string, index: number, motive: 'intentional' | 'constraint',
      usage: 'example' | 'counterexample' = 'example', purpose = '慢慢揭晓') => {
      const selected = shotSelection(index);
      await data({ action: 'save-resource', resource: { ...resource, id, selection: selected } });
      const proof = await data({ action: 'review-performance', resourceRecordId: id });
      await data({ action: 'approve-resource', resourceRecordId: id, expectedDefinitionHash: proof.definitionHash as string,
        expectedPerformanceHash: proof.performanceHash as string,
        approval: { ...styledApproval, note: '理由 ' + id, performance: {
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
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
