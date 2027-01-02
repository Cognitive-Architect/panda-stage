import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DirectBatchWorkerInMessage } from '../../src/export-renderer/direct-batch.worker';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { buildProject, IDS } from './domain/testProject';

function singleImageModel() {
  const project = buildProject();
  const { evaluatedShot } = evaluateFormalExportFrame(project, project.shots[0]!, 0, []);
  const urls = Object.fromEntries(project.assets.map(({ id }) => [id, `blob:${id}`]));
  const model = buildStageRenderModel(project, evaluatedShot, urls);
  const layer = model.layers.find(({ id }) => id === IDS.layerAsset)!;
  return { model: { ...model, layers: [layer] }, assetId: layer.parts[0]!.asset.id };
}

const noop = () => {};

function frameTarget() {
  const drawImage = vi.fn();
  const ctx = {
    drawImage, setTransform: noop, clearRect: noop, save: noop, restore: noop,
    translate: noop, scale: noop, rotate: noop, transform: noop,
    beginPath: noop, moveTo: noop, lineTo: noop, closePath: noop, clip: noop,
  };
  return { drawImage, ctx, canvas: { getContext: () => ctx } as unknown as OffscreenCanvas };
}

function bitmap() {
  return { width: 80, height: 40, close: vi.fn() };
}

afterEach(() => vi.unstubAllGlobals());

function movingScene() {
  const { model } = singleImageModel();
  const base = model.layers[0]!;
  const images = ['background', 'body', 'mouth', 'hand', 'prop'].map(name => ({ ...bitmap(), name }) as unknown as ImageBitmap);
  const painter = new DirectStagePainter();
  images.forEach((image, i) => painter.setAssetBitmap(String(i), image));
  const runs = [1, 1.00001, 1.1].map(zoom => ({
    camera: { centerX: 960, centerY: 540, zoom },
    model: {
      ...model,
      layers: images.map((_, i) => ({
        ...base, id: String(i), effectiveDepth: 0,
        render: { ...base.render, isBackground: i === 0, width: 80, height: 40, offsetX: 40, offsetY: 20,
          x: 960 + (i === 4 ? 0.5 : 0), y: 540, scaleX: 1, scaleY: i === 2 ? zoom : 1 },
        parts: [{ ...base.parts[0]!, asset: { ...base.asset, id: String(i) },
          render: { ...base.parts[0]!.render, width: 80, height: 40, x: 0, y: 0, offsetX: 40, offsetY: 20,
            scaleX: 1, scaleY: 1 } }],
      })),
    },
  }));
  class Surface {
    constructor(public width: number, public height: number) {}
    lost = false;
    context = { canvas: this, drawImage: vi.fn(), isContextLost: () => this.lost };
    getContext() { return this.context; }
  }
  vi.stubGlobal('OffscreenCanvas', Surface);
  return { runs, images, painter };
}

it('reuses same-depth planes around a moving mouth, preserving subpixel zoom and foreground order', () => {
  const { runs, images, painter } = movingScene();
  const scene = painter.prepareMotionScene(runs, 64_000)!;
  const { ctx, canvas } = frameTarget();
  let sx = 1, sy = 1;
  Object.assign(ctx, { rect: noop, setTransform: (a: number) => { sx = sy = a; },
    scale: (x: number, y: number) => { sx *= x; sy *= y; }, getTransform: () => ({ a: sx, d: sy, e: 0, f: 0 }) });
  const draw = vi.fn<(image: CanvasImageSource) => boolean>(() => true);
  const directOutput = { width: 1920, height: 1080, x: 0, y: 0, scale: 1, fill: null };
  const first = runs[0]!.model.layers;
  const back = scene.get(first[0]!)!.context;
  const front = scene.get(first[3]!)!.context;
  expect(scene.byteLength).toBe((80 + 162) * 40 * 4);
  for (const { model, camera } of runs) {
    draw.mockClear();
    expect(painter.tryPaintBitmaps(ctx as unknown as OffscreenCanvasRenderingContext2D,
      model, { directOutput, camera, motionScene: scene }, { draw })).toBe(true);
    expect(draw.mock.calls.map(args => args[0])).toEqual([back.canvas, images[2], front.canvas]);
    expect(draw).toHaveBeenNthCalledWith(1, back.canvas, 0, 0, 80 * camera.zoom, 40 * camera.zoom, true);
    expect(draw).toHaveBeenNthCalledWith(2, images[2], 0, 0, 80 * camera.zoom, 40 * camera.zoom ** 2, false);
  }
  expect(vi.mocked(back.drawImage).mock.calls.map(args => args[0])).toEqual(images.slice(0, 2));
  expect(vi.mocked(front.drawImage).mock.calls.map(args => args[0])).toEqual(images.slice(3));
  // A rotating prop can force ordinary Canvas2D. Lost planes must repaint in source order.
  vi.spyOn(front, 'isContextLost').mockReturnValue(true);
  painter.paintFrame(canvas, runs[1]!.model, { camera: runs[1]!.camera, motionScene: scene });
  expect(ctx.drawImage.mock.calls.map(args => args[0])).toEqual([back.canvas, ...images.slice(2)]);
  scene.dispose();
  expect(back.canvas.width).toBe(1);
  expect(scene.get(first[0]!)).toBeUndefined();
  painter.dispose();
});

