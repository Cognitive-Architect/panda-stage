import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { matchesSelectedSource, SelectedSourceChangedError, selectedSourceVersion, splitSelectedSourceVersion } from './selected-source-version';

export interface FileHash {
  algorithm: 'sha256';
  hex: string;
  bytes: number;
}

export class HashService {
  hashBytes(bytes: Uint8Array): FileHash {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return {
      algorithm: 'sha256',
      hex: createHash('sha256').update(buffer).digest('hex'),
      bytes: buffer.byteLength,
    };
  }

  async hashFile(
    filePath: string,
    signal?: AbortSignal,
    expectedSourceVersion?: string,
  ): Promise<FileHash> {
    if (expectedSourceVersion && !(await matchesSelectedSource(filePath, expectedSourceVersion))) {
      throw new SelectedSourceChangedError();
    }
    const expected = expectedSourceVersion ? splitSelectedSourceVersion(expectedSourceVersion) : undefined;
    const selected = expectedSourceVersion ? await open(filePath, 'r') : null;
    try {
      const before = await selected?.stat({ bigint: true });
      if (before && selectedSourceVersion(before) !== expected?.metadata) throw new SelectedSourceChangedError();
      // A small selected PNG fits in one read. Use a positional read so a
      // short read can fall back to the stream without losing its prefix.
      let result: FileHash | undefined;
      if (selected && before && before.size > 0n && before.size <= 512n * 1024n && /\.png$/iu.test(filePath)) {
        signal?.throwIfAborted();
        const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
        const { bytesRead } = await selected.read(buffer, 0, buffer.length, 0);
        signal?.throwIfAborted();
        if (bytesRead === buffer.length) throw new SelectedSourceChangedError();
        if (bytesRead === buffer.length - 1) result = this.hashBytes(buffer.subarray(0, bytesRead));
      }
      result ??= await hashStream(selected ? selected.createReadStream({ autoClose: false, signal }) : createReadStream(filePath, { signal }));
      if (selected && expectedSourceVersion &&
          (selectedSourceVersion(await selected.stat({ bigint: true })) !== expected?.metadata ||
            !(await matchesSelectedSource(filePath, expectedSourceVersion)))) {
        throw new SelectedSourceChangedError();
      }
      if (expected?.digest && result.hex !== expected.digest) throw new SelectedSourceChangedError();
      return result;
    } finally { await selected?.close(); }
  }
}

async function hashStream(stream: ReturnType<typeof createReadStream>): Promise<FileHash> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buffer);
    bytes += buffer.length;
  }
  return {
    algorithm: 'sha256',
    hex: hash.digest('hex'),
    bytes,
  };
}
