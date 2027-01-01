import { readH264Sequence } from '../../shared/h264-pskip';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

export interface Mp4Box {
  readonly type: string;
  readonly start: number;
  readonly headerSize: number;
  readonly end: number;
  readonly dataStart: number;
  readonly dataEnd: number;
}

export interface Mp4SampleEntry {
  readonly offset: number;
  readonly size: number;
  readonly dts: number;
  readonly pts: number;
  readonly duration: number;
  readonly isSync: boolean;
}

export interface ParsedMp4VideoTrack {
  readonly width: number;
  readonly height: number;
  readonly timescale: number;
  readonly durationTs: number;
  readonly codecTag: 'avc1';
  readonly avcC: Uint8Array;
  readonly avcCSha256: string;
  readonly colr?: Uint8Array;
  readonly nalLengthSize: 1 | 2 | 3 | 4;
  readonly spsProfileIdc: number;
  readonly spsLevelIdc: number;
  readonly chromaFormatIdc: number;
  readonly bitDepthLuma: number;
  readonly bitDepthChroma: number;
  readonly colorPrimaries?: number;
  readonly colorTransfer?: number;
  readonly colorMatrix?: number;
  readonly fullRange?: boolean;
  readonly samples: readonly Mp4SampleEntry[];
  readonly totalSampleBytes: number;
  readonly moovBeforeMdat: boolean;
  readonly trackCount: number;
  readonly videoTrackCount?: number;
  readonly editListEntryCount?: number;
  readonly hasAudio: boolean;
}

export interface IndependentMp4Expectation {
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly keyFrames: readonly number[];
  readonly reordered?: boolean;
  readonly observeVideoBitrateKbps?: (kbps: number) => void;
}

function readU16(buf: Uint8Array, off: number): number {
  return ((buf[off]! << 8) | buf[off + 1]!) >>> 0;
}

function readU32(buf: Uint8Array, off: number): number {
  return (
    ((buf[off]! * 0x1000000) + ((buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!)) >>> 0
  );
}

function readI32(buf: Uint8Array, off: number): number {
  return (buf[off]! << 24) | (buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!;
}

function readU64(buf: Uint8Array, off: number): number {
  const hi = readU32(buf, off);
  const lo = readU32(buf, off + 4);
  const val = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(val)) throw new Error('MP4 64-bit integer exceeds safe precision.');
  return val;
}

function readI64(buf: Uint8Array, off: number): number {
  const hi = readI32(buf, off);
  const lo = readU32(buf, off + 4);
  const val = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(val)) throw new Error('MP4 signed 64-bit integer exceeds safe precision.');
  return val;
}

function fourCC(buf: Uint8Array, off: number): string {
  return String.fromCharCode(buf[off]!, buf[off + 1]!, buf[off + 2]!, buf[off + 3]!);
}

export function iterateMp4Boxes(buf: Uint8Array, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let cursor = start;
  while (cursor < end) {
    if (cursor + 8 > end) throw new Error('Truncated MP4 box header.');
    const size32 = readU32(buf, cursor);
    const type = fourCC(buf, cursor + 4);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (cursor + 16 > end) throw new Error('Truncated MP4 extended box size.');
      size = readU64(buf, cursor + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - cursor;
    }
    if (size < headerSize || cursor + size > end) {
      throw new Error(`Invalid MP4 box size for "${type}".`);
    }
    boxes.push({
      type,
      start: cursor,
      headerSize,
      end: cursor + size,
      dataStart: cursor + headerSize,
      dataEnd: cursor + size,
    });
    cursor += size;
  }
  return boxes;
}

export function findBox(boxes: readonly Mp4Box[], type: string): Mp4Box | undefined {
  return boxes.find((b) => b.type === type);
}

/** Slice activation is left to the existing stream probe for non-canonical parameter sets. */
export class NeedsAvcStreamProbe extends Error {}

