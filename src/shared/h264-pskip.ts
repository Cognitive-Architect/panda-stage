export interface Mp4ExpandedVideoSample {
  readonly data: Uint8Array;
  readonly duration: number;
  readonly ctsOffset: number;
  readonly isSync: boolean;
}

export interface ParsedAvccPSkipParams {
  readonly nalLengthSize: 1 | 2 | 3 | 4;
  readonly numSps: number;
  readonly numPps: number;
  readonly profileIdc: number;
  readonly levelIdc: number;
  readonly chromaFormatIdc: number;
  readonly separateColourPlaneFlag: boolean;
  readonly bitDepthLuma: number;
  readonly bitDepthChroma: number;
  readonly ppsId: number;
  readonly log2MaxFrameNum: number;
  readonly picOrderCntType: number;
  readonly log2MaxPocLsb: number;
  readonly maxNumRefFrames: number;
  readonly picWidthInMbs: number;
  readonly picHeightInMapUnits: number;
  readonly totalMacroblocks: number;
  readonly frameMbsOnlyFlag: boolean;
  readonly entropyCodingModeFlag: 0 | 1;
  readonly bottomFieldPicOrderInFramePresentFlag: boolean;
  readonly numSliceGroupsMinus1: number;
  readonly numRefIdxL0DefaultActiveMinus1: number;
  readonly weightedPredFlag: boolean;
  readonly deblockingFilterControlPresentFlag: boolean;
  readonly redundantPicCntPresentFlag: boolean;
}

export interface AvccUniqueFrameRun {
  readonly data: Uint8Array;
  readonly isSync: boolean;
  readonly repeatCount: number;
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

class BitReader {
  bitPos = 0;
  constructor(private readonly data: Uint8Array) {}

  readBits(count: number): number {
    if (this.bitPos + count > this.data.length * 8) {
      throw new Error('Unexpected EOF while parsing H.264 bitstream.');
    }
    let out = 0;
    for (let i = 0; i < count; i++) {
      const byteIndex = this.bitPos >>> 3;
      const bitIndex = 7 - (this.bitPos & 7);
      out = (out << 1) | ((this.data[byteIndex]! >>> bitIndex) & 1);
      this.bitPos++;
    }
    return out >>> 0;
  }

  readUE(): number {
    let zeros = 0;
    while (this.readBits(1) === 0) {
      zeros++;
      if (zeros > 31) throw new Error('Invalid Exp-Golomb code in H.264 bitstream.');
    }
    if (zeros === 0) return 0;
    const suffix = this.readBits(zeros);
    return ((1 << zeros) - 1 + suffix) >>> 0;
  }

  readSE(): number {
    const code = this.readUE();
    return (code & 1) === 1 ? (code + 1) >>> 1 : -(code >>> 1);
  }
}

class BitWriter {
  private readonly bits: number[] = [];

  u(count: number, value: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.bits.push((value >>> i) & 1);
    }
  }

  ue(value: number): void {
    const v = value + 1;
    const len = 32 - Math.clz32(v);
    for (let i = 0; i < len - 1; i++) this.bits.push(0);
    this.u(len, v);
  }

  se(value: number): void {
    this.ue(value <= 0 ? -2 * value : 2 * value - 1);
  }

  rbspTrailingBits(): void {
    this.bits.push(1);
    while (this.bits.length % 8 !== 0) this.bits.push(0);
  }

  toRbspBytes(): Uint8Array {
    const byteLen = Math.ceil(this.bits.length / 8);
    const out = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) {
        b = (b << 1) | (this.bits[i * 8 + j] ?? 0);
      }
      out[i] = b;
    }
    return out;
  }
}

