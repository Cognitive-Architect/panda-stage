import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { SeriesDeliveryService } from '../../src/main/services/SeriesDeliveryService';
import { QueuePageSchema } from '../../src/shared/export-queue';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { GenesisScriptService } from '../../src/main/services/GenesisScriptService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { SeriesProductionService } from '../../src/main/services/SeriesProductionService';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { projectEditorialPresentation } from '../../src/domain/services/EditorialPresentationService';
import type { TrackedProjectSnapshot } from '../../src/main/services/ExportPreparationService';
import type { QueueSubmission } from '../../src/shared/export-queue';
import { SeriesDeliveryResponseSchema } from '../../src/shared/series-delivery-response';
import type { SeriesBatchAction } from '../../src/shared/series-production-api';
import { resolveExportScope } from '../../src/shared/export-types';
import { ShotService } from '../../src/domain/services/ShotService';
import { editShotTake, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { LayerService } from '../../src/domain/services/LayerService';
import { saveActionRecipe } from '../../src/domain/actions/action-recipe';

function script(index: number, partial = false, revised = false) {
  return `镜头：第 ${index} 集的门口\n时长：3s\n出场：张三\n对白：\n张三：${revised ? '已修正这句对白。' : '第 ' + index + ' 集开场。'}${partial ? '\n表演：\n1｜角色动作｜不存在的动作' : ''}`;
}

it('saves A→B→A as three distinct continuations without replaying an old operation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-continue-edit-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '返工样片', { name: '返工样片' });
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: pilot.project, revision: 0,
      parentDirectory: root, templateName: '返工模板', series: {
        seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
        retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [],
      } });
    const journalDirectory = path.join(root, 'journal');
    const worker = new SeriesProductionService(journalDirectory, projects);
    const batchId = randomUUID(), episodeId = randomUUID();
    await worker.command({ kind: 'submit', value: { batchId, parentDirectory: root, templateRoot: template.projectRoot,
      episodes: [{ name: '返工分集', episode: { episodeId, operationId: randomUUID(), productionOrder: 1,
        storyStart: 0, storyEnd: 1, resourceMode: 'frozen' }, input: { script: script(1), allowPartial: true } }] } });
    await worker.settled(batchId);
    const [episode] = (await worker.command({ kind: 'status', batchId })).episodes;
    expect(episode?.state).toBe('completed');
    const projectRoot = episode!.projectRoot!;
    const initial = (await projects.openReadOnly(projectRoot)).project;
    const shot = initial.shots.find(row => row.name === '第 1 集的门口')!;
    const dialogueId = shot.dialogues[0]!.id;
    const reopen = () => projects.openReadOnly(projectRoot).then(({ project }) => project);
    const versions = ['第一版改词。', '第二版改词。', '第一版改词。'];
    const operations: { value: Extract<SeriesBatchAction, { kind: 'continue' }>['value']; updatedAt: string }[] = [];
    const recordedInnerId = randomUUID();
    for (const [index, lineText] of versions.entries()) {
      const value = { batchId, episodeId, operationId: randomUUID(), expectedProjectUpdatedAt: (await reopen()).updatedAt,
        input: { script: script(1).replace('第 1 集开场。', lineText), allowPartial: true,
          update: { sourceId: episode!.sourceId!, blocks: { '1': shot.id }, dialogues: { '1': dialogueId },
            scope: { shotIds: [shot.id], dialogueIds: [dialogueId], properties: ['dialogue' as const],
              ...(index === 0 ? { operationId: recordedInnerId } : {}) } } } };
      if (index === 1) {
        const savedA = await readFile(path.join(projectRoot, 'project.json'));
        for (const collision of [
          { ...value, operationId: recordedInnerId },
          { ...value, input: { ...value.input, update: { ...value.input.update,
            scope: { ...value.input.update.scope, operationId: recordedInnerId } } } },
        ]) {
          await expect(worker.command({ kind: 'preview-continue', value: collision })).rejects.toThrow(/续作编号已关联/u);
          await expect(worker.command({ kind: 'continue', value: collision })).rejects.toThrow(/续作编号已关联/u);
        }
        expect(await readFile(path.join(projectRoot, 'project.json'))).toEqual(savedA);
        expect((await worker.command({ kind: 'status', batchId })).episodes[0])
          .toMatchObject({ state: 'completed', operationId: operations[0]!.value.operationId });
      }
      const preview = await worker.command({ kind: 'preview-continue', value });
      expect(preview.continuation).toMatchObject({ changed: true, hasConflicts: false,
        rows: expect.arrayContaining([expect.objectContaining({ kind: 'dialogue', status: 'update', targetId: dialogueId })]) });
      await worker.command({ kind: 'continue', value });
      await worker.settled(batchId);
      const [receipt] = (await worker.command({ kind: 'status', batchId })).episodes;
      const persisted = await reopen();
      expect(receipt).toMatchObject({ operationId: value.operationId, state: 'completed', projectUpdatedAt: persisted.updatedAt });
      expect(persisted.shots.find(row => row.id === shot.id)?.dialogues.find(row => row.id === dialogueId)?.text).toBe(lineText);
      operations.push({ value, updatedAt: persisted.updatedAt });
    }
    const bytes = await readFile(path.join(projectRoot, 'project.json'));
    const restarted = new SeriesProductionService(journalDirectory, projects);
    for (const { value, updatedAt } of operations) {
      const [receipt] = (await restarted.command({ kind: 'continue', value })).episodes;
      expect(receipt).toMatchObject({ operationId: value.operationId, state: 'completed', projectUpdatedAt: updatedAt });
    }
    expect(await readFile(path.join(projectRoot, 'project.json'))).toEqual(bytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function writeSeriesVoice(root: string, durationMs: number, index: number, id: string = randomUUID()) {
  const name = `本集录音 ${index + 1}`, relativePath = `assets/slot-voice-${index}.wav`;
  const count = durationMs * 8, bytes = Buffer.alloc(44 + count * 2);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(count * 2, 40);
  for (let n = 0; n < count; n++) bytes.writeInt16LE(Math.round(2500 * Math.sin(n * Math.PI / (index + 5))), 44 + n * 2);
  await writeFile(path.join(root, relativePath), bytes);
  return { id, name, relativePath, durationMs, kind: 'audio' as const, mimeType: 'audio/wav', sha256: createHash('sha256').update(bytes).digest('hex') };
}

// #2340
it('compares approved actor and voice revisions in isolated takes, retaining the original clock and hand edits', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-actor-voice-'));
  try {
    const projects = new ProjectService();
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const actor = randomUUID(), voice = randomUUID(), image = randomUUID(), recording = randomUUID();
    const actorSlot = randomUUID(), voiceSlot = randomUUID(), expression = randomUUID(), pose = randomUUID();
    const template = async (version: number, durationMs: number) => {
      const pilot = await projects.createAt(root, '样片' + version, { name: '样片' + version });
      const wav = await writeSeriesVoice(pilot.projectRoot, durationMs, version, recording);
      const bytes = Buffer.from(encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(20 * version, 30, 40, 255) }));
      await writeFile(path.join(pilot.projectRoot, 'assets', 'hero.png'), bytes);
      const project = ProjectSchema.parse({ ...pilot.project,
        assets: [wav, { id: image, name: '身体', kind: 'image', relativePath: 'assets/hero.png', mimeType: 'image/png',
          width: 1, height: 1, usage: 'character', keywords: [], sha256: createHash('sha256').update(bytes).digest('hex') }],
        characters: [{ id: actor, mode: 'single-image', name: '张三', baseAssetId: image, defaultVoiceProfileId: voice,
          expressions: [{ id: expression, name: version === 1 ? '普通' : '改名', assetId: image },
            ...(version === 2 ? [{ id: randomUUID(), name: '普通', assetId: image }] : [])],
          defaultExpressionId: expression, defaultScale: 1, defaultFlipX: false,
          mouthPoseSet: { driveMode: 'mouth-poses', restPoseId: pose, poses: [{
            id: pose, name: version === 1 ? '静止' : '闭嘴', source: { kind: 'image', assetId: image }, target: { kind: 'face' } },
            ...(version === 2 ? [{ id: randomUUID(), name: '静止', source: { kind: 'image', assetId: image }, target: { kind: 'face' } }] : [])],
            analyzerMapping: { rest: pose, closed: pose, open: pose, round: pose, wide: pose } },
        }],
        voiceProfiles: [{ id: voice, name: '对白', characterId: actor, locale: 'zh-CN', rate: 1, pitch: 0 }],
      });
      await projects.save(pilot.projectRoot, project);
      const spec = { ...series, version, versionId: randomUUID(), slots: [
        { id: actorSlot, kind: 'actor' as const, label: '张三', required: true, defaultId: actor },
        { id: voiceSlot, kind: 'voice' as const, label: '开场', required: true, dialogueOrdinal: 1, defaultId: recording },
        ...(version === 2 ? [{ id: randomUUID(), kind: 'prop' as const, label: '另需的道具', required: true }] : []),
      ] };
      const saved = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project, revision: 0,
        parentDirectory: root, templateName: '模板' + version, series: spec });
      return { root: saved.projectRoot, versionId: spec.versionId, wav };
    };
    const original = await template(1, 600), next = await template(2, 950);
    const batchId = randomUUID(), journal = path.join(root, 'journal');
    const worker = new SeriesProductionService(journal, projects);
    const episodes = [1, 2, 3].map(i => ({
      name: '试播' + i, episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: original.versionId,
        productionOrder: i, storyStart: i - 1, storyEnd: i, resourceMode: 'frozen' as const },
      input: { script: script(i), allowPartial: true },
    }));
    await worker.command({ kind: 'submit', value: { batchId, parentDirectory: root, templateRoot: original.root, episodes } });
    await worker.settled(batchId);
    const result = await worker.command({ kind: 'status', batchId });
    expect(result.episodes.map(e => e.state)).toEqual(['completed', 'completed', 'completed']);
    const first = result.episodes[0]!, originalRoot = first.projectRoot!;
    const reopen = async (dir = originalRoot) => (await projects.openReadOnly(dir)).project;
    const baseline = await reopen();
    const shot = baseline.shots[0]!, hero = shot.layers.find(l => l.source.kind === 'character' && l.source.characterId === actor)!;
    expect(hero).toBeDefined();
    const manual = { id: randomUUID(), layerId: hero.id, type: 'mouth-pose' as const, origin: 'manual' as const,
      dialogueId: shot.dialogues[0]!.id, poseId: pose, startMs: 100, endMs: 210 };
    const generated = { ...manual, id: randomUUID(), origin: 'generated' as const, generationId: randomUUID(), startMs: 300, endMs: 390 };
    const unused = { ...baseline.assets.find(a => a.id === image)!, id: randomUUID(),
      name: '未使用的旧画稿', relativePath: 'assets/unused.png', sha256: undefined };
    await projects.save(originalRoot, { ...baseline, assets: [...baseline.assets, unused], shots: baseline.shots.map(s => s.id !== shot.id ? s : {
      ...s, timelineEvents: [...s.timelineEvents, manual, generated],
      layers: s.layers.map(l => l.id !== hero.id ? l : { ...l, x: 723, flipX: true, characterAppearance: {
        skinId: null, expressionImages: { [expression]: image }, poseImages: { [pose]: image },
      } }),
    }) });
    const before = await reopen(), savedShot = before.shots[0]!;
    const otherBytes = await Promise.all(result.episodes.slice(1).map(e => readFile(path.join(e.projectRoot!, 'project.json'))));
    const common = { batchId, templateRoot: next.root, expectedVersionId: next.versionId };
    const preview = async () => (await worker.command({ ...common, kind: 'preview-template-upgrade',
      scope: { kind: 'selected', episodeIds: [first.episodeId] } })).templateUpgrade!;
    const view = await preview(), row = view.rows[0]!;
    expect(row.notices).toContain('缺少槽位：另需的道具');
    expect(row.slotComparisons.filter(c => c.slotId === actorSlot || c.slotId === voiceSlot)
      .every(c => c.status === 'changed' && c.original?.mediaDigest !== c.proposed?.mediaDigest)).toBe(true);
    expect(row.comparisonTargets?.map(item => item.slotId)).toEqual([actorSlot, voiceSlot]);
    const selection = (plan: typeof view, slotId: string) => {
      const current = plan.rows[0]!, target = current.comparisonTargets!.find(t => t.slotId === slotId)!;
      return { ...common, episodeId: first.episodeId, shotId: shot.id, slotId, layerId: target.layerId,
        dialogueId: target.dialogueId, oldAssetId: target.oldAssetId, newAssetId: target.newAssetId,
        expectedSavedDigest: current.savedDigest!, expectedTargetSignature: plan.targetSignature };
    };
    const actorRequest = selection(view, actorSlot), voiceRequest = selection(view, voiceSlot);
    const voiceFile = path.join(next.root, next.wav.relativePath);
    await rename(voiceFile, voiceFile + '.missing');
    try {
      expect((await preview()).rows[0]!.comparisonTargets?.map(t => t.slotId)).toEqual([actorSlot]);
    } finally { await rename(voiceFile + '.missing', voiceFile); }
    expect(await reopen()).toEqual(before);
    await expect(worker.command({ ...actorRequest, kind: 'adopt-template-scene' })).rejects.toThrow('比较副本');
    const copyActor = (await worker.command({ ...actorRequest, kind: 'copy-template-scene', candidateName: '试角' })).templateSceneCopy!;
    const trial = await reopen(copyActor.candidateProjectRoot);
    const newLayer = trial.shots[0]!.layers.find(l => l.id === hero.id)!;
    expect(newLayer).toMatchObject({ x: 723, flipX: true, source: { kind: 'character', characterId: expect.not.stringMatching(actor) } });
    const imported = trial.characters.find(c => c.id !== actor)!;
    const newPose = imported.mouthPoseSet!.restPoseId;
    expect(newLayer.source).toMatchObject({ expressionId: imported.defaultExpressionId });
    expect(newLayer.characterAppearance).toMatchObject({ skinId: null,
      expressionImages: { [imported.defaultExpressionId!]: image }, poseImages: { [newPose]: image } });
    expect(trial.shots[0]!.timelineEvents).toContainEqual({ ...manual, poseId: newPose });
    expect(trial.shots[0]!.audioClips).toEqual(savedShot.audioClips);
    expect(trial.characters.find(c => c.id === actor)).toEqual(before.characters.find(c => c.id === actor));
    const copyVoice = (await worker.command({ ...voiceRequest, kind: 'copy-template-scene', candidateName: '试声' })).templateSceneCopy!;
    const spoken = await reopen(copyVoice.candidateProjectRoot);
    const clip = spoken.shots[0]!.audioClips[0]!;
    expect(clip).toEqual({ ...savedShot.audioClips[0], assetId: expect.not.stringMatching(recording) });
    expect(spoken.assets.find(a => a.id === clip.assetId)?.sha256).toBe(next.wav.sha256);
    expect(spoken.shots[0]!.layers).toEqual(savedShot.layers);
    expect(spoken.shots[0]!.timelineEvents).toContainEqual(manual);
    expect(spoken.shots[0]!.timelineEvents.some(e => e.id === generated.id)).toBe(false);
    expect(await reopen()).toEqual(before);
    const restarted = new SeriesProductionService(journal, projects);
    const resumed = await restarted.command({ kind: 'status', batchId });
    expect(resumed.sceneComparisons?.map(c => c.candidateProjectId)).toEqual([copyActor.candidateProjectId, copyVoice.candidateProjectId]);
    await expect(restarted.command({ ...actorRequest, kind: 'adopt-template-scene', candidateProjectId: copyVoice.candidateProjectId }))
      .rejects.toThrow('比较副本');
    const adoption = (await restarted.command({ ...actorRequest, kind: 'adopt-template-scene',
      candidateProjectId: copyActor.candidateProjectId })).templateSceneAdoption!;
    const adopted = await reopen();
    expect(adopted.shots[0]!.audioClips).toEqual(savedShot.audioClips);
    expect(editShotTake(adopted, shot.id, { kind: 'switch', takeId: adoption.originalTakeId }).shots[0]).toEqual(savedShot);
    await expect(worker.command({ ...voiceRequest, kind: 'adopt-template-scene' })).rejects.toThrow('重新预览');
    const afterActor = await preview();
    const fresh = selection(afterActor, voiceSlot);
    await expect(worker.command({ ...fresh, kind: 'adopt-template-scene', candidateProjectId: copyVoice.candidateProjectId }))
      .rejects.toThrow('比较副本');
    const compared = (await worker.command({ ...fresh, kind: 'copy-template-scene', candidateName: '换角后试声' })).templateSceneCopy!;
    const voiceReceipt = (await worker.command({ ...fresh, kind: 'adopt-template-scene',
      candidateProjectId: compared.candidateProjectId })).templateSceneAdoption!;
    const final = await reopen();
    expect(final.seriesTemplate?.spec.versionId).toBe(original.versionId);
    expect(final.shots[0]!.layers).toEqual(adopted.shots[0]!.layers);
    expect(final.shots[0]!.audioClips[0]).toEqual({ ...savedShot.audioClips[0], assetId: expect.not.stringMatching(recording) });
    expect(editShotTake(final, shot.id, { kind: 'switch', takeId: voiceReceipt.originalTakeId }).shots[0]).toEqual(adopted.shots[0]);
    expect(await Promise.all(result.episodes.slice(1).map(e => readFile(path.join(e.projectRoot!, 'project.json'))))).toEqual(otherBytes);
    const impact = { ...before.assets.find(a => a.id === recording)!, id: randomUUID(), relativePath: 'assets/impact.wav' };
    await projects.save(originalRoot, ProjectSchema.parse({ ...before, assets: [...before.assets, impact],
      editorialSequences: [{ id: randomUUID(), name: '跨镜音效', occurrences: [
        { id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 500 },
      ], audioMix: { clips: [{ id: randomUUID(), assetId: impact.id, name: '门响', bus: 'effects',
        startMs: 5, endMs: 400, offsetMs: 0, gain: 1 }] } }] }));
    await expect(worker.command({ ...selection(await preview(), actorSlot), kind: 'copy-template-scene',
      candidateName: '缺门响' })).rejects.toThrow('impact.wav');
    // A locked speaker and an unconfirmed ordinal must not borrow another line's recording.
    await projects.save(originalRoot, { ...before, shots: before.shots.map(s => ({ ...s,
      layers: s.layers.map(l => l.id === hero.id ? { ...l, locked: true } : l) })) });
    expect((await preview()).rows[0]?.comparisonTargets ?? []).toHaveLength(0);
    await projects.save(originalRoot, { ...before, genesisScriptSources: before.genesisScriptSources?.map(s => ({ ...s,
      shots: s.shots.map(b => ({ ...b, dialogues: b.dialogues.map(d => ({ ...d, confirmationReceipt: undefined })) })) })) });
    expect((await preview()).rows[0]?.comparisonTargets?.map(item => item.slotId)).toEqual([actorSlot]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);

