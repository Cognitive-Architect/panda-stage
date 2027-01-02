import { FLA_IMPORT_LIMITS } from '../../src/shared/fla-import-limits';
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
  }, undefined, ['first', 'last']);
  const checked = structuredClone(await inspect());
  // No second unzip is possible. Only the already checked XML may be consumed.
  checked.bytes.fill(0);
  const result = await parseActorArchive(checked, ['first', 'last']);
  expect([...result.actorSource!.xml.keys()]).toEqual([
    'DOMDocument.xml', 'LIBRARY/first.xml', 'LIBRARY/last.xml', 'LIBRARY/parts/arm.xml',
  ]);
  expect(result.ir.symbolTimelines![1]!.layers[0]!.frames[0]!.symbolInstances).toHaveLength(2);
  // An unrelated pose can fill the bounded XML cache before the selected
  // roots and their shared part appear. The strict check still visits it.
  const limit = FLA_IMPORT_LIMITS.maxXmlBytes;
  try {
    Object.assign(FLA_IMPORT_LIMITS, { maxXmlBytes: 1024 });
    const crowded = new JSZip();
    crowded.file('LIBRARY/large.xml', symbol('large', ' '.repeat(760)));
    for (const [name, entry] of Object.entries(zip.files)) {
      if (!entry.dir) crowded.file(name, await entry.async('string'));
    }
    for (let i = 0; i < 8; i++) crowded.file('LIBRARY/tiny' + i + '.xml', symbol('tiny' + i));
    crowded.file('LIBRARY/alias.xml', symbol('Selected', ' '.repeat(480)));
    const labeled = await preflightFlaBytesAsync({
      basename: 'labels.fla', bytes: await crowded.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }),
    }, undefined, ['selected']);
    expect(labeled.actorXml!.text.has('LIBRARY/alias.xml')).toBe(true);
    for (let i = 0; i < 8; i++) crowded.remove('LIBRARY/tiny' + i + '.xml');
    crowded.remove('LIBRARY/alias.xml');
    const bounded = await preflightFlaBytesAsync({
      basename: 'crowded.fla', bytes: await crowded.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }),
    }, undefined, ['first', 'last']);
    expect(bounded.actorXml!.labels.get('LIBRARY/large.xml')).toBe('large');
    expect([...bounded.actorXml!.text.values()].reduce((n, text) => n + text.length, 0)).toBeLessThanOrEqual(1024);
    const baseline = await parseActorArchive({ ...bounded, actorXml: { labels: bounded.actorXml!.labels, text: new Map() } }, ['first', 'last']);
    bounded.bytes.fill(0);
    expect((await parseActorArchive(bounded, ['first', 'last'])).ir.symbolTimelines).toEqual(baseline.ir.symbolTimelines);
  } finally { Object.assign(FLA_IMPORT_LIMITS, { maxXmlBytes: limit }); }
  zip.file('LIBRARY/unused.xml', symbol('左手'));
  await expect(parseActorArchive(await inspect(), ['last'])).rejects.toThrow('Ambiguous');
  zip.file('LIBRARY/unused.xml', '<!DOCTYPE unsafe><DOMSymbolItem/>');
  await expect(inspect()).rejects.toThrow('XML declarations');
});
