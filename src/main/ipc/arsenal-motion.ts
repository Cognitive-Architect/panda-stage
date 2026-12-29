import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { matchesSelectedSourceSync, splitSelectedSourceVersion } from '../services/selected-source-version';
import type { FlaLibraryOperation, FlaLibraryResult } from '../../shared/fla-library-api';
import type { FlaImportService } from '../services/FlaImportService';
import { createFlaFrameCache } from '../services/fla-static-snapshot-display-list-adapter';
import { createFlaStaticSnapshotBitmapMediaLookup } from '../services/fla-static-snapshot-media-resolver';
import { HashService } from '../services/HashService';
import { findCoveringSpan } from '../services/fla-timeline-frame-span-resolver';
import type { FlaResolvedDisplayList, FlaResolvedDisplayNode } from '../services/fla-display-list-resolver';
import { readFlaSourceBytes } from '../services/fla-import-preflight-service';
import type { FlaStaticSnapshotRasterizer } from '../services/fla-static-snapshot-render-session';
import {
  buildRenderableTargetDirectory, buildSvgForRenderTarget, prepareFlaStaticSnapshotDisplaySource,
} from '../services/fla-static-snapshot-svg-builder';
import { resolveLibrarySource } from './desktop-automation-library';

type Target = Extract<FlaLibraryOperation, { kind: 'motion' }>;
type Compare = Extract<FlaLibraryOperation, { kind: 'motion-compare' }>;
type Compared = Extract<FlaLibraryResult, { kind: 'motion-compare' }>;
type Sample = Extract<FlaLibraryResult, { kind: 'motion' }>;
type Painter = Pick<FlaStaticSnapshotRasterizer, 'rasterize' | 'cancel'> & { isBusy(): boolean };

/** Only unique authored paths identify an attachment across adjacent frames.
 * Ambiguous or flattened drawings remain available for visual tracking. */
export function auditionParts(display: FlaResolvedDisplayList): NonNullable<Sample['parts']> {
  type Part = NonNullable<Sample['parts']>[number];
  const found = new Map<string, Part | null>();
  function collect(nodes: readonly FlaResolvedDisplayNode[], parents: string[]) {
    for (const node of nodes) {
      if (node.kind === 'group' && (node.opaque || node.opacity === 0 || node.scale9Grid)) continue;
      const name = node.kind === 'group' ? node.symbolLibraryItemName : node.kind === 'bitmap' ? node.libraryItemName : undefined;
      const path = name ? [...parents, name] : parents;
      const key = JSON.stringify(path);
      if ((name || node.kind === 'shape' && parents.length === 1 && nodes.length === 1 && /手|腕|眼|腿|脚|袖|骨|hand|eye|foot|bone/iu.test(parents[0]!)) &&
          key.length <= 500 && (found.size < 64 || found.has(key)))
        found.set(key, found.has(key) ? null : { path: key, matrix: node.worldTransform });
      if (node.kind === 'group') collect(node.children, path);
    }
  }
  for (const layer of display.layers) collect(layer.children, [layer.name]);
  return [...found.values()].filter(part => part !== null);
}

async function prepare(path: string, version: string, signal: AbortSignal) {
  const { bytes, basename, sha256 } = await readFlaSourceBytes(path, signal, version);
  const execution = { shouldContinue: () => !signal.aborted,
    yieldToEventLoop: () => new Promise<void>(resolve => setImmediate(resolve)) };
  const source = await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview', execution);
  if (!source.ok || signal.aborted) return;
  const directory = await buildRenderableTargetDirectory(bytes, source.source, false, execution);
  if (!directory || signal.aborted) return;
  return { path, version, bytes, basename, sha256, run: createFlaFrameCache(), source: source.source, directory,
    media: undefined as ReturnType<typeof createFlaStaticSnapshotBitmapMediaLookup> | undefined };
}

