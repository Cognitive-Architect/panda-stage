import { basename } from 'node:path';
import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { SaxesParser } from 'saxes';
import { fromBufferPromise, fromFdPromise } from 'yauzl';
import { readZipFla } from './fla-library-zip';
import { FLA_IMPORT_LIMITS } from '../../shared/fla-import-api';
import { expandedXflLibraryEntries } from './fla-import-preflight-service';
import { definitionReader, resolveLibrarySymbols, type SymbolDefinition } from './fla-library-symbols';
import { selectedSourceVersion } from './selected-source-version';

export class StageDocumentTooLarge extends Error {}

// The search parser streams the stage, discards drawing data and keeps
// references only. Full imports and library definitions keep their XML cap.
const STREAMED_STAGE_BYTES = FLA_IMPORT_LIMITS.maxSourceBytes;

export type StageScene = { name: string; sourceTimelineIndex: number; layerCount: number; frameCount: number };

export type StageSymbol = {
  libraryItemName: string;
  scene: string;
  sceneIndex: number;
  layer: string;
  frame: number;
  occurrences: number;
};

export const foldSymbolName = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');

export function stageSymbolMatcher(phrase: string) {
  const literal = foldSymbolName(phrase);
  const terms = phrase.normalize('NFKC').trim().replace(/^(?:帮我)?找(?:一下)?/u, '')
    .split(/[\s\p{P}的]+/u).map(foldSymbolName).filter(Boolean);
  const maybeIn = (name: string) => !phrase || (literal.length > 0 && name.includes(literal)) ||
    (terms.length > 0 && terms.every(term => name.includes(term)));
  const matches = ({ libraryItemName, displayName }: { libraryItemName: string; displayName?: string }) =>
    maybeIn(foldSymbolName(libraryItemName)) || (!!displayName && maybeIn(foldSymbolName(displayName)));
  // On a combined name list this predicate can only rule out a file.
  // The exact test still checks each library path and authored name separately.
  return Object.assign(matches, { maybeIn });
}

async function readXml(stream: Readable | Buffer[], parser: SaxesParser<{ xmlns: true }>, signal: AbortSignal,
  maxBytes: number = FLA_IMPORT_LIMITS.maxXmlBytes) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  for await (const chunk of stream) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > maxBytes) throw new StageDocumentTooLarge();
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.write(decoder.decode()).close();
}

/** A stage reference is evidence of placement, not a validated render or import target. */
async function readPlacementXml(stream: Readable, signal: AbortSignal, scenes?: StageScene[]) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  const found = new Map<string, StageSymbol>();
  let scene = '', layer = '', sceneIndex = 0, frame = 0;
  parser.on('doctype', () => { throw new Error('Unexpected document type in XFL.'); });
  parser.on('opentag', tag => {
    stack.push(tag.local);
    const depth = stack.length;
    if (depth === 1 && tag.local !== 'DOMDocument') throw new Error('Not an XFL document.');
    if (depth === 3 && stack[1] === 'timelines' && tag.local === 'DOMTimeline') {
      scene = tag.attributes.name?.value ?? '';
      scenes?.push({ name: scene, sourceTimelineIndex: sceneIndex, layerCount: 0, frameCount: 0 });
      sceneIndex++;
    }
    if (scenes) {
      const active = scenes[sceneIndex - 1];
      if (!active || stack[1] !== 'timelines' || stack[2] !== 'DOMTimeline' || stack[3] !== 'layers' || stack[4] !== 'DOMLayer') return;
      if (depth === 5) active.layerCount++;
      if (depth === 7 && stack[5] === 'frames' && tag.local === 'DOMFrame') {
        const start = Number(tag.attributes.index?.value ?? 0);
        const duration = Number(tag.attributes.duration?.value ?? 1);
        if (Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(duration) && duration > 0 &&
            Number.isSafeInteger(start + duration)) active.frameCount = Math.max(active.frameCount, start + duration);
      }
      return;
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
  await readXml(stream, parser, signal, STREAMED_STAGE_BYTES);
  return [...found.values()];
}

export async function readFlaStageSymbols(source: string, version: string, signal: AbortSignal, deep = false, memberVersion?: string, scenes?: StageScene[]) {
  const file = await open(source, 'r');
  let stage: StageSymbol[] | undefined;
  const definitions: SymbolDefinition[] = [];
  let incomplete = false;
  const collect = async (name: string, stream: Readable | Buffer[]) => {
    try {
      const reader = definitionReader(name);
      await readXml(stream, reader.parser, signal);
      const item = reader.result();
      if (item && item.sourceLibraryItemName !== '__Camera__') definitions.push(item);
    } catch {
      signal.throwIfAborted();
      incomplete = true;
    }
  };
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || selectedSourceVersion(info) !== version) throw new Error('FLA source changed.');
    if (basename(source).toLowerCase() === 'domdocument.xml') {
      if (info.size > BigInt(FLA_IMPORT_LIMITS.maxXmlBytes)) throw new StageDocumentTooLarge();
      stage = await readPlacementXml(file.createReadStream({ autoClose: false }), signal, scenes);
      if (deep) {
        for await (const entry of expandedXflLibraryEntries(source, signal)) await collect(entry.name, [entry.bytes]);
      }
    } else {
      // The FileHandle owns this descriptor. Never extract the archive to disk.
      const archive = memberVersion
        ? await fromBufferPromise((await readZipFla(source, memberVersion, signal)).bytes)
        : await fromFdPromise(file.fd, { autoClose: false });
      if (archive.entryCount > FLA_IMPORT_LIMITS.maxZipEntries) throw new Error('Too many archive entries.');
      let expanded = 0;
      for await (const entry of archive.eachEntry()) {
        signal.throwIfAborted();
        if (entry.fileName === 'DOMDocument.xml') {
          if (entry.uncompressedSize > STREAMED_STAGE_BYTES) throw new StageDocumentTooLarge();
          stage = await readPlacementXml(await archive.openReadStreamPromise(entry), signal, scenes);
          if (!deep) break;
        } else if (deep && /^LIBRARY\/.*\.xml$/iu.test(entry.fileName)) {
          if (entry.uncompressedSize > FLA_IMPORT_LIMITS.maxXmlBytes ||
            expanded + entry.uncompressedSize > FLA_IMPORT_LIMITS.maxExpandedArchiveBytes) {
            incomplete = true;
            continue;
          }
          expanded += entry.uncompressedSize;
          await collect(entry.fileName, await archive.openReadStreamPromise(entry));
        }
      }
    }
    if (!stage) throw new Error('Missing DOMDocument.xml.');
    if (selectedSourceVersion(await file.stat({ bigint: true })) !== version) throw new Error('FLA source changed.');
    return deep ? resolveLibrarySymbols(stage, definitions, incomplete) : { rows: stage, incomplete };
  } finally { await file.close(); }
}
