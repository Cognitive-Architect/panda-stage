import { createHash } from 'node:crypto';

// Legacy snapshots have no owner field. Derive one from the exact bounded
// original bytes so the running queue's first write and a simultaneous
// migration request agree on ownership without rewriting the source file.
export function legacyInspectionQueueOwner(bytes: Buffer) {
  const digest = createHash('sha256').update(bytes).digest('hex');
  return digest.slice(0, 8) + '-' + digest.slice(8, 12) + '-5' + digest.slice(13, 16) +
    '-' + ((parseInt(digest[16]!, 16) & 3) | 8).toString(16) + digest.slice(17, 20) + '-' + digest.slice(20, 32);
}
