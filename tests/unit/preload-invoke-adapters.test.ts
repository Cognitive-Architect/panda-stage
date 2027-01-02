import { describe, expect, it, vi } from 'vitest';

const preloadMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  exposed: {} as Record<string, unknown>,
  pathForFile: vi.fn((file: { name: string }) => `C:\\drop\\${file.name}`),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => {
      preloadMocks.exposed[key] = api;
    },
  },
  ipcRenderer: {
    invoke: preloadMocks.invoke,
    send: preloadMocks.send,
    on: preloadMocks.on,
    removeListener: preloadMocks.removeListener,
  },
  webUtils: {
    getPathForFile: preloadMocks.pathForFile,
  },
}));

import { AssetImportProjectRequestSchema } from '../../src/shared/asset-import-api';
import { ExportPreparationRequestSchema } from '../../src/shared/export-preparation-types';
import { ProjectSchema, migrateProject, type Project } from '../../src/domain';
import exampleProject from '../../demo-project/project-v1.example.json';

const project = migrateProject(exampleProject as never) as Project;
const validProject = ProjectSchema.parse(project);

import { createWindowAPI } from '../../src/renderer/window-api';
import type { WindowPort } from '../../src/shared/ipc/window-port';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
await import('../../src/preload/index');

const pandaStage = createWindowAPI(preloadMocks.exposed.pandaStagePort as WindowPort) as unknown as {
  assets: {
    importDropped: (
      request: unknown,
      files: readonly { name: string; type: string }[],
    ) => Promise<unknown>;
  };
  exportPreparation: {
    prepare: (request: unknown) => Promise<unknown>;
  };
};

const projectRequest = {
  projectRoot: 'C:\\demo.pandastage',
  project: validProject,
  baseRevision: 3,
};

const preparationRequest = {
  selectionId: '00000000-0000-4000-8000-000000000001',
  attemptId: '00000000-0000-4000-8000-000000000002',
  projectRoot: 'C:\\demo.pandastage',
  projectId: validProject.id,
  openInstanceId: 7,
  revision: 3,
  dirty: false,
  cameraMode: 'static',
  project: validProject,
};

