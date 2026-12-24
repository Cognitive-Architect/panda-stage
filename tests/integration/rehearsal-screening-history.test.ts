import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { RetainedBatchScreeningSchema, ScreeningObservationJournalSchema, type RetainedBatchScreening, type ScreeningObservationJournal } from '../../src/shared/desktop-automation-rehearsal-api';

function screeningReceipt(projectId: string, shotId: string, layerId: string, setId: RetainedBatchScreening['setId'] = randomUUID()): RetainedBatchScreening {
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
}

it('releases a full set of distinct plan slots only by explicit exact archive, preserving latest and unknown claims', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-screening-archive-capacity-'));
  const root = path.join(directory, 'project.pandastage');
  await mkdir(root);
  const projectId = randomUUID(), shotId = randomUUID(), layerId = randomUUID();
  const userData = path.join(directory, 'owner');
  let store = createRehearsalDraftStore(userData);
  const makeReceipt = (setId?: string) => screeningReceipt(projectId, shotId, layerId, setId);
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

it('archives a settled observation journal at the independent 24-plan cap and restores its exact budget', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-observation-archive-capacity-'));
  const root = path.join(directory, 'project.pandastage');
  await mkdir(root);
  const projectId = randomUUID(), shotId = randomUUID(), layerId = randomUUID();
  const userData = path.join(directory, 'owner');
  let store = createRehearsalDraftStore(userData);
  const makeReceipt = () => RetainedBatchScreeningSchema.parse({
    ...screeningReceipt(projectId, shotId, layerId), generation: 1,
  });
  const makeJournal = (receipt: RetainedBatchScreening): ScreeningObservationJournal => {
    const id = receipt.rows[0]!.id;
    const job = { jobId: randomUUID(), receiptId: receipt.receiptId, shotId, pictures: 1, frameIndexes: [0],
      continuous: false, candidateVersions: [{ id, version: 1 }], sessionId: randomUUID(), instanceId: 1, revision: 1 };
    return ScreeningObservationJournalSchema.parse({
      setId: receipt.setId, projectId, baseline: receipt.baseline, mediaDigest: receipt.mediaDigest!,
      imageLimit: 8, timeLimitMs: 10_000, invalidatedCandidateIds: [randomUUID()],
      jobs: [{ ...job, evidence: { elapsedMs: 17, status: 'completed', candidates: [{
        id, version: 1, frames: [{ timeMs: 0, sha256: 'd'.repeat(64) }],
      }] } }, { ...job, jobId: randomUUID(), rejectedBeforeAdmission: true },
      { ...job, jobId: randomUUID(), evidence: { elapsedMs: 3, status: 'failed', candidates: [] } }],
    });
  };
  const retain = async (receipt: RetainedBatchScreening) => {
    expect(await store.claimScreening(projectId, root, { receiptId: receipt.receiptId, projectId, setId: receipt.setId,
      sourceRevision: receipt.sourceRevision, baseline: receipt.baseline, requestDigest: receipt.requestDigest,
      status: 'outcome-unknown' })).toBe(true);
    expect(await store.retainScreening(projectId, root, receipt)).toBe(true);
  };
  try {
    const records = Array.from({ length: 24 }, () => makeReceipt());
    const first = records[0]!, second = records[1]!;
    const initial = makeJournal(first);
    await retain(first);
    expect(await store.updateScreeningObservations(projectId, root, first, () => initial)).toEqual(initial);
    // The exact N02 predecessor/successor checkpoint pair must survive the
    // archived transfer as well; exercise the actual rotation owner.
    const successor = RetainedBatchScreeningSchema.parse({ ...first, baseline: 'd'.repeat(64),
      mediaDigest: 'e'.repeat(64), checkpointSession: { sessionId: randomUUID(), instanceId: 1, appVersion: 'test' } });
    expect(await store.rotateScreeningObservations(projectId, root, first.setId, initial,
      { baseline: successor.baseline, mediaDigest: successor.mediaDigest! }, [first.rows[0]!.id],
      { prior: first, preceding: first, successor })).toBe(true);
    const original = (await store.readScreeningObservations(projectId, root, first.setId))!;
    expect(original.epochCheckpoint).toEqual(successor);
    expect(original.epochPredecessor?.screening).toEqual(first);
    expect(original.jobs).toEqual(initial.jobs);
    const owner = path.join(userData, 'rehearsal-drafts');
    const folders = await readdir(owner);
    expect(folders).toHaveLength(1);
    const ownerDirectory = path.join(owner, folders[0]!);
    const liveFile = (setId: string) => path.join(ownerDirectory, 'screening-observation-' + setId + '.json');
    const liveCount = async () => (await readdir(ownerDirectory)).filter(name => /^screening-observation-[a-f0-9-]{36}\.json$/iu.test(name)).length;
    const historyFile = path.join(ownerDirectory, 'screening-observations-history.json.gz');
    // Each seeded entry represents an already-settled independent plan; one
    // real retained plan established the actual owner. Only archive/admission/
    // reactivation behavior is under test, not 23 identical enrollments.
    await Promise.all(records.slice(1).map(async receipt => {
      await writeFile(path.join(ownerDirectory, 'screening-' + receipt.receiptId + '.json'), JSON.stringify(receipt), { flag: 'wx' });
      await writeFile(liveFile(receipt.setId), JSON.stringify(makeJournal(receipt)), { flag: 'wx' });
    }));
    expect(await liveCount()).toBe(24);
    const secondJournal = (await store.readScreeningObservations(projectId, root, second.setId))!;
    const claim = { ...secondJournal.jobs[0]!, jobId: randomUUID() };
    delete claim.evidence;
    expect(await store.updateScreeningObservations(projectId, root, second, prior => prior && { ...prior, jobs: [...prior.jobs, claim] })).toBeDefined();
    expect(await store.discardScreening(projectId, root, second.receiptId, second.requestDigest, true)).toBe(false);
    expect(await liveCount()).toBe(24);
    expect(await store.discardScreening(projectId, root, first.receiptId, first.requestDigest, true)).toBe(true);
    expect(await liveCount()).toBe(23);
    expect(await store.readScreeningObservations(projectId, root, first.setId)).toEqual(original);

    // Simulate archive-before-unlink interruption, verify exact duplicate
    // recovery at admission and fail closed on a conflicting duplicate.
    await writeFile(liveFile(first.setId), JSON.stringify({ ...original, imageLimit: 9 }), { flag: 'wx' });
    await expect(store.readScreeningObservations(projectId, root, first.setId)).rejects.toThrow('Conflicting screening observation archive entry.');
    await writeFile(liveFile(first.setId), JSON.stringify(original));
    const next = makeReceipt();
    await retain(next);
    const nextJournal = makeJournal(next);
    expect(await store.updateScreeningObservations(projectId, root, next, () => nextJournal)).toEqual(nextJournal);
    expect(await liveCount()).toBe(24);

    store = createRehearsalDraftStore(userData);
    expect(await store.readScreeningObservations(projectId, root, first.setId)).toEqual(original);
    expect(await store.readScreening(projectId, root, first.receiptId)).toEqual(first);
    expect(await store.isLatestScreening(projectId, root, first)).toBe(true);
    const newClaim = { ...claim, jobId: randomUUID(), receiptId: first.receiptId,
      candidateVersions: original.jobs[0]!.candidateVersions };
    const append = (prior: ScreeningObservationJournal | undefined) => prior && { ...prior, jobs: [...prior.jobs, newClaim] };
    // Returning to an archived plan still requires a free normal owner slot.
    await expect(store.updateScreeningObservations(projectId, root, first, append)).rejects.toThrow('Screening observation storage full.');
    expect(await store.readScreeningObservations(projectId, root, first.setId)).toEqual(original);
    expect(await store.discardScreening(projectId, root, second.receiptId, second.requestDigest, true)).toBe(false);
    expect(await store.settleScreeningObservation(projectId, root, second.setId, claim,
      { baseline: secondJournal.baseline, mediaDigest: secondJournal.mediaDigest }, { elapsedMs: 2, status: 'cancelled', candidates: [] })).toBeDefined();
    expect(await store.discardScreening(projectId, root, second.receiptId, second.requestDigest, true)).toBe(true);
    expect(await store.updateScreeningObservations(projectId, root, first, append)).toEqual(append(original));
    expect(await liveCount()).toBe(24);
    expect(await store.discardScreening(projectId, root, first.receiptId, first.requestDigest, true)).toBe(false);
    const settled = await store.settleScreeningObservation(projectId, root, first.setId, newClaim,
      { baseline: original.baseline, mediaDigest: original.mediaDigest }, { elapsedMs: 4, status: 'cancelled', candidates: [] });
    expect(settled).toEqual({ ...original, jobs: [...original.jobs, { ...newClaim, evidence: {
      elapsedMs: 4, status: 'cancelled', candidates: [],
    } }] });
    expect((await store.listScreenings(projectId, root, shotId)).find(row => row.setId === first.setId)?.archiveRequestDigest).toBe(first.requestDigest);
    expect(await store.discardScreening(projectId, root, first.receiptId, first.requestDigest, true)).toBe(true);
    expect(await liveCount()).toBe(23);
    expect(await createRehearsalDraftStore(userData).readScreeningObservations(projectId, root, first.setId)).toEqual(settled);
    expect(JSON.parse(gunzipSync(await readFile(historyFile)).toString('utf8'))).toContainEqual(settled);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps an exact live plan when bounded observation history has no room for its journal', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-observation-archive-full-'));
  const root = path.join(directory, 'project.pandastage');
  await mkdir(root);
  const projectId = randomUUID(), shotId = randomUUID(), layerId = randomUUID();
  const userData = path.join(directory, 'owner');
  const store = createRehearsalDraftStore(userData);
  try {
    // Persist realistic maximum paid-picture journals (one real evidence
    // frame per reserved image). Build a valid compressed prefix immediately
    // below the actual bounded archive, with the next full record too large.
    const journalBytes = 256 * 1024;
    const historyBytes = 24 * (3 * journalBytes + 600 * 40 + 4096);
    const rows = Array.from({ length: 64 }, () => {
      const receipt = RetainedBatchScreeningSchema.parse({ ...screeningReceipt(projectId, shotId, layerId), generation: 1 });
      const id = receipt.rows[0]!.id, sessionId = randomUUID();
      const journal = ScreeningObservationJournalSchema.parse({
        setId: receipt.setId, projectId, baseline: receipt.baseline, mediaDigest: receipt.mediaDigest!,
        imageLimit: 120, timeLimitMs: 10_000,
        jobs: Array.from({ length: 120 }, (_, timeMs) => {
          const jobId = randomUUID();
          return { jobId, receiptId: receipt.receiptId, shotId, pictures: 1, frameIndexes: [timeMs], continuous: false,
            candidateVersions: [{ id, version: 1 }], sessionId, instanceId: 1, revision: 1,
            evidence: { elapsedMs: 1, status: 'completed', candidates: [{ id, version: 1,
              frames: [{ timeMs, sha256: createHash('sha256').update(jobId).digest('hex') }],
            }] } };
        }),
      });
      return { receipt, journal };
    });
    const encode = (count: number) => {
      const payload = JSON.stringify(rows.slice(0, count).map(row => row.journal));
      const bytes = gzipSync(payload);
      return { valid: Buffer.byteLength(payload) <= historyBytes && bytes.byteLength <= journalBytes, bytes };
    };
    let low = 0, high = rows.length;
    expect(encode(high).valid).toBe(false);
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (encode(mid).valid) low = mid;
      else high = mid;
    }
    expect(low).toBeGreaterThan(0);
    const archive = encode(low);
    expect(archive.valid).toBe(true);
    expect(encode(low + 1).valid).toBe(false);
    const { receipt, journal } = rows[low]!;
    expect(await store.claimScreening(projectId, root, { receiptId: receipt.receiptId, projectId,
      setId: receipt.setId, sourceRevision: receipt.sourceRevision, baseline: receipt.baseline,
      requestDigest: receipt.requestDigest, status: 'outcome-unknown' })).toBe(true);
    expect(await store.retainScreening(projectId, root, receipt)).toBe(true);
    expect(await store.updateScreeningObservations(projectId, root, receipt, () => journal)).toEqual(journal);
    const owner = path.join(userData, 'rehearsal-drafts');
    const folders = await readdir(owner);
    expect(folders).toHaveLength(1);
    const ownerDirectory = path.join(owner, folders[0]!);
    const history = path.join(ownerDirectory, 'screening-observations-history.json.gz');
    await writeFile(history, archive.bytes, { flag: 'wx' });
    expect(await store.discardScreening(projectId, root, receipt.receiptId, receipt.requestDigest, true)).toBe(false);
    expect(await readFile(history)).toEqual(archive.bytes);
    expect(await store.readScreening(projectId, root, receipt.receiptId)).toEqual(receipt);
    expect(await store.readScreeningObservations(projectId, root, receipt.setId)).toEqual(journal);
    expect((await readdir(ownerDirectory))).toContain('screening-observation-' + receipt.setId + '.json');
    expect((await readdir(ownerDirectory))).toContain('screening-' + receipt.receiptId + '.json');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