function stripEmulationPrevention(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length);
  let write = 0;
  let zeros = 0;
  for (let i = 0; i < payload.length; i++) {
    const b = payload[i]!;
    if (zeros >= 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out[write++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, write);
}

function applyEmulationPrevention(nalHeaderByte: number, rbsp: Uint8Array): Uint8Array {
  const out: number[] = [nalHeaderByte];
  let zeros = 0;
  for (let i = 0; i < rbsp.length; i++) {
    const b = rbsp[i]!;
    if (zeros === 2 && b <= 3) {
      out.push(0x03);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
}

function skipScalingList(reader: BitReader, size: number): void {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const deltaScale = reader.readSE();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

function writeBitsInPlace(buf: Uint8Array, bitPos: number, bitCount: number, value: number): void {
  for (let i = 0; i < bitCount; i++) {
    const bit = (value >>> (bitCount - 1 - i)) & 1;
    const pos = bitPos + i;
    const byteIdx = pos >>> 3;
    const bitIdx = 7 - (pos & 7);
    if (bit) buf[byteIdx]! |= 1 << bitIdx;
    else buf[byteIdx]! &= ~(1 << bitIdx);
  }
}

function readU16BE(buf: Uint8Array, off: number): number {
  return ((buf[off]! << 8) | buf[off + 1]!) >>> 0;
}

function readNalLength(buf: Uint8Array, off: number, lengthSize: 1 | 2 | 3 | 4): number {
  let v = 0;
  for (let i = 0; i < lengthSize; i++) v = v * 256 + buf[off + i]!;
  return v;
}

function writeNalLength(buf: Uint8Array, off: number, lengthSize: 1 | 2 | 3 | 4, value: number): void {
  for (let i = lengthSize - 1; i >= 0; i--) {
    buf[off + i] = value & 0xff;
    value >>>= 8;
  }
}

/** Shared by the segment verifier and skip-frame expansion. Dimensions
 * are visible samples after the SPS cropping window, not padded macroblocks. */
export function readH264Sequence(spsNalu: Uint8Array) {
  // Parse SPS RBSP
  const spsRbsp = stripEmulationPrevention(spsNalu.subarray(1));
  const sps = new BitReader(spsRbsp);
  const profileIdc = sps.readBits(8);
  sps.readBits(8); // constraint flags
  const levelIdc = sps.readBits(8);
  sps.readUE(); // seq_parameter_set_id
  let chromaFormatIdc = 1, separateColourPlaneFlag = false, bitDepthLuma = 8, bitDepthChroma = 8;
  if (HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = sps.readUE();
    if (chromaFormatIdc > 3) throw new Error('Invalid AVC chroma format.');
    if (chromaFormatIdc === 3) separateColourPlaneFlag = sps.readBits(1) === 1;
    bitDepthLuma += sps.readUE();
    bitDepthChroma += sps.readUE();
    sps.readBits(1); // qpprime_y_zero_transform_bypass_flag
    const scalingMatrixPresent = sps.readBits(1);
    if (scalingMatrixPresent) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (sps.readBits(1)) skipScalingList(sps, i < 6 ? 16 : 64);
      }
    }
  }
  const log2MaxFrameNum = sps.readUE() + 4;
  const picOrderCntType = sps.readUE();
  let log2MaxPocLsb = 0;
  if (picOrderCntType === 0) {
    log2MaxPocLsb = sps.readUE() + 4;
  } else if (picOrderCntType === 1) {
    sps.readBits(1);
    sps.readSE();
    sps.readSE();
    const numCycle = sps.readUE();
    if (numCycle > 255) throw new Error('Invalid AVC reference frame cycle.');
    for (let i = 0; i < numCycle; i++) sps.readSE();
  }
  const maxNumRefFrames = sps.readUE();
  sps.readBits(1); // gaps_in_frame_num_value_allowed_flag
  const picWidthInMbs = sps.readUE() + 1;
  const picHeightInMapUnits = sps.readUE() + 1;
  const frameMbsOnlyFlag = sps.readBits(1) === 1;

  if (!frameMbsOnlyFlag) sps.readBits(1); // mb_adaptive_frame_field_flag
  sps.readBits(1); // direct_8x8_inference_flag
  const frameFactor = frameMbsOnlyFlag ? 1 : 2;
  let width = 16 * picWidthInMbs;
  let height = 16 * picHeightInMapUnits * frameFactor;
  if (sps.readBits(1)) {
    const unitX = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const unitY = (chromaFormatIdc === 1 ? 2 : 1) * frameFactor;
    width -= (sps.readUE() + sps.readUE()) * unitX;
    height -= (sps.readUE() + sps.readUE()) * unitY;
  }
  return { profileIdc, levelIdc, chromaFormatIdc, separateColourPlaneFlag, bitDepthLuma, bitDepthChroma, width, height,
    log2MaxFrameNum, picOrderCntType, log2MaxPocLsb, maxNumRefFrames, picWidthInMbs, picHeightInMapUnits, frameMbsOnlyFlag };
}

/**
 * Parse the exact SPS + PPS parameters needed to validate and emit
 * ITU-T H.264 compliant P-Skip slices for an AVCC configuration box.
 */
export function parseAvccPSkipParams(avcC: Uint8Array): ParsedAvccPSkipParams | null {
  try {
    if (avcC.length < 11 || avcC[0] !== 1) return null;
    const nalLengthSize = ((avcC[4]! & 0x03) + 1) as 1 | 2 | 3 | 4;
    const numSps = avcC[5]! & 0x1f;
    if (numSps < 1) return null;
    let cursor = 6;
    let spsNalu: Uint8Array | null = null;
    for (let i = 0; i < numSps; i++) {
      if (cursor + 2 > avcC.length) return null;
      const len = readU16BE(avcC, cursor);
      cursor += 2;
      if (cursor + len > avcC.length) return null;
      if (i === 0) spsNalu = avcC.subarray(cursor, cursor + len);
      cursor += len;
    }
    if (!spsNalu || spsNalu.length < 4 || (spsNalu[0]! & 0x1f) !== 7) return null;
    if (cursor >= avcC.length) return null;
    const numPps = avcC[cursor++]!;
    if (numPps < 1 || cursor + 2 > avcC.length) return null;
    const ppsLen = readU16BE(avcC, cursor);
    cursor += 2;
    if (cursor + ppsLen > avcC.length) return null;
    const ppsNalu = avcC.subarray(cursor, cursor + ppsLen);
    if (ppsNalu.length < 2 || (ppsNalu[0]! & 0x1f) !== 8) return null;

    const { profileIdc, levelIdc, chromaFormatIdc, separateColourPlaneFlag, bitDepthLuma, bitDepthChroma,
      log2MaxFrameNum, picOrderCntType, log2MaxPocLsb,
      maxNumRefFrames, picWidthInMbs, picHeightInMapUnits, frameMbsOnlyFlag } = readH264Sequence(spsNalu);

    // Parse PPS RBSP
    const ppsRbsp = stripEmulationPrevention(ppsNalu.subarray(1));
    const pps = new BitReader(ppsRbsp);
    const ppsId = pps.readUE();
    pps.readUE(); // seq_parameter_set_id
    const entropyCodingModeFlag = pps.readBits(1) as 0 | 1;
    const bottomFieldPicOrderInFramePresentFlag = pps.readBits(1) === 1;
    const numSliceGroupsMinus1 = pps.readUE();
    if (numSliceGroupsMinus1 !== 0) return null;
    const numRefIdxL0DefaultActiveMinus1 = pps.readUE();
    pps.readUE(); // num_ref_idx_l1_default_active_minus1
    const weightedPredFlag = pps.readBits(1) === 1;
    pps.readBits(2); // weighted_bipred_idc
    pps.readSE(); // pic_init_qp_minus26
    pps.readSE(); // pic_init_qs_minus26
    pps.readSE(); // chroma_qp_index_offset
    const deblockingFilterControlPresentFlag = pps.readBits(1) === 1;
    pps.readBits(1); // constrained_intra_pred_flag
    const redundantPicCntPresentFlag = pps.readBits(1) === 1;

    return {
      nalLengthSize,
      numSps,
      numPps,
      profileIdc,
      levelIdc,
      chromaFormatIdc,
      separateColourPlaneFlag,
      bitDepthLuma,
      bitDepthChroma,
      ppsId,
      log2MaxFrameNum,
      picOrderCntType,
      log2MaxPocLsb,
      maxNumRefFrames,
      picWidthInMbs,
      picHeightInMapUnits,
      totalMacroblocks: picWidthInMbs * picHeightInMapUnits,
      frameMbsOnlyFlag,
      entropyCodingModeFlag,
      bottomFieldPicOrderInFramePresentFlag,
      numSliceGroupsMinus1,
      numRefIdxL0DefaultActiveMinus1,
      weightedPredFlag,
      deblockingFilterControlPresentFlag,
      redundantPicCntPresentFlag,
    };
  } catch {
    return null;
  }
}

export type PSkipExpansionMode = 'poc0-nonref' | 'poc2-single-ref';

/**
 * Determine whether an AVCC H.264 stream legally supports zero-cost CAVLC P-Skip
 * frame expansion without re-encoding:
 * - `poc0-nonref`: pic_order_cnt_type=0, CAVLC (works for ANY max_num_ref_frames).
 * - `poc2-single-ref`: pic_order_cnt_type=2, max_num_ref_frames=1, CAVLC
 *   (exact profile emitted by Chromium WebCodecs OpenH264).
 */
export function resolveAvccPSkipMode(avcC: Uint8Array): {
  mode: PSkipExpansionMode;
  params: ParsedAvccPSkipParams;
} | null {
  const params = parseAvccPSkipParams(avcC);
  if (!params) return null;
  if (
    params.numSps !== 1 ||
    params.numPps !== 1 ||
    params.chromaFormatIdc !== 1 ||
    params.separateColourPlaneFlag ||
    params.bitDepthLuma !== 8 ||
    params.bitDepthChroma !== 8 ||
    !params.frameMbsOnlyFlag ||
    params.entropyCodingModeFlag !== 0 ||
    params.bottomFieldPicOrderInFramePresentFlag ||
    params.redundantPicCntPresentFlag ||
    params.numSliceGroupsMinus1 !== 0 ||
    params.log2MaxFrameNum < 4 ||
    params.log2MaxFrameNum > 16
  ) {
    return null;
  }
  if (params.picOrderCntType === 0 && params.log2MaxPocLsb >= 4 && params.log2MaxPocLsb <= 16) {
    return { mode: 'poc0-nonref', params };
  }
  if (params.picOrderCntType === 2 && params.maxNumRefFrames === 1) {
    return { mode: 'poc2-single-ref', params };
  }
  return null;
}

export function canExpandAvccWithPSkip(avcC: Uint8Array): boolean {
  return resolveAvccPSkipMode(avcC) !== null;
}

/**
 * Build a single length-prefixed AVCC P-Skip Access Unit (~11–13 bytes total!)
 * representing a 100% bit-exact held frame.
 */
export function buildAvccPSkipSample(
  params: ParsedAvccPSkipParams,
  options: {
    readonly reference: boolean;
    readonly frameNum: number;
    readonly pocLsb?: number;
  },
): Uint8Array {
  const bw = new BitWriter();
  bw.ue(0); // first_mb_in_slice = 0
  bw.ue(5); // slice_type = 5 (all P-slices in picture)
  bw.ue(params.ppsId);
  bw.u(params.log2MaxFrameNum, options.frameNum & ((1 << params.log2MaxFrameNum) - 1));
  if (params.picOrderCntType === 0) {
    bw.u(params.log2MaxPocLsb, (options.pocLsb ?? 0) & ((1 << params.log2MaxPocLsb) - 1));
  }
  bw.u(1, 0); // num_ref_idx_active_override_flag = 0
  bw.u(1, 0); // ref_pic_list_modification_flag_l0 = 0
  if (params.weightedPredFlag) {
    bw.ue(0); // luma_log2_weight_denom = 0
    bw.ue(0); // chroma_log2_weight_denom = 0
    for (let i = 0; i <= params.numRefIdxL0DefaultActiveMinus1; i++) {
      bw.u(1, 0);
      bw.u(1, 0);
    }
  }
  if (options.reference) {
    // dec_ref_pic_marking(): adaptive_ref_pic_marking_mode_flag = 0 (sliding window)
    bw.u(1, 0);
  }
  bw.se(0); // slice_qp_delta = 0
  if (params.deblockingFilterControlPresentFlag) {
    bw.ue(1); // disable_deblocking_filter_idc = 1 (no-op on skipped MBs)
  }
  // CAVLC slice_data: every macroblock in the frame is skipped!
  bw.ue(params.totalMacroblocks);
  bw.rbspTrailingBits();

  const nalHeader = options.reference ? 0x41 : 0x01; // nal_ref_idc = 2 or 0, nal_unit_type = 1
  const nalu = applyEmulationPrevention(nalHeader, bw.toRbspBytes());
  const out = new Uint8Array(params.nalLengthSize + nalu.length);
  writeNalLength(out, 0, params.nalLengthSize, nalu.length);
  out.set(nalu, params.nalLengthSize);
  return out;
}

/**
 * Patch fixed-width `frame_num` and/or `pic_order_cnt_lsb` in every VCL slice
 * NALU of an AVCC Access Unit without shifting any subsequent bits.
 */
function patchAvccAccessUnitSliceHeaders(
  au: Uint8Array,
  params: ParsedAvccPSkipParams,
  patch: { readonly frameNum?: number; readonly pocLsb?: number },
): { data: Uint8Array; isReference: boolean; hasVcl: boolean; hasBSlice: boolean } {
  const nals: Uint8Array[] = [];
  let cursor = 0;
  let isReference = false;
  let hasVcl = false;
  let hasBSlice = false;
  let modified = false;

  while (cursor + params.nalLengthSize <= au.length) {
    const len = readNalLength(au, cursor, params.nalLengthSize);
    cursor += params.nalLengthSize;
    if (len === 0 || cursor + len > au.length) {
      throw new Error('Malformed AVCC access unit length.');
    }
    const nalu = au.subarray(cursor, cursor + len);
    cursor += len;
    const header = nalu[0]!;
    const nalRefIdc = (header >>> 5) & 0x03;
    const nalType = header & 0x1f;
    if (nalType < 1 || nalType > 5) {
      nals.push(nalu);
      continue;
    }
    hasVcl = true;
    if (nalRefIdc > 0) isReference = true;

    const rbsp = stripEmulationPrevention(nalu.subarray(1));
    const reader = new BitReader(rbsp);
    reader.readUE(); // first_mb_in_slice
    const sliceType = reader.readUE(); // slice_type
    if (sliceType % 5 === 1) {
      hasBSlice = true;
    }
    if (patch.frameNum === undefined && patch.pocLsb === undefined) {
      nals.push(nalu);
      continue;
    }
    reader.readUE(); // pic_parameter_set_id
    const frameNumBitPos = reader.bitPos;
    const existingFrameNum = reader.readBits(params.log2MaxFrameNum);
    if (nalType === 5) reader.readUE(); // idr_pic_id
    const pocLsbBitPos = reader.bitPos;

    let sliceChanged = false;
    if (patch.frameNum !== undefined) {
      const targetFn = patch.frameNum & ((1 << params.log2MaxFrameNum) - 1);
      if (targetFn !== existingFrameNum) {
        writeBitsInPlace(rbsp, frameNumBitPos, params.log2MaxFrameNum, targetFn);
        sliceChanged = true;
      }
    }
    if (patch.pocLsb !== undefined && params.picOrderCntType === 0) {
      const existingPoc = reader.readBits(params.log2MaxPocLsb);
      const targetPoc = patch.pocLsb & ((1 << params.log2MaxPocLsb) - 1);
      if (targetPoc !== existingPoc) {
        writeBitsInPlace(rbsp, pocLsbBitPos, params.log2MaxPocLsb, targetPoc);
        sliceChanged = true;
      }
    }
    if (sliceChanged) {
      modified = true;
      nals.push(applyEmulationPrevention(header, rbsp));
    } else {
      nals.push(nalu);
    }
  }
  if (cursor !== au.length) {
    throw new Error('Malformed AVCC access unit trailing bytes.');
  }

  if (!modified) return { data: au, isReference, hasVcl, hasBSlice };
  let totalBytes = 0;
  for (const nalu of nals) totalBytes += params.nalLengthSize + nalu.length;
  const out = new Uint8Array(totalBytes);
  let off = 0;
  for (const nalu of nals) {
    writeNalLength(out, off, params.nalLengthSize, nalu.length);
    off += params.nalLengthSize;
    out.set(nalu, off);
    off += nalu.length;
  }
  return { data: out, isReference, hasVcl, hasBSlice };
}

/**
 * Expand a closed GOP of unique AVCC H.264 samples with run lengths (`repeatCount >= 1`)
 * into a strict CFR sequence of MP4 video samples by injecting spec-compliant CAVLC
 * P-Skip slices for every held frame.
 *
 * Returns `null` if the stream's SPS/PPS cannot legally accept P-Skip expansion.
 */
export function expandAvccGopWithPSkip(
  avcC: Uint8Array,
  uniqueFrames: readonly AvccUniqueFrameRun[],
  sampleDuration = 1000,
): Mp4ExpandedVideoSample[] | null {
  if (uniqueFrames.length === 0) return [];
  const hasRepeats = uniqueFrames.some((f) => f.repeatCount > 1);
  if (!hasRepeats) {
    return uniqueFrames.map((f) => ({
      data: f.data,
      duration: sampleDuration,
      ctsOffset: 0,
      isSync: f.isSync,
    }));
  }

  const resolved = resolveAvccPSkipMode(avcC);
  if (!resolved) return null;
  const { mode, params } = resolved;
  const frameNumMask = (1 << params.log2MaxFrameNum) - 1;
  const pocLsbMask = params.picOrderCntType === 0 ? (1 << params.log2MaxPocLsb) - 1 : 0;

  const samples: Mp4ExpandedVideoSample[] = [];
  let outputFrameIndex = 0;
  let refFrameNum = 0;

  for (let i = 0; i < uniqueFrames.length; i++) {
    const run = uniqueFrames[i]!;
    if (!Number.isInteger(run.repeatCount) || run.repeatCount < 1) {
      throw new Error(`Invalid repeatCount ${run.repeatCount} at unique frame ${i}.`);
    }

    if (mode === 'poc0-nonref') {
      // ITU-T H.264 §8.2.1.1: non-reference P-Skips do not update prevPicOrderCntLsb,
      // so the POC delta 2*(repeatCount - 1) must stay strictly below MaxPicOrderCntLsb / 2.
      const maxNonRefSkips = (1 << (params.log2MaxPocLsb - 2)) - 1;
      if (run.repeatCount - 1 > maxNonRefSkips) {
        return null;
      }
      const pocLsb = (outputFrameIndex * 2) & pocLsbMask;
      const patched = patchAvccAccessUnitSliceHeaders(run.data, params, { pocLsb });
      if (!patched.hasVcl || patched.hasBSlice || !patched.isReference) return null;
      if (run.isSync) {
        refFrameNum = 1;
      } else {
        refFrameNum = (refFrameNum + 1) & frameNumMask;
      }
      samples.push({
        data: patched.data,
        duration: sampleDuration,
        ctsOffset: 0,
        isSync: run.isSync,
      });
      outputFrameIndex++;

      for (let k = 1; k < run.repeatCount; k++) {
        const skipPocLsb = (outputFrameIndex * 2) & pocLsbMask;
        samples.push({
          data: buildAvccPSkipSample(params, {
            reference: false,
            frameNum: refFrameNum,
            pocLsb: skipPocLsb,
          }),
          duration: sampleDuration,
          ctsOffset: 0,
          isSync: false,
        });
        outputFrameIndex++;
      }
    } else {
      const frameNum = run.isSync ? 0 : refFrameNum;
      const patched = patchAvccAccessUnitSliceHeaders(run.data, params, { frameNum });
      if (!patched.hasVcl || patched.hasBSlice || !patched.isReference) return null;
      refFrameNum = (frameNum + 1) & frameNumMask;
      samples.push({
        data: patched.data,
        duration: sampleDuration,
        ctsOffset: 0,
        isSync: run.isSync,
      });
      outputFrameIndex++;

      for (let k = 1; k < run.repeatCount; k++) {
        samples.push({
          data: buildAvccPSkipSample(params, {
            reference: true,
            frameNum: refFrameNum,
          }),
          duration: sampleDuration,
          ctsOffset: 0,
          isSync: false,
        });
        refFrameNum = (refFrameNum + 1) & frameNumMask;
        outputFrameIndex++;
      }
    }
  }

  return samples;
}
