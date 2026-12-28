import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, statfs, writeFile } from 'node:fs/promises';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ArsenalVisualDevicePreferenceSchema, ArsenalVisualWorkloadSchema, type ArsenalVisualDevicePreference, type ArsenalVisualWorkload } from '../../shared/resource-library-api';
import { LOW_IDLE_DISK_BYTES } from './IdleRenderService';
import { z } from 'zod';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';
import { privateArsenalCacheFile } from './arsenal-cache-path';
import { claimLocalProfileLease } from './local-profile-lease';
import { ArsenalDurablePlacements, ArsenalResultLocationUnavailable, bindReadOnlyArsenalResultDirectory, openArsenalDurablePlacements, type ArsenalPlacementKind } from './arsenal-durable-placements';

const Location = z.strictObject({ directory: z.string().min(1).max(32767), owner: z.uuid().optional(),
  directoryId: z.string().regex(/^\d+:\d+$/).optional() }).refine(x => !!x.owner === !!x.directoryId);
const Settings = z.strictObject({ location: Location, cacheMiB: z.int().min(16).max(192), visualWorkload: ArsenalVisualWorkloadSchema.default('normal'), visualDevicePreference: ArsenalVisualDevicePreferenceSchema.default('cpu'), clear: Location.optional(), durable: ArsenalDurablePlacements.optional() });
const maxBytes = 128 * 1024;
const marker = '.panda-arsenal-cache.json';
const cacheNames = ['desktop-library-index-v1.json', 'desktop-library-symbols-v1.sqlite', 'desktop-library-visual-v1.sqlite'];
type Location = z.infer<typeof Location>;

function directoryId(directory: string) {
  const stat = lstatSync(directory, { bigint: true });
  return stat.dev.toString() + ':' + stat.ino.toString();
}

function valid(location: Location, profile: string) {
  try {
    if (!path.isAbsolute(location.directory) || realpathSync(location.directory) !== location.directory ||
        !lstatSync(location.directory).isDirectory()) return false;
    if (!location.owner) return location.directory === profile;
    if (!path.basename(location.directory).startsWith('panda-arsenal-cache-') ||
        directoryId(location.directory) !== location.directoryId) return false;
    const file = path.join(location.directory, marker);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) return false;
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      const buffer = Buffer.alloc(1025);
      if (!current.isFile() || current.nlink !== 1 || current.ino !== stat.ino || current.dev !== stat.dev ||
          current.size > 1024 || readSync(fd, buffer, 0, buffer.length, 0) !== current.size) return false;
      return JSON.parse(buffer.subarray(0, current.size).toString('utf8')) === location.owner;
    } finally { closeSync(fd); }
  } catch { return false; }
}

// Cache roots are picked by the trusted desktop dialog. A distinct owned
// directory avoids collisions with source archives and other disk contents.
// Knowledge, original files and project outputs never resolve through here.
type ResourceSample = { diskPressure: 'normal' | 'low' | 'unknown'; diskAvailableBytes: number | null };
export type ArsenalResourcePolicy = {
  refresh(force?: boolean): Promise<ResourceSample & { visualFileLimit: number; visualWorkload: ArsenalVisualWorkload; visualDevicePreference: ArsenalVisualDevicePreference }>;
  canWrite(): boolean;
};
async function freeDisk(directory: string) {
  const volume = await statfs(directory);
  return volume.bavail * volume.bsize;
}

function settingsVersion(targetPath: string) {
  const info = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1n || realpathSync(targetPath) !== targetPath) throw Error('资料位置设置不安全。');
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

/** Standalone continuity reads must resolve the same saved placement without
 * starting another storage owner (which could migrate or empty cache data). */
export async function bindSavedArsenalResultDirectory(userData: string, source: string) {
  try {
    const profile = await realpath(userData);
    const targetPath = path.join(profile, 'arsenal-cache-settings-v1.json');
    const expectedVersion = settingsVersion(targetPath);
    const settings = await readBoundedJsonFile(targetPath, maxBytes, Settings, 'Arsenal cache settings');
    const assertCurrent = () => {
      if (settingsVersion(targetPath) !== expectedVersion) throw new ArsenalResultLocationUnavailable();
    };
    assertCurrent();
    return await bindReadOnlyArsenalResultDirectory(settings?.durable, source, assertCurrent);
  } catch { throw new ArsenalResultLocationUnavailable(); }
}

