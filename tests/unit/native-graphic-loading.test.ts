import { expect, it, vi } from 'vitest';
import '../../src/renderer/shell/NativeGraphicDrawingControls';
import '../../src/renderer/features/assets/ArsenalSvg';
import '../../src/renderer/shell/desktopAutomationCommands';

const loaded = vi.hoisted(() => new Set<string>());
vi.mock('imagetracerjs', async importOriginal => {
  loaded.add('imagetracer');
  return importOriginal();
});

vi.mock('paper/dist/paper-core', async importOriginal => {
  loaded.add('paper');
  return importOriginal();
});

it('opening native drawing tools and automation does not load vector geometry or the bitmap tracer', () => {
  expect([...loaded]).toEqual([]);
});
