import * as compositionPlayback from '../../src/domain/composition-playback';
import { addCompositionInstance, createBlankComposition, saveCompositionContent } from '../../src/domain/services/CompositionService';
import { inspectProduction } from '../../src/main/services/export-production-check';
import { SEGMENT_CACHE_BYTES, segmentReadBatchSize } from '../../src/main/services/export-cache-budget';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { deliveryProject } from '../../src/shared/export-delivery';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { buildDialogueSubtitleCues } from '../../src/shared/preview/dialogue-subtitle';
import { freezeDeliveryProvenance, sealedPerformanceRange } from '../../src/main/services/delivery-provenance';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { asExpressionCharacter } from '../helpers/characterAssertions';
import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectExportPreparationMedia,
  evaluateExportPreparationBudget,
  evaluateExportPreparationSupport,
} from '../../src/domain/export-preparation';
import {
  CharacterService,
  evaluateShotAtTime,
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  upsertMouthCueEventAtTime,
  type Project,
} from '../../src/domain';
import {
  ExportPreparationService,
  readFrozenMediaBytes,
  readVerifiedExportMedia,
  MainProjectAssetReader,
  type ExportPreparationMediaReader,
  type TrackedProjectSnapshot,
} from '../../src/main/services/ExportPreparationService';
import {
  NodeExportPreparationFileStore,
  type ExportPreparationFileStore,
} from '../../src/main/services/ExportPreparationFileStore';
import {
  exportCapabilityStatusForMimeType,
  EXPORT_PREPARATION_MAX_ASSETS,
  EXPORT_PREPARATION_MAX_SHOTS,
  EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES,
  EXPORT_PREPARATION_MAX_TOTAL_MEDIA_BYTES,
  EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS,
  EXPORT_PREPARATION_SUPPORT_PROFILE,
  type ExportPreparationRequest,
  type ExportScope,
} from '../../src/shared/export-preparation-types';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { formalFrameCount, planPngSequenceFrames, resolveExportScope } from '../../src/shared/export-types';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import * as assetReferences from '../../src/domain/validators/referenceScanner';
import {
  buildProject,
  buildProjectWithAnimation,
  IDS,
} from './domain/testProject';

const roots: string[] = [];
const OPEN_INSTANCE_ID = 4;
const DIALOGUE_ID = '40000000-0000-4000-8000-000000000020';

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readDirectoryOrEmpty(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function projectWithMedia(media = new Map<string, Uint8Array>()): Project {
  const base = buildProject();
  const assets = base.assets.map((asset) => {
    const bytes = Buffer.from('media:' + asset.id);
    media.set(asset.id, bytes);
    return {
      ...asset,
      relativePath: 'assets/' + asset.id + '.png',
      sha256: hash(bytes),
    };
  });
  const shot = base.shots[0]!;
  const project = ProjectSchema.parse({
    ...base,
    name: '导出准备测试工程',
    assets,
    shots: [
      {
        ...shot,
        dialogues: [
          {
            id: DIALOGUE_ID,
            characterId: IDS.character,
            voiceProfileId: IDS.voiceProfile,
            subtitleStyleId: IDS.subtitle,
            startMs: 250,
            endMs: 1_500,
            text: '未保存的测试字幕',
          },
        ],
        layers: shot.layers.map((layer) =>
          layer.id === IDS.layerChar ? { ...layer, x: 620, y: 570 } : layer,
        ),
      },
    ],
  });
  return project;
}

function projectWithFlaGraphicAnimation(
  media: Map<string, Uint8Array>,
  startTimeMs = 0,
): Project {
  const base = projectWithMedia(media);
  const animationScaffold = buildProjectWithAnimation().animations[0]!;
  const frameAssetId = '10000000-0000-4000-8000-000000000099';
  const frameBytes = new Uint8Array(
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 640"/>'),
  );
  const frameSha = hash(frameBytes);
  media.set(frameAssetId, frameBytes);
  const frameAsset = {
    id: frameAssetId,
    kind: 'image' as const,
    name: 'Generated FLA Graphic frame',
    relativePath: 'assets/generated-frame.svg',
    mimeType: 'image/svg+xml',
    sha256: frameSha,
    width: 640,
    height: 640,
    usage: 'uncategorized' as const,
    keywords: [],
    flaGraphicFrame: { definitionId: IDS.animation, ordinal: 0 },
  };
  const frame = {
    ...animationScaffold.frames[0]!,
    assetId: frameAssetId,
    sha256: frameSha,
    createdBySequenceImport: false,
  };
  const animation = FlaGraphicDefinitionSchema.parse({
    ...animationScaffold,
    kind: 'fla-graphic',
    source: {
      ...animationScaffold.source,
      endFrameIndex: animationScaffold.source.startFrameIndex,
    },
    durationMs: frame.durationMs,
    frames: [frame],
    structure: {
      version: 1,
      frames: [{
        ordinal: 0,
        layers: [{
          name: 'Project-backed bitmap resources',
          nodes: [{
            type: 'bitmap',
            id: 'export-bitmap',
            drawOrder: 0,
            localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
            bitmapRef: 'Library/assetChar2.png',
            assetId: IDS.assetChar2,
          }],
        }],
      }],
    },
  });
  const shot = base.shots[0]!;
  const animationLayer = {
    id: IDS.animationLayer,
    name: 'FLA Graphic instance',
    source: { kind: 'animation' as const, animationId: animation.id },
    startTimeMs,
    animationPlayback: { mode: 'loop' as const, endBehavior: 'hold' as const },
    anchor: 'center' as const,
    x: 700,
    y: 500,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    visible: true,
    locked: false,
    flipX: false,
    zIndex: shot.layers.length,
  };
  return ProjectSchema.parse({
    ...base,
    assets: [...base.assets, frameAsset],
    animations: [animation],
    shots: [{ ...shot, layers: [...shot.layers, animationLayer] }],
  });
}

function mediaReader(
  bytesByAssetId: Map<string, Uint8Array>,
  options: {
    onRead?: (assetId: string) => void;
    reportLengths?: Map<string, number>;
    readBytes?: Map<string, Uint8Array>;
    readErrors?: Map<string, Error>;
  } = {},
): ExportPreparationMediaReader {
  return {
    async getByteLength(_projectRoot, asset) {
      const bytes = bytesByAssetId.get(asset.id);
      if (!bytes) throw new Error('fixture asset is missing');
      return options.reportLengths?.get(asset.id) ?? bytes.byteLength;
    },
    async read(_projectRoot, _project, asset) {
      options.onRead?.(asset.id);
      const error = options.readErrors?.get(asset.id);
      if (error) throw error;
      const bytes = options.readBytes?.get(asset.id) ?? bytesByAssetId.get(asset.id);
      if (!bytes) throw new Error('fixture asset is missing');
      return { bytes, mimeType: asset.mimeType };
    },
  };
}

async function harness(options: {
  projectRoot?: string;
  project?: Project;
  media?: Map<string, Uint8Array>;
  reader?: ExportPreparationMediaReader;
  assertFormalOutputLocation?: (outputPath: string) => Promise<void>;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'panda-export-preparation-'));
  roots.push(root);
  const projectRoot = options.projectRoot ?? path.join(root, 'project');
  const outputDirectory = path.join(root, 'output');
  await Promise.all([
    mkdir(path.join(projectRoot, 'assets'), { recursive: true }),
    mkdir(outputDirectory, { recursive: true }),
  ]);
  const media = options.media ?? new Map<string, Uint8Array>();
  const project = options.project ?? projectWithMedia(media);
  const mediaReaderForTest =
    options.reader ?? mediaReader(media);
  const fileStore = new NodeExportPreparationFileStore(
    path.join(root, 'snapshots'),
  );
  let currentTime = new Date('2026-10-21T03:00:00.000Z');
  let current: TrackedProjectSnapshot = {
    project,
    revision: 7,
    dirty: true,
    openInstanceId: OPEN_INSTANCE_ID,
  };
  const service = new ExportPreparationService({
    getCurrentProjectSnapshot: (requestedRoot) =>
      path.resolve(requestedRoot) === path.resolve(projectRoot) ? current : null,
    assertFormalOutputLocation: options.assertFormalOutputLocation,
    fileStore,
    mediaReader: mediaReaderForTest,
    now: () => new Date(currentTime),
  });
  return {
    root,
    projectRoot,
    outputDirectory,
    project,
    media,
    fileStore,
    service,
    getCurrent: () => current,
    setCurrent: (next: TrackedProjectSnapshot) => {
      current = next;
    },
    setNow: (next: Date) => {
      currentTime = next;
    },
  };
}

async function selectOutput(
  fixture: Awaited<ReturnType<typeof harness>>,
  fileName = '候选输出.mp4',
  snapshotId?: string,
) {
  const selection = await fixture.service.selectOutput(
    {
      projectRoot: fixture.projectRoot,
      projectId: fixture.project.id,
      projectName: fixture.project.name,
      openInstanceId: OPEN_INSTANCE_ID,
      ...(snapshotId ? { snapshotId } : {}),
    },
    path.join(fixture.outputDirectory, fileName),
  );
  expect(selection.status).toBe('selected');
  if (selection.status !== 'selected') throw new Error('selection failed');
  return selection;
}

function requestFor(
  fixture: Awaited<ReturnType<typeof harness>>,
  selectionId: string,
): ExportPreparationRequest {
  const current = fixture.getCurrent();
  return {
    selectionId,
    attemptId: randomUUID(),
    projectRoot: fixture.projectRoot,
    projectId: current.project.id,
    openInstanceId: OPEN_INSTANCE_ID,
    revision: current.revision,
    dirty: current.dirty,
    cameraMode: 'static',
    project: structuredClone(current.project),
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it.each([false, true])('overlaps only bounded native preparation reads and preserves ordered frozen media (large: %s)', async large => {
  const bytes = new Map<string, Uint8Array>();
  const project = projectWithMedia(bytes);
  if (large) {
    for (const asset of project.assets) {
      const media = new Uint8Array(SEGMENT_CACHE_BYTES + 1);
      bytes.set(asset.id, media);
      asset.sha256 = hash(media);
    }
  }
  const reader = new MainProjectAssetReader();
  let active = 0;
  let peak = 0;
  const reads: string[] = [];
  const sizes = vi.spyOn(reader, 'getByteLength').mockImplementation(async (_, asset) => bytes.get(asset.id)!.length);
  vi.spyOn(reader, 'read').mockImplementation(async (_, _project, asset) => {
    reads.push(asset.id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { bytes: bytes.get(asset.id)!, mimeType: asset.mimeType };
  });
  const fixture = await harness({ reader, project });
  const selection = await selectOutput(fixture);
  const prepared = await fixture.service.prepare({ ...requestFor(fixture, selection.selectionId),
    output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: true } });
  if (prepared.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(prepared));
  const order = sizes.mock.calls.map(([, asset]) => asset.id);
  expect(order.length).toBeGreaterThan(1);
  expect(reads).toEqual(order);
  expect(prepared.candidate.mediaManifest.map(entry => entry.assetId)).toEqual(order);
  expect(peak).toBe(large ? 1 : Math.min(order.length, segmentReadBatchSize()));
  expect(active).toBe(0);
});

it('stops dispatching frozen reads on failure and drains active readers before cleanup', async () => {
  const fixture = await harness();
  const selection = await selectOutput(fixture);
  const ready = await fixture.service.prepare(requestFor(fixture, selection.selectionId));
  if (ready.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(ready));
  const image = ready.candidate.mediaManifest.find(item => item.kind === 'image')!;
  const bytes = Uint8Array.from(fixture.media.get(image.assetId)!);
  let release!: () => void;
  const drain = new Promise<void>(resolve => { release = resolve; });
  const readAsset = vi.fn(async () => { await drain; return bytes; })
    .mockRejectedValueOnce(new Error('FROZEN_MEDIA_CHANGED'));
  let settled = false;
  const task = readVerifiedExportMedia({ ...ready.candidate, mediaManifest: Array(12).fill(image) }, { readAsset })
    .catch((error: Error) => { settled = true; return error.message; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const beforeDrain = settled;
  release();
  expect(await task).toBe('FROZEN_MEDIA_CHANGED');
  expect(beforeDrain).toBe(false);
  expect(readAsset).toHaveBeenCalledTimes(8);
});

it('drains native media writes before removing a cancelled snapshot', async () => {
  const bytes = new Map<string, Uint8Array>();
  const project = projectWithMedia(bytes);
  const reader = new MainProjectAssetReader();
  const fixture = await harness({ reader, project });
  vi.spyOn(reader, 'getByteLength').mockImplementation(async (_, asset) => bytes.get(asset.id)!.length);
  vi.spyOn(reader, 'read').mockImplementation(async (_, _project, asset) => ({
    bytes: bytes.get(asset.id)!, mimeType: asset.mimeType,
  }));
  const write = fixture.fileStore.writeAsset.bind(fixture.fileStore);
  const remove = fixture.fileStore.delete.bind(fixture.fileStore);
  let active = 0;
  let started!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const drain = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(fixture.fileStore, 'writeAsset').mockImplementation(async (...args) => {
    active++;
    started();
    await drain;
    try { return await write(...args); } finally { active--; }
  });
  let unfinished = -1;
  vi.spyOn(fixture.fileStore, 'delete').mockImplementation(async id => { unfinished = active; await remove(id); });
  const selection = await selectOutput(fixture);
  const request = { ...requestFor(fixture, selection.selectionId), output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION };
  const pending = fixture.service.prepare(request);
  await waiting;
  expect(fixture.service.cancel(request.attemptId)).toBe(true);
  release();
  await expect(pending).resolves.toMatchObject({ status: 'CANCELLED' });
  expect(unfinished).toBe(0);
  await expect(readdir(fixture.fileStore.rootDirectory)).resolves.toEqual([]);
});

it('checks the chosen cut with actual subtitle wrapping, crop, primary font and disk estimate without blocking', async () => {
  const project = projectWithMedia();
  const shot = project.shots[0]!;
  const cue = shot.dialogues[0]!;
  project.subtitleStyles[0]!.fontFamily = '"Planned Font", sans-serif';
  cue.text = '字幕要说的话实在太多。'.repeat(13);
  const render = configureFormalOutput({ width: 360, height: 640, fit: 'crop', fps: 24, audio: true,
    videoBitrateKbps: 8000, quality: 'standard', transparent: false }, 'mp4');
  const input = { project, render, shotIds: new Set([shot.id]), imagesOnly: false, assets: 2, audioAssets: 1,
    startMs: 400, endMs: 1400 };
  const fonts = vi.fn(async () => new Set(['microsoft yahei']));
  const report = await inspectProduction(input, Promise.resolve(32), fonts);
  expect(report).toMatchObject({ captions: 1, fonts: 'checked', space: { basis: 'target-bitrate', estimatedBytes: 1024000 } });
  expect(report.notes.map(n => n.code)).toEqual(expect.arrayContaining([
    'SUBTITLE_CROPPED', 'SUBTITLE_TRUNCATED', 'FONT_FALLBACK', 'DISK_LOW',
  ]));
  expect(report.notes.find(n => n.code === 'FONT_FALLBACK')).toMatchObject({
    shotId: shot.id, dialogueId: cue.id, timeMs: 400,
  });
  expect(await inspectProduction({ ...input, startMs: 0, endMs: 100 }, Promise.resolve(1e9), fonts))
    .toMatchObject({ captions: 0, fonts: 'not-needed' });
  expect(fonts).toHaveBeenCalledTimes(1);
  const partial = await inspectProduction(input, Promise.resolve(undefined), async () => undefined);
  expect(partial.notes.map(n => n.code)).toEqual(expect.arrayContaining(['FONT_CHECK_UNAVAILABLE', 'DISK_UNKNOWN']));
});

it('flags an imported filter at the referenced shot without changing the export media list', () => {
  const project = projectWithFlaGraphicAnimation(new Map());
  const definition = project.animations[0]!;
  if (!('kind' in definition) || definition.kind !== 'fla-graphic') throw new Error('expected graphic');
  const layer = definition.structure!.frames[0]!.layers[0]!;
  layer.nodes.push({ type: 'opaque', opaqueKind: 'filter', id: 'filter', drawOrder: 1,
    localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } });
  const note = vi.fn();
  expect(collectExportPreparationMedia(project, undefined, note)).toEqual(collectExportPreparationMedia(project));
  expect(note).toHaveBeenCalledWith(expect.objectContaining({ kind: 'filter', shotId: project.shots[0]!.id }));
});

it('reports media failures alongside advisory checks, and never needs a render for the report', async () => {
  const f = await harness();
  f.project.shots[0]!.dialogues[0]!.subtitleHidden = true;
  f.media.clear();
  const chosen = await selectOutput(f);
  const result = await f.service.prepare({ ...requestFor(f, chosen.selectionId), checkProduction: true });
  expect(result).toMatchObject({ status: 'BLOCK', preflight: { shots: 1, fonts: 'not-needed' },
    issues: expect.arrayContaining([expect.objectContaining({ code: 'REQUIRED_MEDIA_UNAVAILABLE' })]) });
  expect(await readdir(f.outputDirectory)).toEqual([]);
});

it('keeps submitted bytes for a closed project and refuses a changed destination, ticket or frozen image', async () => {
  const fixture = await harness();
  const active = fixture.getCurrent();
  const location = path.join(fixture.root, 'production');
  const targetPath = path.join(fixture.outputDirectory, 'queued.mp4');
  const jobId = randomUUID();
  const ticket = { jobId, outputPath: targetPath, target: { format: 'mp4', scope: { kind: 'project' } } } as const;
  const storage = () => new ExportQueueStore(location, {
    encryptStringAsync: async content => Buffer.from(content),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null, mediaReader: mediaReader(fixture.media) });
  try {
    const queue = storage();
    const snapshot = await queue.freeze(fixture.projectRoot, active, ticket, new AbortController().signal);
    const media = snapshot.mediaManifest.find(m => m.kind === 'image')!;
    const original = fixture.media.get(media.assetId)!;
    fixture.media.set(media.assetId, Buffer.from('newly edited'));
    fixture.setCurrent({ ...active, project: { ...active.project, name: 'new cut' }, revision: 8 });
    const reopened = storage();
    const frozen = await reopened.acquire(snapshot.snapshotId, jobId);
    expect(frozen.candidate.project.name).toBe(active.project.name);
    expect(frozen.candidate.revision).toBe(7);
    const receipt = { ['a'.repeat(64)]: 'b'.repeat(64) };
    await frozen.segmentReceipt!.append(receipt);
    expect(await (await storage().acquire(snapshot.snapshotId, jobId)).segmentReceipt!.load()).toEqual(receipt);
    await expect(frozen.segmentReceipt!.append({ bad: 'foreign' })).rejects.toThrow();
    const transfer = new ExportQueueStore(path.join(location, 'editor-handoff'), {
      encryptStringAsync: async content => Buffer.from(content),
      decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
    }, { getCurrentProjectSnapshot: () => null });
    await transfer.retain(frozen);
    const copy = await transfer.acquire(snapshot.snapshotId, jobId);
    expect(copy.candidate.outputIntent).toEqual(frozen.candidate.outputIntent);
    expect(copy.media.map(m => m.assetId)).toEqual(frozen.media.map(m => m.assetId));
    await transfer.release(snapshot.snapshotId, jobId);
    const worker = new ExportQueue(transfer, { getJob: vi.fn(), getActiveJobId: vi.fn(), interruptIdle: vi.fn(),
      cancelJob: vi.fn(), startFormalExport: vi.fn(), startPngSequenceExport: vi.fn() });
    await worker.command({ kind: 'pause' });
    const extra = path.join(fixture.outputDirectory, 'queued-无配音.mp4');
    await writeFile(extra, 'keep existing output');
    await worker.accept(frozen, { subtitleAnchorY: 0.33 }, ['clean', 'unvoiced', 'proof']);
    const list = await transfer.load();
    expect(list.items.map(i => i.state), JSON.stringify(list.items.map(i => i.reason))).toEqual(['queued', 'queued', 'attention', 'queued']);
    const [first, second, , fourth] = list.items;
    const sourceEdition = await transfer.acquire(first!.snapshotId!, first!.jobId);
    const edition = await transfer.acquire(second!.snapshotId!, second!.jobId);
    const review = await transfer.acquire(fourth!.snapshotId!, fourth!.jobId);
    expect(sourceEdition.candidate.project.shots[0]!.dialogues[0]!.subtitleAnchorY).toBe(0.33);
    expect(edition.candidate.project.shots[0]!.dialogues[0]!.subtitleHidden).toBe(true);
    expect(review.candidate.renderSettings).toMatchObject({ width: 960, height: 540, quality: 'compact' });
    expect(await readFile(extra, 'utf8')).toBe('keep existing output');
    for (const item of list.items) await worker.command({ kind: 'cancel', jobId: item.jobId });
    worker.close();
    expect(Buffer.from(await readFrozenMediaBytes(frozen.media.find(m => m.assetId === media.assetId)!))).toEqual(Buffer.from(original));
    await expect(reopened.acquire(snapshot.snapshotId, randomUUID())).rejects.toThrow('QUEUE_TICKET_MISMATCH');
    await writeFile(targetPath, 'original user output');
    await expect(reopened.acquire(snapshot.snapshotId, jobId)).rejects.toThrow('OUTPUT_TARGET_CHANGED');
    expect(await readFile(targetPath, 'utf8')).toBe('original user output');
    await rm(targetPath);
    const directory = path.join(location, snapshot.snapshotId);
    await writeFile(path.join(directory, media.contentRelativePath), 'different');
    await expect(reopened.acquire(snapshot.snapshotId, jobId)).rejects.toThrow('FROZEN_MEDIA_CHANGED');
    const other = path.join(directory, 'media', 'private.txt');
    await writeFile(other, 'keep me');
    await reopened.release(snapshot.snapshotId, jobId);
    await reopened.release(snapshot.snapshotId, jobId);
    expect(await readFile(other, 'utf8')).toBe('keep me');
    expect(await readdir(directory)).toEqual(['media']);
  } finally { await fixture.service.dispose(); }
});

it('keeps the master untouched while alternative cuts use one set of source bytes', async () => {
  const fixture = await harness();
  const source = fixture.getCurrent();
  const first = source.project.shots[0]!;
  const original = structuredClone(source.project);
  const edition = { hideSubtitles: true, hideLayers: [{ shotId: first.id, layerId: IDS.layerChar }] };
  const variant = deliveryProject(source.project, edition);
  expect(variant.shots[0]!.dialogues[0]!.subtitleHidden).toBe(true);
  expect(variant.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)?.visible).toBe(false);
  expect(() => deliveryProject(source.project, { hideLayers: [{ shotId: first.id, layerId: randomUUID() }] })).toThrow('DELIVERY_LAYER_CHANGED');
  const reader = mediaReader(fixture.media);
  const read = vi.spyOn(reader, 'read');
  const storage = new ExportQueueStore(path.join(fixture.root, 'editions'), {
    encryptStringAsync: async content => Buffer.from(content),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null, mediaReader: reader });
  const shared = storage.batchReader();
  const make = (name: string) => storage.freeze(fixture.projectRoot, source, { jobId: randomUUID(),
    outputPath: path.join(fixture.outputDirectory, name + '.mp4'), target: { format: 'mp4', scope: { kind: 'project' } },
    edition: name === 'clean' ? edition : undefined }, new AbortController().signal, shared);
  try {
    const master = await make('master');
    const reads = read.mock.calls.length;
    const clean = await make('clean');
    expect(reads).toBeGreaterThan(0);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(clean.project.shots[0]!.dialogues[0]!.subtitleHidden).toBe(true);
    expect(master.project).toEqual(original);
    expect(source.project).toEqual(original);
    await storage.release(master.snapshotId, master.attemptId);
    await storage.release(clean.snapshotId, clean.attemptId);
  } finally { await fixture.service.dispose(); }
});

it('prepares more than 512 workbench sources without materializing all audio at acquisition', async () => {
  const media = new Map<string, Uint8Array>();
  const base = projectWithMedia(media);
  const audioAssets = Array.from({ length: 513 }, (_, index) => {
    const id = randomUUID();
    const bytes = Buffer.from(`frozen audio fixture ${index}`);
    media.set(id, bytes);
    return { id, kind: 'audio' as const, name: `SFX ${index}`, relativePath: `assets/sfx-${index}.wav`,
      mimeType: 'audio/wav', durationMs: 1000, sha256: hash(bytes) };
  });
  const shot = base.shots[0]!;
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, ...audioAssets],
    shots: [{ ...shot, audioClips: audioAssets.map(({ id }) => ({
      id: randomUUID(), assetId: id, role: 'sfx', name: 'SFX', startMs: 0, endMs: 30, offsetMs: 0, volume: 1,
    })) }],
  });
  const fixture = await harness({ project, media });
  try {
    const selected = await selectOutput(fixture);
    const prepared = await fixture.service.prepare({ ...requestFor(fixture, selected.selectionId),
      scope: { kind: 'range', startMs: 0, endMs: 40 },
      output: { width: 320, height: 240, fps: 24, fit: 'fit', quality: 'standard', audio: true, transparent: false },
    });
    if (prepared.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(prepared));
    expect(prepared.candidate.preparationTiming).toMatchObject({ submittedAt: expect.any(String), preflightMs: expect.any(Number), freezeMs: expect.any(Number) });
    expect(prepared.candidate.mediaManifest.filter(entry => entry.kind === 'audio')).toHaveLength(513);
    const storeReads = vi.spyOn(fixture.fileStore, 'readAsset');
    const input = await fixture.service.acquireCandidateForExport(prepared.candidate.snapshotId);
    const sounds = input.media.filter(entry => entry.kind === 'audio');
    expect(sounds).toHaveLength(513);
    expect(sounds.every(sound => sound.bytes === undefined && sound.readBytes)).toBe(true);
    const atStart = storeReads.mock.calls.length;
    expect(atStart).toBe(input.media.filter(entry => entry.kind === 'image').length);
    const first = sounds.find(sound => sound.assetId === audioAssets[0]!.id)!;
    media.set(first.assetId, Buffer.from('edited after freeze'));
    expect(Buffer.from(await first.readBytes!()).toString()).toBe('frozen audio fixture 0');
    expect(storeReads).toHaveBeenCalledTimes(atStart + 1);
    fixture.service.releaseCandidateExport(prepared.candidate.snapshotId);
  } finally { await fixture.service.dispose(); }
}, 15_000);

