import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { previewDesktopLibrary, searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

it('groups numbered raster frames per directory, stem and format, keeping holes and ambiguous numbers visible', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arsenal-seq-'));
  const signal = new AbortController().signal;
  const browser = createFlaSymbolBrowser(() => undefined);
  try {
    await mkdir(path.join(root, '镜头'));
    // Directory search and frame listing both work before any pixels can be decoded.
    const files = ['风车_10.png', '风车_8.png', '风车_08.PNG', '风车_14.png', '风车_09.jpg', '风车_7.svg',
      '风车_6.gif', '风车_5.mp4', '风车_.png', '9.webp', '999999999.webp', '镜头/风车_11.png', '镜头/风车_12.png'];
    for (const file of files) await writeFile(path.join(root, file), 'not loaded');
    const search = async (params: object) => {
      const request = DesktopLibraryCommandSchema.parse({ name: 'library.search', roots: [root], scope: 'image-sequences', ...params });
      if (request.name !== 'library.search') throw Error('search expected');
      const result = await searchDesktopLibrary(request, signal);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    const first = await search({ search: '风车_10', limit: 1 });
    const [match] = first.candidates as { relativePath: string; sourceVersion: string; nextCommand: { params: object } }[];
    expect(first.candidates).toHaveLength(1);
    expect(match).toMatchObject({ kind: 'sequence', relativePath: '风车_08.PNG', sequence: {
      prefix: '风车_', count: 4, first: 8, last: 14, missing: 4, duplicates: 1,
      issues: [{ kind: 'duplicate', start: 8, end: 8 }, { kind: 'gap', start: 9, end: 9 }, { kind: 'gap', start: 11, end: 13 }],
    }, nextCommand: { name: 'library.preview' } });
    expect((await search({ extensions: ['webp'] })).candidates).toMatchObject([{ sequence: {
      first: 9, last: 999999999, missing: 999999989, issues: [{ start: 10, end: 999999998 }],
    } }]);
    expect((await search({ search: '风车', limit: 1 })).nextOffset).toBe(1);
    expect((await search({ search: '镜头' })).candidates).toMatchObject([{ sequence: { count: 2, first: 11, last: 12 } }]);
    expect((await search({ scope: undefined, extensions: ['png'] })).candidates).toHaveLength(7);
    const request = DesktopLibraryCommandSchema.parse({ name: 'library.preview', ...match!.nextCommand.params });
    if (request.name !== 'library.preview') throw Error('preview expected');
    const preview = await previewDesktopLibrary(request, undefined, signal);
    if (!preview.ok) throw Error(preview.message);
    expect(preview.data.results).toMatchObject([{ status: 'ready', sequence: { next: null,
      frames: files.slice(0, 4).map((_, i) => ({ number: [8, 8, 10, 14][i], relativePath: files[[2, 1, 0, 3][i]!],
        sourceVersion: expect.any(String) })) } }]);
    const browse = (operation: object) => browser.read(root, FlaLibraryOperationSchema.parse(operation))
      .then(row => FlaLibraryResultSchema.parse(row));
    const media = await browse({ kind: 'media', filter: 'sequence', search: '风车_10' });
    expect(media).toMatchObject({ items: [{ kind: 'sequence', sequence: { count: 4, missing: 4 } }] });
    const select = { kind: 'media-preview', relativePath: match!.relativePath, sourceVersion: match!.sourceVersion,
      sequence: { offset: 1, limit: 2 } };
    const page = await browse(select);
    expect(page).toMatchObject({ sequence: { next: 3, frames: [{ number: 8 }, { number: 10 }] } });
    expect(JSON.stringify(page)).not.toContain(root);
    expect(JSON.stringify(page)).not.toContain('sha256');
    await writeFile(path.join(root, match!.relativePath), 'changed');
    await expect(browse(select)).rejects.toThrow(/变化/u);
  } finally {
    browser.close();
    await rm(root, { recursive: true, force: true });
  }
});