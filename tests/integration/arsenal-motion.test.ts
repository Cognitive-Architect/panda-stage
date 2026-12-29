import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { createArsenalMotion } from '../../src/main/ipc/arsenal-motion';
import { searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import * as versions from '../../src/main/services/selected-source-version';
import { FlaLibraryOperationSchema, type FlaLibraryOperation } from '../../src/shared/fla-library-api';
import type { FlaStaticSnapshotRasterizeInput } from '../../src/main/services/fla-static-snapshot-render-session';

it('samples a real symbol at reduced size without preempting a formal render, accepting stale versions or substituting nearby names', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-hover-'));
  const source = path.join(root, 'demo.fla');
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument width="2400" height="1800" frameRate="30"><timelines><DOMTimeline name="场景">' +
    '<layers><DOMLayer><frames><DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="飞鸟"/></elements>' +
    '</DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  const frame = (index: number, color: string) => '<DOMFrame index="' + index + '" duration="15"><elements><DOMShape>' +
    '<fills><FillStyle index="1"><SolidColor color="' + color + '"/></FillStyle></fills>' +
    '<edges><Edge fillStyle0="1" edges="!0 0|24000 0|24000 12000|0 12000|0 0"/></edges></DOMShape></elements></DOMFrame>';
  zip.file('LIBRARY/飞鸟.xml', '<DOMSymbolItem name="飞鸟" symbolType="graphic"><timeline><DOMTimeline name="飞鸟">' +
    '<layers><DOMLayer><frames>' + frame(0, '#123456') + frame(15, '#567890').replace('</elements>', '<DOMBitmapInstance libraryItemName="羽毛"/></elements>') + '</frames></DOMLayer></layers>' +
    '</DOMTimeline></timeline></DOMSymbolItem>');
  let busy = true;
  const rasterize = vi.fn(async (input: FlaStaticSnapshotRasterizeInput) => ({
    width: input.width, height: input.height, pixelCount: input.pixelCount, pngBytes: new Uint8Array([1, 2, 3]),
  }));
  const loadMedia = vi.fn(async () => [{
    id: 'fla-media-sticker', name: '羽毛', sourceReference: 'LIBRARY/feather.png', bitmapDataReference: null,
    sourceFormat: 'png' as const, width: 1, height: 1, payload: {
      width: 1, height: 1, mimeType: 'image/png' as const,
      bytes: new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')),
      alpha: { kind: 'opaque' as const, zeroAlphaPixels: 0, partialAlphaPixels: 0 },
    },
  }]);
  const motion = createArsenalMotion({ rasterize, isBusy: () => busy, cancel: vi.fn() }, loadMedia);
  try {
    await writeFile(source, await zip.generateAsync({ type: 'nodebuffer' }));
    const result = await searchDesktopLibrary({ name: 'library.search', roots: [root], scope: 'fla-stage' }, new AbortController().signal);
    if (!result.ok) throw Error(result.message);
    const { sourceVersion } = (result.data.candidates as { sourceVersion: string }[])[0]!;
    const target = { kind: 'motion' as const, relativePath: 'demo.fla', sourceVersion, libraryItemName: '飞鸟', position: 0 };
    expect(await motion.sample(root, target)).toBeNull();
    expect(rasterize).not.toHaveBeenCalled();
    busy = false;
    const sample = await motion.sample(root, target);
    expect(sample).toMatchObject({ kind: 'motion', frameCount: 30, frameIndex: 0, pngBase64: 'AQID' });
    expect(sample?.originalSize?.width).toBeGreaterThan(1000);
    expect(sample?.sourceRect).toMatchObject({ x: -4, y: -4 });
    expect(sample?.heldSpan).toBeUndefined();
    expect(loadMedia).not.toHaveBeenCalled();
    expect(await motion.sample(root, { ...target, position: 1 })).toMatchObject({ frameIndex: 29, heldSpan: true });
    const [first, last] = rasterize.mock.calls.map(([input]) => input);
    expect(first!.width).toBe(320);
    expect(first!.height).toBeLessThan(170);
    expect(first!.svg).toContain('width="320"');
    expect(first!.svg).toContain('#123456');
    expect(last!.svg).toContain('#567890');
    expect(last!.svg).toContain('data:image/png;base64');
    expect(loadMedia).toHaveBeenCalledOnce();
    motion.clear();
    expect(await motion.sample(root, { ...target, position: 1 })).toMatchObject({ frameIndex: 29, pngBase64: 'AQID' });
    expect(loadMedia).toHaveBeenCalledOnce();
    expect(rasterize).toHaveBeenCalledTimes(2);
    expect(await motion.sample(root, { ...target, libraryItemName: '鸟' })).toBeNull();
    const scene = { kind: 'motion' as const, relativePath: target.relativePath, sourceVersion, sourceTimelineIndex: 0, position: 0 };
    const sceneSample = await motion.sample(root, scene);
    expect(sceneSample).toMatchObject({ frameIndex: 0, originalSize: { width: 2400, height: 1800 } });
    expect(sceneSample?.parts?.[0]?.path).toContain('飞鸟');
    expect(sceneSample?.parts?.[0]?.matrix).toMatchObject({ tx: 0, ty: 0 });
    expect(await motion.sample(root, { ...scene, sourceTimelineIndex: 1 })).toBeNull();
    const expectedDigest = createHash('sha256').update(await readFile(source)).digest('hex');
    const guarded = { ...target, expectedDigest };
    let granted = true;
    const permission = () => granted;
    expect(await motion.sample(root, guarded, permission)).toMatchObject({ frameIndex: 0 });
    granted = false;
    expect(await motion.sample(root, guarded, permission)).toBeNull(); // even a previous exact cached frame
    granted = true;
    expect(await motion.sample(root, { ...guarded, expectedDigest: '0'.repeat(64) }, permission)).toBeNull();
    rasterize.mockImplementationOnce(async input => {
      granted = false;
      return { width: input.width, height: input.height, pixelCount: input.pixelCount, pngBytes: new Uint8Array([1, 2, 3]) };
    });
    expect(await motion.sample(root, { ...guarded, position: 1 }, permission)).toBeNull();
    granted = true;
    expect(await motion.sample(root, { ...guarded, position: 1 }, permission)).toMatchObject({ frameIndex: 29 });
    const rendered = rasterize.mock.calls.length;
    // Some Windows filesystems preserve metadata during an in-place same-size
    // rewrite. Emulate that identity collision while retaining real file hashing.
    const original = await readFile(source), replacement = Buffer.from(original);
    replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 1;
    expect(replacement.length).toBe(original.length);
    expect(createHash('sha256').update(replacement).digest('hex')).not.toBe(expectedDigest);
    const metadata = vi.spyOn(versions, 'selectedSourceVersion').mockReturnValue(sourceVersion);
    const asyncPin = vi.spyOn(versions, 'matchesSelectedSource').mockResolvedValue(true);
    const syncPin = vi.spyOn(versions, 'matchesSelectedSourceSync').mockReturnValue(true);
    try {
      await writeFile(source, replacement);
      expect(await motion.sample(root, guarded, permission)).toBeNull(); // old cache hit is refused
      expect(await motion.sample(root, { ...guarded, position: .5 }, permission)).toBeNull(); // old prepared source is refused
      expect(rasterize.mock.calls.length).toBe(rendered);
    } finally { metadata.mockRestore(); asyncPin.mockRestore(); syncPin.mockRestore(); }
    await writeFile(source, 'updated');
    expect(await motion.sample(root, target)).toBeNull();
    expect(rasterize).toHaveBeenCalledTimes(rendered);
  } finally { motion.clear(); await rm(root, { recursive: true, force: true }); }
});

