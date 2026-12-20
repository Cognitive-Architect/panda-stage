import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';

const Slot = z.strictObject({ attemptId: z.uuid() });
const Known = Slot.extend({ outcome: z.enum(['candidate', 'no-candidate', 'stopped']) });
type BudgetKey = { root: string; projectId: string; shotId: string; markerId: string };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createRepairBudgetStore(userData: string) {
  const locate = async (key: BudgetKey) => {
    const actual = await realpath(key.root);
    const root = process.platform === 'win32' ? actual.toLowerCase() : actual;
    return path.join(userData, 'rehearsal-drafts', hash([key.projectId.toLowerCase(), root]), 'local-repair',
      hash([key.shotId.toLowerCase(), key.markerId.toLowerCase()]));
  };
  const slot = (directory: string, index: number) => path.join(directory, String(index) + '.claim');
  const done = (directory: string, index: number) => path.join(directory, String(index) + '.result');
  async function read(directory: string) {
    const claims = await Promise.all([1, 2, 3].map(async index => {
      const claim = await readBoundedJsonFile(slot(directory, index), 512, Slot, 'Local repair reservation');
      const result = await readBoundedJsonFile(done(directory, index), 512, Known, 'Local repair result');
      if (result && result.attemptId !== claim?.attemptId) throw new Error('Repair result does not match its reservation.');
      return { claimed: Boolean(claim), known: Boolean(result) };
    }));
    return { consumed: claims.filter(row => row.claimed).length, known: claims.filter(row => row.known).length };
  }
  async function insert<T>(value: T, targetPath: string) {
    await writeDurableJsonFile(value, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
      maxBytes: 512, label: 'Local repair accounting', replaceExisting: false });
  }
  return { locate, read,
    async reserve(directory: string, limit: number) {
      if ((await read(directory)).consumed >= limit) return null;
      for (let index = 1; index <= limit; index++) {
        const claim = { attemptId: randomUUID() };
        try { await insert(claim, slot(directory, index)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        }
        return { claim, index, budget: await read(directory) };
      }
      return null;
    },
    async settle(directory: string, reservation: { index: number; claim: z.infer<typeof Slot> }, outcome: z.infer<typeof Known>['outcome']) {
      await insert({ ...reservation.claim, outcome }, done(directory, reservation.index));
      return read(directory);
    },
  };
}
