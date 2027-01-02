import { DeliveryProvenanceArchiveSchema, type DeliveryProvenanceArchive } from '../../shared/delivery-provenance';
import type { createRehearsalDraftStore } from '../ipc/desktop-automation-rehearsal-drafts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PROJECT_FILE_NAME } from './ProjectFileSystemService';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ProjectSchema } from '../../domain';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../shared/export-output-profile';
import { deliveryPicture } from '../../shared/export-delivery';
import { EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES, ExportPreparationCandidateSchema, type ExportPreparationCandidate, type ExportPreparationIssue } from '../../shared/export-preparation-types';
import { QueueIndexSchema, type QueueIndex, type QueueSubmission } from '../../shared/export-queue';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';
import { NodeExportPreparationFileStore, frozenAssetPath, readFrozenAssetFile } from './ExportPreparationFileStore';
import {
  ExportPreparationService, MainProjectAssetReader, type ExportPreparationMediaReader, assertFrozenOutputUnchanged, readFrozenMediaBytes, readVerifiedExportMedia,
  type ExportPreparationServiceOptions, type FrozenExportInput, type TrackedProjectSnapshot,
} from './ExportPreparationService';

const envelope = z.strictObject({ version: z.literal(1), sealed: z.string().min(1) });
const manifestLimit = 128 * 1024 * 1024;
const indexLimit = 8 * 1024 * 1024;
const provenanceLimit = 16 * 1024 * 1024;
type Protection = Pick<Electron.SafeStorage, 'encryptStringAsync' | 'decryptStringAsync'>;
export class QueuePreparationError extends Error { constructor(message: string, readonly issue?: ExportPreparationIssue) { super(message); } }

async function directory(folder: string) {
  const info = await lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('QUEUE_STORAGE_UNAVAILABLE');
}

async function inspect(file: string) {
  return lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
}

async function checkFile(file: string) {
  const info = await inspect(file);
  if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error('QUEUE_STORAGE_UNAVAILABLE');
  return Boolean(info);
}

function verifiedReader(input: FrozenExportInput): ExportPreparationMediaReader {
  const assets = new Map(input.media.map((item, index) => [item.assetId, { item, entry: input.candidate.mediaManifest[index]! }]));
  function get(id: string) {
    const asset = assets.get(id);
    if (!asset || asset.entry.assetId !== id) throw new Error('FROZEN_MEDIA_UNAVAILABLE');
    return asset;
  }
  return {
    getByteLength: async (_root, asset) => get(asset.id).entry.byteLength,
    read: async (_root, _project, asset) => {
      const { item } = get(asset.id);
      return { bytes: await readFrozenMediaBytes(item), mimeType: item.mimeType };
    },
  };
}

/** Only the Main process opens the protected job ticket. Neither a project
 * file nor a command can supply a persisted path, credential or frozen handle. */
export class ExportQueueStore {
  constructor(private readonly root: string, private readonly protection: Protection,
    private readonly preparation: ExportPreparationServiceOptions,
    private readonly rehearsals?: Pick<ReturnType<typeof createRehearsalDraftStore>, 'get'>) {}

