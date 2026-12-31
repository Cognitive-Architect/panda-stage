import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, unlinkSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CompositionCrop } from '../../domain/models/compositionCrop';
import { LOCAL_PROP_PIXEL_LIMIT } from '../../domain/services/LocalPropService';
import { assertCrop } from '../../domain/services/SupplementScope';
import type { GenesisVisualPlanRequest, SupplementShelfRequest, SupplementShelfResponse } from '../../shared/genesis-visual-api';
import { SupplementCandidateSchema, type SupplementCandidate, type SupplementPiece } from '../../shared/part-supplement-api';
import { decodePngBufferToRgba, type RgbaImageData } from './autorig/RgbaImageCodec';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';
import { validatePngEncodedImage } from './PngThumbnailValidator';
import { inCrop, projectPixel, supplementFit } from './supplement-materials';

const MAX_BYTES = 64 * 1024 * 1024;
const Stored = z.strictObject({ candidate: SupplementCandidateSchema, png: z.string() });
const limits = { label: '补件临时稿', maxBytes: Math.ceil(MAX_BYTES * 4 / 3) + 64 * 1024 };

export function supplementDirectory(userData: string | undefined, request: GenesisVisualPlanRequest | SupplementShelfRequest) {
  if (!userData) throw new Error('本机暂存不可用。');
  const key = createHash('sha256').update(JSON.stringify([realpathSync.native(request.projectRoot),
    request.project.id, 'edit' in request ? request.edit.shotId : request.shotId])).digest('hex');
  return path.join(userData, 'part-supplements', key);
}

export function decodeSupplement(bytes: Buffer, dimensions: { width: number; height: number } | undefined, requireAlpha = true) {
  const size = validatePngEncodedImage(bytes, { maxWidth: dimensions?.width ?? LOCAL_PROP_PIXEL_LIMIT, maxHeight: dimensions?.height ?? LOCAL_PROP_PIXEL_LIMIT,
    maxPixels: LOCAL_PROP_PIXEL_LIMIT, maxEncodedBytes: MAX_BYTES });
  if (!size || dimensions && (size.width !== dimensions.width || size.height !== dimensions.height))
    throw new Error(dimensions ? '请使用有效的 ' + dimensions.width + ' × ' + dimensions.height + ' PNG。' : '请导入有效的透明 PNG。');
  const image = decodePngBufferToRgba(bytes);
  let transparent = false, visible = false;
  for (let i = 3; i < image.data.length; i += 4) {
    const a = image.data[i]!;
    transparent ||= a < 255;
    visible ||= a > 0;
    if (!a) image.data.fill(0, i - 3, i);
  }
  if (!visible || requireAlpha && !transparent) throw new Error('请选择带有实际透明边缘的非空 PNG。');
  return image;
}

export async function stageSupplement(directory: string, source: Pick<SupplementCandidate, 'brief'|'reviewId'|'layout'|'origin'|'operationId'|'stockSource'>,
  bytes: Buffer, beforePublish?: () => void) {
  const candidate = SupplementCandidateSchema.parse({ ...source, id: randomUUID(), createdAt: new Date().toISOString(),
    sha256: createHash('sha256').update(bytes).digest('hex') });
  const targetPath = path.join(directory, candidate.id + '.json');
  try {
    await writeDurableJsonFile({ candidate, png: bytes.toString('base64') }, { ...limits, targetPath,
      temporaryPath: targetPath + '.tmp', beforePublish, replaceExisting: false });
  } catch { throw new Error('临时稿未保存，请检查工程版本和本机可用空间。'); }
  return candidate;
}

export async function readSupplement(directory: string, id: string) {
  const row = await readBoundedJsonFile(path.join(directory, z.uuid().parse(id) + '.json'), limits.maxBytes, Stored, limits.label);
  if (!row || row.candidate.id !== id) throw new Error('临时稿已清理或不可用。');
  const bytes = Buffer.from(row.png, 'base64');
  if (createHash('sha256').update(bytes).digest('hex') !== row.candidate.sha256) throw new Error('临时稿已变化，请重新导入。');
  return { candidate: row.candidate, bytes };
}

