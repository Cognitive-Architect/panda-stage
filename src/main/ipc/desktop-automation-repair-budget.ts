import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { RepairCurveFingerprintSchema, RepairDirectorStopSchema, type RepairDirectorStop, type DurableRepairStop } from '../../shared/rehearsal-repair-api';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';
import { matchesSelectedSourceSync, selectedSourceVersion } from '../services/selected-source-version';

const Slot = z.strictObject({ attemptId: z.uuid(), requestFingerprint: z.string().regex(/^[0-9a-f]{64}$/u).optional() });
export class RepairRequestIdentityConflict extends Error {
  constructor() { super('Repair request identity was already used for different input.'); }
}
type RequestIdentity = { attemptId: string; requestFingerprint: string };
const Known = Slot.extend({ outcome: z.enum(['candidate', 'no-candidate', 'stopped']),
  candidateId: z.uuid().optional(),
  candidateAt: z.iso.datetime().optional(),
  admission: z.literal('not-dispatched').optional(),
  curveFingerprint: RepairCurveFingerprintSchema.optional(),
  terminalStop: z.strictObject({ reason: z.literal('oscillation'), source: z.literal('native-repeated-motion') }).optional(),
}).refine(row => (!row.candidateAt || (row.outcome === 'candidate' && !!row.candidateId)) && (!row.candidateId || row.outcome === 'candidate') && (!row.terminalStop || row.outcome === 'stopped') &&
  (!row.curveFingerprint || (row.outcome === 'candidate' && !!row.candidateId)) &&
  (!row.admission || row.outcome === 'no-candidate'));
const Reviewed = Slot.extend({ candidateId: z.uuid(), reason: RepairDirectorStopSchema,
  source: z.enum(['director-judgment', 'native-face-comparison']) });
