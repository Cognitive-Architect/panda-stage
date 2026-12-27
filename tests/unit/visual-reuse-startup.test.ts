import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startVisualReuse } from '../../src/main/services/visual-reuse-startup';
import { IdleRenderService } from '../../src/main/services/IdleRenderService';
import { ExportResourceResponseSchema } from '../../src/shared/export-resources';

afterEach(() => vi.unstubAllEnvs());

async function fixture(packaged = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'visual-start-'));
  const page = path.join(root, 'hidden.html');
  await writeFile(page, '<script src="./assets/hidden-abcdef12.js"></script>');
  const window = { visualCacheIdentity: 'canvas:png:0', invalidateVisualCache: vi.fn() };
  const gpu = vi.fn<() => Promise<unknown>>(async () => ({
    gpuDevice: [{ active: true, vendorId: 5140 }], auxAttributes: { glRenderer: 'ANGLE' },
  }));
  const app = {
    isPackaged: packaged, getPath: () => root, getGPUInfo: gpu, getGPUFeatureStatus: () => ({ rasterization: 'enabled' }),
    commandLine: { hasSwitch: () => false, getSwitchValue: () => '' }, getLocale: () => 'zh-CN',
  };
  return { root, page, window, gpu, start: () => startVisualReuse(app, window, page) };
}

const pendingGpu = {
  gpuDevice: [{ active: false, vendorId: 0, deviceId: 0 }],
  auxAttributes: { inProcessGpu: true, glImplementationParts: '(gl=none,angle=none)', skiaBackendType: 'None' },
};

it('skips idle preparation and prediction after GPU loss without mistaking an uninitialized GPU for permanent loss', async ({ onTestFinished }) => {
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  const f = await fixture(true);
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  f.gpu.mockResolvedValueOnce(pendingGpu);
  const reuse = f.start();
  await reuse.ready;
  const prepare = vi.fn(async (): Promise<never> => { throw Error('disabled route'); });
  const service = new IdleRenderService(prepare, () => true, undefined, undefined, undefined, reuse);
  const target = { root: f.root, projectId: 'mock', instanceId: 1, revision: 1 };
  const plan = { kind: 'schedule', scope: { kind: 'project' }, mode: 'full', hints: { followEditor: true } } as const;
  vi.useFakeTimers();
  try {
    expect(service.command(target, plan)).toMatchObject({ phase: 'waiting', prediction: { limit: 2 } });
    reuse.invalidate();
    service.rendererInvalidated();
    const skipped = { phase: 'skipped', result: { reason: 'gpu-lost' }, prediction: { limit: 0, pendingSlots: 0 } };
    const status = service.command(target, { kind: 'status' });
    expect(ExportResourceResponseSchema.parse({ kind: 'idle', data: status })).toMatchObject({ data: skipped });
    expect(service.command(target, plan)).toMatchObject(skipped);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(prepare).not.toHaveBeenCalled();
  } finally { service.stop(); vi.useRealTimers(); }
});

it('recovers the same packaged identity after Chromium initially reports an uninitialized GPU', async ({ onTestFinished }) => {
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  const f = await fixture(true);
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  f.gpu.mockResolvedValueOnce(pendingGpu);
  const early = f.start();
  await early.ready;
  expect(early.visualIntermediate?.active).toBe(false);
  expect(early.readVisualEpoch()).toBeUndefined();
  await early.retryAfterWindowLoad();
  const normal = f.start();
  await normal.retryAfterWindowLoad();
  expect(normal.visualIntermediate?.active).toBe(true);
  expect(early.visualIntermediate?.rendererIdentity).toBe(normal.visualIntermediate?.rendererIdentity);
  expect(early.readVisualEpoch()).toBe(normal.readVisualEpoch());
  expect(f.gpu).toHaveBeenCalledTimes(3);
});

it('recovers after the startup deadline without waiting on the original request', async ({ onTestFinished }) => {
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  const f = await fixture();
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  f.gpu.mockImplementationOnce(() => new Promise(() => {}));
  const reuse = f.start();
  await reuse.retryAfterWindowLoad();
  expect(reuse.readVisualEpoch()).toBeTruthy();
  expect(f.gpu).toHaveBeenCalledTimes(2);
});

