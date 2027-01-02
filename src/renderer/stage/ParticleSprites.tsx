import type Konva from 'konva';
import { Shape } from 'react-konva';
import type { ParticleBatch } from '../../domain/particle-emitter';

import { drawParticleSprites } from './drawParticleSprites';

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
    if (canvas) drawParticleSprites(canvas, image, batch, width, height, textures);
  };
  return <Shape listening={false} perfectDrawEnabled={false} sceneFunc={sceneFunc} />;
}
