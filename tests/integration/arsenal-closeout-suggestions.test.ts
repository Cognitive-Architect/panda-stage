import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import * as formalTimeline from '../../src/domain/evaluate-shot-at-time';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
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

it('retains an actor seen only after a visibility event at the actual first use', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'arsenal-closeout-'));
  try {
    const service = new ProjectService();
    const root = path.join(folder, 'episode.pandastage'), userData = path.join(folder, 'app');
    const created = (await service.create(root, { name: '收工' })).project;
    const fixture = buildProject();
    const shot = fixture.shots[0]!;
    shot.layers.find(layer => layer.id === IDS.layerChar)!.visible = false;
    shot.timelineEvents.push({ id: crypto.randomUUID(), type: 'visibility', layerId: IDS.layerChar,
      startMs: 1000, endMs: 1000, visible: true, switchClock: 'frame' });
    const project = editShotApproval(ProjectSchema.parse({ ...fixture, id: created.id }), IDS.shot, 'finalize');
    await service.save(root, project);
    const saved = (await service.openReadOnly(root)).project;
    const shown = (time: number) => evaluateShotAtTime(saved.shots[0]!, time, saved).layers.find(row => row.id === IDS.layerChar)?.visible;
    expect(shown(0)).toBe(false);
    expect(shown(1000)).toBe(true);
    const liveEditor = { project: saved, revision: 1, openInstanceId: 9, dirty: false };
    const series = createDesktopAutomationSeries({ userData, readLiveOpeningSnapshot: () => liveEditor });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 's', ...command });
    const read = async (command: Spec) => { const value = await send(command); if (!value.ok) throw Error(value.message); return value.data; };
    await read({ action: 'link-episode', episode: { episodeId: 'e1', projectRoot: root, projectId: project.id, label: '一集', productionOrder: 1, story: { start: 0, end: 1000 } } });
    const first = await read({ action: 'suggest-closeout', episodeId: 'e1' });
    const parts = first.componentSuggestions as {kind: string; resourceId: string; timeMs: number}[];
    expect(parts.some(row => row.kind === 'image')).toBe(true);
    expect(parts.find(row => row.kind === 'character' && row.resourceId === IDS.character))
      .toMatchObject({ timeMs: 1000 });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it.each(['before-change', 'after-refresh'] as const)('reports first positive-opacity use, binds decisions to the displayed time, and rechecks retained time (%s)', async retainWhen => {
  const folder = await mkdtemp(path.join(tmpdir(), 'arsenal-closeout-timeline-'));
  try {
    const service = new ProjectService();
    const root = path.join(folder, 'episode.pandastage'), userData = path.join(folder, 'app');
    const created = (await service.create(root, { name: '收工' })).project;
    const { graphicFaceProject, FACE_GRAPHIC_ID } = await import('../helpers/graphicFaceProject');
    const fixture = graphicFaceProject();
    const actor = fixture.characters[0]!;
    if (actor.mode !== 'single-image') throw Error('fixture actor');
    const hiddenChar = crypto.randomUUID(), hiddenVoice = crypto.randomUUID(), hiddenLayer = crypto.randomUUID();
    const skinA = crypto.randomUUID(), skinB = crypto.randomUUID(), hiddenSkin = crypto.randomUUID();
    const actionHidden = crypto.randomUUID(), actionVisible = crypto.randomUUID();
    const framing = { width: 640, height: 640, scale: 1, offsetX: 0, offsetY: 0 };
    const namedSkin = (id: string, name: string) => ({ id, name, whole: { assetId: IDS.assetChar2, framing } });
    const action = (id: string, name: string) => ({ id, name, animationId: FACE_GRAPHIC_ID, placement: { offsetX: 0, offsetY: 0, scale: 1 } });
    const shot = fixture.shots[0]!;
    const visible = shot.layers.find(row => row.id === IDS.layerChar)!;
    if (visible.source.kind !== 'character') throw Error('fixture layer');
    visible.visible = false; visible.opacity = 0;
    shot.layers.push({ ...visible, id: hiddenLayer, name: '全程隐藏', opacity: 1, source: { ...visible.source, characterId: hiddenChar } });
    shot.timelineEvents.push(
      { id: crypto.randomUUID(), type: 'visibility', layerId: visible.id, startMs: 1000, endMs: 1000, visible: true, switchClock: 'frame' },
      { id: crypto.randomUUID(), type: 'opacity', layerId: visible.id, startMs: 1000, endMs: 1500, from: 0, to: 1, easing: 'linear' },
      { id: crypto.randomUUID(), type: 'character-skin', layerId: visible.id, startMs: 500, endMs: 500, skinId: skinA },
      { id: crypto.randomUUID(), type: 'character-skin', layerId: visible.id, startMs: 1250, endMs: 1250, skinId: skinB },
      { id: crypto.randomUUID(), type: 'character-action', layerId: visible.id, startMs: 250, endMs: 500, actionId: actionHidden },
      { id: crypto.randomUUID(), type: 'character-action', layerId: visible.id, startMs: 1500, endMs: 1800, actionId: actionVisible },
      { id: crypto.randomUUID(), type: 'visibility', layerId: visible.id, startMs: 2000, endMs: 2000, visible: false, switchClock: 'frame' },
      { id: crypto.randomUUID(), type: 'character-skin', layerId: visible.id, startMs: 2250, endMs: 2250, skinId: hiddenSkin },
    );
    const project = editShotApproval(ProjectSchema.parse({ ...fixture, id: created.id,
      characters: [{ ...actor, skins: [namedSkin(skinA, '灰衣'), namedSkin(skinB, '红衣'), namedSkin(hiddenSkin, '未登场衣')],
        actions: [action(actionHidden, '没出场'), action(actionVisible, '登场后表演')] },
        { ...actor, id: hiddenChar, name: '没登场演员', defaultVoiceProfileId: hiddenVoice }],
      voiceProfiles: [...fixture.voiceProfiles, { ...fixture.voiceProfiles[0]!, id: hiddenVoice, characterId: hiddenChar }],
    }), IDS.shot, 'finalize');
    await service.save(root, project);
    const saved = (await service.openReadOnly(root)).project;
    const shown = (time: number) => evaluateShotAtTime(saved.shots[0]!, time, saved).layers.find(row => row.id === IDS.layerChar)!;
    expect(shown(1000)).toMatchObject({ visible: true, opacity: 0 });
    expect(shown(1042).opacity).toBeGreaterThan(0);
    expect(shown(1042).activeSkinId).toBe(skinA);
    expect(shown(1250).activeSkinId).toBe(skinB);
    expect(shown(1500).characterAction?.id).toBe(actionVisible);
    const series = createDesktopAutomationSeries({ userData });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 's', ...command });
    const read = async (command: Spec) => { const value = await send(command); if (!value.ok) throw Error(value.message); return value.data; };
    await read({ action: 'link-episode', episode: { episodeId: 'e1', projectRoot: root, projectId: project.id, label: '一集', productionOrder: 1, story: { start: 0, end: 3000 } } });
    type Part = { kind: string; resourceId: string; timeMs: number; token: string; shotId: string };
    const suggestions = async () => (await read({ action: 'suggest-closeout', episodeId: 'e1' })).componentSuggestions as Part[];
    const parts = await suggestions();
    for (const [kind, id, timeMs] of [['character', IDS.character, 1042], ['character-skin', skinA, 1042], ['character-skin', skinB, 1250], ['character-action', actionVisible, 1500]] as const)
      expect(parts.filter(row => row.kind === kind && row.resourceId === id)).toMatchObject([{ timeMs }]);
    for (const id of [hiddenChar, actionHidden, hiddenSkin]) expect(parts.some(row => row.resourceId === id)).toBe(false);
    const actorPart = parts.find(row => row.resourceId === IDS.character)!, skinPart = parts.find(row => row.resourceId === skinB)!;
    const decision = { action: 'decide-closeout' as const, episodeId: 'e1', shotId: IDS.shot, recordedBy: '导演' };
    const keep = { ...decision, token: actorPart.token, decision: 'keep' as const };
    const retained = retainWhen === 'before-change' ? await read(keep) : undefined;
    const dismissed = await read({ ...decision, token: skinPart.token, decision: 'dismiss' });
    expect(dismissed).toMatchObject({ status: 'dismissed' });
    expect((await suggestions()).some(row => row.resourceId === skinB)).toBe(false);
    expect((await suggestions()).some(row => row.resourceId === IDS.character)).toBe(retainWhen === 'after-refresh');
    if (retained) {
      expect(await read({ action: 'locate-resource', resourceRecordId: String(retained.resourceRecordId) }))
        .toMatchObject({ evidenceStatus: 'verified', sourceLocation: { timeMs: 1042 } });
    }
    // Keep the same actor and artwork, but move the appearance after the
    // retained observation. The exact old time can no longer certify its use.
    const unlocked = editShotApproval(saved, IDS.shot, 'unlock');
    const later = ProjectSchema.parse({ ...unlocked, shots: unlocked.shots.map(row => row.id !== IDS.shot ? row :
      { ...row, timelineEvents: row.timelineEvents.map(event => event.type === 'visibility' && event.layerId === visible.id && event.visible ?
        { ...event, startMs: 1250, endMs: 1250 } : event) }) });
    await service.save(root, editShotApproval(later, IDS.shot, 'finalize'));
    // The stale keep and dismiss decisions must both request a refresh,
    // even though the actor definition and its identity have not changed.
    expect(await send(keep)).toMatchObject({ ok: false });
    expect(await send({ ...keep, decision: 'dismiss' })).toMatchObject({ ok: false });
    const refreshed = await suggestions();
    expect(refreshed.some(row => row.resourceId === skinB)).toBe(false); // Prior manual rejection stays deduplicated.
    if (retained) {
      expect(refreshed.some(row => row.resourceId === IDS.character)).toBe(false);
      expect(await read({ action: 'locate-resource', resourceRecordId: String(retained.resourceRecordId) }))
        .toMatchObject({ evidenceStatus: 'stale' });
    } else {
      const current = refreshed.find(row => row.resourceId === IDS.character)!;
      expect(current.timeMs).toBe(1250);
      expect(current.token).not.toBe(actorPart.token);
      const refreshedKeep = { ...keep, shotId: current.shotId, token: current.token };
      const kept = await read(refreshedKeep);
      expect(kept).toMatchObject({ status: 'retained' });
      expect(await read(refreshedKeep)).toMatchObject({ status: 'retained', resourceRecordId: kept.resourceRecordId });
      expect(await read({ action: 'locate-resource', resourceRecordId: String(kept.resourceRecordId) }))
        .toMatchObject({ evidenceStatus: 'verified', sourceLocation: { timeMs: 1250 } });
    }
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('keeps a very long ordinary opacity ramp exact and bounds custom-window review while preserving a late known use', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'arsenal-closeout-long-'));
  try {
    const service = new ProjectService();
    const root = path.join(folder, 'episode.pandastage'), userData = path.join(folder, 'app');
    const created = (await service.create(root, { name: '长镜头收工' })).project;
    const fixture = buildProject(), shot = fixture.shots[0]!, actor = fixture.characters[0]!;
    if (actor.mode !== 'single-image') throw Error('fixture actor');
    const skinId = crypto.randomUUID(), opacityId = crypto.randomUUID(), farTime = 999_999_000;
    const project = ProjectSchema.parse({ ...fixture, id: created.id, characters: [{ ...actor,
      skins: [{ id: skinId, name: '很晚出现的造型', whole: { assetId: IDS.assetChar2,
        framing: { width: 640, height: 640, scale: 1, offsetX: 0, offsetY: 0 } } }] }],
      shots: [{ ...shot, durationMs: 1_000_000_000, layers: shot.layers.map(layer => layer.id === IDS.layerChar
        ? { ...layer, visible: false, opacity: 0 } : layer),
        timelineEvents: [
          { id: crypto.randomUUID(), type: 'visibility', layerId: IDS.layerChar, startMs: 1000, endMs: 1000, visible: true, switchClock: 'frame' },
          { id: opacityId, type: 'opacity', layerId: IDS.layerChar, startMs: 1000, endMs: farTime + 500, from: 0, to: 1, easing: 'linear' },
          { id: crypto.randomUUID(), type: 'character-skin', layerId: IDS.layerChar, startMs: farTime, endMs: farTime, skinId },
        ] }],
    });
    await service.save(root, editShotApproval(project, IDS.shot, 'finalize'));
    const series = createDesktopAutomationSeries({ userData });
    const send = (command: Spec) => series({ name: 'series.continuity', seriesId: 'long', ...command });
    const read = async (command: Spec) => { const value = await send(command); if (!value.ok) throw Error(value.message); return value.data; };
    await read({ action: 'link-episode', episode: { episodeId: 'e1', projectRoot: root, projectId: project.id, label: '长镜头', productionOrder: 1, story: { start: 0, end: 1 } } });
    const sampling = vi.spyOn(formalTimeline, 'evaluatePreparedShotAtTime');
    try {
      const suggest = () => read({ action: 'suggest-closeout', episodeId: 'e1' });
      expect(await suggest()).toMatchObject({ componentScan: 'complete', componentSuggestions: expect.arrayContaining([
        expect.objectContaining({ kind: 'character', resourceId: IDS.character, timeMs: 1042 }),
        expect.objectContaining({ kind: 'character-skin', resourceId: skinId, timeMs: farTime }),
      ]) });
      expect(sampling.mock.calls.length).toBeLessThan(20); // Native boundary samples, not 24 million frames.
      const saved = (await service.openReadOnly(root)).project;
      const unlocked = editShotApproval(saved, IDS.shot, 'unlock');
      const custom = ProjectSchema.parse({ ...unlocked, shots: unlocked.shots.map(row => ({ ...row,
        timelineEvents: row.timelineEvents.map(event => event.id === opacityId && event.type === 'opacity'
          ? { ...event, curveToNext: { bezier: { x1: .4, y1: 0, x2: .6, y2: 0 } } } : event) })) });
      await service.save(root, editShotApproval(custom, IDS.shot, 'finalize'));
      sampling.mockClear();
      const result = await suggest();
      expect(result).toMatchObject({ componentScan: 'partial', componentSuggestions: expect.arrayContaining([
        expect.objectContaining({ kind: 'character-skin', resourceId: skinId, timeMs: farTime }),
      ]) });
      expect(sampling).toHaveBeenCalled();
      expect(sampling.mock.calls.length).toBeLessThanOrEqual(1024);
      const part = (result.componentSuggestions as { resourceId: string; token: string }[]).find(row => row.resourceId === skinId)!;
      const kept = await read({ action: 'decide-closeout', episodeId: 'e1', shotId: IDS.shot, token: part.token, decision: 'keep', recordedBy: '导演' });
      sampling.mockClear();
      expect(await read({ action: 'locate-resource', resourceRecordId: String(kept.resourceRecordId) }))
        .toMatchObject({ evidenceStatus: 'verified', sourceLocation: { timeMs: farTime } });
      expect(sampling.mock.calls.length).toBe(1); // Exact retained time, never re-scan the long window.
    } finally { sampling.mockRestore(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
