import { localForcedAlignment } from './local-forced-alignment';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { resolveProjectAssetPath } from './project-asset-path';
import { HashService } from './HashService';
import { selectedSourceVersion } from './selected-source-version';
import { detectedSilences } from './ffmpeg-silence';

const executable = 'sherpa-onnx-offline.exe';
const model = 'model.int8.onnx';
const tokens = 'tokens.txt';
const manifestName = 'manifest.json';
const manifestSchema = z.strictObject({
  engine: z.literal('sherpa-onnx'),
  modelRelease: z.literal('sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03'),
  version: z.string().regex(/^[a-zA-Z0-9._+-]{1,64}$/u),
  files: z.record(z.union([z.literal(executable), z.literal(model), z.literal(tokens), z.string().regex(/^[a-zA-Z0-9_-]+\.dll$/u)]), z.string().regex(/^[a-f0-9]{64}$/u)),
});
const run = promisify(execFile);
const limit = 64 * 1024 * 1024;

export function parseLocalRecognition(stdout: string, durationMs: number) {
  // sherpa reports token STARTS, not word ends or speaker identity.
  // Exposing a start is useful; manufacturing end times for schedules is not.
  // The reviewed CLI writes progress to stderr and exactly one JSON object
  // per input to stdout. Reject extra output rather than guessing.
  const result = z.object({ text: z.string().max(4000), tokens: z.array(z.string().max(128)).max(2000),
    timestamps: z.array(z.number().finite().nonnegative()).max(2000) }).parse(JSON.parse(stdout));
  const starts = result.timestamps.map(seconds => Math.round(seconds * 1000));
  if (starts.length !== result.tokens.length || starts.some((start, i) => start >= durationMs || (i > 0 && start < starts[i - 1]!)))
    throw new Error('Invalid recognition timestamps');
  return { text: result.text, tokenStarts: result.tokens.map((token, i) => ({ token, startMs: starts[i]! })) };
}

/** Only packaged, app-owned, explicitly provisioned files. Never accepts an
 * executable/model path, command text or network destination from a caller. */
export class LocalDialogueRecognition {
  private busy = false;
  constructor(private readonly installDirectory: string, private readonly ffmpegPath: string) {}

  private async installed(signal: AbortSignal) {
    const dir = await realpath(this.installDirectory);
    // Windows may expand an ordinary 8.3 alias (for example a CI TEMP
    // ancestor) without redirecting the runtime. A spelling difference alone
    // is not a junction; inspect the original path components before accepting
    // its canonical spelling, and still reject any actual redirection.
    if (path.relative(this.installDirectory, dir)) {
      if (process.platform !== 'win32') throw new Error('Unexpected runtime location');
      let component = path.resolve(this.installDirectory);
      const original = await lstat(component, { bigint: true });
      const canonical = await lstat(dir, { bigint: true });
      if (original.dev !== canonical.dev || original.ino !== canonical.ino)
        throw new Error('Unexpected runtime location');
      while (component !== path.dirname(component)) {
        const details = await lstat(component);
        if (!details.isDirectory() || details.isSymbolicLink()) throw new Error('Unexpected runtime location');
        component = path.dirname(component);
      }
    }
    // Reject symlinks and undeclared files, including native DLLs.
    const manifestPath = path.join(dir, manifestName);
    const details = await lstat(manifestPath);
    if (!details.isFile() || details.size > 32_768) throw new Error('Unexpected runtime manifest');
    const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
    const names = Object.keys(manifest.files);
    if (names.length > 32 || ![executable, model, tokens].every(name => names.includes(name)) ||
        names.some(name => ![executable, model, tokens].includes(name) && !name.endsWith('.dll')))
      throw new Error('Unexpected runtime files');
    const actual = await readdir(dir);
    if (actual.length !== names.length + 1 || actual.some(name => name !== manifestName && !names.includes(name)))
      throw new Error('Unexpected runtime contents');
    for (const name of names) {
      const file = path.join(dir, name);
      const stat = await lstat(file, { bigint: true });
      if (!stat.isFile() || stat.size <= 0n || stat.size > 512n * 1024n * 1024n ||
          (await new HashService().hashFile(file, signal, selectedSourceVersion(stat))).hex !== manifest.files[name])
        throw new Error('Unverified runtime file');
    }
    return { dir, version: manifest.version, modelRelease: manifest.modelRelease, modelSha256: manifest.files[model]! };
  }

