import { stableReceiptJson } from '../../../domain/scene/stable-receipt-json';
import { ProjectSchema } from '../../../domain/models/project';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getLayerImageData, initializeCanvas, readPsd, type Layer as PsdLayer } from 'ag-psd';
import { applyAutoRigPlan, planPartAutoRig } from '../../../domain/services/AutoRigPartPlanService';
import { CharacterService } from '../../../domain/services/CharacterService';
import { LayerService } from '../../../domain/services/LayerService';
import { assertShotEditable } from '../../../domain/models/shotFinal';
import type { CharacterPart } from '../../../domain/models/character';
import type { Project } from '../../../domain/models/project';
import type { AssetImportCompletion, AssetImportRevisionSnapshot, AssetImportService } from '../AssetImportService';
import type { AutoRigJobService } from './AutoRigJobService';
import { selectedSourceVersion, splitSelectedSourceVersion } from '../selected-source-version';
import { encodeRgbaToPngBuffer } from './RgbaImageCodec';

const maxFileBytes = 32 * 1024 * 1024;
const maxPixels = 12_000_000;
const maxAxis = 4096;
initializeCanvas(() => { throw new Error('PSD adapter only decodes raw raster data, never embedded canvases.'); },
  (width, height) => {
    if (width < 0 || height < 0 || width > maxAxis || height > maxAxis || width * height > maxPixels) {
      throw new Error('PSD raster exceeds safe dimensions.');
    }
    return { width, height, colorSpace: 'srgb', data: new Uint8ClampedArray(width * height * 4) };
  });
type Cut = { name: string; groups: string[]; layerPath: number[]; left: number; top: number;
  width: number; height: number; data: Uint8ClampedArray };
type Omission = { name: string; reason: string };

function inspectRasterLayer(layer: PsdLayer) {
  return layer.mask || layer.realMask || layer.vectorMask || layer.clipping || layer.text || layer.adjustment ||
    layer.placedLayer || layer.vectorFill || layer.vectorStroke || layer.effects || layer.filterMask ||
    layer.blendMode && layer.blendMode !== 'normal' && !(layer.children && layer.blendMode === 'pass through') ||
    layer.fillOpacity !== undefined && layer.fillOpacity !== 1;
}

/** Thin read-only adapter. ag-psd owns structure and RGB/RLE decoding; reject
 * unknown authoring effects instead of calling unsupported content editable. */
