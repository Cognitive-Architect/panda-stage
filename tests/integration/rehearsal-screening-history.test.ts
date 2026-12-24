import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { RetainedBatchScreeningSchema, type RetainedBatchScreening } from '../../src/shared/desktop-automation-rehearsal-api';

it('releases a full set of distinct plan slots only by explicit exact archive, preserving latest and unknown claims', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-screening-archive-capacity-'));
  const root = path.join(directory, 'project.pandastage');
  await mkdir(root);
  const projectId = randomUUID(), shotId = randomUUID(), layerId = randomUUID();
  const userData = path.join(directory, 'owner');
  let store = createRehearsalDraftStore(userData);
  const makeReceipt = (setId: RetainedBatchScreening['setId'] = randomUUID()): RetainedBatchScreening => {
    const id = randomUUID();
    return RetainedBatchScreeningSchema.parse({
      receiptId: randomUUID(), projectId, setId, sourceRevision: 1, baseline: 'a'.repeat(64), requestDigest: 'b'.repeat(64),
      mediaDigest: 'c'.repeat(64), grid: { version: 1, labelPrefix: '位移', axes: [{
        kind: 'layer-root-key', label: '横向', shotId, layerId, timeMs: 0, property: 'transform.offsetX', values: [1, 2],
      }], sampling: { kind: 'uniform', count: 1 } }, shotIds: [shotId],
      ranking: { allPrepared: true, geometry: { shotId, layerId, frameIndex: 0, target: { x: 0, y: 0 }, scalePx: 1, weight: 1 },
        maxNewMeasurements: 0 },
      rows: [{ id, status: 'not-measured-budget' }], measurement: {
        maxNewMeasurements: 0, newMeasurements: 0, reusedMeasurements: 0, remainingIds: [id], status: 'paused-budget', provisional: true,
      }, preparation: { readyIds: [], failedIds: [], pendingIds: [id], releasedIds: [] }, recommendedIds: [],
      checkpoint: { version: 1, goal: '原计划', rows: [{ id, attempts: 0, status: 'pending' }] },
    });
  };
  const claim = (receipt: RetainedBatchScreening) => store.claimScreening(projectId, root, {
    receiptId: receipt.receiptId, projectId, setId: receipt.setId, sourceRevision: receipt.sourceRevision,
    baseline: receipt.baseline, requestDigest: receipt.requestDigest, status: 'outcome-unknown',
  });
  const retain = async (receipt: RetainedBatchScreening) => {
    expect(await claim(receipt)).toBe(true);
    expect(await store.retainScreening(projectId, root, receipt)).toBe(true);
    const saved = await store.readScreening(projectId, root, receipt.receiptId);
    if ('status' in saved) throw Error('Expected settled receipt');
    return saved;
  };
  try {
    const records = [await retain(makeReceipt())];
    // The single real retained receipt establishes the owner directory. Seed
    // the other already-settled plans as persisted history; this test concerns
    // capacity/archival, not repeating 22 identical enrollment transactions.
    const historyRoot = path.join(userData, 'rehearsal-drafts');
    const folders = await readdir(historyRoot);
    expect(folders).toHaveLength(1);
    const ownerDirectory = path.join(historyRoot, folders[0]!);
    await Promise.all(Array.from({ length: 22 }, async () => {
      const receipt = RetainedBatchScreeningSchema.parse({ ...makeReceipt(), generation: 1 });
      await writeFile(path.join(ownerDirectory, 'screening-' + receipt.receiptId + '.json'), JSON.stringify(receipt), { flag: 'wx' });
      records.push(receipt);
    }));
    const unknown = makeReceipt();
    expect(await claim(unknown)).toBe(true);
    await expect(claim(makeReceipt())).rejects.toThrow('Screening storage full.');
    const first = records[0]!, pending = records[1]!, other = records[2]!;
    const job = { jobId: randomUUID(), receiptId: first.receiptId, shotId, pictures: 1, frameIndexes: [0],
      continuous: false, candidateVersions: [{ id: first.rows[0]!.id, version: 1 }], sessionId: randomUUID(), instanceId: 1, revision: 1 };
    const journal = await store.updateScreeningObservations(projectId, root, first, () => ({
      setId: first.setId, projectId, baseline: first.baseline, mediaDigest: first.mediaDigest!, imageLimit: 8, timeLimitMs: 10_000,
      jobs: [{ ...job, evidence: { elapsedMs: 1, status: 'completed', candidates: [{
        id: first.rows[0]!.id, version: 1, frames: [{ timeMs: 0, sha256: 'd'.repeat(64) }],
      }] } }],
    }));
    expect(journal).toBeDefined();
    expect(await store.updateScreeningObservations(projectId, root, pending, () => ({
      setId: pending.setId, projectId, baseline: pending.baseline, mediaDigest: pending.mediaDigest!, imageLimit: 8, timeLimitMs: 10_000,
      jobs: [{ ...job, jobId: randomUUID(), receiptId: pending.receiptId, candidateVersions: [{ id: pending.rows[0]!.id, version: 1 }] }],
    }))).toBeDefined();
    expect(await store.discardScreening(projectId, root, unknown.receiptId, unknown.requestDigest, true)).toBe(false);
    expect(await store.discardScreening(projectId, root, pending.receiptId, pending.requestDigest, true)).toBe(false);
    expect(await store.discardScreening(projectId, root, first.receiptId, first.requestDigest)).toBe(false);
    expect(await store.discardScreening(projectId, root, first.receiptId, '0'.repeat(64), true)).toBe(false);
    const plans = await store.listScreenings(projectId, root, shotId);
    expect(plans.find(row => row.receiptId === first.receiptId)?.archiveRequestDigest).toBe(first.requestDigest);
    expect(plans.find(row => row.receiptId === pending.receiptId)?.archiveRequestDigest).toBeUndefined();
    expect(await store.discardScreening(projectId, root, first.receiptId, first.requestDigest, true)).toBe(true);
    // A free slot is not permission to bypass the unresolved plan with a new ID.
    expect(await claim(makeReceipt(unknown.setId))).toBe(false);
    const added = makeReceipt();
    expect(await claim(added)).toBe(true);
    // A fresh store reads the archived exact record as the latest owner.
    store = createRehearsalDraftStore(userData);
    expect(await store.readScreening(projectId, root, first.receiptId)).toEqual(first);
    expect(await store.isLatestScreening(projectId, root, first)).toBe(true);
    expect(await store.readScreeningObservations(projectId, root, first.setId)).toEqual(journal);
    expect(await claim(first)).toBe(false);
    expect(await store.discardScreening(projectId, root, other.receiptId, other.requestDigest, true)).toBe(true);
    const next = await retain(makeReceipt(first.setId));
    expect(next.generation).toBe(2);
    expect(await store.isLatestScreening(projectId, root, first)).toBe(false);
    expect(await store.isLatestScreening(projectId, root, next)).toBe(true);
    expect(await store.readScreeningObservations(projectId, root, first.setId)).toEqual(journal);
    // Explicit discard of a superseded *unreferenced* archived checkpoint
    // can reclaim decoded archive bytes; the exact historical ID is spent.
    expect(await store.discardScreening(projectId, root, records[3]!.receiptId, records[3]!.requestDigest, true)).toBe(true);
    await retain(makeReceipt(other.setId));
    const archive = path.join(ownerDirectory, 'screening-history.json.gz');
    const before = gunzipSync(await readFile(archive));
    expect(await store.discardScreening(projectId, root, other.receiptId, other.requestDigest)).toBe(true);
    const after = gunzipSync(await readFile(archive));
    expect(after.byteLength).toBeLessThan(before.byteLength);
    const tombstone = (JSON.parse(after.toString('utf8')) as { record: Record<string, unknown> }[])
      .find(row => row.record.receiptId === other.receiptId)?.record;
    expect(tombstone).toMatchObject({ receiptId: other.receiptId, setId: other.setId, projectId,
      requestDigest: other.requestDigest, generation: 1, status: 'discarded',
      recordDigest: createHash('sha256').update(JSON.stringify(other)).digest('hex') });
    expect(tombstone).not.toHaveProperty('checkpoint');
    expect(await claim(other)).toBe(false);
    await expect(store.readScreening(projectId, root, other.receiptId)).rejects.toMatchObject({ code: 'ENOENT' });
    // Even the now superseded first checkpoint is not discardable because
    // the actual accumulated observation receipt references it.
    expect(await store.discardScreening(projectId, root, first.receiptId, first.requestDigest)).toBe(false);
    expect(await store.readScreening(projectId, root, unknown.receiptId)).toMatchObject({ status: 'outcome-unknown' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
