import { promisify } from 'node:util';
import { deflateRaw, inflateRawSync } from 'node:zlib';
import { FLA_STATIC_SNAPSHOT_LIMITS } from '../../shared/fla-static-snapshot-api';

const compress = promisify(deflateRaw);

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
