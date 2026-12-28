import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writePsdBuffer } from 'ag-psd';
import { expect, it } from 'vitest';
import { previewDesktopLibrary, searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { decodePngBufferToRgba } from '../../src/main/services/autorig/RgbaImageCodec';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

function square(red: number, size = 8) {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < data.length; i += 4) data.set([red, 64, 32, 255], i);
  return { data, width: size, height: size };
}

it('shows only usable PSD cuts in original groups and paint order, and pins the exact chosen document', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arsenal-library-psd-'));
  const signal = new AbortController().signal;
  const relativePath = '行人.PSD';
  const file = path.join(root, relativePath);
  try {
    const bytes = writePsdBuffer({ width: 24, height: 24, imageData: square(8, 24), children: [
      { name: '帽子', children: [{ name: '红', left: 6, top: 6, imageData: square(200) }] },
      { name: '衣服', children: [{ name: '红', left: 2, top: 2, imageData: square(128) }] },
      { name: '画稿', hidden: true, imageData: square(76) },
    ] });
    await writeFile(file, bytes);
    await writeFile(path.join(root, '下载中.psd'), 'partial');
    const command = DesktopLibraryCommandSchema.parse({ name: 'library.search', extensions: ['psd'], roots: [root] });
    if (command.name !== 'library.search') throw Error('search expected');
    const list = await searchDesktopLibrary(command, signal);
    if (!list.ok) throw Error(list.message);
    const names = list.data.candidates as { relativePath: string; sourceVersion: string }[];
    expect(names).toHaveLength(2);
    const match = names.find(item => item.relativePath === relativePath)!;
    expect(match).toMatchObject({ kind: 'psd', preview: 'on-demand', extension: 'psd' });
    const candidate = { root, relativePath, expectedSource: match.sourceVersion };
    const preview = async (candidates: object[], select = false) => {
      const request = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates, mode: select ? 'select' : 'preview' });
      if (request.name !== 'library.preview') throw Error('preview expected');
      const result = await previewDesktopLibrary(request, undefined, signal);
      if (!result.ok) throw Error(result.message);
      return result.data.results as { pngBase64: string; psd: { layers: object[] } }[];
    };
    const [result, partial] = await preview([candidate, { root, relativePath: '下载中.psd' }]);
    expect(result).toMatchObject({ status: 'ready', width: 24, height: 24, psd: {
      layers: [
        { name: '红', groups: ['衣服'], layerPath: [1, 0], left: 2, top: 2, width: 8, height: 8 },
        { name: '红', groups: ['帽子'], layerPath: [0, 0], left: 6, top: 6 },
      ],
      omitted: [{ name: '画稿' }],
    } });
    expect(result).toMatchObject({ levels: { preview: 'supported', understand: 'supported', edit: 'supported',
      recompose: 'supported' } });
    expect(partial).toMatchObject({ levels: { preview: 'unverified', edit: 'unverified' } });
    expect(result!.psd.layers[0]).not.toHaveProperty('pngBase64');
    const sample = decodePngBufferToRgba(Buffer.from(result!.pngBase64, 'base64'));
    expect(sample.data[3]).toBe(0);
    expect(sample.data[(3 * sample.width + 3) * 4]).toBe(128);
    expect(sample.data[(8 * sample.width + 8) * 4]).toBe(200);
    expect(partial).toMatchObject({ status: 'metadata-only', reason: 'PSD_PREVIEW_UNAVAILABLE' });
    const [images] = await preview([{ ...candidate, layerImages: true }]);
    expect(images!.psd.layers[0]).toMatchObject({ pngBase64: expect.any(String) });
    const browser = createFlaSymbolBrowser(() => undefined);
    try {
      const browse = (op: object) => browser.read(root, FlaLibraryOperationSchema.parse(op)).then(row => FlaLibraryResultSchema.parse(row));
      expect(await browse({ kind: 'media', filter: 'psd', search: '行人' })).toMatchObject({ items: [{ relativePath, kind: 'psd' }] });
      const picker = await browse({ kind: 'media-preview', relativePath, sourceVersion: match.sourceVersion });
      expect(picker).toMatchObject({ psd: { layers: [
        { layerPath: [1, 0], pngBase64: expect.any(String) }, { layerPath: [0, 0], pngBase64: expect.any(String) },
      ] } });
      expect(picker).not.toHaveProperty('nextCommand');
      expect(JSON.stringify(picker)).not.toContain(root);
    } finally { browser.close(); }
    const [selected] = await preview([candidate], true);
    expect(selected).toMatchObject({ status: 'selected', nextCommand: { name: 'character.autorig.import.psd',
      params: { expectedSourceVersion: expect.stringContaining(':sha256:') } } });
    expect(selected).not.toHaveProperty('pngBase64');
    await writeFile(file, 'new version');
    expect(await preview([candidate], true)).toMatchObject([{ status: 'unavailable', reason: 'SOURCE_CHANGED' }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