describe('preload adapters validate a request once per trust boundary', () => {
  it('never transports event objects, MessagePorts or the return value of removeListener', () => {
    const port = preloadMocks.exposed.pandaStagePort as WindowPort;
    const listener = vi.fn();
    const stop = port.listen[IPC_CHANNELS.NATIVE_CLOSE_SYNC_REQUEST](listener);
    const [channel, handle] = preloadMocks.on.mock.calls.at(-1)!;
    const native = { ports: [{}], sender: {} };
    const payload = { requestId: 'request' };
    handle(native, payload, { extra: true });
    expect(listener).toHaveBeenCalledExactlyOnceWith(payload);
    preloadMocks.removeListener.mockReturnValueOnce(native);
    expect(stop()).toBeUndefined();
    expect(preloadMocks.removeListener).toHaveBeenCalledWith(channel, handle);
  });

  it('rejects injected candidates before resolving a native file path', async () => {
    const port = preloadMocks.exposed.pandaStagePort as WindowPort;
    preloadMocks.invoke.mockClear();
    preloadMocks.pathForFile.mockClear();
    await expect(port.importDropped({ ...projectRequest, candidates: [{ sourcePath: 'injected' }] },
      [{ name: 'pose.png', type: 'image/png' } as File])).rejects.toThrow();
    expect(preloadMocks.pathForFile).not.toHaveBeenCalled();
    expect(preloadMocks.invoke).not.toHaveBeenCalled();
  });

  it('sends exact RGBA or packed RGB pixels from a canvas and rejects conflicting bytes or invalid dimensions before readback', async () => {
    await import('../../src/preload/hidden');
    const hidden = preloadMocks.exposed.pandaStageHidden as { frameReady: (payload: unknown) => void };
    const data = new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
    const getImageData = vi.fn(() => ({ data: data.slice() }));
    class Canvas {
      constructor(readonly width = 2, readonly height = 2) {}
      getContext() { return { getImageData }; }
    }
    vi.stubGlobal('HTMLCanvasElement', Canvas);
    try {
      preloadMocks.send.mockClear();
      const frame = {
        jobId: preparationRequest.attemptId, rgbaAttemptId: preparationRequest.selectionId,
        shotId: validProject.shots[0]!.id, shotLocalTimeMs: 0, frameIndex: 0, timeMs: 0, width: 2, height: 2,
      };
      const rgbaCanvas = new Canvas();
      expect(() => hidden.frameReady({ ...frame, rgbOffset: 0, rgbBytes: new Uint8Array(1) })).toThrow();
      expect(() => hidden.frameReady({ ...frame, rgbaCanvas, rgbOffset: 0 })).toThrow();
      expect(() => hidden.frameReady({ ...frame, rgbaCanvas, rgbBytes: new Uint8Array(12) })).toThrow();
      expect(() => hidden.frameReady({ ...frame, rgbaCanvas, rgbaBytes: new Uint8Array(16) })).toThrow();
      expect(() => hidden.frameReady({ ...frame, rgbaCanvas: new Canvas(4, 2) })).toThrow();
      expect(() => hidden.frameReady({ ...frame, width: 4096, height: 4096, rgbaCanvas: new Canvas(4096, 4096) })).toThrow();
      expect(getImageData).not.toHaveBeenCalled();
      expect(preloadMocks.send).not.toHaveBeenCalled();

      hidden.frameReady({ ...frame, rgbaCanvas });
      expect(getImageData).toHaveBeenCalledWith(0, 0, 2, 2);
      expect(preloadMocks.send).toHaveBeenCalledExactlyOnceWith('export:frame-ready', { ...frame, rgbaBytes: new Uint8Array(data) });

      data[3] = 0;
      data[11] = 128;
      hidden.frameReady({ ...frame, rgbaCanvas, rgb24: true });
      expect(preloadMocks.send).toHaveBeenLastCalledWith('export:frame-ready', {
        ...frame, rgbBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
      });
      expect(getImageData).toHaveBeenCalledTimes(2);

      const close = vi.fn();
      const copyTo = vi.fn(async (output: Uint8Array) => {
        output.set([3, 2, 1, 255, 6, 5, 4, 255, 9, 8, 7, 255, 12, 11, 10, 255]);
      });
      vi.stubGlobal('VideoFrame', class { format = 'BGRA'; copyTo = copyTo; close = close; });
      await hidden.frameReady({ ...frame, rgbaCanvas, rgb24: true });
      expect(getImageData).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
      expect(preloadMocks.send).toHaveBeenLastCalledWith('export:frame-ready', {
        ...frame, rgbBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
      });
      copyTo.mockRejectedValueOnce(new Error('readback unavailable'));
      await hidden.frameReady({ ...frame, rgbaCanvas, rgb24: true });
      expect(close).toHaveBeenCalledTimes(2);
      expect(getImageData).toHaveBeenCalledTimes(3);
      copyTo.mockImplementationOnce(async output => { output.fill(255); output[15] = 254; });
      await hidden.frameReady({ ...frame, rgbaCanvas, rgb24: true });
      expect(close).toHaveBeenCalledTimes(3);
      expect(getImageData).toHaveBeenCalledTimes(4);
      expect(preloadMocks.send).toHaveBeenLastCalledWith('export:frame-ready', {
        ...frame, rgbBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
      });

      // Two groups with high bits set exercise all three output words and the next group's offset.
      const wide = { ...frame, width: 4 };
      const native = Uint8Array.from({ length: 32 }, (_, i) => i % 4 === 3 ? 255 : (i * 73) % 256);
      for (const format of ['BGRA', 'RGBA']) {
        vi.stubGlobal('VideoFrame', class { format = format; copyTo = copyTo; close = close; });
        copyTo.mockImplementationOnce(async output => { output.set(native); });
        const expected = new Uint8Array(24);
        for (let i = 0; i < 8; i++) {
          const pixel = native.slice(i * 4, i * 4 + 3);
          expected.set(format === 'BGRA' ? pixel.reverse() : pixel, i * 3);
        }
        await hidden.frameReady({ ...wide, rgbaCanvas: new Canvas(4, 2), rgb24: true });
        expect(preloadMocks.send).toHaveBeenLastCalledWith('export:frame-ready', { ...wide, rgbBytes: expected });
      }
      expect(getImageData).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends packed RGB parts in order and falls back before sending on late transparency', async () => {
    await import('../../src/preload/hidden');
    const hidden = preloadMocks.exposed.pandaStageHidden as { frameReady: (payload: unknown) => Promise<number> };
    let width = 1280, height = 720;
    const frame = {
      jobId: preparationRequest.attemptId, rgbaAttemptId: preparationRequest.selectionId,
      shotId: validProject.shots[0]!.id, shotLocalTimeMs: 0, frameIndex: 0, timeMs: 0, width, height,
    };
    const read = vi.fn(() => ({ data: new Uint8ClampedArray(width * height * 4).fill(17) }));
    class Canvas {
      width = width;
      height = height;
      getContext() { return { getImageData: read }; }
    }
    let transparent = false;
    vi.stubGlobal('HTMLCanvasElement', Canvas);
    vi.stubGlobal('VideoFrame', class {
      format = 'BGRA';
      async copyTo(output: Uint8Array) {
        output.fill(255);
        for (let i = 0; i < height; i++) output[i * width * 4 + 2] = i & 255;
        if (transparent) output[output.length - 1] = 254;
      }
      close() {}
    });
    const sent: { rgbOffset?: number; rgbBytes: Uint8Array }[] = [];
    // Electron snapshots the output synchronously before the next capture.
    preloadMocks.send.mockImplementation((channel, payload) => {
      expect(channel).toBe('export:frame-ready');
      sent.push(structuredClone(payload));
    });
    try {
      const capture = () => hidden.frameReady({ ...frame, width, height, rgbaCanvas: new Canvas(), rgb24: true });
      await capture();
      expect(read).not.toHaveBeenCalled();
      expect(sent.length).toBeGreaterThan(1);
      let offset = 0;
      for (const part of sent) {
        expect(part.rgbOffset).toBe(offset);
        expect(part.rgbBytes[0]).toBe((offset / (width * 3)) & 255);
        expect(part.rgbBytes.buffer.byteLength).toBe(part.rgbBytes.length);
        offset += part.rgbBytes.length;
      }
      expect(offset).toBe(width * height * 3);

      transparent = true;
      sent.length = 0;
      await capture();
      expect(read).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(1);
      const full = sent.at(-1)!;
      expect(full.rgbOffset).toBeUndefined();
      expect(full.rgbBytes.length).toBe(width * height * 3);
      expect(full.rgbBytes[0]).toBe(17);

      // Repeated fallback must reuse the full-size IPC buffer.
      const fallback = preloadMocks.send.mock.calls.at(-1)![1] as { rgbBytes: Uint8Array };
      await capture();
      const next = preloadMocks.send.mock.calls.at(-1)![1] as { rgbBytes: Uint8Array };
      expect(next.rgbBytes.buffer === fallback.rgbBytes.buffer).toBe(true);
      expect(read).toHaveBeenCalledTimes(2);
      transparent = false;
      await capture();
      sent.length = 0;
      await capture();
      expect(sent.length).toBeGreaterThan(1);
      expect(sent[0]!.rgbBytes[0]).toBe(0);

      // A whole 640x480 frame is exactly one old 720p strip.
      width = 640;
      height = 480;
      sent.length = 0;
      await capture();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.rgbOffset).toBeUndefined();
      expect(sent[0]!.rgbBytes.length).toBe(width * height * 3);
    } finally {
      preloadMocks.send.mockReset();
      vi.unstubAllGlobals();
    }
  });

  it('validates the dropped-asset request exactly once and still builds paths in the preload', async () => {
    const droppedParse = vi.spyOn(AssetImportProjectRequestSchema, 'parse');
    preloadMocks.invoke.mockResolvedValueOnce({ ok: true, status: 'cancelled' });

    await pandaStage.assets.importDropped(projectRequest, [
      { name: 'pose.png', type: 'image/png' },
    ]);

    // The contract binding is the only place the dropped request (which embeds
    // the whole Project) is validated on this side of the boundary.
    expect(droppedParse).toHaveBeenCalledTimes(1);
    expect(preloadMocks.pathForFile).toHaveBeenCalledWith({ name: 'pose.png', type: 'image/png' });
    expect(preloadMocks.invoke).toHaveBeenCalledWith(
      'asset-import:dropped',
      expect.objectContaining({
        candidates: [{ sourcePath: 'C:\\drop\\pose.png', declaredMimeType: 'image/png' }],
      }),
    );
    droppedParse.mockRestore();
  });

  it('rejects an off-schema dropped candidate without invoking', async () => {
    preloadMocks.invoke.mockClear();
    preloadMocks.pathForFile.mockReturnValueOnce('');

    await expect(
      pandaStage.assets.importDropped(projectRequest, [{ name: 'pose.png', type: 'image/png' }]),
    ).rejects.toThrow();
    expect(preloadMocks.invoke).not.toHaveBeenCalled();
  });

  it('validates the preparation envelope once and sends the re-validated Project', async () => {
    const envelopeParse = vi.spyOn(ExportPreparationRequestSchema, 'parse');
    const projectParse = vi.spyOn(ProjectSchema, 'parse');
    preloadMocks.invoke.mockResolvedValueOnce({
      status: 'CANCELLED',
      attemptId: preparationRequest.attemptId,
    });

    await pandaStage.exportPreparation.prepare(preparationRequest);

    expect(envelopeParse).toHaveBeenCalledTimes(1);
    // The envelope keeps `project` opaque, so the nested Project check still
    // happens - once - and its parsed value is what reaches Main.
    expect(projectParse).toHaveBeenCalledTimes(1);
    const [, wireRequest] = preloadMocks.invoke.mock.calls.at(-1) as [string, { project: unknown }];
    expect(ProjectSchema.safeParse(wireRequest.project).success).toBe(true);
    envelopeParse.mockRestore();
    projectParse.mockRestore();
  });

  it('still validates the envelope before the nested Project', async () => {
    preloadMocks.invoke.mockClear();
    const projectParse = vi.spyOn(ProjectSchema, 'parse');

    await expect(
      pandaStage.exportPreparation.prepare({ ...preparationRequest, selectionId: 'not-a-uuid' }),
    ).rejects.toThrow();

    expect(projectParse).not.toHaveBeenCalled();
    expect(preloadMocks.invoke).not.toHaveBeenCalled();
    projectParse.mockRestore();
  });
});

