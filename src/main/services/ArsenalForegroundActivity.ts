import type { WebContents } from 'electron';
import type { ExportJobStatus } from '../../shared/export-types';
import { BALANCED_IDLE_ACTIVITY_MS } from './IdleRenderService';

type Identity = { root: string; projectId: string; instanceId: number };
const same = (a: Identity, b: Identity) =>
  a.root === b.root && a.projectId === b.projectId && a.instanceId === b.instanceId;

/** Aggregates existing foreground owners into one advisory hold for the
 * native Arsenal inspection queue. It neither schedules nor owns any jobs. */
export class ArsenalForegroundActivity {
  private playback?: Identity;
  private exportJobId?: string;
  private directExportPreparations = 0;
  private captureActive = false;
  private deliveryQueueActive = false;
  private windowOpen = false;
  private interaction?: ReturnType<typeof setTimeout>;
  private lastInput = -Infinity;
  private warmup?: () => void;
  private warmupTimer?: ReturnType<typeof setTimeout>;
  private listener?: (blocked: boolean) => void;
  private blocked = true;

  connect(listener: (blocked: boolean) => void) {
    this.listener = listener;
    listener(this.blocked);
  }

  /** The one-time renderer warmup can use a short pause after first paint.
   * The heavier inspection queue still waits for its full idle interval. */
  warmOnIdle(warmup: () => void) {
    this.warmup = warmup;
    this.update();
  }

  private update() {
    const busy = !this.windowOpen || Boolean(this.playback || this.exportJobId || this.directExportPreparations || this.captureActive || this.deliveryQueueActive);
    if (this.warmup) {
      clearTimeout(this.warmupTimer);
      if (!busy) {
        this.warmupTimer = setTimeout(() => {
          const run = this.warmup;
          this.warmup = undefined;
          this.warmupTimer = undefined;
          run?.();
        }, 200);
        this.warmupTimer.unref?.();
      }
    }
    const blocked = busy || Boolean(this.interaction);
    if (blocked === this.blocked) return;
    this.blocked = blocked;
    this.listener?.(blocked);
  }

  setWindowOpen(open: boolean) {
    const opened = open && !this.windowOpen;
    this.windowOpen = open;
    if (opened) this.activity();
    if (!open) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = undefined;
      this.warmup = undefined;
      this.playback = undefined;
      clearTimeout(this.interaction);
      this.interaction = undefined;
    }
    this.update();
  }

  setPlayback(identity: Identity, active: boolean) {
    if (!this.windowOpen) return;
    if (active) this.playback = identity;
    else if (this.playback && same(this.playback, identity)) this.playback = undefined;
    this.update();
  }

  projectChanged(root: string, projectId: string, instanceId: number | null) {
    if (this.windowOpen && instanceId !== null) this.lastInput = performance.now();
    if (this.playback?.root === root &&
        (this.playback.projectId !== projectId || this.playback.instanceId !== instanceId)) this.invalidatePlayback();
  }

  invalidatePlayback() {
    this.playback = undefined;
    this.update();
  }

  holdExportPreparation(): () => void {
    this.directExportPreparations++;
    this.update();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.directExportPreparations--;
      this.update();
    };
  }

  exportChanged(jobId: string, status: ExportJobStatus) {
    if (status === 'running' || status === 'cancelling') this.exportJobId = jobId;
    else if (this.exportJobId === jobId) this.exportJobId = undefined;
    this.update();
  }

  setCaptureActive(active: boolean) {
    if (this.captureActive && !active) this.lastInput = performance.now();
    this.captureActive = active;
    this.update();
  }

  setDeliveryQueueActive(active: boolean) {
    this.deliveryQueueActive = active;
    this.update();
  }

  /** A short burst of editing yields fewer cores than sustained playback.
   * The longer idle grace period still applies to optional library analysis. */
  foregroundWork(since = -Infinity) {
    if (!this.windowOpen) return;
    if (this.lastInput > since && performance.now() - this.lastInput < 750) return 'editing' as const;
    if (this.playback) return 'playback' as const;
  }

  activity() {
    if (!this.windowOpen) return;
    this.lastInput = performance.now();
    clearTimeout(this.interaction);
    this.interaction = setTimeout(() => {
      this.interaction = undefined;
      this.update();
    }, BALANCED_IDLE_ACTIVITY_MS);
    this.interaction.unref?.();
    this.update();
  }

  stop() {
    this.setWindowOpen(false);
    this.listener = undefined;
  }
}

/** Wire only the current editor window. A cross-document navigation can lose
 * the renderer's final playback release without ever crashing the process. */
export function bindArsenalForegroundWindowActivity(contents: WebContents, isCurrent: () => boolean,
  gate: ArsenalForegroundActivity, onInteraction: () => void, onRendererGone: () => void) {
  if (!isCurrent()) return;
  gate.setWindowOpen(false);
  gate.setWindowOpen(true);
  contents.on('did-start-navigation', details => {
    if (isCurrent() && details.isMainFrame && !details.isSameDocument) gate.setWindowOpen(false);
  });
  contents.on('did-finish-load', () => {
    if (!isCurrent()) return;
    gate.setWindowOpen(true);
    gate.activity();
  });
  const interaction = () => { if (isCurrent()) onInteraction(); };
  contents.on('before-input-event', interaction);
  contents.on('before-mouse-event', (_event, input) => {
    if (input.type !== 'mouseMove' || input.modifiers?.some(modifier =>
      modifier === 'leftbuttondown' || modifier === 'middlebuttondown' || modifier === 'rightbuttondown')) interaction();
  });
  contents.on('media-started-playing', interaction);
  contents.on('render-process-gone', () => {
    if (!isCurrent()) return;
    gate.setWindowOpen(false);
    onRendererGone();
  });
}
