import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt } from '../../shared/desktop-automation-director-api';

// Explicitly keep one small, formally rendered before/after still per review,
// not a second Project or an unbounded capture history.
const MAX_STILL_BYTES = 1024 * 1024;
const MAX_STILL_JSON_BYTES = 3 * MAX_STILL_BYTES;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const StoredStill = z.strictObject({
  reviewId: z.uuid(),
  shotId: z.uuid(),
  shotTimeMs: z.number().int().nonnegative(),
  beforePng: z.string().min(1).max(Math.ceil(MAX_STILL_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  afterPng: z.string().min(1).max(Math.ceil(MAX_STILL_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
});

async function readOwnedPng(file: string): Promise<string> {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.size > BigInt(MAX_STILL_BYTES)) throw new Error('Frame exceeds the still retention limit.');
  const same = (now: typeof before) => now.isFile() && now.dev === before.dev && now.ino === before.ino &&
    now.size === before.size && now.ctimeNs === before.ctimeNs && now.mtimeNs === before.mtimeNs;
  const handle = await open(file, 'r');
  try {
    if (!same(await handle.stat({ bigint: true }))) throw new Error('Frame changed before retention.');
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== Number(before.size) || !bytes.subarray(0, PNG.length).equals(PNG) ||
        !same(await handle.stat({ bigint: true })) || !same(await lstat(file, { bigint: true }))) {
      throw new Error('Frame changed or is not a PNG.');
    }
    return bytes.subarray(0, bytesRead).toString('base64');
  } finally { await handle.close(); }
}

export function createDirectorReviewStore(userData: string) {
  // Same-ID copies must not be able to apply a receipt from a different root.
  // Store only addressed deltas, not a second Project or replay History.
  const filename = async (projectId: string, root: string, reviewId: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(reviewId)) throw new Error('Invalid review ID.');
    const actualRoot = await realpath(root);
    const key = createHash('sha256').update(JSON.stringify([projectId, actualRoot])).digest('hex');
    return path.join(userData, 'director-review', key, reviewId + '.json');
  };
  return {
    async retainStill(projectId: string, root: string, reviewId: string,
      input: { shotId: string; shotTimeMs: number; beforePath: string; afterPath: string }) {
      const file = await filename(projectId, root, reviewId) + '.still';
      const [beforePng, afterPng] = await Promise.all([readOwnedPng(input.beforePath), readOwnedPng(input.afterPath)]);
      const data = JSON.stringify(StoredStill.parse({ reviewId, shotId: input.shotId, shotTimeMs: input.shotTimeMs, beforePng, afterPng }));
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
          if (still.reviewId !== receipt.id || !receipt.shotIds.includes(still.shotId)) return undefined;
          if (![still.beforePng, still.afterPng].every(body => {
            const bytes = Buffer.from(body, 'base64');
            return bytes.length <= MAX_STILL_BYTES && bytes.subarray(0, PNG.length).equals(PNG);
          })) return undefined;
          return still;
        } finally { await handle.close(); }
      } catch { return undefined; }
    },
    async save(projectId: string, root: string, receipt: DirectorReceipt) {
      const file = await filename(projectId, root, receipt.id);
      const data = JSON.stringify(receipt);
      if (Buffer.byteLength(data) > MAX_DIRECTOR_RECEIPT_BYTES) throw new Error('Review receipt is too large.');
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const handle = await open(file, 'wx', 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally { await handle.close(); }
    },
    async get(projectId: string, root: string, reviewId: string) {
      const file = await filename(projectId, root, reviewId);
      const handle = await open(file, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_DIRECTOR_RECEIPT_BYTES) throw new Error('Review receipt cannot be read.');
        const bytes = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== stat.size) throw new Error('Review receipt changed during read.');
        const value = DirectorReceiptSchema.parse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
        if (value.id !== reviewId) throw new Error('Review receipt identity changed.');
        return value;
      } finally { await handle.close(); }
    },
  };
}