it('splits on depth, visibility, alpha, subpixel edits or occlusion and respects the worker budget', () => {
  const { runs, painter } = movingScene();
  const budget = 80 * 40 * 4;
  expect(painter.prepareMotionScene(runs, budget - 1)).toBeUndefined();
  const onlyBack = painter.prepareMotionScene(runs, budget)!;
  expect(onlyBack.byteLength).toBe(budget);
  onlyBack.dispose();
  const occlusionSplit = { frontOverlaysAfterPropId: new Map(), hiddenPartIdsByCharacterId: new Map([['a', new Set(['b'])]]) };
  expect(painter.prepareMotionScene([...runs, { ...runs[0]!, occlusionSplit }], 64_000)).toBeUndefined();
  const layers = runs[1]!.model.layers;
  layers[1]!.render.x += 0.00001;
  layers[4]!.effectiveDepth = 1;
  expect(painter.prepareMotionScene(runs, 64_000)).toBeUndefined();
  layers[4]!.effectiveDepth = 0;
  layers[4]!.render.opacity = 0.75;
  expect(painter.prepareMotionScene(runs, 64_000)).toBeUndefined();
  layers[4]!.render.opacity = 1;
  layers[4]!.render.visible = false;
  expect(painter.prepareMotionScene(runs, 64_000)).toBeUndefined();
  painter.dispose();
});

it('keeps rotations, incomplete layers and overlays on the full canvas', () => {
  const { model, assetId } = singleImageModel();
  const layer = model.layers[0]!;
  const render = { ...layer.render, isBackground: true, opacity: 1 };
  const frame = { ...model, layers: [{ ...layer, render }] };
  const painter = new DirectStagePainter();
  const image = bitmap() as unknown as ImageBitmap;
  painter.setAssetBitmap(assetId, image);
  const { ctx } = frameTarget();
  const matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  Object.assign(ctx, { getTransform: () => matrix });
  const target = { draw: vi.fn(() => true) };
  const directOutput = { width: model.width, height: model.height, x: 0, y: 0, scale: 1, fill: null };
  const draw = () => painter.tryPaintBitmaps(ctx as unknown as OffscreenCanvasRenderingContext2D,
    frame, { directOutput }, target);
  expect(draw()).toBe(true);
  matrix.b = 0.001;
  expect(draw()).toBe(false);
  matrix.b = 0;
  frame.layers.push({ ...layer, render: { ...render, isBackground: false, opacity: 0.8 } });
  expect(draw()).toBe(false);
  frame.layers.pop();
  render.opacity = 0.9;
  expect(draw()).toBe(false);
  render.opacity = 1;
  frame.layers[0]!.parts = [];
  expect(draw()).toBe(false);
  expect(target.draw).toHaveBeenCalledOnce();
  painter.dispose();
});

it('uses the same projected backdrop only at exactly the same camera transform', () => {
  const { model, assetId } = singleImageModel();
  const layer = model.layers[0]!;
  const frame = { ...model, layers: [{ ...layer, render: { ...layer.render, isBackground: true } }] };
  const painter = new DirectStagePainter();
  const image = bitmap() as unknown as ImageBitmap;
  painter.setAssetBitmap(assetId, image);
  const { ctx, canvas, drawImage } = frameTarget();
  const local = frameTarget();
  let x = 0;
  Object.assign(ctx, { canvas, getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: x, f: 0 }) });
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(readonly width: number, readonly height: number) {}
    getContext() { return local.ctx; }
  });
  const paint = () => painter.paintFrame(canvas, frame, { cacheBackground: true });
  paint(); paint(); paint();
  expect(local.drawImage).toHaveBeenCalledTimes(1);
  expect(drawImage.mock.lastCall?.[0]).not.toBe(image);
  x += 0.0001;
  paint();
  expect(drawImage.mock.lastCall?.[0]).toBe(image);
  const replacement = bitmap() as unknown as ImageBitmap;
  painter.setAssetBitmap(assetId, replacement);
  paint();
  expect(drawImage.mock.lastCall?.[0]).toBe(replacement);
  painter.dispose();
});

