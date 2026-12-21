import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { inspectWindowsVolume } from '../../src/main/services/windows-volume';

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
