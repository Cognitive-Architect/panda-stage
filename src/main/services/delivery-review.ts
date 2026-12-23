import type { Master, ReviewInterval, ReviewResult, ReviewWork } from '../../shared/export-review';
import type { ProcessResult } from './FFmpegAdapter';
import { DeliveryAudioWindowSchema, type DeliveryAudioWindow } from '../../shared/series-delivery-api';
import type { DeliveryAudioWindowEvidence } from '../../shared/series-delivery-response';

export class DeliveryError extends Error {}
type Runner = (args: string[]) => Promise<ProcessResult>;
const sec = (time: number) => (time / 1000).toFixed(3);
const ms = (value: string) => Math.round(Number(value) * 1000);
const input = (master: Master) => ['-threads', '2', '-i', master.identity.canonicalPath];
const capture = ['-v', 'info', '-nostats', '-hide_banner', '-xerror'];
const sink = ['-vsync', '0', '-f', 'null', '-'];
const encode = ['-v', 'error', '-nostdin', '-n', '-xerror'];
const maxSignals = 200;
// blackdetect reports the timestamp of the last sample at EOF. A single
// cloned sample makes the end exclusive without hiding a changed final frame.
// Append to the source streams: blend can omit the frame duration on
// its output, leaving a clone at the same timestamp as the final frame.
const extend = 'tpad=stop=1:stop_mode=clone';

export function mergeIntervals(list: ReviewInterval[], length: number, padding = 0) {
  const spans: ReviewInterval[] = [];
  for (const range of [...list].sort((a, b) => a.startMs - b.startMs)) {
    const startMs = Math.max(0, range.startMs - padding);
    const endMs = Math.min(length, range.endMs + padding);
    if (endMs <= startMs) continue;
    const tail = spans.at(-1);
    if (tail && startMs <= tail.endMs) tail.endMs = Math.max(tail.endMs, endMs);
    else spans.push({ startMs, endMs });
  }
  return spans;
}

export function parseSignals(log: string, duration: number): ReviewResult {
  const dark: ReviewInterval[] = [];
  const quiet: ReviewInterval[] = [];
  const timingGapsMs: number[] = [];
  let silence: number | undefined;
  for (const row of log.split(/\r?\n/u)) {
    const picture = /black_start:([\d.]+)\s+black_end:([\d.]+)/u.exec(row);
    if (picture) {
      const startMs = ms(picture[1]!);
      const endMs = ms(picture[2]!);
      if (endMs > startMs) dark.push({ startMs, endMs });
    }
    const audio = /silence_(start|end):\s*([\d.]+)/u.exec(row);
    if (audio?.[1] === 'start') silence = ms(audio[2]!);
    if (audio?.[1] === 'end' && silence !== undefined) {
      quiet.push({ startMs: silence, endMs: ms(audio[2]!) });
      silence = undefined;
    }
    const timing = /showinfo.*pts_time:\s*([\d.]+)/u.exec(row);
    if (timing) timingGapsMs.push(ms(timing[1]!));
  }
  if (silence !== undefined) quiet.push({ startMs: silence, endMs: duration });
  const truncated = log.length >= 256000 || Math.max(dark.length, quiet.length, timingGapsMs.length) > maxSignals;
  return { black: mergeIntervals(dark, duration).slice(0, maxSignals), quiet: mergeIntervals(quiet, duration).slice(0, maxSignals),
    timingGapsMs: timingGapsMs.slice(0, maxSignals), ...(truncated && { truncated: true }) };
}

function outside(spans: ReviewInterval[], duration: number) {
  let cursor = 0;
  const changes: ReviewInterval[] = [];
  for (const interval of spans) {
    if (interval.startMs > cursor) changes.push({ startMs: cursor, endMs: interval.startMs });
    cursor = interval.endMs;
  }
  if (cursor < duration) changes.push({ startMs: cursor, endMs: duration });
  return changes;
}

async function check(run: Runner, args: string[]) {
  const result = await run(args);
  if (result.code !== 0) throw new DeliveryError('MEDIA_PROCESSING_FAILED');
  return result.stderr;
}

async function differences(run: Runner, before: Master, after: Master): Promise<ReviewResult> {
  const a = before.media, b = after.media;
  const duration = Math.max(a.durationMs, b.durationMs);
  const overlap = Math.min(a.durationMs, b.durationMs);
  if (a.width !== b.width || a.height !== b.height || Math.abs(a.fps - b.fps) > 0.01) {
    return { visual: [{ startMs: 0, endMs: duration }] };
  }
  const audio = Boolean(a.audio && b.audio);
  // Detect where the decoded difference is near black / near silent. The
  // complement is the footage worth showing, not a claim of bit equality.
  const filters = ['[0:v]' + extend + '[old]', '[1:v]' + extend + '[new]',
    '[old][new]blend=all_mode=difference:shortest=1,blackdetect=d=0:pic_th=0.999:pix_th=0[v]'];
  if (audio) filters.push('[0:a]aformat=sample_rates=48000:channel_layouts=stereo[l]',
    '[1:a]aformat=sample_rates=48000:channel_layouts=stereo[r]',
    '[l][r]amerge=inputs=2,pan=stereo|c0=c0-c2|c1=c1-c3,silencedetect=n=-40dB:d=0.03[a]');
  const log = await check(run, [...capture, ...input(before), ...input(after), '-filter_complex', filters.join(';'),
    '-map', '[v]', ...(audio ? ['-map', '[a]'] : []), ...sink]);
  const equal = parseSignals(log, overlap);
  if (equal.truncated) return { visual: [{ startMs: 0, endMs: duration }], truncated: true };
  const visual = outside(equal.black!, duration);
  const sound = audio ? outside(equal.quiet!, duration) : a.audio || b.audio ? [{ startMs: 0, endMs: duration }] : [];
  return { visual, sound };
}

