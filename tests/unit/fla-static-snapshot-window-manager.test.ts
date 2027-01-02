/**
 * V2-R1 Static Snapshot — production rasterizer (WindowManager) tests.
 *
 * Issue #289 Corrective A/C/E/F. Exercises the real WindowManager with a
 * fake BrowserWindow factory so we can prove:
 *  - the same requestId reaches the renderer IPC payload (no replacement
 *    UUID between RenderSession and the hidden renderer);
 *  - cancel() physically destroys the hidden window (real stop, not only a
 *    logical promise rejection);
 *  - actual raster concurrency is bounded to 1 (a new request tears down
 *    the prior in-flight window);
 *  - a late RESULT/ERROR for a cancelled request is ignored;
 *  - renderer crash / window teardown clears pending jobs immediately.
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';

import {
  FlaStaticSnapshotWindowManager,
  type FlaStaticSnapshotWindowFactory,
} from '../../src/main/services/fla-static-snapshot-window-manager';

class FakeWebContents extends EventEmitter {
  readonly id: number;
  readonly session = {
    webRequest: { onBeforeRequest: vi.fn() },
  };
  readonly send = vi.fn();
  readonly opened: string[] = [];

  constructor(id: number) {
    super();
    this.id = id;
  }

  setWindowOpenHandler(): void {}
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents: FakeWebContents;
  private destroyed = false;
  public createdOptions: BrowserWindowConstructorOptions | null = null;

  constructor(id: number) {
    super();
    this.webContents = new FakeWebContents(id);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  async loadURL(): Promise<void> {}
  async loadFile(): Promise<void> {}

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('closed');
  }
}

const fakeState: { instances: FakeBrowserWindow[]; nextId: number } = {
  instances: [],
  nextId: 100,
};

const windowFactory: FlaStaticSnapshotWindowFactory = {
  create: (options: BrowserWindowConstructorOptions) => {
    const window = new FakeBrowserWindow(fakeState.nextId);
    fakeState.nextId += 1;
    window.createdOptions = options;
    fakeState.instances.push(window);
    return window as unknown as BrowserWindow;
  },
};

function reset(): void {
  fakeState.instances = [];
  fakeState.nextId = 100;
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>';
const REQUEST_A = '27000000-0000-4000-8000-0000000000a1';
const REQUEST_B = '27000000-0000-4000-8000-0000000000a2';

function manager(): FlaStaticSnapshotWindowManager {
  return new FlaStaticSnapshotWindowManager(
    { readyTimeoutMs: 1000, rasterizeWallTimeMs: 1000 },
    windowFactory,
  );
}

/** Drive the fake renderer to its ready handshake. */
function makeReady(window: FakeBrowserWindow, mgr: FlaStaticSnapshotWindowManager): void {
  mgr.markReady(window.webContents.id);
}

function latestWindow(): FakeBrowserWindow {
  const window = fakeState.instances[fakeState.instances.length - 1];
  if (!window) throw new Error('no fake window was created');
  return window;
}

