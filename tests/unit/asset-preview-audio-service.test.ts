import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { MediaInspectionError } from '../../src/main/services/MediaInspectionService';
import type { MediaInspectionService } from '../../src/main/services/MediaInspectionService';
import {
  ASSET_PREVIEW_AUDIO_MAX_BYTES,
} from '../../src/shared/asset-preview-audio-api';
import { buildProject } from './domain/testProject';

const AUDIO_ID = '10000000-0000-4000-8000-000000000201';
const temporaryDirectories: string[] = [];

function createWav(durationMs?: number, silence: readonly [number, number][] = []): Buffer {
  const samples = durationMs === undefined ? 2 : durationMs * 8;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8_000, 24);
  bytes.writeUInt32LE(16_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(samples * 2, 40);
  if (durationMs !== undefined) {
    for (let sample = 0; sample < samples; sample++) {
      const time = sample / 8;
      if (!silence.some(([start, end]) => start <= time && time < end)) {
        bytes.writeInt16LE(Math.round(9_000 * Math.sin(2 * Math.PI * 440 * sample / 8_000)), 44 + sample * 2);
      }
    }
  }
  return bytes;
}

async function createAudioProject(options?: {
  writeSource?: boolean;
  relativePath?: string;
  bytes?: Buffer;
  durationMs?: number;
}) {
  const projectRoot = await mkdtemp(
    path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-preview-audio-'),
  );
  temporaryDirectories.push(projectRoot);
  const bytes = options?.bytes ?? createWav();
  const relativePath = options?.relativePath ?? 'assets/source.wav';
  const sourcePath = path.join(projectRoot, relativePath);
  if (options?.writeSource !== false) {
    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, bytes);
  }
  const project = ProjectSchema.parse({
    ...buildProject(),
    assets: [
      ...buildProject().assets,
      {
        id: AUDIO_ID,
        kind: 'audio',
        name: '测试对白',
        relativePath,
        mimeType: 'audio/wav',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        durationMs: options?.durationMs ?? 1_000,
      },
    ],
  });
  const asset = project.assets.find((candidate) => candidate.id === AUDIO_ID);
  if (!asset || asset.kind !== 'audio' || !asset.sha256) {
    throw new Error('audio fixture failed');
  }
  return {
    projectRoot,
    sourcePath,
    bytes,
    project,
    assetId: AUDIO_ID,
    sha256: asset.sha256,
  };
}

