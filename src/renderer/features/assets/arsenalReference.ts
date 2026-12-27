import { findVisibleImageBounds } from '../../../shared/visible-image-bounds';
import { LIBRARY_FRAME_SIDE, prefersSubject, type LibraryAspect } from '../../../shared/fla-library-api';
import type { Region } from './ArsenalPreview';

export type ReferenceFrame = { label: string; png?: string; file?: File };
export const referenceTypes = 'image/png,image/jpeg,image/webp,video/mp4,video/webm,video/quicktime';

function surface(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw Error('暂时无法截取画面。');
  return context;
}

export function stageReference() {
  const canvas = document.querySelector<HTMLCanvasElement>('#project-canvas-stage canvas[data-stage-content]');
  if (!canvas?.width || !canvas.height) throw Error('请先打开镜头。');
  const png = canvas.toDataURL('image/png').split(',')[1];
  if (!png) throw Error('无法截取画布。');
  return png;
}

export function freezeVideo(video: HTMLVideoElement) {
  video.pause();
  const context = surface(video.videoWidth, video.videoHeight);
  context.drawImage(video, 0, 0);
  return context.canvas.toDataURL('image/png');
}

export function framePixels(source: HTMLImageElement, region: Region | undefined, aspect: LibraryAspect) {
  const { naturalWidth: w, naturalHeight: h } = source;
  const context = surface(LIBRARY_FRAME_SIDE, LIBRARY_FRAME_SIDE);
  context.imageSmoothingQuality = 'high';
  function sample(area: Region) {
    context.clearRect(0, 0, LIBRARY_FRAME_SIDE, LIBRARY_FRAME_SIDE);
    context.drawImage(source, area.x * w, area.y * h, area.width * w, area.height * h,
      0, 0, LIBRARY_FRAME_SIDE, LIBRARY_FRAME_SIDE);
    return new Uint8Array(context.getImageData(0, 0, LIBRARY_FRAME_SIDE, LIBRARY_FRAME_SIDE).data.buffer);
  }
  const pixels = sample(region ?? { x: 0, y: 0, width: 1, height: 1 });
  if (region || !prefersSubject(aspect)) return pixels;
  const visible = findVisibleImageBounds(pixels, LIBRARY_FRAME_SIDE, LIBRARY_FRAME_SIDE, 32);
  return visible && (visible.width < 1 || visible.height < 1) ? sample(visible) : pixels;
}
