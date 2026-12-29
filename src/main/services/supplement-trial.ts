import { randomUUID, createHash } from 'node:crypto';
import type { ImageAsset } from '../../domain/models/asset';
import { assertRecolorSource } from '../../domain/services/PartSourceEvidenceService';
import { resolveSupplementScope } from '../../domain/services/SupplementScope';
import { attachSupplementReceipt, placeSupplement } from '../../domain/services/SupplementPlacement';
import type { GenesisVisualPlanRequest } from '../../shared/genesis-visual-api';
import type { SupplementPiece } from '../../shared/part-supplement-api';
import { encodeRgbaToPngBuffer } from './autorig/RgbaImageCodec';
import { readLocalPropPng } from './local-prop-raster';
import { decodeSupplement, pasteSupplement, readSupplement, stageSupplement, supplementDirectory } from './supplement-candidates';
import { reviewSupplement } from './supplement-materials';

export async function prepareSupplementTrial(request: GenesisVisualPlanRequest, piece: SupplementPiece, token: string,
  userData: string | undefined, assertLive: () => void) {
  const { brief, input } = piece, { target } = brief;
  if (target.kind !== 'part') throw new Error('请选择原生手型或服饰分件。');
  const { target: original } = resolveSupplementScope(request.project, brief);
  if (!original) throw new Error('请重新选择原件。');
  const { review, pins } = await reviewSupplement(request, brief);
  if (review.reviewId !== piece.reviewId) throw new Error('图文或权限已变化，请先核对当前版本。');
  if (!piece.useConfirmed || review.images.some(image => image.use !== 'allowed'))
    throw new Error('请确认新图使用权，并在来源处登记原图和参考图的本工程使用许可。');
  assertRecolorSource(request.project, original);
  if (piece.includesProp) throw new Error('手型中夹带道具，请先分离碗或其他道具再试装。');
  assertLive();
  const directory = supplementDirectory(userData, request);
  const restored = input.kind === 'candidate' ? await readSupplement(directory, input.id) : undefined;
  if (restored) {
    const old = restored.candidate.brief.target;
    if (old.kind !== 'part' || old.characterId !== target.characterId || old.partId !== target.partId ||
        old.layerId !== target.layerId || restored.candidate.brief.shotId !== brief.shotId)
      throw new Error('请选择本镜头、同一出场和部件的候选。');
    if (restored.candidate.reviewId !== piece.reviewId && !(input.kind === 'candidate' && input.adapt))
      throw new Error('这是旧版候选，请先选择适配新版。');
  }
  const layout = input.kind === 'import' ? input.layout : restored!.candidate.layout;
  const bytes = input.kind === 'import' ? Buffer.from(input.png, 'base64') : restored!.bytes;
  const patch = decodeSupplement(bytes, layout === 'native' ? original : { width: 1024, height: 1024 });
  const source = await readLocalPropPng(request.projectRoot, original, pin => pins.push(pin));
  const fitted = encodeRgbaToPngBuffer(pasteSupplement(source, patch, layout, target.crop, brief.protect, piece));
  const id = randomUUID();
  const image: ImageAsset = { kind: 'image', id, name: '补件 · F' + brief.first + '–' + brief.last,
    relativePath: 'assets/supplement-' + id + '.png', sha256: createHash('sha256').update(fitted).digest('hex'),
    mimeType: 'image/png', width: original.width, height: original.height, usage: 'character', keywords: [] };
  const draft = placeSupplement({ ...request.project, assets: [...request.project.assets, image] }, brief, image, token);
  const check = () => {
    assertLive();
    if (!pins.every(pin => pin.stillCurrent())) throw new Error('补件依据已变，请重新核对。');
  };
  check();
  const candidate = restored?.candidate ?? await stageSupplement(directory, { brief, reviewId: piece.reviewId,
    layout, origin: input.kind === 'import' ? input.origin : 'manual' }, bytes, check);
  check();
  draft.project = attachSupplementReceipt(request.project, draft.project, {
    id: token, shotId: brief.shotId, layerId: target.layerId, characterId: target.characterId,
    sources: [{ candidate, applied: brief, feather: piece.feather, dx: piece.dx, dy: piece.dy }],
    slots: [{ skinId: token, partId: target.partId, assetId: image.id, sha256: image.sha256! }],
  });
  return { draft, candidate, staged: [{ image, bytes: fitted }], pins };
}