  private async ensureRoot() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await directory(this.root);
  }

  private snapshot(id: string) { return path.join(this.root, z.uuid().parse(id)); }

  private async write(targetPath: string, value: unknown, maxBytes: number) {
    const sealed = await this.protection.encryptStringAsync(JSON.stringify(value));
    await checkFile(targetPath);
    await writeDurableJsonFile({ version: 1, sealed: sealed.toString('base64') }, {
      label: 'Production queue', maxBytes, targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
    });
  }

  private async read(file: string, maxBytes: number): Promise<unknown> {
    if (!await checkFile(file)) return;
    const record = await readBoundedJsonFile(file, maxBytes, envelope, 'Production queue');
    if (!record) throw new Error('QUEUE_STORAGE_UNAVAILABLE');
    const decrypted = await this.protection.decryptStringAsync(Buffer.from(record.sealed, 'base64'));
    return JSON.parse(decrypted.result);
  }

  async load(): Promise<QueueIndex> {
    await this.ensureRoot();
    const stored = await this.read(path.join(this.root, 'queue.json'), indexLimit);
    if (stored === undefined) return { version: 1, paused: false, resumeOnStartup: false, items: [] };
    return QueueIndexSchema.parse(stored);
  }

  async save(index: QueueIndex) {
    await this.ensureRoot();
    await this.write(path.join(this.root, 'queue.json'), QueueIndexSchema.parse(index), indexLimit);
  }

  private provenanceFile(jobId: string) { return path.join(this.root, 'review-' + z.uuid().parse(jobId) + '.json'); }

  async saveDeliveryProvenance(archive: DeliveryProvenanceArchive) {
    await this.ensureRoot();
    await this.write(this.provenanceFile(archive.jobId), DeliveryProvenanceArchiveSchema.parse(archive), provenanceLimit);
  }

  async readDeliveryProvenance(jobId: string) {
    await directory(this.root);
    const data = await this.read(this.provenanceFile(jobId), provenanceLimit);
    if (data === undefined) return;
    const archive = DeliveryProvenanceArchiveSchema.parse(data);
    if (archive.jobId !== jobId) throw new Error('QUEUE_ARCHIVE_MISMATCH');
    return archive;
  }

  async locateDeliveryRehearsal(archive: DeliveryProvenanceArchive, shotId: string, draftId: string) {
    const draft = await this.rehearsals?.get(archive.projectId, archive.projectRoot, draftId).catch(() => undefined);
    return !!draft?.shotIds.includes(shotId);
  }

  async removeDeliveryProvenance(jobId: string) {
    await directory(this.root);
    const file = this.provenanceFile(jobId);
    if (await checkFile(file)) await unlink(file);
  }

  /** Bounded reuse for a single bulk submission. All the requests have the
   * same authorized root and source revision. Nothing survives the batch. */
  batchReader(frozen?: FrozenExportInput): ExportPreparationMediaReader {
    const source = frozen ? verifiedReader(frozen) : this.preparation.mediaReader ?? new MainProjectAssetReader();
    const cache = new Map<string, Awaited<ReturnType<ExportPreparationMediaReader['read']>>>();
    let bytes = 0;
    const digests = new Map<string, string>();
    return {
      getByteLength: async (root, asset) => cache.get(asset.id)?.bytes.byteLength ?? source.getByteLength(root, asset),
      read: async (root, project, asset) => {
        const prior = cache.get(asset.id);
        if (prior) return prior;
        const data = await source.read(root, project, asset);
        const identity = createHash('sha256').update(data.bytes).digest('hex');
        const seen = digests.get(asset.id);
        if (seen !== undefined && seen !== identity) throw new QueuePreparationError('FROZEN_MEDIA_CHANGED');
        digests.set(asset.id, identity);
        if (bytes + data.bytes.byteLength <= EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES) {
          cache.set(asset.id, data);
          bytes += data.bytes.byteLength;
        }
        return data;
      },
    };
  }

  async freeze(root: string, original: TrackedProjectSnapshot, request: QueueSubmission, signal: AbortSignal,
    mediaReader = this.preparation.mediaReader, dialogueSilence?: ExportPreparationCandidate['dialogueSilence']) {
    // Keep the same schema order as formal preflight, even when a cut adds
    // optional fields to a dialogue already carrying a position override.
    const snapshot = request.edition ? { ...original,
      project: ProjectSchema.parse(deliveryPicture(original.project, request.edition)) } : original;
    await this.ensureRoot();
    if (snapshot.openInstanceId === null) throw new QueuePreparationError('PROJECT_SESSION_CHANGED');
    const files = new NodeExportPreparationFileStore(this.root);
    // The live instance has been authorized before submission. Subsequent
    // edits may proceed against the editor without changing this snapshot.
    const service = new ExportPreparationService({ ...this.preparation, mediaReader, fileStore: files,
      getCurrentProjectSnapshot: () => {
        if (!request.series) return snapshot;
        try {
          const live = createHash('sha256').update(readFileSync(path.join(root, PROJECT_FILE_NAME))).digest('hex');
          return live === request.series.sourceSignature ? snapshot : null;
        } catch { return null; }
      } });
    const cancel = () => service.cancel(request.jobId);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const { project, revision, dirty, openInstanceId } = snapshot;
      const context = { projectId: project.id, projectRoot: root, openInstanceId };
      const { target } = request;
      const images = 'options' in target;
      const selected = await service.selectOutput({ ...context, projectName: project.name,
        ...(images ? { pngSequence: { ...target.options,
          ...(target.format === 'sprite-sheet' ? { spriteSheet: true as const } : {}) } } : { videoFormat: target.format }),
      // Reuse the formal range/snapshot preflight. Audio jobs never publish
      // the candidate's video target; that capture slot stays private.
      }, request.series?.audioStem ? path.join(this.root, 'audio-capture-' + request.jobId + '.mp4') : request.outputPath,
      !images && target.overwrite ? async () => true : undefined, true);
      if (selected.status !== 'selected') {
        throw new QueuePreparationError(selected.status === 'blocked' ? selected.issue.code : 'SELECTION_CANCELLED', selected.status === 'blocked' ? selected.issue : undefined);
      }
      signal.throwIfAborted();
      const prepared = await service.prepare({ ...context, selectionId: selected.selectionId, attemptId: request.jobId,
        project, revision, dirty, dialogueSilence, ...(target.composition ? { composition: target.composition } : {}), ...(request.actorDelivery ? { actorDelivery: request.actorDelivery } : {}), cameraMode: request.cameraMode ?? 'static', output: target.output ?? (target.composition ? undefined : DEFAULT_EXPORT_OUTPUT_CONFIGURATION),
            ...(images ? ('scope' in target ? { scope: target.scope } : {}) : { scope: target.scope, ...(target.gifLoop !== undefined && { gifLoop: target.gifLoop }) }) },
      { audioBus: request.series?.audioStem?.bus, mutedRoles: request.edition?.mutedRoles });
      if (prepared.status !== 'PREPARATION_READY') {
        throw new QueuePreparationError(prepared.status === 'BLOCK' ? prepared.issues[0]!.code : 'PREPARATION_CANCELLED', prepared.status === 'BLOCK' ? prepared.issues[0] : undefined);
      }
      signal.throwIfAborted();
      const { candidate } = prepared;
      const folder = this.snapshot(candidate.snapshotId);
      await directory(folder);
      await this.write(path.join(folder, 'selection.json'), candidate, manifestLimit);
      signal.throwIfAborted();
      files.detachSnapshot(candidate.snapshotId);
      return candidate;
    } finally {
      signal.removeEventListener('abort', cancel);
      await service.dispose();
    }
  }

  /** Use the editor's existing, approved output and frozen dialogue/media.
   * The source snapshot remains owned by the normal preflight until copied. */
  async retain({ candidate, media }: FrozenExportInput) {
    await this.ensureRoot();
    const files = new NodeExportPreparationFileStore(this.root);
    const { snapshotId, mediaManifest } = candidate;
    try {
      await files.create(snapshotId);
      for (const [index, entry] of mediaManifest.entries()) {
        const input = media[index];
        if (input?.assetId !== entry.assetId || input.mimeType !== entry.mimeType) throw new Error('FROZEN_MEDIA_CHANGED');
        await files.writeAsset(snapshotId, entry.contentHandleId, entry.mimeType, await readFrozenMediaBytes(input));
      }
      await this.write(path.join(this.snapshot(snapshotId), 'selection.json'), candidate, manifestLimit);
      files.detachSnapshot(snapshotId);
    } finally { await files.dispose(); }
  }

  async candidate(id: string, jobId: string): Promise<ExportPreparationCandidate> {
    await directory(this.root);
    const folder = this.snapshot(id);
    await directory(folder);
    const saved = ExportPreparationCandidateSchema.parse(await this.read(path.join(folder, 'selection.json'), manifestLimit));
    if (saved.snapshotId !== id || saved.attemptId !== jobId) throw new Error('QUEUE_TICKET_MISMATCH');
    const project = ProjectSchema.parse(saved.project);
    if (project.id !== saved.projectId) throw new Error('QUEUE_PROJECT_MISMATCH');
    return { ...saved, project };
  }

  async retarget(id: string, jobId: string, outputPath: string) {
    const candidate = await this.candidate(id, jobId);
    const service = new ExportPreparationService({ ...this.preparation, getCurrentProjectSnapshot: root =>
      path.resolve(root) === path.resolve(candidate.projectRoot) ? { project: candidate.project, revision: candidate.revision,
        dirty: candidate.dirtyAtCapture, openInstanceId: candidate.openInstanceId } : null });
    try {
      const updated = await service.retargetFrozen(candidate, outputPath);
      await this.write(path.join(this.snapshot(id), 'selection.json'), updated, manifestLimit);
      return updated;
    } finally { await service.dispose(); }
  }

  private segmentReceipt(id: string, jobId: string) {
    const folder = this.snapshot(id);
    const file = path.join(folder, 'segments.json');
    const digest = z.string().regex(/^[0-9a-f]{64}$/);
    const schema = z.strictObject({ version: z.literal(1), id: z.literal(id), jobId: z.literal(jobId),
      entries: z.record(digest, digest) });
    const load = async (): Promise<Record<string, string>> => {
      await directory(this.root);
      await directory(folder);
      const saved = await this.read(file, indexLimit);
      return saved === undefined ? {} : schema.parse(saved).entries;
    };
    return { load, append: async (group: Record<string, string>) => {
      const entries = { ...await load(), ...group };
      if (Object.keys(entries).length > 8192) return;
      await this.write(file, schema.parse({ version: 1, id, jobId, entries }), indexLimit);
    } };
  }

  async acquire(id: string, jobId: string): Promise<FrozenExportInput> {
    const candidate = await this.candidate(id, jobId);
    await assertFrozenOutputUnchanged(candidate);
    const folder = this.snapshot(id);
    const media = await readVerifiedExportMedia(candidate, { getOwnedPath: () => folder, readAsset: async (_snapshotId, handle, mime) => {
      await directory(this.root);
      await directory(folder);
      await directory(path.join(folder, 'media'));
      const file = frozenAssetPath(folder, handle, mime);
      if (!await checkFile(file)) throw new Error('FROZEN_MEDIA_UNAVAILABLE');
      return readFrozenAssetFile(file, mime);
    } });
    return { candidate, media, allowFrozenDraftReuse: true, segmentReceipt: this.segmentReceipt(id, jobId) };
  }

  /** An abandoned or foreign file must not be swept up with our media. */
  async release(id: string, jobId: string) {
    await directory(this.root);
    const folder = this.snapshot(id);
    // Shutdown may have landed between removing the ticket and saving its receipt.
    if (!await inspect(folder)) return;
    await directory(folder);
    if (!await checkFile(path.join(folder, 'selection.json'))) return;
    const candidate = await this.candidate(id, jobId);
    const media = path.join(folder, 'media');
    if (candidate.mediaManifest.length && await inspect(media)) {
      await directory(media);
      for (const entry of candidate.mediaManifest) {
        const file = frozenAssetPath(folder, entry.contentHandleId, entry.mimeType);
        if (await checkFile(file)) await unlink(file);
      }
      await rmdir(media).catch(() => undefined);
    }
    const receipt = path.join(folder, 'segments.json');
    if (await this.segmentReceipt(id, jobId).load().catch(() => undefined) && await checkFile(receipt)) await unlink(receipt);
    await unlink(path.join(folder, 'selection.json'));
    await rmdir(folder).catch(() => undefined);
  }
}
