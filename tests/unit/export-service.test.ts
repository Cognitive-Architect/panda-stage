import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { ExportFrameReadySchema, planSpriteSheetGrid } from '../../src/shared/export-types';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION, freezeMp4OutputProfile, freezeVideoOutputProfile } from '../../src/shared/export-output-profile';
import { FileSystemService, type FrameFileSystem } from '../../src/main/services/FileSystemService';
import {
  ExportJobError,
  ExportService,
  type FullProbeMediaAdapter,
  type FrameRenderer,
} from '../../src/main/services/ExportService';
import type {
  AudioProbeResult,
  MuxAudioMixRequest,
  VideoProbeResult,
} from '../../src/shared/ffmpeg-types';
import type {
  ExportFrameReady,
  ExportJobUpdate,
  ExportLoadFormalRequest,
  ExportLoadProbeRequest,
  ExportProbeLoaded,
  ExportRenderFrameRequest,
} from '../../src/shared/export-types';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { ArsenalForegroundActivity } from '../../src/main/services/ArsenalForegroundActivity';
import { encodedTrackKey, frameCheckpointIdentity } from '../../src/main/services/export-frame-checkpoint';
import { frozenVisualInputs } from '../../src/main/services/export-visual-inputs';
import { buildProject } from './domain/testProject';
import { ProjectSchema } from '../../src/domain/models/project';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';

const replacementRace = vi.hoisted(() => ({ outputPath: null as string | null, writes: 0, restoreAttempts: 0 }));
const spriteManifestWrite = vi.hoisted(() => ({ failPath: null as string | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      const [from, to] = args;
      if (typeof from === 'string' && to === replacementRace.outputPath) {
        if (path.basename(path.dirname(from)).startsWith('.panda-old-')) {
          replacementRace.restoreAttempts += 1;
        } else {
          replacementRace.writes += 1;
          await actual.writeFile(to, 'concurrent output', { flag: 'wx' });
        }
      }
      return actual.link(...args);
    },
    open: (...args: Parameters<typeof actual.open>) => {
      const file = typeof args[0] === 'string' ? args[0] : '';
      const expected = spriteManifestWrite.failPath;
      if (expected !== null && (file === expected ||
          path.basename(path.dirname(file)).startsWith('.panda-atlas-') && path.basename(file) === path.basename(expected))) {
        return Promise.reject(new Error('simulated sprite manifest write failure'));
      }
      return actual.open(...args);
    },
  };
});

class MemoryFileSystem implements FrameFileSystem {
  readonly directories = new Map<string, Map<string, Uint8Array>>();
  cleaned: string[] = [];
  inFlight = 0;
  peakInFlight = 0;
  failAtFile: string | null = null;
  successfulWrites: string[] = [];
  cleanupFailure: Error | null = null;
  projectDirectories: string[] = [];
  writeGate: Promise<void> | null = null;
  onWriteStarted: ((inFlight: number) => void) | null = null;
  readonly finalFiles = new Map<string, string>();
  readonly stagingFiles = new Map<string, string>();
  readonly finalOutputEvents: string[] = [];
  prepareFinalOutputCalls = 0;
  commitFinalOutputCalls = 0;
  prepareFormalOutputCalls = 0;
  commitFormalOutputNoReplaceCalls = 0;
  cleanupStagingCalls = 0;
  stagingCleanupFailure: Error | null = null;
  commitGate: Promise<void> | null = null;
  commitStarted: (() => void) | null = null;

  async createJobDirectory(jobId: string): Promise<string> {
    const directory = `/jobs/${jobId}`;
    this.directories.set(directory, new Map());
    return directory;
  }

  async writeFrame(directory: string, fileName: string, bytes: Uint8Array) {
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    this.onWriteStarted?.(this.inFlight);
    if (this.writeGate) await this.writeGate;
    // Keep the asynchronous write boundary; explicit gates model real contention.
    await Promise.resolve();
    this.inFlight -= 1;
    if (fileName === this.failAtFile) {
      throw new Error(`simulated write failure: ${fileName}`);
    }
    this.directories.get(directory)?.set(fileName, bytes);
    this.successfulWrites.push(fileName);
  }

  async writeFrozenAudio(
    directory: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string> {
    this.directories.get(directory)?.set(fileName, bytes);
    return path.join(directory, fileName);
  }

  async listFrameFiles(directory: string): Promise<string[]> {
    return [...(this.directories.get(directory)?.keys() ?? [])].sort();
  }

  async cleanupJobDirectory(directory: string): Promise<void> {
    this.cleaned.push(directory);
    if (this.cleanupFailure) throw this.cleanupFailure;
    this.directories.delete(directory);
  }

  async assertReadableProjectDirectory(directory: string): Promise<string> {
    this.projectDirectories.push(directory);
    return directory;
  }

  async prepareFinalOutput(
    outputPath: string,
    overwrite: boolean,
  ): Promise<string> {
    this.prepareFinalOutputCalls += 1;
    if (this.finalFiles.has(outputPath) && !overwrite) {
      throw new Error(`正式输出已存在且未允许覆盖：${outputPath}。`);
    }
    return outputPath;
  }

  async prepareFormalOutput(outputPath: string): Promise<string> {
    this.prepareFormalOutputCalls += 1;
    return this.prepareFinalOutput(outputPath, false);
  }

  async assertFormalOutputLocation(): Promise<void> {}

  createFinalOutputStagingPath(jobId: string, outputPath: string): string {
    const stagingPath = path.join(
      path.dirname(outputPath),
      `.${path.basename(outputPath, path.extname(outputPath))}.panda-stage-${jobId}-test.mp4`,
    );
    return stagingPath;
  }

  async commitFinalOutput(
    stagingPath: string,
    outputPath: string,
    overwrite: boolean,
  ): Promise<void> {
    this.commitFinalOutputCalls += 1;
    this.finalOutputEvents.push('commit');
    this.commitStarted?.();
    if (this.commitGate) await this.commitGate;
    if (this.finalFiles.has(outputPath) && !overwrite) {
      throw new Error('formal output appeared before commit');
    }
    const stagedContent = this.stagingFiles.get(stagingPath);
    if (!stagedContent) throw new Error('staging output is missing');
    this.finalFiles.set(outputPath, stagedContent);
    this.stagingFiles.delete(stagingPath);
  }

  async commitFormalOutputNoReplace(
    stagingPath: string,
    outputPath: string,
  ): Promise<void> {
    this.commitFormalOutputNoReplaceCalls += 1;
    this.finalOutputEvents.push('commit-no-replace');
    this.commitStarted?.();
    if (this.commitGate) await this.commitGate;
    if (this.finalFiles.has(outputPath)) {
      throw new Error('formal output appeared before exclusive commit');
    }
    const stagedContent = this.stagingFiles.get(stagingPath);
    if (!stagedContent) throw new Error('staging output is missing');
    this.finalFiles.set(outputPath, stagedContent);
    this.stagingFiles.delete(stagingPath);
  }

  async cleanupFinalOutputStaging(stagingPath: string): Promise<void> {
    this.cleanupStagingCalls += 1;
    if (this.stagingCleanupFailure) throw this.stagingCleanupFailure;
    this.stagingFiles.delete(stagingPath);
  }
}

class MemoryRenderer implements FrameRenderer {
  requests: ExportRenderFrameRequest[] = [];
  formalLoads: ExportLoadFormalRequest[] = [];
  failAtFrame: number | null = null;
  cancelledJobs: string[] = [];
  prepared = 0;
  preparedKinds: Array<'probe' | 'formal'> = [];
  releasedJobs: string[] = [];

  cancelJob(jobId: string): boolean {
    this.cancelledJobs.push(jobId);
    return true;
  }

  async prepareJob(kind: 'probe' | 'formal' = 'probe'): Promise<void> {
    this.prepared += 1;
    this.preparedKinds.push(kind);
  }

  releaseJob(jobId: string): void {
    this.releasedJobs.push(jobId);
  }

  async loadProbe(request: ExportLoadProbeRequest): Promise<ExportProbeLoaded> {
    return { jobId: request.jobId, acknowledged: true };
  }

  async loadFormal(request: ExportLoadFormalRequest) {
    this.formalLoads.push(request);
    return { jobId: request.jobId, acknowledged: true as const };
  }

  async renderFrame(request: ExportRenderFrameRequest): Promise<ExportFrameReady> {
    this.requests.push(request);
    if (request.frameIndex === this.failAtFrame) {
      throw new Error(
        `simulated missing asset render failure: frame ${request.frameIndex}`,
      );
    }
    const settings = this.formalLoads.at(-1)?.renderSettings;
    const width = settings?.width ?? 1920;
    const height = settings?.height ?? 1080;
    const pngBytes = Buffer.alloc(26);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(pngBytes);
    pngBytes.writeUInt32BE(width, 16);
    pngBytes.writeUInt32BE(height, 20);
    return {
      ...request,
      width,
      height,
      pngBytes,
    };
  }
}

it('bounds a single sprite sheet before preparing the renderer', () => {
  expect(planSpriteSheetGrid(5, 1920, 1080)).toEqual({ columns: 2, rows: 3, width: 3840, height: 3240 });
  expect(() => planSpriteSheetGrid(100, 1920, 1080)).toThrow('PNG');
  expect(() => planSpriteSheetGrid(0, 100, 100)).toThrow();
});

it('assembles a pair from the formal ranged schedule, and leaves no output when cancelled', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'panda-sprite-sheet-'));
  const fileSystem = new MemoryFileSystem();
  fileSystem.createJobDirectory = async (jobId) => {
    const directory = await mkdtemp(path.join(parent, 'staging-'));
    fileSystem.directories.set(directory, new Map([['job', Buffer.from(jobId)]]));
    return directory;
  };
  const cleanMemory = fileSystem.cleanupJobDirectory.bind(fileSystem);
  fileSystem.cleanupJobDirectory = async (directory) => {
    await unlink(path.join(directory, 'sprite-sheet.png')).catch(() => undefined);
    await rmdir(directory);
    await cleanMemory(directory);
  };
  const header = (width: number, height: number) => {
    const bytes = Buffer.alloc(26);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes[24] = 8;
    bytes[25] = 6;
    return bytes;
  };
  const renderer = new MemoryRenderer();
  const render = renderer.renderFrame.bind(renderer);
  renderer.renderFrame = async (request) => ({ ...await render(request), pngBytes: header(1920, 1080) });
  const adapter = new MemoryMediaAdapter(fileSystem);
  const encoder = Object.assign(adapter, {
    async encodeSpriteSheet(request: { outputPath: string; columns: number; rows: number; frameCount: number }) {
      expect(request).toMatchObject({ columns: 2, rows: 3, frameCount: 5 });
      await writeFile(request.outputPath, header(3840, 3240));
    },
  });
  const project = buildProject();
  const service = new ExportService(renderer, fileSystem, encoder);
  const output = path.join(parent, 'sprites');
  const cancelledOutput = path.join(parent, 'sprites-cancelled');
  const incompleteOutput = path.join(parent, 'sprites-incomplete');
  const frozen = (targetPath: string) => ({
    candidate: { project, pngSequence: { shotId: project.shots[0]!.id, spriteSheet: true, transparent: true,
      range: { startMs: 42, endMs: 290 } }, renderSettings: { width: 1920, height: 1080, fps: 24 },
      outputIntent: { targetPath }, cameraMode: 'static' }, media: [],
  }) as unknown as FrozenExportInput;
  try {
    const job = service.startPngSequenceExport(frozen(output), async () => {});
    await expect(job.completion).resolves.toEqual({ outputPath: output });
    expect((await readdir(output)).sort()).toEqual(['sprite-sheet.json', 'sprite-sheet.png']);
    const manifest = JSON.parse(await readFile(path.join(output, 'sprite-sheet.json'), 'utf8'));
    expect(manifest.meta).toEqual({ image: 'sprite-sheet.png', size: { w: 3840, h: 3240 }, fps: 24, origin: 'top-left', units: 'px' });
    expect(manifest.frames.map(({ timeMs }: { timeMs: number }) => timeMs)).toEqual(
      renderer.requests.map(({ timeMs }) => timeMs),
    );
    expect(manifest.frames[0]).toMatchObject({ index: 0, timeMs: 83, frame: { x: 0, y: 0, w: 1920, h: 1080 } });
    expect(manifest.frames[4]).toMatchObject({ index: 4, frame: { x: 0, y: 2160, w: 1920, h: 1080 }, trimmed: false, rotated: false });
    expect(renderer.formalLoads[0]).toMatchObject({ initialSourceTimeMs: 83 });
    expect(renderer.formalLoads[0]?.solidClear).toBeUndefined();

    spriteManifestWrite.failPath = path.join(incompleteOutput, 'sprite-sheet.json');
    const failed = service.startPngSequenceExport(frozen(incompleteOutput), async () => {});
    await expect(failed.completion).rejects.toThrow('simulated sprite manifest write failure');
    expect(service.getJob(failed.jobId)).toMatchObject({ status: 'failed' });
    expect(await readdir(parent)).toEqual(['sprites']);
    spriteManifestWrite.failPath = null;

    const unsubscribe = service.subscribe((update) => {
      if (update.completedFrames === 1 && update.status === 'running') service.cancelJob(update.jobId);
    });
    const cancelled = service.startPngSequenceExport(frozen(cancelledOutput), async () => {});
    await expect(cancelled.completion).rejects.toBeInstanceOf(ExportJobError);
    unsubscribe();
    expect(service.getJob(cancelled.jobId)?.status).toBe('cancelled');
    expect(await readdir(parent)).toEqual(['sprites']);
  } finally {
    spriteManifestWrite.failPath = null;
    for (const file of await readdir(output).catch(() => [])) await unlink(path.join(output, file));
    await rmdir(output).catch(() => undefined);
    await rmdir(parent);
  }
});

