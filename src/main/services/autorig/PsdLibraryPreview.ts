import { encodeRgbaPng, scaleRgbaImage, type RgbaImage } from '../sprite-sheet-atlas';
import { decodePsdLayers, readPsdFile } from './LayeredPsdImport';

const png = (image: RgbaImage) => Buffer.from(encodeRgbaPng(image)).toString('base64');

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

export async function previewPsd(source: string, sourceVersion: string, layerImages: boolean, signal: AbortSignal) {
  const bytes = await readPsdFile(source, sourceVersion);
  signal.throwIfAborted();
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
