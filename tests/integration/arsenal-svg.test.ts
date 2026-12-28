import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { readLibrarySvg, previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { convertImageToDerivedPng } from '../../src/main/services/SafeImageConversionService';
import { FFmpegThumbnailGenerator } from '../../src/main/services/ThumbnailService';
import { decodePngBufferToRgba } from '../../src/main/services/autorig/RgbaImageCodec';

const svg = `<svg width="200" height="160" viewBox="0 0 100 80">
  <g transform="translate(50 10)">
    <path d="M0 0L-40 20L0 60Z" fill="#e75a49" stroke="#27374d" stroke-width="4"/>
    <path d="M0 0L40 20L0 60Z" fill="#29a99a" stroke="#27374d" stroke-width="4"/>
  </g>
</svg>`;

it('keeps SVG path colours, transforms, stroke and alpha in the preview and adopted PNG', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-kite-')));
  try {
    const relativePath = '纸鸢.svg', input = path.join(root, relativePath), png = path.join(root, 'picture.png');
    await writeFile(input, svg);
    const generator = new FFmpegThumbnailGenerator('unused', 100);
    const preview = async () => {
      const r = await previewDesktopLibrary({ name: 'library.preview', candidates: [{ root, relativePath }] },
        generator, new AbortController().signal);
      if (!r.ok) throw Error(r.message);
      return (r.data.results as { status: string; pngBase64: string }[])[0]!;
    };
    const result = await preview();
    expect(result).toMatchObject({ status: 'ready', width: 200, height: 160, nextCommand: { name: 'asset.import' } });
    await convertImageToDerivedPng(input, 'svg', png);
    for (const [bytes, scale] of [[Buffer.from(result.pngBase64, 'base64'), 1], [await readFile(png), 2]] as const) {
      const { width, height, data } = decodePngBufferToRgba(bytes);
      expect([width, height]).toEqual([100 * scale, 80 * scale]);
      const pixel = (x: number, y: number) => {
        const i = (y * width + x) * scale * 4;
        return Array.from(data.slice(i, i + 4));
      };
      expect(pixel(30, 30)).toEqual([231, 90, 73, 255]);
      expect(pixel(70, 30)).toEqual([41, 169, 154, 255]);
      expect(pixel(50, 30)).toEqual([39, 55, 77, 255]);
      expect(pixel(1, 1)[3]).toBe(0);
    }
    expect(await readFile(input, 'utf8')).toBe(svg);
    await writeFile(input, svg.replace('<g ', '<script>unsafe()</script><g '));
    expect((await preview()).status).toBe('unavailable');
    await expect(convertImageToDerivedPng(input, 'svg', png)).rejects.toThrow('script');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('browses SVG in pictures, matches companions and ranks its rendered pixels without sending XML to the grid', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-svg-')));
  const index = createDesktopLibraryDirectoryIndex();
  const thumbnail = new FFmpegThumbnailGenerator('unused', 100);
  const visual = createLibraryVisualSearch(root, index, async (file, side) => {
    const decoded = decodePngBufferToRgba(await readFile(file));
    expect(decoded.width).toBe(100);
    return Buffer.alloc(side * side * 4, 255);
  }, thumbnail);
  const browser = createFlaSymbolBrowser(() => undefined, () => thumbnail, index, { visual, thumbnail });
  const relativePath = '迎风.SVG';
  try {
    await writeFile(path.join(root, relativePath), svg);
    await writeFile(path.join(root, '迎风.fla'), 'companion');
    const page = FlaLibraryResultSchema.parse(await browser.read(root, { kind: 'visual' }));
    if (page.kind !== 'pictures') throw Error('Expected pictures');
    expect(page.items).toMatchObject([{ relativePath, related: ['迎风.fla'] }]);
    const sourceVersion = page.items[0]!.sourceVersion;
    const request = { kind: 'thumbnail' as const, relativePath, sourceVersion, preferBitmap: true };
    const preview = await browser.read(root, request);
    expect(preview).toMatchObject({ kind: 'thumbnail', pngBase64: expect.stringMatching(/^iVBOR/u) });
    expect(JSON.stringify(preview)).not.toContain('<svg');
    const editable = { kind: 'editable-svg' as const, relativePath, sourceVersion };
    expect(FlaLibraryResultSchema.parse(await browser.read(root, editable))).toMatchObject({
      kind: 'editable-svg', svg, sourceVersion: expect.stringContaining(':sha256:'),
    });
    const result = await browser.read(root, { kind: 'visual', reference: { relativePath, sourceVersion } });
    expect(result).toMatchObject({ kind: 'pictures', method: 'color-layout', scanned: 1, items: [{ relativePath }] });
    await writeFile(path.join(root, relativePath), 'changed');
    await expect(browser.read(root, request)).rejects.toThrow();
    await expect(browser.read(root, editable)).rejects.toThrow();
  } finally {
    browser.close();
    await visual.close();
    index.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('binds editable SVG to the inspected library file and its exact contents', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-svg-select-')));
  const relativePath = '迎风.SVG';
  const file = path.join(root, relativePath);
  const signal = new AbortController().signal;
  try {
    await writeFile(file, svg);
    const selected = await previewDesktopLibrary({ name: 'library.preview', mode: 'select',
      candidates: [{ root, relativePath, expectedSource: selectedSourceVersion(await stat(file, { bigint: true })) }] },
      new FFmpegThumbnailGenerator('unused', 100), signal);
    if (!selected.ok) throw Error(selected.message);
    const first = (selected.data.results as { editableSvg: { root: string; relativePath: string; expectedSource: string } }[])[0]!;
    expect(first.editableSvg).toMatchObject({ relativePath, root, expectedSource: expect.stringContaining(':sha256:') });
    expect(JSON.stringify(first)).not.toContain('<svg');
    const read = () => readLibrarySvg(first.editableSvg, signal);
    expect((await read()).svg).toContain('#e75a49');
    await expect(readLibrarySvg({ ...first.editableSvg, expectedSource: first.editableSvg.expectedSource.replace(/:[a-f0-9]{64}$/u,
      ':' + '0'.repeat(64)) }, signal)).rejects.toThrow();
    await expect(readLibrarySvg({ ...first.editableSvg, relativePath: '../迎风.SVG' }, signal)).rejects.toThrow();
    await writeFile(file, svg.replace('#e75a49', '#ffaa00'));
    await expect(read()).rejects.toThrow();
    await writeFile(file, svg.replace('<g ', '<script>bad()</script><g '));
    await expect(readLibrarySvg({ root, relativePath, expectedSource: selectedSourceVersion(await stat(file, { bigint: true })) },
      signal)).rejects.toThrow(/script/iu);
  } finally { await rm(root, { recursive: true, force: true }); }
});
