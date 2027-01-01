import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  assertSelfContainedDref,
  findBox,
  iterateMp4Boxes,
  parseEditListMediaTime,
  parseMp4VideoFile,
  parseTrackSampleTable,
  type Mp4SampleEntry,
} from './mp4-inspector';

export interface Mp4VideoSampleInput {
  readonly data: Uint8Array;
  readonly duration: number;
  readonly ctsOffset: number;
  readonly isSync: boolean;
}

export interface Mp4VideoTrackInput {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly timescale: number;
  readonly avcC: Uint8Array;
  readonly colr?: Uint8Array;
  readonly samples: readonly Mp4VideoSampleInput[];
}

export interface Mp4AudioSampleInput {
  readonly data: Uint8Array;
  readonly duration: number;
}

export interface Mp4AudioTrackInput {
  readonly sampleRate: number;
  readonly channels: number;
  readonly audioSpecificConfig: Uint8Array;
  readonly editMediaTime?: number;
  readonly samples: readonly Mp4AudioSampleInput[];
}

export interface ParsedMp4AudioTrack {
  readonly sampleRate: number;
  readonly channels: number;
  readonly timescale: number;
  readonly durationTs: number;
  readonly audioSpecificConfig: Uint8Array;
  readonly editMediaTime: number;
  readonly samples: readonly Mp4SampleEntry[];
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function u16(v: number): Uint8Array {
  const b = new Uint8Array(2);
  b[0] = (v >>> 8) & 0xff;
  b[1] = v & 0xff;
  return b;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = (v >>> 24) & 0xff;
  b[1] = (v >>> 16) & 0xff;
  b[2] = (v >>> 8) & 0xff;
  b[3] = v & 0xff;
  return b;
}

function i32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v, false);
  return b;
}

function u64(v: number): Uint8Array {
  const b = new Uint8Array(8);
  const hi = Math.floor(v / 0x100000000);
  const lo = v >>> 0;
  const dv = new DataView(b.buffer);
  dv.setUint32(0, hi, false);
  dv.setUint32(4, lo, false);
  return b;
}

function ascii(str: string): Uint8Array {
  const b = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) b[i] = str.charCodeAt(i) & 0xff;
  return b;
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  let size = 8;
  for (const p of payloads) size += p.byteLength;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, size, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let off = 8;
  for (const p of payloads) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...payloads: Uint8Array[]): Uint8Array {
  const head = new Uint8Array(4);
  head[0] = version & 0xff;
  head[1] = (flags >>> 16) & 0xff;
  head[2] = (flags >>> 8) & 0xff;
  head[3] = flags & 0xff;
  return box(type, head, ...payloads);
}

const IDENTITY_MATRIX = new Uint8Array([
  0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0x00, 0x00, 0x00,
]);

function encodeStts(durations: readonly number[]): Uint8Array {
  const runs: Array<[number, number]> = [];
  for (const d of durations) {
    const last = runs[runs.length - 1];
    if (last && last[1] === d) last[0]++;
    else runs.push([1, d]);
  }
  const payload = new Uint8Array(4 + runs.length * 8);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    dv.setUint32(4 + i * 8, runs[i]![0], false);
    dv.setUint32(8 + i * 8, runs[i]![1], false);
  }
  return fullBox('stts', 0, 0, payload);
}

function encodeCtts(offsets: readonly number[]): Uint8Array | null {
  let hasNonZero = false;
  let hasNegative = false;
  for (const o of offsets) {
    if (o !== 0) hasNonZero = true;
    if (o < 0) hasNegative = true;
  }
  if (!hasNonZero) return null;
  const runs: Array<[number, number]> = [];
  for (const o of offsets) {
    const last = runs[runs.length - 1];
    if (last && last[1] === o) last[0]++;
    else runs.push([1, o]);
  }
  const payload = new Uint8Array(4 + runs.length * 8);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    dv.setUint32(4 + i * 8, runs[i]![0], false);
    if (hasNegative) dv.setInt32(8 + i * 8, runs[i]![1], false);
    else dv.setUint32(8 + i * 8, runs[i]![1], false);
  }
  return fullBox('ctts', hasNegative ? 1 : 0, 0, payload);
}

