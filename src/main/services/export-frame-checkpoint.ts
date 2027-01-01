import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateRaw, inflateRaw } from 'node:zlib';
import { editorialClock, editorialView } from '../../domain/selectors/editorialClock';
import { hasAudioDrivenParticleClock } from '../../domain/models/particleEmitter';
import type { Project } from '../../domain/models';
import { MAX_RAW_EXPORT_FRAME_BYTES } from '../../shared/export-types';
import type { FrozenExportInput } from './ExportPreparationService';
import { frozenVisualInputs, pictureSettings, stableFrozenMediaManifest, type visualManifest } from './export-visual-inputs';
import { EncodedExportCheckpoint } from './export-encoded-checkpoint';

const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest();
const compress = promisify(deflateRaw);
const decompress = promisify(inflateRaw);
const maxFiles = 2048;
const maxBytes = 64 * 1024 * 1024;
const abandonedWriteMs = 24 * 60 * 60 * 1000;
const digestBytes = 32;
const frameDigest = (name: string, bytes: Uint8Array) => createHash('sha256').update(name).update(bytes).digest();
export const checkpointFileName = /^[0-9a-f]{64}-[0-9]{1,4}\.frame(?:\.[0-9a-f-]{36}\.pending)?$/u;

type FrameType = 'png' | 'rgba';

interface CheckpointFile { size: number; device: number; inode: number }

export function frameCheckpointIdentity(candidate: FrozenExportInput['candidate'],
  visual: Extract<ReturnType<typeof visualManifest>, { common: string }>, rendererIdentity: string,
  type: FrameType, solidClear: boolean) {
  const project = candidate.scope?.kind === 'sequence' ? editorialView(candidate.project, candidate.scope.sequenceId) : candidate.project;
  const sourceAndResolved = [...project.shots, ...editorialClock(project).spans.map(row => row.shot)];
  // Ordinary fallback must also preserve the timing of native audio-driven
  // particles/effect cues. The picture projection drops independent SFX,
  // which cannot authorize restoring their dependent visual samples.
  const audioDriven = sourceAndResolved.some(shot => hasAudioDrivenParticleClock(shot) ||
    shot.effectCues?.some(cue => cue.driver.kind === 'audio'));
  return digest(JSON.stringify([
    'export-frame-checkpoint-2', rendererIdentity, visual.common, visual.visualShots,
    candidate.scope, pictureSettings(candidate.renderSettings), type, solidClear,
    ...(audioDriven ? ['audio-driven-picture-v1', project, stableFrozenMediaManifest(candidate)] : []),
  ])).toString('hex');
}

export function encodedTrackKey(attemptIdentity: string, encoderIdentity: string) {
  return digest(JSON.stringify(['silent-track-1', attemptIdentity, encoderIdentity])).toString('hex');
}

export function encodedTrack(directory: string, attemptIdentity: string, encoderIdentity: string, owner?: string) {
  return new EncodedExportCheckpoint(directory, encodedTrackKey(attemptIdentity, encoderIdentity), undefined, owner);
}

/** Never stores output authority, a partial encoder stream or live state. */
export async function openExportFrameCheckpoint(
  directory: string,
  rendererIdentity: string,
  input: FrozenExportInput,
  shots: Project['shots'],
  type: FrameType,
  solidClear: boolean,
  unavailable?: (reason: string) => void,
  fontEnvironment?: string,
  retainComplexFrames = false,
): Promise<ExportFrameCheckpoint | undefined> {
  const { candidate } = input;
  const miss = (reason: string) => { unavailable?.(reason); return undefined; };
  const visual = frozenVisualInputs(input, shots, fontEnvironment);
  if (visual.reason) return miss(visual.reason);
  // The formal preparation store has already verified these exact frozen bytes.
  // A retry must establish that again. Output pathname, approval and attempt
  // IDs are deliberately not credentials or part of this derived pixel key.
  const identity = frameCheckpointIdentity(candidate, visual, rendererIdentity, type, solidClear);
  const { width, height } = candidate.renderSettings;
  try {
    return await ExportFrameCheckpoint.open(directory, identity, type, width * height * 4, visual.complex && !retainComplexFrames) ?? miss('checkpoint-storage');
  } catch { return miss('checkpoint-storage'); }
}

/** A bounded prefix of valid frames survives an encoder failure, abort, or
 * process loss. Each entry has its own commit point; incomplete writes and
 * corrupt data are misses. Every retry still creates an ordinary fresh sink. */
export class ExportFrameCheckpoint {
  private readonly files = new Map<string, CheckpointFile>();
  private bytes = 0;
  private writesDisabled = false;
  private writeTail = Promise.resolve(false);

  private constructor(
    private readonly directory: string,
    readonly attemptIdentity: string,
    private readonly type: FrameType,
    private readonly rgbaSize: number,
    readonly trackOnly: boolean,
  ) {}

  static async open(directory: string, identity: string, type: FrameType, rgbaSize: number, trackOnly = false) {
    const baseDirectory = path.dirname(directory);
    await mkdir(baseDirectory, { recursive: true, mode: 0o700 });
    const base = await lstat(baseDirectory);
    if (!base.isDirectory() || base.isSymbolicLink()) return undefined;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const dir = await lstat(directory);
    if (!dir.isDirectory() || dir.isSymbolicLink()) return undefined;
    const checkpoint = new ExportFrameCheckpoint(directory, identity, type, rgbaSize, trackOnly);
    // Keep complex animation at encoded granularity. Compressing every RGBA
    // frame would exhaust the journal within the first few seconds.
    if (trackOnly) return checkpoint;
    const candidates: Array<{ name: string; info: CheckpointFile; modified: number }> = [];
    const cutoff = Date.now() - abandonedWriteMs;
    for await (const entry of await opendir(directory)) {
      if (!entry.isFile() || !checkpointFileName.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      const stat = await lstat(file).catch(() => undefined);
      if (!stat?.isFile() || stat.isSymbolicLink()) continue;
      if (entry.name.endsWith('.pending') && stat.mtimeMs < cutoff) {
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

  encodedVideo(encoderIdentity: string, owner?: string): EncodedExportCheckpoint {
    return encodedTrack(this.directory, this.attemptIdentity, encoderIdentity, owner);
  }

  private name(index: number): string | undefined {
    return Number.isSafeInteger(index) && index >= 0 && index < maxFiles
      ? this.attemptIdentity + '-' + index + '.frame' : undefined;
  }

  /** Bound a previously verified prefix by the files still on disk for this
   * exact attempt. Presence alone never grants a new frame or bypasses read(). */
  storedPrefix(limit: number) {
    let count = 0;
    while (count < limit && this.files.has(this.attemptIdentity + '-' + count + '.frame')) count++;
    return count;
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

  retain(index: number, bytes: Uint8Array): Promise<boolean> {
    const write = this.writeTail.then(() => this.retainOne(index, bytes));
    this.writeTail = write;
    return write;
  }

  private async retainOne(index: number, bytes: Uint8Array): Promise<boolean> {
    const name = this.name(index);
    if (!name || this.writesDisabled || !bytes.byteLength || bytes.byteLength > MAX_RAW_EXPORT_FRAME_BYTES) return false;
    const pending = path.join(this.directory, name + '.' + randomUUID() + '.pending');
    try {
      const payload = this.type === 'rgba' ? await compress(bytes, { level: 1 }) : bytes;
      if (payload.byteLength > MAX_RAW_EXPORT_FRAME_BYTES) return false;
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
          return false;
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
      return true;
    } catch {
      this.writesDisabled = true;
      return false;
    } finally { await unlink(pending).catch(() => {}); }
  }
}
