import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { FFmpegThumbnailGenerator } from '../../src/main/services/ThumbnailService';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';

const exec = promisify(execFile);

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
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, getWindow: () => null,
    userData: dir, cliFile: cli, appVersion: '0.1.0',
    thumbnailGenerator: new FFmpegThumbnailGenerator(process.env.PANDA_TEST_FFMPEG ??
      (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg')),
  });
  try {
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const run = async (command: string, params: Record<string, unknown>) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-file', path.join(dir, descriptor), command, JSON.stringify(params)])).stdout);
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
      { status: 'unavailable', reason: 'INVALID_RELATIVE_PATH' },
      { status: 'unavailable', reason: 'SOURCE_OR_PREVIEW_UNAVAILABLE' },
      { status: 'unavailable', reason: 'FLA_INSPECTION_REQUIRED' },
      { status: 'ready', mimeType: 'image/png', pngBase64: expect.any(String) },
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
});
