import JSZip from 'jszip';
import { SaxesParser } from 'saxes';
import { makeSymbolAliasIndex, resolveSymbolAlias } from '../../shared/fla-xfl-symbol-aliases';
import { indexFlaArchive, readFlaArchiveEntryTextAsync, readSelectedFlaArchiveEntry } from './fla-import-preflight-service';
import { definitionReader } from './fla-library-symbols';

type Target = { libraryItemName: string; sourceTimelineIndex?: number };
type Media = { tag: string; attributes: Record<string, string> };
const invalid = () => Error('Missing or ambiguous local XFL dependency.');
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('"', '&quot;').replaceAll('\r', '&#13;').replaceAll('\n', '&#10;').replaceAll('\t', '&#9;');
const attributes = (values: Record<string, string>) => Object.entries(values)
  .map(([key, value]) => ' ' + key + '="' + escape(value) + '"').join('');

// The expanded-folder snapshot is already location- and content-checked by
// readFlaSourceBytes. Do not send the snapshot itself: it can include sibling
// projects, notes and a path-bound comment. Work only from its in-memory index.
export async function selectedXflCopy(bytes: Uint8Array, targets: Target[], limit: number) {
  const entries = new Map(indexFlaArchive(bytes).entries.map(entry => [entry.name, entry]));
  const definitions = new Map<string, { name: string; xml: string; sourceLibraryItemName: string; userLabel: string }>();
  for (const [name, entry] of entries) {
    if (!/^LIBRARY\/.+\.xml$/iu.test(name)) continue;
    const xml = await readFlaArchiveEntryTextAsync(bytes, entry);
    const reader = definitionReader(name);
    reader.parser.write(xml).close();
    const symbol = reader.result();
    if (symbol) definitions.set(symbol.sourceLibraryItemName, { name, xml, ...symbol });
  }
  const aliases = makeSymbolAliasIndex(definitions.values());
  const symbols = new Set<string>(), scenes = new Set<number>();
  const media = new Map<string, Media | null>(), needed = new Set<string>();
  for (const target of targets) {
    if (target.sourceTimelineIndex === undefined) symbols.add(target.libraryItemName);
    else scenes.add(target.sourceTimelineIndex);
  }
  // The renderer may fall back to a basename. Never let an outside reference
  // borrow a same-named local symbol or leave a machine path in the copy.
  const outside = (value: string) => /^(?:[a-z][a-z\d+.-]*:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(value.trim());
  let settings = '';
  // Keep authored geometry, frame timing and visible text. Omit other scenes,
  // private metadata, scripts, source-machine paths and the unfiltered tables.
  function drawing(xml: string, document: boolean) {
    const parser = new SaxesParser();
    let result = '', skip = 0, depth = 0, scene = -1, characters = false, table = '';
    const last = Math.max(-1, ...scenes);
    parser.on('doctype', () => { throw invalid(); });
    parser.on('opentag', ({ name, attributes: attrs, isSelfClosing }) => {
      depth++;
      if (skip) { skip++; return; }
      if (document && depth === 1) {
        if (name !== 'DOMDocument') throw invalid();
        settings = attributes(Object.fromEntries(Object.entries(attrs).filter(([key]) =>
          ['width', 'height', 'frameRate', 'backgroundColor'].includes(key))));
        return;
      }
      if (document && depth === 2) {
        table = name;
        if (name === 'media') return;
        if (name !== 'timelines') { skip++; return; }
      }
      if (document && depth === 3 && table === 'media') {
        const key = attrs.name;
        if (key && (name === 'DOMBitmapItem' || name === 'DOMSoundItem'))
          media.set(key, media.has(key) ? null : { tag: name, attributes: attrs });
        skip++; return;
      }
      if (document && depth === 3) {
        if (name !== 'DOMTimeline') { skip++; return; }
        if (!scenes.has(++scene)) {
          if (scene < last) result += '<DOMTimeline><layers/></DOMTimeline>';
          skip++; return;
        }
      }
      if (/^(metadata|persistentData|script|DOMScript|Actionscript|data|description|notes?)$/iu.test(name)) { skip++; return; }
      if (name === 'DOMSymbolInstance' && attrs.libraryItemName && attrs.libraryItemName !== '__Camera__')
        symbols.add(attrs.libraryItemName);
      if (name === 'DOMBitmapInstance' && attrs.libraryItemName) needed.add(attrs.libraryItemName);
      if (attrs.bitmapPath) needed.add(attrs.bitmapPath);
      if (attrs.soundName) needed.add(attrs.soundName);
      if (name === 'DOMVideoInstance' || name === 'PaintBrushStroke') throw invalid();
      if (name === 'characters') characters = true;
      const retained = Object.fromEntries(Object.entries(attrs).filter(([key]) =>
        !/external|sourceFile|filePath|url|href|comment|description|author|metadata|linkage|^xmlns|^notes?$/iu.test(key)));
      if (Object.values(retained).some(outside)) throw invalid();
      result += '<' + name + attributes(retained) + (isSelfClosing ? '/>' : '>');
    });
    parser.on('closetag', ({ name, isSelfClosing }) => {
      if (name === 'characters') characters = false;
      if (skip) skip--;
      else if (!isSelfClosing && (!document || depth > 1 && !(depth === 2 && name === 'media'))) result += '</' + name + '>';
      depth--;
    });
    const text = (value: string) => { if (!skip && characters) result += escape(value); };
    parser.on('text', text);
    parser.on('cdata', text);
    parser.write(xml).close();
    if (document && last > scene) throw invalid();
    return result;
  }

  const zip = new JSZip();
  let remaining = limit;
  function put(name: string, content: string | Uint8Array) {
    if (zip.file(name)) return;
    remaining -= Buffer.byteLength(content);
    if (remaining < 0) throw invalid();
    zip.file(name, content, { date: new Date('1980-01-01T00:00:00Z'), createFolders: false });
  }

  const timelines = drawing(await readFlaArchiveEntryTextAsync(bytes, entries.get('DOMDocument.xml')!), true);
  let includes = '', items = '';
  // The set grows as selected symbols reference other library symbols. Emit
  // each resolved definition once, including cycles and authored aliases.
  for (const ref of symbols) {
    if (outside(ref)) throw invalid();
    const key = resolveSymbolAlias(aliases, ref);
    const item = key && definitions.get(key);
    if (!item) throw invalid();
    if (zip.file(item.name)) continue;
    put(item.name, drawing(item.xml, false));
    includes += '<Include href="' + escape(item.name.slice('LIBRARY/'.length)) + '"/>';
  }
  for (const ref of needed) {
    const item = media.get(ref);
    if (!item) throw invalid();
    const attrs = item.attributes;
    const dataKey = item.tag === 'DOMBitmapItem' ? 'bitmapDataHRef' : 'soundDataHRef';
    const binary = attrs[dataKey];
    const href = attrs.href || ref;
    const data = binary && /\.dat$/iu.test(binary) && entries.get('bin/' + binary);
    const entry = data || (/\.(png|jpe?g|gif|bmp|wav|mp3|aiff?)$/iu.test(href) && entries.get('LIBRARY/' + href));
    if (!entry) throw invalid();
    put(entry.name, readSelectedFlaArchiveEntry(bytes, entry, limit));
    const fields = Object.fromEntries(Object.entries(attrs).filter(([key]) =>
      ['name', 'frameRight', 'frameBottom', 'allowSmoothing', 'compressionType', 'format', 'sampleCount'].includes(key)));
    if (data) fields[dataKey] = binary!;
    else fields.href = href;
    items += '<' + item.tag + attributes(fields) + '/>';
  }
  put('DOMDocument.xml', '<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/"' + settings +
    '><media>' + items + '</media><symbols>' + includes + '</symbols>' + timelines + '</DOMDocument>');
  const result = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
  if (result.length > limit) throw invalid();
  return result;
}
