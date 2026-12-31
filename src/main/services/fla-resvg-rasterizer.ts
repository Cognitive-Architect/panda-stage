import { readFile } from 'node:fs/promises';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import {
  FlaStaticSnapshotRasterizerError,
  type FlaStaticSnapshotRasterizeInput,
  type FlaStaticSnapshotRasterizeOutput,
  type FlaStaticSnapshotRasterizer,
} from './fla-static-snapshot-render-session';

let resvgReady: Promise<void> | undefined;

async function ensureResvgInitialized(): Promise<void> {
  if (!resvgReady) {
    resvgReady = readFile(require.resolve('@resvg/resvg-wasm/index_bg.wasm'))
      .then((bytes) => initWasm(new Uint8Array(bytes)))
      .catch((error) => {
        resvgReady = undefined;
        throw error;
      });
  }
  await resvgReady;
}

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
  readonly fallback?: Pick<FlaStaticSnapshotRasterizer, 'rasterize'> & Partial<Pick<FlaStaticSnapshotRasterizer, 'cancel' | 'close'>>;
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
  const cancelledIds = new Set<string>();

  return {
    async rasterize(input: FlaStaticSnapshotRasterizeInput): Promise<FlaStaticSnapshotRasterizeOutput> {
      if (cancelledIds.delete(input.requestId)) {
        throw new FlaStaticSnapshotRasterizerError('RENDER_CANCELLED', 'Rasterization cancelled.');
      }

      if (requiresBrowserRasterizer(input)) {
        if (!fallback) {
          throw new FlaStaticSnapshotRasterizerError(
            'RENDER_FAILED',
            'SVG requires browser rasterizer fallback, but none was configured.',
          );
        }
        return fallback.rasterize(input);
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
          return fallback.rasterize(input);
        }
        throw new FlaStaticSnapshotRasterizerError(
          'RENDER_FAILED',
          error instanceof Error ? error.message : String(error),
        );
      }
    },

    cancel(requestId: string): boolean {
      cancelledIds.add(requestId);
      return fallback?.cancel?.(requestId) ?? true;
    },

    close(): void {
      cancelledIds.clear();
      fallback?.close?.();
    },
  };
}
