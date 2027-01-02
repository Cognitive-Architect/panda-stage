import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FFmpegAdapter,
  segmentDecodeKeys,
  FFmpegAdapterError,
  NodeProcessRunner,
  type ProcessResult,
  type ProcessRunOptions,
  type ProcessRunner,
} from '../../src/main/services/FFmpegAdapter';
import { EncodePngSequenceRequestSchema } from '../../src/shared/ffmpeg-types';

type FakeResponse =
  | ProcessResult
  | Error
  | ((
      executable: string,
      args: readonly string[],
      options?: ProcessRunOptions,
    ) => Promise<ProcessResult> | ProcessResult);

const VERSION_RESULT: ProcessResult = {
  code: 0,
  signal: null,
  stdout: 'ffmpeg version test-build Copyright test\n',
  stderr: '',
};
const ENCODERS_RESULT: ProcessResult = {
  code: 0,
  signal: null,
  stdout: ' V..... libx264 H.264 encoder\n',
  stderr: '',
};

class FakeRunner implements ProcessRunner {
  readonly calls: Array<{
    executable: string;
    args: readonly string[];
    options?: ProcessRunOptions;
  }> = [];

  constructor(private readonly responses: FakeResponse[]) {}

  async run(
    executable: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ): Promise<ProcessResult> {
    this.calls.push({ executable, args: [...args], options });
    const response = this.responses.shift();
    if (!response) throw new Error('FakeRunner has no queued response.');
    if (response instanceof Error) throw response;
    if (typeof response === 'function') {
      return response(executable, args, options);
    }
    return response;
  }
}

async function writeFrames(directory: string, indices: number[]) {
  await mkdir(directory, { recursive: true });
  await Promise.all(
    indices.map((index) =>
      writeFile(
        path.join(directory, `frame_${String(index).padStart(6, '0')}.png`),
        new Uint8Array([137, 80, 78, 71]),
      ),
    ),
  );
}