it('freezes no-subtitle companions without leaking nested or alternate-take captions or muting sound', async () => {
  const media = new Map<string, Uint8Array>();
  const base = projectWithMedia(media);
  const assetId = randomUUID(), audioClipId = randomUUID();
  const audio = Buffer.from('recorded nested dialogue');
  media.set(assetId, audio);
  const source = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, kind: 'audio', name: '合成对白', relativePath: 'assets/nested.wav', durationMs: 400,
    mimeType: 'audio/wav', sha256: hash(audio),
  }] });
  const inner = createBlankComposition(source, { name: '内层对白', durationMs: 1000 });
  const authored = saveCompositionContent(inner.project, inner.definition.id, { ...inner.definition.content,
    audioClips: [{ id: audioClipId, assetId, name: '嵌套对白', role: 'dialogue', startMs: 100, endMs: 500,
      offsetMs: 0, volume: 1 }],
    dialogues: [{ id: randomUUID(), speakerType: 'narrator', subtitleStyleId: IDS.subtitle, text: '合成里的对白',
      startMs: 100, endMs: 500, audioClipId }],
  });
  const outer = createBlankComposition(authored, { name: '外层合成', durationMs: 1000 });
  const nested = addCompositionInstance(outer.project, outer.definition.content.id, inner.definition.id);
  const placed = addCompositionInstance(nested.project, IDS.shot, outer.definition.id).project;
  const shot = placed.shots[0]!;
  const activeId = randomUUID(), alternateId = randomUUID(), sequenceId = randomUUID(), staleSequenceId = randomUUID();
  const staleTake = { id: randomUUID(), name: '对白已删除的旧演法', overrides: [
    { path: [{ field: 'dialogues' }, { id: randomUUID() }, { field: 'text' }], value: '过期对白' },
  ] };
  const alternate = { ...shot, dialogues: [{ ...shot.dialogues[0]!, text: '备用演法的对白', subtitleHidden: false }] };
  const project = ProjectSchema.parse({ ...placed,
    shotTakes: [{ shotId: shot.id, activeId, takes: [
      { id: activeId, name: '原版', overrides: [] },
      { id: alternateId, name: '备用', overrides: shotTakeOverrides(shot, alternate) },
      staleTake,
    ] }],
    editorialSequences: [
      { id: sequenceId, name: '正片', occurrences: [
        { id: randomUUID(), shotId: shot.id, takeId: alternateId, sourceInMs: 0, sourceOutMs: 1000 },
      ] },
      { id: staleSequenceId, name: '过期剪法', occurrences: [
        { id: randomUUID(), shotId: shot.id, takeId: staleTake.id, sourceInMs: 0, sourceOutMs: 1000 },
      ] },
    ],
  });
  const original = structuredClone(project);
  const fixture = await harness({ project, media });
  const queueRoot = path.join(fixture.root, 'caption-editions');
  const protection = {
    encryptStringAsync: async (content: string) => Buffer.from(content),
    decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString(), shouldReEncrypt: false }),
  };
  const makeStore = () => new ExportQueueStore(queueRoot, protection, { getCurrentProjectSnapshot: () => null, mediaReader: mediaReader(media) });
  const queue = makeStore();
  const freeze = async (name: string, clean: boolean, scope: ExportScope = { kind: 'sequence', sequenceId }) => {
    const jobId = randomUUID();
    const result = await queue.freeze(fixture.projectRoot, fixture.getCurrent(), {
      jobId, outputPath: path.join(fixture.outputDirectory, name + '.mp4'),
      target: { format: 'mp4', scope,
        output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: true } },
      ...(clean && { edition: { hideSubtitles: true } }),
    }, new AbortController().signal);
    return makeStore().acquire(result.snapshotId, jobId);
  };
  const captions = ({ candidate }: Awaited<ReturnType<typeof freeze>>) => {
    const scopedShot = resolveExportScope(candidate.project, candidate.scope!).shots[0]!;
    return buildDialogueSubtitleCues(compositionPlayback.resolveCompositionDialogues(candidate.project, scopedShot)).map(row => row.text);
  };
  try {
    // The valid direct Shot has neither an editorial caption mask nor a dependency on the stale take.
    const cleanShot = await freeze('clean-shot', true, { kind: 'shot', shotId: shot.id });
    expect(captions(cleanShot)).toEqual([]);
    expect(cleanShot.candidate.project.shotTakes?.[0]?.takes.find(take => take.id === staleTake.id)).toEqual(staleTake);
    const master = await freeze('master', false);
    const clean = await freeze('clean', true);
    expect(captions(master)).toEqual(['合成里的对白', '备用演法的对白']);
    expect(captions(clean)).toEqual([]);
    await expect(freeze('stale-cut', true, { kind: 'sequence', sequenceId: staleSequenceId })).rejects.toThrow('PREPARATION_FAILED');
    expect(clean.candidate.renderSettings).toEqual(master.candidate.renderSettings);
    expect(clean.candidate.mediaManifest.map(({ assetId, sha256 }) => [assetId, sha256]))
      .toEqual(master.candidate.mediaManifest.map(({ assetId, sha256 }) => [assetId, sha256]));
    const sound = clean.media.find(row => row.assetId === assetId)!;
    expect(Buffer.from(await readFrozenMediaBytes(sound))).toEqual(audio);
    expect(fixture.getCurrent().project).toEqual(original);
  } finally { await fixture.service.dispose(); }
});

it('persists an unvoiced copy as mixer intent without changing its frozen speech performance', async () => {
  const media = new Map<string, Uint8Array>();
  const base = projectWithMedia(media);
  const assetId = randomUUID(), clipId = randomUUID();
  const project = ProjectSchema.parse({ ...base,
    assets: [...base.assets, { id: assetId, kind: 'audio', name: 'Line', relativePath: 'assets/line.wav',
      mimeType: 'audio/wav', durationMs: 600 }],
    shots: base.shots.map(shot => ({ ...shot,
      audioClips: [{ id: clipId, assetId, name: 'Line', role: 'dialogue', startMs: 250, endMs: 850, offsetMs: 0, volume: 0.7 }],
      dialogues: shot.dialogues.map(line => ({ ...line, audioClipId: clipId, endMs: 850 })),
    })) });
  // Deliberately provide no recording bytes: this edition does not mix them.
  const fixture = await harness({ project, media });
  const create = () => new ExportQueueStore(path.join(fixture.root, 'unvoiced-queue'), {
    encryptStringAsync: async content => Buffer.from(content),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null, mediaReader: mediaReader(media) });
  const request = { jobId: randomUUID(), outputPath: path.join(fixture.outputDirectory, 'unvoiced.mp4'),
    target: { format: 'mp4', scope: { kind: 'project' } }, edition: { mutedRoles: ['dialogue'] } } as const;
  const frozen = await create().freeze(fixture.projectRoot, fixture.getCurrent(),
    { ...request, edition: { mutedRoles: ['dialogue'] } }, new AbortController().signal);
  const reopened = await create().acquire(frozen.snapshotId, request.jobId);
  expect(reopened.candidate.mutedRoles).toEqual(['dialogue']);
  expect(reopened.candidate.project.shots[0]!.audioClips[0]).toMatchObject({ id: clipId, volume: 0.7 });
  expect(reopened.media.every(entry => entry.kind !== 'audio')).toBe(true);
});

it('F08: prepares and draws the selected character’s dialogue mouth at 100ms', async () => {
  const media = new Map<string, Uint8Array>();
  const base = projectWithMedia(media);
  const audioId = randomUUID();
  const clipId = randomUUID();
  const project = ProjectSchema.parse({
    ...base,
    assets: [...base.assets, { id: audioId, kind: 'audio', name: 'Line', relativePath: 'assets/line.wav',
      mimeType: 'audio/wav', durationMs: 600, sha256: 'a'.repeat(64) }],
    characters: base.characters.map((character) => ({ ...character, mouthOpenAssetId: IDS.assetChar2 })),
    shots: base.shots.map((shot) => ({
      ...shot,
      audioClips: [{ id: clipId, role: 'dialogue', name: 'Line', assetId: audioId,
        startMs: 0, endMs: 600, offsetMs: 0, volume: 1 }],
      dialogues: shot.dialogues.map((line) => ({ ...line, audioClipId: clipId, startMs: 0, endMs: 600 })),
    })),
  });
  const fixture = await harness({ project, media });
  const options = { shotId: IDS.shot, layerId: IDS.layerChar, transparent: true, spriteSheet: true } as const;
  const selected = await fixture.service.selectOutput({
    projectRoot: fixture.projectRoot, projectId: project.id, projectName: project.name,
    openInstanceId: OPEN_INSTANCE_ID, pngSequence: options,
  }, path.join(fixture.outputDirectory, 'speaker-atlas'));
  if (selected.status !== 'selected') throw new Error(JSON.stringify(selected));
  const prepared = await fixture.service.prepare(requestFor(fixture, selected.selectionId));
  if (prepared.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(prepared));
  expect(prepared.candidate.mediaManifest.map(({ assetId }) => assetId).sort()).toEqual([IDS.assetChar, IDS.assetChar2]);
  const schedule = planPngSequenceFrames(prepared.candidate.project, options);
  const visual = evaluateExportShotAtTime(project, schedule.shot, 100, undefined, undefined, schedule.selectedLayer?.id);
  const model = buildStageRenderModel(project, visual, {
    [IDS.assetChar]: 'blob:closed', [IDS.assetChar2]: 'blob:open',
  });
  expect(visual.backgroundLayerId).toBeNull();
  expect(visual.layers.map(({ id }) => id)).toEqual([IDS.layerChar]);
  expect(visual.layers[0]?.mouthOverrideAssetId).toBe(IDS.assetChar2);
  expect(model.layers.map(({ assetId }) => assetId)).toEqual([IDS.assetChar2]);
});

it('uses the full PNG clock for whole and cross-shot atlases while rejecting conflicting anchors and preserving shot ranges', async () => {
  const media = new Map<string, Uint8Array>();
  const base = projectWithMedia(media);
  const second = { ...base.shots[0]!, id: randomUUID(), name: '另一个镜头' };
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: undefined, shots: [...base.shots, second] });
  const fixture = await harness({ project, media });
  const prepare = async (name: string, pngSequence: import('../../src/shared/export-preparation-types').PngSequenceOptions, scope?: ExportScope) => {
    const selected = await fixture.service.selectOutput({
      projectRoot: fixture.projectRoot, projectId: project.id, projectName: project.name, openInstanceId: OPEN_INSTANCE_ID, pngSequence,
    }, path.join(fixture.outputDirectory, name));
    if (selected.status !== 'selected') throw new Error(JSON.stringify(selected));
    return fixture.service.prepare({ ...requestFor(fixture, selected.selectionId), scope });
  };
  const shot = { shotId: IDS.shot, transparent: true };
  const range = { startMs: 42, endMs: 166 };
  const cut = project.shots[0]!.durationMs;
  const across = { kind: 'range', startMs: cut - 51, endMs: cut + 74 } as const;
  for (const scope of [{ kind: 'project' } as const, across]) {
    const atlas = await prepare('atlas-' + scope.kind, { ...shot, spriteSheet: true }, scope);
    expect(atlas).toMatchObject({ status: 'PREPARATION_READY', candidate: { scope, pngSequence: { spriteSheet: true } } });
    if (atlas.status === 'PREPARATION_READY') await fixture.service.finalizeCandidateExport(atlas.candidate.snapshotId);
  }
  expect(await prepare('atlas-layer', { ...shot, spriteSheet: true, layerId: IDS.layerChar }, across)).toMatchObject({ status: 'BLOCK' });
  expect(await prepare('atlas-invalid', { ...shot, spriteSheet: true, range }, across)).toMatchObject({ status: 'BLOCK' });
  expect(await prepare('atlas-other', { ...shot, spriteSheet: true, shotId: second.id }, across)).toMatchObject({ status: 'BLOCK' });
  expect(await prepare('wrong-anchor', shot, { kind: 'shot', shotId: second.id })).toMatchObject({ status: 'BLOCK' });
  expect(await prepare('wrong-range', { ...shot, range }, { kind: 'shot', shotId: IDS.shot })).toMatchObject({ status: 'BLOCK' });
  const legacy = await prepare('legacy-range', { ...shot, range, spriteSheet: true });
  expect(legacy).toMatchObject({ status: 'PREPARATION_READY', candidate: { pngSequence: { ...shot, range, spriteSheet: true } } });
  if (legacy.status === 'PREPARATION_READY') await fixture.service.finalizeCandidateExport(legacy.candidate.snapshotId);
  const explicit = await prepare('explicit-shot', { ...shot, spriteSheet: true }, { kind: 'shot', shotId: IDS.shot });
  expect(explicit).toMatchObject({ status: 'PREPARATION_READY', candidate: { scope: { kind: 'shot', shotId: IDS.shot } } });
  if (explicit.status === 'PREPARATION_READY') await fixture.service.finalizeCandidateExport(explicit.candidate.snapshotId);
});