it('encodes a lone PNG and shares a repeated frame only within a multi-frame chunk', async () => {
  const scope = {
    postMessage: noop as (value: unknown) => void,
    onmessage: noop as (event: { data: DirectBatchWorkerInMessage }) => void,
  };
  vi.stubGlobal('self', scope);
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() { return { ...frameTarget().ctx, rect: noop, fillRect: noop }; }
    async convertToBlob() { return new Blob([new Uint8Array(16)], { type: 'image/png' }); }
  });
  await import('../../src/export-renderer/direct-batch.worker');
  const send = (data: DirectBatchWorkerInMessage) => new Promise(resolve => {
    scope.postMessage = resolve;
    scope.onmessage({ data });
  });
  const project = buildProject(), jobId = crypto.randomUUID();
  const shot = project.shots[0]!;
  shot.layers = [];
  shot.backgroundLayerId = null;
  expect(await send({ type: 'init', jobId, project, cameraMode: 'static', media: [], encoderConfig: null,
    renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION })).toMatchObject({ type: 'ready' });
  const frame = { frameIndex: 4, timeMs: 0, shotId: shot.id, shotLocalTimeMs: 0 };
  const chunk = { type: 'encode-png-chunk' as const, jobId, width: 1920, height: 1080 };
  expect(await send({ ...chunk, chunkId: 0, frames: [frame] }))
    .toMatchObject({ type: 'png-chunk-done', paintedFrames: 1, frameIndices: [4], frameUniqueMap: [0] });
  expect(await send({ ...chunk, chunkId: 1, frames: [frame, { ...frame, frameIndex: 5 }] }))
    .toMatchObject({ type: 'png-chunk-done', paintedFrames: 1, frameIndices: [4, 5], frameUniqueMap: [0, 0] });
});

it.each([[640, 640, 641], [640, 641, 640], [640, 640.0004, 641]])(
  'keeps exact direct-paint camera inputs and submits the original picture order (%s→%s→%s)',
  async (first, second, third) => {
    vi.resetModules();
    let painted = 0, tick = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => tick);
    const submitted: { mark: number; timestamp: number }[] = [];
    const scope = {
      postMessage: noop as (value: unknown) => void,
      onmessage: noop as (event: { data: DirectBatchWorkerInMessage }) => void,
    };
    vi.stubGlobal('self', scope);
    vi.stubGlobal('OffscreenCanvas', class {
      mark = 0;
      getContext(kind: string) {
        return kind === '2d' ? { ...frameTarget().ctx, rect: noop, fillRect: noop,
          clearRect: () => { this.mark = ++painted; tick += 2; } } : null;
      }
    });
    vi.stubGlobal('createImageBitmap', async () => bitmap());
    vi.stubGlobal('VideoFrame', class {
      readonly mark: number;
      readonly timestamp: number;
      constructor(source: { mark: number }, init: { timestamp: number }) {
        this.mark = source.mark; this.timestamp = init.timestamp;
      }
      close() {}
    });
    vi.stubGlobal('VideoEncoder', class {
      state = 'configured'; encodeQueueSize = 0;
      constructor(private callbacks: VideoEncoderInit) {}
      configure() {}
      encode(frame: { mark: number; timestamp: number }, options: { keyFrame: boolean }) {
        submitted.push({ mark: frame.mark, timestamp: frame.timestamp });
        tick += 3;
        // An unsupported AVC decoder configuration forces the normal frame
        // submission path rather than manufacturing P-Skip chunks.
        this.callbacks.output({
          timestamp: frame.timestamp, byteLength: 1,
          type: options.keyFrame ? 'key' : 'delta',
          copyTo: (dest: Uint8Array) => { dest[0] = frame.mark; },
        } as unknown as EncodedVideoChunk, { decoderConfig: { codec: 'avc1', description: new Uint8Array([0]) } });
      }
      async flush() { tick += 5; }
      close() { this.state = 'closed'; }
    });
    await import('../../src/export-renderer/direct-batch.worker');
    const send = (data: DirectBatchWorkerInMessage) => new Promise(resolve => {
      scope.postMessage = resolve;
      scope.onmessage({ data });
    });
    const project = buildProject(), jobId = crypto.randomUUID(), shot = project.shots[0]!;
    shot.layers = shot.layers.filter(layer => layer.id === IDS.layerAsset);
    shot.backgroundLayerId = null;
    const poses = [first, second, third, 650, first, second, third, 650];
    shot.camera = { mode: 'manual', keys: poses.map((centerX, index) => ({
      timeMs: Math.round(index * 1000 / 24), centerX, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'step',
    })) };
    expect(await send({ type: 'init', jobId, project, cameraMode: 'static',
      media: [{ assetId: IDS.assetBg, mimeType: 'image/png', bytes: new Uint8Array([1]) },
        { assetId: IDS.assetChar, mimeType: 'image/png', bytes: new Uint8Array([1]) }],
      encoderConfig: { codec: 'avc1.42001f', width: 1920, height: 1080, fps: 24, bitrateKbps: 100,
        hardwareAcceleration: 'prefer-software', hardwareAccelerated: false },
      renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1920, height: 1080 } })).toMatchObject({ type: 'ready' });
    const frames = [0, 41, 83].map((timeMs, frameIndex) => ({ frameIndex, timeMs, shotId: shot.id, shotLocalTimeMs: timeMs }));
    const result = await send({ type: 'encode-segment', jobId, segment: { segmentIndex: 0, frames } })
      .finally(() => clock.mockRestore());
    const distinct = new Set([first, second, third]).size;
    if ((result as { type: string }).type === "segment-failed") throw new Error(JSON.stringify(result));
    expect(result).toMatchObject({ type: 'segment-done', totalFrames: 3, paintedFrames: distinct,
      chunkRepeatCounts: [1, 1, 1] });
    const retry = first === second;
    expect(painted).toBe(distinct * (retry ? 2 : 1));
    expect(submitted).toHaveLength(retry ? 5 : 3);
    expect(result).toMatchObject({
      paintMs: painted * 2, encodeMs: submitted.length * 3 + (retry ? 10 : 5),
      ...(retry && { discardedPass: { paintedFrames: 2, paintMs: 4, encodeMs: 11 } }),
    });
    if (!retry) expect(result).not.toHaveProperty('discardedPass');
    const final = submitted.slice(-3);
    expect(final.map(frame => frame.timestamp)).toEqual(retry ? [83_333, 125_000, 166_667] : [0, 41_667, 83_333]);
    expect(final[0]!.mark === final[1]!.mark).toBe(first === second);
    expect(final[0]!.mark === final[2]!.mark).toBe(first === third);
    expect(final[1]!.mark === final[2]!.mark).toBe(second === third);
    if (distinct === 3) {
      // No background: all four 1080p snapshots fit the existing byte budget.
      const cycle = shot.camera.keys.map(({ timeMs }, frameIndex) =>
        ({ frameIndex, timeMs, shotId: shot.id, shotLocalTimeMs: timeMs }));
      expect(await send({ type: 'encode-segment', jobId, segment: { segmentIndex: 1, frames: cycle } }))
        .toMatchObject({ type: 'segment-done', totalFrames: 8, paintedFrames: 4 });
    }
  });