function parseAvcC(avcC: Uint8Array, width: number, height: number): {
  nalLengthSize: 1 | 2 | 3 | 4;
  spsProfileIdc: number;
  spsLevelIdc: number;
  chromaFormatIdc: number;
  bitDepthLuma: number;
  bitDepthChroma: number;
} {
  if (avcC.length < 7 || avcC[0] !== 1) {
    throw new Error('Invalid avcC decoder configuration record.');
  }
  const nalLengthSize = ((avcC[4]! & 0x03) + 1) as 1 | 2 | 3 | 4;
  const numSps = avcC[5]! & 0x1f;
  if (numSps < 1) throw new Error('avcC contains no SPS NAL units.');
  if (numSps > 1) throw new NeedsAvcStreamProbe('Cannot infer active dimensions from multiple SPS units.');
  let cursor = 6;
  if (cursor + 2 > avcC.length) throw new Error('Truncated avcC SPS length.');
  const spsLen = readU16(avcC, cursor);
  cursor += 2;
  if (spsLen < 4 || cursor + spsLen > avcC.length) throw new Error('Truncated avcC SPS payload.');
  const spsNalu = avcC.subarray(cursor, cursor + spsLen);
  if ((spsNalu[0]! & 0x1f) !== 7) throw new Error('avcC first SPS does not have NAL type 7.');
  const { profileIdc: spsProfileIdc, levelIdc: spsLevelIdc, chromaFormatIdc, bitDepthLuma, bitDepthChroma,
    width: spsWidth, height: spsHeight } = readH264Sequence(spsNalu);
  if (spsWidth !== width || spsHeight !== height) throw new Error('AVC dimensions differ from MP4 sample entry.');
  return { nalLengthSize, spsProfileIdc, spsLevelIdc, chromaFormatIdc, bitDepthLuma, bitDepthChroma };
}

export function assertSelfContainedDref(buf: Uint8Array, minfChildren: readonly Mp4Box[]): void {
  const dinf = findBox(minfChildren, 'dinf');
  if (!dinf) return;
  const dref = findBox(iterateMp4Boxes(buf, dinf.dataStart, dinf.dataEnd), 'dref');
  if (!dref) return;
  if (dref.dataStart + 8 > dref.dataEnd) throw new Error('Truncated MP4 dref box.');
  const entryCount = readU32(buf, dref.dataStart + 4);
  const entries = iterateMp4Boxes(buf, dref.dataStart + 8, dref.dataEnd);
  if (entries.length !== entryCount) throw new Error('Invalid MP4 dref entry count.');
  for (const entry of entries) {
    if (entry.dataStart + 4 > entry.dataEnd) throw new Error('Truncated MP4 dref entry.');
    const flags = ((buf[entry.dataStart + 1]! << 16) | (buf[entry.dataStart + 2]! << 8) | buf[entry.dataStart + 3]!) >>> 0;
    if ((flags & 1) === 0) {
      throw new Error('External MP4 data references are not permitted.');
    }
  }
}

