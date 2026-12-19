import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { ProjectService } from '../../src/main/services/ProjectService';
import { LayerService } from '../../src/domain/services/LayerService';
import { ShotService } from '../../src/domain/services/ShotService';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { ExportService } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { resolveMediaToolPaths } from '../../src/main/services/production-resources';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { SeriesDeliveryService } from '../../src/main/services/SeriesDeliveryService';
import { QueuePageSchema } from '../../src/shared/export-queue';
import { SeriesDeliveryResponseSchema } from '../../src/shared/series-delivery-response';
import type { SeriesAudioBus } from '../../src/shared/series-audio-delivery';

function makePcmTone(frequency: number, durationMs: number, stereo = false) {
  const sampleCount = durationMs * 48, channels = stereo ? 2 : 1;
  const wav = Buffer.alloc(44 + sampleCount * channels * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(channels * 96000, 28); wav.writeUInt16LE(channels * 2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(sampleCount * channels * 2, 40);
  for (let i = 0; i < sampleCount; i++) {
    const tone = Math.round(5000 * Math.sin(i * frequency * 2 * Math.PI / 48000));
    wav.writeInt16LE(tone, 44 + i * channels * 2);
    if (stereo) wav.writeInt16LE(Math.round(tone / 4), 46 + i * channels * 2);
  }
  return wav;
}

function wavSamples(bytes: Buffer) {
  expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
  for (let offset = 12; offset < bytes.length - 8;) {
    const label = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (label === 'data') return { frames: size / 4, sample: (frame: number, channel = 0) => bytes.readInt16LE(offset + 8 + frame * 4 + channel * 2) };
    offset += 8 + size + (size % 2);
  }
  throw new Error('WAV missing payload');
}

it('writes isolated, clock-aligned native WAV stems and full mix without losing door silence or ducking', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-audio-stems-'));
  const projects = new ProjectService();
  const store = new ExportQueueStore(path.join(root, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null });
  const renderer = { loadProbe: vi.fn(), loadFormal: vi.fn(), renderFrame: vi.fn(), cancelJob: () => false };
  const require = createRequire(import.meta.url);
  const tools = new FFmpegAdapter(resolveMediaToolPaths({
    isPackaged: false,
    resourcesPath: root,
    resolvePackageJson: name => require.resolve(`${name}/package.json`),
  }));
  const exporter = new ExportService(renderer, new FileSystemService(path.join(root, 'renders'), {
    inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
  }), tools);
  let queue = new ExportQueue(store, exporter);
  try {
    await queue.open();
    const document = await projects.createAt(root, 'Audio fixture', { name: 'Audio fixture' });
    const plain = new ShotService().create(document.project, { name: 'Door beats', durationMs: 6000 });
    const missing = { id: randomUUID(), name: '暂不可用的画面', kind: 'image' as const, width: 2, height: 2,
      usage: 'prop' as const, mimeType: 'image/png', relativePath: 'assets/not-present.png', keywords: [], sha256: 'e'.repeat(64) };
    const painted = new LayerService().createFromAsset({ ...plain, assets: [...plain.assets, missing] }, plain.shots.at(-1)!.id, {
      version: 2, type: 'asset-image', assetId: missing.id, position: { x: 10, y: 10 },
    }).project;
    const shot = painted.shots.at(-1)!;
    const buses = ['dialogue', 'effects', 'ambience', 'music', 'mix'] as const;
    const tones = [440, 660, 880, 1100];
    const assets = await Promise.all(buses.slice(0, 4).map(async (bus, index) => {
      const id = randomUUID(), relativePath = 'assets/' + bus + '.wav';
      const wav = makePcmTone(tones[index]!, 6000, bus === 'music');
      await writeFile(path.join(document.projectRoot, relativePath), wav);
      return { id, name: bus, kind: 'audio' as const, relativePath, mimeType: 'audio/wav', durationMs: 6000,
        sha256: createHash('sha256').update(wav).digest('hex') };
    }));
    const mixerClip = (index: number, bus: 'music' | 'effects' | 'ambience', startMs: number, endMs: number) => ({
      id: randomUUID(), assetId: assets[index]!.id, name: bus, bus, startMs, endMs, offsetMs: 0, gain: 1,
    });
    const sequenceId = randomUUID();
    const project = ProjectSchema.parse({ ...painted, assets: [...assets, missing],
      shots: [{ ...shot, audioClips: [{ id: randomUUID(), name: '说话', assetId: assets[0]!.id, role: 'dialogue',
        startMs: 600, endMs: 1400, offsetMs: 0, volume: 1 }] }],
      editorialSequences: [{ id: sequenceId, name: '门停两秒', occurrences: [
        { id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 6000 },
      ], audioMix: { clips: [mixerClip(1, 'effects', 1900, 2000), mixerClip(2, 'ambience', 4000, 5100),
        mixerClip(3, 'music', 0, 2000), mixerClip(3, 'music', 4000, 5200)],
      duck: { enabled: true, gain: 0.25, attackMs: 0, releaseMs: 0 } } }],
    });
    const { project: native } = await projects.save(document.projectRoot, project);
    let service = new SeriesDeliveryService(projects, queue);
    const source = await service.command({ kind: 'list-source', root: document.projectRoot });
    if (!('sourceSignature' in source) || !source.sourceSignature) throw new Error('exact saved version missing');
    const action = { kind: 'audio-stems' as const, batchId: randomUUID(), projectRoot: document.projectRoot, projectId: native.id,
      expectedUpdatedAt: native.updatedAt, expectedSourceSignature: source.sourceSignature, directory: root,
      sequenceId, buses: [...buses], startPaused: true };
    const preview = await service.command({ ...action, mode: 'preview' });
    expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: preview }).success).toBe(true);
    expect((await readdir(root)).filter(name => name.endsWith('.wav'))).toEqual([]);
    const submitted = await service.command({ ...action, mode: 'submit' });
    expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: submitted }).success).toBe(true);
    const get = async () => QueuePageSchema.parse(await service.command({ kind: 'status', batchId: action.batchId }));
    await vi.waitFor(async () => {
      const results = await get();
      expect(results.items.map(row => row.reason ?? row.state)).toEqual(Array(5).fill('paused'));
    }, { timeout: 10000 });
    await projects.save(document.projectRoot, { ...native, editorialSequences: native.editorialSequences?.map(sequence => ({
      ...sequence, audioMix: { ...sequence.audioMix, clips: [], buses: { master: { gain: 0 } } },
    })) });
    await queue.close();
    queue = new ExportQueue(store, exporter);
    await queue.open();
    service = new SeriesDeliveryService(projects, queue);
    const captured = await get();
    for (const row of captured.items) {
      const snapshot = await store.candidate(row.snapshotId!, row.jobId);
      expect(snapshot.mediaScope).toBe('audio-only');
      expect(snapshot.audioBus).toBe(row.series?.audioStem?.bus);
      expect(snapshot.mediaManifest.map(item => item.kind)).toEqual(Array(snapshot.audioBus === 'mix' ? 4 : 1).fill('audio'));
      expect(snapshot.mediaManifest.some(item => item.assetId === missing.id)).toBe(false);
    }
    for (const row of captured.items) await queue.command({ kind: 'resume', jobId: row.jobId });
    await vi.waitFor(async () => {
      const results = await get();
      expect(results.counts, JSON.stringify(results.items.map(row => ({
        bus: row.series?.audioStem?.bus, state: row.state, reason: row.reason,
      })))).toEqual({ completed: 5 });
    }, { timeout: 30000, interval: 50 });
    expect(renderer.loadFormal).not.toHaveBeenCalled();
    const output = new Map<SeriesAudioBus, ReturnType<typeof wavSamples>>();
    for (const row of (await get()).items) {
      expect(row.stemMedia).toMatchObject({ originMs: 0, durationMs: 6000, channels: 2, sampleRate: 48000,
        codec: 'pcm_s16le', silence: false });
      const proof = await service.command({ kind: 'inspect-artifact', jobId: row.jobId });
      expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: proof }).success).toBe(true);
      expect(proof).toMatchObject({ verification: 'verified', stemMedia: row.stemMedia });
      expect(proof).not.toHaveProperty('media');
      const audio = wavSamples(await readFile(row.outputPath));
      expect(audio.frames).toBe(288000);
      output.set(row.stemMedia!.bus, audio);
    }
    const peak = (bus: SeriesAudioBus, start: number, end: number, channel = 0) => {
      const data = output.get(bus)!;
      let max = 0;
      for (let sample = start * 48; sample < end * 48; sample++) max = Math.max(max, Math.abs(data.sample(sample, channel)));
      return max;
    };
    for (const bus of buses) expect(peak(bus, 2000, 4000)).toBe(0);
    for (const [bus, start, end] of [['dialogue', 620, 1350], ['effects', 1910, 1990],
      ['ambience', 4100, 5100], ['music', 400, 500], ['mix', 400, 500]] as const) {
      expect(peak(bus, start, end)).toBeGreaterThan(1000);
      expect(peak(bus, 5600, 6000)).toBe(0);
    }
    expect(peak('effects', 4000, 5500)).toBe(0);
    expect(peak('ambience', 0, 2000)).toBe(0);
    expect(peak('dialogue', 1400, 6000)).toBe(0);
    expect(peak('music', 700, 1250) / peak('music', 200, 500)).toBeCloseTo(0.25, 2);
    expect(peak('music', 200, 500, 1) / peak('music', 200, 500)).toBeCloseTo(0.25, 2);
    for (let frame = 0; frame < 288000; frame += 103) for (const channel of [0, 1]) {
      const expectedMix = buses.slice(0, 4).reduce((sum, bus) => sum + output.get(bus)!.sample(frame, channel), 0);
      expect(Math.abs(output.get('mix')!.sample(frame, channel) - expectedMix)).toBeLessThanOrEqual(4);
    }
    const repeated = await service.command({ ...action, mode: 'submit' });
    expect(repeated).toMatchObject({ results: buses.map(() => ({ existing: true, state: 'completed' })) });
    await expect(service.command({ ...action, batchId: randomUUID(), mode: 'preview' })).rejects.toThrow('保存版内容已变');
    const reset = await projects.save(document.projectRoot, { ...native, editorialSequences: native.editorialSequences?.map(sequence => ({
      ...sequence, range: { startMs: 2000, endMs: 4000 },
    })) });
    const latest = await service.command({ kind: 'list-source', root: document.projectRoot });
    if (!('sourceSignature' in latest) || !latest.sourceSignature) throw new Error('updated exact saved version missing');
    const selectedDir = path.join(root, 'selected'), blocked = path.join(selectedDir, 'Audio fixture-门停两秒-拟音.wav');
    await mkdir(selectedDir);
    await writeFile(blocked, '保持原始字节');
    const selected = { ...action, batchId: randomUUID(), directory: selectedDir, selectedRange: true, startPaused: false,
      expectedUpdatedAt: reset.project.updatedAt, expectedSourceSignature: latest.sourceSignature, buses: ['effects', 'mix'] as const };
    await service.command({ ...selected, buses: [...selected.buses], mode: 'submit' });
    const selectedStatus = async () => QueuePageSchema.parse(await service.command({ kind: 'status', batchId: selected.batchId }));
    await vi.waitFor(async () => {
      const found = (await selectedStatus()).items;
      const mix = found.find(row => row.series?.audioStem?.bus === 'mix');
      expect(mix?.state, mix?.reason).toBe('completed');
      expect(['failed', 'attention']).toContain(found.find(row => row.series?.audioStem?.bus === 'effects')?.state);
    }, { timeout: 10000 });
    expect((await readFile(blocked)).toString()).toBe('保持原始字节');
    const silence = (await selectedStatus()).items.find(row => row.series?.audioStem?.bus === 'mix')!;
    expect(silence.stemMedia).toMatchObject({ originMs: 2000, durationMs: 2000, silence: true });
    const zero = wavSamples(await readFile(silence.outputPath));
    expect(zero.frames).toBe(96000);
    expect(Array.from({ length: 960 }, (_, index) => zero.sample(index * 100)).every(sample => sample === 0)).toBe(true);
    await writeFile(silence.outputPath, 'replaced');
    expect(await service.command({ kind: 'inspect-artifact', jobId: silence.jobId })).toMatchObject({ verification: 'changed-or-unavailable' });

  } finally { await queue.close(); await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
}, 60000);