it('reopens episodes using their actual selected recording, recipe and director, with explicit script input overriding template slots', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-slot-routing-'));
  try {
    const projects = new ProjectService();
    const source = await projects.createAt(parent, 'Slot pilot', { name: 'Slot pilot' });
    const voices = await Promise.all([600, 1200].map((ms, i) => writeSeriesVoice(source.projectRoot, ms, i)));
    let authored = ProjectSchema.parse({ ...source.project, assets: [...source.project.assets, ...voices] });
    authored = saveActionRecipe(authored, { name: '慢慢出现', steps: [
      { id: randomUUID(), kind: 'preset', presetId: 'fade-in', offsetMs: 0, durationMs: 300 },
    ] });
    authored = saveActionRecipe(authored, { name: '受惊抖动', steps: [
      { id: randomUUID(), kind: 'preset', presetId: 'shake', offsetMs: 0, durationMs: 300 },
    ] });
    const [calmRecipe, boldRecipe] = authored.actionRecipes!;
    const saved = await projects.save(source.projectRoot, authored);
    const [voice, recipe, director] = [randomUUID(), randomUUID(), randomUUID()];
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
      slots: [
        { id: voice, label: '开场录音', kind: 'voice' as const, required: true, dialogueOrdinal: 1, defaultId: voices[0]!.id },
        { id: recipe, label: '本集出场', kind: 'recipe' as const, required: true, defaultId: calmRecipe!.id },
        { id: director, label: '本集风格', kind: 'director' as const, required: true, defaultId: 'restrained' },
      ] };
    const template = await projects.saveAsTemplate({ projectRoot: source.projectRoot, project: saved.project, revision: 0,
      parentDirectory: parent, templateName: 'Typed slot series', series });
    const worker = new SeriesProductionService(path.join(parent, 'journal'), projects);
    const batchId = randomUUID();
    const raw = script(1).replace('出场：张三', '出场：张三、李四') + '\n表演：\n1｜配方｜本集出场';
    const switched = { [voice]: voices[1]!.id, [recipe]: boldRecipe!.id, [director]: 'exaggerated' };
    const input = { script: raw, allowPartial: true };
    await worker.command({ kind: 'submit', value: { batchId, parentDirectory: parent, templateRoot: template.projectRoot,
      episodes: [input, input, { ...input, direction: { styleId: 'quick' },
        audioByOrdinal: { '1': { audioAssetId: voices[0]!.id, sourceEndMs: 500 } },
        recipeByName: { 本集出场: calmRecipe!.id },
      }, { ...input, episodeCamera: 'keep-native' as const }].map((request, index) => ({ name: `Slot episode ${index + 1}`, episode: {
        episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId, productionOrder: index + 1,
        storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const, ...(index ? { bindings: switched } : {}),
      }, input: request })) } });
    await worker.settled(batchId);
    const checked = await worker.command({ kind: 'status', batchId });
    expect(checked.episodes.map(row => [row.state, row.notices])).toEqual(Array(4).fill(['completed', []]));
    const opened = await Promise.all(checked.episodes.map(row => projects.openReadOnly(row.projectRoot!)));
    const [first, second, override, suppressCamera] = opened.map(row => row.project.shots[0]!);
    expect(first!.direction?.style.id).toBe('restrained');
    expect(second!.direction?.style.id).toBe('exaggerated');
    expect(override!.direction?.style.id).toBe('quick');
    expect(suppressCamera!.direction).toMatchObject({ style: { id: 'exaggerated' },
      cameraDecision: { mode: 'keep-native', source: 'episode', generated: false } });
    expect(suppressCamera!.camera?.keys ?? []).toEqual([]);
    expect(opened[3]!.project.genesisScriptSources?.[0]?.direction).toMatchObject({
      styleId: 'exaggerated', cameraChoices: { episode: 'keep-native' },
    });
    expect(suppressCamera!.audioClips.map(clip => [clip.assetId, clip.startMs, clip.endMs, clip.offsetMs]))
      .toEqual(second!.audioClips.map(clip => [clip.assetId, clip.startMs, clip.endMs, clip.offsetMs]));
    expect(suppressCamera!.timelineEvents.map(event => [event.type, event.startMs, event.endMs]))
      .toEqual(second!.timelineEvents.map(event => [event.type, event.startMs, event.endMs]));
    expect(first!.camera?.keys.map(key => key.zoom)).toContain(1.14);
    expect(second!.camera?.keys.map(key => key.zoom)).toContain(1.7);
    expect(first!.audioClips[0]).toMatchObject({ assetId: voices[0]!.id, endMs: 600 });
    expect(second!.audioClips[0]).toMatchObject({ assetId: voices[1]!.id, endMs: 1200 });
    expect(override!.audioClips[0]).toMatchObject({ assetId: voices[0]!.id, endMs: 500 });
    expect(first!.timelineEvents).toContainEqual(expect.objectContaining({ type: 'opacity' }));
    expect(second!.timelineEvents.some(row => row.type === 'shake')).toBe(true);
    expect(override!.timelineEvents).toContainEqual(expect.objectContaining({ type: 'opacity' }));
    expect(opened[1]!.project.seriesTemplate?.resolved?.[voice]).toBe(voices[1]!.id);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

it('offers actionable recovery for missing or unreadable delivery files without discarding valid rows', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-delivery-recovery-'));
  try {
    const projects = new ProjectService();
    const empty = await projects.createAt(parent, '正常分集', { name: '正常分集' });
    const valid = await projects.save(empty.projectRoot, new ShotService().create(empty.project, { name: '开场', durationMs: 3000 }));
    const missingRoot = path.join(parent, '离线分集.pandastage');
    const emptyRoot = path.join(parent, '缺文件分集.pandastage');
    const brokenRoot = path.join(parent, '损坏分集.pandastage');
    await Promise.all([mkdir(emptyRoot), mkdir(brokenRoot)]);
    await writeFile(path.join(brokenRoot, 'project.json'), 'not valid JSON');
    const submitMany = vi.fn<ExportQueue['submitMany']>();
    const delivery = new SeriesDeliveryService(projects, { submitMany, retarget: vi.fn<ExportQueue['retarget']>(),
      command: vi.fn<ExportQueue['command']>().mockResolvedValue({ items: [], counts: {}, paused: false, resumeOnStartup: false, storageError: false, total: 0, offset: 0 }) });
    const input = { projectRoot: valid.projectRoot, projectId: valid.project.id, expectedUpdatedAt: valid.project.updatedAt,
      presets: [{ id: randomUUID(), label: '横版', format: 'mp4' as const, output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION }] };
    const unavailable = [missingRoot, emptyRoot, brokenRoot].map(projectRoot => ({
      ...input, projectRoot, projectId: randomUUID(), sequenceId: randomUUID(),
    }));
    const batch = { batchId: randomUUID(), directory: parent, pattern: '{episode}-{preset}', startPaused: true,
      sources: [input, ...unavailable] };
    const preview = await delivery.command({ kind: 'preview', batch });
    expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: preview }).success).toBe(true);
    expect(preview).toMatchObject({ results: [
      { projectName: valid.project.name, conflict: false },
      { projectName: path.basename(missingRoot), sequenceId: unavailable[0]!.sequenceId,
        presetName: '横版', format: 'mp4', error: expect.stringContaining('重新选择工程'), diagnosticCode: 'ENOENT' },
      { projectName: path.basename(emptyRoot), sequenceId: unavailable[1]!.sequenceId,
        presetName: '横版', format: 'mp4', error: expect.stringContaining('从备份恢复') },
      { projectName: path.basename(brokenRoot), sequenceId: unavailable[2]!.sequenceId,
        presetName: '横版', format: 'mp4', error: expect.stringContaining('从备份恢复') },
    ] });
    if (!('results' in preview)) throw new Error('Missing delivery preview');
    for (const row of preview.results!) if ('error' in row && row.error) expect(row.error).not.toMatch(/ENOENT|INVALID_JSON|project\.json|series-delivery-recovery-/u);
    await expect(delivery.command({ kind: 'preview', batch: { ...batch, directory: path.join(parent, '不存在的输出目录') } }))
      .rejects.toThrow(/^无法使用输出目录，请重新选择可写文件夹/);
    await expect(delivery.command({ kind: 'list-source', root: missingRoot })).rejects.toThrow(/重新选择工程/);
    expect(submitMany).not.toHaveBeenCalled();
  } finally { await rm(parent, { recursive: true, force: true }); }
});

