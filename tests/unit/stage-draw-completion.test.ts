import { describe, expect, it, vi } from 'vitest';
import { drawStageLayersSynchronously, ownSynchronousStageDraws } from '../../src/renderer/stage/stage-draw-completion';

describe('synchronous export Stage drawing', () => {
  it('draws every output layer before returning the completed layer count', () => {
    const order: string[] = [];
    const layers = [
      { draw: vi.fn(() => order.push('background')) },
      { draw: vi.fn(() => order.push('characters-and-subtitles')) },
    ];

    expect(drawStageLayersSynchronously(layers)).toBe(2);
    expect(order).toEqual(['background', 'characters-and-subtitles']);
    expect(layers.every((layer) => layer.draw.mock.calls.length === 1)).toBe(true);
  });

  it('only paints the visible scene when an export layer also owns a hit canvas', () => {
    const layer = { drawScene: vi.fn(), draw: vi.fn() };
    drawStageLayersSynchronously([layer]);
    expect(layer.drawScene).toHaveBeenCalledOnce();
    expect(layer.draw).not.toHaveBeenCalled();
  });

  it('fails closed when the Stage has no output layers', () => {
    expect(() => drawStageLayersSynchronously([])).toThrow(
      'no scene layers to draw',
    );
  });
});

it('accepts only explicit draws on the export layer until it is detached', () => {
  const scene = () => ({
    draw: vi.fn(),
    batchDraw() { this.draw(); return this; },
  });
  const movie = scene();
  const preview = scene();
  const detach = ownSynchronousStageDraws(movie);
  // react-konva submits a batch on changed props even with autoDrawEnabled off.
  expect(movie.batchDraw()).toBe(movie);
  preview.batchDraw();
  expect(movie.draw).not.toHaveBeenCalled();
  expect(preview.draw).toHaveBeenCalledOnce();
  drawStageLayersSynchronously([movie]);
  expect(movie.draw).toHaveBeenCalledOnce();
  detach();
  movie.batchDraw();
  expect(movie.draw).toHaveBeenCalledTimes(2);
});
