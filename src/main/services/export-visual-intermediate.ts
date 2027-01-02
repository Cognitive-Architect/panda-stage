import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { removeExclusivePixelSnapshot } from './windows-volume';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { release } from 'node:os';
import { MAX_RAW_EXPORT_FRAME_BYTES } from '../../shared/export-types';

const magic = Buffer.from('PSVF0001');
const maxEntries = 24;
const headerBytes = magic.length + 32;
const entryHeaderBytes = 36;
const maximumBytes = headerBytes + maxEntries * entryHeaderBytes + MAX_RAW_EXPORT_FRAME_BYTES;
const abandonedStagingMs = 60 * 60 * 1000;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();

// Bump for changes to acting, colour or effects, not for unrelated builds.
// The queue and the stricter renderer cache identity must agree on pixel routes.
export function visualContract() {
  return createHash('sha256').update(JSON.stringify(['stage-appearance-v1', process.versions.chrome?.split('.')[0],
    process.env.PANDA_STAGE_EXPORT_DRAW_MODE, process.env.PANDA_STAGE_EXPORT_PNG_MODE,
    process.env.PANDA_STAGE_EXPORT_DIRECT_TARGET, process.env.PANDA_STAGE_EXPORT_DIRECT_PAINTER !== '0',
    process.env.PANDA_STAGE_EXPORT_DIRECT_BATCH !== '0',
  ])).digest('hex');
}

/** Vite gives the packaged hidden page content-addressed dependency URLs. Keep
 * unbundled/dev renderers, other Chromium builds, and alternate draw modes out
 * of each other's disk cache. */