it.each(['already available', 'first row offline', 'second row offline'] as const)(
  'does not enqueue an alias of the same physical cut on an identical retry (%s)', async (when) => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-delivery-alias-'));
  const projects = new ProjectService();
  const store = new ExportQueueStore(path.join(parent, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  const paused = () => { throw new Error('paused jobs must not start'); };
  const queue = new ExportQueue(store, { getActiveJobId: () => null, getJob: () => null, startFormalExport: paused,
    startPngSequenceExport: paused, cancelJob: () => false, interruptIdle: async () => undefined });
  try {
    await queue.open();
    const created = await projects.createAt(parent, '归档分集', { name: '归档分集' });
    const valid = await projects.save(created.projectRoot, new ShotService().create(created.project, { name: '开场', durationMs: 3000 }));
    const input = { projectRoot: valid.projectRoot, projectId: valid.project.id, expectedUpdatedAt: valid.project.updatedAt,
      presets: [{ id: randomUUID(), label: '横版', format: 'mp4' as const, output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION }] };
    const alias = when === 'already available'
      ? path.dirname(input.projectRoot) + path.sep + '.' + path.sep + path.basename(input.projectRoot)
      : path.join(parent, '别名分集.pandastage');
    const batchId = randomUUID(), delivery = new SeriesDeliveryService(projects, queue);
    const aliasInput = { ...input, projectRoot: alias };
    const aliasFirst = when === 'first row offline';
    const batch = { batchId, directory: parent, pattern: '{order}-{episode}-{preset}', startPaused: true,
      sources: aliasFirst ? [aliasInput, input] : [input, aliasInput] };
    const call = () => delivery.command({ kind: 'submit', batch });
    await call();
    const status = async () => QueuePageSchema.parse(await delivery.command({ kind: 'status', batchId }));
    const first = (await status()).items;
    expect(first).toHaveLength(1);
    expect(path.basename(first[0]!.outputPath)).toMatch(aliasFirst ? /^02-/u : /^01-/u);
    if (when !== 'already available') await symlink(input.projectRoot, alias, 'junction');
    expect(await realpath(alias)).toBe(await realpath(input.projectRoot));
    const repeated = { existing: true, jobId: first[0]!.jobId };
    const duplicate = { error: expect.stringContaining('重复来源') };
    expect(await call()).toMatchObject({ results: aliasFirst ? [duplicate, repeated] : [repeated, duplicate] });
    expect((await status()).items.map(row => row.jobId)).toEqual([first[0]!.jobId]);
  } finally {
    await queue.close();
    await rm(parent, { recursive: true, force: true, maxRetries: 3 });
  }
});

it('creates five real projects, durably retains an incomplete third, and resumes only its selected dialogue after manual camera edits', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-production-'));
  try {
    const projects = new ProjectService();
    const source = await projects.createAt(parent, '系列起始', { name: '系列起始' });
    const voiceId = randomUUID(), voiceSlot = randomUUID();
    const relativePath = 'assets/template-voice.wav';
    const recording = Buffer.alloc(44 + 8000);
    recording.write('RIFF', 0); recording.writeUInt32LE(recording.length - 8, 4); recording.write('WAVEfmt ', 8);
    recording.writeUInt32LE(16, 16); recording.writeUInt16LE(1, 20); recording.writeUInt16LE(1, 22);
    recording.writeUInt32LE(8000, 24); recording.writeUInt32LE(16000, 28); recording.writeUInt16LE(2, 32);
    recording.writeUInt16LE(16, 34); recording.write('data', 36); recording.writeUInt32LE(recording.length - 44, 40);
    for (let n = 0; n < 4000; n++) recording.writeInt16LE(Math.round(2000 * Math.sin(n * Math.PI / 13)), 44 + n * 2);
    await writeFile(path.join(source.projectRoot, relativePath), recording);
    const templateInput = (await projects.save(source.projectRoot, ProjectSchema.parse({ ...source.project,
      assets: [...source.project.assets, { id: voiceId, kind: 'audio', name: '其他集开场', relativePath,
        durationMs: 500, mimeType: 'audio/wav', sha256: createHash('sha256').update(recording).digest('hex') }],
    }))).project;
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
      slots: [{ id: voiceSlot, label: '必须的开场配音', kind: 'voice' as const, required: true, dialogueOrdinal: 1 }] };
    const template = await projects.saveAsTemplate({ projectRoot: source.projectRoot, project: templateInput, revision: 0,
      parentDirectory: parent, templateName: '可续作的系列', series });
    const batchId = randomUUID();
    const journalDirectory = path.join(parent, 'journal');
    const worker = new SeriesProductionService(journalDirectory, projects);
    const value = { batchId, parentDirectory: parent, templateRoot: template.projectRoot, episodes: Array.from({ length: 5 }, (_, i) => ({
      name: `分集 ${i + 1}`, episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
        productionOrder: i + 1, storyStart: i, storyEnd: i + 1, resourceMode: 'frozen' as const,
        ...(i === 2 ? {} : { bindings: { [voiceSlot]: voiceId } }) },
      input: { script: script(i + 1), allowPartial: true },
    })) };
    const wrongVersion = randomUUID(), mixedVersionBatchId = randomUUID();
    const mismatch = await worker.command({ kind: 'submit', value: { ...value, batchId: mixedVersionBatchId, episodes: [{
      ...value.episodes[0]!, name: '旧预览不应落盘',
      episode: { ...value.episodes[0]!.episode, episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: wrongVersion },
    }, {
      ...value.episodes[1]!, name: '同批正确版本',
      episode: { ...value.episodes[1]!.episode, episodeId: randomUUID(), operationId: randomUUID() },
    }] } });
    expect(mismatch.episodes.map(row => row.state)).toEqual(['failed', 'pending']);
    expect(mismatch.episodes[0]?.notices).toEqual([expect.stringContaining('版本已变化')]);
    await worker.settled(mixedVersionBatchId);
    const mixedResults = await worker.command({ kind: 'status', batchId: mixedVersionBatchId });
    expect(mixedResults.episodes.map(row => row.state)).toEqual(['failed', 'completed']);
    expect(await readdir(parent)).not.toContain('旧预览不应落盘.pandastage');
    const commit = GenesisScriptService.prototype.commit;
    const interrupted = vi.spyOn(GenesisScriptService.prototype, 'commit').mockImplementation(async function (
      this: GenesisScriptService, request,
    ) {
      const actual = await commit.call(this, request);
      return actual.ok && request.projectRoot.endsWith('分集 1.pandastage')
        ? { ok: false, uncertain: true, message: '模拟丢失正式回执' } : actual;
    });
    try {
      await worker.command({ kind: 'submit', value });
      await worker.settled(batchId);
    } finally { interrupted.mockRestore(); }
    const unconfirmed = await worker.command({ kind: 'status', batchId });
    const first = unconfirmed.episodes[0]!;
    expect(first.state).toBe('uncertain');
    await expect(worker.command({ kind: 'continue', value: { batchId, episodeId: first.episodeId,
      operationId: randomUUID(), expectedProjectUpdatedAt: first.projectUpdatedAt!, input: { script: script(1), allowPartial: true },
    } })).rejects.toThrow(/待核对/);
    const restarted = new SeriesProductionService(journalDirectory, projects);
    // Recreate the journal and on-disk state after a crash before the formal write.
    const journalPath = path.join(journalDirectory, batchId + '.json');
    const originalJournal = JSON.parse(await readFile(journalPath, 'utf8'));
    const journalRow = originalJournal.episodes[0];
    expect(journalRow.pendingToken).toEqual(expect.any(String));
    journalRow.state = 'running';
    delete journalRow.uncertainty;
    await writeFile(journalPath, JSON.stringify(originalJournal));
    const projectPath = path.join(first.projectRoot!, 'project.json');
    const bytesAfterWrite = await readFile(projectPath);
    const noReceiptProject = JSON.parse(bytesAfterWrite.toString());
    delete noReceiptProject.genesisScriptSources;
    await writeFile(projectPath, JSON.stringify(noReceiptProject));
    const unsafeContinue = { batchId, episodeId: first.episodeId, operationId: randomUUID(),
      expectedProjectUpdatedAt: noReceiptProject.updatedAt, input: { script: script(1), allowPartial: true } };
    await expect(restarted.command({ kind: 'continue', value: unsafeContinue })).rejects.toThrow(/待核对/);
    await restarted.command({ kind: 'recover', batchId });
    await restarted.settled(batchId);
    const waiting = (await restarted.command({ kind: 'status', batchId })).episodes;
    expect(waiting[0]).toMatchObject({ state: 'uncertain', operationId: first.operationId });
    expect(waiting[1]?.state).toBe('completed');
    await expect(restarted.command({ kind: 'continue', value: unsafeContinue })).rejects.toThrow(/待核对/);
    const confirmedJournal = JSON.parse(await readFile(journalPath, 'utf8'));
    expect(confirmedJournal.episodes[0].pendingToken).toBe(journalRow.pendingToken);
    expect(JSON.parse(await readFile(projectPath, 'utf8'))).toEqual(noReceiptProject);
    await writeFile(projectPath, bytesAfterWrite);
    const displaced = path.join(parent, 'moved-episode');
    await rename(first.projectRoot!, displaced);
    await restarted.command({ kind: 'recover', batchId });
    await restarted.settled(batchId);
    expect(await readdir(parent)).not.toContain(path.basename(first.projectRoot!));
    const awaitingReceipt = (await restarted.command({ kind: 'status', batchId })).episodes[0];
    expect(awaitingReceipt).toMatchObject({ state: 'uncertain', projectId: first.projectId,
      projectRoot: first.projectRoot, projectUpdatedAt: first.projectUpdatedAt, operationId: first.operationId });
    await rename(displaced, first.projectRoot!);
    await restarted.command({ kind: 'recover', batchId });
    await restarted.settled(batchId);
    const result = await worker.command({ kind: 'status', batchId });
    expect(result.episodes.map(row => [row.state, row.notices])).toEqual([
      ['completed', []], ['completed', []], ['partial', expect.arrayContaining([expect.stringContaining('必须的开场配音')])],
      ['completed', []], ['completed', []],
    ]);
    expect(new Set(result.episodes.map(row => row.projectId)).size).toBe(5);
    const [one, two, three, four, five] = result.episodes;
    const rest = [one!, two!, four!, five!];
    const otherSaved = await Promise.all(rest.map(row => projects.openReadOnly(row.projectRoot!)));
    const third = (await projects.openReadOnly(three!.projectRoot!)).project;
    const original = third.shots[0]!;
    const camera = { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 600, centerY: 550, zoom: 1.4,
      rotationDeg: 0, interpolationToNext: 'linear' as const }] };
    const replacementAudio = randomUUID();
    const pcm = Buffer.alloc(8000 * 2 / 2 + 44);
    pcm.write('RIFF', 0); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
    pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
    pcm.writeUInt32LE(8000, 24); pcm.writeUInt32LE(16000, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34);
    pcm.write('data', 36); pcm.writeUInt32LE(pcm.length - 44, 40);
    for (let n = 0; n < 4000; n++) pcm.writeInt16LE(Math.round(3000 * Math.sin(n * Math.PI / 10)), 44 + n * 2);
    const pathToVoice = 'assets/episode-three-pickup.wav';
    await writeFile(path.join(three!.projectRoot!, pathToVoice), pcm);
    const edited = await projects.save(three!.projectRoot!, ProjectSchema.parse({ ...third,
      assets: [...third.assets, { id: replacementAudio, kind: 'audio', name: '第三集补录', relativePath: pathToVoice,
        mimeType: 'audio/wav', durationMs: 500, sha256: createHash('sha256').update(pcm).digest('hex') }],
      shots: third.shots.map(row => row.id === original.id ? { ...row, camera } : row) }));
    const recovery = new SeriesProductionService(journalDirectory, projects);
    expect((await recovery.command({ kind: 'inspect-episode', batchId, episodeId: three!.episodeId })).editing)
      .toMatchObject({ savedAt: edited.project.updatedAt, sourceId: three!.sourceId,
        shots: [{ id: original.id, name: original.name, dialogues: [{ id: original.dialogues[0]!.id, hasRecording: false }] }],
        recordings: expect.arrayContaining([{ id: replacementAudio, name: '第三集补录' }]) });
    const operationId = randomUUID();
    const continuation = { batchId, episodeId: three!.episodeId, operationId, expectedProjectUpdatedAt: edited.project.updatedAt,
      input: { script: script(3, false, true), allowPartial: true, audioByOrdinal: { '1': { audioAssetId: replacementAudio } }, update: { sourceId: three!.sourceId!,
        blocks: { '1': original.id }, dialogues: { '1': original.dialogues[0]!.id },
        scope: { shotIds: [original.id], dialogueIds: [original.dialogues[0]!.id], properties: ['dialogue'], operationId } } } };
    const audioPath = path.join(three!.projectRoot!, pathToVoice);
    const originalEpisodeBytes = await readFile(path.join(three!.projectRoot!, 'project.json'));
    const wrongVoice = Buffer.from(pcm);
    wrongVoice[44] = wrongVoice[44]! ^ 1; // another valid WAV with the same name and duration
    await writeFile(audioPath, wrongVoice);
    const unavailable = { ...continuation, operationId: randomUUID(), input: {
      ...continuation.input, script: script(3), update: { ...continuation.input.update,
        scope: { ...continuation.input.update.scope, operationId: undefined } },
    } };
    expect((await recovery.command({ kind: 'preview-continue', value: unavailable })).continuation)
      .toMatchObject({ changed: false, hasConflicts: true, rows: expect.arrayContaining([
        expect.objectContaining({ targetId: original.dialogues[0]!.id, status: 'conflict', details: [expect.stringContaining('补录文件不可用')] }),
      ]) });
    await recovery.command({ kind: 'continue', value: unavailable });
    await recovery.settled(batchId);
    expect((await recovery.command({ kind: 'status', batchId })).episodes[2])
      .toMatchObject({ state: 'partial', notices: expect.arrayContaining([expect.stringContaining('补录文件不可用')]) });
    expect(await readFile(path.join(three!.projectRoot!, 'project.json'))).toEqual(originalEpisodeBytes);
    expect((await projects.openReadOnly(three!.projectRoot!)).project.shots[0]?.dialogues[0]?.audioClipId).toBeUndefined();

    // The preview may be followed by an external replacement; recheck at the formal write.
    await writeFile(audioPath, pcm);
    const beforeWrite = { ...unavailable, operationId: randomUUID() };
    expect((await recovery.command({ kind: 'preview-continue', value: beforeWrite })).continuation)
      .toMatchObject({ changed: true, hasConflicts: false });
    const swapBeforeCommit = vi.spyOn(GenesisScriptService.prototype, 'commit').mockImplementation(
      async function (this: GenesisScriptService, request) {
        await writeFile(audioPath, wrongVoice);
        return commit.call(this, request);
      });
    try {
      await recovery.command({ kind: 'continue', value: beforeWrite });
      await recovery.settled(batchId);
    } finally { swapBeforeCommit.mockRestore(); }
    expect((await recovery.command({ kind: 'status', batchId })).episodes[2])
      .toMatchObject({ state: 'partial', notices: [expect.stringContaining('确认前已变化')] });
    expect(await readFile(path.join(three!.projectRoot!, 'project.json'))).toEqual(originalEpisodeBytes);
    // Older projects can hold playable audio with no registered digest.
    // Pin only the bytes selected for this attempt, not a historical claim.
    await writeFile(audioPath, pcm);
    const legacyVoice = { id: randomUUID(), kind: 'audio' as const, name: '旧录音补录', relativePath: 'assets/legacy-pickup.wav',
      mimeType: 'audio/wav' as const, durationMs: 500 };
    const legacyPath = path.join(three!.projectRoot!, legacyVoice.relativePath);
    await writeFile(legacyPath, pcm);
    const legacy = await projects.save(three!.projectRoot!, ProjectSchema.parse({
      ...edited.project, assets: [...edited.project.assets, legacyVoice],
    }));
    const legacyBytes = await readFile(path.join(three!.projectRoot!, 'project.json'));
    const legacyRepair = { ...beforeWrite, expectedProjectUpdatedAt: legacy.project.updatedAt, operationId: randomUUID(),
      input: { ...beforeWrite.input, audioByOrdinal: { '1': { audioAssetId: legacyVoice.id } } } };
    const swapLegacyAtCommit = vi.spyOn(GenesisScriptService.prototype, 'commit').mockImplementation(
      async function (this: GenesisScriptService, request) {
        await writeFile(legacyPath, wrongVoice);
        return commit.call(this, request);
      });
    try {
      await recovery.command({ kind: 'continue', value: legacyRepair });
      await recovery.settled(batchId);
    } finally { swapLegacyAtCommit.mockRestore(); }
    expect((await recovery.command({ kind: 'status', batchId })).episodes[2])
      .toMatchObject({ state: 'partial', notices: [expect.stringContaining('确认前已变化')] });
    expect(await readFile(path.join(three!.projectRoot!, 'project.json'))).toEqual(legacyBytes);
    await writeFile(audioPath, pcm);
    await recovery.command({ kind: 'continue', value: { ...continuation, expectedProjectUpdatedAt: legacy.project.updatedAt } });
    await recovery.settled(batchId);
    const completed = await recovery.command({ kind: 'status', batchId });
    expect(completed.episodes.map(row => row.state)).toEqual(Array(5).fill('completed'));
    expect(completed.episodes[2]?.projectId).toBe(three!.projectId);
    const modified = (await projects.openReadOnly(three!.projectRoot!)).project;
    expect(modified.shots).toHaveLength(1);
    expect(modified.shots[0]).toMatchObject({ id: original.id, camera, dialogues: [{ id: original.dialogues[0]!.id,
      startMs: original.dialogues[0]!.startMs, endMs: original.dialogues[0]!.endMs, text: '已修正这句对白。' }] });
    expect(original.dialogues[0]?.audioClipId).toBeUndefined();
    const bound = modified.shots[0]?.audioClips.find(clip => clip.id === modified.shots[0]?.dialogues[0]?.audioClipId);
    expect(bound).toMatchObject({ assetId: replacementAudio, role: 'dialogue', startMs: original.dialogues[0]!.startMs });
    expect(modified.assets.find(asset => asset.id === legacyVoice.id)?.sha256).toBeUndefined();
    expect(await readFile(path.join(three!.projectRoot!, pathToVoice))).toEqual(pcm);
    for (const [index, row] of rest.entries()) {
      const actual = await projects.openReadOnly(row.projectRoot!);
      expect(actual.project).toEqual(otherSaved[index]!.project);
      expect(resolveExportScope(actual.project, { kind: 'project' }).durationMs).toBeGreaterThan(0);
    }
    await recovery.command({ kind: 'continue', value: continuation });
    await recovery.settled(batchId);
    await recovery.command({ kind: 'submit', value });
    await recovery.settled(batchId);
    expect((await projects.openReadOnly(three!.projectRoot!)).project).toEqual(modified);
    expect((await readdir(parent)).filter(name => name.startsWith('分集 ') && name.endsWith('.pandastage'))).toHaveLength(5);
    const secondVoiceTemplate = await projects.saveAsTemplate({ projectRoot: source.projectRoot, project: templateInput, revision: 0,
      parentDirectory: parent, templateName: '缺第二句模板', series: { ...series, seriesId: randomUUID(), templateId: randomUUID(),
        versionId: randomUUID(), slots: [{ ...series.slots[0]!, dialogueOrdinal: 2 }] } });
    const missingBatch = randomUUID(), missingEpisode = randomUUID();
    const missingScript = script(1);
    await recovery.command({ kind: 'submit', value: { batchId: missingBatch, parentDirectory: parent,
      templateRoot: secondVoiceTemplate.projectRoot, episodes: [{ name: '另一册缺句', episode: { episodeId: missingEpisode,
        operationId: randomUUID(), productionOrder: 1, storyStart: 0, storyEnd: 1, resourceMode: 'frozen' },
      input: { script: missingScript, allowPartial: true } }] } });
    await recovery.settled(missingBatch);
    const missing = (await recovery.command({ kind: 'status', batchId: missingBatch })).episodes[0]!;
    expect(missing).toMatchObject({ state: 'partial', notices: [expect.stringContaining('第 2 句')] });
    const beforePickup = (await projects.openReadOnly(missing.projectRoot!)).project;
    const targetShot = beforePickup.shots[0]!;
    const pickedSound = beforePickup.assets.find(asset => asset.name === '其他集开场')!.id;
    const missingOp = randomUUID(), missingInput = { batchId: missingBatch, episodeId: missingEpisode, operationId: missingOp,
      expectedProjectUpdatedAt: beforePickup.updatedAt, input: { script: missingScript + '\n张三：补上原来缺失的第二句。',
        allowPartial: false,
        audioByOrdinal: { '2': { audioAssetId: pickedSound } }, update: {
          sourceId: missing.sourceId!, blocks: { '1': targetShot.id }, dialogues: { '1': targetShot.dialogues[0]!.id, '2': null },
          scope: { shotIds: [targetShot.id], properties: ['dialogue'], operationId: missingOp },
        } } };
    await recovery.command({ kind: 'continue', value: missingInput });
    await recovery.settled(missingBatch);
    const afterPickup = (await projects.openReadOnly(missing.projectRoot!)).project;
    expect((await recovery.command({ kind: 'status', batchId: missingBatch })).episodes[0])
      .toMatchObject({ state: 'completed', projectId: beforePickup.id, notices: [] });
    expect(afterPickup.shots[0]?.dialogues[0]).toEqual(targetShot.dialogues[0]);
    expect(afterPickup.shots[0]?.audioClips.find(clip => clip.id === afterPickup.shots[0]?.dialogues[1]?.audioClipId)?.assetId)
      .toBe(pickedSound);

    // Compatibility with a partial journal written before it stored the
    // formal dialogue identity, even though the recording itself was saved.
    const oldJournalPath = path.join(journalDirectory, missingBatch + '.json');
    const oldJournal = JSON.parse(await readFile(oldJournalPath, 'utf8'));
    oldJournal.episodes[0].state = 'partial';
    oldJournal.episodes[0].voicePickups = [{ ordinal: 2, label: '必须的开场配音' }];
    await writeFile(oldJournalPath, JSON.stringify(oldJournal));
    const currentShot = afterPickup.shots[0]!;
    const recheckOp = randomUUID();
    const recheckInput = { ...missingInput, expectedProjectUpdatedAt: afterPickup.updatedAt, operationId: recheckOp,
      input: { ...missingInput.input, update: { ...missingInput.input.update,
        dialogues: { '1': currentShot.dialogues[0]!.id, '2': currentShot.dialogues[1]!.id },
        scope: { ...missingInput.input.update.scope, operationId: recheckOp },
      } } };
    await recovery.command({ kind: 'continue', value: recheckInput });
    await recovery.settled(missingBatch);
    expect((await recovery.command({ kind: 'status', batchId: missingBatch })).episodes[0])
      .toMatchObject({ state: 'completed', notices: [] });
    const rechecked = (await projects.openReadOnly(missing.projectRoot!)).project;
    expect(rechecked.shots[0]).toEqual(currentShot);

    const preparedQueue = new ExportQueueStore(path.join(parent, 'export-queue'), {
      encryptStringAsync: async (value: string) => Buffer.from(value), decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString(), shouldReEncrypt: false }),
    }, { getCurrentProjectSnapshot: () => null });
    const neverRender = vi.fn(() => { throw new Error('paused jobs must not start'); });
    const queue = new ExportQueue(preparedQueue, { getActiveJobId: () => null, getJob: () => null, startFormalExport: neverRender,
      startPngSequenceExport: neverRender, cancelJob: () => false, interruptIdle: async () => undefined });
    await queue.open();
    try {
      const delivery = new SeriesDeliveryService(projects, queue);
      const deliveryBatchId = randomUUID();
      const batch = { batchId: deliveryBatchId, directory: parent, pattern: '{order}-{episode}-{preset}', startPaused: true,
        sources: await Promise.all(completed.episodes.map(async row => {
          const open = (await projects.openReadOnly(row.projectRoot!)).project;
          const inspected = await delivery.command({ kind: 'list-source', root: row.projectRoot! });
          if (!('sourceSignature' in inspected)) throw new Error('Missing exact source fingerprint');
          return { projectRoot: row.projectRoot!, projectId: open.id, expectedUpdatedAt: open.updatedAt,
            expectedSourceSignature: inspected.sourceSignature,
            sequenceId: open.editorialSequences![0]!.id, presets: [
              { id: randomUUID(), label: '横版', format: 'mp4' as const, approval: { kind: 'rough-cut' as const }, output: {
                ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 64, height: 36 } },
              { id: randomUUID(), label: '竖版', format: 'mp4' as const,
                approval: { kind: 'master' as const, approved: true as const }, output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
                width: 36, height: 64, fit: 'crop' as const } },
            ] };
        })),
      };
      const originalDelivery = batch.sources[0]!;
      const copiedRoot = path.join(parent, '分集副本.pandastage');
      await cp(originalDelivery.projectRoot, copiedRoot, { recursive: true });
      const copied = (await projects.openReadOnly(copiedRoot)).project;
      expect(copied.id).toBe(originalDelivery.projectId);
      const savedCopy = (await projects.save(copiedRoot, ProjectSchema.parse({ ...copied, name: '分集副本' }))).project;
      const copyVersion = await delivery.command({ kind: 'list-source', root: copiedRoot });
      if (!('sourceSignature' in copyVersion)) throw new Error('Missing exact copy fingerprint');
      const copyBatch = { ...batch, batchId: randomUUID(), sources: [
        originalDelivery, { ...originalDelivery, projectRoot: copiedRoot, expectedUpdatedAt: savedCopy.updatedAt,
          expectedSourceSignature: copyVersion.sourceSignature },
      ] };
      const missingProof = await delivery.command({ kind: 'preview', batch: {
        ...batch, sources: [{ ...originalDelivery, expectedSourceSignature: undefined }],
      } });
      expect(missingProof).toMatchObject({ results: [
        { series: { approval: { kind: 'rough-cut' } } }, { error: expect.stringContaining('必须读取这份已保存内容的指纹') },
      ] });
      const copyPreview = await delivery.command({ kind: 'preview', batch: copyBatch });
      expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: copyPreview }).success).toBe(true);
      // Delivery uses the canonical disk path. Windows can supply an 8.3
      // alias in the project document while realpath returns the long name.
      const originalRoot = await realpath(originalDelivery.projectRoot);
      const copyRoot = await realpath(copiedRoot);
      expect(copyRoot).not.toBe(originalRoot);
      expect(copyPreview).toMatchObject({ results: [
        { series: { projectRoot: originalRoot }, conflict: false },
        { series: { projectRoot: originalRoot }, conflict: false },
        { series: { projectRoot: copyRoot }, projectName: '分集副本', conflict: false },
        { series: { projectRoot: copyRoot }, projectName: '分集副本', conflict: false },
      ] });
      if (!('results' in copyPreview) || !copyPreview.results) throw new Error('Missing delivery preview');
      expect(new Set(copyPreview.results.map(row => row.jobId)).size).toBe(4);
      const badSelection = await delivery.command({ kind: 'preview', batch: { ...copyBatch, sources: [{
        ...copyBatch.sources[1]!, presets: [{ ...originalDelivery.presets[0]!, profileId: randomUUID() }],
      }] } });
      expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: badSelection }).success).toBe(true);
      expect(badSelection).toMatchObject({ results: [{
        projectName: '分集副本', sequenceName: '本集正片', presetName: '横版', format: 'mp4',
        error: expect.stringContaining('不存在选定'),
      }] });
      const preview = await delivery.command({ kind: 'preview', batch });
      expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: preview }).success).toBe(true);
      expect(preview).toMatchObject({ results: Array.from({ length: 10 }, () => expect.objectContaining({ conflict: false, durationMs: 3000 })) });
      expect(preview).toMatchObject({ results: [
        { series: { approval: { kind: 'rough-cut' }, review: { audition: 'unverified' } } },
        { series: { approval: { kind: 'master', approved: true }, review: { audition: 'unverified' } } },
        ...Array.from({ length: 8 }, () => expect.any(Object)),
      ] });
      const originalVersion = await delivery.command({ kind: 'list-source', root: originalDelivery.projectRoot });
      if (!('sourceSignature' in originalVersion)) throw new Error('Missing exact saved version.');
      const firstFile = path.join(originalDelivery.projectRoot, 'project.json');
      const firstBytes = await readFile(firstFile);
      const rewritten = { ...JSON.parse(firstBytes.toString()), name: '同一时间戳的另一个版本' };
      await writeFile(firstFile, JSON.stringify(rewritten));
      const fenced = await delivery.command({ kind: 'preview', batch: { ...batch, sources: [{
        ...originalDelivery, expectedSourceSignature: originalVersion.sourceSignature,
      }] } });
      expect(fenced).toMatchObject({ results: Array.from({ length: 2 }, () => ({ error: '已保存工程版本已变化，请重新预览。' })) });
      await writeFile(firstFile, firstBytes);
      const submitted = await delivery.command({ kind: 'submit', batch });
      expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: submitted }).success).toBe(true);
      const get = async () => QueuePageSchema.parse(await delivery.command({ kind: 'status', batchId: deliveryBatchId }));
      await vi.waitFor(async () => expect((await get()).counts).toEqual({ paused: 10 }), { timeout: 4000 });
      const page = await get();
      const pausedDelivery = page.items.find(row => row.state === 'paused')!;
      const pausedEpisode = completed.episodes.find(row => row.projectId === pausedDelivery.projectId)!;
      const pausedInput = { episodeId: pausedEpisode.episodeId, deliveryBatchId, jobId: pausedDelivery.jobId };
      const pausedReview = new SeriesProductionService(journalDirectory, projects, undefined, undefined, undefined, () => delivery);
      expect((await pausedReview.command({ kind: 'review-cuts', batchId, deliveries: [pausedInput] })).review?.deliveries)
        .toMatchObject([{ ...pausedInput, state: 'not-started', next: 'inspect-existing', reason: 'pending', originalFileVerified: false }]);
      expect(neverRender).not.toHaveBeenCalled();
      const unexpectedProbe = vi.fn<typeof queue.inspectSeriesArtifact>(() => { throw new Error('Nonterminal jobs must not be probed'); });
      const progressQueue = new SeriesDeliveryService(projects, { command: async () => ({
        ...pausedDelivery, state: 'running', phase: 'rendering', attempts: 1, completedFrames: 13, totalFrames: 72,
      }), submitMany: queue.submitMany.bind(queue), retarget: queue.retarget.bind(queue), inspectSeriesArtifact: unexpectedProbe });
      const runningReview = new SeriesProductionService(journalDirectory, projects, undefined, undefined, undefined, () => progressQueue);
      expect((await runningReview.command({ kind: 'review-cuts', batchId, deliveries: [pausedInput] })).review?.deliveries)
        .toMatchObject([{ ...pausedInput, state: 'partial', next: 'inspect-existing', reason: 'progress-reported',
          frames: { completed: 13, total: 72 }, originalFileVerified: false }]);
      expect(unexpectedProbe).not.toHaveBeenCalled();
      for (const prior of [
        { state: 'paused' as const, hasStarted: true },
        { state: 'queued' as const, hasStarted: undefined, reason: 'INTERRUPTED' },
      ]) {
        const resumed = new SeriesDeliveryService(projects, { command: async () => ({
          ...pausedDelivery, ...prior, attempts: 0, phase: undefined,
        }), submitMany: queue.submitMany.bind(queue), retarget: queue.retarget.bind(queue), inspectSeriesArtifact: unexpectedProbe });
        const priorReview = new SeriesProductionService(journalDirectory, projects, undefined, undefined, undefined, () => resumed);
        expect((await priorReview.command({ kind: 'review-cuts', batchId, deliveries: [pausedInput] })).review?.deliveries)
          .toMatchObject([{ ...pausedInput, state: 'unknown', next: 'verify-first',
            reason: 'no-terminal-proof', originalFileVerified: false }]);
      }
      expect(unexpectedProbe).not.toHaveBeenCalled();

      for (const row of page.items) {
        const candidate = await preparedQueue.candidate(row.snapshotId!, row.jobId);
        expect(candidate.project.id).toBe(row.projectId);
        expect(candidate.project.activeEditorialSequenceId).toBe(row.series?.sequenceId);
        expect(candidate.renderSettings).toMatchObject({ width: row.series!.output.width, height: row.series!.output.height });
        expect(candidate.scope).toMatchObject({ kind: 'sequence', sequenceId: row.series!.sequenceId });
        expect(row.series?.mediaFingerprint).toMatch(/^[0-9a-f]{64}$/u);
      }
      await projects.save(three!.projectRoot!, ProjectSchema.parse({ ...modified, name: '后续另改标题' }));
      await delivery.command({ kind: 'submit', batch });
      expect((await get()).items.map(row => row.jobId)).toEqual(page.items.map(row => row.jobId));
      const oldThird = page.items.find(row => row.projectId === modified.id)!;
      expect((await preparedQueue.candidate(oldThird.snapshotId!, oldThird.jobId)).project.name).toBe(modified.name);
      expect(neverRender).not.toHaveBeenCalled();
      const sequenceId = randomUUID(), occurrenceId = randomUUID(), bakeId = randomUUID();
      const bakeSource = (await projects.save(three!.projectRoot!, saveEditorialSequence(modified, {
        id: sequenceId, name: '同镜头两次出现',
        occurrences: [{ id: randomUUID(), shotId: original.id, sourceInMs: 0, sourceOutMs: 1400 },
          { id: occurrenceId, shotId: original.id, sourceInMs: 1000, sourceOutMs: 1800 }],
      }))).project;
      let submittedBake: QueueSubmission | undefined;
      const submitMany = vi.fn(async (_root: string, snapshot: TrackedProjectSnapshot, [submission]: readonly QueueSubmission[]) => {
        if (!submission || !('scope' in submission.target) || !submission.target.scope) throw new Error('Missing video bake submission');
        submittedBake = submission;
        expect(resolveExportScope(snapshot.project, submission.target.scope).durationMs).toBe(800);
        return { deliveries: [{ ok: false as const, jobId: submission.jobId, reason: 'QUEUE_STORAGE_UNAVAILABLE' }] };
      });
      const seedReceipt = { ...page.items[0]!, phase: undefined };
      const retarget = vi.fn<typeof queue.retarget>().mockResolvedValue(seedReceipt);
      const bakeWorker = new SeriesDeliveryService(projects, { submitMany, retarget,
        command: vi.fn(async () => ({ ...seedReceipt, jobId: bakeId, projectId: bakeSource.id, format: 'mp4',
          series: submittedBake?.series })) });
      const bake = { kind: 'otio.bake' as const, jobId: bakeId, projectRoot: three!.projectRoot!,
        projectId: bakeSource.id, expectedSavedAt: bakeSource.updatedAt, sequenceId, occurrenceId,
        outputPath: path.join(parent, 'bake-only.mp4'), output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION };
      await expect(bakeWorker.command(bake)).rejects.toThrow(/未入队.*QUEUE_STORAGE_UNAVAILABLE/);
      expect(submittedBake?.series?.bake).toEqual({ kind: 'otio-occurrence', occurrenceId });
      await bakeWorker.command({ kind: 'retarget', request: { mode: 'reprepare', jobId: bakeId,
        expectedSavedAt: bakeSource.updatedAt, operationId: randomUUID(), outputPath: path.join(parent, 'bake-only-moved.mp4') } });
      const renewed = retarget.mock.calls[0]?.[1];
      if (!renewed || !('scope' in renewed.submission.target) || !renewed.submission.target.scope ||
          !submittedBake || !('scope' in submittedBake.target) || !submittedBake.target.scope)
        throw new Error('Expected video scope for both bake submissions');
      expect(resolveExportScope(renewed.snapshot.project, renewed.submission.target.scope).durationMs).toBe(800);
      expect(renewed.submission.target.scope).toEqual(submittedBake.target.scope);
      expect((await projects.openReadOnly(three!.projectRoot!)).project.editorialSequences?.find(row => row.id === sequenceId)?.occurrences).toHaveLength(2);
      if (process.env.PANDA_STAGE_REAL_SERIES === '1') {
        queue.close();
        let loaded: ExportLoadFormalRequest;
        const started: string[] = [];
        const renderer: FrameRenderer = {
          loadProbe: async () => { throw new Error('Unexpected nonformal render'); },
          loadFormal: async request => {
            loaded = request; started.push(request.jobId);
            return { jobId: request.jobId, acknowledged: true };
          },
          renderFrame: async request => {
            const width = loaded.renderSettings?.width ?? 64, height = loaded.renderSettings?.height ?? 36;
            let sample = [15, 21, 34, 255];
            const first = loaded.media.find(row => row.mimeType === 'image/png');
            if (first) {
              const image = decodeRgbaPng(Buffer.from(first.bytes));
              sample = [...image.data.subarray((Math.floor(image.height / 2) * image.width + Math.floor(image.width / 2)) * 4).slice(0, 4)];
              sample[3] = 255;
            }
            const raw = Uint8Array.from({ length: width * height * 4 }, (_, i) => sample[i % 4]!);
            return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data: raw })) };
          },
          cancelJob: () => true,
        };
        const adapter = new FFmpegAdapter({ ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg',
          ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
        const exporter = new ExportService(renderer, new FileSystemService(path.join(parent, 'render'), {
          inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
        }), adapter);
        let activeQueue = new ExportQueue(preparedQueue, exporter);
        await activeQueue.open();
        const target = page.items.find(row => row.projectId === modified.id && row.series?.presetName === '竖版')!;
        await writeFile(target.outputPath, 'preserve this existing file');
        try {
          for (const row of page.items) await activeQueue.command({ kind: 'resume', jobId: row.jobId });
          let worker = new SeriesDeliveryService(projects, activeQueue);
          const view = async () => QueuePageSchema.parse(await worker.command({ kind: 'status', batchId: deliveryBatchId }));
          await vi.waitFor(async () => expect((await view()).counts).toEqual({ attention: 1, completed: 9 }), { timeout: 30000, interval: 90 });
          expect(started).toHaveLength(9);
          const originalDone = (await view()).items.filter(row => row.state === 'completed').map(row => ({ id: row.jobId, path: row.outputPath, media: row.media }));
          expect(originalDone.every(row => row.media && row.media.width > 0)).toBe(true);
          const validLandscape = (await view()).items.find(row => row.state === 'completed' && row.projectId !== modified.id && row.series?.presetName === '横版')!;
          const proven = await worker.command({ kind: 'inspect-artifact', jobId: validLandscape.jobId });
          const episode = completed.episodes.find(row => row.projectId === validLandscape.projectId)!;
          const originalQuery = { episodeId: episode.episodeId, deliveryBatchId, jobId: validLandscape.jobId,
            expectedSourceSignature: validLandscape.series!.sourceSignature };
          const handoff = new SeriesProductionService(journalDirectory, projects, undefined, undefined, undefined, () => worker);
          const inquire = async (query = originalQuery) => (await handoff.command({
            kind: 'review-cuts', batchId, deliveries: [query],
          })).review!.deliveries![0];
          expect(await inquire()).toMatchObject({ episodeId: episode.episodeId, jobId: validLandscape.jobId,
            state: 'completed', next: 'skip-completed', originalFileVerified: true });
          expect(await inquire()).not.toHaveProperty('outputPath');
          const probe = vi.spyOn(activeQueue, 'inspectSeriesArtifact');
          const wrongEpisode = completed.episodes.find(row => row.episodeId !== episode.episodeId)!;
          expect(await inquire({ ...originalQuery, episodeId: wrongEpisode.episodeId })).toMatchObject({
            state: 'unknown', reason: 'not-linked', originalFileVerified: false });
          expect(await inquire({ ...originalQuery, deliveryBatchId: randomUUID() })).toMatchObject({
            state: 'unknown', reason: 'not-linked', originalFileVerified: false });
          expect(await inquire({ ...originalQuery, expectedSourceSignature: '0'.repeat(64) })).toMatchObject({
            state: 'unknown', reason: 'original-version-mismatch', originalFileVerified: false });
          expect(probe).not.toHaveBeenCalled();
          probe.mockRestore();

          expect(proven).toMatchObject({ verification: 'verified', media: {
            width: 64, height: 36, fps: 24, frames: 72, durationMs: 3000,
          } });
          await expect(worker.command({ kind: 'retry-item', batchId: deliveryBatchId, jobId: validLandscape.jobId }))
            .rejects.toThrow('只允许重试失败或待处理的交付项。');
          await expect(worker.command({ kind: 'retarget', request: { jobId: target.jobId, operationId: randomUUID(),
            mode: 'reprepare', expectedSavedAt: modified.updatedAt, outputPath: path.join(parent, '不能混入母版.mp4') } }))
            .rejects.toThrow('新保存版需另行确认母版');

          activeQueue.close();
          activeQueue = new ExportQueue(preparedQueue, exporter);
          await activeQueue.open();
          worker = new SeriesDeliveryService(projects, activeQueue, () => true);
          expect(await inquire()).toMatchObject({ state: 'unknown', reason: 'historical-version', originalFileVerified: true });
          worker = new SeriesDeliveryService(projects, activeQueue);
          expect(await inquire()).toMatchObject({ state: 'completed', reason: 'original-verified', originalFileVerified: true });
          const request = { jobId: target.jobId, operationId: randomUUID(), mode: 'frozen' as const,
            outputPath: path.join(parent, '分集3-竖版-安全目标.mp4') };
          expect(await worker.command({ kind: 'retarget', request })).toMatchObject({ retargets: [expect.objectContaining({ state: 'applied' })] });
          await vi.waitFor(async () => expect((await view()).counts).toEqual({ completed: 10 }), { timeout: 30000, interval: 90 });
          expect(await worker.command({ kind: 'retarget', request })).toMatchObject({ retargets: [expect.objectContaining({ state: 'applied' })] });
          expect(started).toHaveLength(10);
          expect((await readFile(target.outputPath, 'utf8'))).toBe('preserve this existing file');
          const repaired = (await view()).items.find(row => row.jobId === target.jobId)!;
          expect(repaired).toMatchObject({ outputPath: request.outputPath, media: { width: 36, height: 64 },
            series: { sourceUpdatedAt: target.series!.sourceUpdatedAt } });
          expect((await view()).items.filter(row => row.jobId !== target.jobId).map(row => ({ id: row.jobId, path: row.outputPath, media: row.media })))
            .toEqual(originalDone);
          expect(await worker.command({ kind: 'inspect-artifact', jobId: repaired.jobId })).toMatchObject({
            verification: 'verified', media: { width: 36, height: 64, fps: 24, frames: 72 },
          });
          const movedEpisode = completed.episodes.find(row => row.projectId === repaired.projectId)!;
          expect(await inquire({ episodeId: movedEpisode.episodeId, deliveryBatchId, jobId: repaired.jobId,
            expectedSourceSignature: repaired.series!.sourceSignature }))
            .toMatchObject({ state: 'unknown', reason: 'target-revised', originalFileVerified: false });
          const origin = (await projects.openReadOnly(episode.projectRoot!)).project;
          await projects.save(episode.projectRoot!, { ...origin, name: '人工修过的原分集' });
          expect(await inquire()).toMatchObject({ state: 'unknown', reason: 'historical-version', originalFileVerified: true });
          expect(started).toHaveLength(10);
          await writeFile(validLandscape.outputPath, 'not the published artifact');
          expect(await inquire()).toMatchObject({ state: 'unknown', reason: 'file-changed-or-unavailable', originalFileVerified: false });
          expect(started).toHaveLength(10);
          const changed = await worker.command({ kind: 'inspect-artifact', jobId: validLandscape.jobId });
          expect(changed).toMatchObject({ verification: 'changed-or-unavailable' });
          expect(changed).not.toHaveProperty('media');

        } finally { activeQueue.close(); }
      }

    } finally {
      queue.close();
    }

  } finally { await rm(parent, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); }
}, 100000);

