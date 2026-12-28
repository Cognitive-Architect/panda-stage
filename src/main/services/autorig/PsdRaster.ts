import type { RgbaImage } from '../sprite-sheet-atlas';
import { getLayerImageData, initializeCanvas, readPsd, type Layer as PsdLayer } from 'ag-psd';
import { encodeRgbaToPngBuffer } from './RgbaImageCodec';

export const maxFileBytes = 32 * 1024 * 1024;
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
export type Omission = { name: string; reason: string };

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
    const omit = (reason: string) => skipped.push({ name, reason: [...groups, name].join(' / ') + ' [' + layerPath.join('/') + ']：' + reason });
    if (layer.hidden || layer.opacity === 0) { omit('隐藏图层/组未导入'); return; }
    if (inspectRasterLayer(layer) || layer.children && (layer.opacity ?? 1) !== 1) {
      omit('含蒙版、文字、智能对象、混合或效果；先在副本栅格化此层，未用合成图冒充拆件');
      return;
    }
    if (layer.children) { layer.children.map((child, i) => ({ child, i })).reverse().forEach(({ child, i }) => visit(child, [...layerPath, i], [...groups, name])); return; }
    const left = layer.left ?? 0, top = layer.top ?? 0;
    const w = (layer.right ?? 0) - left, h = (layer.bottom ?? 0) - top;
    if (left < 0 || top < 0 || left + w > width || top + h > height || w <= 0 || h <= 0 ||
      !layer.rawData || layer.rawData.channels.some(channel => channel.compression !== 0 && channel.compression !== 1)) {
      omit('缺少边界内的原始/RLE 像素；ZIP 图层请另存或栅格化'); return;
    }
    totalPixels += w * h;
    if (cuts.length >= 48 || totalPixels > maxPixels) throw new Error('PSD 拆件像素总量超出安全上限。');
    const pixels = getLayerImageData(layer);
    if (!pixels || pixels.width !== w || pixels.height !== h ||
      !(pixels.data instanceof Uint8Array || pixels.data instanceof Uint8ClampedArray) || pixels.data.length !== 4 * w * h) {
      omit('没有可用的 8 位 RGBA 拆件像素'); return;
    }
    const rgba = new Uint8ClampedArray(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength);
    let opaque = false;
    for (let i = 3; i < rgba.length; i += 4) {
      rgba[i] = Math.round(rgba[i]! * (layer.opacity ?? 1));
      opaque ||= rgba[i]! > 0;
    }
    if (!opaque) { omit('全透明图层没有可绑定部件'); return; }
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

// Normal source-over for the same visible, opacity-adjusted raster cuts used by the importer.
// The PSD's stored composite may still contain excluded effects, so do not use it here.
function over(canvas: RgbaImage, cut: RgbaImage, left: number, top: number) {
  const out = canvas.data;
  for (let y = 0; y < cut.height && y + top < canvas.height; y++) {
    for (let x = 0; x < cut.width && x + left < canvas.width; x++) {
      const i = 4 * (y * cut.width + x);
      const a = cut.data[i + 3]!;
      if (!a) continue;
      const j = 4 * ((top + y) * canvas.width + left + x);
      const back = out[j + 3]! * (1 - a / 255);
      for (let c = 0; c < 3; c++) {
        out[j + c] = Math.round((cut.data[i + c]! * a + out[j + c]! * back) / (a + back));
      }
      out[j + 3] = Math.round(a + back);
    }
  }
}

export async function renderPsdPreview(bytes: Buffer, layerImages: boolean) {
  const { encodeRgbaPng, scaleRgbaImage } = await import('../sprite-sheet-atlas');
  const png = (image: RgbaImage) => Buffer.from(encodeRgbaPng(image)).toString('base64');
  const { width, height, cuts, skipped } = decodePsdLayers(bytes);
  const total = cuts.reduce((sum, layer) => sum + layer.width * layer.height, 0);
  const factor = Math.min(1, 480 / Math.max(width, height), Math.sqrt(225_000 / total));
  const scaled = (size: number) => Math.max(1, Math.round(size * factor));
  const canvas = { width: scaled(width), height: scaled(height), data: new Uint8Array(scaled(width) * scaled(height) * 4) };
  const layers = cuts.map(({ data, ...part }) => {
    const small = scaleRgbaImage({ ...part, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }, factor);
    over(canvas, small, Math.round(part.left * factor), Math.round(part.top * factor));
    return { ...part, ...(layerImages ? { pngBase64: png(small) } : {}) };
  });
  return { width, height, mimeType: 'image/png' as const, pngBase64: png(canvas), psd: { layers, omitted: skipped } };
}
