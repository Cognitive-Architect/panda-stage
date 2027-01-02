import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import { decodePngBufferToRgba } from '../../src/main/services/autorig/RgbaImageCodec';
import type { FlaParserWindowManager } from '../../src/main/windows/fla-parser-window-manager';

function bitmap(indexed: boolean): Buffer {
  const header = Buffer.alloc(indexed ? 36 : 26);
  header.set([3, indexed ? 3 : 5, indexed ? 4 : 8, 0, 2, 0, 1, 0]);
  header.set([1, indexed ? 2 : 1], 24);
  if (indexed) header.set([24, 42, 180, 128, 0, 0, 0, 0], 28);
  const stream = deflateSync(Buffer.from(indexed ? [0, 1, 0, 0] : [129, 12, 21, 90, 0, 0, 0, 0]));
  return Buffer.concat([header, Buffer.from([2, 0]), stream.subarray(0, 2),
    Buffer.from([stream.length - 2, 0]), stream.subarray(2), Buffer.alloc(2)]);
}

it('hydrates both Adobe bitmap layouts for two poses without a parser window, reserving compatibility for special streams', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fla-bitmap-'));
  try {
    const zip = new JSZip();
    const poses = ['stand', 'turn'];
    const names = [...poses, 'special'];
    zip.file('DOMDocument.xml', `<DOMDocument width="100" height="100" frameRate="24">
      <media>${names.map(name => `<DOMBitmapItem name="${name}.png" href="${name}.png" bitmapDataHRef="${name}.dat" frameRight="40" frameBottom="20"/>`).join('')}</media>
      <symbols>${poses.map(name => `<Include href="${name}.xml"/>`).join('')}</symbols>
      <timelines><DOMTimeline name="Scene"><layers><DOMLayer name="One"><frames><DOMFrame index="0"/></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>`);
    for (const name of poses) {
      zip.file(`LIBRARY/${name}.xml`, `<DOMSymbolItem name="${name}" symbolType="graphic"><timeline><DOMTimeline name="${name}">
        <layers><DOMLayer name="One"><frames><DOMFrame index="0"><elements><DOMBitmapInstance libraryItemName="${name}.png"/></elements></DOMFrame></frames></DOMLayer></layers>
      </DOMTimeline></timeline></DOMSymbolItem>`);
      zip.file(`bin/${name}.dat`, bitmap(name === 'turn'));
    }
    zip.file('bin/special.dat', bitmap(true).subarray(0, 37));
    const file = path.join(root, 'actor.fla');
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    const hydrate = vi.fn().mockRejectedValue(new Error('compatibility'));
    const service = new FlaImportService({ hydrate, cancel: vi.fn() } as unknown as FlaParserWindowManager);
    const result = await service.inspectSource(file, crypto.randomUUID(), undefined, undefined, undefined,
      { singlePassStructure: true, actorSymbols: poses });
    if (!result.ok) throw new Error(JSON.stringify(result));
    const session = service.getSession(result.sessionId)!;
    const load = (name: string) => session.hydrateMedia!(session.ir.media.find(item => item.name === name + '.png')!.id);
    for (const name of poses) {
      const media = await load(name);
      expect(media.payload.alpha).toEqual({ kind: 'mixed', zeroAlphaPixels: 1, partialAlphaPixels: 1 });
      expect([...decodePngBufferToRgba(Buffer.from(media.payload.bytes)).data]).toEqual([24, 42, 179, 128, 0, 0, 0, 0]);
    }
    expect(hydrate).not.toHaveBeenCalled();
    await expect(load('special')).rejects.toThrow('compatibility');
    expect(hydrate).toHaveBeenCalledTimes(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
