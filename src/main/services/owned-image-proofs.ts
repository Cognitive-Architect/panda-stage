import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import type { HashService } from './HashService';
import type { PictureProtection } from './export-encoded-checkpoint';
import type { ProductionCacheManager } from './ProductionCacheManager';
import { selectedSourceVersion, SelectedSourceChangedError } from './selected-source-version';
import { localImageJournalVersion } from './windows-volume';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** Only the existing, project-owned image in import deduplication can hit.
 * An incoming selection, a fresh copy or a final delivery always reads its bytes. */
export class OwnedImageProofs {
  constructor(private readonly cache: ProductionCacheManager, private readonly protection: PictureProtection,
    private readonly journal = localImageJournalVersion) {}

  private async witness(file: string) {
    try {
      if (!this.protection.isEncryptionAvailable()) return;
      const journal = await this.journal(file);
      if (!journal || await realpath(file) !== file) return;
      const stat = await lstat(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || !stat.dev) return;
      return [journal, selectedSourceVersion(stat)];
    } catch { return; }
  }

  async verify(owner: string, file: string, expected: string, hashes: HashService, reuse: boolean) {
    const before = await this.witness(file);
    if (!before) return (await hashes.hashFile(file)).hex;
    const stamp = JSON.stringify(before);
    const identity = digest(JSON.stringify(['image-proof-v1', owner, file, expected, stamp]));
    const descriptor = { key: 'image-proof-' + identity, category: 'image-proof' as const, projectId: owner,
      authorizationScope: owner, deliverySpecHash: expected, dependencyHash: identity, pipelineVersion: 'image-proof-v1' };
    if (reuse) {
      let matched = false;
      try {
        const entry = await this.cache.get(descriptor);
        if (entry.hit && entry.bytes.length < 4096) {
          const opened = await this.protection.decryptStringAsync(Buffer.from(entry.bytes));
          matched = !opened.shouldReEncrypt && opened.result === identity;
        }
      } catch { /* Unavailable cache or different profile: verify the actual copy. */ }
      if (matched && JSON.stringify(await this.witness(file)) === stamp) return expected;
    }
    const actual = await hashes.hashFile(file, undefined, before[1]);
    if (JSON.stringify(await this.witness(file)) !== stamp) throw new SelectedSourceChangedError();
    if (actual.hex === expected) {
      try {
        await this.cache.put(descriptor, await this.protection.encryptStringAsync(identity));
      } catch { /* Disposable only; no change to project publication. */ }
      if (JSON.stringify(await this.witness(file)) !== stamp) throw new SelectedSourceChangedError();
    }
    return actual.hex;
  }
}