export function decodePsdLayers(bytes: Buffer) {
  if (bytes.length < 26 || bytes.length > maxFileBytes || bytes.toString('ascii', 0, 4) !== '8BPS' ||
    bytes.readUInt16BE(4) !== 1 || bytes.readUInt16BE(22) !== 8 || bytes.readUInt16BE(24) !== 3 ||
    bytes.readUInt16BE(12) < 3 || bytes.readUInt16BE(12) > 4) {
    throw new Error('仅支持 32 MiB 内的 8 位 RGB 分层 PSD（非 PSB）。请保留原稿并另存栅格拆件 PSD。');
  }
  const height = bytes.readUInt32BE(14), width = bytes.readUInt32BE(18);
  if (!width || !height || width > maxAxis || height > maxAxis || width * height > maxPixels) {
    throw new Error('PSD 画布超出本次安全读取上限。');
  }
  const document = readPsd(bytes, { useRawData: true, useImageData: true, skipCompositeImageData: true,
    skipThumbnail: true, skipLinkedFilesData: true, imageResourcesWhitelist: [], totalMemoryLimit: maxPixels * 4 });
  const skipped: Omission[] = [], cuts: Cut[] = [];
  let totalPixels = 0, count = 0;
  function visit(layer: PsdLayer, layerPath: number[], groups: string[] = []) {
    if (++count > 160 || layerPath.length > 13) throw new Error('PSD 图层或组深度过多，请在原稿副本精简。');
    const name = (layer.name?.trim() || '未命名图层').slice(0, 64);
    if (layer.hidden || layer.opacity === 0) { skipped.push({ name, reason: '隐藏图层/组未导入' }); return; }
    if (inspectRasterLayer(layer) || layer.children && (layer.opacity ?? 1) !== 1) {
      skipped.push({ name, reason: '含蒙版、文字、智能对象、混合或效果；先在副本栅格化此层，未用合成图冒充拆件' });
      return;
    }
    if (layer.children) { layer.children.map((child, i) => ({ child, i })).reverse().forEach(({ child, i }) => visit(child, [...layerPath, i], [...groups, name])); return; }
    const left = layer.left ?? 0, top = layer.top ?? 0;
    const w = (layer.right ?? 0) - left, h = (layer.bottom ?? 0) - top;
    if (left < 0 || top < 0 || left + w > width || top + h > height || w <= 0 || h <= 0 ||
      !layer.rawData || layer.rawData.channels.some(channel => channel.compression !== 0 && channel.compression !== 1)) {
      skipped.push({ name, reason: '缺少边界内的原始/RLE 像素；ZIP 图层请另存或栅格化' }); return;
    }
    totalPixels += w * h;
    if (cuts.length >= 48 || totalPixels > maxPixels) throw new Error('PSD 拆件像素总量超出安全上限。');
    const pixels = getLayerImageData(layer);
    if (!pixels || pixels.width !== w || pixels.height !== h ||
      !(pixels.data instanceof Uint8Array || pixels.data instanceof Uint8ClampedArray) || pixels.data.length !== 4 * w * h) {
      skipped.push({ name, reason: '没有可用的 8 位 RGBA 拆件像素' }); return;
    }
    const rgba = new Uint8ClampedArray(pixels.data);
    let opaque = false;
    for (let i = 3; i < rgba.length; i += 4) {
      rgba[i] = Math.round(rgba[i]! * (layer.opacity ?? 1));
      opaque ||= rgba[i]! > 0;
    }
    if (!opaque) { skipped.push({ name, reason: '全透明图层没有可绑定部件' }); return; }
    cuts.push({ name, groups, layerPath, left, top, width: w, height: h, data: rgba });
  }
  // Photoshop and ag-psd list siblings top-first. Painter draws bottom-first.
  (document.children ?? []).map((layer, i) => ({ layer, i })).reverse().forEach(({ layer, i }) => visit(layer, [i]));
  if (!cuts.length) throw new Error('没有可安全导入的可见栅格拆件；没有导入合成图，也没有改动原稿。');
  return { cuts, skipped, width, height };
}

function cutCenter(cuts: Cut[]) {
  return {
    x: (Math.min(...cuts.map(cut => cut.left)) + Math.max(...cuts.map(cut => cut.left + cut.width))) / 2,
    y: (Math.min(...cuts.map(cut => cut.top)) + Math.max(...cuts.map(cut => cut.top + cut.height))) / 2,
  };
}

export function readLayeredPsd(bytes: Buffer, layerPaths?: number[][]) {
  const decoded = decodePsdLayers(bytes);
  const full = cutCenter(decoded.cuts);
  if (layerPaths) {
    const wanted = new Set(layerPaths.map(indices => indices.join('/')));
    const selected = decoded.cuts.filter(cut => wanted.has(cut.layerPath.join('/')));
    if (!selected.length || selected.length !== wanted.size) throw Error('选中的 PSD 图层已变化或无法拆出，请重新选择。');
    decoded.cuts = selected;
  }
  // Center-anchored layers use their own source bounds. Offset just the new layer
  // so a subset occupies the same pixels as it would in a full PSD import.
  const center = cutCenter(decoded.cuts);
  return { ...decoded, offset: { x: center.x - full.x, y: center.y - full.y }, cuts: decoded.cuts.map(({ data, ...cut }) => ({
    ...cut, bytes: encodeRgbaToPngBuffer({ width: cut.width, height: cut.height, data }),
  })) };
}

export interface LayeredPsdImportInput {
  readonly sourcePath: string;
  readonly expectedSourceVersion?: string;
  readonly layerPaths?: number[][];
  readonly projectRoot: string;
  readonly project: Project;
  readonly shotId: string;
  readonly baseRevision: number;
  readonly openInstanceId: number;
  readonly operationId: string;
  readonly name: string;
}

export function assertPsdImportScope(input: Pick<LayeredPsdImportInput, 'projectRoot' | 'project' | 'shotId' | 'baseRevision' | 'openInstanceId'>,
  read: (root: string) => AssetImportRevisionSnapshot | null): void {
  const live = read(input.projectRoot);
  if (!live || live.openInstanceId !== input.openInstanceId || live.revision !== input.baseRevision ||
    live.project.id !== input.project.id || stableReceiptJson(ProjectSchema.parse(live.project)) !== stableReceiptJson(input.project)) {
    throw new Error('PSD 导入的工程或打开会话已变化，尚未读取原稿。');
  }
  assertShotEditable(live.project, input.shotId);
  if (!live.project.shots.some(row => row.id === input.shotId)) throw new Error('找不到目标镜头，尚未读取原稿。');
}

