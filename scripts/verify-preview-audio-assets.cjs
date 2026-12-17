// R06-G (#1503) focused Electron check: a missing audio source degrades the
// product preview with a real warning while the picture keeps playing.
// PANDA_R06_AUDIO_CASE=long-wav instead exercises two overlapping long WAV
// sources, bounded native decode, pause/seek, and same-project Shot handoff.
// Run after `pnpm build`:
//   electron scripts/verify-preview-audio-assets.cjs
/* global document, window, AudioContext, HTMLInputElement */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { app, BrowserWindow, dialog } = require('electron');

const root = path.resolve(__dirname, '..');
const base = path.resolve(process.env.PANDA_R06_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/r06-preview-audio');
const scenario = process.env.PANDA_R06_AUDIO_CASE ?? 'missing';
assert(['missing', 'long-wav'].includes(scenario), 'PANDA_R06_AUDIO_CASE must be missing or long-wav');
fs.mkdirSync(base, { recursive: true });
const acceptance = fs.mkdtempSync(path.join(base, 'run-'));
const projectRoot = path.join(acceptance, 'preview.pandastage');
const profile = path.join(acceptance, 'profile');
process.env.VITE_DEV_SERVER_URL = '';
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

const demo = JSON.parse(fs.readFileSync(path.join(root, 'demo-project/project-v1.example.json'), 'utf8'));
demo.name = 'R06 Preview Audio';
demo.assets = demo.assets.map(asset => ({
  ...asset,
  sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
}));
const projectFile = path.join(projectRoot, 'project.json');
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });
const media = [];
if (scenario === 'long-wav') {
  const { ShotService } = require('../dist-electron/domain');
  const durationMs = 150_000;
  for (const [rate, frequency] of [[48_000, 220], [44_100, 330]]) {
    const relativePath = `assets/long-${rate}.wav`;
    const absolutePath = path.join(projectRoot, relativePath);
    const frames = rate * durationMs / 1_000;
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(36 + frames * 4, 4);
    header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
    header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 4, 28);
    header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
    header.write('data', 36); header.writeUInt32LE(frames * 4, 40);
    // A robust PCM identity survives native resampling; each fixture and its
    // 0s, 10s and 20s chunks have distinct values in both channels.
    const seconds = [1, 2, 3, 4].map(chunk => {
      const data = Buffer.alloc(rate * 4);
      const tag = (rate === 48_000 ? 1 : -1) * chunk * 4_096;
      for (let i = 0; i < rate; i++) {
        const sample = tag + Math.round(Math.sin(2 * Math.PI * frequency * i / rate) * 768);
        data.writeInt16LE(sample, i * 4); data.writeInt16LE(sample, i * 4 + 2);
      }
      return data;
    });
    const fd = fs.openSync(absolutePath, 'wx');
    try {
      fs.writeFileSync(fd, header);
      for (let i = 0; i < durationMs / 1_000; i++) fs.writeFileSync(fd, seconds[Math.min(3, Math.floor(i / 10))]);
    } finally {
      fs.closeSync(fd);
    }
    media.push({ absolutePath, asset: {
      id: randomUUID(), kind: 'audio', name: `Long ${rate} Hz BGM`, relativePath,
      mimeType: 'audio/wav', sha256: hash(absolutePath), durationMs,
    } });
  }
  demo.assets.push(...media.map(entry => entry.asset));
  const first = demo.shots[0];
  first.durationMs = 12_000;
  first.dialogues = [];
  first.timelineEvents = [];
  first.audioClips = media.map(({ asset }) => ({
    id: randomUUID(), assetId: asset.id, name: asset.name, role: 'bgm',
    startMs: 0, endMs: first.durationMs, offsetMs: 0, volume: 0.4,
  }));
  const second = new ShotService().duplicate(demo, first.id).shots[1];
  second.name = 'Next audio shot';
  second.audioClips = [{ ...second.audioClips[1], offsetMs: 20_000 }];
  demo.shots.push(second);
} else {
  demo.assets = demo.assets.map(asset => asset.kind === 'audio'
    ? { ...asset, relativePath: 'assets/missing-dialogue.wav' }
    : asset);
}

fs.writeFileSync(projectFile, JSON.stringify(demo, null, 2));

const originalShow = dialog.showOpenDialog;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectRoot] });
require(path.join(root, 'dist-electron/main/index.js'));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);

async function waitFor(fn, label, attempts = 200, ...args) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const value = await js(fn, ...args);
      if (value) return value;
    } catch {
      // A renderer navigation may replace the execution context between polls.
    }
    await delay(100);
  }
  throw new Error('Wait expired: ' + label);
}