export async function fingerprintPackagedVisualRenderer(
  hiddenPage: string,
  gpuInfo: unknown,
  featureStatus: object,
  launchFlags: readonly string[],
): Promise<string | undefined> {
  const info = gpuInfo as { gpuDevice?: unknown[]; auxAttributes?: Record<string, unknown> } | null | undefined;
  const capabilities = Object.entries(featureStatus).sort(([left], [right]) => left.localeCompare(right));
  if (!Array.isArray(info?.gpuDevice) || !info.gpuDevice.length || !capabilities.length) return undefined;
  // Omit changing counters and addresses. Driver, active device, GL/ANGLE
  // configuration and Chromium's enabled raster/compositing features matter.
  const drivers = Object.entries(info.auxAttributes ?? {}).filter(([key, value]) =>
    /^(?:gl(?:Renderer|Vendor|Version|ImplementationParts)|driver(?:Vendor|Version)|displayType|skiaBackendType|inProcessGpu|softwareRendering)$/iu.test(key) &&
    (typeof value === 'string' || typeof value === 'boolean')).sort(([left], [right]) => left.localeCompare(right));
  if (drivers.length === 0) return undefined;
  try {
    const file = await open(hiddenPage, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > 64 * 1024) return undefined;
      const html = Buffer.alloc(stat.size);
      if ((await file.read(html, 0, html.length, 0)).bytesRead !== html.length) return undefined;
      if (!/assets\/[^"'\s]+-[\w-]{6,}\.js/u.test(html.toString('utf8'))) return undefined;
      return createHash('sha256').update(html).update(JSON.stringify([
        process.platform, process.arch, release(), process.versions.electron, process.versions.chrome,
        info.gpuDevice, drivers, capabilities, launchFlags,
        visualContract(),
      ])).digest('hex');
    } finally { await file.close(); }
  } catch { return undefined; }
}

/** App-owned, losable intermediate pixels. Never a Project, export receipt or
 * authority to overwrite an output. Single bounded snapshot and exclusive
 * staging name avoid accumulating per-export files after interruption. */
export class ExportVisualIntermediate {
  private reads: Promise<Map<string, Uint8Array>> | undefined;
  private tail = Promise.resolve();
  private published?: { file: BigIntStats; checksum: string };
  private unusable = false;
  private fontIdentity?: string;

  constructor(private readonly directory: string, private identity?: string) { }

  get rendererIdentity(): string { return this.identity ?? ''; }
  get active(): boolean { return Boolean(this.identity) && !this.unusable; }

  get subtitleEnvironment(): string | undefined { return this.fontIdentity; }

  initializeIdentity(identity: string, fonts?: string): void {
    this.identity ??= identity;
    this.fontIdentity ??= fonts;
  }

  disable(): void {
    this.unusable = true;
    this.reads = undefined;
  }

  get checkpointDirectory(): string { return path.join(this.directory, 'frames'); }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (!this.active) return undefined;
    const entries = await (this.reads ??= this.load());
    if (!this.active) return undefined;
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
    }
    return hit;
  }

  publish(additions: ReadonlyMap<string, Uint8Array>): Promise<void> {
    if (!this.active || !additions.size) return Promise.resolve();
    const operation = this.tail.then(async () => {
      if (!this.active) return;
      const entries = await (this.reads ??= this.load());
      if (!this.active) return;
      let bytes = [...entries.values()].reduce((sum, value) => sum + value.byteLength, 0);
      for (const [key, value] of additions) {
        if (!/^[\da-f]{64}$/u.test(key) || !value.byteLength || value.byteLength > MAX_RAW_EXPORT_FRAME_BYTES) continue;
        bytes -= entries.get(key)?.byteLength ?? 0;
        entries.delete(key);
        while (bytes + value.byteLength > MAX_RAW_EXPORT_FRAME_BYTES || entries.size >= maxEntries) {
          const oldest = entries.keys().next().value!;
          bytes -= entries.get(oldest)!.byteLength;
          entries.delete(oldest);
        }
        entries.set(key, value);
        bytes += value.byteLength;
      }
      await this.save(entries, bytes);
    }).catch(() => {
      // A missing/locked/full cache must not turn an already published output into failure.
    });
    this.tail = operation;
    return operation;
  }

  async inspectPixels(clear: boolean) {
    await this.tail;
    if (clear) this.reads = undefined;
    if (!await this.isOwnedDirectory()) return 0;
    const filename = path.join(this.directory, 'visuals.bin');
    const info = await lstat(filename).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink() || info.size > maximumBytes) return 0;
    // Never remove an unfamiliar file with the same name.
    if (!(await this.load()).size) return 0;
    if (clear) await unlink(filename);
    return info.size;
  }

  // Readers retain their decoded bytes. Never claim another process's publication,
  // an adopted disk hit, a pending file, or an encoded checkpoint.
  async reclaimPublishedPixels(canContinue: () => boolean, remove = removeExclusivePixelSnapshot) {
    const owned = this.published;
    if (!owned || !this.active || !canContinue()) return 0;
    const prior = this.tail;
    await prior;
    if (prior !== this.tail || !await this.isOwnedDirectory()) return 0;
    const current = await lstat(path.join(this.directory, 'visuals.bin'), { bigint: true }).catch(() => undefined);
    if (!current?.isFile() || current.isSymbolicLink() || current.nlink !== 1n || !current.ino ||
        current.dev !== owned.file.dev || current.ino !== owned.file.ino || current.size !== owned.file.size ||
        current.mtimeNs !== owned.file.mtimeNs || !this.active || this.tail !== prior || this.published !== owned || !canContinue()) return 0;
    const removed = await remove(this.directory, current, owned.checksum).catch(() => false);
    if (!removed) return 0;
    if (this.published === owned) this.published = undefined;
    return Number(current.size);
  }

  private async isOwnedDirectory(): Promise<boolean> {
    const info = await lstat(this.directory).catch(() => null);
    return Boolean(info?.isDirectory() && !info.isSymbolicLink());
  }

  private async load(): Promise<Map<string, Uint8Array>> {
    const empty = new Map<string, Uint8Array>();
    try {
      if (!await this.isOwnedDirectory()) return empty;
      const filename = path.join(this.directory, 'visuals.bin');
      const entry = await lstat(filename);
      if (!entry.isFile() || entry.isSymbolicLink() || entry.size < headerBytes || entry.size > maximumBytes) return empty;
      const file = await open(filename, 'r');
      try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size) return empty;
        const data = Buffer.alloc(opened.size);
        let read = 0;
        while (read < data.length) {
          const result = await file.read(data, read, data.length - read, read);
          if (!result.bytesRead) return empty;
          read += result.bytesRead;
        }
        if (!data.subarray(0, magic.length).equals(magic) ||
            !digest(data.subarray(headerBytes)).equals(data.subarray(magic.length, headerBytes))) return empty;
        const result = new Map<string, Uint8Array>();
        let offset = headerBytes;
        let bytes = 0;
        while (offset < data.length) {
          if (result.size >= maxEntries || offset + entryHeaderBytes > data.length) return empty;
          const key = data.toString('hex', offset, offset + 32);
          const size = data.readUInt32BE(offset + 32);
          offset += entryHeaderBytes;
          bytes += size;
          if (!size || bytes > MAX_RAW_EXPORT_FRAME_BYTES || offset + size > data.length || result.has(key)) return empty;
          // Entries own their storage so eviction does not retain the entire old snapshot.
          result.set(key, Uint8Array.from(data.subarray(offset, offset + size)));
          offset += size;
        }
        return result;
      } finally { await file.close(); }
    } catch { return empty; }
  }

  private async save(entries: ReadonlyMap<string, Uint8Array>, pixelBytes: number): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!await this.isOwnedDirectory()) return;
    const temporary = path.join(this.directory, 'visuals.pending');
    const old = await lstat(temporary).catch(() => null);
    if (old?.isFile() && !old.isSymbolicLink() && Date.now() - old.mtimeMs > abandonedStagingMs) {
      await unlink(temporary).catch(() => {});
    }
    const file = await open(temporary, 'wx', 0o600);
    let checksum: string;
    let written: BigIntStats;
    try {
      try {
        const data = Buffer.alloc(headerBytes + entries.size * entryHeaderBytes + pixelBytes);
        magic.copy(data);
        let offset = headerBytes;
        for (const [key, value] of entries) {
          data.write(key, offset, 32, 'hex');
          data.writeUInt32BE(value.byteLength, offset + 32);
          offset += entryHeaderBytes;
          data.set(value, offset);
          offset += value.byteLength;
        }
        const hash = digest(data.subarray(headerBytes));
        hash.copy(data, magic.length);
        checksum = hash.toString('hex');
        await file.writeFile(data);
        await file.sync();
        written = await file.stat({ bigint: true });
      } finally { await file.close(); }
      if (this.active) {
        const filename = path.join(this.directory, 'visuals.bin');
        await rename(temporary, filename);
        const next = await lstat(filename, { bigint: true });
        this.published = next.ino === written.ino && next.dev === written.dev && next.size === written.size
          ? { file: next, checksum } : undefined;
      }
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
}
