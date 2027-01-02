import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { access, readFile, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appRoot } from '../runtime-paths';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';

type HelperChildProcess = ChildProcessByStdio<Writable, Readable, null>;

const execFileAsync = promisify(execFile);
const HELPER_IDLE_MS = 30_000;
const HELPER_REQUEST_TIMEOUT_MS = 5_000;
const FONT_CACHE_TTL_MS = 60_000;

/** A separate, optional operation of the packaged helper. A path-only unlink
 * cannot prove there are no readers or that a racing replacement is ours. */
export async function removeExclusivePixelSnapshot(directory: string, info: BigIntStats, checksum: string,
  resources = process.resourcesPath) {
  if (process.platform !== 'win32' || !resources) return false;
  const result = await runProbe(path.join(resources, 'volume-probe.exe'), [
    '--reclaim-pixels', String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs / 100n + 116444736000000000n), checksum,
  ], directory);
  return result.trim() === 'removed';
}

async function runProbe(exe: string, args: string[], directory: string) {
  const { stdout } = await execFileAsync(exe, args, {
    env: { ...process.env, PANDA_STAGE_EXPORT_VOLUME_PATH: directory },
    windowsHide: true, timeout: 5_000, maxBuffer: 1_024,
  });
  return stdout;
}

function volumeDetails(reply: string) {
  const [driveType, fileSystem, extra] = reply.trim().split('|');
  if (!driveType || !fileSystem || extra !== undefined) throw new Error('Windows returned incomplete volume details.');
  return { driveType, fileSystem };
}