export function parseTrackSampleTable(
  buf: Uint8Array,
  stblChildren: readonly Mp4Box[],
  editMediaTime: number,
): { samples: Mp4SampleEntry[]; totalSampleBytes: number } {
  const stts = findBox(stblChildren, 'stts');
  const stsz = findBox(stblChildren, 'stsz');
  const stsc = findBox(stblChildren, 'stsc');
  const stco = findBox(stblChildren, 'stco');
  const co64 = findBox(stblChildren, 'co64');
  const stss = findBox(stblChildren, 'stss');
  const ctts = findBox(stblChildren, 'ctts');
  if (!stts || !stsz || !stsc || (!stco && !co64)) {
    throw new Error('MP4 track is missing required sample table boxes.');
  }

  // 1. Sample sizes (stsz)
  if (stsz.dataStart + 12 > stsz.dataEnd) throw new Error('Truncated stsz box.');
  const defaultSampleSize = readU32(buf, stsz.dataStart + 4);
  const sampleCount = readU32(buf, stsz.dataStart + 8);
  const sizes = new Uint32Array(sampleCount);
  let totalSampleBytes = 0;
  if (defaultSampleSize > 0) {
    sizes.fill(defaultSampleSize);
    totalSampleBytes = defaultSampleSize * sampleCount;
  } else {
    if (stsz.dataStart + 12 + sampleCount * 4 > stsz.dataEnd) throw new Error('Truncated stsz size array.');
    for (let i = 0; i < sampleCount; i++) {
      const sz = readU32(buf, stsz.dataStart + 12 + i * 4);
      sizes[i] = sz;
      totalSampleBytes += sz;
    }
  }

  // 2. Chunk offsets (stco / co64)
  const chunkOffsets: number[] = [];
  if (stco) {
    if (stco.dataStart + 8 > stco.dataEnd) throw new Error('Truncated stco box.');
    const count = readU32(buf, stco.dataStart + 4);
    if (stco.dataStart + 8 + count * 4 > stco.dataEnd) throw new Error('Truncated stco offsets.');
    for (let i = 0; i < count; i++) chunkOffsets.push(readU32(buf, stco.dataStart + 8 + i * 4));
  } else if (co64) {
    if (co64.dataStart + 8 > co64.dataEnd) throw new Error('Truncated co64 box.');
    const count = readU32(buf, co64.dataStart + 4);
    if (co64.dataStart + 8 + count * 8 > co64.dataEnd) throw new Error('Truncated co64 offsets.');
    for (let i = 0; i < count; i++) chunkOffsets.push(readU64(buf, co64.dataStart + 8 + i * 8));
  }

  // 3. Sample-to-chunk (stsc) -> per-sample byte offset
  if (stsc.dataStart + 8 > stsc.dataEnd) throw new Error('Truncated stsc box.');
  const stscCount = readU32(buf, stsc.dataStart + 4);
  if (stsc.dataStart + 8 + stscCount * 12 > stsc.dataEnd) throw new Error('Truncated stsc entries.');
  const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let i = 0; i < stscCount; i++) {
    const base = stsc.dataStart + 8 + i * 12;
    stscEntries.push({
      firstChunk: readU32(buf, base),
      samplesPerChunk: readU32(buf, base + 4),
    });
  }
  const offsets = new Float64Array(sampleCount);
  let sampleCursor = 0;
  for (let e = 0; e < stscEntries.length && sampleCursor < sampleCount; e++) {
    const startChunk = stscEntries[e]!.firstChunk;
    const endChunk = e + 1 < stscEntries.length ? stscEntries[e + 1]!.firstChunk : chunkOffsets.length + 1;
    const spc = stscEntries[e]!.samplesPerChunk;
    for (let chunk = startChunk; chunk < endChunk && sampleCursor < sampleCount; chunk++) {
      const chunkOffset = chunkOffsets[chunk - 1];
      if (chunkOffset === undefined) throw new Error('MP4 stsc references missing chunk offset.');
      let bytePos = chunkOffset;
      for (let s = 0; s < spc && sampleCursor < sampleCount; s++) {
        const sz = sizes[sampleCursor]!;
        if (bytePos + sz > buf.length) throw new Error('MP4 sample offset exceeds file length.');
        offsets[sampleCursor] = bytePos;
        bytePos += sz;
        sampleCursor++;
      }
    }
  }
  if (sampleCursor !== sampleCount) throw new Error('MP4 stsc did not cover all samples.');

  // 4. Decoding timestamps & durations (stts)
  if (stts.dataStart + 8 > stts.dataEnd) throw new Error('Truncated stts box.');
  const sttsCount = readU32(buf, stts.dataStart + 4);
  if (stts.dataStart + 8 + sttsCount * 8 > stts.dataEnd) throw new Error('Truncated stts entries.');
  const durations = new Uint32Array(sampleCount);
  const rawDts = new Float64Array(sampleCount);
  let sttsIdx = 0;
  let dtsAcc = 0;
  for (let i = 0; i < sttsCount; i++) {
    const base = stts.dataStart + 8 + i * 8;
    const count = readU32(buf, base);
    const delta = readU32(buf, base + 4);
    for (let j = 0; j < count; j++) {
      if (sttsIdx >= sampleCount) throw new Error('MP4 stts sample count exceeds stsz.');
      rawDts[sttsIdx] = dtsAcc;
      durations[sttsIdx] = delta;
      dtsAcc += delta;
      sttsIdx++;
    }
  }
  if (sttsIdx !== sampleCount) throw new Error('MP4 stts sample count mismatch.');

  // 5. Composition time offsets (ctts, optional)
  const ctsOffsets = new Int32Array(sampleCount);
  if (ctts) {
    if (ctts.dataStart + 8 > ctts.dataEnd) throw new Error('Truncated ctts box.');
    const version = buf[ctts.dataStart]!;
    const cttsCount = readU32(buf, ctts.dataStart + 4);
    if (ctts.dataStart + 8 + cttsCount * 8 > ctts.dataEnd) throw new Error('Truncated ctts entries.');
    let cttsIdx = 0;
    for (let i = 0; i < cttsCount; i++) {
      const base = ctts.dataStart + 8 + i * 8;
      const count = readU32(buf, base);
      const offset = version === 1 ? readI32(buf, base + 4) : readU32(buf, base + 4);
      for (let j = 0; j < count && cttsIdx < sampleCount; j++) {
        ctsOffsets[cttsIdx++] = offset;
      }
    }
  }

  // 6. Sync / key samples (stss, optional — absent means all samples are sync)
  const syncSet = stss ? new Set<number>() : null;
  if (stss) {
    if (stss.dataStart + 8 > stss.dataEnd) throw new Error('Truncated stss box.');
    const count = readU32(buf, stss.dataStart + 4);
    if (stss.dataStart + 8 + count * 4 > stss.dataEnd) throw new Error('Truncated stss entries.');
    for (let i = 0; i < count; i++) {
      syncSet!.add(readU32(buf, stss.dataStart + 8 + i * 4) - 1);
    }
  }

  const samples: Mp4SampleEntry[] = new Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const dts = rawDts[i]! - editMediaTime;
    const pts = rawDts[i]! + ctsOffsets[i]! - editMediaTime;
    samples[i] = {
      offset: offsets[i]!,
      size: sizes[i]!,
      dts,
      pts,
      duration: durations[i]!,
      isSync: syncSet ? syncSet.has(i) : true,
    };
  }
  return { samples, totalSampleBytes };
}

