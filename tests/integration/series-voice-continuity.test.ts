import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CharacterService, DialogueService, LayerService, ProjectSchema } from '../../src/domain';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { applyDialogueVoiceSplice, revertDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopSeriesCommandSchema, WorkbenchPerformanceCommandSchema } from '../../src/shared/desktop-automation-series-api';
import { buildProject, IDS } from '../unit/domain/testProject';

function wave(seed: number) {
  const bytes = Buffer.alloc(44 + 24_000 * 2);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24); bytes.writeUInt32LE(48_000, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < 24_000; i++) {
    const sourceWindow = i >= 4_800 && i < 14_400;
    bytes.writeInt16LE(sourceWindow ? i % seed * 33 - 1_000 : 14_000, 44 + i * 2);
  }
  return bytes;
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every(command => spawnSync(command, ['-version']).status === 0);
const audio = new FFmpegAdapter();
function pcm(bytes: Uint8Array) {
  const file = Buffer.from(bytes);
  expect(file.toString('ascii', 0, 4)).toBe('RIFF');
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    if (file.toString('ascii', at, at + 4) === 'data') return file.subarray(at + 8, at + 8 + size);
    at += 8 + size + size % 2;
  }
  throw Error('Clipped WAV has no PCM data.');
}

it.skipIf(!hasFfmpeg)('recovers scoped local voice approvals across sessions, refuses reused names and expiry, and preserves historic native audio', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'panda-series-voice-'));
  try {
    const projects = new ProjectService();
    const voices = new DialogueService();
    const secondAppearance = randomUUID();
    async function episode(episodeId: string, order: number, captions: string[]) {
      const root = path.join(parent, `${episodeId}.pandastage`);
      const created = await projects.create(root, { name: episodeId });
      let project = ProjectSchema.parse({ ...buildProject(), id: created.project.id, name: episodeId });
      if (episodeId === 'ep3') project = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => {
        const speaker = shot.layers.find(layer => layer.id === IDS.layerChar)!;
        return { ...shot, layers: [...shot.layers, { ...speaker, id: secondAppearance, name: '双胞胎出场', zIndex: 100 }] };
      }) });
      const recordings = captions.map((_, index) => ({ id: randomUUID(), bytes: wave(31 + index),
        relativePath: `assets/take-${index}.wav` }));
      for (const recording of recordings) await writeFile(path.join(root, recording.relativePath), recording.bytes);
      project = ProjectSchema.parse({ ...project, assets: [...project.assets, ...recordings.map(recording => ({
        id: recording.id, kind: 'audio', relativePath: recording.relativePath, sha256: sha(recording.bytes),
        durationMs: 1_000, mimeType: 'audio/wav', name: '同名老板录音',
      }))] });
      for (const [index, text] of captions.entries()) {
        project = voices.create(project, { shotId: IDS.shot, characterId: IDS.character, text, pointTimeMs: 100 + index * 600 });
        const dialogueId = project.shots[0]!.dialogues.at(-1)!.id;
        if (episodeId === 'ep3') project = voices.update(project, { shotId: IDS.shot, dialogueId,
          speakerLayerId: index === 0 ? secondAppearance : IDS.layerChar });
        project = voices.setTiming(project, { shotId: IDS.shot, dialogueId, startMs: 100 + index * 600, endMs: (episodeId === 'ep2' ? 400 : 500) + index * 600 });
        project = voices.bindAudio(project, { shotId: IDS.shot, dialogueId, assetId: recordings[index]!.id, sourceStartMs: 200, sourceEndMs: 600 });
      }
      await projects.save(root, project);
      const story = { start: order * 100, end: order * 100 + 100 };
      const scope = { projectRoot: root, episodeId, projectId: project.id, openInstanceId: order, revision: 1 };
      return { root, project, scope, recordings, episode: { episodeId, projectRoot: root, projectId: project.id,
        productionOrder: order, story, label: episodeId },
        selections: project.shots[0]!.dialogues.map(row => ({ shotId: IDS.shot, dialogueId: row.id, label: row.text })) };
    }
    const first = await episode('ep1', 1, ['放下！', '对不起']);
    const second = await episode('ep2', 2, ['放下！']);
    const third = await episode('ep3', 3, ['放下！', '另一句']);
    const files = await Promise.all([first, second, third].map(row => readFile(path.join(row.root, 'project.json'))));
    let active = first;
    let duringAudition: (() => Promise<void>) | undefined;
    const session = () => createDesktopAutomationSeries({ userData: path.join(parent, 'app'), projectService: projects,
      voiceAuditionRenderer: { renderObservationSoundtrack: async (...args) => {
        await audio.renderObservationSoundtrack(...args);
        await duringAudition?.();
      } },
      readLiveOpeningSnapshot: root => root === active.root ? { project: active.project, openInstanceId: active.scope.openInstanceId,
        revision: active.scope.revision, dirty: false } : null });
    let run = session();
    const base = { name: 'series.continuity', seriesId: 'muse' };
    const agent = (raw: Record<string, unknown>) => run(DesktopSeriesCommandSchema.parse({ ...base, ...raw }));
    const studio = (raw: Record<string, unknown>, scope = active.scope) => run(
      WorkbenchPerformanceCommandSchema.parse({ ...base, episodeId: scope.episodeId, ...raw }), scope);
    const data = async (promise: ReturnType<typeof run>) => {
      const result = await promise;
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    for (const row of [first, second, third]) {
      await data(agent({ action: 'link-episode', episode: row.episode }));
      await data(agent({ action: 'bind', binding: { kind: 'character', episodeId: row.episode.episodeId,
        identityId: 'boss', label: '老板', objectId: IDS.character } }));
    }
    const review = await data(studio({ action: 'voice-review', identityId: 'boss', samples: first.selections }));
    // A prospective configuration change cannot relabel the already-bound
    // recording as a new original voice approval.
    const actors = new CharacterService();
    let prospective = actors.createVoiceProfile(first.project, IDS.character,
      { name: '新声音', locale: 'zh-CN', rate: 1.2, pitch: 0 });
    prospective = actors.setDefaultVoiceProfile(prospective, IDS.character, prospective.voiceProfiles.at(-1)!.id);
    await projects.save(first.root, prospective);
    expect(await agent({ action: 'voice-review', episodeId: 'ep1', identityId: 'boss', samples: first.selections }))
      .toMatchObject({ ok: false });
    await writeFile(path.join(first.root, 'project.json'), files[0]!);
    const approval = { action: 'voice-approve', recordId: 'original', identityId: 'boss', kind: 'original', version: 'v1',
      conditions: { kind: 'series', story: { start: 100, end: 400 } }, pronunciation: '“放”用短促四声',
      speechHabits: '先喊话，低声认错', director: '导演甲', reason: '确认老板原声', samples: first.selections };
    expect(await agent({ ...approval, episodeId: 'ep1', expectedVersion: '0'.repeat(64) })).toMatchObject({ ok: false });
    await data(studio({ ...approval, expectedVersion: review.versionHash }));
    await data(agent({ ...approval, recordId: 'trial', episodeId: 'ep1', kind: 'temporary', director: '导演乙',
      conditions: { kind: 'episode', episodeId: 'ep2', story: { start: 205, end: 215 } }, expectedVersion: review.versionHash }));

    // The persisted Shot schema rejects editorial fields. Even if a future
    // owner supplies derived occurrences, this boundary must still refuse them.
    for (const changedClock of [{ playbackRate: 2 }, { reverse: true }, { sourceEndMs: 450 }]) {
      const unsupported = createDesktopAutomationSeries({ userData: path.join(parent, 'app'), projectService: {
        openReadOnly: async root => {
          const document = await projects.openReadOnly(root);
          return root !== first.root ? document : { ...document, project: { ...document.project,
            shots: document.project.shots.map(shot => ({ ...shot,
              audioClips: shot.audioClips.map(clip => ({ ...clip, ...changedClock })) })) } };
        },
      } });
      expect(await unsupported(DesktopSeriesCommandSchema.parse({ ...base, action: 'voice-review', episodeId: 'ep1',
        identityId: 'boss', samples: first.selections }))).toMatchObject({ ok: false });
    }

    run = session(); active = second;
    const listing = { action: 'voice-list', episodeId: 'ep2', identityId: 'boss' };
    expect(await data(studio(listing))).toEqual(await data(agent(listing)));
    expect(await data(studio(listing))).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({
      recordId: 'original', version: 'v1', director: '导演甲', speechHabits: '先喊话，低声认错', pins: [
        expect.objectContaining({ dialogueText: '放下！', sourceStartMs: 200, sourceEndMs: 600 }),
        expect.objectContaining({ dialogueText: '对不起', sourceStartMs: 200, sourceEndMs: 600 }),
      ],
    })]) });
    const { shotId, dialogueId } = second.selections[0]!;
    const resolve = { action: 'voice-resolve', episodeId: 'ep2', recordId: 'trial', shotId, dialogueId, storyTime: 207, sampleIndex: 0 };
    expect(await data(studio(resolve))).toEqual(await data(agent(resolve)));
    expect(await data(studio(resolve))).toMatchObject({ affectsSavedProjects: false, recommendation: {
      sameText: true, targetStartMs: 100, targetEndMs: 400, auditionSourceEndMs: 500, durationDeltaMs: 100,
      targetRecording: expect.objectContaining({ assetHash: sha(second.recordings[0]!.bytes) }), sourceProjectId: first.project.id,
      source: { assetHash: sha(first.recordings[0]!.bytes) } } });
    expect(await agent({ ...resolve, storyTime: 215 })).toMatchObject({ ok: false });
    expect(await agent({ ...resolve, episodeId: 'ep3', storyTime: 307, dialogueId: third.selections[0]!.dialogueId }))
      .toMatchObject({ ok: false });
    expect(await studio(resolve, first.scope)).toMatchObject({ ok: false, code: 'STALE_SESSION' });
    const trialProof = await data(studio(resolve));
    const audition = { action: 'voice-audition', recordId: 'trial', sampleIndex: 0, trial: { shotId, dialogueId, storyTime: 207,
      expectedTrialSignature: trialProof.trialSignature, mode: 'substitute' } };
    expect(DesktopSeriesCommandSchema.safeParse({ ...base, ...audition, episodeId: 'ep2' }).success).toBe(false);
    const candidate = await data(studio(audition));
    const targetAudio = await data(studio({ ...audition, trial: { ...audition.trial, mode: 'target-original' } }));
    expect(candidate).toMatchObject({ mimeType: 'audio/wav', durationMs: 300 });
    const candidatePcm = pcm(candidate.bytes as Uint8Array);
    expect(candidatePcm).toHaveLength(300 * 96);
    // The archive has a loud sentinel outside [200,600) ms. A bounded output
    // must not accidentally return samples from the beginning or the tail.
    const center = candidatePcm.subarray(960, candidatePcm.length - 960);
    expect(Math.max(...Array.from({ length: center.length / 2 }, (_, index) =>
      Math.abs(center.readInt16LE(index * 2))))).toBeLessThan(2_000);
    expect(pcm(targetAudio.bytes as Uint8Array)).toHaveLength(300 * 96);
    expect(await studio({ ...audition, trial: { ...audition.trial, expectedTrialSignature: '0'.repeat(64) } }))
      .toMatchObject({ ok: false });
    duringAudition = async () => { second.scope.revision += 1; };
    const formerScope = { ...second.scope };
    expect(await studio(audition, formerScope)).toMatchObject({ ok: false, message: expect.stringContaining('回传前') });
    duringAudition = undefined;
    const targetPath = path.join(second.root, 'project.json');
    duringAudition = async () => {
      const altered = voices.setTiming(second.project, { shotId, dialogueId, startMs: 100, endMs: 350 });
      await projects.save(second.root, altered);
    };
    expect(await studio(audition)).toMatchObject({ ok: false, message: expect.stringContaining('回传前') });
    duringAudition = undefined;
    await writeFile(targetPath, files[1]!);
    const split = { episodeId: 'ep3', objectId: secondAppearance, fromIdentityId: 'boss', toIdentityId: 'twin', toLabel: '双胞胎' };
    await data(agent({ action: 'bind-appearance', episodeId: 'ep3', objectId: secondAppearance, identityId: 'boss', label: '老板' }));
    const splitPreview = await data(agent({ action: 'preview-identity-split', ...split }));
    await data(agent({ action: 'apply-identity-split', ...split, expectedImpact: splitPreview.expectedImpact }));
    run = session();
    active = third;
    const [twinLine, bossLine] = third.selections;
    const reopened = await data(studio({ action: 'voice-list' }));
    expect(reopened).toMatchObject({ targets: [
      { dialogueId: twinLine!.dialogueId, identityId: 'twin' },
      { dialogueId: bossLine!.dialogueId, identityId: 'boss' },
    ] });
    expect(await studio({ action: 'voice-review', identityId: 'boss', samples: [twinLine] })).toMatchObject({ ok: false });
    expect(await studio({ action: 'voice-review', identityId: 'twin', samples: [twinLine] })).toMatchObject({ ok: true });
    expect(await studio({ action: 'voice-review', identityId: 'boss', samples: [bossLine] })).toMatchObject({ ok: true });
    for (const [index, row] of [first, second, third].entries())
      expect(await readFile(path.join(row.root, 'project.json'))).toEqual(files[index]);

    active = first;
    await data(studio({ action: 'voice-withdraw', recordId: 'original', director: '导演乙', reason: '停用原声' }));
    await data(agent({ action: 'voice-withdraw', episodeId: 'ep1', recordId: 'trial', director: '导演甲', reason: '试期结束' }));
    run = session(); active = second;
    expect(await studio(audition)).toMatchObject({ ok: false });
    expect(await agent({ ...resolve, recordId: 'original' })).toMatchObject({ ok: false });
    expect(await data(agent({ action: 'voice-locate', episodeId: 'ep2', recordId: 'original', sampleIndex: 1 })))
      .toMatchObject({ withdrawn: true, source: { dialogueText: '对不起' } });
    const history = await data(studio({ action: 'voice-audition', recordId: 'original', sampleIndex: 1 }));
    expect(history).toMatchObject({ mimeType: 'audio/wav', durationMs: 400 });
    expect(pcm(history.bytes as Uint8Array)).toHaveLength(400 * 96);
    for (const [index, row] of [first, second, third].entries())
      expect(await readFile(path.join(row.root, 'project.json'))).toEqual(files[index]);

    const middleAssets = await Promise.all([73, 91].map(async seed => {
      const id = randomUUID(), relativePath = `assets/middle-${seed}.wav`, bytes = wave(seed);
      await writeFile(path.join(first.root, relativePath), bytes);
      return { id, relativePath, name: '同名替录', kind: 'audio' as const,
        durationMs: 1000, sha256: sha(bytes), mimeType: 'audio/wav' };
    }));
    const sourceLine = first.selections[0]!;
    const cut = (project: typeof first.project, index: number) => applyDialogueVoiceSplice(project, {
      shotId: sourceLine.shotId, dialogueId: sourceLine.dialogueId, label: '只换中间一个词',
      selected: { startMs: 200, endMs: 350 },
      replacement: { assetId: middleAssets[index]!.id, startMs: 0, endMs: 150 },
    }, 'fixed');
    const spliced = cut({ ...first.project, assets: [...first.project.assets, ...middleAssets] }, 0);
    await projects.save(first.root, spliced);
    const spliceReview = await data(agent({ ...base, episodeId: 'ep1', action: 'voice-review', identityId: 'boss', samples: [sourceLine] }));
    expect(spliceReview).toMatchObject({ pins: [{ segments: [
      { clipStartMs: 100, clipEndMs: 200, sourceStartMs: 200, sourceEndMs: 300 },
      { clipStartMs: 200, clipEndMs: 350, assetId: middleAssets[0]!.id, sourceStartMs: 0, sourceEndMs: 150 },
      { clipStartMs: 350, clipEndMs: 500, sourceStartMs: 450, sourceEndMs: 600 },
    ] }] });
    await data(agent({ ...approval, episodeId: 'ep1', recordId: 'spliced-original', expectedVersion: spliceReview.versionHash, samples: [sourceLine] }));
    run = session();
    const splicePreview = await data(studio({ action: 'voice-audition', recordId: 'spliced-original', sampleIndex: 0 }));
    const splicePcm = pcm(splicePreview.bytes as Uint8Array);
    expect(splicePcm).toHaveLength(400 * 96);
    const peakAt = (ms: number) => Math.max(...Array.from({ length: 96 }, (_, i) => Math.abs(splicePcm.readInt16LE(ms * 96 + i * 2))));
    expect(peakAt(40)).toBeLessThan(2000);
    expect(peakAt(180)).toBeGreaterThan(6000);
    expect(peakAt(315)).toBeLessThan(2000);
    const respliced = cut(revertDialogueVoiceSplice(spliced, sourceLine.shotId, sourceLine.dialogueId), 1);
    await projects.save(first.root, respliced);
    expect(await agent({ ...resolve, recordId: 'spliced-original' })).toMatchObject({ ok: false, message: expect.stringContaining('发生变化') });
    expect(await data(agent({ action: 'voice-review', episodeId: 'ep1', identityId: 'boss', samples: [sourceLine] })))
      .not.toMatchObject({ versionHash: spliceReview.versionHash });
    expect(await data(studio({ action: 'voice-audition', recordId: 'spliced-original', sampleIndex: 0 })))
      .toMatchObject({ durationMs: 400 });

    const replaced = wave(49);
    await writeFile(path.join(first.root, first.recordings[0]!.relativePath), replaced);
    const changed = { ...first.project, assets: first.project.assets.map(row => row.id === first.recordings[0]!.id
      ? { ...row, sha256: sha(replaced) } : row) };
    await projects.save(first.root, changed);
    expect(await agent({ action: 'voice-locate', episodeId: 'ep2', recordId: 'original', sampleIndex: 0 }))
      .toMatchObject({ ok: false, message: expect.stringContaining('同名') });
    expect(await studio({ action: 'voice-audition', recordId: 'original', sampleIndex: 0 })).toMatchObject({ ok: false });
    expect(await data(agent({ action: 'voice-locate', episodeId: 'ep2', recordId: 'original', sampleIndex: 1 }))).toMatchObject({ withdrawn: true });
  } finally { await rm(parent, { recursive: true, force: true }); }
}, 30_000);