it('prepares export with a missing Adaptive Parts expression file and includes it again after repair', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==',
    'base64',
  );
  const expressionId = randomUUID();
  const base = projectWithMedia();
  const faceAsset = base.assets.find(({ id }) => id === IDS.assetChar)!;
  let project = ProjectSchema.parse({
    ...base,
    assets: [...base.assets, { ...faceAsset, id: expressionId, relativePath: 'assets/expression.png' }]
      .map((asset) => ({ ...asset, width: 1, height: 1, sha256: hash(png) })),
  });
  const service = new CharacterService();
  const partId = randomUUID();
  project = service.createAdaptiveParts(project, {
    name: 'Adaptive Parts',
    parts: [{
      partId,
      source: { kind: 'manual', sourceId: 'original-face' },
      assetId: IDS.assetChar,
      imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      drawOrder: 0,
      visible: true,
    }],
  });
  const characterId = project.characters.at(-1)!.id;
  project = service.setAdaptivePartsFaceBinding(project, characterId, { targetPartId: partId });
  project = service.addExpression(project, characterId, { name: 'Smile', assetId: expressionId });
  const character = project.characters.at(-1)!;
  project = service.setDefaultExpression(project, characterId, character.expressions![0]!.id);
  project = service.setMouthOpenAsset(project, characterId, IDS.assetChar2);
  const layer = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 900, y: 500 });
  project = upsertMouthCueEventAtTime(layer.project, IDS.shot, layer.layer.id, 'open', 800);
  const sequenceId = randomUUID();
  project = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '整片', occurrences: [{ id: randomUUID(), shotId: IDS.shot,
      sourceInMs: 0, sourceOutMs: project.shots[0]!.durationMs }] }] });
  const fixture = await harness({ project, reader: new MainProjectAssetReader() });
  fixture.setCurrent({ ...fixture.getCurrent(), dirty: false });
  const archives: NonNullable<ReturnType<typeof freezeDeliveryProvenance>>[] = [];
  for (const asset of fixture.project.assets) {
    if (asset.id !== expressionId) await writeFile(path.join(fixture.projectRoot, asset.relativePath), png);
  }
  const prepare = async (name: string) => {
    const selection = await selectOutput(fixture, name);
    const result = await fixture.service.prepare(requestFor(fixture, selection.selectionId));
    expect(result.status).toBe('PREPARATION_READY');
    if (result.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(result));
    const candidate = result.candidate;
    const archive = freezeDeliveryProvenance(randomUUID(), candidate, false)!;
    expect(archive).toBeDefined();
    archives.push(archive);
    const shot = candidate.project.shots[0]!;
    const urls = Object.fromEntries(candidate.mediaManifest.map(({ assetId }) => [assetId, `blob:${assetId}`]));
    const model = buildStageRenderModel(candidate.project, evaluateShotAtTime(shot, 0, candidate.project), urls);
    return model.layers.find(({ id }) => id === layer.layer.id)!.parts[0]!.asset.id;
  };

  expect(await prepare('missing.png.mp4')).toBe(IDS.assetChar);
  await writeFile(path.join(fixture.projectRoot, 'assets/expression.png'), 'corrupt contents');
  expect(await prepare('corrupt.mp4')).toBe(IDS.assetChar);
  await writeFile(path.join(fixture.projectRoot, 'assets/expression.png'), png);
  expect(await prepare('repaired.mp4')).toBe(expressionId);
  const range = { shotId: IDS.shot, startMs: 0, endMs: 250 };
  expect(sealedPerformanceRange(archives[0]!, project, range, 1000)).toBeUndefined();
  expect(sealedPerformanceRange(archives[1]!, project, range, 1000)).toBeUndefined();
  expect(sealedPerformanceRange(archives[2]!, project, range, 1000)).toMatchObject({ startFrame: 0, endFrame: 6 });
  await fixture.service.dispose();
});

it('shares Main validation within each candidate but rechecks source bytes across candidates', async () => {
  const png = encodeRgbaPng({ width: 16, height: 16, data: new Uint8Array(16 * 16 * 4).fill(255) });
  const original = buildProject();
  const project = ProjectSchema.parse({
    ...original,
    assets: original.assets.map(asset => ({
      ...asset, width: 16, height: 16, sha256: hash(png), relativePath: 'assets/' + asset.id + '.png',
    })),
  });
  const fixture = await harness({ project, reader: new MainProjectAssetReader() });
  for (const asset of project.assets) await writeFile(path.join(fixture.projectRoot, asset.relativePath), png);
  const first = await selectOutput(fixture, 'first-candidate.mp4');
  const parse = vi.spyOn(ProjectSchema, 'parse');
  try {
    expect(await fixture.service.prepare(requestFor(fixture, first.selectionId))).toMatchObject({
      status: 'PREPARATION_READY',
      candidate: { mediaManifest: expect.arrayContaining([
        expect.objectContaining({ assetId: IDS.assetBg, sha256: hash(png) }),
        expect.objectContaining({ assetId: IDS.assetChar, sha256: hash(png) }),
      ]) },
    });
    // prepare safe-parses the exact Project once, without a second Project
    // parse in the real image reader for each of its frozen assets.
    expect(parse).not.toHaveBeenCalled();
  } finally {
    parse.mockRestore();
  }

  const changed = Uint8Array.from(png);
  changed[changed.byteLength - 1] = 0;
  expect(hash(changed)).not.toBe(hash(png));
  await writeFile(path.join(fixture.projectRoot, project.assets[0]!.relativePath), changed);
  const second = await selectOutput(fixture, 'second-candidate.mp4');
  expect(await fixture.service.prepare(requestFor(fixture, second.selectionId))).toMatchObject({
    status: 'BLOCK', issues: expect.arrayContaining([expect.objectContaining({ code: 'REQUIRED_MEDIA_UNAVAILABLE' })]),
  });
  await fixture.service.dispose();
});

it('freezes actual image and recording bytes before source replacement and identifies a changed preflight source', async () => {
  const png = encodeRgbaPng({ width: 16, height: 16, data: new Uint8Array(16 * 16 * 4).fill(255) });
  const wav = Buffer.alloc(44 + 1600);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(1600, 40);
  const base = buildProject(), soundId = randomUUID();
  const project = ProjectSchema.parse({ ...base,
    assets: [...base.assets.map(asset => ({ ...asset, name: asset.id === IDS.assetBg ? '需恢复版本的原件' : asset.name,
      width: 16, height: 16, sha256: hash(png), relativePath: 'assets/' + asset.id + '.png' })),
      { id: soundId, kind: 'audio', name: '原录音', mimeType: 'audio/wav', relativePath: 'assets/voice.wav', sha256: hash(wav), durationMs: 100 }],
    shots: [{ ...base.shots[0], audioClips: [{ id: randomUUID(), assetId: soundId, name: '原录音', role: 'sfx',
      startMs: 0, endMs: 100, offsetMs: 0, volume: 1 }] }],
  });
  const reader = new MainProjectAssetReader(), fixture = await harness({ project, reader });
  const folder = path.join(fixture.root, 'real-queue');
  const store = () => new ExportQueueStore(folder, {
    encryptStringAsync: async content => Buffer.from(content),
    decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null, mediaReader: new MainProjectAssetReader() });
  const jobId = randomUUID(), request = { jobId, outputPath: path.join(fixture.outputDirectory, 'queue.mp4'),
    target: { format: 'mp4', scope: { kind: 'project' } } } as const;
  const bg = project.assets.find(a => a.id === IDS.assetBg)!;
  const replacement = Uint8Array.from(png);
  const lastByte = replacement.length - 1;
  replacement[lastByte] = replacement[lastByte]! ^ 1;
  const changedAudio = Buffer.from(wav); changedAudio.writeInt16LE(1234, 44);
  try {
    for (const asset of project.assets) await writeFile(path.join(fixture.projectRoot, asset.relativePath), asset.kind === 'audio' ? wav : png);
    const frozen = await store().freeze(fixture.projectRoot, fixture.getCurrent(), request, new AbortController().signal);
    // A reopened job can repair damaged private files while exact originals
    // are still available. The repaired copy must survive later source edits.
    const privateFile = (assetId: string) => path.join(folder, frozen.snapshotId,
      frozen.mediaManifest.find(entry => entry.assetId === assetId)!.contentRelativePath);
    await writeFile(privateFile(bg.id), replacement);
    await writeFile(privateFile(soundId), changedAudio);
    // A junction at the media directory must not redirect a repair.
    const media = path.dirname(privateFile(bg.id)), moved = path.join(fixture.root, 'moved-media');
    await rename(media, moved);
    await symlink(moved, media, 'junction');
    try {
      await expect(store().acquire(frozen.snapshotId, jobId)).rejects.toThrow('FROZEN_MEDIA_UNAVAILABLE');
      expect(await readFile(path.join(moved, path.basename(privateFile(bg.id))))).toEqual(Buffer.from(replacement));
    } finally {
      await unlink(media);
      await rename(moved, media);
    }
    const repaired = await store().acquire(frozen.snapshotId, jobId);
    expect(Buffer.from(await readFrozenMediaBytes(repaired.media.find(m => m.assetId === bg.id)!))).toEqual(Buffer.from(png));
    expect(Buffer.from(await readFrozenMediaBytes(repaired.media.find(m => m.assetId === soundId)!))).toEqual(wav);
    // Same-length in-place overwrite and replacement at exactly the old paths.
    await writeFile(path.join(fixture.projectRoot, bg.relativePath), replacement);
    const from = path.join(fixture.projectRoot, 'assets', 'voice-next.wav');
    await writeFile(from, changedAudio);
    await rename(from, path.join(fixture.projectRoot, 'assets', 'voice.wav'));
    fixture.setCurrent({ ...fixture.getCurrent(), revision: 8, project: { ...project, name: '后续编辑' } });
    const recovered = await store().acquire(frozen.snapshotId, jobId);
    expect(recovered.candidate.project.name).toBe(project.name);
    expect(recovered.candidate.renderSettings).toEqual(frozen.renderSettings);
    expect(Buffer.from(await readFrozenMediaBytes(recovered.media.find(m => m.assetId === IDS.assetBg)!))).toEqual(Buffer.from(png));
    expect(Buffer.from(await readFrozenMediaBytes(recovered.media.find(m => m.assetId === soundId)!))).toEqual(wav);
    await writeFile(privateFile(bg.id), replacement);
    await expect(store().acquire(frozen.snapshotId, jobId)).rejects.toThrow('FROZEN_MEDIA_CHANGED');
    expect(await readFile(path.join(fixture.projectRoot, bg.relativePath))).toEqual(Buffer.from(replacement));
    await store().release(frozen.snapshotId, jobId);
    await writeFile(path.join(fixture.projectRoot, bg.relativePath), png);
    await writeFile(path.join(fixture.projectRoot, 'assets', 'voice.wav'), wav);
    const size = reader.getByteLength.bind(reader);
    vi.spyOn(reader, 'getByteLength').mockImplementation(async (root, asset) => {
      const result = await size(root, asset);
      if (asset.id === IDS.assetBg) await writeFile(path.join(root, asset.relativePath), replacement);
      return result;
    });
    const selection = await selectOutput(fixture, 'not-adopted.mp4');
    const blocked = await fixture.service.prepare(requestFor(fixture, selection.selectionId));
    expect(blocked).toMatchObject({ status: 'BLOCK', issues: expect.arrayContaining([
      expect.objectContaining({ code: 'REQUIRED_MEDIA_UNAVAILABLE', location: expect.stringContaining('需恢复版本的原件') }),
    ]) });
    expect(await readdir(fixture.outputDirectory)).toEqual([]);
  } finally {
    await fixture.service.dispose();
  }
});

it('restores a missing single-export image without overwriting an unrelated hard link', async () => {
  const fixture = await harness();
  try {
    const selection = await selectOutput(fixture);
    const result = await fixture.service.prepare(requestFor(fixture, selection.selectionId));
    if (result.status !== 'PREPARATION_READY') throw new Error(result.status);
    const { snapshotId, mediaManifest } = result.candidate;
    const bg = mediaManifest.find(item => item.assetId === IDS.assetBg)!;
    const original = fixture.media.get(bg.assetId)!;
    const frozen = path.join(fixture.fileStore.rootDirectory, snapshotId, bg.contentRelativePath);
    await writeFile(path.join(fixture.projectRoot, bg.sourceRelativePath), original);
    await rm(frozen);
    const input = await fixture.service.acquireCandidateForExport(snapshotId);
    expect(Buffer.from(await readFrozenMediaBytes(input.media.find(item => item.assetId === bg.assetId)!))).toEqual(original);
    fixture.service.releaseCandidateExport(snapshotId);
    const foreign = path.join(fixture.root, 'unrelated.png');
    await writeFile(foreign, 'keep this file');
    await rm(frozen);
    await link(foreign, frozen);
    await expect(fixture.service.acquireCandidateForExport(snapshotId)).rejects.toThrow('FROZEN_MEDIA_CHANGED');
    expect(await readFile(foreign, 'utf8')).toBe('keep this file');
  } finally { await fixture.service.dispose(); }
});

it('keeps bounded observation staging isolated and falls back to the owned disk store', async () => {
  const fixture = await harness();
  const store = new NodeExportPreparationFileStore(path.join(fixture.root, 'observation-staging'), 4);
  const first = randomUUID(), second = randomUUID(), third = randomUUID(), handle = randomUUID();
  const source = Uint8Array.from([1, 2, 3, 4]);
  await store.create(first);
  const relative = await store.writeAsset(first, handle, 'image/png', source);
  await expect(readFile(path.join(store.getOwnedPath(first)!, relative))).rejects.toMatchObject({ code: 'ENOENT' });
  source.fill(7);
  const acquired = await store.readAsset(first, handle, 'image/png');
  expect(acquired).toEqual(Uint8Array.from([1, 2, 3, 4]));
  acquired.fill(8);
  expect(await store.readAsset(first, handle, 'image/png')).toEqual(Uint8Array.from([1, 2, 3, 4]));

  await store.create(second);
  await expect(store.readAsset(second, handle, 'image/png')).rejects.toMatchObject({ code: 'ENOENT' });
  const spilled = await store.writeAsset(second, handle, 'image/png', source);
  expect(await readFile(path.join(store.getOwnedPath(second)!, spilled))).toEqual(Buffer.from(source));
  await store.delete(first);
  await expect(store.readAsset(first, handle, 'image/png')).rejects.toThrow('not owned');

  await store.create(third);
  const residentAgain = await store.writeAsset(third, handle, 'image/png', Uint8Array.from([5]));
  await expect(readFile(path.join(store.getOwnedPath(third)!, residentAgain))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await store.readAsset(second, handle, 'image/png')).toEqual(source);
  expect(await store.readAsset(third, handle, 'image/png')).toEqual(Uint8Array.from([5]));
  expect(store.disposeSync()).toEqual([]);
  expect(await readdir(store.rootDirectory)).toEqual([]);
  await fixture.service.dispose();
});

it('does not scan reference labels for unrelated assets in scoped visual preparation', () => {
  const project = projectWithMedia();
  const expected = collectExportPreparationMedia(project, IDS.layerChar);
  const unused = Array.from({ length: 100 }, (_, index) => ({
    ...project.assets[0]!, id: randomUUID(), name: 'Unused ' + index, relativePath: 'assets/unused-' + index + '.png',
  }));
  const scan = vi.spyOn(assetReferences, 'scanAssetReferences');
  try {
    const shots = project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
      layer.id === IDS.layerAsset
        ? { ...layer, visible: false, source: { kind: 'asset' as const, assetId: unused[0]!.id } }
        : layer,
    ) }));
    const actual = collectExportPreparationMedia({ ...project, shots, assets: [...project.assets, ...unused] }, IDS.layerChar);
    expect(actual).toEqual(expected);
    expect(scan.mock.calls.length).toBeGreaterThan(0);
    const scanned = scan.mock.calls.map(([, id]) => id);
    expect(scanned).toEqual([...new Set(scanned)]);
    expect(scanned.every(id => actual.some(({ asset }) => asset.id === id))).toBe(true);
  } finally {
    scan.mockRestore();
  }
});

