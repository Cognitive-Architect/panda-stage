import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateRaw, inflateRaw } from 'node:zlib';
import type { Project } from '../../domain/models';
import { MAX_RAW_EXPORT_FRAME_BYTES } from '../../shared/export-types';
import type { FrozenExportInput } from './ExportPreparationService';
import { isFrozenStill } from './export-still-shot';
import { EncodedExportCheckpoint } from './export-encoded-checkpoint';

const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest();
const compress = promisify(deflateRaw);
const decompress = promisify(inflateRaw);
const maxFiles = 2048;
const maxBytes = 64 * 1024 * 1024;
const expiryMs = 24 * 60 * 60 * 1000;
const digestBytes = 32;
const frameDigest = (name: string, bytes: Uint8Array) => createHash('sha256').update(name).update(bytes).digest();
const ownedName = /^[0-9a-f]{64}-[0-9]{1,4}\.frame(?:\.[0-9a-f-]{36}\.pending)?$/u;

type FrameType = 'png' | 'rgba';

interface CheckpointFile { size: number; device: number; inode: number }

/** Independent render inputs only: never stores output authority, a partial
 * encoder stream, audio, or a renderer's live state. Ignore unknown sources
 * and any scene that can depend on ambient fonts or advancing media state. */
export async function openExportFrameCheckpoint(
  directory: string,
  rendererIdentity: string,
  input: FrozenExportInput,
  shots: Project['shots'],
  type: FrameType,
  solidClear: boolean,
  unavailable?: (reason: string) => void,
): Promise<ExportFrameCheckpoint | undefined> {
  const { candidate, media } = input;
  const miss = (reason: string) => { unavailable?.(reason); return undefined; };
  if (candidate.dirtyAtCapture !== false || !candidate.projectRoot || candidate.projectId !== candidate.project.id ||
      !Array.isArray(candidate.mediaManifest) || shots.length === 0) return miss('snapshot-ineligible');
  if (shots.some(shot => shot.sharedSceneLink)) return miss('shared-scene');
  if (shots.some(shot => shot.dialogues.length)) return miss('dialogue');
  if (shots.some(shot => shot.layers.some(layer => layer.source.kind !== 'asset'))) return miss('non-image-layer');

  const manifest = new Map(candidate.mediaManifest.filter(entry => entry.kind === 'image').map(entry => [entry.assetId, entry]));
  const images = new Map(media.filter(item => item.kind === 'image').map(item => [item.assetId, item]));
  const sources = new Set(shots.flatMap(shot => shot.layers.flatMap(layer => layer.source.kind === 'asset' ? [layer.source.assetId] : [])));
  const mediaIdentity: Array<[string, string, string]> = [];
  for (const id of [...sources].sort()) {
    const item = manifest.get(id);
    const frozen = images.get(id);
    if (!item || !frozen || item.mimeType !== frozen.mimeType || !/^[0-9a-f]{64}$/u.test(item.sha256) ||
        !isFrozenStill(frozen)) return miss('unverified-still');
    mediaIdentity.push([id, item.mimeType, item.sha256]);
  }
  // The formal preparation store has already verified these exact frozen bytes.
  // A retry must establish that again. Output pathname, approval and attempt
  // IDs are deliberately not credentials or part of this derived pixel key.
  const identity = digest(JSON.stringify([
    'export-frame-checkpoint-1', rendererIdentity, candidate.projectRoot, candidate.projectId,
    candidate.project, candidate.scope, candidate.renderSettings, candidate.cameraMode,
    candidate.dialogueSilence, mediaIdentity, type, solidClear,
  ])).toString('hex');
  const { width, height } = candidate.renderSettings;
  try {
    return await ExportFrameCheckpoint.open(directory, identity, type, width * height * 4) ?? miss('checkpoint-storage');
  } catch { return miss('checkpoint-storage'); }
}

/** A bounded prefix of valid frames survives an encoder failure, abort, or
 * process loss. Each entry has its own commit point; incomplete writes and
 * corrupt data are misses. Every retry still creates an ordinary fresh sink. */
export class ExportFrameCheckpoint {
  private readonly files = new Map<string, CheckpointFile>();
  private bytes = 0;
  private writesDisabled = false;
  private writeTail = Promise.resolve();

  private constructor(
    private readonly directory: string,
    private readonly attemptIdentity: string,
    private readonly type: FrameType,
    private readonly rgbaSize: number,
  ) {}

