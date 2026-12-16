import type Konva from 'konva';
import { Shape } from 'react-konva';
import type { ParticleBatch } from '../../domain/particle-emitter';

/** One existing Konva canvas draw pass, with no nodes or project layers per sprite. */
export function ParticleSprites({ image, batch, width, height }: {
  image: CanvasImageSource;
  batch: ParticleBatch;
  width: number;
  height: number;
}) {
  const sceneFunc = (context: Konva.Context) => {
    const canvas = (context as unknown as { _context?: CanvasRenderingContext2D })._context;
    if (!canvas || !batch.sprites.length) return;
    canvas.save();
    const inherited = canvas.globalAlpha;
    for (const sprite of batch.sprites) {
      const w = width * sprite.scale, h = height * sprite.scale;
      canvas.globalAlpha = inherited * sprite.opacity;
      canvas.drawImage(image, width / 2 + sprite.x - w / 2, height / 2 + sprite.y - h / 2, w, h);
    }
    canvas.restore();
  };
  return <Shape listening={false} perfectDrawEnabled={false} sceneFunc={sceneFunc} />;
}
