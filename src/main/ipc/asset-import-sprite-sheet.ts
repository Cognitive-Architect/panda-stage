import { hash } from 'node:crypto';
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AssetImportCandidate } from '../../shared/asset-import-api';
import type { ImageSequenceImport, SpriteCell } from '../../shared/library-image-sequence-api';
import { MAX_IMAGE_PIXELS } from '../services/AssetMetadataService';
import { selectedSourceVersion, withSelectedSourceDigest } from '../services/selected-source-version';
import { decodeRgbaPng, encodeRgbaPng, type RgbaImage } from '../services/sprite-sheet-atlas';
import { prepareFrameSequence } from './asset-import-image-sequence';
import { readLibraryArtwork } from './desktop-automation-library';
import { spriteGridCells } from './library-image-sequences';

function crop(image: RgbaImage, cell: SpriteCell) {
  const { x, y, width, height } = cell;
  const data = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((y + row) * image.width + x) * 4;
    data.set(image.data.subarray(start, start + width * 4), row * width * 4);
  }
  return encodeRgbaPng({ width, height, data });
}

async function decodeSheet(bytes: Buffer) {
  if (bytes.length < 33 || !bytes.subarray(0, 16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))) {
    throw Error('请选择 PNG 图集。');
  }
  const pixels = bytes.readUInt32BE(16) * bytes.readUInt32BE(20);
  if (!pixels || pixels > MAX_IMAGE_PIXELS) throw Error('图集尺寸过大，请先裁切。');
  // Chromium handles palette, interlaced and colour-key PNGs that the RGBA atlas codec does not produce.
  if (process.versions.electron && (bytes[24] !== 8 || bytes[25] !== 6 || bytes[28] !== 0)) {
    const { nativeImage } = await import('electron');
    const png = nativeImage.createFromBuffer(bytes);
    if (!png.isEmpty()) return decodeRgbaPng(png.toPNG(), MAX_IMAGE_PIXELS);
  }
  return decodeRgbaPng(bytes, MAX_IMAGE_PIXELS);
}

/** Only the selected cells become files. The existing sequence transaction owns project save, reuse and undo. */
export async function withSpriteSheet<T>(root: string, request: ImageSequenceImport, openInstanceId: number,
  commit: (sequence: ReturnType<typeof prepareFrameSequence>) => Promise<T>) {
  const { frames, sheet } = request;
  const { relativePath, sourceVersion } = frames[0]!;
  if (!sheet || frames.some(f => f.relativePath !== relativePath || f.sourceVersion !== sourceVersion)) {
    throw Error('请选择同一张图集中的帧。');
  }
  const { bytes } = await readLibraryArtwork({ root, relativePath, expectedSource: sourceVersion },
    new AbortController().signal, 'png');
  const image = await decodeSheet(bytes);
  const grid = spriteGridCells(sheet, image.width, image.height);
  const cells = frames.map(frame => grid.cell(frame.number));
  const prefix = path.posix.parse(relativePath).name;
  const candidates: AssetImportCandidate[] = [];
  const imageHashes = new Set<string>();
  const cache = new Map<number, AssetImportCandidate>();
  // Windows TEMP may be a short path. Match the importer’s canonical source path.
  const output = await mkdtemp(path.join(await realpath(tmpdir()), 'panda-sprite-frames-'));
  try {
    for (const [i, frame] of frames.entries()) {
      let candidate = cache.get(frame.number);
      if (!candidate) {
        const png = crop(image, cells[i]!);
        const sourcePath = path.join(output, prefix.slice(0, 72) + ' · ' + String(frame.number).padStart(3, '0') + '.png');
        await writeFile(sourcePath, png);
        const digest = hash('sha256', png);
        const version = selectedSourceVersion(await lstat(sourcePath, { bigint: true }));
        candidate = { sourcePath, declaredMimeType: 'image/png', expectedSourceVersion: withSelectedSourceDigest(version, digest) };
        imageHashes.add(digest);
        cache.set(frame.number, candidate);
      }
      candidates.push(candidate);
    }
    return await commit(prepareFrameSequence(candidates, imageHashes, openInstanceId, {
      ...request, kind: 'images', prefix,
      frames: frames.map((frame, i) => ({ ...frame, relativePath: path.basename(candidates[i]!.sourcePath) })),
    }));
  } finally {
    await rm(output, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}
