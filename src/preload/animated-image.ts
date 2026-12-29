/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { AnimatedImageFrame, AnimatedImageInfo, AnimatedImageRequest } from '../shared/animated-image-api';
import { FLA_FRAME_SEQUENCE_LIMITS } from '../domain/models/animation-limits';

// Main already validates the request. Check its exact wire shape before
// handing bytes to WebCodecs without loading the project graph in the sandbox.
function readRequest(raw: unknown): AnimatedImageRequest {
  const value = raw as AnimatedImageRequest;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['bytes', 'format', 'mode', 'range'].includes(key))
      || !(value.bytes instanceof Uint8Array) || !['apng', 'webp', 'gif'].includes(value.format)
      || !['cover', 'motion', 'still', 'frames'].includes(value.mode)) throw new TypeError('Invalid animated image.');
  if (value.range !== undefined) {
    const range = value.range;
    if (!range || typeof range !== 'object' || Array.isArray(range)
        || Object.keys(range).some(key => key !== 'startMs' && key !== 'endMs')
        || !Number.isInteger(range.startMs) || !Number.isInteger(range.endMs)
        || range.startMs < 0 || range.endMs > 86_400_000 || range.endMs <= range.startMs
        || range.endMs - range.startMs > 60_000) throw new TypeError('Invalid animated image range.');
  }
  return value;
}

async function encodePng(image: VideoFrame, longEdge?: number) {
  const factor = longEdge ? Math.min(1, longEdge / Math.max(image.displayWidth, image.displayHeight)) : 1;
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.displayWidth * factor)),
    Math.max(1, Math.round(image.displayHeight * factor)));
  const context = canvas.getContext('2d');
  if (!context) throw Error('无法读取动图画面。');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
}

/** Chromium composites blend/dispose operations. Only one displayed picture is kept alive at a time. */
export async function decodeAnimatedImage(request: AnimatedImageRequest,
  emit: (frame: AnimatedImageFrame) => Promise<void>, Decoder = ImageDecoder, encode = encodePng): Promise<AnimatedImageInfo> {
  const { bytes, format, mode, range } = request;
  const decoder = new Decoder({ data: bytes, type: format === 'apng' ? 'image/png' : 'image/' + format, preferAnimation: true });
  try {
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    if (!track?.animated || track.frameCount < 1) throw Error('请选择动态图片。');
    const limits = FLA_FRAME_SEQUENCE_LIMITS;
    let width = 0, height = 0, count = 0, startMs = 0, endMs = 0, encoded = 0;
    let sampling = true;
    for (let index = 0; index < track.frameCount; index++) {
      const { image } = await decoder.decode({ frameIndex: index });
      try {
        if (!image.duration) throw Error('无法读取动图帧时长。');
        width = image.displayWidth;
        height = image.displayHeight;
        const from = Math.max(range?.startMs ?? 0, image.timestamp / 1000);
        const until = Math.min(range?.endMs ?? Infinity, (image.timestamp + image.duration) / 1000);
        if (range && from >= range.endMs) break;
        if (until <= from) continue;
        if (count === 0) startMs = from;
        endMs = until;
        count++;
        if (mode === 'frames' || mode === 'still') {
          if (width > limits.MAX_FRAME_WIDTH || height > limits.MAX_FRAME_HEIGHT) throw Error('动图画面超出逐帧导入尺寸。');
          if (count > limits.MAX_SEQUENCE_FRAMES || width * height * count > limits.MAX_SEQUENCE_TOTAL_PIXELS) {
            throw Error('请缩短动图选段，或只取起点画面。');
          }
        }
        const offset = from - startMs;
        if (mode === 'motion' && (count > 120 || offset >= 10000)) sampling = false;
        if (sampling) {
          const png = await encode(image, mode === 'motion' ? 480 : mode === 'cover' ? 1024 : undefined);
          encoded += png.byteLength;
          if (mode === 'motion' && count > 1 && encoded > 1024 * 1024) sampling = false;
          if (sampling) await emit({ index, startMs: offset,
            durationMs: mode === 'motion' ? Math.min(until - from, 10000 - offset) : until - from, png });
        }
        if (mode === 'still' || (range && until >= range.endMs)) break;
        if (mode === 'cover') sampling = false;
        // Once the preview is filled, only the last timestamp is needed for the full duration.
        if (!sampling && !range && index + 2 < track.frameCount) {
          count = track.frameCount - 1;
          index = track.frameCount - 2;
        }
      } finally { image.close(); }
    }
    if (count === 0) throw Error('选段里没有可见画面。');
    return { width, height, frameCount: count, startMs, endMs, durationMs: endMs - startMs,
      playCount: Number.isFinite(track.repetitionCount) ? track.repetitionCount + 1 : 0 };
  } finally { decoder.close(); }
}

/** A private port for one selected image. The page never sees paths, bytes, or the port. */
export async function serveAnimatedImage(port: MessagePort, raw: unknown) {
  try {
    const request = readRequest(raw);
    const info = await decodeAnimatedImage(request, frame => new Promise<void>((resolve, reject) => {
      // The next picture waits until Main has consumed this one.
      const timer = setTimeout(() => reject(Error('等待接收画面超时。')), FLA_FRAME_SEQUENCE_LIMITS.perFrameTimeoutMs);
      port.onmessage = event => {
        clearTimeout(timer);
        if (event.data === 'next') resolve();
        else reject(Error('已停止读取动图。'));
      };
      // Electron's Main endpoint needs the bytes in the cloned payload.
      port.postMessage({ kind: 'frame', frame });
    }));
    port.postMessage({ kind: 'done', info });
  } catch (error) {
    port.postMessage({ kind: 'error', message: (error instanceof Error ? error.message : '无法读取动图。').slice(0, 512) });
  } finally { port.close(); }
}
