import { createHash, randomUUID } from 'node:crypto';
import type { ProductionCacheManager } from './ProductionCacheManager';
import { preflightFlaBytesAsync, readFlaSourceBytes } from './fla-import-preflight-service';
import type { FlaStaticSnapshotRasterizer } from './fla-static-snapshot-render-session';
import {
  buildSvgForRenderTarget,
  prepareFlaStaticSnapshotDisplaySource,
  stableRenderTargetId,
} from './fla-static-snapshot-svg-builder';
import type { FlaStaticSnapshotDisplaySource } from './fla-static-snapshot-display-list-adapter';

export interface CachedExpressionImage {
  readonly key: string;
  readonly width: number;
  readonly height: number;
  readonly pngBytes: Uint8Array;
  readonly sha256: string;
}

export interface SharedExpressionLoadResult {
  readonly sourceSha256: string;
  readonly images: Readonly<Record<string, CachedExpressionImage>>;
}

export interface ExtraEyeCropSpec {
  readonly alias: string;
  readonly symbol: string;
  readonly first: number;
  readonly after: number;
  readonly box: string;
}

interface ParsedLibraryEntry {
  readonly sourceSha256: string;
  readonly bytes: Uint8Array;
  readonly displaySource: FlaStaticSnapshotDisplaySource;
}

const MAX_PARSED_LIBRARIES = 6;
const MAX_EXPRESSION_BUNDLES = 16;

/**
 * Content-addressed shared expression library cache (#2728).
 * Reads, preflights, and adapts shared expression `.fla` archives ONCE per SHA-256
 * (bypassing hidden Chromium parser windows) and shares rasterized mouth/eye PNGs
 * across all actors and episodes via in-memory LRU + `ProductionCacheManager`.
 */
export class SharedExpressionLibraryCache {
  private readonly parsedBySha = new Map<string, ParsedLibraryEntry>();
  private readonly bundlesByKey = new Map<string, SharedExpressionLoadResult>();
  private archiveParses = 0;
  private memoryHits = 0;

  getStats(): { readonly archiveParses: number; readonly memoryHits: number } {
    return { archiveParses: this.archiveParses, memoryHits: this.memoryHits };
  }

  clear(): void {
    this.parsedBySha.clear();
    this.bundlesByKey.clear();
  }

  private async getPreparedLibrary(
    sourcePath: string,
    assertSourceAccess?: (source: string, lexicalOnly: boolean) => void,
    signal?: AbortSignal,
  ): Promise<ParsedLibraryEntry> {
    const abortSignal = signal ?? new AbortController().signal;
    const source = await readFlaSourceBytes(sourcePath, abortSignal, undefined, assertSourceAccess);
    const existing = this.parsedBySha.get(source.sha256);
    if (existing) {
      this.parsedBySha.delete(source.sha256);
      this.parsedBySha.set(source.sha256, existing);
      return existing;
    }

    const preflight = await preflightFlaBytesAsync(source, abortSignal);
    const prepared = await prepareFlaStaticSnapshotDisplaySource(
      preflight.bytes,
      'preview',
      undefined,
      preflight.entries,
    );
    if (!prepared.ok) throw Error(prepared.message);

    this.archiveParses += 1;
    const entry: ParsedLibraryEntry = {
      sourceSha256: preflight.sha256,
      bytes: preflight.bytes,
      displaySource: prepared.source,
    };
    while (this.parsedBySha.size >= MAX_PARSED_LIBRARIES) {
      const oldest = this.parsedBySha.keys().next().value;
      if (oldest === undefined) break;
      this.parsedBySha.delete(oldest);
    }
    this.parsedBySha.set(preflight.sha256, entry);
    return entry;
  }

  private async rasterizeFragment(options: {
    readonly key: string;
    readonly width: number;
    readonly height: number;
    readonly box: string;
    readonly nodes: string;
    readonly rasterizer: FlaStaticSnapshotRasterizer;
    readonly productionCache?: ProductionCacheManager;
    readonly cacheOwner?: string;
  }): Promise<CachedExpressionImage> {
    const { key, width, height, box, nodes, rasterizer, productionCache, cacheOwner } = options;
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" overflow="hidden" viewBox="' +
      box +
      '" width="' +
      width +
      '" height="' +
      height +
      '">' +
      nodes +
      '</svg>';
    const hash = createHash('sha256').update(svg).digest('hex');
    const descriptor = {
      key: 'face:' + hash,
      category: 'fla-raster' as const,
      projectId: cacheOwner ?? 'shared-expression',
      authorizationScope: 'authorized-local-svg',
      deliverySpecHash: width + 'x' + height,
      dependencyHash: hash,
      pipelineVersion: 'expression-png-1',
      recomputeCostMs: 120,
      allowCrossEpisodeReuse: true,
      extension: 'png',
    };
    const hit = await productionCache?.get(descriptor).catch(() => undefined);
    const pngBytes = hit?.hit
      ? Uint8Array.from(hit.bytes)
      : (await rasterizer.rasterize({ requestId: randomUUID(), svg, width, height, pixelCount: width * height }))
          .pngBytes;
    if (!hit?.hit) {
      await productionCache?.put(descriptor, pngBytes).catch(() => undefined);
    }
    const sha256 = createHash('sha256').update(pngBytes).digest('hex');
    return { key, width, height, pngBytes, sha256 };
  }

  private putBundle(bundleKey: string, result: SharedExpressionLoadResult): void {
    while (this.bundlesByKey.size >= MAX_EXPRESSION_BUNDLES) {
      const oldest = this.bundlesByKey.keys().next().value;
      if (oldest === undefined) break;
      this.bundlesByKey.delete(oldest);
    }
    this.bundlesByKey.set(bundleKey, result);
  }

