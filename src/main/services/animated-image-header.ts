import { open } from 'node:fs/promises';
import { selectedSourceVersion } from './selected-source-version';

export type AnimatedImageKind = 'webp' | 'apng';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const hints = new Map<string, AnimatedImageKind | null>();

/** Read the container headers only. Skip colour profiles and other metadata by their declared sizes. */
export async function animatedImageKind(file: string, extension: string, version: string): Promise<AnimatedImageKind | null> {
  if (extension !== 'png' && extension !== 'apng' && extension !== 'webp') return null;
  const key = file + '\0' + version;
  const existing = hints.get(key);
  if (existing !== undefined) return existing;
  const input = await open(file, 'r');
  try {
    const stat = await input.stat({ bigint: true });
    if (!stat.isFile() || selectedSourceVersion(stat) !== version) throw Error('图片已变化，请刷新列表。');
    const size = Number(stat.size);
    const header = Buffer.alloc(256);
    const { bytesRead } = await input.read(header, 0, header.length, 0);
    const read = async (offset: number) => {
      if (offset + 16 <= bytesRead) return header.subarray(offset, offset + 16);
      const bytes = Buffer.alloc(16);
      return (await input.read(bytes, 0, bytes.length, offset)).bytesRead === 16 ? bytes : undefined;
    };
    const check = async (): Promise<AnimatedImageKind | null> => {
      const webp = extension === 'webp';
      if (webp) {
        if (bytesRead < 30 || header.toString('ascii', 0, 4) !== 'RIFF' ||
          header.toString('ascii', 8, 16) !== 'WEBPVP8X' || header.readUInt32LE(16) !== 10 ||
          !(header[20]! & 2)) return null;
      } else if (bytesRead < 33 || !header.subarray(0, 8).equals(pngSignature) ||
          header.readUInt32BE(8) !== 13 || header.toString('ascii', 12, 16) !== 'IHDR') return null;
      let offset = webp ? 30 : 33;
      // Stop at the first pixel chunk. Never search compressed data for strings.
      // A corrupt chunk table must not turn a listing into millions of tiny reads.
      for (let count = 0; count < 256 && offset + 16 <= size; count++) {
        const chunk = await read(offset);
        if (!chunk) break;
        if (webp) {
          const type = chunk.toString('ascii', 0, 4);
          const length = chunk.readUInt32LE(4);
          if (type === 'ANIM') return length === 6 ? 'webp' : null;
          if (type === 'VP8 ' || type === 'VP8L' || type === 'ANMF') break;
          offset += 8 + length + (length % 2);
        } else {
          const length = chunk.readUInt32BE(0);
          const type = chunk.toString('ascii', 4, 8);
          if (type === 'acTL') return length === 8 && chunk.readUInt32BE(8) > 0 && offset + 20 <= size ? 'apng' : null;
          if (type === 'IDAT' || type === 'IEND') break;
          offset += 12 + length;
        }
      }
      return null;
    };
    const kind = await check();
    if (hints.size >= 8192) hints.delete(hints.keys().next().value!);
    hints.set(key, kind);
    return kind;
  } finally { await input.close(); }
}