it('reports a missing line in the first frozen take even when the repeated source Shot later has sound', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'series-take-review-'));
  try {
    const { DialogueService } = await import('../../src/domain/services/DialogueService');
    const { shotTakeOverrides } = await import('../../src/domain/services/RehearsalChanges');
    const projects = new ProjectService();
    const created = await projects.createAt(parent, '两版', { name: '两版' });
    let project = new ShotService().create(created.project, { name: '两次出镜', durationMs: 2000 });
    const shotId = project.shots.at(-1)!.id, assetId = randomUUID();
    const actualVoice = await writeSeriesVoice(created.projectRoot, 1500, 0, assetId);
    project = ProjectSchema.parse({ ...project, assets: [...project.assets, actualVoice] });
    const dialogue = new DialogueService();
    project = dialogue.create(project, { shotId, speakerType: 'narrator', text: '原句', pointTimeMs: 500 });
    const dialogueId = project.shots.find(shot => shot.id === shotId)!.dialogues[0]!.id;
    project = dialogue.setTiming(project, { shotId, dialogueId, startMs: 500, endMs: 1400 });
    project = dialogue.bindAudio(project, { shotId, dialogueId, assetId, sourceStartMs: 0, sourceEndMs: 900 });
    const heard = project.shots.find(shot => shot.id === shotId)!;
    const muted = { ...heard, audioClips: heard.audioClips.map(clip => ({ ...clip, muted: true as const })) };
    const [sequenceId, silentTake, heardTake] = [randomUUID(), randomUUID(), randomUUID()];
    const sequence = { id: sequenceId, name: '连续两次', occurrences: [
      { id: randomUUID(), shotId, takeId: silentTake, sourceInMs: 0, sourceOutMs: 2000 },
      { id: randomUUID(), shotId, takeId: heardTake, sourceInMs: 0, sourceOutMs: 2000 },
    ], range: { startMs: 2000, endMs: 4000 } };
    const saved = await projects.save(created.projectRoot, ProjectSchema.parse({ ...project,
      shotTakes: [{ shotId, activeId: heardTake, takes: [
        { id: heardTake, name: '正式有声', overrides: [] },
        { id: silentTake, name: '首版待定', overrides: shotTakeOverrides(heard, muted) },
      ] }], editorialSequences: [sequence],
    }));
    const service = new SeriesDeliveryService(projects, {
      submitMany: vi.fn(), retarget: vi.fn(),
      command: vi.fn(async () => ({ items: [], counts: {}, paused: false, resumeOnStartup: false, storageError: false, total: 0, offset: 0 })),
    });
    const source = { projectRoot: saved.projectRoot, projectId: saved.project.id, expectedUpdatedAt: saved.project.updatedAt,
      sequenceId, presets: [{ id: randomUUID(), label: '粗剪', format: 'mp4' as const, approval: { kind: 'rough-cut' as const },
        output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION }] };
    const preview = (selectedRange?: boolean) => service.command({ kind: 'preview', batch: {
      batchId: randomUUID(), directory: parent, pattern: '{episode}-{preset}', sources: [{ ...source, selectedRange }],
    } });
    expect(await preview()).toMatchObject({ results: [{ durationMs: 4000, series: { review: {
      status: 'known-gaps', silentDialogues: 1,
      gaps: [{ kind: 'voice', shotId, dialogueId, shotName: heard.name, label: '原句' }],
    } } }] });
    expect(await preview(true)).toMatchObject({ results: [{ durationMs: 2000, series: { review: {
      status: 'unverified', silentDialogues: 0,
    } } }] });
    const mutedMix = await projects.save(saved.projectRoot, ProjectSchema.parse({ ...saved.project,
      editorialSequences: [{ ...sequence, audioMix: { buses: { dialogue: { gain: 1, mute: true } }, clips: [] } }] }));
    const previewMix = (expectedUpdatedAt: string) =>
      service.command({ kind: 'preview', batch: { batchId: randomUUID(), directory: parent, pattern: '{episode}-{preset}',
        sources: [{ ...source, expectedUpdatedAt, selectedRange: true }] } });
    expect(await previewMix(mutedMix.project.updatedAt)).toMatchObject({ results: [{ durationMs: 2000,
      series: { review: { status: 'known-gaps', silentDialogues: 1, gaps: [{ dialogueId, shotNumber: 2 }] } } }] });
    const afterLine = await projects.save(saved.projectRoot, ProjectSchema.parse({ ...mutedMix.project,
      editorialSequences: [{ ...mutedMix.project.editorialSequences![0]!, range: { startMs: 3500, endMs: 4000 } }] }));
    expect(await previewMix(afterLine.project.updatedAt)).toMatchObject({ results: [{ durationMs: 500,
      series: { review: { status: 'unverified', silentDialogues: 0, gaps: [] } } }] });
    const silentMaster = async (expectedUpdatedAt: string) => service.command({ kind: 'preview', batch: {
      batchId: randomUUID(), directory: parent, pattern: '{episode}-{preset}', sources: [{ ...source,
        expectedUpdatedAt, expectedSourceSignature: createHash('sha256').update(await readFile(path.join(saved.projectRoot, 'project.json'))).digest('hex'),
        selectedRange: false, presets: [{ ...source.presets[0]!, approval: { kind: 'master', approved: true }, label: '无声规格',
          output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false } }],
      }],
    } });
    const noAudioSequence = { ...sequence, occurrences: [{ ...sequence.occurrences[1]!, takeId: undefined }],
      range: undefined, audioMix: { buses: { dialogue: { gain: 1, mute: true } }, clips: [] } };
    const savedSilent = await projects.save(saved.projectRoot, ProjectSchema.parse({ ...saved.project,
      shots: saved.project.shots.map(item => item.id === shotId ? heard : item), shotTakes: undefined,
      editorialSequences: [noAudioSequence] }));
    expect(await silentMaster(savedSilent.project.updatedAt)).toMatchObject({ results: [{ series: {
      approval: { kind: 'master' }, review: { status: 'unverified', silentDialogues: 0, gaps: [] },
    } }] });
    const voiceFile = path.join(saved.projectRoot, actualVoice.relativePath);
    const originalVoice = await readFile(voiceFile);
    await rm(voiceFile);
    expect(await silentMaster(savedSilent.project.updatedAt)).toMatchObject({ results: [{ series: {
      review: { status: 'known-gaps', silentDialogues: 1, gaps: [{ kind: 'voice', dialogueId }] },
    } }] });
    await writeFile(voiceFile, originalVoice);
    expect(await silentMaster(savedSilent.project.updatedAt)).toMatchObject({ results: [{ series: {
      review: { status: 'unverified', silentDialogues: 0, gaps: [] },
    } }] });
    const unrecorded = { ...heard, audioClips: [], dialogues: heard.dialogues.map(line => ({ ...line, audioClipId: undefined })) };
    const savedUnrecorded = await projects.save(saved.projectRoot, ProjectSchema.parse({ ...savedSilent.project,
      shots: savedSilent.project.shots.map(item => item.id === shotId ? unrecorded : item) }));
    expect(await silentMaster(savedUnrecorded.project.updatedAt)).toMatchObject({ results: [{ series: {
      review: { status: 'known-gaps', silentDialogues: 1, gaps: [{ kind: 'voice', dialogueId }] },
    } }] });
    const line = heard.dialogues[0]!;
    const savedDeleted = await projects.save(saved.projectRoot, ProjectSchema.parse({ ...savedUnrecorded.project,
      shots: savedUnrecorded.project.shots.map(item => item.id === shotId ? { ...unrecorded, dialogues: [] } : item),
      genesisScriptSources: [{ id: randomUUID(), name: '已保存剧本', shots: [{ shotId, scriptName: heard.name, name: heard.name,
        durationMs: heard.durationMs, stagingIntent: '{}', layerIds: [], performances: [], dialogues: [{
          dialogueId, text: line.text, startMs: line.startMs, endMs: line.endMs,
          characterId: null, speakerType: 'narrator', snapshot: '{}',
        }] }] }],
    }));
    expect(await silentMaster(savedDeleted.project.updatedAt)).toMatchObject({ results: [{ series: {
      review: { status: 'known-gaps', silentDialogues: 1, gaps: [{ kind: 'voice', dialogueId }] },
    } }] });
  } finally { await rm(parent, { recursive: true, force: true }); }
});

