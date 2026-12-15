import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { matchesSelectedSource, SelectedSourceChangedError, selectedSourceVersion } from './selected-source-version';

export interface FileHash {
  algorithm: 'sha256';
  hex: string;
  bytes: number;
}

export class HashService {
  hashBytes(bytes: Uint8Array): FileHash {
    const buffer = Buffer.from(bytes);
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
    const selected = expectedSourceVersion ? await open(filePath, 'r') : null;
    try {
      if (selected && selectedSourceVersion(await selected.stat({ bigint: true })) !== expectedSourceVersion) {
        throw new SelectedSourceChangedError();
      }
      const stream = selected ? selected.createReadStream({ autoClose: false, signal }) : createReadStream(filePath, { signal });
      const result = await this.hashStream(stream);
      if (selected && expectedSourceVersion &&
          (selectedSourceVersion(await selected.stat({ bigint: true })) !== expectedSourceVersion ||
            !(await matchesSelectedSource(filePath, expectedSourceVersion)))) {
        throw new SelectedSourceChangedError();
      }
      return result;
    } finally { await selected?.close(); }
  }

  private async hashStream(stream: ReturnType<typeof createReadStream>): Promise<FileHash> {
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
}