const state = () => js(() => ({
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision ?? null,
  dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState ?? null,
  undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount ?? null,
}));

const timecode = () => js(() => {
  const status = document.querySelector('[data-testid="product-preview-timecode"]');
  if (!status) return '';
  return [...status.childNodes].map(node => node instanceof window.HTMLInputElement ? node.value : node.textContent).join('').trim();
});

async function observeNativeAudio() {
  await js(() => {
    const audio = { decoded: [], started: [], active: new Set() };
    window.r06NativeAudio = () => ({
      decoded: audio.decoded.slice(), started: audio.started.slice(), active: audio.active.size,
      timeMs: Number(document.querySelector('[data-testid="product-preview-overlay"]')?.dataset.previewProjectTime),
      warning: document.querySelector('[data-testid="product-preview-audio-warning"]')?.textContent ?? null,
    });
    const signature = buffer => {
      const samples = buffer.getChannelData(0);
      const middle = samples.length >> 1;
      const window = samples.subarray(middle, middle + 1024);
      return Math.round(window.reduce((sum, value) => sum + value, 0) / window.length * 8);
    };
    const originalDecode = AudioContext.prototype.decodeAudioData;
    AudioContext.prototype.decodeAudioData = async function (...args) {
      const buffer = await originalDecode.apply(this, args);
      audio.decoded.push({ duration: buffer.duration, channels: buffer.numberOfChannels, sampleRate: buffer.sampleRate });
      return buffer;
    };
    const create = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createBufferSource = function () {
      const source = create.call(this);
      const start = source.start.bind(source);
      source.start = (...args) => {
        start(...args);
        audio.started.push({
          tag: signature(source.buffer), when: args[0], offset: args[1], duration: args[2],
          projectTime: Number(document.querySelector('[data-testid="product-preview-overlay"]')?.dataset.previewProjectTime),
        });
        audio.active.add(source);
      };
      const stop = source.stop.bind(source);
      source.stop = (...args) => {
        stop(...args);
        if (!args[0] || args[0] <= this.currentTime) audio.active.delete(source);
      };
      source.addEventListener('ended', () => audio.active.delete(source), { once: true });
      return source;
    };
  });
}