export function parseEditListMediaTime(buf: Uint8Array, trakChildren: readonly Mp4Box[]): number {
  const edts = findBox(trakChildren, 'edts');
  if (!edts) return 0;
  const elst = findBox(iterateMp4Boxes(buf, edts.dataStart, edts.dataEnd), 'elst');
  if (!elst || elst.dataStart + 8 > elst.dataEnd) return 0;
  const version = buf[elst.dataStart]!;
  const entryCount = readU32(buf, elst.dataStart + 4);
  if (entryCount === 0) return 0;
  const cursor = elst.dataStart + 8;
  if (version === 1) {
    if (cursor + 20 > elst.dataEnd) throw new Error('Truncated elst v1 entry.');
    const mediaTime = readI64(buf, cursor + 8);
    if (mediaTime < 0) throw new Error('Unsupported empty edit list entry (media_time < 0).');
    return mediaTime;
  }
  if (cursor + 12 > elst.dataEnd) throw new Error('Truncated elst v0 entry.');
  const mediaTime = readI32(buf, cursor + 4);
  if (mediaTime < 0) throw new Error('Unsupported empty edit list entry (media_time < 0).');
  return mediaTime;
}

export function parseMp4VideoFile(bytes: Uint8Array): ParsedMp4VideoTrack {
  const topBoxes = iterateMp4Boxes(bytes, 0, bytes.length);
  if (findBox(topBoxes, 'moof')) {
    throw new Error('Fragmented MP4 (moof) is not supported by the flat independent segment inspector.');
  }
  const moov = findBox(topBoxes, 'moov');
  const mdat = findBox(topBoxes, 'mdat');
  if (!moov || !mdat) throw new Error('MP4 is missing moov or mdat box.');
  const moovBeforeMdat = moov.start < mdat.start;
  const moovChildren = iterateMp4Boxes(bytes, moov.dataStart, moov.dataEnd);
  const traks = moovChildren.filter((b) => b.type === 'trak');

  let videoTrack: ParsedMp4VideoTrack | undefined;
  let videoTrackCount = 0;
  let hasAudio = false;

  for (const trak of traks) {
    const trakChildren = iterateMp4Boxes(bytes, trak.dataStart, trak.dataEnd);
    const mdia = findBox(trakChildren, 'mdia');
    if (!mdia) continue;
    const mdiaChildren = iterateMp4Boxes(bytes, mdia.dataStart, mdia.dataEnd);
    const hdlr = findBox(mdiaChildren, 'hdlr');
    if (!hdlr || hdlr.dataStart + 12 > hdlr.dataEnd) continue;
    const handler = fourCC(bytes, hdlr.dataStart + 8);
    if (handler === 'soun') {
      hasAudio = true;
      continue;
    }
    if (handler !== 'vide') continue;
    videoTrackCount++;
    if (videoTrack) continue;

    const mdhd = findBox(mdiaChildren, 'mdhd');
    const minf = findBox(mdiaChildren, 'minf');
    if (!mdhd || !minf) throw new Error('Video track missing mdhd or minf.');
    const mdhdVersion = bytes[mdhd.dataStart]!;
    let timescale: number;
    let durationTs: number;
    if (mdhdVersion === 1) {
      if (mdhd.dataStart + 32 > mdhd.dataEnd) throw new Error('Truncated mdhd v1 box.');
      timescale = readU32(bytes, mdhd.dataStart + 20);
      durationTs = readU64(bytes, mdhd.dataStart + 24);
    } else {
      if (mdhd.dataStart + 20 > mdhd.dataEnd) throw new Error('Truncated mdhd v0 box.');
      timescale = readU32(bytes, mdhd.dataStart + 12);
      durationTs = readU32(bytes, mdhd.dataStart + 16);
    }

    const minfChildren = iterateMp4Boxes(bytes, minf.dataStart, minf.dataEnd);
    assertSelfContainedDref(bytes, minfChildren);
    const stbl = findBox(minfChildren, 'stbl');
    if (!stbl) throw new Error('Video track missing stbl.');
    const stblChildren = iterateMp4Boxes(bytes, stbl.dataStart, stbl.dataEnd);
    const stsd = findBox(stblChildren, 'stsd');
    if (!stsd || stsd.dataStart + 8 > stsd.dataEnd) throw new Error('Video track missing stsd.');
    const entryCount = readU32(bytes, stsd.dataStart + 4);
    if (entryCount !== 1) throw new Error('Expected single avc1 sample description.');
    const stsdEntries = iterateMp4Boxes(bytes, stsd.dataStart + 8, stsd.dataEnd);
    const avc1 = stsdEntries[0];
    if (!avc1 || avc1.type !== 'avc1') throw new Error('Independent MP4 video track must use avc1.');
    if (avc1.dataStart + 78 > avc1.dataEnd) throw new Error('Truncated avc1 sample entry.');
    const width = readU16(bytes, avc1.dataStart + 24);
    const height = readU16(bytes, avc1.dataStart + 26);

    const avc1Children = iterateMp4Boxes(bytes, avc1.dataStart + 78, avc1.dataEnd);
    const avcCBox = findBox(avc1Children, 'avcC');
    if (!avcCBox) throw new Error('avc1 sample entry missing avcC configuration.');
    const avcC = bytes.slice(avcCBox.dataStart, avcCBox.dataEnd);
    const avcCSha256 = createHash('sha256').update(avcC).digest('hex');
    const avcInfo = parseAvcC(avcC, width, height);

    let colr: Uint8Array | undefined;
    let colorPrimaries: number | undefined;
    let colorTransfer: number | undefined;
    let colorMatrix: number | undefined;
    let fullRange: boolean | undefined;
    const colrBox = findBox(avc1Children, 'colr');
    if (colrBox && colrBox.dataStart + 4 <= colrBox.dataEnd) {
      colr = bytes.slice(colrBox.dataStart, colrBox.dataEnd);
      if (fourCC(bytes, colrBox.dataStart) === 'nclx' && colrBox.dataStart + 11 <= colrBox.dataEnd) {
        colorPrimaries = readU16(bytes, colrBox.dataStart + 4);
        colorTransfer = readU16(bytes, colrBox.dataStart + 6);
        colorMatrix = readU16(bytes, colrBox.dataStart + 8);
        fullRange = (bytes[colrBox.dataStart + 10]! & 0x80) !== 0;
      }
    }

    const edtsBox = findBox(trakChildren, 'edts');
    const elstBox = edtsBox ? findBox(iterateMp4Boxes(bytes, edtsBox.dataStart, edtsBox.dataEnd), 'elst') : undefined;
    const editListEntryCount = elstBox && elstBox.dataStart + 8 <= elstBox.dataEnd
      ? readU32(bytes, elstBox.dataStart + 4)
      : 0;
    const editMediaTime = parseEditListMediaTime(bytes, trakChildren);
    const { samples, totalSampleBytes } = parseTrackSampleTable(bytes, stblChildren, editMediaTime);

    videoTrack = {
      width,
      height,
      timescale,
      durationTs,
      codecTag: 'avc1',
      avcC,
      avcCSha256,
      colr,
      ...avcInfo,
      colorPrimaries,
      colorTransfer,
      colorMatrix,
      fullRange,
      samples,
      totalSampleBytes,
      moovBeforeMdat,
      trackCount: traks.length,
      videoTrackCount,
      editListEntryCount,
      hasAudio,
    };
  }

  if (!videoTrack) throw new Error('MP4 does not contain a valid H.264 video track.');
  return { ...videoTrack, videoTrackCount, hasAudio };
}

