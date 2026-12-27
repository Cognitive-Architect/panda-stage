import { link, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';

it('only offers its own idle, unlinked, unchanged pixel snapshot for exclusive removal', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-pressure-'));
  try {
    const dir = path.join(root, 'export-visual-intermediate');
    const filename = path.join(dir, 'visuals.bin');
    const key = '1'.repeat(64), pixels = new Uint8Array([12, 90, 55, 255]);
    const store = new ExportVisualIntermediate(dir, 'renderer');
    const erase = vi.fn(async () => { await unlink(filename); return true; });
    await store.publish(new Map([[key, pixels]]));
    const bytes = (await stat(filename)).size;
    const other = new ExportVisualIntermediate(dir, 'renderer');
    expect(await other.get(key)).toEqual(pixels);
    expect(await other.reclaimPublishedPixels(() => true, erase)).toBe(0);
    expect(await store.reclaimPublishedPixels(() => false, erase)).toBe(0);
    const held = path.join(root, 'still-referenced');
    await link(filename, held);
    expect(await store.reclaimPublishedPixels(() => true, erase)).toBe(0);
    await unlink(held);
    const replacement = path.join(root, 'same-size');
    await writeFile(replacement, await readFile(filename));
    await rename(replacement, filename);
    expect(await store.reclaimPublishedPixels(() => true, erase)).toBe(0);
    expect(erase).not.toHaveBeenCalled();
    await store.publish(new Map([[key, pixels]]));
    expect(await store.reclaimPublishedPixels(() => true, async () => false)).toBe(0);
    expect(await store.reclaimPublishedPixels(() => true, erase)).toBe(bytes);
    expect(await store.get(key)).toEqual(pixels);
    expect(await store.reclaimPublishedPixels(() => true, erase)).toBe(0);
    expect(erase).toHaveBeenCalledTimes(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
