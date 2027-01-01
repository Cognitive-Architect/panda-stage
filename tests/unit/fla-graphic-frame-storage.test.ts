import { describe, expect, it } from 'vitest';
import { graphicRasterKey, retainGraphicDrawing } from '../../src/main/services/fla-graphic-frame-storage';
import { FLA_STATIC_SNAPSHOT_LIMITS } from '../../src/shared/fla-static-snapshot-api';

describe('native Graphic drawings in a retained batch', () => {
  it('reuses looped images across frame numbers and generated gradient names only (#2728)', () => {
    const draw = (frame: number, id: string) =>
      `<svg viewBox="0 0 64 64"><desc>kind=graphic frame=${frame} resolvedNodes=2</desc>` +
      `<defs><linearGradient id="fla-linear-${id}"><stop stop-color="red"/></linearGradient></defs>` +
      `<path transform="translate(1 0)" fill="url(#fla-linear-${id})"/></svg>`;
    const first = draw(0, 'a'.repeat(64));
    const loop = draw(59, 'b'.repeat(64));
    expect(graphicRasterKey(first)).toBe(graphicRasterKey(loop));
    for (const changed of [loop.replace('red', 'blue'), loop.replace('1 0', '1.01 0'),
      loop.replace('0 0 64', '0 1 64'), loop.replace('b'.repeat(64), 'c'.repeat(64)),
      loop.replace('<path', '<path opacity="0.5"')]) {
      expect(graphicRasterKey(first)).not.toBe(graphicRasterKey(changed));
    }
  });

  it('keeps a long detailed drawing lossless while reducing the retained bytes', async () => {
    const svg = '<svg><title>袖口 · 背面</title><path d="M0 0 ' + 'Q 1017.8000 894.6000 1010.6000 896.7500 '.repeat(39_000) + '"/></svg>';
    const bytes = Buffer.from(svg, 'utf8');
    const frames = 60;
    expect(bytes.length * frames).toBeGreaterThan(FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes);
    const retained = await retainGraphicDrawing(bytes, frames);
    expect(retained.storedBytes * frames).toBeLessThan(FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes);
    expect(retained.read()).toBe(svg);
    expect(retained.read()).toBe(svg);
  });

  it('keeps a normal, small drawing directly available', async () => {
    const bytes = Buffer.from('<svg width="10" height="10"></svg>');
    const retained = await retainGraphicDrawing(bytes, 3);
    expect(retained.storedBytes).toBe(bytes.length);
    expect(retained.read()).toBe(bytes.toString('utf8'));
  });
});