/** Verify that an AVCC-framed H.264 sample contains at least one VCL NAL unit and every VCL NAL is type 5 (IDR). */
export function assertAvccSampleIsIdr(
  bytes: Uint8Array,
  sampleOffset: number,
  sampleSize: number,
  nalLengthSize: 1 | 2 | 3 | 4,
): void {
  const end = sampleOffset + sampleSize;
  let cursor = sampleOffset;
  let vclCount = 0;
  while (cursor + nalLengthSize <= end) {
    let nalLen = 0;
    for (let i = 0; i < nalLengthSize; i++) {
      nalLen = nalLen * 256 + bytes[cursor + i]!;
    }
    cursor += nalLengthSize;
    if (nalLen <= 0 || cursor + nalLen > end) {
      throw new Error('Independent video segment contains malformed AVCC NAL length.');
    }
    const nalType = bytes[cursor]! & 0x1f;
    if (nalType === 7) throw new NeedsAvcStreamProbe('In-band SPS requires stream inspection.');
    if (nalType >= 1 && nalType <= 5) {
      vclCount++;
      if (nalType !== 5) {
        throw new Error('Independent video segment did not begin with a verified H.264 IDR.');
      }
    }
    cursor += nalLen;
  }
  if (cursor !== end) {
    throw new Error('Independent video segment contains trailing AVCC bytes.');
  }
  if (vclCount === 0) {
    throw new Error('Independent video segment did not begin with a verified H.264 IDR.');
  }
}

