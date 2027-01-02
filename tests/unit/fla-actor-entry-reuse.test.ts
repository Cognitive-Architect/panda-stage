import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { preflightFlaBytesAsync } from '../../src/main/services/fla-import-preflight-service';
import { parseActorArchive } from '../../src/main/services/fla-single-pass-structure';

it('shares strict preflight text across the worker boundary and follows the final pose by authored label', async () => {
  const zip = new JSZip();
  const xml = (content: string) => '<DOMTimeline><DOMLayer><DOMFrame><elements>' + content +
    '</elements></DOMFrame></DOMLayer></DOMTimeline>';
  const place = '<DOMSymbolInstance libraryItemName="左手"/>';
  zip.file('DOMDocument.xml', '<DOMDocument>' + xml('') + '</DOMDocument>');
  const symbol = (name: string, contents = '') => '<DOMSymbolItem name="' + name + '">' + xml(contents) + '</DOMSymbolItem>';
  zip.file('LIBRARY/first.xml', symbol('first'));
  zip.file('LIBRARY/last.xml', symbol('last', place + place));
  zip.file('LIBRARY/parts/arm.xml', symbol('左手'));
  zip.file('LIBRARY/unused.xml', symbol('unused'));
  const inspect = async () => preflightFlaBytesAsync({
    basename: 'actor.fla', bytes: await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }),
  }, undefined, true);
  const checked = structuredClone(await inspect());
  // No second unzip is possible. Only the already checked XML may be consumed.
  checked.bytes.fill(0);
  const result = await parseActorArchive(checked, ['first', 'last']);
  expect([...result.actorSource!.xml.keys()]).toEqual([
    'DOMDocument.xml', 'LIBRARY/first.xml', 'LIBRARY/last.xml', 'LIBRARY/parts/arm.xml',
  ]);
  expect(result.ir.symbolTimelines![1]!.layers[0]!.frames[0]!.symbolInstances).toHaveLength(2);
  zip.file('LIBRARY/unused.xml', symbol('左手'));
  await expect(parseActorArchive(await inspect(), ['last'])).rejects.toThrow('Ambiguous');
  zip.file('LIBRARY/unused.xml', '<!DOCTYPE unsafe><DOMSymbolItem/>');
  await expect(inspect()).rejects.toThrow('XML declarations');
});