it('does not suggest the assembly voice for deleted or identity-ambiguous appearances, without FFmpeg', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'panda-series-speaker-'));
  try {
    const projects = new ProjectService();
    const voices = new DialogueService();
    const episodeId = 'twins';
    const root = path.join(parent, 'twins.pandastage');
    const { project: created } = await projects.create(root, { name: episodeId });
    const twinId = randomUUID();
    const baseProject = buildProject();
    let project = ProjectSchema.parse({ ...baseProject, id: created.id,
      shots: baseProject.shots.map(shot => ({ ...shot, layers: [...shot.layers, {
        ...shot.layers.find(layer => layer.id === IDS.layerChar)!, id: twinId, name: '乙出场', zIndex: 100,
      }] })) });
    const recording = { id: randomUUID(), kind: 'audio' as const, name: '共享声音样本',
      relativePath: 'assets/sample.wav', durationMs: 1000, mimeType: 'audio/wav', sha256: sha(wave(13)) };
    await writeFile(path.join(root, recording.relativePath), wave(13));
    project = ProjectSchema.parse({ ...project, assets: [...project.assets, recording] });
    const refs = ['指定乙', '没有指定'].map((text, index) => {
      const shotId = IDS.shot, startMs = 250 + index * 500;
      project = voices.create(project, { shotId, characterId: IDS.character, text, pointTimeMs: startMs });
      const dialogueId = project.shots[0]!.dialogues.at(-1)!.id;
      if (index === 0) project = voices.update(project, { shotId, dialogueId, speakerLayerId: twinId });
      project = voices.setTiming(project, { shotId, dialogueId, startMs, endMs: startMs + 250 });
      project = voices.bindAudio(project, { shotId, dialogueId, assetId: recording.id, sourceStartMs: 0, sourceEndMs: 250 });
      return { shotId, dialogueId, label: text };
    });
    const [specified, automatic] = refs as [typeof refs[number], typeof refs[number]];
    await projects.save(root, project);
    const userData = path.join(parent, 'app');
    let run = createDesktopAutomationSeries({ userData, projectService: projects });
    const call = (raw: Record<string, unknown>) => run(DesktopSeriesCommandSchema.parse({
      name: 'series.continuity', seriesId: 'muse', ...(!['link-episode', 'bind'].includes(String(raw.action)) ? { episodeId } : {}), ...raw,
    }));
    const data = async (raw: Record<string, unknown>) => {
      const result = await call(raw);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    await data({ action: 'link-episode', episode: { projectId: project.id, projectRoot: root, episodeId,
      label: '双胞胎', productionOrder: 1, story: { start: 100, end: 200 } } });
    await data({ action: 'bind', binding: { kind: 'character', episodeId, identityId: 'a', label: '甲', objectId: IDS.character } });
    await data({ action: 'bind-appearance', objectId: twinId, identityId: 'a', label: '甲' });
    expect(await data({ action: 'voice-list' })).toMatchObject({ targets: [
      { dialogueId: specified.dialogueId, identityId: 'a' }, { dialogueId: automatic.dialogueId, identityId: 'a' },
    ] });
    const split = { objectId: twinId, fromIdentityId: 'a', toIdentityId: 'b', toLabel: '乙' };
    const preview = await data({ ...split, action: 'preview-identity-split' });
    await data({ ...split, action: 'apply-identity-split', expectedImpact: preview.expectedImpact });
    expect(await data({ action: 'voice-list' })).toMatchObject({ targets: [
      { dialogueId: specified.dialogueId, identityId: 'b' },
    ] });
    expect(await call({ action: 'voice-review', identityId: 'a', samples: [automatic] })).toMatchObject({ ok: false });
    expect(await call({ action: 'voice-review', identityId: 'b', samples: [automatic] })).toMatchObject({ ok: false });

    const approved = await data({ action: 'voice-review', identityId: 'b', samples: [specified] });
    await data({ action: 'voice-approve', identityId: 'b', recordId: 'before-removed', version: 'v1', kind: 'original',
      conditions: { kind: 'series', story: { start: 100, end: 200 } },
      pronunciation: '原声', speechHabits: '停顿', director: '导演', reason: '原片已通过',
      samples: [specified], expectedVersion: approved.versionHash });

    const layers = new LayerService();
    project = layers.deleteLayer(project, IDS.shot, twinId);
    expect(project.shots[0]!.dialogues.find(line => line.id === specified.dialogueId)?.speakerLayerId).toBeNull();
    await projects.save(root, project);
    run = createDesktopAutomationSeries({ userData, projectService: projects });
    expect(await data({ action: 'voice-list' })).toMatchObject({ targets: [
      { dialogueId: automatic.dialogueId, identityId: 'a' },
    ] });
    expect(await call({ action: 'voice-review', identityId: 'a', samples: [specified] })).toMatchObject({ ok: false });
    expect(await call({ action: 'voice-review', identityId: 'b', samples: [specified] })).toMatchObject({ ok: false });
    expect(await data({ action: 'voice-locate', recordId: 'before-removed', sampleIndex: 0 })).toMatchObject({
      source: { dialogueId: specified.dialogueId, assetHash: recording.sha256 },
    });

    // An intentionally off-screen Character line still belongs to its
    // unambiguously bound assembly; deleting B did not assign B's former line.
    project = layers.deleteLayer(project, IDS.shot, IDS.layerChar);
    await projects.save(root, project);
    expect(await data({ action: 'voice-list' })).toMatchObject({ targets: [
      { dialogueId: automatic.dialogueId, identityId: 'a' },
    ] });
    expect(await call({ action: 'voice-review', identityId: 'a', samples: [automatic] })).toMatchObject({ ok: true });
    expect(await call({ action: 'voice-review', identityId: 'a', samples: [specified] })).toMatchObject({ ok: false });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
