import type { StoryLocation } from '../../domain/models/editorialStoryLocation';
import { directorReceiptMatchesContent, directorReceiptStoryScope } from '../../shared/director-receipt-content';
import { createHash, randomUUID } from 'node:crypto';
import { parseRehearsalRecord, serializeRehearsalRecord } from '../../shared/rehearsal-record';
import { link, lstat, mkdir, open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain/models/project';
import { collectSavedPerformances } from '../services/saved-performances';
import type { SavedPerformanceIssue } from '../../shared/project-api';
import { directorMotionKeyLocator, DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt } from '../../shared/desktop-automation-director-api';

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
    ...(receipt.deferredRehearsalBeats && { deferredRehearsalBeats: receipt.deferredRehearsalBeats }),
    ...(receipt.styleChoice && { styleChoice: receipt.styleChoice }) };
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
    const selections = selectionId && directorMotionKeyLocator(change.path) ? change.sources?.map(source => ({
      candidateId: source.candidateId, candidateVersion: source.candidateVersion, selectionId,
    })) : undefined;
    const rootKey = directorMotionKeyLocator(change.path);
    const reviewLocations = rootKey && receipt.reviewLocations?.filter(location =>
      rootKey.shotId === location.shotId && rootKey.layerId === location.layerId &&
      rootKey.timeMs === location.timeMs && rootKey.track === location.track);
    const locator = { shotId: shot.id, objects,
      ...(reviewLocations?.length && { reviewLocations }),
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
  // Keep the durable review pathname unchanged. Only retained in-memory
  // history is additionally pinned to the originally verified directory object.
  const physicalScope = async (projectId: string, root: string) => {
    const actualRoot = await realpath(root);
    const actual = await lstat(actualRoot, { bigint: true });
    const selected = await stat(root, { bigint: true });
    const identity = (entry: typeof actual) => [entry.dev, entry.ino, entry.birthtimeNs].map(String);
    if (!actual.isDirectory() || !selected.isDirectory() ||
        JSON.stringify(identity(actual)) !== JSON.stringify(identity(selected)) || await realpath(root) !== actualRoot)
      throw Error('Project directory identity cannot be verified.');
    const base = path.join(userData, 'director-review',
      sha256(JSON.stringify([projectId, actualRoot])));
    return { actualRoot, base, key: JSON.stringify([base, ...identity(actual)]) };
  };
  type PhysicalScope = Awaited<ReturnType<typeof physicalScope>>;
  const aliasKey = (projectId: string, root: string) => JSON.stringify([projectId,
    process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root)]);
  const remembered = new Map<string, Set<string>>();
  const remember = (projectId: string, root: string, scope: PhysicalScope) => {
    for (const alias of [root, scope.actualRoot]) {
      const key = aliasKey(projectId, alias);
      const scopes = remembered.get(key) ?? new Set<string>();
      scopes.add(scope.key); remembered.set(key, scopes);
    }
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
  const knownIssues = (projectId: string, root: string, verified?: PhysicalScope) => {
    // A same-ID copy elsewhere has a different alias and physical key. A
    // replacement at the original pathname is still not the pending owner.
    const candidates = [...(remembered.get(aliasKey(projectId, root)) ?? [])].filter(key => issues(key).length);
    if (verified && issues(verified.key).length) {
      // A verified physical owner is not ambiguous merely because another
      // owner previously occupied this path. Settle only this exact key;
      // the other owner's retained failures stay associated with its aliases.
      remember(projectId, root, verified);
      return { key: verified.key, scope: verified };
    }
    if (candidates.length === 1) return { key: candidates[0]!, scope: undefined };
    if (!verified || candidates.length > 1) throw Error('Project history directory cannot be verified.');
    return { key: verified.key, scope: verified };
  };
  const lookup = async (projectId: string, root: string) =>
    knownIssues(projectId, root, await physicalScope(projectId, root).catch(() => undefined));
  const issueRows = (projectId: string, root: string, key: string, scope?: PhysicalScope) => {
    // An exact owner can still have its own omissions after retrying all its
    // pending receipts. Disclose other unresolved owners without attributing
    // their pending counts or Shot identities to the verified current owner.
    const anotherOwnerPending = [...(remembered.get(aliasKey(projectId, root)) ?? [])]
      .some(candidate => candidate !== key && (pending.get(candidate)?.length ?? 0) > 0);
    return issues(key).map(row => ({
      ...row, ...((!scope || anotherOwnerPending) && { directoryUnavailable: true as const }),
    }));
  };
  const verifyScope = async (projectId: string, root: string, scope: PhysicalScope) => {
    if ((await physicalScope(projectId, root)).key !== scope.key)
      throw Error('Project directory identity changed.');
  };
  const writeReceipt = async (original: string, receipt: DirectorReceipt, check?: () => Promise<void>) => {
    let file = original;
    if (receipt.savedPerformance) {
      const shotId = z.uuid().parse(receipt.shotIds[0]);
      const date = z.int().nonnegative().parse(receipt.savedPerformance.savedAt);
      file = path.join(path.dirname(original), [shotId, String(date).padStart(16, '0'), path.basename(original)].join('.'));
    }
    const data = serializeRehearsalRecord(receipt, MAX_DIRECTOR_RECEIPT_BYTES);
    if (Buffer.byteLength(data) > MAX_DIRECTOR_RECEIPT_BYTES) throw new ReviewReceiptTooLarge('Review receipt is too large.');
    await check?.();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID() + '.tmp';
    const handle = await open(temp, 'wx', 0o600);
    try {
      try { await handle.writeFile(data); await handle.sync(); }
      finally { await handle.close(); }
      await check?.();
      // Immutable review ID; the same exact delta can only be linked once.
      await link(temp, file);
    } finally { await unlink(temp).catch(() => undefined); }
  };
  const writeScopedReceipt = (projectId: string, root: string, scope: PhysicalScope, receipt: DirectorReceipt) => {
    if (!reviewIdPattern.test(receipt.id)) throw Error('Invalid review ID.');
    return writeReceipt(path.join(scope.base, receipt.id + '.json'), receipt, () => verifyScope(projectId, root, scope));
  };
  const forgetSettled = (key: string) => {
    if (issues(key).length) return;
    for (const [alias, scopes] of remembered) {
      scopes.delete(key);
      if (!scopes.size) remembered.delete(alias);
    }
  };
  const retries = new Set<string>();
  const store = {
    async recordSavedPerformances(root: string, before: Project, after: Project, savedAt: number, editorRoot = root): Promise<SavedPerformanceIssue[]> {
      const records = collectSavedPerformances(before, after, savedAt);
      const scope = await physicalScope(after.id, root).catch(() => undefined);
      if (!scope) {
        // Do not bind retryable data to an unverified path (which might later
        // name another Project copy), but do report each affected Shot.
        const counts = new Map<string, number>();
        for (const shotId of [...records.omitted, ...records.receipts.map(row => row.shotIds[0]!)]) {
          counts.set(shotId, (counts.get(shotId) ?? 0) + 1);
        }
        return [...counts].map(([shotId, count]) => ({ shotId, pending: 0, omitted: count }));
      }
      const key = scope.key;
      const editor = editorRoot === root ? scope : await physicalScope(after.id, editorRoot).catch(() => undefined);
      const newFailures = new Set(records.omitted);
      for (const shotId of records.omitted) markOmitted(key, shotId);
      for (const receipt of records.receipts) {
        try { await writeScopedReceipt(after.id, root, scope, receipt); }
        catch (error) {
          newFailures.add(receipt.shotIds[0]!);
          if (error instanceof ReviewReceiptTooLarge) { markOmitted(key, receipt.shotIds[0]!); continue; }
          const count = [...pending.values()].reduce((sum, rows) => sum + rows.length, 0);
          if (count >= MAX_PENDING) markOmitted(key, receipt.shotIds[0]!);
          else pending.set(key, [...(pending.get(key) ?? []), receipt]);
        }
      }
      if (issues(key).length) {
        remember(after.id, root, scope);
        if (editor?.key === key) remember(after.id, editorRoot, scope);
      }
      return issues(key).filter(row => newFailures.has(row.shotId));
    },
    async readSavedPerformanceIssues(projectId: string, root: string): Promise<SavedPerformanceIssue[]> {
      const { key, scope } = await lookup(projectId, root);
      return issueRows(projectId, root, key, scope);
    },
    async retrySavedPerformances(projectId: string, root: string, shotId: string) {
      const { key, scope } = await lookup(projectId, root);
      if (!scope || retries.has(key)) return issueRows(projectId, root, key, scope);
      retries.add(key);
      try {
        for (const receipt of (pending.get(key) ?? []).filter(row => row.shotIds[0] === shotId)) {
          try {
            await writeScopedReceipt(projectId, root, scope, receipt);
            const remaining = (pending.get(key) ?? []).filter(row => row.id !== receipt.id);
            if (remaining.length) pending.set(key, remaining); else pending.delete(key);
          } catch { /* Keep the exact prior delta for another explicit retry. */ }
        }
        const verified = await physicalScope(projectId, root).catch(() => undefined);
        forgetSettled(key);
        if (verified?.key !== scope.key && issues(key).length) return issueRows(projectId, root, key);
        // Once this owner is settled, surface any unmatched pending owner at
        // the alias immediately: the close dialog consumes this very result.
        // A changed directory is never treated as a newly authorized owner.
        const remaining = knownIssues(projectId, root, verified?.key === scope.key ? verified : undefined);
        return issueRows(projectId, root, remaining.key, remaining.scope);
      } finally { retries.delete(key); }
    },
    async list(projectId: string, root: string, afterReviewId?: string, limit = 10, savedShotId?: string, content?: string, storyTarget?: StoryLocation) {
      const retained = savedShotId ? await lookup(projectId, root) : undefined;
      if (retained && !retained.scope) return { reviews: [], nextReviewId: null,
        historyIssues: issueRows(projectId, root, retained.key).filter(row => row.shotId === savedShotId), historyReadUnavailable: true };
      const base = retained?.scope?.base ?? await directory(projectId, root);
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
          if (storyTarget && !receipt.shotIds.includes(storyTarget.shotId)) return null;
          const storyScope = storyTarget && directorReceiptStoryScope(receipt, storyTarget);
          if (content && !directorReceiptMatchesContent(receipt, content) && storyScope !== 'exact-event' && storyScope !== 'same-appearance') return null;
          return { status: 'recorded' as const, reviewId, title: receipt.title, shotIds: receipt.shotIds, ...(storyScope && { storyScope }),
            ...(receipt.savedPerformance && { savedPerformance: receipt.savedPerformance }),
            changedProperties: receipt.changes.length, capture: receipt.capture, ...(receipt.revisionOf && { revisionOf: receipt.revisionOf }),
            ...(receipt.confirmedRehearsal && { confirmedRehearsal: receipt.confirmedRehearsal }),
            ...(receipt.styleChoice && { styleChoice: receipt.styleChoice }),
            ...(receipt.deferredRehearsalBeats && { deferredShotIds: [...new Set(receipt.deferredRehearsalBeats.map(row => row.shotId))] }) };
        } catch { return { status: 'unavailable' as const, reviewId }; }
      }));
      return { reviews: reviews.filter(row => row !== null), nextReviewId: records.length > cursor + selected.length ? selected.at(-1)?.id ?? null : null,
        ...(savedShotId && { historyIssues: retained ? issueRows(projectId, root, retained.key, retained.scope).filter(row => row.shotId === savedShotId) : [],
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
      await writeReceipt(await filename(projectId, root, receipt.id), receipt);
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