it('passes both occurrence clocks to the PNG worker only for supported editorial cuts', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-png-cuts-'));
  try {
    const base = buildProject(), id = crypto.randomUUID();
    const shot = { ...base.shots[0]!, durationMs: 3000, dialogues: [], audioClips: [], timelineEvents: [] };
    const samples = [958, 1000, 1042];
    for (const mode of ['cuts', 'suppressed', 'dissolve'] as const) {
      const occurrences = [0, 500].map((sourceInMs, i) => ({ id: crypto.randomUUID(), shotId: shot.id,
        sourceInMs, sourceOutMs: sourceInMs + 1000,
        ...(i && mode === 'dissolve' ? { transitionIn: { kind: 'dissolve', durationMs: 100 } } : {}) }));
      const project = { ...base, shots: [shot], activeEditorialSequenceId: id,
        editorialSequences: [{ id, name: '重复出场', occurrences, ...(mode === 'suppressed' ? { subtitleCues: [] } : {}) }] };
      const renderer = new MemoryRenderer();
      const clocks: number[][] = [];
      const encodeDirectPngBatch: NonNullable<FrameRenderer['encodeDirectPngBatch']> = async args => {
        clocks.push(...args.frames.map(frame => [frame.timeMs, frame.shotLocalTimeMs]));
        return { requestId: crypto.randomUUID(), jobId: args.jobId, ok: false, error: 'exercise fallback' };
      };
      const service = new ExportService(Object.assign(renderer, { encodeDirectPngBatch }), new MemoryFileSystem());
      const input = { candidate: { project, scope: { kind: 'range', startMs: 900, endMs: 1100 },
        pngSequence: { shotId: shot.id, transparent: false }, renderSettings: { fps: 24, width: 1920, height: 1080, fit: 'fit' },
        outputIntent: { targetPath: path.join(root, mode) }, cameraMode: 'static' }, media: [] } as unknown as FrozenExportInput;
      await service.startPngSequenceExport(input, async () => {}, samples).completion;
      expect(clocks).toEqual(mode === 'cuts' ? [[958, 958], [1000, 500], [1042, 542]] : []);
      expect(renderer.requests.map(row => row.timeMs)).toEqual(samples);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('keeps the local PNG clock and a valid hidden snapshot when an edit sequence uses other shots', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-local-png-'));
  try {
    const base = buildProject(), selected = base.shots[0]!;
    const cut = { ...selected, id: crypto.randomUUID(), name: '剪辑用镜头', layers: [], backgroundLayerId: null };
    const project = ProjectSchema.parse({ ...base, shots: [cut, selected], editorialSequences: [{
      id: crypto.randomUUID(), name: '麻袋二次出场', occurrences: [0, 1].map(() => ({
        id: crypto.randomUUID(), shotId: cut.id, sourceInMs: 0, sourceOutMs: 1000,
      })),
    }] });
    const renderer = new MemoryRenderer();
    const service = new ExportService(renderer, new MemoryFileSystem());
    const output = path.join(root, 'frames');
    const input = { candidate: { project, pngSequence: { shotId: selected.id, transparent: false,
      range: { startMs: 500, endMs: 666 } }, renderSettings: { fps: 24 }, outputIntent: { targetPath: output },
      cameraMode: 'static' }, media: [] } as unknown as FrozenExportInput;
    const job = service.startPngSequenceExport(input, async () => {});
    await job.completion;
    const loaded = renderer.formalLoads[0]!;
    expect(ProjectSchema.parse(loaded.project).shots).toEqual([selected]);
    expect(loaded.initialSourceTimeMs).toBe(500);
    expect(renderer.requests.map(row => row.shotLocalTimeMs)).toEqual([500, 541, 583, 625]);
    expect(project.editorialSequences?.[0]?.occurrences).toHaveLength(2);
    expect(project.shots).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('exports contiguous Shot-local PNG frames and never publishes an interrupted sequence', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'panda-png-sequence-'));
  const existing = path.join(parent, 'existing.txt');
  const output = path.join(parent, 'frames');
  const partial = path.join(parent, 'frames-2');
  await writeFile(existing, 'owned by the user');
  const project = buildProject();
  const selected = project.shots[0]!;
  const renderer = new MemoryRenderer();
  const service = new ExportService(renderer, new MemoryFileSystem());
  const frozen = (targetPath: string, transparent: boolean) => ({
    candidate: { project, pngSequence: { shotId: selected.id, transparent, range: { startMs: 42, endMs: 166 } },
      renderSettings: { fps: 24 }, outputIntent: { targetPath }, cameraMode: 'static' }, media: [],
  }) as unknown as FrozenExportInput;
  const assertTarget = async () => {};
  try {
    const job = service.startPngSequenceExport(frozen(output, true), assertTarget);
    await expect(job.completion).resolves.toEqual({ outputPath: output });
    expect(await readdir(output)).toEqual(['frame_000000.png', 'frame_000001.png']);
    expect(renderer.requests.map(({ frameIndex, shotLocalTimeMs }) => [frameIndex, shotLocalTimeMs])).toEqual([[0, 83], [1, 125]]);
    expect(renderer.formalLoads[0]?.solidClear).toBeUndefined();
    expect(await readFile(existing, 'utf8')).toBe('owned by the user');

    const late = path.join(parent, 'late-arrival');
    let checks = 0;
    const raced = service.startPngSequenceExport(frozen(late, true), async () => {
      if (++checks === 2) {
        await mkdir(late);
        await writeFile(path.join(late, 'user.txt'), 'keep');
      }
    });
    await expect(raced.completion).rejects.toBeInstanceOf(ExportJobError);
    expect(checks).toBe(2);
    expect(await readdir(late)).toEqual(['user.txt']);
    expect(await readFile(path.join(late, 'user.txt'), 'utf8')).toBe('keep');
    await unlink(path.join(late, 'user.txt'));
    await rmdir(late);

    const occupied = service.startPngSequenceExport(frozen(output, true), assertTarget);
    await expect(occupied.completion).rejects.toBeInstanceOf(ExportJobError);
    expect(await readdir(output)).toEqual(['frame_000000.png', 'frame_000001.png']);

    const cancelOnFirst = service.subscribe((update) => {
      if (update.completedFrames === 1 && update.status === 'running') service.cancelJob(update.jobId);
    });
    const incomplete = service.startPngSequenceExport(frozen(partial, false), assertTarget);
    await expect(incomplete.completion).rejects.toBeInstanceOf(ExportJobError);
    cancelOnFirst();
    expect(renderer.formalLoads.at(-1)?.solidClear).toBe(true);
    expect(service.getJob(incomplete.jobId)).toMatchObject({ status: 'cancelled', completedFrames: 1 });
    await expect(readdir(partial)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readdir(parent)).sort()).toEqual(['existing.txt', 'frames']);
    expect(await readFile(existing, 'utf8')).toBe('owned by the user');
  } finally {
    for (const directory of [output, partial]) {
      const files = await readdir(directory).catch(() => []);
      await Promise.all(files.map(name => unlink(path.join(directory, name))));
      await rmdir(directory).catch(() => undefined);
    }
    await unlink(existing);
    await rmdir(parent);
  }
});

const probeResult: VideoProbeResult = {
  codecName: 'h264',
  pixelFormat: 'yuv420p',
  width: 1_920,
  height: 1_080,
  fps: 24,
  frameCount: 72,
  durationSeconds: 3,
  hasAudio: true,
  audioCodecName: 'aac',
  audioSampleRate: 48_000,
  audioChannels: 1,
  audioStartSeconds: 0,
  audioDurationSeconds: 3.4,
  audioStreamCount: 1,
  formatDurationSeconds: 3.4,
  raw: {},
};

function exportAudioClips(sourcePath: string) {
  return [
    {
      clipId: '70000000-0000-4000-8000-000000000660',
      assetId: '10000000-0000-4000-8000-000000000660',
      role: 'dialogue' as const,
      sourcePath,
      startMs: 400,
      endMs: 3_400,
      offsetMs: 200,
      volume: 1.8,
    },
  ];
}

class MemoryMediaAdapter implements FullProbeMediaAdapter {
  encodeRequests: Array<Record<string, unknown>> = [];
  muxRequests: Array<Record<string, unknown>> = [];
  probeRequests: string[] = [];
  audioProbeRequests: string[] = [];
  signals: AbortSignal[] = [];
  blockEncode = false;
  encodeStarted: (() => void) | null = null;
  activeProcesses = 0;
  blockMux = false;
  muxFailure: Error | null = null;
  muxStarted: (() => void) | null = null;
  blockProbe = false;
  probeStarted: (() => void) | null = null;
  probeFailure: Error | null = null;
  result = probeResult;

  constructor(private readonly fileSystem: MemoryFileSystem) {}

  private async waitForCancellation(
    signal: AbortSignal | undefined,
    message: string,
  ): Promise<void> {
    this.activeProcesses = 1;
    await new Promise<void>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          this.activeProcesses = 0;
          reject(new Error(message));
        },
        { once: true },
      );
    });
  }

  async encodePngSequence(
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    this.encodeRequests.push(request);
    const outputPath = String(request.outputPath);
    const outputDirectory = path.dirname(outputPath);
    const isFormalSilentIntermediate =
      /^formal-silent\.(?:mp4|webm)$/u.test(path.basename(outputPath));
    if (
      !isFormalSilentIntermediate &&
      this.fileSystem.directories.has(outputDirectory)
    ) {
      this.fileSystem.directories
        .get(outputDirectory)
        ?.set(path.basename(outputPath), new Uint8Array([1]));
    } else if (!isFormalSilentIntermediate && request.overwrite === false) {
      this.fileSystem.stagingFiles.set(outputPath, 'silent video');
    }
    if (signal) this.signals.push(signal);
    if (!this.blockEncode) return;
    this.activeProcesses = 1;
    this.encodeStarted?.();
    await new Promise<void>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          this.activeProcesses = 0;
          reject(new Error('controlled encoding cancellation'));
        },
        { once: true },
      );
    });
  }

  async muxAudioMix(
    request: MuxAudioMixRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    this.muxRequests.push(request as unknown as Record<string, unknown>);
    if (signal) this.signals.push(signal);
    const stagingPath = String(request.outputPath);
    this.fileSystem.finalOutputEvents.push('mux');
    if (this.muxFailure) throw this.muxFailure;
    this.fileSystem.stagingFiles.set(
      stagingPath,
      request.audioMixPlan.preserveSilentTail === true
        ? 'new video with audio'
        : 'new video',
    );
    if (this.blockMux) {
      this.muxStarted?.();
      await this.waitForCancellation(signal, 'controlled mux cancellation');
    }
  }

  async probeAudioFile(
    audioPath: string,
    signal?: AbortSignal,
  ): Promise<AudioProbeResult> {
    this.audioProbeRequests.push(audioPath);
    if (signal) this.signals.push(signal);
    return {
      codecName: 'pcm_s16le',
      sampleRate: 48_000,
      channels: 1,
      durationSeconds: 3,
      raw: {},
    };
  }

  async probeVideo(
    videoPath: string,
    signal?: AbortSignal,
  ): Promise<VideoProbeResult> {
    this.probeRequests.push(videoPath);
    if (signal) this.signals.push(signal);
    this.fileSystem.finalOutputEvents.push('probe');
    if (!this.fileSystem.stagingFiles.has(videoPath)) {
      throw new Error('probe did not receive staging output');
    }
    if (this.probeFailure) throw this.probeFailure;
    if (this.blockProbe) {
      this.probeStarted?.();
      await this.waitForCancellation(signal, 'controlled probe cancellation');
    }
    return this.result;
  }

  getActiveProcessCount(): number {
    return this.activeProcesses;
  }
}

