import { editorialTransitionWeights } from '../domain/selectors/editorialTiming';
import type { EditorialTransition } from '../domain/models/editorialSequence';

/** Composite the two actual stage surfaces in output geometry before encoding. */
export function compositeEditorialCanvases(outgoing: HTMLCanvasElement, incoming: HTMLCanvasElement,
  transition: { kind: EditorialTransition['kind']; direction?: EditorialTransition['direction']; progress: number },
  subtitleCanvas?: HTMLCanvasElement) {
  const result = document.createElement('canvas');
  result.width = incoming.width;
  result.height = incoming.height;
  const context = result.getContext('2d');
  if (!context) throw new Error('无法合成作品过渡帧。');
  const { from, to, fill, wipe } = editorialTransitionWeights(transition.kind, transition.progress);
  if (fill) { context.fillStyle = fill; context.fillRect(0, 0, result.width, result.height); }
  context.save();
  context.globalAlpha = from;
  context.drawImage(outgoing, 0, 0, result.width, result.height);
  context.globalAlpha = to;
  if (wipe !== null) {
    const width = wipe * result.width;
    context.beginPath();
    context.rect(transition.direction === 'right' ? result.width - width : 0, 0, width, result.height);
    context.clip();
  }
  context.drawImage(incoming, 0, 0, result.width, result.height);
  context.restore();
  if (subtitleCanvas) context.drawImage(subtitleCanvas, 0, 0, result.width, result.height);
  return result;
}