/**
 * In-process structural + H.264 IDR verifier for independent MP4 segments and joined tracks.
 * Enforces every stream, pixel format (yuv420p), timescale, packet clock, closed-GOP reorder,
 * and VCL NAL-5 IDR invariant previously verified via ffprobe + ffmpeg trace_headers (~0.02 ms).
 */
export function inspectIndependentMp4Bytes(
  bytes: Uint8Array,
  expected: IndependentMp4Expectation,
): string {
  const track = parseMp4VideoFile(bytes);
  if (
    track.trackCount !== 1 ||
    track.codecTag !== 'avc1' ||
    track.chromaFormatIdc !== 1 ||
    track.bitDepthLuma !== 8 ||
    track.bitDepthChroma !== 8 ||
    track.width !== expected.width ||
    track.height !== expected.height ||
    track.timescale !== expected.fps * 1000 ||
    track.durationTs !== expected.frameCount * 1000 ||
    track.samples.length !== expected.frameCount ||
    track.samples[0]?.pts !== 0
  ) {
    throw new Error('Independent MP4 stream configuration or duration did not match.');
  }

  const seen = new Set<number>();
  let cut = 0;
  for (let index = 0; index < track.samples.length; index++) {
    const sample = track.samples[index]!;
    if (index === expected.keyFrames[cut + 1]) cut++;
    const start = expected.keyFrames[cut]!;
    const end = expected.keyFrames[cut + 1] ?? expected.frameCount;
    const slot = sample.pts / 1000;
    if (
      !Number.isInteger(slot) ||
      slot < start ||
      slot >= end ||
      seen.has(slot) ||
      sample.dts !== (index - (expected.reordered ? 2 : 0)) * 1000 ||
      sample.duration !== 1000 ||
      (!expected.reordered && slot !== index) ||
      (index === start && (slot !== start || !sample.isSync))
    ) {
      throw new Error('Independent MP4 packet clock or key boundaries did not match.');
    }
    seen.add(slot);
  }

  // Verify actual H.264 VCL NAL type 5 (IDR) at every cut boundary (including sample 0).
  for (const keyIndex of expected.keyFrames) {
    const keySample = track.samples[keyIndex];
    if (!keySample) {
      throw new Error('Independent MP4 key boundary out of range.');
    }
    assertAvccSampleIsIdr(bytes, keySample.offset, keySample.size, track.nalLengthSize);
  }

  const durationSeconds = expected.frameCount / expected.fps;
  if (durationSeconds > 0 && track.totalSampleBytes > 0) {
    const kbps = (track.totalSampleBytes * 8) / durationSeconds / 1000;
    if (Number.isFinite(kbps) && kbps > 0) expected.observeVideoBitrateKbps?.(kbps);
  }

  return JSON.stringify([
    ['avcC_sha256', track.avcCSha256],
    ['bit_depth', `${track.bitDepthLuma}/${track.bitDepthChroma}`],
    ['chroma_format_idc', track.chromaFormatIdc],
    ['codec_name', 'h264'],
    ['codec_tag_string', 'avc1'],
    ['color_matrix', track.colorMatrix ?? null],
    ['color_primaries', track.colorPrimaries ?? null],
    ['color_range', track.fullRange ?? null],
    ['color_transfer', track.colorTransfer ?? null],
    ['height', track.height],
    ['level', track.spsLevelIdc],
    ['pix_fmt', 'yuv420p'],
    ['profile', track.spsProfileIdc],
    ['time_base', `1/${track.timescale}`],
    ['width', track.width],
  ]);
}