it('compares exactly requested native frame samples on distinct authored clocks without publishing revoked or missing evidence', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-motion-compare-'));
  const { renderSvgPng } = await import('../../src/main/services/SafeImageConversionService');
  let revoked = '', failNext = false, revokeOnPaint = false;
  let paints = 0;
  const permission = (filename: string) => path.basename(filename) !== revoked;
  const motion = createArsenalMotion({
    isBusy: () => false, cancel: vi.fn(), rasterize: async ({ svg, requestId, width, height }) => {
      const input = path.join(root, requestId + '.svg'), output = path.join(root, requestId + '.png');
      await writeFile(input, svg);
      await renderSvgPng(input, output, 320);
      const pngBytes = new Uint8Array(await readFile(output));
      await rm(input); await rm(output);
      paints++;
      if (revokeOnPaint && paints === 2) revoked = 'a.fla';
      if (failNext) { failNext = false; return { width: width + 1, height, pixelCount: (width + 1) * height, pngBytes }; }
      return { width, height, pixelCount: width * height, pngBytes };
    },
  });
  async function source(relativePath: string, fps: number, count: number, color: string, end: string) {
    const zip = new JSZip();
    const shape = (paint: string) => '<DOMShape><fills><FillStyle index="1"><SolidColor color="' + paint +
      '"/></FillStyle></fills><edges><Edge fillStyle0="1" edges="!0 0|2400 0|2400 2400|0 2400|0 0"/></edges></DOMShape>';
    zip.file('DOMDocument.xml', '<DOMDocument width="120" height="120" frameRate="' + fps + '"><timelines><DOMTimeline name="场景"><layers><DOMLayer><frames><DOMFrame index="0" duration="' +
      (count - 1) + '"><elements>' + shape(color) + '</elements></DOMFrame><DOMFrame index="' + (count - 1) +
      '"><elements>' + shape(end) + '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    await writeFile(path.join(root, relativePath), bytes);
    return { relativePath, expectedDigest: createHash('sha256').update(bytes).digest('hex'), frameCount: count, frameIndex: 0, sourceTimelineIndex: 0 };
  }
  try {
    const a = await source('a.fla', 12, 3, '#123456', '#ff0000');
    const b = await source('b.fla', 24, 5, '#123456', '#00ff00');
    const result = await searchDesktopLibrary({ name: 'library.search', roots: [root], scope: 'fla-scenes' }, new AbortController().signal);
    if (!result.ok) throw Error(result.message);
    const candidates = result.data.candidates as { relativePath: string; sourceVersion: string }[];
    const version = (relativePath: string) => candidates.find(row => row.relativePath === relativePath)!.sourceVersion;
    const pair: Extract<FlaLibraryOperation, { kind: 'motion-compare' }> = { kind: 'motion-compare', candidates: [
      { ...a, sourceVersion: version('a.fla'), frameIndex: 2 },
      { ...b, sourceVersion: version('b.fla'), frameIndex: 4 },
    ] };
    expect(FlaLibraryOperationSchema.safeParse(pair).success).toBe(true);
    expect(FlaLibraryOperationSchema.safeParse({ ...pair, candidates: [{...pair.candidates[0], frameIndex: 3}, pair.candidates[1]] }).success).toBe(false);
    revokeOnPaint = true;
    expect(await motion.compare(root, pair, permission)).toBeNull();
    expect(paints).toBe(2);
    revoked = ''; revokeOnPaint = false;
    const observed = await motion.compare(root, pair, permission);
    expect(observed?.samples).toMatchObject([{ frameIndex: 2, frameCount: 3, fps: 12 }, { frameIndex: 4, frameCount: 5, fps: 24 }]);
    expect(observed?.samples[0]?.pngBase64).not.toBe(observed?.samples[1]?.pngBase64);
    // A renderer failure is an explicit missing sample, not a substitute frame.
    failNext = true;
    const missing = await motion.compare(root, { ...pair, candidates: [
      {...pair.candidates[0], frameIndex: 1}, {...pair.candidates[1], frameIndex: 2},
    ] }, permission);
    expect(missing?.samples[0]).toBeNull();
    expect(missing?.samples[1]).toMatchObject({ frameIndex: 2, fps: 24 });
    revoked = 'a.fla';
    expect(await motion.compare(root, pair, permission)).toBeNull();
    revoked = '';
    expect(createHash('sha256').update(await readFile(path.join(root, 'a.fla'))).digest('hex')).toBe(a.expectedDigest);
    expect(createHash('sha256').update(await readFile(path.join(root, 'b.fla'))).digest('hex')).toBe(b.expectedDigest);
  } finally { motion.clear(); await rm(root, { recursive: true, force: true }); }
});
