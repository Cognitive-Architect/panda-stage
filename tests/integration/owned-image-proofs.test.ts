import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { HashService } from '../../src/main/services/HashService';
import { OwnedImageProofs } from '../../src/main/services/owned-image-proofs';

it('requires the same protected local image witness after restart and rechecks only changed copies', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'image-proof-')));
  try {
    const file = path.join(root, 'a.png');
    const hashes = new HashService();
    const calls = vi.spyOn(hashes, 'hashFile');
    const expected = hashes.hashBytes(Buffer.from('abcd')).hex;
    const owner = crypto.randomUUID();
    let version: string | undefined = 'journal-1';
    const create = () => new OwnedImageProofs(new ProductionCacheManager({
      rootDir: path.join(root, 'cache'), allowTempDirForTests: true,
    }), {
      isEncryptionAvailable: () => true,
      encryptStringAsync: async value => Buffer.from(value),
      decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
    }, async () => version);
    await writeFile(file, 'abcd');
    expect(await create().verify(owner, file, expected, hashes, false)).toBe(expected);
    expect(await create().verify(owner, file, expected, hashes, true)).toBe(expected);
    expect(calls).toHaveBeenCalledTimes(1);
    version = 'journal-2';
    await create().verify(owner, file, expected, hashes, true);
    await create().verify(crypto.randomUUID(), file, expected, hashes, true);
    expect(calls).toHaveBeenCalledTimes(3);
    await writeFile(file, 'efgh');
    expect(await create().verify(owner, file, expected, hashes, true)).not.toBe(expected);
    version = undefined;
    await create().verify(owner, file, expected, hashes, true);
    expect(calls).toHaveBeenCalledTimes(5);
  } finally { await rm(root, { recursive: true, force: true }); }
});
