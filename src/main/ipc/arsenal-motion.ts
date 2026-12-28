import { randomUUID } from 'node:crypto';
import type { FlaLibraryOperation, FlaLibraryResult } from '../../shared/fla-library-api';
import type { FlaImportService } from '../services/FlaImportService';
import { createFlaFrameCache } from '../services/fla-static-snapshot-display-list-adapter';
import { createFlaStaticSnapshotBitmapMediaLookup } from '../services/fla-static-snapshot-media-resolver';
import { HashService } from '../services/HashService';
import { readFlaSourceBytes } from '../services/fla-import-preflight-service';
import type { FlaStaticSnapshotRasterizer } from '../services/fla-static-snapshot-render-session';
import {
  buildRenderableTargetDirectory, buildSvgForRenderTarget, prepareFlaStaticSnapshotDisplaySource,
} from '../services/fla-static-snapshot-svg-builder';
import { resolveLibrarySource } from './desktop-automation-library';

type Target = Extract<FlaLibraryOperation, { kind: 'motion' }>;
type Sample = Extract<FlaLibraryResult, { kind: 'motion' }>;
type Painter = Pick<FlaStaticSnapshotRasterizer, 'rasterize' | 'cancel'> & { isBusy(): boolean };

async function prepare(path: string, version: string, signal: AbortSignal) {
  const { bytes, basename } = await readFlaSourceBytes(path, signal, version);
  const execution = { shouldContinue: () => !signal.aborted,
    yieldToEventLoop: () => new Promise<void>(resolve => setImmediate(resolve)) };
  const source = await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview', execution);
  if (!source.ok || signal.aborted) return;
  const directory = await buildRenderableTargetDirectory(bytes, source.source, false, execution);
  if (!directory || signal.aborted) return;
  return { path, version, bytes, basename, run: createFlaFrameCache(), source: source.source, directory,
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
  let timer: NodeJS.Timeout | undefined;
  function clear() {
    current?.abort();
    current = undefined;
    cached = undefined;
    clearTimeout(timer);
  }
  async function sample(root: string, request: Target): Promise<Sample | null> {
    if (painter.isBusy()) return null;
    current?.abort();
    const controller = current = new AbortController();
    const { signal } = controller;
    const { relativePath, sourceVersion, archiveEntry, libraryItemName, sourceTimelineIndex, position } = request;
    clearTimeout(timer);
    try {
      const file = await resolveLibrarySource({ root, relativePath, expectedSource: sourceVersion, archiveEntry },
        false, hashes, signal);
      if (signal.aborted || file.reason || file.kind !== 'fla') return null;
      const key = JSON.stringify([file.source, file.sourceVersion, archiveEntry, sourceTimelineIndex ?? libraryItemName, position]);
      const previous = recent.get(key);
      if (previous) {
        recent.delete(key);
        recent.set(key, previous);
        return previous;
      }
      if (cached?.path !== file.source || cached.version !== file.sourceVersion) {
        cached = undefined;
        const prepared = await prepare(file.source, file.sourceVersion, signal);
        if (!prepared || signal.aborted) return null;
        cached = prepared;
      }
      const prepared = cached;
      const { directory, source, bytes } = prepared;
      const matches = directory.filter(({ descriptor: { target } }) =>
        sourceTimelineIndex === undefined ? target.kind === 'graphic-symbol' && target.sourceLibraryItemName === libraryItemName
          : target.kind === 'scene' && target.sourceTimelineIndex === sourceTimelineIndex);
      if (matches.length !== 1 || painter.isBusy()) return null;
      const { target } = matches[0]!.descriptor;
      const frameIndex = Math.round((target.frameCount - 1) * position);
      const frame = { ...target, selectedFrameIndex: frameIndex };
      let needsBitmap = false;
      let result = await prepared.run(() => buildSvgForRenderTarget(bytes, frame, prepared.media ?? (() => {
        needsBitmap = true;
        return { ok: false, reason: 'missing' };
      }), source));
      if (needsBitmap && loadMedia && !signal.aborted) {
        const media = await loadMedia(bytes, prepared.basename, signal);
        if (signal.aborted || !media.length) return null;
        prepared.media = createFlaStaticSnapshotBitmapMediaLookup(media);
        result = await prepared.run(() => buildSvgForRenderTarget(bytes, frame, prepared.media, source));
      }
      if (!result.ok || signal.aborted || painter.isBusy() || result.staticTexts?.length) return null;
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
        if (signal.aborted || width !== image.width || height !== image.height) return null;
        return remember(key, { kind: 'motion', frameIndex, frameCount: target.frameCount,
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
  return { sample, clear };
}
