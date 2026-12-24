import path from 'node:path';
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
export function startVisualReuse(app: VisualRuntime, window: { readonly visualCacheIdentity: string },
  hiddenPage = path.join(__dirname, '../../../dist/renderer/hidden.html')) {
  const hot = Boolean(process.env.VITE_DEV_SERVER_URL);
  const visualIntermediate = app.isPackaged && !hot ? new ExportVisualIntermediate(
    path.join(app.getPath('userData'), 'export-visual-intermediate'),
  ) : undefined;
  let identity: string | undefined;
  let invalidated = false;
  let reason = hot ? 'dev-server' : 'checking-renderer';
  let reported: string | undefined;

  function readVisualEpoch() {
    const status = invalidated ? 'gpu-lost' : identity ? 'verified' : reason;
    if (reported !== status) {
      console.info('[preview-reuse]', app.isPackaged ? 'packaged' : 'source', status);
      reported = status;
    }
    return !invalidated && identity ? JSON.stringify([identity, window.visualCacheIdentity]) : undefined;
  }

  async function verify() {
    if (hot) return;
    const gpu = await Promise.race([
      app.getGPUInfo('complete'),
      delay(800, undefined, { ref: false }),
    ]);
    if (!gpu) { reason = 'gpu-info-timeout'; return; }
    const switches = ['disable-gpu', 'disable-gpu-compositing', 'use-gl', 'use-angle', 'use-vulkan',
      'force-color-profile', 'enable-features', 'disable-features'];
    identity = await fingerprintPackagedVisualRenderer(
      hiddenPage, gpu, app.getGPUFeatureStatus(),
      switches.flatMap(flag => app.commandLine.hasSwitch(flag) ? [flag + '=' + app.commandLine.getSwitchValue(flag)] : []),
    );
    if (!identity) { reason = 'renderer-unverified'; return; }
    if (visualIntermediate && !invalidated) {
      visualIntermediate.initializeIdentity(identity, await windowsSubtitleEnvironment(app.getLocale()));
    }
  }

  // Don't hold up the editor or CLI while Chromium discovers its raster backend.
  const ready = verify().catch(() => { reason = 'renderer-probe-failed'; });
  return {
    visualIntermediate, readVisualEpoch, ready,
    invalidate() {
      invalidated = true;
      visualIntermediate?.disable();
    },
  };
}
