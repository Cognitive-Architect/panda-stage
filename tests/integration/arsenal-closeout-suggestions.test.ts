import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ShotService } from '../../src/domain/services/ShotService';
import { buildProject, IDS } from '../unit/domain/testProject';
import { ProjectSchema } from '../../src/domain/models/project';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import type { DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';

type Spec = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
it('suggests saved finalized shot candidates only, preserves explicit declines and deduplicates retained choices without touching the project', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'arsenal-closeout-'));
  try {
    const service = new ProjectService();
    const root = path.join(folder, 'episode.pandastage'), userData = path.join(folder, 'app');
    const created = (await service.create(root, { name: '收工' })).project;
    const fixture = buildProject();
    const soundId = '10000000-0000-4000-8000-000000000099', clipId = '10000000-0000-4000-8000-000000000098';
    let project = ProjectSchema.parse({ ...fixture, id: created.id,
      assets: [...fixture.assets, { id: soundId, kind: 'audio', name: '街声', relativePath: 'street.wav', mimeType: 'audio/wav',
        durationMs: 1000, metadata: { status: 'ready', warnings: [] } }],
      shots: fixture.shots.map(shot => ({ ...shot, name: '修后定稿', audioClips: [{ id: clipId, name: '街声', role: 'sfx',
        startMs: 100, endMs: 400, assetId: soundId, volume: 1 }] })) });
    project = editShotApproval(project, IDS.shot, 'finalize');
    const ids: string[] = [IDS.shot];
    for (const name of ['已留存', '明确不要', '未定稿']) {
      project = new ShotService().create(project, { name, durationMs: 1000 });
      const shot = project.shots.at(-1)!;
      ids.push(shot.id);
      if (name !== '未定稿') project = editShotApproval(project, shot.id, 'finalize');
    }
    await service.save(root, project);
    const bytes = await readFile(path.join(root, 'project.json'));
    const liveEditor = { project: (await service.openReadOnly(root)).project, revision: 1, openInstanceId: 9, dirty: false };
    const scope = { projectRoot: root, projectId: project.id, revision: 1, openInstanceId: 9, episodeId: 'e1' };
    let series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => liveEditor });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 's', ...command });
    const read = async (command: Spec) => { const value = await send(command); if (!value.ok) throw Error(value.message); return value.data; };
    await read({ action: 'link-episode', episode: { episodeId: 'e1', projectRoot: root, projectId: project.id, label: '一集', productionOrder: 1, story: { start: 0, end: 1000 } } });
    await read({ action: 'save-resource', resource: { id: 'existing', episodeId: 'e1', kind: 'whole-shot', resourceId: ids[1]!, status: 'unused-candidate', recordedBy: '导演', suitability: '旧留存' } });
    const suggestions = () => read({ action: 'suggest-closeout', episodeId: 'e1' });
    const first = await suggestions();
    expect(await series({ name: 'series.continuity', seriesId: 's', action: 'suggest-closeout', episodeId: 'e1' }, scope)).toMatchObject({ ok: true });
    expect(first).toMatchObject({ scope: 'saved-finalized-shot-inputs', retained: 0, otherVersion: 1, dismissed: 0, suggestions: [{ shotId: ids[0] }, { shotId: ids[2] }] });
    const rows = first.suggestions as { shotId: string; token: string }[];
    const keep = { action: 'decide-closeout' as const, episodeId: 'e1', shotId: rows[0]!.shotId, token: rows[0]!.token, decision: 'keep' as const, recordedBy: '导演' };
    const dismiss = { ...keep, shotId: rows[1]!.shotId, token: rows[1]!.token, decision: 'dismiss' as const };
    expect(await send({ ...keep, token: 'f'.repeat(64) })).toMatchObject({ ok: false });
    expect(await read(dismiss)).toMatchObject({ status: 'dismissed', affectsSavedProjects: false });
    const retained = await read(keep);
    expect(retained).toMatchObject({ status: 'retained', affectsSavedProjects: false });
    series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => liveEditor });
    expect(await read(keep)).toMatchObject({ status: 'retained', resourceRecordId: retained.resourceRecordId });
    expect(await read(dismiss)).toMatchObject({ status: 'dismissed' });
    expect(await suggestions()).toMatchObject({ suggestions: [], retained: 1, otherVersion: 1, dismissed: 1 });
    const stored = JSON.parse(await readFile(path.join(userData, 'creative-studio-continuity.json'), 'utf8')).series[0];
    expect(stored.resources).toHaveLength(2);
    expect(stored.resources).toEqual(expect.arrayContaining([expect.objectContaining({ id: retained.resourceRecordId, status: 'unused-candidate' })]));
    const resource = (stored.resources as { id: string; approval?: unknown }[]).find(row => row.id === retained.resourceRecordId);
    expect(resource?.approval).toBeUndefined();
    expect(stored.resources.find((row: { id: string }) => row.id === 'existing').closeoutToken).toBeUndefined();
    expect(await readFile(path.join(root, 'project.json'))).toEqual(bytes);
    const current = (await service.openReadOnly(root)).project;
    const unlocked = editShotApproval(current, IDS.shot, 'unlock');
    const changed = { ...unlocked, characters: unlocked.characters.map(character => ({ ...character, name: '更新的共享角色' })) };
    const revised = editShotApproval(changed, IDS.shot, 'finalize');
    expect(revised.shots[0]).toEqual(current.shots[0]);
    await service.save(root, revised);
    expect(await send(keep)).toMatchObject({ ok: false });
    expect(await suggestions()).toMatchObject({ suggestions: [], retained: 0, otherVersion: 2, dismissed: 1 });
    // Same clean open editor identity/revision, actual disk dependencies newer.
    expect(await series({ name: 'series.continuity', seriesId: 's', action: 'suggest-closeout', episodeId: 'e1' }, scope)).toMatchObject({ ok: false });
    expect((JSON.parse(await readFile(path.join(userData, 'creative-studio-continuity.json'), 'utf8')).series[0].resources as unknown[])).toHaveLength(2);
    const afterBytes = await readFile(path.join(root, 'project.json'));
    const componentRows = (await suggestions()).componentSuggestions as { kind: string; resourceId: string; shotId: string; token: string; timeMs: number }[];
    expect(componentRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'image', resourceId: IDS.assetBg, shotId: IDS.shot }),
      expect.objectContaining({ kind: 'character', resourceId: IDS.character, shotId: IDS.shot }),
      expect.objectContaining({ kind: 'audio', resourceId: soundId, shotId: IDS.shot, timeMs: 100 }),
    ]));
    expect(componentRows.filter(row => row.resourceId === IDS.assetBg)).toHaveLength(1);
    const image = componentRows.find(row => row.resourceId === IDS.assetBg)!, audio = componentRows.find(row => row.resourceId === soundId)!;
    const keepPart = { ...keep, shotId: image.shotId, token: image.token };
    const dismissPart = { ...dismiss, shotId: audio.shotId, token: audio.token };
    const keptPart = await read(keepPart);
    expect(keptPart).toMatchObject({ status: 'retained', affectsSavedProjects: false });
    if (typeof keptPart.resourceRecordId !== 'string') throw Error('Missing retained component record ID');
    expect(await read(dismissPart)).toMatchObject({ status: 'dismissed' });
    expect(await read(keepPart)).toMatchObject({ status: 'retained', resourceRecordId: keptPart.resourceRecordId });
    const afterParts = await suggestions();
    expect(afterParts).toMatchObject({ componentRetained: 1, componentDismissed: 1,
      componentSuggestions: [expect.objectContaining({ kind: 'character', resourceId: IDS.character })] });
    const part = JSON.parse(await readFile(path.join(userData, 'creative-studio-continuity.json'), 'utf8')).series[0].resources
      .find((row: { id: string }) => row.id === keptPart.resourceRecordId);
    expect(part).toMatchObject({ kind: 'image', resourceId: IDS.assetBg, status: 'unused-candidate', sourcePin: { location: { shotId: IDS.shot, timeMs: 0 } } });
    expect(part.approval).toBeUndefined();
    expect(await readFile(path.join(root, 'project.json'))).toEqual(afterBytes);
    expect(await read({ action: 'locate-resource', resourceRecordId: keptPart.resourceRecordId })).toMatchObject({ evidenceStatus: 'verified' });
    // Leave the old asset definition intact but remove its exact saved use.
    const beforeRemoval = (await service.openReadOnly(root)).project;
    const unfinalized = editShotApproval(beforeRemoval, IDS.shot, 'unlock');
    await service.save(root, unfinalized);
    expect(await read({ action: 'locate-resource', resourceRecordId: keptPart.resourceRecordId })).toMatchObject({ evidenceStatus: 'stale' });
    const changedInput = ProjectSchema.parse({ ...unfinalized, shots: unfinalized.shots.map(shot => shot.id === IDS.shot
      ? { ...shot, layers: shot.layers.filter(layer => layer.id !== IDS.layerAsset && layer.id !== IDS.layerBg), backgroundLayerId: null }
      : shot) });
    await service.save(root, editShotApproval(changedInput, IDS.shot, 'finalize'));
    expect(await read({ action: 'locate-resource', resourceRecordId: keptPart.resourceRecordId })).toMatchObject({ evidenceStatus: 'stale' });
  } finally { await rm(folder, { recursive: true, force: true }); }
});