function encodeStss(syncIndices1Based: readonly number[]): Uint8Array {
  const payload = new Uint8Array(4 + syncIndices1Based.length * 4);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, syncIndices1Based.length, false);
  for (let i = 0; i < syncIndices1Based.length; i++) {
    dv.setUint32(4 + i * 4, syncIndices1Based[i]!, false);
  }
  return fullBox('stss', 0, 0, payload);
}

function encodeStsz(sizes: readonly number[]): Uint8Array {
  const payload = new Uint8Array(8 + sizes.length * 4);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, 0, false); // sample_size = 0 (variable)
  dv.setUint32(4, sizes.length, false);
  for (let i = 0; i < sizes.length; i++) {
    dv.setUint32(8 + i * 4, sizes[i]!, false);
  }
  return fullBox('stsz', 0, 0, payload);
}

function encodeStscSingleChunk(sampleCount: number): Uint8Array {
  const payload = new Uint8Array(16);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, 1, false); // entry_count = 1
  dv.setUint32(4, 1, false); // first_chunk = 1
  dv.setUint32(8, sampleCount, false);
  dv.setUint32(12, 1, false); // sample_description_index = 1
  return fullBox('stsc', 0, 0, payload);
}

function encodeChunkOffsetBox(offset: number, use64: boolean): Uint8Array {
  if (use64) {
    return fullBox('co64', 0, 0, u32(1), u64(offset));
  }
  return fullBox('stco', 0, 0, u32(1), u32(offset));
}

function encodeDinf(): Uint8Array {
  const url = fullBox('url ', 0, 1); // self-contained
  const dref = fullBox('dref', 0, 0, u32(1), url);
  return box('dinf', dref);
}

function encodeDescriptor(tag: number, payload: Uint8Array): Uint8Array {
  const lenBytes: number[] = [];
  let remaining = payload.byteLength;
  do {
    lenBytes.unshift(remaining & 0x7f);
    remaining >>>= 7;
  } while (remaining > 0);
  for (let i = 0; i < lenBytes.length - 1; i++) lenBytes[i]! |= 0x80;
  const out = new Uint8Array(1 + lenBytes.length + payload.byteLength);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(payload, 1 + lenBytes.length);
  return out;
}

function encodeEsds(audioSpecificConfig: Uint8Array, bitrate = 192_000): Uint8Array {
  const decSpecific = encodeDescriptor(0x05, audioSpecificConfig);
  const decConfigPayload = concatBytes([
    new Uint8Array([0x40, 0x15, 0x00, 0x00, 0x00]), // MPEG-4 Audio, AudioStream, bufferSizeDB=0
    u32(bitrate),
    u32(bitrate),
    decSpecific,
  ]);
  const decConfig = encodeDescriptor(0x04, decConfigPayload);
  const slConfig = encodeDescriptor(0x06, new Uint8Array([0x02]));
  const esDescr = encodeDescriptor(0x03, concatBytes([
    new Uint8Array([0x00, 0x02, 0x00]), // ES_ID=2, flags=0
    decConfig,
    slConfig,
  ]));
  return fullBox('esds', 0, 0, esDescr);
}

