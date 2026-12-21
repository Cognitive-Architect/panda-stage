import type { ExportFrameReady, ExportRenderFrameRequest } from '../../shared/export-types';
import type { FrameRenderer } from './ExportService';

/** Startup memory pressure can clear while the first segment is drawing. */
export function scheduleFrameHelper(acquire: () => FrameRenderer | undefined, primary: FrameRenderer, fps: number) {
  let retryAt = Infinity;
  return (remaining: number) => {
    if (remaining > retryAt || remaining < 2 * fps) return;
    retryAt = remaining - 2 * fps;
    const helper = acquire();
    if (helper && helper !== primary && helper.loadFormal && helper.supportsRawRgba &&
        helper.visualCacheIdentity === primary.visualCacheIdentity) return helper;
  };
}

/** At most one extra drawing, always consumed by the ordinary ordered
 * frame writer. A missed prediction or a failed worker costs no output. */
export class ExportFrameLookahead {
  private ready = false;
  private closed = false;
  private pending?: { index: number; primary: boolean; frame: Promise<ExportFrameReady | undefined> };
  private primaryReadback?: Promise<void>;

  constructor(private readonly worker: FrameRenderer, private readonly jobId: string,
    private readonly signal: AbortSignal, load: (renderer: FrameRenderer) => Promise<unknown>) {
    signal.addEventListener('abort', this.close, { once: true });
    void this.prepare(load).catch(this.close);
  }

  private async prepare(load: (renderer: FrameRenderer) => Promise<unknown>) {
    await this.worker.prepareJob?.('formal');
    if (this.closed) return;
    await load(this.worker);
    this.ready = !this.closed;
  }

  get holdsPrimary() { return !!(this.pending?.primary || this.primaryReadback); }
  drainPrimary() { return this.primaryReadback; }

  /** On the turn that consumes the helper's result, the main window is free
   * to start another drawing. The writer still receives one frame per turn. */
  async capture(request: ExportRenderFrameRequest, primary: FrameRenderer, next?: ExportRenderFrameRequest) {
    const onHelper = this.pending?.primary === false;
    const ahead = this.take(request);
    if (!ahead && this.primaryReadback) await this.primaryReadback;
    this.signal.throwIfAborted();
    const current = ahead ?? primary.renderFrame(request);
    if (next) this.offer(next, onHelper ? primary : undefined);
    const result = await current;
    if (result) return result;
    // Helper failure can race the following primary capture. Never schedule
    // two simultaneous readbacks against the same window.
    if (this.primaryReadback) await this.primaryReadback;
    this.signal.throwIfAborted();
    return primary.renderFrame(request);
  }

  offer(request: ExportRenderFrameRequest, primary?: FrameRenderer) {
    if (!this.ready || this.pending || this.closed) return;
    const frame = (primary ?? this.worker).renderFrame(request).catch(() => {
      this.close();
      return undefined;
    });
    if (primary) this.primaryReadback = frame.then(() => { this.primaryReadback = undefined; });
    this.pending = { index: request.frameIndex, primary: !!primary, frame };
  }

  take(request: ExportRenderFrameRequest) {
    const pending = this.pending;
    if (!pending || request.jobId !== this.jobId) return;
    if (pending.index !== request.frameIndex) {
      this.close();
      return;
    }
    this.pending = undefined;
    return pending.frame;
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.pending = undefined;
    this.signal.removeEventListener('abort', this.close);
    this.worker.releaseJob?.(this.jobId);
  };
}