/** Let the ensureWindow() microtask resume and register the pending job. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('FlaStaticSnapshotWindowManager — request identity (Corrective A)', () => {
  afterEach(reset);

  it('uses input.requestId as the pending key and IPC payload (no replacement UUID)', async () => {
    const mgr = manager();
    const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const window = latestWindow();
    makeReady(window, mgr);
    await flush();
    // The IPC payload sent to the renderer must carry the same requestId.
    expect(window.webContents.send).toHaveBeenCalledTimes(1);
    const payload = window.webContents.send.mock.calls[0]![1] as { requestId: string; svg: string };
    expect(payload.requestId).toBe(REQUEST_A);
    expect(payload.svg).toBe(SVG);
    mgr.markResult(window.webContents.id, {
      requestId: REQUEST_A,
      png: new Uint8Array([1, 2, 3]),
      width: 8,
      height: 8,
    });
    const out = await promise;
    expect(out.width).toBe(8);
    expect(out.height).toBe(8);
    expect(out.pngBytes).toEqual(new Uint8Array([1, 2, 3]));
    mgr.close();
  });

  it.each([[], [1, -1, 256], new Uint8Array(), new Uint16Array([1234])].map(png => ({ png })))(
    'rejects non-byte or empty snapshot payloads', async ({ png }) => {
      const mgr = manager();
      const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
      const window = latestWindow();
      makeReady(window, mgr);
      await flush();
      mgr.markResult(window.webContents.id, { requestId: REQUEST_A, png, width: 8, height: 8 });
      await expect(promise).rejects.toThrow(/invalid result/i);
      mgr.close();
    },
  );

  it('registers the raster job under the caller requestId, not a randomUUID', async () => {
    const mgr = manager();
    const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const window = latestWindow();
    makeReady(window, mgr);
    await flush();
    // cancel() must find the job by the same requestId.
    expect(mgr.cancel(REQUEST_A)).toBe(true);
    await expect(promise).rejects.toThrow(/cancelled/i);
    expect(mgr.cancel('27000000-0000-4000-8000-00000000ffff')).toBe(false);
    mgr.close();
  });
});

describe('FlaStaticSnapshotWindowManager — physical cancellation (Corrective C)', () => {
  afterEach(reset);

  it('releases a warm hidden preview when the editor closes and starts afresh on reactivation', async () => {
    const mgr = manager();
    const input = { requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 };
    const run = async (requestId: string) => {
      const output = mgr.rasterize({ ...input, requestId });
      const window = latestWindow();
      makeReady(window, mgr);
      await flush();
      mgr.markResult(window.webContents.id, { requestId, png: new Uint8Array([1, 2, 3]), width: 8, height: 8 });
      expect((await output).width).toBe(8);
      return window;
    };
    const warm = await run(REQUEST_A);
    expect(warm.isDestroyed()).toBe(false);
    expect(await run(REQUEST_B)).toBe(warm);
    expect(mgr.snapshotWindowsCreated).toBe(1);
    mgr.setEditorOpen(false);
    expect(warm.isDestroyed()).toBe(true);
    await expect(mgr.rasterize(input)).rejects.toMatchObject({ code: 'RENDER_CANCELLED' });
    expect(fakeState.instances).toHaveLength(1);
    mgr.setEditorOpen(true);
    expect(await run(REQUEST_B)).not.toBe(warm);
    expect(mgr.snapshotWindowsCreated).toBe(2);
    mgr.close();
    mgr.setEditorOpen(true);
    await expect(mgr.rasterize(input)).rejects.toMatchObject({ code: 'RENDER_CANCELLED' });
  });

  it.each(['startup', 'drawing'])('settles a preview during %s when the editor closes', async (phase) => {
    const mgr = manager();
    const pending = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const window = latestWindow();
    if (phase === 'drawing') {
      makeReady(window, mgr);
      await flush();
    }
    mgr.setEditorOpen(false);
    await expect(pending).rejects.toMatchObject({ code: 'RENDER_CANCELLED' });
    expect(window.isDestroyed()).toBe(true);
    mgr.close();
  });

  it('destroys the hidden BrowserWindow on cancel so the canvas stops', async () => {
    const mgr = manager();
    const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const window = latestWindow();
    makeReady(window, mgr);
    await flush();
    expect(window.isDestroyed()).toBe(false);
    expect(mgr.cancel(REQUEST_A)).toBe(true);
    expect(window.isDestroyed()).toBe(true);
    await expect(promise).rejects.toThrow(/cancelled/i);
    mgr.close();
  });

  it('ignores a late RESULT for a cancelled request', async () => {
    const mgr = manager();
    const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const window = latestWindow();
    makeReady(window, mgr);
    await flush();
    mgr.cancel(REQUEST_A);
    // A result arriving after cancel must not resolve the rejected promise.
    mgr.markResult(window.webContents.id, {
      requestId: REQUEST_A,
      png: new Uint8Array([9]),
      width: 8,
      height: 8,
    });
    await expect(promise).rejects.toThrow(/cancelled/i);
    mgr.close();
  });

  it('rebuilds a fresh sandboxed window for the next preview after cancel', async () => {
    const mgr = manager();
    const promiseA = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const windowA = latestWindow();
    makeReady(windowA, mgr);
    await flush();
    mgr.cancel(REQUEST_A);
    expect(windowA.isDestroyed()).toBe(true);

    const promiseB = mgr.rasterize({ requestId: REQUEST_B, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const windowB = latestWindow();
    expect(windowB).not.toBe(windowA);
    makeReady(windowB, mgr);
    await flush();
    windowA.webContents.emit('render-process-gone');
    expect(windowB.isDestroyed()).toBe(false);
    mgr.markResult(windowB.webContents.id, {
      requestId: REQUEST_B,
      png: new Uint8Array([7]),
      width: 8,
      height: 8,
    });
    const out = await promiseB;
    expect(out.width).toBe(8);
    await expect(promiseA).rejects.toThrow(/cancelled/i);
    mgr.close();
  });
});

describe('FlaStaticSnapshotWindowManager — bounded concurrency (Corrective E)', () => {
  afterEach(reset);

  it('keeps superseded startup cancellation distinct and preserves the newer startup owner (#1107)', async () => {
    let rejectOldLoad!: (error: Error) => void;
    const oldLoad = new Promise<void>((_resolve, reject) => { rejectOldLoad = reject; });
    const loading = vi.spyOn(FakeBrowserWindow.prototype, 'loadFile')
      .mockImplementationOnce(() => oldLoad).mockResolvedValue(undefined);
    const mgr = manager();
    try {
      const old = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 }).catch((error: unknown) => error);
      const latest = mgr.rasterize({ requestId: REQUEST_B, svg: SVG, width: 8, height: 8, pixelCount: 64 }).catch((error: unknown) => error);
      rejectOldLoad(new Error('ERR_ABORTED during old load'));
      expect(await old).toMatchObject({ code: 'RENDER_CANCELLED', message: 'Snapshot rasterization superseded' });
      expect(mgr.cancel(REQUEST_B)).toBe(true);
      expect(await latest).toMatchObject({ code: 'RENDER_CANCELLED' });
    } finally { mgr.close(); loading.mockRestore(); }
  });

  it('terminates the prior in-flight job before starting a new one', async () => {
    const mgr = manager();
    const promiseA = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const windowA = latestWindow();
    makeReady(windowA, mgr);
    await flush();
    // B arrives while A is still in flight.
    const promiseB = mgr.rasterize({ requestId: REQUEST_B, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const windowB = latestWindow();
    // A's window must have been destroyed (only one real raster job at a time).
    expect(windowA.isDestroyed()).toBe(true);
    expect(windowB).not.toBe(windowA);
    makeReady(windowB, mgr);
    await flush();
    mgr.markResult(windowB.webContents.id, {
      requestId: REQUEST_B,
      png: new Uint8Array([5]),
      width: 8,
      height: 8,
    });
    const out = await promiseB;
    expect(out.width).toBe(8);
    // A's promise is rejected as superseded.
    await expect(promiseA).rejects.toThrow(/superseded/i);
    await expect(promiseA).rejects.toMatchObject({ code: 'RENDER_CANCELLED' });
    mgr.close();
  });
});

describe('FlaStaticSnapshotWindowManager — crash / teardown cleanup (Corrective F)', () => {
  afterEach(reset);

  it('rejects pending jobs immediately when the render process is gone', async () => {
    const mgr = manager();
    const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const window = latestWindow();
    makeReady(window, mgr);
    await flush();
    window.webContents.emit('render-process-gone');
    await expect(promise).rejects.toThrow(/process gone/i);
    mgr.close();
  });

  it('clears all pending jobs on close without waiting for the wall clock', async () => {
    const mgr = manager();
    const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    // Hard sink so a synchronous close() settlement is never seen as unhandled.
    promise.catch(() => {});
    const rejectError = promise.then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    latestWindow();
    mgr.close();
    const error = await rejectError;
    expect(error).not.toBeNull();
    expect((error as Error).message).toMatch(/closed/i);
  });
});

describe('FlaStaticSnapshotWindowManager — cold-start cancellation (Issue #290)', () => {
  afterEach(reset);

  // Eagerly attach a rejection handler so a synchronous startup rejection
  // (cancel/close during the READY handshake) is never reported as an
  // unhandled rejection before the test's assertion attaches its listener.
  // `rejectError` resolves to the rejection Error (or null on success).
  function rasterizeTracked(mgr: FlaStaticSnapshotWindowManager) {
    const promise = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    // Hard sink: close()/cancel() may settle the startup promise
    // synchronously, so attach a permanent catch to the rasterize promise
    // itself. Without it V8 flags the synchronous rejection as unhandled
    // before the test's `await rejectError` runs. (Corrective B)
    promise.catch(() => {});
    const rejectError = promise.then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    return { promise, rejectError };
  }

  it('cancel-before-READY settles A, destroys its window, and never sends raster IPC', async () => {
    const mgr = manager();
    const { rejectError } = rasterizeTracked(mgr);
    const window = latestWindow();
    // A is still waiting for READY; do NOT call markReady.
    expect(window.isDestroyed()).toBe(false);
    expect(mgr.cancel(REQUEST_A)).toBe(true);
    // Window is torn down and the startup promise rejects promptly.
    expect(window.isDestroyed()).toBe(true);
    const error = await rejectError;
    expect(error).not.toBeNull();
    expect((error as Error).message).toMatch(/cancelled/i);
    // No raster IPC was ever dispatched for the cancelled startup.
    expect(window.webContents.send).not.toHaveBeenCalled();
    mgr.close();
  });

  it('supersede-before-READY settles A and lets only B proceed to raster IPC', async () => {
    const mgr = manager();
    const promiseA = mgr.rasterize({ requestId: REQUEST_A, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const rejectErrorA = promiseA.then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    const windowA = latestWindow();
    // B arrives while A is still in the READY handshake.
    const promiseB = mgr.rasterize({ requestId: REQUEST_B, svg: SVG, width: 8, height: 8, pixelCount: 64 });
    const windowB = latestWindow();
    // A's startup window is destroyed/retired; no unresolved startup promise.
    expect(windowA.isDestroyed()).toBe(true);
    expect(windowB).not.toBe(windowA);
    const errorA = await rejectErrorA;
    expect(errorA).not.toBeNull();
    expect((errorA as Error).message).toMatch(/superseded/i);
    // Only B proceeds to READY + raster IPC.
    makeReady(windowB, mgr);
    await flush();
    expect(windowB.webContents.send).toHaveBeenCalledTimes(1);
    const payload = windowB.webContents.send.mock.calls[0]![1] as { requestId: string };
    expect(payload.requestId).toBe(REQUEST_B);
    mgr.markResult(windowB.webContents.id, {
      requestId: REQUEST_B,
      png: new Uint8Array([4]),
      width: 8,
      height: 8,
    });
    const out = await promiseB;
    expect(out.width).toBe(8);
    mgr.close();
  });

  it('close-before-READY settles the startup request without a hung handshake', async () => {
    const mgr = manager();
    const { rejectError } = rasterizeTracked(mgr);
    latestWindow();
    // No markReady; close() during startup must settle the request.
    mgr.close();
    const error = await rejectError;
    expect(error).not.toBeNull();
    expect((error as Error).message).toMatch(/closed/i);
  });

  it('a late RESULT after cancel-before-READY is ignored', async () => {
    const mgr = manager();
    const { rejectError } = rasterizeTracked(mgr);
    const window = latestWindow();
    expect(mgr.cancel(REQUEST_A)).toBe(true);
    // A stale renderer RESULT must not resolve the rejected startup promise.
    mgr.markResult(window.webContents.id, {
      requestId: REQUEST_A,
      png: new Uint8Array([9]),
      width: 8,
      height: 8,
    });
    const error = await rejectError;
    expect(error).not.toBeNull();
    expect((error as Error).message).toMatch(/cancelled/i);
    mgr.close();
  });

  // Corrective C — the exact sub-state not previously proven:
  // load completed (window created, loadFile resolved) but READY has NOT
  // arrived, then close(). The startup promise must settle promptly, the
  // window is destroyed, no raster IPC is sent, and a late READY/RESULT/
  // ERROR cannot resurrect or resolve the request.
  it('load-complete + READY-pending + close settles A, destroys window, and ignores late READY/RESULT/ERROR', async () => {
    const mgr = manager();
    const { rejectError } = rasterizeTracked(mgr);
    const window = latestWindow();
    // Window created and load completed; READY handshake still pending.
    expect(window.isDestroyed()).toBe(false);
    expect(window.webContents.send).not.toHaveBeenCalled();

    mgr.close();

    // A settles promptly with a closed error; no startup/READY promise leaks.
    const error = await rejectError;
    expect(error).not.toBeNull();
    expect((error as Error).message).toMatch(/closed/i);
    // Window is torn down.
    expect(window.isDestroyed()).toBe(true);
    // No raster IPC was ever dispatched for the closed startup.
    expect(window.webContents.send).not.toHaveBeenCalled();

    // A late READY cannot resurrect the request (disposed guard).
    mgr.markReady(window.webContents.id);
    expect(window.webContents.send).not.toHaveBeenCalled();
    // A late RESULT cannot resolve the rejected startup promise.
    mgr.markResult(window.webContents.id, {
      requestId: REQUEST_A,
      png: new Uint8Array([9]),
      width: 8,
      height: 8,
    });
    expect(window.webContents.send).not.toHaveBeenCalled();
    // A late ERROR cannot resolve the rejected startup promise.
    mgr.markError(window.webContents.id, { requestId: REQUEST_A, message: 'late error' });
    expect(window.webContents.send).not.toHaveBeenCalled();
  });
});