describe('DL-01 export preparation domain rules', () => {
  it('uses the versioned capability matrix as the formal media support source', () => {
    const matrix = EXPORT_PREPARATION_SUPPORT_PROFILE.capabilityMatrix;
    const flaSequence = matrix.entries.find(
      (entry) => entry.id === 'fla-frame-sequence',
    );

    expect(matrix.version).toBe(EXPORT_PREPARATION_SUPPORT_PROFILE.version);
    expect(EXPORT_PREPARATION_SUPPORT_PROFILE.audio).toBe('supported');
    expect(
      EXPORT_PREPARATION_SUPPORT_PROFILE.windowsFormalOutputMaxPathCharacters,
    ).toBe(EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS);
    expect(exportCapabilityStatusForMimeType('image/png')).toBe(
      'SUPPORTED_VERIFIED',
    );
    expect(exportCapabilityStatusForMimeType('image/jpeg')).toBe(
      'SUPPORTED_UNVERIFIED',
    );
    expect(exportCapabilityStatusForMimeType('image/svg+xml')).toBe(
      'SUPPORTED_UNVERIFIED',
    );
    expect(exportCapabilityStatusForMimeType('audio/wav')).toBe(
      'SUPPORTED_VERIFIED',
    );
    expect(exportCapabilityStatusForMimeType('audio/aac')).toBe('UNKNOWN');
    expect(flaSequence?.statuses).toEqual({
      import: 'SUPPORTED_VERIFIED',
      shot: 'SUPPORTED_VERIFIED',
      preview: 'SUPPORTED_VERIFIED',
      formalExport: 'SUPPORTED_UNVERIFIED',
    });
    expect(
      EXPORT_PREPARATION_SUPPORT_PROFILE.imageMimeTypes,
    ).toEqual(['image/png', 'image/jpeg', 'image/svg+xml']);
    expect(EXPORT_PREPARATION_SUPPORT_PROFILE.audioMimeTypes).toEqual([
      'audio/mpeg',
      'audio/wav',
    ]);
  });

  it('enumerates current visual assets and keeps text-only subtitles audio-free', () => {
    const project = projectWithMedia();
    const media = collectExportPreparationMedia(project);
    expect(media.map((entry) => entry.asset.id)).toEqual(
      expect.arrayContaining([IDS.assetBg, IDS.assetChar]),
    );
    expect(media.map((entry) => entry.asset.id)).not.toContain(IDS.assetChar2);
    expect(media.every((entry) => entry.asset.kind === 'image')).toBe(true);
    expect(evaluateExportPreparationSupport(project, 'static')).toEqual([]);
    expect(evaluateExportPreparationSupport(project, 'speaker-focus')).toEqual([]);
  });

  it('keeps arbitrary SVG image assets outside formal export support', () => {
    const base = projectWithMedia();
    const project = ProjectSchema.parse({
      ...base,
      assets: base.assets.map((asset) => asset.id === IDS.assetBg
        ? { ...asset, mimeType: 'image/svg+xml' }
        : asset),
    });
    const issues = evaluateExportPreparationSupport(project, 'static');
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE',
          location: expect.any(String),
        }),
      ]),
    );
  });

  it('freezes generated FLA Graphic SVG frames for formal playback export', async () => {
    const media = new Map<string, Uint8Array>();
    const structuredProject = projectWithFlaGraphicAnimation(media);
    const project = ProjectSchema.parse({
      ...structuredProject,
      animations: structuredProject.animations.map((animation) => {
        if ('kind' in animation && animation.kind === 'fla-graphic') {
          const legacyUnstructured = { ...animation };
          delete legacyUnstructured.structure;
          return legacyUnstructured;
        }
        return animation;
      }),
    });
    const requiredAssets = collectExportPreparationMedia(project);
    const frameAsset = project.assets.find(
      (asset) => asset.kind === 'image' &&
        asset.flaGraphicFrame?.definitionId === IDS.animation,
    )!;
    expect(evaluateExportPreparationSupport(project, 'static')).toEqual([]);
    expect(requiredAssets.map((entry) => entry.asset.id)).toContain(frameAsset.id);

    const fixture = await harness({ project, media });
    const selection = await selectOutput(fixture, 'fla-graphic-export.mp4');
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;
    const manifest = prepared.candidate.mediaManifest.find(
      (entry) => entry.assetId === frameAsset.id,
    );
    expect(manifest?.mimeType).toBe('image/svg+xml');
    const acquired = await fixture.service.acquireCandidateForExport(
      prepared.candidate.snapshotId,
    );
    const acquiredFrame = acquired.media.find(
      (entry) => entry.assetId === frameAsset.id,
    );
    expect(acquiredFrame).toMatchObject({
      assetId: frameAsset.id,
      kind: 'image',
      mimeType: 'image/svg+xml',
    });
    expect([...await readFrozenMediaBytes(acquiredFrame!)]).toEqual([...media.get(frameAsset.id)!]);
    fixture.service.releaseCandidateExport(prepared.candidate.snapshotId);
  });

  it('freezes structured FLA resources when the animation starts after time zero', () => {
    const media = new Map<string, Uint8Array>();
    const project = projectWithFlaGraphicAnimation(media, 500);
    const shot = project.shots[0]!;
    const animationLayer = shot.layers.find(
      (layer) => layer.source.kind === 'animation',
    )!;
    if (animationLayer.source.kind !== 'animation') {
      throw new Error('Expected a FLA Graphic animation layer.');
    }
    const animationId = animationLayer.source.animationId;
    const animation = project.animations.find(
      (candidate) => candidate.id === animationId,
    );
    if (!animation || !('kind' in animation) || animation.kind !== 'fla-graphic') {
      throw new Error('Expected a FLA Graphic Definition.');
    }
    const beforeStart = evaluateShotAtTime(shot, 0, project).layers.find(
      (layer) => layer.id === animationLayer.id,
    );
    const requiredAssetIds = new Set(
      collectExportPreparationMedia(project).map((entry) => entry.asset.id),
    );

    expect(beforeStart?.visible).toBe(false);
    expect(requiredAssetIds).not.toContain(animation.frames[0]!.assetId);
    expect(requiredAssetIds).toContain(IDS.assetChar2);
  });

  it('validates and exports a structured FLA Graphic when its baked frame asset is missing or has a stale hash (#1083)', async () => {
    const media = new Map<string, Uint8Array>();
    const baseProject = projectWithFlaGraphicAnimation(media);
    const animation = baseProject.animations.find(
      (candidate) => 'kind' in candidate && candidate.kind === 'fla-graphic',
    )!;
    const bakedFrameAssetId = animation.frames[0]!.assetId;

    // 1. Remove baked frame asset completely from project.assets
    const missingBakedProject = ProjectSchema.parse({
      ...baseProject,
      assets: baseProject.assets.filter((asset) => asset.id !== bakedFrameAssetId),
    });
    expect(evaluateExportPreparationSupport(missingBakedProject, 'static')).toEqual([]);
    const requiredIds = collectExportPreparationMedia(missingBakedProject).map((e) => e.asset.id);
    expect(requiredIds).toContain(IDS.assetChar2);
    expect(requiredIds).not.toContain(bakedFrameAssetId);

    const fixture = await harness({ project: missingBakedProject, media });
    const selection = await selectOutput(fixture, 'structured-no-baked.mp4');
    const prepared = await fixture.service.prepare(requestFor(fixture, selection.selectionId));
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;
    expect(prepared.candidate.mediaManifest.some((m) => m.assetId === bakedFrameAssetId)).toBe(false);
    expect(prepared.candidate.mediaManifest.some((m) => m.assetId === IDS.assetChar2)).toBe(true);
    fixture.service.releaseCandidateExport(prepared.candidate.snapshotId);

    // 2. Stale baked hash on an unused baked frame asset must not fail validation or export
    const staleBakedProject = ProjectSchema.parse({
      ...baseProject,
      assets: baseProject.assets.map((asset) =>
        asset.id === bakedFrameAssetId ? { ...asset, sha256: 'f'.repeat(64) } : asset,
      ),
    });
    expect(evaluateExportPreparationSupport(staleBakedProject, 'static')).toEqual([]);
    const staleRequiredIds = collectExportPreparationMedia(staleBakedProject).map((e) => e.asset.id);
    expect(staleRequiredIds).not.toContain(bakedFrameAssetId);
  });

  it('requires and freezes baked frame asset when structured opaque fallback actually references it (#1083)', () => {
    const media = new Map<string, Uint8Array>();
    const baseProject = projectWithFlaGraphicAnimation(media);
    const animation = baseProject.animations.find(
      (candidate) => 'kind' in candidate && candidate.kind === 'fla-graphic',
    )!;
    if (!('kind' in animation) || animation.kind !== 'fla-graphic' || !animation.structure) {
      throw new Error('Expected structured FLA Graphic');
    }
    const bakedFrameAssetId = animation.frames[0]!.assetId;
    const withOpaqueFallback = {
      ...baseProject,
      animations: baseProject.animations.map((candidate) =>
        candidate.id !== animation.id
          ? candidate
          : {
              ...animation,
              structure: {
                ...animation.structure!,
                frames: [{
                  ordinal: 0,
                  layers: [{
                    name: 'Opaque',
                    nodes: [{
                      type: 'opaque' as const,
                      id: 'opaque-shape',
                      drawOrder: 0,
                      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                      opaqueKind: 'shape' as const,
                      fallbackScope: 'frame-crop' as const,
                      fallbackAssetId: bakedFrameAssetId,
                      fallbackViewBox: { x: 0, y: 0, width: 100, height: 100 },
                    }],
                  }],
                }],
              },
            },
      ),
    };
    const parsed = ProjectSchema.parse(withOpaqueFallback);
    const requiredIds = collectExportPreparationMedia(parsed).map((e) => e.asset.id);
    expect(requiredIds).toContain(bakedFrameAssetId);

    // Removing the referenced fallbackAssetId must fail Formal Project validation
    const missingFallback = ProjectSchema.safeParse({
      ...withOpaqueFallback,
      assets: withOpaqueFallback.assets.filter((asset) => asset.id !== bakedFrameAssetId),
    });
    expect(missingFallback.success).toBe(false);
  });

  it('enforces baked frame validation and freezes only unstructured frames in legacy and mixed multi-frame Graphics (#1083)', () => {
    const media = new Map<string, Uint8Array>();
    const baseProject = projectWithFlaGraphicAnimation(media);
    const animation = baseProject.animations.find(
      (candidate) => 'kind' in candidate && candidate.kind === 'fla-graphic',
    )!;
    if (!('kind' in animation) || animation.kind !== 'fla-graphic') {
      throw new Error('Expected FLA Graphic');
    }
    const frame0 = animation.frames[0]!;
    const frame1AssetId = 'c1000000-0000-4000-8000-000000000001';
    const frame1Sha = 'e'.repeat(64);
    const frame1Asset = {
      ...baseProject.assets.find((a) => a.id === frame0.assetId)!,
      id: frame1AssetId,
      sha256: frame1Sha,
      relativePath: 'assets/frame1.svg',
      flaGraphicFrame: { definitionId: animation.id, ordinal: 1 },
    };
    const mixedAnim = {
      ...animation,
      source: {
        ...animation.source,
        endFrameIndex: animation.source.startFrameIndex + 1,
      },
      durationMs: frame0.durationMs * 2,
      frames: [
        frame0,
        {
          ...frame0,
          ordinal: 1,
          sourceFrameIndex: frame0.sourceFrameIndex + 1,
          assetId: frame1AssetId,
          sha256: frame1Sha,
          startMs: frame0.durationMs,
        },
      ],
    };
    // Frame 0 has structure (baked asset missing -> OK), Frame 1 has NO structure (baked asset present -> OK)
    const mixedValid = ProjectSchema.parse({
      ...baseProject,
      assets: [
        ...baseProject.assets.filter((a) => a.id !== frame0.assetId),
        frame1Asset,
      ],
      animations: [mixedAnim],
    });
    const requiredIds = collectExportPreparationMedia(mixedValid).map((e) => e.asset.id);
    expect(requiredIds).not.toContain(frame0.assetId);
    expect(requiredIds).toContain(IDS.assetChar2);
    expect(requiredIds).toContain(frame1AssetId);

    // If unstructured Frame 1's baked asset is missing or has wrong hash -> validation MUST fail
    const mixedMissingFrame1 = ProjectSchema.safeParse({
      ...mixedValid,
      assets: mixedValid.assets.filter((a) => a.id !== frame1AssetId),
    });
    expect(mixedMissingFrame1.success).toBe(false);

    const mixedBadHashFrame1 = ProjectSchema.safeParse({
      ...mixedValid,
      assets: mixedValid.assets.map((a) =>
        a.id === frame1AssetId ? { ...a, sha256: 'd'.repeat(64) } : a,
      ),
    });
    expect(mixedBadHashFrame1.success).toBe(false);
  });

  it('validates and freezes bitmap resources inside normalized nested symbolDefinitions (#1083)', () => {
    const media = new Map<string, Uint8Array>();
    const baseProject = projectWithFlaGraphicAnimation(media);
    const animation = baseProject.animations.find(
      (candidate) => 'kind' in candidate && candidate.kind === 'fla-graphic',
    )!;
    if (!('kind' in animation) || animation.kind !== 'fla-graphic') {
      throw new Error('Expected FLA Graphic');
    }
    const bakedFrameAssetId = animation.frames[0]!.assetId;
    const normalizedProject = ProjectSchema.parse({
      ...baseProject,
      assets: baseProject.assets.filter((a) => a.id !== bakedFrameAssetId),
      animations: [{
        ...animation,
        structure: {
          version: 1,
          symbolDefinitions: {
            'Arm::0': {
              symbolRef: 'Arm',
              frameSelectionKey: '0',
              children: [{
                type: 'bitmap',
                id: 'def-arm-bmp',
                drawOrder: 0,
                localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                bitmapRef: 'Library/assetChar2.png',
                assetId: IDS.assetChar2,
              }],
            },
          },
          frames: [{
            ordinal: 0,
            layers: [{
              name: 'Main',
              nodes: [{
                type: 'symbol',
                id: 'sym-arm-a',
                drawOrder: 0,
                localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                symbolRef: 'Arm',
                nestedDefinitionId: 'Arm::0',
              }],
            }],
          }],
        },
      }],
    });
    const requiredIds = collectExportPreparationMedia(normalizedProject).map((e) => e.asset.id);
    expect(requiredIds).toContain(IDS.assetChar2);
    expect(requiredIds).not.toContain(bakedFrameAssetId);

    // Missing bitmap asset inside symbolDefinitions must fail validation
    const missingNestedBmp = ProjectSchema.safeParse({
      ...normalizedProject,
      assets: normalizedProject.assets.filter((a) => a.id !== IDS.assetChar2),
    });
    expect(missingNestedBmp.success).toBe(false);
  });

  it.each([
    { mode: 'once', endBehavior: 'hold' },
    { mode: 'once', endBehavior: 'hide' },
    { mode: 'loop', endBehavior: 'hold' },
    { mode: 'loop', endBehavior: 'hide' },
  ] as const)(
    'freezes all 60 ordinary animation frames, including the tail (%#)',
    async (animationPlayback) => {
      const media = new Map<string, Uint8Array>();
      const base = projectWithMedia(media);
      const template = buildProjectWithAnimation().animations[0]!;
      const image = base.assets.find((asset) => asset.kind === 'image')!;
      const frameDurationMs = 1_000 / 30;
      const frames = Array.from({ length: 60 }, (_, ordinal) => {
        const id = `10000000-0000-4000-8000-${(1_000 + ordinal).toString().padStart(12, '0')}`;
        const bytes = Buffer.from('frame:' + ordinal);
        media.set(id, bytes);
        const sha256 = hash(bytes);
        const asset = { ...image, id, sha256, relativePath: `assets/long-${ordinal}.png` };
        const frame = {
          ...template.frames[0]!,
          ordinal, sourceFrameIndex: ordinal, assetId: id, sha256,
          startMs: ordinal * frameDurationMs, durationMs: frameDurationMs,
        };
        return { asset, frame };
      });
      const shot = base.shots[0]!;
      const project = new LayerService().createFromAnimation(ProjectSchema.parse({
        ...base,
        assets: [...base.assets, ...frames.map(({ asset }) => asset)],
        animations: [{
          ...template,
          source: { ...template.source, targetKind: 'scene', startFrameIndex: 0, endFrameIndex: 59, sourceFps: 30 },
          frames: frames.map(({ frame }) => frame),
          durationMs: 2_000,
        }],
      }), shot.id, {
        animationId: template.id,
        startTimeMs: 800,
        position: { x: 700, y: 500 },
        playback: animationPlayback,
      }).project;
      expect(evaluateExportPreparationSupport(project, 'static')).toEqual([]);

      const fixture = await harness({ project, media });
      const selection = await selectOutput(fixture, 'long-animation.mp4');
      const result = await fixture.service.prepare(requestFor(fixture, selection.selectionId));
      expect(result.status).toBe('PREPARATION_READY');
      if (result.status !== 'PREPARATION_READY') return;
      const captured = new Set(result.candidate.mediaManifest.map((entry) => entry.assetId));
      expect(frames.filter(({ asset }) => captured.has(asset.id))).toHaveLength(60);
    },
  );

  it('prepares only expressions used by the shot timeline, not preload candidates', async () => {
    const media = new Map<string, Uint8Array>();
    const base = projectWithMedia(media);
    const unusedFaceAsset = {
      id: '10000000-0000-4000-8000-000000000099',
      kind: 'image' as const,
      name: 'Unused face C',
      relativePath: 'assets/unused-face-c.png',
      mimeType: 'image/png' as const,
      width: 64,
      height: 64,
      usage: 'uncategorized' as const,
      keywords: [],
      sha256: 'd'.repeat(64),
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, unusedFaceAsset],
      characters: base.characters.map((candidate) => {
        const character = asExpressionCharacter(candidate);
        return character.id === IDS.character
          ? {
              ...character,
              expressions: [
                ...character.expressions,
                {
                  id: '20000000-0000-4000-8000-000000000098',
                  name: 'Unused face C',
                  assetId: unusedFaceAsset.id,
                },
              ],
            }
          : character;
      }),
    });
    media.delete(IDS.assetChar2);

    const requiredIds = collectExportPreparationMedia(project).map(
      (entry) => entry.asset.id,
    );
    expect(requiredIds).not.toContain(IDS.assetChar2);
    expect(requiredIds).not.toContain(unusedFaceAsset.id);

    const fixture = await harness({ project, media });
    const selection = await selectOutput(fixture);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('PREPARATION_READY');
    if (result.status === 'PREPARATION_READY') {
      const manifestIds = result.candidate.mediaManifest.map(
        (entry) => entry.assetId,
      );
      expect(manifestIds).not.toContain(IDS.assetChar2);
      expect(manifestIds).not.toContain(unusedFaceAsset.id);
      expect(manifestIds).toContain(IDS.assetChar);
      expect(manifestIds).toContain(IDS.assetBg);
    }
  });

  it('requires an expression that becomes active later in the shot', async () => {
    const media = new Map<string, Uint8Array>();
    const base = projectWithMedia(media);
    media.delete(IDS.assetChar2);
    const shot = base.shots[0]!;
    const project = ProjectSchema.parse({
      ...base,
      shots: [
        {
          ...shot,
          timelineEvents: [
            {
              id: '70000000-0000-4000-8000-000000000098',
              type: 'expression',
              layerId: IDS.layerChar,
              startMs: 1_500,
              endMs: 1_500,
              expressionId: IDS.expressionAngry,
            },
          ],
        },
      ],
    });
    const fixture = await harness({ project, media });
    const selection = await selectOutput(fixture);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      const issue = result.issues.find(
        (item) => item.code === 'REQUIRED_MEDIA_UNAVAILABLE',
      );
      expect(issue?.location).toContain(asExpressionCharacter(project.characters[0]!).name);
      expect(issue?.location).toContain(
        asExpressionCharacter(project.characters[0]!).expressions.find(
          (expression) => expression.id === IDS.expressionAngry,
        )!.name,
      );
    }
  });

  it('allows valid BGM/SFX within the shared Project v8 contract without mutating them', () => {
    const base = projectWithMedia();
    const clipAsset = {
      id: '10000000-0000-4000-8000-000000000020',
      kind: 'audio' as const,
      name: '合法音效',
      relativePath: 'assets/legal-sfx.wav',
      mimeType: 'audio/wav',
      sha256: 'a'.repeat(64),
      durationMs: 3_000,
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, clipAsset],
      shots: [
        {
          ...base.shots[0]!,
          audioClips: [
            {
              id: '70000000-0000-4000-8000-000000000020',
              role: 'sfx',
              name: '合法音效片段',
              assetId: clipAsset.id,
              startMs: 0,
              endMs: 1_200,
              offsetMs: 0,
              volume: 2,
            },
          ],
        },
      ],
    });
    const before = structuredClone(project);
    const issues = evaluateExportPreparationSupport(project, 'static');
    expect(issues).toEqual([]);
    expect(project.shots[0]!.audioClips[0]!.volume).toBe(2);
    expect(project).toEqual(before);
  });

  it('freezes and returns the hashed audio bytes with the formal candidate', async () => {
    const media = new Map<string, Uint8Array>();
    const base = projectWithMedia(media);
    const audioAssetId = '10000000-0000-4000-8000-000000000021';
    const clipId = '70000000-0000-4000-8000-000000000021';
    const audioBytes = Buffer.from('frozen audio bytes');
    media.set(audioAssetId, audioBytes);
    const audioAsset = {
      id: audioAssetId,
      kind: 'audio' as const,
      name: 'Frozen WAV',
      relativePath: 'assets/frozen.wav',
      mimeType: 'audio/wav',
      sha256: hash(audioBytes),
      durationMs: 3_000,
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, audioAsset],
      shots: [
        {
          ...base.shots[0]!,
          audioClips: [
            {
              id: clipId,
              role: 'sfx',
              name: 'Frozen SFX',
              assetId: audioAssetId,
              startMs: 250,
              endMs: 1_250,
              offsetMs: 100,
              volume: 1.5,
            },
          ],
        },
      ],
    });
    const fixture = await harness({ project, media });
    const selection = await selectOutput(fixture);
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;
    expect(prepared.candidate.mediaManifest).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assetId: audioAssetId, kind: 'audio' }),
      ]),
    );
    const frozen = await fixture.service.acquireCandidateForExport(
      prepared.candidate.snapshotId,
    );
    expect(frozen.media).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          assetId: audioAssetId,
          kind: 'audio',
          mimeType: 'audio/wav',
          bytes: new Uint8Array(audioBytes),
        }),
      ]),
    );
  });

  it('blocks zero-length audio clips during strict preflight', () => {
    const base = projectWithMedia();
    const audioAssetId = '10000000-0000-4000-8000-000000000022';
    const project = ProjectSchema.parse({
      ...base,
      assets: [
        ...base.assets,
        {
          id: audioAssetId,
          kind: 'audio',
          name: 'Zero range WAV',
          relativePath: 'assets/zero-range.wav',
          mimeType: 'audio/wav',
          sha256: 'd'.repeat(64),
          durationMs: 3_000,
        },
      ],
      shots: [
        {
          ...base.shots[0]!,
          audioClips: [
            {
              id: '70000000-0000-4000-8000-000000000022',
              role: 'sfx',
              name: 'Zero range',
              assetId: audioAssetId,
              startMs: 1_000,
              endMs: 1_000,
              offsetMs: 0,
              volume: 1,
            },
          ],
        },
      ],
    });

    expect(evaluateExportPreparationSupport(project, 'static')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'INVALID_PROJECT' }),
      ]),
    );
  });

  it('blocks missing frozen audio media before formal export', async () => {
    const media = new Map<string, Uint8Array>();
    const base = projectWithMedia(media);
    const missingAsset = {
      id: '10000000-0000-4000-8000-000000000020',
      kind: 'audio' as const,
      name: 'F05 missing BGM',
      relativePath: 'assets/f05-missing-bgm.wav',
      mimeType: 'audio/wav',
      sha256: 'c'.repeat(64),
      durationMs: 3_000,
    };
    const missingClip = {
      id: '70000000-0000-4000-8000-000000000020',
      role: 'bgm' as const,
      name: 'F05 missing audio clip',
      assetId: missingAsset.id,
      startMs: 0,
      endMs: 1_200,
      offsetMs: 0,
      volume: 1,
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, missingAsset],
      shots: [
        {
          ...base.shots[0]!,
          audioClips: [missingClip],
        },
      ],
    });
    const before = structuredClone(project);
    const fixture = await harness({ project, media });
    const selection = await selectOutput(fixture);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues.map((item) => item.code)).toEqual(
        expect.arrayContaining(['REQUIRED_MEDIA_UNAVAILABLE']),
      );
      expect(
        result.issues.find((item) => item.code === 'REQUIRED_MEDIA_UNAVAILABLE')
          ?.location,
      ).toContain(missingClip.name);
    }
    expect(project).toEqual(before);
    expect(fixture.getCurrent()).toMatchObject({ revision: 7, dirty: true });
  });

  it('gives actionable read-permission guidance for required media', async () => {
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    const fixture = await harness({
      project,
      media,
      reader: mediaReader(media, {
        readErrors: new Map([
          [
            IDS.assetBg,
            Object.assign(new Error('permission denied'), { code: 'EACCES' }),
          ],
        ]),
      }),
    });
    const selection = await selectOutput(fixture);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'REQUIRED_MEDIA_UNAVAILABLE',
            location: expect.stringContaining(project.shots[0]!.name),
            problem: '无法读取所需素材，素材文件或所在目录可能没有读取权限。',
            nextStep: '检查素材文件和上级目录的读取权限，或重新导入素材后再检查。',
          }),
        ]),
      );
    }
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual(
      [],
    );
    expect(fixture.getCurrent()).toMatchObject({ revision: 7, dirty: true });
  });

  it('aggregates a missing background and tampered used expression in one preflight', async () => {
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    media.delete(IDS.assetBg);
    const tamperedBytes = Buffer.from('tampered face bytes');
    const reads: string[] = [];
    const fixture = await harness({
      project,
      media,
      reader: mediaReader(media, {
        onRead: (assetId) => reads.push(assetId),
        readBytes: new Map([[IDS.assetChar, tamperedBytes]]),
      }),
    });
    const selection = await selectOutput(fixture);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    expect(reads).toContain(IDS.assetChar);
    if (result.status === 'BLOCK') {
      const mediaIssues = result.issues.filter(
        (item) => item.code === 'REQUIRED_MEDIA_UNAVAILABLE',
      );
      expect(mediaIssues).toHaveLength(2);
      expect(new Set(mediaIssues.map((item) => item.location)).size).toBe(2);
      expect(
        mediaIssues.some((item) =>
          item.location.includes(project.shots[0]!.name),
        ),
      ).toBe(true);
      expect(
        mediaIssues.some((item) =>
          item.location.includes(asExpressionCharacter(project.characters[0]!).name),
        ),
      ).toBe(true);
      expect(JSON.stringify(mediaIssues)).not.toContain(fixture.projectRoot);
    }
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
    expect(hash(media.get(IDS.assetChar)!)).toBe(
      project.assets.find((asset) => asset.id === IDS.assetChar)!.sha256,
    );
  });

  it('omits an unused optional mouth image when no dialogue audio activates it', () => {
    const base = projectWithMedia();
    const mouthAssetId = '10000000-0000-4000-8000-000000000099';
    const mouthAsset = {
      id: mouthAssetId,
      kind: 'image' as const,
      name: 'optional mouth image',
      relativePath: 'assets/optional-mouth.png',
      mimeType: 'image/png',
      width: 64,
      height: 64,
      usage: 'uncategorized',
      keywords: [],
      sha256: 'b'.repeat(64),
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, mouthAsset],
      characters: [
        { ...asExpressionCharacter(base.characters[0]!), mouthOpenAssetId: mouthAssetId },
      ],
    });

    expect(
      collectExportPreparationMedia(project).some(
        (entry) => entry.asset.id === mouthAssetId,
      ),
    ).toBe(false);
  });

  it('includes composite Body/Face and audio-driven Mouth with its referenced audio', () => {
    const base = projectWithMedia();
    const bodyAssetId = '10000000-0000-4000-8000-000000000097';
    const mouthAssetId = '10000000-0000-4000-8000-000000000096';
    const audioAssetId = '10000000-0000-4000-8000-000000000095';
    const audioClipId = '70000000-0000-4000-8000-000000000097';
    const assets = [
      {
        id: bodyAssetId,
        kind: 'image' as const,
        name: 'Composite body',
        relativePath: 'assets/composite-body.png',
        mimeType: 'image/png' as const,
        width: 640,
        height: 640,
        usage: 'uncategorized' as const,
        keywords: [],
        sha256: 'e'.repeat(64),
      },
      {
        id: mouthAssetId,
        kind: 'image' as const,
        name: 'Speaking mouth',
        relativePath: 'assets/speaking-mouth.png',
        mimeType: 'image/png' as const,
        width: 128,
        height: 128,
        usage: 'uncategorized' as const,
        keywords: [],
        sha256: 'f'.repeat(64),
      },
      {
        id: audioAssetId,
        kind: 'audio' as const,
        name: 'Dialogue audio',
        relativePath: 'assets/dialogue.wav',
        mimeType: 'audio/wav' as const,
        durationMs: 3_000,
        sha256: 'a'.repeat(64),
      },
    ];
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, ...assets],
      characters: base.characters.map((character) =>
        character.id === IDS.character
          ? {
              ...character,
              mode: 'composite',
              bodyAssetId,
              facePlacement: { offsetX: 420, offsetY: -8, scale: 0.5 },
              mouthOpenAssetId: mouthAssetId,
            }
          : character,
      ),
      shots: base.shots.map((shot) => ({
        ...shot,
        audioClips: [
          {
            id: audioClipId,
            role: 'dialogue',
            name: 'Speaking audio',
            assetId: audioAssetId,
            startMs: 200,
            endMs: 1_600,
            offsetMs: 0,
            volume: 1,
          },
        ],
        dialogues: [
          {
            id: DIALOGUE_ID,
            characterId: IDS.character,
            voiceProfileId: IDS.voiceProfile,
            audioClipId,
            subtitleStyleId: IDS.subtitle,
            startMs: 200,
            endMs: 1_600,
            text: 'Speaking',
          },
        ],
      })),
    });

    const mediaIds = collectExportPreparationMedia(project).map(
      (entry) => entry.asset.id,
    );
    expect(mediaIds).toEqual(
      expect.arrayContaining([
        IDS.assetBg,
        IDS.assetChar,
        bodyAssetId,
        mouthAssetId,
        audioAssetId,
      ]),
    );
    expect(mediaIds).not.toContain(IDS.assetChar2);

    const timedSilent = ProjectSchema.parse({
      ...project,
      shots: project.shots.map(shot => ({ ...shot, audioClips: [], dialogues: shot.dialogues.map(line => {
        const { audioClipId: _audioClipId, ...rest } = line;
        void _audioClipId;
        return { ...rest, audioDurationMode: 'manual' };
      }) })),
    });
    expect(collectExportPreparationMedia(timedSilent).map(({ asset }) => asset.id)).toContain(mouthAssetId);

    const longAudioProject = ProjectSchema.parse({
      ...project,
      assets: project.assets.map((asset) =>
        asset.id === audioAssetId && asset.kind === 'audio'
          ? { ...asset, durationMs: 1_000_000_000 }
          : asset,
      ),
      shots: project.shots.map((shot) => ({
        ...shot,
        durationMs: 1_000_000_000,
        audioClips: shot.audioClips.map((clip) => ({
          ...clip,
          endMs: 1_000_000_000,
        })),
      })),
    });
    expect(
      collectExportPreparationMedia(longAudioProject).map(
        (entry) => entry.asset.id,
      ),
    ).toContain(mouthAssetId);

    const closedOnlyProject = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        timelineEvents: [
          {
            id: '70000000-0000-4000-8000-000000000094',
            type: 'visibility',
            layerId: IDS.layerChar,
            startMs: 0,
            endMs: 0,
            visible: false,
          },
          {
            id: '70000000-0000-4000-8000-000000000093',
            type: 'visibility',
            layerId: IDS.layerChar,
            startMs: 360,
            endMs: 360,
            visible: true,
          },
          {
            id: '70000000-0000-4000-8000-000000000092',
            type: 'visibility',
            layerId: IDS.layerChar,
            startMs: 520,
            endMs: 520,
            visible: false,
          },
        ],
      })),
    });
    const closedOnlyMediaIds = collectExportPreparationMedia(
      closedOnlyProject,
    ).map((entry) => entry.asset.id);
    expect(closedOnlyMediaIds).toContain(audioAssetId);
    expect(closedOnlyMediaIds).not.toContain(mouthAssetId);

    // The 360–520ms visible window is closed under the legacy 320ms cycle,
    // but excited speech opens again at 440ms. Keep media needed by the
    // same timeline evaluator used for the final frame.
    const excited = ProjectSchema.parse({
      ...closedOnlyProject,
      shots: closedOnlyProject.shots.map(shot => ({ ...shot, dialogues: shot.dialogues.map(line => ({
        ...line, speechPerformance: 'excited',
      })) })),
    });
    expect(evaluateExportShotAtTime(excited, excited.shots[0]!, 458, DIALOGUE_ID).layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId).toBe(mouthAssetId);
    expect(collectExportPreparationMedia(excited).map(({ asset }) => asset.id)).toContain(mouthAssetId);
    // The refined automatic arrangement uses the same shorter cadence, but
    // an explicit S06 line emotion wins and keeps the previous look.
    const withArrangement = (arrangement: 'classic' | 'natural' | 'refined', explicit = false) => ProjectSchema.parse({
      ...closedOnlyProject,
      shots: closedOnlyProject.shots.map(shot => ({ ...shot, dialogues: shot.dialogues.map(line => ({
        ...line, speechArrangement: arrangement, ...(explicit ? { speechPerformance: 'calm' } : {}),
      })) })),
    });
    for (const arrangement of ['classic', 'natural', 'refined'] as const) {
      const arranged = withArrangement(arrangement);
      const open = arrangement === 'refined';
      expect(evaluateExportShotAtTime(arranged, arranged.shots[0]!, 458, DIALOGUE_ID).layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId === mouthAssetId).toBe(open);
      expect(collectExportPreparationMedia(arranged).map(({ asset }) => asset.id).includes(mouthAssetId)).toBe(open);
    }
    const explicit = withArrangement('refined', true);
    expect(evaluateExportShotAtTime(explicit, explicit.shots[0]!, 458, DIALOGUE_ID).layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId).toBeNull();
    expect(collectExportPreparationMedia(explicit).map(({ asset }) => asset.id)).not.toContain(mouthAssetId);
  });


  it('classifies unsupported audio independently from missing supported WAV bytes', () => {
    const base = projectWithMedia();
    const assetId = '10000000-0000-4000-8000-000000000020';
    const audioAsset = {
      id: assetId,
      kind: 'audio',
      name: 'unsupported AAC',
      relativePath: 'assets/source.aac',
      mimeType: 'audio/aac',
      sha256: 'a'.repeat(64),
      durationMs: 3_000,
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, audioAsset],
      shots: [{
        ...base.shots[0]!,
        audioClips: [{
          id: '70000000-0000-4000-8000-000000000022',
          role: 'bgm',
          name: 'unsupported cue',
          assetId,
          startMs: 0,
          endMs: 1_200,
          offsetMs: 0,
          volume: 1,
        }],
      }],
    });
    expect(evaluateExportPreparationSupport(project, 'static')).toEqual([
      expect.objectContaining({
        code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE',
        location: expect.stringContaining('unsupported cue'),
      }),
    ]);
  });

  it('allows legal BGM at volume 0 without changing it', () => {
    const base = projectWithMedia();
    const clipAsset = {
      id: '10000000-0000-4000-8000-000000000020',
      kind: 'audio' as const,
      name: 'legal BGM',
      relativePath: 'assets/legal-bgm.wav',
      mimeType: 'audio/wav',
      sha256: 'a'.repeat(64),
      durationMs: 3_000,
    };
    const project = ProjectSchema.parse({
      ...base,
      assets: [...base.assets, clipAsset],
      shots: [
        {
          ...base.shots[0]!,
          audioClips: [
            {
              id: '70000000-0000-4000-8000-000000000022',
              role: 'bgm',
              name: 'legal BGM',
              assetId: clipAsset.id,
              startMs: 0,
              endMs: 1_200,
              offsetMs: 0,
              volume: 0,
            },
          ],
        },
      ],
    });
    const before = structuredClone(project);

    expect(evaluateExportPreparationSupport(project, 'static')).toEqual([]);
    expect(project.shots[0]!.audioClips[0]!.volume).toBe(0);
    expect(project).toEqual(before);
  });

  it('classifies an invisible background as unsupported with a location', () => {
    const base = projectWithMedia();
    const shot = base.shots[0]!;
    const project = ProjectSchema.parse({
      ...base,
      shots: [
        {
          ...shot,
          layers: shot.layers.map((layer) =>
            layer.id === shot.backgroundLayerId
              ? { ...layer, visible: false }
              : layer,
          ),
        },
      ],
    });

    expect(evaluateExportPreparationSupport(project, 'static')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE',
          location: expect.stringContaining(shot.name),
        }),
      ]),
    );
  });

  it('classifies a valid shot with no selected background as unsupported', () => {
    const base = projectWithMedia();
    const project = ProjectSchema.parse({
      ...base,
      shots: [{ ...base.shots[0]!, backgroundLayerId: null }],
    });

    expect(evaluateExportPreparationSupport(project, 'static')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE',
          location: expect.stringContaining(project.shots[0]!.name),
        }),
      ]),
    );
  });

  it('supports a three-Shot Project and keeps the Project intact', () => {
    const base = projectWithMedia();
    const project = ProjectSchema.parse({
      ...base,
      shots: Array.from({ length: 3 }, (_, index) => ({
        ...base.shots[0]!,
        id: `50000000-0000-4000-8000-00000000000${index + 1}`,
        name: `shot-${index + 1}`,
      })),
    });
    const before = structuredClone(project);

    expect(EXPORT_PREPARATION_SUPPORT_PROFILE.shotCount).toEqual({
      minimum: 1,
      maximum: EXPORT_PREPARATION_MAX_SHOTS,
    });
    expect(evaluateExportPreparationSupport(project, 'static')).toEqual([]);
    expect(project).toEqual(before);
  });

  it('evaluates Shot-count values below, at, and one above the limit', () => {
    const base = projectWithMedia();
    const makeShot = (index: number) => ({
      ...base.shots[0]!,
      id: `60000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
      name: `镜头-${index}`,
    });
    const withinLimit = ProjectSchema.parse({
      ...base,
      shots: Array.from({ length: EXPORT_PREPARATION_MAX_SHOTS - 1 }, (_, i) =>
        makeShot(i + 1),
      ),
    });
    const atLimit = ProjectSchema.parse({
      ...base,
      shots: Array.from({ length: EXPORT_PREPARATION_MAX_SHOTS }, (_, i) =>
        makeShot(i + 1),
      ),
    });
    const overLimit = ProjectSchema.parse({
      ...base,
      shots: Array.from({ length: EXPORT_PREPARATION_MAX_SHOTS + 1 }, (_, i) =>
        makeShot(i + 1),
      ),
    });

    expect(evaluateExportPreparationSupport(withinLimit, 'static')).toEqual([]);
    expect(evaluateExportPreparationSupport(atLimit, 'static')).toEqual([]);
    expect(evaluateExportPreparationSupport(overLimit, 'static')).toEqual([
      expect.objectContaining({
        code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE',
        location: '项目',
        problem: expect.stringContaining(String(EXPORT_PREPARATION_MAX_SHOTS)),
        nextStep: expect.stringContaining('镜头'),
      }),
    ]);
  });

  it('evaluates below, exact, and one-over preparation budget boundaries', () => {
    const oneFileWithinLimit = evaluateExportPreparationBudget([
      {
        byteLength: EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES - 1,
        location: '镜头“开场”的背景',
      },
    ]);
    expect(oneFileWithinLimit.issues).toEqual([]);

    const oneFileAtLimit = evaluateExportPreparationBudget([
      {
        byteLength: EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES,
        location: '镜头“开场”的背景',
      },
    ]);
    expect(oneFileAtLimit.issues).toEqual([]);

    const oneFileOverLimit = evaluateExportPreparationBudget([
      {
        byteLength: EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES + 1,
        location: '镜头“开场”的背景',
      },
    ]);
    expect(oneFileOverLimit.issues).toEqual([
      expect.objectContaining({
        code: 'PREPARATION_BUDGET_EXCEEDED',
        location: '镜头“开场”的背景',
        problem: expect.stringContaining('64 MiB'),
        nextStep: expect.stringContaining('更小'),
      }),
    ]);

    const withinAssetCount = evaluateExportPreparationBudget(
      Array.from({ length: EXPORT_PREPARATION_MAX_ASSETS - 1 }, () => ({
        byteLength: 0,
        location: '镜头“开场”的图层',
      })),
    );
    expect(withinAssetCount.issues).toEqual([]);
    expect(
      evaluateExportPreparationBudget(
        Array.from({ length: EXPORT_PREPARATION_MAX_ASSETS }, () => ({
          byteLength: 0,
          location: '镜头“开场”的图层',
        })),
      ).issues,
    ).toEqual([]);
    const overAssetCount = evaluateExportPreparationBudget(
      Array.from({ length: EXPORT_PREPARATION_MAX_ASSETS + 1 }, () => ({
        byteLength: 0,
        location: '镜头“开场”的图层',
      })),
    );
    expect(overAssetCount.issues).toEqual([
      expect.objectContaining({
        code: 'PREPARATION_BUDGET_EXCEEDED',
        location: '工程素材',
        problem: expect.stringContaining(String(EXPORT_PREPARATION_MAX_ASSETS)),
        nextStep: expect.stringContaining('减少'),
      }),
    ]);

    const aggregateWithinLimit = evaluateExportPreparationBudget([
      ...Array.from({ length: 3 }, (_, index) => ({
        byteLength: EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES,
        location: '素材 ' + index,
      })),
      {
        byteLength: EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES - 1,
        location: '素材 3',
      },
    ]);
    expect(aggregateWithinLimit.totalBytes).toBe(
      EXPORT_PREPARATION_MAX_TOTAL_MEDIA_BYTES - 1,
    );
    expect(aggregateWithinLimit.issues).toEqual([]);

    const aggregateAtLimit = evaluateExportPreparationBudget(
      Array.from({ length: 4 }, (_, index) => ({
        byteLength: EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES,
        location: '素材 ' + index,
      })),
    );
    expect(aggregateAtLimit.totalBytes).toBe(
      EXPORT_PREPARATION_MAX_TOTAL_MEDIA_BYTES,
    );
    expect(aggregateAtLimit.issues).toEqual([]);

    const exceeded = evaluateExportPreparationBudget([
      ...Array.from({ length: 4 }, (_, index) => ({
        byteLength: EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES,
        location: '素材 ' + index,
      })),
      { byteLength: 1, location: '额外素材' },
    ]);
    expect(exceeded.totalBytes).toBe(
      EXPORT_PREPARATION_MAX_TOTAL_MEDIA_BYTES + 1,
    );
    expect(exceeded.issues).toEqual([
      expect.objectContaining({
        code: 'PREPARATION_BUDGET_EXCEEDED',
        location: '工程素材',
        problem: expect.stringContaining('256 MiB'),
        nextStep: expect.stringContaining('降低'),
      }),
    ]);
  });
});

describe('ExportPreparationService', () => {
  it('freezes reopened one-, two-, and four-frame editable compositions without padding the formal output', async () => {
    const { copyCompositionPerformanceRange } = await import('../../src/domain/services/CompositionService');
    const media = new Map<string, Uint8Array>();
    let project = projectWithMedia(media);
    const definitions = ([60, 83, 167] as const).map((endMs, index) => {
      const edited = copyCompositionPerformanceRange(project, IDS.shot, {
        name: `Delivery ${index + 1}`, layerIds: [IDS.layerAsset], startMs: 42, endMs,
      });
      project = edited.project;
      return edited.compositionId;
    });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    const fixture = await harness({ project: reopened, media });
    for (const [index, compositionId] of definitions.entries()) {
      const selection = await selectOutput(fixture, `short-${index}.mp4`);
      const prepared = await fixture.service.prepare({ ...requestFor(fixture, selection.selectionId),
        composition: { kind: 'definition', compositionId } });
      expect(prepared.status === 'BLOCK' ? prepared.issues : prepared.status).toEqual('PREPARATION_READY');
      if (prepared.status !== 'PREPARATION_READY') throw new Error('Short definition could not be frozen');
      const frozen = await fixture.service.acquireCandidateForExport(prepared.candidate.snapshotId);
      expect(frozen.candidate.project.shots[0]?.projectedCompositionId).toBe(compositionId);
      if (!frozen.candidate.scope) throw new Error('Short definition was frozen without an export scope');
      const scope = resolveExportScope(frozen.candidate.project, frozen.candidate.scope);
      expect(formalFrameCount(scope.durationMs, 24)).toBe([1, 2, 4][index]);
      fixture.service.releaseCandidateExport(prepared.candidate.snapshotId);
    }
    expect(fixture.getCurrent().project.shots[0]?.id).toBe(IDS.shot);
    expect(fixture.getCurrent().project.shots[0]?.projectedCompositionId).toBeUndefined();
  });

  it('freezes the original dirty snapshot but gives the formal export an isolated native stage and media', async () => {
    const { sealComposition, setCompositionCrop } = await import('../../src/domain/services/CompositionService');
    const media = new Map<string, Uint8Array>();
    const base = projectWithMedia(media);
    const sealed = sealComposition(base, IDS.shot, { name: 'Reusable performance', layerIds: [IDS.layerAsset] });
    const project = setCompositionCrop(sealed.project, sealed.definition.id, { x: 60, y: 40, width: 640, height: 480 });
    const fixture = await harness({ project, media });
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    const result = await fixture.service.prepare({ ...request, composition: { kind: 'definition', compositionId: sealed.definition.id } });
    expect(result.status === 'BLOCK' ? result.issues : result.status).toBe('PREPARATION_READY');
    if (result.status !== 'PREPARATION_READY') return;
    const { snapshotId } = result.candidate;
    const acquired = await fixture.service.acquireCandidateForExport(snapshotId);
    expect(acquired.candidate.stageSize).toEqual({ width: 640, height: 480 });
    expect(acquired.candidate.project.shots.map(shot => shot.id)).toEqual([sealed.definition.id]);
    expect(acquired.candidate.mediaManifest).toHaveLength(1);
    expect(fixture.getCurrent().project.shots[0]?.id).toBe(IDS.shot);
    fixture.service.releaseCandidateExport(snapshotId);
    fixture.setCurrent({ ...fixture.getCurrent(), project: { ...project, name: 'Changed source' } });
    await expect(fixture.service.acquireCandidateForExport(snapshotId)).rejects.toThrow('PROJECT_SNAPSHOT_CHANGED');
  });

  it('freezes the actual dirty Project revision and copies verified source content', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    const result = await fixture.service.prepare(request);

    expect(result.status).toBe('PREPARATION_READY');
    if (result.status !== 'PREPARATION_READY') return;
    expect(result.candidate.project).toEqual(request.project);
    expect(result.candidate.revision).toBe(7);
    expect(result.candidate.dirtyAtCapture).toBe(true);
    expect(result.candidate.supportProfileVersion).toBe(
      result.candidate.supportProfile.version,
    );
    expect(result.candidate.project.shots[0]!.dialogues[0]!.text).toBe(
      '未保存的测试字幕',
    );
    expect(
      result.candidate.project.shots[0]!.layers.find(
        (layer) => layer.id === IDS.layerChar,
      )?.x,
    ).toBe(620);

    const manifest = result.candidate.mediaManifest[0]!;
    const stored = await readFile(
      path.join(
        fixture.fileStore.rootDirectory,
        result.candidate.snapshotId,
        manifest.contentRelativePath,
      ),
    );
    expect(hash(stored)).toBe(manifest.sha256);
    expect(stored).toEqual(fixture.media.get(manifest.assetId));
    fixture.media.set(
      manifest.assetId,
      Buffer.from('source changed after candidate preparation'),
    );
    const storedAfterSourceReplacement = await readFile(
      path.join(
        fixture.fileStore.rootDirectory,
        result.candidate.snapshotId,
        manifest.contentRelativePath,
      ),
    );
    expect(hash(storedAfterSourceReplacement)).toBe(manifest.sha256);
    expect(storedAfterSourceReplacement).toEqual(stored);

    fixture.setCurrent({
      project: ProjectSchema.parse({ ...request.project, name: '后续编辑' }),
      revision: 8,
      dirty: true,
      openInstanceId: OPEN_INSTANCE_ID,
    });
    expect(result.candidate.project.name).toBe('导出准备测试工程');
    await expect(
      readdir(path.join(fixture.fileStore.rootDirectory, result.candidate.snapshotId)),
    ).resolves.toContain('media');
    expect(fixture.getCurrent().revision).toBe(8);
    expect(await fixture.service.discard(undefined, result.candidate.snapshotId)).toBe(
      true,
    );
  });

  it('acquires only verified frozen media and rechecks the overwrite target', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture, 'Frozen candidate.mp4');
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    const candidate = prepared.candidate;
    const manifest = candidate.mediaManifest[0]!;
    const acquired = await fixture.service.acquireCandidateForExport(
      candidate.snapshotId,
    );
    expect(acquired.candidate).toEqual(candidate);
    expect(acquired.media).toHaveLength(candidate.mediaManifest.length);
    expect(
      Buffer.from(
        await readFrozenMediaBytes(acquired.media.find((entry) => entry.assetId === manifest.assetId)!),
      ).equals(fixture.media.get(manifest.assetId)!),
    ).toBe(true);
    fixture.service.releaseCandidateExport(candidate.snapshotId);

    const current = fixture.getCurrent();
    fixture.setCurrent({
      ...current,
      revision: current.revision + 1,
      dirty: true,
    });
    await expect(
      fixture.service.acquireCandidateForExport(candidate.snapshotId),
    ).rejects.toThrow('PROJECT_SNAPSHOT_CHANGED');
    const retry = await fixture.service.acquireCandidateForExport(
      candidate.snapshotId,
      true,
    );
    expect(retry.candidate.revision).toBe(candidate.revision);
    fixture.service.releaseCandidateExport(candidate.snapshotId);

    const outputPath = path.join(
      fixture.outputDirectory,
      candidate.outputIntent.fileName,
    );
    await writeFile(outputPath, 'appeared after preparation');
    await expect(
      fixture.service.assertOutputTargetUnchanged(candidate.snapshotId),
    ).rejects.toThrow('OUTPUT_TARGET_CHANGED');
    await expect(readFile(outputPath, 'utf8')).resolves.toBe(
      'appeared after preparation',
    );
    await fixture.service.discard(undefined, candidate.snapshotId);
  });

  it('deletes a frozen candidate when a successful export is finalized', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture, 'candidate-cleanup.mp4');
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    await fixture.service.acquireCandidateForExport(prepared.candidate.snapshotId);
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toContain(
      prepared.candidate.snapshotId,
    );

    await fixture.service.finalizeCandidateExport(prepared.candidate.snapshotId);

    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
    await expect(
      fixture.service.acquireCandidateForExport(prepared.candidate.snapshotId),
    ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
  });

  it('retains original frozen content for retry and validates a replacement output target', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture, 'first-output.mp4');
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    const candidate = prepared.candidate;
    const manifest = candidate.mediaManifest[0]!;
    const frozenPath = path.join(
      fixture.fileStore.rootDirectory,
      candidate.snapshotId,
      manifest.contentRelativePath,
    );
    const frozenBytes = await readFile(frozenPath);
    await fixture.service.acquireCandidateForExport(candidate.snapshotId);
    await fixture.service.retainCandidateForRetry(candidate.snapshotId);

    const current = fixture.getCurrent();
    fixture.setCurrent({
      ...current,
      project: ProjectSchema.parse({
        ...current.project,
        name: 'Edited after failure',
      }),
      revision: current.revision + 1,
      dirty: true,
    });

    const retrySelection = await selectOutput(
      fixture,
      'retry-original-content.mp4',
      candidate.snapshotId,
    );
    const retry = await fixture.service.acquireCandidateForExport(
      candidate.snapshotId,
      true,
    );

    expect(retry.candidate.snapshotId).toBe(candidate.snapshotId);
    expect(retry.candidate.project.name).toBe(candidate.project.name);
    expect(retry.candidate.outputIntent.fileName).toBe(retrySelection.fileName);
    expect(retry.candidate.outputIntent.targetPath).toBe(
      path.join(await realpath(fixture.outputDirectory), retrySelection.fileName),
    );
    expect(hash(await readFile(frozenPath))).toBe(hash(frozenBytes));
    expect(
      retry.media.find((entry) => entry.assetId === manifest.assetId)?.bytes,
    ).toEqual(Uint8Array.from(frozenBytes));

    fixture.service.releaseCandidateExport(candidate.snapshotId);
    await fixture.service.discard(undefined, candidate.snapshotId);
  });

  it('reports whether the frozen retry snapshot is still available', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture, 'retry-status.mp4');
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    const snapshotId = prepared.candidate.snapshotId;
    await expect(fixture.service.getSnapshotRetryStatus(snapshotId)).resolves.toEqual({
      available: true,
      expiresAt: new Date('2026-10-21T03:30:00.000Z').getTime(),
    });
    fixture.setNow(new Date('2026-10-21T03:30:01.000Z'));
    await expect(fixture.service.getSnapshotRetryStatus(snapshotId)).resolves.toEqual({
      available: false,
      expiresAt: null,
    });
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
    fixture.service.disposeSync();
  });

  it('expires retained snapshots and removes their owned media', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture, 'expires.mp4');
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    fixture.setNow(new Date('2026-10-21T03:31:00.000Z'));
    await expect(
      fixture.service.acquireCandidateForExport(prepared.candidate.snapshotId),
    ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual(
      [],
    );
    fixture.service.disposeSync();
  });

  it('pressure cleanup removes only expired owned candidates after excluding an active export', async () => {
    const fixture = await harness();
    const first = await fixture.service.prepare(requestFor(fixture, (await selectOutput(fixture, 'active-pressure.mp4')).selectionId));
    expect(first.status).toBe('PREPARATION_READY');
    if (first.status !== 'PREPARATION_READY') return;
    const second = await fixture.service.prepare(requestFor(fixture, (await selectOutput(fixture, 'expired-pressure.mp4')).selectionId));
    expect(second.status).toBe('PREPARATION_READY');
    if (second.status !== 'PREPARATION_READY') return;
    await fixture.service.acquireCandidateForExport(second.candidate.snapshotId);
    const unrelated = path.join(fixture.root, 'cache', 'silent.track');
    await mkdir(path.dirname(unrelated), { recursive: true });
    await writeFile(unrelated, 'existing encoded cache');
    const reclaim = () => fixture.service.reclaimExpiredPressureCandidates(fixture.projectRoot, fixture.project.id);
    expect(await reclaim()).toBe(0);
    fixture.setNow(new Date('2026-10-21T03:31:00.000Z'));
    expect(await fixture.service.reclaimExpiredPressureCandidates(fixture.projectRoot, randomUUID())).toBe(0);
    expect(await reclaim()).toBe(1);
    expect(await readFile(unrelated, 'utf8')).toBe('existing encoded cache');
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([second.candidate.snapshotId]);
    await fixture.service.finalizeCandidateExport(second.candidate.snapshotId);
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
    fixture.service.disposeSync();
  });

  it('stops scoped pressure expiry before the next owned candidate when admission changes', async () => {
    const fixture = await harness();
    const first = await fixture.service.prepare(requestFor(fixture, (await selectOutput(fixture, 'guard-one.mp4')).selectionId));
    const second = await fixture.service.prepare(requestFor(fixture, (await selectOutput(fixture, 'guard-two.mp4')).selectionId));
    if (first.status !== 'PREPARATION_READY' || second.status !== 'PREPARATION_READY') throw Error('Expected native candidates');
    fixture.setNow(new Date('2026-10-21T03:31:00.000Z'));
    let calls = 0;
    expect(await fixture.service.reclaimExpiredPressureCandidates(fixture.projectRoot, fixture.project.id, () => ++calls <= 2)).toBe(1);
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([second.candidate.snapshotId]);
    fixture.service.disposeSync();
  });

  it('keeps at most two retained snapshots by pruning the oldest retry candidate', async () => {
    const fixture = await harness();
    const firstSelection = await selectOutput(fixture, 'first-retained.mp4');
    const firstPrepared = await fixture.service.prepare(
      requestFor(fixture, firstSelection.selectionId),
    );
    expect(firstPrepared.status).toBe('PREPARATION_READY');
    if (firstPrepared.status !== 'PREPARATION_READY') return;
    fixture.setNow(new Date('2026-10-21T03:00:01.000Z'));
    const secondSelection = await selectOutput(fixture, 'second-retained.mp4');
    const secondPrepared = await fixture.service.prepare(
      requestFor(fixture, secondSelection.selectionId),
    );
    expect(secondPrepared.status).toBe('PREPARATION_READY');
    if (secondPrepared.status !== 'PREPARATION_READY') return;

    fixture.setNow(new Date('2026-10-21T03:00:02.000Z'));
    fixture.setNow(new Date('2026-10-21T03:00:02.000Z'));
    const thirdSelection = await selectOutput(fixture, 'third-retained.mp4');
    const thirdPrepared = await fixture.service.prepare(
      requestFor(fixture, thirdSelection.selectionId),
    );
    expect(thirdPrepared.status).toBe('PREPARATION_READY');
    if (thirdPrepared.status !== 'PREPARATION_READY') return;
    expect(
      await readDirectoryOrEmpty(fixture.fileStore.rootDirectory),
    ).toEqual(
      expect.arrayContaining([
        secondPrepared.candidate.snapshotId,
        thirdPrepared.candidate.snapshotId,
      ]),
    );
    expect(
      await readDirectoryOrEmpty(fixture.fileStore.rootDirectory),
    ).toHaveLength(2);
    expect(
      fixture.fileStore.getOwnedPath(firstPrepared.candidate.snapshotId),
    ).toBeNull();
    expect(
      fixture.fileStore.getOwnedPath(secondPrepared.candidate.snapshotId),
    ).not.toBeNull();

    expect(
      await fixture.service.discard(undefined, secondPrepared.candidate.snapshotId),
    ).toBe(true);
    expect(
      await fixture.service.discard(undefined, thirdPrepared.candidate.snapshotId),
    ).toBe(true);
    fixture.service.disposeSync();
  });

  it('blocks an expired snapshot while a same-session cleanup retry removes its owned directory', async () => {
    vi.useFakeTimers();
    const fixture = await harness();
    const baseStore = fixture.fileStore;
    let locked = true;
    let deleteAttempts = 0;
    const fileStore: ExportPreparationFileStore = {
      create: (snapshotId) => baseStore.create(snapshotId),
      writeAsset: (snapshotId, contentHandleId, mimeType, bytes) =>
        baseStore.writeAsset(snapshotId, contentHandleId, mimeType, bytes),
      readAsset: (snapshotId, contentHandleId, mimeType) =>
        baseStore.readAsset(snapshotId, contentHandleId, mimeType),
      delete: async (snapshotId) => {
        deleteAttempts += 1;
        if (locked) throw new Error('controlled Windows file lock');
        await baseStore.delete(snapshotId);
      },
      dispose: () => baseStore.dispose(),
      getOwnedPath: (snapshotId) => baseStore.getOwnedPath(snapshotId),
      disposeSync: () => baseStore.disposeSync(),
    };
    let currentTime = new Date('2026-10-21T03:00:00.000Z');
    const service = new ExportPreparationService({
      getCurrentProjectSnapshot: (requestedRoot) =>
        path.resolve(requestedRoot) === path.resolve(fixture.projectRoot)
          ? fixture.getCurrent()
          : null,
      fileStore,
      mediaReader: mediaReader(fixture.media),
      now: () => new Date(currentTime),
    });
    const selection = await service.selectOutput(
      {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      },
      path.join(fixture.outputDirectory, 'locked-expiry.mp4'),
    );
    expect(selection.status).toBe('selected');
    if (selection.status !== 'selected') return;
    const prepared = await service.prepare(requestFor(fixture, selection.selectionId));
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    currentTime = new Date('2026-10-21T03:31:00.000Z');
    await expect(
      service.acquireCandidateForExport(prepared.candidate.snapshotId),
    ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
    expect(deleteAttempts).toBe(1);
    expect(baseStore.getOwnedPath(prepared.candidate.snapshotId)).not.toBeNull();
    expect(service.getDiagnostics(prepared.candidate.attemptId).join('\n')).toContain(
      'controlled Windows file lock',
    );

    locked = false;
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    const cleanupDeadline = Date.now() + 2_000;
    while (
      baseStore.getOwnedPath(prepared.candidate.snapshotId) !== null &&
      Date.now() < cleanupDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(deleteAttempts).toBe(2);
    expect(baseStore.getOwnedPath(prepared.candidate.snapshotId)).toBeNull();
    await expect(
      service.acquireCandidateForExport(prepared.candidate.snapshotId),
    ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
    await service.dispose();
  });

  it('keeps frozen media owned by an active export when the expiry timer fires', async () => {
    vi.useFakeTimers();
    const fixture = await harness();
    const selection = await selectOutput(fixture, 'active-expiry.mp4');
    const prepared = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    const input = await fixture.service.acquireCandidateForExport(
      prepared.candidate.snapshotId,
    );
    fixture.setNow(new Date('2026-10-21T03:31:00.000Z'));
    await vi.advanceTimersByTimeAsync(30 * 60 * 1_000);

    expect(fixture.fileStore.getOwnedPath(prepared.candidate.snapshotId)).not.toBeNull();
    expect(
      (await Promise.all(input.media.map(readFrozenMediaBytes))).every(bytes => bytes.byteLength > 0),
    ).toBe(true);
    await expect(
      fixture.service.assertOutputTargetUnchanged(prepared.candidate.snapshotId),
    ).resolves.toBeUndefined();

    fixture.service.releaseCandidateExport(prepared.candidate.snapshotId);
    await expect(
      fixture.service.discard(undefined, prepared.candidate.snapshotId),
    ).resolves.toBe(true);
    fixture.service.disposeSync();
  });

  it('bounds cleanup retries and records the exact owned path and takeover action', async () => {
    vi.useFakeTimers();
    const fixture = await harness();
    const baseStore = fixture.fileStore;
    let deleteAttempts = 0;
    let snapshotId = '';
    const fileStore: ExportPreparationFileStore = {
      create: async (id) => {
        snapshotId = id;
        await baseStore.create(id);
      },
      writeAsset: (id, contentHandleId, mimeType, bytes) =>
        baseStore.writeAsset(id, contentHandleId, mimeType, bytes),
      readAsset: (id, contentHandleId, mimeType) =>
        baseStore.readAsset(id, contentHandleId, mimeType),
      delete: async () => {
        deleteAttempts += 1;
        throw new Error('controlled persistent file lock');
      },
      dispose: async () => {
        throw new Error('controlled persistent file lock at shutdown');
      },
      getOwnedPath: (id) => baseStore.getOwnedPath(id),
      disposeSync: () => [
        {
          snapshotId,
          ownedPath: baseStore.getOwnedPath(snapshotId) ?? snapshotId,
          error: 'controlled persistent file lock at shutdown',
        },
      ],
    };
    let currentTime = new Date('2026-10-21T03:00:00.000Z');
    const service = new ExportPreparationService({
      getCurrentProjectSnapshot: (requestedRoot) =>
        path.resolve(requestedRoot) === path.resolve(fixture.projectRoot)
          ? fixture.getCurrent()
          : null,
      fileStore,
      mediaReader: mediaReader(fixture.media),
      now: () => new Date(currentTime),
    });
    const selection = await service.selectOutput(
      {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      },
      path.join(fixture.outputDirectory, 'persistent-lock.mp4'),
    );
    expect(selection.status).toBe('selected');
    if (selection.status !== 'selected') return;
    const prepared = await service.prepare(requestFor(fixture, selection.selectionId));
    expect(prepared.status).toBe('PREPARATION_READY');
    if (prepared.status !== 'PREPARATION_READY') return;

    currentTime = new Date('2026-10-21T03:31:00.000Z');
    await expect(
      service.acquireCandidateForExport(prepared.candidate.snapshotId),
    ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(deleteAttempts).toBe(4);
    const diagnostics = service.getDiagnostics(prepared.candidate.attemptId).join('\n');
    expect(diagnostics).toContain(`snapshot ${prepared.candidate.snapshotId}`);
    expect(diagnostics).toContain(baseStore.getOwnedPath(prepared.candidate.snapshotId));
    expect(diagnostics).toContain('attempt 4/4');
    expect(diagnostics).toContain('Takeover action');

    const shutdownFailures = service.disposeSync();
    expect(shutdownFailures).toMatchObject([
      {
        snapshotId: prepared.candidate.snapshotId,
        ownedPath: baseStore.getOwnedPath(prepared.candidate.snapshotId),
        error: 'controlled persistent file lock at shutdown',
      },
    ]);
    expect(service.getDiagnostics(prepared.candidate.attemptId).join('\n')).toContain(
      'Application shutdown cleanup failed',
    );
  });

  it('recovers two exhausted expired snapshots after an explicit same-session export retry', async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = await harness();
    const baseStore = fixture.fileStore;
    const lockedSnapshotIds = new Set<string>();
    const deleteAttempts = new Map<string, number>();
    const fileStore: ExportPreparationFileStore = {
      create: (snapshotId) => baseStore.create(snapshotId),
      writeAsset: (snapshotId, contentHandleId, mimeType, bytes) =>
        baseStore.writeAsset(snapshotId, contentHandleId, mimeType, bytes),
      readAsset: (snapshotId, contentHandleId, mimeType) =>
        baseStore.readAsset(snapshotId, contentHandleId, mimeType),
      delete: async (snapshotId) => {
        deleteAttempts.set(
          snapshotId,
          (deleteAttempts.get(snapshotId) ?? 0) + 1,
        );
        if (lockedSnapshotIds.has(snapshotId)) {
          throw new Error('controlled Windows file lock');
        }
        await baseStore.delete(snapshotId);
      },
      dispose: () => baseStore.dispose(),
      getOwnedPath: (snapshotId) => baseStore.getOwnedPath(snapshotId),
      disposeSync: () => baseStore.disposeSync(),
    };
    let currentTime = new Date('2026-10-21T03:00:00.000Z');
    const service = new ExportPreparationService({
      getCurrentProjectSnapshot: (requestedRoot) =>
        path.resolve(requestedRoot) === path.resolve(fixture.projectRoot)
          ? fixture.getCurrent()
          : null,
      fileStore,
      mediaReader: mediaReader(fixture.media),
      now: () => new Date(currentTime),
    });
    const selectForService = async (fileName: string) => {
      const selection = await service.selectOutput(
        {
          projectRoot: fixture.projectRoot,
          projectId: fixture.project.id,
          projectName: fixture.project.name,
          openInstanceId: OPEN_INSTANCE_ID,
        },
        path.join(fixture.outputDirectory, fileName),
      );
      expect(selection.status).toBe('selected');
      if (selection.status !== 'selected') throw new Error('selection failed');
      return selection;
    };

    const firstSelection = await selectForService('expired-first.mp4');
    const firstPrepared = await service.prepare(
      requestFor(fixture, firstSelection.selectionId),
    );
    expect(firstPrepared.status).toBe('PREPARATION_READY');
    if (firstPrepared.status !== 'PREPARATION_READY') return;

    const secondSelection = await selectForService('expired-second.mp4');
    const secondPrepared = await service.prepare(
      requestFor(fixture, secondSelection.selectionId),
    );
    expect(secondPrepared.status).toBe('PREPARATION_READY');
    if (secondPrepared.status !== 'PREPARATION_READY') return;

    const expiredSnapshots = [
      firstPrepared.candidate.snapshotId,
      secondPrepared.candidate.snapshotId,
    ];
    const ownedPaths = new Map(
      expiredSnapshots.map((snapshotId) => [
        snapshotId,
        baseStore.getOwnedPath(snapshotId),
      ]),
    );
    expect([...ownedPaths.values()].every(Boolean)).toBe(true);
    expiredSnapshots.forEach((snapshotId) => lockedSnapshotIds.add(snapshotId));

    currentTime = new Date('2026-10-21T03:31:00.000Z');
    for (const snapshotId of expiredSnapshots) {
      await expect(
        service.acquireCandidateForExport(snapshotId),
      ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
    }
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(expiredSnapshots.map((id) => deleteAttempts.get(id))).toEqual([4, 4]);
    expect(await readDirectoryOrEmpty(baseStore.rootDirectory)).toEqual(
      expect.arrayContaining(expiredSnapshots),
    );
    expect(await readDirectoryOrEmpty(baseStore.rootDirectory)).toHaveLength(2);
    for (const snapshotId of expiredSnapshots) {
      expect(baseStore.getOwnedPath(snapshotId)).toBe(ownedPaths.get(snapshotId));
      await expect(
        service.acquireCandidateForExport(snapshotId),
      ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
    }

    const lockedSelection = await selectForService('blocked-while-locked.mp4');
    const blocked = await service.prepare(
      requestFor(fixture, lockedSelection.selectionId),
    );
    expect(blocked.status).toBe('BLOCK');
    if (blocked.status !== 'BLOCK') return;
    expect(blocked.issues[0]).toMatchObject({ code: 'PREPARATION_BUSY' });
    expect(blocked.issues[0]?.problem).toContain('旧导出临时文件');
    expect(blocked.issues[0]?.nextStep).toContain('解除文件占用后重试导出');
    expect(JSON.stringify(blocked.issues)).not.toContain('controlled Windows file lock');
    expect(JSON.stringify(blocked.issues)).not.toContain(expiredSnapshots[0]);
    const blockedDiagnostics = service.getDiagnostics(blocked.diagnosticId).join('\n');
    for (const snapshotId of expiredSnapshots) {
      expect(blockedDiagnostics).toContain(snapshotId);
      expect(blockedDiagnostics).toContain(ownedPaths.get(snapshotId));
    }
    expect(blockedDiagnostics).toContain('attempt 4/4; explicit recovery 1');
    expect(blockedDiagnostics).toContain('Takeover action');

    const machineLog = consoleError.mock.calls.map((call) => String(call[0])).join('\n');
    for (const snapshotId of expiredSnapshots) {
      expect(machineLog).toContain(snapshotId);
      expect(machineLog).toContain(ownedPaths.get(snapshotId));
    }
    expect(machineLog).toContain('attempt 4/4');
    expect(machineLog).toContain('Takeover action');

    expiredSnapshots.forEach((snapshotId) => lockedSnapshotIds.delete(snapshotId));
    const recoveredSelection = await selectForService('same-session-recovered.mp4');
    const recovered = await service.prepare(
      requestFor(fixture, recoveredSelection.selectionId),
    );
    expect(recovered.status).toBe('PREPARATION_READY');
    if (recovered.status !== 'PREPARATION_READY') return;
    expect(expiredSnapshots.map((id) => deleteAttempts.get(id))).toEqual([6, 6]);
    expect(await readDirectoryOrEmpty(baseStore.rootDirectory)).toEqual([
      recovered.candidate.snapshotId,
    ]);
    for (const snapshotId of expiredSnapshots) {
      expect(baseStore.getOwnedPath(snapshotId)).toBeNull();
      await expect(
        service.acquireCandidateForExport(snapshotId),
      ).rejects.toThrow('EXPORT_SNAPSHOT_UNAVAILABLE');
    }

    const recoveredInput = await service.acquireCandidateForExport(
      recovered.candidate.snapshotId,
    );
    expect(recoveredInput.candidate.snapshotId).toBe(
      recovered.candidate.snapshotId,
    );
    service.releaseCandidateExport(recovered.candidate.snapshotId);
    await expect(
      service.discard(undefined, recovered.candidate.snapshotId),
    ).resolves.toBe(true);
    await service.dispose();
  });

  it('blocks a renderer snapshot that no longer matches Main revision before reading media', async () => {
    const onRead = vi.fn();
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    const fixture = await harness({ project, media, reader: mediaReader(media, { onRead }) });
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    fixture.setCurrent({
      project,
      revision: 8,
      dirty: true,
      openInstanceId: OPEN_INSTANCE_ID,
    });

    const result = await fixture.service.prepare(request);
    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues[0]?.code).toBe('PROJECT_SESSION_CHANGED');
    }
    expect(onRead).not.toHaveBeenCalled();
  });

  it('blocks a same-revision request from a prior open Project instance before reading media', async () => {
    const onRead = vi.fn();
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    const fixture = await harness({ project, media, reader: mediaReader(media, { onRead }) });
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    fixture.setCurrent({
      project,
      revision: 7,
      dirty: true,
      openInstanceId: OPEN_INSTANCE_ID + 1,
    });

    const result = await fixture.service.prepare(request);
    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues[0]?.code).toBe('PROJECT_SESSION_CHANGED');
    }
    expect(onRead).not.toHaveBeenCalled();
  });

  it('blocks and cleans a same-revision request when Main observes a reopen during media capture', async () => {
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    const firstId = [...media.keys()][0]!;
    let markReadStarted!: () => void;
    let releaseRead!: (value: { bytes: Uint8Array; mimeType: string }) => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const reader: ExportPreparationMediaReader = {
      async getByteLength(_root, asset) {
        return media.get(asset.id)!.byteLength;
      },
      async read(_root, _project, asset) {
        if (asset.id === firstId) {
          markReadStarted();
          return new Promise((resolve) => {
            releaseRead = resolve;
          });
        }
        return { bytes: media.get(asset.id)!, mimeType: asset.mimeType };
      },
    };
    const fixture = await harness({ project, media, reader });
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    const pending = fixture.service.prepare(request);
    await readStarted;
    fixture.setCurrent({
      project,
      revision: 7,
      dirty: true,
      openInstanceId: OPEN_INSTANCE_ID + 1,
    });
    releaseRead({ bytes: media.get(firstId)!, mimeType: 'image/png' });

    const result = await pending;
    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues[0]?.code).toBe('PROJECT_SESSION_CHANGED');
    }
    await expect(readdir(fixture.fileStore.rootDirectory)).resolves.toEqual([]);
  });

  it('maps invalid Project references to located INVALID_PROJECT issues before reading media', async () => {
    const onRead = vi.fn();
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    const fixture = await harness({ project, media, reader: mediaReader(media, { onRead }) });
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    const invalidProject = structuredClone(project);
    const characterLayer = invalidProject.shots[0]!.layers.find(
      (layer) => layer.id === IDS.layerChar,
    );
    if (!characterLayer || characterLayer.source.kind !== 'character') {
      throw new Error('The test fixture character layer is missing.');
    }
    characterLayer.name = 'Audit Character';
    characterLayer.source.characterId = '20000000-0000-4000-8000-000000000099';

    const result = await fixture.service.prepare({
      ...request,
      project: invalidProject,
    });
    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'INVALID_PROJECT',
            location: expect.stringContaining('Audit Character'),
            problem: expect.any(String),
            nextStep: expect.any(String),
          }),
        ]),
      );
    }
    expect(onRead).not.toHaveBeenCalled();
  });

  it('blocks source bytes replaced after the size check and cleans its owned snapshot', async () => {
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    const firstId = [...media.keys()][0]!;
    const replacement = Buffer.from('replacement bytes');
    const fixture = await harness({
      project,
      media,
      reader: mediaReader(media, {
        readBytes: new Map([[firstId, replacement]]),
      }),
    });
    const selection = await selectOutput(fixture);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues.map((item) => item.code)).toContain(
        'REQUIRED_MEDIA_UNAVAILABLE',
      );
    }
    await expect(readdir(fixture.fileStore.rootDirectory)).resolves.toEqual([]);
  });

  it('rejects an existing MP4 even when Windows Save As returned its path', async () => {
    const fixture = await harness();
    const target = path.join(fixture.outputDirectory, 'existing.mp4');
    await writeFile(target, 'user movie');
    const expected = await readFile(target);
    const result = await fixture.service.selectOutput(
      {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      },
      target,
    );

    expect(result).toMatchObject({
      status: 'blocked',
      issue: { code: 'OUTPUT_TARGET_EXISTS' },
    });
    expect(await readFile(target)).toEqual(expected);
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
  });

  it('rejects an external hard link to an asset before asking to overwrite it', async () => {
    const fixture = await harness();
    const asset = fixture.project.assets[0]!;
    const source = path.join(fixture.projectRoot, asset.relativePath);
    const target = path.join(fixture.outputDirectory, 'alias.mp4');
    await writeFile(source, fixture.media.get(asset.id)!);
    await link(source, target);
    const confirm = vi.fn(async () => true);
    const result = await fixture.service.selectOutput({
      projectRoot: fixture.projectRoot, projectId: fixture.project.id,
      projectName: fixture.project.name, openInstanceId: OPEN_INSTANCE_ID,
    }, target, confirm);
    expect(result).toMatchObject({ status: 'blocked', issue: { code: 'OUTPUT_TARGET_CHANGED' } });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('blocks a file created after output selection and preserves its bytes', async () => {
    const fixture = await harness();
    const target = path.join(fixture.outputDirectory, 'created-after-selection.mp4');
    const selection = await selectOutput(fixture, 'created-after-selection.mp4');
    const externalBytes = Buffer.from('third-party MP4 created after selection');
    await writeFile(target, externalBytes);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues.map((item) => item.code)).toContain('OUTPUT_TARGET_CHANGED');
    }
    expect(await readFile(target)).toEqual(externalBytes);
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
  });

  it('blocks a file created during media preflight and preserves its bytes', async () => {
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    let target = '';
    let changed = false;
    const reader: ExportPreparationMediaReader = {
      async getByteLength(_projectRoot, asset) {
        const bytes = media.get(asset.id);
        if (!bytes) throw new Error('fixture asset is missing');
        return bytes.byteLength;
      },
      async read(_projectRoot, _project, asset) {
        if (!changed) {
          changed = true;
          await writeFile(target, 'third-party MP4 created during preflight');
        }
        return { bytes: media.get(asset.id)!, mimeType: asset.mimeType };
      },
    };
    const fixture = await harness({ project, media, reader });
    target = path.join(fixture.outputDirectory, 'preflight-target.mp4');
    const selection = await selectOutput(fixture, 'preflight-target.mp4');
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      expect(result.issues.map((item) => item.code)).toContain(
        'OUTPUT_TARGET_CHANGED',
      );
    }
    expect(await readFile(target, 'utf8')).toBe(
      'third-party MP4 created during preflight',
    );
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
  });

  it('blocks a file that appeared while the native Save As dialog was open', async () => {
    const fixture = await harness();
    const target = path.join(fixture.outputDirectory, 'appeared-during-selection.mp4');
    const selectionRequest = {
      projectRoot: fixture.projectRoot,
      projectId: fixture.project.id,
      projectName: fixture.project.name,
      openInstanceId: OPEN_INSTANCE_ID,
    };
    expect(await readdir(fixture.outputDirectory)).toEqual([]);
    // Simulate another process creating the selected name while the native
    // Save As dialog is open, before Main inspects the returned path.
    await writeFile(target, 'external movie');
    const expected = await readFile(target);
    const result = await fixture.service.selectOutput(selectionRequest, target);

    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') {
      expect(result.issue.code).toBe('OUTPUT_TARGET_EXISTS');
    }
    expect(await readFile(target)).toEqual(expected);
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
  });

  it('records false overwrite consent and a missing target in the preparation candidate', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture, 'new-output.mp4');
    expect(selection.overwriteApproved).toBe(false);
    const result = await fixture.service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('PREPARATION_READY');
    if (result.status === 'PREPARATION_READY') {
      expect(result.candidate.outputIntent).toMatchObject({
        overwriteApproved: false,
        targetIdentity: null,
      });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'blocks Windows output paths beyond the staging-path limit with an actionable issue',
    async () => {
      const fixture = await harness();
      const parentDirectory = path.resolve(fixture.outputDirectory);
      const longStagingDirectory =
        parentDirectory.length < 230
          ? path.join(parentDirectory, 'd'.repeat(229 - parentDirectory.length))
          : parentDirectory;
      const outputWithLongStagingPath = path.join(
        longStagingDirectory,
        'out.mp4',
      );
      expect(outputWithLongStagingPath.length).toBeLessThanOrEqual(259);
      const fileNameLength = Math.max(4, 260 - parentDirectory.length - 1);
      const fileName = `${'x'.repeat(fileNameLength - 4)}.mp4`;
      const overlongTargetPath = path.join(parentDirectory, fileName);
      expect(overlongTargetPath.length).toBeGreaterThan(259);

      const request = {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      };
      const stagePathResult = await fixture.service.selectOutput(
        request,
        outputWithLongStagingPath,
      );
      const targetPathResult = await fixture.service.selectOutput(
        request,
        overlongTargetPath,
      );

      for (const result of [stagePathResult, targetPathResult]) {
        expect(result).toMatchObject({
          status: 'blocked',
          issue: {
            code: 'OUTPUT_LOCATION_UNSUPPORTED',
            problem: expect.stringContaining('259'),
            nextStep: expect.stringContaining('259'),
          },
        });
      }
    },
  );

  it('blocks output folders that fail the local NTFS capability check', async () => {
    const fixture = await harness({
      assertFormalOutputLocation: async () => {
        throw new Error('network or non-NTFS output');
      },
    });
    const result = await fixture.service.selectOutput(
      {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      },
      path.join(fixture.outputDirectory, 'unsupported.mp4'),
    );

    expect(result).toMatchObject({
      status: 'blocked',
      issue: { code: 'OUTPUT_LOCATION_UNSUPPORTED' },
    });
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
  });

  it('removes the output-directory write probe after successful selection', async () => {
    const fixture = await harness();

    await selectOutput(fixture, 'write-probe-cleanup.mp4');

    await expect(
      readDirectoryOrEmpty(fixture.outputDirectory),
    ).resolves.toEqual([]);
  });

  it('gives writable-folder guidance when output validation reports permission denial', async () => {
    const fixture = await harness({
      assertFormalOutputLocation: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    const result = await fixture.service.selectOutput(
      {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      },
      path.join(fixture.outputDirectory, 'permission-denied.mp4'),
    );

    expect(result).toMatchObject({
      status: 'blocked',
      issue: {
        code: 'OUTPUT_LOCATION_UNSUPPORTED',
        location: '输出位置',
        problem: '所选文件夹没有创建 MP4 文件所需的写入权限。',
        nextStep: '检查文件夹的写入权限，或选择当前账户可写的本地 NTFS 文件夹后重试。',
      },
    });
    expect(await readDirectoryOrEmpty(fixture.fileStore.rootDirectory)).toEqual([]);
  });

  it.each([
    {
      kind: 'unknown layer',
      backgroundLayerId: '60000000-0000-4000-8000-000000000099',
    },
    { kind: 'character layer', backgroundLayerId: IDS.layerChar },
  ])(
    'keeps an illegal background reference to a $kind as INVALID_PROJECT',
    async ({ backgroundLayerId }) => {
      const fixture = await harness();
      const selection = await selectOutput(fixture);
      const invalidProject = structuredClone(fixture.project);
      invalidProject.shots[0]!.backgroundLayerId = backgroundLayerId;
      const result = await fixture.service.prepare({
        ...requestFor(fixture, selection.selectionId),
        project: invalidProject,
      });

      expect(result.status).toBe('BLOCK');
      if (result.status === 'BLOCK') {
        expect(result.issues[0]).toMatchObject({
          code: 'INVALID_PROJECT',
          location: expect.stringContaining(fixture.project.shots[0]!.name),
        });
      }
    },
  );

  it('cancels an in-flight content read without retaining temporary files', async () => {
    const media = new Map<string, Uint8Array>();
    const project = projectWithMedia(media);
    const firstId = [...media.keys()][0]!;
    let markReadStarted!: () => void;
    let releaseRead!: (value: { bytes: Uint8Array; mimeType: string }) => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const reader: ExportPreparationMediaReader = {
      async getByteLength(_root, asset) {
        return media.get(asset.id)!.byteLength;
      },
      async read(_root, _project, asset) {
        if (asset.id !== firstId) {
          return { bytes: media.get(asset.id)!, mimeType: asset.mimeType };
        }
        markReadStarted();
        return new Promise((resolve) => {
          releaseRead = resolve;
        });
      },
    };
    const fixture = await harness({ project, media, reader });
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    const pending = fixture.service.prepare(request);
    await readStarted;
    expect(fixture.service.cancel(request.attemptId)).toBe(true);
    releaseRead({ bytes: media.get(firstId)!, mimeType: 'image/png' });
    await expect(pending).resolves.toMatchObject({
      status: 'CANCELLED',
      attemptId: request.attemptId,
    });
    await expect(readdir(fixture.fileStore.rootDirectory)).resolves.toEqual([]);
  });

  it('blocks temporary copy failures with actionable locations and cleanup', async () => {
    const fixture = await harness();
    const projectFilePath = path.join(fixture.projectRoot, 'project.json');
    const projectBytes = Buffer.from(
      JSON.stringify(fixture.project, null, 2) + '\n',
    );
    await writeFile(projectFilePath, projectBytes);
    const previousOutputPath = path.join(
      fixture.outputDirectory,
      'previous-output-sentinel.mp4',
    );
    const previousOutputBytes = Buffer.from(
      'pre-existing output sentinel; not a media file',
    );
    await writeFile(previousOutputPath, previousOutputBytes);
    const targetPath = path.join(fixture.outputDirectory, 'copy-failure.mp4');
    const brokenStore: ExportPreparationFileStore = {
      create: (snapshotId) => fixture.fileStore.create(snapshotId),
      async writeAsset() {
        throw new Error('disk full');
      },
      delete: (snapshotId) => fixture.fileStore.delete(snapshotId),
      dispose: () => fixture.fileStore.dispose(),
      getOwnedPath: (snapshotId) => fixture.fileStore.getOwnedPath(snapshotId),
    };
    const service = new ExportPreparationService({
      getCurrentProjectSnapshot: () => fixture.getCurrent(),
      fileStore: brokenStore,
      mediaReader: mediaReader(fixture.media),
    });
    const selection = await service.selectOutput(
      {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      },
      targetPath,
    );
    expect(selection.status).toBe('selected');
    if (selection.status !== 'selected') return;
    const result = await service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      const expectedLocations = collectExportPreparationMedia(
        fixture.project,
      ).map((entry) => entry.usages[0] ?? '工程素材');
      const copyFailures = result.issues.filter(
        (item) => item.code === 'PREPARATION_FAILED',
      );
      expect(expectedLocations).not.toContain('工程素材');
      expect(copyFailures).toHaveLength(expectedLocations.length);
      expect(copyFailures).toEqual(
        expect.arrayContaining(
          expectedLocations.map((location) =>
            expect.objectContaining({
              code: 'PREPARATION_FAILED',
              location,
              problem: '素材副本无法安全写入临时准备目录。',
              nextStep: '检查可用磁盘空间后重新检查；工程和已有输出未被修改。',
            }),
          ),
        ),
      );
      expect(result.issues.map((item) => item.code)).not.toContain(
        'REQUIRED_MEDIA_UNAVAILABLE',
      );
    }
    await expect(readFile(projectFilePath)).resolves.toEqual(projectBytes);
    await expect(readFile(previousOutputPath)).resolves.toEqual(
      previousOutputBytes,
    );
    await expect(readFile(targetPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      readDirectoryOrEmpty(fixture.fileStore.rootDirectory),
    ).resolves.toEqual([]);
  });

  it('reports temporary-copy permission failures separately from disk exhaustion', async () => {
    const fixture = await harness();
    const projectFilePath = path.join(fixture.projectRoot, 'project.json');
    const projectBytes = Buffer.from(
      JSON.stringify(fixture.project, null, 2) + '\n',
    );
    await writeFile(projectFilePath, projectBytes);
    const previousOutputPath = path.join(
      fixture.outputDirectory,
      'previous-output-permission-sentinel.mp4',
    );
    const previousOutputBytes = Buffer.from(
      'pre-existing output sentinel; not a media file',
    );
    await writeFile(previousOutputPath, previousOutputBytes);
    const targetPath = path.join(
      fixture.outputDirectory,
      'copy-permission-denied.mp4',
    );
    const permissionError = Object.assign(
      new Error('permission denied'),
      { code: 'EACCES' },
    );
    const brokenStore: ExportPreparationFileStore = {
      create: (snapshotId) => fixture.fileStore.create(snapshotId),
      async writeAsset() {
        throw permissionError;
      },
      delete: (snapshotId) => fixture.fileStore.delete(snapshotId),
      dispose: () => fixture.fileStore.dispose(),
      getOwnedPath: (snapshotId) => fixture.fileStore.getOwnedPath(snapshotId),
    };
    const service = new ExportPreparationService({
      getCurrentProjectSnapshot: () => fixture.getCurrent(),
      fileStore: brokenStore,
      mediaReader: mediaReader(fixture.media),
    });
    const selection = await service.selectOutput(
      {
        projectRoot: fixture.projectRoot,
        projectId: fixture.project.id,
        projectName: fixture.project.name,
        openInstanceId: OPEN_INSTANCE_ID,
      },
      targetPath,
    );
    expect(selection.status).toBe('selected');
    if (selection.status !== 'selected') return;
    const result = await service.prepare(
      requestFor(fixture, selection.selectionId),
    );

    expect(result.status).toBe('BLOCK');
    if (result.status === 'BLOCK') {
      const expectedLocations = collectExportPreparationMedia(
        fixture.project,
      ).map((entry) => entry.usages[0] ?? '工程素材');
      const copyFailures = result.issues.filter(
        (item) => item.code === 'PREPARATION_FAILED',
      );
      expect(copyFailures).toHaveLength(expectedLocations.length);
      expect(copyFailures).toEqual(
        expect.arrayContaining(
          expectedLocations.map((location) =>
            expect.objectContaining({
              code: 'PREPARATION_FAILED',
              location,
              problem: '所需素材无法写入临时准备目录，目录权限可能受限。',
              nextStep: '检查系统临时目录的写入权限后重新检查；工程和已有输出未被修改。',
            }),
          ),
        ),
      );
      expect(result.issues.map((item) => item.code)).not.toContain(
        'REQUIRED_MEDIA_UNAVAILABLE',
      );
    }
    await expect(readFile(projectFilePath)).resolves.toEqual(projectBytes);
    await expect(readFile(previousOutputPath)).resolves.toEqual(
      previousOutputBytes,
    );
    await expect(readFile(targetPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      readDirectoryOrEmpty(fixture.fileStore.rootDirectory),
    ).resolves.toEqual([]);
  });

  it('keeps a consumed attempt id from creating a second candidate', async () => {
    const fixture = await harness();
    const selection = await selectOutput(fixture);
    const request = requestFor(fixture, selection.selectionId);
    const result = await fixture.service.prepare(request);
    expect(result.status).toBe('PREPARATION_READY');
    const duplicate = await fixture.service.prepare(request);
    expect(duplicate.status).toBe('BLOCK');
    if (duplicate.status === 'BLOCK') {
      expect(duplicate.issues[0]?.code).toBe('PREPARATION_BUSY');
    }
    if (result.status === 'PREPARATION_READY') {
      await fixture.service.discard(undefined, result.candidate.snapshotId);
    }
  });

  it('treats Save As cancellation as no selection or preparation', async () => {
    const fixture = await harness();
    await expect(
      fixture.service.selectOutput(
        {
          projectRoot: fixture.projectRoot,
          projectId: fixture.project.id,
          projectName: fixture.project.name,
          openInstanceId: OPEN_INSTANCE_ID,
        },
        null,
      ),
    ).resolves.toEqual({ status: 'cancelled' });
    expect(fixture.getCurrent()).toMatchObject({ revision: 7, dirty: true });
    await expect(readdir(path.join(fixture.root, 'snapshots'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

it('freezes a chosen repeated sequence on its own clock without replacing the saved source selection', async () => {
  const media = new Map<string, Uint8Array>();
  const original = projectWithMedia(media);
  const sequenceId = randomUUID();
  const project = ProjectSchema.parse({ ...original, editorialSequences: [{ id: sequenceId, name: '预告',
    occurrences: [{ id: randomUUID(), shotId: IDS.shot, sourceInMs: 100, sourceOutMs: 900 },
      { id: randomUUID(), shotId: IDS.shot, sourceInMs: 1200, sourceOutMs: 2200 }],
    range: { startMs: 800, endMs: 1600 },
  }] });
  const f = await harness({ media, project });
  const chosen = await selectOutput(f);
  const result = await f.service.prepare({ ...requestFor(f, chosen.selectionId),
    scope: { kind: 'sequence', sequenceId, selectedRange: true } });
  if (result.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(result));
  expect(result.candidate.project.activeEditorialSequenceId).toBe(sequenceId);
  expect(result.candidate.project.shots).toEqual(project.shots);
  expect(f.getCurrent().project.activeEditorialSequenceId).toBeUndefined();
  expect(result.candidate.scope).toEqual({ kind: 'sequence', sequenceId, selectedRange: true });
});

it('requires nested recordings only in the chosen editorial audio window, and never walks audio for silent output', async () => {
  const media = new Map<string, Uint8Array>();
  const base = projectWithMedia(media);
  const assetId = randomUUID(), sequenceId = randomUUID(), clipId = randomUUID();
  const source = createBlankComposition(ProjectSchema.parse({ ...base, assets: [...base.assets,
    { id: assetId, kind: 'audio', name: '后半段录音', relativePath: 'assets/later.wav', durationMs: 250,
      mimeType: 'audio/wav', sha256: 'a'.repeat(64) }] }), { name: '录音合成', durationMs: 1000 });
  const recorded = saveCompositionContent(source.project, source.definition.id, { ...source.definition.content,
    audioClips: [{ id: clipId, assetId, name: '后半段对白', role: 'dialogue', startMs: 500, endMs: 750, offsetMs: 0, volume: 1 }] });
  const placed = addCompositionInstance(recorded, IDS.shot, source.definition.id);
  const project = ProjectSchema.parse({ ...placed.project, editorialSequences: [{ id: sequenceId, name: '剪辑',
    occurrences: [{ id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 }],
    range: { startMs: 0, endMs: 250 },
  }] });
  const f = await harness({ media, project });
  const short = await selectOutput(f, 'short.mp4');
  const scope = { kind: 'sequence' as const, sequenceId };
  const trimmed = await f.service.prepare({ ...requestFor(f, short.selectionId), scope: { ...scope, selectedRange: true } });
  expect(trimmed).toMatchObject({ status: 'PREPARATION_READY' });
  const full = await selectOutput(f, 'full.mp4');
  expect(await f.service.prepare({ ...requestFor(f, full.selectionId), scope })).toMatchObject({
    status: 'BLOCK', issues: expect.arrayContaining([expect.objectContaining({ code: 'REQUIRED_MEDIA_UNAVAILABLE' })]),
  });
  const silent = await selectOutput(f, 'silent.mp4');
  const walk = vi.spyOn(compositionPlayback, 'resolveCompositionAudioClips');
  expect(await f.service.prepare({ ...requestFor(f, silent.selectionId), scope,
    output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false } })).toMatchObject({ status: 'PREPARATION_READY' });
  expect(walk).not.toHaveBeenCalled();
});

it('freezes portrait packaging and shifted captions without writing into the original cut', async () => {
  const media = new Map<string, Uint8Array>();
  const original = projectWithMedia(media);
  const sequenceId = randomUUID(), profileId = randomUUID(), headId = randomUUID();
  const project = ProjectSchema.parse({ ...original,
    shots: [...original.shots, { ...original.shots[0], id: headId, name: '片头', durationMs: 500, dialogues: [] }],
    editorialSequences: [{ id: sequenceId, name: '正片',
      occurrences: [{ id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2400 }],
      subtitleCues: [{ id: randomUUID(), startMs: 200, endMs: 900, text: '旧交付字幕。' }],
      presentations: [{ id: profileId, name: '竖版', width: 360, height: 640, fit: 'cover', introShotId: headId,
        watermark: { assetId: IDS.assetBg, opacity: 0.5, scale: 0.12 } }],
    }] });
  const f = await harness({ media, project });
  const chosen = await selectOutput(f);
  const result = await f.service.prepare({ ...requestFor(f, chosen.selectionId), scope: { kind: 'sequence', sequenceId, profileId } });
  if (result.status !== 'PREPARATION_READY') throw new Error(JSON.stringify(result));
  expect(result.candidate.renderSettings).toMatchObject({ width: 360, height: 640, fit: 'crop' });
  expect(result.candidate.project.editorialSequences?.[0]?.subtitleCues?.[0]).toMatchObject({
    startMs: 700, endMs: 1400, text: '旧交付字幕。',
  });
  expect(result.candidate.project.shots[0]?.layers.some(row => row.name === '交付水印')).toBe(true);
  expect(f.getCurrent().project.shots[0]?.layers.some(row => row.name === '交付水印')).toBe(false);
  expect(f.getCurrent().project.editorialSequences?.[0]?.subtitleCues?.[0]?.startMs).toBe(200);
});

describe('MainProjectAssetReader task-scoped verified freeze sharing (#2741)', () => {
  it('reuses verified bytes/length/mimeType/sha256 within one task+project+asset version and rejects same-name projects, same-name diff-content, untrusted readers, and post-dispose reads', async () => {
    const dirA = await mkdtemp(path.join(os.tmpdir(), 'panda-task-share-a-'));
    const dirB = await mkdtemp(path.join(os.tmpdir(), 'panda-task-share-b-'));
    roots.push(dirA, dirB);
    // Match the observation service: use the same canonical root for the task and each preparation.
    // Windows temp directories can be returned as an 8.3 alias.
    const rootA = path.join(await realpath(dirA), 'SameName.pandastage');
    const rootB = path.join(await realpath(dirB), 'SameName.pandastage');
    await mkdir(path.join(rootA, 'assets'), { recursive: true });
    await mkdir(path.join(rootB, 'assets'), { recursive: true });

    const pngA = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
    const pngB = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(128) });
    await writeFile(path.join(rootA, 'assets/hero.png'), pngA);
    await writeFile(path.join(rootB, 'assets/hero.png'), pngB);

    const base = buildProject();
    const assetA = {
      ...base.assets.find(a => a.id === IDS.assetBg)!,
      relativePath: 'assets/hero.png',
      width: 2,
      height: 2,
      sha256: hash(pngA),
    };
    const projectA = ProjectSchema.parse({
      ...base,
      name: 'SameName',
      assets: [assetA],
      characters: [],
      voiceProfiles: [],
      shots: [{
        ...base.shots[0]!,
        backgroundLayerId: null,
        dialogues: [],
        timelineEvents: [],
        audioClips: [],
        layers: [base.shots[0]!.layers.find(l => l.source.kind === 'asset')!],
      }],
    });
    const projectB = ProjectSchema.parse({
      ...projectA,
      id: randomUUID(),
      assets: [{ ...assetA, sha256: hash(pngB) }],
    });

    const taskReader = MainProjectAssetReader.createTaskScoped({
      projectRoot: await realpath(rootA),
      projectId: projectA.id,
    });
    expect(taskReader).toBeInstanceOf(MainProjectAssetReader);
    expect(taskReader.read).toBe(MainProjectAssetReader.prototype.read);

    // Prepare twice on projectA with same taskReader -> second prepare hits task cache (0 extra disk reads)
    const fA = await harness({ reader: taskReader, project: projectA, projectRoot: rootA });
    const sel1 = await selectOutput(fA, 'shot1.mp4');
    const prep1 = await fA.service.prepare({ ...requestFor(fA, sel1.selectionId), output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false } });
    expect(prep1.status).toBe('PREPARATION_READY');
    expect(taskReader.stats()).toMatchObject({ diskReads: 1, hits: 0, verifiedEntries: 1 });

    // Mutate disk file after freeze -> second prepare in SAME task gets frozen bytes, NOT mutated disk bytes!
    await writeFile(path.join(rootA, 'assets/hero.png'), pngB);
    const sel2 = await selectOutput(fA, 'shot2.mp4');
    const prep2 = await fA.service.prepare({ ...requestFor(fA, sel2.selectionId), output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false } });
    expect(prep2.status).toBe('PREPARATION_READY');
    expect(taskReader.stats()).toMatchObject({ diskReads: 1, hits: 1, verifiedEntries: 1 });

    // Same-name project at different canonical root (rootB, different projectId, same filename hero.png) must NOT reuse rootA's cache!
    const fB = await harness({ reader: taskReader, project: projectB, projectRoot: rootB });
    const selB = await selectOutput(fB, 'shotB.mp4');
    const prepB = await fB.service.prepare({ ...requestFor(fB, selB.selectionId), output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false } });
    expect(prepB.status).toBe('PREPARATION_READY');
    if (prepB.status === 'PREPARATION_READY') {
      expect(prepB.candidate.mediaManifest[0]?.sha256).toBe(hash(pngB));
    }
    expect(taskReader.stats().diskReads).toBe(2);

    // After dispose(), reading rootA again must hit disk and REJECT the tampered file (pngB vs declared hash(pngA))!
    taskReader.dispose();
    const selAfterDispose = await selectOutput(fA, 'shot3.mp4');
    const prepAfterDispose = await fA.service.prepare({
      ...requestFor(fA, selAfterDispose.selectionId),
      output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false },
    });
    expect(prepAfterDispose.status).toBe('BLOCK');

    // Untrusted plain-object reader must NEVER skip SHA-256 verification (catches forged/mismatched bytes!)
    const untrustedReader: ExportPreparationMediaReader = {
      getByteLength: async () => pngB.byteLength,
      read: async () => ({ bytes: Uint8Array.from(pngB), mimeType: 'image/png' }),
    };
    const fUntrusted = await harness({ reader: untrustedReader, project: projectA, projectRoot: rootA });
    const selUntrusted = await selectOutput(fUntrusted, 'untrusted.mp4');
    const prepUntrusted = await fUntrusted.service.prepare({
      ...requestFor(fUntrusted, selUntrusted.selectionId),
      output: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, audio: false },
    });
    expect(prepUntrusted.status).toBe('BLOCK');
  });
});

it('holds the watched dialogue through edits without granting a renderer-supplied old project', async () => {
  const f = await harness();
  const live = f.getCurrent();
  const token = f.service.pinReview({ projectRoot: f.projectRoot, projectId: f.project.id,
    openInstanceId: OPEN_INSTANCE_ID, revision: live.revision, cameraMode: 'static' });
  expect(token).toBeTruthy();
  const next = structuredClone(live.project);
  next.shots[0]!.dialogues[0]!.text = '最新台词';
  f.setCurrent({ ...live, project: next, revision: live.revision + 1, dirty: false });
  const selection = await selectOutput(f);
  const ready = await f.service.prepare({ ...requestFor(f, selection.selectionId),
    reviewPin: token!, scope: { kind: 'project' } });
  if (ready.status !== 'PREPARATION_READY') throw Error(JSON.stringify(ready));
  expect(ready.candidate.revision).toBe(live.revision);
  expect(ready.candidate.dirtyAtCapture).toBe(live.dirty);
  expect(ready.candidate.project.shots[0]!.dialogues[0]!.text).toBe(live.project.shots[0]!.dialogues[0]!.text);
  const acquired = await f.service.acquireCandidateForExport(ready.candidate.snapshotId);
  expect(acquired).toBeTruthy();
  f.service.releaseCandidateExport(ready.candidate.snapshotId);
  const other = await selectOutput(f, 'other.mp4');
  const rejected = await f.service.prepare({ ...requestFor(f, other.selectionId),
    reviewPin: token!, scope: { kind: 'shot', shotId: next.shots[0]!.id } });
  expect(rejected.status).not.toBe('PREPARATION_READY');
});
