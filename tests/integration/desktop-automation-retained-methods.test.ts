import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { applyActionRecipe, ProjectSchema, saveActionRecipe } from '../../src/domain';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { WorkbenchPerformanceRequestSchema, type DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from '../unit/domain/testProject';

it('pages the exact in-scope retained methods and stops showing cleared history', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-retained-methods-'));
  try {
    const projects = new ProjectService();
    const source = await projects.createAt(directory, '原集', { name: '原集' });
    const target = await projects.createAt(directory, '本集', { name: '本集' });
    const fixture = graphicFaceProject();
    const actor = fixture.characters[0]!;
    const action = { id: randomUUID(), name: '走位', animationId: FACE_GRAPHIC_ID,
      placement: { offsetX: 0, offsetY: 0, scale: 1 } };
    const stepId = randomUUID();
    const library = saveActionRecipe(ProjectSchema.parse({ ...fixture, id: source.project.id,
      characters: [{ ...actor, actions: [action] }, ...fixture.characters.slice(1)] }),
    { name: '走位', steps: [{ id: stepId, kind: 'action', offsetMs: 0, durationMs: 500 }] });
    const staged = applyActionRecipe(library, library.actionRecipes![0]!.id,
      { shotId: IDS.shot, layerId: IDS.layerChar, startMs: 0 }, { [stepId]: action.id });
    await projects.save(source.projectRoot, staged);
    const event = staged.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!;
    let editorAvailable = true;
    let switchOnSourceRead = false;
    const canonicalSource = await realpath(source.projectRoot);
    const series = createDesktopAutomationSeries({ userData: directory, projectService: {
      openReadOnly: root => {
        if (switchOnSourceRead && root === canonicalSource) editorAvailable = false;
        return projects.openReadOnly(root);
      },
    }, readLiveOpeningSnapshot: () => editorAvailable
      ? { project: target.project, revision: 0, openInstanceId: 2, dirty: false } : null });
    type Request = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const call = async (action: Request) => {
      const result = await series({ name: 'series.continuity', seriesId: 'retained', ...action });
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    for (const [index, document] of [source, target].entries()) {
      await call({ action: 'link-episode', episode: { episodeId: String(index + 1), projectId: document.project.id,
        projectRoot: document.projectRoot, label: document.project.name, productionOrder: index,
        story: { start: index, end: index + 1 } } });
    }
    const performance = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: event.id, startMs: 0, endMs: 250,
      usage: 'example' as const, reasonAuthor: '导演', conditions: '站稳' };
    for (let n = 0; n <= 26; n++) {
      const resourceRecordId = 'note-' + n;
      await call({ action: 'save-resource', resource: { id: resourceRecordId, kind: 'character-action', episodeId: '1',
        resourceId: action.id, suitability: '走位', status: 'unused-candidate', recordedBy: '导演', selection: {
          shotId: performance.shotId, layerId: performance.layerId, eventId: performance.eventId,
          startMs: performance.startMs, endMs: performance.endMs,
        } } });
      const checked = await call({ action: 'review-performance', resourceRecordId });
      await call({ action: 'approve-resource', resourceRecordId,
        expectedDefinitionHash: String(checked.definitionHash), expectedPerformanceHash: String(checked.performanceHash),
        approval: { scope: n === 1 ? { kind: 'work', episodeId: '1' } : { kind: 'series' }, director: '导演',
          note: '说明 ' + n, performance, ...(n !== 0 && { retainMethodText: true }) } });
    }
    const query = { name: 'series.continuity' as const, seriesId: 'retained', action: 'query' as const, episodeId: '2',
      recommendResources: true as const };
    const notes = (data: Record<string, unknown>) => (data.retainedMethods as { text: string }[]).map(row => row.text);
    const first = await call({ action: 'query', episodeId: '2', recommendResources: true, limit: 24 });
    expect(first.retainedNextOffset).toBe(24);
    expect(notes(first)).toEqual(Array.from({ length: 24 }, (_, i) => '说明 ' + (i + 2)));
    const tail = await call({ action: 'query', episodeId: '2', recommendResources: true, offset: 24, limit: 24 });
    expect(notes(tail)).toEqual(['说明 26']);
    expect(tail.retainedNextOffset).toBeNull();
    expect(notes(await call({ action: 'query', episodeId: '2', recommendResources: true, retainedOffset: 24 }))).toEqual(['说明 26']);
    const workbench = WorkbenchPerformanceRequestSchema.parse({ editor: { projectRoot: target.projectRoot, projectId: target.project.id,
      revision: 0, openInstanceId: 2, episodeId: '2' }, command: { ...query, retainedOffset: 24 } });
    expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: { retainedMethods: [{ text: '说明 26' }], retainedNextOffset: null } });
    switchOnSourceRead = true;
    expect(await series(workbench.command, workbench.editor)).toEqual({
      ok: false, code: 'INVALID_REQUEST', message: '工程已切换，重新打开场记。',
    });
    switchOnSourceRead = false;
    editorAvailable = true;
    const offline = source.projectRoot + '.offline';
    await rename(source.projectRoot, offline);
    expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: {
      retainedMethods: [{ text: '说明 26', sourceEvidence: 'unavailable' }],
    } });
    await call({ action: 'withdraw-approval', resourceRecordId: 'note-26' });
    expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: {
      retainedMethods: [{ text: '说明 26', sourceEvidence: 'withdrawn' }],
    } });
    const removing = await call({ action: 'preview-performance-removal', resourceRecordId: 'note-26' });
    await call({ action: 'clear-performance-history', resourceRecordId: 'note-26', expectedHistoryHash: String(removing.historyHash) });
    expect(await series(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: { retainedMethods: [], retainedNextOffset: null } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
