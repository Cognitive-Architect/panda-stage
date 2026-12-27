import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { inspectDesktopLibrary, searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

it('distinguishes same-name scenes in an archived drawing without claiming a named symbol exists', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arsenal-scenes-'));
  const signal = new AbortController().signal;
  try {
    const scene = (length: number) => '<DOMTimeline name="落日"><layers><DOMLayer name="渔船"><frames>' +
      '<DOMFrame index="0" duration="' + length + '"><elements><DOMGroup><members><DOMShape/></members></DOMGroup></elements>' +
      '</DOMFrame></frames></DOMLayer><DOMLayer name="山"><frames><DOMFrame index="1"/></frames></DOMLayer></layers></DOMTimeline>';
    const document = '<DOMDocument><timelines>' + scene(12) + scene(3) + '</timelines></DOMDocument>';
    const inner = new JSZip().file('DOMDocument.xml', document);
    const outer = new JSZip().file('稿/海面.fla', await inner.generateAsync({ type: 'nodebuffer' }));
    const file = '海上.zip';
    await writeFile(path.join(root, file), await outer.generateAsync({ type: 'nodebuffer' }));
    await writeFile(path.join(root, '海上.JPEG'), 'unread');
    const search = async (params: object) => {
      const request = DesktopLibraryCommandSchema.parse({ name: 'library.search', roots: [root], file, scope: 'fla-scenes', ...params });
      if (request.name !== 'library.search') throw Error('search expected');
      const result = await searchDesktopLibrary(request, signal);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    expect(await search({ scope: 'fla-stage' })).toMatchObject({ candidates: [], nextCommand: {
      name: 'library.search', params: { roots: [root], file, scope: 'fla-scenes' },
    } });
    expect(await search({ scope: 'fla-stage', search: '不存在' })).not.toHaveProperty('nextCommand');
    const result = await search({ search: '落日' });
    type Result = { code: string; nextCommand: { params: object } };
    const matches = result.candidates as Result[];
    expect(matches).toMatchObject([12, 3].map((frameCount, sourceTimelineIndex) => ({
      relativePath: file, archiveEntry: '稿/海面.fla', companions: [{ relativePath: '海上.JPEG' }],
      scene: { name: '落日', sourceTimelineIndex, frameCount, layerCount: 2 },
      nextCommand: { name: 'library.inspect', params: { relativePath: file, archiveEntry: '稿/海面.fla', sourceTimelineIndex } },
    })));
    expect(matches[0]!.code).not.toBe(matches[1]!.code);
    expect((await search({ search: '海上', limit: 1 })).nextOffset).toBe(1);
    expect((await search({ search: '#' + matches[1]!.code })).candidates).toEqual([matches[1]]);
    expect((await search({ search: '别的文件' })).candidates).toEqual([]);
    const browser = createFlaSymbolBrowser(() => undefined);
    const page = FlaLibraryResultSchema.parse(await browser.read(root, FlaLibraryOperationSchema.parse({
      kind: 'search', file, scenes: true, search: '落日',
    })));
    expect(page).toMatchObject({ kind: 'page', next: null, items: matches.map(({ code }, i) => ({
      code, relativePath: file, archiveEntry: '稿/海面.fla', sourceTimelineIndex: i,
      displayName: '海面 · 落日 · 第 ' + (i + 1) + ' 场', companions: [{ relativePath: '海上.JPEG' }],
    })) });
    expect(JSON.stringify(page)).not.toContain(JSON.stringify(root).slice(1, -1));
    const choice = { kind: 'inspect', relativePath: file, sourceVersion: 'v', sourceTimelineIndex: 0 };
    expect(FlaLibraryOperationSchema.safeParse(choice).success).toBe(true);
    expect(FlaLibraryOperationSchema.safeParse({ ...choice, libraryItemName: '第 1 场' }).success).toBe(false);
    browser.close();
    const params = matches[1]!.nextCommand.params;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.inspect', ...params, libraryItemName: '落日' }).success).toBe(false);
    const inspect = DesktopLibraryCommandSchema.parse({ name: 'library.inspect', ...params, frameIndex: 2 });
    if (inspect.name !== 'library.inspect') throw Error('inspect expected');
    const start = vi.fn(() => ({ ok: true as const, data: { status: 'running' } }));
    await inspectDesktopLibrary(inspect, signal, start);
    expect(start).toHaveBeenCalledWith(expect.stringContaining(file), expect.stringContaining(':sha256:'),
      expect.objectContaining({ sourceTimelineIndex: 1, code: matches[1]!.code, frameIndex: 2 }));
    await writeFile(path.join(root, file), 'changed');
    expect(await inspectDesktopLibrary(inspect, signal, start)).toMatchObject({ ok: false });
    expect(start).toHaveBeenCalledTimes(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});