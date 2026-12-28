import { useEffect, useMemo, useState } from 'react';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { PROBE_PROJECT, PROBE_SHOT, PROBE_SUBTITLE_CUES } from '../../shared/probe/probe-project';
import { evaluateSubtitleAtTime } from '../../shared/preview/subtitle-engine';
import { CanvasStage } from './CanvasStage';
import { PROBE_ASSET_URLS } from './probe-assets';

const GATE_PREVIEW_EVENT = 'panda-stage:gate-preview-time';

interface GatePreviewRequest {
  timeMs: number;
  token: string;
}

/** The packaged release gate captures the shared canvas at exact frame times. */
export function StagePreview(): React.JSX.Element {
  const [request, setRequest] = useState<GatePreviewRequest | null>(null);

  useEffect(() => {
    const receiveRequest = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail;
      const timeMs =
        typeof detail === 'object' && detail !== null && 'timeMs' in detail
          ? detail.timeMs
          : null;
      const token =
        typeof detail === 'object' && detail !== null && 'token' in detail
          ? detail.token
          : null;
      if (
        typeof timeMs !== 'number' ||
        !Number.isInteger(timeMs) ||
        timeMs < 0 ||
        timeMs >= PROBE_SHOT.durationMs ||
        typeof token !== 'string'
      ) {
        throw new Error('Invalid Gate A preview-frame request.');
      }
      setRequest({ timeMs, token });
    };
    window.addEventListener(GATE_PREVIEW_EVENT, receiveRequest);
    document.documentElement.dataset.gatePreviewListening = 'true';
    return () => {
      delete document.documentElement.dataset.gatePreviewListening;
      window.removeEventListener(GATE_PREVIEW_EVENT, receiveRequest);
    };
  }, []);

  const timeMs = request?.timeMs ?? 0;
  const evaluatedShot = useMemo(
    () => evaluateShotAtTime(PROBE_SHOT, timeMs, PROBE_PROJECT),
    [timeMs],
  );
  const subtitle = evaluateSubtitleAtTime(PROBE_SUBTITLE_CUES, timeMs);

  return (
    <main className="gate-preview-overlay">
      <section
        className="preview-panel"
        aria-label="发行画面验证"
        data-preview-render-source={request ? 'packaged-main-preview-gate' : undefined}
        data-testid="preview-panel"
      >
        <CanvasStage
          assetUrls={PROBE_ASSET_URLS}
          caption={subtitle?.text ?? null}
          evaluatedShot={evaluatedShot}
          onReady={request ? () => {
            document.documentElement.dataset.gatePreviewReady = request.token;
          } : undefined}
          project={PROBE_PROJECT}
          renderToken={request?.token}
        />
      </section>
    </main>
  );
}
