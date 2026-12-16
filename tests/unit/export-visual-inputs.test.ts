import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { cacheOwner } from '../../src/main/services/export-cache-budget';
import { openEditionCheckpoint, soundtrackKey } from '../../src/main/services/export-edition-checkpoint';
import { openExportFrameCheckpoint } from '../../src/main/services/export-frame-checkpoint';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject, IDS } from './domain/testProject';

it('isolates picture from music while tracking character art, speech, captions and renderer identity', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-speech-'));
  try {
    const base = buildProject();
    const voice = randomUUID(), bgm = randomUUID(), clip = randomUUID();
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, ...[voice, bgm].map(id => ({
        id, kind: 'audio', name: id, relativePath: 'assets/' + id + '.wav', mimeType: 'audio/wav',
        durationMs: 1000, metadata: { status: 'ready', warnings: [] },
      }))],
      shots: [{ ...base.shots[0], dialogues: [{ id: randomUUID(), text: '快递到了', startMs: 0, endMs: 500,
        subtitleStyleId: IDS.subtitle, characterId: IDS.character, voiceProfileId: IDS.voiceProfile, audioClipId: clip }],
      audioClips: [
        { id: clip, name: 'voice', assetId: voice, role: 'dialogue', startMs: 0, endMs: 500 },
        { id: randomUUID(), name: 'music', assetId: bgm, role: 'bgm', startMs: 0, endMs: 1000 },
      ] }],
    });
    const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16) });
    const media = project.assets.map(asset => ({ assetId: asset.id, mimeType: asset.mimeType,
      kind: asset.kind, bytes: asset.kind === 'image' ? png : Buffer.from(asset.id) }));
    const mediaManifest = media.map(({ bytes, ...entry }) =>
      ({ ...entry, sha256: createHash('sha256').update(bytes).digest('hex') }));
    const input = { media, candidate: { project, projectId: project.id, projectRoot: root, cameraMode: 'static',
      mediaManifest, dirtyAtCapture: false, renderSettings: configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'mp4'),
    } } as unknown as FrozenExportInput;
    const picture = (data = input, renderer = 'a') => openExportFrameCheckpoint(
      path.join(root, 'frames'), renderer, data, data.candidate.project.shots, 'rgba', true,
    );
    const open = async (data = input, renderer = 'a') => (await picture(data, renderer))?.encodedVideo('software');
    const signal = new AbortController().signal;
    const track = path.join(root, 'source');
    await writeFile(track, 'verified track');
    const original = await open();
    expect(original).toBeDefined();
    await original!.retain(track, signal);
    const restored = path.join(root, 'restored');
    const music = structuredClone(input);
    music.candidate.project.shots[0]!.audioClips[1]!.volume = 0.5;
    music.candidate.mediaManifest.find(item => item.assetId === bgm)!.sha256 = 'b'.repeat(64);
    music.candidate.project.updatedAt = new Date().toISOString();
    expect(await (await open(music))?.restore(restored, signal)).toBe(true);
    expect(await readFile(restored, 'utf8')).toBe('verified track');
    expect(await original!.restore(restored, signal)).toBe(false);
    expect(await readFile(restored, 'utf8')).toBe('verified track');
    const miss = () => path.join(root, randomUUID());
    expect(await (await open(input, 'changed-fonts'))?.restore(miss(), signal)).toBe(false);
    const nextEpisode = structuredClone(input);
    const newId = randomUUID();
    Object.assign(nextEpisode.candidate, { projectRoot: path.join(root, 'second'), projectId: newId });
    Object.assign(nextEpisode.candidate.project, { id: newId, name: '第二集', createdAt: new Date().toISOString() });
    expect(await (await open(nextEpisode))?.restore(miss(), signal)).toBe(true);
    nextEpisode.candidate.projectId = input.candidate.projectId;
    expect(await open(nextEpisode)).toBeUndefined();
    // A new recording must never pick up either the old mix or a complete
    // delivery. For the same timing and silence cues the silent track is valid.
    const edition = async (data: FrozenExportInput) => {
      const mix = soundtrackKey({ durationMs: 1000, clips: data.candidate.project.shots[0]!.audioClips.map(take => ({
        clipId: take.id, assetId: take.assetId, role: take.role, sourcePath: take.name,
        startMs: take.startMs, endMs: take.endMs, sourceOffsetMs: take.offsetMs, volume: take.volume,
      })) }, data.candidate.mediaManifest, 'software');
      expect(mix).toBeDefined();
      return (await openEditionCheckpoint(root, (await picture(data))!.attemptIdentity, mix!, cacheOwner(root, project.id), true))!;
    };
    const master = await edition(input);
    await master.retain(track, signal);
    expect(await master.restore(miss(), signal)).toBe(true);
    const redub = structuredClone(input);
    const replacement = Buffer.from('new voice');
    redub.media.find(item => item.assetId === voice)!.bytes = replacement;
    redub.candidate.mediaManifest.find(item => item.assetId === voice)!.sha256 =
      createHash('sha256').update(replacement).digest('hex');
    const dubbed = await edition(redub);
    expect(await dubbed.restore(miss(), signal)).toBe(false);
    expect(await dubbed.restoreSoundtrack(miss(), signal)).toBe(false);
    expect(await (await open(redub))?.restore(miss(), signal)).toBe(true);
    const changes: Array<(data: FrozenExportInput) => void> = [
      ({ candidate: c }) => { c.project.shots[0]!.dialogues[0]!.text = '改台词'; },
      ({ candidate: c }) => { c.project.subtitleStyles[0]!.fontSize++; },
      ({ candidate: c }) => { c.project.shots[0]!.layers[2]!.x++; },
      ({ candidate: c }) => { c.project.shots[0]!.audioClips[0]!.offsetMs++; },
      ({ candidate: c }) => { c.project.characters[0]!.defaultScale = 1.2; },
      ({ candidate: c }) => { c.mediaManifest.find(item => item.assetId === IDS.assetChar)!.sha256 = 'c'.repeat(64); },
      ({ candidate: c }) => { c.dialogueSilence = { [voice]: { sha256: 'e'.repeat(64), intervals: [[0, 200]] } }; },
    ];
    for (const change of changes) {
      const data = structuredClone(input);
      change(data);
      expect(await (await open(data))?.restore(miss(), signal), change.toString()).toBe(false);
    }
    const draft = { ...input, candidate: { ...input.candidate, dirtyAtCapture: true } };
    expect(await open(draft)).toBeUndefined();
    const queued = structuredClone({ ...draft, allowFrozenDraftReuse: true as const });
    expect(await (await open(queued))?.restore(miss(), signal)).toBe(true);
    queued.candidate.project.shots[0]!.dialogues[0]!.subtitleAnchorY = 0.2;
    expect(await (await open(queued))?.restore(miss(), signal)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
