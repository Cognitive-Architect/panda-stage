import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  AudioClipService, DialogueService, LayerService, ProjectSchema, ShotService,
  applyCreativeIntentBinding, buildFormalExportAudioMixPlan, editCreativeIntent,
  planCreativeIntentBinding, summarizeCreativeActionBinding, type ImageAsset,
} from '../../src/domain';
import { createGenesisActor } from '../../src/domain/services/GenesisActorService';
import { createPresetEvents } from '../../src/domain/actions/createPresetEvents';
import { applyPresetEvents } from '../../src/domain/actions/applyPresetEvents';
import { evaluateExportPreparationSupport } from '../../src/domain/export-preparation';
import { resolveShotVisualParts } from '../../src/domain/selectors/visualParts';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { renderGenesisActorImages } from '../../src/main/services/genesis-actor-art';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { scanAssetReferences } from '../../src/domain/validators/referenceScanner';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';

const folders: string[] = [];
const exec = promisify(execFile);
afterEach(async () => { await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true }))); });

function tone(durationMs: number, frequency: number) {
  const sampleRate = 8_000;
  const wave = Buffer.alloc(44 + durationMs * 16);
  wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(sampleRate, 24); wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 0; i < durationMs * 8; i++) {
    wave.writeInt16LE(Math.round(3600 * Math.sin(2 * Math.PI * frequency * i / sampleRate)), 44 + i * 2);
  }
  return wave;
}

async function fixture() {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'panda-g3b-'));
  folders.push(folder);
  const root = path.join(folder, 'test.pandastage');
  const projects = new ProjectService();
  const shots = new ShotService();
  const layers = new LayerService();
  let project = (await projects.create(root, { name: '待绑定安排' })).project;
  project = shots.create(project, { name: '双人对话', durationMs: 2200 });
  const shotId = project.shots[0]!.id;
  const actor = { name: '主角', template: 'rig' as const, placeholder: true, color: 'jade' as const };
  const actorImages = new Map<string, ImageAsset>();
  for (const [key, image] of renderGenesisActorImages(actor)) {
    const data = Buffer.from(image);
    const asset: ImageAsset = {
      id: randomUUID(), kind: 'image', name: key, relativePath: `assets/${key}.png`, mimeType: 'image/png',
      width: data.readUInt32BE(16), height: data.readUInt32BE(20), usage: 'uncategorized', keywords: [],
      sha256: createHash('sha256').update(data).digest('hex'),
    };
    await writeFile(path.join(root, asset.relativePath), data);
    actorImages.set(key, asset);
  }
  project = ProjectSchema.parse({ ...project, assets: [...project.assets, ...actorImages.values()] });
  const actorResult = createGenesisActor(project, actor, actorImages);
  project = actorResult.project;
  const character = actorResult.character;
  if (character.mode !== 'adaptive-parts') throw new Error('Expected articulated fixture.');
  const first = layers.createFromAdaptiveCharacter(project, shotId, character.id, { x: 500, y: 450 });
  const second = layers.createFromAdaptiveCharacter(first.project, shotId, character.id, { x: 800, y: 450 });
  const layerId = first.layer.id;
  project = applyPresetEvents(second.project, shotId, createPresetEvents(second.project, shotId, layerId, 'move-to',
    { startMs: 0, durationMs: 1250, targetX: 550, targetY: 450 }));
  project = upsertCharacterActionEvent(project, shotId, second.layer.id, {
    actionId: character.actions![1]!.id, startMs: 100, endMs: 1000,
  });
  const background = layers.createFromAsset(project, shotId, { version: 2, type: 'asset-image',
    assetId: actorImages.get('torso')!.id, position: { x: 960, y: 540 },
  });
  project = layers.setBackground(background.project, shotId, background.layer.id);
  const addTone = async (name: string, durationMs: number, frequency: number) => {
    const relativePath = `assets/${name}.wav`;
    const id = randomUUID();
    const data = tone(durationMs, frequency);
    await writeFile(path.join(root, relativePath), data);
    project = ProjectSchema.parse({ ...project, assets: [...project.assets, { kind: 'audio',
      id, name, relativePath, mimeType: 'audio/wav', durationMs, sha256: createHash('sha256').update(data).digest('hex'),
    }] });
    return id;
  };
  const voice = await addTone('voiced', 900, 210);
  const music = await addTone('music', 1200, 430);
  const sfx = await addTone('effect', 300, 750);
  project = new DialogueService().createManyTimed(project, { shotId, lines: [
    { speakerType: 'character', characterId: character.id, speakerLayerId: layerId, text: '有声', startMs: 200, endMs: 900, audioAssetId: voice },
    { speakerType: 'character', characterId: character.id, speakerLayerId: second.layer.id, text: '静音', startMs: 950, endMs: 1200 },
  ] }).project;
  project = new AudioClipService().create(project, { shotId, assetId: sfx, role: 'sfx', startMs: 1500 });
  return { folder, root, project, projects, shots, shotId, layers, layerId, otherLayerId: second.layer.id,
    actionId: character.actions![0]!.id, voice, music, sfx };
}

