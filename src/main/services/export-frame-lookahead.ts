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

/** Overlap auxiliary startup with the primary load and segment planning. */
export function startFrameHelpers(options: {
  jobId: string; signal: AbortSignal; primary: FrameRenderer; remaining: number; fps: number;
  acquire: (slot: 1 | 2) => FrameRenderer | undefined;
  load: (renderer: FrameRenderer) => Promise<unknown>;
}) {
  if (options.signal.aborted) return;
  const lookup = (slot: 1 | 2) => scheduleFrameHelper(
    () => options.acquire(slot), options.primary, options.fps,
  )(options.remaining);
  const worker = lookup(1);
  if (!worker) return;
  return new ExportFrameLookahead(worker, options.jobId, options.signal, options.load, lookup(2));
}

interface Prediction {
  index: number;
  renderer: FrameRenderer;
  primary: boolean;
  frame: Promise<ExportFrameReady | undefined>;
}

/** At most one pending drawing per window. Only the ordered writer consumes
 * these predictions. A skipped or failed prediction reverts to ordinary draws. */
export class ExportFrameLookahead {
  private readonly helpers: FrameRenderer[] = [];
  private readonly ready = new Set<FrameRenderer>();
  private readonly pending: Prediction[] = [];
  private closed = false;
  private primaryReadback?: Promise<void>;

  constructor(worker: FrameRenderer, private readonly jobId: string,
    private readonly signal: AbortSignal, private readonly load: (renderer: FrameRenderer) => Promise<unknown>, extra?: FrameRenderer) {
    signal.addEventListener('abort', this.close, { once: true });
    this.addHelper(worker);
    if (extra) this.addHelper(extra);
  }

  addHelper(helper: FrameRenderer) {
    if (this.closed || this.helpers.length >= 2 || this.helpers.includes(helper)) return;
    this.helpers.push(helper);
    void this.prepare(helper).catch(this.close);
  }

  private async prepare(helper: FrameRenderer) {
    await helper.prepareJob?.('formal');
    if (this.closed) return;
    await this.load(helper);
    if (!this.closed) this.ready.add(helper);
  }

  get holdsPrimary() { return !!this.primaryReadback || this.pending.some(row => row.primary); }
  get hasPending() { return this.pending.length !== 0; }
  get workers() { return this.closed ? 1 : this.ready.size + 1; }
  get canDrawTwoAhead() { return !this.closed && this.ready.size === 2; }
  drainPrimary() { return this.primaryReadback; }

  async capture(request: ExportRenderFrameRequest, primary: FrameRenderer,
    next?: ExportRenderFrameRequest, following?: ExportRenderFrameRequest) {
    const currentRenderer = this.pending[0]?.renderer;
    const ahead = this.take(request);
    if (!ahead && this.primaryReadback) await this.primaryReadback;
    this.signal.throwIfAborted();
    const current = ahead ?? primary.renderFrame(request);
    const busy = ahead ? currentRenderer : primary;
    if (next) {
      this.offer(next, primary, busy);
      if (following && this.canDrawTwoAhead) this.offer(following, primary, busy);
    }
    const result = await current;
    if (result) return result;
    // A helper failure can race the following primary capture. Never schedule
    // two simultaneous readbacks against the same window.
    if (this.primaryReadback) await this.primaryReadback;
    this.signal.throwIfAborted();
    return primary.renderFrame(request);
  }

  offer(request: ExportRenderFrameRequest, primary?: FrameRenderer, busy?: FrameRenderer) {
    if (this.closed || this.pending.length >= this.ready.size || this.pending.some(p => p.index === request.frameIndex)) return;
    const free = (window: FrameRenderer) => window !== busy && !this.pending.some(p => p.renderer === window);
    const renderer = this.helpers.find(helper => this.ready.has(helper) && free(helper))
      ?? (primary && free(primary) && !this.primaryReadback ? primary : undefined);
    if (!renderer) return;
    const frame = renderer.renderFrame(request).catch(() => {
      this.close();
      return undefined;
    });
    if (renderer === primary) this.primaryReadback = frame.then(() => { this.primaryReadback = undefined; });
    this.pending.push({ index: request.frameIndex, renderer, primary: renderer === primary, frame });
  }

  take(request: ExportRenderFrameRequest) {
    if (request.jobId !== this.jobId) return;
    const pending = this.pending.shift();
    if (!pending) return;
    if (pending.index !== request.frameIndex) {
      this.close();
      return;
    }
    return pending.frame;
  }

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.pending.length = 0;
    this.signal.removeEventListener('abort', this.close);
    for (const helper of this.helpers) helper.releaseJob?.(this.jobId);
  };
}