describe('ExportService', () => {
  it.each([false, true])('uses bounded RGBA for formal video and retries frozen PNG on a stale payload (%s)', async (stale) => {
    const renderer = Object.assign(new MemoryRenderer(), { supportsRawRgba: true });
    const original = renderer.renderFrame.bind(renderer);
    renderer.renderFrame = async request => {
      const { rgbaAttemptId, ...identity } = request;
      if (!rgbaAttemptId) return original(request);
      renderer.requests.push(request);
      return {
        ...identity, width: 2, height: 2,
        rgbaAttemptId: stale && request.frameIndex === 1 ? '10000000-0000-4000-8000-000000000099' : rgbaAttemptId,
        rgbaBytes: Uint8Array.from({ length: 16 }, () => request.frameIndex + 1),
      };
    };
    const fileSystem = new MemoryFileSystem();
    const received: number[] = [];
    const media = Object.assign(new MemoryMediaAdapter(fileSystem), {
      encodeRawVideoStream: vi.fn<NonNullable<FullProbeMediaAdapter['encodeRawVideoStream']>>(async (request, stream) => {
        for await (const chunk of stream) received.push(...chunk);
        fileSystem.stagingFiles.set(request.outputPath, 'encoded');
      }),
    });
    media.result = {
      ...probeResult, width: 2, height: 2, frameCount: 2, durationSeconds: 2 / 24,
      hasAudio: false, audioStreamCount: 0,
    };
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 80, audioClips: [] }] },
      projectRoot: '/project', cameraMode: 'static',
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 2, height: 2, audio: false }, 'mp4'),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    const result = await new ExportService(renderer, fileSystem, media).startFormalExport(input, async () => undefined).completion;
    expect(result.completedFrames).toBe(2);
    expect(result.exportStats).toMatchObject({
      renderedFrames: 2, discardedCaptures: stale ? 2 : 0, encoderInputFrames: 2,
      fallbacks: stale ? ['rgba'] : [], route: stale ? 'sequence' : 'pipe',
    });
    expect(media.encodeRawVideoStream).toHaveBeenCalledTimes(1);
    expect(media.encodeRawVideoStream.mock.calls[0]?.[0]).toMatchObject({ width: 2, height: 2, fps: 24, frameCount: 2 });
    expect(renderer.formalLoads[0]?.rgbaAttemptId).toBeTruthy();
    expect(fileSystem.commitFormalOutputNoReplaceCalls).toBe(1);
    if (stale) {
      expect(renderer.formalLoads).toHaveLength(2);
      expect(renderer.formalLoads[1]?.rgbaAttemptId).toBeUndefined();
      expect(renderer.requests.slice(2).map(request => request.timeMs)).toEqual(renderer.requests.slice(0, 2).map(request => request.timeMs));
      expect(media.encodeRequests).toHaveLength(1);
      expect(fileSystem.successfulWrites).toHaveLength(2);
      expect(result.deliveryWarnings).toEqual([expect.stringContaining('兼容 PNG')]);
    } else {
      expect(received).toEqual([...new Array(16).fill(1), ...new Array(16).fill(2)]);
      expect(result.render.peakPendingWrites).toBeLessThanOrEqual(2);
      expect(media.encodeRequests).toHaveLength(0);
      expect(fileSystem.successfulWrites).toHaveLength(0);
    }
  });

  it('reuses a published still across tasks, preserving CFR and invalidating changed frozen pixels', async () => {
    const renderer = Object.assign(new MemoryRenderer(), { supportsRawRgba: true, visualCacheIdentity: 'fixture-memory-rgba' });
    renderer.renderFrame = async request => {
      renderer.requests.push(request);
      return { ...request, rgbaAttemptId: request.rgbaAttemptId!, width: 2, height: 2,
        rgbaBytes: new Uint8Array(16).fill(request.frameIndex + 1) };
    };
    const fs = new MemoryFileSystem();
    const output: number[] = [];
    const media = Object.assign(new MemoryMediaAdapter(fs), {
      encodeRawVideoStream: vi.fn<NonNullable<FullProbeMediaAdapter['encodeRawVideoStream']>>(async (request, stream) => {
        for await (const bytes of stream) output.push(...bytes);
        fs.stagingFiles.set(request.outputPath, 'encoded');
      }),
    });
    media.result = { ...probeResult, width: 2, height: 2, frameCount: 6,
      durationSeconds: 6 / 24, hasAudio: false, audioStreamCount: 0 };
    const project = buildProject();
    const first = { ...project.shots[0]!, durationMs: 125, dialogues: [], audioClips: [], timelineEvents: [],
      layers: project.shots[0]!.layers.filter(layer => layer.source.kind === 'asset') };
    const second = { ...first, id: '50000000-0000-4000-8000-000000000099', camera: { mode: 'static' } };
    const images = first.layers.flatMap(layer => layer.source.kind === 'asset' ? [{
      kind: 'image', assetId: layer.source.assetId, mimeType: 'image/png',
      bytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16) })),
    }] : []);
    const manifest = (frozenImages: typeof images) => frozenImages.map(item => ({
      ...item, sha256: createHash('sha256').update(item.bytes).digest('hex'),
    }));
    const input = { candidate: {
      project: { ...project, shots: [first, second] }, projectRoot: '/project', cameraMode: 'static',
      projectId: project.id, openInstanceId: 10, mediaManifest: manifest(images),
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 2, height: 2, audio: false }, 'mp4'),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: images } as unknown as FrozenExportInput;
    const service = new ExportService(renderer, fs, media);
    const result = await service.startFormalExport(input, async () => undefined).completion;
    expect(renderer.requests.map(r => r.frameIndex)).toEqual([0, 3, 4, 5]);
    expect(result).toMatchObject({ completedFrames: 6, render: { reusedVisualFrames: 2 } });
    expect(service.getJob(result.jobId)?.exportStats).toMatchObject({
      renderedFrames: 4, visualReuseFrames: 2, checkpointFrames: 0, encodedReuseFrames: 0,
      encoderInputFrames: 6, encoderInputBytes: 96, renderedByShot: { [first.id]: 1, [second.id]: 3 },
    });
    expect(output.filter((_, i) => i % 16 === 0)).toEqual([1, 1, 1, 4, 5, 6]);

    const repeat = (name: string, sources = images) => service.startFormalExport({ media: sources,
      candidate: { ...input.candidate, revision: 2, mediaManifest: manifest(sources),
        project: { ...project, shots: [first, { ...second, name: 'Edited second shot' }] },
        outputIntent: { ...input.candidate.outputIntent, targetPath: name } },
    } as unknown as FrozenExportInput, async () => undefined).completion;
    renderer.requests.length = 0;
    expect(await repeat('/second.mp4')).toMatchObject({ completedFrames: 6, render: { reusedVisualFrames: 3 } });
    expect(renderer.requests.map(r => r.frameIndex)).toEqual([3, 4, 5]);
    const changed = images.map(item => item.assetId === images[0]?.assetId ? {
      ...item, bytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) })),
    } : item);
    renderer.requests.length = 0;
    await repeat('/third.mp4', changed);
    expect(renderer.requests.map(r => r.frameIndex)).toEqual([0, 3, 4, 5]);

    const discreteSecond = { ...second, camera: undefined, timelineEvents: [{
      id: '50000000-0000-4000-8000-000000000098', layerId: second.layers[0]!.id,
      type: 'visibility' as const, startMs: 42, endMs: 42, visible: false,
    }] };
    const renderTwo = (name: string, nextShot = discreteSecond) => service.startFormalExport({ media: images,
      candidate: { ...input.candidate, project: { ...project, shots: [first, nextShot] },
        outputIntent: { ...input.candidate.outputIntent, targetPath: name } },
    } as unknown as FrozenExportInput, async () => undefined).completion;
    renderer.requests.length = 0;
    await renderTwo('/discrete.mp4');
    expect(renderer.requests.map(r => r.frameIndex)).toEqual([3, 5]);
    renderer.requests.length = 0;
    expect(await renderTwo('/discrete-repeat.mp4')).toMatchObject({
      completedFrames: 6, render: { reusedVisualFrames: 6 },
    });
    expect(renderer.requests).toEqual([]);
    const editedSecond = { ...discreteSecond, layers: discreteSecond.layers.map(layer => ({ ...layer, x: layer.x + 10 })) };
    await renderTwo('/discrete-edited.mp4', editedSecond);
    expect(renderer.requests.map(r => r.frameIndex)).toEqual([3, 5]);
  });

  it.each([[2, false, false], [3, false, false], [3, true, false], [3, false, true], [3, 'fallback', false]] as const)(
    'uses %i renderers for straight cuts, live switch %s, late helper %s, in order', async (count, toggle, late) => {
    const modes: string[] = [];
    let jobId = '';
    const [primary, ...helpers] = Array.from({ length: count }, () => {
      const renderer = Object.assign(new MemoryRenderer(), { supportsRawRgba: true });
      renderer.renderFrame = async request => {
        jobId = request.jobId;
        renderer.requests.push(request);
        return { ...request, width: 2, height: 2, rgbaAttemptId: request.rgbaAttemptId!,
          rgbaBytes: new Uint8Array(16).fill(request.frameIndex) };
      };
      return renderer;
    });
    const fs = new MemoryFileSystem();
    const received: number[] = [];
    const adapter = Object.assign(new MemoryMediaAdapter(fs), {
      encodeRawVideoStream: vi.fn<NonNullable<FullProbeMediaAdapter['encodeRawVideoStream']>>(async (request, stream) => {
        for await (const bytes of stream) for (let i = 0; i < bytes.length; i += 16) {
          received.push(bytes[i]);
          if (!toggle) continue;
          if (toggle === 'fallback' && bytes[i] === 0) {
            expect(service.getJob(jobId)?.drawing?.mode).toBe('quiet');
            expect(helpers.every(helper => !helper.requests.length)).toBe(true);
          }
          const mode = bytes[i] === 6 ? 'quiet' : bytes[i] === 19 ? 'balanced' : bytes[i] === 34 ? 'full' : undefined;
          if (mode) {
            expect(service.setDrawingMode('unrelated', mode)).toBe(false);
            expect(service.setDrawingMode(jobId, mode)).toBe(true);
          }
          if ([14, 29, 44].includes(bytes[i])) {
            const state = service.getJob(jobId)?.drawing;
            modes.push(state?.mode + '/' + state?.workers);
          }
        }
        fs.stagingFiles.set(request.outputPath, 'encoded');
      }),
    });
    adapter.result = { ...probeResult, width: 2, height: 2, frameCount: 96, durationSeconds: 4,
      hasAudio: false, audioStreamCount: 0 };
    const base = buildProject();
    const fallback = toggle === 'fallback';
    const shot = { ...base.shots[0]!, durationMs: fallback ? 4000 : 3000, dialogues: [], audioClips: [] };
    const id = crypto.randomUUID();
    if (fallback) Object.assign(primary!, {
      encodeDirectVideoBatch: (async ({ jobId }) => ({ requestId: crypto.randomUUID(), jobId, ok: false,
        error: 'exercise quiet fallback' })) satisfies NonNullable<FrameRenderer['encodeDirectVideoBatch']>,
    });
    const project = { ...base, shots: [shot], activeEditorialSequenceId: id, editorialSequences: [{
      id, name: '两次出场', occurrences: [0, 500].map(start => ({ id: crypto.randomUUID(), shotId: shot.id,
        sourceInMs: start, sourceOutMs: start + 2000 })),
    }] };
    const input = { candidate: { project, projectRoot: '/project', cameraMode: 'static',
      ...(fallback && { scope: { kind: 'shot', shotId: shot.id } }),
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 2, height: 2, audio: false }, 'mp4'),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    let extraChecks = 0;
    const service = new ExportService(primary!, fs, adapter, undefined, undefined, undefined, (_, slot) => {
      if (slot === 2 && late && ++extraChecks === 1) return undefined;
      return helpers[slot - 1];
    });
    if (fallback) service.subscribe(update => {
      if (update.phase === 'preparing' && update.drawing?.mode === 'balanced') service.setDrawingMode(update.jobId, 'quiet');
    });
    await service.startFormalExport(input, async () => undefined).completion;
    if (late) expect(extraChecks).toBe(2);
    expect(received).toEqual(Array.from({ length: 96 }, (_, i) => i));
    for (const helper of helpers) {
      expect(helper.requests.length).toBeGreaterThan(0);
      expect(helper.releasedJobs.length).toBeGreaterThan(0);
    }
    if (toggle) {
      expect(modes).toEqual(['quiet/1', 'balanced/2', 'full/3']);
      expect(service.setDrawingMode(jobId, 'quiet')).toBe(false);
    }
    const requests = [primary!, ...helpers].flatMap(window => window.requests).sort((a, b) => a.frameIndex - b.frameIndex);
    expect(requests).toHaveLength(96);
    expect(requests[48]).toMatchObject({ frameIndex: 48, shotLocalTimeMs: fallback ? 2000 : 500, timeMs: 2000 });
  });

  it('bounds the raw sink at two 720p frames while consuming in capture order', async () => {
    const width = 1280;
    const height = 720;
    const renderer = Object.assign(new MemoryRenderer(), { supportsRawRgba: true });
    let reachedBackpressure!: () => void;
    const twoFrames = new Promise<void>(resolve => { reachedBackpressure = resolve; });
    renderer.renderFrame = async request => {
      renderer.requests.push(request);
      if (renderer.requests.length === 2) reachedBackpressure();
      return { ...request, width, height, rgbaAttemptId: request.rgbaAttemptId!,
        rgbaBytes: new Uint8Array(width * height * 4).fill(request.frameIndex + 1) };
    };
    const fs = new MemoryFileSystem();
    let drain!: () => void;
    const waitForDrain = new Promise<void>(resolve => { drain = resolve; });
    const received: number[] = [];
    const media = Object.assign(new MemoryMediaAdapter(fs), {
      encodeRawVideoStream: vi.fn<NonNullable<FullProbeMediaAdapter['encodeRawVideoStream']>>(async (request, stream) => {
        await waitForDrain;
        for await (const bytes of stream) {
          for (let i = 0; i < bytes.byteLength; i += width * height * 4) received.push(bytes[i]);
        }
        fs.stagingFiles.set(request.outputPath, 'encoded');
      }),
    });
    media.result = { ...probeResult, width, height, frameCount: 3, durationSeconds: 3 / 24,
      hasAudio: false, audioStreamCount: 0 };
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 125, audioClips: [] }] },
      projectRoot: '/project', cameraMode: 'static',
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, audio: false }, 'mp4'),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    const job = new ExportService(renderer, fs, media).startFormalExport(input, async () => undefined);
    try {
      await twoFrames;
      await new Promise(resolve => setImmediate(resolve));
      expect(renderer.requests).toHaveLength(2);
    } finally {
      drain();
    }
    const result = await job.completion;
    expect(received).toEqual([1, 2, 3]);
    expect(result.render.peakPendingWrites).toBe(2);
  });

  it('starts the accepted snapshot after an immediate capture, ahead of the next observation', async () => {
    const renderer = new MemoryRenderer();
    const fs = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fs);
    media.result = { ...probeResult, frameCount: 12, durationSeconds: 0.5, hasAudio: false, audioStreamCount: 0 };
    const service = new ExportService(renderer, fs, media);
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 500, audioClips: [] }] },
      projectRoot: '/project', cameraMode: 'static', renderSettings: freezeMp4OutputProfile(),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    const release = await service.acquireForegroundRenderer(new AbortController().signal);
    const start = vi.fn(() => service.startFormalExport(input, async () => undefined));
    const pending = service.startAfterForeground(start, new AbortController().signal);
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    release();
    const next = service.acquireForegroundRenderer(new AbortController().signal);
    const job = await pending;
    expect(start).toHaveBeenCalledOnce();
    (await next)();
    await job.completion;
    expect(renderer.requests).toHaveLength(12);
  });

  it('drops a cancelled start before the observation releases the renderer', async () => {
    const service = new ExportService(new MemoryRenderer(), new MemoryFileSystem());
    const release = await service.acquireForegroundRenderer(new AbortController().signal);
    const start = vi.fn();
    const stop = new AbortController();
    const pending = service.startAfterForeground(start, stop.signal);
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    release();
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    expect(service.getActiveJobId()).toBeNull();
  });

  it('releases the single formal renderer before software encoding and does not cancel another capture', async () => {
    const renderer = new MemoryRenderer();
    const fs = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fs);
    media.blockEncode = true;
    let encoding!: () => void;
    const encodingStarted = new Promise<void>(resolve => { encoding = resolve; });
    media.encodeStarted = encoding;
    const service = new ExportService(renderer, fs, media);
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 80, audioClips: [] }] },
      projectRoot: '/project', cameraMode: 'static', renderSettings: freezeMp4OutputProfile(),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    const job = service.startFormalExport(input, async () => undefined);
    const failed = expect(job.completion).rejects.toThrow(/取消/);
    expect(service.reservesFrameRenderer()).toBe(true);
    const stop = new AbortController();
    const aborted = expect(service.acquireForegroundRenderer(stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
    stop.abort();
    await aborted;
    const waiting = service.acquireForegroundRenderer(new AbortController().signal);
    await encodingStarted;
    const release = await waiting;
    expect(service.getActiveJobId()).toBe(job.jobId);
    expect(service.reservesFrameRenderer()).toBe(false);
    expect(renderer.releasedJobs).toEqual([job.jobId]);
    expect(service.cancelJob(job.jobId)).toBe(true);
    await failed;
    expect(renderer.cancelledJobs).toEqual([]);
    expect(renderer.releasedJobs).toEqual([job.jobId]);
    release();
  });

  it.each([
    ['key-frame', 4], ['agent-awaited', 8], ['continuous', 12], ['batch-analysis', 32],
  ] as const)('balances actual formal captures against a %s turn', async (priority, share) => {
    const renderer = new MemoryRenderer();
    const fs = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fs);
    const service = new ExportService(renderer, fs, media);
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 2000, audioClips: [] }] },
      projectRoot: '/project', cameraMode: 'static', renderSettings: freezeMp4OutputProfile(),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    // Hold the time cap constant to verify the actual frame quota independently
    // of worker speed. A stalled frame is still never preempted.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1);
    const job = service.startFormalExport(input, async () => undefined);
    const outcome = job.completion.catch(() => undefined);
    let release: (() => void) | undefined;
    try {
      release = await service.acquireForegroundRenderer(new AbortController().signal, priority);
      expect(renderer.requests).toHaveLength(share);
      expect(renderer.releasedJobs).toEqual([job.jobId]);
      expect(service.reservesFrameRenderer()).toBe(false);
    } finally {
      service.cancelJob(job.jobId);
      release?.();
      await outcome;
      clock.mockRestore();
    }
  });

  it.each(['submit', 'edit', 'playback', 'queued-edit', 'queued-idle', 'prepare-quiet'] as const)('serves an awaited frame, then shares direct workers after %s', async activity => {
    let workers: number | undefined;
    const requests: string[] = [];
    const renderer = Object.assign(new MemoryRenderer(), {
      encodeDirectVideoBatch: (async ({ jobId, maxWorkers }) => {
        workers = maxWorkers;
        requests.push(jobId);
        return { requestId: crypto.randomUUID(), jobId, ok: false, error: 'exercise fallback' };
      }) satisfies NonNullable<FrameRenderer['encodeDirectVideoBatch']>,
    });
    const fs = new MemoryFileSystem();
    // The export waited for its frozen snapshot. An edit during that wait must still count.
    const gate = new ArsenalForegroundActivity();
    const queued = activity.startsWith('queued');
    const time = vi.spyOn(performance, 'now').mockReturnValue(0);
    gate.setWindowOpen(true);
    time.mockReturnValue(1000);
    if (queued) gate.setDeliveryQueueActive(true);
    else gate.activity();
    const submitted = queued ? undefined : performance.now();
    time.mockReturnValue(1050);
    if (activity === 'edit' || activity === 'queued-edit') gate.activity();
    if (activity === 'playback') gate.setPlayback({ root: '/project', projectId: 'p', instanceId: 1 }, true);
    time.mockReturnValue(1100);
    const service = new ExportService(renderer, fs, new MemoryMediaAdapter(fs),
      undefined, undefined, undefined, undefined, undefined, since => gate.foregroundWork(since));
    if (activity === 'prepare-quiet') service.subscribe(update => {
      if (update.phase === 'preparing' && update.drawing?.mode === 'balanced') {
        service.setDrawingMode(update.jobId, 'quiet');
      }
    });
    const input = { candidate: {
      project: buildProject(), projectRoot: '/project', cameraMode: 'static',
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false }, 'mp4'),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    const job = service.startFormalExport(input, async () => undefined, undefined, submitted);
    const outcome = job.completion.catch(() => undefined);
    let release: (() => void) | undefined;
    try {
      release = await service.acquireForegroundRenderer(new AbortController().signal);
      expect(service.getJob(job.jobId)?.drawing?.mode).toBe(activity === 'prepare-quiet' ? 'quiet' : 'balanced');
      expect(requests).toEqual([]);
      release();
      release = await service.acquireForegroundRenderer(new AbortController().signal);
      expect(requests).toEqual([job.jobId]);
      if (activity === 'submit' || activity === 'queued-idle') expect(workers).toBeGreaterThan(1); // Low memory can cap balanced at two.
      else expect(workers).toBe(activity === 'playback' ? 2 : 1);
      expect(renderer.requests.length).toBeGreaterThan(0);
    } finally {
      service.cancelJob(job.jobId);
      release?.();
      await outcome;
      gate.stop();
      time.mockRestore();
    }
  });

  it.each([false, true])('hands a foreground batch the only renderer mid-export; cancel background=%s', async cancel => {
    let warmTurns = 0;
    const renderer = Object.assign(new MemoryRenderer(), {
      beginBoundedFormalReuse: () => {
        warmTurns++;
        return () => { warmTurns--; };
      },
    });
    const fs = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fs);
    media.result = { ...probeResult, frameCount: 12, durationSeconds: 0.5, hasAudio: false, audioStreamCount: 0 };
    const service = new ExportService(renderer, fs, media);
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 500, audioClips: [] }] },
      projectRoot: '/project', cameraMode: 'static', renderSettings: freezeMp4OutputProfile(),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    const job = service.startFormalExport(input, async () => undefined);
    const outcome = job.completion.then(result => ({ result }), error => ({ error: error as Error }));
    const release = await service.acquireForegroundRenderer(new AbortController().signal);
    expect(warmTurns).toBe(1);
    const atYield = renderer.requests.length;
    expect(atYield).toBeGreaterThan(0);
    expect(atYield).toBeLessThan(12);
    expect(service.getActiveJobId()).toBe(job.jobId);
    expect(service.reservesFrameRenderer()).toBe(false);
    expect(renderer.releasedJobs).toEqual([job.jobId]);
    const root = await mkdtemp(path.join(tmpdir(), 'panda-foreground-turn-'));
    let observedJobId = '';
    try {
      // Main uses separate job owners but one shared hidden renderer. This
      // starts a real foreground PNG export and publishes both PNG sample slots.
      const observe = new ExportService(renderer, fs);
      const project = buildProject();
      const sourceShot = { ...project.shots[0]!, durationMs: 500 };
      const targetPath = path.join(root, 'samples');
      const foreground = observe.startPngSequenceExport({ candidate: {
        project: { ...project, shots: [sourceShot] }, projectRoot: root, cameraMode: 'static',
        renderSettings: configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'images'),
        scope: { kind: 'shot', shotId: sourceShot.id },
        pngSequence: { shotId: sourceShot.id, transparent: true },
        outputIntent: { targetPath, overwriteApproved: false },
      }, media: [] } as unknown as FrozenExportInput, async () => undefined, [0, 42]);
      observedJobId = foreground.jobId;
      if (cancel) {
        expect(service.cancelJob(job.jobId)).toBe(true);
        expect(await outcome).toMatchObject({ error: { message: expect.stringContaining('取消') } });
        expect(renderer.cancelledJobs).toEqual([]);
        expect(warmTurns).toBe(0);
      }
      expect(await foreground.completion).toEqual({ outputPath: targetPath });
      expect(await readdir(targetPath)).toEqual(['frame_000000.png', 'frame_000001.png']);
      expect(renderer.requests.filter(request => request.jobId === observedJobId).map(request => request.shotLocalTimeMs))
        .toEqual([0, 42]);
      expect(renderer.requests).toHaveLength(atYield + 2);
    } finally {
      release();
      await rm(root, { recursive: true, force: true });
    }
    if (!cancel) {
      expect(await outcome).toMatchObject({ result: { completedFrames: 12, exportStats: { executionWork: {
        encoder: 'software', foregroundYield: { resumedTurns: 1,
          requestWaitMs: expect.any(Number), foregroundHoldMs: expect.any(Number), resumePreparationMs: expect.any(Number) },
      } } } });
      expect(warmTurns).toBe(0);
      expect(renderer.formalLoads.map(load => load.jobId)).toEqual([job.jobId, observedJobId, job.jobId]);
      expect(renderer.requests.filter(request => request.jobId === job.jobId).map(request => request.frameIndex))
        .toEqual(Array.from({ length: 12 }, (_, index) => index));
    }
  });

  it('starts staging independently and cleans it when hidden renderer setup rejects', async () => {
    const fs = new MemoryFileSystem();
    const renderer = new MemoryRenderer();
    const baseCreate = fs.createJobDirectory.bind(fs);
    let created!: () => void;
    const stagingReady = new Promise<void>(resolve => { created = resolve; });
    fs.createJobDirectory = async jobId => {
      const directory = await baseCreate(jobId);
      created();
      return directory;
    };
    renderer.prepareJob = async () => {
      await stagingReady;
      throw new Error('hidden window initialization failed');
    };
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 80, audioClips: [] }] },
      projectRoot: '/project', cameraMode: 'static', renderSettings: freezeMp4OutputProfile(),
      outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
    }, media: [] } as unknown as FrozenExportInput;
    const job = new ExportService(renderer, fs, new MemoryMediaAdapter(fs)).startFormalExport(input, async () => undefined);
    await expect(job.completion).rejects.toThrow('hidden window initialization failed');
    expect(fs.cleaned).toEqual([`/jobs/${job.jobId}`]);
    expect(fs.commitFormalOutputNoReplaceCalls).toBe(0);
    expect(renderer.requests).toHaveLength(0);
  });

  it('starts the hidden renderer immediately when an existing silent.json marker belongs to a different export', async () => {
    const cacheRoot = await mkdtemp(path.join(tmpdir(), 'panda-stale-marker-'));
    const framesDir = path.join(cacheRoot, 'frames');
    try {
      await mkdir(framesDir, { recursive: true });
      await writeFile(path.join(framesDir, 'silent.track'), 'stale full episode');
      await writeFile(path.join(framesDir, 'silent.json'), JSON.stringify({
        key: '0'.repeat(64),
        digest: '1'.repeat(64),
        size: 18,
      }));
      const fs = new MemoryFileSystem();
      const renderer = new MemoryRenderer();
      const base = buildProject();
      const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16) });
      const pngSha = createHash('sha256').update(png).digest('hex');
      const input = {
        candidate: {
          project: base, projectId: base.id, projectRoot: cacheRoot, cameraMode: 'static',
          dirtyAtCapture: false,
          mediaManifest: base.assets.filter(a => a.kind === 'image').map(a => ({
            assetId: a.id, kind: 'image', sourceRelativePath: a.relativePath,
            contentHandleId: '10000000-0000-4000-8000-000000000099', contentRelativePath: a.relativePath,
            mimeType: a.mimeType, sha256: pngSha, byteLength: png.byteLength, usages: [],
          })),
          renderSettings: freezeMp4OutputProfile(),
          outputIntent: { targetPath: path.join(cacheRoot, 'out.mp4'), overwriteApproved: false },
        },
        media: base.assets.filter(a => a.kind === 'image').map(a => ({
          assetId: a.id, kind: 'image', mimeType: a.mimeType, bytes: png,
        })),
      } as unknown as FrozenExportInput;
      const visual = new ExportVisualIntermediate(cacheRoot, 'renderer-id');
      const adapter = Object.assign(new MemoryMediaAdapter(fs), {
        getResumeEncoderIdentity: async () => 'encoder-id',
      });
      // Stop at staging so an unrelated failure cannot count as a deferred start.
      const startupOrder = async (request: FrozenExportInput) => {
        const events: string[] = [];
        renderer.prepareJob = async () => { events.push('renderer'); };
        fs.createJobDirectory = async () => {
          events.push('staging');
          throw new Error('reached staging');
        };
        const job = new ExportService(renderer, fs, adapter, visual).startFormalExport(request, async () => undefined);
        await expect(job.completion).rejects.toThrow('reached staging');
        return events;
      };
      expect(await startupOrder(input)).toEqual(['renderer', 'staging']);

      // A matching silent.json marker for the exact export still defers Chromium launch.
      const visualInputs = frozenVisualInputs(input, input.candidate.project.shots);
      if (visualInputs.reason) throw new Error(visualInputs.reason);
      const attemptId = frameCheckpointIdentity(
        input.candidate, visualInputs, JSON.stringify(['renderer-id', undefined]), 'png', false,
      );
      await writeFile(path.join(framesDir, 'silent.json'), JSON.stringify({
        key: encodedTrackKey(attemptId, 'encoder-id'),
        digest: '1'.repeat(64),
        size: 18,
      }));
      expect(await startupOrder(input)).toEqual(['staging']);

      // An edition marker alone must not defer Chromium when audio is disabled.
      const editionDir = path.join(cacheRoot, 'edition');
      await mkdir(editionDir, { recursive: true });
      await rm(framesDir, { recursive: true, force: true });
      await writeFile(path.join(editionDir, 'silent.track'), 'cached edition');
      await writeFile(path.join(editionDir, 'silent.json'), JSON.stringify({
        key: `mp4-${'a'.repeat(64)}-${attemptId}`,
        digest: '2'.repeat(64),
        size: 14,
      }));
      const silentInput = {
        ...input,
        candidate: {
          ...input.candidate,
          renderSettings: { ...input.candidate.renderSettings, audio: false },
        },
      } as unknown as FrozenExportInput;
      expect(await startupOrder(silentInput)).toEqual(['renderer', 'staging']);
      // The same edition marker defers Chromium when audio is enabled.
      expect(await startupOrder(input)).toEqual(['staging']);
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it('accepts only a tightly packed, scoped RGBA8 frame at the hidden IPC boundary', () => {
    const payload = { jobId: '10000000-0000-4000-8000-000000000011', frameIndex: 0, timeMs: 0,
      shotId: '50000000-0000-4000-8000-000000000031', shotLocalTimeMs: 0, width: 2, height: 2,
      rgbaAttemptId: '10000000-0000-4000-8000-000000000020', rgbaBytes: new Uint8Array(16) };
    expect(ExportFrameReadySchema.safeParse(payload).success).toBe(true);
    expect(ExportFrameReadySchema.safeParse({ ...payload, rgbaBytes: new Uint8Array(15) }).success).toBe(false);
    expect(ExportFrameReadySchema.safeParse({ ...payload, pngBytes: new Uint8Array(16) }).success).toBe(false);
    expect(ExportFrameReadySchema.safeParse({ ...payload, width: 4096, height: 2160, rgbaBytes: new Uint8Array(4096 * 2160 * 4) }).success).toBe(false);
  });

  it('reports where the real replacement kept the old file when a competing target blocks restoration', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-restore-race-'));
    const target = path.join(root, '成片.mp4');
    const old = Buffer.from('original artwork bytes');
    await writeFile(target, old);
    const st = await stat(target, { bigint: true });
    const expected = { canonicalPath: target, fileId: st.ino.toString(16), volumeId: st.dev.toString(16),
      sizeBytes: st.size.toString(), modifiedTimeNs: st.mtimeNs.toString(), changedTimeNs: st.ctimeNs.toString() };
    const real = new FileSystemService(root, { inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }) });
    const fileSystem = Object.assign(new MemoryFileSystem(), {
      async commitFormalOutputReplacement(staging: string, output: string, identity: typeof expected) {
        await writeFile(staging, 'validated new export');
        try { return await real.commitFormalOutputReplacement(staging, output, identity); }
        finally { await real.cleanupFinalOutputStaging(staging); }
      },
    });
    const media = new MemoryMediaAdapter(fileSystem);
    media.result = { ...probeResult, frameCount: 2, durationSeconds: 2 / 24, hasAudio: false, audioStreamCount: 0 };
    const service = new ExportService(new MemoryRenderer(), fileSystem, media);
    const updates: ExportJobUpdate[] = [];
    service.subscribe(event => updates.push(event));
    const input = { candidate: {
      project: { shots: [{ id: '50000000-0000-4000-8000-000000000031', durationMs: 80, audioClips: [] }] },
      projectRoot: root, cameraMode: 'static', renderSettings: freezeMp4OutputProfile(),
      outputIntent: { targetPath: target, overwriteApproved: true, targetIdentity: expected },
    }, media: [] } as unknown as FrozenExportInput;
    try {
      replacementRace.outputPath = target;
      const job = service.startFormalExport(input, async () => {});
      await expect(job.completion).rejects.toBeInstanceOf(ExportJobError);
      expect(replacementRace.writes).toBe(1);
      expect(replacementRace.restoreAttempts).toBe(1);
      const recoveryPath = service.getReplacementRecoveryPath(job.jobId);
      expect(recoveryPath).toBeTruthy();
      expect(path.dirname(path.dirname(recoveryPath!))).toBe(root);
      expect(path.basename(path.dirname(recoveryPath!))).toMatch(/^\.panda-old-/u);
      expect(await readFile(recoveryPath!)).toEqual(old);
      expect(await readFile(target, 'utf8')).toBe('concurrent output');
      expect(updates.at(-1)).toMatchObject({ jobId: job.jobId, status: 'failed', recoveryPath });
      expect(updates.some(update => update.status === 'completed')).toBe(false);
      expect(service.getCompletedOutputPath(job.jobId)).toBeNull();
      expect(service.getReplacementRecoveryPath('unknown')).toBeNull();
    } finally {
      replacementRace.outputPath = null;
      replacementRace.writes = 0;
      replacementRace.restoreAttempts = 0;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('opens the scoped second Shot on its exact first frame and publishes a formal GIF without audio', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const renderSettings = {
      width: 1280, height: 720, fps: 24, format: 'gif', videoCodec: 'gif', audioCodec: null, loop: false,
    };
    media.result = {
      ...probeResult,
      codecName: 'gif', pixelFormat: 'bgra', width: 1280, height: 720,
      fps: 24_000 / 1001, frameCount: 24, durationSeconds: 1,
      hasAudio: false, audioStreamCount: 0,
    };
    const input = {
      candidate: {
        attemptId: '10000000-0000-4000-8000-000000000011',
        snapshotId: '30000000-0000-4000-8000-000000000011',
        project: { shots: [
          { id: '50000000-0000-4000-8000-000000000030', durationMs: 2000, audioClips: [] },
          { id: '50000000-0000-4000-8000-000000000031', durationMs: 1000, audioClips: [{}] },
        ] },
        scope: { kind: 'range', startMs: 2000, endMs: 3000 },
        projectRoot: '/project',
        cameraMode: 'static',
        renderSettings,
        outputIntent: { targetPath: '/output.gif', overwriteApproved: false },
      },
      media: [],
    } as unknown as FrozenExportInput;

    const service = new ExportService(renderer, fileSystem, media);
    const result = await service.startFormalExport(input, async () => undefined).completion;

    expect(renderer.formalLoads[0]).toMatchObject({ initialSourceTimeMs: 2000, renderSettings });
    expect(renderer.requests[0]).toMatchObject({ timeMs: 2000, shotLocalTimeMs: 0,
      shotId: '50000000-0000-4000-8000-000000000031' });
    expect(media.encodeRequests[0]).toMatchObject({ fps: 24, gifLoop: false });
    expect(media.muxRequests).toHaveLength(0);
    expect(result).toMatchObject({ completedFrames: 24, outputPath: '/output.gif' });
    expect(fileSystem.commitFormalOutputNoReplaceCalls).toBe(1);
  });

  it.each([[1280, 30], [1920, 60]] as const)('freezes %i-wide at %i fps through rendering, encoding and probe', async (width, fps) => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const renderSettings = freezeMp4OutputProfile({ width, fps });
    const frameCount = fps === 30 ? 46 : 91;
    const secondShot = '50000000-0000-4000-8000-000000000032';
    media.result = {
      ...probeResult, width, height: renderSettings.height, fps, frameCount,
      durationSeconds: frameCount / fps,
      hasAudio: false, audioStreamCount: 0,
    };
    const input = {
      candidate: {
        attemptId: '10000000-0000-4000-8000-000000000011',
        snapshotId: '30000000-0000-4000-8000-000000000011',
        project: { shots: [
          { id: '50000000-0000-4000-8000-000000000031', durationMs: 1001, audioClips: [] },
          { id: secondShot, durationMs: 501, audioClips: [] },
        ] },
        projectRoot: '/project',
        cameraMode: 'static', renderSettings,
        outputIntent: { targetPath: '/output.mp4', overwriteApproved: false },
      },
      media: [],
    } as unknown as FrozenExportInput;
    const service = new ExportService(renderer, fileSystem, media);
    const updates: ExportJobUpdate[] = [];
    service.subscribe(update => updates.push(update));
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const result = await service.startFormalExport(input, async () => undefined).completion
      .finally(() => clock.mockRestore());
    expect(updates.some(update => update.completedFrames === 1)).toBe(true);
    expect(updates.at(-1)).toMatchObject({ status: 'completed', completedFrames: frameCount });
    expect(updates.filter(update => update.phase === 'rendering' || update.phase === 'writing').length)
      .toBeLessThan(frameCount);
    expect(result.completedFrames).toBe(frameCount);
    expect(renderer.formalLoads[0]?.renderSettings).toEqual(renderSettings);
    expect(renderer.requests[fps]).toMatchObject({ frameIndex: fps, timeMs: 1000, shotLocalTimeMs: 1000 });
    expect(renderer.requests[fps + 1]).toMatchObject({
      shotId: secondShot,
      shotLocalTimeMs: Math.floor(1000 / fps) - 1,
    });
    expect(renderer.requests.at(-1)?.timeMs).toBe(1500);
    expect(media.encodeRequests[0]).toMatchObject({ fps });
    expect(result.probe).toMatchObject({ width, height: renderSettings.height, fps, frameCount });
  });
  it.each([
    [3_000, 72],
    [5_000, 120],
  ])('exports %i ms with %i unique frames and bounded writes', async (durationMs, count) => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    // This case deliberately keeps writes outstanding across a macrotask so
    // removing the production concurrency cap would increase the measured peak.
    fileSystem.onWriteStarted = () => {
      fileSystem.writeGate = new Promise<void>((resolve) => setImmediate(resolve));
    };
    const service = new ExportService(renderer, fileSystem);

    const result = await service.runProbe({ durationMs, fps: 24 });
    const files = await fileSystem.listFrameFiles(result.outputDirectory);

    expect(result.totalFrames).toBe(count);
    expect(result.completedFrames).toBe(count);
    expect(files).toHaveLength(count);
    expect(new Set(files).size).toBe(count);
    expect(files[0]).toBe('frame_000000.png');
    expect(files.at(-1)).toBe(`frame_${String(count - 1).padStart(6, '0')}.png`);
    expect(fileSystem.peakInFlight).toBe(3);
    expect(result.peakPendingWrites).toBe(3);
  });

  it('rejects a duplicate concurrent job with the active Job ID', async () => {
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const renderer = new MemoryRenderer();
    renderer.loadProbe = async (request) => {
      await loadGate;
      return { jobId: request.jobId, acknowledged: true };
    };
    const service = new ExportService(renderer, new MemoryFileSystem());
    const first = service.runProbe({ durationMs: 3_000, fps: 24 });
    const activeJobId = service.getActiveJobId();

    await expect(service.runProbe({ durationMs: 3_000, fps: 24 })).rejects.toThrow(
      activeJobId ?? 'missing active Job ID',
    );
    releaseLoad();
    await first;
  });

  it.each(['render', 'write'] as const)('cleans partial output after a %s failure', async (kind) => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    if (kind === 'render') renderer.failAtFrame = 4;
    if (kind === 'write') fileSystem.failAtFile = 'frame_000004.png';
    const service = new ExportService(renderer, fileSystem);

    let jobError: ExportJobError | null = null;
    try {
      await service.runProbe({ durationMs: 3_000, fps: 24 });
    } catch (error) {
      expect(error).toBeInstanceOf(ExportJobError);
      jobError = error as ExportJobError;
    }
    expect(jobError).not.toBeNull();
    expect(fileSystem.cleaned).toHaveLength(1);
    expect(fileSystem.directories.size).toBe(0);
    expect(service.getActiveJobId()).toBeNull();
    if (kind === 'write') {
      const job = service.getJob(jobError?.jobId ?? 'missing-job-id');
      expect(fileSystem.successfulWrites).not.toContain('frame_000004.png');
      expect(job?.completedFrames).toBe(fileSystem.successfulWrites.length);
      expect(renderer.requests.length).toBeLessThan(10);
    }
  });

  it('cancels between frames and removes partial output', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const service = new ExportService(renderer, fileSystem);
    const originalRender = renderer.renderFrame.bind(renderer);
    renderer.renderFrame = async (request) => {
      const result = await originalRender(request);
      if (request.frameIndex === 2) service.cancelActiveJob();
      return result;
    };

    await expect(service.runProbe({ durationMs: 3_000, fps: 24 })).rejects.toThrow(
      /导出已取消并完成资源清理；可以立即重新导出/,
    );
    expect(fileSystem.directories.size).toBe(0);
  });

  it('exports a frozen formal Shot beyond five seconds as a silent verified MP4', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const totalFrames = 157;
    media.result = {
      ...probeResult,
      frameCount: totalFrames,
      durationSeconds: totalFrames / 24,
      hasAudio: false,
      audioCodecName: null,
      audioSampleRate: null,
      audioChannels: null,
      audioStartSeconds: null,
      audioDurationSeconds: null,
      audioStreamCount: 0,
    };
    const service = new ExportService(renderer, fileSystem, media);
    const input = {
      candidate: {
        attemptId: '10000000-0000-4000-8000-000000000011',
        snapshotId: '30000000-0000-4000-8000-000000000011',
        project: {
          shots: [
            {
              id: '50000000-0000-4000-8000-000000000011',
              durationMs: 6_501,
              audioClips: [],
            },
          ],
        },
        projectRoot: 'C:\\Panda Stage\\Project',
        cameraMode: 'static',
        renderSettings: { width: 1_920, height: 1_080, fps: 24 },
        outputIntent: {
          targetPath: 'C:\\Panda Stage\\Output\\鏡頭.mp4',
          overwriteApproved: false,
        },
      },
      media: [],
    } as unknown as FrozenExportInput;
    let targetChecks = 0;
    const updates: Array<Record<string, unknown>> = [];
    service.subscribe((update) => updates.push(update));
    const handle = service.startFormalExport(input, async () => {
      targetChecks += 1;
    });
    const result = await handle.completion;

    expect(result.totalFrames).toBe(totalFrames);
    expect(result.completedFrames).toBe(totalFrames);
    expect(renderer.formalLoads).toHaveLength(1);
    expect(renderer.preparedKinds).toEqual(['formal']);
    expect(renderer.formalLoads[0]?.project).toEqual(input.candidate.project);
    expect(renderer.requests.at(-1)).toMatchObject({
      frameIndex: 156,
      timeMs: 6_500,
    });
    expect(media.encodeRequests).toHaveLength(1);
    expect(media.encodeRequests[0]).toMatchObject({ fps: 24, overwrite: false });
    expect(media.muxRequests).toHaveLength(0);
    expect(result.probe.hasAudio).toBe(false);
    expect(targetChecks).toBe(2);
    expect(fileSystem.commitFormalOutputNoReplaceCalls).toBe(1);
    expect(service.getCompletedOutputPath(handle.jobId)).toBe(result.outputPath);
    expect(service.getJob(handle.jobId)).toMatchObject({
      attemptId: input.candidate.attemptId,
      snapshotId: input.candidate.snapshotId,
      status: 'completed',
    });
    expect(updates.at(-1)).toMatchObject({
      jobId: handle.jobId,
      attemptId: input.candidate.attemptId,
      snapshotId: input.candidate.snapshotId,
      status: 'completed',
      phase: 'finished',
    });
  });

  it.each([
    [72, '50000000-0000-4000-8000-000000000032'],
    [144, '50000000-0000-4000-8000-000000000033'],
  ])('blocks a render failure at the start of a later Shot (frame %i)', async (frameIndex, shotId) => {
    const renderer = new MemoryRenderer();
    renderer.failAtFrame = frameIndex;
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const project = {
      shots: [
        {
          id: '50000000-0000-4000-8000-000000000031',
          durationMs: 3_000,
          audioClips: [],
        },
        {
          id: '50000000-0000-4000-8000-000000000032',
          durationMs: 3_000,
          audioClips: [],
        },
        {
          id: '50000000-0000-4000-8000-000000000033',
          durationMs: 3_000,
          audioClips: [],
        },
      ],
    };
    const service = new ExportService(renderer, fileSystem, media);
    const input = {
      candidate: {
        project,
        projectRoot: 'C:\\Panda Stage\\Project',
        cameraMode: 'static',
        renderSettings: { width: 1_920, height: 1_080, fps: 24 },
        outputIntent: {
          targetPath: `C:\\Panda Stage\\Output\\failed-shot-${frameIndex}.mp4`,
          overwriteApproved: false,
        },
      },
      media: [],
    } as unknown as FrozenExportInput;
    const handle = service.startFormalExport(input, async () => {});

    await expect(handle.completion).rejects.toThrow('simulated missing asset render failure');
    expect(renderer.requests.at(-1)).toMatchObject({
      frameIndex,
      shotId,
      shotLocalTimeMs: 0,
    });
    expect(service.getJob(handle.jobId)?.status).toBe('failed');
    expect(fileSystem.finalFiles.size).toBe(0);
    expect(fileSystem.stagingFiles.size).toBe(0);
    expect(fileSystem.directories.size).toBe(0);
    expect(fileSystem.commitFormalOutputNoReplaceCalls).toBe(0);
    expect(renderer.releasedJobs).toEqual([handle.jobId]);

    renderer.failAtFrame = null;
    media.result = {
      ...probeResult,
      frameCount: 216,
      durationSeconds: 9,
      hasAudio: false,
      audioCodecName: null,
      audioSampleRate: null,
      audioChannels: null,
      audioStartSeconds: null,
      audioDurationSeconds: null,
      audioStreamCount: 0,
      formatDurationSeconds: 9,
    };
    const retryInput = structuredClone(input);
    retryInput.candidate.outputIntent.targetPath =
      `C:\\Panda Stage\\Output\\retry-shot-${frameIndex}.mp4`;
    const retry = service.startFormalExport(retryInput, async () => {});
    await expect(retry.completion).resolves.toMatchObject({
      status: 'completed',
    });
    expect(renderer.releasedJobs).toEqual([handle.jobId, retry.jobId]);
  });

  it('releases the formal renderer after cancellation and accepts the next export', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const service = new ExportService(renderer, fileSystem, media);
    const input = {
      candidate: {
        project: {
          shots: [
            {
              id: '50000000-0000-4000-8000-000000000041',
              durationMs: 3_000,
              audioClips: [],
            },
          ],
        },
        projectRoot: 'C:\\Panda Stage\\Project',
        cameraMode: 'static',
        renderSettings: { width: 1_920, height: 1_080, fps: 24 },
        outputIntent: {
          targetPath: 'C:\\Panda Stage\\Output\\cancelled.mp4',
          overwriteApproved: false,
        },
      },
      media: [],
    } as unknown as FrozenExportInput;
    const renderFrame = renderer.renderFrame.bind(renderer);
    let cancelJobId: string | null = null;
    renderer.renderFrame = async (request) => {
      const rendered = await renderFrame(request);
      if (request.frameIndex === 0 && cancelJobId) {
        const jobId = cancelJobId;
        cancelJobId = null;
        service.cancelJob(jobId);
      }
      return rendered;
    };

    const cancelled = service.startFormalExport(input, async () => {});
    cancelJobId = cancelled.jobId;
    await expect(cancelled.completion).rejects.toThrow(/\u5df2\u53d6\u6d88/);
    expect(renderer.releasedJobs).toEqual([cancelled.jobId]);

    renderer.renderFrame = renderFrame;
    media.result = {
      ...probeResult,
      hasAudio: false,
      audioCodecName: null,
      audioSampleRate: null,
      audioChannels: null,
      audioStartSeconds: null,
      audioDurationSeconds: null,
      audioStreamCount: 0,
    };
    const retryInput = structuredClone(input);
    retryInput.candidate.outputIntent.targetPath =
      'C:\\Panda Stage\\Output\\after-cancel.mp4';
    const retry = service.startFormalExport(retryInput, async () => {});
    await expect(retry.completion).resolves.toMatchObject({ status: 'completed' });
    expect(renderer.releasedJobs).toEqual([cancelled.jobId, retry.jobId]);
  });

  it.each(['mp4', 'webm'] as const)('preflights frozen audio and atomically publishes formal %s', async (format) => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    media.result = {
      ...probeResult,
      frameCount: 216,
      durationSeconds: 9,
      audioDurationSeconds: 9,
      formatDurationSeconds: 9,
      audioStreamCount: 1,
      ...(format === 'webm' ? {
        codecName: 'vp9',
        audioCodecName: 'opus',
        videoStartSeconds: 0.007,
        audioStartSeconds: -0.007,
      } : {}),
    };
    // Model the real adapter's async preflight before process spawn and
    // child exit before its promise resolves. Edges alone only see zero.
    let observedLiveMux = false;
    const nativeMux = media.muxAudioMix.bind(media);
    const processCounter = vi.spyOn(media, 'getActiveProcessCount').mockImplementation(() => {
      if (media.activeProcesses === 1) observedLiveMux = true;
      return media.activeProcesses;
    });
    vi.spyOn(media, 'muxAudioMix').mockImplementation(async (request, signal) => {
      await Promise.resolve();
      media.activeProcesses = 1;
      try {
        await vi.waitFor(() => expect(observedLiveMux).toBe(true), { timeout: 1000, interval: 10 });
      } finally {
        media.activeProcesses = 0;
      }
      await nativeMux(request, signal);
    });
    const audioAssetId = '10000000-0000-4000-8000-000000000021';
    const audioClipId = '70000000-0000-4000-8000-000000000021';
    const audioBytes = new Uint8Array([4, 5, 6]);
    const input = {
      candidate: {
        project: {
          shots: [
            {
              id: '50000000-0000-4000-8000-000000000021',
              durationMs: 3_000,
              audioClips: [
                {
                  id: audioClipId,
                  assetId: audioAssetId,
                  role: 'sfx',
                  startMs: 1_000,
                  endMs: 2_500,
                  offsetMs: 250,
                  volume: 1.5,
                },
              ],
            },
            {
              id: '50000000-0000-4000-8000-000000000022',
              durationMs: 3_000,
              audioClips: [
                {
                  id: '70000000-0000-4000-8000-000000000022',
                  assetId: audioAssetId,
                  role: 'dialogue',
                  startMs: 700,
                  endMs: 1_200,
                  offsetMs: 800,
                  volume: 0.75,
                },
              ],
            },
            {
              id: '50000000-0000-4000-8000-000000000023',
              durationMs: 3_000,
              audioClips: [],
            },
          ],
          assets: [
            {
              id: audioAssetId,
              kind: 'audio',
              mimeType: 'audio/wav',
              durationMs: 3_000,
            },
          ],
        },
        projectRoot: 'C:\\Panda Stage\\Project',
        cameraMode: 'static',
        renderSettings: freezeVideoOutputProfile(format),
        outputIntent: {
          targetPath: `C:\\Panda Stage\\Output\\formal-audio.${format}`,
          overwriteApproved: false,
        },
      },
      media: [
        {
          assetId: audioAssetId,
          kind: 'audio',
          mimeType: 'audio/wav',
          bytes: audioBytes,
        },
      ],
    } as unknown as FrozenExportInput;
    const service = new ExportService(renderer, fileSystem, media);
    let targetChecks = 0;
    const handle = service.startFormalExport(input, async () => {
      targetChecks += 1;
    });
    const result = await handle.completion;

    expect(media.audioProbeRequests).toHaveLength(1);
    expect(media.audioProbeRequests[0]).toContain(audioAssetId);
    expect(media.encodeRequests[0]?.outputPath).toContain(`formal-silent.${format}`);
    expect(media.muxRequests).toHaveLength(1);
    expect(media.muxRequests[0]).toMatchObject({
      overwrite: false,
      audioMixPlan: {
        durationMs: 9_000,
        preserveSilentTail: true,
        clips: [
          {
            clipId: audioClipId,
            sourceOffsetMs: 250,
            startMs: 1_000,
            endMs: 2_500,
            volume: 1.5,
          },
          {
            clipId: '70000000-0000-4000-8000-000000000022',
            sourceOffsetMs: 800,
            startMs: 3_700,
            endMs: 4_200,
            volume: 0.75,
          },
        ],
      },
    });
    expect(result.exportStats?.executionWork?.ffmpegProcessSamples?.stages?.['audio-composition'])
      .toMatchObject({ sampledPeak: 1 });
    // Samplers are scoped to the operation and must stop after it settles.
    const callsAfterCompletion = processCounter.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(processCounter.mock.calls).toHaveLength(callsAfterCompletion);
    expect(result.totalFrames).toBe(216);
    expect(renderer.requests.find((request) => request.frameIndex === 72)).toMatchObject({
      timeMs: 3_000,
      shotId: '50000000-0000-4000-8000-000000000022',
      shotLocalTimeMs: 0,
    });
    expect(renderer.requests.find((request) => request.frameIndex === 108)).toMatchObject({
      timeMs: 4_500,
      shotId: '50000000-0000-4000-8000-000000000022',
      shotLocalTimeMs: 1_500,
    });
    expect(result.probe.hasAudio).toBe(true);
    expect(result.probe.audioStreamCount).toBe(1);
    expect(targetChecks).toBe(2);
    expect(fileSystem.commitFormalOutputNoReplaceCalls).toBe(1);
    expect(fileSystem.finalOutputEvents).toEqual([
      'mux',
      'probe',
      'commit-no-replace',
    ]);
    expect(fileSystem.directories.size).toBe(0);
    expect(fileSystem.stagingFiles.size).toBe(0);
  });

  it('uses one Job signal through a Unicode full export and removes its frame directory', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const service = new ExportService(renderer, fileSystem, media);
    const projectDirectory = 'C:\\熊猫 项目\\场景 🐼';
    const audioPath = 'C:\\熊猫 项目\\音频 音轨.wav';
    const outputPath = 'C:\\熊猫 输出\\成片 🎬.mp4';

    const result = await service.runFullProbe({
      projectDirectory,
      audioClips: exportAudioClips(audioPath),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });

    expect(result.status).toBe('completed');
    expect(result.probe).toEqual(probeResult);
    expect(fileSystem.projectDirectories).toEqual([projectDirectory]);
    const stagingPath = String(media.muxRequests[0]?.outputPath);
    expect(media.muxRequests[0]).toMatchObject({
      audioMixPlan: {
        durationMs: 3_000,
        clips: [
          {
            clipId: '70000000-0000-4000-8000-000000000660',
            assetId: '10000000-0000-4000-8000-000000000660',
            role: 'dialogue',
            sourcePath: audioPath,
            startMs: 400,
            endMs: 3_000,
            sourceOffsetMs: 200,
            volume: 1.8,
          },
        ],
      },
      outputPath: stagingPath,
      overwrite: false,
    });
    expect(stagingPath).not.toBe(outputPath);
    expect(stagingPath).toContain(result.jobId);
    expect(stagingPath.toLowerCase().endsWith('.mp4')).toBe(true);
    expect(media.probeRequests).toEqual([stagingPath]);
    expect(media.signals).toHaveLength(3);
    expect(new Set(media.signals).size).toBe(1);
    expect(fileSystem.finalOutputEvents).toEqual(['mux', 'probe', 'commit']);
    expect(fileSystem.finalFiles.get(outputPath)).toBe('new video');
    expect(fileSystem.stagingFiles.size).toBe(0);
    expect(fileSystem.directories.size).toBe(0);
    expect(renderer.prepared).toBe(1);
    expect(renderer.preparedKinds).toEqual(['probe']);
    expect(renderer.releasedJobs).toEqual([result.jobId]);
  });

  it('cancels the current encoding process idempotently and can export again immediately', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    media.blockEncode = true;
    let signalEncodeStarted!: () => void;
    const encodeStarted = new Promise<void>((resolve) => {
      signalEncodeStarted = resolve;
    });
    media.encodeStarted = signalEncodeStarted;
    const service = new ExportService(renderer, fileSystem, media);
    const request = {
      projectDirectory: 'C:\\项目 空格',
      audioClips: exportAudioClips('C:\\项目 空格\\声音.wav'),
      outputPath: 'C:\\输出 空格\\成片.mp4',
      durationMs: 3_000 as const,
      fps: 24 as const,
      overwrite: true,
    };
    const handle = service.startFullProbe(request);
    await encodeStarted;

    let waitSettled = false;
    const waitForStop = service.waitForJob(handle.jobId).then(() => {
      waitSettled = true;
    });
    await Promise.resolve();
    expect(waitSettled).toBe(false);

    expect(service.getActiveProcessCount()).toBe(1);
    expect(service.cancelJob('00000000-0000-4000-8000-000000000000')).toBe(
      false,
    );
    expect(service.cancelJob(handle.jobId)).toBe(true);
    expect(service.cancelJob(handle.jobId)).toBe(true);
    await waitForStop;
    expect(waitSettled).toBe(true);
    await expect(handle.completion).rejects.toThrow(
      new RegExp(`Export Job ${handle.jobId}.*可以立即重新导出`),
    );
    expect(renderer.cancelledJobs).toEqual([handle.jobId]);
    expect(service.getActiveProcessCount()).toBe(0);
    expect(fileSystem.directories.size).toBe(0);
    expect(media.muxRequests).toHaveLength(0);

    media.blockEncode = false;
    const recovered = await service.runFullProbe({
      ...request,
      outputPath: 'C:\\输出 空格\\恢复成片.mp4',
    });
    expect(recovered.status).toBe('completed');
    expect(service.getActiveJobId()).toBeNull();
  });

  it('keeps the formal output and removes staging when mux is cancelled', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    media.blockMux = true;
    let signalMuxStarted!: () => void;
    const muxStarted = new Promise<void>((resolve) => {
      signalMuxStarted = resolve;
    });
    media.muxStarted = signalMuxStarted;
    const outputPath = 'C:\\输出\\受保护.mp4';
    fileSystem.finalFiles.set(outputPath, 'old video');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\音频.wav'),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });
    await muxStarted;

    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
    expect(fileSystem.stagingFiles.size).toBe(1);
    expect(service.cancelJob(handle.jobId)).toBe(true);
    await expect(handle.completion).rejects.toThrow(/可以立即重新导出/);
    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
    expect(fileSystem.stagingFiles.size).toBe(0);
    expect(service.getJob(handle.jobId)?.status).toBe('cancelled');
  });

  it('keeps the formal output and stops media work when probe is cancelled', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    media.blockProbe = true;
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    media.probeStarted = signalProbeStarted;
    const outputPath = 'C:\\输出\\探测保护.mp4';
    fileSystem.finalFiles.set(outputPath, 'old video');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\音频.wav'),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });
    await probeStarted;

    expect(service.getActiveProcessCount()).toBe(1);
    expect(service.cancelJob(handle.jobId)).toBe(true);
    await expect(handle.completion).rejects.toThrow(/可以立即重新导出/);
    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
    expect(fileSystem.stagingFiles.size).toBe(0);
    expect(service.getActiveProcessCount()).toBe(0);
    expect(service.getJob(handle.jobId)?.status).toBe('cancelled');
  });

  it('preserves the formal output and removes staging when probe fails', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    media.probeFailure = new Error('controlled probe mismatch');
    const outputPath = 'C:\\输出\\探测失败保护.mp4';
    fileSystem.finalFiles.set(outputPath, 'old video');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\音频.wav'),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });

    await expect(handle.completion).rejects.toThrow(/controlled probe mismatch/);
    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
    expect(fileSystem.stagingFiles.size).toBe(0);
    expect(fileSystem.commitFinalOutputCalls).toBe(0);
    expect(service.getJob(handle.jobId)?.status).toBe('failed');
  });

  it('routes an invalid mix source through job cleanup and preserves the prior output', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    media.muxFailure = new Error('AUDIO_INPUT_INVALID: source clip could not be read');
    const outputPath = 'C:\\输出\\来源无效.mp4';
    fileSystem.finalFiles.set(outputPath, 'old video');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\损坏音频.wav'),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });

    await expect(handle.completion).rejects.toThrow(/AUDIO_INPUT_INVALID/u);
    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
    expect(fileSystem.cleanupStagingCalls).toBe(1);
    expect(fileSystem.stagingFiles.size).toBe(0);
    expect(fileSystem.directories.size).toBe(0);
    expect(service.getJob(handle.jobId)?.status).toBe('failed');
  });

  it('stops accepting cancellation at the final commit point of no return', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    let releaseCommit!: () => void;
    fileSystem.commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let signalCommitStarted!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
      signalCommitStarted = resolve;
    });
    fileSystem.commitStarted = signalCommitStarted;
    const outputPath = 'C:\\输出\\最终提交.mp4';
    fileSystem.finalFiles.set(outputPath, 'old video');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\音频.wav'),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });
    await commitStarted;

    expect(service.getJob(handle.jobId)?.phase).toBe('committing');
    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
    expect(service.cancelJob(handle.jobId)).toBe(false);
    releaseCommit();
    await expect(handle.completion).resolves.toMatchObject({
      status: 'completed',
      outputPath,
    });
    expect(fileSystem.finalFiles.get(outputPath)).toBe('new video');
    expect(fileSystem.stagingFiles.size).toBe(0);
    expect(service.getJob(handle.jobId)?.status).toBe('completed');
  });

  it('rejects an existing formal target before rendering when overwrite is false', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const outputPath = 'C:\\输出\\已存在.mp4';
    fileSystem.finalFiles.set(outputPath, 'old video');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\音频.wav'),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: false,
    });

    await expect(handle.completion).rejects.toThrow(/正式输出已存在/);
    expect(renderer.prepared).toBe(0);
    expect(renderer.requests).toHaveLength(0);
    expect(fileSystem.directories.size).toBe(0);
    expect(media.encodeRequests).toHaveLength(0);
    expect(media.muxRequests).toHaveLength(0);
    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
  });

  it('rejects a non-MP4 output synchronously without starting a Job', () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    const service = new ExportService(renderer, fileSystem, media);

    expect(() =>
      service.startFullProbe({
        projectDirectory: 'C:\\项目',
        audioClips: exportAudioClips('C:\\项目\\音频.wav'),
        outputPath: 'C:\\输出\\错误格式.mkv',
        durationMs: 3_000,
        fps: 24,
        overwrite: true,
      }),
    ).toThrow(/仅支持 \.mp4/);
    expect(service.getActiveJobId()).toBeNull();
    expect(fileSystem.prepareFinalOutputCalls).toBe(0);
    expect(fileSystem.directories.size).toBe(0);
    expect(renderer.prepared).toBe(0);
    expect(media.encodeRequests).toHaveLength(0);
  });

  it('reports staging cleanup failure without hiding the probe error or changing the formal output', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    media.probeFailure = new Error('original probe failure');
    fileSystem.stagingCleanupFailure = new Error('controlled staging lock');
    const outputPath = 'C:\\输出\\清理失败保护.mp4';
    fileSystem.finalFiles.set(outputPath, 'old video');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\音频.wav'),
      outputPath,
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });

    await expect(handle.completion).rejects.toThrow(
      new RegExp(
        `Export Job ${handle.jobId}.*original probe failure.*controlled staging lock.*下一步`,
      ),
    );
    expect(fileSystem.finalFiles.get(outputPath)).toBe('old video');
    expect(fileSystem.commitFinalOutputCalls).toBe(0);
    expect(service.getJob(handle.jobId)?.status).toBe('failed');
    expect(service.getJob(handle.jobId)).toMatchObject({
      originalError: 'original probe failure',
      cleanupError: expect.stringContaining('controlled staging lock'),
    });
  });

  it('waits for in-flight writes before cleanup when rendering is cancelled', async () => {
    let releaseWrites!: () => void;
    const fileSystem = new MemoryFileSystem();
    fileSystem.writeGate = new Promise<void>((resolve) => {
      releaseWrites = resolve;
    });
    const renderer = new MemoryRenderer();
    const service = new ExportService(renderer, fileSystem);
    const writesInFlight = new Promise<void>((resolve) => {
      fileSystem.onWriteStarted = (count) => { if (count === 3) resolve(); };
    });
    const running = service.runProbe({ durationMs: 3_000, fps: 24 });

    await Promise.race([writesInFlight, running.then(() => { throw Error('Probe completed before the in-flight write boundary'); })]);
    const jobId = service.getActiveJobId();
    expect(jobId).not.toBeNull();
    expect(service.cancelActiveJob()).toBe(true);
    expect(fileSystem.cleaned).toHaveLength(0);
    releaseWrites();
    await expect(running).rejects.toThrow(/可以立即重新导出/);
    expect(fileSystem.inFlight).toBe(0);
    expect(fileSystem.directories.size).toBe(0);
    expect(renderer.requests).toHaveLength(3);
  });

  it('reports cleanup failure with the Job ID and allows idempotent retry', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    fileSystem.cleanupFailure = new Error('controlled file lock');
    const service = new ExportService(renderer, fileSystem);
    renderer.renderFrame = async (request) => {
      service.cancelActiveJob();
      return {
        ...request,
        width: 1_920,
        height: 1_080,
        pngBytes: new Uint8Array([137, 80, 78, 71, 1]),
      };
    };

    let failure: ExportJobError | null = null;
    try {
      await service.runProbe({ durationMs: 3_000, fps: 24 });
    } catch (error) {
      failure = error as ExportJobError;
    }
    expect(failure).toBeInstanceOf(ExportJobError);
    expect(failure?.message).toMatch(
      /controlled file lock.*关闭占用文件或目录/,
    );
    expect(service.getJob(failure?.jobId ?? '')).toMatchObject({
      status: 'failed',
      originalError: 'cancel requested',
      cleanupError: expect.stringContaining('controlled file lock'),
    });
    expect(fileSystem.cleaned).toHaveLength(1);

    fileSystem.cleanupFailure = null;
    await service.cleanupJob(failure?.jobId ?? '');
    await service.cleanupJob(failure?.jobId ?? '');
    expect(fileSystem.directories.size).toBe(0);
  });

  it('does not start a second cleanup cycle when successful media output cleanup fails', async () => {
    const renderer = new MemoryRenderer();
    const fileSystem = new MemoryFileSystem();
    const media = new MemoryMediaAdapter(fileSystem);
    fileSystem.cleanupFailure = new Error('controlled final cleanup lock');
    const service = new ExportService(renderer, fileSystem, media);
    const handle = service.startFullProbe({
      projectDirectory: 'C:\\项目',
      audioClips: exportAudioClips('C:\\项目\\音频.wav'),
      outputPath: 'C:\\输出\\成片.mp4',
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    });

    await expect(handle.completion).rejects.toThrow(
      new RegExp(`Export Job ${handle.jobId}.*controlled final cleanup lock`),
    );
    expect(fileSystem.cleaned).toHaveLength(1);
    expect(service.getJob(handle.jobId)).toMatchObject({
      status: 'failed',
      phase: 'finished',
    });
  });
});