it('uses actual Shot/Layer lifecycle and formal evaluation, independently binding sound or action and preserving IDs', async () => {
  const f = await fixture();
  const bgm = editCreativeIntent(f.project, f.shotId, { kind: 'create', intent: {
    kind: 'bgm', name: '音乐安排', startMs: 450, endMs: 1250,
  } });
  const effects = editCreativeIntent(bgm.project, f.shotId, { kind: 'create', intent: {
    kind: 'sfx', name: '待定短音效', startMs: 600, endMs: 1150,
  } });
  const action = editCreativeIntent(effects.project, f.shotId, { kind: 'create', intent: {
    kind: 'action', name: '招手示意', layerId: f.layerId, startMs: 500, endMs: 1500,
  } });
  expect(action.project.shots[0]!.audioClips).toEqual(f.project.shots[0]!.audioClips);
  expect(action.project.shots[0]!.timelineEvents).toEqual(f.project.shots[0]!.timelineEvents);
  expect(evaluateExportPreparationSupport(action.project, 'static')).toEqual([]);
  await f.projects.save(f.root, action.project, 1);
  const reopened = (await f.projects.openReadOnly(f.root)).project;
  const sourceShot = reopened.shots[0]!;
  expect(sourceShot.creativeIntents).toHaveLength(3);
  expect(sourceShot.dialogues.map(row => Boolean(row.audioClipId))).toEqual([true, false]);

  const template = f.shots.saveShotTemplate(reopened, f.shotId, { name: '留下安排', includeNonDialogueAudio: true });
  const copied = f.shots.createShotFromTemplate(template, template.shotTemplates![0]!.id).shots.at(-1)!;
  const copyAction = copied.creativeIntents?.find(intent => intent.kind === 'action');
  expect(copyAction).toMatchObject({ name: '招手示意' });
  expect(copyAction?.id).not.toBe(action.intentId);
  expect(copied.layers.some(layer => layer.id === copyAction?.layerId)).toBe(true);
  expect(copyAction?.layerId).not.toBe(f.layerId);
  expect(copied.creativeIntents?.filter(intent => intent.kind !== 'action')).toHaveLength(2);
  const layerCopy = f.layers.duplicateLayer(reopened, f.shotId, f.layerId);
  expect(layerCopy.project.shots[0]!.creativeIntents?.find(intent => intent.kind === 'action' && intent.layerId === layerCopy.layer.id))
    .toMatchObject({ name: '招手示意' });

  expect(() => planCreativeIntentBinding(reopened, f.shotId, effects.intentId, { kind: 'audio', assetId: f.sfx }))
    .toThrow('素材不足');
  const sfxPlan = planCreativeIntentBinding(reopened, f.shotId, effects.intentId, { kind: 'audio', assetId: f.sfx, shorten: true });
  expect(sfxPlan.result.shots[0]!.audioClips.at(-1)).toMatchObject({ id: effects.intentId, startMs: 600, endMs: 900, name: '待定短音效' });
  const altered = editCreativeIntent(reopened, f.shotId, { kind: 'duplicate', intentId: effects.intentId }).project;
  expect(() => applyCreativeIntentBinding(altered, sfxPlan)).toThrow('重新预览');
  expect(reopened.shots[0]!.audioClips).toHaveLength(2);

  const editor = new EditorProjectStore();
  editor.open(f.root, reopened);
  const before = editor.getSnapshot()!.project;
  const plan = planCreativeIntentBinding(before, f.shotId, bgm.intentId, { kind: 'audio', assetId: f.music, offsetMs: 250 });
  const verify = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => ({ project: before }) });
  const musicAsset = before.assets.find(asset => asset.id === f.music)!;
  const request = { projectRoot: f.root, assetId: musicAsset.id, sha256: musicAsset.sha256! };
  const audio = await verify.read(request);
  expect(audio.ok).toBe(true);
  editor.editProject(project => applyCreativeIntentBinding(project, plan), '原位绑定声音');
  expect(editor.history.getSnapshot().undoCount).toBe(1);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()?.project).toEqual(before);
  expect(editor.redo()).toBe(true);
  const boundSound = editor.getSnapshot()!.project;
  const audioShot = boundSound.shots[0]!;
  expect(audioShot.audioClips.at(-1)).toMatchObject({ id: bgm.intentId, assetId: f.music, role: 'bgm',
    name: '音乐安排', startMs: 450, endMs: 1250, offsetMs: 250 });
  expect(audioShot.creativeIntents?.map(({ id }) => id)).toEqual([effects.intentId, action.intentId]);
  expect(scanAssetReferences(boundSound, f.music)).toHaveLength(1);
  expect(audioShot.dialogues).toEqual(sourceShot.dialogues);

  const motion = planCreativeIntentBinding(boundSound, f.shotId, action.intentId, { kind: 'action', actionId: f.actionId });
  const bound = applyCreativeIntentBinding(boundSound, motion);
  await f.projects.save(f.root, bound, 2);
  const final = (await f.projects.openReadOnly(f.root)).project;
  const finalShot = final.shots[0]!;
  expect(finalShot.creativeIntents?.map(({ id }) => id)).toEqual([effects.intentId]);
  expect(finalShot.timelineEvents).toContainEqual(expect.objectContaining({
    type: 'character-action', id: action.intentId, layerId: f.layerId, name: '招手示意', startMs: 500, endMs: 1500,
  }));
  expect(finalShot.timelineEvents.slice(0, -1)).toEqual(sourceShot.timelineEvents);
  expect(finalShot.audioClips).toEqual(audioShot.audioClips);
  const evaluate = (project: typeof final, timeMs: number) => {
    const shot = project.shots[0]!;
    return resolveShotVisualParts(project, shot, evaluateExportShotAtTime(project, shot, timeMs));
  };
  const beforePose = evaluate(reopened, 760), afterPose = evaluate(final, 760);
  const visual = (entries: typeof afterPose, layerId: string) => entries.find(entry => entry.ownerLayerId === layerId)!;
  expect(visual(afterPose, f.layerId).parts).not.toEqual(visual(beforePose, f.layerId).parts);
  expect(visual(afterPose, f.layerId).ownerTransform).toEqual(visual(beforePose, f.layerId).ownerTransform);
  expect(visual(afterPose, f.otherLayerId)).toEqual(visual(beforePose, f.otherLayerId));
  expect(evaluate(final, 1800)).toEqual(evaluate(reopened, 1800));
  expect(evaluateExportPreparationSupport(final, 'static')).toEqual([]);

  const damagedPath = path.join(f.root, musicAsset.relativePath);
  const original = await readFile(damagedPath);
  await writeFile(damagedPath, original.map((value, index) => index === 55 ? value ^ 1 : value));
  const changedFile = await verify.read(request);
  expect(changedFile.ok).toBe(false);
}, 8000);