function buildVideoTrak(
  trackId: number,
  video: Mp4VideoTrackInput,
  mvhdTimescale: number,
  chunkOffset: number,
  use64: boolean,
): Uint8Array {
  const totalDurationTs = video.samples.reduce((sum, s) => sum + s.duration, 0);
  const mvhdDuration = Math.round((totalDurationTs * mvhdTimescale) / video.timescale);
  const tkhd = fullBox('tkhd', 0, 3, concatBytes([
    u32(0), u32(0), u32(trackId), u32(0), u32(mvhdDuration),
    new Uint8Array(8), // reserved
    u16(0), u16(0), u16(0), u16(0), // layer, altGroup, volume, reserved
    IDENTITY_MATRIX,
    u32(video.width << 16),
    u32(video.height << 16),
  ]));

  // Determine if B-frame composition shift needs an edts/elst box so start_pts === 0.
  let minRawPts = Number.POSITIVE_INFINITY;
  let dtsAcc = 0;
  for (const s of video.samples) {
    const rawPts = dtsAcc + s.ctsOffset;
    if (rawPts < minRawPts) minRawPts = rawPts;
    dtsAcc += s.duration;
  }
  const editMediaTime = Number.isFinite(minRawPts) && minRawPts > 0 ? minRawPts : 0;
  const edts = editMediaTime > 0
    ? box('edts', fullBox('elst', 0, 0, u32(1), u32(mvhdDuration), i32(editMediaTime), u16(1), u16(0)))
    : null;

  const mdhd = fullBox('mdhd', 0, 0, concatBytes([
    u32(0), u32(0), u32(video.timescale), u32(totalDurationTs), u16(0x55c4), u16(0),
  ]));
  const hdlr = fullBox('hdlr', 0, 0, concatBytes([
    u32(0), ascii('vide'), new Uint8Array(12), ascii('VideoHandler\0'),
  ]));
  const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));

  const avc1Header = new Uint8Array(78);
  const avc1Dv = new DataView(avc1Header.buffer);
  avc1Dv.setUint16(6, 1, false); // data_reference_index
  avc1Dv.setUint16(24, video.width, false);
  avc1Dv.setUint16(26, video.height, false);
  avc1Dv.setUint32(28, 0x00480000, false); // horizresolution 72 dpi
  avc1Dv.setUint32(32, 0x00480000, false); // vertresolution 72 dpi
  avc1Dv.setUint16(40, 1, false); // frame_count
  avc1Dv.setUint16(74, 0x0018, false); // depth 24
  avc1Dv.setInt16(76, -1, false); // pre_defined
  const avc1Children: Uint8Array[] = [box('avcC', video.avcC)];
  if (video.colr) avc1Children.push(box('colr', video.colr));
  const avc1 = box('avc1', avc1Header, ...avc1Children);
  const stsd = fullBox('stsd', 0, 0, u32(1), avc1);

  const durations = video.samples.map((s) => s.duration);
  const ctsOffsets = video.samples.map((s) => s.ctsOffset);
  const sizes = video.samples.map((s) => s.data.byteLength);
  const syncs: number[] = [];
  for (let i = 0; i < video.samples.length; i++) {
    if (video.samples[i]!.isSync) syncs.push(i + 1);
  }

  const stblChildren: Uint8Array[] = [stsd, encodeStts(durations)];
  if (syncs.length > 0) {
    stblChildren.push(encodeStss(syncs));
  }
  const ctts = encodeCtts(ctsOffsets);
  if (ctts) stblChildren.push(ctts);
  stblChildren.push(
    encodeStscSingleChunk(video.samples.length),
    encodeStsz(sizes),
    encodeChunkOffsetBox(chunkOffset, use64),
  );

  const stbl = box('stbl', ...stblChildren);
  const minf = box('minf', vmhd, encodeDinf(), stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  return edts ? box('trak', tkhd, edts, mdia) : box('trak', tkhd, mdia);
}