it('continues a frozen delivery only on the workers that acknowledged its preceding batch', async () => {
  const { DirectBatchCoordinator } = await import('../../src/export-renderer/direct-batch-coordinator');
  vi.stubGlobal('VideoEncoder', { isConfigSupported: async () => ({ supported: true }) });
  vi.stubGlobal('VideoFrame', class {});
  vi.stubGlobal('OffscreenCanvas', class {});
  let inits = 0;
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void;
    terminate() {}
    postMessage(message: DirectBatchWorkerInMessage) {
      const { jobId } = message;
      if (message.type === 'init') {
        inits++;
        this.onmessage?.({ data: { type: 'ready', jobId } });
      } else if (message.type === 'encode-segment') {
        this.onmessage?.({ data: { type: 'segment-done', jobId, segmentIndex: message.segment.segmentIndex,
          paintMs: 8, encodeMs: 25, discardedPass: { paintedFrames: 2, paintMs: 4, encodeMs: 11 } } });
      } else if ('chunkId' in message) {
        this.onmessage?.({ data: { type: 'png-chunk-done', jobId, chunkId: message.chunkId,
          frameIndices: [0], frameUniqueMap: [0], uniquePngs: new Uint8Array(16),
          uniquePngSizes: [16], paintedFrames: 1, paintMs: 1, encodeMs: 1 } });
      }
    }
  });
  const pool = new DirectBatchCoordinator();
  const batch = { jobId: crypto.randomUUID(), project: buildProject(), cameraMode: 'static' as const,
    media: [], renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION };
  const frames = [{ frameIndex: 0, timeMs: 0, shotId: IDS.shot, shotLocalTimeMs: 0 }];
  const run = async (previousRequestId?: string) => {
    const result = await pool.encodeBatch({ ...batch, requestId: crypto.randomUUID(), previousRequestId,
      bitrateKbps: 4800, segments: [{ segmentIndex: 0, frames }] });
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ paintMs: 8, encodeMs: 25,
      segments: [{ discardedPass: { paintedFrames: 2, paintMs: 4, encodeMs: 11 } }] });
    return result.requestId;
  };
  try {
    const first = await run();
    const next = await run(first);
    expect(inits).toBe(1);
    await pool.encodePngBatch({ ...batch, jobId: crypto.randomUUID(), requestId: crypto.randomUUID(), frames });
    await run(next);
    expect(inits).toBe(3);
    const resumed = await run(first); // obsolete acknowledgement
    expect(inits).toBe(4);
    batch.jobId = crypto.randomUUID();
    await run(resumed);
    expect(inits).toBe(5);
  } finally { pool.dispose(); }
});

it('retains only acknowledged, byte-identical PNG media on the same worker', async () => {
  const { DirectBatchCoordinator } = await import('../../src/export-renderer/direct-batch-coordinator');
  const inits: { sent: number[]; kept: string[] }[] = [];
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void;
    terminate() {}
    postMessage(message: { type: string; jobId: string; chunkId: number; media: { bytes: Uint8Array }[]; retainIds?: string[] }) {
      const { jobId, chunkId } = message;
      if (message.type === 'init') {
        inits.push({ sent: message.media.map(entry => entry.bytes[0]!), kept: message.retainIds ?? [] });
        this.onmessage?.({ data: { type: 'ready', jobId } });
      } else this.onmessage?.({ data: { type: 'png-chunk-done', jobId, chunkId, frameIndices: [0], frameUniqueMap: [0],
        uniquePngs: new Uint8Array(16), uniquePngSizes: [16], paintedFrames: 1, paintMs: 1, encodeMs: 1 } });
    }
  });
  const project = buildProject(), pool = new DirectBatchCoordinator();
  let bytes = new Uint8Array([1]);
  const capture = (jobId = crypto.randomUUID()) => pool.encodePngBatch({
    requestId: crypto.randomUUID(), jobId, project, cameraMode: 'static',
    renderSettings: { width: 128, height: 128, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
    media: [{ assetId: IDS.assetBg, mimeType: 'image/png', bytes }],
    frames: [{ frameIndex: 0, timeMs: 0, shotId: project.shots[0]!.id, shotLocalTimeMs: 0 }],
  });
  try {
    await capture();
    await capture();
    bytes[0] = 2;
    await capture();
    pool.dispose();
    await capture();
    expect(inits).toEqual([{ sent: [1], kept: [] }, { sent: [], kept: [IDS.assetBg] },
      { sent: [2], kept: [] }, { sent: [2], kept: [] }]);
    const job = crypto.randomUUID();
    bytes = new Uint8Array(8 * 1024 * 1024 + 1);
    await capture(job);
    await capture(job);
    bytes[bytes.length - 1] = 3;
    await capture(job);
    await capture();
    expect(inits.slice(4)).toEqual([{ sent: [0], kept: [] }, { sent: [], kept: [IDS.assetBg] },
      { sent: [0], kept: [] }, { sent: [0], kept: [] }]);
  } finally { pool.dispose(); }
});

