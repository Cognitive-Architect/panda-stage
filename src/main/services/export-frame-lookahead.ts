import type { ExportFrameReady, ExportRenderFrameRequest } from '../../shared/export-types';
import type { FrameRenderer } from './ExportService';

/** At most one extra drawing, always consumed by the ordinary ordered
 * frame writer. A missed prediction or a failed worker costs no output. */
export class ExportFrameLookahead {
  private ready = false;
  private closed = false;
  private pending?: { index: number; frame: Promise<ExportFrameReady | undefined> };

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

  offer(request: ExportRenderFrameRequest) {
    if (!this.ready || this.pending || this.closed) return;
    const frame = this.worker.renderFrame(request).catch(() => {
      this.close();
      return undefined;
    });
    this.pending = { index: request.frameIndex, frame };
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
