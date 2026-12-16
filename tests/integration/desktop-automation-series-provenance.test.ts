import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { applyActionRecipe, ProjectSchema, saveActionRecipe } from '../../src/domain';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import type { DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from '../unit/domain/testProject';

it('proves a real saved Action use and preserves it across approval withdrawal, source changes and migration', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-provenance-'));
  try {
    const projects = new ProjectService();
    const root = path.join(folder, 'episode.pandastage');
    const created = await projects.create(root, { name: '话剧试镜' });
    const project = graphicFaceProject();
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
    const unchanged = await readFile(savedFile, 'utf8');
    const userData = path.join(folder, 'app');
    let series = createDesktopAutomationSeries({ userData });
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
    const resource = { id: 'door', episodeId: episode.episodeId, kind: 'character-action' as const, resourceId: actionId,
      status: 'unused-candidate' as const, recordedBy: 'Editor', suitability: '开门表演' };
    await data({ action: 'save-resource', resource, sourceLocation: { shotId: IDS.shot, timeMs: 0 } });
    const use = { episodeId: episode.episodeId, shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id };
    expect(await send({ action: 'record-resource-use', resourceRecordId: resource.id, use: { ...use, eventId: randomUUID() } })).toMatchObject({ ok: false });
    expect(await data({ action: 'query', resourceStatus: 'unused-candidate' })).toMatchObject({
      resources: [{ id: 'door', useStatus: 'not-recorded', actualUses: [] }],
    });
    expect(await data({ action: 'record-resource-use', resourceRecordId: resource.id, use })).toMatchObject({
      status: 'recorded', use: { ...use, startMs: 0, endMs: 500, actionId },
    });
    expect(await data({ action: 'record-resource-use', resourceRecordId: resource.id, use })).toMatchObject({ status: 'already-recorded' });
    await data({ action: 'approve-resource', resourceRecordId: resource.id, approval: { director: 'Director', scope: { kind: 'work', episodeId: 'e1' } } });
    expect(await data({ action: 'query', resourceStatus: 'director-approved' })).toMatchObject({
      resources: [{ id: 'door', useStatus: 'recorded-from-native', approval: { director: 'Director' }, actualUses: [{ evidenceStatus: 'verified' }] }],
    });
    expect(await data({ action: 'withdraw-approval', resourceRecordId: resource.id })).toMatchObject({ withdrawn: true, actualUseCount: 1 });
    series = createDesktopAutomationSeries({ userData });
    expect(await data({ action: 'query', resourceStatus: 'director-approved' })).toMatchObject({ resources: [] });
    const uses = () => data({ action: 'query', resourceStatus: 'used' });
    expect(await uses()).toMatchObject({ resources: [{ id: 'door', actualUses: [{ evidenceStatus: 'verified' }] }] });
    expect(await readFile(savedFile, 'utf8')).toBe(unchanged);

    const moved = path.join(folder, 'moved.pandastage');
    await rename(root, moved);
    expect(await uses()).toMatchObject({ resources: [{ id: 'door', evidenceStatus: 'unavailable', actualUses: [{ evidenceStatus: 'unavailable' }] }] });
    await link(moved);
    expect(await uses()).toMatchObject({ resources: [{ id: 'door', evidenceStatus: 'verified', actualUses: [{ evidenceStatus: 'verified' }] }] });
    await projects.save(moved, {
      ...staged, characters: staged.characters.map(item => item.id === actor.id ? { ...actor, actions: [{ ...action, name: '改版动作' }] } : item),
    });
    expect(await data({ action: 'locate-resource', resourceRecordId: resource.id })).toMatchObject({ evidenceStatus: 'stale' });
    expect(await uses()).toMatchObject({ resources: [{ id: 'door', evidenceStatus: 'stale', actualUses: [{ evidenceStatus: 'stale' }] }] });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
