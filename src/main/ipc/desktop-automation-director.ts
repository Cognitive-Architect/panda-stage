import { createHash } from 'node:crypto';
import { mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt } from '../../shared/desktop-automation-director-api';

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