it('sends only offsets for a PNG repair tied to the resident worker request', async () => {
  const { DirectBatchCoordinator } = await import('../../src/export-renderer/direct-batch-coordinator');
  const sent: DirectBatchWorkerInMessage[] = [];
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void;
    terminate() {}
    postMessage(message: DirectBatchWorkerInMessage) {
      sent.push(message);
      const { jobId } = message;
      if (message.type === 'init') {
        this.onmessage?.({ data: { type: 'ready', jobId } });
      } else if ('chunkId' in message) {
        this.onmessage?.({ data: { type: 'png-chunk-done', jobId, chunkId: message.chunkId,
          frameIndices: [0], frameUniqueMap: [0], uniquePngs: new Uint8Array(16),
          uniquePngSizes: [16], paintedFrames: 1, paintMs: 1, encodeMs: 1 } });
      }
    }
  });
  const project = buildProject(), pool = new DirectBatchCoordinator();
  const layer = project.shots[0]!.layers[1]!;
  layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }] }] };
  const frames = [{ frameIndex: 0, timeMs: 0, shotId: IDS.shot, shotLocalTimeMs: 0 }];
  const requestId = crypto.randomUUID();
  try {
    expect((await pool.encodePngBatch({
      jobId: crypto.randomUUID(), requestId, project, cameraMode: 'static', frames,
      renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      media: [{ assetId: IDS.assetBg, mimeType: 'image/png', bytes: new Uint8Array([1]) }],
    })).ok).toBe(true);
    const update = { jobId: crypto.randomUUID(), requestId: crypto.randomUUID(),
      previousRequestId: requestId, offsets: [580], frames };
    expect((await pool.encodePngBatch(update)).ok).toBe(true);
    const repair = sent.at(-1);
    expect(repair).not.toHaveProperty('project');
    expect(repair).not.toHaveProperty('media');
    expect(repair).toMatchObject(update);
    expect(sent[0]).toMatchObject({ type: 'init', requestId });
    expect((await pool.encodePngBatch({ ...update, jobId: crypto.randomUUID() })).ok).toBe(false);
  } finally { pool.dispose(); }
});

