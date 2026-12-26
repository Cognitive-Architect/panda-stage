import { describe, expect, it } from 'vitest';
import { retainGraphicDrawing } from '../../src/main/services/fla-graphic-frame-storage';
import { FLA_STATIC_SNAPSHOT_LIMITS } from '../../src/shared/fla-static-snapshot-api';

describe('native Graphic drawings in a retained batch', () => {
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