function edgeDistance(x: number, y: number, crop: CompositionCrop, protectedRects: CompositionCrop[]) {
  let distance = Math.min(x - crop.x + 1, y - crop.y + 1, crop.x + crop.width - x, crop.y + crop.height - y);
  for (const box of protectedRects) distance = Math.min(distance,
    Math.max(box.x - x, box.y - y, x - box.x - box.width + 1, y - box.y - box.height + 1));
  return distance;
}

/** Only the authorized original pixel grid decides where any output may be used. */
export function pasteSupplement(original: RgbaImageData, patch: RgbaImageData, layout: SupplementCandidate['layout'],
  crop: CompositionCrop, protect: CompositionCrop[], adjust: Pick<SupplementPiece,'feather'|'dx'|'dy'>) {
  assertCrop(original, crop);
  const { content, size } = supplementFit(crop);
  const padded = layout === 'padded';
  if (patch.width !== (padded ? size : original.width) || patch.height !== (padded ? size : original.height))
    throw new Error('回图无法按原裁片复位。');
  const data = original.data.slice();
  let changed = false;
  for (let y = crop.y; y < crop.y + crop.height; ++y) for (let x = crop.x; x < crop.x + crop.width; ++x) {
    if (protect.some(box => inCrop(x, y, box))) continue;
    const px = x - adjust.dx, py = y - adjust.dy;
    if (!inCrop(px, py, crop)) continue;
    const u = padded ? content.x + projectPixel(px - crop.x, crop.width, content.width) : px;
    const v = padded ? content.y + projectPixel(py - crop.y, crop.height, content.height) : py;
    const a = (y * original.width + x) * 4, b = (v * patch.width + u) * 4;
    const blend = adjust.feather ? Math.min(1, edgeDistance(x, y, crop, protect) / (adjust.feather + 1)) : 1;
    if (blend === 1) data.set(patch.data.subarray(b,b + 4), a);
    else {
      const oldAlpha = original.data[a + 3]! * (1 - blend), newAlpha = patch.data[b + 3]! * blend;
      const alpha = oldAlpha + newAlpha;
      data[a + 3] = alpha;
      for (let i = 0; i < 3; ++i) data[a + i] = alpha ?
        (oldAlpha * original.data[a + i]! + newAlpha * patch.data[b + i]!) / alpha : 0;
    }
    if (!changed) for (let i = 0; i < 4; ++i) if (data[a + i] !== original.data[a + i]) changed = true;
  }
  if (!changed) throw new Error('选区与原件相同，没有需要采用的改动。');
  return { ...original, data };
}

export async function manageSupplementShelf(userData: string | undefined, request: SupplementShelfRequest,
  assertLive: () => void, inUse: (id: string) => boolean): Promise<SupplementShelfResponse> {
  const { action, shotId } = request;
  assertLive();
  if (!request.project.shots.some(shot => shot.id === shotId)) throw new Error('镜头已不存在。');
  const directory = supplementDirectory(userData, request);
  if (action.kind === 'order') throw new Error('请从授权任务入口继续。');
  if (action.kind !== 'list') {
    const { candidate, bytes } = await readSupplement(directory, action.id);
    if (candidate.brief.shotId !== shotId) throw new Error('临时稿来自另一镜头。');
    assertLive();
    if (action.kind === 'inspect') return { ok: true, candidates: [candidate], png: bytes.toString('base64') };
    if (candidate.sha256 !== action.sha256 || inUse(candidate.id)) throw new Error('此版本仍被引用或已变化，已保留临时稿。');
    // The immutable ID and version were confirmed. Never remove a directory or source asset.
    unlinkSync(path.join(directory, candidate.id + '.json'));
    return { ok: true, candidates: [] };
  }
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const candidates: SupplementCandidate[] = [];
  let skipped = 0;
  for (const file of files) {
    if (!file.endsWith('.json') || !z.uuid().safeParse(file.slice(0, -5)).success) continue;
    try {
      const row = await readSupplement(directory, file.slice(0, -5));
      if (row.candidate.brief.shotId === shotId) candidates.push(row.candidate);
    } catch { ++skipped; }
  }
  assertLive();
  return { ok: true, candidates: candidates.sort((a,b) => b.createdAt.localeCompare(a.createdAt)), skipped };
}