describe('DirectStagePainter media ownership', () => {
  it('includes a newly decoded part in the next translucent composite without reloading the first one', () => {
    const { model, assetId } = singleImageModel();
    const layer = model.layers[0]!;
    const part = layer.parts[0]!;
    const face = { ...part, id: 'face', asset: { ...part.asset, id: IDS.assetChar } };
    const frame = { ...model, layers: [{ ...layer, render: { ...layer.render, opacity: 0.5 }, parts: [part, face] }] };
    const local = frameTarget();
    vi.stubGlobal('OffscreenCanvas', class {
      getContext(id: string) { return id === '2d' ? local.ctx : null; }
    });
    const painter = new DirectStagePainter();
    const { canvas } = frameTarget();
    const bodyImage = bitmap() as unknown as ImageBitmap;
    const faceImage = bitmap() as unknown as ImageBitmap;
    const images = new Map([[assetId, bodyImage]]);
    painter.syncBorrowedAssets(images);
    painter.paintFrame(canvas, frame);
    images.set(IDS.assetChar, faceImage);
    painter.syncBorrowedAssets(images);
    painter.paintFrame(canvas, frame);
    expect(local.drawImage.mock.calls.map(([source]) => source)).toContain(faceImage);
    painter.dispose();
  });

  it('rasterizes a native FLA frame before creating the direct-export bitmap and releases its temporary URL', async () => {
    const { model, assetId } = singleImageModel();
    const { canvas, drawImage } = frameTarget();
    const output = bitmap();
    const surface = frameTarget();
    const raster = { getContext: () => surface.ctx, width: 0, height: 0 };
    const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:raster');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const decode = vi.fn(async (source: unknown) => {
      if (source !== raster) throw Error('The source image could not be decoded.');
      return output;
    });
    vi.stubGlobal('fetch', async () => new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } }));
    vi.stubGlobal('Image', class {
      naturalWidth = 96;
      naturalHeight = 171;
      onload?: () => void;
      set src(value: string) { if (value === 'blob:raster') this.onload?.(); }
    });
    vi.stubGlobal('document', { createElement: () => raster });
    vi.stubGlobal('createImageBitmap', decode);
    const painter = new DirectStagePainter();
    try {
      await painter.loadMediaUrls({ [assetId]: 'blob:frame' });
      await painter.loadMediaUrls({ [assetId]: 'blob:frame' });
      expect(decode).toHaveBeenCalledOnce();
      expect(surface.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 96, 171);
      expect(revoke).toHaveBeenCalledWith('blob:raster');
      painter.paintFrame(canvas, model);
      expect(drawImage.mock.lastCall?.[0]).toBe(output);
    } finally {
      painter.dispose();
      url.mockRestore();
      revoke.mockRestore();
    }
  });

  it('reuses an unchanged URL, then draws the replacement at the same ID and releases the old bitmap', async () => {
    const { model, assetId } = singleImageModel();
    const { canvas, drawImage } = frameTarget();
    const first = bitmap();
    const second = bitmap();
    vi.stubGlobal('fetch', async () => new Response('image'));
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second));
    const painter = new DirectStagePainter();
    await painter.loadMediaUrls({ [assetId]: 'blob:first' });
    await painter.loadMediaUrls({ [assetId]: 'blob:first' });
    painter.paintFrame(canvas, model);
    expect(drawImage.mock.lastCall?.[0]).toBe(first);
    await painter.loadMediaUrls({ [assetId]: 'blob:second' });
    painter.paintFrame(canvas, model);
    expect(drawImage.mock.lastCall?.[0]).toBe(second);
    expect(first.close).toHaveBeenCalledOnce();
    painter.dispose();
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it('closes a late decode without replacing the active job’s bitmap', async () => {
    const { model, assetId } = singleImageModel();
    const { canvas, drawImage } = frameTarget();
    const stale = bitmap();
    const active = bitmap();
    let finish!: (image: ImageBitmap) => void;
    const pending = new Promise<ImageBitmap>((resolve) => { finish = resolve; });
    vi.stubGlobal('fetch', async () => new Response('image'));
    vi.stubGlobal('createImageBitmap', vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(active));
    const painter = new DirectStagePainter();
    const oldJob = painter.loadMediaUrls({ [assetId]: 'blob:old' });
    await painter.loadMediaUrls({ [assetId]: 'blob:new' });
    finish(stale);
    await oldJob;
    painter.paintFrame(canvas, model);
    expect(drawImage.mock.lastCall?.[0]).toBe(active);
    expect(stale.close).toHaveBeenCalledOnce();
    painter.dispose();
  });

  it('replaces resubmitted worker bytes while retaining explicitly reused assets', async () => {
    const { model, assetId } = singleImageModel();
    const { canvas, drawImage } = frameTarget();
    const old = bitmap();
    const current = bitmap();
    const retained = bitmap();
    const painter = new DirectStagePainter();
    painter.setAssetBitmap('retained', retained);
    const keep = new Set(['retained']);
    const entry = (value: number) => ({ assetId, bytes: new Uint8Array([value]), mimeType: 'image/png' });
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(current));
    await painter.loadMediaEntries([entry(1)], keep);
    await painter.loadMediaEntries([entry(2)], keep);
    painter.paintFrame(canvas, model);
    expect(drawImage.mock.lastCall?.[0]).toBe(current);
    expect(old.close).toHaveBeenCalledOnce();
    expect(painter.hasAsset('retained')).toBe(true);
    painter.dispose();
    expect(retained.close).not.toHaveBeenCalled();
  });

  it('cannot restore a disposed painter from an outstanding worker decode', async () => {
    const painter = new DirectStagePainter();
    const stale = bitmap();
    vi.stubGlobal('createImageBitmap', async () => stale);
    const pending = painter.loadMediaEntries([{ assetId: 'a', bytes: new Uint8Array([1]), mimeType: 'image/png' }]);
    painter.dispose();
    await pending;
    expect(painter.hasAsset('a')).toBe(false);
    expect(stale.close).toHaveBeenCalledOnce();
  });
});