const ffmpeg = process.env.PANDA_G3B_FFMPEG ?? (process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : undefined);
const ffprobe = process.env.PANDA_G3B_FFPROBE ?? (process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : undefined);

it.skipIf(!ffmpeg || !ffprobe)('mixes real overlapping voice and newly bound BGM into MP4, leaving pending audio silent', async () => {
  const f = await fixture();
  const bgm = editCreativeIntent(f.project, f.shotId, { kind: 'create', intent: {
    kind: 'bgm', name: '真实伴奏', startMs: 450, endMs: 1250,
  } });
  const sfx = editCreativeIntent(bgm.project, f.shotId, { kind: 'create', intent: {
    kind: 'sfx', name: '先不要声音', startMs: 800, endMs: 1400,
  } });
  const plan = planCreativeIntentBinding(sfx.project, f.shotId, bgm.intentId, { kind: 'audio', assetId: f.music, offsetMs: 250 });
  const clip = path.join(f.folder, 'video.mp4');
  const output = path.join(f.folder, 'mixed.mp4');
  await exec(ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:rate=24:duration=2.25',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
  const shot = plan.result.shots[0]!;
  const mix = buildFormalExportAudioMixPlan(shot.durationMs, shot.audioClips.map(({ id, name: _name, ...entry }) => {
    void _name;
    return { ...entry, clipId: id,
      sourcePath: path.join(f.root, plan.result.assets.find(asset => asset.id === entry.assetId)!.relativePath) };
  }));
  expect(mix.clips.map(({ role }) => role).sort()).toEqual(['bgm', 'dialogue', 'sfx']);
  expect(mix.clips.some(entry => entry.clipId === sfx.intentId)).toBe(false);
  const adapter = new FFmpegAdapter({ ffmpegPath: ffmpeg!, ffprobePath: ffprobe! });
  await adapter.muxAudioMix({ videoPath: clip, outputPath: output, audioMixPlan: mix, overwrite: true });
  const { stdout: pcm } = await exec(ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-i', output, '-map', '0:a:0',
    '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1'], { encoding: 'buffer' });
  function strength(freq: number, ms: number) {
    let real = 0, imag = 0;
    for (let i = ms * 8; i < (ms + 100) * 8; i++) {
      const phase = (2 * Math.PI * i * freq) / 8000;
      const sample = pcm.readInt16LE(i * 2);
      real += sample * Math.cos(phase);
      imag += sample * Math.sin(phase);
    }
    return Math.hypot(real, imag) / 400;
  }
  expect(strength(210, 550)).toBeGreaterThan(800);
  expect(strength(430, 550)).toBeGreaterThan(800);
  expect(strength(750, 550)).toBeLessThan(200);
  expect(strength(430, 1000)).toBeGreaterThan(800);
  expect(strength(210, 1000)).toBeLessThan(200);
  expect(strength(750, 1000)).toBeLessThan(200);
  expect(strength(750, 1540)).toBeGreaterThan(800);
}, 12000);