function previewArguments(before: Master, after: Master, clips: ReviewInterval[], output: string) {
  const fps = after.media.fps;
  const from = Math.round(clips[0]!.startMs * fps / 1000);
  const to = Math.round(clips.at(-1)!.endMs * fps / 1000);
  const duration = (to - from) / fps;
  const seek = ['-ss', (from / fps).toFixed(6), '-t', duration.toFixed(6)];
  const select = clips.map(c => 'gte(n,' + (Math.round(c.startMs * fps / 1000) - from) + ')*lt(n,' +
    (Math.round(c.endMs * fps / 1000) - from) + ')').join('+');
  const box = after.media.width >= after.media.height ? '640:360' : '360:640';
  const fit = 'scale=' + box + ':force_original_aspect_ratio=decrease,pad=' + box + ':(ow-iw)/2:(oh-ih)/2,setsar=1';
  const trim = 'fps=' + fps + ",select='" + select + "',setpts=N/FRAME_RATE/TB";
  const filters = ['[0:v]' + trim + ',' + fit + '[left]', '[1:v]' + trim + ',' + fit + '[right]',
    '[left][right]hstack=inputs=2:shortest=1[v]'];
  const sound = Boolean(before.media.audio || after.media.audio);
  if (sound) {
    // One audio block per output frame keeps many non-contiguous excerpts
    // aligned. The two screen halves are also the two stereo channels.
    [before, after].forEach((master, index) => {
      const audio = master.media.audio ? '[' + index + ':a]aformat=sample_rates=48000:channel_layouts=mono,apad'
        : 'anullsrc=r=48000:cl=mono';
      filters.push(audio + ',atrim=duration=' + duration.toFixed(6) + ',asetnsamples=n=' + Math.round(48000 / fps) +
        ":p=1,aselect='" + select + "',asetpts=N/SR/TB,aformat=channel_layouts=mono[a" + index + ']');
    });
    filters.push('[a0][a1]amerge=inputs=2[a]');
  }
  return [...encode, ...seek, ...input(before), ...seek, ...input(after), '-filter_complex', filters.join(';'),
    '-map', '[v]', ...(sound ? ['-map', '[a]', '-c:a', 'aac'] : ['-an']),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output];
}

export async function processDelivery(run: Runner, work: ReviewWork, output: string): Promise<ReviewResult> {
  const { master, previous, target } = work;
  const { durationMs, fps, audio } = master.media;
  if (target.kind === 'audit') {
    const filters = extend + ",blackdetect=d=0:pic_th=0.99:pix_th=0.04,select='gt(abs(t-prev_t-1/" + fps + "),0.5/" + fps + ")',showinfo";
    const log = await check(run, [...capture, ...input(master), '-vf', filters,
      ...(audio ? ['-af', 'silencedetect=n=-50dB:d=1'] : []), ...sink]);
    return parseSignals(log, durationMs);
  }
  if (target.kind === 'audio') {
    if (!audio) throw new DeliveryError('NO_AUDIO');
    await check(run, [...encode, ...input(master), '-map', '0:a:0', '-vn', '-t', sec(durationMs), '-c:a', 'pcm_s16le', '-f', 'wav', output]);
    return {};
  }
  if (target.kind === 'still') {
    if (target.timeMs >= durationMs) throw new DeliveryError('TIME_OUTSIDE_OUTPUT');
    const timeMs = Math.floor(target.timeMs * fps / 1000) * 1000 / fps;
    await check(run, [...encode, '-ss', sec(Math.floor(timeMs)), ...input(master), '-map', '0:v:0',
      '-frames:v', '1', '-c:v', 'png', '-f', 'image2', output]);
    return { timeMs };
  }
  if (!previous) throw new DeliveryError('PREVIOUS_OUTPUT_REQUIRED');
  // Only pair time shared by both cuts. Report unpaired tails explicitly.
  const matched = Math.min(durationMs, previous.media.durationMs);
  const changes: ReviewResult = target.ranges ? {} : await differences(run, previous, master);
  const requested = target.ranges ?? [...(changes.visual ?? []), ...(changes.sound ?? [])];
  if (target.ranges?.some(clip => clip.endMs > matched)) throw new DeliveryError('TIME_OUTSIDE_OUTPUT');
  // Report the exact spans selected by the encoder. An arbitrary audio
  // boundary can fall between picture frames, or join two adjacent clips.
  const spans = mergeIntervals(requested, matched, target.contextMs ?? 1500);
  const excerpts = mergeIntervals(spans.map(clip => ({
    startMs: Math.round(Math.floor(clip.startMs * fps / 1000) * 1000 / fps),
    endMs: Math.round(Math.ceil(clip.endMs * fps / 1000) * 1000 / fps),
  })), matched);
  if (durationMs !== previous.media.durationMs) changes.truncated = true;
  if (!excerpts.length) return { ...changes, excerpts, noChanges: !requested.length };
  // Long lists of separate cuts can exceed the Windows command line limit.
  // Include the intervening footage and report the actual range in this case.
  if (excerpts.length > 160) {
    excerpts.splice(0, excerpts.length, { startMs: excerpts[0]!.startMs, endMs: excerpts.at(-1)!.endMs });
    changes.truncated = true;
  }
  await check(run, previewArguments(previous, master, excerpts, output));
  return { ...changes, excerpts };
}