function warpedFrame() {
  const { model, assetId } = singleImageModel();
  const layer = model.layers[0]!;
  const corners = [{ x: 0, y: 0 }, { x: 80, y: 0 }, { x: 80, y: 40 }, { x: 0, y: 40 }];
  const uv = [...corners, { x: 40, y: 20 }];
  layer.parts[0] = {
    ...layer.parts[0]!,
    bitmapSkin: {
      rect: { x: 0, y: 0, width: 100, height: 50 }, columns: 2, rows: 2,
      restVertices: uv, uvPerVertex: uv, flippedTriangleCount: 0, seamOverlap: 0,
      vertices: [...corners, { x: 32, y: 24 }],
      triangles: [[0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4]],
    },
  };
  const scratch = frameTarget();
  const uploads: Float32Array[] = [];
  const gl = {
    getExtension: () => null, getParameter: () => 'Test GPU',
    createShader: () => ({}), shaderSource: noop, compileShader: noop, getShaderParameter: () => true,
    deleteShader: noop, createProgram: () => ({}), attachShader: noop, linkProgram: noop,
    getProgramParameter: () => true, getAttribLocation: () => 0, createBuffer: () => ({}),
    createTexture: () => ({}), bindTexture: noop, pixelStorei: noop, texParameteri: noop, texImage2D: noop,
    viewport: noop, clearColor: noop, clear: noop, useProgram: noop, bindBuffer: noop,
    bufferData: (_target: number, data: ArrayBufferView) => { if (data instanceof Float32Array) uploads.push(data); },
    enableVertexAttribArray: noop, vertexAttribPointer: noop, drawElements: vi.fn(),
    NO_ERROR: 0, getError: () => 0, isContextLost: () => false,
    deleteBuffer: noop, deleteProgram: noop, deleteTexture: noop,
  };
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) {}
    getContext(kind: string) { return kind === 'webgl2' ? gl : scratch.ctx; }
  });
  const painter = new DirectStagePainter();
  const image = bitmap();
  painter.setAssetBitmap(assetId, image);
  const target = frameTarget();
  const paint = () => painter.paintFrame(target.canvas, model);
  return { gl, paint, uploads, scratch, target, image, painter };
}

describe('DirectStagePainter PinWarp', () => {
  it('samples the corners and center in source bitmap units even when the mesh bounds differ', () => {
    const { paint, gl, uploads, painter } = warpedFrame();
    paint();
    expect(gl.drawElements).toHaveBeenCalledOnce();
    expect(uploads).toContainEqual(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1, 0.5, 0.5]));
    painter.dispose();
  });

  it.each(['lost context', 'GL error', 'draw exception', 'blit exception'])(
    'repaints the same frame with Canvas2D after a %s on a cached texture',
    (failure) => {
      const { paint, gl, scratch, target, image, painter } = warpedFrame();
      paint();
      const gpuCanvas = target.drawImage.mock.lastCall?.[0];
      expect(gl.drawElements).toHaveBeenCalledOnce();
      expect(scratch.drawImage).not.toHaveBeenCalled();
      if (failure === 'lost context') gl.drawElements.mockImplementationOnce(() => { gl.isContextLost = () => true; });
      if (failure === 'GL error') gl.getError = () => 0x0502;
      if (failure === 'draw exception') gl.drawElements.mockImplementationOnce(() => { throw new Error('draw'); });
      if (failure === 'blit exception') target.drawImage.mockImplementationOnce(() => { throw new Error('blit'); });
      paint();
      expect(scratch.drawImage.mock.lastCall?.[0]).toBe(image);
      expect(target.drawImage.mock.lastCall?.[0]).not.toBe(gpuCanvas);
      painter.dispose();
    },
  );
});

