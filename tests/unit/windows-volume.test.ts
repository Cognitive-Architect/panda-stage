import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import {
  classifyWindowsFileAttributes,
  queryWindowsFileAvailability,
  disposeWindowsNativeHelper,
  inspectWindowsVolume,
  queryWindowsInstalledFontFamilies,
  queryWindowsSubtitleRegistry,
  resetWindowsFontCacheForTests,
} from '../../src/main/services/windows-volume';

afterAll(() => {
  disposeWindowsNativeHelper();
  resetWindowsFontCacheForTests();
});

it('checks the resolved folder each time and respects a volume change without consulting another tool', async () => {
  const folder = 'D:\\成片 (测试)\\入口';
  const run = vi.fn().mockResolvedValueOnce('Fixed|NTFS\r\n').mockResolvedValueOnce('Other|Unknown');
  await expect(inspectWindowsVolume(folder, run, 'resources')).resolves.toEqual({ driveType: 'Fixed', fileSystem: 'NTFS' });
  await expect(inspectWindowsVolume(folder, run, 'resources')).resolves.toEqual({ driveType: 'Other', fileSystem: 'Unknown' });
  expect(run.mock.calls).toEqual(Array(2).fill([path.join('resources', 'volume-probe.exe'), [], folder]));
});

it.each(['missing', 'incomplete'])('falls back to the same Windows check for a %s packaged helper', async (failure) => {
  const run = vi.fn();
  if (failure === 'missing') run.mockRejectedValueOnce(new Error('ENOENT'));
  else run.mockResolvedValueOnce('Fixed');
  run.mockResolvedValueOnce('Fixed|ReFS');
  const folder = "C:\\她的门 $试映 '01'";
  await expect(inspectWindowsVolume(folder, run, 'resources')).resolves.toEqual({ driveType: 'Fixed', fileSystem: 'ReFS' });
  const [exe, args, target] = run.mock.calls[1]!;
  expect(exe).toMatch(/powershell\.exe$/u);
  expect(args.join(' ')).not.toContain(folder);
  expect(target).toBe(folder);
});

it.runIf(process.platform === 'win32')('inspects live Windows volume and installed fonts via persistent native helper in milliseconds', async () => {
  const folder = tmpdir();
  const first = await inspectWindowsVolume(folder);
  expect(first.driveType).toBe('Fixed');
  expect(first.fileSystem.length).toBeGreaterThan(0);

  // Subsequent live volume checks must hit the warm persistent helper (< 50 ms, not 400+ ms PowerShell).
  const started = performance.now();
  const second = await inspectWindowsVolume(folder);
  const warmVolumeMs = performance.now() - started;
  expect(second).toEqual(first);
  expect(warmVolumeMs).toBeLessThan(50);

  resetWindowsFontCacheForTests();
  const fonts = await queryWindowsInstalledFontFamilies();
  expect(fonts).toBeDefined();
  expect(fonts!.size).toBeGreaterThan(5);
  expect(fonts!.has('arial') || fonts!.has('segoe ui')).toBe(true);

  const fontCachedStart = performance.now();
  const cachedFonts = await queryWindowsInstalledFontFamilies();
  const fontCachedMs = performance.now() - fontCachedStart;
  expect(cachedFonts).toBe(fonts);
  expect(fontCachedMs).toBeLessThan(5);
});


it.runIf(process.platform === 'win32')('reads live font files, substitutions and multi-string font links in one helper request', async () => {
  const registry = await queryWindowsSubtitleRegistry();
  expect(registry?.files.some(file => /\.(?:ttf|ttc|otf)$/iu.test(file))).toBe(true);
  expect(registry?.configuration).toContain('FontSubstitutes');
  expect(registry?.configuration).toContain('SystemLink');
  expect(registry?.configuration).toContain('MultiString');
});

it('distinguishes offline/recall metadata from an unpinned local file', () => {
  expect(classifyWindowsFileAttributes(0x20)).toBe('local');
  expect(classifyWindowsFileAttributes(0x100000 | 0x20)).toBe('local');
  expect(classifyWindowsFileAttributes(0x1000 | 0x20)).toBe('cloud-only');
  expect(classifyWindowsFileAttributes(0x40000 | 0x20)).toBe('cloud-only');
  expect(classifyWindowsFileAttributes(0x400000 | 0x20)).toBe('cloud-only');
  expect(classifyWindowsFileAttributes(0xffffffff)).toBe('unknown');
});

it.runIf(process.platform === 'win32')('reports actual local Windows file attributes through the existing native helper', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cloud-attributes-'));
  try {
    const file = path.join(dir, '已到 试样.png');
    await writeFile(file, 'local');
    await expect(queryWindowsFileAvailability(file)).resolves.toBe('local');
    await expect(queryWindowsFileAvailability(path.join(dir, '缺失.png'))).resolves.toBe('unknown');
    // A normal missing leaf must not disrupt the next metadata observation.
    await expect(queryWindowsFileAvailability(file)).resolves.toBe('local');
    await expect(Promise.all([
      queryWindowsFileAvailability(path.join(dir, '另一缺失.png')),
      queryWindowsFileAvailability(file),
    ])).resolves.toEqual(['unknown', 'local']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