it('binds an actual built-in action on the exact arranged interval without changing root motion or other actors', async () => {
  const f = await fixture();
  const shot = f.project.shots[0]!;
  const sourceLayer = shot.layers.find(layer => layer.id === f.layerId)!;
  if (sourceLayer.source.kind !== 'character') throw new Error('fixture requires actor');
  const characterId = sourceLayer.source.characterId;
  const withoutActions = ProjectSchema.parse({
    ...f.project,
    characters: f.project.characters.map(role => role.id === characterId ? { ...role, actions: [] } : role),
    shots: [{ ...shot, timelineEvents: shot.timelineEvents.filter(event => event.type !== 'character-action') }],
  });
  const { creativeIntentSources } = await import('../../src/domain/services/CreativeIntentService');
  const pending = editCreativeIntent(withoutActions, f.shotId, { kind: 'create', intent: {
    kind: 'action', name: '入场前淡入', layerId: f.layerId, startMs: 500, endMs: 1000,
  } });
  const source = { kind: 'preset' as const, presetId: 'fade-in' as const };
  expect(creativeIntentSources(pending.project, f.shotId, pending.intentId).map(item => item.source)).toContainEqual(source);
  const plan = planCreativeIntentBinding(pending.project, f.shotId, pending.intentId, source);
  expect(plan.mediaAssetIds).toEqual([]);
  const result = plan.result.shots[0]!;
  expect(result.timelineEvents.find(event => event.id === pending.intentId)).toMatchObject({
    type: 'opacity', layerId: f.layerId, startMs: 500, endMs: 1000,
  });
  const prior = evaluateExportShotAtTime(pending.project, pending.project.shots[0]!, 750);
  const frame = evaluateExportShotAtTime(plan.result, result, 750);
  expect(frame.layers.find(layer => layer.id === f.layerId)?.opacity).toBeLessThan(1);
  expect(frame.layers.find(layer => layer.id === f.layerId)?.x).toBe(prior.layers.find(layer => layer.id === f.layerId)?.x);
  expect(frame.layers.find(layer => layer.id === f.otherLayerId)).toEqual(prior.layers.find(layer => layer.id === f.otherLayerId));
  expect(result.dialogues).toEqual(shot.dialogues);
});

