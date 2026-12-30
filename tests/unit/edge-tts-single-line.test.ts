import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

const script = path.resolve('scripts/edge-tts-single-line.cjs');
const fixture = path.resolve('tests/fixtures/assets/熊猫 声音.mp3');
const privateLine = '这一句只在标准输入中';
const request = { text: privateLine, voiceId: 'zh-CN-TestNeural', ratePercent: 10, pitchHz: -20, volumePercent: 0 };

it('binds explicit approval to one exact stdin line, uses the selected tool, redacts diagnostics and never overwrites', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'panda-edge-probe-test-'));
  const installed = path.join(root, 'local-tool');
  const output = path.join(root, 'candidate.mp3');
  const cli = path.join(installed, 'dist', 'cli');
  const witness = path.join(root, 'invoked');
  mkdirSync(cli, { recursive: true });
  writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: '@andresaya/edge-tts', version: '1.9.2', license: 'GPL-3.0-only', bin: { 'edge-tts': 'dist/cli/edge-tts.js' } }));
  // Synthetic executable, not the package or a live provider. It verifies the
  // real child argv/stdin boundary, then emits only a fixture artifact.
  writeFileSync(path.join(cli, 'edge-tts.js'), `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const text = fs.readFileSync(0, 'utf8');
    fs.appendFileSync(${JSON.stringify(witness)}, 'called\\n');
    console.log(text); console.error(text + ' private diagnostic');
    if (args.includes('--voice=zh-CN-MissingNeural')) process.exit(1);
    if (args.includes('--voice=zh-CN-RaceNeural')) {
      fs.writeFileSync(${JSON.stringify(output)}, 'new user file');
      fs.copyFileSync(${JSON.stringify(fixture)}, args[8].slice('--output='.length) + '.mp3');
      process.exit(0);
    }
    if (text !== ${JSON.stringify(privateLine)} || args.includes(text) || args.length !== 9 ||
        args[0] !== 'synthesize' || args[1] !== '-f' || args[2] !== '-' ||
        args[3] !== '--voice=zh-CN-TestNeural' || args[4] !== '--rate=+10%' ||
        args[5] !== '--pitch=-20Hz' || args[6] !== '--volume=+0%' ||
        args[7] !== '--format=audio-24khz-96kbitrate-mono-mp3' || !args[8].startsWith('--output=')) process.exit(2);
    fs.copyFileSync(${JSON.stringify(fixture)}, args[8].slice('--output='.length)+'.mp3');
  `);
  const call = (mode: string, input: object, ...args: string[]) => spawnSync(process.execPath, [script, mode, ...args], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 10_000,
  });
  const receipt = (result: ReturnType<typeof call>) => {
    expect(result.stdout + result.stderr).not.toContain(privateLine);
    expect(result.stdout + result.stderr).not.toContain('private diagnostic');
    return JSON.parse(result.stdout);
  };
  const run = (input: object, approval?: string) => call('run', input, '--package-root', installed, '--output', output, ...(approval ? ['--approve', approval] : []));
  try {
    const plan = receipt(call('plan', request));
    expect(plan).toMatchObject({ status: 'review', service: 'Microsoft Edge Neural TTS', scope: 'single-line', voiceId: request.voiceId, packageVersion: '1.9.2' });
    expect(plan.approval).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt(run(request)).status).toBe('approval-required');
    expect(receipt(run({ ...request, text: privateLine + '改' }, plan.approval)).status).toBe('approval-required');
    expect(receipt(call('plan', { ...request, project: {} })).status).toBe('invalid-request');
    expect(receipt(call('plan', { ...request, text: privateLine + '\n下一句' })).status).toBe('invalid-request');
    expect(receipt(call('plan', { ...request, pitchHz: 101 })).status).toBe('invalid-request');
    expect(readdirSync(root).sort()).toEqual(['local-tool']);
    const generated = run(request, plan.approval);
    expect(generated.status).toBe(0);
    expect(receipt(generated)).toMatchObject({ status: 'candidate-file', verifiedPlayback: false });
    expect(readFileSync(output)).toEqual(readFileSync(fixture));
    expect(readFileSync(witness, 'utf8')).toBe('called\n');
    expect(receipt(run(request, plan.approval)).status).toBe('output-exists');
    expect(readFileSync(output)).toEqual(readFileSync(fixture));
    rmSync(output);
    const missingVoice = { ...request, voiceId: 'zh-CN-MissingNeural' };
    expect(receipt(run(missingVoice, receipt(call('plan', missingVoice)).approval)).status).toBe('tool-failed');
    expect(readFileSync(witness, 'utf8')).toBe('called\ncalled\n');
    expect(readdirSync(root).sort()).toEqual(['invoked', 'local-tool']);
    const race = { ...request, voiceId: 'zh-CN-RaceNeural' };
    expect(receipt(run(race, receipt(call('plan', race)).approval)).status).toBe('output-exists');
    expect(readFileSync(output, 'utf8')).toBe('new user file');
    rmSync(output);
    expect(readFileSync(witness, 'utf8')).toBe('called\ncalled\ncalled\n');
    writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: '@andresaya/edge-tts', version: '1.9.1', license: 'GPL-3.0-only', bin: { 'edge-tts': 'dist/cli/edge-tts.js' } }));
    expect(receipt(run(request, plan.approval)).status).toBe('tool-unavailable');
    expect(readFileSync(witness, 'utf8')).toBe('called\ncalled\ncalled\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each(['parent', 'scratch'] as const)('does not publish or delete a replaced %s directory', (replaced) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'panda-edge-probe-swap-test-'));
  const installed = path.join(root, 'local-tool');
  const parent = path.join(root, 'output');
  const moved = path.join(root, 'retained-original');
  const output = path.join(parent, 'candidate.mp3');
  const cli = path.join(installed, 'dist', 'cli');
  mkdirSync(cli, { recursive: true });
  mkdirSync(parent);
  writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: '@andresaya/edge-tts', version: '1.9.2', license: 'GPL-3.0-only', bin: { 'edge-tts': 'dist/cli/edge-tts.js' } }));
  writeFileSync(path.join(cli, 'edge-tts.js'), `
    const fs = require('node:fs'), path = require('node:path');
    fs.readFileSync(0, 'utf8');
    const candidate = process.argv.find(a => a.startsWith('--output=')).slice('--output='.length) + '.mp3';
    const scratch = path.dirname(candidate);
    process.chdir(${JSON.stringify(root)});
    fs.renameSync(${replaced === 'parent' ? JSON.stringify(parent) : 'scratch'}, ${JSON.stringify(moved)});
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'unrelated-user-file'), 'preserve');
    fs.copyFileSync(${JSON.stringify(fixture)}, candidate);
  `);
  const call = (mode: string, ...args: string[]) => spawnSync(process.execPath, [script, mode, ...args], {
    input: JSON.stringify(request), encoding: 'utf8', timeout: 10_000,
  });
  try {
    const { approval } = JSON.parse(call('plan').stdout);
    const generated = call('run', '--package-root', installed, '--output', output, '--approve', approval);
    expect(generated.status).toBe(1);
    expect(JSON.parse(generated.stdout)).toMatchObject({ status: 'output-changed', cleanupPending: true });
    const replacement = readdirSync(parent).find(name => name.startsWith('.edge-tts-'))!;
    expect(readFileSync(path.join(parent, replacement, 'unrelated-user-file'), 'utf8')).toBe('preserve');
    expect(readFileSync(path.join(parent, replacement, 'speech.mp3'))).toEqual(readFileSync(fixture));
    expect(readdirSync(parent)).not.toContain('candidate.mp3');
    // The original directory is intentionally retained, not chased/removed.
    expect(readdirSync(root)).toContain('retained-original');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
