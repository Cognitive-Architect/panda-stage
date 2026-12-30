#!/usr/bin/env node
// Explicit development probe only. The GPL tool is not bundled, installed or
// discovered on PATH by Panda Stage. Its supported CLI reads the text on stdin.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { lstat, readFile, realpath } = require('node:fs/promises');
const { linkSync, lstatSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync } = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const identity = { service: 'Microsoft Edge Neural TTS', packageName: '@andresaya/edge-tts', packageVersion: '1.9.2', scope: 'single-line' };
const maxInputBytes = 64 * 1024;
const maxOutputBytes = 32 * 1024 * 1024;
const binRelative = 'dist/cli/edge-tts.js';
class ProbeError extends Error {
  constructor(status) { super(status); this.status = status; }
}
const fail = (status) => { throw new ProbeError(status); };
const inRange = (n, minimum, maximum) => Number.isInteger(n) && n >= minimum && n <= maximum;
const signed = (n, unit) => `${n >= 0 ? '+' : ''}${n}${unit}`;

async function readSingleLine() {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxInputBytes) fail('invalid-request');
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { fail('invalid-request'); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 5 ||
    typeof input.text !== 'string' || !input.text.trim() || input.text.length > 8000 || /[\r\n\0]/u.test(input.text) ||
    typeof input.voiceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,199}$/u.test(input.voiceId) ||
    !inRange(input.ratePercent, -100, 200) || !inRange(input.pitchHz, -100, 100) || !inRange(input.volumePercent, -100, 100)) fail('invalid-request');
  // Explicit provider-native adjustment units. Do not guess from the legacy
  // project's normalized pitch, nor conflate synthesis rate with post-speed.
  const { text, voiceId, ratePercent, pitchHz, volumePercent } = input;
  const selection = { ...identity, voiceId, ratePercent, pitchHz, volumePercent };
  const approval = createHash('sha256').update(JSON.stringify({ ...selection, text })).digest('hex');
  return { text, selection, approval };
}

async function selectedCli(packageRoot) {
  if (typeof packageRoot !== 'string' || !path.isAbsolute(packageRoot)) fail('tool-unavailable');
  try {
    const root = await realpath(packageRoot);
    const manifest = path.join(root, 'package.json');
    const metadata = await lstat(manifest);
    if (!metadata.isFile() || metadata.size > maxInputBytes) fail('tool-unavailable');
    const json = JSON.parse(await readFile(manifest, 'utf8'));
    if (json.name !== identity.packageName || json.version !== identity.packageVersion || json.license !== 'GPL-3.0-only' ||
      json.bin?.['edge-tts'] !== binRelative) fail('tool-unavailable');
    const cli = path.join(root, ...binRelative.split('/'));
    if (await realpath(cli) !== cli || !(await lstat(cli)).isFile()) fail('tool-unavailable');
    return cli;
  } catch { fail('tool-unavailable'); }
}

// Pin canonical directory/file identities through the asynchronous child run.
// If a path is replaced, do not publish through it or chase the moved owner.
function pinPath(file, directory, unavailable) {
  try {
    const info = lstatSync(file, { bigint: true });
    if (!(directory ? info.isDirectory() : info.isFile()) || info.ino === 0n || realpathSync(file) !== file) fail(unavailable);
    return { file, directory, dev: info.dev, ino: info.ino, size: info.size };
  } catch { fail(unavailable); }
}
function assertPin(pin) {
  const current = pinPath(pin.file, pin.directory, 'output-changed');
  if (current.dev !== pin.dev || current.ino !== pin.ino || (!pin.directory && current.size !== pin.size)) fail('output-changed');
}