it('shows damaged dialogue separately from ordinary silent dialogue, and preserves authored timing when replacing audio', async () => {
  const f = await fixture();
  const { listGenesisCompletion, planGenesisCompletion, genesisExportMedia } = await import('../../src/domain/services/GenesisCompletionService');
  const shot = f.project.shots[0]!;
  const voiced = shot.dialogues.find(row => row.audioClipId)!;
  const clip = shot.audioClips.find(row => row.id === voiced.audioClipId)!;
  expect(listGenesisCompletion(f.project).filter(item => item.dialogue)).toEqual([]);
  const entries = listGenesisCompletion(f.project, { [clip.assetId]: 'missing' }).filter(item => item.dialogue);
  expect(entries).toHaveLength(1);
  expect(entries[0]?.dialogue?.dialogueId).toBe(voiced.id);
  const selection = entries[0]!.options.find(item => item.choice.kind === 'voice' && item.choice.assetId === f.music);
  expect(selection).toBeDefined();
  const batch = planGenesisCompletion(f.project, [selection!.choice]);
  expect(batch.skipped).toEqual([]);
  const next = batch.project.shots[0]!;
  expect(next.dialogues.map(row => [row.id, row.audioClipId, row.startMs, row.endMs])).toEqual(
    shot.dialogues.map(row => [row.id, row.audioClipId, row.startMs, row.endMs]));
  expect(next.audioClips.find(item => item.id === clip.id)).toMatchObject({ assetId: f.music });
  expect(genesisExportMedia(batch.project).map(row => row.asset.id)).not.toContain(clip.assetId);
  expect(genesisExportMedia(batch.project).map(row => row.asset.id)).toContain(f.music);
});

it('uses the real reusable motion planner and safe preset recipes, refusing segments that would add another layer', async () => {
  const f = await fixture();
  const motionId = randomUUID(), recipeId = randomUUID(), segmentId = randomUUID();
  const project = ProjectSchema.parse({
    ...f.project,
    userMotionPresets: [{ id: motionId, name: '回转', durationFrames: 6, tracks: [{
      property: 'transform.rotationDeg', keys: [{ frameOffset: 0, value: 0, interpolationToNext: 'linear' },
        { frameOffset: 6, value: 25, interpolationToNext: 'step' }],
    }] }],
    actionRecipes: [{ id: recipeId, name: '亮相', steps: [{ id: randomUUID(), kind: 'preset', presetId: 'fade-in',
      offsetMs: 0, durationMs: 250 }] }],
  });
  const intent = editCreativeIntent(project, f.shotId, { kind: 'create', intent: {
    kind: 'action', name: '复用动作', layerId: f.layerId, startMs: 500, endMs: 1500,
  } });
  const motion = planCreativeIntentBinding(intent.project, f.shotId, intent.intentId, { kind: 'motion', presetId: motionId });
  expect(motion).toMatchObject({ startMs: 500, endMs: 750, actionBinding: {
    id: intent.intentId, requestedStartMs: 500, requestedEndMs: 1500,
    steps: [{ kind: 'keyframes', name: '回转', startMs: 500, endMs: 750, restoreAtMs: 792 }],
  } });
  expect(() => applyCreativeIntentBinding(intent.project, motion)).toThrow('明确接受');
  const picked = evaluateExportShotAtTime(motion.result, motion.result.shots[0]!, 750).layers.find(item => item.id === f.layerId);
  expect(picked?.rotationDeg).toBe(25);
  const guarded = ProjectSchema.parse({ ...intent.project, shots: intent.project.shots.map(shot => ({
    ...shot, creativeIntents: shot.creativeIntents?.map(row =>
      row.id === intent.intentId ? { ...row, startMs: 0 } : row),
    layers: shot.layers.map(layer => layer.id === f.layerId ? { ...layer, shotMotion: { ...layer.shotMotion,
      tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.rotationDeg',
        keys: [{ timeMs: 0, value: 12, interpolationToNext: 'step' }] }],
    } } : layer),
  })) });
  expect(() => planCreativeIntentBinding(guarded, f.shotId, intent.intentId, { kind: 'motion', presetId: motionId })).toThrow('手工关键帧');
  expect(guarded.shots[0]?.layers.find(layer => layer.id === f.layerId)?.shotMotion?.tracks[0]?.keys[0]?.value).toBe(12);

  const recipe = planCreativeIntentBinding(intent.project, f.shotId, intent.intentId, { kind: 'recipe', recipeId });
  expect(recipe).toMatchObject({ startMs: 500, endMs: 750 });
  expect(recipe.result.shots[0]?.timelineEvents.find(event => event.id === intent.intentId)).toMatchObject({ type: 'opacity', startMs: 500, endMs: 750 });
  expect(summarizeCreativeActionBinding(recipe.actionBinding!)).toMatchObject({
    converted: false, uncovered: [{ startMs: 750, endMs: 1500 }], requiresAcceptance: true,
  });
  expect(() => applyCreativeIntentBinding(intent.project, recipe)).toThrow('明确接受');
  expect(() => planCreativeIntentBinding(intent.project, f.shotId, intent.intentId, { kind: 'segment', segmentId })).toThrow('独立元件图层');
  expect(intent.project.shots[0]?.creativeIntents?.map(item => item.id)).toEqual([intent.intentId]);
});


