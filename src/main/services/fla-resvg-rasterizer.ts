import { Resvg } from '@resvg/resvg-wasm';
import { ensureResvgInitialized } from './resvg-runtime';
import {
  FlaStaticSnapshotRasterizerError,
  type FlaStaticSnapshotRasterizeInput,
  type FlaStaticSnapshotRasterizeOutput,
  type FlaStaticSnapshotRasterizer,
} from './fla-static-snapshot-render-session';

/**
 * Features where hidden Chromium canvas/SVG rendering must remain authoritative:
 * - Static text / embedded `<text>` elements (system font metrics & shaping)
 * - `<foreignObject>` HTML fragments
 * - Complex `<filter>` / `<fe*>` pipelines or `returnResolvedSvg` callers
 */
function requiresBrowserRasterizer(input: FlaStaticSnapshotRasterizeInput): boolean {
  if (input.returnResolvedSvg) return true;
  if (input.staticTexts && input.staticTexts.length > 0) return true;
  if (/<(?:text|tspan|foreignObject|filter|fe[A-Z])/iu.test(input.svg)) return true;
  return false;
}

export interface ResvgFlaRasterizerOptions {
  readonly fallback?: Pick<FlaStaticSnapshotRasterizer, 'rasterize'> & Partial<Pick<FlaStaticSnapshotRasterizer, 'cancel' | 'close' | 'snapshotWindowsCreated'>>;
}

/**
 * Windowless in-process SVG→PNG rasterizer backed by `@resvg/resvg-wasm`.
 * Eliminates hidden Chromium cold boots and IPC serialization for pure vector /
 * embedded-bitmap FLA snapshots and part previews, while automatically delegating
 * text/filter/resolved-SVG cases to the optional Chromium fallback rasterizer.
 */
export function createResvgFlaRasterizer(
  options: ResvgFlaRasterizerOptions = {},
): FlaStaticSnapshotRasterizer {
  const { fallback } = options;
  let browserRequests = 0;
  const activeIds = new Set<string>();
  const cancelledIds = new Set<string>();

  return {
    get snapshotWindowsCreated() { return fallback ? fallback.snapshotWindowsCreated : 0; },
    get snapshotWindowRequests() { return browserRequests; },
    async rasterize(input: FlaStaticSnapshotRasterizeInput): Promise<FlaStaticSnapshotRasterizeOutput> {
      if (cancelledIds.delete(input.requestId)) {
        throw new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Rasterization cancelled.');
      }
      activeIds.add(input.requestId);
      try {
        if (requiresBrowserRasterizer(input)) {
          if (!fallback) {
            throw new FlaStaticSnapshotRasterizerError(
              'RENDER_FAILED',
              'SVG requires browser rasterizer fallback, but none was configured.',
            );
          }
          browserRequests++;
          return await fallback.rasterize(input);
        }

        // Use the same renderer's native build only for internally composed
        // full frames. One frame in flight, with WASM as the portable path.
        if (input.actorFallback && process.platform === 'win32' && process.arch === 'x64') {
          try {
            const { renderAsync } = await import('@resvg/resvg-js');
            const image = await renderAsync(input.svg, {
              font: { loadSystemFonts: false },
              fitTo: { mode: 'width', value: input.width },
            });
            if (cancelledIds.delete(input.requestId)) {
              throw new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Rasterization cancelled.');
            }
            if (image.width === input.width && image.height === input.height) {
              return { width: image.width, height: image.height,
                pixelCount: image.width * image.height, pngBytes: image.asPng() };
            }
          } catch (error) {
            if (error instanceof FlaStaticSnapshotRasterizerError) throw error;
            // A missing platform binary or unsupported drawing can still use WASM.
          }
        }
        try {
          await ensureResvgInitialized();
          if (cancelledIds.delete(input.requestId)) {
            throw new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Rasterization cancelled.');
          }

          const svgWithNs = input.svg.replace(/<svg\b[^>]*>/iu, (root) =>
            /\sxmlns\s*=/iu.test(root) ? root : root.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"'),
          );
          const targetWidth = Math.max(1, Math.round(input.width));
          const targetHeight = Math.max(1, Math.round(input.height));
          const drawing = new Resvg(svgWithNs, {
            font: { loadSystemFonts: false },
            fitTo: { mode: 'width', value: targetWidth },
          });
          try {
            const rendered = drawing.render();
            try {
              const pngBytes = new Uint8Array(rendered.asPng());
              const width = rendered.width || targetWidth;
              const height = rendered.height || targetHeight;
              return {
                pngBytes,
                width,
                height,
                pixelCount: width * height,
              };
            } finally {
              rendered.free();
            }
          } finally {
            drawing.free();
          }
        } catch (error) {
          if (error instanceof FlaStaticSnapshotRasterizerError) throw error;
          if (fallback) {
            browserRequests++;
            return await fallback.rasterize(input);
          }
          throw new FlaStaticSnapshotRasterizerError(
            'RENDER_FAILED',
            error instanceof Error ? error.message : String(error),
          );
        }
      } finally {
        activeIds.delete(input.requestId);
        cancelledIds.delete(input.requestId);
      }
    },

    cancel(requestId: string): boolean {
      if (activeIds.has(requestId)) {
        cancelledIds.add(requestId);
      } else {
        // Bound pre-start cancellations so stale/unknown IDs never leak unbounded memory.
        if (cancelledIds.size >= 256) {
          const oldest = cancelledIds.values().next().value;
          if (oldest !== undefined) cancelledIds.delete(oldest);
        }
        cancelledIds.add(requestId);
      }
      return fallback?.cancel?.(requestId) ?? true;
    },

    close(): void {
      activeIds.clear();
      cancelledIds.clear();
      fallback?.close?.();
    },
  };
}