/** Bounded ordinary output-clock inspection of actually decoded samples. No
 * downmix (opposite channels can cancel), synthetic padding or inferred tail. */
export async function inspectDeliveryAudioWindow(run: Runner, inputPath: string, window: DeliveryAudioWindow): Promise<DeliveryAudioWindowEvidence> {
  const range = DeliveryAudioWindowSchema.parse(window);
  const common = { ...range, thresholdDbfs: -50 as const };
  const unknown = { ...common, status: 'unknown' as const, reason: 'incomplete-coverage' as const };
  const log = await check(run, [...capture, '-nostdin', '-protocol_whitelist', 'file', '-copyts', '-start_at_zero',
    '-ss', sec(range.startMs), '-i', inputPath, '-map', '0:a:0', '-vn',
    '-af', 'atrim=start=' + sec(range.startMs) + ':end=' + sec(range.endMs) +
      ',ashowinfo,astats=metadata=0:reset=0',
    '-f', 'null', '-']);
  if (log.length >= 256000) return unknown;
  const rows = Array.from(log.matchAll(/ashowinfo[^\n]*?n:(\d+)\s+pts:(-?\d+)\s+pts_time:([-\d.e+]+)[^\n]*?rate:(\d+)\s+nb_samples:(\d+)/gu),
    row => ({ index: Number(row[1]), pts: Number(row[2]), time: Number(row[3]), rate: Number(row[4]), samples: Number(row[5]) }));
  const rate = rows[0]?.rate;
  if (!rate || !Number.isSafeInteger(rate) || rate > 384000) return unknown;
  const begin = Math.ceil(range.startMs * rate / 1000);
  const end = Math.ceil(range.endMs * rate / 1000);
  let cursor = begin;
  for (const [index, row] of rows.entries()) {
    // Audio filters use sample clock. Validate that, continuous coverage,
    // ordered complete rows, and integer sample counts before using astats.
    if (row.index !== index || row.pts !== cursor || row.rate !== rate || row.samples <= 0 ||
      !Number.isFinite(row.time) || Math.abs(row.time - row.pts / rate) > Math.max(0.000001, Math.abs(row.time) * 0.000005)) return unknown;
    cursor += row.samples;
  }
  // Windows ships FFmpeg f22fcd4 (2018), which reports all statistics
  // and has no measure_perchannel/measure_overall options. Both builds
  // print one Overall block after channel metrics. Accept peak/count
  // only within that exact filter instance, never from individual channels.
  const statsRows = Array.from(log.matchAll(/^\[(Parsed_astats_\d+ @ (?:0x)?[\da-f]+)\]\s+([^\r\n]+)$/gimu));
  const overall = statsRows.filter(row => row[2] === 'Overall');
  if (overall.length !== 1 || cursor !== end) return unknown;
  const marker = overall[0]!;
  const metrics = statsRows.filter(row => row[1] === marker[1] && row.index > marker.index);
  if (metrics.some(row => row[2]?.startsWith('Channel:'))) return unknown;
  const peaks = metrics.filter(row => row[2]?.startsWith('Peak level dB:'));
  const counts = metrics.filter(row => row[2]?.startsWith('Number of samples:'));
  const peakValue = peaks.length === 1 && /^Peak level dB:\s*(-inf|-?\d+(?:\.\d+)?)$/u.exec(peaks[0]![2]!);
  const countValue = counts.length === 1 && /^Number of samples:\s*(\d+)$/u.exec(counts[0]![2]!);
  if (!peakValue || !countValue || Number(countValue[1]) !== end - begin) return unknown;
  const peak = peakValue[1] === '-inf' ? null : Number(peakValue[1]);
  if (peak !== null && !Number.isFinite(peak)) return unknown;
  return { ...common, status: peak !== null && peak >= -50 ? 'signal' : 'below-threshold',
    sampleRate: rate, sampleCount: end - begin, peakDbfs: peak };
}