function buildAudioTrak(
  trackId: number,
  audio: Mp4AudioTrackInput,
  mvhdTimescale: number,
  chunkOffset: number,
  use64: boolean,
): Uint8Array {
  const totalDurationTs = audio.samples.reduce((sum, s) => sum + s.duration, 0);
  const editMediaTime = audio.editMediaTime && audio.editMediaTime > 0 ? audio.editMediaTime : 0;
  const effectiveDurationTs = Math.max(0, totalDurationTs - editMediaTime);
  const mvhdDuration = Math.round((effectiveDurationTs * mvhdTimescale) / audio.sampleRate);
  const tkhd = fullBox('tkhd', 0, 3, concatBytes([
    u32(0), u32(0), u32(trackId), u32(0), u32(mvhdDuration),
    new Uint8Array(8),
    u16(0), u16(1), u16(0x0100), u16(0), // volume = 1.0 (fixed 8.8)
    IDENTITY_MATRIX,
    u32(0), u32(0),
  ]));
  const edts = editMediaTime > 0
    ? box('edts', fullBox('elst', 0, 0, u32(1), u32(mvhdDuration), i32(editMediaTime), u16(1), u16(0)))
    : null;
  const mdhd = fullBox('mdhd', 0, 0, concatBytes([
    u32(0), u32(0), u32(audio.sampleRate), u32(totalDurationTs), u16(0x55c4), u16(0),
  ]));
  const hdlr = fullBox('hdlr', 0, 0, concatBytes([
    u32(0), ascii('soun'), new Uint8Array(12), ascii('SoundHandler\0'),
  ]));
  const smhd = fullBox('smhd', 0, 0, new Uint8Array(4));

  const mp4aHeader = new Uint8Array(28);
  const dv = new DataView(mp4aHeader.buffer);
  dv.setUint16(6, 1, false); // data_reference_index
  dv.setUint16(16, audio.channels, false);
  dv.setUint16(18, 16, false); // sampleSize
  dv.setUint32(24, (audio.sampleRate << 16) >>> 0, false);
  const mp4a = box('mp4a', mp4aHeader, encodeEsds(audio.audioSpecificConfig));
  const stsd = fullBox('stsd', 0, 0, u32(1), mp4a);

  const durations = audio.samples.map((s) => s.duration);
  const sizes = audio.samples.map((s) => s.data.byteLength);
  const stbl = box(
    'stbl',
    stsd,
    encodeStts(durations),
    encodeStscSingleChunk(audio.samples.length),
    encodeStsz(sizes),
    encodeChunkOffsetBox(chunkOffset, use64),
  );
  const minf = box('minf', smhd, encodeDinf(), stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  return edts ? box('trak', tkhd, edts, mdia) : box('trak', tkhd, mdia);
}

/**
 * Build a complete single-pass +faststart (ftyp -> moov -> mdat) ISO BMFF MP4 file
 * in memory from raw AVCC H.264 video samples and optional raw AAC audio frames.
 */
export function buildFaststartMp4(input: {
  readonly video: Mp4VideoTrackInput;
  readonly audio?: Mp4AudioTrackInput;
}): Uint8Array {
  const { video, audio } = input;
  if (video.samples.length === 0) throw new Error('Cannot build MP4 with zero video samples.');

  const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isomiso2avc1mp41'));
  const mvhdTimescale = 1000;
  const videoTotalTs = video.samples.reduce((sum, s) => sum + s.duration, 0);
  const videoMs = Math.round((videoTotalTs * mvhdTimescale) / video.timescale);
  const audioTotalTs = audio ? audio.samples.reduce((sum, s) => sum + s.duration, 0) : 0;
  const audioEditTs = audio && audio.editMediaTime && audio.editMediaTime > 0 ? audio.editMediaTime : 0;
  const audioEffectiveTs = Math.max(0, audioTotalTs - audioEditTs);
  const audioMs = audio ? Math.round((audioEffectiveTs * mvhdTimescale) / audio.sampleRate) : 0;
  const movieDuration = Math.max(videoMs, audioMs);

  let videoPayloadBytes = 0;
  for (const s of video.samples) videoPayloadBytes += s.data.byteLength;
  let audioPayloadBytes = 0;
  if (audio) {
    for (const s of audio.samples) audioPayloadBytes += s.data.byteLength;
  }
  const mdatPayloadBytes = videoPayloadBytes + audioPayloadBytes;
  const mdatHeaderBytes = mdatPayloadBytes + 8 > 0xffffffff ? 16 : 8;
  // Use 64-bit co64 only when payload approaches 4 GiB.
  const use64 = mdatPayloadBytes > 0xe0000000;

  const buildMoov = (videoOffset: number, audioOffset: number): Uint8Array => {
    const nextTrackId = audio ? 3 : 2;
    const mvhd = fullBox('mvhd', 0, 0, concatBytes([
      u32(0), u32(0), u32(mvhdTimescale), u32(movieDuration),
      u32(0x00010000), u16(0x0100), new Uint8Array(10),
      IDENTITY_MATRIX,
      new Uint8Array(24),
      u32(nextTrackId),
    ]));
    const traks: Uint8Array[] = [buildVideoTrak(1, video, mvhdTimescale, videoOffset, use64)];
    if (audio && audio.samples.length > 0) {
      traks.push(buildAudioTrak(2, audio, mvhdTimescale, audioOffset, use64));
    }
    return box('moov', mvhd, ...traks);
  };

  // Pass 1: measure exact moov size with placeholder offsets.
  const dummyMoov = buildMoov(0, 0);
  const mdatStart = ftyp.byteLength + dummyMoov.byteLength;
  const videoChunkOffset = mdatStart + mdatHeaderBytes;
  const audioChunkOffset = videoChunkOffset + videoPayloadBytes;

  // Pass 2: rebuild moov with exact final mdat offsets (identical byte length!).
  const finalMoov = buildMoov(videoChunkOffset, audioChunkOffset);
  if (finalMoov.byteLength !== dummyMoov.byteLength) {
    throw new Error('MP4 moov byte length changed across offset fixup.');
  }

  const totalBytes = mdatStart + mdatHeaderBytes + mdatPayloadBytes;
  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  out.set(ftyp, cursor); cursor += ftyp.byteLength;
  out.set(finalMoov, cursor); cursor += finalMoov.byteLength;

  const mdatDv = new DataView(out.buffer, cursor, mdatHeaderBytes);
  if (mdatHeaderBytes === 16) {
    mdatDv.setUint32(0, 1, false);
    out[cursor + 4] = 0x6d; out[cursor + 5] = 0x64; out[cursor + 6] = 0x61; out[cursor + 7] = 0x74;
    const totalMdat = 16 + mdatPayloadBytes;
    mdatDv.setUint32(8, Math.floor(totalMdat / 0x100000000), false);
    mdatDv.setUint32(12, totalMdat >>> 0, false);
  } else {
    mdatDv.setUint32(0, 8 + mdatPayloadBytes, false);
    out[cursor + 4] = 0x6d; out[cursor + 5] = 0x64; out[cursor + 6] = 0x61; out[cursor + 7] = 0x74;
  }
  cursor += mdatHeaderBytes;

  for (const s of video.samples) {
    out.set(s.data, cursor);
    cursor += s.data.byteLength;
  }
  if (audio) {
    for (const s of audio.samples) {
      out.set(s.data, cursor);
      cursor += s.data.byteLength;
    }
  }
  return out;
}

/** Build a standalone +faststart M4A (ISO BMFF audio-only) container from raw AAC frames. */
export function buildFaststartAudioM4a(audio: Mp4AudioTrackInput): Uint8Array {
  if (audio.samples.length === 0) throw new Error('Cannot build M4A with zero audio samples.');
  const ftyp = box('ftyp', ascii('M4A '), u32(0x200), ascii('M4A isomiso2'));
  const mvhdTimescale = 1000;
  const audioTotalTs = audio.samples.reduce((sum, s) => sum + s.duration, 0);
  const audioEditTs = audio.editMediaTime && audio.editMediaTime > 0 ? audio.editMediaTime : 0;
  const audioEffectiveTs = Math.max(0, audioTotalTs - audioEditTs);
  const movieDuration = Math.round((audioEffectiveTs * mvhdTimescale) / audio.sampleRate);
  let payloadBytes = 0;
  for (const s of audio.samples) payloadBytes += s.data.byteLength;
  const mdatHeaderBytes = payloadBytes + 8 > 0xffffffff ? 16 : 8;
  const use64 = payloadBytes > 0xe0000000;

  const buildMoov = (audioOffset: number): Uint8Array => {
    const mvhd = fullBox('mvhd', 0, 0, concatBytes([
      u32(0), u32(0), u32(mvhdTimescale), u32(movieDuration),
      u32(0x00010000), u16(0x0100), new Uint8Array(10),
      IDENTITY_MATRIX,
      new Uint8Array(24),
      u32(2),
    ]));
    return box('moov', mvhd, buildAudioTrak(1, audio, mvhdTimescale, audioOffset, use64));
  };

  const dummyMoov = buildMoov(0);
  const mdatStart = ftyp.byteLength + dummyMoov.byteLength;
  const audioChunkOffset = mdatStart + mdatHeaderBytes;
  const finalMoov = buildMoov(audioChunkOffset);
  const out = new Uint8Array(mdatStart + mdatHeaderBytes + payloadBytes);
  let cursor = 0;
  out.set(ftyp, cursor); cursor += ftyp.byteLength;
  out.set(finalMoov, cursor); cursor += finalMoov.byteLength;
  const mdatDv = new DataView(out.buffer, cursor, mdatHeaderBytes);
  if (mdatHeaderBytes === 16) {
    mdatDv.setUint32(0, 1, false);
    out[cursor + 4] = 0x6d; out[cursor + 5] = 0x64; out[cursor + 6] = 0x61; out[cursor + 7] = 0x74;
    const totalMdat = 16 + payloadBytes;
    mdatDv.setUint32(8, Math.floor(totalMdat / 0x100000000), false);
    mdatDv.setUint32(12, totalMdat >>> 0, false);
  } else {
    mdatDv.setUint32(0, 8 + payloadBytes, false);
    out[cursor + 4] = 0x6d; out[cursor + 5] = 0x64; out[cursor + 6] = 0x61; out[cursor + 7] = 0x74;
  }
  cursor += mdatHeaderBytes;
  for (const s of audio.samples) {
    out.set(s.data, cursor);
    cursor += s.data.byteLength;
  }
  return out;
}

function readDescriptorLen(buf: Uint8Array, start: number, end: number): { length: number; next: number } {
  let len = 0;
  let pos = start;
  for (let i = 0; i < 4; i++) {
    if (pos >= end) throw new Error('Truncated MPEG-4 descriptor length.');
    const b = buf[pos++]!;
    len = (len << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return { length: len, next: pos };
  }
  return { length: len, next: pos };
}

function extractAudioSpecificConfigFromEsds(buf: Uint8Array, start: number, end: number): Uint8Array {
  if (start + 4 > end) throw new Error('Truncated esds box.');
  // Skip version(1) + flags(3)
  let pos = start + 4;
  while (pos < end) {
    const tag = buf[pos++]!;
    const { length, next } = readDescriptorLen(buf, pos, end);
    const bodyEnd = next + length;
    if (bodyEnd > end) throw new Error('Truncated esds descriptor.');
    if (tag === 0x03) {
      // ES_Descriptor: ES_ID(2) + flags(1) + optional fields
      if (next + 3 > bodyEnd) throw new Error('Truncated ES_Descriptor.');
      let inner = next + 2;
      const flags = buf[inner++]!;
      if (flags & 0x80) inner += 2; // streamDependenceFlag
      if (flags & 0x40) {
        if (inner >= bodyEnd) throw new Error('Truncated ES_Descriptor URL length.');
        inner += 1 + buf[inner]!; // URL_Flag
      }
      if (flags & 0x20) inner += 2; // OCRstreamFlag
      if (inner > bodyEnd) throw new Error('Truncated ES_Descriptor optional fields.');
      pos = inner;
      continue;
    }
    if (tag === 0x04) {
      // DecoderConfigDescriptor: 13 bytes fixed header then sub-descriptors
      if (next + 13 > bodyEnd) throw new Error('Truncated DecoderConfigDescriptor.');
      pos = next + 13;
      continue;
    }
    if (tag === 0x05) {
      return buf.slice(next, bodyEnd);
    }
    pos = bodyEnd;
  }
  throw new Error('esds box does not contain AudioSpecificConfig (tag 0x05).');
}

/** Parse an AAC audio track from an M4A / MP4 buffer for zero-copy in-process muxing. */
export function parseMp4AudioFile(bytes: Uint8Array): ParsedMp4AudioTrack {
  const topBoxes = iterateMp4Boxes(bytes, 0, bytes.length);
  const moov = findBox(topBoxes, 'moov');
  if (!moov) throw new Error('M4A/MP4 missing moov.');
  const traks = iterateMp4Boxes(bytes, moov.dataStart, moov.dataEnd).filter((b) => b.type === 'trak');
  for (const trak of traks) {
    const trakChildren = iterateMp4Boxes(bytes, trak.dataStart, trak.dataEnd);
    const mdia = findBox(trakChildren, 'mdia');
    if (!mdia) continue;
    const mdiaChildren = iterateMp4Boxes(bytes, mdia.dataStart, mdia.dataEnd);
    const hdlr = findBox(mdiaChildren, 'hdlr');
    if (!hdlr || hdlr.dataStart + 12 > hdlr.dataEnd) continue;
    const handler = String.fromCharCode(
      bytes[hdlr.dataStart + 8]!, bytes[hdlr.dataStart + 9]!,
      bytes[hdlr.dataStart + 10]!, bytes[hdlr.dataStart + 11]!,
    );
    if (handler !== 'soun') continue;
    const mdhd = findBox(mdiaChildren, 'mdhd');
    const minf = findBox(mdiaChildren, 'minf');
    if (!mdhd || !minf || mdhd.dataStart + 1 > mdhd.dataEnd) continue;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const mdhdVer = bytes[mdhd.dataStart]!;
    if (mdhd.dataStart + (mdhdVer === 1 ? 32 : 20) > mdhd.dataEnd) {
      throw new Error('Truncated audio mdhd box.');
    }
    const timescale = mdhdVer === 1
      ? dv.getUint32(mdhd.dataStart + 20, false)
      : dv.getUint32(mdhd.dataStart + 12, false);
    const durationTs = mdhdVer === 1
      ? Number(dv.getBigUint64(mdhd.dataStart + 24, false))
      : dv.getUint32(mdhd.dataStart + 16, false);
    const minfChildren = iterateMp4Boxes(bytes, minf.dataStart, minf.dataEnd);
    assertSelfContainedDref(bytes, minfChildren);
    const stbl = findBox(minfChildren, 'stbl');
    if (!stbl) continue;
    const stblChildren = iterateMp4Boxes(bytes, stbl.dataStart, stbl.dataEnd);
    const stsd = findBox(stblChildren, 'stsd');
    if (!stsd || stsd.dataStart + 8 > stsd.dataEnd) continue;
    const entry = iterateMp4Boxes(bytes, stsd.dataStart + 8, stsd.dataEnd)[0];
    if (!entry || entry.type !== 'mp4a' || entry.dataStart + 28 > entry.dataEnd) continue;
    const channels = dv.getUint16(entry.dataStart + 16, false);
    const sampleRate = dv.getUint32(entry.dataStart + 24, false) >>> 16;
    const esds = findBox(iterateMp4Boxes(bytes, entry.dataStart + 28, entry.dataEnd), 'esds');
    if (!esds) continue;
    const audioSpecificConfig = extractAudioSpecificConfigFromEsds(bytes, esds.dataStart, esds.dataEnd);
    const editMediaTime = parseEditListMediaTime(bytes, trakChildren);
    const { samples } = parseTrackSampleTable(bytes, stblChildren, 0);
    return { sampleRate: sampleRate || timescale, channels, timescale, durationTs, audioSpecificConfig, editMediaTime, samples };
  }
  throw new Error('M4A/MP4 does not contain an AAC (mp4a) audio track.');
}

/**
 * Concatenate already-verified closed-GOP H.264 MP4 segments in-process into a single
 * deterministic +faststart MP4 without spawning FFmpeg or writing .ffconcat lists.
 */
export async function concatIndependentMp4Files(
  request: {
    readonly directory: string;
    readonly names: readonly string[];
    readonly frameCounts: readonly number[];
    readonly fps: number;
    readonly outputPath: string;
    readonly inMemorySegments?: ReadonlyMap<string, Uint8Array>;
  },
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const segments = await Promise.all(
    request.names.map(async (name, i) => {
      const memBytes = request.inMemorySegments?.get(name);
      const bytes = memBytes ?? await readFile(path.join(request.directory, name), { signal });
      signal?.throwIfAborted();
      const parsed = parseMp4VideoFile(bytes);
      if (parsed.samples.length !== request.frameCounts[i]) {
        throw new Error(`Segment ${name} sample count mismatch during in-process concat.`);
      }
      return { bytes, parsed };
    }),
  );
  signal?.throwIfAborted();

  const first = segments[0]!.parsed;
  const allSamples: Mp4VideoSampleInput[] = [];
  for (const { bytes, parsed } of segments) {
    if (
      parsed.avcCSha256 !== first.avcCSha256 ||
      parsed.width !== first.width ||
      parsed.height !== first.height ||
      parsed.timescale !== first.timescale
    ) {
      throw new Error('Independent MP4 segments have incompatible decoder configuration.');
    }
    for (const s of parsed.samples) {
      allSamples.push({
        data: bytes.subarray(s.offset, s.offset + s.size),
        duration: s.duration,
        ctsOffset: s.pts - s.dts,
        isSync: s.isSync,
      });
    }
  }

  const joined = buildFaststartMp4({
    video: {
      width: first.width,
      height: first.height,
      fps: request.fps,
      timescale: first.timescale,
      avcC: first.avcC,
      colr: first.colr,
      samples: allSamples,
    },
  });

  signal?.throwIfAborted();
  const staged = `${request.outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, joined, { flag: 'wx' });
    signal?.throwIfAborted();
    await rename(staged, request.outputPath);
    return joined;
  } catch (error) {
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Mux a verified H.264 MP4 video file with an in-memory AAC track into a +faststart MP4. */
export async function muxMp4VideoAndAudioTrack(
  request: {
    readonly videoPath: string;
    readonly audio: Mp4AudioTrackInput;
    readonly outputPath: string;
    readonly overwrite: boolean;
  },
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const vBytes = await readFile(request.videoPath, { signal });
  signal?.throwIfAborted();
  const vTrack = parseMp4VideoFile(vBytes);
  const fps = Math.max(1, Math.round(vTrack.timescale / (vTrack.samples[0]?.duration || 1000)));
  const muxed = buildFaststartMp4({
    video: {
      width: vTrack.width,
      height: vTrack.height,
      fps,
      timescale: vTrack.timescale,
      avcC: vTrack.avcC,
      colr: vTrack.colr,
      samples: vTrack.samples.map((s) => ({
        data: vBytes.subarray(s.offset, s.offset + s.size),
        duration: s.duration,
        ctsOffset: s.pts - s.dts,
        isSync: s.isSync,
      })),
    },
    audio: request.audio,
  });
  signal?.throwIfAborted();
  if (!request.overwrite) {
    await writeFile(request.outputPath, muxed, { flag: 'wx' });
    return;
  }
  const staged = `${request.outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, muxed, { flag: 'wx' });
    signal?.throwIfAborted();
    await rename(staged, request.outputPath);
  } catch (error) {
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Mux a verified H.264 MP4 video file and an AAC M4A/MP4 audio file in-process into a +faststart MP4. */
export async function muxMp4VideoAndM4aFiles(
  request: {
    readonly videoPath: string;
    readonly audioPath: string;
    readonly outputPath: string;
    readonly fps?: number;
    readonly overwrite: boolean;
  },
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const aBytes = await readFile(request.audioPath, { signal });
  signal?.throwIfAborted();
  const aTrack = parseMp4AudioFile(aBytes);
  await muxMp4VideoAndAudioTrack(
    {
      videoPath: request.videoPath,
      outputPath: request.outputPath,
      overwrite: request.overwrite,
      audio: {
        sampleRate: aTrack.sampleRate,
        channels: aTrack.channels,
        audioSpecificConfig: aTrack.audioSpecificConfig,
        editMediaTime: aTrack.editMediaTime,
        samples: aTrack.samples.map((s) => ({
          data: aBytes.subarray(s.offset, s.offset + s.size),
          duration: s.duration,
        })),
      },
    },
    signal,
  );
}