export async function createArsenalStorage(userData: string, diskBytes = freeDisk, exclusiveProfile = false) {
  const profile = await realpath(await mkdir(userData, { recursive: true }).then(() => userData));
  const targetPath = path.join(profile, 'arsenal-cache-settings-v1.json');
  const fallback: Location = { directory: profile };
  let settings: z.infer<typeof Settings> = { location: fallback, cacheMiB: 192, visualWorkload: 'normal', visualDevicePreference: 'cpu' };
  let warning = false, settingsUnreadable = false, closed = false;
  // The installed app keeps the same OS lease for the lifetime of all native
  // shelf/result/queue owners. The kernel releases it on a normal exit/crash.
  let releaseOwner: Awaited<ReturnType<typeof claimLocalProfileLease>> | undefined;
  if (exclusiveProfile) {
    try { releaseOwner = await claimLocalProfileLease('arsenal-owner', profile.toLowerCase()); }
    catch { warning = true; settingsUnreadable = true; }
  }
  function version() { return settingsVersion(targetPath); }
  let expectedVersion: string | undefined;
  try {
    expectedVersion = version();
    settings = await readBoundedJsonFile(targetPath, maxBytes, Settings, 'Arsenal cache settings') ?? settings;
    if (version() !== expectedVersion) throw Error('资料位置已由另一实例修改。');
  } catch { warning = true; settingsUnreadable = true; }
  function assertCurrent() {
    if (closed || settingsUnreadable) throw Error('资料位置设置不可用，暂不使用旧副本。');
    if (version() !== expectedVersion) throw Error('资料位置已由另一实例修改，请重启后再试。');
  }
  async function close() {
    closed = true;
    const release = releaseOwner;
    releaseOwner = undefined;
    await release?.();
  }
  async function save(next: typeof settings, guard?: { prepare(): Promise<void>; verify(): void }) {
    assertCurrent();
    await writeDurableJsonFile(next, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
      maxBytes, label: 'Arsenal cache settings', beforeWrite: assertCurrent, afterSync: guard?.prepare,
      // All final witnesses and the atomic settings rename happen without an
      // asynchronous continuation between them. Production additionally holds
      // the OS owner lease so a second editor cannot race its live operations.
      beforePublish: () => { assertCurrent(); guard?.verify(); } });
    expectedVersion = version();
    settings = next;
  }

  const durable = await openArsenalDurablePlacements(profile, settings.durable, (next, guard) => save({ ...settings, durable: next }, guard),
    !settingsUnreadable, assertCurrent);

  // No open cache handles or jobs exist at this point. Never recursively
  // delete the selected directory, unknown content or an aliased file.
  if (settings.clear && !settingsUnreadable) {
    try {
      assertCurrent();
      if (!valid(settings.clear, profile)) throw Error('Cache location unavailable.');
      const directoryIdentity = lstatSync(settings.clear.directory, { bigint: true });
      for (const name of cacheNames) {
        assertCurrent();
        const file = path.join(settings.clear.directory, name);
        if (!valid(settings.clear, profile)) throw Error('Cache location unavailable.');
        const currentDirectory = lstatSync(settings.clear.directory, { bigint: true });
        if (currentDirectory.ino !== directoryIdentity.ino || currentDirectory.dev !== directoryIdentity.dev ||
            !privateArsenalCacheFile(file)) throw Error('Cache file is not exclusively owned.');
        const stat = await lstat(file, { bigint: true }).catch(error => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
        // Revalidate after the asynchronous observation and remove in the same
        // synchronous turn; a detached or replaced path must remain untouched.
        if (!valid(settings.clear, profile) || !privateArsenalCacheFile(file))
          throw Error('Cache location or file changed.');
        const liveDirectory = lstatSync(settings.clear.directory, { bigint: true });
        const liveFile = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (liveDirectory.ino !== directoryIdentity.ino || liveDirectory.dev !== directoryIdentity.dev)
          throw Error('Cache location changed.');
        if (!stat && !liveFile) continue;
        if (!stat || !liveFile || !stat.isFile() || stat.nlink !== 1n || liveFile.dev !== stat.dev || liveFile.ino !== stat.ino ||
            !liveFile.isFile() || liveFile.nlink !== 1n) throw Error('Cache file changed.');
        assertCurrent();
        unlinkSync(file);
      }
      await save({ ...settings, clear: undefined });
    } catch { warning = true; }
  }
  function bind(location: Location) {
    try {
      const identity = lstatSync(location.directory, { bigint: true });
      const savedMarker = location.owner && lstatSync(path.join(location.directory, marker), { bigint: true });
      const check = () => {
        if (realpathSync(location.directory) !== location.directory) return false;
        const current = lstatSync(location.directory, { bigint: true });
        if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) return false;
        if (!savedMarker) return true;
        // The content was validated at startup; check its version rather than
        // reopening and parsing it for every symbol or image.
        const live = lstatSync(path.join(location.directory, marker), { bigint: true });
        return live.isFile() && live.nlink === 1n && live.dev === savedMarker.dev && live.ino === savedMarker.ino &&
          live.size === savedMarker.size && live.mtimeNs === savedMarker.mtimeNs && live.ctimeNs === savedMarker.ctimeNs;
      };
      if (valid(location, profile) && check()) return { location, check };
    } catch { /* The chosen disk can disappear at any time; use the profile. */ }
  }
  const configured = bind(settings.location);
  const candidate = configured ?? bind(fallback);
  if (!candidate) throw Error('本机配置目录不可用。');
  const bound = candidate;
  const active = { ...bound.location, cacheMiB: settings.cacheMiB };
  // Cache and decoder scratch may reside on separate disks. Probe free space
  // rather than allocating test files; ordinary lookup never depends on a
  // successful probe. Reuse the existing idle-render reserve.
  let pressure: ResourceSample = { diskPressure: 'unknown', diskAvailableBytes: null };
  let checkedAt = -Infinity;
  let checking: Promise<void> | undefined;
  function visualFileLimit() {
    return pressure.diskPressure === 'low' || settings.visualWorkload === 'paused' ? 0
      : settings.visualWorkload === 'light' ? 100 : 1000;
  }
  const resources: ArsenalResourcePolicy = {
    async refresh(force = false) {
      if (!checking && (force || performance.now() - checkedAt >= 1000)) {
        checking = Promise.all([...new Set([active.directory, tmpdir()])].map(async directory => {
          try {
            const bytes = await diskBytes(directory);
            return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
          } catch { return null; }
        })).then(samples => {
          const known = samples.filter((bytes): bytes is number => bytes !== null);
          const low = known.some(bytes => bytes < LOW_IDLE_DISK_BYTES);
          const complete = known.length === samples.length;
          pressure = { diskPressure: low ? 'low' : complete ? 'normal' : 'unknown',
            diskAvailableBytes: complete ? Math.min(...known) : null };
          checkedAt = performance.now();
        }).finally(() => { checking = undefined; });
      }
      await checking;
      return { ...pressure, visualFileLimit: visualFileLimit(), visualWorkload: settings.visualWorkload, visualDevicePreference: settings.visualDevicePreference };
    },
    canWrite: () => pressure.diskPressure !== 'low',
  };
  await resources.refresh(true);

  function allowFile(file: string) {
    if (closed || settingsUnreadable) return false;
    return path.dirname(file) === active.directory && cacheNames.includes(path.basename(file)) && bound.check();
  }
  function cacheSize() {
    let bytes = 0, overBudget = false;
    const visualMiB = Math.floor(active.cacheMiB / 3);
    const indexes = [
      { name: 'desktop-library-symbols-v1.sqlite', cap: (active.cacheMiB - visualMiB) * 1024 * 1024 },
      { name: 'desktop-library-visual-v1.sqlite', cap: visualMiB * 1024 * 1024 },
    ];
    for (const { name, cap } of indexes) {
      const file = path.join(active.directory, name);
      if (!privateArsenalCacheFile(file, allowFile)) return { bytes: null, overBudget: false };
      try {
        const size = lstatSync(file, { throwIfNoEntry: false })?.size ?? 0;
        bytes += size;
        overBudget ||= size > cap;
      } catch { return { bytes: null, overBudget: false }; }
    }
    return { bytes, overBudget };
  }

  function status(source?: string) {
    const { bytes: existingBytes, overBudget } = cacheSize();
    return { cacheDirectory: settings.location.directory, activeDirectory: active.directory, budgetMiB: settings.cacheMiB,
      activeBudgetMiB: active.cacheMiB, existingBytes,
      overBudget,
      unavailable: !configured || warning || existingBytes === null,
      restartRequired: durable.restartRequired(source) || settings.location.directory !== active.directory || settings.cacheMiB !== active.cacheMiB || !!settings.clear,
      clearPending: !!settings.clear, clearDirectory: settings.clear?.directory,
      ...durable.status(source), ...pressure, visualWorkload: settings.visualWorkload,
      visualFileLimit: visualFileLimit(), visualDevicePreference: settings.visualDevicePreference,
      visualDevice: settings.visualDevicePreference === 'cpu' ? 'cpu' as const : 'unknown' as const,
    };
  }

  let changing = false;
  async function change(request: { directory?: string; cacheMiB?: number; visualWorkload?: ArsenalVisualWorkload; visualDevicePreference?: ArsenalVisualDevicePreference; clear?: boolean; cancelClear?: boolean }) {
    if (changing) throw Error('正在保存缓存设置，请稍后重试。');
    changing = true;
    try {
      assertCurrent();
      let location = settings.location;
      if (request.directory !== undefined) {
        if (!path.isAbsolute(request.directory)) throw Error('请选择缓存目录。');
        const parent = await realpath(request.directory);
        if (!(await lstat(parent)).isDirectory()) throw Error('请选择缓存目录。');
        const created = await mkdtemp(path.join(parent, 'panda-arsenal-cache-'));
        const owner = randomUUID();
        await writeFile(path.join(created, marker), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
        location = { directory: await realpath(created), owner, directoryId: directoryId(created) };
      }
      await save(Settings.parse({ ...settings, location, cacheMiB: request.cacheMiB ?? settings.cacheMiB, visualWorkload: request.visualWorkload ?? settings.visualWorkload, visualDevicePreference: request.visualDevicePreference ?? settings.visualDevicePreference,
        clear: request.cancelClear ? undefined : request.clear ? bound.location : settings.clear }));
      await resources.refresh(true);
      return status();
    } finally { changing = false; }
  }
  async function changeDurable(kind: ArsenalPlacementKind, source: string | undefined, directory?: string) {
    if (changing) throw Error('正在保存素材设置，请稍后重试。');
    changing = true;
    try {
      await durable.change(kind, source, directory);
      return status(source);
    } finally { changing = false; }
  }
  async function initializeKnowledgeQueue() {
    if (changing) throw Error('正在保存素材设置，请稍后重试。');
    changing = true;
    try { await durable.initializeKnowledgeQueue(); }
    finally { changing = false; }
  }
  async function recoverKnowledgeQueue() {
    if (changing) throw Error('正在保存素材设置，请稍后重试。');
    changing = true;
    try { await durable.recoverKnowledgeQueue(); }
    finally { changing = false; }
  }
  return { active, status, change, changeDurable, initializeKnowledgeQueue, recoverKnowledgeQueue, allowFile, resources, close,
    knowledgeDirectory: durable.knowledgeDirectory, assertKnowledgeDirectory: durable.assertKnowledgeDirectory,
    bindKnowledgeDatabase: durable.bindKnowledgeDatabase, readKnowledgeQueue: durable.readKnowledgeQueue, queueOwner: durable.queueOwner,
    resultDirectory: durable.resultDirectory };
}