function crc32HexLower(bytes: Uint8Array): string {
  return (crc32(bytes) >>> 0).toString(16).padStart(8, '0');
}

/**
 * In-process equivalent of `ffprobe -select_streams v:0 -show_entries ... -show_data_hash crc32`
 * (#2722 Q17): builds the exact packet/stream CRC32 table in RAM (~5 ms vs ~500 ms spawning ffprobe).
 * Returns undefined on any non-standard structure so callers cleanly fall back to ffprobe.
 */
export function buildInProcessMp4PictureTable(
  bytes: Uint8Array,
  expectedFrames: number,
): string[] | undefined {
  if (!Number.isSafeInteger(expectedFrames) || expectedFrames < 1) return undefined;
  try {
    const track = parseMp4VideoFile(bytes);
    if (
      track.codecTag !== 'avc1' ||
      track.samples.length !== expectedFrames ||
      (track.videoTrackCount !== undefined && track.videoTrackCount !== 1) ||
      (track.editListEntryCount !== undefined && track.editListEntryCount > 1)
    ) {
      return undefined;
    }
    const rows = new Array<string>(expectedFrames + 1);
    for (let i = 0; i < expectedFrames; i++) {
      const s = track.samples[i]!;
      const sampleBytes = bytes.subarray(s.offset, s.offset + s.size);
      const flags = s.isSync ? 'K__' : '___';
      rows[i] = `packet|${s.pts}|${s.dts}|${s.duration}|${s.size}|${flags}|CRC32:${crc32HexLower(sampleBytes)}`;
    }
    rows[expectedFrames] = `stream|h264|avc1|1/${track.timescale}|CRC32:${crc32HexLower(track.avcC)}`;
    return rows;
  } catch {
    return undefined;
  }
}