async function verifyLongWave(before) {
  const projectHash = hash(projectFile);
  const status = () => js(() => window.r06NativeAudio());
  const clickPlay = async () => {
    const point = await waitFor(() => {
      const node = document.querySelector('[data-testid="product-preview-play-pause"]:enabled');
      if (!node?.getClientRects().length) return null;
      const rect = node.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    }, 'visible playback control');
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
      win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    }
  };
  const read = (filter, name, ...args) => waitFor(filter, name, 250, ...args);
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-play-pause"]:enabled')), 'play enabled');
  if ((await js(() => document.querySelector('[data-testid="product-preview-overlay"]').dataset.previewPlaying)) !== 'true') await clickPlay();
  await read(() => {
    const tags = window.r06NativeAudio().started.map(entry => entry.tag);
    return tags.includes(1) && tags.includes(-1);
  }, 'the distinct first chunks of both long WAV sources start');
  await read(() => {
    const state = window.r06NativeAudio();
    const tags = state.started.map(entry => entry.tag);
    return state.timeMs >= 10_100 && tags.includes(2) && tags.includes(-2);
  }, 'both streamed WAV sources cross the first chunk boundary');
  const boundary = await status();
  assert.equal(boundary.warning, null);
  assert(boundary.decoded.length >= 4);
  assert(boundary.decoded.every(entry => entry.duration <= 10.1 && entry.channels === 2),
    'Chromium decoded bounded stereo slices rather than two entire 150-second sources');
  const [a, b, aNext, bNext] = [1, -1, 2, -2].map(tag => boundary.started.find(entry => entry.tag === tag));
  const origin = source => source.when - source.offset;
  assert(Math.abs(origin(a) - origin(b)) < 0.2, 'the two sources share an audio clock');
  for (const [first, next] of [[a, aNext], [b, bNext]]) {
    assert(Math.abs(origin(next) - origin(first) - 10) < 0.2, 'the next chunk retains the source-time origin');
    assert(Math.abs(next.when - first.when - first.duration) < 0.2, 'native starts do not leave a substantial boundary gap or overlap');
  }

  await clickPlay();
  await read(() => document.querySelector('[data-testid="product-preview-overlay"]').dataset.previewPlaying === 'false' &&
    window.r06NativeAudio().active === 0, 'paused preview releases all active sources');
  await js(() => {
    const scrubber = document.querySelector('[data-testid="product-preview-scrubber"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(scrubber, '12000');
    scrubber.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await read(() => window.r06NativeAudio().timeMs === 12_000, 'paused seek selects the next shot');
  const paused = await status();
  await clickPlay();
  await read(count => window.r06NativeAudio().started.slice(count).some(entry => entry.tag === -3) &&
    window.r06NativeAudio().timeMs > 12_000, 'next shot uses source B at its authored 20-second offset', paused.started.length);
  const nextShot = await status();
  assert.equal(nextShot.warning, null);
  const restarted = nextShot.started.slice(paused.started.length);
  assert(restarted.every(entry => entry.tag === -3), 'the handoff starts source B within the 20s chunk only');
  assert(Math.abs(restarted[0].offset - (restarted[0].projectTime - 12_000) / 1_000) < 0.2,
    'the start offset within the 20s chunk agrees with the new Shot playhead');

  await js(() => document.querySelector('[data-testid="product-preview-close"]').click());
  await read(() => window.r06NativeAudio().active === 0 &&
    !document.querySelector('[data-testid="product-preview-overlay"]'), 'closing ends all sources');
  assert.deepEqual(await state(), before, 'native playback leaves Project and History unchanged');
  assert.equal(hash(projectFile), projectHash);
  for (const { absolutePath, asset } of media) assert.equal(hash(absolutePath), asset.sha256);
  fs.writeFileSync(path.join(acceptance, 'long-wave-preview.json'), JSON.stringify({
    boundary, closed: await status(), projectUnchanged: true, physicalSpeakerAcceptance: false,
  }, null, 2));
  console.log('R06 two long WAV sources, bounded native decode across chunks, pause, cross-shot seek/rearm, and source safety passed');
}

async function run() {
  await app.whenReady();
  for (let index = 0; index < 100 && !win; index += 1) {
    win = BrowserWindow.getAllWindows()[0];
    if (!win) await delay();
  }
  await delay(2500);
  win.setSize(1440, 900);
  win.show();
  win.focus();
  await delay(400);

  await js(() => { document.querySelector('[data-testid="open-project"]')?.click(); return true; });
  await waitFor(() => Boolean(document.querySelector('[data-testid="project-canvas-stage"]')), 'editor');
  await delay(500);
  const before = await state();

  if (scenario === 'long-wav') await observeNativeAudio();
  await js(() => {
    const trigger = [...document.querySelectorAll('[data-testid="workbench-command-bar"] button')]
      .find(node => node.textContent.trim() === '视图');
    if (!trigger) return false;
    trigger.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.click();
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="quick-action-preview"]')), 'preview menu item');
  await js(() => {
    const item = document.querySelector('[data-testid="quick-action-preview"]');
    item?.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    item?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return true;
  });
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-overlay"]')), 'product preview overlay');
  if (scenario === 'long-wav') return verifyLongWave(before);
  await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-play-pause"]:enabled')), 'preview playback control');

  const wasPlaying = await js(() => Boolean(document.querySelector('[data-testid="product-preview-pause"]')));
  if (!wasPlaying) {
    await js(() => { document.querySelector('[data-testid="product-preview-play-pause"]')?.click(); return true; });
  }
  const warning = await waitFor(
    () => document.querySelector('[data-testid="product-preview-audio-warning"]')?.textContent?.trim() || null,
    'preview audio warning',
  );
  assert(/音频|无法预览/.test(warning), 'the preview explains the missing audio: ' + warning);
  await delay(600);
  const progress = await timecode();
  assert(!progress.includes('0:00.00 /'), 'the picture keeps playing while audio degrades: ' + progress);
  assert.deepEqual(await state(), before, 'a degraded audio preview does not write the project');

  fs.writeFileSync(path.join(acceptance, 'preview-audio.json'), JSON.stringify({ warning, progress, before }, null, 2));
  fs.writeFileSync(path.join(acceptance, 'preview-audio.png'), (await win.webContents.capturePage()).toPNG());
  await js(() => { document.querySelector('[data-testid="product-preview-close"]')?.click(); return true; });
  await waitFor(() => !document.querySelector('[data-testid="product-preview-overlay"]'), 'preview closed');
  assert.deepEqual(await state(), before, 'closing the degraded preview leaves the project untouched');
  console.log('R06 preview audio check:', JSON.stringify({ warning, progress, before }));
  console.log('R06-G missing preview audio degrades with a real warning and keeps playing');
}

run().then(() => {
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(0), 200);
}).catch(async error => {
  console.error(error);
  if (scenario === 'long-wav' && win && !win.isDestroyed()) {
    console.error('Native audio state:', await js(() => window.r06NativeAudio?.()).catch(() => null));
  }
  dialog.showOpenDialog = originalShow;
  setTimeout(() => app.exit(1), 200);
});