it('keeps an uncreated episode on its selected template version and refuses a stale same-version disk replacement', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-pinned-source-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '原样例', { name: '原样例' });
    const backgrounds = ['navy', 'red'].map((color, index) => {
      const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="' + color + '"/></svg>');
      return { bytes, asset: { id: randomUUID(), kind: 'image' as const, name: '候选布景 ' + index, relativePath: 'assets/backdrop-' + index + '.svg',
        mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'background' as const, keywords: [],
        sha256: index === 0 ? createHash('sha256').update(bytes).digest('hex') : undefined } };
    });
    for (const { asset, bytes } of backgrounds) await writeFile(path.join(pilot.projectRoot, asset.relativePath), bytes);
    const pilotProject = (await projects.save(pilot.projectRoot, { ...pilot.project, assets: backgrounds.map(row => row.asset) })).project;
    const slotId = randomUUID();
    const slot = { id: slotId, label: '制作布景', kind: 'background' as const, defaultId: backgrounds[0]!.asset.id, required: true };
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [slot],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const saveTemplate = (name: string, spec = series) => projects.saveAsTemplate({ projectRoot: pilot.projectRoot,
      project: pilotProject, revision: 0, parentDirectory: root, templateName: name, series: spec });
    const original = await saveTemplate('认可的原版');
    const originalPath = path.join(original.projectRoot, 'project.json');
    const originalBytes = await readFile(originalPath);
    const journal = path.join(root, 'journal');
    const batchId = randomUUID();
    const episodes = Array.from({ length: 3 }, (_, index) => ({
      name: '固定原版 ' + (index + 1), episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
        productionOrder: index + 1, storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
      input: { script: '镜头：镜头 ' + (index + 1) + '\n时长：2s\n背景：制作布景', allowPartial: true },
    }));
    const value = { batchId, parentDirectory: root, templateRoot: original.projectRoot, episodes };
    const service = new SeriesProductionService(journal, projects);
    const priorCreate = projects.createAt.bind(projects);
    let newer: Awaited<ReturnType<ProjectService['saveAsTemplate']>> | undefined;
    const latest = { ...series, versionId: randomUUID(), version: 2, slots: [{ ...slot, defaultId: backgrounds[1]!.asset.id }] };
    const switchDuringCreate = vi.spyOn(projects, 'createAt').mockImplementation(async (...args) => {
      if (args[1] === episodes[1]!.name) {
        newer = await saveTemplate('另存认可新版', latest);
        expect((await readdir(root)).includes(episodes[2]!.name + '.pandastage')).toBe(false);
        // Simulate another writer replacing the original directory contents
        // after acceptance while retaining its version ID.
        const stale = ProjectSchema.parse({ ...JSON.parse(originalBytes.toString()), name: '被替换的同版本内容' });
        await writeFile(originalPath, JSON.stringify(stale));
      }
      if (args[1] === episodes[2]!.name) await writeFile(originalPath, originalBytes);
      return priorCreate(...args);
    });
    try {
      await service.command({ kind: 'submit', value });
      await service.settled(batchId);
    } finally { switchDuringCreate.mockRestore(); }

    const resumed = new SeriesProductionService(journal, projects);
    const receipt = await resumed.command({ kind: 'status', batchId });
    expect(receipt).toMatchObject({ templateVersionId: series.versionId, episodes: [
      { state: 'completed' }, { state: 'failed', notices: [expect.stringContaining('冻结')] }, { state: 'completed' },
    ] });
    expect((await readdir(root)).includes(episodes[1]!.name + '.pandastage')).toBe(false);
    for (const index of [0, 2]) {
      const row = receipt.episodes[index]!;
      const saved = await projects.openReadOnly(row.projectRoot!);
      expect(saved.project.seriesTemplate?.spec.versionId).toBe(series.versionId);
      const scene = saved.project.shots.find(shot => shot.name === '镜头 ' + (index + 1));
      expect(scene?.layers.find(layer => layer.id === scene.backgroundLayerId)?.source)
        .toMatchObject({ kind: 'asset', assetId: backgrounds[0]!.asset.id });
      expect(await readFile(path.join(saved.projectRoot, backgrounds[0]!.asset.relativePath))).toEqual(backgrounds[0]!.bytes);
    }
    const next = { ...episodes[1]!, name: '新开单集明确选新版', episode: { ...episodes[1]!.episode,
      episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: latest.versionId } };
    const nextBatchId = randomUUID();
    expect(newer).toBeDefined();
    await resumed.command({ kind: 'submit', value: { ...value, batchId: nextBatchId, templateRoot: newer!.projectRoot, episodes: [next] } });
    await resumed.settled(nextBatchId);
    const fresh = await resumed.command({ kind: 'status', batchId: nextBatchId });
    expect(fresh).toMatchObject({ templateVersionId: latest.versionId, episodes: [{ state: 'completed',
      pinnedMediaUnverified: { count: 1, paths: [backgrounds[1]!.asset.relativePath] },
    }] });
    const freshProject = (await projects.openReadOnly(fresh.episodes[0]!.projectRoot!)).project;
    expect(freshProject.seriesTemplate).toMatchObject({ spec: { versionId: latest.versionId }, resolved: { [slotId]: backgrounds[1]!.asset.id } });
    expect(await resumed.command({ kind: 'status', batchId })).toEqual(receipt);
    // Replacing raw bytes alone does not change project.json or version IDs.
    await writeFile(path.join(original.projectRoot, backgrounds[0]!.asset.relativePath), backgrounds[1]!.bytes);
    expect(await readFile(originalPath)).toEqual(originalBytes);
    const differentBinding = { ...episodes[1]!, name: '仍可用的另一背景', episode: { ...episodes[1]!.episode,
      episodeId: randomUUID(), operationId: randomUUID(), bindings: { [slotId]: backgrounds[1]!.asset.id } } };
    const rawChangeBatch = randomUUID();
    await resumed.command({ kind: 'submit', value: { ...value, batchId: rawChangeBatch, episodes: [
      { ...episodes[0]!, name: '不能读取被替换的原素材', episode: { ...episodes[0]!.episode, episodeId: randomUUID(), operationId: randomUUID() } },
      differentBinding,
    ] } });
    await resumed.settled(rawChangeBatch);
    const afterRawChange = await new SeriesProductionService(journal, projects).command({ kind: 'status', batchId: rawChangeBatch });
    expect(afterRawChange.episodes).toMatchObject([
      { state: 'failed', notices: [expect.stringContaining(backgrounds[0]!.asset.relativePath)] },
      { state: 'completed', pinnedMediaUnverified: { count: 1, paths: [backgrounds[1]!.asset.relativePath] } },
    ]);
    expect((await readdir(root)).includes('不能读取被替换的原素材.pandastage')).toBe(false);
    expect(await resumed.command({ kind: 'status', batchId })).toEqual(receipt);

  } finally { await rm(root, { recursive: true, force: true }); }
});