it('persists a single motion conversion receipt with the original arrangement and real restoration boundary', async () => {
  const f = await fixture();
  const presetId = randomUUID();
  const project = ProjectSchema.parse({ ...f.project, userMotionPresets: [{ id: presetId, name: '转身', durationFrames: 6, tracks: [{
    property: 'transform.rotationDeg', keys: [{ frameOffset: 0, value: 0, interpolationToNext: 'linear' },
      { frameOffset: 6, value: 30, interpolationToNext: 'step' }],
  }] }] });
  const pending = editCreativeIntent(project, f.shotId, { kind: 'create', intent: {
    kind: 'action', name: '转身安排', layerId: f.layerId, startMs: 500, endMs: 1000,
  } });
  const plan = planCreativeIntentBinding(pending.project, f.shotId, pending.intentId, { kind: 'motion', presetId });
  const confirmed = applyCreativeIntentBinding(pending.project, plan, true);
  await f.projects.save(f.root, confirmed, 1);
  const { project: loaded } = await f.projects.openReadOnly(f.root);
  const receipt = loaded.shots[0]!.layers.find(layer => layer.id === f.layerId)!.creativeActionBindings?.[0];
  expect(receipt).toMatchObject({ id: pending.intentId, name: '转身安排', sourceName: '转身', requestedEndMs: 1000,
    steps: [{ kind: 'keyframes', startMs: 500, endMs: 750, restoreAtMs: 792 }] });
  expect(loaded.shots[0]!.creativeIntents).toBeUndefined();
  expect(loaded.shots[0]!.timelineEvents.some(event => event.id === pending.intentId)).toBe(false);
  const rotation = (at: number) => evaluateExportShotAtTime(loaded, loaded.shots[0]!, at).layers.find(layer => layer.id === f.layerId)?.rotationDeg;
  expect(rotation(750)).toBe(30);
  expect(rotation(792)).toBe(0);
});

