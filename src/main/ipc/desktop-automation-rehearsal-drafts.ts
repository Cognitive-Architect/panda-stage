import { createHash, randomUUID } from 'node:crypto';
import { parseRehearsalRecord, serializeRehearsalRecord } from '../../shared/rehearsal-record';
import { constants } from 'node:fs';
import { link, mkdir, open, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';
import { MainProjectAssetReader } from '../services/ExportPreparationService';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import { ProjectService } from '../services/ProjectService';
import { CANVAS_IMAGE_MAX_BYTES } from '../../shared/asset-canvas-image-api';
import { parseFlaVideoFrameAssetKey } from '../../shared/fla-video-clock';
import type { FlaEmbeddedVideoService } from '../services/FlaEmbeddedVideoService';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import type { Asset, VideoAsset } from '../../domain/models/asset';
import { screeningObservationUnstarted, ScreeningObservationJournalSchema, type ScreeningObservationJournal, type ScreeningObservationTerminalProof, RetainedBatchScreeningSchema, type RetainedBatchScreening, MAX_REHEARSAL_DRAFT_BYTES, RehearsalDraftSchema, RehearsalPendingAdoptionSchema, extendRehearsalAdoptionProof, preservesDeferredBeats, retainedAdoptionRequirements, type RehearsalDraft, type RehearsalPendingAdoption, type ShotArtworkVersions } from '../../shared/desktop-automation-rehearsal-api';

import { RetainedRehearsalSequenceSchema, type RetainedRehearsalSequence } from '../../shared/desktop-automation-api';

const ScreeningClaimSchema = RetainedBatchScreeningSchema.pick({
  receiptId: true, projectId: true, setId: true, sourceRevision: true, baseline: true, requestDigest: true, generation: true,
}).extend({ status: z.literal('outcome-unknown') });
type ScreeningClaim = z.infer<typeof ScreeningClaimSchema>;
const ScreeningRecordSchema = z.union([RetainedBatchScreeningSchema, ScreeningClaimSchema]);

const MAX_SEQUENCE_BYTES = 256 * 1024;
// The atomic epoch record can contain the original ledger and two separately
// bounded checkpoints. This does not increase their individual limits.
const MAX_SCREENING_OBSERVATION_BYTES = 3 * MAX_SEQUENCE_BYTES + 600 * 40 + 4096;
function screeningLedgerDigest(value: ScreeningObservationJournal) {
  return createHash('sha256').update(JSON.stringify([value.imageLimit, value.timeLimitMs, value.jobs])).digest('hex');
}
function screeningObservationPayload(value: ScreeningObservationJournal) {
  const parsed = ScreeningObservationJournalSchema.parse(value);
  const { epochCheckpoint, epochPredecessor, ...core } = parsed;
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  if (size(core) > MAX_SEQUENCE_BYTES || epochCheckpoint && size(epochCheckpoint) > MAX_SEQUENCE_BYTES ||
      epochPredecessor && size(epochPredecessor.screening) > MAX_SEQUENCE_BYTES)
    throw Error('Screening observation component size exceeded.');
  const payload = JSON.stringify(parsed);
  if (Buffer.byteLength(payload) > MAX_SCREENING_OBSERVATION_BYTES) throw Error('Screening observation size exceeded.');
  return payload;
}
const MAX_RETAINED_SEQUENCES = 24;
/** The new reservation was not written; unlike general I/O exceptions this
 * is an authoritative pre-admission capacity denial. */
export class ScreeningObservationCapacityError extends Error {
  constructor() { super('Screening observation storage full.'); }
}
const MAX_PENDING_ADOPTION_BYTES = 64 * 1024;
// The archive is bounded both on disk and before decoding. It retains exact
// settled receipts, never a replacement authority or a second budget owner.
const MAX_SCREENING_HISTORY_BYTES = MAX_SEQUENCE_BYTES * MAX_RETAINED_SEQUENCES;
const MAX_OBSERVATION_HISTORY_BYTES = MAX_SCREENING_OBSERVATION_BYTES * MAX_RETAINED_SEQUENCES;
const ScreeningTombstoneSchema = RetainedBatchScreeningSchema.pick({
  receiptId: true, projectId: true, setId: true, sourceRevision: true, baseline: true, requestDigest: true,
}).extend({ generation: z.int().positive(), recordDigest: z.hash('sha256'), status: z.literal('discarded') });
type ScreeningTombstone = z.infer<typeof ScreeningTombstoneSchema>;
const ScreeningArchiveRecordSchema = z.union([RetainedBatchScreeningSchema, ScreeningTombstoneSchema]);
const ScreeningHistorySchema = z.array(z.strictObject({ record: ScreeningArchiveRecordSchema }))
  .refine(rows => new Set(rows.map(row => row.record.receiptId)).size === rows.length);
type ScreeningHistory = z.infer<typeof ScreeningHistorySchema>;
type ScreeningRecord = z.infer<typeof ScreeningRecordSchema>;
type IndexedScreeningRecord = ScreeningRecord | ScreeningTombstone;
const unresolvedScreening = (row: IndexedScreeningRecord) => 'status' in row && row.status === 'outcome-unknown';

function screeningTombstone(record: RetainedBatchScreening) {
  return ScreeningTombstoneSchema.parse({ receiptId: record.receiptId, projectId: record.projectId, setId: record.setId,
    sourceRevision: record.sourceRevision, baseline: record.baseline, requestDigest: record.requestDigest, generation: record.generation,
    recordDigest: createHash('sha256').update(JSON.stringify(record)).digest('hex'), status: 'discarded' });
}

function matchesScreeningArchive(live: IndexedScreeningRecord, archived: IndexedScreeningRecord) {
  if ('status' in archived && archived.status === 'discarded') {
    return 'status' in live ? isDeepStrictEqual(live, archived) : isDeepStrictEqual(screeningTombstone(live), archived);
  }
  return isDeepStrictEqual(live, archived);
}

export function createRehearsalDraftStore(userData: string, videoDecoder?: Pick<FlaEmbeddedVideoService, 'readSampleFrame'>) {
  const projects = new ProjectService();
  const reader = new MainProjectAssetReader();
  const mediaBudget = CANVAS_IMAGE_MAX_BYTES;
  const writes = new ProjectOperationCoordinator();

  async function filename(projectId: string, root: string, draftId: string) {
    if (!/^[a-f0-9-]{36}$/iu.test(draftId)) throw new Error('Invalid draft ID.');
    const realRoot = await realpath(root);
    const key = createHash('sha256').update(JSON.stringify([projectId, realRoot])).digest('hex');
    return path.join(userData, 'rehearsal-drafts', key, draftId + '.json');
  }

  async function sequenceFile(projectId: string, root: string, id: string) {
    const file = await filename(projectId, root, id);
    return path.join(path.dirname(file), 'sequence-' + path.basename(file));
  }

  async function pendingAdoptionFile(projectId: string, root: string, candidateId: string, version: number) {
    const file = await filename(projectId, root, candidateId);
    return path.join(path.dirname(file), `adoption-${version}-${path.basename(file)}`);
  }

  async function readPendingAdoption(file: string) {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!handle) return;
    try {
      const { size } = await handle.stat();
      if (!size || size > MAX_PENDING_ADOPTION_BYTES) throw new Error('Pending rehearsal requirements exceed the storage budget.');
      const bytes = Buffer.alloc(size + 1);
      let read = 0;
      while (read < bytes.length) {
        const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      if (read !== size) throw new Error('Pending rehearsal requirements changed during read.');
      return RehearsalPendingAdoptionSchema.parse(JSON.parse(bytes.subarray(0, size).toString('utf8')));
    } finally { await handle.close(); }
  }

  async function siblingDrafts(directory: string) {
    return (await readdir(directory).catch(error => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    })).filter(name => /^[0-9a-f-]{36}\.json$/iu.test(name));
  }

  async function hasExactDraft(projectId: string, root: string, directory: string,
    { source, shotIds }: Pick<RehearsalDraft, 'source' | 'shotIds'>, retainIfUnreadable = false) {
    for (const entry of await siblingDrafts(directory)) {
      const draft = await store.get(projectId, root, entry.slice(0, -'.json'.length)).catch(() => undefined);
      if (!draft ? retainIfUnreadable : isDeepStrictEqual(draft.source, source) &&
          isDeepStrictEqual(draft.shotIds, shotIds)) return true;
    }
    return false;
  }

  async function frozenFile(projectId: string, root: string, sha256: string) {
    if (!/^[a-f0-9]{64}$/u.test(sha256)) throw new Error('The retained media digest is not valid.');
    const metadata = await filename(projectId, root, '00000000-0000-0000-0000-000000000000');
    return path.join(path.dirname(metadata), 'images', sha256);
  }

  async function readFrozen(file: string, hash: string): Promise<Uint8Array<ArrayBuffer>> {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const details = await handle.stat();
      if (!details.isFile() || details.size <= 0 || details.size > CANVAS_IMAGE_MAX_BYTES) throw new Error('Invalid retained media size.');
      const bytes = new Uint8Array(details.size);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const result = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
        if (!result.bytesRead) throw new Error('Retained media ended before its recorded size.');
        offset += result.bytesRead;
      }
      if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('Retained media content changed.');
      return bytes;
    } finally { await handle.close(); }
  }

  async function freezeMedia(projectId: string, root: string, images: readonly Asset[]) {
    const saved = await projects.openReadOnly(root).catch(() => undefined);
    const available = saved?.project.id === projectId ? saved.project : undefined;
    const sameVideo = (asset: Asset, video: VideoAsset) => asset.kind === 'video' &&
      asset.id === video.id && asset.sha256 === video.sha256 && asset.mimeType === video.mimeType &&
      asset.width === video.width && asset.height === video.height && asset.durationMs === video.durationMs &&
      isDeepStrictEqual(asset.videoTiming, video.videoTiming);
    let priorVideos: Promise<Set<VideoAsset>> | undefined;
    function readPriorVideos(directory: string) {
      return priorVideos ??= (async () => {
        const names = await siblingDrafts(directory);
        // Fail closed if the retained manifest set exceeds the existing
        // bounded cleanup/reference scan; do not trust an unproven clock.
        if (names.length > 200) return new Set<VideoAsset>();
        const requested = images.filter((asset): asset is VideoAsset => asset.kind === 'video');
        const videos = new Set<VideoAsset>();
        for (const name of names) {
          const draft = await store.get(projectId, root, name.slice(0, -'.json'.length)).catch(() => undefined);
          for (const request of requested) if (draft?.videos?.some(video =>
            !draft.missingVideoIds?.includes(video.id) && sameVideo(video, request))) videos.add(request);
          if (videos.size === requested.length) break;
        }
        return videos;
      })();
    }
    let remaining = mediaBudget;
    const missing: string[] = [];
    for (const image of images) {
      const hash = image.sha256;
      if (!hash) { missing.push(image.id); continue; }
      try {
        const file = await frozenFile(projectId, root, hash);
        // Only open a source authorized by the saved Project catalog. Paths
        // received in the renderer draft are not used to address the filesystem.
        const source = available?.assets.find(asset =>
          asset.kind === image.kind && asset.id === image.id && asset.sha256 === hash && asset.mimeType === image.mimeType &&
          (image.kind !== 'video' || sameVideo(asset, image)));
        const cached = await stat(file).catch(() => undefined);
        if (cached?.isFile()) {
          // Shared content identity alone does not prove the selected video
          // range/clock. It must come from a saved registration or prior
          // successfully pinned record at this exact Project root.
          if (image.kind === 'video' && !source &&
              !(await readPriorVideos(path.dirname(path.dirname(file)))).has(image)) {
            missing.push(image.id); continue;
          }
          // Existing content only counts as available if it still matches.
          if (cached.size > remaining) { missing.push(image.id); continue; }
          const bytes = await readFrozen(file, hash);
          remaining -= bytes.byteLength;
          continue;
        }
        if (!available || !source || await reader.getByteLength(root, source) > remaining) {
          missing.push(image.id); continue;
        }
        const { bytes } = await reader.read(root, available, source);
        if (bytes.byteLength > remaining || createHash('sha256').update(bytes).digest('hex') !== hash) {
          missing.push(image.id); continue;
        }
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const temporary = file + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
          await link(temporary, file).catch(error => { if (error?.code !== 'EEXIST') throw error; });
        } finally { await unlink(temporary).catch(() => undefined); }
        remaining -= bytes.byteLength;
      } catch {
        missing.push(image.id);
      }
    }
    return missing;
  }

  const observationFile = (directory: string, setId: string) => path.join(directory, 'screening-observation-' + setId + '.json');
  const observationArchiveFile = (directory: string) => path.join(directory, 'screening-observations-history.json.gz');
  const settledObservations = (journal: ScreeningObservationJournal) =>
    journal.jobs.every(job => !!job.evidence || screeningObservationUnstarted(job));
  const ObservationHistorySchema = z.array(ScreeningObservationJournalSchema)
    .refine(rows => rows.every(settledObservations) && new Set(rows.map(row => row.setId)).size === rows.length);

  async function readLiveScreeningObservations(projectId: string, directory: string, setId: string) {
    const bytes = await readScreeningBytes(observationFile(directory, setId), MAX_SCREENING_OBSERVATION_BYTES);
    if (!bytes) return;
    const value = ScreeningObservationJournalSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (value.projectId !== projectId || value.setId !== setId) throw Error('Wrong screening observation identity.');
    screeningObservationPayload(value);
    return value;
  }

  async function readObservationHistory(projectId: string, directory: string) {
    const bytes = await readScreeningBytes(observationArchiveFile(directory));
    if (!bytes) return [];
    const history = ObservationHistorySchema.parse(JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_OBSERVATION_HISTORY_BYTES }).toString('utf8')));
    if (history.some(row => row.projectId !== projectId)) throw Error('Screening observation history identity changed.');
    for (const row of history) screeningObservationPayload(row);
    return history;
  }

  function observationHistoryBytes(history: ScreeningObservationJournal[]) {
    const rows = ObservationHistorySchema.parse(history);
    for (const row of rows) screeningObservationPayload(row);
    const payload = JSON.stringify(rows);
    if (Buffer.byteLength(payload) > MAX_OBSERVATION_HISTORY_BYTES) return;
    const bytes = gzipSync(payload);
    return bytes.byteLength <= MAX_SEQUENCE_BYTES ? bytes : undefined;
  }

  async function publishScreeningBytes(file: string, bytes: string | Buffer) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, file);
    } finally { await unlink(temporary).catch(() => undefined); }
  }

  async function readObservationCopies(projectId: string, directory: string, setId: string) {
    let live = await readLiveScreeningObservations(projectId, directory, setId);
    const history = await readObservationHistory(projectId, directory);
    const archived = history.find(row => row.setId === setId);
    // Reactivation publishes the exact live copy before removing history.
    // If a concurrent reader misses both during that handoff, try live again.
    if (!live && !archived) live = await readLiveScreeningObservations(projectId, directory, setId);
    if (live && archived && !isDeepStrictEqual(live, archived)) throw Error('Conflicting screening observation archive entry.');
    return { live, archived, history };
  }

  async function removeObservationHistoryCopies(projectId: string, directory: string, history: ScreeningObservationJournal[]) {
    const names = new Set(await readdir(directory));
    for (const archived of history) {
      const file = observationFile(directory, archived.setId);
      if (!names.has(path.basename(file))) continue;
      const live = await readLiveScreeningObservations(projectId, directory, archived.setId);
      if (live && !isDeepStrictEqual(live, archived)) throw Error('Conflicting screening observation archive entry.');
      if (live) await unlink(file).catch(error => { if (error?.code !== 'ENOENT') throw error; });
    }
  }

  async function writeScreeningObservations(projectId: string, root: string, setId: string,
    update: (prior: ScreeningObservationJournal | undefined) => ScreeningObservationJournal | undefined | Promise<ScreeningObservationJournal | undefined>): Promise<ScreeningObservationJournal | undefined> {
    const named = await filename(projectId, root, setId);
    const directory = path.dirname(named), file = observationFile(directory, setId);
    return writes.runExclusive(directory, async () => {
      const { live, archived, history } = await readObservationCopies(projectId, directory, setId);
      const prior = live ?? archived;
      const value = await update(prior);
      if (!value) return;
      const payload = screeningObservationPayload(value);
      if (!live) {
        let names = await readdir(directory);
        const liveCount = (entries: string[]) => entries.filter(name => /^screening-observation-[a-f0-9-]{36}\.json$/iu.test(name)).length;
        if (liveCount(names) >= MAX_RETAINED_SEQUENCES) {
          // Recover exact duplicates left by an interrupted archive before
          // admission, never evict another actual journal to make room.
          await removeObservationHistoryCopies(projectId, directory, history);
          names = await readdir(directory);
        }
        if (liveCount(names) >= MAX_RETAINED_SEQUENCES) throw new ScreeningObservationCapacityError();
      }
      if (archived) {
        // A resumed plan owns a normal live slot before any reservation.
        // Publish its old exact value, remove the archive copy, then mutate.
        // At either interrupted publication boundary the old budget survives.
        if (!live) await publishScreeningBytes(file, screeningObservationPayload(archived));
        const bytes = observationHistoryBytes(history.filter(row => row.setId !== setId));
        if (!bytes) throw Error('Screening observation history full.');
        await publishScreeningBytes(observationArchiveFile(directory), bytes);
      }
      await publishScreeningBytes(file, payload);
      return value;
    });
  }

  const screeningFile = (directory: string, id: string) => path.join(directory, 'screening-' + id + '.json');
  const historyFile = (directory: string) => path.join(directory, 'screening-history.json.gz');

  async function readScreeningBytes(file: string, maxBytes = MAX_SEQUENCE_BYTES) {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!handle) return;
    try {
      const details = await handle.stat();
      if (!details.isFile() || details.size <= 0 || details.size > maxBytes) throw Error('Invalid screening size.');
      const buffer = Buffer.alloc(details.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== details.size) throw Error('Screening changed during read.');
      return buffer.subarray(0, offset);
    } finally { await handle.close(); }
  }

  async function readScreeningFile(projectId: string, directory: string, id: string) {
    const bytes = await readScreeningBytes(screeningFile(directory, id));
    if (!bytes) return;
    const value = ScreeningRecordSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (value.projectId !== projectId || value.receiptId !== id) throw Error('Screening identity changed.');
    return value;
  }

  async function readScreeningHistory(projectId: string, directory: string): Promise<ScreeningHistory> {
    const bytes = await readScreeningBytes(historyFile(directory));
    if (!bytes) return [];
    const history = ScreeningHistorySchema.parse(JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_SCREENING_HISTORY_BYTES }).toString('utf8')));
    if (history.some(row => row.record.projectId !== projectId)) throw Error('Screening history identity changed.');
    return history;
  }

  async function screeningRecords(projectId: string, directory: string) {
    const names = (await readdir(directory).catch(error => {
      if (error?.code === 'ENOENT') return [] as string[];
      throw error;
    })).filter(name => /^screening-[a-f0-9-]{36}\.json$/iu.test(name));
    if (names.length > MAX_RETAINED_SEQUENCES) throw Error('Screening storage exceeded.');
    const ids = names.map(name => name.slice('screening-'.length, -'.json'.length));
    const history = await readScreeningHistory(projectId, directory);
    const byId = new Map<string, IndexedScreeningRecord>(history.map(({ record }) => [record.receiptId, record]));
    const liveIds = new Set<string>();
    for (const id of ids) {
      const record = await readScreeningFile(projectId, directory, id);
      if (!record) {
        // A concurrent atomic compaction may have already archived it.
        const latest = (await readScreeningHistory(projectId, directory)).find(row => row.record.receiptId === id);
        if (!latest) throw Error('Screening disappeared during read.');
        byId.set(id, latest.record);
        if (!history.some(row => row.record.receiptId === id)) history.push(latest);
        continue;
      }
      const archived = byId.get(id);
      if (archived && !matchesScreeningArchive(record, archived)) throw Error('Conflicting screening archive entry.');
      if (!archived || !('status' in archived) || archived.status !== 'discarded') byId.set(id, record);
      liveIds.add(id);
    }
    return { records: [...byId.values()], liveIds, archivedIds: new Set(history.map(row => row.record.receiptId)),
      discardedIds: new Set(history.filter(row => 'status' in row.record && row.record.status === 'discarded').map(row => row.record.receiptId)) };
  }

  function latestScreening(receipt: RetainedBatchScreening, records: IndexedScreeningRecord[]) {
    return !!receipt.generation && records.some(row => isDeepStrictEqual(row, receipt)) &&
      !records.some(row => row.setId === receipt.setId && row.receiptId !== receipt.receiptId &&
        (row.generation ?? Infinity) >= receipt.generation!);
  }

  async function removeScreeningHistoryCopies(projectId: string, directory: string) {
    const names = new Set(await readdir(directory));
    for (const { record } of await readScreeningHistory(projectId, directory)) {
      if (!names.has(path.basename(screeningFile(directory, record.receiptId)))) continue;
      const live = await readScreeningFile(projectId, directory, record.receiptId);
      if (live && !matchesScreeningArchive(live, record)) throw Error('Conflicting screening archive entry.');
      if (live) await unlink(screeningFile(directory, record.receiptId)).catch(error => {
        if (error?.code !== 'ENOENT') throw error;
      });
    }
  }

  async function archiveScreenings(projectId: string, directory: string, entries: ScreeningHistory) {
    const history = await readScreeningHistory(projectId, directory);
    const byId = new Map(history.map(row => [row.record.receiptId, row]));
    for (const entry of entries) {
      const id = entry.record.receiptId;
      const prior = byId.get(id);
      if (prior && !matchesScreeningArchive(prior.record, entry.record) && !matchesScreeningArchive(entry.record, prior.record))
        throw Error('Conflicting screening archive entry.');
      const record = prior && 'status' in prior.record && prior.record.status === 'discarded' ? prior.record : entry.record;
      byId.set(id, { record });
    }
    const payload = JSON.stringify(ScreeningHistorySchema.parse([...byId.values()]));
    if (Buffer.byteLength(payload) > MAX_SCREENING_HISTORY_BYTES) return false;
    const bytes = gzipSync(payload);
    if (bytes.byteLength > MAX_SEQUENCE_BYTES) return false;
    const file = historyFile(directory), temporary = file + '.' + randomUUID() + '.tmp';
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try { await handle.writeFile(bytes); await handle.sync(); }
      finally { await handle.close(); }
      // Publish exact history first. A crash here leaves safe, replay-blocking
      // duplicates; the bounded owner can retry removal without losing proof.
      await rename(temporary, file);
      await removeScreeningHistoryCopies(projectId, directory);
      return true;
    } finally { await unlink(temporary).catch(() => undefined); }
  }

  async function compactEquivalentScreenings(projectId: string, root: string, directory: string, value: RetainedBatchScreening) {
    if (!value.checkpoint || !value.generation || value.measurement.newMeasurements !== 0) return false;
    const { records, liveIds, discardedIds } = await screeningRecords(projectId, directory);
    if (!latestScreening(value, records) || discardedIds.has(value.receiptId) ||
        records.some(row => row.setId === value.setId && unresolvedScreening(row))) return false;
    const journal = await store.readScreeningObservations(projectId, root, value.setId);
    if (journal?.jobs.some(job => !job.evidence && !screeningObservationUnstarted(job))) return false;
    const equivalent = records.flatMap(row => !('status' in row) && row.setId === value.setId &&
      row.generation && row.generation < value.generation! && liveIds.has(row.receiptId) &&
      !discardedIds.has(row.receiptId) && row.baseline === value.baseline && row.mediaDigest === value.mediaDigest &&
      row.sourceRevision === value.sourceRevision && isDeepStrictEqual(row.grid, value.grid) &&
      isDeepStrictEqual(row.shotIds, value.shotIds) && isDeepStrictEqual(row.checkpoint, value.checkpoint)
      ? [{ record: row }] : []);
    return !!equivalent.length && archiveScreenings(projectId, directory, equivalent);
  }

  const store = {
    async readScreeningObservations(projectId: string, root: string, setId: string) {
      const named = await filename(projectId, root, setId);
      const { live, archived } = await readObservationCopies(projectId, path.dirname(named), setId);
      return live ?? archived;
    },
    async updateScreeningObservations(projectId: string, root: string, receipt: RetainedBatchScreening,
      update: (prior: ScreeningObservationJournal | undefined) => ScreeningObservationJournal | undefined) {
      return writeScreeningObservations(projectId, root, receipt.setId, async prior => {
        if (!await store.isLatestScreening(projectId, root, receipt)) return;
        return update(prior);
      });
    },
    async settleScreeningObservation(projectId: string, root: string, setId: string,
      claim: ScreeningObservationJournal['jobs'][number],
      scope: Pick<ScreeningObservationJournal, 'baseline' | 'mediaDigest'>,
      evidence: ScreeningObservationTerminalProof | { notAdmitted: true }) {
      // Unlike admission, settlement does not need the latest ranking receipt:
      // a newer ranking of the same group cannot orphan a paid native capture.
      // Only the exact reserved job and original media epoch can be settled.
      return writeScreeningObservations(projectId, root, setId, prior => {
        if (!prior || prior.baseline !== scope.baseline || prior.mediaDigest !== scope.mediaDigest ||
            claim.evidence || screeningObservationUnstarted(claim) ||
            !isDeepStrictEqual(prior.jobs.filter(row => row.jobId === claim.jobId), [claim])) return;
        return { ...prior, jobs: prior.jobs.map(row => row.jobId === claim.jobId ? { ...row, ...('cancelledBeforeStart' in evidence ? { cancelledBeforeStart: true as const } :
          'notAdmitted' in evidence ? { rejectedBeforeAdmission: true as const } : { evidence }) } : row) };
      });
    },
    async rotateScreeningObservations(projectId: string, root: string, setId: string,
      expected: ScreeningObservationJournal | undefined, next: Pick<ScreeningObservationJournal, 'baseline' | 'mediaDigest'>,
      preservedIds: readonly string[], recovery?: { prior: RetainedBatchScreening; preceding: RetainedBatchScreening; successor: RetainedBatchScreening }) {
      // The same writer/lock as reservation and terminal settlement. Never
      // rotate an unresolved claim or rewrite any historical job or cost.
      // Checking absence under the lock also catches a late first reservation.
      let absent = false;
      const rotated = await writeScreeningObservations(projectId, root, setId, async prior => {
        if (!expected) { absent = !prior; return; }
        if (!prior || !isDeepStrictEqual(prior, expected) ||
            prior.jobs.some(job => !job.evidence && !screeningObservationUnstarted(job))) return;
        if (recovery && (!await store.isLatestScreening(projectId, root, recovery.prior) ||
            recovery.prior.setId !== setId || recovery.prior.projectId !== projectId ||
            recovery.preceding.receiptId !== recovery.prior.receiptId || recovery.preceding.generation !== recovery.prior.generation ||
            recovery.preceding.baseline !== prior.baseline || recovery.preceding.mediaDigest !== prior.mediaDigest ||
            !isDeepStrictEqual(recovery.preceding,
              prior.epochCheckpoint?.receiptId === recovery.prior.receiptId ? prior.epochCheckpoint : recovery.prior) ||
            recovery.successor.receiptId !== recovery.prior.receiptId || recovery.successor.setId !== setId ||
            recovery.successor.projectId !== projectId || recovery.successor.generation !== recovery.prior.generation ||
            recovery.successor.baseline !== next.baseline || recovery.successor.mediaDigest !== next.mediaDigest ||
            !recovery.successor.checkpoint || !recovery.successor.checkpointSession)) return;
        const preserved = new Set(preservedIds);
        const invalidated = new Set(prior.invalidatedCandidateIds ?? []);
        for (const job of prior.jobs) for (const lane of job.evidence?.candidates ?? [])
          if (!preserved.has(lane.id)) invalidated.add(lane.id);
        return { ...prior, ...next, invalidatedCandidateIds: [...invalidated], epochCheckpoint: recovery?.successor,
          epochPredecessor: recovery && { screening: recovery.preceding, ledgerDigest: screeningLedgerDigest(prior), invalidatedCandidateIds: prior.invalidatedCandidateIds } };
      });
      return absent || !!rotated;
    },
    async recoverPrecedingScreeningEpoch(projectId: string, root: string, receipt: RetainedBatchScreening,
      expected: ScreeningObservationJournal) {
      // Main has matched the previous saved project and actual bytes. Only
      // revert the epoch metadata, with the original paid ledger unchanged.
      // A fresh receipt, later claim or concurrent edit to the journal wins.
      return writeScreeningObservations(projectId, root, receipt.setId, async prior => {
        const predecessor = prior?.epochPredecessor;
        if (!prior || !predecessor || !isDeepStrictEqual(prior, expected) ||
            !await store.isLatestScreening(projectId, root, receipt) ||
            predecessor.screening.receiptId !== receipt.receiptId || predecessor.screening.generation !== receipt.generation ||
            !prior.epochCheckpoint || prior.epochCheckpoint.receiptId !== receipt.receiptId ||
            prior.epochCheckpoint.generation !== receipt.generation || prior.epochCheckpoint.baseline !== prior.baseline ||
            prior.epochCheckpoint.mediaDigest !== prior.mediaDigest || predecessor.ledgerDigest !== screeningLedgerDigest(prior) ||
            prior.jobs.some(job => !job.evidence && !screeningObservationUnstarted(job)) ||
            !predecessor.screening.mediaDigest) return;
        // Swap both exact checkpoints in one write. A second interruption
        // after this CAS cannot destroy the other valid saved-source epoch.
        return { ...prior, baseline: predecessor.screening.baseline, mediaDigest: predecessor.screening.mediaDigest,
          epochCheckpoint: predecessor.screening, invalidatedCandidateIds: predecessor.invalidatedCandidateIds,
          epochPredecessor: { screening: prior.epochCheckpoint, ledgerDigest: predecessor.ledgerDigest,
            invalidatedCandidateIds: prior.invalidatedCandidateIds } };
      });
    },
    async latestScreeningForSet(projectId: string, root: string, setId: string) {
      const named = await filename(projectId, root, setId);
      const { records, discardedIds } = await screeningRecords(projectId, path.dirname(named));
      return records.find((row): row is RetainedBatchScreening => !('status' in row) && row.setId === setId &&
        !discardedIds.has(row.receiptId) && latestScreening(row, records));
    },
    async listScreenings(projectId: string, root: string, shotId: string) {
      const named = await filename(projectId, root, projectId);
      const directory = path.dirname(named);
      const { records, liveIds, discardedIds } = await screeningRecords(projectId, directory);
      const rows = new Map<string, RetainedBatchScreening>();
      for (const receipt of records) {
        if ('status' in receipt || discardedIds.has(receipt.receiptId) || !receipt.shotIds.includes(shotId)) continue;
        const prior = rows.get(receipt.setId);
        if (!prior || (receipt.generation ?? 0) > (prior.generation ?? 0)) rows.set(receipt.setId, receipt);
      }
      return Promise.all([...rows.values()].map(async receipt => {
        const latest = latestScreening(receipt, records);
        const { live: liveJournal, archived: archivedJournal } = await readObservationCopies(projectId, directory, receipt.setId);
        const journal = liveJournal ?? archivedJournal;
        const settled = !records.some(row => row.setId === receipt.setId && unresolvedScreening(row)) &&
          (!journal || settledObservations(journal));
        return {
          receiptId: receipt.receiptId, setId: receipt.setId, goal: receipt.checkpoint?.goal ?? receipt.grid.labelPrefix,
          generation: receipt.generation, ready: receipt.preparation.readyIds.length, pending: receipt.preparation.pendingIds.length,
          status: !latest ? 'newer-or-unknown' : receipt.checkpoint ? 'checkpoint' : 'historical-only',
          ...(latest && settled && (liveIds.has(receipt.receiptId) || liveJournal) && { archiveRequestDigest: receipt.requestDigest }),
          compactable: !latest || !settled ? [] : records.flatMap(row => !('status' in row) && liveIds.has(row.receiptId) &&
            !discardedIds.has(row.receiptId) && row.setId === receipt.setId && row.generation && receipt.generation &&
            row.generation < receipt.generation ? [{ receiptId: row.receiptId, requestDigest: row.requestDigest }] : []),
          discardable: !latest || !settled ? [] : records.flatMap(row => !('status' in row) &&
            row.setId === receipt.setId && row.generation && receipt.generation && row.generation < receipt.generation &&
            !journal?.jobs.some(job => job.receiptId === row.receiptId) ? [{ receiptId: row.receiptId, requestDigest: row.requestDigest }] : []),
        };
      }));
    },
    async readScreening(projectId: string, root: string, id: string) {
      const named = await filename(projectId, root, id);
      const directory = path.dirname(named);
      const live = await readScreeningFile(projectId, directory, id);
      const history = await readScreeningHistory(projectId, directory);
      const archived = history.find(row => row.record.receiptId === id);
      if (live && archived && !matchesScreeningArchive(live, archived.record)) throw Error('Screening history identity changed.');
      if (archived && 'status' in archived.record || !live && !archived) {
        throw Object.assign(Error('No screening receipt.'), { code: 'ENOENT' });
      }
      if (live) return live;
      if (!archived || 'status' in archived.record) throw Error('Screening history unavailable.');
      return archived.record;
    },
    async isDiscardedScreening(projectId: string, root: string, id: string) {
      const named = await filename(projectId, root, id);
      return (await readScreeningHistory(projectId, path.dirname(named))).some(row => row.record.receiptId === id && 'status' in row.record && row.record.status === 'discarded');
    },
    async isLatestScreening(projectId: string, root: string, receipt: RetainedBatchScreening) {
      const named = await filename(projectId, root, receipt.receiptId);
      const { records, discardedIds } = await screeningRecords(projectId, path.dirname(named));
      return !discardedIds.has(receipt.receiptId) && latestScreening(receipt, records);
    },
    async discardScreening(projectId: string, root: string, id: string, requestDigest: string, archiveOnly = false) {
      const named = await filename(projectId, root, id);
      const directory = path.dirname(named);
      return writes.runExclusive(directory, async () => {
        const { records, liveIds, discardedIds } = await screeningRecords(projectId, directory);
        const prior = records.find(row => row.receiptId === id);
        if (!prior || 'status' in prior || prior.requestDigest !== requestDigest || discardedIds.has(id)) return false;
        if (!prior.generation || records.some(row => row.setId === prior.setId && unresolvedScreening(row))) return false;
        const { live: liveJournal, archived: archivedJournal, history: observationHistory } =
          await readObservationCopies(projectId, directory, prior.setId);
        const journal = liveJournal ?? archivedJournal;
        if (journal && !settledObservations(journal)) return false;
        const superseded = records.some(row => row.setId === prior.setId && !('status' in row) && row.generation &&
          row.generation > prior.generation! && !discardedIds.has(row.receiptId));
        // Only explicit exact archival can release a latest plan slot. Its
        // full record remains visible and still owns the current high-water;
        // plain discard may hide only a superseded, unreferenced history.
        if (archiveOnly) {
          const latest = latestScreening(prior, records);
          if (!superseded && !latest) return false;
          // Only explicit archival of this exact current settled plan can
          // release its independent observation slot; a historical receipt
          // alone cannot move the current budget owner.
          const history = latest && liveJournal ? [...observationHistory.filter(row => row.setId !== prior.setId), liveJournal] : undefined;
          const bytes = history && observationHistoryBytes(history);
          if (history && !bytes) return false;
          if (liveIds.has(id) && !await archiveScreenings(projectId, directory, [{ record: prior }])) return false;
          if (bytes && history) {
            await publishScreeningBytes(observationArchiveFile(directory), bytes);
            // If interrupted after archival, exact duplicates are recovered
            // by the same owner on retry without losing any paid evidence.
            await removeObservationHistoryCopies(projectId, directory, history);
          }
          return true;
        }
        if (!superseded || journal?.jobs.some(job => job.receiptId === id)) return false;
        return archiveScreenings(projectId, directory, [{ record: screeningTombstone(prior) }]);
      });
    },
    async claimScreening(projectId: string, root: string, input: ScreeningClaim) {
      const value = ScreeningClaimSchema.parse(input);
      if (value.projectId !== projectId) throw Error('Wrong Project.');
      const named = await filename(projectId, root, value.receiptId);
      const directory = path.dirname(named), file = path.join(directory, 'screening-' + path.basename(named));
      return writes.runExclusive(directory, async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const scanned = await screeningRecords(projectId, directory);
        let { records, liveIds } = scanned;
        // Compacted (even explicitly dismissed) IDs never become new claims,
        // and a new ID cannot bypass an unresolved claim on the same plan.
        if (records.some(row => row.receiptId === value.receiptId ||
            row.setId === value.setId && unresolvedScreening(row))) return false;
        if (liveIds.size >= MAX_RETAINED_SEQUENCES || [...liveIds].some(id => scanned.archivedIds.has(id))) {
          // Recover an interrupted archive-before-unlink operation first.
          await removeScreeningHistoryCopies(projectId, directory);
          ({ records, liveIds } = await screeningRecords(projectId, directory));
        }
        // A prior best-effort archive can have failed after the replacement
        // receipt was durable. Retry that exact safe compaction before
        // admission at the existing slot limit; never archive a live claim.
        if (liveIds.size >= MAX_RETAINED_SEQUENCES) {
          for (const candidate of records) {
            if (!('status' in candidate) && latestScreening(candidate, records) &&
                await compactEquivalentScreenings(projectId, root, directory, candidate)) {
              ({ records, liveIds } = await screeningRecords(projectId, directory));
              if (liveIds.size < MAX_RETAINED_SEQUENCES) break;
            }
          }
          if (liveIds.size >= MAX_RETAINED_SEQUENCES) throw Error('Screening storage full.');
        }
        value.generation = records.reduce((generation, row) => row.setId === value.setId ?
          Math.max(generation, row.generation ?? 0) : generation, 0) + 1;
        const temp = file + '.' + randomUUID() + '.tmp';
        const handle = await open(temp, 'wx', 0o600);
        try {
          try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
          finally { await handle.close(); }
          try { await link(temp, file); }
          catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
            return false;
          }
          return true;
        } finally { await unlink(temp).catch(() => undefined); }
      });
    },
    async retainScreening(projectId: string, root: string, input: RetainedBatchScreening) {
      const value = RetainedBatchScreeningSchema.parse(input);
      if (value.projectId !== projectId) throw Error('Wrong Project.');
      const named = await filename(projectId, root, value.receiptId);
      const directory = path.dirname(named), file = path.join(directory, 'screening-' + path.basename(named));
      return writes.runExclusive(directory, async () => {
        const prior = await store.readScreening(projectId, root, value.receiptId);
        if (prior.generation !== undefined) value.generation = prior.generation;
        if (!('status' in prior)) return isDeepStrictEqual(value, prior);
        const payload = JSON.stringify(value);
        if (Buffer.byteLength(payload) > MAX_SEQUENCE_BYTES) throw Error('Screening storage exceeded.');
        if (!isDeepStrictEqual(prior, ScreeningClaimSchema.parse({
          receiptId: value.receiptId, projectId, setId: value.setId, sourceRevision: value.sourceRevision,
          baseline: value.baseline, requestDigest: value.requestDigest, ...(value.generation && { generation: value.generation }), status: 'outcome-unknown',
        }))) return false;
        const temp = file + '.' + randomUUID() + '.tmp';
        const handle = await open(temp, 'wx', 0o600);
        try {
          try { await handle.writeFile(payload); await handle.sync(); }
          finally { await handle.close(); }
          await rename(temp, file);
          // Publication is already durable. Compaction must never turn a
          // successful claim into unknown, nor change the observation journal.
          if (value.checkpoint && value.generation && value.measurement.newMeasurements === 0) {
            try {
              // Batch archival writes instead of fsyncing the compressed
              // history once per zero-cost re-rank. The existing slot cap
              // still governs every claim.
              const liveCount = (await readdir(directory)).filter(name => /^screening-[a-f0-9-]{36}\.json$/iu.test(name)).length;
              if (liveCount < Math.ceil(MAX_RETAINED_SEQUENCES / 3)) return true;
              await compactEquivalentScreenings(projectId, root, directory, value);
            } catch { /* Original settled receipts remain available on archival failure. */ }
          }
          return true;
        } finally { await unlink(temp).catch(() => undefined); }
      });
    },
    async readSequence(projectId: string, root: string, id: string) {
      const handle = await open(await sequenceFile(projectId, root, id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const details = await handle.stat();
        const { size } = details;
        if (!details.isFile() || size <= 0 || size > MAX_SEQUENCE_BYTES) throw new Error('Retained sequence size is invalid.');
        const buffer = Buffer.alloc(size + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== size) throw new Error('Retained sequence changed during read.');
        const value = RetainedRehearsalSequenceSchema.parse(JSON.parse(buffer.subarray(0, size).toString('utf8')));
        if (value.projectId !== projectId || value.plan.planId !== id) throw new Error('Retained sequence identity changed.');
        return value;
      } finally { await handle.close(); }
    },
    async listSequences(projectId: string, root: string) {
      const directory = path.dirname(await sequenceFile(projectId, root, '00000000-0000-0000-0000-000000000000'));
      const files = await readdir(directory).catch(error => {
        if (error?.code === 'ENOENT') return [];
        throw error;
      });
      const names = files.filter(name => /^sequence-[0-9a-f-]{36}\.json$/iu.test(name)).sort();
      const rows = [];
      for (const name of names.slice(0, MAX_RETAINED_SEQUENCES)) {
        const id = name.slice('sequence-'.length, -5);
        const sequence = await store.readSequence(projectId, root, id).catch(() => undefined);
        if (sequence) rows.push({ setId: id, receiptId: sequence.receiptId, baseline: sequence.baseline, goal: sequence.plan.goal,
          label: sequence.plan.variant.label, shotIds: sequence.plan.shotIds, completed: sequence.completed,
          total: sequence.plan.variant.operations.length, ...(sequence.paused && { paused: true }), failure: sequence.failure, reusablePrefix: sequence.plan.steps || sequence.mixedRetryRequiresNewPlan || sequence.mixedConflict ? 0 : sequence.mixedCheckpoint?.steps.length ?? (sequence.checkpoint ? sequence.completed : 0),
          ...(sequence.plan.steps && { reusableSteps: sequence.mixedRetryRequiresNewPlan || sequence.mixedConflict ? 0 : sequence.mixedCheckpoint?.steps.length ?? 0, steps: sequence.stepStates }),
          continuable: !sequence.mixedRetryRequiresNewPlan && !sequence.mixedConflict && Boolean(sequence.checkpoint || sequence.mixedCheckpoint),
          ...(sequence.mixedRetryRequiresNewPlan && { requiresNewPlan: true }), ...(sequence.mixedConflict && { conflictStep: sequence.mixedConflict.step }) });
      }
      return { rows, unreadable: names.length - rows.length };
    },
    async discardSequence(projectId: string, root: string, id: string, expectedReceiptId: string) {
      const file = await sequenceFile(projectId, root, id);
      return writes.runExclusive(path.dirname(file), async () => {
        const prior = await store.readSequence(projectId, root, id);
        if (prior.receiptId !== expectedReceiptId) return false;
        await unlink(file);
        return true;
      });
    },
    async retainSequence(projectId: string, root: string, input: RetainedRehearsalSequence) {
      const value = RetainedRehearsalSequenceSchema.parse(input);
      if (value.projectId !== projectId) throw new Error('Sequence does not belong to the authorized Project.');
      const id = value.plan.planId;
      const file = await sequenceFile(projectId, root, id);
      const payload = JSON.stringify(value);
      if (Buffer.byteLength(payload) > MAX_SEQUENCE_BYTES) throw new Error('The sequence exceeds its storage budget.');
      return writes.runExclusive(path.dirname(file), async () => {
        const existing = await store.readSequence(projectId, root, id).catch(error => {
          if (error?.code === 'ENOENT') return undefined;
          throw error;
        });
        if (existing) return isDeepStrictEqual(value, existing) ? 'existing' : 'collision';
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const siblings = await readdir(path.dirname(file));
        if (siblings.filter(name => /^sequence-[0-9a-f-]{36}\.json$/iu.test(name)).length >= MAX_RETAINED_SEQUENCES)
          throw new Error('The project sequence storage budget is full.');
        const temp = file + '.' + randomUUID() + '.tmp';
        const handle = await open(temp, 'wx', 0o600);
        try {
          try { await handle.writeFile(payload); await handle.sync(); }
          finally { await handle.close(); }
          try { await link(temp, file); }
          catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
            return isDeepStrictEqual(value, await store.readSequence(projectId, root, id)) ? 'existing' : 'collision';
          }
          return 'stored';
        } finally { await unlink(temp).catch(() => undefined); }
      });
    },
    async assertLiveArtwork(projectId: string, root: string, versions: readonly (ShotArtworkVersions['before'] & { relativePath?: string })[] = []): Promise<void> {
      if (!versions.length) return;
      const { project } = await projects.openReadOnly(root);
      if (project.id !== projectId) throw new Error('The artwork Project changed.');
      let remaining = mediaBudget;
      for (const { id, sha256, relativePath } of new Map(versions.map(version => [version.id + '/' + version.sha256, version])).values()) {
        const asset = project.assets.find(row => row.kind === 'image' && row.id === id);
        if (!asset || asset.sha256 !== sha256 || (relativePath !== undefined && asset.relativePath !== relativePath))
          throw new Error('The artwork registration changed.');
        if (relativePath !== undefined && await reader.getByteLength(root, asset) > remaining)
          throw new Error('The exact artwork check exceeds its byte budget.');
        const { bytes } = await reader.read(root, project, asset);
        if (relativePath !== undefined && (remaining -= bytes.byteLength) < 0)
          throw new Error('The exact artwork check exceeds its byte budget.');
      }
    },
    async assertCurrentSequenceImages(projectId: string, root: string, ids: readonly string[]) {
      const { project } = await projects.openReadOnly(root);
      if (project.id !== projectId) throw new Error('Sequence Project changed.');
      // An old source may have been replaced as a registered edit. Verify
      // any remaining IDs against their CURRENT saved bytes. The renderer's
      // per-step dependency seal detects the changed version and recomputes.
      const wanted = new Set(ids);
      const current = project.assets.filter(asset => wanted.has(asset.id) && asset.kind === 'image');
      await store.assertLiveArtwork(projectId, root, current.map(asset => ({ id: asset.id, sha256: asset.sha256!, relativePath: asset.relativePath })));
    },
    /** Only the explicit native graph has independent failure semantics. Verify
     * registered current media for its target layers once, with the existing
     * aggregate budget. Do not treat unrelated graph branches as broken. */
    async unavailableGraphImages(projectId: string, root: string, sequence: Pick<RetainedRehearsalSequence, 'plan' | 'mixedCheckpoint'> & Partial<Pick<RetainedRehearsalSequence, 'failure'>>,
      replacement?: RetainedRehearsalSequence['plan']['variant']['operations'][number]) {
      const { project } = await projects.openReadOnly(root);
      if (project.id !== projectId) throw new Error('Sequence Project changed.');
      const wanted = new Set(sequence.mixedCheckpoint?.steps.flatMap(step => step.assets.map(asset => asset.id)));
      const operations = [...sequence.plan.variant.operations];
      if (replacement && sequence.failure) operations[sequence.failure.step - 1] = replacement;
      const targets = new Set<string>();
      const unavailable = new Set<string>();
      for (const operation of operations) {
        if (operation.name === 'layer.place') {
          const id = operation.source.assetId;
          const asset = project.assets.find(row => row.id === id);
          wanted.add(id);
          if (asset?.kind !== 'image' || asset.usage !== 'prop' || asset.sha256 !== operation.sourceSha256)
            unavailable.add(id);
        }
        if (!('shotId' in operation)) continue;
        const ids = operation.name === 'layer.controller.create-and-bind' ? operation.actors.map(row=>row.layerId) :
          'layerId' in operation ? [operation.layerId] : [];
        const shot = project.shots.find(row => row.id === operation.shotId);
        for (const layerId of ids) {
          const key = operation.shotId + ':' + layerId;
          if (targets.has(key)) continue;
          targets.add(key);
          if (!shot?.layers.some(layer => layer.id === layerId)) continue;
          const media = collectExportPreparationMedia({ ...project, shots: [shot] }, layerId, undefined, []);
          // The graph's native proof cannot admit a larger scope.
          if (media.length <= 16) for (const { asset } of media) wanted.add(asset.id);
        }
      }
      let remaining = mediaBudget;
      for (const asset of project.assets.filter(row => wanted.has(row.id))) {
        try {
          if (asset.kind !== 'image' || !asset.sha256) throw new Error('Unverified image.');
          const size = await reader.getByteLength(root, asset);
          if (size > remaining) throw new Error('Image budget exceeded.');
          remaining -= size;
          const { bytes } = await reader.read(root, project, asset);
          remaining -= Math.max(0, bytes.byteLength - size);
          if (remaining < 0) throw new Error('Image budget exceeded.');
        } catch { unavailable.add(asset.id); }
      }
      return [...unavailable];
    },
    async unavailableLiveAudio(projectId: string, root: string, requested: readonly { id: string; sha256: string }[]) {
      if (!requested.length) return [];
      const available = await projects.openReadOnly(root).catch(() => undefined);
      if (available?.project.id !== projectId) return requested.map(item => item.id);
      const missing: string[] = [];
      let remaining = mediaBudget;
      for (const { id, sha256 } of new Map(requested.map(item => [item.id + '/' + item.sha256, item])).values()) {
        const asset = available.project.assets.find(item => item.kind === 'audio' && item.id === id && item.sha256 === sha256);
        try {
          if (!asset || await reader.getByteLength(root, asset) > remaining) { missing.push(id); continue; }
          const { bytes } = await reader.read(root, available.project, asset);
          remaining -= bytes.byteLength;
          if (remaining < 0) missing.push(id);
        } catch { missing.push(id); }
      }
      return missing;
    },
    async retain(projectId: string, root: string, value: RehearsalDraft): Promise<'stored' | 'existing' | 'collision'> {
      let draft = RehearsalDraftSchema.parse(value);
      if (draft.projectId !== projectId || draft.comicChoiceConfirmed) throw new Error('Draft does not belong to this Project or bears an untrusted settlement.');
      const serialized = serializeRehearsalRecord(draft, MAX_REHEARSAL_DRAFT_BYTES);
      if (Buffer.byteLength(serialized) > MAX_REHEARSAL_DRAFT_BYTES) throw new Error('The draft exceeds its storage budget.');
      const file = await filename(projectId, root, draft.id);
      return writes.runExclusive(path.dirname(file), async () => {
        const versionContent = (value: RehearsalDraft) => JSON.parse(JSON.stringify({ ...value, missingImageIds: undefined, missingAudioIds: undefined, missingVideoIds: undefined, comicChoiceConfirmed: undefined }));
        const same = (left: RehearsalDraft, right: RehearsalDraft) =>
          isDeepStrictEqual(versionContent(left), versionContent(right));
        const prior = await store.get(projectId, root, draft.id).catch(error => {
          if (error?.code === 'ENOENT') return undefined;
          throw error;
        });
        if (prior) return same(prior, draft) ? 'existing' : 'collision';
        if (draft.images?.length || draft.audio?.length || draft.videos?.length) {
          const missing = new Set(await freezeMedia(projectId, root, [...draft.images ?? [], ...draft.audio ?? [], ...draft.videos ?? []]));
          draft = { ...draft, missingImageIds: draft.images?.filter(asset => missing.has(asset.id)).map(asset => asset.id),
            missingAudioIds: draft.audio?.filter(asset => missing.has(asset.id)).map(asset => asset.id),
            missingVideoIds: draft.videos?.filter(asset => missing.has(asset.id)).map(asset => asset.id) };
        }
        const payload = draft.images?.length || draft.audio?.length || draft.videos?.length
          ? serializeRehearsalRecord(draft, MAX_REHEARSAL_DRAFT_BYTES) : serialized;
        if (Buffer.byteLength(payload) > MAX_REHEARSAL_DRAFT_BYTES) throw new Error('The draft exceeds its storage budget.');
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const temp = file + '.' + randomUUID() + '.tmp';
        const handle = await open(temp, 'wx', 0o600);
        try {
          try { await handle.writeFile(payload); await handle.sync(); }
          finally { await handle.close(); }
          try {
            await link(temp, file);
            return 'stored';
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
            const previous = await store.get(projectId, root, draft.id);
            return same(previous, RehearsalDraftSchema.parse(parseRehearsalRecord(payload))) ? 'existing' : 'collision';
          }
        } finally {
          await unlink(temp).catch(() => undefined);
        }
      });
    },
    async recordComicAcceptance(projectId: string, root: string, expected: RehearsalDraft,
      proof: NonNullable<RehearsalDraft['comicChoiceConfirmed']>) {
      if (!expected.comicChoiceHistory || expected.projectId !== projectId) throw Error('Missing comic comparison history.');
      const file = await filename(projectId, root, expected.id);
      return writes.runExclusive(path.dirname(file), async () => {
        const current = await store.get(projectId, root, expected.id);
        // inspect() can discover missing media after the immutable admission.
        // Match every other retained field before settling this exact candidate.
        const basis = (draft: RehearsalDraft) => ({ ...draft, comicChoiceConfirmed: undefined,
          missingImageIds: undefined, missingVideoIds: undefined, missingAudioIds: undefined });
        if (!isDeepStrictEqual(basis(current), basis(expected))) throw Error('Comic comparison draft changed.');
        if (current.comicChoiceConfirmed) {
          if (!isDeepStrictEqual(current.comicChoiceConfirmed, proof)) throw Error('Comic comparison already settled.');
          return;
        }
        const settled = RehearsalDraftSchema.parse({ ...current, comicChoiceConfirmed: proof });
        const payload = serializeRehearsalRecord(settled, MAX_REHEARSAL_DRAFT_BYTES);
        if (Buffer.byteLength(payload) > MAX_REHEARSAL_DRAFT_BYTES) throw Error('Comic settlement exceeds storage budget.');
        const temp = file + '.' + randomUUID() + '.tmp';
        const handle = await open(temp, 'wx', 0o600);
        try {
          try { await handle.writeFile(payload); await handle.sync(); }
          finally { await handle.close(); }
          await rename(temp, file);
        } finally { await unlink(temp).catch(() => undefined); }
      });
    },
    async get(projectId: string, root: string, draftId: string): Promise<RehearsalDraft> {
      const file = await filename(projectId, root, draftId);
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_REHEARSAL_DRAFT_BYTES) throw new Error('The draft cannot be read.');
        const bytes = Buffer.alloc(stat.size + 1);
        let read = 0;
        while (read < bytes.length) {
          const result = await handle.read(bytes, read, bytes.length - read, read);
          if (!result.bytesRead) break;
          read += result.bytesRead;
        }
        if (read !== stat.size) throw new Error('The draft changed during read.');
        const draft = RehearsalDraftSchema.parse(parseRehearsalRecord(bytes.subarray(0, read).toString('utf8')));
        if (draft.id !== draftId || draft.projectId !== projectId) throw new Error('Draft identity changed.');
        return draft;
      } finally { await handle.close(); }
    },
    async retainPendingAdoption(projectId: string, root: string, input: RehearsalPendingAdoption) {
      const value = RehearsalPendingAdoptionSchema.parse(input);
      if (projectId !== value.projectId) throw new Error('Pending rehearsal requirements belong to another project.');
      const file = await pendingAdoptionFile(projectId, root, value.source.candidateId, value.source.candidateVersion);
      return writes.runExclusive(path.dirname(file), async () => {
        // A newly retained draft already carries the renderer's guard. Only
        // bridge older saved copies; unretained failed attempts own no file.
        if (!await hasExactDraft(projectId, root, path.dirname(file), value)) return;
        const prior = await readPendingAdoption(file);
        if (prior && (prior.projectId !== projectId || !isDeepStrictEqual(prior.source, value.source) ||
            !isDeepStrictEqual(prior.shotIds, value.shotIds) ||
            !isDeepStrictEqual(retainedAdoptionRequirements(prior.adoptionGate), retainedAdoptionRequirements(value.adoptionGate)) ||
            value.adoptionGate.deferred && !preservesDeferredBeats(value.adoptionGate.deferred, prior.adoptionGate.deferred))) {
          throw new Error('Pending rehearsal requirements no longer match this candidate.');
        }
        const aggregate = extendRehearsalAdoptionProof(prior?.adoptionGate, value.adoptionGate.proof);
        if (aggregate.conflict) throw new Error('Previously verified rehearsal audio or action no longer matches.');
        const gate = { ...value.adoptionGate, proof: aggregate.proof, deferred: value.adoptionGate.deferred ?? prior?.adoptionGate.deferred };
        const settled = RehearsalPendingAdoptionSchema.parse({ ...value, adoptionGate: gate });
        if (isDeepStrictEqual(prior, settled)) return;
        const payload = JSON.stringify(settled);
        if (Buffer.byteLength(payload) > MAX_PENDING_ADOPTION_BYTES) throw new Error('Pending rehearsal requirements exceed the storage budget.');
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const temp = file + '.' + randomUUID() + '.tmp';
        const handle = await open(temp, 'wx', 0o600);
        try {
          try { await handle.writeFile(payload); await handle.sync(); }
          finally { await handle.close(); }
          if (prior) await rename(temp, file);
          else await link(temp, file);
        } finally { await unlink(temp).catch(() => undefined); }
      });
    },
    async resume(projectId: string, root: string, id: string): Promise<RehearsalDraft> {
      const file = await filename(projectId, root, id);
      return writes.runExclusive(path.dirname(file), async () => {
        const draft = await store.inspect(projectId, root, id);
        // Merge only evidence for the exact retained source; a later guard
        // cannot supply edits, shots or media, or erase earlier audio proof.
        const { source } = draft;
        const canonical = draft.id === source.candidateId ? draft : await store.get(projectId, root, source.candidateId).catch(error => {
          if (error?.code === 'ENOENT') return undefined;
          throw error;
        });
        const pending = await readPendingAdoption(await pendingAdoptionFile(projectId, root, source.candidateId, source.candidateVersion));
        const exact = (record: NonNullable<typeof canonical> | NonNullable<typeof pending>) => record.projectId === projectId &&
          isDeepStrictEqual(record.source, source) && isDeepStrictEqual(record.shotIds, draft.shotIds);
        if (pending && !exact(pending)) throw new Error('Pending rehearsal requirements no longer match this candidate.');
        let gate = draft.adoptionGate;
        for (const other of [pending?.adoptionGate, canonical?.retainedForConfirmation && exact(canonical) ? canonical.adoptionGate : undefined]) {
          if (!other) continue;
          if (!gate) { gate = other; continue; }
          const [deferred, earlier] = (gate.deferred?.length ?? 0) > (other.deferred?.length ?? 0)
            ? [gate.deferred, other.deferred] : [other.deferred, gate.deferred];
          if (!isDeepStrictEqual(retainedAdoptionRequirements(gate), retainedAdoptionRequirements(other)) ||
              !preservesDeferredBeats(deferred, earlier)) {
            throw new Error('Retained rehearsal requirements no longer match this candidate.');
          }
          const aggregate = extendRehearsalAdoptionProof(gate, other.proof);
          if (aggregate.conflict) throw new Error('Previously verified rehearsal audio or action no longer matches.');
          gate = { required: gate.required ?? other.required, proof: aggregate.proof, deferred };
        }
        return gate === draft.adoptionGate ? draft : RehearsalDraftSchema.parse({ ...draft, adoptionGate: gate });
      });
    },
    async inspect(projectId: string, root: string, id: string): Promise<RehearsalDraft> {
      const draft = await store.get(projectId, root, id);
      if (!draft.images?.length && !draft.audio?.length && !draft.videos?.length) return draft;
      const missing = new Set([...draft.missingImageIds ?? [], ...draft.missingAudioIds ?? [], ...draft.missingVideoIds ?? []]);
      for (const image of [...draft.images ?? [], ...draft.audio ?? [], ...draft.videos ?? []]) {
        if (missing.has(image.id)) continue;
        try {
          if (!image.sha256) throw new Error('This retained source has no version identity.');
          await readFrozen(await frozenFile(projectId, root, image.sha256), image.sha256);
        } catch { missing.add(image.id); }
      }
      return { ...draft, missingImageIds: draft.images?.filter(asset => missing.has(asset.id)).map(asset => asset.id),
        missingAudioIds: draft.audio?.filter(asset => missing.has(asset.id)).map(asset => asset.id),
        missingVideoIds: draft.videos?.filter(asset => missing.has(asset.id)).map(asset => asset.id) };
    },
    async readImage(projectId: string, root: string, id: string, assetId: string, sha256: string) {
      const draft = await store.get(projectId, root, id);
      const sample = parseFlaVideoFrameAssetKey(assetId);
      if (sample) {
        const asset = draft.videos?.find(row => row.id === sample.assetId && row.sha256 === sha256);
        if (!asset || !videoDecoder || draft.missingVideoIds?.includes(sample.assetId) ||
            sample.sampleIndex >= asset.videoTiming.presentationTicks.length) throw new Error('This retained video sample is unavailable.');
        const file = await frozenFile(projectId, root, sha256);
        const retainedBytes = await readFrozen(file, sha256);
        const result = await videoDecoder.readSampleFrame({
          projectRoot: path.dirname(path.dirname(file)), asset, sampleIndex: sample.sampleIndex, retainedBytes,
        });
        if (!result.ok) throw new Error(result.message);
        const bytes = Uint8Array.from(result.bytes);
        return { ok: true, status: 'ready', assetId, mimeType: 'image/png', width: asset.width, height: asset.height,
          byteLength: bytes.byteLength, bytes } as const;
      }
      const image = draft.images?.find(row => row.id === assetId && row.sha256 === sha256);
      if (!image || draft.missingImageIds?.includes(assetId)) throw new Error('This retained image is missing.');
      const bytes = await readFrozen(await frozenFile(projectId, root, sha256), sha256);
      return { ok: true, status: 'ready', assetId, mimeType: image.mimeType, width: image.width, height: image.height,
        byteLength: bytes.byteLength, bytes } as const;
    },
    async readAudio(projectId: string, root: string, id: string, assetId: string, sha256: string) {
      const draft = await store.get(projectId, root, id);
      const audio = draft.audio?.find(row => row.id === assetId && row.sha256 === sha256);
      if (!audio || draft.missingAudioIds?.includes(assetId)) throw new Error('This retained audio is missing.');
      const bytes = await readFrozen(await frozenFile(projectId, root, sha256), sha256);
      return { ok: true, status: 'ready', assetId, mimeType: audio.mimeType, byteLength: bytes.byteLength, bytes } as const;
    },
    async list(projectId: string, root: string, offset = 0, limit = 20) {
      const directory = path.dirname(await filename(projectId, root, '00000000-0000-0000-0000-000000000000'));
      const filenames = await readdir(directory).catch(error => {
        if (error?.code === 'ENOENT') return [];
        throw error;
      });
      const summaries = [];
      const drafts = filenames.filter(file => /^[0-9a-f-]{36}\.json$/iu.test(file)).sort();
      for (const file of drafts.slice(offset, offset + limit)) {
        const id = file.slice(0, -5);
        // A damaged draft must not prevent locating healthy ones.
        const draft = await store.get(projectId, root, id).catch(() => undefined);
        if (!draft) continue;
        summaries.push({
          id: draft.id, label: draft.label, source: draft.source, shotIds: draft.shotIds,
          retainedForConfirmation: draft.retainedForConfirmation === true,
          ...(draft.liveComicCue && { liveComicCue: true }),
          ...(draft.occurrenceKeyArchive && { occurrenceKeyArchive: draft.occurrenceKeyArchive }),
          ...(draft.comicChoiceHistory && { comicChoiceHistory: draft.comicChoiceHistory,
            comicChoiceMissingImagesAtRetention: [draft.comicChoiceHistory.artwork.before, draft.comicChoiceHistory.artwork.after]
              .filter(version => !draft.images?.some(image => image.id === version.id && image.sha256 === version.sha256) ||
                draft.missingImageIds?.includes(version.id)).map(version => version.id),
            ...(draft.comicChoiceConfirmed && { comicChoiceConfirmed: draft.comicChoiceConfirmed }) }),
          pinnedImageCount: draft.images?.length ?? 0,
          pinnedAudioCount: draft.audio?.length ?? 0,
          pinnedVideoCount: draft.videos?.length ?? 0,
        });
      }
      return { summaries, offset, total: drafts.length, unreadableCount: Math.min(Math.max(0, drafts.length - offset), limit) - summaries.length };
    },
    async discard(projectId: string, root: string, draftId: string, expectedSource?: RehearsalDraft['source']) {
      const file = await filename(projectId, root, draftId);
      return writes.runExclusive(path.dirname(file), async () => {
        const draft = await store.get(projectId, root, draftId);
        if (expectedSource && !isDeepStrictEqual(draft.source, expectedSource)) return 'changed';
        await unlink(file);
        const pending = await pendingAdoptionFile(projectId, root, draft.source.candidateId, draft.source.candidateVersion);
        if (await stat(pending).then(() => true, () => false) &&
            !await hasExactDraft(projectId, root, path.dirname(file), draft, true).catch(() => true))
          await unlink(pending).catch(() => undefined);
        const unusedHashes = new Set([...draft.images ?? [], ...draft.audio ?? [], ...draft.videos ?? []].flatMap(image => image.sha256 ? [image.sha256] : []));
        if (!unusedHashes.size) return;
        // Only consider media referenced by the removed draft. Leave all
        // bytes available if another record cannot be checked for references.
        const peers = await siblingDrafts(path.dirname(file)).catch(() => undefined);
        if (!peers || peers.length > 200) return;
        for (const candidate of peers) {
          const entry = await store.get(projectId, root, candidate.slice(0, -5)).catch(() => undefined);
          if (!entry) return;
          for (const image of [...entry.images ?? [], ...entry.audio ?? [], ...entry.videos ?? []]) if (image.sha256) unusedHashes.delete(image.sha256);
        }
        for (const hash of unusedHashes) {
          await unlink(await frozenFile(projectId, root, hash)).catch(() => undefined);
        }
      });
    },
  };
  return store;
}
