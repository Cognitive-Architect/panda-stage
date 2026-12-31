import { open } from 'node:fs/promises';
import { selectedSourceVersion } from './selected-source-version';

export type AnimatedImageKind = 'webp' | 'apng';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const hints = new Map<string, AnimatedImageKind | null>();

/** Read the container headers only. Skip colour profiles and other metadata by their declared sizes. */
export async function animatedImageKind(file: string, extension: string, version: string): Promise<AnimatedImageKind | null> {
  if (!['png', 'apng', 'webp', 'jpg', 'jpeg'].includes(extension)) return null;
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
      const webp = extension === 'webp' || (extension !== 'apng' &&
        bytesRead >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP');
      if (webp) {
        if (bytesRead < 30 || header.toString('ascii', 0, 4) !== 'RIFF' ||
          header.toString('ascii', 8, 16) !== 'WEBPVP8X' || header.readUInt32LE(16) !== 10 ||
          !(header[20]! & 2)) return null;
      } else if (!['png', 'apng'].includes(extension) || bytesRead < 33 || !header.subarray(0, 8).equals(pngSignature) ||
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

/** Netscape stores repetitions after the initial pass. Zero is unlimited. */
export function gifPlayCount(bytes: Buffer): number | undefined {
  if (bytes.length < 13 || !['GIF89a', 'GIF87a'].includes(bytes.toString('latin1', 0, 6))) return;
  const flags = bytes[10]!;
  let offset = 13 + (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  while (offset < bytes.length) {
    const marker = bytes[offset++];
    if (marker === 0x2c) return 1; // First image with no loop extension.
    if (marker !== 0x21) return;
    const label = bytes[offset++];
    if (label === 0xff && bytes[offset] === 11 && offset + 17 <= bytes.length &&
        ['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(bytes.toString('latin1', offset + 1, offset + 12)) &&
        bytes[offset + 12] === 3 && bytes[offset + 13] === 1 && bytes[offset + 16] === 0) {
      const repeats = bytes.readUInt16LE(offset + 14);
      return repeats === 0 ? 0 : repeats + 1;
    }
    // Skip entire sub-blocks. A comment or compressed picture may contain the same bytes.
    while (offset < bytes.length && bytes[offset]) offset += 1 + bytes[offset]!;
    offset++;
  }
  return undefined;
}

export async function readGifPlayCount(file: string) {
  const input = await open(file, 'r');
  try {
    const header = Buffer.alloc(64 * 1024);
    const { bytesRead } = await input.read(header, 0, header.length, 0);
    return gifPlayCount(header.subarray(0, bytesRead));
  } finally { await input.close(); }
}