it('rechecks a changed or malformed reply and carries a fresh token on an unchanged editor reopen', async () => {
  const { EditorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const { openForEditor } = await import('../../src/renderer/window-contracts');
  const api = createWindowAPI(preloadMocks.exposed.pandaStagePort as WindowPort);
  const projectRoot = projectRequest.projectRoot;
  const doc = { projectRoot, project: validProject, projectFilePath: projectRoot + '/project.json',
    sourceVersion: validProject.schemaVersion, migrated: false, openToken: crypto.randomUUID() };
  vi.stubGlobal('window', { pandaStage: api });
  try {
    preloadMocks.invoke.mockResolvedValueOnce({ ok: true, value: doc });
    const opened = await openForEditor(projectRoot);
    if (!opened.ok) throw Error();
    const store = new EditorProjectStore();
    store.open(projectRoot, opened.value.project);
    const current = store.getSnapshot()!.project;
    const token = crypto.randomUUID();
    preloadMocks.invoke.mockResolvedValueOnce({ ok: true, document: { ...doc, project: structuredClone(current), openToken: token } });
    store.clear();
    const runs = vi.spyOn(ProjectSchema._zod, 'run');
    const second = await api.recentProjects.open({ projectRoot, expectedProjectId: current.id });
    if (!second.ok) throw Error();
    expect(runs).not.toHaveBeenCalled();
    runs.mockRestore();
    expect(second.document.openToken).toBe(token);
    expect(second.document.project).not.toBe(current);
    expect(second.document.project).toEqual(current);
    current.name = 'mutated after close';
    expect(second.document.project.name).not.toBe(current.name);
    preloadMocks.invoke.mockResolvedValueOnce({ ok: true, value: { ...doc, project: { ...current, shots: 'invalid' } } });
    await expect(api.project.open({ projectRoot })).rejects.toThrow();
    preloadMocks.invoke.mockResolvedValueOnce({ ok: true, value: { ...doc, project: current, openToken: 'invalid' } });
    await expect(api.project.open({ projectRoot })).rejects.toThrow();
    preloadMocks.invoke.mockResolvedValueOnce({ ok: true, status: 'cancelled' });
    await expect(api.assets.choose({ projectRoot, project: current, baseRevision: 0 })).resolves.toEqual({ ok: true, status: 'cancelled' });
    await expect(api.assets.choose({ projectRoot, project: { ...current, id: 'bad' }, baseRevision: 0 })).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); }
});
