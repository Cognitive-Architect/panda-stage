import { crc32 } from 'node:zlib';
import type { Readable } from 'node:stream';
import JSZip from 'jszip';
import { SaxesParser } from 'saxes';
import { fromBufferPromise } from 'yauzl';
import { FLA_IMPORT_LIMITS as limits } from '../../shared/fla-import-api';
import { classifyForFlaRecovery, normalizeRecoveryCandidate } from './fla-recovery-classifier.js';

function escapeAttribute(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
    .replaceAll('\r', '&#13;').replaceAll('\n', '&#10;').replaceAll('\t', '&#9;');
}

// A symbol is resolved from LIBRARY/*.xml. The huge stage is never recreated
// as a partial scene. Only the original document settings and tables survive.
async function libraryHeader(stream: Readable, signal: AbortSignal, expectedCrc: number) {
  const parser = new SaxesParser({ xmlns: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const tables = new Set(['media', 'symbols', 'folders']);
  let xml = '', depth = 0, keep = false, size = 0, checksum = 0;
  parser.on('doctype', () => { throw Error('Unexpected document type.'); });
  parser.on('opentag', tag => {
    depth++;
    if (depth === 1 && tag.local !== 'DOMDocument') throw Error('Invalid root.');
    if (depth === 2) keep = tables.has(tag.local);
    if (depth > 1 && !keep) return;
    xml += '<' + tag.name;
    for (const attribute of Object.values(tag.attributes)) {
      xml += ' ' + attribute.name + '="' + escapeAttribute(attribute.value) + '"';
    }
    xml += '>';
    if (xml.length > limits.maxXmlBytes) throw Error('Large library header.');
  });
  parser.on('closetag', tag => {
    if (depth === 1 || keep) xml += '</' + tag.name + '>';
    depth--;
  });
  for await (const chunk of stream) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > limits.maxSourceBytes) throw Error('Stage exceeds streaming budget.');
    checksum = crc32(chunk, checksum);
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.write(decoder.decode()).close();
  if (checksum !== expectedCrc || Buffer.byteLength(xml) > limits.maxXmlBytes) throw Error('Invalid document.');
  return xml;
}

/** Called only after normal preflight failed on a selected symbol. The result
 * must pass the original strict preflight before any parser session can start. */
export async function isolateLargeFlaLibrary(bytes: Uint8Array, signal: AbortSignal) {
  try {
    // The classifier measures byte ranges without expanding them. Only the
    // streamed document may exceed the ordinary per-entry expansion limit.
    const classification = classifyForFlaRecovery(bytes, { maxSingleEntryBytes: limits.maxSourceBytes });
    if (classification.state !== 'STRICT_VALID' && classification.state !== 'RECOVERY_CANDIDATE') return;
    const recovery = normalizeRecoveryCandidate(bytes, classification);
    if (classification.state === 'RECOVERY_CANDIDATE' && !recovery.applied) return;
    const input = recovery.applied ? recovery.bytes : bytes;
    const archive = await fromBufferPromise(Buffer.from(input.buffer, input.byteOffset, input.byteLength));
    let document;
    try {
      for await (const entry of archive.eachEntry()) {
        signal.throwIfAborted();
        if (entry.fileName === 'DOMDocument.xml') document = entry;
        else if (entry.uncompressedSize > limits.maxSingleEntryBytes ||
          (/\.xml$/iu.test(entry.fileName) && entry.uncompressedSize > limits.maxXmlBytes)) return;
      }
      if (!document || document.uncompressedSize <= limits.maxXmlBytes) return;
      const header = await libraryHeader(await archive.openReadStreamPromise(document), signal, document.crc32);
      const zip = await JSZip.loadAsync(input);
      if (Object.keys(zip.files).length !== archive.entryCount) return;
      zip.file('DOMDocument.xml', header, { date: new Date(1980, 0, 1), createFolders: false });
      const packed = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }, () => signal.throwIfAborted());
      signal.throwIfAborted();
      return { bytes: packed, classification };
    } finally { archive.close(); }
  } catch {
    signal.throwIfAborted();
    // Let normal preflight report the original cause.
    return;
  }
}