interface PendingCommand {
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class PersistentWindowsNativeHelper {
  private readonly exeCache = new Map<string, Promise<string | undefined>>();
  private child: HelperChildProcess | null = null;
  private childExe: string | null = null;
  private buffer = '';
  private pending: PendingCommand | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  async request(command: string, resources?: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const run = async (): Promise<string> => {
      signal?.throwIfAborted();
      try {
        return await this.sendOnce(command, resources, signal);
      } catch (firstError) {
        if (signal?.aborted) throw firstError;
        // One clean restart in case the idle helper exited between calls.
        this.dispose();
        return await this.sendOnce(command, resources, signal);
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  dispose() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.childExe = null;
    this.buffer = '';
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new Error('Windows native helper disposed.'));
      this.pending = null;
    }
    if (child && !child.killed) {
      try { child.stdin.end('QUIT\n'); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
  }

  private async resolveHelperExecutable(resources?: string): Promise<string | undefined> {
    if (process.platform !== 'win32') return undefined;
    if (resources) {
      const packaged = path.join(resources, 'volume-probe.exe');
      try {
        await access(packaged);
        return packaged;
      } catch { /* fall through to cached dev/unpackaged helper */ }
    }
    const sourcePath = path.join(appRoot, 'scripts/windows-volume.cs');
    const source = await readFile(sourcePath, 'utf8').catch(() => '');
    if (!source) return undefined;
    const digest = createHash('sha256').update(source).digest('hex').slice(0, 16);
    const cachedExe = path.join(tmpdir(), `panda-stage-volume-probe-${digest}.exe`);
    try {
      await access(cachedExe);
      return cachedExe;
    } catch { /* compile once */ }

    const compiler = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'Microsoft.NET',
      'Framework64',
      'v4.0.30319',
      'csc.exe',
    );
    try {
      await access(compiler);
    } catch {
      return undefined;
    }
    const stagedExe = `${cachedExe}.${process.pid}.${Date.now()}.tmp`;
    try {
      await execFileAsync(compiler, ['/nologo', '/optimize+', '/target:exe', `/out:${stagedExe}`, sourcePath], {
        windowsHide: true,
        timeout: 15_000,
        maxBuffer: 64 * 1024,
      });
      await rename(stagedExe, cachedExe).catch(async () => {
        // Another concurrent worker compiled the exact same content-addressed binary.
        await unlink(stagedExe).catch(() => undefined);
      });
      await access(cachedExe);
      return cachedExe;
    } catch {
      await unlink(stagedExe).catch(() => undefined);
      return undefined;
    }
  }

  private async ensureChild(resources?: string): Promise<HelperChildProcess> {
    const cacheKey = resources ?? '';
    let exePromise = this.exeCache.get(cacheKey);
    if (!exePromise) {
      exePromise = this.resolveHelperExecutable(resources);
      this.exeCache.set(cacheKey, exePromise);
    }
    const exe = await exePromise;
    if (!exe) {
      this.exeCache.delete(cacheKey);
      throw new Error('Windows native helper executable unavailable.');
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      if (this.childExe === exe) {
        return this.child;
      }
      this.dispose();
    }
    const child = spawn(exe, ['--serve'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.unref();
    (child.stdin as unknown as { unref?: () => void }).unref?.();
    (child.stdout as unknown as { unref?: () => void }).unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      // A retired helper may flush stdout after a replacement starts. Only
      // the active process owns this buffer and the current pending command.
      if (this.child !== child) return;
      this.buffer += chunk;
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) return;
      const line = this.buffer.slice(0, nl).replace(/\r$/u, '');
      this.buffer = this.buffer.slice(nl + 1);
      const active = this.pending;
      if (!active) return;
      this.pending = null;
      clearTimeout(active.timer);
      this.armIdleTimer();
      if (line.startsWith('OK ')) {
        active.resolve(Buffer.from(line.slice(3), 'base64').toString('utf8'));
      } else if (line.startsWith('ERR ')) {
        active.reject(new Error(Buffer.from(line.slice(4), 'base64').toString('utf8') || 'Helper error'));
      } else {
        active.reject(new Error('Unexpected reply from Windows native helper.'));
      }
    });
    const onExit = () => {
      // Likewise, an old process exiting after dispose/restart cannot fail
      // the unrelated request already sent to its healthy replacement.
      if (this.child !== child) return;
      this.child = null;
      if (this.pending) {
        const active = this.pending;
        this.pending = null;
        clearTimeout(active.timer);
        active.reject(new Error('Windows native helper exited unexpectedly.'));
      }
    };
    child.once('error', onExit);
    child.once('exit', onExit);
    this.child = child;
    this.childExe = exe;
    this.buffer = '';
    return child;
  }

  private armIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.pending) this.dispose();
    }, HELPER_IDLE_MS);
    this.idleTimer.unref();
  }

  private async sendOnce(command: string, resources?: string, signal?: AbortSignal): Promise<string> {
    const child = await this.ensureChild(resources);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    return await new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (this.pending === entry) {
          clearTimeout(entry.timer);
          this.pending = null;
        }
        // Always terminate the persistent child on abort so any late unread
        // response line from this request cannot desynchronize subsequent calls.
        this.dispose();
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      const timer = setTimeout(() => {
        cleanup();
        if (this.pending === entry) {
          this.pending = null;
        }
        this.dispose();
        reject(new Error('Windows native helper timed out.'));
      }, HELPER_REQUEST_TIMEOUT_MS);
      timer.unref();
      const entry: PendingCommand = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        timer,
      };
      this.pending = entry;
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdin.write(`${command}\n`, (err) => {
        if (err && this.pending === entry) {
          this.pending = null;
          clearTimeout(entry.timer);
          entry.reject(err);
        }
      });
    });
  }
}

const nativeHelper = new PersistentWindowsNativeHelper();
let cachedFonts: { families: Set<string>; expiresAt: number } | null = null;

process.once('exit', () => {
  nativeHelper.dispose();
});

export function disposeWindowsNativeHelper(): void {
  nativeHelper.dispose();
}

export function resetWindowsFontCacheForTests(): void {
  cachedFonts = null;
}

/** Enumerate installed Windows font families via the persistent native helper (~5 ms cold, <0.01 ms cached). */
export async function queryWindowsInstalledFontFamilies(
  signal?: AbortSignal,
  resources = process.resourcesPath,
): Promise<Set<string> | undefined> {
  if (process.platform !== 'win32') return undefined;
  if (cachedFonts && cachedFonts.expiresAt > Date.now()) {
    return cachedFonts.families;
  }
  try {
    const raw = await nativeHelper.request('FONTS', resources, signal);
    const names = raw.split(/\r?\n/u).map((name) => name.trim().toLowerCase()).filter(Boolean);
    if (!names.length) return undefined;
    const families = new Set(names);
    cachedFonts = { families, expiresAt: Date.now() + FONT_CACHE_TTL_MS };
    return families;
  } catch {
    return undefined;
  }
}