// Keep one prepared display source for the current hover. It has no inspection
// lease and cannot create a commit receipt, replace a chosen frame or retain a project.
export function createArsenalMotion(painter: Painter, loadMedia?: FlaImportService['readPreviewMedia']) {
  const hashes = new HashService();
  // Retain small, finished samples only. A fresh root and file-version check
  // precedes every hit, including when the library is reopened.
  const recent = new Map<string, Sample>();
  let chars = 0;
  function remember(key: string, value: Sample) {
    recent.set(key, value);
    chars += value.pngBase64.length + key.length;
    while (recent.size > 128 || chars > 16 * 1024 * 1024) {
      const oldest = recent.keys().next().value!;
      chars -= recent.get(oldest)!.pngBase64.length + oldest.length;
      recent.delete(oldest);
    }
    return value;
  }
  let cached: Awaited<ReturnType<typeof prepare>>;
  let current: AbortController | undefined;
  let comparing: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;
  function clear() {
    current?.abort();
    comparing?.abort();
    comparing = undefined;
    current = undefined;
    cached = undefined;
    clearTimeout(timer);
  }
  async function sample(root: string, request: Target, mayPreview?: (source: string) => boolean, comparison?: AbortSignal): Promise<Sample | null> {
    if (comparing && comparison !== comparing.signal || comparison?.aborted || painter.isBusy()) return null;
    current?.abort();
    const controller = current = new AbortController();
    const { signal } = controller;
    const { relativePath, sourceVersion, archiveEntry, libraryItemName, sourceTimelineIndex, position, expectedDigest } = request;
    clearTimeout(timer);
    try {
      const lexical = path.resolve(root, relativePath);
      if (expectedDigest && (!mayPreview || !mayPreview(lexical) || archiveEntry || !/\.fla$/iu.test(relativePath))) return null;
      const candidate = { root, relativePath, expectedSource: sourceVersion, archiveEntry };
      const file = await resolveLibrarySource(candidate, !!expectedDigest, hashes, signal, expectedDigest ? mayPreview : undefined);
      if (signal.aborted || file.reason || file.kind !== 'fla' ||
          expectedDigest && splitSelectedSourceVersion(file.selectedVersion).digest !== expectedDigest) return null;
      const authorized = () => !expectedDigest || !!mayPreview && mayPreview(lexical) && mayPreview(file.source) &&
        matchesSelectedSourceSync(lexical, file.sourceVersion, file.source);
      if (!authorized()) return null;
      const key = JSON.stringify([file.source, file.sourceVersion, archiveEntry, sourceTimelineIndex ?? libraryItemName, position, expectedDigest]);
      const previous = recent.get(key);
      if (previous) {
        recent.delete(key);
        recent.set(key, previous);
        return previous;
      }
      if (cached?.path !== file.source || cached.version !== file.sourceVersion || expectedDigest && cached.sha256 !== expectedDigest) {
        cached = undefined;
        const prepared = await prepare(file.source, file.sourceVersion, signal);
        if (!prepared || signal.aborted || expectedDigest && prepared.sha256 !== expectedDigest || !authorized()) return null;
        cached = prepared;
      }
      const prepared = cached;
      if (!authorized()) return null;
      const { directory, source, bytes } = prepared;
      const matches = directory.filter(({ descriptor: { target } }) =>
        sourceTimelineIndex === undefined ? target.kind === 'graphic-symbol' && target.sourceLibraryItemName === libraryItemName
          : target.kind === 'scene' && target.sourceTimelineIndex === sourceTimelineIndex);
      if (matches.length !== 1 || painter.isBusy()) return null;
      const { target } = matches[0]!.descriptor;
      const frameIndex = Math.round((target.frameCount - 1) * position);
      const frame = { ...target, selectedFrameIndex: frameIndex };
      let parts: Sample['parts'];
      const observeDisplayList = (display: FlaResolvedDisplayList) => { parts = auditionParts(display); };
      let needsBitmap = false;
      let result = await prepared.run(() => buildSvgForRenderTarget(bytes, frame, prepared.media ?? (() => {
        needsBitmap = true;
        return { ok: false, reason: 'missing' };
      }), source, { observeDisplayList }));
      if (needsBitmap && loadMedia && !signal.aborted && authorized()) {
        const media = await loadMedia(bytes, prepared.basename, signal);
        if (signal.aborted || !media.length || !authorized()) return null;
        prepared.media = createFlaStaticSnapshotBitmapMediaLookup(media);
        result = await prepared.run(() => buildSvgForRenderTarget(bytes, frame, prepared.media, source, { observeDisplayList }));
      }
      if (!result.ok || signal.aborted || painter.isBusy() || result.staticTexts?.length || !authorized()) return null;
      // Only change the outer viewport of the trusted, Main-generated SVG.
      // Its viewBox and nested transforms still describe the authored drawing.
      const scale = Math.min(1, 320 / Math.max(result.width, result.height));
      const width = Math.max(1, Math.round(result.width * scale)), height = Math.max(1, Math.round(result.height * scale));
      const svg = result.svg.replace(/<svg\b[^>]+>/u, tag =>
        tag.replace(/ width="[^"]+"/u, ' width="' + width + '"').replace(/ height="[^"]+"/u, ' height="' + height + '"'));
      const requestId = randomUUID();
      const cancel = () => painter.cancel(requestId);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const image = await painter.rasterize({ requestId, svg, width, height, pixelCount: width * height });
        if (signal.aborted || width !== image.width || height !== image.height || !authorized()) return null;
        if (expectedDigest) {
          // A native paint may yield; a same-metadata overwrite must not
          // publish or cache a frame from the previously prepared bytes.
          const final = await resolveLibrarySource(candidate, true, hashes, signal, mayPreview);
          if (signal.aborted || final.reason || final.source !== file.source ||
              splitSelectedSourceVersion(final.selectedVersion).digest !== expectedDigest || !authorized()) return null;
        }
        const fps = source.sourceFrameRate;
        const timeline = target.kind === 'graphic-symbol'
          ? source.graphicSymbols.find(row => row.sourceLibraryItemName === target.sourceLibraryItemName)
          : source.sceneTimelines.find(row => row.index === target.sourceTimelineIndex);
        const spans = timeline?.frameSpanIndex?.layers.filter(layer => layer.visible)
          .map(layer => findCoveringSpan(layer.spans, frameIndex)).filter(span => span !== null);
        // A direct held span can still contain a nested animation. The player
        // labels a hold only if successive source poses also actually match.
        const held = spans?.length && spans.every(span => span.index < frameIndex && span.tweenType === 'none');
        return remember(key, { kind: 'motion', frameIndex, frameCount: target.frameCount,
          sourceRect: result.composition.framing.viewBox, ...(held && { heldSpan: true as const }),
          ...(parts?.length && { parts }),
          ...(fps && Number.isFinite(fps) && fps > 0 && { fps }),
          originalSize: { width: result.width, height: result.height }, pngBase64: Buffer.from(image.pngBytes).toString('base64') });
      } finally { signal.removeEventListener('abort', cancel); }
    } catch {
      // A damaged or unavailable sample leaves the still and exact inspection usable.
      return null;
    } finally {
      if (current === controller) {
        current = undefined;
        timer = setTimeout(clear, 30_000);
        timer.unref();
      }
    }
  }
  // A pair is a single explicit sampling operation. Each native raster must
  // match the requested source range. A failed render remains an absent frame,
  // while a changed or revoked source invalidates the *entire* result.
  async function compare(root: string, request: Compare, mayPreview: (source: string) => boolean): Promise<Compared | null> {
    clear();
    if (painter.isBusy()) return null;
    const operation = comparing = new AbortController(), { signal } = operation;
    const results: [Sample | null, Sample | null] = [null, null];
    try {
      for (const [index, target] of request.candidates.entries()) {
        if (signal.aborted || target.archiveEntry || !/\.fla$/iu.test(target.relativePath) ||
            !mayPreview(path.resolve(root, target.relativePath))) return null;
        const { frameIndex, frameCount, ...identity } = target;
        const result = await sample(root, { kind: 'motion', ...identity,
          position: frameCount === 1 ? 0 : frameIndex / (frameCount - 1) }, mayPreview, signal);
        if (signal.aborted) return null;
        if (result?.frameIndex === frameIndex && result.frameCount === frameCount) results[index] = result;
      }
      const pins = new Map<string, { lexical: string; source: string; version: string }>();
      for (const target of request.candidates) {
        const lexical = path.resolve(root, target.relativePath);
        if (signal.aborted || !mayPreview(lexical)) return null;
        const key = JSON.stringify([lexical, target.sourceVersion, target.expectedDigest]);
        if (pins.has(key)) continue;
        const result = await resolveLibrarySource({ root, relativePath: target.relativePath,
          expectedSource: target.sourceVersion }, true, hashes, signal, mayPreview);
        if (signal.aborted || result.reason || result.kind !== 'fla' ||
          splitSelectedSourceVersion(result.selectedVersion).digest !== target.expectedDigest) return null;
        pins.set(key, { lexical, source: result.source, version: result.sourceVersion });
      }
      if (signal.aborted || [...pins.values()].some(row => !mayPreview(row.lexical) || !mayPreview(row.source) ||
          !matchesSelectedSourceSync(row.lexical, row.version, row.source))) return null;
      return { kind: 'motion-compare', samples: results };
    } catch {
      return null;
    } finally {
      if (comparing === operation) comparing = undefined;
    }
  }
  return { sample, compare, clear };
}
