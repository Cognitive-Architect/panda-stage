import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { availableParallelism, freemem } from 'node:os';
import type { EpisodeSheet } from '../../shared/episode-production';
import { IncrementalTtsService } from './IncrementalTtsService';
import type { ProductionCacheManager } from './ProductionCacheManager';

// Keep every user-supplied string on stdin, outside the executable script.
const speechScript = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$speaker = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $speaker.SelectVoice($inputData.voice)
  $index = 0
  foreach ($line in $inputData.lines) {
    $speech = [Security.SecurityElement]::Escape($line.text)
    $pitch = if ($line.pitch -gt 0) { '+' + [string]$line.pitch } else { [string]$line.pitch }
    $ssml = '<speak xmlns="http://www.w3.org/2001/10/synthesis" version="1.0" xml:lang="zh-CN"><prosody pitch="' + $pitch + '%">' + $speech + '</prosody></speak>'
    $speaker.Rate = [int]$line.rate
    if ($inputData.stream) {
      $output = [IO.MemoryStream]::new()
      try {
        $speaker.SetOutputToWaveStream($output)
        $speaker.SpeakSsml($ssml)
        $speaker.SetOutputToNull()
        [Console]::Out.WriteLine(("{0}:" -f $index) + [Convert]::ToBase64String($output.ToArray()))
      } catch {
        $speaker.SetOutputToNull()
      } finally { $output.Dispose() }
      $index++
      continue
    }
    $recording = [IO.Path]::Combine($inputData.directory, "$index.wav")
    $speaker.SetOutputToWaveFile("$recording.part")
    $speaker.SpeakSsml($ssml)
    $speaker.SetOutputToNull()
    [IO.File]::Move("$recording.part", $recording)
    $index++
  }
} finally { $speaker.Dispose() }`;

const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export async function speak(sheet: EpisodeSheet, directory: string, cache: ProductionCacheManager | undefined, assertAccess: () => void, owner: string) {
  // One SAPI process for all misses. Scope local reuse to this Windows user,
  // authorized destination and voice installation, never to a remote provider.
  const scope = createHash('sha256').update(process.platform === 'win32' ? path.dirname(directory).toLowerCase() : path.dirname(directory)).digest('hex');
  return IncrementalTtsService.renderWindowsBatch(sheet, directory, cache, scope, assertAccess, async lines => {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(speechScript, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(Error('本地配音失败，请检查 Windows 中文语音。')));
      child.stdin.end(Buffer.from(JSON.stringify({ directory, voice: sheet.voice, lines })).toString('base64'));
    });
  }, owner);
}

// Stream complete, ordinal-tagged WAVs, never user-controlled paths. If a
// line fails it stays absent; the next success keeps its original ordinal.
export async function renderLocalSpeech(voice: string, lines: { text: string; pitch: number; rate: number }[],
  accept: (index: number, wave: Buffer) => Promise<void>, guard: () => void) {
  if (process.platform !== 'win32') return;
  // Keep one resident SAPI process on constrained machines. Split a long
  // queue only when two local synthesizers fit; never contact a fallback.
  const width = lines.length >= 24 && availableParallelism() >= 6 && freemem() >= 4 * 1024 ** 3 ? 2 : 1;
  const stride = Math.ceil(lines.length / width);
  const results = await Promise.allSettled(Array.from({ length: width }, (_, i) => {
    const start = i * stride;
    return streamSpeech(voice, lines.slice(start, start + stride), (index, wave) => accept(start + index, wave), guard);
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

async function streamSpeech(voice: string, lines: { text: string; pitch: number; rate: number }[],
  accept: (index: number, wave: Buffer) => Promise<void>, guard: () => void) {
  guard();
  const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(speechScript, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 180_000 });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.on('error', () => { child.kill(); });
  child.stdin.on('error', () => { child.kill(); });
  child.stdin.end(Buffer.from(JSON.stringify({ stream: true, voice, lines })).toString('base64'));
  let pending = '';
  try {
    for await (const chunk of child.stdout) {
      guard();
      pending += (chunk as Buffer).toString('ascii');
      if (pending.length > 45 * 1024 * 1024) break;
      for (let at; (at = pending.indexOf('\n')) !== -1;) {
        const line = pending.slice(0, at).trim();
        pending = pending.slice(at + 1);
        const split = line.indexOf(':');
        if (split > 0 && Number(line.slice(0, split)) < lines.length && /^\d+$/u.test(line.slice(0, split)))
          await accept(Number(line.slice(0, split)), Buffer.from(line.slice(split + 1), 'base64'));
      }
    }
  } finally {
    if (!child.stdout.readableEnded) child.kill();
    await closed;
  }
}
