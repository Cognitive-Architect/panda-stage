import { execFile } from 'node:child_process';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { promisify } from 'node:util';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { inspectDesktopLibrary, libraryPictureCover, previewDesktopLibrary, searchDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { FFmpegThumbnailGenerator } from '../../src/main/services/ThumbnailService';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import * as availability from '../../src/main/services/windows-volume';
import { HashService } from '../../src/main/services/HashService';
import { readFlaSourceBytes } from '../../src/main/services/fla-import-preflight-service';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';

vi.mock('../../src/main/services/windows-volume', async importOriginal => ({
  ...await importOriginal<typeof availability>(),
  queryWindowsFileAvailability: vi.fn(async () => 'local'),
}));

const exec = promisify(execFile);

const ffmpegPath = process.env.PANDA_TEST_FFMPEG ??
  (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');

it('keeps detail for an explicit side-by-side view without enlarging the thumbnail cache', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-compare-'));
  try {
    const source = path.resolve('tests/fixtures/fla-object-motion/animate-5.png');
    const width = async (generator: FFmpegThumbnailGenerator) => {
      const output = path.join(dir, 'preview.png');
      await generator.generate(source, output, 480, 320);
      return (await readFile(output)).readUInt32BE(16);
    };
    expect(await width(new FFmpegThumbnailGenerator(ffmpegPath))).toBe(256);
    expect(await width(new FFmpegThumbnailGenerator(ffmpegPath, 1024))).toBe(480);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// This exercises real CLI launches, persistent grants and the Windows directory
// index in one session. Leave individual request timeouts intact.
it('discovers two authorized roots without an editor, keeping duplicate names and stable pages', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cli-library-'));
  const a = path.join(dir, '素材 甲');
  const b = path.join(dir, '素材 乙');
  const outside = path.join(dir, '非授权');
  await Promise.all([mkdir(path.join(a, '子目录'), { recursive: true }), mkdir(b), mkdir(outside)]);
  const source = Buffer.from('untouched');
  const image = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const file = path.join(a, '子目录', '走路 01.FLA');
  await Promise.all([
    writeFile(file, source), writeFile(path.join(b, '走路 01.FLA'), source),
    writeFile(path.join(b, '走路 02.png'), image), writeFile(path.join(outside, '走路 不该出现.fla'), source),
    symlink(outside, path.join(a, '跳转'), 'junction'),
  ]);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const cli = path.resolve('scripts/panda-live.cjs');
  const libraryShelf = createArsenalShelf(dir);
  const libraryDirectoryIndex = createDesktopLibraryDirectoryIndex(dir);
  const libraryVisualSearch = createLibraryVisualSearch(dir, libraryDirectoryIndex,
    async (_file, side) => Buffer.alloc(side * side * 4, 255));
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
    userData: dir, cliFile: cli, appVersion: '0.1.0', libraryShelf, libraryDirectoryIndex, libraryVisualSearch,
    thumbnailGenerator: new FFmpegThumbnailGenerator(ffmpegPath),
  });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (command: string, params: Record<string, unknown>) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor), command, JSON.stringify(params)])).stdout);
    const capabilities = await run('capabilities', { prefix: 'library.' });
    expect(capabilities).toMatchObject({ ok: true, data: { library: {
      scope: 'explicit-roots-per-request', visual: { model: 'chinese-clip-vit-b-16',
        image: 'unavailable', text: 'unavailable', defaultFileLimit: 1000,
        softDeadlineMs: 8000, fallback: { text: 'filename', image: 'color-layout' } },
    } } });
    expect(JSON.stringify(capabilities.data.library)).not.toContain(dir);
    expect(await run('help', { command: 'library.search' })).toMatchObject({
      ok: true, data: { requiresProject: false, requiresEditor: false, availability: { status: 'conditional' } },
    });
    const query = { roots: [a, b, path.join(dir, '已移除')], search: '走路', extensions: ['fla'], limit: 1 };
    expect(await run('library.search', query)).toMatchObject({ ok: true, data: {
      candidates: [{ name: '走路 01.FLA', relativePath: '子目录/走路 01.FLA', kind: 'fla', bytes: source.length }],
      nextOffset: 1,
    } });
    const second = await run('library.search', { ...query, offset: 1 });
    expect(second).toMatchObject({ ok: true, data: {
      candidates: [{ name: '走路 01.FLA', relativePath: '走路 01.FLA', kind: 'fla' }], nextOffset: null,
      diagnostics: [{ code: 'ROOT_UNAVAILABLE' }],
    } });
    const grouped = await run('library.search', { roots: query.roots, queries: [
      { id: 'firstFla', search: '走路', extensions: ['fla'], limit: 1 },
      { id: 'secondFla', search: '走路', extensions: ['fla'], offset: 1, limit: 1 },
      { id: 'art', search: '走路', extensions: ['png'] }, { id: 'missing', search: '不该出现' },
    ] });
    expect(grouped).toMatchObject({ ok: true, data: { groups: [
      { id: 'firstFla', candidates: [{ relativePath: '子目录/走路 01.FLA', preview: 'inspect-first' }], nextOffset: 1 },
      { id: 'secondFla', candidates: [{ relativePath: '走路 01.FLA' }], nextOffset: null },
      { id: 'art', candidates: [{ relativePath: '走路 02.png', preview: 'on-demand' }], nextOffset: null },
      { id: 'missing', candidates: [], nextOffset: null },
    ], diagnostics: [{ code: 'ROOT_UNAVAILABLE' }] } });
    const previews = await run('library.preview', { candidates: [
      { root: a, relativePath: '../非授权/走路 不该出现.fla' },
      { root: a, relativePath: '跳转/走路 不该出现.fla' },
      { root: a, relativePath: '子目录/走路 01.FLA' },
      { root: b, relativePath: '走路 02.png' },
    ] });
    expect(previews).toMatchObject({ ok: true, data: { results: [
      { status: 'unavailable', reason: 'INVALID_RELATIVE_PATH', levels: { discover: 'unverified', use: 'unverified' } },
      { status: 'unavailable', reason: 'SOURCE_OR_PREVIEW_UNAVAILABLE' },
      { status: 'unavailable', reason: 'FLA_INSPECTION_REQUIRED',
        levels: { discover: 'supported', preview: 'unverified', understand: 'unverified' } },
      { status: 'ready', mimeType: 'image/png', pngBase64: expect.any(String),
        levels: { discover: 'supported', preview: 'supported', understand: 'unverified',
          use: 'supported', edit: 'unverified', recompose: 'unverified' } },
    ] } });
    const png = Buffer.from(previews.data.results[3].pngBase64, 'base64');
    expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
    const output = JSON.parse((await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor),
      '--image-dir', a, 'library.preview', JSON.stringify({ candidates: [{ root: b, relativePath: '走路 02.png' }] })])).stdout);
    const delivered = output.data.results[0];
    expect(delivered.pngBase64).toBeUndefined();
    expect(path.dirname(path.dirname(delivered.imagePath))).toBe(a);
    expect(await readFile(delivered.imagePath)).toEqual(png);
    expect(await readFile(path.join(b, '走路 02.png'))).toEqual(image);
    expect(await readFile(file)).toEqual(source);
    const request = await desktopAutomationSocket(path.join(dir, descriptor));
    await libraryShelf.setAgentPreview(b, false);
    expect(await request('library.search', { roots: [b], search: '走路', extensions: ['png'] })).toMatchObject({
      data: { candidates: [{ relativePath: '走路 02.png' }] } });
    const canonicalA = await realpath(a), canonicalB = await realpath(b);
    await libraryShelf.setAgentAccess(a, { level: 5, sourcePriority: -5 });
    await libraryShelf.setAgentAccess(b, { level: 5, sourcePriority: 10, externalAnalysis: true });
    expect((await request('library.search', { ...query, roots: [a, b] })).data).toMatchObject({
      candidates: [{ root: canonicalB, relativePath: '走路 01.FLA' }], nextOffset: 1,
    });
    expect((await request('library.search', { ...query, roots: [a, b], offset: 1 })).data).toMatchObject({
      candidates: [{ root: canonicalA, relativePath: '子目录/走路 01.FLA' }], nextOffset: null,
    });
    expect((await request('library.search', { ...query, roots: [a] })).data).toMatchObject({
      candidates: [{ root: canonicalA }], nextOffset: null,
    });
    expect(await readFile(path.join(b, '走路 01.FLA'))).toEqual(source);
    expect(await request('library.shelf', { root: b, action: { type: 'access' } })).toMatchObject({
      data: { agentAccess: { sourcePriority: 10, externalAnalysis: true } },
    });
    await libraryShelf.setAgentAccess(a, { level: 5, sourcePriority: 0 });
    await libraryShelf.setAgentAccess(b, { level: 5, sourcePriority: 0 });
    const privateImage = { root: b, relativePath: '走路 02.png' };
    // A policy change while decoding must also protect images already generated.
    const generate = async (_input: string, output: string) => {
      await writeFile(output, png);
      await libraryShelf.setAgentPreview(b, false);
    };
    await libraryShelf.setAgentPreview(b, true);
    const late = await previewDesktopLibrary({ name: 'library.preview', candidates: [privateImage] },
      { generate }, new AbortController().signal, undefined, undefined, undefined, libraryShelf.mayPreview);
    expect(late).toMatchObject({ ok: true, data: { results: [{ reason: 'AGENT_PREVIEW_DISABLED' }] } });
    expect(JSON.stringify(late)).not.toContain('pngBase64');
    await writeFile(path.join(a, '公开.png'), image);
    const mixed = await request('library.preview', { candidates: [privateImage, { root: a, relativePath: '公开.png' },
      { root: dir, relativePath: '素材 乙/走路 02.png' }] });
    expect(mixed.data.results).toMatchObject([{ status: 'unavailable', reason: 'AGENT_PREVIEW_DISABLED' },
      { status: 'ready', pngBase64: expect.any(String) }, { reason: 'AGENT_PREVIEW_DISABLED' }]);
    expect(mixed.data.results[0]).not.toHaveProperty('pngBase64');
    const nested = path.join(b, '下级');
    await mkdir(nested);
    expect(await libraryShelf.run(nested, { type: 'list' }, 'director')).toMatchObject({ agentPreview: 'inherited' });
    await expect(libraryShelf.setAgentPreview(nested, true)).rejects.toThrow('上级');
    expect(libraryShelf.mayTransferCovers(dir)).toBe(false);
    expect(libraryShelf.mayTransferCovers(a)).toBe(true);
    const denied = { stdout: expect.stringContaining('AGENT_PREVIEW_DISABLED') };
    await expect(request('library.visual', { roots: [a], references: [privateImage] })).rejects.toMatchObject(denied);
    await expect(request('fla.inspect.start', { sourcePath: path.join(b, '走路 01.FLA') })).rejects.toMatchObject(denied);
    expect(await request('library.shelf', { root: b, action: { type: 'list' } })).toMatchObject({ data: { agentPreview: 'blocked' } });
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root: b,
      action: { type: 'agent-preview', allowed: true } }).success).toBe(false);
    await libraryShelf.setAgentPreview(b, true);
    expect(await request('library.preview', { candidates: [privateImage] })).toMatchObject({ data: { results: [{ status: 'ready' }] } });
    const externalRows = (await request('library.search', { roots: [a, b], extensions: ['png'] })).data.candidates;
    const candidateFrom = (root: string, relativePath: string) => ({
      root, relativePath, expectedSource: externalRows.find((row: { root: string; relativePath: string }) =>
        row.root === root && row.relativePath === relativePath).sourceVersion as string,
    });
    const permitted = candidateFrom(canonicalB, '走路 02.png'), localOnly = candidateFrom(canonicalA, '公开.png');
    const external = { purpose: 'external-analysis', candidates: [localOnly, permitted] } as const;
    const ext = await request('library.preview', external);
    expect(ext.data.results).toMatchObject([
      { status: 'unavailable', reason: 'AGENT_EXTERNAL_ANALYSIS_DISABLED' }, { status: 'ready', pngBase64: expect.any(String) },
    ]);
    expect(ext.data.results[0]).not.toHaveProperty('pngBase64');
    // External authorization and local preview are independent. Revocation
    // while preparing a batch must remove a previously prepared image too.
    const revoke = async (_input: string, output: string) => {
      await writeFile(output, png);
      await libraryShelf.setAgentAccess(b, { level: 5, externalAnalysis: false });
    };
    const externalLate = await previewDesktopLibrary({ name: 'library.preview', purpose: 'external-analysis', candidates: [permitted] },
      { generate: revoke }, new AbortController().signal, undefined, undefined, undefined, libraryShelf.mayPreview,
      undefined, libraryShelf.mayExternalAnalyze);
    expect(externalLate).toMatchObject({ ok: true, data: { results: [{ status: 'unavailable', reason: 'AGENT_EXTERNAL_ANALYSIS_DISABLED' }] } });
    expect(JSON.stringify(externalLate)).not.toContain('pngBase64');
    expect(await request('library.preview', { candidates: [privateImage] })).toMatchObject({ data: { results: [{ status: 'ready' }] } });
    expect(await request('library.preview', { purpose: 'external-analysis', candidates: [permitted] })).toMatchObject({
      data: { results: [{ reason: 'AGENT_EXTERNAL_ANALYSIS_DISABLED' }] },
    });
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.preview', purpose: 'external-analysis', candidates: [privateImage] }).success).toBe(false);
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.preview', purpose: 'external-analysis', mode: 'retrieve', candidates: [permitted] }).success).toBe(false);

    // A directory allowance spans calls and the permission is visible before another scan.
    await libraryShelf.setAgentAccess(b, { level: 5, visualRemaining: 1 });
    const visual = { roots: [b], references: [{ root: a, relativePath: '公开.png' }], method: 'color-layout' };
    const parallel = await Promise.all([request('library.visual', visual), request('library.visual', visual)]);
    expect(parallel.map(page => page.data.scan.filesScanned).sort()).toEqual([0, 1]);
    expect(await request('library.visual', visual)).toMatchObject({
      data: { scan: { filesScanned: 0, budgetSkipped: 1 }, budget: { stopReason: 'scope-limit' } },
    });
    expect(await request('library.shelf', { root: b, action: { type: 'access' } })).toMatchObject({
      data: { items: [], agentAccess: { visualRemaining: 0 } },
    });
    expect((await request('library.search', { roots: [b], extensions: ['png'] })).data.candidates).toHaveLength(1);
    const other = await request('library.visual', { ...visual, roots: [b, a] });
    // The CLI delivered an additional PNG under a above. Both remain visible.
    expect(other.data.scan).toMatchObject({ filesScanned: 2, budgetSkipped: 1 });
    expect(other.data.candidates.map((row: { relativePath: string }) => row.relativePath).sort())
      .toEqual(['公开.png', path.relative(a, delivered.imagePath).split(path.sep).join('/')].sort());
    await libraryShelf.setAgentAccess(b, { level: 5, visualRemaining: null });
    expect((await request('library.visual', visual)).data.scan.filesScanned).toBe(1);
    // A warm directory index must not hide a rename, including normalized search.
    await rename(file, path.join(a, '子目录', '新 café.FLA'));
    expect(await run('library.search', { roots: [a], search: '子目录/新 CAFE\u0301' })).toMatchObject({
      ok: true, data: { candidates: [{ relativePath: '子目录/新 café.FLA', kind: 'fla' }], nextOffset: null },
    });
    expect(await run('library.search', { roots: [a], search: '走路' })).toMatchObject({
      ok: true, data: { candidates: [], nextOffset: null },
    });
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('overlaps two still previews, preserves order and rechecks grants when the whole page is ready', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-overlap-'));
  const root = await realpath(dir);
  const bytes = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
  const names = ['慢.png', '快.png', '第三.png', '第四.png'];
  const candidates = names.map(relativePath => ({ root, relativePath }));
  let active = 0;
  let peak = 0;
  let revoke = false;
  const generate = async (source: string, output: string) => {
    peak = Math.max(peak, ++active);
    const name = path.basename(source);
    if (name === names[0]) await new Promise(resolve => setTimeout(resolve, 60));
    if (name === names[3]) revoke = true;
    await writeFile(output, Buffer.from(name));
    active--;
  };
  try {
    await Promise.all(names.map(name => writeFile(path.join(root, name), bytes)));
    const page = await previewDesktopLibrary({ name: 'library.preview', candidates }, { generate },
      new AbortController().signal, undefined, undefined, undefined, source => !revoke || path.basename(source) !== names[1]);
    expect(peak).toBe(2);
    expect(page).toMatchObject({ data: { results: names.map((relativePath, i) => i === 1
      ? { relativePath, reason: 'AGENT_PREVIEW_DISABLED' }
      : { relativePath, pngBase64: Buffer.from(relativePath).toString('base64') }) } });
    expect(JSON.stringify(page)).not.toContain(Buffer.from(names[1]!).toString('base64'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('re-pins every external preview after later decoders settle; old media and evicted sources cannot be published', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-external-pin-'));
  const root = await realpath(dir);
  const image = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
  const names = ['first.png', 'evicted.png', 'third.png'];
  const probe = vi.mocked(availability.queryWindowsFileAvailability);
  let evicted = false;
  probe.mockImplementation(async source => evicted && path.basename(source) === names[1] ? 'cloud-only' : 'local');
  try {
    await Promise.all(names.map(name => writeFile(path.join(root, name), image)));
    const found = await searchDesktopLibrary({ name: 'library.search', roots: [root], extensions: ['png'] }, new AbortController().signal);
    if (!found.ok) throw Error(found.message);
    const rows = found.data.candidates as { relativePath: string; sourceVersion: string }[];
    const candidates = names.map(relativePath => ({ root, relativePath, expectedSource: rows.find(row => row.relativePath === relativePath)!.sourceVersion }));
    const generator = { generate: async (input: string, output: string) => {
      const name = path.basename(input);
      if (name === names[2]) {
        // The first pair has already completed. Change the version of its
        // first member and evict the second without reading either again.
        await writeFile(path.join(root, names[0]!), Buffer.concat([image, Buffer.from('new')]));
        evicted = true;
      }
      await writeFile(output, Buffer.from(name));
    }};
    const page = await previewDesktopLibrary({ name: 'library.preview', purpose: 'external-analysis', candidates }, generator,
      new AbortController().signal, undefined, undefined, undefined, () => true, undefined, () => true);
    expect(page).toMatchObject({ ok: true, data: { results: [
      { relativePath: names[0], reason: 'SOURCE_CHANGED' }, { relativePath: names[1], reason: 'CLOUD_SOURCE_PENDING' },
      { relativePath: names[2], status: 'ready', pngBase64: Buffer.from(names[2]!).toString('base64') },
    ] } });
    expect(JSON.stringify(page)).not.toContain(Buffer.from(names[0]!).toString('base64'));
    expect(JSON.stringify(page)).not.toContain(Buffer.from(names[1]!).toString('base64'));
  } finally {
    probe.mockImplementation(async () => 'local');
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps cloud-only files searchable, skips automatic content reads and retrieves only the approved exact file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cloud-select-'));
  const root = await realpath(dir);
  const signal = new AbortController().signal;
  const image = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
  const names = ['云端甲.png', '云端乙.png', '已到.png', '云端.fla'];
  const online = new Set(names.filter(name => name.startsWith('云端')));
  const probe = vi.mocked(availability.queryWindowsFileAvailability);
  probe.mockImplementation(async source => online.has(path.basename(source)) ? 'cloud-only' : 'local');
  const originalHash = HashService.prototype.hashFile;
  const read = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, ...args: Parameters<HashService['hashFile']>) {
    const result = await originalHash.apply(this, args);
    online.delete(path.basename(args[0])); // OS adapter simulates successful hydration after a real file read.
    return result;
  });
  const generate = vi.fn(async (_source: string, output: string) => writeFile(output, image));
  try {
    await Promise.all(names.map(name => writeFile(path.join(root, name), image)));
    const search = await searchDesktopLibrary({ name: 'library.search', roots: [root] }, signal);
    if (!search.ok) throw Error(search.message);
    const rows = search.data.candidates as { relativePath: string; sourceVersion: string }[];
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ relativePath: names[0], availability: 'cloud-only' }),
      expect.objectContaining({ relativePath: names[1], availability: 'cloud-only' }),
      expect.objectContaining({ relativePath: names[2] }),
    ]));
    const cloudFla = rows.find(row => row.relativePath === names[3])!;
    expect(cloudFla).toMatchObject({ availability: 'cloud-only', preview: 'unavailable',
      inspection: { status: 'unverified' }, nextCommand: { name: 'library.preview', params: { mode: 'retrieve',
        candidates: [{ root, relativePath: names[3], expectedSource: cloudFla.sourceVersion }] } } });
    expect(cloudFla).not.toHaveProperty('inspection.next');
    await expect(readFlaSourceBytes(path.join(root, names[3]!), signal, cloudFla.sourceVersion))
      .rejects.toThrow('not confirmed local');
    await expect(readFlaSourceBytes(path.join(root, names[3]!), signal)).rejects.toThrow('not confirmed local');
    const stage = await searchDesktopLibrary({ name: 'library.search', roots: [root], scope: 'fla-stage' }, signal);
    expect(stage).toMatchObject({ data: { candidates: [], diagnostics: [
      { relativePath: names[3], code: 'CLOUD_SOURCE_PENDING', sourceVersion: expect.any(String) },
    ] } });
    // An unread archive can contain matching inner names even when the outer filename does not match.
    expect(await searchDesktopLibrary({ name: 'library.search', roots: [root], scope: 'fla-library', search: '内部元件' }, signal))
      .toMatchObject({ data: { candidates: [], diagnostics: [{ relativePath: names[3], code: 'CLOUD_SOURCE_PENDING' }], diagnosticCount: 1 } });
    const candidate = (name: string) => ({ root, relativePath: name, expectedSource: rows.find(row => row.relativePath === name)!.sourceVersion });
    // A board's explicit source pin and resume never authorize hydration:
    // both must pass the same availability gate before hashing or starting.
    const boardSource = candidate(names[3]!);
    expect(await previewDesktopLibrary({ name: 'library.preview', mode: 'select', candidates: [boardSource] },
      { generate }, signal)).toMatchObject({ data: { results: [{ reason: 'CLOUD_SOURCE_PENDING' }] } });
    const start = vi.fn(() => ({ ok: true as const, data: {} }));
    expect(await inspectDesktopLibrary({ name: 'library.inspect', ...boardSource, libraryItemName: '道具',
      resume: { id: '6c6e5af5-2b77-4eb9-bbb0-a5af9e985524', sourceVersion: boardSource.expectedSource + ':sha256:' + '1'.repeat(64) } },
    signal, start)).toMatchObject({ ok: false, message: 'CLOUD_SOURCE_PENDING' });
    expect(start).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const before = await previewDesktopLibrary({ name: 'library.preview', candidates: names.slice(0, 3).map(candidate) }, { generate }, signal);
    expect(before).toMatchObject({ data: { results: [
      { reason: 'CLOUD_SOURCE_PENDING' }, { reason: 'CLOUD_SOURCE_PENDING' }, { status: 'ready' },
    ] } });
    expect(generate.mock.calls.map(call => path.basename(call[0]))).toEqual([names[2]]);
    expect(read).not.toHaveBeenCalled();
    const retrieve = { name: 'library.preview' as const, mode: 'retrieve' as const, candidates: [candidate(names[0]!)] };
    const parse = DesktopLibraryCommandSchema.safeParse(retrieve);
    expect(parse.success).toBe(true);
    expect(DesktopLibraryCommandSchema.safeParse({ ...retrieve, candidates: [candidate(names[0]!), candidate(names[1]!)] }).success).toBe(false);
    expect(await previewDesktopLibrary({ ...retrieve, candidates: [{ ...retrieve.candidates[0]!, expectedSource: 'stale' }] },
      { generate }, signal)).toMatchObject({ data: { results: [{ reason: 'SOURCE_CHANGED' }] } });
    expect(await previewDesktopLibrary(retrieve, { generate }, signal, undefined, undefined, undefined, () => false))
      .toMatchObject({ data: { results: [{ reason: 'AGENT_PREVIEW_DISABLED' }] } });
    expect(read).not.toHaveBeenCalled();
    expect(await previewDesktopLibrary(retrieve, { generate }, signal)).toMatchObject({ data: {
      results: [{ relativePath: names[0], status: 'retrieved', sourceVersion: expect.any(String) }],
    } });
    expect(read.mock.calls.map(call => path.basename(call[0]))).toEqual([names[0]]);
    const after = await previewDesktopLibrary({ name: 'library.preview', candidates: names.slice(0, 3).map(candidate) }, { generate }, signal);
    expect(after).toMatchObject({ data: { results: [
      { status: 'ready' }, { reason: 'CLOUD_SOURCE_PENDING' }, { status: 'ready' },
    ] } });
    expect(online.has(names[1]!)).toBe(true);
    expect(online.has(names[3]!)).toBe(true);
    const browser = createFlaSymbolBrowser(() => undefined);
    try {
      expect(await browser.read(root, { kind: 'search', search: '云端.fla' })).toMatchObject({
        kind: 'page', items: [], pendingSources: [{ relativePath: names[3], sourceVersion: expect.any(String) }],
      });
      expect(await browser.read(root, { kind: 'retrieve-source', relativePath: names[1]!, sourceVersion: candidate(names[1]!).expectedSource }))
        .toMatchObject({ kind: 'source-retrieved', relativePath: names[1] });
      expect(read.mock.calls.map(call => path.basename(call[0]))).toEqual([names[0], names[1]]);
      expect(online.has(names[3]!)).toBe(true);
      const sequenceNames = ['云端连拍01.png', '云端连拍02.png'];
      await Promise.all(sequenceNames.map(name => writeFile(path.join(root, name), image)));
      sequenceNames.forEach(name => online.add(name));
      const result = await searchDesktopLibrary({ name: 'library.search', roots: [root],
        scope: 'image-sequences', refreshSubtree: '.' }, signal);
      if (!result.ok) throw Error(result.message);
      const leader = (result.data.candidates as { relativePath: string; sourceVersion: string; nextCommand: { params: object } }[])
        .find(row => row.relativePath === sequenceNames[0])!;
      expect(leader).toMatchObject({ kind: 'sequence', availability: 'cloud-only', preview: 'unavailable',
        nextCommand: { name: 'library.preview', params: { mode: 'retrieve',
          candidates: [{ root, relativePath: sequenceNames[0], expectedSource: leader.sourceVersion }] } } });
      expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.preview', ...leader.nextCommand.params }).success).toBe(true);
      expect(await browser.read(root, { kind: 'media', filter: 'sequence', search: '云端连拍' })).toMatchObject({
        kind: 'media', items: [{ relativePath: sequenceNames[0], availability: 'cloud-only', kind: 'sequence' }],
      });
      expect(await browser.read(root, { kind: 'retrieve-source', relativePath: sequenceNames[0]!, sourceVersion: leader.sourceVersion }))
        .toMatchObject({ kind: 'source-retrieved', relativePath: sequenceNames[0] });
      expect(online.has(sequenceNames[1]!)).toBe(true);
      expect(read.mock.calls.map(call => path.basename(call[0]))).toEqual([names[0], names[1], sequenceNames[0]]);
      expect(await previewDesktopLibrary({ name: 'library.preview', candidates: [{ root, relativePath: sequenceNames[0]!,
        expectedSource: leader.sourceVersion, sequence: {} }] }, { generate }, signal)).toMatchObject({
        data: { results: [{ status: 'unavailable', reason: 'SEQUENCE_FRAME_UNAVAILABLE' }] },
      });
      expect(online.has(sequenceNames[1]!)).toBe(true);
    } finally { browser.close(); }
  } finally {
    read.mockRestore();
    probe.mockReset();
    probe.mockResolvedValue('local');
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports unavailable outer ZIP versions in the FLA scope without listing their members', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-cloud-archives-')));
  const signal = new AbortController().signal;
  const index = createDesktopLibraryDirectoryIndex();
  const list = vi.spyOn(index, 'readArchive');
  const probe = vi.mocked(availability.queryWindowsFileAvailability);
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index);
  try {
    const actor = new JSZip().file('DOMDocument.xml', '<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>' +
      '<DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="背面"/></elements></DOMFrame>' +
      '</frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
    actor.file('LIBRARY/背面.xml', '<DOMSymbolItem name="背面"/>');
    const archive = await new JSZip().file('角色.fla', await actor.generateAsync({ type: 'nodebuffer' }))
      .generateAsync({ type: 'nodebuffer' });
    await Promise.all(['cloud.zip', 'unknown.zip', 'local.zip'].map(name => writeFile(path.join(root, name), archive)));
    probe.mockImplementation(async file => path.basename(file) === 'cloud.zip' ? 'cloud-only'
      : path.basename(file) === 'unknown.zip' ? 'unknown' : 'local');
    const result = await searchDesktopLibrary({ name: 'library.search', roots: [root], scope: 'fla-stage',
      search: '背面', extensions: ['fla'] }, signal, index);
    if (!result.ok) throw Error(result.message);
    expect(result.data).toMatchObject({ candidates: [{ relativePath: 'local.zip', archiveEntry: '角色.fla' }],
      diagnostics: expect.arrayContaining([
        { root, relativePath: 'cloud.zip', sourceVersion: expect.any(String), code: 'CLOUD_SOURCE_PENDING' },
        { root, relativePath: 'unknown.zip', sourceVersion: expect.any(String), code: 'SOURCE_AVAILABILITY_UNKNOWN' },
      ]), diagnosticCount: 2 });
    const rows = result.data.diagnostics as { relativePath: string; sourceVersion: string }[];
    expect(await browser.read(root, { kind: 'search', search: '背面' })).toMatchObject({
      kind: 'page', items: [{ relativePath: 'local.zip' }], pendingSources: [
        { relativePath: 'cloud.zip', sourceVersion: rows.find(row => row.relativePath === 'cloud.zip')!.sourceVersion, availability: 'cloud-only' },
        { relativePath: 'unknown.zip', sourceVersion: rows.find(row => row.relativePath === 'unknown.zip')!.sourceVersion, availability: 'unknown' },
      ],
    });
    expect(list.mock.calls.map(([file]) => path.basename(file))).toEqual(['local.zip', 'local.zip']);
  } finally {
    browser.close(); index.close(); list.mockRestore(); probe.mockReset(); probe.mockResolvedValue('local');
    await rm(root, { recursive: true, force: true });
  }
});