  async recognize(root: string, asset: { relativePath: string; sha256: string }, range: { startMs: number; endMs: number },
    cancelled?: AbortSignal) {
    if (cancelled?.aborted) return { status: 'cancelled' as const };
    if (this.busy) return { status: 'busy' as const };
    if (!Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs) || range.startMs < 0 ||
        range.endMs <= range.startMs || range.endMs - range.startMs > 30_000 ||
        !asset.relativePath.toLowerCase().endsWith('.wav')) return { status: 'unsupported-window-or-format' as const };
    this.busy = true;
    const deadline = Date.now() + 35_000;
    const timeout = AbortSignal.timeout(35_000);
    const signal = cancelled ? AbortSignal.any([timeout, cancelled]) : timeout;
    const remaining = () => Math.max(1, deadline - Date.now());
    let temp: string | undefined;
    try {
      let runtime: Awaited<ReturnType<LocalDialogueRecognition['installed']>>;
      try { runtime = await this.installed(signal); } catch {
        signal.throwIfAborted();
        return { status: 'unavailable' as const };
      }
      const source = await resolveProjectAssetPath(root, asset.relativePath);
      if (!source) return { status: 'recording-changed' as const };
      const details = await lstat(source);
      if (!details.isFile() || details.size > limit) return { status: 'unsupported-window-or-format' as const };
      const file = await open(source, 'r');
      let data: Buffer;
      try {
        if (!(await file.stat()).isFile()) return { status: 'recording-changed' as const };
        const bounded = Buffer.alloc(details.size + 1);
        let offset = 0;
        while (offset < bounded.length) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(bounded, offset, bounded.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        data = bounded.subarray(0, offset);
      } finally { await file.close(); }
      if (data.length > limit || createHash('sha256').update(data).digest('hex') !== asset.sha256)
        return { status: 'recording-changed' as const };
      temp = await mkdtemp(path.join(os.tmpdir(), 'panda-local-asr-'));
      const input = path.join(temp, 'source.wav');
      const clip = path.join(temp, 'window.wav');
      await writeFile(input, data, { flag: 'wx', mode: 0o600 });
      const bounded = { signal, timeout: remaining(), maxBuffer: 1024 * 1024, windowsHide: true, cwd: temp };
      const decoded = await run(this.ffmpegPath, ['-nostdin', '-hide_banner', '-nostats', '-protocol_whitelist', 'file', '-f', 'wav',
        '-ss', (range.startMs / 1000).toFixed(3), '-t', ((range.endMs - range.startMs) / 1000).toFixed(3), '-i', input,
        '-map', '0:a:0', '-af', 'asetpts=PTS-STARTPTS,silencedetect=noise=-40dB:d=0.20',
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', clip], bounded);
      const { silenceStartsSeconds, silenceEndsSeconds } = detectedSilences(decoded.stderr);
      const sourceMs = (seconds: number) => range.startMs + Math.round(seconds * 1000);
      const pauses: [number, number][] = silenceStartsSeconds.length === silenceEndsSeconds.length
        ? silenceStartsSeconds.map((start, i) => [sourceMs(start), sourceMs(silenceEndsSeconds[i]!)]) : [];

      // The Windows CLI accepts a Unicode working directory but decodes argv
      // via the active code page. Keep filenames ASCII on either volume.
      const ascii = (value: string) => /^[\x20-\x7e]+$/u.test(value);
      const relative = path.relative(runtime.dir, clip);
      const inRuntime = ascii(clip) || ascii(relative);
      const cwd = inRuntime ? runtime.dir : temp;
      const assetPath = (name: string) => !inRuntime && ascii(runtime.dir) ? path.join(runtime.dir, name) : name;
      if (!inRuntime && !ascii(runtime.dir)) {
        // Both directories contain non-ASCII names, with no usable relative path.
        for (const name of [model, tokens]) {
          signal.throwIfAborted();
          await copyFile(path.join(runtime.dir, name), path.join(temp, name));
        }
      }
      const output = await run(path.join(runtime.dir, executable), [
        '--zipformer-ctc-model=' + assetPath(model), '--tokens=' + assetPath(tokens),
        '--num-threads=2', '--provider=cpu', inRuntime ? (ascii(clip) ? clip : relative) : path.basename(clip),
      ], { ...bounded, timeout: remaining(), cwd, env: { SystemRoot: process.env.SystemRoot,
        PATH: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') } });
      signal.throwIfAborted();
      const recognized = parseLocalRecognition(output.stdout, range.endMs - range.startMs);
      const result = { status: 'recognized' as const, engine: 'sherpa-onnx' as const, version: runtime.version,
        modelRelease: runtime.modelRelease, modelSha256: runtime.modelSha256,
        pauses, text: recognized.text, tokenStarts: recognized.tokenStarts.map(row => ({ ...row, startMs: range.startMs + row.startMs })) };
      const aligned = await localForcedAlignment(runtime.dir, temp, this.ffmpegPath, result,
        range.startMs, range.endMs, signal, remaining).catch(() => undefined);
      // A slow optional alignment must not discard an already valid transcript.
      cancelled?.throwIfAborted();
      return aligned && !timeout.aborted ? { ...result, aligned } : result;
    } catch {
      if (cancelled?.aborted) return { status: 'cancelled' as const };
      return { status: 'failed' as const };
    } finally {
      if (temp) await rm(temp, { recursive: true, force: true }).catch(() => undefined);
      this.busy = false;
    }
  }
}