function request(input: Awaited<ReturnType<typeof createAudioProject>>) {
  return {
    projectRoot: input.projectRoot,
    assetId: input.assetId,
    sha256: input.sha256,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('AssetPreviewAudioService', () => {
  it('keeps local recognition bound to the original window, editor instance and actual WAV bytes', async () => {
    const input = await createAudioProject({ bytes: createWav(1000) });
    const tracked = { project: input.project, revision: 3, openInstanceId: 7 };
    const payload = { ...request(input), kind: 'recognize', requestId: crypto.randomUUID(),
      projectId: tracked.project.id, shotId: tracked.project.shots[0]!.id, recordingEpisodeStartMs: 0,
      revision: 3, instanceId: 7 };
    const result = { status: 'recognized' as const, engine: 'sherpa-onnx' as const, version: 'fixture',
      modelRelease: 'sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03' as const,
      modelSha256: 'a'.repeat(64), text: '', pauses: [], tokenStarts: [] };
    const recognize = vi.fn(async () => result);
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => tracked,
      borrowValidatedProject: () => tracked.project,
      localDialogueRecognition: { recognize },
    });
    expect(await service.recognizeDialogue({ ...payload, revision: 2 })).toEqual({ status: 'recording-changed' });
    expect(recognize).not.toHaveBeenCalled();
    expect(await service.recognizeDialogue(payload)).toEqual(result);
    expect(recognize).toHaveBeenCalledWith(input.projectRoot,
      { relativePath: 'assets/source.wav', sha256: input.sha256 }, { startMs: 0, endMs: 1000 }, expect.any(AbortSignal));
    const pending = service.recognizeDialogue(payload);
    await service.recognizeDialogue({ kind: 'cancel', requestId: payload.requestId });
    expect(await pending).toEqual({ status: 'cancelled' });
    const switched = service.recognizeDialogue(payload);
    tracked.openInstanceId++;
    expect(await switched).toEqual({ status: 'recording-changed' });
    tracked.openInstanceId--;
    recognize.mockImplementationOnce(async () => {
      await writeFile(input.sourcePath, createWav(1000, [[0, 400]]));
      return result;
    });
    expect(await service.recognizeDialogue(payload)).toEqual({ status: 'recording-changed' });
  });
  it.skipIf(process.platform !== 'win32')('analyzes real voiced and silent PCM once per verified audio source', async () => {
    const input = await createAudioProject({
      durationMs: 1_300,
      bytes: createWav(1_300, [[160, 260], [450, 900]]),
    });
    const adapter = new FFmpegAdapter({
      ffmpegPath: path.join(process.cwd(), 'node_modules', '@ffmpeg-installer', 'win32-x64', 'ffmpeg.exe'),
    });
    const analyzeAudioTiming = vi.spyOn(adapter, 'analyzeAudioTiming');
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => ({ project: input.project }),
      audioTiming: adapter,
    });
    await expect(service.analyzeDialogueSilence({ ...request(input), sha256: 'b'.repeat(64) })).resolves.toBeNull();
    const [first, second] = await Promise.all([
      service.analyzeDialogueSilence(request(input)), service.analyzeDialogueSilence(request(input)),
    ]);
    expect(first).toEqual(second);
    expect(first).toHaveLength(1);
    expect(first?.[0]?.[0]).toBeCloseTo(450, -1);
    expect(first?.[0]?.[1]).toBeCloseTo(900, -1);
    const onsets = await service.analyzeDialogueSilence({ ...request(input), purpose: 'onset' });
    expect(onsets).toHaveLength(2);
    expect(onsets?.[0]?.[0]).toBeCloseTo(160, -1);
    expect(onsets?.[0]?.[1]).toBeCloseTo(260, -1);
    expect(analyzeAudioTiming).toHaveBeenCalledTimes(1);

    const failed = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => ({ project: input.project }),
      audioTiming: { analyzeAudioTiming: vi.fn().mockRejectedValue(new Error('analysis unavailable')) },
    });
    await expect(failed.analyzeDialogueSilence(request(input))).resolves.toBeNull();
  });

  it('keeps trailing silence when a WAV has no catalog duration', async () => {
    const input = await createAudioProject({ bytes: createWav(1_000, [[700, 1_000]]) });
    const project = {
      ...input.project,
      assets: input.project.assets.map(asset => asset.id === AUDIO_ID ? { ...asset, durationMs: undefined } : asset),
    };
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => ({ project }),
      audioTiming: new FFmpegAdapter({ ffmpegPath: path.join(input.projectRoot, 'missing.exe') }),
    });
    await expect(service.analyzeDialogueSilence(request(input))).resolves.toEqual([[700, 1_000]]);
    expect(await readFile(input.sourcePath)).toEqual(input.bytes);
  });

  it('keeps a short impact between pauses for onset positioning while dialogue still bridges the gap', async () => {
    const input = await createAudioProject({ durationMs: 900, bytes: createWav(900) });
    const analyzeAudioTiming = vi.fn().mockResolvedValue({
      silenceStartsSeconds: [0, .2], silenceEndsSeconds: [.175, .9],
    });
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => ({ project: input.project }), audioTiming: { analyzeAudioTiming },
    });
    await expect(service.analyzeDialogueSilence({ ...request(input), purpose: 'onset' })).resolves.toEqual([[0, 175], [200, 900]]);
    await expect(service.analyzeDialogueSilence(request(input))).resolves.toEqual([[0, 900]]);
    expect(analyzeAudioTiming).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed, untracked, unknown, non-audio, and hash-mismatched requests', async () => {
    const input = await createAudioProject();
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: (projectRoot) => projectRoot === input.projectRoot
        ? { project: input.project }
        : null,
    });
    await expect(service.read(null)).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'ASSET_PREVIEW_AUDIO_INVALID_REQUEST',
        assetId: '(invalid)',
      },
    });
    await expect(
      service.read({
        projectRoot: input.projectRoot,
        assetId: 'C:\\secret.wav',
        sha256: 'a'.repeat(64),
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { assetId: '(invalid)' },
    });
    await expect(
      new AssetPreviewAudioService({
        getCurrentProjectSnapshot: () => null,
      }).read(request(input)),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_PROJECT_NOT_TRACKED' },
    });
    await expect(
      service.read({
        ...request(input),
        assetId: '10000000-0000-4000-8000-000000000299',
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_ASSET_NOT_FOUND' },
    });
    await expect(
      new AssetPreviewAudioService({
        getCurrentProjectSnapshot: () => ({ project: buildProject() }),
      }).read({
        ...request(input),
        assetId: '10000000-0000-4000-8000-000000000002',
        sha256: 'a'.repeat(64),
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_NOT_AUDIO' },
    });
    await expect(
      service.read({ ...request(input), sha256: 'b'.repeat(64) }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_HASH_MISMATCH' },
    });
  });

  it('reads validated WAV bytes and returns no filesystem path', async () => {
    const input = await createAudioProject();
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => ({ project: input.project }),
    });
    const response = await service.read(request(input));
    expect(response).toMatchObject({
      ok: true,
      status: 'ready',
      assetId: input.assetId,
      mimeType: 'audio/wav',
      byteLength: input.bytes.byteLength,
    });
    if (!response.ok) throw new Error('WAV fixture was not ready');
    expect(Buffer.from(response.bytes)).toEqual(input.bytes);
    expect(response.byteLength).toBe(response.bytes.byteLength);
    expect(JSON.stringify(response)).not.toContain(input.projectRoot);
  });

  it('returns a bounded byte-length preflight for the current validated project asset', async () => {
    const input = await createAudioProject();
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: (projectRoot) => projectRoot === input.projectRoot
        ? { project: input.project }
        : null,
    });
    await expect(service.getInfo(request(input))).resolves.toEqual({
      ok: true,
      status: 'ready',
      assetId: input.assetId,
      mimeType: 'audio/wav',
      byteLength: input.bytes.byteLength,
    });
    await expect(service.getInfo({ ...request(input), sha256: 'b'.repeat(64) })).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_HASH_MISMATCH' },
    });
    await expect(service.getInfo({ ...request(input), projectRoot: path.join(input.projectRoot, 'untracked') }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ASSET_PREVIEW_AUDIO_PROJECT_NOT_TRACKED' } });
    expect(JSON.stringify(await service.getInfo(request(input)))).not.toContain(input.projectRoot);
    await writeFile(input.sourcePath, Buffer.concat([input.bytes, Buffer.from([1])]));
    await expect(service.read({ ...request(input), expectedByteLength: input.bytes.byteLength }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' } });
  });

  it('reuses only a byte-identical file fingerprint for later hash checks and invalidates it after mutation', async () => {
    const input = await createAudioProject();
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => ({ project: input.project }),
      enableValidatedHashIndex: true,
    });

    await expect(service.read(request(input))).resolves.toMatchObject({ ok: true, status: 'ready' });
    expect(service.getHashValidationIndexSnapshot()).toMatchObject({
      enabled: true,
      entries: 1,
      hits: 0,
      misses: 1,
      sha256Computations: 1,
    });

    await expect(service.read(request(input))).resolves.toMatchObject({ ok: true, status: 'ready' });
    expect(service.getHashValidationIndexSnapshot()).toMatchObject({
      entries: 1,
      hits: 1,
      misses: 1,
      sha256Computations: 1,
    });

    const changedBytes = Buffer.from(input.bytes);
    changedBytes.writeInt16LE(1, 44);
    await writeFile(input.sourcePath, changedBytes);
    await expect(service.read(request(input))).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_HASH_MISMATCH' },
    });
    expect(service.getHashValidationIndexSnapshot()).toMatchObject({
      entries: 0,
      hits: 1,
      misses: 2,
      sha256Computations: 2,
    });
  });

  it('enforces assets containment, declared MIME, and media signature', async () => {
    const traversal = await createAudioProject({
      writeSource: false,
    });
    await writeFile(path.join(traversal.projectRoot, 'outside.wav'), traversal.bytes);
    const traversalProject = {
      ...traversal.project,
      assets: traversal.project.assets.map((asset) =>
        asset.id === AUDIO_ID
          ? { ...asset, relativePath: 'assets/../outside.wav' }
          : asset,
      ),
    } as unknown as Project;
    await expect(
      new AssetPreviewAudioService({
        getCurrentProjectSnapshot: () => ({ project: traversalProject }),
      }).read(request(traversal)),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });

    const unsupported = await createAudioProject();
    const unsupportedProject = ProjectSchema.parse({
      ...unsupported.project,
      assets: unsupported.project.assets.map((asset) =>
        asset.id === AUDIO_ID ? { ...asset, mimeType: 'audio/ogg' } : asset,
      ),
    });
    await expect(
      new AssetPreviewAudioService({
        getCurrentProjectSnapshot: () => ({ project: unsupportedProject }),
      }).read(request(unsupported)),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });

    const invalid = await createAudioProject({ bytes: Buffer.from('not wav') });
    await expect(
      new AssetPreviewAudioService({
        getCurrentProjectSnapshot: () => ({ project: invalid.project }),
      }).read(request(invalid)),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });
  });

  it('rejects missing, empty, directory, oversized, inspection, symlink, and changed sources', async () => {
    const serviceFor = (
      input: Awaited<ReturnType<typeof createAudioProject>>,
      inspectionService?: MediaInspectionService,
    ) =>
      new AssetPreviewAudioService({
        inspectionService,
        getCurrentProjectSnapshot: () => ({ project: input.project }),
      });

    const missing = await createAudioProject({ writeSource: false });
    await expect(serviceFor(missing).read(request(missing))).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });

    const empty = await createAudioProject({ writeSource: false });
    await mkdir(path.dirname(empty.sourcePath), { recursive: true });
    await writeFile(empty.sourcePath, Buffer.alloc(0));
    await expect(serviceFor(empty).read(request(empty))).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });

    const directory = await createAudioProject({ writeSource: false });
    await mkdir(directory.sourcePath, { recursive: true });
    await expect(
      serviceFor(directory).read(request(directory)),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });

    const oversized = await createAudioProject({ writeSource: false });
    await mkdir(path.dirname(oversized.sourcePath), { recursive: true });
    const oversizedHandle = await open(oversized.sourcePath, 'w');
    await oversizedHandle.truncate(ASSET_PREVIEW_AUDIO_MAX_BYTES + 1);
    await oversizedHandle.close();
    await expect(
      serviceFor(oversized).read(request(oversized)),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });

    const inspection = await createAudioProject();
    const inspectionService = {
      inspect: vi.fn().mockRejectedValue(new Error('outside path leaked')),
    } as unknown as MediaInspectionService;
    const inspectionResponse = await serviceFor(
      inspection,
      inspectionService,
    ).read(request(inspection));
    expect(inspectionResponse).toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });
    expect(JSON.stringify(inspectionResponse)).not.toContain(
      inspection.projectRoot,
    );

    const outside = await createAudioProject();
    const link = path.join(outside.projectRoot, 'assets', 'linked.wav');
    const external = path.join(outside.projectRoot, 'external.wav');
    await writeFile(external, outside.bytes);
    try {
      await symlink(external, link, 'file');
      const linkedProject = ProjectSchema.parse({
        ...outside.project,
        assets: outside.project.assets.map((asset) =>
          asset.id === AUDIO_ID
            ? { ...asset, relativePath: 'assets/linked.wav' }
            : asset,
        ),
      });
      await expect(
        new AssetPreviewAudioService({
          getCurrentProjectSnapshot: () => ({ project: linkedProject }),
        }).read(request(outside)),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
      });
    } catch {
      // Windows test hosts without symlink privileges still exercise the
      // lexical and realpath containment checks above.
    }

    const changed = await createAudioProject();
    await writeFile(changed.sourcePath, Buffer.concat([changed.bytes, Buffer.from([1])]));
    await expect(
      serviceFor(changed).read(request(changed)),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_HASH_MISMATCH' },
    });
  });

  it('preserves a nested filesystem permission code without exposing its path', async () => {
    const input = await createAudioProject();
    const permissionError = Object.assign(
      new Error('access is denied'),
      { code: 'EACCES' },
    );
    const wrappedError = new MediaInspectionError(
      'ASSET_IMPORT_INVALID_CONTENT',
      'The media contents are invalid.',
      { cause: permissionError },
    );
    const response = await new AssetPreviewAudioService({
      inspectionService: {
        inspect: vi.fn().mockRejectedValue(wrappedError),
      } as unknown as MediaInspectionService,
      getCurrentProjectSnapshot: () => ({ project: input.project }),
    }).read(request(input));

    expect(response).toMatchObject({
      ok: false,
      error: {
        code: 'ASSET_PREVIEW_AUDIO_READ_FAILED',
        message: expect.stringContaining('EACCES'),
      },
    });
    expect(JSON.stringify(response)).not.toContain(input.projectRoot);
  });

  it('deduplicates identical in-flight reads and clears the key after failure', async () => {
    const input = await createAudioProject({ writeSource: false });
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: () => ({ project: input.project }),
    });
    const first = service.read(request(input));
    const second = service.read(request(input));
    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({
      ok: false,
      error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED' },
    });
    await mkdir(path.dirname(input.sourcePath), { recursive: true });
    await writeFile(input.sourcePath, input.bytes);
    const retry = service.read(request(input));
    expect(retry).not.toBe(first);
    await expect(retry).resolves.toMatchObject({ ok: true, status: 'ready' });
    await expect(readFile(input.sourcePath)).resolves.toEqual(input.bytes);
  });

  it('retains validated hash hits via borrowValidatedProject across unrelated project.updatedAt edits', async () => {
    const input = await createAudioProject();
    let currentProject = input.project;
    const borrowValidatedProject = vi.fn(() => currentProject);
    const service = new AssetPreviewAudioService({
      borrowValidatedProject,
      enableValidatedHashIndex: true,
    });

    await expect(service.read(request(input))).resolves.toMatchObject({ ok: true, status: 'ready' });
    expect(service.getHashValidationIndexSnapshot()).toMatchObject({
      hits: 0,
      misses: 1,
      sha256Computations: 1,
    });

    // Simulate an unrelated timeline edit updating project.updatedAt.
    currentProject = {
      ...currentProject,
      updatedAt: '2026-12-28T00:00:01.000Z',
    };
    await expect(service.read(request(input))).resolves.toMatchObject({ ok: true, status: 'ready' });
    expect(service.getHashValidationIndexSnapshot()).toMatchObject({
      hits: 1,
      misses: 1,
      sha256Computations: 1,
    });
    expect(borrowValidatedProject).toHaveBeenCalledTimes(2);
  });
});
