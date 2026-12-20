import { applyCharacterActionEventSourceMapping } from '../../src/domain/services/CharacterActionCopyService';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CharacterService, evaluateShotAtTime, LayerService, ShotService } from '../../src/domain';
import { authorizeDesktopHistoricalSource } from '../../src/main/ipc/desktop-automation-historical-source';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectResourceImportService, ProjectResourceImportServiceError } from '../../src/main/services/ProjectResourceImportService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopResourceCommand } from '../../src/renderer/shell/desktopAutomationResources';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { DesktopSeriesCommandSchema } from '../../src/shared/desktop-automation-series-api';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { ProjectResourceImportApplyResponseSchema } from '../../src/shared/project-resource-import-api';

it('locates a series performance, previews and binds its imported ID to the formal target, preserving the source', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-series-performance-'));
  try {
    const projectService = new ProjectService();
    const old = await projectService.createAt(directory, '旧集', { name: '旧集' });
    const next = await projectService.createAt(directory, '新集', { name: '新集' });
    const preset = { id: randomUUID(), name: '后退', durationFrames: 12,
      tracks: [{ property: 'transform.offsetX' as const, keys: [
        { frameOffset: 0, value: 0, interpolationToNext: 'linear' as const },
        { frameOffset: 12, value: -45, interpolationToNext: 'linear' as const },
      ] }] };
    await projectService.save(old.projectRoot, { ...old.project, userMotionPresets: [preset] }, 1);
    const donor = await readFile(old.projectFilePath);
    const donorSaved = (await projectService.openReadOnly(old.projectRoot)).project;
    const shotProject = new ShotService().create(next.project, { name: '应用镜头', durationMs: 1700 });
    const shotId = shotProject.shots.at(-1)!.id;
    const current = new LayerService().createControl(shotProject, shotId);
    const layerId = current.layer.id;
    await projectService.save(next.projectRoot, current.project, 1);
    store.open(next.projectRoot, current.project);
    const series = createDesktopAutomationSeries({ userData: directory, projectService });
    const seriesCall = async (command: Record<string, unknown>) => {
      const reply = await series(DesktopSeriesCommandSchema.parse({ name: 'series.continuity', seriesId: 'series', ...command }));
      if (!reply.ok) throw new Error(reply.message);
      return reply.data;
    };
    await seriesCall({ action: 'link-episode', episode: { episodeId: 'old', projectRoot: old.projectRoot,
      projectId: old.project.id, productionOrder: 0, label: '旧集', story: { start: 0, end: 1 } } });
    await seriesCall({ action: 'save-resource', resource: { kind: 'motion-preset', id: 'reaction', episodeId: 'old', resourceId: preset.id,
      status: 'used', recordedBy: '导演', suitability: '后退一步' } });
    const found = await seriesCall({ action: 'locate-resource', resourceRecordId: 'reaction' });
    expect(found).toMatchObject({ evidenceStatus: 'verified', historicalUseSource: {
      sourceProjectId: old.project.id, sourceProjectUpdatedAt: donorSaved.updatedAt,
    }, resources: [{ kind: 'motion-preset', id: preset.id }] });
    const read = (root: string) => {
      const current = store.getSnapshot();
      return current?.projectRoot === root ? { ...current, openInstanceId: store.getProjectInstanceId() } : null;
    };
    const importer = new ProjectResourceImportService({ projectService, getCurrentProjectSnapshot: read });
    const sessionId = randomUUID();
    const session = { sessionId, projectId: next.project.id, instanceId: store.getProjectInstanceId() };
    let preventPlacement = false;
    let importerFinished = false;
    const run = async (name: string, input: Record<string, unknown>) => {
      const command = DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId, appVersion: 'test',
        deadlineMs: Date.now() + 10_000, command: { name, session, expectedRevision: store.getSnapshot()!.revision, ...input } });
      if (command.command.name !== 'resource.preview' && command.command.name !== 'resource.apply') throw new Error('unexpected command');
      return executeDesktopResourceCommand(command, command.command, { selectResourceSource: async () => { throw new Error('unused'); } }, {
        preview: async params => importer.previewImport(params),
        apply: async params => {
          try {
            const result = await importer.importResources(params);
            importerFinished = true;
            return ProjectResourceImportApplyResponseSchema.parse({ ok: true, status: 'completed', ...result });
          } catch (error) {
            if (!(error instanceof ProjectResourceImportServiceError)) throw error;
            return ProjectResourceImportApplyResponseSchema.parse({ ok: false, error: {
              projectRoot: error.projectRoot, code: error.code, message: error.message,
            } });
          }
        },
      }, async () => undefined, () => !preventPlacement || !importerFinished);
    };
    const choose = async (sourceRoot = (found.source as { sourceRoot: string }).sourceRoot) => {
      const snapshot = store.getSnapshot()!;
      const selection = await importer.selectSourceProject({ projectRoot: snapshot.projectRoot, project: snapshot.project,
        baseRevision: snapshot.revision, openInstanceId: store.getProjectInstanceId()! },
      sourceRoot);
      if (!selection.ok || selection.status !== 'selected') throw new Error('Could not select native source.');
      return { sourceToken: selection.sourceToken, resources: found.resources };
    };
    const selected = await choose();
    expect(await run('resource.preview', selected)).toMatchObject({ ok: true, data: { changed: false } });
    const placement = { kind: 'motion-preset', shotId, layerId, timeMs: 0 };
    const historicalUse = { ...found.historicalUseSource as Record<string, unknown>, placement };
    delete (historicalUse as Record<string, unknown>).episodeId;
    const request = (resources: unknown, source: Record<string, unknown> = historicalUse) => {
      const parsed = DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId, appVersion: 'test',
        deadlineMs: Date.now() + 10_000, command: { name: 'resource.apply', session, expectedRevision: 0,
          sourceToken: selected.sourceToken, historicalUse: source, resources } });
      if (parsed.command.name !== 'resource.apply') throw new Error();
      return parsed.command;
    };
    expect(await authorizeDesktopHistoricalSource(request(found.resources), series)).toBe(true);
    expect(await authorizeDesktopHistoricalSource(request([{ kind: 'motion-preset', id: randomUUID() }]), series)).toBe(false);
    const wrongVersion = { ...historicalUse, sourceProjectUpdatedAt: '2000-01-01T00:00:00.000Z' };
    expect(await authorizeDesktopHistoricalSource(request(found.resources, wrongVersion), series)).toBe(false);
    expect(await run('resource.apply', { ...selected, historicalUse: wrongVersion }))
      .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    const copyRoot = path.join(directory, '复制未关联.pandastage');
    await cp(old.projectRoot, copyRoot, { recursive: true });
    expect((await projectService.openReadOnly(copyRoot)).project.id).toBe(old.project.id);
    expect(await run('resource.apply', { ...(await choose(copyRoot)), historicalUse }))
      .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(store.history.getSnapshot().undoCount).toBe(0);
    const applied = await run('resource.apply', { ...selected, historicalUse });
    expect(applied).toMatchObject({ ok: true, data: { revision: 2, dirty: true, historicalUse: {
      status: 'applied', durable: false, source: { projectId: old.project.id, updatedAt: donorSaved.updatedAt, resourceId: preset.id },
      target: { projectId: next.project.id, shotId, layerId }, importedResourceId: expect.any(String),
      importRevision: 1, appliedRevision: 2,
    } } });
    const observe = (project: typeof current.project) => {
      const shot = project.shots.find(item => item.id === shotId)!;
      return evaluateShotAtTime(shot, 500, project).layers.find(item => item.id === layerId)?.x;
    };
    expect(observe(store.getSnapshot()!.project)).toBe(current.layer.x - 45);
    expect((await projectService.openReadOnly(next.projectRoot)).project.userMotionPresets?.[0]?.id).not.toBe(preset.id);
    expect(store.history.getSnapshot().undoCount).toBe(2);
    expect(store.undo()).toBe(true);
    expect(observe(store.getSnapshot()!.project)).toBe(current.layer.x);
    expect(store.redo()).toBe(true);
    expect(observe(store.getSnapshot()!.project)).toBe(current.layer.x - 45);
    await projectService.save(next.projectRoot, store.getSnapshot()!.project, store.getSnapshot()!.revision);
    expect(observe((await projectService.openReadOnly(next.projectRoot)).project)).toBe(current.layer.x - 45);

    // A successful durable import followed by a pause is not an import failure; never replay it.
    importerFinished = false;
    preventPlacement = true;
    const partial = await run('resource.apply', { ...(await choose()), historicalUse });
    expect(partial).toMatchObject({ ok: true, data: { historicalUse: {
      status: 'imported-not-applied', importedResourceId: expect.any(String), retryImport: false,
    } } });
    expect(await readFile(old.projectFilePath)).toEqual(donor);
  } finally {
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it('maps a saved role action to explicitly different Part IDs and evaluates the authored 2x playback', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-series-action-rate-'));
  try {
    const projects = new ProjectService();
    const seed = async (name: string) => {
      const doc = await projects.createAt(directory, name, { name });
      const media = await new AssetImportService({ projectService: projects,
        getCurrentProjectSnapshot: () => ({ project: doc.project, revision: 0 }),
      }).importCandidates({ projectRoot: doc.projectRoot, project: doc.project, baseRevision: 0,
        candidates: [{ sourcePath: path.resolve('tests/fixtures/assets/熊猫 图片.png'), declaredMimeType: 'image/png' }] });
      const asset = media.project.assets[0]!;
      if (asset.kind !== 'image') throw new Error('Expected an imported image');
      const parts = adaptivePartsFixture(asset.id).map(part => ({ ...part, partId: randomUUID(),
        imageMapping: { sourceWidth: asset.width, sourceHeight: asset.height,
          crop: { x: 0, y: 0, width: asset.width, height: asset.height }, exportScale: 1 } }));
      const project = new CharacterService().createAdaptiveParts(media.project, { name, parts });
      const actor = project.characters.at(-1)!;
      return { doc, project, actorId: actor.id, partId: parts[0]!.partId };
    };
    const old = await seed('旧集表演者');
    const next = await seed('新集表演者');
    const action = { id: randomUUID(), name: '明确换角动作', kind: 'layered' as const, tracks: [{
      partId: old.partId, property: 'transform.rotationDeg' as const,
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 500, value: 60 }].map(key => ({
        ...key, interpolationToNext: 'linear' as const,
      })),
    }] };
    await projects.save(old.doc.projectRoot, { ...old.project, characters: old.project.characters.map(actor =>
      actor.id === old.actorId ? { ...actor, actions: [action] } : actor) }, 2);
    const original = await readFile(old.doc.projectFilePath);
    const shotProject = new ShotService().create(next.project, { name: '明显放慢对照', durationMs: 1200 });
    const shotId = shotProject.shots.at(-1)!.id;
    const target = new LayerService().createFromAdaptiveCharacter(shotProject, shotId, next.actorId, { x: 100, y: 100 });
    await projects.save(next.doc.projectRoot, target.project, 2);
    store.open(next.doc.projectRoot, target.project);
    const importer = new ProjectResourceImportService({ projectService: projects,
      getCurrentProjectSnapshot: () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() }) });
    // A Windows short path or a directory alias can differ from the series' canonical path.
    const alias = path.join(directory, '旧集入口.pandastage');
    await symlink(old.doc.projectRoot, alias, 'junction');
    const selected = await importer.selectSourceProject({
      projectRoot: next.doc.projectRoot, project: target.project, baseRevision: 0, openInstanceId: store.getProjectInstanceId()!,
    }, alias, true);
    if (!selected.ok || selected.status !== 'selected') throw new Error('Missing formal donor token.');
    const series = createDesktopAutomationSeries({ userData: directory, projectService: projects });
    const sourceSeries = async (command: Record<string, unknown>) => {
      const reply = await series(DesktopSeriesCommandSchema.parse({ name: 'series.continuity', seriesId: 'action-series', ...command }));
      if (!reply.ok) throw new Error(reply.message);
      return reply.data;
    };
    await sourceSeries({ action: 'link-episode', episode: { episodeId: 'old', projectRoot: old.doc.projectRoot,
      projectId: old.doc.project.id, productionOrder: 0, label: '旧集', story: { start: 0, end: 1 } } });
    await sourceSeries({ action: 'save-resource', resource: { kind: 'character-action', id: 'reaction', episodeId: 'old',
      resourceId: action.id, status: 'used', recordedBy: '导演', suitability: '换角放置' } });
    await sourceSeries({ action: 'link-episode', episode: { episodeId: 'next', projectRoot: next.doc.projectRoot,
      projectId: next.doc.project.id, productionOrder: 1, label: '新集', story: { start: 1, end: 2 } } });
    await sourceSeries({ action: 'approve-resource', resourceRecordId: 'reaction',
      approval: { director: '导演', scope: { kind: 'series' } } });
    const provenance = (await sourceSeries({ action: 'locate-resource', resourceRecordId: 'reaction' })).historicalUseSource as Record<string, unknown>;
    const { seriesId, resourceRecordId, sourceProjectId, sourceRoot, sourceProjectUpdatedAt } = provenance;
    const sessionId = randomUUID();
    const request = (sourceToken = selected.sourceToken, expectedRevision = 0) => DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 10_000,
      command: { name: 'resource.apply', session: { sessionId, projectId: next.project.id, instanceId: store.getProjectInstanceId() },
        expectedRevision, sourceToken, resources: [{
          kind: 'character-action', id: action.id, actionTarget: { characterId: next.actorId, partMap: { [old.partId]: next.partId } },
        }], historicalUse: { seriesId, resourceRecordId, sourceProjectId, sourceRoot, sourceProjectUpdatedAt,
          placement: { kind: 'character-action', shotId, layerId: target.layer.id, startMs: 0, endMs: 750, playbackRate: 2 } } },
    });
    const actionOnly = request().command;
    if (actionOnly.name !== 'resource.apply') throw new Error('Expected Action import.');
    expect(await authorizeDesktopHistoricalSource(actionOnly, series)).toBe(false);
    expect(await authorizeDesktopHistoricalSource(actionOnly, series, old.doc.projectRoot)).toBe(false);
    await sourceSeries({ action: 'withdraw-approval', resourceRecordId: 'reaction' });
    expect(await sourceSeries({ action: 'locate-resource', resourceRecordId: 'reaction' })).toEqual({ evidenceStatus: 'not-approved' });
    expect(await authorizeDesktopHistoricalSource(actionOnly, series, next.doc.projectRoot)).toBe(false);
    await sourceSeries({ action: 'approve-resource', resourceRecordId: 'reaction',
      approval: { director: '导演', scope: { kind: 'work', episodeId: 'next' } } });
    expect(await sourceSeries({ action: 'locate-resource', resourceRecordId: 'reaction' })).toEqual({ evidenceStatus: 'not-approved' });
    expect(await sourceSeries({ action: 'locate-resource', resourceRecordId: 'reaction', target: {
      episodeId: 'next', characterId: next.actorId,
    } })).toMatchObject({ evidenceStatus: 'verified', historicalUseSource: { resourceRecordId: 'reaction' } });
    const apply = async (raw: ReturnType<typeof request>) => {
      if (raw.command.name !== 'resource.apply') throw new Error();
      expect(await authorizeDesktopHistoricalSource(raw.command, series, next.doc.projectRoot)).toBe(true);
      const revision = store.getSnapshot()!.revision;
      return executeDesktopResourceCommand(raw, raw.command, { selectResourceSource: async () => { throw new Error('unused'); } }, {
        preview: async params => importer.previewImport(params),
        apply: async params => ProjectResourceImportApplyResponseSchema.parse({
          ok: true, status: 'completed', ...await importer.importResources(params),
        }),
      }, async () => undefined, () => store.getSnapshot()!.revision >= revision);
    };
    const result = await apply(request());
    if (!result.ok) throw new Error(result.message);
    expect(result).toMatchObject({ ok: true, data: { historicalUse: { status: 'applied', source: { resourceId: action.id },
      importedResourceId: expect.any(String), placementReceipt: { eventId: expect.any(String) },
    } } });
    const applied = store.getSnapshot()!.project;
    const shot = applied.shots.find(item => item.id === shotId)!;
    const placed = shot.timelineEvents.find(event => event.type === 'character-action');
    expect(placed).toMatchObject({ startMs: 0, endMs: 750, layerId: target.layer.id, playbackRate: 2 });
    expect(applied.characters.find(actor => actor.id === next.actorId)?.actions?.[0]).toMatchObject({
      tracks: [{ partId: next.partId, keys: action.tracks[0]!.keys }],
    });
    const frame = (input: typeof shot, ms: number) => evaluateShotAtTime(input, ms, applied).layers
      .find(layer => layer.id === target.layer.id)?.layeredCharacterAction;
    const normalShot = { ...shot, timelineEvents: shot.timelineEvents.map(event => event.type === 'character-action'
      ? { ...event, playbackRate: 1 } : event) };
    expect(frame(shot, 125)?.localTimeMs).toBeCloseTo(250);
    expect(frame(normalShot, 125)?.localTimeMs).toBeCloseTo(125);
    expect(store.history.getSnapshot().undoCount).toBe(2);
    if (placed?.type !== 'character-action') throw new Error('Missing placement');
    await projects.save(next.doc.projectRoot, applied);
    const reopen = async () => {
      const current = (await projects.openReadOnly(next.doc.projectRoot)).project;
      store.open(next.doc.projectRoot, current);
      const source = await importer.selectSourceProject({ projectRoot: next.doc.projectRoot, project: current,
        baseRevision: 0, openInstanceId: store.getProjectInstanceId()! }, alias, true);
      if (!source.ok || source.status !== 'selected') throw new Error('Missing refreshed donor token');
      return source.sourceToken;
    };
    expect(await apply(request(await reopen()))).toMatchObject({ ok: true, data: { changed: false, historicalUse: {
      status: 'no-change', durable: true, placementReceipt: { eventId: placed.id },
    } } });
    expect(store.history.getSnapshot().undoCount).toBe(0);
    expect(await sourceSeries({ action: 'record-resource-use', resourceRecordId: 'reaction',
      use: { episodeId: 'next', shotId, layerId: target.layer.id, eventId: placed.id } })).toMatchObject({
      status: 'recorded', use: { sourceActionId: action.id, actionId: placed.actionId, eventId: placed.id },
    });
    const modified = applyCharacterActionEventSourceMapping(store.getSnapshot()!.project,
      { shotId, layerId: target.layer.id, eventId: placed.id }, { sourceStartMs: 125, sourceEndMs: 375, reverse: true });
    await projects.save(next.doc.projectRoot, modified);
    expect(await apply(request(await reopen()))).toMatchObject({ ok: true, data: { changed: false, historicalUse: {
      status: 'imported-not-applied', retryImport: false, importedResourceId: placed.actionId,
    } } });
    expect(store.getSnapshot()!.project.shots.find(item => item.id === shotId)?.timelineEvents).toMatchObject([
      { id: placed.id, sourceStartMs: 125, sourceEndMs: 375, reverse: true },
    ]);
    expect(await readFile(old.doc.projectFilePath)).toEqual(original);
  } finally {
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