export type PsdImportReceipt = { characterId: string; layerId: string; matchedSlots: string[]; warnings: string[]; skinPartIds: string[]; omitted: Omission[] };

export async function readPsdFile(sourcePath: string, expectedVersion?: string, beforeRead?: () => void) {
  if (!path.isAbsolute(sourcePath) || path.extname(sourcePath).toLowerCase() !== '.psd') {
    throw new Error('需要明确选择本机的 .psd 文件。');
  }
  const selected = await lstat(sourcePath, { bigint: true });
  if (!selected.isFile()) throw new Error('请选择本机的普通 PSD 文件，不读取链接、设备或管道。');
  const version = selectedSourceVersion(selected);
  if (expectedVersion && version !== splitSelectedSourceVersion(expectedVersion).metadata) {
    throw Error('PSD 原稿已变化，请重新选择。');
  }
  beforeRead?.();
  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const status = await source.stat({ bigint: true });
    if (!status.isFile() || selectedSourceVersion(status) !== version || status.size < 26 || status.size > maxFileBytes) {
      throw new Error('PSD 文件发生变化或大小不受支持。');
    }
    const bytes = Buffer.alloc(Number(status.size));
    let cursor = 0;
    while (cursor < bytes.length) {
      const progress = await source.read(bytes, cursor, bytes.length - cursor, cursor);
      if (!progress.bytesRead) throw new Error('读取时图稿发生变化，请重试。');
      cursor += progress.bytesRead;
    }
    if (selectedSourceVersion(await source.stat({ bigint: true })) !== version) throw new Error('读取时图稿发生变化，请重试。');
    return bytes;
  } finally { await source.close(); }
}

