import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

async function source(name: string) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="480" height="320" frameRate="30">' +
    '<symbols><Include href="' + name + '.xml"/></symbols><timelines><DOMTimeline name="外景"><layers><DOMLayer name="角色"><frames>' +
    '<DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="' + name + '" symbolType="graphic"/></elements></DOMFrame>' +
    '</frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  zip.file('LIBRARY/' + name + '.xml', '<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="' + name +
    '" symbolType="graphic"><timeline><DOMTimeline name="' + name + '"><layers/></DOMTimeline></timeline></DOMSymbolItem>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

it('returns exact original symbols and separately ranked pictures under the same explicit path, without substituting either', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-combined-search-')));
  const index = createDesktopLibraryDirectoryIndex(root);
  const shelf = createArsenalShelf(root, async () => Buffer.from([1]));
  const visual = createLibraryVisualSearch(root, index, async (_file, side) => Buffer.alloc(side * side * 4, 255));
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual });
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: root,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', getWindow: () => null,
    libraryDirectoryIndex: index, libraryVisualSearch: visual, libraryShelf: shelf });
  try {
    await Promise.all(['机甲', '其他', '机甲/私人'].map(async folder => mkdir(path.join(root, folder), { recursive: true })));
    await Promise.all([
      writeFile(path.join(root, '机甲/甲.fla'), await source('甲/背面')),
      writeFile(path.join(root, '机甲/乙.fla'), await source('乙/背面')),
      writeFile(path.join(root, '机甲/部分.fla'), await source('甲/背面变化')),
      writeFile(path.join(root, '其他/丙.fla'), await source('甲/背面')),
    ]);
    const png = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
    for (const file of ['机甲/甲.png', '机甲/相似.png', '其他/相似.png', '机甲/私人/相似.png']) await writeFile(path.join(root, file), png);
    await shelf.setAgentPreview(path.join(root, '机甲/私人'), false);
    const descriptor = path.join(root, (await readdir(root)).find(name => name.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(descriptor);
    const query = { roots: [root], scope: 'fla-stage', search: '背面', pathFilter: '机甲/',
      semantic: { text: '钢铁机器人', method: 'color-layout', references: [{ root, relativePath: '机甲/甲.png' }] } };
    const result = (await run('library.search', query)).data;
    expect(result.exactBasis).toBe('name-or-code');
    expect(result.candidates.map((row: { relativePath: string }) => row.relativePath).sort()).toEqual(['机甲/乙.fla', '机甲/甲.fla'].sort());
    expect(result.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ matchBasis: 'exact-leaf-name', symbol: expect.objectContaining({ libraryItemName: '甲/背面' }),
        nextCommand: { name: 'library.inspect', params: { root, relativePath: '机甲/甲.fla', libraryItemName: '甲/背面', expectedSource: expect.any(String) } } }),
      expect.objectContaining({ matchBasis: 'exact-leaf-name', symbol: expect.objectContaining({ libraryItemName: '乙/背面' }) }),
    ]));
    expect(result.similar).toMatchObject({ ok: true, data: { method: 'color-layout', limitations: ['TEXT_MODEL_UNAVAILABLE'],
      candidates: expect.arrayContaining([
        expect.objectContaining({ relativePath: '机甲/甲.png', relation: 'visual-similarity',
          nextCommand: { name: 'library.preview', params: { candidates: [{ root, relativePath: '机甲/甲.png', expectedSource: expect.any(String) }] } } }),
        expect.objectContaining({ relativePath: '机甲/相似.png' }),
      ]) } });
    expect(result.similar.data.candidates.map((row: { relativePath: string }) => row.relativePath).sort()).toEqual(['机甲/甲.png', '机甲/相似.png'].sort());
    expect((await run('library.search', { ...query, search: '甲/背面' })).data.candidates)
      .toMatchObject([{ matchBasis: 'exact-library-name', relativePath: '机甲/甲.fla' }]);
    // An explicit file/ZIP is a narrower scope than the selected root.
    // Combined search must never silently broaden it into a sibling image scan.
    const scopedVisual = vi.spyOn(visual, 'search');
    const scoped = (await run('library.search', { ...query, file: '机甲/甲.fla' })).data;
    expect(scoped.candidates).toMatchObject([{ relativePath: '机甲/甲.fla' }]);
    expect(scoped.similar).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(scopedVisual).not.toHaveBeenCalled();
    scopedVisual.mockRestore();
    const absent = (await run('library.search', { ...query, search: '没有这个原名', semantic: { text: '相似' } })).data;
    expect(absent.candidates).toEqual([]);
    expect(absent.similar).toMatchObject({ ok: true, data: { method: 'filename', visualCoverage: 0 } });
    const noName = (await run('library.search', { ...query, search: undefined })).data;
    expect(noName).toMatchObject({ exactBasis: 'not-requested', candidates: [], similar: { ok: true, data: { method: 'color-layout' } } });
    // The real native picker independently uses these same existing routes.
    const exactPage = FlaLibraryResultSchema.parse(await browser.read(root, {
      kind: 'search', search: '背面', exactName: true, pathFilter: '机甲/',
    }));
    expect(exactPage).toMatchObject({ kind: 'page', items: [
      expect.objectContaining({ libraryItemName: expect.stringMatching(/^[甲乙]\/背面$/u) }),
      expect.objectContaining({ libraryItemName: expect.stringMatching(/^[甲乙]\/背面$/u) }),
    ] });
    const picturePage = FlaLibraryResultSchema.parse(await browser.read(root, {
      kind: 'visual', pathFilter: '机甲/', text: '机甲战士',
      reference: { relativePath: '机甲/甲.png', sourceVersion: result.similar.data.candidates.find((row: { relativePath: string }) =>
        row.relativePath === '机甲/甲.png').sourceVersion },
    }));
    expect(picturePage).toMatchObject({ kind: 'pictures', method: 'color-layout', items: expect.arrayContaining([
      expect.objectContaining({ relativePath: '机甲/甲.png' }),
    ]) });
    expect(await readFile(path.join(root, '机甲/甲.png'))).toEqual(png);
    // Seed an exact retained record through the formal shelf and exercise
    // both late-revoke and source-version changes during the independent
    // visual operation. Name search itself must not publish earlier counts.
    const candidate = result.candidates.find((row: { relativePath: string }) => row.relativePath === '机甲/甲.fla');
    const sourcePath = path.join(root, candidate.relativePath);
    const writeBytes = await readFile(sourcePath);
    const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director',
      () => ({ sourcePath, sourceVersion: candidate.sourceVersion, archiveEntry: candidate.archiveEntry, sourceDigest: createHash('sha256').update(writeBytes).digest('hex'),
        libraryItemName: candidate.symbol.libraryItemName, code: candidate.code, frameCount: 1, frameIndex: 0,
        originalSize: { width: 1, height: 1 }, pngBase64: 'AAAA' }));

    if (kept.kind !== 'shelf') throw Error('Missing retained card');
    await shelf.run(root, { type: 'edit', id: kept.items[0]!.id, expected: { actor: null }, change: { actor: '甲' } }, 'director');
    expect((await run('library.search', query)).data.coverage).toMatchObject({ discovered: 3, visualObserved: 1, recognized: 1, evidenceUnknown: 0 });
    const originalVisual = visual.search.bind(visual);
    const later = vi.spyOn(visual, 'search');
    later.mockImplementationOnce(async (...args) => {
      await shelf.setAgentPreview(root, false);
      return originalVisual(...args);
    });
    expect((await run('library.search', query)).data.coverage).toMatchObject({ visualObserved: 0, recognized: 0, evidenceUnknown: 3 });
    await shelf.setAgentPreview(root, true);
    later.mockImplementationOnce(async (...args) => {
      await writeFile(sourcePath, await source('甲/不同版本'));
      return originalVisual(...args);
    });
    expect((await run('library.search', query)).data.coverage).toMatchObject({ visualObserved: 0, recognized: 0, evidenceUnknown: 1 });
    later.mockRestore();
  } finally {
    browser.close(); close(); await visual.close(); index.close(); shelf.close(); await rm(root, { recursive: true, force: true });
  }
}, 20_000);
