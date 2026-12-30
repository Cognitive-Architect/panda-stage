import { prepareSupplementArtwork } from './supplement-artwork';
import { randomUUID, createHash } from 'node:crypto';
import type { SupplementPlacement } from '../../domain/models/supplement';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import type { ImageAsset } from '../../domain/models/asset';
import { assertRecolorSource, readImageSourceEvidence, recordPartSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { resolveSupplementScope, resolveSupplementStock, supplementParts } from '../../domain/services/SupplementScope';
import { attachSupplementReceipt, placeSupplement } from '../../domain/services/SupplementPlacement';
import type { GenesisVisualPlanRequest } from '../../shared/genesis-visual-api';
import type { SupplementPiece } from '../../shared/part-supplement-api';
import { encodeRgbaToPngBuffer } from './autorig/RgbaImageCodec';
import { readLocalPropPng } from './local-prop-raster';
import { decodeSupplement, pasteSupplement, readSupplement, stageSupplement, supplementDirectory } from './supplement-candidates';
import { reviewSupplement } from './supplement-materials';

async function preparePiece(request: GenesisVisualPlanRequest, piece: SupplementPiece,
  userData: string | undefined, assertLive: () => void) {
  const { brief, input } = piece, { target } = brief;
  if (target.kind === 'new' && brief.purpose !== 'prop' || target.kind === 'backdrop' && brief.purpose !== 'floor')
    throw new Error('请选择无底图新道具或原位地面缺口。');
  const { target: original } = resolveSupplementScope(request.project, brief);
  const { review, pins } = await reviewSupplement(request, brief);
  if (review.reviewId !== piece.reviewId) throw new Error('图文或权限已变化，请先核对当前版本。');
  if (!piece.useConfirmed || review.images.some(image => image.use !== 'allowed'))
    throw new Error('请确认新图使用权，并在来源处登记原图和参考图的本工程使用许可。');
  if (original) assertRecolorSource(request.project, original);
  if (target.kind === 'part' && piece.includesProp) throw new Error('手型中夹带道具，请先分离碗或其他道具再试装。');
  assertLive();
  const directory = supplementDirectory(userData, request);
  const restored = input.kind === 'candidate' ? await readSupplement(directory, input.id) : undefined;
  if (restored) {
    const prior = restored.candidate.brief;
    const old = prior.target;
    for (const ref of [...prior.references, ...(old.kind !== 'new' ? [old] : [])]) {
      const image = request.project.assets.find((row): row is ImageAsset =>
        row.kind === 'image' && row.id === ref.assetId && row.sha256 === ref.sha256);
      if (!image || readImageSourceEvidence(request.project,image.id,'project-use').status !== 'allowed')
        throw new Error('原稿或参考图的版本、工程使用许可已变化，请先核对来历。');
      assertRecolorSource(request.project,image);
    }
    if (prior.shotId !== brief.shotId || old.kind !== target.kind ||
        (old.kind === 'part' && target.kind === 'part' && (old.characterId !== target.characterId ||
          old.partId !== target.partId || old.layerId !== target.layerId)) ||
        (old.kind === 'backdrop' && target.kind === 'backdrop' && (old.layerId !== target.layerId || old.propLayerId !== target.propLayerId)) ||
        (target.kind !== 'part' && prior.purpose !== brief.purpose))
      throw new Error('请选择本镜头、同一出场和部件的候选。');
    if (old.kind !== 'new' && target.kind !== 'new' && restored.candidate.layout === 'padded' &&
        stableReceiptJson(old.crop) !== stableReceiptJson(target.crop))
      throw new Error('加边稿的原裁片与当前选区不同，请恢复原范围或导入原图尺寸的 PNG。');
    if (restored.candidate.reviewId !== piece.reviewId && !(input.kind === 'candidate' && input.adapt))
      throw new Error('这是旧版候选，请先选择适配新版。');
  }
  const stockSource = input.kind === 'stock' ? {assetId:input.assetId,sha256:input.sha256} : restored?.candidate.stockSource;
  if (stockSource && target.kind !== 'part') throw new Error('库存补件只用于明确的原生部件槽。');
  const stock = stockSource && resolveSupplementStock(request.project,original,stockSource);
  const stockPixels = stock && await readLocalPropPng(request.projectRoot,stock,pin=>pins.push(pin));
  const stockBytes = stockPixels && encodeRgbaToPngBuffer(stockPixels);
  if (stockBytes && restored && !restored.bytes.equals(stockBytes)) throw new Error('库存临时稿与固定原画不一致。');
  const layout = input.kind === 'import' ? input.layout : input.kind === 'stock' ? 'native' : restored!.candidate.layout;
  const bytes = input.kind === 'import' ? Buffer.from(input.png, 'base64')
    : input.kind === 'stock' && stockBytes ? stockBytes : restored!.bytes;
  const patch = decodeSupplement(bytes, layout === 'native' ? original : { width: 1024, height: 1024 }, brief.purpose !== 'floor');
  const source = original && await readLocalPropPng(request.projectRoot, original, pin => pins.push(pin));
  const check = () => {
    assertLive();
    if (!pins.every(pin => pin.stillCurrent())) throw new Error('补件依据已变，请重新核对。');
  };
  check();
  const candidate = restored?.candidate ?? await stageSupplement(directory, { brief, reviewId: piece.reviewId,
    layout, origin: input.kind === 'import' ? input.origin : 'stock', ...(stockSource ? {stockSource} : {}) }, bytes, check);
  if (target.kind === 'part' && source)
    return { kind:'part' as const, candidate, piece, target, patch, source, layout, pins, check };
  return { kind:'art' as const, candidate, piece, patch, source, layout, pins, check };
}

type Row = Extract<Awaited<ReturnType<typeof preparePiece>>,{kind:'part'}>;

/** Phase boundaries partition time. Only simultaneous pieces in the same
 * slot share a raster. Every phase starts again from the original pixels. */
export async function prepareSupplementTrial(request: GenesisVisualPlanRequest, pieces: SupplementPiece[], token: string,
  userData: string | undefined, assertLive: () => void) {
  const { shotId } = request.edit;
  if (pieces.length === 1 && pieces[0]!.brief.target.kind !== 'part') {
    const item = await preparePiece(request,pieces[0]!,userData,assertLive);
    return prepareSupplementArtwork(request,token,item);
  }
  if (pieces.some(row => row.brief.target.kind !== 'part')) throw new Error('请单独试摆道具或地面补片。');
  const rows: Row[] = [];
  let pixels = 0;
  for (const piece of pieces) {
    const { target } = resolveSupplementScope(request.project, piece.brief);
    if (!target || (pixels += target.width * target.height) > 16_777_216)
      throw new Error('请将大尺寸稿件分段试装。');
    const row = await preparePiece(request, piece, userData, assertLive);
    if (row.kind !== 'part') throw new Error('请选择原生手型或服饰分件。');
    rows.push(row);
  }
  const { layerId, characterId } = rows[0]!.target;
  if (rows.some(row => row.target.layerId !== layerId || row.target.characterId !== characterId))
    throw new Error('请只拼装本次出场的部件。');
  const boundaries = [...new Set(pieces.flatMap(piece => [piece.brief.first, piece.brief.last + 1]))].sort((a,b) => a-b);
  const slots: SupplementPlacement['slots'] = [];
  const edit = request.edit;
  const previous = edit.kind === 'supplement-withdraw'
    ? request.project.supplementPlacements?.find(row => row.id === edit.placementId) : undefined;
  const reused = new Map<string, ImageAsset>();
  const staged: { image: ImageAsset; bytes: Uint8Array }[] = [];
  const baked = new Map<string, ImageAsset>();
  let project = request.project;
  for (const [index, first] of boundaries.slice(0,-1).entries()) {
    const last = boundaries[index + 1]! - 1;
    const active = rows.filter(({ piece }) => piece.brief.first <= first && piece.brief.last >= last);
    if (!active.length) continue;
    const skinId = index === 0 ? token : randomUUID();
    const { parts } = supplementParts(request.project, shotId, layerId, first);
    const placements = [...new Set(active.map(row => row.target.partId))].map(partId => {
      const inputs = active.filter(row => row.target.partId === partId);
      const { source, target } = inputs[0]!;
      const key = inputs.map(row => rows.indexOf(row)).join(',');
      let image = baked.get(key);
      if (!image) {
        const protectedBoxes = inputs.flatMap(row => row.piece.brief.protect);
        let combined = source;
        for (const row of inputs) combined = pasteSupplement(combined, row.patch, row.layout, row.target.crop, protectedBoxes, row.piece);
        if (Buffer.from(combined.data.buffer).equals(Buffer.from(source.data.buffer))) throw new Error('拼装结果与原件相同。');
        // Transparent padding alone is insufficient. Check the restored slot.
        let edge = false, visible = false;
        for (let i=3; i<combined.data.length && !(edge && visible); i+=4) {
          edge ||= combined.data[i]! < 255;
          visible ||= combined.data[i]! > 0;
        }
        if (!edge || !visible) throw new Error('回贴后的部件需要保留实际透明边缘和可见图像。');
        const bytes = encodeRgbaToPngBuffer(combined);
        const id = randomUUID();
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        // Removing a finger must not duplicate an untouched cuff or a later hand.
        const old = previous?.slots.find(slot => slot.partId === partId && slot.sha256 === sha256);
        if (old) {
          image = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === old.assetId && row.sha256 === sha256);
          if (!image || readImageSourceEvidence(project, image.id, 'project-use').status !== 'allowed')
            throw new Error('保留部件的工程许可已变，请先核对来源。');
          reused.set(image.id, image);
        } else {
          image = { kind: 'image', id, name: '补件 · F' + first + '–' + last,
            relativePath: 'assets/supplement-' + id + '.png', sha256,
            mimeType: 'image/png', width: source.width, height: source.height, usage: 'character', keywords: [] };
          staged.push({ image, bytes });
          project = { ...project, assets: [...project.assets, image] };
        }
        // A retained slot can keep the exact asset identity after a partial
        // withdrawal. Re-evaluate restrictions even when no new bytes are made.
        if (inputs.some(row => row.candidate.stockSource &&
          readImageSourceEvidence(request.project,row.candidate.stockSource.assetId,'external-distribution').status === 'restricted') &&
          readImageSourceEvidence(project,image.id,'external-distribution').status !== 'restricted')
          project = recordPartSourceEvidence(project,image.id,sha256,{use:'external-distribution',decision:'restricted',basis:'包含限制外发的库存部件'});
        baked.set(key, image);
      }
      const { instance } = parts.find(slot => slot.part.partId === partId)!;
      slots.push({ skinId: instance ? null : skinId, partId, assetId: image.id, sha256: image.sha256! });
      return { target, image, instance };
    });
    project = placeSupplement(project, shotId, first, last, placements, skinId);
  }
  for (const asset of reused.values()) await readLocalPropPng(request.projectRoot, asset, pin => rows[0]!.pins.push(pin));
  for (const row of rows) row.check();
  const sources = rows.map(({ candidate, piece }) => ({ candidate, applied: piece.brief, feather: piece.feather, dx: piece.dx, dy: piece.dy }));
  project = attachSupplementReceipt(request.project, project, { id: token, shotId, layerId, characterId, sources, slots });
  return { project, layerId, candidates: rows.map(row => row.candidate), staged, pins: rows.flatMap(row => row.pins) };
}

export async function remainingSupplementPieces(request: GenesisVisualPlanRequest, placement: SupplementPlacement, omit: number) {
  if (!placement.sources[omit] || placement.sources.length < 2) throw new Error('请选择仍在使用的一个分区。');
  const pieces: SupplementPiece[] = [];
  for (const [index, source] of placement.sources.entries()) {
    if (index === omit) continue;
    const { applied: brief, candidate, dx, dy, feather } = source;
    const { review } = await reviewSupplement(request, brief);
    pieces.push({ brief, reviewId: review.reviewId, feather, dx, dy,
      input: { kind: 'candidate', id: candidate.id, adapt: true }, useConfirmed: true, includesProp: false });
  }
  return pieces;
}