export async function importLayeredPsd(input: LayeredPsdImportInput, assets: AssetImportService,
  settleRecoveredSave: AssetImportCompletion['settleRecoveredSave'],
  readScope: (root: string) => AssetImportRevisionSnapshot | null, autoRig?: Pick<AutoRigJobService, 'generateAndAttachBitmapSkin'>,
  lifecycle: { capture?: (receipt: PsdImportReceipt) => void; removeTemporary?: typeof rm } = {}) {
  assertPsdImportScope(input, readScope);
  const bytes = await readPsdFile(input.sourcePath, input.expectedSourceVersion, () => assertPsdImportScope(input, readScope));
  assertPsdImportScope(input, readScope);
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  const digest = input.expectedSourceVersion && splitSelectedSourceVersion(input.expectedSourceVersion).digest;
  if (digest && digest !== sourceSha256) throw Error('PSD 原稿已变化，请重新选择。');
  const decoded = readLayeredPsd(bytes, input.layerPaths);
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-psd-'));
  let receipt: PsdImportReceipt | undefined;
  try {
    const files = await Promise.all(decoded.cuts.map(async (cut, i) => {
      const filePath = path.join(dir, String(i + 1).padStart(2, '0') + '.png');
      await writeFile(filePath, cut.bytes, { flag: 'wx' });
      return filePath;
    }));
    const operationPrefix = 'psd-layer:' + input.operationId + ':';
    const completion: AssetImportCompletion = {
      hasCommitted: project => project.characters.some(character => character.mode === 'adaptive-parts' &&
        character.parts.some(part => part.source.sourceId.startsWith(operationPrefix))),
      operationId: input.operationId, freshImageIds: true, openInstanceId: input.openInstanceId, settleRecoveredSave,
      imageHashes: new Set(decoded.cuts.map(cut => createHash('sha256').update(cut.bytes).digest('hex'))),
      async apply(imported, results) {
        const index = new Map<string, number[]>();
        const oldAssets = new Set(input.project.assets.map(asset => asset.id));
        const parts: CharacterPart[] = decoded.cuts.map((cut, i) => {
          const outcome = results[i];
          const asset = outcome && 'asset' in outcome ? outcome.asset : undefined;
          if (!asset || asset.kind !== 'image' || outcome?.status !== 'imported' || oldAssets.has(asset.id) || index.has(asset.id)) {
            throw new Error('PSD 图层未获得独立素材身份，未合并任何既有素材来源。');
          }
          index.set(asset.id, cut.layerPath);
          return {
            partId: crypto.randomUUID(), source: { kind: 'manual', sourceId: operationPrefix + i },
            displayName: cut.name, assetId: asset.id, visible: true, drawOrder: i,
            imageMapping: { sourceWidth: cut.width, sourceHeight: cut.height, crop: { x: 0, y: 0, width: cut.width, height: cut.height }, exportScale: 1 },
            restTransform: { a: 1, b: 0, c: 0, d: 1, tx: cut.left, ty: cut.top },
          };
        });
        const checked = ProjectSchema.parse({ ...imported, assets: imported.assets.map(asset => {
          const layerPath = index.get(asset.id);
          return asset.kind === 'image' && layerPath ? { ...asset,
            derivedSource: { origin: 'psd-layer', originalFormat: 'psd', psd: { sha256: sourceSha256, layerPath } } } : asset;
        }) });
        assertShotEditable(checked, input.shotId);
        const name = input.name.trim();
        const materialized = new CharacterService({ createCharacterId: () => input.operationId }).createAdaptiveParts(checked, { name, parts });
        const characterId = materialized.characters.at(-1)!.id;
        const plan = planPartAutoRig(materialized, characterId, { mode: 'supplement' });
        const warnings = [...plan.warnings];
        const matchedSlots = plan.parts.flatMap(row => row.slot && (row.source === 'name' || row.source === 'manual') ? [row.slot] : []);
        // A formal AutoRig plan can carry estimated unbound joints. Preserve it
        // as editable draft bones only for a named humanoid core; the knee
        // audition separately requires both actually bound visible leg parts.
        const calibrated = (['L', 'R'] as const).some(side =>
          matchedSlots.includes(`upperLeg.${side}`) && matchedSlots.includes(`lowerLeg.${side}`));
        let rigged = calibrated && plan.bones.some(bone => !bone.skipped && bone.partId)
          ? applyAutoRigPlan(materialized, characterId, plan.bones).project : materialized;
        if (rigged === materialized) warnings.push('可见命名拆件不足，已保留独立部件；可用现有整块、近似姿势或占位，不宣称屈膝可用。');
        const character = rigged.characters.find(row => row.id === characterId);
        const skinPartIds: string[] = [];
        if (autoRig && character?.mode === 'adaptive-parts' && character.bones?.length) {
          for (const bone of character.bones.filter(row => row.partId &&
            (row.semanticSlot === 'lowerLeg.L' || row.semanticSlot === 'lowerLeg.R') &&
            matchedSlots.includes(row.semanticSlot) && matchedSlots.includes(row.semanticSlot === 'lowerLeg.L' ? 'upperLeg.L' : 'upperLeg.R'))) {
            try {
              const generated = await autoRig.generateAndAttachBitmapSkin({ project: rigged, projectRoot: input.projectRoot,
                characterId, partId: bone.partId, options: { mode: 'rigid-hybrid' } });
              rigged = generated.project;
              skinPartIds.push(generated.partId);
            } catch {
              warnings.push('小腿轮廓不足或不规则，蒙皮未生成；已保留原位图与骨骼。');
            }
          }
        }
        const placed = new LayerService().createFromAdaptiveCharacter(rigged, input.shotId, characterId,
          { x: imported.width / 2 + decoded.offset.x, y: imported.height / 2 + decoded.offset.y });
        receipt = { characterId, layerId: placed.layer.id, matchedSlots, warnings, skinPartIds, omitted: decoded.skipped };
        lifecycle.capture?.(receipt);
        return placed.project;
      },
    };
    const output = await assets.importCandidates({ projectRoot: input.projectRoot, project: input.project, baseRevision: input.baseRevision,
      candidates: files.map(sourcePath => ({ sourcePath, declaredMimeType: 'image/png' })) }, completion);
    if (!receipt || !output.projectChanged || !output.project.characters.some(row => row.id === receipt!.characterId)) {
      throw new Error('PSD 事务未提交；未创建半成品角色。');
    }
    return { project: output.project, savedRevision: output.savedRevision, ...receipt };
  } finally {
    // Temp cleanup is not the transaction result. In particular Windows can
    // hold a file briefly after Save has durably committed it.
    try { await (lifecycle.removeTemporary ?? rm)(dir, { recursive: true, force: true }); }
    catch { receipt?.warnings.push('临时拆件清理延迟；不影响本次保存结果。'); }
  }
}
