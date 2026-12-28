import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { disposeWindowsNativeHelper, queryWindowsFileAvailability } from '../../src/main/services/windows-volume';

const hook = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: hook.spawn,
}));

it.each(['exit', 'stdout'] as const)('ignores a retired Windows ATTR helper’s late %s while a healthy replacement serves the next file', async late => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-volume-helper-lifecycle-'));
  await writeFile(path.join(dir, 'volume-probe.exe'), 'fake executable');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const retired: FakeChild[] = [];
  const reply = (prefix: 'OK' | 'ERR', value: string) => prefix + ' ' + Buffer.from(value).toString('base64') + '\n';
  class FakeChild extends EventEmitter {
    killed = false;
    exitCode: number | null = null;
    unref = vi.fn();
    stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    stdin = {
      end: vi.fn(),
      write: (line: string, callback: (error?: Error) => void) => {
        callback();
        queueMicrotask(() => {
          const file = Buffer.from(line.trim().slice(5), 'base64').toString('utf8');
          if (file.endsWith('missing.png')) {
            // Old native helper reported missing attributes as transport ERR.
            this.stdout.emit('data', reply('ERR', 'File attributes unavailable'));
            return;
          }
          const stale = retired.shift();
          if (stale) {
            if (late === 'stdout') stale.stdout.emit('data', reply('OK', '4294967295'));
            else stale.emit('exit');
          }
          this.stdout.emit('data', reply('OK', '32'));
        });
      },
    };
    kill() { this.killed = true; this.exitCode = 0; retired.push(this); return true; }
  }
  try {
    disposeWindowsNativeHelper();
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    hook.spawn.mockImplementation(() => new FakeChild());
    await expect(queryWindowsFileAvailability(path.join(dir, 'missing.png'), undefined, dir)).resolves.toBe('unknown');
    await expect(queryWindowsFileAvailability(path.join(dir, 'author.txt'), undefined, dir)).resolves.toBe('local');
    await expect(queryWindowsFileAvailability(path.join(dir, 'neighbor.png'), undefined, dir)).resolves.toBe('local');
    expect(hook.spawn).toHaveBeenCalledTimes(2);
  } finally {
    disposeWindowsNativeHelper();
    hook.spawn.mockReset();
    Object.defineProperty(process, 'platform', platform);
    await rm(dir, { recursive: true, force: true });
  }
});
