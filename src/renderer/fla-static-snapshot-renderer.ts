/**
 * V2-R1 Static Snapshot — sandboxed snapshot rasterizer.
 *
 * Issue #287 R1-B. Runs inside the isolated BrowserWindow created by
 * FlaStaticSnapshotWindowManager. It receives a Panda-built, bounded SVG
 * string (never the FLA source), draws it onto a transparent canvas, and
 * returns the encoded PNG bytes. The SVG may contain vector paths and PNGs
 * embedded as data URIs; it contains no script or external references, so
 * rasterization makes no filesystem/network request and does not taint the
 * canvas.
 *
 * Isolation guarantees (per R1-B / R0 invariants):
 *  - no Node, no fs, no network (sandbox + CSP);
 *  - no ActionScript execution (the SVG builder rejects <Script>/<DOMScript>);
 *  - only the bounded SVG in, only bounded PNG bytes out.
 */

import type { FlaStaticTextGraphicFraming, FlaStaticTextRenderItem } from '../shared/fla-static-text';
import { FLA_SNAPSHOT_MAX_WIDTH, FLA_SNAPSHOT_MAX_HEIGHT } from '../shared/fla-snapshot-output-size';
import { paintStaticTextTiles } from '../shared/fla-static-text-canvas';
import { composeStaticText } from '../shared/fla-static-text-composition';

interface FlaSnapshotRenderRequest {
  requestId: string;
  svg: string;
  staticTexts?: readonly FlaStaticTextRenderItem[];
  graphicFraming?: FlaStaticTextGraphicFraming;
  returnResolvedSvg?: boolean;
}

interface FlaSnapshotRenderResult {
  requestId: string;
  png: Uint8Array;
  width: number;
  height: number;
  pixelCount: number;
  sourceViewport?: { x: number; y: number; width: number; height: number };
  resolvedSvg?: string;
  profile?: {
    imageLoadMs: number;
    canvasDrawMs: number;
    pngEncodeMs: number;
    pngArrayBufferMs: number;
    pngArraySerializeMs: number;
    totalMs: number;
  };
}

interface FlaSnapshotRendererApi {
  readonly issue762ProfileEnabled: boolean;
  ready(): void;
  onRender(callback: (request: FlaSnapshotRenderRequest) => void): () => void;
  renderResult(payload: FlaSnapshotRenderResult): void;
  renderError(payload: { requestId: string; message: string }): void;
}

declare global {
  interface Window {
    pandaStageFlaSnapshotRenderer: FlaSnapshotRendererApi;
  }
}

function resolveStaticTextPlaceholders(
  svg: string,
  staticTexts?: readonly FlaStaticTextRenderItem[],
  graphicFraming?: FlaStaticTextGraphicFraming,
): {
  readonly svg: string;
  readonly sourceViewport?: { x: number; y: number; width: number; height: number };
} {
  if (!staticTexts || staticTexts.length === 0) return { svg };

  return composeStaticText(svg, staticTexts, paintStaticTextTiles(staticTexts), graphicFraming);
}

function rasterizeSvg(
  svg: string,
  profilingEnabled: boolean,
): Promise<{
  bytes: Uint8Array;
  width: number;
  height: number;
  profile?: Omit<NonNullable<FlaSnapshotRenderResult['profile']>, 'pngArraySerializeMs'>;
}> {
  return new Promise((resolve, reject) => {
    const totalStartedAt = profilingEnabled ? performance.now() : 0;
    const imageLoadStartedAt = profilingEnabled ? performance.now() : 0;
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const img = new Image();
    img.decoding = 'sync';
    img.onload = () => {
      const imageLoadMs = profilingEnabled ? performance.now() - imageLoadStartedAt : 0;
      const width = img.naturalWidth || 0;
      const height = img.naturalHeight || 0;
      if (
        width <= 0 ||
        height <= 0 ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width > FLA_SNAPSHOT_MAX_WIDTH ||
        height > FLA_SNAPSHOT_MAX_HEIGHT
      ) {
        URL.revokeObjectURL(url);
        reject(new Error('snapshot SVG produced out-of-bounds dimensions'));
        return;
      }
      const canvas: HTMLCanvasElement | null = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      try {
        const canvasDrawStartedAt = profilingEnabled ? performance.now() : 0;
        const context = canvas.getContext('2d');
        if (!context) {
          URL.revokeObjectURL(url);
          reject(new Error('snapshot canvas 2D context is unavailable'));
          return;
        }
        context.clearRect(0, 0, width, height);
        context.drawImage(img, 0, 0, width, height);
        const canvasDrawMs = profilingEnabled ? performance.now() - canvasDrawStartedAt : 0;
        const pngEncodeStartedAt = profilingEnabled ? performance.now() : 0;
        canvas.toBlob((blob) => {
          const pngEncodeMs = profilingEnabled ? performance.now() - pngEncodeStartedAt : 0;
          if (!blob) {
            URL.revokeObjectURL(url);
            reject(new Error('snapshot PNG encoding failed'));
            return;
          }
          const pngArrayBufferStartedAt = profilingEnabled ? performance.now() : 0;
          void blob
            .arrayBuffer()
            .then((buffer) => {
              const pngArrayBufferMs = profilingEnabled
                ? performance.now() - pngArrayBufferStartedAt
                : 0;
              resolve({
                bytes: new Uint8Array(buffer),
                width,
                height,
                ...(profilingEnabled ? {
                  profile: {
                    imageLoadMs,
                    canvasDrawMs,
                    pngEncodeMs,
                    pngArrayBufferMs,
                    totalMs: performance.now() - totalStartedAt,
                  },
                } : {}),
              });
            })
            .catch((error: unknown) => {
              reject(error instanceof Error ? error : new Error(String(error)));
            })
            .finally(() => URL.revokeObjectURL(url));
        }, 'image/png');
      } catch (error) {
        URL.revokeObjectURL(url);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('snapshot SVG failed to load in the sandboxed renderer'));
    };
    img.src = url;
  });
}

async function handleRender(request: FlaSnapshotRenderRequest): Promise<void> {
  const renderer = window.pandaStageFlaSnapshotRenderer;
  try {
    const resolved = resolveStaticTextPlaceholders(
      request.svg,
      request.staticTexts,
      request.graphicFraming,
    );
    const rasterized = await rasterizeSvg(resolved.svg, renderer.issue762ProfileEnabled);
    // The isolated bridge and IPC both clone typed arrays. Expanding a PNG
    // into millions of individual JS numbers turns each frame into a long task.
    renderer.renderResult({
      requestId: request.requestId,
      png: rasterized.bytes,
      width: rasterized.width,
      height: rasterized.height,
      pixelCount: rasterized.width * rasterized.height,
      ...(resolved.sourceViewport ? { sourceViewport: resolved.sourceViewport } : {}),
      ...(request.returnResolvedSvg ? { resolvedSvg: resolved.svg } : {}),
      ...(rasterized.profile ? {
        profile: {
          ...rasterized.profile,
          pngArraySerializeMs: 0,
        },
      } : {}),
    });
  } catch (error) {
    renderer.renderError({
      requestId: request.requestId,
      message: error instanceof Error ? error.message : 'snapshot rasterization failed',
    });
  }
}

const snapshotRenderer = window.pandaStageFlaSnapshotRenderer;
snapshotRenderer.ready();
snapshotRenderer.onRender((request) => {
  void handleRender(request);
});

export {};
