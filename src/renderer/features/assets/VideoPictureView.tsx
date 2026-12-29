import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { readVideoPicture, type VideoPicture } from '../../../shared/video-picture';

type Point = { x: number; y: number };
const clip = (v: number) => Math.max(0, Math.min(1, v));
function local(e: PointerEvent<HTMLElement>): Point {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: clip((e.clientX - r.left) / r.width), y: clip((e.clientY - r.top) / r.height) };
}
const rect = (a: Point, b: Point) => ({
  left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y),
});
export function VideoPictureView({ png, picture, onCrop }: {
  png: string; picture: VideoPicture; onCrop(crop: VideoPicture['crop']): void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [drag, setDrag] = useState<Point>();
  const [preview, setPreview] = useState<VideoPicture['crop']>();
  const [loaded, setLoaded] = useState('');
  const [aspect, setAspect] = useState(1);
  const crop = preview ?? picture.crop;
  const modified = !!picture.crop || picture.removeGreen;
  useEffect(() => {
    const source = image.current, target = canvas.current;
    if (!source || !target || loaded !== png) return;
    const c = target.getContext('2d', { willReadFrequently: true });
    if (!c) return;
    target.width = source.naturalWidth;
    target.height = source.naturalHeight;
    c.drawImage(source, 0, 0);
    const pixels = readVideoPicture(c.getImageData(0, 0, target.width, target.height), picture);
    target.width = pixels.width; target.height = pixels.height;
    c.putImageData(new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height), 0, 0);
  }, [loaded, picture, png]);
  return <div className="arsenal-video-pictures">
    <div className="arsenal-video-source" title="拖框取局部"
      style={{ width: 'min(' + (modified ? 48 : 100) + '%, calc(clamp(160px, 34vh, 420px) * ' + aspect + '))' }}
      onPointerDown={e => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      setDrag(local(e));
    }} onPointerMove={e => { if (drag) setPreview(rect(drag, local(e))); }}
    onPointerCancel={() => { setDrag(undefined); setPreview(undefined); }}
    onPointerUp={e => {
      if (drag) {
        const area = rect(drag, local(e));
        if (area.right > area.left && area.bottom > area.top) onCrop(area);
      }
      setDrag(undefined); setPreview(undefined);
    }}>
      <img ref={image} draggable={false} alt="源画格" src={'data:image/png;base64,' + png} onLoad={e => {
        setAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight); setLoaded(png);
      }} />
      {crop && <i style={{ left: crop.left * 100 + '%', top: crop.top * 100 + '%',
        width: (crop.right - crop.left) * 100 + '%', height: (crop.bottom - crop.top) * 100 + '%' }} />}
    </div>
    {modified && <canvas aria-label="取图效果" ref={canvas} />}
  </div>;
}
