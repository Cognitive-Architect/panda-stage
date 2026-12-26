import { basename } from 'node:path';
import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { SaxesParser } from 'saxes';
import { fromFdPromise } from 'yauzl';
import { FLA_IMPORT_LIMITS } from '../../shared/fla-import-api';
import { selectedSourceVersion } from './selected-source-version';

export class StageDocumentTooLarge extends Error {}

export type StageSymbol = {
  libraryItemName: string;
  scene: string;
  sceneIndex: number;
  layer: string;
  frame: number;
  occurrences: number;
};

const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');

export function stageSymbolMatcher(phrase: string) {
  const literal = fold(phrase);
  const terms = phrase.normalize('NFKC').trim().replace(/^(?:帮我)?找(?:一下)?/u, '')
    .split(/[\s\p{P}的]+/u).map(fold).filter(Boolean);
  return ({ libraryItemName }: StageSymbol) => {
    const name = fold(libraryItemName);
    return !phrase || (literal.length > 0 && name.includes(literal)) || (terms.length > 0 && terms.every(term => name.includes(term)));
  };
}

/** A stage reference is evidence of placement, not a validated render or import target. */
async function readPlacementXml(stream: Readable, signal: AbortSignal) {
  const parser = new SaxesParser({ xmlns: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stack: string[] = [];
  const found = new Map<string, StageSymbol>();
  let scene = '', layer = '', sceneIndex = 0, frame = 0;
  let size = 0;
  parser.on('doctype', () => { throw new Error('Unexpected document type in XFL.'); });
  parser.on('opentag', tag => {
    stack.push(tag.local);
    const depth = stack.length;
    if (depth === 1 && tag.local !== 'DOMDocument') throw new Error('Not an XFL document.');
    if (depth === 3 && stack[1] === 'timelines' && tag.local === 'DOMTimeline') {
      scene = tag.attributes.name?.value ?? '';
      sceneIndex++;
    }
    if (depth === 5 && tag.local === 'DOMLayer') layer = tag.attributes.name?.value ?? '';
    if (depth === 7 && tag.local === 'DOMFrame') frame = Number(tag.attributes.index?.value ?? 0) + 1;
    if (tag.local !== 'DOMSymbolInstance' || depth < 9 || stack[1] !== 'timelines' || stack[2] !== 'DOMTimeline' ||
        stack[3] !== 'layers' || stack[4] !== 'DOMLayer' || stack[5] !== 'frames' || stack[6] !== 'DOMFrame' ||
        stack[7] !== 'elements' || !Number.isSafeInteger(frame) || frame < 1) return;
    const libraryItemName = tag.attributes.libraryItemName?.value;
    if (!libraryItemName || libraryItemName === '__Camera__') return;
    const previous = found.get(libraryItemName);
    if (previous) previous.occurrences++;
    else found.set(libraryItemName, { libraryItemName, scene, sceneIndex, layer, frame, occurrences: 1 });
  });
  parser.on('closetag', () => { stack.pop(); });
  for await (const chunk of stream) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > FLA_IMPORT_LIMITS.maxXmlBytes) throw new StageDocumentTooLarge();
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.write(decoder.decode()).close();
  return [...found.values()];
}

export async function readFlaStageSymbols(source: string, version: string, signal: AbortSignal) {
  const file = await open(source, 'r');
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || selectedSourceVersion(info) !== version) throw new Error('FLA source changed.');
    if (basename(source).toLowerCase() === 'domdocument.xml') {
      if (info.size > BigInt(FLA_IMPORT_LIMITS.maxXmlBytes)) throw new StageDocumentTooLarge();
      const rows = await readPlacementXml(file.createReadStream({ autoClose: false }), signal);
      if (selectedSourceVersion(await file.stat({ bigint: true })) !== version) throw new Error('XFL source changed.');
      return rows;
    }
    // The FileHandle owns this descriptor. Never extract the archive to disk.
    const archive = await fromFdPromise(file.fd, { autoClose: false });
    if (archive.entryCount > FLA_IMPORT_LIMITS.maxZipEntries) throw new Error('Too many archive entries.');
    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      if (entry.fileName !== 'DOMDocument.xml') continue;
      if (entry.uncompressedSize > FLA_IMPORT_LIMITS.maxXmlBytes) throw new StageDocumentTooLarge();
      const rows = await readPlacementXml(await archive.openReadStreamPromise(entry), signal);
      if (selectedSourceVersion(await file.stat({ bigint: true })) !== version) throw new Error('FLA source changed.');
      return rows;
    }
    throw new Error('Missing DOMDocument.xml.');
  } finally { await file.close(); }
}