  static async open(directory: string, identity: string, type: FrameType, rgbaSize: number) {
    const baseDirectory = path.dirname(directory);
    await mkdir(baseDirectory, { recursive: true, mode: 0o700 });
    const base = await lstat(baseDirectory);
    if (!base.isDirectory() || base.isSymbolicLink()) return undefined;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const dir = await lstat(directory);
    if (!dir.isDirectory() || dir.isSymbolicLink()) return undefined;
    const checkpoint = new ExportFrameCheckpoint(directory, identity, type, rgbaSize);
    const candidates: Array<{ name: string; info: CheckpointFile; modified: number }> = [];
    const cutoff = Date.now() - expiryMs;
    for await (const entry of await opendir(directory)) {
      if (!entry.isFile() || !ownedName.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      const stat = await lstat(file).catch(() => undefined);
      if (!stat?.isFile() || stat.isSymbolicLink()) continue;
      if (stat.mtimeMs < cutoff) {
        await unlink(file).catch(() => {});
      } else {
        candidates.push({ name: entry.name, info: { size: stat.size, device: stat.dev, inode: stat.ino }, modified: stat.mtimeMs });
      }
    }
    // Keep the currently requested attempt first; completed/old attempts
    // cannot permanently fill the new attempt's allowance.
    const current = identity + '-';
    candidates.sort((left, right) => Number(right.name.startsWith(current)) - Number(left.name.startsWith(current)) ||
      right.modified - left.modified);
    for (const candidate of candidates) {
      const { name, info } = candidate;
      if (checkpoint.files.size >= maxFiles || checkpoint.bytes + info.size > maxBytes) {
        await unlink(path.join(directory, name)).catch(() => {});
        continue;
      }
      checkpoint.files.set(name, info);
      checkpoint.bytes += info.size;
    }
    return checkpoint;
  }

  encodedVideo(encoderIdentity: string): EncodedExportCheckpoint {
    const identity = digest(JSON.stringify(['silent-track-1', this.attemptIdentity, encoderIdentity])).toString('hex');
    return new EncodedExportCheckpoint(this.directory, identity);
  }

  private name(index: number): string | undefined {
    return Number.isSafeInteger(index) && index >= 0 && index < maxFiles
      ? this.attemptIdentity + '-' + index + '.frame' : undefined;
  }

  async read(index: number): Promise<Uint8Array | undefined> {
    const name = this.name(index);
    const entry = name ? this.files.get(name) : undefined;
    if (!name || !entry || entry.size <= digestBytes || entry.size > MAX_RAW_EXPORT_FRAME_BYTES + digestBytes) return undefined;
    const file = await open(path.join(this.directory, name), 'r').catch(() => undefined);
    if (!file) return undefined;
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.size !== entry.size || opened.dev !== entry.device || opened.ino !== entry.inode) return undefined;
      const data = Buffer.alloc(entry.size);
      for (let offset = 0; offset < data.byteLength;) {
        const { bytesRead } = await file.read(data, offset, data.byteLength - offset, offset);
        if (!bytesRead) return undefined;
        offset += bytesRead;
      }
      const payload = data.subarray(digestBytes);
      if (!frameDigest(name, payload).equals(data.subarray(0, digestBytes))) return undefined;
      if (this.type === 'png') return payload;
      const rgba = await decompress(payload, { maxOutputLength: this.rgbaSize });
      return rgba.byteLength === this.rgbaSize ? rgba : undefined;
    } catch { return undefined; }
    finally { await file.close().catch(() => {}); }
  }

  retain(index: number, bytes: Uint8Array): Promise<void> {
    const write = this.writeTail.then(() => this.retainOne(index, bytes));
    this.writeTail = write;
    return write;
  }

  private async retainOne(index: number, bytes: Uint8Array): Promise<void> {
    const name = this.name(index);
    if (!name || this.writesDisabled || !bytes.byteLength || bytes.byteLength > MAX_RAW_EXPORT_FRAME_BYTES) return;
    const pending = path.join(this.directory, name + '.' + randomUUID() + '.pending');
    try {
      const payload = this.type === 'rgba' ? await compress(bytes, { level: 1 }) : bytes;
      if (payload.byteLength > MAX_RAW_EXPORT_FRAME_BYTES) return;
      const size = payload.byteLength + digestBytes;
      const existing = this.files.get(name)?.size ?? 0;
      if (this.files.size + Number(!existing) > maxFiles || this.bytes - existing + size > maxBytes) {
        for (const [other, entry] of this.files) {
          if (other.startsWith(this.attemptIdentity + '-')) continue;
          await unlink(path.join(this.directory, other));
          this.files.delete(other);
          this.bytes -= entry.size;
          if (this.files.size + Number(!existing) <= maxFiles && this.bytes - existing + size <= maxBytes) break;
        }
        if (this.files.size + Number(!existing) > maxFiles || this.bytes - existing + size > maxBytes) {
          this.writesDisabled = true;
          return;
        }
      }
      const handle = await open(pending, 'wx', 0o600);
      try {
        await handle.writeFile(frameDigest(name, payload));
        await handle.writeFile(payload);
      } finally { await handle.close(); }
      // Once renamed, an interrupted Electron process can reuse the entry.
      // OS/power-loss tearing is detected by length and checksum instead.
      const destination = path.join(this.directory, name);
      await rename(pending, destination);
      const stat = await lstat(destination);
      this.files.set(name, { size, device: stat.dev, inode: stat.ino });
      this.bytes += size - existing;
    } catch {
      this.writesDisabled = true;
    } finally { await unlink(pending).catch(() => {}); }
  }
}