describe('FFmpegAdapter', () => {
  let temporaryRoot: string;

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-stage-ffmpeg-'));
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it.each([
    ['standard', 4800, 'faster'], ['standard', undefined, undefined], ['high', 4800, undefined],
  ] as const)('selects the measured fixed bitrate preset for %s at %s kbps', async (quality, videoBitrateKbps, preset) => {
    const outputPath = path.join(temporaryRoot, 'segment-000.mp4');
    const runner = new FakeRunner([ENCODERS_RESULT, VERSION_RESULT, async () => {
      await writeFile(outputPath, 'encoded segment');
      return { code: 0, signal: null, stdout: '', stderr: '' };
    }]);
    const adapter = new FFmpegAdapter({ runner });
    await adapter.encodeIndependentMp4Segment({ outputPath, fps: 24, frameCount: 48, quality, videoBitrateKbps,
      reordered: true, rawVideo: { width: 1280, height: 720 } }, Readable.from([]), new AbortController().signal);
    const args = runner.calls.at(-1)!.args;
    expect(args).toEqual(expect.arrayContaining(['libx264', 'yuv420p',
      preset ? 'open-gop=0:scenecut=0:sync-lookahead=0' : 'open-gop=0:scenecut=0',
      videoBitrateKbps ? '4800k' : '-crf']));
    expect(args.includes('-preset') ? args[args.indexOf('-preset') + 1] : undefined).toBe(preset);
    expect(args).not.toContain('+faststart');
  });

  it('decodes short first deliveries and collects the exact video-only revision table in one process', async () => {
    const streams = [
      { index: 0, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
      { index: 1, codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1', time_base: '1/24000',
        extradata_hash: 'SHA256:c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7', nb_read_frames: '1', nb_read_packets: '1', nb_frames: '1', width: 1280, height: 720 },
    ];
    const packet = { stream_index: 1, pts: 0, dts: -2000, duration: 1000, size: '592', flags: 'K__', data_hash: 'SHA256:a08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1ee' };
    const packets = [{ stream_index: 0 }, packet];
    const check = async (stdout: string, stderr = '') => {
      const runner = new FakeRunner([{ code: 0, signal: null, stdout, stderr }]);
      const result = await new FFmpegAdapter({ runner }).checkMp4Revision('out.mp4', 1, 24, [0], undefined, new AbortController().signal);
      return { ...result, calls: runner.calls };
    };
    const good = await check(JSON.stringify({ streams, packets }));
    expect(good.calls).toHaveLength(1);
    expect(good.calls[0]?.args).toEqual(expect.arrayContaining(['-count_frames', '-show_data_hash', 'sha256', '-enable_drefs', '0']));
    expect(good).toMatchObject({
      probe: { frameCount: 1, audioCodecName: 'aac', audioSampleRate: 48000, width: 1280 },
      candidate: { starts: [0], rows: ['packet|0|-2000|1000|592|K__|SHA256:a08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1ee', 'stream|h264|avc1|1/24000|SHA256:c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7'] },
    });
    const moved = new FakeRunner([{ code: 0, signal: null, stderr: '', stdout: JSON.stringify({
      streams: [streams[0], { ...streams[1], nb_read_frames: '2', nb_read_packets: '2', nb_frames: '2' }],
      packets: [packet, { ...packet, pts: 1000, dts: -1000 }],
    }) }]);
    const shifted = await new FFmpegAdapter({ runner: moved }).checkMp4Revision(
      'shifted.mp4', 2, 24, [0, 1], { rows: ['first', 'second', 'stream'], starts: [0] }, new AbortController().signal,
    );
    expect(shifted.probe?.frameCount).toBe(2);
    expect(moved.calls).toHaveLength(1);
    for (const invalid of [
      await check(JSON.stringify({ streams, packets }), 'decode error'),
      await check(JSON.stringify({ streams: [streams[0], { ...streams[1], nb_read_frames: '0' }], packets })),
      await check(JSON.stringify({ streams, packets: [{ ...packet, data_hash: undefined }] })),
      await check(JSON.stringify({ streams, packets: [packet, packet] })),
      await check('{"packets":['),
    ]) {
      expect(invalid).toMatchObject({ decoded: false });
      expect(invalid).not.toHaveProperty('probe');
      expect(invalid).not.toHaveProperty('candidate');
    }
    expect((await check(JSON.stringify({ streams, packets: [] })))).not.toHaveProperty('probe');
  });

  it('overlaps a long cold decode and packet inspection only when both proofs are valid', async () => {
    const frames = 720;
    const packets = Array.from({ length: frames }, (_, i) =>
      'packet|' + i * 1000 + '|' + i * 1000 + '|1000|592|' + (i % 24 ? '___' : 'K__') + '|SHA256:a08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1ee');
    const table = packets.concat('stream|h264|avc1|1/24000|SHA256:c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7').join('\n');
    const check = async (count = frames, stderr = '', rows = table) => {
      const runner = new FakeRunner([
        { code: 0, signal: null, stdout: rows, stderr: '' },
        { code: 0, signal: null, stderr, stdout: JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264',
          nb_read_frames: String(count), nb_frames: String(frames) }] }) },
      ]);
      const pending = new FFmpegAdapter({ runner }).checkMp4Revision(
        'cold.mp4', frames, 24, [0, 24], undefined, new AbortController().signal, true);
      expect(runner.calls).toHaveLength(2);
      expect(runner.calls[0]?.args).toContain('-show_data_hash');
      expect(runner.calls[1]?.args).toContain('-count_frames');
      return pending;
    };
    expect(await check()).toMatchObject({ decoded: true, probe: { frameCount: frames } });
    expect(await check(frames - 1)).toEqual({ decoded: false });
    expect(await check(frames, 'decode failed')).toEqual({ decoded: false });
    expect(await check(frames, '', table.replace('K__', '___'))).toEqual({ decoded: false });
  });

  it('decodes the entire changed group and falls back on wrong seeks, missing frames, changed cuts or aborts', async () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      'packet|' + i * 1000 + '|' + (i - 2) * 1000 + '|1000|592|' + (i % 2 ? '___' : 'K__') + '|SHA256:a08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1ee');
    rows.push('stream|h264|avc1|1/24000|SHA256:c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7');
    const starts = [0, 2, 4, 6];
    const signal = new AbortController().signal;
    const table = rows.map((row, i) => i === 3 ? row.replace('a08fb1ee', 'e0cd1234') : row).join('\n');
    const check = async (times: number[], cuts = starts, stream = table) => {
      const frames = times.map((t, i) => ({ key_frame: i === 0 ? 1 : 0, best_effort_timestamp: t * 1000 }));
      const runner = new FakeRunner([stream, JSON.stringify({ frames })].map(stdout => ({ code: 0, signal: null, stdout, stderr: '' })));
      const result = await new FFmpegAdapter({ runner }).checkMp4Revision('out.mp4', 8, 24, cuts, { rows, starts }, signal);
      return { ...result, calls: runner.calls };
    };
    const verified = await check([2, 3]);
    expect(verified.decoded).toBe(true);
    expect(verified.calls[1]?.args).toContain('0.093750%+#2');
    expect((await check([0, 1])).decoded).toBe(false);
    expect((await check([2])).decoded).toBe(false);
    expect((await check([2, 3], [0, 4, 6])).decoded).toBe(false);
    expect((await check([2, 3], starts, table.replace('c59384f7', '275a3cd1'))).decoded).toBe(false);
    expect((await check([2, 3], starts, table.replace('packet|2000|0|1000|592|K', 'packet|2000|0|1000|_'))).decoded).toBe(false);
    const abort = new AbortController();
    abort.abort(new Error('Stopped'));
    await expect(new FFmpegAdapter({ runner: new FakeRunner([]) })
      .checkMp4Revision('out.mp4', 8, 24, starts, { rows, starts }, abort.signal)).rejects.toThrow('Stopped');
  });

  it('binds reordered B-frames to distinct presentation slots inside each independent GOP', () => {
    const make = (pts: number[], shift = 0) => ({
      starts: shift ? [0, shift] : [0],
      rows: [...Array.from({ length: shift }, (_, i) => i), ...pts.map(time => time + shift)].map((time, i) =>
        `packet|${time * 1000}|${(i - 2) * 1000}|1000|130|${i === 0 || i === shift ? 'K__' : '___'}|SHA256:${String(i < shift ? 9 : i - shift + 1).repeat(64)}`)
        .concat('stream|h264|avc1|1/24000|SHA256:' + 'a'.repeat(64)),
    });
    const key = segmentDecodeKeys(make([0, 3, 1, 2]))?.[0];
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(segmentDecodeKeys(make([0, 3, 1, 2], 2))?.[1]).toBe(key);
    expect(segmentDecodeKeys(make([0, 3, 2, 1]))?.[0]).not.toBe(key);
    expect(segmentDecodeKeys(make([0, 3, 1, 1]))).toBeUndefined();
    expect(segmentDecodeKeys(make([0, 4, 1, 2]))).toBeUndefined();
    expect(segmentDecodeKeys(make([1, 3, 0, 2]))).toBeUndefined();
  });

  it('moves independent closed groups after an extra opening frame and rechecks every changed slot', async () => {
    const make = (ids: number[], starts: number[]) => ({
      starts, rows: ids.map((id, i) =>
        `packet|${i * 1000}|${i * 1000}|1000|130|${starts.includes(i) ? 'K__' : '___'}|SHA256:${String(id).repeat(64)}`)
        .concat('stream|h264|avc1|1/24000|SHA256:' + 'a'.repeat(64)),
    });
    const prior = make([1, 2, 3, 4, 5, 6, 7, 8], [0, 2, 4, 6]);
    const next = make([1, 2, 9, 3, 4, 5, 6, 7, 8], [0, 3, 5, 7]);
    const check = async (rows: string[]) => {
      const runner = new FakeRunner([rows.join('\n'), JSON.stringify({ frames: [0, 1, 2].map(i => ({
        key_frame: i ? 0 : 1, best_effort_timestamp: i * 1000,
      })) })].map(stdout => ({ code: 0, signal: null, stdout, stderr: '' })));
      const result = await new FFmpegAdapter({ runner }).checkMp4Revision('out.mp4', 9, 24, next.starts, prior,
        new AbortController().signal);
      return { ...result, calls: runner.calls };
    };
    for (const ids of [[1, 2, 1, 2, 5, 6, 7, 8], [3, 4, 1, 2, 5, 6, 7, 8]]) {
      const swapped = make(ids, prior.starts);
      const runner = new FakeRunner([swapped.rows.join('\n'), JSON.stringify({ frames: [2, 3].map(i => ({
        key_frame: i === 2 ? 1 : 0, best_effort_timestamp: i * 1000,
      })) })].map(stdout => ({ code: 0, signal: null, stdout, stderr: '' })));
      expect(await new FFmpegAdapter({ runner }).checkMp4Revision('out.mp4', 8, 24, prior.starts, prior,
        new AbortController().signal)).toMatchObject({ decoded: true, checkedFrames: 2 });
      expect(runner.calls[1]?.args).toContain('0.093750%+#2');
    }
    const moved = await check(next.rows);
    expect(moved).toMatchObject({ decoded: true, checkedFrames: 3 });
    expect(moved.calls[1]?.args).toContain('0.010417%+#3');
    expect((await check(next.rows.map((row, i) => i === 4 ? row.replace('|4000|', '|3000|') : row))).decoded).toBe(false);
    expect((await check(next.rows.map((row, i) => i === 4 ? row.replace('4444', '4445') : row))).decoded).toBe(false);
  });

  it('compares copied H.264 packets including timing and decoding parameters before reusing a count', async () => {
    const source = 'packet|0|-2000|1000|251992|K__|SHA256:6be046676be046676be046676be046676be046676be046676be046676be04667\n' +
      'packet|1000|-1000|1000|51292|___|SHA256:a08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1ee\nstream|h264|avc1|1/24000|SHA256:c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7c59384f7\n';
    const match = async (output: string, frames = 2, input: string | string[] = source) => {
      const results = typeof input === 'string' ? [input, output] : [output];
      const runner = new FakeRunner(results.map(stdout => ({ code: 0, signal: null, stdout, stderr: '' })));
      const adapter = new FFmpegAdapter({ runner });
      const silent = typeof input === 'string' ? 'silent.mp4' : input;
      return adapter.matchesMp4Picture(silent, 'with-audio.mp4', frames, new AbortController().signal);
    };
    expect(await match(source)).toBe(true);
    expect(await match(source.replace('6be04667', '8be04667'))).toBe(false);
    expect(await match(source.replace('-2000', '-1000'))).toBe(false);
    expect(await match(source.replace('c59384f7', '759384f7'))).toBe(false);
    expect(await match(source, 3)).toBeUndefined();
    const incomplete = source.replace('SHA256:a08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1eea08fb1ee', 'N/A');
    expect(await match(incomplete, 2, incomplete)).toBeUndefined();
    const saved = source.trim().split('\n');
    expect(await match(source, 2, saved)).toBe(true);
    expect(await match(source, 2, saved.slice(1))).toBeUndefined();
    expect(await match(source.replace('6be04667', '8be04667'), 2, saved)).toBe(false);
    expect(await match(source.replace('1/24000', '1/12288'), 2, saved)).toBe(false);
  });

  it.each(['success', 'retry', 'partial-final', 'abort', 'occupied'] as const)('joins contiguous MP4 groups in order and drains work on %s', async scenario => {
    const directory = path.join(temporaryRoot, '长片 staging');
    await mkdir(directory);
    const outputPath = path.join(temporaryRoot, 'delivery.mp4');
    const names = Array.from({ length: 8 }, (_, i) => 'segment-00' + i + '.mp4');
    const request = { directory, outputPath, names, frameCounts: [48, 25, 25, 12, 36, 13, 24, 24], fps: 24, joinGroups: 4 };
    const controller = new AbortController();
    const groups: string[] = [];
    let final: string | undefined;
    let partial = false;
    let drained = 0;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const run: FakeResponse = async (_file, args, options) => {
      const list = await readFile(path.join(options!.cwd!, args[args.indexOf('-i') + 1]!), 'utf8');
      if (args.includes('+faststart')) {
        final = list;
        expect(drained).toBe(4);
        const grouped = list.includes('part-0.mp4');
        if (grouped && scenario === 'occupied') await writeFile(outputPath, 'somebody else', { flag: 'wx' });
        if (grouped && scenario === 'partial-final') {
          partial = true;
          await writeFile(args.at(-1)!, 'partial', { flag: 'wx' });
          return { code: 1, signal: null, stdout: '', stderr: 'interrupted while writing' };
        }
        await writeFile(args.at(-1)!, 'complete', { flag: 'wx' });
      } else {
        expect(args).not.toContain('+faststart');
        groups.push(list);
        if (groups.length === 4) {
          if (scenario === 'abort') controller.abort();
          release();
        }
        await pending;
        drained++;
        if (scenario === 'retry' && list.includes(names[0]!)) return { code: 1, signal: null, stdout: '', stderr: 'full' };
      }
      return { code: 0, signal: null, stdout: '', stderr: '' };
    };
    const runner = new FakeRunner(Array<FakeResponse>(6).fill(run));
    const result = new FFmpegAdapter({ runner }).joinIndependentMp4Segments(request, controller.signal);
    if (scenario === 'abort' || scenario === 'occupied') await expect(result).rejects.toThrow();
    else await result;
    if (scenario !== 'abort') expect(await readFile(outputPath, 'utf8')).toBe(scenario === 'occupied' ? 'somebody else' : 'complete');
    expect(partial).toBe(scenario === 'partial-final');
    expect(drained).toBe(4);
    expect(groups.sort().flatMap(list => list.match(/segment-\d+\.mp4/gu) ?? [])).toEqual(names);
    if (scenario === 'success' || scenario === 'occupied') {
      expect(final?.match(/duration .+/gu)).toEqual(['duration 3.041667', 'duration 1.541666', 'duration 2.041667']);
      expect(final?.match(/file '.+'/gu)).toEqual([0, 1, 2, 3].map(i => "file 'part-" + i + ".mp4'"));
    } else if (scenario === 'retry' || scenario === 'partial-final') {
      expect(final?.match(/segment-\d+\.mp4/gu)).toEqual(names);
    } else expect(final).toBeUndefined();
    expect((await readdir(directory)).filter(name => name !== 'segments.ffconcat')).toEqual([]);
  });

  it('opens a portable relative concat list in its owned working directory', async () => {
    const directory = path.join(temporaryRoot, 'staging with spaces');
    await mkdir(directory);
    const outputPath = path.join(temporaryRoot, 'joined.mp4');
    const runner = new FakeRunner([{ code: 0, signal: null, stdout: '', stderr: '' }]);
    const adapter = new FFmpegAdapter({ runner });
    const { signal } = new AbortController();
    await adapter.joinIndependentMp4Segments({
      directory, outputPath, names: ['segment-000.mp4', 'segment-001.mp4', 'segment-002.mp4', 'segment-003.mp4'],
      frameCounts: [48, 25, 25, 12], fps: 24,
    }, signal);
    expect(await readFile(path.join(directory, 'segments.ffconcat'), 'utf8')).toBe([
      'ffconcat version 1.0', "file 'segment-000.mp4'", 'duration 2.000000',
      "file 'segment-001.mp4'", 'duration 1.041667', "file 'segment-002.mp4'", 'duration 1.041666',
      "file 'segment-003.mp4'", '',
    ].join('\n'));
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({ options: { cwd: directory, signal } });
    expect(runner.calls[0]?.args).toEqual([
      '-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1',
      '-auto_convert', '0', '-i', 'segments.ffconcat', '-map', '0:v:0', '-an', '-c:v', 'copy',
      '-video_track_timescale', '24000', '-movflags', '+faststart', outputPath,
    ]);
  });

  it('checks stream and packet timestamps for a short joined review in one probe', async () => {
    const stream = { codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1', pix_fmt: 'yuv420p',
      width: 16, height: 16, time_base: '1/24000', start_pts: 0, duration_ts: 120000, extradata_hash: 'SHA256:' + 'b'.repeat(64) };
    const packets = Array.from({ length: 120 }, (_, i) => ({
      pts: i * 1000, dts: i * 1000, duration: 1000, flags: i % 48 ? '___' : 'K__',
    }));
    const runner = new FakeRunner([{ code: 0, signal: null, stdout: JSON.stringify({ streams: [stream], packets }), stderr: '' }]);
    await new FFmpegAdapter({ runner }).inspectIndependentMp4('review.mp4', {
      fps: 24, width: 16, height: 16, frameCount: 120, keyFrames: [0, 48, 96],
    }, new AbortController().signal);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.args.join(' ')).toContain('packet=pts,dts,duration,flags');
  });

  it.each([
    ['duplicate presentation slot', [0, 2, 2, 3, 5, 4], -2],
    ['cross-cut reorder', [0, 4, 1, 3, 5, 2], -2],
    ['wrong decode delay', [0, 2, 1, 3, 5, 4], -1],
  ] as const)('rejects an independent track with %s', async (_name, slots, delay) => {
    const stream = { codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1', pix_fmt: 'yuv420p',
      width: 16, height: 16, time_base: '1/24000', start_pts: 0, duration_ts: 6000, extradata_hash: 'SHA256:' + 'a'.repeat(64) };
    const packets = slots.map((pts, i) => ({
      pts: pts * 1000, dts: (i + delay) * 1000, duration: 1000, flags: i % 3 ? '___' : 'K__',
    }));
    const runner = new FakeRunner([{ stdout: JSON.stringify({ streams: [stream], packets }), stderr: '', code: 0, signal: null }]);
    await expect(new FFmpegAdapter({ runner }).inspectIndependentMp4('joined.mp4', {
      fps: 24, width: 16, height: 16, frameCount: 6, keyFrames: [0, 3], reordered: true,
    }, new AbortController().signal)).rejects.toThrow('packet clock');
  });

  it.each(['alpha-tag', 'clock', 'decode-clock', 'missing-duration', 'key-boundary', 'alpha-frames', 'side-data-as-packet', 'truncated-json'] as const)('rejects independent alpha WebM with invalid %s evidence', async invalid => {
    const stream = { codec_type: 'video', codec_name: 'vp9', profile: 'Profile 0', pix_fmt: 'yuv420p',
      width: 16, height: 16, time_base: '1/1000', start_pts: 0, tags: { ALPHA_MODE: invalid === 'alpha-tag' ? '0' : '1' } };
    const packets = JSON.stringify({ packets: [
      { pts: 0, dts: 0, duration: 41, flags: invalid === 'key-boundary' ? '___' : 'K__', side_data_list: [{}] },
      { pts: invalid === 'clock' ? 43 : 42, dts: invalid === 'decode-clock' ? 43 : 42,
        ...(invalid === 'missing-duration' ? {} : { duration: 41 }), flags: '___', side_data_list: [{}] },
      ...(invalid === 'side-data-as-packet' ? [{}] : []),
    ] });
    const decoded = [
      '0,0,0,1,640,' + 'a'.repeat(32),
      '1,0,0,1,256,' + 'b'.repeat(32),
      '0,1,1,1,640,' + 'c'.repeat(32),
      ...(invalid === 'alpha-frames' ? [] : ['1,1,1,1,256,' + 'd'.repeat(32)]),
    ].join('\n');
    const response = (stdout: string): ProcessResult => ({ code: 0, signal: null, stdout, stderr: '' });
    const runner = new FakeRunner([response(JSON.stringify({ streams: [stream] })), response(invalid === 'truncated-json' ? packets.slice(0, -2) : packets), response(decoded)]);
    await expect(new FFmpegAdapter({ runner }).inspectIndependentWebm('review.webm', {
      fps: 24, width: 16, height: 16, frameCount: 2, keyFrames: [0],
    }, new AbortController().signal)).rejects.toThrow(/WebM|alpha/i);
  });

  it.each([
    { videoStart: 0, audioStart: -7, preSkip: '3801', allowed: true },
    { videoStart: 7, audioStart: 0, preSkip: '3801', allowed: true },
    { videoStart: 20, audioStart: 13, preSkip: '3801', allowed: false },
    { videoStart: 7, audioStart: 0, preSkip: '5001', allowed: false },
  ])('requires native Opus preroll, not arbitrary common timestamp shift ($videoStart/$audioStart/$preSkip)', async ({ videoStart, audioStart, preSkip, allowed }) => {
    const video = { codec_type: 'video', codec_name: 'vp9', profile: 'Profile 0', pix_fmt: 'yuv420p',
      width: 16, height: 16, time_base: '1/1000', start_pts: videoStart, tags: { ALPHA_MODE: '1' } };
    const audio = { codec_type: 'audio', codec_name: 'opus', sample_rate: '48000', time_base: '1/1000', start_pts: audioStart,
      extradata: '\n00000000: 4f70 7573 4865 6164 0102 ' + preSkip + ' 80bb 0000  OpusHead\n' };
    const packets = JSON.stringify({ packets: [
      { pts: videoStart, dts: videoStart, duration: 41, flags: 'K_', side_data_list: [{}] },
      { pts: videoStart + 42, dts: videoStart + 42, duration: 41, flags: '__', side_data_list: [{}] },
    ] });
    const decoded = [
      '0,0,0,1,640,' + 'a'.repeat(32), '1,0,0,1,256,' + 'b'.repeat(32),
      '0,1,1,1,640,' + 'c'.repeat(32), '1,1,1,1,256,' + 'd'.repeat(32),
    ].join('\n');
    const response = (stdout: string): ProcessResult => ({ code: 0, signal: null, stdout, stderr: '' });
    const runner = new FakeRunner([response(JSON.stringify({ streams: [video, audio] })), response(packets), response(decoded)]);
    const result = new FFmpegAdapter({ runner }).inspectIndependentWebm('mixed.webm', {
      fps: 24, width: 16, height: 16, frameCount: 2, keyFrames: [0], mixed: true,
    }, new AbortController().signal);
    if (allowed) await expect(result).resolves.toMatchObject({ frames: ['a'.repeat(32) + ':' + 'b'.repeat(32),
      'c'.repeat(32) + ':' + 'd'.repeat(32)] });
    else await expect(result).rejects.toThrow('absolute clock or Opus pre-skip');
  });

  it.each([true, false])('requires actual first decoded sample evidence for the legacy Opus convention (%s)', async valid => {
    const video = { codec_type: 'video', codec_name: 'vp9', profile: 'Profile 0', pix_fmt: 'yuv420p',
      width: 16, height: 16, time_base: '1/1000', start_pts: 7, tags: { ALPHA_MODE: '1' } };
    const audio = { codec_type: 'audio', codec_name: 'opus', sample_rate: '48000', time_base: '1/1000', start_pts: -7,
      extradata: '\n00000000: 4f70 7573 4865 6164 0101 3801 80bb 0000  OpusHead\n' };
    const packets = JSON.stringify({ packets: [
      { pts: 7, dts: 7, duration: 41, flags: 'K_', side_data_list: [{}] },
      { pts: 49, dts: 49, duration: 41, flags: '__', side_data_list: [{}] },
    ] });
    const first = JSON.stringify({ packets_and_frames: [
      { type: 'packet', pts: -7, dts: -7, duration: 20 },
      { type: 'frame', pts: valid ? 0 : 7, best_effort_timestamp: valid ? 0 : 7, nb_samples: 648 },
    ] });
    const decoded = [
      '0,0,0,1,640,' + 'a'.repeat(32), '1,0,0,1,256,' + 'b'.repeat(32),
      '0,1,1,1,640,' + 'c'.repeat(32), '1,1,1,1,256,' + 'd'.repeat(32),
    ].join('\n');
    const response = (stdout: string): ProcessResult => ({ code: 0, signal: null, stdout, stderr: '' });
    const runner = new FakeRunner([response(JSON.stringify({ streams: [video, audio] })), response(packets), response(first), response(decoded)]);
    const result = new FFmpegAdapter({ runner }).inspectIndependentWebm('mixed.webm', {
      fps: 24, width: 16, height: 16, frameCount: 2, keyFrames: [0], mixed: true,
    }, new AbortController().signal);
    if (valid) await expect(result).resolves.toMatchObject({ frames: ['a'.repeat(32) + ':' + 'b'.repeat(32), 'c'.repeat(32) + ':' + 'd'.repeat(32)] });
    else await expect(result).rejects.toThrow('legacy Opus preroll proof');
  });

  it('keeps legacy nested BlockAdditional JSON distinct from actual WebM packets', async () => {
    const stream = { codec_type: 'video', codec_name: 'vp9', profile: 'Profile 0', pix_fmt: 'yuv420p',
      width: 16, height: 16, time_base: '1/1000', start_pts: 0, tags: { alpha_mode: '1' } };
    // Actual compact JSON shape emitted by the bundled FFprobe 5.1 release.
    const packets = '{ "packets": [\n{ "pts": 0, "dts": 0, "duration": 41, "flags": "K_", "side_data_list": [\n{ }\n] },' +
      '\n{ "pts": 42, "dts": 42, "duration": 41, "flags": "__", "side_data_list": [\n{ }\n] }\n] }';
    const decoded = [
      '0,0,0,1,640,' + 'a'.repeat(32), '1,0,0,1,256,' + 'b'.repeat(32),
      '0,1,1,1,640,' + 'c'.repeat(32), '1,1,1,1,256,' + 'd'.repeat(32),
    ].join('\n');
    const response = (stdout: string): ProcessResult => ({ code: 0, signal: null, stdout, stderr: '' });
    const runner = new FakeRunner([response(JSON.stringify({ streams: [stream] })), response(packets), response(decoded)]);
    await expect(new FFmpegAdapter({ runner }).inspectIndependentWebm('review.webm', {
      fps: 24, width: 16, height: 16, frameCount: 2, keyFrames: [0],
    }, new AbortController().signal)).resolves.toMatchObject({ frames: ['a'.repeat(32) + ':' + 'b'.repeat(32), 'c'.repeat(32) + ':' + 'd'.repeat(32)] });
    expect(runner.calls[1]?.args).toContain('json=compact=1');
  });

  it('reads the version banner and actual MP4 encoders together, ignoring build flags', async () => {
    const stderr = VERSION_RESULT.stdout + 'configuration: --enable-libx264';
    const runner = new FakeRunner([{ ...ENCODERS_RESULT, stderr }, { ...ENCODERS_RESULT, stdout: ' A..... aac AAC', stderr }]);
    const adapter = new FFmpegAdapter({ runner });
    await expect(adapter.validateExecutable()).resolves.toMatchObject({ versionLine: VERSION_RESULT.stdout.trim() });
    expect(runner.calls.map(call => call.args)).toEqual([['-encoders']]);
    await expect(adapter.validateExecutable()).rejects.toMatchObject({ code: 'ENCODER_UNAVAILABLE' });
  });

  it('reads the FFmpeg version and requires libx264', async () => {
    const runner = new FakeRunner([ENCODERS_RESULT, VERSION_RESULT]);
    const adapter = new FFmpegAdapter({
      ffmpegPath: 'C:\\Tools With Spaces\\ffmpeg.exe',
      runner,
    });

    await expect(adapter.validateExecutable()).resolves.toEqual({
      executable: 'C:\\Tools With Spaces\\ffmpeg.exe',
      versionLine: 'ffmpeg version test-build Copyright test',
      hasLibx264: true,
    });
    expect(runner.calls.map((call) => call.args)).toEqual([
      ['-encoders'],
      ['-version'],
    ]);
  });

  it('checks version and encoders once per installed FFmpeg binary identity for MP4 with audio', async () => {
    const exe = path.join(temporaryRoot, 'ffmpeg.exe');
    await writeFile(exe, 'v1');
    const encoders = {
      code: 0, signal: null,
      stdout: ' V..... libx264 H.264 encoder\n A..... aac AAC encoder\n', stderr: '',
    };
    const runner = new FakeRunner([encoders, VERSION_RESULT, encoders, VERSION_RESULT]);
    const adapter = new FFmpegAdapter({ ffmpegPath: exe, runner });
    await adapter.validateWorkbenchOutput('mp4', {
      width: 1280, height: 720, fps: 24, fit: 'fit', quality: 'standard', audio: true, transparent: false,
    });
    await adapter.validateExecutable();
    await adapter.validateAudioMuxExecutable();
    expect(runner.calls.map(call => call.args)).toEqual([
      ['-encoders'],
      ['-version'],
    ]);
    await writeFile(exe, 'v2-replaced');
    await adapter.validateExecutable();
    expect(runner.calls).toHaveLength(4);
  });

  it('does not cache missing encoder results so repeat failures preserve diagnostics', async () => {
    const exe = path.join(temporaryRoot, 'ffmpeg-no-aac.exe');
    await writeFile(exe, 'no-aac');
    const encoders = {
      code: 0, signal: null,
      stdout: ' V..... libx264 H.264 encoder\n', stderr: 'missing-aac-stderr',
    };
    const runner = new FakeRunner([encoders, VERSION_RESULT, encoders, VERSION_RESULT]);
    const adapter = new FFmpegAdapter({ ffmpegPath: exe, runner });
    await expect(adapter.validateAudioMuxExecutable()).rejects.toMatchObject({
      code: 'ENCODER_UNAVAILABLE',
      diagnostics: expect.objectContaining({ exitCode: 0, stderr: 'missing-aac-stderr' }),
    });
    await expect(adapter.validateAudioMuxExecutable()).rejects.toMatchObject({
      code: 'ENCODER_UNAVAILABLE',
      diagnostics: expect.objectContaining({ exitCode: 0, stderr: 'missing-aac-stderr' }),
    });
    expect(runner.calls).toHaveLength(4);
  });

  describe('hardware H.264 selection', () => {
    const options = { width: 1280, height: 720, fps: 24, videoBitrateKbps: 2000 };
    const encoded: ProcessResult = { code: 0, signal: null, stdout: '', stderr: '' };
    const failed = { ...encoded, code: 1, stderr: 'device unavailable' };
    const decoded = { ...encoded, stdout: [
      '#dimensions 0: 1280x720',
      '0, 0, 0, 1, 1382400, b642e06b230ddaecaff0d01b09ac87c5',
    ].join('\n') };
    const testAdapter = (responses: FakeResponse[]) => {
      const runner = new FakeRunner(responses);
      const adapter = new FFmpegAdapter({ runner });
      const metadata = vi.spyOn(adapter, 'probeVideo').mockResolvedValue({
        codecName: 'h264', pixelFormat: 'yuv420p', width: 1280, height: 720, fps: 24,
        frameCount: 1, durationSeconds: 1 / 24, hasAudio: false, audioCodecName: null,
        audioSampleRate: null, audioChannels: null, audioStartSeconds: null, audioDurationSeconds: null,
        formatDurationSeconds: 1 / 24, raw: null,
      });
      return { adapter, runner, metadata };
    };

    it('tries the next candidate after valid metadata but a decode error', async () => {
      const { adapter, runner, metadata } = testAdapter([encoded, failed, encoded, decoded]);
      const signal = new AbortController().signal;
      await expect(adapter.probeRawH264Encoder('auto', temporaryRoot, options, signal)).resolves.toBe('h264_qsv');
      expect(runner.calls.filter(call => call.args.includes('lavfi'))
        .map(call => call.args[call.args.indexOf('-c:v') + 1])).toEqual(['h264_nvenc', 'h264_qsv']);
      expect(runner.calls[3]?.args).toEqual(expect.arrayContaining(['-xerror', '-frames:v', '1', 'framemd5']));
      expect(metadata).toHaveBeenCalledTimes(2);
    });

    it.each([encoded, failed, { ...decoded, stdout: decoded.stdout.replace('1382400', '12') }])(
      'leaves software selected when the specified candidate has no valid decoded frame %#',
      async outcome => {
        const { adapter, runner } = testAdapter([encoded, outcome]);
        const signal = new AbortController().signal;
        await expect(adapter.probeRawH264Encoder('h264_amf', temporaryRoot, options, signal)).resolves.toBeUndefined();
        await expect(adapter.probeRawH264Encoder('not-a-device', temporaryRoot, options, signal)).resolves.toBeUndefined();
        expect(runner.calls).toHaveLength(2);
      },
    );

    it('propagates cancellation during decode, cleans up and never tries another device', async () => {
      const abort = new AbortController();
      const reason = new Error('export canceled');
      const { adapter, runner } = testAdapter([
        async (_executable, args) => {
          await writeFile(args.at(-1)!, 'candidate probe');
          return encoded;
        },
        (_executable, _args, processOptions) => {
          abort.abort(reason);
          expect(processOptions?.signal?.aborted).toBe(true);
          return failed;
        },
      ]);
      await expect(adapter.probeRawH264Encoder('auto', temporaryRoot, options, abort.signal)).rejects.toBe(reason);
      expect(runner.calls).toHaveLength(2);
      await expect(stat(runner.calls[0]!.args.at(-1)!)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('rejects an FFmpeg build without libx264', async () => {
    const runner = new FakeRunner([
      { code: 0, signal: null, stdout: ' V..... libx265 HEVC encoder', stderr: '' },
      VERSION_RESULT,
    ]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(adapter.validateExecutable()).rejects.toMatchObject({
      code: 'ENCODER_UNAVAILABLE',
      message: expect.stringContaining('libx264'),
    });
  });

  it('decodes the embedded video presentation timestamps in their signed stream timebase', async () => {
    const input = path.join(temporaryRoot, 'embedded.mp4');
    await writeFile(input, 'staged payload');
    const runner = new FakeRunner([
      { ...VERSION_RESULT, stdout: JSON.stringify({ streams: [
        { codec_type: 'video', disposition: { attached_pic: 1 } },
        { index: 1, codec_type: 'video', codec_name: 'h264', width: 320, height: 180,
          time_base: '1/1000', start_pts: -20, duration_ts: 70, nb_frames: '3' },
        { codec_type: 'audio' },
      ] }) },
      { ...VERSION_RESULT, stdout: JSON.stringify({ frames: [
        { best_effort_timestamp: -20, pkt_duration: 10 },
        { best_effort_timestamp: -10, pkt_duration: 30 },
        { best_effort_timestamp: 20, pkt_duration: 30 },
      ] }) },
    ]);

    const metadata = await new FFmpegAdapter({ runner }).probeFlaNativeVideo(input);

    expect(metadata).toMatchObject({
      streamIndex: 1, timeBase: { numerator: 1, denominator: 1000 },
      startTick: -20, durationTicks: 70, presentationTicks: [-20, -10, 20],
      endTick: 50, hasAudio: true, frameCount: 3,
    });
    expect(runner.calls[0]?.args).toContain('-protocol_whitelist');
    expect(runner.calls[0]?.args).toContain('-enable_drefs');
    const frameArgs = runner.calls[1]!.args;
    expect(frameArgs[frameArgs.indexOf('-select_streams') + 1]).toBe('1');
    expect(frameArgs).toContain('-max_pixels');
    expect(frameArgs).toContain('-read_intervals');
  });

  it('does not decode an embedded video that exceeds the frame budget', async () => {
    const input = path.join(temporaryRoot, 'oversize.mp4');
    await writeFile(input, 'staged payload');
    const runner = new FakeRunner([
      { ...VERSION_RESULT, stdout: JSON.stringify({ streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', width: 320, height: 180,
          time_base: '1/1000', start_pts: 0, duration_ts: 50_000, nb_frames: '1201' },
      ] }) },
    ]);

    await expect(new FFmpegAdapter({ runner }).probeFlaNativeVideo(input)).rejects.toMatchObject({ code: 'PROBE_FAILED' });
    expect(runner.calls).toHaveLength(1);
  });

  it('does not ignore seven-digit frame indices when validating a sequence', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputDirectory = path.join(temporaryRoot, 'output');
    await writeFrames(framesDirectory, [0, 1_000_000]);
    await mkdir(outputDirectory);
    const runner = new FakeRunner([]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath: path.join(outputDirectory, 'output.mp4'),
        fps: 24,
        overwrite: false,
      }),
    ).rejects.toMatchObject({
      code: 'FRAME_SEQUENCE_INVALID',
      message: expect.stringContaining('frame_000001.png'),
    });
    expect(runner.calls).toHaveLength(0);
  });

  it('passes paths containing spaces as individual arguments and encodes every frame', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames with spaces');
    const outputDirectory = path.join(temporaryRoot, 'output with spaces');
    const outputPath = path.join(outputDirectory, 'probe video.mp4');
    await writeFrames(
      framesDirectory,
      Array.from({ length: 72 }, (_, index) => index),
    );
    await mkdir(outputDirectory);
    let temporaryOutputPath = '';
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      async (_executable, args) => {
        temporaryOutputPath = args.at(-1) ?? '';
        await writeFile(temporaryOutputPath, new Uint8Array([0, 0, 0, 1]));
        return { code: 0, signal: null, stdout: '', stderr: 'encoding log' };
      },
    ]);
    const adapter = new FFmpegAdapter({
      ffmpegPath: 'C:\\Tools With Spaces\\ffmpeg.exe',
      runner,
    });

    const result = await adapter.encodePngSequence({
      framesDirectory,
      outputPath,
      fps: 24,
      overwrite: false,
    });
    const encodeCall = runner.calls[2];

    expect(result.frameCount).toBe(72);
    expect(encodeCall?.args).toContain(
      path.join(framesDirectory, 'frame_%06d.png'),
    );
    expect(path.dirname(temporaryOutputPath)).toBe(outputDirectory);
    expect(temporaryOutputPath).not.toBe(outputPath);
    expect(temporaryOutputPath).toMatch(/\.mp4$/iu);
    expect(encodeCall?.args[0]).toBe('-n');
    expect(encodeCall?.args).toContain('libx264');
    expect(encodeCall?.args).toContain('yuv420p');
    expect(encodeCall?.args).toContain('-an');
    await expect(stat(outputPath)).resolves.toMatchObject({ size: 4 });
    await expect(stat(temporaryOutputPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('stages WebM as WebM and encodes with VP9', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'output.webm');
    await writeFrames(framesDirectory, [0]);
    const runner = new FakeRunner([
      VERSION_RESULT,
      { ...ENCODERS_RESULT, stdout: ' V..... libvpx-vp9 VP9 encoder' },
      { ...ENCODERS_RESULT, stdout: ' E webm WebM' },
      async (_executable, args) => {
        await writeFile(args.at(-1)!, new Uint8Array([1]));
        return { ...VERSION_RESULT, stdout: '' };
      },
    ]);

    await new FFmpegAdapter({ runner }).encodePngSequence({
      framesDirectory, outputPath, fps: 24, overwrite: false,
    });

    const encodeArgs = runner.calls[3]?.args;
    expect(encodeArgs).toContain('libvpx-vp9');
    expect(encodeArgs).not.toContain('-movflags');
    expect(encodeArgs?.at(-1)).toMatch(/\.webm$/u);
    await expect(stat(outputPath)).resolves.toMatchObject({ size: 1 });
  });

  it('generates a separate GIF palette and publishes a silent animation with quantized timing', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'output.gif');
    await writeFrames(framesDirectory, [0, 1, 2]);
    const createOutput: FakeResponse = async (_executable, args) => {
      await writeFile(args.at(-1)!, new Uint8Array([1]));
      return { ...VERSION_RESULT, stdout: '' };
    };
    const runner = new FakeRunner([
      VERSION_RESULT,
      { ...ENCODERS_RESULT, stdout: ' V..... gif GIF encoder' },
      { ...ENCODERS_RESULT, stdout: ' E gif GIF' },
      { ...ENCODERS_RESULT, stdout: ' ... palettegen V->V\n ... paletteuse VV->V' },
      createOutput,
      createOutput,
    ]);

    await new FFmpegAdapter({ runner }).encodePngSequence({
      framesDirectory, outputPath, fps: 30, gifLoop: false, overwrite: false,
    });

    const palettePath = runner.calls[4]!.args.at(-1)!;
    const encodeArgs = runner.calls[5]!.args;
    expect(runner.calls[4]!.args).toContain('palettegen=reserve_transparent=1');
    expect(encodeArgs).toContain(palettePath);
    expect(encodeArgs).toContain('[0:v][1:v]paletteuse=dither=sierra2_4a:alpha_threshold=128');
    expect(encodeArgs.slice(-7, -1)).toEqual(['-c:v', 'gif', '-loop', '-1', '-final_delay', '3']);
    expect(encodeArgs.at(-1)).toMatch(/\.gif$/u);
    await expect(stat(outputPath)).resolves.toMatchObject({ size: 1 });
    await expect(stat(palettePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retries a failed bounded actor GIF graph with the original global palette and clean output', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames'), outputPath = path.join(temporaryRoot, 'actor.gif');
    await writeFrames(framesDirectory, [0, 1, 2]);
    const output: FakeResponse = async (_, args) => {
      await writeFile(args.at(-1)!, new Uint8Array([1]), { flag: 'wx' });
      return VERSION_RESULT;
    };
    const runner = new FakeRunner([
      VERSION_RESULT, { ...ENCODERS_RESULT, stdout: ' V..... gif' }, { ...ENCODERS_RESULT, stdout: ' E gif' },
      { ...ENCODERS_RESULT, stdout: ' ... palettegen paletteuse' },
      async (_, args) => {
        await writeFile(args.at(-1)!, new Uint8Array([0]));
        return { ...VERSION_RESULT, code: 1 };
      }, output, output,
    ]);
    const receipt = await new FFmpegAdapter({ runner }).encodePngSequence({
      framesDirectory, outputPath, fps: 24, overwrite: false, quality: 'compact',
    }, undefined, 1024);
    expect(runner.calls[4]!.args.join(' ')).toContain('split=2[frames][colors];[colors]palettegen=reserve_transparent=1:max_colors=96');
    expect(receipt.args).toContain(runner.calls[5]!.args.at(-1));
    expect(receipt.args).toContain('[0:v][1:v]paletteuse=dither=bayer:alpha_threshold=128');
    expect([...await readFile(outputPath)]).toEqual([1]);
  });

  it('uses a short temporary encode name when the target is itself a staged file', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputDirectory = path.join(temporaryRoot, 'output with spaces');
    const outputPath = path.join(outputDirectory, '.formal-stage.mp4');
    await writeFrames(framesDirectory, [0]);
    await mkdir(outputDirectory);
    let temporaryOutputPath = '';
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      async (_executable, args) => {
        temporaryOutputPath = args.at(-1) ?? '';
        await writeFile(temporaryOutputPath, new Uint8Array([0, 0, 0, 1]));
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    ]);
    const adapter = new FFmpegAdapter({ runner });

    await adapter.encodePngSequence({
      framesDirectory,
      outputPath,
      fps: 24,
      overwrite: false,
    });

    expect(path.dirname(temporaryOutputPath)).toBe(outputDirectory);
    expect(path.basename(temporaryOutputPath)).toMatch(
      /^\.panda-stage-[0-9a-f-]+\.mp4$/iu,
    );
    expect(path.basename(temporaryOutputPath).length).toBeLessThan(64);
  });

  it('rejects overwrite=false before FFmpeg starts and preserves the existing output', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'existing.mp4');
    await writeFrames(framesDirectory, [0]);
    await writeFile(outputPath, 'original video');
    const runner = new FakeRunner([]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath,
        fps: 24,
        overwrite: false,
      }),
    ).rejects.toMatchObject({
      code: 'OUTPUT_ALREADY_EXISTS',
      message: expect.stringContaining('已存在'),
    });
    expect(runner.calls).toHaveLength(0);
    await expect(readFile(outputPath, 'utf8')).resolves.toBe('original video');
  });

  it('replaces the official output only after a successful overwrite encode', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'existing.mp4');
    await writeFrames(framesDirectory, [0]);
    await writeFile(outputPath, 'original video');
    let temporaryOutputPath = '';
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      async (_executable, args) => {
        temporaryOutputPath = args.at(-1) ?? '';
        await writeFile(temporaryOutputPath, 'new video');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    ]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath,
        fps: 24,
        overwrite: true,
      }),
    ).resolves.toMatchObject({ outputPath });
    await expect(readFile(outputPath, 'utf8')).resolves.toBe('new video');
    await expect(stat(temporaryOutputPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('keeps an existing target intact when the final rename cannot replace it', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'occupied.mp4');
    const markerPath = path.join(outputPath, 'original-marker.txt');
    await writeFrames(framesDirectory, [0]);
    await mkdir(outputPath);
    await writeFile(markerPath, 'original target');
    let temporaryOutputPath = '';
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      async (_executable, args) => {
        temporaryOutputPath = args.at(-1) ?? '';
        await writeFile(temporaryOutputPath, 'new video');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    ]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath,
        fps: 24,
        overwrite: true,
      }),
    ).rejects.toMatchObject({ code: 'OUTPUT_NOT_WRITABLE' });
    await expect(readFile(markerPath, 'utf8')).resolves.toBe('original target');
    await expect(stat(temporaryOutputPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['output.mp4', 'output.MP4'])(
    'accepts the MP4 output extension in %s',
    (outputPath) => {
      expect(
        EncodePngSequenceRequestSchema.safeParse({
          framesDirectory: 'frames',
          outputPath,
          fps: 24,
        }).success,
      ).toBe(true);
    },
  );

  it('rejects unsupported frame sequence output extensions', () => {
    const result = EncodePngSequenceRequestSchema.safeParse({
      framesDirectory: 'frames',
      outputPath: 'output.mkv',
      fps: 24,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain('.mp4');
    }
  });

  it('rejects a missing frame before spawning FFmpeg', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    await writeFrames(framesDirectory, [0, 2]);
    const runner = new FakeRunner([]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath: path.join(temporaryRoot, 'out.mp4'),
        fps: 24,
      }),
    ).rejects.toMatchObject({
      code: 'FRAME_SEQUENCE_INVALID',
      message: expect.stringContaining('frame_000001.png'),
    });
    expect(runner.calls).toHaveLength(0);
  });

  it('maps a missing executable to a readable error', async () => {
    const missing = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    const adapter = new FFmpegAdapter({
      ffmpegPath: 'C:\\missing tools\\ffmpeg.exe',
      runner: new FakeRunner([missing]),
    });

    await expect(adapter.getVersion()).rejects.toMatchObject({
      code: 'EXECUTABLE_NOT_FOUND',
      message:
        '找不到媒体工具：ffmpeg.exe。请运行 pnpm install，或检查 PANDA_STAGE_FFMPEG_PATH / PANDA_STAGE_FFPROBE_PATH。',
    });
  });

  it('keeps a spawn failure distinct from a real media probe failure', async () => {
    const spawnFailure = Object.assign(new Error('spawn EACCES'), {
      code: 'EACCES',
    });
    const adapter = new FFmpegAdapter({
      ffprobePath: 'C:\\unusable tools\\ffprobe.exe',
      runner: new FakeRunner([spawnFailure]),
    });

    await expect(adapter.probeVideo('video.mp4')).rejects.toMatchObject({
      code: 'PROCESS_FAILED',
      message:
        '无法启动媒体工具进程，请检查可执行文件是否存在且可运行。',
    });
  });

  it('rejects an invalid output directory before spawning FFmpeg', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const parentFile = path.join(temporaryRoot, 'not-a-directory');
    await writeFrames(framesDirectory, [0]);
    await writeFile(parentFile, 'file');
    const runner = new FakeRunner([]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath: path.join(parentFile, 'out.mp4'),
        fps: 24,
      }),
    ).rejects.toMatchObject({ code: 'OUTPUT_NOT_WRITABLE' });
    expect(runner.calls).toHaveLength(0);
  });

  it('keeps stderr in diagnostics without dumping it into the user message', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'out.mp4');
    await writeFrames(framesDirectory, [0]);
    await writeFile(outputPath, 'original video');
    const technicalDetail = 'internal filter graph exploded';
    let temporaryOutputPath = '';
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      async (_executable, args) => {
        temporaryOutputPath = args.at(-1) ?? '';
        await writeFile(temporaryOutputPath, 'partial video');
        return { code: 17, signal: null, stdout: '', stderr: technicalDetail };
      },
    ]);
    const adapter = new FFmpegAdapter({ runner });

    let failure: FFmpegAdapterError | null = null;
    try {
      await adapter.encodePngSequence({
        framesDirectory,
        outputPath,
        fps: 24,
      });
    } catch (error) {
      failure = error as FFmpegAdapterError;
    }

    expect(failure).toMatchObject({
      code: 'PROCESS_FAILED',
      message: '视频编码失败（FFmpeg 退出码 17）。',
    });
    expect(failure?.message).not.toContain(technicalDetail);
    expect(failure?.diagnostics.stderr).toContain(technicalDetail);
    await expect(readFile(outputPath, 'utf8')).resolves.toBe('original video');
    await expect(stat(temporaryOutputPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('maps an aborted child signal to a cancellation error', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'out.mp4');
    await writeFrames(framesDirectory, [0]);
    await writeFile(outputPath, 'original video');
    const controller = new AbortController();
    let temporaryOutputPath = '';
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      async (_executable, args, options) => {
        expect(options?.signal).toBe(controller.signal);
        temporaryOutputPath = args.at(-1) ?? '';
        await writeFile(temporaryOutputPath, 'partial video');
        controller.abort();
        return {
          code: null,
          signal: 'SIGTERM',
          stdout: '',
          stderr: 'received termination',
        };
      },
    ]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence(
        {
          framesDirectory,
          outputPath,
          fps: 24,
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({
      code: 'PROCESS_CANCELLED',
      diagnostics: { signal: 'SIGTERM' },
    });
    await expect(readFile(outputPath, 'utf8')).resolves.toBe('original video');
    await expect(stat(temporaryOutputPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves the encoding error when partial-output cleanup fails', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    const outputPath = path.join(temporaryRoot, 'official.mp4');
    await writeFrames(framesDirectory, [0]);
    await writeFile(outputPath, 'original video');
    let temporaryOutputPath = '';
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      async (_executable, args) => {
        temporaryOutputPath = args.at(-1) ?? '';
        await mkdir(temporaryOutputPath);
        return { code: 29, signal: null, stdout: '', stderr: 'encode failed' };
      },
    ]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath,
        fps: 24,
      }),
    ).rejects.toMatchObject({
      code: 'PROCESS_FAILED',
      message: expect.stringMatching(
        /视频编码失败（FFmpeg 退出码 29）。.*无法清理本 Job 的临时媒体文件/,
      ),
      diagnostics: { cleanupError: expect.anything() },
    });
    await expect(readFile(outputPath, 'utf8')).resolves.toBe('original video');
    await expect(stat(temporaryOutputPath)).resolves.toMatchObject({});
  });

  it('treats a child signal without an abort request as a process failure', async () => {
    const framesDirectory = path.join(temporaryRoot, 'frames');
    await writeFrames(framesDirectory, [0]);
    const runner = new FakeRunner([
      ENCODERS_RESULT,
      VERSION_RESULT,
      { code: null, signal: 'SIGSEGV', stdout: '', stderr: 'crash detail' },
    ]);
    const adapter = new FFmpegAdapter({ runner });

    await expect(
      adapter.encodePngSequence({
        framesDirectory,
        outputPath: path.join(temporaryRoot, 'out.mp4'),
        fps: 24,
      }),
    ).rejects.toMatchObject({
      code: 'PROCESS_FAILED',
      diagnostics: { signal: 'SIGSEGV' },
    });
  });

  it('checks packet counts for an already decoded MP4 and decodes again when the clocks disagree', async () => {
    const reply = (stream: Record<string, string>) => ({ code: 0, signal: null, stderr: '',
      stdout: JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', nb_frames: '72', ...stream }] }) });
    const runner = new FakeRunner([reply({ nb_read_packets: '72' }), reply({ nb_read_packets: '71' }),
      reply({ nb_read_frames: '71' })]);
    const adapter = new FFmpegAdapter({ runner });
    const file = path.join(temporaryRoot, 'intact.mp4');
    expect((await adapter.probeVideo(file, undefined, 72)).frameCount).toBe(72);
    expect(runner.calls[0]?.args).toContain('-count_packets');
    expect((await adapter.probeVideo(file, undefined, 72)).frameCount).toBe(71);
    expect(runner.calls[2]?.args).toContain('-count_frames');
  });

  it('only reports a clean decode for an actual error-free frame count', async () => {
    const reply = (stream: Record<string, string>, stderr = '') => ({ code: 0, signal: null, stderr,
      stdout: JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', nb_frames: '72', ...stream }] }) });
    const runner = new FakeRunner([reply({}), reply({ nb_read_packets: '72' }),
      reply({ nb_read_frames: '72' }, 'decoder error'), reply({ nb_read_frames: '72' })]);
    const adapter = new FFmpegAdapter({ runner });
    const counts: number[] = [];
    const check = (previous?: number) => adapter.probeVideo('video.mp4', undefined, previous, false,
      count => counts.push(count));
    await check();
    await check(72);
    await check();
    expect(counts).toEqual([]);
    await check();
    expect(counts).toEqual([72]);
  });

  it('parses ffprobe output and rejects media parameter mismatches', async () => {
    const rawProbe = {
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          pix_fmt: 'yuv420p',
          width: 1920,
          height: 1080,
          avg_frame_rate: '24/1',
          nb_read_frames: '72',
          duration: '3.000000',
        },
      ],
      format: { duration: '3.000000' },
    };
    const runner = new FakeRunner([
      {
        code: 0,
        signal: null,
        stdout: JSON.stringify(rawProbe),
        stderr: '',
      },
    ]);
    const adapter = new FFmpegAdapter({ runner });
    const probe = await adapter.probeVideo(path.join(temporaryRoot, 'out.mp4'));
    expect(runner.calls[0]?.args.join(' ')).toMatch(/-threads:v [1-4] -count_frames/u);

    expect(probe).toMatchObject({
      codecName: 'h264',
      pixelFormat: 'yuv420p',
      width: 1920,
      height: 1080,
      fps: 24,
      frameCount: 72,
      durationSeconds: 3,
      hasAudio: false,
    });
    expect(() =>
      adapter.assertProbeMatches(probe, {
        codecName: 'h264',
        pixelFormat: 'yuv420p',
        width: 1920,
        height: 1080,
        fps: 24,
        frameCount: 71,
        durationSeconds: 3,
      }),
    ).toThrow(/frames=72/);
  });
});

describe('NodeProcessRunner Job-scoped cancellation', () => {
  it('terminates only the child carrying the aborted signal', async () => {
    const runner = new NodeProcessRunner();
    const unrelated = runner.run(process.execPath, [
      '-e',
      'setTimeout(() => process.exit(0), 250)',
    ]);
    const controller = new AbortController();
    const targeted = runner.run(
      process.execPath,
      ['-e', 'setTimeout(() => process.exit(0), 10000)'],
      { signal: controller.signal },
    );

    while (runner.getActiveProcesses().length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const targetedPid = runner
      .getActiveProcesses()
      .find((entry) => entry.args.some((argument) => argument.includes('10000')))
      ?.pid;
    expect(targetedPid).not.toBeNull();
    controller.abort();
    const targetedResult = await targeted;
    expect(targetedResult.code === 0 && targetedResult.signal === null).toBe(
      false,
    );
    expect(runner.getActiveProcesses()).toHaveLength(1);
    await expect(unrelated).resolves.toMatchObject({ code: 0, signal: null });
    expect(runner.getActiveProcesses()).toHaveLength(0);
  });
});
