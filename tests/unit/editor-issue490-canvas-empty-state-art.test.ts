import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #490 Canvas empty-state artwork', () => {
  const canvas = source('src/renderer/features/canvas/CanvasStage.tsx');

  it('keeps a valid PNG at the canonical renderer asset path', () => {
    expect(
      existsSync('src/renderer/features/canvas/assets/canvas-empty-state.png'),
    ).toBe(true);
    expect(
      readFileSync('src/renderer/features/canvas/assets/canvas-empty-state.png')
        .subarray(0, 8),
    ).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it('uses a bundler-resolved, inert image and removes the old illustration', () => {
    expect(canvas).toContain(
      "import canvasEmptyStateArt from './assets/canvas-empty-state.png';",
    );
    expect(canvas).toContain('src={canvasEmptyStateArt}');
    expect(canvas).toContain('alt=""');
    expect(canvas).toContain('aria-hidden="true"');
    expect(canvas).toContain('draggable={false}');
    expect(canvas).not.toContain('src="/huabu.png"');
    expect(canvas).not.toContain('src="/canvas-empty-state.png"');
    expect(canvas).not.toContain('CanvasEmptyStateIllustration');
    expect(canvas).not.toContain('canvas-empty-state-frame');
    expect(canvas).not.toContain('canvas-empty-state-character');
    expect(canvas).not.toContain('canvas-empty-state-accent');
  });
});
