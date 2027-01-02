import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { actorOutput, actorSegment, projectActorDelivery, type ActorDeliveryBatch } from '../../src/shared/actor-delivery';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { QueueReceiptSchema } from '../../src/shared/export-queue';
import { buildProject, IDS } from '../unit/domain/testProject';

const run = promisify(execFile);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it.each(['webm', 'gif'] as const)('delivers real independent transparent %s; missing second voice does not block silent delivery', async format => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-actor-delivery-')));
  let queue: ExportQueue | undefined;
  try {
    const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (process.platform === 'win32' ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const root = path.join(directory, 'scene.pandastage');
    const disk = new ProjectFileSystemService(); await disk.createProjectTree(root);
    const base = buildProject(), firstAudio = randomUUID(), secondAudio = randomUUID();
    const png = Uint8Array.from(encodeRgbaPng({ width: 32, height: 32,
      data: Uint8Array.from({ length: 32 * 32 * 4 }, (_, i) => i % 4 === 3 ? (Math.floor(i / 4) % 32 < 16 ? 255 : 0) : [220, 50, 70][i % 4]!) }));
    const imageAssets = base.assets.filter(row => row.kind === 'image').map(row => ({ ...row,
      relativePath: 'assets/' + row.id + '.png', width: 32, height: 32, sha256: sha(png) }));
    for (const row of imageAssets) await writeFile(path.join(root, row.relativePath), png);
    const wav1 = path.join(root, 'assets', 'first.wav'), wav2 = path.join(directory, 'second.wav');
    for (const [file, freq] of [[wav1, 350], [wav2, 970]]) await run(ffmpegPath,
      ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=' + freq + ':duration=0.25', String(file)]);
    const audioA = await readFile(wav1), audioB = await readFile(wav2);
    const seeded = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 1083 })), assets: [...imageAssets,
      { kind: 'audio', id: firstAudio, relativePath: 'assets/first.wav', name: '第一段声音', mimeType: 'audio/wav', durationMs: 250, sha256: sha(audioA) },
      { kind: 'audio', id: secondAudio, relativePath: 'assets/second.wav', name: '第二段声音', mimeType: 'audio/wav', durationMs: 250, sha256: sha(audioB) },
    ] });
    const project = new DialogueService().createManyTimed(seeded, { shotId: IDS.shot, lines: [
      { text: '第一段', speakerType: 'character', characterId: IDS.character, speakerLayerId: IDS.layerChar,
        startMs: 0, endMs: 250, audioAssetId: firstAudio, offsetMs: 0, audioEndMs: 250 },
      { text: '第二段', speakerType: 'character', characterId: IDS.character, speakerLayerId: IDS.layerChar,
        startMs: 833, endMs: 1083, audioAssetId: secondAudio, offsetMs: 0, audioEndMs: 1083 },
    ] }).project;
    await disk.writeProjectFileAtomically(root, JSON.stringify(project));
    const original = JSON.stringify(project);
    const batch: ActorDeliveryBatch = { shotId: IDS.shot, layerId: IDS.layerChar, audio: true, subtitle: false,
      ranges: [{ startMs: 0, endMs: 250 }, { startMs: 833, endMs: 1083 }], crop: { x: 400, y: 500, width: 32, height: 32 } };
    let loaded: ExportLoadFormalRequest;
    const calls: number[] = [];
    // Real encoder/mixer/queue with a deterministic frame transport fixture.
    // The separate Chromium integration exercises actual actor drawing/crop pixels.
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Expected formal renderer'); },
      loadFormal: async request => { loaded = request; expect(request.actorCrop).toEqual(batch.crop); return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        calls.push(request.shotLocalTimeMs!);
        expect(loaded.project.shots[0]?.layers.filter(row => row.visible).map(row => row.id)).toEqual([IDS.layerChar]);
        return { ...request, width: 32, height: 32, pngBytes: png };
      }, cancelJob: () => false,
    };
    const exporter = new ExportService(renderer, new FileSystemService(path.join(directory, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    }), adapter);
    const snapshot = { project, openInstanceId: 1, revision: 1, dirty: false };
    const store = new ExportQueueStore(path.join(directory, 'queue'), {
      encryptStringAsync: async value => Buffer.from(value),
      decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
    }, { getCurrentProjectSnapshot: () => snapshot });
    queue = new ExportQueue(store, exporter); await queue.open();
    const state = async (id: string) => QueueReceiptSchema.parse(await queue!.command({ kind: 'status', jobId: id }));
    if (format === 'gif') {
      const gif = actorSegment({ ...batch, gifLoop: false }, 0, 'gif');
      expect(gif.audio).toBe(false);
      const gifPath = path.join(directory, 'actor.gif'), gifId = randomUUID();
      await queue.submit(root, snapshot, { jobId: gifId, outputPath: gifPath, actorDelivery: gif,
        target: { format: 'gif', gifLoop: gif.gifLoop, scope: projectActorDelivery(project, gif).scope,
          output: actorOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, project, gif) } });
      await vi.waitFor(async () => expect(await state(gifId)).toMatchObject({ state: 'completed', format: 'gif',
        media: { width: 32, height: 32, frames: 6 } }), { timeout: 15000 });
      const gifBytes = await readFile(gifPath);
      expect(gifBytes.subarray(0, 6).toString()).toBe('GIF89a');
      expect(gifBytes.includes('NETSCAPE2.0')).toBe(false);
      const rgba = (await run(ffmpegPath, ['-v', 'error', '-i', gifPath, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'], { encoding: 'buffer' })).stdout;
      expect([rgba[3], rgba[31 * 4 + 3]]).toEqual([255, 0]);
      expect(JSON.stringify(project)).toBe(original);
      return;
    }
    const orders = ([0, 1] as const).map(index => {
      const actorDelivery = actorSegment(batch, index), projected = projectActorDelivery(project, actorDelivery);
      return { jobId: randomUUID(), outputPath: path.join(directory, 'actor-' + actorDelivery.range.startMs + '.webm'),
        actorDelivery, target: { format: 'webm' as const, scope: projected.scope, output: actorOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, project, actorDelivery) } };
    });
    expect((await queue.submitMany(root, snapshot, orders)).deliveries.every(row => row.ok)).toBe(true);
    await vi.waitFor(async () => {
      expect(await state(orders[0]!.jobId)).toMatchObject({ state: 'completed', actorDelivery: orders[0]!.actorDelivery });
      expect(await state(orders[1]!.jobId)).toMatchObject({ state: 'attention', actorPreparationIssue: { code: 'REQUIRED_MEDIA_UNAVAILABLE' } });
    }, { timeout: 15000 });
    const prior = await readFile(orders[0]!.outputPath);
    expect(await state(orders[0]!.jobId)).toMatchObject({ media: { width: 32, height: 32, frames: 6, audio: 'opus' } });
    expect(calls.every(t => t < 250)).toBe(true);
    await writeFile(path.join(root, 'assets', 'second.wav'), audioB);
    const retry = { ...orders[1]!, jobId: randomUUID() };
    await queue.submit(root, snapshot, retry);
    await vi.waitFor(async () => expect(await state(retry.jobId)).toMatchObject({ state: 'completed', media: { width: 32, height: 32, frames: 6, audio: 'opus' } }), { timeout: 15000 });
    expect(await readFile(orders[0]!.outputPath)).toEqual(prior);
    // The final exclusive boundary is F26 (1083ms). Actual output retains F25
    // (1041ms) and never renders an extra F26.
    expect(calls.filter(t => t >= 833)).toEqual([833, 875, 916, 958, 1000, 1041]);
    await adapter.verifyWebmAlphaDecode(orders[0]!.outputPath);
    await adapter.verifyWebmAlphaDecode(retry.outputPath);
    const pcm = async (file: string) => (await run(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 's16le', '-'], { encoding: 'buffer' })).stdout;
    expect(await pcm(orders[0]!.outputPath)).not.toEqual(await pcm(retry.outputPath));
    expect(JSON.stringify(project)).toBe(original);
  } finally { queue?.close(); await rm(directory, { recursive: true, force: true }); }
}, 45_000);