it('reports every recipe step, applies one accepted transaction, and restores the arrangement through Undo and project reopen', async () => {
  const { planGenesisCompletion, applyGenesisCompletion, listGenesisCompletion } = await import('../../src/domain/services/GenesisCompletionService');
  const f = await fixture();
  const presetId = randomUUID(), recipeId = randomUUID(), fullRecipeId = randomUUID(), invalidRecipeId = randomUUID();
  const project = ProjectSchema.parse({
    ...f.project,
    userMotionPresets: [{ id: presetId, name: '转身', durationFrames: 6, tracks: [{
      property: 'transform.rotationDeg', keys: [{ frameOffset: 0, value: 0, interpolationToNext: 'linear' },
        { frameOffset: 6, value: 30, interpolationToNext: 'step' }],
    }] }],
    actionRecipes: [
      { id: recipeId, name: '登场转身', steps: [
        { id: randomUUID(), kind: 'preset', presetId: 'fade-in', offsetMs: 0, durationMs: 250 },
        { id: randomUUID(), kind: 'motion', presetId, offsetMs: 250 },
        { id: randomUUID(), kind: 'preset', presetId: 'fade-out', offsetMs: 625, durationMs: 250 },
      ] },
      { id: fullRecipeId, name: '完整淡入淡出', steps: [
        { id: randomUUID(), kind: 'preset', presetId: 'fade-in', offsetMs: 0, durationMs: 500 },
        { id: randomUUID(), kind: 'preset', presetId: 'fade-out', offsetMs: 500, durationMs: 500 },
      ] },
      { id: invalidRecipeId, name: '超界', steps: [{ id: randomUUID(), kind: 'motion', presetId, offsetMs: 750 }] },
    ],
  });
  const arrangement = editCreativeIntent(project, f.shotId, { kind: 'create', intent: {
    kind: 'action', name: '登场安排', layerId: f.layerId, startMs: 500, endMs: 1500,
  } });
  const store = new EditorProjectStore();
  store.open(f.root, arrangement.project);
  const before = store.getSnapshot()!.project;
  const binding = (id: string) => planCreativeIntentBinding(before, f.shotId, arrangement.intentId, { kind: 'recipe', recipeId: id });
  const full = binding(fullRecipeId);
  expect(summarizeCreativeActionBinding(full.actionBinding!)).toMatchObject({ startMs: 500, endMs: 1500, requiresAcceptance: false });
  expect(applyCreativeIntentBinding(before, full).shots[0]!.creativeIntents).toBeUndefined();
  expect(() => binding(invalidRecipeId)).toThrow('超出安排时长');

  const choice = { kind: 'arrangement', shotId: f.shotId, intentId: arrangement.intentId, source: { kind: 'recipe', recipeId } } as const;
  const preview = planGenesisCompletion(before, [choice]);
  const receipt = preview.included[0]!.actionBinding!;
  expect(receipt).toMatchObject({ id: arrangement.intentId, name: '登场安排', sourceName: '登场转身',
    requestedStartMs: 500, requestedEndMs: 1500,
    steps: [
      { kind: 'event', eventId: arrangement.intentId, startMs: 500, endMs: 750 },
      { kind: 'keyframes', startMs: 750, endMs: 1000, restoreAtMs: 1042 },
      { kind: 'event', startMs: 1125, endMs: 1375 },
    ] });
  expect(summarizeCreativeActionBinding(receipt)).toMatchObject({ startMs: 500, endMs: 1375, converted: true,
    uncovered: [{ startMs: 1000, endMs: 1125 }, { startMs: 1375, endMs: 1500 }], requiresAcceptance: true });
  expect(() => store.editProject(snapshot => applyGenesisCompletion(snapshot, preview), '完成动作')).toThrow('明确接受');
  expect(store.history.getSnapshot().undoCount).toBe(0);
  expect(store.getSnapshot()!.project).toBe(before);
  store.editProject(snapshot => applyGenesisCompletion(snapshot, preview, true), '完成动作');
  expect(store.history.getSnapshot().undoCount).toBe(1);
  const accepted = store.getSnapshot()!.project;
  expect(accepted.shots[0]!.creativeIntents).toBeUndefined();
  expect(accepted.shots[0]!.dialogues).toEqual(before.shots[0]!.dialogues);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project.shots[0]!.creativeIntents).toEqual(before.shots[0]!.creativeIntents);
  expect(store.redo()).toBe(true);
  await f.projects.save(f.root, store.getSnapshot()!.project, 1);

  const { project: loaded } = await f.projects.openReadOnly(f.root);
  const shot = loaded.shots[0]!;
  const role = shot.layers.find(layer => layer.id === f.layerId)!;
  expect(role.creativeActionBindings).toEqual([receipt]);
  expect(listGenesisCompletion(loaded, {}, true).find(row => row.actionBinding?.id === receipt.id)?.actionBinding).toEqual(receipt);
  for (const step of receipt.steps) if (step.kind === 'event') {
    expect(shot.timelineEvents.find(event => event.id === step.eventId)).toMatchObject({ layerId: role.id, startMs: step.startMs, endMs: step.endMs });
  }
  const evaluated = (at: number) => evaluateExportShotAtTime(loaded, shot, at).layers.find(layer => layer.id === role.id);
  expect(evaluated(1000)?.rotationDeg).toBe(30);
  expect(evaluated(1042)?.rotationDeg).toBe(0);
  expect(evaluated(1250)?.opacity).toBeLessThan(1);
  expect(f.layers.duplicateLayer(loaded, f.shotId, f.layerId).layer.creativeActionBindings).toBeUndefined();
});