it('bounds the retry and never persists an uninitialized or lost GPU', async ({ onTestFinished }) => {
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  const f = await fixture(true);
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  f.gpu.mockResolvedValue(pendingGpu);
  const unknown = f.start();
  await unknown.retryAfterWindowLoad();
  await unknown.retryAfterWindowLoad();
  expect(f.gpu).toHaveBeenCalledTimes(2);
  expect(unknown.visualIntermediate?.active).toBe(false);
  expect(unknown.readVisualEpoch()).toBeUndefined();

  const lost = f.start();
  await lost.ready;
  lost.invalidate();
  await lost.retryAfterWindowLoad();
  expect(f.gpu).toHaveBeenCalledTimes(3);
  expect(lost.visualIntermediate?.active).toBe(false);
});

it('accepts an initialized GL vendor even without a device vendor id', async ({ onTestFinished }) => {
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  const f = await fixture();
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  f.gpu.mockResolvedValue({ gpuDevice: [{ vendorId: 0 }], auxAttributes: { glVendor: 'Mesa' } });
  const reuse = f.start();
  await reuse.retryAfterWindowLoad();
  expect(reuse.readVisualEpoch()).toBeTruthy();
  expect(f.gpu).toHaveBeenCalledOnce();
});

it('retires the old window and frames when a static source build changes in place', async ({ onTestFinished }) => {
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  const f = await fixture();
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  const reuse = f.start();
  await reuse.ready;
  const first = reuse.readVisualEpoch();
  expect(first).toBeTruthy();
  await writeFile(f.page, '<script src="./assets/hidden-12345678.js"></script>');
  // A same-size rewrite can share the original timestamp on coarse filesystems.
  await utimes(f.page, 1, 1);
  expect(reuse.readVisualEpoch()).toBeUndefined();
  expect(f.window.invalidateVisualCache).toHaveBeenCalledOnce();
  await reuse.ready;
  const second = reuse.readVisualEpoch();
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);
  expect(reuse.readVisualEpoch()).toBe(second);
  await rm(f.page);
  expect(reuse.readVisualEpoch()).toBeUndefined();
  await writeFile(f.page, '<script src="./assets/hidden-87654321.js"></script>');
  expect(reuse.readVisualEpoch()).toBeUndefined();
  await reuse.ready;
  expect(reuse.readVisualEpoch()).toBeTruthy();
});

it('verifies static source previews without opening persistent export storage', async ({ onTestFinished }) => {
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  const f = await fixture();
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  const reuse = f.start();
  expect(reuse.visualIntermediate).toBeUndefined();
  expect(reuse.readVisualEpoch()).toBeUndefined();
  await reuse.ready;
  const epoch = reuse.readVisualEpoch();
  expect(epoch).toBeTruthy();
  expect(reuse.readVisualEpoch()).toBe(epoch);
  f.window.visualCacheIdentity += ':changed';
  expect(reuse.readVisualEpoch()).not.toBe(epoch);
  reuse.invalidate();
  expect(reuse.readVisualEpoch()).toBeUndefined();
});

it('keeps hot reload, unknown GPUs and late probes after GPU loss out of reuse', async ({ onTestFinished }) => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  onTestFinished(() => { log.mockRestore(); });
  const f = await fixture(true);
  onTestFinished(() => rm(f.root, { recursive: true, force: true }));
  vi.stubEnv('VITE_DEV_SERVER_URL', 'http://localhost:5173');
  const hot = f.start();
  await hot.ready;
  expect(hot.visualIntermediate).toBeUndefined();
  expect(hot.readVisualEpoch()).toBeUndefined();
  expect(log).toHaveBeenLastCalledWith('[preview-reuse]', 'packaged', 'dev-server');
  expect(f.gpu).not.toHaveBeenCalled();
  vi.stubEnv('VITE_DEV_SERVER_URL', '');
  f.gpu.mockRejectedValueOnce(Error('unavailable'));
  const unknown = f.start();
  await unknown.ready;
  expect(unknown.readVisualEpoch()).toBeUndefined();
  expect(log).toHaveBeenLastCalledWith('[preview-reuse]', 'packaged', 'renderer-probe-failed');
  const lost = f.start();
  lost.invalidate();
  await lost.ready;
  expect(lost.readVisualEpoch()).toBeUndefined();
  expect(log).toHaveBeenLastCalledWith('[preview-reuse]', 'packaged', 'gpu-lost');
  expect(lost.visualIntermediate?.active).toBe(false);
});
