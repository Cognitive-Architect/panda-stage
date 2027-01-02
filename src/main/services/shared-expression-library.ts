import { createHash, randomUUID } from 'node:crypto';
import {
  commandsToSvgPathD, computeFlaShapeRegionBounds, parseSvgPathCommands, parseSvgTransformAttr,
  splitSubpathContours, transformCommands, type FlaShapeBounds,
} from '../../domain/fla-shape-vector';
import type { ProductionCacheManager } from './ProductionCacheManager';
import { preflightFlaWithRecovery } from './fla-preflight-with-recovery';
import { readFlaSourceBytes } from './fla-import-preflight-service';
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
  readonly mouthPoses: Readonly<Partial<Record<'闭口' | '张口' | '大张口', CachedExpressionImage>>>;
  readonly missing: readonly string[];
}

// Existing sheet aliases are source bindings, independent of actor and pose names.
// A new library may use its own symbol names directly.
const expressionSymbols = new Map([
  ['m_smile', '尴尬'], ['m_smug', '1微笑'], ['m_shock', '女恐惧'], ['m_panic', '惊恐'],
  ['m_evil', '狡诈'], ['m_furious', '1愤怒'], ['m_chad', '重复项目文件夹/无语'],
  ['m_cry', '哭泣'], ['m_serious', '1自信'], ['m_pop_eyes', '大惊'], ['m_sweat', '流汗'],
  ['m_deadpan', '撇嘴'], ['m_happy', '大乐'], ['f_laugh', '表情 大 乐了'], ['f_smug', '不屑'], ['f_deadpan', '无语'],
]);

type Fragment = { nodes: string; bounds: FlaShapeBounds };
type FaceFrame = { eyes?: Fragment; mouth?: Fragment };
type LibraryOptions = {
  readonly names?: readonly string[];
  readonly rasterizer: FlaStaticSnapshotRasterizer;
  readonly productionCache?: ProductionCacheManager;
  readonly cacheOwner?: string;
  readonly assertSourceAccess?: (source: string, lexicalOnly: boolean) => void;
  readonly signal?: AbortSignal;
};

function extent(items: readonly { bounds: FlaShapeBounds }[]) {
  const x = Math.min(...items.map(p => p.bounds.x));
  const y = Math.min(...items.map(p => p.bounds.y));
  return { x, y,
    width: Math.max(...items.map(p => p.bounds.x + p.bounds.width)) - x,
    height: Math.max(...items.map(p => p.bounds.y + p.bounds.height)) - y };
}

function viewport(bounds: FlaShapeBounds) {
  const pad = Math.max(bounds.width, bounds.height) * 0.04;
  return [bounds.x - pad, bounds.y - pad, bounds.width + 2 * pad, bounds.height + 2 * pad].join(' ');
}

