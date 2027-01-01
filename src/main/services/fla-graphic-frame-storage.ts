import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { deflateRaw, inflateRawSync } from 'node:zlib';
import { FLA_STATIC_SNAPSHOT_LIMITS } from '../../shared/fla-static-snapshot-api';

const compress = promisify(deflateRaw);

// Only for the snapshot builder's self-contained output. The frame number
// appears in its description and in generated gradient ids. Number those
// ids by first use, keeping the actual definitions and reference graph.
export function graphicRasterKey(svg: string): string {
  const ids = new Map<string, number>();
  const image = svg.replace(/<desc>kind=graphic frame=\d+ /u, '<desc>kind=graphic ')
    .replace(/(id="|url\(#)(fla-(?:linear|radial)-[0-9a-f]{64})(?=[")])/gu,
      (_, prefix: string, id: string) => {
        if (!ids.has(id)) ids.set(id, ids.size);
        return prefix + 'gradient-' + ids.get(id);
      });
  return createHash('sha256').update(image).digest('hex');
}

function compressedDrawing(packed: Buffer, originalSize: number) {
  // Capture only the packed bytes. Validation and file creation read one
  // drawing at a time, using the unmodified SVG for both digest and output.
  return {
    storedBytes: packed.byteLength,
    read: () => inflateRawSync(packed, { maxOutputLength: originalSize }).toString('utf8'),
  };
}

export async function retainGraphicDrawing(bytes: Buffer, frameCount: number) {
  if (bytes.byteLength * frameCount > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
    const packed = await compress(bytes, { level: 1 });
    if (packed.byteLength < bytes.byteLength) return compressedDrawing(packed, bytes.byteLength);
  }
  return { storedBytes: bytes.byteLength, read: () => bytes.toString('utf8') };
}