it('verifies the effective named recipe, not an overridden default dependency', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-recipe-override-pin-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '配方样例', { name: '配方样例' });
    const relativePath = 'assets/default-effect.svg';
    const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    const asset = { id: randomUUID(), name: '配方原料', kind: 'image' as const, relativePath,
      mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'uncategorized' as const, keywords: [],
      sha256: createHash('sha256').update(bytes).digest('hex') };
    await writeFile(path.join(pilot.projectRoot, relativePath), bytes);
    let project = saveActionRecipe({ ...pilot.project, assets: [asset] }, { name: '带旧素材的原配方', steps: [], ensemble: {
      roles: [{ id: 'a', label: '甲', kind: 'actor' }, { id: 'b', label: '乙', kind: 'actor' }], markers: [],
      steps: [{ id: randomUUID(), kind: 'effect', slot: 'a', offsetMs: 0, durationMs: 200,
        style: 'burst', radius: 30, templateAssetId: asset.id }],
    } });
    project = saveActionRecipe(project, { name: '仅用正式预设', steps: [
      { id: randomUUID(), kind: 'preset', presetId: 'fade-in', offsetMs: 0, durationMs: 200 },
    ] });
    const [legacy, alternative] = project.actionRecipes!;
    const saved = await projects.save(pilot.projectRoot, project);
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: saved.project, revision: 0,
      parentDirectory: root, templateName: '可选择配方', series: { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(),
        version: 1, retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
        slots: [{ id: randomUUID(), label: 'IntroCue', kind: 'recipe', defaultId: legacy!.id, required: true }] },
    });
    await writeFile(path.join(template.projectRoot, relativePath), '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>');
    const batchId = randomUUID();
    const service = new SeriesProductionService(path.join(root, 'journal'), projects);
    await service.command({ kind: 'submit', value: { batchId, parentDirectory: root, templateRoot: template.projectRoot,
      episodes: ['仅覆盖同名', '不覆盖异名'].map((name, index) => ({
        name, episode: { episodeId: randomUUID(), operationId: randomUUID(), productionOrder: index + 1, storyStart: index,
          storyEnd: index + 1, resourceMode: 'frozen' },
        input: { script: '镜头：开始\n时长：2s', allowPartial: true,
          recipeByName: { [index === 0 ? ' introCUE ' : 'otherCue']: alternative!.id } },
      })) } });
    await service.settled(batchId);
    expect((await service.command({ kind: 'status', batchId })).episodes).toMatchObject([
      { state: 'completed' }, { state: 'failed', notices: [expect.stringContaining(relativePath)] },
    ]);
    expect((await readdir(root)).includes('不覆盖异名.pandastage')).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['changed', 'missing', 'missing-video'] as const)('checks staged background files and isolates a %s template asset', async damage => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-named-background-pin-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '背景示例', { name: '背景示例' });
    const [natural, fallback] = await Promise.all(['候选布景', '默认布景'].map(async (name, index) => {
      const bytes = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="${index ? 'blue' : 'red'}"/></svg>`);
      const asset = { id: randomUUID(), name, kind: 'image' as const, relativePath: `assets/backdrop-${index}.svg`,
        mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'background' as const, keywords: [],
        sha256: !index && damage === 'missing' ? undefined : createHash('sha256').update(bytes).digest('hex') };
      await writeFile(path.join(pilot.projectRoot, asset.relativePath), bytes);
      return { asset, bytes };
    }));
    let prepared: typeof pilot.project = { ...pilot.project, assets: [natural!.asset, fallback!.asset] };
    const videoPath = 'assets/scene-video.mp4', videoId = randomUUID();
    if (damage === 'missing-video') {
      // The native layer/closure only needs registered bytes for this copy
      // fixture; no decoding or playback is part of admission.
      const videoBytes = Buffer.from('registered native video bytes');
      await writeFile(path.join(pilot.projectRoot, videoPath), videoBytes);
      const shotService = new ShotService();
      const scene = shotService.create(ProjectSchema.parse({ ...prepared, assets: [...prepared.assets,
        { id: videoId, kind: 'video', name: '表演视频', relativePath: videoPath, mimeType: 'video/mp4', width: 2, height: 2,
          sha256: createHash('sha256').update(videoBytes).digest('hex'),
          videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 2,
            presentationTicks: [0, 1], hasAudio: false } },
      ] }), { name: '模板源镜头', durationMs: 2000 });
      const sourceShot = scene.shots.at(-1)!;
      const { project: withImage, layer } = new LayerService().createFromAsset(scene, sourceShot.id,
        { version: 2, type: 'asset-image', assetId: fallback!.asset.id, position: { x: 960, y: 540 } });
      prepared = shotService.saveShotTemplate(ProjectSchema.parse({ ...withImage, shots: withImage.shots.map(shot => shot.id === sourceShot.id
        ? { ...shot, layers: [{ ...layer, source: { kind: 'video', assetId: videoId } }] } : shot),
      }), sourceShot.id, { name: '带视频的结构' });
    }
    const saved = await projects.save(pilot.projectRoot, prepared);
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: saved.project, revision: 0,
      parentDirectory: root, templateName: '有两个布景', series: {
        seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
        retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
        slots: [{ id: randomUUID(), label: fallback!.asset.name, kind: 'background', defaultId: fallback!.asset.id, required: true }],
      } });
    const episodes = ['选名称', '选名称但原素材已变', '明确覆盖', '按名选可用背景'].map((name, index) => ({
      name, episode: { episodeId: randomUUID(), operationId: randomUUID(), productionOrder: index + 1,
        storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
      input: { allowPartial: true, script: '镜头：实际背景\n时长：2s\n' + (damage === 'missing-video' && index < 2
        ? '模板：带视频的结构' : '背景：' + (index === 3 ? fallback!.asset.name : natural!.asset.name)),
        ...(index === 2 ? { scene: { 1: { background: { kind: 'image' as const, assetId: fallback!.asset.id } } } } : {}) },
    }));
    const batchId = randomUUID();
    const service = new SeriesProductionService(path.join(root, 'journal'), projects);
    const createEpisode = projects.createAt.bind(projects);
    const swapDuringQueue = vi.spyOn(projects, 'createAt').mockImplementation(async (...args) => {
      if (args[1] === episodes[1]!.name) {
        const target = path.join(template.projectRoot, damage === 'missing-video' ? videoPath : natural!.asset.relativePath);
        if (damage === 'changed') await writeFile(target, fallback!.bytes);
        else await rm(target);
      }
      return createEpisode(...args);
    });
    try {
      await service.command({ kind: 'submit', value: { batchId, parentDirectory: root, templateRoot: template.projectRoot, episodes } });
      await service.settled(batchId);
    } finally { swapDuringQueue.mockRestore(); }
    const { episodes: receipts } = await service.command({ kind: 'status', batchId });
    expect(receipts).toMatchObject([
      { state: 'completed' }, { state: 'failed', notices: [expect.stringContaining(damage === 'missing-video' ? videoPath : natural!.asset.relativePath)] },
      { state: 'completed' }, { state: 'completed' },
    ]);
    expect(await readdir(root)).not.toContain(episodes[1]!.name + '.pandastage');
    for (const [index, selected] of [[0, natural!], [2, fallback!], [3, fallback!]] as const) {
      if (index !== 0 && damage !== 'changed')
        expect(receipts[index]!.notices).toContain('已跳过 1 个缺失的目录素材（本集未使用）。');
      const result = await projects.openReadOnly(receipts[index]!.projectRoot!);
      const shot = result.project.shots.find(row => row.name === '实际背景');
      if (index === 0 && damage === 'missing-video') {
        expect(shot?.layers.map(row => row.source)).toContainEqual({ kind: 'video', assetId: videoId });
        expect(await readFile(path.join(result.projectRoot, videoPath), 'utf8')).toBe('registered native video bytes');
      } else {
        expect(shot?.layers.find(row => row.id === shot.backgroundLayerId)?.source).toEqual({ kind: 'asset', assetId: selected.asset.id });
        expect(await readFile(path.join(result.projectRoot, selected.asset.relativePath))).toEqual(selected.bytes);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('checks numbered narration selected by the final plan against frozen bytes without blocking other episodes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-pinned-narration-'));
  const pcm = (amplitude: number) => {
    const samples = 8000, bytes = Buffer.alloc(44 + samples * 2);
    bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36); bytes.writeUInt32LE(samples * 2, 40);
    for (let n = 0; n < samples; n++) bytes.writeInt16LE(Math.round(amplitude * Math.sin(n * Math.PI / 10)), 44 + n * 2);
    return bytes;
  };
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '旁白样片', { name: '旁白样片' });
    const original = pcm(1200);
    const voice = { id: randomUUID(), kind: 'audio' as const, name: '1_旁白', relativePath: 'assets/voice.wav',
      mimeType: 'audio/wav' as const, durationMs: 1000, sha256: createHash('sha256').update(original).digest('hex') };
    await writeFile(path.join(pilot.projectRoot, voice.relativePath), original);
    const saved = await projects.save(pilot.projectRoot, { ...pilot.project, assets: [...pilot.project.assets, voice] });
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: saved.project, revision: 0,
      parentDirectory: root, templateName: '无指定配音槽', series: {
        seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
        retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [],
      } });
    const batchId = randomUUID();
    const episodes = ['原旁白通过', '旁白已换版', '独立无旁白'].map((name, index) => ({
      name, episode: { episodeId: randomUUID(), operationId: randomUUID(), productionOrder: index + 1,
        storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
      input: { allowPartial: true, script: '镜头：本集正片\n时长：2s' + (index === 2 ? '' : '\n对白：\n旁白：开场。') },
    }));
    const create = projects.createAt.bind(projects);
    const replaceBeforeCopy = vi.spyOn(projects, 'createAt').mockImplementation(async (...args) => {
      if (args[1] === episodes[1]!.name) await writeFile(path.join(template.projectRoot, voice.relativePath), pcm(2400));
      return create(...args);
    });
    const worker = new SeriesProductionService(path.join(root, 'journal'), projects);
    try {
      await worker.command({ kind: 'submit', value: { batchId, parentDirectory: root, templateRoot: template.projectRoot, episodes } });
      await worker.settled(batchId);
    } finally { replaceBeforeCopy.mockRestore(); }
    const { episodes: result } = await worker.command({ kind: 'status', batchId });
    expect(result).toMatchObject([{ state: 'completed' },
      { state: 'failed', notices: ['固定素材与登记内容不一致：' + voice.relativePath] }, { state: 'completed' }]);

    const first = await projects.openReadOnly(result[0]!.projectRoot!);
    const audible = first.project.shots.find(row => row.name === '本集正片');
    expect(audible?.audioClips).toContainEqual(expect.objectContaining({ assetId: voice.id }));
    expect(await readFile(path.join(first.projectRoot, voice.relativePath))).toEqual(original);
    // The failed episode can retain its initial template shell, but no
    // generated Scene or provenance can claim that unchecked voice as saved.
    const failed = await projects.openReadOnly(result[1]!.projectRoot!);
    expect(failed.project.shots.some(row => row.name === '本集正片')).toBe(false);
    expect(failed.project.genesisScriptSources ?? []).toHaveLength(0);
    const independent = await projects.openReadOnly(result[2]!.projectRoot!);
    expect(independent.project.shots.find(row => row.name === '本集正片')?.audioClips).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['current', 'legacy-missing', 'legacy-wrong'] as const)(
  'treats retained delivery artwork as required and only recovers the uncreated missing-input episode (%s journal)', async format => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-required-presentation-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '包装样片', { name: '包装样片' });
    const badge = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="red"/></svg>');
    const asset = { id: randomUUID(), kind: 'image' as const, name: '角标', relativePath: 'assets/badge.svg',
      mimeType: 'image/svg+xml' as const, width: 2, height: 2, sha256: createHash('sha256').update(badge).digest('hex'),
      usage: 'prop' as const, keywords: [] };
    const cutId = randomUUID(), presentationId = randomUUID();
    await writeFile(path.join(pilot.projectRoot, asset.relativePath), badge);
    const saved = await projects.save(pilot.projectRoot, saveEditorialSequence({
      ...pilot.project, assets: [...pilot.project.assets, asset],
    }, { id: cutId, name: '有角标的正片', occurrences: [],
      presentations: [{ id: presentationId, name: '横屏包装', width: 1920, height: 1080, fit: 'contain',
        watermark: { assetId: asset.id, opacity: 1, scale: 0.1 } }] }));
    const template = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: saved.project, revision: 0,
      parentDirectory: root, templateName: '交付包装模板', series: {
        seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
        retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [],
      } });
    const templateAsset = path.join(template.projectRoot, asset.relativePath);
    const batchId = randomUUID(), journal = path.join(root, 'journal');
    const worker = new SeriesProductionService(journal, projects);
    const episodes = ['保留已有分集', '缺必要角标的分集', '旧模板号不应重试'].map((name, index) => ({
      name, episode: { episodeId: randomUUID(), operationId: randomUUID(), productionOrder: index + 1,
        storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const,
        ...(index === 2 ? { templateVersionId: randomUUID() } : {}) },
      input: { script: '镜头：本集内容\n时长：2s', allowPartial: true },
    }));
    const value = { batchId, parentDirectory: root, templateRoot: template.projectRoot, episodes };
    const wrongBadge = Buffer.from(badge.toString().replace('fill="red"', 'fill="tan"'));
    const create = projects.createAt.bind(projects);
    const removeBeforeCopy = vi.spyOn(projects, 'createAt').mockImplementation(async (...args) => {
      if (args[1] === episodes[1]!.name) {
        if (format === 'legacy-wrong') await writeFile(templateAsset, wrongBadge);
        else await rm(templateAsset);
      }
      return create(...args);
    });
    try {
      await worker.command({ kind: 'submit', value });
      await worker.settled(batchId);
    } finally { removeBeforeCopy.mockRestore(); }
    const initial = (await worker.command({ kind: 'status', batchId })).episodes;
    expect(initial).toMatchObject([{ state: 'completed' },
      { state: 'failed', notices: [expect.stringContaining(asset.relativePath)] }, { state: 'failed' }]);
    expect(await readdir(root)).not.toContain(episodes[1]!.name + '.pandastage');
    if (format !== 'current') {
      const recordPath = path.join(journal, batchId + '.json');
      const oldRecord = JSON.parse(await readFile(recordPath, 'utf8'));
      if (format === 'legacy-wrong') expect(oldRecord.episodes[1].notices[0]).toContain('固定素材与登记内容不一致');
      delete oldRecord.episodes[1].retryMissingPinnedAsset;
      await writeFile(recordPath, JSON.stringify(oldRecord));
    }
    const completeProject = path.join(initial[0]!.projectRoot!, 'project.json');
    const completedBytes = await readFile(completeProject);
    await writeFile(templateAsset, wrongBadge);
    const wrongRecovery = new SeriesProductionService(journal, projects);
    await wrongRecovery.command({ kind: 'recover', batchId });
    await wrongRecovery.settled(batchId);
    const wrong = (await wrongRecovery.command({ kind: 'status', batchId })).episodes;
    expect(wrong[0]).toEqual(initial[0]);
    expect(wrong[2]).toEqual(initial[2]);
    expect(wrong[1]).toMatchObject({ state: 'failed', notices: [expect.stringContaining('固定素材与登记内容不一致')] });
    expect(await readdir(root)).not.toContain(episodes[1]!.name + '.pandastage');

    // A recognized failure must remain eligible across a separate retry
    // while the exact template is temporarily inaccessible.
    const heldTemplate = template.projectRoot + '.offline';
    await rename(template.projectRoot, heldTemplate);
    try {
      await wrongRecovery.command({ kind: 'recover', batchId });
      await wrongRecovery.settled(batchId);
    } finally { await rename(heldTemplate, template.projectRoot); }
    const offline = (await wrongRecovery.command({ kind: 'status', batchId })).episodes;
    expect(offline[1]).toMatchObject({ state: 'failed', notices: [expect.stringContaining('无法读取模板')] });
    expect(await readdir(root)).not.toContain(episodes[1]!.name + '.pandastage');
    await writeFile(templateAsset, badge);
    const restarted = new SeriesProductionService(journal, projects);
    await restarted.command({ kind: 'submit', value });
    await restarted.settled(batchId);
    expect((await restarted.command({ kind: 'status', batchId })).episodes).toEqual(offline);
    if (format === 'legacy-wrong') {
      // Changing only the batch ID in the workbench retains the per-episode IDs.
      const otherBatch = randomUUID();
      await restarted.command({ kind: 'submit', value: { ...value, batchId: otherBatch, episodes: [{
        ...episodes[1]!, input: { script: '镜头：另一个批次的镜头\n时长：2s', allowPartial: true },
      }] } });
      await restarted.settled(otherBatch);
      const [other] = (await restarted.command({ kind: 'status', batchId: otherBatch })).episodes;
      expect(other?.state).toBe('completed');
      const otherRoot = other!.projectRoot!, otherFile = path.join(otherRoot, 'project.json');
      const before = await readFile(otherFile);
      await restarted.command({ kind: 'recover', batchId });
      await restarted.settled(batchId);
      expect((await projects.openReadOnly(otherRoot)).project.shots.map(shot => shot.name)).toEqual(['另一个批次的镜头']);
      expect(await readFile(otherFile)).toEqual(before);
      const blocked = (await restarted.command({ kind: 'status', batchId })).episodes[1]!;
      expect(blocked).toMatchObject({ state: 'failed', notices: [expect.stringContaining('同名目录')] });
      expect(blocked.projectId).toBeUndefined();
      await rename(otherRoot, otherRoot + '.moved');
    }
    const recreated = vi.spyOn(projects, 'createAt');
    try {
      await restarted.command({ kind: 'recover', batchId });
      await restarted.settled(batchId);
      expect(recreated.mock.calls.map(call => call[1])).toEqual([episodes[1]!.name]);
    } finally { recreated.mockRestore(); }

    const recovered = (await restarted.command({ kind: 'status', batchId })).episodes;
    expect(recovered[0]).toEqual(initial[0]);
    expect(await readFile(completeProject)).toEqual(completedBytes);
    expect(recovered[2]).toEqual(initial[2]);
    expect(recovered[1]).toMatchObject({ state: 'completed', operationId: episodes[1]!.episode.operationId });
    const project = await projects.openReadOnly(recovered[1]!.projectRoot!);
    expect(await readFile(path.join(project.projectRoot, asset.relativePath))).toEqual(badge);
    expect(projectEditorialPresentation(project.project, cutId, presentationId).project.shots.flatMap(shot => shot.layers))
      .toContainEqual(expect.objectContaining({ name: '交付水印', source: { kind: 'asset', assetId: asset.id } }));
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([false, true])('upgrades only explicitly selected unstarted episodes at a batch safe point, with durable per-episode version pins (prior takes: %s)', async existingTakes => {
  const root = await mkdtemp(path.join(tmpdir(), 'series-upgrade-'));
  try {
    const projects = new ProjectService();
    const pilot = await projects.createAt(root, '样例', { name: '样例' });
    const assets = ['navy', 'red'].map((color, index) => {
      const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="' + color + '"/></svg>');
      return { bytes, asset: { id: randomUUID(), kind: 'image' as const, name: '布景 ' + index, relativePath: 'assets/backdrop-' + index + '.svg',
        mimeType: 'image/svg+xml', width: 1, height: 1, usage: 'background' as const, keywords: [],
        sha256: createHash('sha256').update(bytes).digest('hex') } };
    });
    for (const { asset, bytes } of assets) await writeFile(path.join(pilot.projectRoot, asset.relativePath), bytes);
    const project = (await projects.save(pilot.projectRoot, { ...pilot.project, assets: assets.map(row => row.asset) })).project;
    const slot = { id: randomUUID(), label: '制作布景', kind: 'background' as const, defaultId: assets[0]!.asset.id, required: true };
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1, slots: [slot],
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true } };
    const latest = { ...series, versionId: randomUUID(), version: 2, slots: [{ ...slot, defaultId: assets[1]!.asset.id }] };
    const save = (name: string, spec: typeof series) => projects.saveAsTemplate({ projectRoot: pilot.projectRoot,
      project, revision: 0, parentDirectory: root, templateName: name, series: spec });
    const original = await save('原版', series);
    const target = await save('新版', latest);
    // Version 3 deliberately keeps the exact original slot and asset IDs but
    // changes the source bytes. ID-only comparison would miss the change.
    const changedBytes = assets[1]!.bytes;
    await writeFile(path.join(pilot.projectRoot, assets[0]!.asset.relativePath), changedBytes);
    const changedProject = (await projects.save(pilot.projectRoot, { ...project, assets: project.assets.map(asset =>
      asset.id === assets[0]!.asset.id ? { ...asset, sha256: createHash('sha256').update(changedBytes).digest('hex') } : asset) })).project;
    const sameIdSpec = { ...series, version: 3, versionId: randomUUID() };
    const sameIdTemplate = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: changedProject,
      revision: 0, parentDirectory: root, templateName: '同 ID 新版', series: sameIdSpec });
    const batchId = randomUUID(), journal = path.join(root, 'journal');
    const episodes = Array.from({ length: 3 }, (_, index) => ({
      name: '升级用 ' + (index + 1), episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
        productionOrder: index + 1, storyStart: index, storyEnd: index + 1, resourceMode: 'frozen' as const },
      input: { script: '镜头：镜头 ' + (index + 1) + '\n时长：2s\n背景：制作布景', allowPartial: true },
    }));
    const service = new SeriesProductionService(journal, projects);
    let release!: () => void, started!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const create = projects.createAt.bind(projects);
    const spy = vi.spyOn(projects, 'createAt').mockImplementation(async (...args) => {
      if (args[1] === episodes[0]!.name) { started(); await hold; }
      return create(...args);
    });
    try {
      await service.command({ kind: 'submit', value: { batchId, parentDirectory: root, templateRoot: original.projectRoot, episodes } });
      await entered;
      const base = { kind: 'preview-template-upgrade' as const, batchId, templateRoot: target.projectRoot, expectedVersionId: latest.versionId };
      const before = await readFile(path.join(journal, batchId + '.json'));
      const all = await service.command({ ...base, scope: { kind: 'all-unstarted' } });
      expect(all.templateUpgrade?.rows.map(row => [row.episodeId, row.disposition])).toEqual(episodes.slice(1).map(row => [row.episode.episodeId, 'eligible']));
      const inProgress = await service.command({ ...base, scope: { kind: 'selected', episodeIds: [episodes[0]!.episode.episodeId] } });
      expect(inProgress.templateUpgrade?.rows[0]).toMatchObject({ disposition: 'read-only', oldBindings: { [slot.id]: assets[0]!.asset.id },
        proposedBindings: { [slot.id]: assets[1]!.asset.id } });
      const sameId = await service.command({ ...base, templateRoot: sameIdTemplate.projectRoot, expectedVersionId: sameIdSpec.versionId,
        scope: { kind: 'selected', episodeIds: [episodes[0]!.episode.episodeId] } });
      const comparison = sameId.templateUpgrade?.rows[0]?.slotComparisons[0];
      expect(comparison).toMatchObject({ slotId: slot.id, label: slot.label, status: 'changed',
        original: { resourceId: assets[0]!.asset.id, media: 'verified' },
        proposed: { resourceId: assets[0]!.asset.id, media: 'verified' } });
      expect(comparison?.original?.mediaDigest).not.toBe(comparison?.proposed?.mediaDigest);
      expect(await readFile(path.join(journal, batchId + '.json'))).toEqual(before);
      const chosen = { ...base, scope: { kind: 'selected' as const, episodeIds: [episodes[1]!.episode.episodeId] } };
      const assetPath = path.join(target.projectRoot, assets[1]!.asset.relativePath);
      await rename(assetPath, assetPath + '.missing');
      try {
        const blocked = await service.command(chosen);
        expect(blocked.templateUpgrade?.rows[0]).toMatchObject({ disposition: 'blocked', notices: [expect.stringContaining(assets[1]!.asset.relativePath)] });
      } finally { await rename(assetPath + '.missing', assetPath); }
      expect(await readFile(path.join(journal, batchId + '.json'))).toEqual(before);
      const proposal = await service.command(chosen);
      const apply = service.command({ ...chosen, kind: 'apply-template-upgrade', token: proposal.templateUpgrade!.token });
      release();
      const upgraded = await apply;
      expect(upgraded.episodes.map(row => row.templateVersionId)).toEqual([series.versionId, latest.versionId, series.versionId]);
      await service.settled(batchId);
      const restarted = new SeriesProductionService(journal, projects);
      const result = await restarted.command({ kind: 'status', batchId });
      expect(result.episodes.map(row => [row.state, row.templateVersionId])).toEqual([
        ['completed', series.versionId], ['completed', latest.versionId], ['completed', series.versionId],
      ]);
      for (const [index, row] of result.episodes.entries()) {
        const saved = (await projects.openReadOnly(row.projectRoot!)).project;
        expect(saved.seriesTemplate?.resolved?.[slot.id]).toBe(assets[index === 1 ? 1 : 0]!.asset.id);
        expect(saved.seriesTemplate?.spec.versionId).toBe(row.templateVersionId);
      }
      const originalEpisode = result.episodes[0]!, originalRoot = originalEpisode.projectRoot!;
      const savedOriginal = (await projects.openReadOnly(originalRoot)).project;
      // Formal background layer remains locked; only explicit ordinary
      // layer instances are eligible for the independent comparison.
      const staged = new LayerService().createFromAsset(savedOriginal, savedOriginal.shots.at(-1)!.id, {
        version: 2, type: 'asset-image', assetId: assets[0]!.asset.id, position: { x: 400, y: 300 },
      });
      const stagedShotId = savedOriginal.shots.at(-1)!.id;
      let prepared = staged.project;
      if (existingTakes) {
        const forked = editShotTake(prepared, stagedShotId, { kind: 'fork', name: '新版素材方案' });
        prepared = preserveShotTakes(forked, { ...forked, shots: forked.shots.map(shot => shot.id !== stagedShotId ? shot : {
          ...shot, layers: shot.layers.map(layer => layer.id === staged.layer.id ? { ...layer, x: layer.x + 17 } : layer),
        }) });
        const another = editShotTake(prepared, stagedShotId, { kind: 'fork', name: '当前手修' });
        prepared = preserveShotTakes(another, { ...another, shots: another.shots.map(shot => shot.id !== stagedShotId ? shot : {
          ...shot, layers: shot.layers.map(layer => layer.id === staged.layer.id ? { ...layer, y: layer.y + 11 } : layer),
        }) });
      }
      await projects.save(originalRoot, prepared);
      const originalBytes = await readFile(path.join(originalRoot, 'project.json'));
      const journalBytes = await readFile(path.join(journal, batchId + '.json'));
      // Version 4 explicitly approves an image never present in any episode.
      const actualBytes = Buffer.from(encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.from([0, 255, 0, 255]) }));
      const freshAsset = { ...assets[1]!.asset, id: randomUUID(), relativePath: 'assets/newly-approved.png',
        mimeType: 'image/png' as const, sha256: createHash('sha256').update(actualBytes).digest('hex') };
      await writeFile(path.join(pilot.projectRoot, freshAsset.relativePath), actualBytes);
      const freshProject = (await projects.save(pilot.projectRoot, { ...changedProject, assets: [...changedProject.assets, freshAsset] })).project;
      const freshSpec = { ...series, version: 4, versionId: randomUUID(), slots: [{ ...slot, defaultId: freshAsset.id }] };
      const freshTemplate = await projects.saveAsTemplate({ projectRoot: pilot.projectRoot, project: freshProject,
        revision: 0, parentDirectory: root, templateName: '真新增版', series: freshSpec });
      const freshBase = { ...base, templateRoot: freshTemplate.projectRoot, expectedVersionId: freshSpec.versionId,
        scope: { kind: 'selected' as const, episodeIds: [originalEpisode.episodeId] } };
      // A foreign template may contain explicit current-version restrictions.
      // Preserve that restriction rather than treating verified bytes as permission.
      const freshManifest = path.join(freshTemplate.projectRoot, 'project.json');
      const freshManifestBytes = await readFile(freshManifest);
      const restricted = recordPartSourceEvidence(freshTemplate.project, freshAsset.id, freshAsset.sha256,
        { use: 'project-use', decision: 'restricted', basis: 'fixture restriction' });
      await writeFile(freshManifest, JSON.stringify(restricted));
      try {
        const noPermission = (await restarted.command(freshBase)).templateUpgrade!.rows[0]!;
        expect(noPermission.comparisonTargets).toBeUndefined();
      } finally { await writeFile(freshManifest, freshManifestBytes); }
      const freshPreview = (await restarted.command(freshBase)).templateUpgrade!;
      const freshRow = freshPreview.rows[0]!;
      const freshScene = freshRow.comparisonTargets![0]!;
      expect(freshScene.newAssetId).toBe(freshAsset.id);
      const freshRequest = { kind: 'copy-template-scene' as const, batchId, episodeId: originalEpisode.episodeId,
        templateRoot: freshTemplate.projectRoot, expectedVersionId: freshSpec.versionId, slotId: freshScene.slotId, shotId: freshScene.shotId,
        layerId: freshScene.layerId, oldAssetId: freshScene.oldAssetId, newAssetId: freshScene.newAssetId,
        expectedSavedDigest: freshRow.savedDigest!, expectedTargetSignature: freshPreview.targetSignature, candidateName: '新增素材比较' };
      const freshMedia = path.join(freshTemplate.projectRoot, freshAsset.relativePath);
      await rename(freshMedia, freshMedia + '.missing');
      try {
        const unavailable = (await restarted.command(freshBase)).templateUpgrade!.rows[0]!;
        expect(unavailable.comparisonTargets).toBeUndefined();
        expect(unavailable.slotComparisons[0]?.proposed?.media).toBe('unknown');
        await expect(restarted.command(freshRequest)).rejects.toThrow('重新预览');
      } finally { await rename(freshMedia + '.missing', freshMedia); }
      const otherBefore = await Promise.all(result.episodes.slice(1).map(row => readFile(path.join(row.projectRoot!, 'project.json'))));
      let freshCopy;
      if (existingTakes) {
        // The isolated copy itself succeeds first, then the real composite
        // image-import save loses acknowledgement. Reconcile the recorded
        // candidate, never create another destination.
        const writer = ProjectFileSystemService.prototype.writeProjectFileAtomically;
        let count = 0;
        let copyLostRead: ReturnType<typeof vi.spyOn> | undefined;
        const copyLostWrite = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically')
          .mockImplementation(async function (this: ProjectFileSystemService, ...args) {
            await writer.call(this, ...args);
            if (++count === 2) {
              copyLostRead = vi.spyOn(ProjectFileSystemService.prototype, 'readProjectFile')
                .mockRejectedValueOnce(new Error('lost candidate post-write read'));
              throw new Error('lost candidate save acknowledgement');
            }
          });
        let pendingCopy: Awaited<ReturnType<typeof restarted.command>>;
        try { pendingCopy = await restarted.command(freshRequest); }
        finally { copyLostWrite.mockRestore(); copyLostRead?.mockRestore(); }
        expect(pendingCopy.templateSceneImportCheck?.status).toBe('unknown');
        const operation = pendingCopy.pendingTemplateSceneImports![0]!;
        expect(await realpath(operation.destination)).toBe(await realpath(path.join(root, '新增素材比较.pandastage')));
        const copiedBytes = await readFile(path.join(operation.destination, 'project.json'));
        const copiedFiles = await readdir(path.join(operation.destination, 'assets'));
        const resumedCopy = new SeriesProductionService(journal, projects);
        expect((await resumedCopy.command(freshRequest)).templateSceneImportCheck).toMatchObject({ operationId: operation.operationId, status: 'unknown' });
        const checked = await resumedCopy.command({ kind: 'check-template-scene-import', batchId, operationId: operation.operationId });
        expect(checked.templateSceneImportCheck?.status).toBe('committed');
        expect(checked.pendingTemplateSceneImports).toBeUndefined();
        expect(await readFile(path.join(operation.destination, 'project.json'))).toEqual(copiedBytes);
        expect(await readdir(path.join(operation.destination, 'assets'))).toEqual(copiedFiles);
        freshCopy = checked.templateSceneCopy!;
      } else freshCopy = (await restarted.command(freshRequest)).templateSceneCopy!;
      const playable = (await projects.openReadOnly(freshCopy.candidateProjectRoot)).project;
      const freshLayer = playable.shots.find(shot => shot.id === freshScene.shotId)!.layers.find(layer => layer.id === freshScene.layerId)!;
      expect(freshLayer.source.kind).toBe('asset');
      const copiedAsset = playable.assets.find(asset => freshLayer.source.kind === 'asset' && asset.id === freshLayer.source.assetId)!;
      expect(copiedAsset.sha256).toBe(freshAsset.sha256);
      expect(copiedAsset.kind === 'image' && copiedAsset.importedImageOrigin?.version).toBe(freshAsset.sha256);
      expect(await readFile(path.join(freshCopy.candidateProjectRoot, copiedAsset.relativePath))).toEqual(actualBytes);
      expect(await readFile(path.join(originalRoot, 'project.json'))).toEqual(originalBytes);
      const { candidateName: _freshCandidate, ...newSelection } = freshRequest;
      void _freshCandidate;
      const newAdoptionRequest = { ...newSelection, kind: 'adopt-template-scene' as const };
      // Exercise a real composite importer uncertainty: its native project
      // writer loses the acknowledgement, then the first disk read fails.
      // The uncommitted case must reconcile owned copies before another import.
      const realWriter = ProjectFileSystemService.prototype.writeProjectFileAtomically;
      const originalAssetFiles = await readdir(path.join(originalRoot, 'assets'));
      let lostRead: ReturnType<typeof vi.spyOn> | undefined;
      const lostWrite = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically')
        .mockImplementationOnce(async function (this: ProjectFileSystemService, ...args) {
          if (existingTakes) await realWriter.call(this, ...args);
          lostRead = vi.spyOn(ProjectFileSystemService.prototype, 'readProjectFile')
            .mockRejectedValueOnce(new Error('lost post-write read'));
          throw new Error('lost native save acknowledgement');
        });
      let uncertain: Awaited<ReturnType<typeof restarted.command>>;
      try { uncertain = await restarted.command(newAdoptionRequest); }
      finally { lostWrite.mockRestore(); lostRead?.mockRestore(); }
      expect(uncertain.templateSceneImportCheck?.status).toBe('unknown');
      const pending = uncertain.pendingTemplateSceneImports![0]!;
      expect(pending).toMatchObject({ episodeId: originalEpisode.episodeId, kind: 'adopt-template-scene' });
      expect(await realpath(pending.destination)).toBe(await realpath(originalRoot));
      const beforeQuery = await readFile(path.join(originalRoot, 'project.json'));
      const unresolvedFiles = await readdir(path.join(originalRoot, 'assets'));
      expect(unresolvedFiles.length).toBe(originalAssetFiles.length + 1);
      const resumed = new SeriesProductionService(journal, projects);
      // Both a duplicate and a changed request stay query-only even after restart.
      expect((await resumed.command(newAdoptionRequest)).templateSceneImportCheck).toMatchObject({ operationId: pending.operationId, status: 'unknown' });
      expect((await resumed.command({ ...freshRequest, candidateName: '不得重复复制' })).templateSceneImportCheck).toMatchObject({ operationId: pending.operationId, status: 'unknown' });
      expect(await readFile(path.join(originalRoot, 'project.json'))).toEqual(beforeQuery);
      expect(await readdir(path.join(originalRoot, 'assets'))).toEqual(unresolvedFiles);
      expect((await resumed.command({ kind: 'status', batchId })).pendingTemplateSceneImports).toEqual([pending]);
      const query = { kind: 'check-template-scene-import' as const, batchId, operationId: pending.operationId };
      const recovered = await resumed.command(query);
      let newAdoption;
      if (existingTakes) {
        expect(recovered.templateSceneImportCheck?.status).toBe('committed');
        expect(await readdir(path.join(originalRoot, 'assets'))).toEqual(unresolvedFiles);
        newAdoption = recovered.templateSceneAdoption!;
      } else {
        expect(recovered.templateSceneImportCheck?.status).toBe('unknown'); // lost in-memory ownership on restart
        // A changed copy is no longer attributable to the operation. Native
        // reconciliation must preserve it and keep the intent non-replayable.
        const residue = path.join(originalRoot, 'assets', unresolvedFiles.find(name => !originalAssetFiles.includes(name))!);
        const externalBytes = Buffer.from('independent local bytes');
        await writeFile(residue, externalBytes);
        const preserved = await restarted.command(query);
        expect(preserved.templateSceneImportCheck?.status).toBe('unknown');
        expect(await readFile(residue)).toEqual(externalBytes);
        expect((await restarted.command(newAdoptionRequest)).templateSceneImportCheck?.status).toBe('unknown');
        // The fixture owner explicitly removes the preserved file, then the
        // original native recovery can prove there is no remaining owned copy.
        await rm(residue);
        const settled = await restarted.command(query);
        expect(settled.templateSceneImportCheck?.status).toBe('not-committed');
        expect(await readdir(path.join(originalRoot, 'assets'))).toEqual(originalAssetFiles);
        expect(await readFile(path.join(originalRoot, 'project.json'))).toEqual(originalBytes);
        newAdoption = (await restarted.command(newAdoptionRequest)).templateSceneAdoption!;
      }
      expect((await restarted.command({ kind: 'status', batchId })).pendingTemplateSceneImports).toBeUndefined();
      const newSave = (await projects.openReadOnly(originalRoot)).project;
      const newLayer = newSave.shots.find(shot => shot.id === freshScene.shotId)!.layers.find(layer => layer.id === freshScene.layerId)!;
      const newMedia = newSave.assets.find(asset => newLayer.source.kind === 'asset' && asset.id === newLayer.source.assetId)!;
      expect(newMedia.sha256).toBe(freshAsset.sha256);
      expect(await readFile(path.join(originalRoot, newMedia.relativePath))).toEqual(actualBytes);
      expect(editShotTake(newSave, freshScene.shotId, { kind: 'switch', takeId: newAdoption.originalTakeId }).shots)
        .toEqual(prepared.shots);
      expect(await Promise.all(result.episodes.slice(1).map(row => readFile(path.join(row.projectRoot!, 'project.json'))))).toEqual(otherBefore);
      // Restore the manifest to exercise the older enrolled-image flow separately.
      await writeFile(path.join(originalRoot, 'project.json'), originalBytes);
      await rm(path.join(originalRoot, newMedia.relativePath));

      const scenePreview = await restarted.command({ ...base, scope: { kind: 'selected', episodeIds: [originalEpisode.episodeId] } });
      const selectedScene = scenePreview.templateUpgrade!.rows[0]!;
      const scene = selectedScene.comparisonTargets![0]!;
      expect(scene).toMatchObject({ oldAssetId: assets[0]!.asset.id, newAssetId: assets[1]!.asset.id });
      const copyRequest = { kind: 'copy-template-scene' as const, batchId, episodeId: originalEpisode.episodeId,
        templateRoot: target.projectRoot, expectedVersionId: latest.versionId, slotId: scene.slotId, shotId: scene.shotId,
        layerId: scene.layerId, oldAssetId: scene.oldAssetId, newAssetId: scene.newAssetId, expectedSavedDigest: selectedScene.savedDigest!,
        expectedTargetSignature: scenePreview.templateUpgrade!.targetSignature, candidateName: '独立比较' };
      await expect(restarted.command({ ...copyRequest, expectedSavedDigest: '0'.repeat(64) })).rejects.toThrow('版本已变化');
      const templateManifest = path.join(target.projectRoot, 'project.json');
      const templateManifestBytes = await readFile(templateManifest);
      try {
        const metadataChanged = JSON.parse(templateManifestBytes.toString());
        metadataChanged.seriesTemplate.spec.slots[0].label = '同版本新确认';
        await writeFile(templateManifest, JSON.stringify(metadataChanged));
        await expect(restarted.command(copyRequest)).rejects.toThrow('新版模板内容已变化');
        expect(await readFile(path.join(originalRoot, 'project.json'))).toEqual(originalBytes);
        expect(await readFile(path.join(journal, batchId + '.json'))).toEqual(journalBytes);
      } finally { await writeFile(templateManifest, templateManifestBytes); }
      await expect(restarted.command({ ...copyRequest, newAssetId: scene.oldAssetId })).rejects.toThrow('重新预览');
      // The canonical-path fix must not loosen source-byte verification at
      // commit. Change only formatting once the candidate reaches its writer.
      const originalWriter = ProjectFileSystemService.prototype.writeProjectFileAtomically;
      const race = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically')
        .mockImplementationOnce(async function (this: ProjectFileSystemService, ...args) {
          await writeFile(path.join(originalRoot, 'project.json'), Buffer.concat([originalBytes, Buffer.from('\n')]));
          return originalWriter.call(this, ...args);
        });
      try {
        await expect(restarted.command(copyRequest)).rejects.toMatchObject({
          cause: { cause: { message: '原分集在复制期间变化，未确认候选。' } },
        });
        expect(race).toHaveBeenCalledTimes(1);
        expect(await readdir(root)).not.toContain('独立比较.pandastage');
        expect(await readFile(path.join(journal, batchId + '.json'))).toEqual(journalBytes);
      } finally {
        race.mockRestore();
        await writeFile(path.join(originalRoot, 'project.json'), originalBytes);
      }
      const copied = (await restarted.command(copyRequest)).templateSceneCopy!;
      expect(copied).toMatchObject({ originalWritten: false, qualification: 'isolated-editable-scene-not-rendered' });
      const independent = (await projects.openReadOnly(copied.candidateProjectRoot)).project;
      const baseline = (await projects.openReadOnly(originalRoot)).project;
      expect(independent.id).not.toBe(baseline.id);
      expect(independent.shots.find(shot => shot.id === scene.shotId)?.layers.find(layer => layer.id === scene.layerId)?.source)
        .toEqual({ kind: 'asset', assetId: assets[1]!.asset.id });
      expect(independent.shots.find(shot => shot.id === scene.shotId)?.audioClips).toEqual(baseline.shots.find(shot => shot.id === scene.shotId)?.audioClips);
      expect(await readFile(path.join(originalRoot, 'project.json'))).toEqual(originalBytes);
      expect(await readFile(path.join(journal, batchId + '.json'))).toEqual(journalBytes);
      await expect(restarted.command(copyRequest)).rejects.toThrow();
      const { candidateName: _candidateName, ...selection } = copyRequest;
      void _candidateName;
      const adoptRequest = { ...selection, kind: 'adopt-template-scene' as const };
      await expect(restarted.command({ ...adoptRequest, expectedSavedDigest: '0'.repeat(64) })).rejects.toThrow('版本已变化');
      const final = editShotApproval(baseline, scene.shotId, 'finalize');
      await projects.save(originalRoot, final);
      const finalized = (await restarted.command({ ...base, scope: { kind: 'selected', episodeIds: [originalEpisode.episodeId] } })).templateUpgrade!;
      await expect(restarted.command({ ...adoptRequest, expectedSavedDigest: finalized.rows[0]!.savedDigest! })).rejects.toThrow('已定稿');
      // Restore exact original snapshot to continue the fixture's separate adoption branch.
      await writeFile(path.join(originalRoot, 'project.json'), originalBytes);
      const adopted = (await restarted.command(adoptRequest)).templateSceneAdoption!;
      expect(adopted).toMatchObject({ projectId: baseline.id, originalWritten: true, originalSavedDigest: selectedScene.savedDigest });
      expect(adopted.savedDigest).not.toBe(adopted.originalSavedDigest);
      const current = (await projects.openReadOnly(originalRoot)).project;
      expect(current.seriesTemplate).toEqual(baseline.seriesTemplate);
      expect(current.shots.find(shot => shot.id === scene.shotId)?.layers.find(layer => layer.id === scene.layerId)?.source)
        .toEqual({ kind: 'asset', assetId: assets[1]!.asset.id });
      expect(current.shots.filter(shot => shot.id !== scene.shotId)).toEqual(baseline.shots.filter(shot => shot.id !== scene.shotId));
      expect(current.shotTakes?.find(set => set.shotId === scene.shotId)?.activeId).toBe(adopted.adoptedTakeId);
      if (existingTakes) {
        const beforeTakes = baseline.shotTakes!.find(set => set.shotId === scene.shotId)!;
        expect(adopted.originalTakeId).toBe(beforeTakes.activeId);
        expect(adopted.originalTakeId).not.toBe(beforeTakes.takes[0]!.id);
        const newSet = current.shotTakes!.find(set => set.shotId === scene.shotId)!;
        expect(newSet.takes).toHaveLength(beforeTakes.takes.length + 1);
        expect(newSet.takes.find(take => take.id === adopted.adoptedTakeId)?.name).toBe('新版素材方案 2');
        for (const take of beforeTakes.takes) {
          const beforeShot = editShotTake(baseline, scene.shotId, { kind: 'switch', takeId: take.id }).shots.find(shot => shot.id === scene.shotId);
          expect(editShotTake(current, scene.shotId, { kind: 'switch', takeId: take.id }).shots.find(shot => shot.id === scene.shotId)).toEqual(beforeShot);
          if (take.id !== beforeTakes.activeId)
            expect(editShotTake(independent, scene.shotId, { kind: 'switch', takeId: take.id }).shots.find(shot => shot.id === scene.shotId)).toEqual(beforeShot);
        }
      }
      const restored = editShotTake(current, scene.shotId, { kind: 'switch', takeId: adopted.originalTakeId });
      expect(restored.shots.find(shot => shot.id === scene.shotId)).toEqual(baseline.shots.find(shot => shot.id === scene.shotId));
      expect(await readFile(path.join(journal, batchId + '.json'))).toEqual(journalBytes);
      await expect(restarted.command(adoptRequest)).rejects.toThrow('版本已变化');
      const review = await restarted.command({ kind: 'review-cuts', batchId });
      expect(review.review?.episodes.every(row => row.cut?.kind === 'editable-rough-cut')).toBe(true);
      await expect(restarted.command({ ...chosen, kind: 'apply-template-upgrade', token: proposal.templateUpgrade!.token })).rejects.toThrow('重新预览');
    } finally { release(); await service.settled(batchId); spy.mockRestore(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
