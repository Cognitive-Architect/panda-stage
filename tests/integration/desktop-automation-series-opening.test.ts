import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CharacterService, DialogueService, evaluateShotAtTime, evaluatedLayerWorldMatrix, LayerService, ShotService,
  type Project } from '../../src/domain';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import type { DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';

it('compares a new unsaved opening against story-ordered native history and applies a verified edit through native History', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-live-opening-')));
  try {
    const service = new ProjectService();
    const nativeShots = new ShotService();
    const nativeLayers = new LayerService();
    async function episode(label: string, start: number, order: number, withPerformance: boolean) {
      const root = path.join(folder, label + '.pandastage');
      const initial = await service.create(root, { name: label });
      const assetId = randomUUID();
      await writeFile(path.join(root, 'assets', 'figure.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
      const withAsset: Project = { ...initial.project, assets: [{ id: assetId, name: 'Figure', kind: 'image',
        relativePath: 'assets/figure.svg', mimeType: 'image/svg+xml', width: 10, height: 10, usage: 'character', keywords: [] }] };
      const characters = new CharacterService();
      const first = characters.create(withAsset, { name: '演员', expressions: [{ name: '默认', assetId }] });
      const actor = first.characters[0]!;
      const project = characters.create(first, { name: '未上场演员', expressions: [{ name: '默认', assetId }] });
      const unplaced = project.characters.at(-1)!;
      if (actor.mode !== 'single-image') throw new Error('Expected a simple actor.');
      const addShot = (base: Project, x: number) => {
        const added = nativeShots.create(base, { name: '开镜', durationMs: 1000 });
        const shotId = added.shots.at(-1)!.id;
        const placed = nativeLayers.createFromAsset(added, shotId, { version: 2, type: 'character-expression',
          characterId: actor.id, expressionId: actor.defaultExpressionId, assetId, position: { x, y: 180 } });
        return { shotId, layerId: placed.layer.id, project: placed.project };
      };
      const authored = withPerformance ? addShot(project, 220) : undefined;
      const withDialogue = authored ? new DialogueService().createManyTimed(authored.project, {
        shotId: authored.shotId, lines: [{ text: '上一镜片尾对白', speakerType: 'narrator', startMs: 900,
          endMs: 1000, durationMode: 'manual' }],
      }).project : project;
      const saved = await service.save(root, withDialogue);
      return { root, episodeId: label, actor, unplaced, addShot, authored, project: saved.project,
        link: { episodeId: label, projectRoot: root, projectId: saved.project.id, label,
          productionOrder: order, story: { start, end: start + 90 } } };
    }
    const past = await episode('历史镜', 100, 3, true);
    const flashback = await episode('倒叙镜', 0, 2, true);
    const opening = await episode('当前镜', 200, 1, false);
    const pastBytes = await readFile(path.join(past.root, 'project.json'));
    const flashbackBytes = await readFile(path.join(flashback.root, 'project.json'));
    const openingBytes = await readFile(path.join(opening.root, 'project.json'));
    editorProjectStore.open(opening.root, opening.project);
    const authored = opening.addShot(opening.project, 410);
    editorProjectStore.editProject(() => authored.project, '手工创建未保存镜头');
    const instanceId = editorProjectStore.getProjectInstanceId()!;
    const sessionId = randomUUID();
    const read = () => {
      const active = editorProjectStore.getSnapshot()!;
      return { project: structuredClone(active.project), revision: active.revision, openInstanceId: instanceId, dirty: true };
    };
    const run = createDesktopAutomationSeries({
      userData: path.join(folder, 'data'), projectService: service,
      readLiveOpeningSnapshot: root => root === opening.root ? read() : null,
    });
    type Action = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const send = async (action: Action) => {
      const response = await run({ ...action, name: 'series.continuity', seriesId: 'series' });
      if (!response.ok) throw new Error(response.message);
      return response.data;
    };
    for (const item of [past, flashback, opening]) {
      await send({ action: 'link-episode', episode: item.link });
      await send({ action: 'bind', binding: { kind: 'character', episodeId: item.episodeId, label: '演员',
        identityId: item === flashback ? 'different-actor' : 'lead', objectId: item.actor.id } });
      await send({ action: 'bind', binding: { kind: 'character', episodeId: item.episodeId, label: '未上场演员',
        identityId: 'offscreener', objectId: item.unplaced.id } });
    }
    for (const identityId of ['lead', 'offscreener']) {
      await send({ action: 'record', context: { episodeId: past.episodeId, identityId, topic: 'location', story: { start: 150, end: 260 } },
        factId: identityId, kind: 'story-declaration', declaredBy: '导演', value: '走廊' });
    }
    const openingSession = () => ({ sessionId, projectId: opening.project.id, instanceId,
      expectedRevision: editorProjectStore.getSnapshot()!.revision });
    const query = { action: 'query' as const, episodeId: opening.episodeId, openingShotId: authored.shotId,
      storyTime: 205, openingGoal: '离开走廊前保留站位' };
    expect((await send(query)).opening).toMatchObject({ status: 'shot-unavailable', currentSource: { kind: 'saved' } });
    const before = editorProjectStore.getSnapshot()!;
    const choice = await send({ ...query, openingSession: openingSession() });
    expect(choice).toMatchObject({
      facts: [{ id: 'lead', evidenceStatus: 'declared', projectId: past.project.id }],
      opening: { status: 'compared', goal: '离开走廊前保留站位', previousEpisodeId: past.episodeId,
        currentSource: { kind: 'live', revision: before.revision, dirty: true, instanceId },
        historySource: { kind: 'saved', projectId: past.project.id },
        previousFacts: { dialogues: [expect.objectContaining({ text: '上一镜片尾对白' })] },
        observations: expect.arrayContaining([expect.objectContaining({ identityId: 'lead', changes: ['x'],
          suggestedEdits: [expect.objectContaining({ kind: 'match-previous-position' })],
        })]),
      },
    });
    const alternatives = await send({ ...query, openingSession: openingSession(), continuityIntent: 'intentional-change' });
    expect(alternatives.opening).toMatchObject({ observations: expect.arrayContaining([expect.objectContaining({
      identityId: 'lead', changes: ['x'], suggestedEdits: [],
    })]) });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    const choiceOpening = choice.opening as { observations: { identityId: string; suggestedEdits: { command: unknown }[] }[] };
    const chosen = choiceOpening.observations.find(item => item.identityId === 'lead')!.suggestedEdits[0]!.command;
    const official = DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000,
      appVersion: 'test', command: chosen });
    expect(executeDesktopAutomation(official, () => false).ok).toBe(true);
    const effective = editorProjectStore.getSnapshot()!;
    const layer = evaluateShotAtTime(effective.project.shots[0]!, 0, effective.project).layers[0]!;
    expect(evaluatedLayerWorldMatrix(layer).tx).toBe(220);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
    expect((await send({ ...query, openingSession: { ...openingSession(), expectedRevision: before.revision } })).opening)
      .toMatchObject({ status: 'stale-live-context' });
    expect(await readFile(path.join(past.root, 'project.json'))).toEqual(pastBytes);
    expect(await readFile(path.join(flashback.root, 'project.json'))).toEqual(flashbackBytes);
    expect(await readFile(path.join(opening.root, 'project.json'))).toEqual(openingBytes);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 10_000);

it('checks a saved pair at two story times and flashback, without carrying later or other-work declarations', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-pair-continuity-')));
  try {
    const service = new ProjectService();
    const root = path.join(folder, 'pair.pandastage');
    const initial = await service.create(root, { name: '同名作品' });
    const assetId = randomUUID();
    await writeFile(path.join(root, 'assets', 'figure.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"/>');
    const base: Project = { ...initial.project, assets: [{ id: assetId, name: 'Figure', kind: 'image',
      relativePath: 'assets/figure.svg', mimeType: 'image/svg+xml', width: 10, height: 20, usage: 'character', keywords: [] }] };
    const characters = new CharacterService(), shots = new ShotService(), layers = new LayerService();
    const a = characters.create(base, { name: '甲', expressions: [{ name: '默认', assetId }] });
    let project = characters.create(a, { name: '乙', expressions: [{ name: '默认', assetId }] });
    const [actor, peer] = project.characters;
    if (actor?.mode !== 'single-image' || peer?.mode !== 'single-image' || !actor.defaultExpressionId || !peer.defaultExpressionId)
      throw Error('Expected single-image actors with default expressions');
    const actorExpressionId = actor.defaultExpressionId, peerExpressionId = peer.defaultExpressionId;
    function addShot(name: string, ax: number, bx: number) {
      project = shots.create(project, { name, durationMs: 1000 });
      const shotId = project.shots.at(-1)!.id;
      const first = layers.createFromAsset(project, shotId, { version: 2, type: 'character-expression',
        characterId: actor!.id, expressionId: actorExpressionId, assetId, position: { x: ax, y: 180 } });
      const second = layers.createFromAsset(first.project, shotId, { version: 2, type: 'character-expression',
        characterId: peer!.id, expressionId: peerExpressionId, assetId, position: { x: bx, y: 180 } });
      project = second.project;
      return shotId;
    }
    const earlier = addShot('此前', 100, 300), later = addShot('此后', 400, 200), flashback = addShot('闪回', 100, 300);
    const saved = await service.save(root, project);
    const otherRoot = path.join(folder, 'other.pandastage');
    const other = await service.create(otherRoot, { name: '同名作品' });
    await writeFile(path.join(otherRoot, 'assets', 'figure.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"/>');
    await service.save(otherRoot, { ...other.project, assets: project.assets, characters: project.characters, voiceProfiles: project.voiceProfiles });
    const bytes = await readFile(path.join(root, 'project.json'));
    const run = createDesktopAutomationSeries({ userData: path.join(folder, 'data'), projectService: service });
    type Action = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const send = async (action: Action) => {
      const response = await run({ ...action, name: 'series.continuity', seriesId: 'pair' });
      if (!response.ok) throw Error(response.message);
      return response.data;
    };
    await send({ action: 'link-episode', episode: { episodeId: 'work', projectRoot: root,
      projectId: saved.project.id, label: '同名作品', productionOrder: 1, story: { start: 0, end: 100 } } });
    await send({ action: 'link-episode', episode: { episodeId: 'other', projectRoot: otherRoot,
      projectId: other.project.id, label: '同名作品', productionOrder: 2, story: { start: 0, end: 100 } } });
    for (const [identityId, objectId] of [['a', actor.id], ['b', peer.id]])
      await send({ action: 'bind', binding: { kind: 'character', episodeId: 'work', label: identityId!, identityId: identityId!, objectId: objectId! } });
    for (const [factId, topic, value, start, end] of [
      ['former', 'relationship', '陌生人', 0, 50], ['later', 'relationship', '搭档', 50, 100],
      ['later-conflict', 'relationship', '敌人', 50, 100], ['secret', 'knowledge', '已知秘密', 50, 100],
    ] as const) await send({ action: 'record', factId, kind: 'story-declaration', declaredBy: '导演', value,
      context: { episodeId: 'work', identityId: 'a', topic, story: { start, end } } });
    // A separate episode may use the same identity but is not a source
    // of declarations in the selected work's pair query.
    await send({ action: 'bind', binding: { kind: 'character', episodeId: 'other', identityId: 'a', label: 'a', objectId: actor.id } });
    await send({ action: 'record', factId: 'other-secret', kind: 'story-declaration', declaredBy: '导演', value: '别作秘密',
      context: { episodeId: 'other', identityId: 'a', topic: 'knowledge', story: { start: 0, end: 100 } } });
    const request = { action: 'query' as const, episodeId: 'work', identityIds: ['a', 'b'], storyEvidencePin: true as const,
      pairContinuity: { timeMs: 0 } };
    const early = await send({ ...request, storyTime: 20, openingShotId: earlier });
    const late = await send({ ...request, storyTime: 80, openingShotId: later });
    const back = await send({ ...request, storyTime: 20, openingShotId: flashback });
    expect(early).toMatchObject({ storyFactScope: 'selected-episode-and-story-time',
      facts: [{ id: 'former', evidenceStatus: 'declared' }],
      pairContinuity: { status: 'observed', storyTime: 20, geometry: { status: 'measured', centerDeltaX: 200,
        firstToSecondHeightRatio: 1, bottomDeltaY: 0 }, gaze: [{ identityId: 'a', status: 'unknown' }, { identityId: 'b', status: 'unknown' }],
      interaction: { contact: 'unknown', comicEffect: 'unknown' } } });
    expect(late).toMatchObject({ pairContinuity: { geometry: { centerDeltaX: -200 } },
      facts: expect.arrayContaining([expect.objectContaining({ id: 'later', conflicts: ['later-conflict'] }),
        expect.objectContaining({ id: 'secret', evidenceStatus: 'declared' })]) });
    expect(back).toMatchObject({ facts: [{ id: 'former' }], pairContinuity: { geometry: { centerDeltaX: 200 }, storyTime: 20 } });
    expect((late.facts as {id:string}[]).map(row => row.id)).not.toContain('other-secret');
    expect(back.storyEvidenceToken).toBe(early.storyEvidenceToken);
    expect(back).not.toHaveProperty('opening');
    expect(await run({ ...request, name: 'series.continuity', seriesId: 'pair', storyTime: 20, openingShotId: earlier,
      identityIds: ['a', 'a'] })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect((await send({ ...request, openingShotId: earlier, storyTime: 20, pairContinuity: { timeMs: 1000 } })).pairContinuity)
      .toMatchObject({ status: 'shot-time-unavailable' });
    expect(await readFile(path.join(root, 'project.json'))).toEqual(bytes);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 10_000);
