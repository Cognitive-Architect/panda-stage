import { expect, it } from 'vitest';
import { paletteReplacement } from '../../src/domain/graphic-palette';

const wine = { from: '#E03C3C', to: '#81182B', tolerance: 10 };

it('moves highlights and shadows with the selected hue while retaining ink, neutrals and the gold trim', () => {
  const change = paletteReplacement([wine]);
  expect(change('#E03C3C')).toBe('#81182B');
  for (const color of ['#000000', '#FFFFFF', '#383838', '#D3B074', '#C3C4C4', '#4A3634', '#322524', '#574C4B']) expect(change(color)).toBe(color);
  const shadow = change('#A71A1A'), highlight = change('#F36F6F');
  expect(shadow).not.toBe('#A71A1A');
  expect(highlight).not.toBe('#F36F6F');
  const light = (hex: string) => [1, 3, 5].reduce((sum, i) => sum + parseInt(hex.slice(i, i + 2), 16), 0);
  expect(light(shadow)).toBeLessThan(light(wine.to));
  expect(light(highlight)).toBeGreaterThan(light(wine.to));
  expect(change('#EE4350')).not.toBe('#EE4350'); // 355 degrees still belongs to red
});

it('allows exact protection and keeps exact-only, swapped and overlapping colors deterministic', () => {
  expect(paletteReplacement([{ ...wine, tolerance: 0 }])('#A71A1A')).toBe('#A71A1A');
  const protect = { from: '#a71a1a', to: '#a71a1a' };
  const swap = { from: wine.to, to: wine.from };
  for (const rows of [[wine, protect, swap], [swap, protect, wine]]) {
    const change = paletteReplacement(rows);
    expect(change('#A71A1A')).toBe('#A71A1A');
    expect(change(wine.from)).toBe(wine.to);
    expect(change(wine.to)).toBe(wine.from);
  }
  expect(() => paletteReplacement([wine, wine])).toThrow(/原色/u);
});
