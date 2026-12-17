import type Konva from 'konva';
import { Shape } from 'react-konva';
import type { ParticleBatch } from '../../domain/particle-emitter';

const tints = new WeakMap<object, Map<string, HTMLCanvasElement>>();
function tint(image: CanvasImageSource, color: string, width: number, height: number): CanvasImageSource {
  if (typeof document === 'undefined') return image;
  const palette = tints.get(image as object) ?? new Map<string, HTMLCanvasElement>();
  const key = color;
  const existing = palette.get(key);
  if (existing) return existing;
  if (palette.size >= 32) palette.delete(palette.keys().next().value!);
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 192 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return image;
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  context.globalCompositeOperation = 'source-in';
  context.fillStyle = color;
  context.fillRect(0, 0, canvas.width, canvas.height);
  palette.set(key, canvas);
  tints.set(image as object, palette);
  return canvas;
}

/** One existing Konva canvas draw pass; every particle is a small plain drawing operation. */
export function ParticleSprites({ image, batch, width, height, textures }: {
  image?: CanvasImageSource;
  batch: ParticleBatch;
  width: number;
  height: number;
  textures?: ReadonlyMap<string, CanvasImageSource>;
}) {
  const sceneFunc = (context: Konva.Context) => {
    const canvas = (context as unknown as { _context?: CanvasRenderingContext2D })._context;
    if (!canvas || !batch.sprites.length) return;
    canvas.save();
    const inherited = canvas.globalAlpha;
    if (batch.blend) canvas.globalCompositeOperation = batch.blend;
    for (const sprite of batch.sprites) {
      if (sprite.opacity <= 0 || sprite.scale <= 0) continue;
      const w = width * sprite.scale, h = height * sprite.scale;
      canvas.save();
      canvas.globalAlpha = inherited * sprite.opacity;
      canvas.translate(width / 2 + sprite.x, height / 2 + sprite.y);
      if (sprite.affine) canvas.transform(sprite.affine.a, sprite.affine.b, sprite.affine.c, sprite.affine.d, 0, 0);
      if (sprite.rotationDeg) canvas.rotate(sprite.rotationDeg * Math.PI / 180);
      const appearance = batch.appearance;
      if (!appearance || appearance.kind === 'texture' || appearance.kind === 'graphic' || appearance.kind === 'sequence') {
        const texture = sprite.assetId ? textures?.get(sprite.assetId) ?? image : image;
        if (texture) canvas.drawImage(sprite.color ? tint(texture, sprite.color, width, height) : texture, -w / 2, -h / 2, w, h);
      } else {
        canvas.fillStyle = sprite.color ?? appearance.color;
        if (appearance.kind === 'disc') {
          canvas.beginPath();
          canvas.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
          canvas.fill();
        } else {
          const hh = appearance.kind === 'streak' ? Math.min(h, w * 0.12) : h;
          canvas.fillRect(-w / 2, -hh / 2, w, hh);
        }
      }
      canvas.restore();
    }
    canvas.restore();
  };
  return <Shape listening={false} perfectDrawEnabled={false} sceneFunc={sceneFunc} />;
}
