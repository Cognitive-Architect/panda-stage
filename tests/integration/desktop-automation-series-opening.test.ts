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
