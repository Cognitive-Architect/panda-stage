import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { localDialogueCues } from '../../shared/local-dialogue-timing';

// Optional, provisioned separately. sherpa-onnx v2.0.3 win-x64 shared MD
// and fa-models/zh-aishell3-pinyin. No project-supplied binaries or paths.
const binary = 'sherpa-onnx-fa.exe';
const files = {
  [binary]: 'c93d0c3a19173238263908f0cbafac3bcee64b6e9d2f20c900b06507a2f24c73',
  'final.alimdl': '0c236b494bf485b2f893a171741d2de244f9560f0e312c5694be32a0ff3d28e3',
  'lda.mat': '14bfaa7cbed77703cf811d2277fd8dbc15a4d3e776d784a39e40f62d56957b95',
  'lexicon.txt': 'cb6edc9956ca051ea1a6d593461c95ccd8f87074163b4bd18bd44375ce69b183',
  'meta.json': '42f8f0d4f9f9c2d01028af64bb006347f162eeef7c9903078053457895418f02',
  'phones.txt': '1d3b32c35580392757c7344471a6f7f926e48d1db4f0d12d02446567a3ed8686',
  tree: '10345787bd652ad1cb0ef48741d57187d4e90f01f6d900557093845073856b06',
};
type Cue = ReturnType<typeof localDialogueCues>[number];

// This engine writes one Chinese character per word interval, empty for
// silence. Reject incomplete tiers, unknown words and unaccounted gaps.
export function refineLocalCues(grid: string, cues: Cue[], from: number, to: number) {
  const parts = grid.replaceAll('\r', '').split('name = "words"');
  if (parts.length !== 2 || !cues.length) return;
  const tier = parts[1]!.trim().split(/\n\s*intervals \[(\d+)\]:\s*/u);
  const size = /^xmin = 0(?:\.0+)?\s+xmax = (\d+\.\d+)\s+intervals: size = (\d+)$/u.exec(tier[0]!);
  if (!size || tier.length !== 1 + Number(size[2]) * 2) return;
  const words: Cue[] = [];
  let last = from;
  for (let i = 1; i < tier.length; i += 2) {
    const row = /^xmin = (\d+\.\d+)\s+xmax = (\d+\.\d+)\s+text = "(\p{Script=Han}?)"$/u.exec(tier[i + 1]!);
    if (!row || Number(tier[i]) !== (i + 1) / 2) return;
    const startMs = from + Math.round(Number(row[1]) * 1000);
    const endMs = from + Math.round(Number(row[2]) * 1000);
    if (startMs !== last || endMs <= startMs || endMs > to + (row[3] ? 0 : 10)) return;
    if (row[3]) words.push({ text: row[3], startMs, endMs });
    last = endMs;
  }
  if (last !== from + Math.round(Number(size[1]) * 1000) || to - last > 20 ||
      words.map(w => w.text).join('') !== cues.map(c => c.text).join('')) return;
  const corrected: Cue[] = [];
  let index = 0;
  for (const cue of cues) {
    const phrase = words.slice(index, index + Array.from(cue.text).length);
    index += phrase.length;
    const startMs = phrase[0]!.startMs, endMs = phrase.at(-1)!.endMs;
    if (Math.abs(startMs - cue.startMs) > 320 || Math.abs(endMs - cue.endMs) > 250 ||
        startMs >= cue.endMs || endMs <= cue.startMs ||
        phrase.some((word, i) => word.endMs - word.startMs >= 1000 || (i > 0 && word.startMs - phrase[i - 1]!.endMs >= 200))) return;
    corrected.push({ text: cue.text, startMs, endMs });
  }
  return corrected;
}

export async function localForcedAlignment(asrDir: string, temp: string, ffmpeg: string, result: Parameters<typeof localDialogueCues>[0],
  from: number, to: number, signal: AbortSignal, remaining: () => number) {
  const cues = localDialogueCues(result, from, to);
  if (cues.length > 8 || !/^\p{Script=Han}{2,300}$/u.test(result.text) || cues.map(c => c.text).join('') !== result.text ||
      cues.some(c => result.text.indexOf(c.text) !== result.text.lastIndexOf(c.text))) return;
  const dir = path.join(path.dirname(asrDir), 'local-alignment');
  // Run the verified bytes alongside the existing private window.wav. This
  // avoids DLLs in the install folder and non-ASCII CLI path conversion.
  for (const [name, digest] of Object.entries(files)) {
    const source = path.join(dir, name);
    const info = await lstat(source);
    if (!info.isFile() || info.size > 40 * 1024 * 1024) return;
    const bytes = await readFile(source, { signal });
    if (createHash('sha256').update(bytes).digest('hex') !== digest) return;
    await writeFile(path.join(temp, name), bytes, { flag: 'wx', mode: 0o700, signal });
  }
  const corrected: Cue[] = [];
  for (const [index, cue] of cues.entries()) {
    // CTC starts sometimes lead the audible onset. Do not let a word
    // migrate into a neighbouring phrase across a measured pause.
    const prior = result.pauses.filter(([start]) => start < cue.endMs).at(-1);
    const start = Math.max(from, prior?.[1] ?? from, cue.startMs - 200);
    const end = Math.min(to, cue.endMs + 60);
    if (start >= cue.endMs || start - cue.startMs > 320) return;
    const opts = { cwd: temp, windowsHide: true, signal, maxBuffer: 1024 * 1024 };
    const clip = 'phrase' + index;
    await promisify(execFile)(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'wav',
      '-ss', ((start - from) / 1000).toFixed(3), '-t', ((end - start) / 1000).toFixed(3),
      '-i', 'window.wav', '-c:a', 'pcm_s16le', clip + '.wav'], { ...opts, timeout: remaining() });
    await writeFile(path.join(temp, clip + '.txt'), cue.text, { flag: 'wx', mode: 0o600, signal });
    await promisify(execFile)(path.join(temp, binary), ['--model-dir=.', '--lexicon=lexicon.txt',
      '--wav=' + clip + '.wav', '--text-file=' + clip + '.txt', '--out=' + clip + '.TextGrid'], {
      ...opts, timeout: remaining(),
      env: { SystemRoot: process.env.SystemRoot, PATH: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') },
    });
    const grid = await readFile(path.join(temp, clip + '.TextGrid'), { encoding: 'utf8', signal });
    const row = refineLocalCues(grid, [cue], start, end)?.[0];
    if (!row || (corrected.at(-1)?.endMs ?? from) > row.startMs) return;
    corrected.push(row);
  }
  return corrected;
}
