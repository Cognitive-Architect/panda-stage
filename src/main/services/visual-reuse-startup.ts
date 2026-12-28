import { statSync } from 'node:fs';
import path from 'node:path';
import { rendererDir } from '../runtime-paths';
import { setTimeout as delay } from 'node:timers/promises';
import { ExportVisualIntermediate, fingerprintPackagedVisualRenderer } from './export-visual-intermediate';
import { windowsSubtitleEnvironment } from './export-subtitle-environment';

interface VisualRuntime {
  isPackaged: boolean;
  getPath(name: 'userData'): string;
  getGPUInfo(type: 'complete'): Promise<unknown>;
  getGPUFeatureStatus(): object;
  commandLine: Pick<Electron.CommandLine, 'hasSwitch' | 'getSwitchValue'>;
  getLocale(): string;
}

/** Preview jobs live in memory. Only a packaged static renderer may persist export frames. */
export function startVisualReuse(app: VisualRuntime, window: { readonly visualCacheIdentity: string; invalidateVisualCache(): void },
  hiddenPage = path.join(rendererDir, 'hidden.html')) {
  const hot = Boolean(process.env.VITE_DEV_SERVER_URL);
  const visualIntermediate = app.isPackaged && !hot ? new ExportVisualIntermediate(
    path.join(app.getPath('userData'), 'export-visual-intermediate'),
  ) : undefined;
  let identity: string | undefined;
  let invalidated = false;
  let reason = hot ? 'dev-server' : 'checking-renderer';
  let reported: string | undefined;

  // Vite rewrites this manifest on a static rebuild. Check before borrowing,
  // even on a full cache hit where no renderer window would be opened.
  function sourceRevision() {
    if (app.isPackaged || hot) return;
    try {
      const file = statSync(hiddenPage, { bigint: true });
      return [file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
    } catch { return; }
  }
  let revision = sourceRevision();
  let generation = 0;

  function readVisualEpoch() {
    const current = sourceRevision();
    if (!invalidated && current !== revision) {
      revision = current;
      identity = undefined;
      window.invalidateVisualCache();
      ready = probe();
    }
    const status = invalidated ? 'gpu-lost' : identity ? 'verified' : reason;
    if (reported !== status) {
      console.info('[preview-reuse]', app.isPackaged ? 'packaged' : 'source', status);
      reported = status;
    }
    return !invalidated && identity ? JSON.stringify([identity, window.visualCacheIdentity]) : undefined;
  }

  async function verify(probeGeneration: number) {
    if (hot) return;
    if (!app.isPackaged && !revision) { reason = 'renderer-unavailable'; return; }
    reason = 'checking-renderer';
    const gpu = await Promise.race([
      app.getGPUInfo('complete'),
      delay(800, undefined, { ref: false }),
    ]);
    if (probeGeneration !== generation || invalidated) return;
    if (!gpu) { reason = 'gpu-info-timeout'; return; }
    // Electron can resolve "complete" on an unrelated GPU update. Chromium's
    // GPUInfo::IsInitialized requires a vendor id or a GL vendor. Never bind
    // the empty adapter to the entire session, including its disk checkpoints.
    const info = gpu as { gpuDevice?: { vendorId?: number }[]; auxAttributes?: { glVendor?: string } };
    if (info.gpuDevice?.[0]?.vendorId === 0 && !info.auxAttributes?.glVendor) {
      reason = 'gpu-uninitialized';
      return;
    }
    const switches = ['disable-gpu', 'disable-gpu-compositing', 'use-gl', 'use-angle', 'use-vulkan',
      'force-color-profile', 'enable-features', 'disable-features'];
    const fingerprint = await fingerprintPackagedVisualRenderer(
      hiddenPage, gpu, app.getGPUFeatureStatus(),
      switches.flatMap(flag => app.commandLine.hasSwitch(flag) ? [flag + '=' + app.commandLine.getSwitchValue(flag)] : []),
    );
    if (probeGeneration !== generation || invalidated) return;
    identity = fingerprint;
    if (!identity) { reason = 'renderer-unverified'; return; }
    if (visualIntermediate) {
      visualIntermediate.initializeIdentity(identity, await windowsSubtitleEnvironment(app.getLocale()));
    }
  }

  // Don't hold up the editor or CLI while Chromium discovers its raster backend.
  function probe() {
    const current = ++generation;
    return verify(current).catch(() => {
      if (current === generation) reason = 'renderer-probe-failed';
    });
  }
  let ready = probe();
  let retried = false;
  return {
    visualIntermediate, readVisualEpoch, get ready() { return ready; }, get invalidated() { return invalidated; },
    async retryAfterWindowLoad() {
      await ready;
      if (invalidated || retried || (reason !== 'gpu-uninitialized' && reason !== 'gpu-info-timeout')) return;
      retried = true;
      ready = probe();
      await ready;
    },
    invalidate() {
      invalidated = true;
      visualIntermediate?.disable();
    },
  };
}