export type LocalRepairReservation = { index: number; claim: z.infer<typeof Slot> };
type BudgetKey = { root: string; projectId: string; shotId: string; markerId: string; faceOccurrence?: string;
  faceSequenceId?: string; singleOwner?: boolean };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createRepairBudgetStore(userData: string) {
  // Serialize only exact-marker accounting in this Main. Renderer work does
  // not hold the lock. The on-disk insert remains exclusive across processes.
  const pending = new Map<string, Promise<void>>();
  function serialized<T>(directory: string, operation: () => Promise<T>) {
    const result = (pending.get(directory) ?? Promise.resolve()).then(operation);
    const next = result.then(() => undefined, () => undefined);
    pending.set(directory, next);
    void next.then(() => { if (pending.get(directory) === next) pending.delete(directory); });
    return result;
  }
  const locate = async (key: BudgetKey) => {
    const actual = await realpath(key.root);
    const root = process.platform === 'win32' ? actual.toLowerCase() : actual;
    const prefix = path.join(userData, 'rehearsal-drafts', hash([key.projectId.toLowerCase(), root]), 'local-repair');
    const marker = [key.shotId.toLowerCase(), key.markerId.toLowerCase(), ...(key.faceOccurrence ? ['face', key.faceOccurrence.toLowerCase()] : [])];
    const legacy = path.join(prefix, hash(marker));
    if (!key.faceSequenceId) return legacy;
    const sequence = key.faceSequenceId.toLowerCase();
    // Historic single-appearance trials have no sequence in their directory.
    // Bind them once to their unique owner without moving or rewriting receipts.
    if (await readBoundedJsonFile(slot(legacy, 1), 512, Slot, 'Local repair reservation')) {
      const ownerPath = path.join(legacy, 'sequence.json');
      const owner = () => readBoundedJsonFile(ownerPath, 512, z.strictObject({ sequence: z.uuid() }), 'Repair sequence');
      let saved = await owner();
      if (!saved && key.singleOwner) {
        try { await insert({ sequence }, ownerPath); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        saved = await owner();
      }
      if (!saved) throw new Error('旧试修记录对应多个同号出场，未重置次数。');
      if (saved.sequence === sequence) return legacy;
    }
    return path.join(prefix, hash([...marker, sequence]));
  };
  const slot = (directory: string, index: number) => path.join(directory, String(index) + '.claim');
  const done = (directory: string, index: number) => path.join(directory, String(index) + '.result');
  const reviewed = (directory: string, index: number) => path.join(directory, String(index) + '.review');
  async function lookup(directory: string, request: RequestIdentity, read = readBoundedJsonFile) {
    const claim = await read(path.join(directory, request.attemptId.toLowerCase() + '.request'), 512, Slot, 'Local repair request');
    if (!claim) return null;
    if (claim.requestFingerprint !== request.requestFingerprint) throw new RepairRequestIdentityConflict();
    for (const index of [1, 2, 3]) {
      const item = await read(slot(directory, index), 512, Slot, 'Local repair reservation');
      if (item?.attemptId !== claim.attemptId) continue;
      if (item.requestFingerprint !== claim.requestFingerprint) throw new Error('Repair request reservation mismatch.');
      const result = await read(done(directory, index), 512, Known, 'Local repair result');
      if (result && (result.attemptId !== item.attemptId || result.requestFingerprint !== item.requestFingerprint)) throw new Error('Repair result reservation mismatch.');
      return { outcome: result?.outcome ?? 'unknown', candidateId: result?.candidateId, admission: result?.admission,
        candidateAt: result?.candidateAt };
    }
    return { outcome: 'unknown' as const };
  }
  // Keep only immutable admission witnesses OUTSIDE the replaceable batch
  // receipt directory. Claims and results inside remain the accounting owner;
  // a lost/replaced directory is not an unused batch. Existing claims are
  // witnessed on first access, without rewriting an old receipt.
  const skinWitnessPath = (directory:string,index:number) => directory + '.' + index + '.admitted';
  const sameClaim = (left:z.infer<typeof Slot> | null,right:z.infer<typeof Slot>) =>
    left?.attemptId === right.attemptId && left.requestFingerprint === right.requestFingerprint;
  async function retainSkinAdmission(directory:string,index:number,claim:z.infer<typeof Slot>) {
    const file = skinWitnessPath(directory,index);
    try { await insert(claim,file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!sameClaim(await readBoundedJsonFile(file,512,Slot,'Local skin trial admission witness'),claim))
      throw new Error('原试装组的受理凭证待核对。');
  }
  async function verifySkinTrialClaims(directory: string) {
    let count = 0;
    for (const index of [1, 2, 3]) {
      const claimPath = slot(directory, index);
      const witnessPath = skinWitnessPath(directory,index);
      const claim = await readBoundedJsonFile(claimPath, 512, Slot, 'Local skin trial reservation');
      const witness = () => readBoundedJsonFile(witnessPath, 512, Slot, 'Local skin trial admission witness');
      let saved = await witness();
      if (claim && !saved) {
        await retainSkinAdmission(directory,index,claim);
        saved = await witness();
      }
      if (saved && (!claim || !sameClaim(saved,claim)))
        throw new Error('原试装组凭证缺失或已替换，请找回原记录；未重新开放额度。');
      if (claim) {
        if (!saved) throw new Error('原试装组的受理凭证待核对。');
        count++;
      }
    }
    return count;
  }
  async function readSkinTrial(directory: string, minimumConsumed = 0) {
    const admitted = await verifySkinTrialClaims(directory);
    const status = await readCurrent(directory);
    if (status.consumed < Math.max(admitted, minimumConsumed))
      throw new Error('原试装组凭证不完整，请找回原记录；未重新开放额度。');
    return status;
  }

  // A missing request index does not release its numbered skin-trial claim.
  // The claim is the independently durable evidence that a logical attempt
  // was admitted; only restoration of the request can make it recoverable.
  async function lookupSkinTrial(directory: string, request: RequestIdentity) {
    await verifySkinTrialClaims(directory);
    const indexed = await lookup(directory, request);
    if (indexed) return indexed;
    let claimed = false;
    for (const index of [1, 2, 3]) {
      const item = await readBoundedJsonFile(slot(directory, index), 512, Slot, 'Local skin trial reservation');
      if (item?.attemptId !== request.attemptId) continue;
      if (item.requestFingerprint !== request.requestFingerprint) throw new RepairRequestIdentityConflict();
      claimed = true;
    }
    return claimed ? { outcome: 'unknown' as const } : null;
  }

  // Only the local visual trial publication path requires a synchronous
  // witness of the three durable owner leaves after the asynchronous read.
  // Ordinary repair lookup/accounting retains its existing semantics.
  async function pinSkinTrialOwner(directory: string) {
    const changed = () => new Error('原试装组凭证在核对期间已变化。');
    const canonical = await realpath(directory);
    const owner = lstatSync(canonical, { bigint: true });
    if (!owner.isDirectory() || owner.isSymbolicLink()) throw changed();
    const fold = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    const pins: (() => boolean)[] = [];
    const assertCurrent = () => {
      try {
        const current = lstatSync(canonical, { bigint: true });
        if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== owner.dev || current.ino !== owner.ino ||
            fold(realpathSync.native(directory)) !== fold(canonical) || !pins.every(pin => pin())) throw changed();
      } catch { throw changed(); }
    };
    const read = async <T>(file: string, maxBytes: number, schema: z.ZodType<T>, label: string): Promise<T | null> => {
      const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!before) return null;
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maxBytes)) throw changed();
      const version = selectedSourceVersion(before);
      const parent = path.dirname(file) === directory ? canonical : path.dirname(canonical);
      const leaf = path.join(parent, path.basename(file));
      const pin = () => matchesSelectedSourceSync(file, version, leaf);
      if (!pin()) throw changed();
      const parsed = await readBoundedJsonFile(file, maxBytes, schema, label);
      if (!parsed || !pin()) throw changed();
      pins.push(pin);
      return parsed;
    };
    return { read, assertCurrent };
  }
  async function lookupSkinTrialCompletion(directory: string, request: RequestIdentity) {
    await verifySkinTrialClaims(directory);
    const { read, assertCurrent } = await pinSkinTrialOwner(directory);
    const receipt = await lookup(directory, request, read);
    // Re-check every participating leaf together: an earlier request/claim
    // cannot disappear or be substituted while the later result is read.
    assertCurrent();
    return { receipt, assertCurrent };
  }

  async function readCurrent(directory: string) {
    const claims = await Promise.all([1, 2, 3].map(async index => {
      const claim = await readBoundedJsonFile(slot(directory, index), 512, Slot, 'Local repair reservation');
      const result = await readBoundedJsonFile(done(directory, index), 512, Known, 'Local repair result');
      if (result && (result.attemptId !== claim?.attemptId || result.requestFingerprint !== claim?.requestFingerprint)) throw new Error('Repair result does not match its reservation.');
      const review = await readBoundedJsonFile(reviewed(directory, index), 512, Reviewed, 'Local repair review');
      if (review && (review.attemptId !== result?.attemptId || review.candidateId !== result?.candidateId || result.outcome !== 'candidate'))
        throw new Error('Repair review does not match its candidate.');
      return { claimed: Boolean(claim), known: Boolean(result), curveFingerprint: result?.curveFingerprint, stopped: result?.terminalStop?.reason ?? review?.reason };
    }));
    const stopped: DurableRepairStop | undefined = claims.find(row => row.stopped)?.stopped;
    return { consumed: claims.filter(row => row.claimed).length, known: claims.filter(row => row.known).length,
      ...(stopped && { stopped }), curveFingerprints: claims.flatMap(row => row.curveFingerprint ? [row.curveFingerprint] : []) };
  }
  async function insert<T>(value: T, targetPath: string) {
    await writeDurableJsonFile(value, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
      maxBytes: 512, label: 'Local repair accounting', replaceExisting: false });
  }
  // Same durable accounting, distinct native skin comparison scope. Never
  // borrow motion-marker claims for an unrelated visual trial.
  const locateSkinTrial = async (key: { root: string; projectId: string; shotId: string; layerId: string; batchId: string }) => {
    const actual = await realpath(key.root);
    const root = process.platform === 'win32' ? actual.toLowerCase() : actual;
    return path.join(userData, 'rehearsal-drafts', hash([key.projectId.toLowerCase(), root]), 'local-skin-trial',
      hash([key.shotId.toLowerCase(), key.layerId.toLowerCase(), key.batchId.toLowerCase()]));
  };
  async function reserveCurrent(directory: string, limit: number, request?: RequestIdentity, skinTrial = false, minimumConsumed = 0) {
    const status = skinTrial ? await readSkinTrial(directory, minimumConsumed) : await readCurrent(directory);
    if (status.stopped || status.consumed >= limit) return null;
    // Recheck inside the same serialized admission gate, even if a prior
    // caller lookup saw no index. A lost index must never consume another slot.
    if (skinTrial && request && await lookupSkinTrial(directory, request)) return null;
    if (request) {
      try { await insert(Slot.parse(request), path.join(directory, request.attemptId.toLowerCase() + '.request')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
        throw error;
      }
    }
    for (let index = 1; index <= limit; index++) {
      const claim = request ?? { attemptId: randomUUID() };
      try { await insert(claim, slot(directory, index)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      if (!skinTrial) return { claim, index, budget: await readCurrent(directory) };
      // We have just exclusively published THIS claim. Witness that known
      // identity outside the directory, even if the directory vanished before
      // a rescan. Never infer that the newly admitted slot did not exist.
      await retainSkinAdmission(directory,index,claim);
      const budget = await readSkinTrial(directory, Math.max(minimumConsumed,status.consumed+1));
      const {read,assertCurrent} = await pinSkinTrialOwner(directory);
      for (const file of [slot(directory,index), path.join(directory,claim.attemptId.toLowerCase()+'.request'),skinWitnessPath(directory,index)]) {
        if (!sameClaim(await read(file,512,Slot,'Local skin trial admission'),claim))
          throw new Error('原试装受理凭证待核对，未执行试装。');
      }
      assertCurrent();
      return {claim,index,budget,assertAdmissionCurrent:assertCurrent};
    }
    return null;
  }
  return { locate, locateSkinTrial, read: (directory: string) => serialized(directory, () => readCurrent(directory)),
    lookup: (directory: string, request: RequestIdentity) => serialized(directory, () => lookup(directory, request)),
    readSkinTrial: (directory: string, minimumConsumed = 0) => serialized(directory, () => readSkinTrial(directory, minimumConsumed)),
    lookupSkinTrialCompletion: (directory: string, request: RequestIdentity) => serialized(directory, () => lookupSkinTrialCompletion(directory, request)),
    lookupSkinTrial: (directory: string, request: RequestIdentity) => serialized(directory, () => lookupSkinTrial(directory, request)),
    reserve: (directory: string, limit: number, request?: RequestIdentity) => serialized(directory, () => reserveCurrent(directory, limit, request)),
    reserveSkinTrial: (directory: string, limit: number, request: RequestIdentity, minimumConsumed = 0) => serialized(directory, () => reserveCurrent(directory, limit, request, true, minimumConsumed)),
    settle(directory: string, reservation: LocalRepairReservation, result: Omit<z.infer<typeof Known>, 'attemptId'>) {
      return serialized(directory, async () => {
        await insert(Known.parse({ ...reservation.claim, ...result }), done(directory, reservation.index));
        return readCurrent(directory);
      });
    },
    recordStop(directory: string, reservation: LocalRepairReservation, candidateId: string, reason: RepairDirectorStop,
      source: z.infer<typeof Reviewed>['source'] = 'director-judgment') {
      return serialized(directory, async () => {
        const status = await readCurrent(directory);
        if (status.stopped) return status;
        const result = await readBoundedJsonFile(done(directory, reservation.index), 512, Known, 'Local repair result');
        if (result?.attemptId !== reservation.claim.attemptId || result?.candidateId !== candidateId || result?.outcome !== 'candidate')
          throw new Error('Repair review does not match its settled candidate.');
        try {
          await insert(Reviewed.parse({ ...reservation.claim, candidateId, reason, source }), reviewed(directory, reservation.index));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        return readCurrent(directory);
      });
    },
  };
}