it('checks direct FLA inspection availability before canonical preview policy without probing a denied root', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-direct-cloud-')));
  const source = path.join(dir, 'cloud.fla');
  const libraryShelf = createArsenalShelf(dir);
  const policy = vi.spyOn(libraryShelf, 'mayPreviewPath');
  const probe = vi.mocked(availability.queryWindowsFileAvailability);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
    userData: dir, cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '0.1.0', libraryShelf });
  try {
    await writeFile(source, 'test');
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = await desktopAutomationSocket(path.join(dir, descriptor));
    await libraryShelf.setAgentPreview(dir, false);
    probe.mockClear();
    probe.mockResolvedValue('cloud-only');
    await expect(run('fla.inspect.start', { sourcePath: source })).rejects.toThrow('AGENT_PREVIEW_DISABLED');
    expect(probe).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    await libraryShelf.setAgentPreview(dir, true);
    await expect(run('fla.inspect.start', { sourcePath: source })).rejects.toThrow('CLOUD_SOURCE_PENDING');
    expect(probe).toHaveBeenCalledWith(source);
    expect(policy).not.toHaveBeenCalled();
    probe.mockResolvedValue('unknown');
    await expect(run('fla.inspect.start', { sourcePath: source })).rejects.toThrow('SOURCE_AVAILABILITY_UNKNOWN');
    expect(policy).not.toHaveBeenCalled();
    probe.mockResolvedValue('local');
    await expect(run('fla.inspect.start', { sourcePath: source })).rejects.toThrow('formal FLA inspector is unavailable');
    expect(policy).toHaveBeenCalledWith(source);
  } finally {
    close(); libraryShelf.close(); policy.mockRestore(); probe.mockReset(); probe.mockResolvedValue('local');
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports unfinished transfers on refresh and retries only a busy preview once', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-arrivals-'));
  const root = await realpath(dir);
  const signal = new AbortController().signal;
  const image = await readFile('tests/fixtures/fla-object-motion/animate-5.png');
  const query = { name: 'library.search' as const, roots: [root], refreshSubtree: '.' };
  const partial = '新画.png.baiduyun.downloading';
  try {
    await writeFile(path.join(root, partial), image);
    await writeFile(path.join(root, '无关.txt.part'), 'text');
    await writeFile(path.join(root, '已到.png'), image);
    expect(await searchDesktopLibrary(query, signal)).toMatchObject({ data: {
      candidates: [{ relativePath: '已到.png' }], diagnostics: [
        { relativePath: partial, code: 'DOWNLOAD_PENDING' },
      ],
    } });
    expect(await searchDesktopLibrary({ ...query, search: '已到' }, signal))
      .toMatchObject({ data: { diagnostics: [] } });
    await rename(path.join(root, partial), path.join(root, '新画.png'));
    expect(await searchDesktopLibrary(query, signal)).toMatchObject({ data: {
      candidates: [{ relativePath: '已到.png' }, { relativePath: '新画.png' }], diagnostics: [],
    } });
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    const generate = vi.fn(async (_source: string, output: string) => writeFile(output, image))
      .mockRejectedValueOnce(busy);
    const candidates = ['改名中.png', '已到.png', '新画.png'].map(relativePath => ({ root, relativePath }));
    const preview = () => previewDesktopLibrary({ name: 'library.preview', candidates }, { generate }, signal);
    expect(await preview()).toMatchObject({ data: { results: [
      { reason: 'SOURCE_MISSING' }, { status: 'ready' }, { status: 'ready' },
    ] } });
    expect(generate.mock.calls.map(call => path.basename(call[0])).sort()).toEqual(['已到.png', '已到.png', '新画.png']);
    generate.mockClear().mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const failed = await preview();
    expect(failed).toMatchObject({ data: { results: [
      { reason: 'SOURCE_MISSING', recovery: { name: 'library.search', params: { roots: [root],
        refreshSubtree: '.', search: '改名中.png' } } },
      { reason: 'SOURCE_BUSY', recovery: { name: 'library.preview', params: { candidates: [candidates[1]] } } },
      { status: 'ready' },
    ] } });
    expect(generate).toHaveBeenCalledTimes(3);
    if (!failed.ok || !Array.isArray(failed.data.results)) throw Error('Missing results');
    const pending = failed.data.results[1].recovery;
    const retry = DesktopLibraryCommandSchema.parse({ name: pending.name, ...pending.params });
    if (retry.name !== 'library.preview') throw Error('Expected one retry');
    expect(await previewDesktopLibrary(retry, { generate }, signal)).toMatchObject({ data: { results: [{ status: 'ready' }] } });
    expect(generate).toHaveBeenCalledTimes(4);
    await expect(libraryPictureCover({ root, relativePath: '改名中.png', expectedSource: 'v1' }, { generate }, signal))
      .rejects.toThrow('原路径');
    await expect(libraryPictureCover({ root, relativePath: '已到.png', expectedSource: 'old' }, { generate }, signal))
      .rejects.toThrow('版本');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('refreshes a synced subtree through stale parent hints without walking sibling folders', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-refresh-'));
  const root = path.join(await realpath(dir), 'library');
  const child = path.join(root, '分镜', '第一集');
  const other = path.join(root, '别处');
  const seed = createDesktopLibraryDirectoryIndex(dir);
  const live = createDesktopLibraryDirectoryIndex(dir);
  const signal = new AbortController().signal;
  const query = { name: 'library.search' as const, roots: [root] };
  try {
    await mkdir(child, { recursive: true });
    await mkdir(other);
    await writeFile(path.join(child, '到货.png'), 'available');
    await writeFile(path.join(other, '无关.png'), 'elsewhere');
    await searchDesktopLibrary(query, signal, seed);
    await seed.flush();
    seed.close();
    // Simulate a sync provider preserving directory timestamps while the app was closed.
    const file = path.join(dir, 'desktop-library-index-v1.json');
    const stale = JSON.parse(await readFile(file, 'utf8'));
    for (const listing of stale.listings) listing.rows = [];
    await writeFile(file, JSON.stringify(stale));
    const read = vi.spyOn(live, 'read');
    const request = { ...query, refreshSubtree: '分镜/第一集' };
    expect(DesktopLibraryCommandSchema.safeParse(request).success).toBe(true);
    const hit = { relativePath: '分镜/第一集/到货.png', root };
    expect(await searchDesktopLibrary(request, signal, live)).toMatchObject({ data: { candidates: [hit] } });
    expect(read.mock.calls.map(call => call[1])).toEqual([root, path.dirname(child), child]);
    expect(await searchDesktopLibrary(query, signal, live)).toMatchObject({ data: { candidates: [
      hit, { relativePath: '别处/无关.png', root },
    ] } });
    expect(await searchDesktopLibrary({ ...request, refreshSubtree: '.' }, signal, live))
      .toMatchObject({ data: { candidates: expect.arrayContaining([expect.objectContaining(hit), expect.objectContaining({ relativePath: '别处/无关.png', root })]) } });
    for (const refreshSubtree of ['', '..', 'a/../b', '/abs', 'C:/dir', 'a//b', 'a\\b']) {
      expect(DesktopLibraryCommandSchema.safeParse({ ...query, refreshSubtree }).success).toBe(false);
    }
    for (const extra of [{ file: 'a.fla', scope: 'fla-stage' as const }, { roots: [root, other] }]) {
      expect(await searchDesktopLibrary({ ...request, ...extra }, signal, live)).toMatchObject({ code: 'INVALID_REQUEST' });
    }
  } finally {
    live.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('reuses the authorized library index across Main sessions and rebuilds stale or invalid hints', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cli-library-index-'));
  const userData = path.join(dir, 'app data');
  const root = path.join(dir, '素材');
  const nested = path.join(root, '分镜');
  const sibling = path.join(dir, '另一个根');
  await Promise.all([mkdir(nested, { recursive: true }), mkdir(userData), mkdir(sibling)]);
  const original = path.join(nested, '走路 café.FLA');
  const replacement = path.join(nested, '跑步 café.FLA');
  await Promise.all([
    writeFile(original, 'owned'), writeFile(path.join(sibling, '走路 不授权.fla'), 'excluded'),
    writeFile(path.join(nested, '与素材无关.txt'), 'not indexed'),
  ]);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const cli = path.resolve('scripts/panda-live.cjs');
  const cachePath = path.join(userData, 'desktop-library-index-v1.json');
  const search = async (searchText: string, roots = [root]) => {
    const close = await startDesktopAutomation({
      ipcMain: ipc as unknown as IpcMain, getWindow: () => null, userData, appVersion: '0.1.0', cliFile: cli,
    });
    let sessionFile: string | undefined;
    try {
      const descriptor = (await readdir(userData)).find(name => name.startsWith('desktop-automation-'))!;
      sessionFile = path.join(userData, descriptor);
      return JSON.parse((await exec(process.execPath, [
        cli, '--session-file', sessionFile,
        'library.search', JSON.stringify({ roots, search: searchText }),
      ])).stdout);
    } finally {
      close();
      // Descriptor deletion is asynchronous on Main shutdown.
      if (sessionFile) await rm(sessionFile, { force: true });
    }
  };
  try {
    expect(await search('走路 CAFE\u0301')).toMatchObject({
      ok: true, data: { candidates: [{ relativePath: '分镜/走路 café.FLA', bytes: 5 }] },
    });
    const firstIndex = await readFile(cachePath, 'utf8');
    expect(firstIndex).not.toContain(root);
    expect(firstIndex).not.toContain('excluded');
    expect(firstIndex).not.toContain('与素材无关.txt');
    const first = JSON.parse(firstIndex);
    expect(first).toMatchObject({ version: 1, listings: expect.arrayContaining([
      { key: expect.any(String), version: expect.any(String), indexedAtMs: expect.any(Number),
        rows: [{ name: '走路 café.FLA', directory: false }] },
    ]) });

    // A new Main session returns the same pages without writing the index
    // again. Returned file metadata still comes from the live candidate.
    expect(await search('走路')).toMatchObject({
      ok: true, data: { candidates: [{ relativePath: '分镜/走路 café.FLA', bytes: 5 }] },
    });
    expect(await readFile(cachePath, 'utf8')).toBe(firstIndex);
    await writeFile(original, 'new content length');
    expect(await search('走路')).toMatchObject({
      ok: true, data: { candidates: [{ relativePath: '分镜/走路 café.FLA', bytes: 'new content length'.length }] },
    });
    expect(await search('走路', [sibling])).toMatchObject({
      ok: true, data: { candidates: [{ relativePath: '走路 不授权.fla' }] },
    });
    expect(await search('不授权')).toMatchObject({ ok: true, data: { candidates: [] } });

    await rename(original, replacement);
    expect(await search('走路')).toMatchObject({ ok: true, data: { candidates: [] } });
    expect(await search('跑步 CAFE\u0301')).toMatchObject({
      ok: true, data: { candidates: [{ relativePath: '分镜/跑步 café.FLA' }] },
    });

    // A syntactically valid-looking traversal row is never trusted; malformed
    // cache data and missing cache are equivalent to a cold live listing.
    await writeFile(cachePath, JSON.stringify({
      ...first, listings: first.listings.map((listing: object) => ({
        ...listing, rows: [{ name: '../另一个根', directory: true }],
      })),
    }));
    expect(await search('跑步')).toMatchObject({ ok: true, data: { candidates: [{ relativePath: '分镜/跑步 café.FLA' }] } });
    expect(await readFile(cachePath, 'utf8')).not.toContain('../另一个根');

    // The cache is only a hint even for filesystems whose metadata might not
    // notice a directory change: an expired but otherwise matching row is rebuilt.
    const refreshed = JSON.parse(await readFile(cachePath, 'utf8'));
    await writeFile(cachePath, JSON.stringify({
      ...refreshed, listings: refreshed.listings.map((listing: object) => ({ ...listing, indexedAtMs: 0, rows: [] })),
    }));
    expect(await search('跑步')).toMatchObject({ ok: true, data: { candidates: [{ relativePath: '分镜/跑步 café.FLA' }] } });

    // Unavailable cache writes must never prevent legitimate searches.
    await rm(cachePath, { force: true });
    await mkdir(cachePath);
    expect(await search('跑步')).toMatchObject({ ok: true, data: { candidates: [{ relativePath: '分镜/跑步 café.FLA' }] } });
    expect((await readdir(userData)).filter(name => name.startsWith('.library-index-'))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it('finds motion references, previews only the chosen interval, and keeps that range on verified import', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-motion-search-'));
  const signal = new AbortController().signal;
  const media = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.platform === 'win32'
    ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe' });
  const generator = new FFmpegThumbnailGenerator(ffmpegPath);
  let coverAttempts = 0;
  Object.assign(media, { async readAnimatedImage() { coverAttempts++; throw Error('GIF cover unsupported'); } });
  const file = path.join(dir, '变色.GIF');
  try {
    await exec(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=80x48:rate=10:duration=2', '-loop', '2', file]);
    for (const name of ['片段.mp4', '片段.mov', '片段.webm', '未完成.mp4.part']) await writeFile(path.join(dir, name), 'partial');
    const find = DesktopLibraryCommandSchema.parse({ name: 'library.search', roots: [dir], extensions: ['mp4', 'mov', 'webm', 'gif'] });
    if (find.name !== 'library.search') throw Error('search required');
    const found = await searchDesktopLibrary(find, signal);
    if (!found.ok) throw Error(found.message);
    const rows = found.data.candidates as { root: string; relativePath: string; sourceVersion: string }[];
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toMatchObject({ kind: 'video', preview: 'on-demand' });
    const { root, relativePath, sourceVersion: expectedSource } = rows.find(row => row.relativePath === '变色.GIF')!;
    const one = { root, relativePath, expectedSource };
    const referenceRange = { startMs: 500, endMs: 1000 };
    const cut = { ...one, referenceRange };
    const preview = async (candidates: object[], select = false) => {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates, mode: select ? 'select' : 'preview' });
      if (command.name !== 'library.preview') throw Error('preview required');
      const result = await previewDesktopLibrary(command, generator, signal, undefined, undefined, media);
      if (!result.ok) throw Error(result.message);
      return result.data.results as { pngBase64?: string; motionBase64?: string }[];
    };
    const pictures = await preview([one, cut, { root, relativePath: '片段.mp4' }]);
    expect(coverAttempts).toBe(1); // The failed cover falls back, while the cut goes straight to the video reader.
    expect(pictures).toMatchObject([
      { status: 'ready', frameCount: 20, playCount: 3, durationMs: 2000, width: 80, height: 48, pngBase64: expect.any(String) },
      { status: 'ready', frameCount: 5, playCount: 3, durationMs: 500, referenceRange, pngBase64: expect.any(String),
        nextCommand: { name: 'asset.import', params: { referenceRange, expectedSourceVersion: expectedSource } } },
      { status: 'unavailable' },
    ]);
    expect(pictures[0]!.pngBase64).not.toBe(pictures[1]!.pngBase64);
    expect(pictures[1]).not.toHaveProperty('motionBase64');
    const [moving] = await preview([{ ...cut, motion: true }]);
    expect(moving).toMatchObject({ status: 'ready', motionMimeType: 'video/webm', motionDurationMs: 500,
      pngBase64: pictures[1]!.pngBase64, motionBase64: expect.any(String), frameCount: 5,
      nextCommand: { name: 'asset.import', params: { referenceRange, expectedSourceVersion: expectedSource } } });
    const movie = path.join(dir, '试听.webm');
    await writeFile(movie, Buffer.from(moving!.motionBase64!, 'base64'));
    const clip = await media.probeReferenceVideo(movie);
    expect(clip.hasAudio).toBe(false);
    expect(clip.frameCount).toBeGreaterThan(1);
    expect(clip.durationSeconds).toBeCloseTo(0.5, 1);
    // A longer alpha-encoded GIF must flush all frames, including the tail.
    const [whole] = await preview([{ ...one, motion: true }]);
    await writeFile(movie, Buffer.from(whole!.motionBase64!, 'base64'));
    const entire = await media.probeReferenceVideo(movie);
    expect(entire.durationSeconds).toBeCloseTo(2, 1);
    expect(entire.frameCount).toBe(24);
    const held = { ...one, motion: true, referenceRange: { startMs: 520, endMs: 1000 } };
    const probe = vi.spyOn(media, 'probeReferenceVideo').mockRejectedValueOnce(new Error('preview interrupted'));
    expect(await preview([held])).toMatchObject([{ reason: 'VIDEO_PREVIEW_UNAVAILABLE',
      recovery: { name: 'library.preview', params: { candidates: [{ ...held, motion: false }] } } }]);
    probe.mockRestore();
    const [partial] = await preview([held]);
    expect(partial).toMatchObject({ frameCount: 5, motionDurationMs: 480, pngBase64: pictures[1]!.pngBase64 });
    const [precise] = await preview([{ ...held, motion: 'frames' }]);
    expect(precise).toMatchObject({ durationMs: 480, playCount: 3, motionDurationMs: 480,
      motionFrames: [80, 100, 100, 100, 100].map(durationMs => ({ durationMs, pngBase64: expect.any(String) })) });
    expect(precise).not.toHaveProperty('motionBase64');
    const large = '大图.gif';
    await exec(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=1',
      path.join(dir, large)]);
    const [small] = await preview([{ root, relativePath: large, motion: 'frames' }]);
    expect(small).toMatchObject({ width: 640, height: 360, motionDurationMs: 1000,
      motionFrames: Array.from({ length: 10 }, () => ({ durationMs: 100, webpBase64: expect.any(String) })) });
    expect((await preview([held], true))[0]).not.toHaveProperty('motionBase64');
    expect((await preview([cut], true))[0]).toMatchObject({ status: 'selected', playCount: 3,
      nextCommand: { name: 'asset.import', params: { referenceRange, expectedSourceVersion: expect.stringContaining(':sha256:') } } });
    await writeFile(file, 'changed');
    expect(await preview([cut], true)).toMatchObject([{ status: 'unavailable', reason: 'SOURCE_CHANGED',
      recovery: { name: 'library.search', params: { roots: [root], search: cut.relativePath } } }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 20_000);

it('auditions a window of a large local sound without substituting preview audio during adoption', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-window-sound-'));
  const signal = new AbortController().signal;
  const media = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.platform === 'win32'
    ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe' });
  const relativePath = '长风.wav';
  const file = path.join(root, relativePath);
  try {
    await exec(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:duration=23:sample_rate=44100:seed=18',
      '-af', 'afade=t=in:d=1', '-c:a', 'pcm_s16le', file]);
    const original = await readFile(file);
    const result = await searchDesktopLibrary({ name: 'library.search', roots: [root], extensions: ['wav'] }, signal);
    if (!result.ok) throw Error(result.message);
    const expectedSource = (result.data.candidates as { sourceVersion: string }[])[0]!.sourceVersion;
    const source = { root, relativePath, expectedSource };
    const audition = { ...source, auditionRange: { startMs: 22000, endMs: 24000 } };
    const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates: [source, audition] });
    if (command.name !== 'library.preview') throw Error('preview required');
    const clips = await previewDesktopLibrary(command, undefined, signal, media);
    if (!clips.ok) throw Error(clips.message);
    const results = clips.data.results as { audioBase64: string }[];
    expect(results).toMatchObject([
      { status: 'ready', levels: { preview: 'supported', use: 'supported' }, durationMs: 23000, previewRange: { startMs: 0, endMs: 20000 }, mimeType: 'audio/wav' },
      { status: 'ready', durationMs: 23000, previewRange: { startMs: 22000, endMs: 23000 }, mimeType: 'audio/wav' },
    ]);
    expect(Buffer.from(results[0]!.audioBase64, 'base64').length).toBeLessThanOrEqual(1024 * 1024);
    const tail = Buffer.from(results[1]!.audioBase64, 'base64');
    expect(tail.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(tail.length).toBeLessThan(49000);
    expect(tail.length).toBeGreaterThanOrEqual(48000);
    const picked = await previewDesktopLibrary({ ...command, mode: 'select', candidates: [audition] }, undefined, signal, media);
    expect(picked).toMatchObject({ ok: true, data: { results: [{ status: 'selected',
      nextCommand: { name: 'asset.import', params: { paths: [await realpath(file)], expectedSourceVersion: expect.stringContaining(':sha256:') } } }] } });
    expect((await readFile(file)).equals(original)).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 20_000);
