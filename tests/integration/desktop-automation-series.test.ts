import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain/models';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { LayerService } from '../../src/domain/services/LayerService';
import { ShotService } from '../../src/domain/services/ShotService';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import type { DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';

it('keeps a persisted series across three native projects, revalidates only requested evidence, and does not write source works', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-'));
  try {
    let opened = 0;
    let reads = 0;
    const service = new ProjectService({ onProjectOpened: () => { opened++; } });
    const userData = path.join(folder, 'app');
    async function episode(episodeId: string, productionOrder: number, start: number, x: number) {
      const projectRoot = path.join(folder, `${episodeId}.pandastage`);
      let project: Project = (await service.create(projectRoot, { name: episodeId })).project;
      const assetId = randomUUID();
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
      await writeFile(path.join(projectRoot, 'assets', 'actor.svg'), svg);
      project = { ...project, assets: [...project.assets, { id: assetId, name: 'Hero', kind: 'image',
        relativePath: 'assets/actor.svg', mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'character', keywords: [] }] };
      project = new CharacterService().create(project, { name: '同名演员', expressions: [{ name: '默认', assetId }] });
      const actor = project.characters.at(-1)!;
      if (actor.mode !== 'single-image') throw Error('Expected a simple actor.');
      if (!project.shots.length) project = new ShotService().create(project, { name: '开场', durationMs: 1000 });
      const shotId = project.shots[0]!.id;
      const placed = new LayerService().createFromAsset(project, shotId, {
        version: 2, type: 'character-expression', characterId: actor.id,
        expressionId: actor.defaultExpressionId, assetId, position: { x, y: 180 },
      });
      project = new ShotService().saveShotTemplate(placed.project, shotId, { name: '候选动作镜头' });
      await service.save(projectRoot, project);
      return {
        assetId, episodeId, projectId: project.id, productionOrder, label: episodeId, story: { start, end: start + 99 },
        projectRoot, actorId: actor.id, layerId: placed.layer.id, shotId, project,
        template: project.shotTemplates!.at(-1)!,
      };
    }
    const source = await episode('ep1', 1, 0, 200);
    const flashback = await episode('flashback-produced-last', 3, 100, 380);
    const next = await episode('ep3', 2, 200, 200);
    const original = await readFile(path.join(source.projectRoot, 'project.json'), 'utf8');
    const firstOpenCount = opened;
    const projectService = { openReadOnly: (root: string) => { reads++; return service.openReadOnly(root); } };
    const requestSaved = vi.fn<NonNullable<Parameters<typeof createDesktopAutomationSeries>[0]['frameObservation']>['requestSaved']>(
      ({ jobId }) => ({ ok: true, data: { jobId, status: 'running' } }),
    );
    const claimedExport = randomUUID();
    const session = () => createDesktopAutomationSeries({ userData, projectService, frameObservation: { requestSaved },
      exportUsesJobId: id => id === claimedExport });
    let run = session();
    type Spec = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const send = (command: Spec) => run({ name: 'series.continuity', seriesId: 'demo', ...command });
    const data = async (command: Spec) => {
      const result = await send(command);
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    for (const p of [source, flashback, next]) {
      const { projectRoot, projectId, productionOrder, label, story, episodeId } = p;
      await data({ action: 'link-episode', episode: { projectRoot, projectId, productionOrder, label, story, episodeId } });
      await data({ action: 'bind', binding: { identityId: p === flashback ? 'different-hero' : 'hero',
        kind: 'character', label: '同名演员', episodeId, objectId: p.actorId } });
    }
    const context = { identityId: 'hero', episodeId: 'ep1', topic: 'injury', story: { start: 10, end: 180 } };
    await Promise.all([
      data({ action: 'record', context, factId: 'injury1', kind: 'story-declaration', value: 'left hand', declaredBy: 'Director' }),
      data({ action: 'record', context, factId: 'injury2', kind: 'story-declaration', value: 'right hand', declaredBy: 'Script' }),
      data({ action: 'record', context, factId: 'guess', kind: 'creative-inference', value: 'probably left', declaredBy: 'Editor' }),
    ]);
    await data({ action: 'capture', context: { ...context, topic: 'pose' }, factId: 'pose',
      evidence: { shotId: source.shotId, layerId: source.layerId, timeMs: 0 } });
    await data({ action: 'save-resource', resource: { id: 'rehearsal-provenance', episodeId: 'ep1',
      resourceId: source.template.id, kind: 'shot-template', status: 'director-approved', recordedBy: 'Director',
      suitability: 'Doorway reaction', scope: 'episode 3' } });
    const beforeQuery = reads;
    run = session();
    const overview = await data({ action: 'query', episodeId: 'ep3', resourceStatus: 'director-approved' });
    expect(overview).toMatchObject({
      previousEpisode: { episodeId: flashback.episodeId, productionOrder: 3 },
      facts: expect.arrayContaining([
        expect.objectContaining({ id: 'injury1', evidenceStatus: 'declared', conflicts: ['injury2'] }),
        expect.objectContaining({ id: 'guess', evidenceStatus: 'inferred', conflicts: [] }),
        expect.objectContaining({ id: 'pose', evidenceStatus: 'verified', projectId: source.projectId,
          state: expect.objectContaining({ projection: expect.objectContaining({ x: 200, y: 180 }) }) }),
      ]),
      resources: [expect.objectContaining({ id: 'rehearsal-provenance', name: '候选动作镜头', evidenceStatus: 'verified' })],
    });
    expect(reads - beforeQuery).toBe(1);
    expect(await data({ action: 'query', identityIds: ['different-hero'] })).toMatchObject({ facts: [] });
    expect(await data({ action: 'query', topic: 'injury', storyTime: 180 })).toMatchObject({ facts: [] });
    expect(await readFile(path.join(source.projectRoot, 'project.json'), 'utf8')).toBe(original);
    expect(opened).toBe(firstOpenCount);

    expect(source.projectId).not.toBe(next.projectId);
    expect(source.actorId).not.toBe(next.actorId);
    expect(source.assetId).not.toBe(next.assetId);
    const capture = (episode: typeof source, topic: string, suffix: string) => data({
      action: 'capture', context: { ...context, topic, episodeId: episode.episodeId, story: { start: 300, end: 330 } },
      factId: topic + suffix, evidence: { shotId: episode.shotId, layerId: episode.layerId, timeMs: 0 },
    });
    const pose = () => data({ action: 'query', identityIds: ['hero'], topic: 'pose', storyTime: 315 });
    const appearance = () => data({ action: 'query', identityIds: ['hero'], topic: 'appearance', storyTime: 315 });
    await capture(source, 'pose', 'A');
    await capture(next, 'pose', 'B');
    await capture(source, 'appearance', 'A');
    await capture(next, 'appearance', 'B');
    expect(await pose()).toMatchObject({ facts: [
      { id: 'poseA', conflicts: [], comparisonIssues: [], state: { projection: { assetId: source.assetId } } },
      { id: 'poseB', conflicts: [], comparisonIssues: [], state: { projection: { assetId: next.assetId } } },
    ] });
    expect(await appearance()).toMatchObject({ facts: [
      { id: 'appearanceA', conflicts: [], comparisonIssues: [{ factId: 'appearanceB', reasons: ['cross-project-appearance-unverified'] }] },
      { id: 'appearanceB', conflicts: [], comparisonIssues: [{ factId: 'appearanceA', reasons: ['cross-project-appearance-unverified'] }] },
    ] });

    const changed = { ...next.project, shots: next.project.shots.map(shot => ({
      ...shot, layers: shot.layers.map(layer => layer.id === next.layerId ? { ...layer, x: 310 } : layer),
    })) };
    await service.save(next.projectRoot, changed);
    expect(await pose()).toMatchObject({ facts: [
      { id: 'poseA', conflicts: [], comparisonIssues: [{ factId: 'poseB', reasons: ['unverified-source'] }] },
      { id: 'poseB', conflicts: [], evidenceStatus: 'stale' },
    ] });
    await capture(next, 'pose', 'B');
    expect(await pose()).toMatchObject({ facts: [
      { id: 'poseA', conflicts: ['poseB'] }, { id: 'poseB', conflicts: ['poseA'] },
    ] });
    await capture(source, 'PoSiTiOn', 'A');
    await capture(next, '站位', 'B');
    await capture(source, 'visibility', 'C');
    await data({ action: 'capture', context: { ...context, topic: 'position', story: { start: 330, end: 350 } },
      factId: 'adjacent-position', evidence: { shotId: source.shotId, layerId: source.layerId, timeMs: 0 } });
    const aliasPeers = [
      { id: 'PoSiTiOnA', context: { topic: 'PoSiTiOn' }, conflicts: ['站位B'] },
      { id: '站位B', context: { topic: '站位' }, conflicts: ['PoSiTiOnA'] },
    ];
    for (const input of ['  POSITION  ', '站位']) {
      expect(await data({ action: 'query', identityIds: ['hero'], topic: input, storyTime: 315 })).toMatchObject({
        facts: expect.arrayContaining(aliasPeers.map(fact => expect.objectContaining({
          ...fact, context: expect.objectContaining(fact.context),
        }))),
      });
    }
    expect(await data({ action: 'query', topic: '站位' })).toMatchObject({
      facts: expect.arrayContaining([expect.objectContaining({ id: 'adjacent-position', conflicts: [] })]),
    });
    expect(await data({ action: 'query', topic: 'VISIBILITY', storyTime: 315 })).toMatchObject({
      facts: [{ id: 'visibilityC', conflicts: [] }],
    });
    expect(await data({ action: 'query', topic: '站位', storyTime: 330 })).toMatchObject({
      facts: [{ id: 'adjacent-position', conflicts: [] }],
    });
    await data({ action: 'link-episode', episode: { projectRoot: next.projectRoot, projectId: next.projectId,
      episodeId: next.episodeId, productionOrder: next.productionOrder, label: next.label, story: { start: 99, end: 150 } } });
    expect(await data({ action: 'query', episodeId: next.episodeId, openingShotId: next.shotId })).toMatchObject({
      opening: { status: 'compared', previousEpisodeId: source.episodeId, previousShotId: source.shotId, observations: [
        { identityId: 'hero', status: 'compared', previous: { projectId: source.projectId },
          current: { projectId: next.projectId }, changes: ['x'] },
      ] },
    });
    expect(await data({ action: 'locate-evidence', factId: 'pose' })).toMatchObject({
      evidenceStatus: 'verified', projectId: source.projectId, requiresMatchingOpenProject: true,
      observe: { name: 'observe.frames', shotId: source.shotId, samples: { kind: 'times', timesMs: [0] } },
    });
    expect(await data({ action: 'locate-resource', resourceRecordId: 'rehearsal-provenance' })).toMatchObject({
      evidenceStatus: 'verified', projectId: source.projectId,
      source: { name: 'resource.source' }, resources: [{ kind: 'shot-template', id: source.template.id }],
    });

    const jobId = randomUUID();
    expect(await data({ action: 'observe-evidence', factId: 'pose', jobId })).toMatchObject({ jobId, status: 'running' });
    expect(requestSaved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      jobId, shotId: source.shotId, timeMs: 0, sourceVersion: expect.any(String),
      project: expect.objectContaining({ id: source.projectId }),
    }));
    expect(await send({ action: 'observe-history', episodeId: source.episodeId, shotId: source.shotId, timeMs: 42,
      jobId: claimedExport })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const directJob = randomUUID();
    expect(await data({ action: 'observe-history', episodeId: source.episodeId, shotId: source.shotId, timeMs: 42,
      jobId: directJob })).toMatchObject({ jobId: directJob, status: 'running' });
    expect(requestSaved).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: directJob, timeMs: 42 }));
    expect(await send({ action: 'observe-history', episodeId: source.episodeId, shotId: next.shotId, timeMs: 0,
      jobId: randomUUID() })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    const moved = path.join(folder, 'moved.pandastage');
    await rename(source.projectRoot, moved);
    const poseEvidence = () => data({ action: 'query', identityIds: ['hero'], topic: 'pose', storyTime: 50 });
    expect(await poseEvidence()).toMatchObject({ facts: [expect.objectContaining({ evidenceStatus: 'unavailable' })] });
    expect(await data({ action: 'locate-evidence', factId: 'pose' })).toEqual({ evidenceStatus: 'unavailable' });
    const { projectId, episodeId, productionOrder, label, story } = source;
    expect(await send({ action: 'link-episode', episode: { projectRoot: next.projectRoot, projectId,
      episodeId, productionOrder, label, story } })).toMatchObject({ ok: false });
    await data({ action: 'link-episode', episode: { projectRoot: moved, projectId, episodeId, productionOrder, label, story } });
    expect(await poseEvidence()).toMatchObject({ facts: [expect.objectContaining({ evidenceStatus: 'verified' })] });
    await service.save(moved, { ...source.project, shots: source.project.shots.map(shot => ({
      ...shot, layers: shot.layers.map(layer => layer.id === source.layerId ? { ...layer, x: layer.x + 50 } : layer),
    })) });
    expect(await poseEvidence()).toMatchObject({ facts: [expect.objectContaining({ evidenceStatus: 'stale' })] });
    expect(await send({ action: 'observe-evidence', factId: 'pose', jobId: randomUUID() })).toMatchObject({
      ok: false, code: 'REVISION_CONFLICT',
    });
    expect(requestSaved).toHaveBeenCalledTimes(2);
    await data({ action: 'withdraw', factId: 'injury2' });
    await data({ action: 'withdraw-resource', resourceRecordId: 'rehearsal-provenance' });
    expect(await data({ action: 'query', topic: 'injury', resourceStatus: 'director-approved' })).toMatchObject({
      facts: expect.arrayContaining([expect.objectContaining({ id: 'injury1', conflicts: [] })]), resources: [],
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 10_000);
