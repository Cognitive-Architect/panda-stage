import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #490 Canvas empty-state artwork', () => {
  const canvas = source('src/renderer/features/canvas/CanvasStage.tsx');

  it.each([
    ['canvas/assets/canvas-empty-state', 1451, 1084],
    ['characters/assets/character-empty-normal', 1254, 1254],
    ['characters/assets/character-empty-angry', 1254, 1254],
  ] as const)('keeps %s at its original dimensions and opacity', (name, width, height) => {
    const image = readFileSync('src/renderer/features/' + name + '.webp');
    expect(image.toString('ascii', 0, 4)).toBe('RIFF');
    // Both character PNG originals are opaque RGB. Only the stage artwork has alpha.
    if (name.startsWith('characters/')) {
      expect(image.toString('ascii', 8, 16)).toBe('WEBPVP8 ');
      expect(image.readUInt16LE(26)).toBe(width);
      expect(image.readUInt16LE(28)).toBe(height);
      return;
    }
    expect(image.toString('ascii', 8, 16)).toBe('WEBPVP8X');
    expect(image[20]! & 0x10).toBe(0x10);
    expect(image.readUIntLE(24, 3) + 1).toBe(width);
    expect(image.readUIntLE(27, 3) + 1).toBe(height);
  });

  it('uses a bundler-resolved, inert image and removes the old illustration', () => {
    expect(canvas).toContain(
      "import canvasEmptyStateArt from './assets/canvas-empty-state.webp';",
    );
    expect(canvas).toContain('src={canvasEmptyStateArt}');
    expect(canvas).toContain('alt=""');
    expect(canvas).toContain('aria-hidden="true"');
    expect(canvas).toContain('draggable={false}');
    expect(canvas).not.toContain('src="/huabu.png"');
    expect(canvas).not.toContain('src="/canvas-empty-state.webp"');
    expect(canvas).not.toContain('CanvasEmptyStateIllustration');
    expect(canvas).not.toContain('canvas-empty-state-frame');
    expect(canvas).not.toContain('canvas-empty-state-character');
    expect(canvas).not.toContain('canvas-empty-state-accent');
  });
});
