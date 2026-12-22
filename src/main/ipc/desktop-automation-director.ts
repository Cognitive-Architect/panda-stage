import { createHash, randomUUID } from 'node:crypto';
import { parseRehearsalRecord, serializeRehearsalRecord } from '../../shared/rehearsal-record';
import { link, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain/models/project';
import { collectSavedPerformances } from '../services/saved-performances';
import type { SavedPerformanceIssue } from '../../shared/project-api';
import { directorRootKeyLocator, DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt } from '../../shared/desktop-automation-director-api';

// Explicitly keep one small, formally rendered before/after still per review,
// not a second Project or an unbounded capture history.
class ReviewReceiptTooLarge extends Error {}
const MAX_STILL_BYTES = 1024 * 1024;
const MAX_STILL_JSON_BYTES = 3 * MAX_STILL_BYTES;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const reviewIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const StoredStill = z.strictObject({
  reviewId: z.uuid(),
  evidence: z.strictObject({ receiptDigest: Sha256, comparisonJobId: z.uuid(), beforeDigest: Sha256, afterDigest: Sha256 }).optional(),
  shotId: z.uuid(),
  shotTimeMs: z.number().int().nonnegative(),
  beforePng: z.string().min(1).max(Math.ceil(MAX_STILL_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  afterPng: z.string().min(1).max(Math.ceil(MAX_STILL_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
});

function validatedPng(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes);
  if (buffer.length > MAX_STILL_BYTES || !buffer.subarray(0, PNG.length).equals(PNG)) {
    throw new Error('Frame is not a PNG or exceeds the still retention limit.');
  }
  return buffer.toString('base64');
}

const sha256 = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex');
const digestReceipt = (receipt: DirectorReceipt) => sha256(JSON.stringify(DirectorReceiptSchema.parse(receipt)));

export function summarizeDirectorReview(receipt: DirectorReceipt) {
  const { id: reviewId, title, shotIds, revisionOf, changes } = receipt;
  return { reviewId, title, shotIds, changeCount: changes.length, ...(revisionOf && { revisionOf }),
    ...(receipt.deferredRehearsalBeats && { deferredRehearsalBeats: receipt.deferredRehearsalBeats }) };
}

export function countDirectorChanges(receipt: DirectorReceipt) {
  const shots = new Map<string, number>();
  const shared = new Map<string, number>();
  for (const { path: [root, owner] } of receipt.changes) {
    if (!root || !('field' in root)) continue; // Already validated at the store boundary.
    if (root.field === 'shots' && owner && 'id' in owner) shots.set(owner.id, (shots.get(owner.id) ?? 0) + 1);
    else shared.set(root.field, (shared.get(root.field) ?? 0) + 1);
  }
  return {
    byShot: [...shots].map(([shotId, changeCount]) => ({ shotId, changeCount })),
    shared: [...shared].map(([field, changeCount]) => ({ field, changeCount })),
  };
}

export function directorReviewLocators(receipt: DirectorReceipt) {
  const keys = new Set<string>();
  return receipt.changes.flatMap((change, index) => {
    const [, shot, ...target] = change.path;
    if (!shot || !('id' in shot)) return [];
    const objects = target.flatMap((segment, index) => {
      const field = target[index - 1];
      return 'id' in segment && field && 'field' in field ? [{ collection: field.field, id: segment.id }] : [];
    });
    const layerId = objects.find(item => item.collection === 'layers' && reviewIdPattern.test(item.id))?.id;
    const time = target.find(segment => 'timeMs' in segment);
    let timeMs = time && 'timeMs' in time ? time.timeMs : undefined;
    // Whole authored entries may have times in their stored values rather than a key selector.
    if (timeMs === undefined && objects.some(item => ['timelineEvents', 'dialogues', 'audioClips'].includes(item.collection))) {
      const field = target.at(-1);
      const addedOrMovedTime = field && 'field' in field && ['startMs', 'timeMs'].includes(field.field)
        ? change.after ?? change.before : [change.after, change.before].flatMap(value =>
          value && typeof value === 'object' && !Array.isArray(value) && 'startMs' in value ? [value.startMs] : [])[0];
      if (typeof addedOrMovedTime === 'number' && Number.isSafeInteger(addedOrMovedTime) && addedOrMovedTime >= 0) timeMs = addedOrMovedTime;
    }
    const exact = receipt.exactFrame;
    if (timeMs === undefined && exact?.shotId === shot.id && exact.layerId === layerId) timeMs = exact.timeMs;
    const selectionId = receipt.sourceSelectionIds?.[index];
    const selections = selectionId && directorRootKeyLocator(change.path) ? change.sources?.map(source => ({
      candidateId: source.candidateId, candidateVersion: source.candidateVersion, selectionId,
    })) : undefined;
    const locator = { shotId: shot.id, objects,
      ...(selections?.length && { selections }),
      ...(layerId ? { layerId } : {}), ...(timeMs !== undefined ? { timeMs } : {}),
      tracks: target.flatMap(segment => 'track' in segment ? [segment.track] : []),
    };
    const key = JSON.stringify(locator);
    if (keys.has(key)) return [];
    keys.add(key);
    return [locator];
  });
}

export function createDirectorReviewStore(userData: string) {
  // Same-ID copies must not be able to apply a receipt from a different root.
  // Store only addressed deltas, not a second Project or replay History.
  const directory = async (projectId: string, root: string) => {
    const actualRoot = await realpath(root);
    const key = createHash('sha256').update(JSON.stringify([projectId, actualRoot])).digest('hex');
    return path.join(userData, 'director-review', key);
  };
  const filename = async (projectId: string, root: string, reviewId: string) => {
    if (!reviewIdPattern.test(reviewId)) throw new Error('Invalid review ID.');
    return path.join(await directory(projectId, root), reviewId + '.json');
  };

  async function readReceipt(file: string, reviewId: string) {
    const entry = await lstat(file, { bigint: true });
    if (!entry.isFile() || entry.size > BigInt(MAX_DIRECTOR_RECEIPT_BYTES)) throw new Error('Review receipt cannot be read.');
    const handle = await open(file, 'r');
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size !== entry.size || stat.ctimeNs !== entry.ctimeNs) {
        throw new Error('Review receipt changed before reading.');
      }
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const after = await handle.stat({ bigint: true });
      if (bytesRead !== Number(stat.size) || after.ctimeNs !== stat.ctimeNs || after.mtimeNs !== stat.mtimeNs) {
        throw new Error('Review receipt changed during read.');
      }
      const value = DirectorReceiptSchema.parse(parseRehearsalRecord(bytes.subarray(0, bytesRead).toString('utf8')));
      if (value.id !== reviewId) throw new Error('Review receipt identity changed.');
      return value;
    } finally { await handle.close(); }
  }
  // A failed disk write must not lose the retryable delta merely because project.json
  // has already advanced. Bound retained entries, report any dropped delta honestly.
  const pending = new Map<string, DirectorReceipt[]>();
  const omitted = new Map<string, Map<string, number>>();
  const MAX_PENDING = 32;
  function markOmitted(key: string, shotId: string) {
    const rows = omitted.get(key) ?? new Map<string, number>();
    rows.set(shotId, (rows.get(shotId) ?? 0) + 1);
    omitted.set(key, rows);
  }
  function issues(key: string): SavedPerformanceIssue[] {
    const rows = new Map<string, SavedPerformanceIssue>();
    for (const [shotId, count] of omitted.get(key) ?? []) rows.set(shotId, { shotId, pending: 0, omitted: count });
    for (const receipt of pending.get(key) ?? []) {
      const shotId = receipt.shotIds[0]!;
      const row = rows.get(shotId) ?? { shotId, pending: 0, omitted: 0 };
      row.pending += 1;
      rows.set(shotId, row);
    }
    return [...rows.values()];
  }
  const retries = new Set<string>();
  const store = {
    async recordSavedPerformances(root: string, before: Project, after: Project, savedAt: number): Promise<SavedPerformanceIssue[]> {
      const records = collectSavedPerformances(before, after, savedAt);
      const key = await directory(after.id, root).catch(() => undefined);
      if (!key) {
        // Do not bind retryable data to an unverified path (which might later
        // name another Project copy), but do report each affected Shot.
        const counts = new Map<string, number>();
        for (const shotId of [...records.omitted, ...records.receipts.map(row => row.shotIds[0]!)]) {
          counts.set(shotId, (counts.get(shotId) ?? 0) + 1);
        }
        return [...counts].map(([shotId, count]) => ({ shotId, pending: 0, omitted: count }));
      }
      const newFailures = new Set(records.omitted);
      for (const shotId of records.omitted) markOmitted(key, shotId);
      for (const receipt of records.receipts) {
        try { await store.save(after.id, root, receipt); }
        catch (error) {
          newFailures.add(receipt.shotIds[0]!);
          if (error instanceof ReviewReceiptTooLarge) { markOmitted(key, receipt.shotIds[0]!); continue; }
          const count = [...pending.values()].reduce((sum, rows) => sum + rows.length, 0);
          if (count >= MAX_PENDING) markOmitted(key, receipt.shotIds[0]!);
          else pending.set(key, [...(pending.get(key) ?? []), receipt]);
        }
      }
      return issues(key).filter(row => newFailures.has(row.shotId));
    },
    async readSavedPerformanceIssues(projectId: string, root: string): Promise<SavedPerformanceIssue[]> {
      return issues(await directory(projectId, root));
    },
    async retrySavedPerformances(projectId: string, root: string, shotId: string) {
      const key = await directory(projectId, root);
      if (retries.has(key)) return issues(key);
      retries.add(key);
      try {
        for (const receipt of (pending.get(key) ?? []).filter(row => row.shotIds[0] === shotId)) {
          try {
            await store.save(projectId, root, receipt);
            const remaining = (pending.get(key) ?? []).filter(row => row.id !== receipt.id);
            if (remaining.length) pending.set(key, remaining); else pending.delete(key);
          } catch { /* Keep the exact prior delta for another explicit retry. */ }
        }
        return issues(key);
      } finally { retries.delete(key); }
    },
    async list(projectId: string, root: string, afterReviewId?: string, limit = 10, savedShotId?: string) {
      const base = await directory(projectId, root);
      let historyReadUnavailable = false;
      const names = await readdir(base, { withFileTypes: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        if (savedShotId) { historyReadUnavailable = true; return []; }
        throw error;
      });
      const records = names.flatMap(entry => {
        if (!entry.name.endsWith('.json') || (!savedShotId && !entry.isFile())) return [];
        const stem = entry.name.slice(0, -5);
        if (!savedShotId) return reviewIdPattern.test(stem) && (!afterReviewId || stem > afterReviewId)
          ? [{ id: stem, file: entry.name }] : [];
        const [shot, date, id, extra] = stem.split('.');
        return shot === savedShotId && id && reviewIdPattern.test(id) && date && /^\d{16}$/u.test(date) && !extra
          ? [{ id, file: entry.name }] : [];
      }).sort((a, b) => a.file < b.file ? -1 : a.file === b.file ? 0 : 1);
      if (savedShotId) records.reverse();
      const cursor = savedShotId && afterReviewId ? records.findIndex(row => row.id === afterReviewId) + 1 : 0;
      const selected = records.slice(cursor, cursor + limit);
      const reviews = await Promise.all(selected.map(async ({ id: reviewId, file }) => {
        try {
          const receipt = await readReceipt(path.join(base, file), reviewId);
          if (savedShotId && !receipt.shotIds.includes(savedShotId)) throw new Error('Wrong shot.');
          return { status: 'recorded' as const, reviewId, title: receipt.title, shotIds: receipt.shotIds,
            ...(receipt.savedPerformance && { savedPerformance: receipt.savedPerformance }),
            changedProperties: receipt.changes.length, capture: receipt.capture, ...(receipt.revisionOf && { revisionOf: receipt.revisionOf }),
            ...(receipt.confirmedRehearsal && { confirmedRehearsal: receipt.confirmedRehearsal }),
            ...(receipt.deferredRehearsalBeats && { deferredShotIds: [...new Set(receipt.deferredRehearsalBeats.map(row => row.shotId))] }) };
        } catch { return { status: 'unavailable' as const, reviewId }; }
      }));
      return { reviews, nextReviewId: records.length > cursor + selected.length ? selected.at(-1)?.id ?? null : null,
        ...(savedShotId && { historyIssues: issues(base).filter(row => row.shotId === savedShotId),
          ...(historyReadUnavailable ? { historyReadUnavailable: true } : {}) }) };
    },
    async retainStill(projectId: string, root: string, receipt: DirectorReceipt, comparisonJobId: string,
      input: { shotId: string; shotTimeMs: number; before: Uint8Array; after: Uint8Array }) {
      if (!receipt.capture || !receipt.shotIds.includes(input.shotId)) throw new Error('Still capture is outside the recorded review scope.');
      const file = await filename(projectId, root, receipt.id) + '.still';
      const beforePng = validatedPng(input.before), afterPng = validatedPng(input.after);
      const data = JSON.stringify(StoredStill.parse({ reviewId: receipt.id, shotId: input.shotId, shotTimeMs: input.shotTimeMs, beforePng, afterPng,
        evidence: { receiptDigest: digestReceipt(receipt), comparisonJobId, beforeDigest: sha256(input.before), afterDigest: sha256(input.after) } }));
      const handle = await open(file, 'wx', 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
        await handle.close();
      } catch (error) {
        await handle.close().catch(() => undefined);
        await unlink(file).catch(() => undefined);
        throw error;
      }
    },
    async readStill(projectId: string, root: string, receipt: DirectorReceipt) {
      try {
        const file = await filename(projectId, root, receipt.id) + '.still';
        if (!(await lstat(file)).isFile()) return undefined;
        const handle = await open(file, 'r');
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > MAX_STILL_JSON_BYTES) return undefined;
          const data = Buffer.alloc(stat.size + 1);
          const { bytesRead } = await handle.read(data, 0, data.length, 0);
          if (bytesRead !== stat.size) return undefined;
          const still = StoredStill.parse(JSON.parse(data.subarray(0, bytesRead).toString('utf8')));
          if (still.reviewId !== receipt.id || !receipt.shotIds.includes(still.shotId) ||
              (still.evidence && (still.evidence.receiptDigest !== digestReceipt(receipt) ||
                still.evidence.beforeDigest !== sha256(Buffer.from(still.beforePng, 'base64')) ||
                still.evidence.afterDigest !== sha256(Buffer.from(still.afterPng, 'base64'))))) return undefined;
          if (![still.beforePng, still.afterPng].every(body => {
            const bytes = Buffer.from(body, 'base64');
            return bytes.length <= MAX_STILL_BYTES && bytes.subarray(0, PNG.length).equals(PNG);
          })) return undefined;
          return still;
        } finally { await handle.close(); }
      } catch { return undefined; }
    },
    async save(projectId: string, root: string, receipt: DirectorReceipt) {
      const original = await filename(projectId, root, receipt.id);
      let file = original;
      if (receipt.savedPerformance) {
        const shotId = z.uuid().parse(receipt.shotIds[0]);
        const date = z.int().nonnegative().parse(receipt.savedPerformance.savedAt);
        file = path.join(path.dirname(original), [shotId, String(date).padStart(16, '0'), path.basename(original)].join('.'));
      }
      const data = serializeRehearsalRecord(receipt, MAX_DIRECTOR_RECEIPT_BYTES);
      if (Buffer.byteLength(data) > MAX_DIRECTOR_RECEIPT_BYTES) throw new ReviewReceiptTooLarge('Review receipt is too large.');
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = file + '.' + randomUUID() + '.tmp';
      const handle = await open(temp, 'wx', 0o600);
      try {
        try { await handle.writeFile(data); await handle.sync(); }
        finally { await handle.close(); }
        // The review ID is immutable. A failed write never leaves a partial
        // final file blocking the original operation's receipt recovery.
        await link(temp, file);
      } finally { await unlink(temp).catch(() => undefined); }
    },
    async get(projectId: string, root: string, reviewId: string) {
      const file = await filename(projectId, root, reviewId);
      try { return await readReceipt(file, reviewId); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const base = path.dirname(file);
        const saved = (await readdir(base)).filter(name => name.endsWith('.' + path.basename(file)));
        if (saved.length !== 1) throw error;
        const receipt = await readReceipt(path.join(base, saved[0]!), reviewId);
        if (!receipt.savedPerformance || !saved[0]!.startsWith(receipt.shotIds[0] + '.')) throw error;
        return receipt;
      }
    },
  };
  return store;
}