it.skipIf(!ffmpeg || !ffprobe)('keeps staggered speech and quieter voiced thought audible in the formal MP4 mix', async () => {
  const f = await fixture();
  const { AutoSubtitleAudioService } = await import('../../src/domain/services/AutoSubtitleAudioService');
  const source = f.project.shots[0]!;
  const draft = ProjectSchema.parse({ ...f.project, shots: [{ ...source, dialogues: [],
    audioClips: source.audioClips.filter(clip => clip.role !== 'dialogue'),
    timelineEvents: source.timelineEvents.filter(event => event.type !== 'mouth-pose'),
  }, ...f.project.shots.slice(1)] });
  const [a, b] = source.layers.filter(layer => layer.source.kind === 'character');
  if (!a || !b || a.source.kind !== 'character' || b.source.kind !== 'character') throw new Error('Two fixture instances required.');
  const schedule = new AutoSubtitleAudioService().apply(draft, { shotId: f.shotId, startMs: 0, overlap: true, rows: [
    { draftRowId: 'lead', sourceLineNumber: 1, speakerType: 'character', characterId: a.source.characterId,
      speakerLayerId: a.id, text: '主句', atMs: 200, audioAssetId: f.voice, durationMs: 640, sourceEndMs: 640 },
    { draftRowId: 'thought', sourceLineNumber: 2, speakerType: 'character', characterId: b.source.characterId,
      speakerLayerId: b.id, text: '心声', atMs: 520, audioAssetId: f.music, durationMs: 650, sourceEndMs: 650,
      presentation: { autoSpeechDisabled: true, subtitlePosition: 'top', voiceVolume: 0.35 } },
  ] });
  const shot = schedule.project.shots[0]!;
  const clip = path.join(f.folder, 'two-voice-picture.mp4');
  const output = path.join(f.folder, 'two-voice-mix.mp4');
  await exec(ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:rate=24:duration=2.25',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
  const mix = buildFormalExportAudioMixPlan(shot.durationMs, shot.audioClips.filter(item => item.role === 'dialogue').map(({ id, name, ...item }) => {
    void name;
    return { ...item, clipId: id, sourcePath: path.join(f.root, schedule.project.assets.find(asset => asset.id === item.assetId)!.relativePath) };
  }));
  expect(mix.clips).toMatchObject([{ startMs: 200, volume: 1 }, { startMs: 520, volume: 0.35 }]);
  const adapter = new FFmpegAdapter({ ffmpegPath: ffmpeg!, ffprobePath: ffprobe! });
  await adapter.muxAudioMix({ videoPath: clip, outputPath: output, audioMixPlan: mix, overwrite: true });
  const { stdout: pcm } = await exec(ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-i', output, '-map', '0:a:0',
    '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1'], { encoding: 'buffer' });
  const strength = (freq: number, ms: number) => {
    let real = 0, imag = 0;
    for (let i = ms * 8; i < (ms + 100) * 8; i++) {
      const phase = 2 * Math.PI * i * freq / 8000;
      const sample = pcm.readInt16LE(i * 2);
      real += sample * Math.cos(phase);
      imag += sample * Math.sin(phase);
    }
    return Math.hypot(real, imag) / 400;
  };
  expect(strength(210, 300)).toBeGreaterThan(800);
  expect(strength(430, 300)).toBeLessThan(150);
  const leading = strength(210, 600), thought = strength(430, 600);
  expect(thought).toBeGreaterThan(300);
  expect(leading).toBeGreaterThan(thought * 2);
  expect(strength(210, 940)).toBeLessThan(150);
  expect(strength(430, 940)).toBeGreaterThan(300);
}, 12000);