async function ensureNewOutput(output) {
  if (typeof output !== 'string' || !path.isAbsolute(output) || path.extname(output).toLowerCase() !== '.mp3') fail('invalid-request');
  let directory;
  try { directory = await realpath(path.dirname(output)); }
  catch { fail('output-unavailable'); }
  const parentPin = pinPath(directory, true, 'output-unavailable');
  const destination = path.join(directory, path.basename(output));
  try { await lstat(destination); fail('output-exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { parentPin, destination };
}

function invoke(cli, scratch, outputStem, selected) {
  const { voiceId, ratePercent, pitchHz, volumePercent } = selected.selection;
  // No shell, text argument, inherited API secrets, output capture or fallback.
  // Windows needs SystemRoot; temporary tool files stay in the owned scratch.
  const env = { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), TEMP: scratch, TMP: scratch, TMPDIR: scratch };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'synthesize', '-f', '-', `--voice=${voiceId}`, `--rate=${signed(ratePercent, '%')}`,
      `--pitch=${signed(pitchHz, 'Hz')}`, `--volume=${signed(volumePercent, '%')}`, '--format=audio-24khz-96kbitrate-mono-mp3',
      `--output=${outputStem}`], { cwd: scratch, env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    let failed = false;
    const timeout = setTimeout(() => { failed = true; child.kill('SIGKILL'); }, 30_000);
    child.on('error', () => { failed = true; });
    child.stdin.on('error', () => { failed = true; child.kill('SIGKILL'); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (failed || code !== 0) reject(new ProbeError('tool-failed'));
      else resolve();
    });
    child.stdin.end(selected.text, 'utf8');
  });
}

async function main() {
  let args;
  try {
    args = parseArgs({ allowPositionals: true, options: { 'package-root': { type: 'string' }, output: { type: 'string' }, approve: { type: 'string' } } });
  } catch { fail('invalid-request'); }
  const [mode] = args.positionals;
  if (args.positionals.length !== 1 || (mode !== 'plan' && mode !== 'run')) fail('invalid-request');
  const selected = await readSingleLine();
  if (mode === 'plan') {
    if (Object.keys(args.values).length !== 0) fail('invalid-request');
    return { status: 'review', ...selected.selection, characters: [...selected.text].length, approval: selected.approval };
  }
  if (args.values.approve !== selected.approval) fail('approval-required');
  const cli = await selectedCli(args.values['package-root']);
  const { parentPin, destination } = await ensureNewOutput(args.values.output);
  assertPin(parentPin);
  const scratch = mkdtempSync(path.join(parentPin.file, '.edge-tts-'));
  let scratchPin, candidatePin, outcome, problem;
  try {
    assertPin(parentPin);
    scratchPin = pinPath(scratch, true, 'output-changed');
    const stem = path.join(scratch, 'speech');
    assertPin(parentPin);
    assertPin(scratchPin);
    await invoke(cli, scratch, stem, selected);
    assertPin(parentPin);
    assertPin(scratchPin);
    const candidate = `${stem}.mp3`;
    const file = pinPath(candidate, false, 'tool-output-invalid');
    if (file.size <= 0n || file.size > BigInt(maxOutputBytes)) fail('tool-output-invalid');
    candidatePin = file;
    // No async gap between identity rechecks and the exclusive publication.
    assertPin(parentPin);
    assertPin(scratchPin);
    assertPin(candidatePin);
    try { linkSync(candidate, destination); }
    catch (error) { fail(error.code === 'EEXIST' ? 'output-exists' : 'output-unavailable'); }
    outcome = { status: 'candidate-file', ...selected.selection, byteLength: Number(file.size), verifiedPlayback: false };
  } catch (error) {
    problem = error instanceof ProbeError ? error : new ProbeError('probe-failed');
  } finally {
    // Delete only our known successful candidate in its still-owned directory.
    // Never recursively remove a path; any unexpected contents or identity
    // replacement are left for manual cleanup, even after a failed run.
    try {
      if (!scratchPin) fail('output-changed');
      assertPin(parentPin);
      assertPin(scratchPin);
      if (candidatePin) {
        assertPin(candidatePin);
        unlinkSync(candidatePin.file);
      }
      assertPin(parentPin);
      assertPin(scratchPin);
      rmdirSync(scratch);
    } catch { (outcome ?? problem).cleanupPending = true; }
  }
  if (problem) throw problem;
  return outcome;
}

main().then(result => { console.log(JSON.stringify(result)); }, error => {
  // Never repeat raw child, parser, filesystem or upstream diagnostics.
  console.log(JSON.stringify({ status: error instanceof ProbeError ? error.status : 'probe-failed', ...(error instanceof ProbeError && error.cleanupPending ? { cleanupPending: true } : {}) }));
  process.exitCode = 1;
});