/** Read registrations afresh so font replacements invalidate subtitle reuse. */
export async function queryWindowsSubtitleRegistry(resources = process.resourcesPath) {
  if (process.platform !== 'win32') return;
  try {
    const configuration = await nativeHelper.request('FONT_REG', resources);
    const files: string[] = [];
    for (const row of configuration.split('\n')) {
      const [group, , type, ...values] = row.split('\0');
      if (!type) return;
      if (group === 'Fonts' || group === 'UserFonts') files.push(...values);
    }
    if (files.length) return { files, configuration };
  } catch { /* Older packaged helpers use the reg.exe fallback. */ }
}

/** File availability is a per-file, live metadata observation, not a content read.
 * UNPINNED alone can still mean local bytes; OFFLINE / RECALL flags indicate
 * that opening or reading could request remote content. */
export type WindowsFileAvailability = 'local' | 'cloud-only' | 'unknown';

export function classifyWindowsFileAttributes(attributes: number): WindowsFileAvailability {
  if (!Number.isInteger(attributes) || attributes <= 0 || attributes >= 0xffffffff) return 'unknown';
  // FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
  return attributes & (0x1000 | 0x40000 | 0x400000) ? 'cloud-only' : 'local';
}

export async function queryWindowsFileAvailability(file: string, signal?: AbortSignal,
  resources = process.resourcesPath): Promise<WindowsFileAvailability> {
  if (process.platform !== 'win32') return 'local';
  try {
    const encoded = Buffer.from(file, 'utf8').toString('base64');
    const reply = await nativeHelper.request(`ATTR ${encoded}`, resources, signal);
    return /^\d+$/u.test(reply) ? classifyWindowsFileAttributes(Number(reply)) : 'unknown';
  } catch {
    signal?.throwIfAborted();
    return 'unknown';
  }
}

/** No guessing from path, size or timestamp when a fixed-volume proof is unavailable. */
export async function localImageJournalVersion(file: string): Promise<string | undefined> {
  if (process.platform !== 'win32' || !/^[a-z]:[\\/]/iu.test(file) ||
      await queryWindowsFileAvailability(file) !== 'local') return;
  const value = await nativeHelper.request('IMGVER ' + Buffer.from(file).toString('base64'), process.resourcesPath);
  return /^\d+:\d+:\d+:\d+:\d+$/u.test(value) ? value : undefined;
}

/** Inspect the current mount on every call, including immediately before committing the file. */
export async function inspectWindowsVolume(
  directory: string,
  run?: typeof runProbe,
  resources = process.resourcesPath,
) {
  if (!run && process.platform === 'win32') {
    try {
      const encoded = Buffer.from(directory, 'utf8').toString('base64');
      return volumeDetails(await nativeHelper.request(`VOL ${encoded}`, resources));
    } catch {
      // Fall through to the direct executable / PowerShell fallback below.
    }
  }
  const execute = run ?? runProbe;
  if (resources) {
    try {
      return volumeDetails(await execute(path.join(resources, 'volume-probe.exe'), [], directory));
    } catch { /* Missing helper, runtime or mount information. Try the system tools below. */ }
  }
  const source = await readFile(path.join(appRoot, 'scripts/windows-volume.cs'), 'utf8').catch(() => '');
  const script = `
$ErrorActionPreference = 'Stop'
$folder = $env:PANDA_STAGE_EXPORT_VOLUME_PATH
try {
  Add-Type -TypeDefinition @'
${source}
'@
  [Console]::Out.Write([PandaVolume]::Read($folder))
} catch {
  $volumes = @(Get-Volume -FilePath $folder -ErrorAction Stop)
  if ($volumes.Count -ne 1) { exit 21 }
  [Console]::Out.Write($volumes[0].DriveType.ToString() + '|' + $volumes[0].FileSystem)
}
`;
  const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return volumeDetails(await execute(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], directory));
}