it('retries an incompatible encoded hold as ordinary CFR within that GOP, without disabling a compatible shorter hold', async () => {
  vi.resetModules();
  const submitted: number[][] = [];
  let changeDecoderConfig = false;
  const scope = { postMessage: noop as (value: unknown) => void,
    onmessage: noop as (event: { data: DirectBatchWorkerInMessage }) => void };
  vi.stubGlobal('self', scope);
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() { return { ...frameTarget().ctx, rect: noop, fillRect: noop }; }
  });
  vi.stubGlobal('VideoFrame', class {
    readonly timestamp: number;
    constructor(_source: unknown, init: { timestamp: number }) { this.timestamp = init.timestamp; }
    close() {}
  });
  // Protocol fixture from the H.264 POC=0 compatibility regression: the avcC
  // admits CAVLC P-Skip, but only three non-reference skips per held picture.
  // This is not a real encoder or a claim of physical hardware acceleration.
  const avcC = Uint8Array.from([1, 66, 0, 30, 0xff, 0xe1, 0, 7,
    0x67, 66, 0, 30, 0xf4, 0x4a, 0x20, 1, 0, 4, 0x68, 0xce, 0x3c, 0x80]);
  const fakeIdr = Uint8Array.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x00]);
  vi.stubGlobal('VideoEncoder', class {
    state = 'configured'; encodeQueueSize = 0;
    private readonly timestamps: number[] = [];
    constructor(private callbacks: VideoEncoderInit) { submitted.push(this.timestamps); }
    configure() {}
    encode(frame: { timestamp: number }, options: { keyFrame: boolean }) {
      this.timestamps.push(frame.timestamp);
      const description = new Uint8Array(avcC);
      if (changeDecoderConfig && !options.keyFrame) {
        description[3] = 31; description[11] = 31;
      }
      this.callbacks.output({ timestamp: frame.timestamp, byteLength: fakeIdr.length,
        type: options.keyFrame ? 'key' : 'delta', copyTo: (dest: Uint8Array) => dest.set(fakeIdr),
      } as unknown as EncodedVideoChunk, this.timestamps.length === 1 || changeDecoderConfig
        ? { decoderConfig: { codec: 'avc1', description } } : undefined);
    }
    async flush() {}
    close() { this.state = 'closed'; }
  });
  await import('../../src/export-renderer/direct-batch.worker');
  const send = (data: DirectBatchWorkerInMessage) => new Promise(resolve => {
    scope.postMessage = resolve;
    scope.onmessage({ data });
  });
  const project = buildProject(), jobId = crypto.randomUUID(), shot = project.shots[0]!;
  shot.layers = [];
  shot.backgroundLayerId = null;
  shot.dialogues = [];
  expect(await send({ type: 'init', jobId, project, cameraMode: 'static', media: [],
    encoderConfig: { codec: 'avc1.42001e', width: 32, height: 32, fps: 24, bitrateKbps: 100,
      hardwareAcceleration: 'prefer-software', hardwareAccelerated: false },
    renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 32, height: 32 },
  })).toMatchObject({ type: 'ready' });
  const frames = (count: number) => Array.from({ length: count }, (_, frameIndex) => ({
    frameIndex, timeMs: 0, shotId: shot.id, shotLocalTimeMs: 0,
  }));
  const long = await send({ type: 'encode-segment', jobId, segment: { segmentIndex: 0, frames: frames(5) } });
  expect(long).toMatchObject({ type: 'segment-done', totalFrames: 5, pskipSupported: false,
    backpressureMs: expect.any(Number), conversionMs: expect.any(Number), flushMs: expect.any(Number),
    chunkRepeatCounts: [1, 1, 1, 1, 1], paintedFrames: 1, discardedPass: { paintedFrames: 1 } });
  expect(submitted).toEqual([[0, 41667, 83333, 125000, 166667, 208333]]);
  expect(long).toMatchObject({ encoderStarts: 1 });
  const short = await send({ type: 'encode-segment', jobId, segment: { segmentIndex: 1, frames: frames(4) } });
  expect(short).toMatchObject({ type: 'segment-done', totalFrames: 4, pskipSupported: true, chunkRepeatCounts: [4], paintedFrames: 0, carried: true });
  expect(short).not.toHaveProperty('discardedPass');
  expect(submitted).toEqual([[0, 41667, 83333, 125000, 166667, 208333, 250000]]);
  expect(short).toMatchObject({ encoderStarts: 0, avcC });

  // Even an ordinary CFR retry is unsafe when later access units advertise
  // a different decoder configuration; don't publish a mixed-description GOP.
  changeDecoderConfig = true;
  expect(await send({ type: 'encode-segment', jobId, segment: { segmentIndex: 2, frames: frames(5) } }))
    .toMatchObject({ type: 'segment-failed', fallbackReason: 'decoder-config-changed' });
});


it('keeps an exclusive dialogue surface and repaints both old and new hand positions under foreground art', () => {
  const { model, assetId } = singleImageModel();
  const base = model.layers[0]!;
  const painter = new DirectStagePainter(true);
  painter.setAssetBitmap(assetId, bitmap() as unknown as ImageBitmap);
  const { canvas, ctx } = frameTarget();
  const rect = vi.fn();
  let matrix = { a: 1, d: 1, b: 0, c: 0, e: 0, f: 0 };
  const stack: typeof matrix[] = [];
  Object.assign(ctx, { rect, getTransform: () => matrix,
    setTransform: (a: number,b: number,c: number,d: number,e: number,f: number) => { matrix = {a,b,c,d,e,f}; },
    save: () => stack.push({ ...matrix }), restore: () => { matrix = stack.pop()!; },
    translate: (x: number,y: number) => { matrix.e += x * matrix.a; matrix.f += y * matrix.d; },
    scale: (x: number,y: number) => { matrix.a *= x; matrix.d *= y; } });
  const actor = { ...base, render: { ...base.render, x: 400, y: 50, rotationDeg: 0, opacity: 1, scaleX: -1, scaleY: 1 },
    parts: [0, 20, 40, 60, 80].map((x, i) => ({ ...base.parts[0]!, id: String(i), characterPartId: String(i),
      render: { ...base.parts[0]!.render, width: 20, height: 20, x, y: 0, offsetX: 0, offsetY: 0,
        scaleX: 1, scaleY: 1, rotationDeg: 0 } })) };
  const shot = { ...model, layers: [actor] };
  painter.paintFrame(canvas, shot);
  actor.parts[2]!.render.x = 70;
  painter.paintFrame(canvas, shot);
  expect(rect).toHaveBeenCalledWith(308, 48, 54, 24);
  const reset = vi.fn();
  Object.defineProperty(canvas, 'width', { get: () => model.width, set: reset });
  actor.parts[2]!.render.x = 85;
  ctx.drawImage.mockImplementationOnce(() => { throw new Error('decode failed'); });
  expect(() => painter.paintFrame(canvas, shot)).toThrow('decode failed');
  expect(reset).toHaveBeenCalledWith(model.width);
  rect.mockClear();
  painter.paintFrame(canvas, shot);
  expect(rect).not.toHaveBeenCalled();
  rect.mockClear();
  painter.setAssetBitmap(assetId, bitmap() as unknown as ImageBitmap);
  painter.paintFrame(canvas, shot);
  expect(rect).not.toHaveBeenCalled();
  painter.dispose();
});