  async loadCoreExpressions(options: {
    readonly faceLibraryPath: string;
    readonly rasterizer: FlaStaticSnapshotRasterizer;
    readonly productionCache?: ProductionCacheManager;
    readonly cacheOwner?: string;
    readonly assertSourceAccess?: (source: string, lexicalOnly: boolean) => void;
    readonly signal?: AbortSignal;
  }): Promise<SharedExpressionLoadResult> {
    const library = await this.getPreparedLibrary(
      options.faceLibraryPath,
      options.assertSourceAccess,
      options.signal,
    );
    const bundleKey = `core:${library.sourceSha256}`;
    const cached = this.bundlesByKey.get(bundleKey);
    if (cached) {
      this.memoryHits += 1;
      this.bundlesByKey.delete(bundleKey);
      this.bundlesByKey.set(bundleKey, cached);
      return cached;
    }

    const images: Record<string, CachedExpressionImage> = {};
    for (const [name, frame, first, after] of [
      ['开心', 0, 3, 8],
      ['开心', 3, 3, 5],
      ['狡猾', 3, 0, 2],
    ] as const) {
      const item = await buildSvgForRenderTarget(
        library.bytes,
        {
          kind: 'graphic-symbol',
          sourceLibraryItemName: name,
          userLabel: name,
          renderTargetId: stableRenderTargetId(library.bytes, 'graphic-symbol\0' + name + '\0' + name),
          selectedFrameIndex: frame,
          frameCount: 6,
          compatibility: ['degraded'],
        },
        undefined,
        library.displaySource,
      );
      if (!item.ok) throw Error(item.message);
      const paths = [...item.svg.matchAll(/<path\b[^>]+>/gu)].map((match) => match[0]);
      for (const mouth of [true, false]) {
        if (mouth ? name !== '开心' : frame !== 3) continue;
        const key = mouth ? (frame === 3 ? '闭口' : '张口') : name;
        const [width, height, box] = mouth
          ? ([144, 76, '32 74 72 38'] as const)
          : ([264, 164, '-5 -5 132 82'] as const);
        const nodes = paths.filter((_, index) => (index >= first && index < after) === mouth).join('');
        if (!nodes || paths.length < after) throw Error('表情库版本不符：' + key);
        images[key] = await this.rasterizeFragment({
          key,
          width,
          height,
          box,
          nodes,
          rasterizer: options.rasterizer,
          productionCache: options.productionCache,
          cacheOwner: options.cacheOwner,
        });
      }
    }

    const result: SharedExpressionLoadResult = { sourceSha256: library.sourceSha256, images };
    this.putBundle(bundleKey, result);
    return result;
  }

  async loadExtraExpressions(options: {
    readonly extraFaceLibraryPath: string;
    readonly prefix: string;
    readonly crops: readonly ExtraEyeCropSpec[];
    readonly rasterizer: FlaStaticSnapshotRasterizer;
    readonly productionCache?: ProductionCacheManager;
    readonly cacheOwner?: string;
    readonly assertSourceAccess?: (source: string, lexicalOnly: boolean) => void;
    readonly signal?: AbortSignal;
  }): Promise<SharedExpressionLoadResult> {
    const library = await this.getPreparedLibrary(
      options.extraFaceLibraryPath,
      options.assertSourceAccess,
      options.signal,
    );
    const matchingCrops = options.crops.filter((crop) => crop.alias.startsWith(options.prefix));
    const cropsKey = createHash('sha256')
      .update(
        JSON.stringify(
          matchingCrops.map((crop) => [crop.alias, crop.symbol, crop.first, crop.after ?? null, crop.box]),
        ),
      )
      .digest('hex')
      .slice(0, 16);
    const bundleKey = `extra:${library.sourceSha256}:${options.prefix}:${cropsKey}`;
    const cached = this.bundlesByKey.get(bundleKey);
    if (cached) {
      this.memoryHits += 1;
      this.bundlesByKey.delete(bundleKey);
      this.bundlesByKey.set(bundleKey, cached);
      return cached;
    }

    const images: Record<string, CachedExpressionImage> = {};
    for (const crop of options.crops) {
      if (!crop.alias.startsWith(options.prefix)) continue;
      const item = await buildSvgForRenderTarget(
        library.bytes,
        {
          kind: 'graphic-symbol',
          sourceLibraryItemName: crop.symbol,
          userLabel: crop.symbol,
          renderTargetId: stableRenderTargetId(library.bytes, 'graphic-symbol\0' + crop.symbol + '\0' + crop.symbol),
          selectedFrameIndex: 3,
          frameCount: crop.alias === 'm_panic' ? 7 : 6,
          compatibility: ['degraded'],
        },
        undefined,
        library.displaySource,
      );
      if (!item.ok) throw Error(item.message);
      const paths = [...item.svg.matchAll(/<path\b[^>]+>/gu)].map((match) => match[0]);
      if (paths.length < crop.after) throw Error('表情库版本不符：' + crop.alias);
      const [, , w, h] = crop.box.split(' ').map(Number);
      images[crop.alias] = await this.rasterizeFragment({
        key: crop.alias,
        width: w! * 2,
        height: h! * 2,
        box: crop.box,
        nodes: paths.slice(crop.first, crop.after).join(''),
        rasterizer: options.rasterizer,
        productionCache: options.productionCache,
        cacheOwner: options.cacheOwner,
      });
    }

    const result: SharedExpressionLoadResult = { sourceSha256: library.sourceSha256, images };
    this.putBundle(bundleKey, result);
    return result;
  }
}

export const sharedExpressionLibraryCache = new SharedExpressionLibraryCache();