// The authored paths may be in different local spaces. Split in face space,
// then keep each original transform and paint when rasterizing the two controls.
function faceFragments(svg: string): FaceFrame {
  if (/<(?:defs|image|g|use|text)\b/u.test(svg)) return {};
  const paths: (Fragment & { contours: { d: string; bounds: FlaShapeBounds }[] })[] = [];
  for (const [nodes] of svg.matchAll(/<path\b[^>]+>/gu)) {
    const d = nodes.match(/\bd="([^"]+)"/u)?.[1];
    if (!d) return {};
    const commands = parseSvgPathCommands(d, true);
    if (!commands?.length) return {};
    const matrix = parseSvgTransformAttr(nodes.match(/\btransform="([^"]+)"/u)?.[1]);
    const contours = splitSubpathContours(commands).map(contour => ({
      d: commandsToSvgPathD(contour.commands),
      bounds: computeFlaShapeRegionBounds({
        contours: [{ ...contour, commands: transformCommands(contour.commands, matrix) }], strokes: [],
      }),
    }));
    paths.push({ nodes, bounds: extent(contours), contours });
  }
  if (!paths.length) return {};
  const box = extent(paths);
  const lowerPaths = paths.filter(({ bounds: b }) =>
    b.y + b.height / 2 > box.y + box.height * 0.72 && b.y > box.y + box.height / 2);
  // A single paint path can contain both lip and detached chin contours.
  // Keep the widest lower contour and its overlapping holes, teeth and tongue.
  const lowerContours = lowerPaths.flatMap(p => p.contours);
  const lip = lowerContours.reduce<(typeof lowerContours)[number] | undefined>((best, path) =>
    !best || path.bounds.width > best.bounds.width ? path : best, undefined);
  const mouth = lip ? lowerPaths.flatMap(path => {
    const contours = path.contours.filter(({ bounds: b }) =>
      b.y < lip.bounds.y + lip.bounds.height && b.y + b.height > lip.bounds.y &&
      b.x < lip.bounds.x + lip.bounds.width && b.x + b.width > lip.bounds.x);
    if (!contours.length) return [];
    const nodes = contours.length === path.contours.length ? path.nodes :
      path.nodes.replace(/\bd="[^"]+"/u, 'd="' + contours.map(c => c.d).join(' ') + '"');
    return [{ nodes, bounds: extent(contours) }];
  }) : [];
  const lower = new Set(lowerPaths);
  const eyes = paths.filter(p => !lower.has(p));
  const fragment = (parts: Fragment[]) => parts.length
    ? { nodes: parts.map(p => p.nodes).join(''), bounds: extent(parts) } : undefined;
  return { eyes: fragment(eyes), mouth: fragment(mouth) };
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

    const checked = await preflightFlaWithRecovery(source, abortSignal, randomUUID(), 'library');
    if (!checked.ok) throw checked.error;
    const { preflight } = checked;
    const prepared = await prepareFlaStaticSnapshotDisplaySource(
      preflight.bytes,
      'preview',
      { shouldContinue: () => !abortSignal.aborted, yieldToEventLoop: () => new Promise<void>(resolve => setImmediate(resolve)) },
      preflight.entries,
    );
    abortSignal.throwIfAborted();
    if (!prepared.ok) throw Error(prepared.message);

    this.archiveParses += 1;
    const entry: ParsedLibraryEntry = {
      sourceSha256: source.sha256,
      bytes: preflight.bytes,
      displaySource: prepared.source,
    };
    while (this.parsedBySha.size >= MAX_PARSED_LIBRARIES) {
      const oldest = this.parsedBySha.keys().next().value;
      if (oldest === undefined) break;
      this.parsedBySha.delete(oldest);
    }
    this.parsedBySha.set(source.sha256, entry);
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

  async loadCoreExpressions(options: LibraryOptions & { readonly faceLibraryPath: string }) {
    const library = await this.getPreparedLibrary(options.faceLibraryPath, options.assertSourceAccess, options.signal);
    const symbols = library.displaySource.graphicSymbols;
    const named = [...new Set(['开心', '狡猾', ...(options.names ?? [])])]
      .filter(name => symbols.some(s => s.sourceLibraryItemName === name));
    // Start with an animated expression to find independent mouth poses.
    const animated = symbols.find(s => s.frameSpanIndex.layers.some(layer => layer.spans.length > 1));
    if (animated && !symbols.some(s => named.includes(s.sourceLibraryItemName) && s.frameSpanIndex.layers.some(layer => layer.spans.length > 1))) {
      named.unshift(animated.sourceLibraryItemName);
    }
    if (!named.length && symbols[0]) named.push(symbols[0].sourceLibraryItemName);
    return this.loadExpressions(library, options, named, true);
  }

  async loadExtraExpressions(options: LibraryOptions & { readonly extraFaceLibraryPath: string }) {
    const library = await this.getPreparedLibrary(options.extraFaceLibraryPath, options.assertSourceAccess, options.signal);
    const names = options.names ?? [...expressionSymbols.keys()].filter(alias =>
      library.displaySource.graphicSymbols.some(s => s.sourceLibraryItemName === expressionSymbols.get(alias)));
    return this.loadExpressions(library, options, names, false);
  }

  private async loadExpressions(library: ParsedLibraryEntry, options: LibraryOptions, names: readonly string[], core: boolean) {
    const bundleKey = JSON.stringify([library.sourceSha256, core, names]);
    const cached = this.bundlesByKey.get(bundleKey);
    if (cached) {
      this.memoryHits += 1;
      this.bundlesByKey.delete(bundleKey);
      this.bundlesByKey.set(bundleKey, cached);
      return cached;
    }
    const images: Record<string, CachedExpressionImage> = Object.create(null);
    const mouthPoses: Record<string, CachedExpressionImage> = Object.create(null);
    const missing: string[] = [];
    let best: Fragment[] = [];
    const render = async (target: typeof images, key: string, fragment: Fragment, box: string, width: number, height: number) => {
      options.signal?.throwIfAborted();
      target[key] = await this.rasterizeFragment({
        key, width, height, box, nodes: fragment.nodes, rasterizer: options.rasterizer,
        productionCache: options.productionCache, cacheOwner: options.cacheOwner,
      });
    };
    // Probe other animated mouth sources too, without installing unrelated
    // expressions. Bound extra work in an unfamiliar library.
    const symbols = library.displaySource.graphicSymbols;
    // Prefer candidates with several visible keys before spending any SVG
    // work. Charge actual draws, not symbol position, to the old 8×8 budget.
    const probes = core ? symbols.filter(s => !names.includes(s.sourceLibraryItemName))
      .map(s => ({ name: s.sourceLibraryItemName, changes: s.frameSpanIndex.layers.reduce(
        (n, layer) => layer.visible ? Math.max(n, layer.spans.length) : n, 0) }))
      .filter(p => p.changes > 1).sort((a, b) => Math.min(3, b.changes) - Math.min(3, a.changes))
      .map(p => p.name) : [];
    // Only skip exact duplicate optional timelines. Requested expressions
    // still need their own binding and nested symbols can depend on context.
    const sampledTimelines = new Set<string>();
    let remaining = 64;
    // Leave room for at least nine alternatives even when the first eight
    // are layered timelines with eight keys each.
    const probeLimit = probes.length > 8 ? 7 : 8;
    for (const name of [...names, ...probes]) {
      const requested = names.includes(name);
      if (!requested && (best.length >= 3 || remaining < 2)) break;
      const symbol = symbols.find(s => s.sourceLibraryItemName === name) ??
        symbols.find(s => s.sourceLibraryItemName === expressionSymbols.get(name));
      if (!symbol) { missing.push(name); continue; }
      if (!requested && !symbol.hasNestedSymbol) {
        const timeline = symbol.timelineXml.replace(/^([\s]*<DOMTimeline\s+)name="[^"]*"/u, '$1');
        if (sampledTimelines.has(timeline)) continue;
        sampledTimelines.add(timeline);
      }
      const { sourceLibraryItemName, userLabel, frameCount } = symbol;
      const spans = symbol.frameSpanIndex.layers.flatMap(layer => layer.visible ? layer.spans : []);
      const frames: FaceFrame[] = [];
      const needMouth = core && best.length < 3;
      const last = spans.reduce((highest, span) => Math.max(highest, span.index), 0);
      const sample = new Set([last]);
      if (needMouth) {
        sample.add(0);
        const limit = requested ? 8 : Math.min(remaining, probeLimit);
        // A single brief mouth change can sit between many identical keys.
        // Distinguish authored contents (not DOMFrame index/duration) first.
        const seen = new Set<string>();
        for (const span of spans.sort((a, b) => a.duration - b.duration)) {
          if (sample.size >= limit) break;
          const xml = span.sourceFrame.xml;
          const content = xml.slice(xml.indexOf('>') + 1);
          if (!seen.has(content)) sample.add(span.index);
          seen.add(content);
        }
        // Repeated simple keys cannot add another mouth shape. Keep additional
        // temporal samples for layered or nested drawings that can change in place.
        const timeVarying = symbol.frameSpanIndex.layers.filter(layer => layer.visible).length > 1 ||
          spans.some(span => span.sourceFrame.xml.includes('DOMSymbolInstance'));
        if ((requested || timeVarying) && sample.size < limit) {
          const exposures = [...new Set(spans.map(s => s.index))].sort((a, b) => a - b);
          for (let i = 0; i < exposures.length && i < limit && sample.size < limit; i++)
            sample.add(exposures[Math.floor((exposures.length - 1) * i / (Math.min(limit, exposures.length) - 1 || 1))]!);
        }
      }
      for (const selectedFrameIndex of [...sample].sort((a, b) => a - b)) {
        if (!requested) remaining--;
        options.signal?.throwIfAborted();
        const item = await buildSvgForRenderTarget(library.bytes, {
          kind: 'graphic-symbol', sourceLibraryItemName, userLabel, selectedFrameIndex, frameCount,
          renderTargetId: stableRenderTargetId(library.bytes, ['graphic-symbol', sourceLibraryItemName, userLabel].join('\0')),
          compatibility: ['degraded'],
        }, undefined, library.displaySource);
        frames.push(item.ok ? faceFragments(item.svg) : {});
      }
      const mouths = [...new Map(frames.flatMap(({ mouth }) => mouth ? [[mouth.nodes, mouth] as const] : [])).values()]
        .sort((a, b) => a.bounds.height - b.bounds.height);
      // Eye-only changes do not disqualify a single stable mouth.
      if (needMouth && mouths.length > best.length) best = mouths;
      if (requested) {
        const eyes = frames.at(-1)?.eyes;
        if (eyes) await render(images, name, eyes, viewport(eyes.bounds), 264, 164);
        else missing.push(name);
      }
    }
    if (best.length) {
      const box = viewport(extent(best));
      await render(mouthPoses, '闭口', best[0]!, box, 144, 76);
      if (best.length > 1) await render(mouthPoses, '张口', best[Math.floor(best.length / 2)]!, box, 144, 76);
      if (best.length > 2) await render(mouthPoses, '大张口', best.at(-1)!, box, 144, 76);
    }
    if (core && !mouthPoses['闭口']) missing.push('口型');
    const result: SharedExpressionLoadResult = { sourceSha256: library.sourceSha256, images, mouthPoses, missing };
    this.putBundle(bundleKey, result);
    return result;
  }
}

export const sharedExpressionLibraryCache = new SharedExpressionLibraryCache();
