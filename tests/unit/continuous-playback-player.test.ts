// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { comparisonHtml } from '../../src/main/ipc/desktop-automation-continuous-observation';

type FakeAudio = HTMLAudioElement & {
  _readyState: number;
  _src: string;
  _currentTime: number;
  _error: MediaError | null;
  _playResolvers: Array<() => void>;
  _pauseCount: number;
  triggerMetadata: () => void;
  resolvePlay: () => void;
};

const waitMicrotasks = async (ready: () => boolean, maxTurns = 200) => {
  for (let i = 0; i < maxTurns; i++) {
    if (ready()) return;
    await Promise.resolve();
  }
};
const flushMicrotasks = async (turns = 64) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

function mountPlayer(html: string, options?: { withTail?: boolean }) {
  let tailHandler: ((update: unknown) => void) | undefined;
  let controlHandler: ((control: string) => void) | undefined;
  let rafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nowMs = 100;

  const originalNow = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = rafId++;
    rafQueue.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id);
  });
  if (options?.withTail === false) {
    delete (globalThis as { rehearsalPlayback?: unknown }).rehearsalPlayback;
  } else {
    vi.stubGlobal('rehearsalPlayback', {
      onTail: (handler: (update: unknown) => void) => {
        tailHandler = handler;
      },
      onControl: (handler: (control: string) => void) => { controlHandler = handler; },
    });
  }

  const images: Array<{
    complete: boolean;
    naturalWidth: number;
    naturalHeight: number;
    _src: string | null;
    decodeCalls: number;
    onload: (() => void) | null;
    onerror: (() => void) | null;
    set src(value: string);
    get src(): string;
    hasAttribute: (name: string) => boolean;
    removeAttribute: (name: string) => void;
    decode: () => Promise<void>;
  }> = [];

  class FakeImage {
    complete = false;
    naturalWidth = 0;
    naturalHeight = 0;
    _src: string | null = null;
    decodeCalls = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      images.push(this);
    }
    set src(value: string) {
      this._src = value;
    }
    get src() {
      return this._src ?? '';
    }
    hasAttribute(name: string) {
      return name === 'src' && this._src !== null;
    }
    removeAttribute(name: string) {
      if (name === 'src') {
        this._src = null;
        this.complete = false;
        this.naturalWidth = 0;
        this.naturalHeight = 0;
      }
    }
    decode() {
      this.decodeCalls++;
      return Promise.resolve();
    }
  }
  vi.stubGlobal('Image', FakeImage);

  document.documentElement.innerHTML = html.replace(/<!doctype html>/i, '');
  const audio = document.getElementById('audio') as FakeAudio;
  audio._readyState = 0;
  audio._src = '';
  audio._currentTime = 0;
  audio._error = null;
  audio._playResolvers = [];
  audio._pauseCount = 0;
  const currentTimeWrites: Array<{ readyState: number; src: string; value: number }> = [];
  Object.defineProperty(audio, 'readyState', { get: () => audio._readyState, configurable: true });
  Object.defineProperty(audio, 'error', { get: () => audio._error, configurable: true });
  Object.defineProperty(audio, 'src', {
    get: () => audio._src,
    set: (value: string) => {
      audio._src = value;
      audio._readyState = 0;
      audio._currentTime = 0;
      audio._error = null;
      audio.setAttribute('src', value);
    },
    configurable: true,
  });
  Object.defineProperty(audio, 'currentTime', {
    get: () => audio._currentTime,
    set: (value: number) => {
      currentTimeWrites.push({ readyState: audio._readyState, src: audio._src, value });
      if (audio._readyState >= 1) audio._currentTime = value;
    },
    configurable: true,
  });
  Object.defineProperty(audio, 'paused', { get: () => audio._playResolvers.length === 0 && !audio.dataset.playing, configurable: true });
  Object.defineProperty(audio, 'ended', { get: () => false, configurable: true });
  audio.load = vi.fn(() => {
    audio._src = audio.getAttribute('src') ?? '';
    audio._readyState = 0;
    audio._error = null;
    audio._playResolvers.splice(0);
    delete audio.dataset.playing;
  });
  audio.pause = vi.fn(() => {
    audio._pauseCount++;
    delete audio.dataset.playing;
  });
  audio.play = vi.fn(() => new Promise<void>(resolve => {
    audio._playResolvers.push(() => {
      audio.dataset.playing = '1';
      resolve();
    });
  }));
  audio.triggerMetadata = () => {
    audio._readyState = 1;
    audio.onloadedmetadata?.(new Event('loadedmetadata'));
  };
  audio.resolvePlay = () => {
    const resolvers = audio._playResolvers.splice(0);
    for (const resolve of resolvers) resolve();
  };

  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
    drawImage,
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: '',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
  }) as unknown as RenderingContext);

  const script = document.querySelector('script')!;
  new Function(script.textContent!)();

  const loadAllAssignedImages = () => {
    for (const img of images) {
      if (img._src !== null && !img.complete) {
        img.complete = true;
        img.naturalWidth = 4;
        img.naturalHeight = 4;
        img.onload?.();
      }
    }
  };
  const stepRaf = (deltaMs: number) => {
    nowMs += deltaMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(nowMs);
  };
  const readMetricsText = () => {
    const details = document.getElementById('playback-metrics') as HTMLDetailsElement;
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    return document.getElementById('playback-metrics-body')!.textContent!;
  };
  const cleanup = () => {
    performance.now = originalNow;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.innerHTML = '';
  };
  return {
    audio,
    images,
    drawImage,
    currentTimeWrites,
    loadAllAssignedImages,
    stepRaf,
    advanceNow: (deltaMs: number) => { nowMs += deltaMs; },
    readMetricsText,
    deliverTail: (update: unknown) => tailHandler?.(update),
    deliverControl: (control: string) => controlHandler?.(control),
    cleanup,
  };
}

it('does not start target-local sound when a required lane fails or its scoped viewer is revoked during decode', async () => {
  const lanes = ['a', 'b'].map(label => ({ label, audioPath: '/tmp/out/' + label + '.wav',
    frames: Array.from({ length: 3 }, (_, i) => ({ frameIndex: 83 + i, path: '/tmp/out/' + label + i + '.png', region: null })) }));
  const html = comparisonHtml('/tmp/out', 24, lanes, undefined, { endFrame: 119, targetLocal: true });
  for (const revoked of [false, true]) {
    const player = mountPlayer(html);
    try {
      const pending: Array<() => void> = [];
      Object.getPrototypeOf(player.images[0]!).decode = () => new Promise<void>(resolve => pending.push(resolve));
      player.loadAllAssignedImages();
      document.getElementById('play')!.click();
      player.loadAllAssignedImages();
      expect(player.audio.play).not.toHaveBeenCalled();
      if (revoked) player.deliverTail(null);
      else player.images.find(image => image._src === 'b0.png')!.onerror?.();
      for (const finish of pending) finish();
      await flushMicrotasks();
      expect(player.audio.play).not.toHaveBeenCalled();
      expect((document.getElementById('play') as HTMLButtonElement).disabled).toBe(true);
      expect(document.getElementById('audio-status')?.textContent).toContain('目标附近共同画声已失效');
      expect(player.audio.hasAttribute('src')).toBe(false);
    } finally { player.cleanup(); }
  }
  const player = mountPlayer(html);
  try {
    player.loadAllAssignedImages();
    document.getElementById('play')!.click();
    player.loadAllAssignedImages();
    await waitMicrotasks(() => vi.mocked(player.audio.play).mock.calls.length > 0);
    expect(player.audio.play).toHaveBeenCalledTimes(1);
    player.deliverTail(null);
    player.audio.resolvePlay(); // A late play promise must not restart old audio.
    await flushMicrotasks();
    expect(player.audio.paused).toBe(true);
    expect(player.audio.hasAttribute('src')).toBe(false);
  } finally { player.cleanup(); }
});

it('replays a verified short window without reloading decoded pictures or its same-source WAV and stops on invalidation', async () => {
  const lanes = ['a', 'b'].map(label => ({ label, audioPath: '/tmp/out/' + label + '.wav',
    frames: Array.from({ length: 3 }, (_, i) => ({ frameIndex: 86 + i, path: '/tmp/out/' + label + i + '.png', region: null })) }));
  const player = mountPlayer(comparisonHtml('/tmp/out', 24, lanes, undefined, { endFrame: 119, targetLocal: true }));
  try {
    player.loadAllAssignedImages();
    document.getElementById('play')!.click();
    for (let turn = 0; turn < 20 && !vi.mocked(player.audio.play).mock.calls.length; turn++) {
      player.loadAllAssignedImages(); await flushMicrotasks();
    }
    player.audio.triggerMetadata(); player.audio.resolvePlay(); await flushMicrotasks();
    const decoded = player.images.reduce((sum, image) => sum + image.decodeCalls, 0);
    const loadCount = vi.mocked(player.audio.load).mock.calls.length;
    player.deliverControl('replay');
    await waitMicrotasks(() => vi.mocked(player.audio.play).mock.calls.length === 2);
    expect(player.audio.play).toHaveBeenCalledTimes(2);
    expect(player.images.reduce((sum, image) => sum + image.decodeCalls, 0)).toBe(decoded);
    expect(player.audio.load).toHaveBeenCalledTimes(loadCount);
    expect(player.audio.getAttribute('src')).toBe('a.wav');
    expect(document.getElementById('frame')?.textContent).toBe('F86');
    player.deliverControl('invalidate');
    player.audio.resolvePlay(); await flushMicrotasks();
    expect(player.audio.paused).toBe(true);
    expect(player.audio.hasAttribute('src')).toBe(false);
    expect(document.getElementById('audio-status')?.textContent).toContain('旧画格');
    player.deliverControl('replay');
    expect(player.audio.play).toHaveBeenCalledTimes(2);
  } finally { player.cleanup(); }
});

describe('comparisonHtml playback continuity and isolation', () => {
  it('rechecks the opening preview seek on loadedmetadata, reuses full WAV on replay, keeps opening frames loaded, and exposes metrics in DOM without globals', async () => {
    const frames = Array.from({ length: 12 }, (_, i) => ({
      frameIndex: i,
      path: `/tmp/out/f${i}.png`,
      region: null,
    }));
    const html = comparisonHtml('/tmp/out', 24, [{
      label: '原版',
      audioPath: '/tmp/out/opening.wav',
      frames,
    }], undefined, { endFrame: 14 });
    const player = mountPlayer(html);
    try {
      expect('__rehearsalPlaybackMetrics' in globalThis).toBe(false);
      player.loadAllAssignedImages();
      expect(player.readMetricsText()).toContain('自打开页：首画布 100 ms · 首声轨起播 — · 尾段备齐 — · 重播 — · 已备 12/12 帧');

      const play = document.getElementById('play') as HTMLButtonElement;
      document.getElementById('play-opening')!.click();
      expect(player.audio.getAttribute('src')).toBe('opening.wav');
      player.audio.triggerMetadata();
      await waitMicrotasks(() => (player.audio.play as ReturnType<typeof vi.fn>).mock.calls.length > 0);
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('首声轨起播 100 ms');

      // Deliver tail frames 12..14 with full.wav.
      player.deliverTail({
        afterFrame: 11,
        lanes: [{
          frames: [12, 13, 14].map(frameIndex => ({ frameIndex, src: `f${frameIndex}.png`, region: null })),
          audioSrc: 'full.wav',
        }],
      });
      player.loadAllAssignedImages();
      expect(player.readMetricsText()).toContain('尾段备齐 100 ms');

      // Advance past opening frame 12 -> switch to full.wav and re-apply 12/24 once metadata arrives.
      player.audio._currentTime = 0.5;
      player.stepRaf(500);
      expect(player.audio.getAttribute('src')).toBe('full.wav');
      expect(player.audio._currentTime).toBe(0);
      player.audio.triggerMetadata();
      expect(player.currentTimeWrites).toContainEqual({ readyState: 1, src: 'full.wav', value: 12 / 24 });
      expect(player.audio._currentTime).toBe(12 / 24);
      player.audio.resolvePlay();
      await Promise.resolve();

      // Pausing and resuming mid-clip does not count as replayStartedMs.
      play.click(); // pause at frame 12
      play.click(); // resume at frame 12
      expect(player.readMetricsText()).toContain('重播 —');
      play.click(); // pause

      // Seeking to frame 0 and replaying uses full.wav directly, keeps opening images loaded, and records replay time.
      const seek = document.getElementById('seek') as HTMLInputElement;
      seek.value = '0';
      seek.dispatchEvent(new Event('change'));
      expect(player.audio.getAttribute('src')).toBe('full.wav');
      expect(player.images[0]?._src).toBe('f0.png');
      play.click();
      player.loadAllAssignedImages();
      await flushMicrotasks();
      expect(player.audio.getAttribute('src')).toBe('full.wav');
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('重播 600 ms');
    } finally {
      player.cleanup();
    }
  });

  it('prevents stale audio on mute, candidate switch, or seek while play/metadata is pending, and reloads after paused audio error', async () => {
    const html = comparisonHtml('/tmp/out', 24, [
      { label: '原版', audioPath: '/tmp/out/a.wav', frames: [{ frameIndex: 0, path: '/tmp/out/0.png', region: null }, { frameIndex: 1, path: '/tmp/out/1.png', region: null }] },
      { label: '改版', audioPath: '/tmp/out/b.wav', frames: [{ frameIndex: 0, path: '/tmp/out/0.png', region: null }, { frameIndex: 1, path: '/tmp/out/1.png', region: null }] },
    ]);
    const player = mountPlayer(html);
    try {
      player.loadAllAssignedImages();
      const play = document.getElementById('play') as HTMLButtonElement;
      const listen = document.getElementById('listen') as HTMLSelectElement;
      const seek = document.getElementById('seek') as HTMLInputElement;

      // 1) Initial load failed while paused; pressing Play must reload instead of hanging.
      player.audio._error = { code: 4 } as MediaError;
      play.click();
      expect(player.audio.load).toHaveBeenCalledTimes(1);
      player.audio.triggerMetadata();
      await waitMicrotasks(() => (player.audio.play as ReturnType<typeof vi.fn>).mock.calls.length > 0);
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('首声轨起播 100 ms');

      // 2) Switch candidate A -> B while A's play is pending.
      play.click(); // pause
      play.click(); // play A
      listen.value = '1';
      listen.dispatchEvent(new Event('change'));
      expect(player.audio.getAttribute('src')).toBe('b.wav');
      const staleMetadata = player.audio.onloadedmetadata;
      // 3) Seek interrupts B before metadata finishes loading; stale handler is replaced and ignored.
      seek.value = '1';
      seek.dispatchEvent(new Event('change'));
      expect(player.audio.onloadedmetadata).not.toBe(staleMetadata);
      player.audio._readyState = 1;
      player.audio._currentTime = 0;
      const writes = player.currentTimeWrites.length;
      const current = player.audio.onloadedmetadata;
      staleMetadata?.call(player.audio, new Event('loadedmetadata'));
      expect(player.currentTimeWrites).toHaveLength(writes);
      expect(player.audio.onloadedmetadata).toBe(current);
      expect(player.audio._currentTime).toBe(0);
      // 4) Switch to mute clears src cleanly.
      listen.value = 'mute';
      listen.dispatchEvent(new Event('change'));
      expect(player.audio.hasAttribute('src')).toBe(false);
      await flushMicrotasks();
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.audio.dataset.playing).toBeUndefined();
    } finally {
      player.cleanup();
    }
  });

  it.each(['late', 'cancel', 'seek', 'mute', 'failed'])('queues a single uninterrupted full soundtrack or cancels it: %s', async mode => {
    const frames = Array.from({ length: 12 }, (_, frameIndex) => ({
      frameIndex, path: '/tmp/out/f' + frameIndex + '.png', region: null,
    }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [
      { label: '原版', audioPath: '/tmp/out/opening.wav', frames },
    ], undefined, { endFrame: 119 }));
    try {
      player.loadAllAssignedImages();
      const play = document.getElementById('play')!;
      expect(play.textContent).toBe('整段连播');
      play.click();
      expect(play.textContent).toBe('取消等待');
      player.stepRaf(5400);
      expect(player.audio.play).not.toHaveBeenCalled();
      if (mode === 'cancel') play.click();
      if (mode === 'seek') document.getElementById('seek')!.dispatchEvent(new Event('input'));
      if (mode === 'mute') {
        const listen = document.getElementById('listen') as HTMLSelectElement;
        listen.value = 'mute';
        listen.dispatchEvent(new Event('change'));
      }
      player.deliverTail(mode === 'failed' ? null : { afterFrame: 11, lanes: [{
        frames: Array.from({ length: 108 }, (_, i) => ({ frameIndex: i + 12, src: 'f' + (i + 12) + '.png', region: null })),
        audioSrc: 'full.wav',
      }] });
      player.loadAllAssignedImages();
      if (mode !== 'late') {
        expect(play.textContent).toBe('播放');
        expect(player.audio.play).not.toHaveBeenCalled();
        return;
      }
      expect(player.audio.getAttribute('src')).toBe('full.wav');
      player.audio.triggerMetadata();
      await flushMicrotasks();
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.audio.currentTime).toBe(0);
      Object.defineProperty(player.audio, 'duration', { value: 5 });
      for (let i = 1; i <= 120; i++) {
        player.audio._currentTime = i / 24 - 0.03;
        player.stepRaf(1000 / 24 + 0.01);
        player.loadAllAssignedImages();
      }
      expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(30);
      expect(play.textContent).toBe('暂停');
      player.audio._currentTime = 5;
      player.stepRaf(31);
      expect(play.textContent).toBe('播放');
      expect(player.audio.play).toHaveBeenCalledTimes(1);
      expect(player.readMetricsText()).toContain('画布绘制 120 帧 · 跳 0 帧 · 停顿 0 次');
    } finally {
      player.cleanup();
    }
  });

  it('counts actual buffering and only stamps replay after a successful first start', async () => {
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [{
      label: '原版', audioPath: '/tmp/out/a.wav',
      frames: [0, 1].map(frameIndex => ({ frameIndex, path: '/tmp/out/' + frameIndex + '.png', region: null })),
    }]));
    try {
      player.loadAllAssignedImages();
      const play = document.getElementById('play')!;
      play.click();
      player.audio.triggerMetadata();
      await flushMicrotasks();
      player.audio.dispatchEvent(new Event('error'));
      player.stepRaf(1300);
      play.click();
      await flushMicrotasks();
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('首声轨起播 1400 ms · 尾段备齐 0 ms · 重播 —');
      player.audio.dispatchEvent(new Event('waiting'));
      player.stepRaf(1000);
      player.audio.dispatchEvent(new Event('playing'));
      expect(player.readMetricsText()).toContain('停顿 1 次/1000 ms');
    } finally {
      player.cleanup();
    }
  });

  it('keeps the sliding-window image unloading active for non-prefix full comparisons', () => {
    const frames = Array.from({ length: 20 }, (_, i) => ({
      frameIndex: i,
      path: `/tmp/out/f${i}.png`,
      region: null,
    }));
    const html = comparisonHtml('/tmp/out', 24, [{ label: '原版', frames }]);
    const player = mountPlayer(html);
    try {
      const assignedAtStart = player.images.filter(img => img._src !== null).length;
      expect(assignedAtStart).toBeLessThanOrEqual(5);
    } finally {
      player.cleanup();
    }
  });

  it('counts stall wait on late tail, preserves pass-1 skips/displays on replay, omits tail-ready on static opening, and ignores failed replay', async () => {
    // A) Static opening-only HTML (no onTail handler) must not claim tail ready at 0 ms.
    const openingFrames = Array.from({ length: 12 }, (_, i) => ({
      frameIndex: i, path: `/tmp/out/f${i}.png`, region: null,
    }));
    const staticHtml = comparisonHtml('/tmp/out', 24, [{ label: '原版', frames: openingFrames }], undefined, { endFrame: 14 });
    const staticView = mountPlayer(staticHtml, { withTail: false });
    try {
      expect(staticView.readMetricsText()).toContain('尾段备齐 —');
    } finally {
      staticView.cleanup();
    }

    // B) Late tail stalls at F11, records stall count and elapsed wait, then resumes cleanly at F12 -> F14.
    const streamedHtml = comparisonHtml('/tmp/out', 24, [{
      label: '原版', audioPath: '/tmp/out/opening.wav', frames: openingFrames,
    }], undefined, { endFrame: 14 });
    const streamed = mountPlayer(streamedHtml);
    try {
      streamed.loadAllAssignedImages();
      document.getElementById('play-opening')!.click();
      streamed.audio.triggerMetadata();
      await flushMicrotasks();
      streamed.audio.resolvePlay();
      await Promise.resolve();
      streamed.audio._currentTime = 0.5;
      streamed.stepRaf(500);
      expect(document.getElementById('audio-status')!.textContent).toBe('正在补齐后续画格…');
      // 5.4s later still waiting -> stall readout reflects the real wait!
      streamed.stepRaf(5400);
      expect(streamed.readMetricsText()).toContain('停顿 1 次/5400 ms');
      streamed.deliverTail({
        afterFrame: 11,
        lanes: [{
          frames: [12, 13, 14].map(frameIndex => ({ frameIndex, src: `f${frameIndex}.png`, region: null })),
          audioSrc: 'full.wav',
        }],
      });
      streamed.loadAllAssignedImages();
      expect(streamed.audio.getAttribute('src')).toBe('full.wav');
      streamed.audio.triggerMetadata();
      expect(streamed.currentTimeWrites).toContainEqual({ readyState: 1, src: 'full.wav', value: 12 / 24 });
      streamed.audio.resolvePlay();
      await Promise.resolve();
      streamed.audio._currentTime = 14 / 24;
      streamed.stepRaf(100);
      expect(document.getElementById('frame')!.textContent).toBe('F14');
      expect(streamed.readMetricsText()).toContain('停顿 1 次/5400 ms');
    } finally {
      streamed.cleanup();
    }

    // C) 5 frames drawing only F0, F2, F4 records 3 displayed / 2 skipped; pass 2 keeps pass 1 intact.
    const fiveFrames = Array.from({ length: 5 }, (_, i) => ({
      frameIndex: i, path: `/tmp/out/f${i}.png`, region: null,
    }));
    const five = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames: fiveFrames }]));
    try {
      five.loadAllAssignedImages();
      const play = document.getElementById('play') as HTMLButtonElement;
      play.click(); // F0
      five.stepRaf(2 * 1000 / 24 + 2); // jump F0 -> F2 (skip F1)
      five.loadAllAssignedImages();
      five.stepRaf(3 * 1000 / 24 + 2); // jump F2 -> end (skip F3, draw F4)
      expect(five.readMetricsText()).toContain('画布绘制 3 帧 · 跳 2 帧');
      // Replay smoothly across all 5 frames -> pass 1 remains reported as previous run!
      play.click();
      five.loadAllAssignedImages();
      five.stepRaf(1000 / 24 + 1);
      five.loadAllAssignedImages();
      five.stepRaf(1000 / 24 + 1);
      five.loadAllAssignedImages();
      five.stepRaf(1000 / 24 + 1);
      five.loadAllAssignedImages();
      five.stepRaf(1000 / 24 + 1);
      five.loadAllAssignedImages();
      const text = five.readMetricsText();
      expect(text).toContain('画布绘制 5 帧 · 跳 0 帧');
      expect(text).toContain('上轮 画布绘制 3 帧 · 跳 2 帧');
    } finally {
      five.cleanup();
    }

    // D) Failed audible replay must not stamp replayStartedMs or overwrite pass 1 in lastRun on retry.
    const twoFrames = [
      { frameIndex: 0, path: '/tmp/out/0.png', region: null },
      { frameIndex: 1, path: '/tmp/out/1.png', region: null },
    ];
    const failReplay = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', audioPath: '/tmp/out/a.wav', frames: twoFrames }]));
    try {
      failReplay.loadAllAssignedImages();
      const play = document.getElementById('play') as HTMLButtonElement;
      play.click();
      failReplay.audio.triggerMetadata();
      await flushMicrotasks();
      failReplay.audio.resolvePlay();
      await Promise.resolve();
      failReplay.stepRaf(100); // ends at F1 (2 displayed / 0 skipped)
      const originalPlay = failReplay.audio.play;
      failReplay.audio.play = vi.fn(() => Promise.reject(new Error('decode failed')));
      play.click(); // replay fails!
      await flushMicrotasks();
      expect(failReplay.readMetricsText()).toContain('重播 —');
      // Retry succeeds -> pass 1 stats stay preserved in 上轮.
      failReplay.audio.play = originalPlay;
      play.click();
      await flushMicrotasks();
      failReplay.audio.resolvePlay();
      await Promise.resolve();
      expect(failReplay.readMetricsText()).toContain('上轮 画布绘制 2 帧 · 跳 0 帧');
    } finally {
      failReplay.cleanup();
    }

    // E) Direction switch clears frontier stall timer; silent loop wrap credits loopStart to the new pass.
    const stalledDir = mountPlayer(streamedHtml);
    try {
      stalledDir.loadAllAssignedImages();
      const play = document.getElementById('play-opening') as HTMLButtonElement;
      const direction = document.getElementById('direction') as HTMLSelectElement;
      play.click();
      stalledDir.audio.triggerMetadata();
      await flushMicrotasks();
      stalledDir.audio.resolvePlay();
      await Promise.resolve();
      stalledDir.audio._currentTime = 0.5;
      stalledDir.stepRaf(500);
      stalledDir.stepRaf(1000);
      expect(stalledDir.readMetricsText()).toContain('停顿 1 次/1000 ms');
      direction.value = 'reverse';
      direction.dispatchEvent(new Event('change'));
      stalledDir.stepRaf(2000);
      expect(stalledDir.readMetricsText()).toContain('停顿 1 次/1000 ms');
    } finally {
      stalledDir.cleanup();
    }

    const looped = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames: twoFrames }]));
    try {
      looped.loadAllAssignedImages();
      const play = document.getElementById('play') as HTMLButtonElement;
      const loop = document.getElementById('loop') as HTMLInputElement;
      loop.checked = true;
      loop.dispatchEvent(new Event('change'));
      play.click(); // F0
      looped.stepRaf(1000 / 24 + 2); // F1
      looped.stepRaf(1000 / 24 + 2); // wraps to F0 (new pass!)
      const wrapped = looped.readMetricsText();
      expect(wrapped).toContain('画布绘制 1 帧 · 跳 0 帧');
      expect(wrapped).toContain('上轮 画布绘制 2 帧 · 跳 0 帧');
      looped.stepRaf(85);
      expect(looped.readMetricsText()).toContain('画布绘制 1 帧 · 跳 0 帧 · 上轮 画布绘制 1 帧 · 跳 1 帧');
    } finally {
      looped.cleanup();
    }
  });

  it('accounts every frame per lane as displayed, undecoded, or skipped, and counts simultaneous dual-lane frames', () => {
    const laneA = Array.from({ length: 6 }, (_, i) => ({ frameIndex: i, path: `/tmp/out/a${i}.png`, region: null }));
    const laneB = Array.from({ length: 6 }, (_, i) => ({ frameIndex: i, path: `/tmp/out/b${i}.png`, region: null }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [
      { label: '原版', frames: laneA },
      { label: '候选', frames: laneB },
    ]));
    try {
      const loadSrc = (src: string) => {
        for (const img of player.images) {
          if (img._src === src && !img.complete) {
            img.complete = true;
            img.naturalWidth = 4;
            img.naturalHeight = 4;
            img.onload?.();
          }
        }
      };
      // F0: both ready
      loadSrc('a0.png'); loadSrc('b0.png');
      const play = document.getElementById('play') as HTMLButtonElement;
      play.click(); // F0 displayed on both
      // F1: only lane A ready; lane B undecoded
      loadSrc('a1.png');
      player.stepRaf(1000 / 24 + 2);
      // Skip F2, land on F3 with neither ready
      player.stepRaf(2 * 1000 / 24 + 2);
      // F4: both ready
      loadSrc('a4.png'); loadSrc('b4.png');
      player.stepRaf(1000 / 24 + 2);
      // F5: both ready -> finish
      loadSrc('a5.png'); loadSrc('b5.png');
      player.stepRaf(1000 / 24 + 2);
      const text = player.readMetricsText();
      // Lane A: F0, F1, F4, F5 displayed (4); F3 undecoded (1); F2 skipped (1) => 6/6.
      // Lane B: F0, F4, F5 displayed (3); F1, F3 undecoded (2); F2 skipped (1) => 6/6.
      // Simultaneous both-displayed: F0, F4, F5 => 3.
      expect(text).toContain('画布绘制 4 帧 · 跳 1 帧');
      expect(text).toContain('未解 1 帧');
      expect(text).toContain('同帧共同绘制 3 帧');
      expect(text).toContain('原版 已备 2/6 画布绘制 4/未解 1/跳 1');
      expect(text).toContain('候选 已备 2/6 画布绘制 3/未解 2/跳 1');
    } finally {
      player.cleanup();
    }
  });

  it('starts both distinct lanes together, limits work to two and discards a pair on seek', async () => {
    const lanes = ['a', 'b'].map(label => ({
      label, audioPath: '/tmp/out/' + label + '.wav',
      frames: Array.from({ length: 42 }, (_, i) => ({
        frameIndex: i, path: '/tmp/out/' + label + i + '.png', region: null,
      })),
    }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, lanes));
    try {
      const decodeResolversBySrc = new Map<string, () => void>();
      for (const image of player.images) image.decode = () => new Promise<void>(resolve => decodeResolversBySrc.set(image.src, resolve));
      player.loadAllAssignedImages();
      const play = document.getElementById('play')!;
      play.click();
      player.loadAllAssignedImages();
      expect([...decodeResolversBySrc.keys()]).toEqual(['a0.png', 'b0.png']);
      const seek = document.getElementById('seek') as HTMLInputElement;
      seek.value = '22';
      seek.dispatchEvent(new Event('change'));
      play.click();
      player.loadAllAssignedImages();
      expect([...decodeResolversBySrc.keys()].slice(2)).toEqual(['a22.png', 'b22.png']);
      decodeResolversBySrc.get('b0.png')!();
      decodeResolversBySrc.get('a0.png')!();
      await flushMicrotasks();
      expect(decodeResolversBySrc.size).toBe(4);
      expect(player.audio.play).not.toHaveBeenCalled();
      // One slow side must neither block the other nor release audio too early.
      for (let i = 22; i < 34; i++) {
        for (const label of ['a', 'b']) {
          if (i === 22 && label === 'a') continue;
          decodeResolversBySrc.get(label + i + '.png')!();
          await flushMicrotasks();
        }
      }
      expect(player.audio.play).not.toHaveBeenCalled();
      decodeResolversBySrc.get('a22.png')!();
      await flushMicrotasks();
      expect(player.audio.play).toHaveBeenCalledTimes(1);
    } finally {
      player.cleanup();
    }
  });

  it('keeps one decode slot while the visible frame is shared even with a differing pair ahead', async () => {
    const lanes = ['a', 'b'].map(label => ({
      label, frames: Array.from({ length: 16 }, (_, frameIndex) => ({
        frameIndex, path: '/tmp/out/' + (frameIndex < 5 ? 's' : label) + frameIndex + '.png', region: null,
      })),
    }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, lanes));
    try {
      const started: string[] = [];
      let releaseFirst!: () => void;
      for (const image of player.images) image.decode = () => new Promise<void>(resolve => {
        started.push(image.src);
        if (started.length === 1) releaseFirst = resolve;
      });
      player.loadAllAssignedImages();
      document.getElementById('play')!.click();
      player.loadAllAssignedImages();
      releaseFirst();
      await flushMicrotasks();
      expect(started).toEqual(['s0.png', 'a5.png']);
    } finally {
      player.cleanup();
    }
  });

  it('shares identical frame images across lanes, pre-decodes a bounded window on play start, releases tail images outside the window, and skips redundant redraws', async () => {
    const laneA = Array.from({ length: 40 }, (_, i) => ({ frameIndex: i, path: `/tmp/out/f${i}.png`, region: null }));
    const laneB = Array.from({ length: 40 }, (_, i) => ({ frameIndex: i, path: i === 5 ? '/tmp/out/b5.png' : `/tmp/out/f${i}.png`, region: null }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [
      { label: '原版', audioPath: '/tmp/out/a.wav', frames: laneA },
      { label: '候选', audioPath: '/tmp/out/b.wav', frames: laneB },
    ]));
    try {
      // Unique shared images across lanes at initial mount (<= 5 distinct assigned).
      expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(5);
      const uniqueSrcs = new Set(player.images.map(img => img._src).filter(Boolean));
      expect(player.images.filter(img => img._src !== null).length).toBe(uniqueSrcs.size);

      player.loadAllAssignedImages();
      const play = document.getElementById('play') as HTMLButtonElement;
      const drawsBefore = player.drawImage.mock.calls.length;
      play.click(); // serially queues bounded window and waits for opening decode before audio.play()
      const assignedOnPlay = player.images.filter(img => img._src !== null).length;
      expect(assignedOnPlay).toBeGreaterThan(5);
      expect(assignedOnPlay).toBeLessThanOrEqual(20);
      // Exactly 1 decode is in flight at a time (no concurrent head-of-line blocking).
      expect(player.images.filter(img => img.decodeCalls > 0).length).toBe(1);
      // play.click() does not redraw the already-painted F0 on either lane,
      // and a background onload must not trigger a redundant redraw either.
      const afterStartDraws = player.drawImage.mock.calls.length;
      expect(afterStartDraws).toBe(drawsBefore);
      expect(drawsBefore).toBe(2);
      player.loadAllAssignedImages();
      await flushMicrotasks();
      expect(player.images.filter(img => img.decodeCalls > 0).length).toBeGreaterThan(5);
      const prefetched = player.images.find(img => img._src === 'f6.png');
      expect(prefetched).toBeDefined();
      expect(player.drawImage.mock.calls.length).toBe(afterStartDraws);
      // Advancing playback releases frames behind the bounded sliding window.
      player.audio.triggerMetadata();
      player.audio.resolvePlay();
      await Promise.resolve();
      for (let step = 1; step <= 10; step++) {
        player.audio._currentTime = step / 24;
        player.stepRaf(1000 / 24 + 1);
      }
      expect(player.images.find(img => img._src === 'f0.png')).toBeUndefined();
      expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(20);
    } finally {
      player.cleanup();
    }
  });

  it('settles reverse loop wraps and attributes skipped frames to the exact pass', () => {
    const frames = Array.from({ length: 5 }, (_, i) => ({
      frameIndex: i, path: `/tmp/out/f${i}.png`, region: null,
    }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames }]));
    try {
      const direction = document.getElementById('direction') as HTMLSelectElement;
      const loop = document.getElementById('loop') as HTMLInputElement;
      const seek = document.getElementById('seek') as HTMLInputElement;
      const play = document.getElementById('play') as HTMLButtonElement;
      direction.value = 'reverse';
      direction.dispatchEvent(new Event('change'));
      loop.checked = true;
      loop.dispatchEvent(new Event('change'));
      seek.value = '4';
      seek.dispatchEvent(new Event('change'));
      player.loadAllAssignedImages();

      play.click(); // F4 (pass 1)
      player.loadAllAssignedImages();
      const frameMs = 1000 / 24;
      for (const mult of [1, 1, 1, 1, 1, 2, 1, 1]) {
        player.stepRaf(mult * frameMs + 0.5);
        player.loadAllAssignedImages();
      }
      // Pass 1: 4 -> 3 -> 2 -> 1 -> 0 (5 displayed / 0 skipped).
      // Pass 2: 4 -> (skip 3) -> 2 -> 1 -> 0 (4 displayed / 1 skipped).
      const text = player.readMetricsText();
      expect(text).toContain('画布绘制 4 帧 · 跳 1 帧');
      expect(text).toContain('上轮 画布绘制 5 帧 · 跳 0 帧');
    } finally {
      player.cleanup();
    }
  });

  it('splits bounce and reverse slow-refresh skips across the actual loop boundary crossing', () => {
    const frames = Array.from({ length: 5 }, (_, i) => ({
      frameIndex: i, path: `/tmp/out/f${i}.png`, region: null,
    }));
    const frameMs = 1000 / 24;

    // Bounce: start at F4 (travel = -1, scanOrigin = 4). Visit F4, F3, F2 (never F1/F0).
    // Slow refresh jumps step 2 (F2 returning) -> step 6 (F2 outgoing in pass 2):
    //   step 3 (F1): skipped in pass 1 -> pass 1 = 3 displayed / 1 skipped
    //   step 4 (F0): boundary crossing -> pass 2 starts, F0 skipped in pass 2
    //   step 5 (F1): skipped in pass 2
    //   step 6 (F2): displayed in pass 2 -> pass 2 = 1 displayed / 2 skipped
    const bounce = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames }]));
    try {
      const direction = document.getElementById('direction') as HTMLSelectElement;
      const loop = document.getElementById('loop') as HTMLInputElement;
      const seek = document.getElementById('seek') as HTMLInputElement;
      const play = document.getElementById('play') as HTMLButtonElement;
      direction.value = 'bounce';
      direction.dispatchEvent(new Event('change'));
      loop.checked = true;
      loop.dispatchEvent(new Event('change'));
      seek.value = '4';
      seek.dispatchEvent(new Event('change'));
      bounce.loadAllAssignedImages();

      play.click(); // step 0: F4
      bounce.loadAllAssignedImages();
      bounce.stepRaf(frameMs + 0.5); // step 1: F3
      bounce.loadAllAssignedImages();
      bounce.stepRaf(frameMs + 0.5); // step 2: F2
      bounce.loadAllAssignedImages();
      bounce.stepRaf(4 * frameMs + 0.5); // step 6: F2 (pass 2)
      bounce.loadAllAssignedImages();
      const text = bounce.readMetricsText();
      expect(document.getElementById('frame')!.textContent).toBe('F2');
      expect(text).toContain('画布绘制 1 帧 · 跳 2 帧');
      expect(text).toContain('上轮 画布绘制 3 帧 · 跳 1 帧');
    } finally {
      bounce.cleanup();
    }

    // Reverse: start at F4, visit F4, F3, F2 (never F1/F0).
    // Slow refresh jumps step 2 (F2) -> step 7 (F2 in pass 2):
    //   steps 3, 4 (F1, F0): skipped in pass 1 -> pass 1 = 3 displayed / 2 skipped
    //   step 5 (F4): boundary crossing -> pass 2 starts, F4 skipped in pass 2
    //   step 6 (F3): skipped in pass 2
    //   step 7 (F2): displayed in pass 2 -> pass 2 = 1 displayed / 2 skipped
    const rev = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames }]));
    try {
      const direction = document.getElementById('direction') as HTMLSelectElement;
      const loop = document.getElementById('loop') as HTMLInputElement;
      const seek = document.getElementById('seek') as HTMLInputElement;
      const play = document.getElementById('play') as HTMLButtonElement;
      direction.value = 'reverse';
      direction.dispatchEvent(new Event('change'));
      loop.checked = true;
      loop.dispatchEvent(new Event('change'));
      seek.value = '4';
      seek.dispatchEvent(new Event('change'));
      rev.loadAllAssignedImages();

      play.click(); // step 0: F4
      rev.loadAllAssignedImages();
      rev.stepRaf(frameMs + 0.5); // step 1: F3
      rev.loadAllAssignedImages();
      rev.stepRaf(frameMs + 0.5); // step 2: F2
      rev.loadAllAssignedImages();
      rev.stepRaf(5 * frameMs + 0.5); // step 7: F2 (pass 2)
      rev.loadAllAssignedImages();
      const text = rev.readMetricsText();
      expect(document.getElementById('frame')!.textContent).toBe('F2');
      expect(text).toContain('画布绘制 1 帧 · 跳 2 帧');
      expect(text).toContain('上轮 画布绘制 3 帧 · 跳 2 帧');
    } finally {
      rev.cleanup();
    }
  });

  it('defers audio.play until opening pre-decode finishes, reports delayed firstAudibleStartMs, aborts cleanly on pause, retains only repeated-ahead frames while playing, and releases them on stop', async () => {
    const laneA = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 0, 1].map((asset, frameIndex) => ({
      frameIndex, path: `/tmp/out/r${asset}.png`, region: null,
    }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', audioPath: '/tmp/out/a.wav', frames: laneA }]));
    try {
      player.loadAllAssignedImages();
      const play = document.getElementById('play') as HTMLButtonElement;
      play.click();
      // Audio metadata loads immediately, while audio.play() waits for opening decode.
      expect(player.audio.getAttribute('src')).toBe('a.wav');
      expect(player.audio.play).not.toHaveBeenCalled();
      expect(document.getElementById('audio-status')!.textContent).toBe('正在准备画面…');
      // Pausing during opening pre-decode cancels audio startup completely.
      play.click();
      await flushMicrotasks();
      expect(player.audio.play).not.toHaveBeenCalled();

      // Re-starting completes opening pre-decode after 250 ms, honestly delaying firstAudibleStartMs.
      play.click();
      player.loadAllAssignedImages();
      player.advanceNow(250);
      await waitMicrotasks(() => (player.audio.play as ReturnType<typeof vi.fn>).mock.calls.length === 1);
      expect(player.audio.play).toHaveBeenCalledTimes(1);
      player.audio.triggerMetadata();
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('首声轨起播 350 ms');
      // Advance to F4 (WARM_AHEAD=12 -> window covers F3..F16). r0/r1 recur at F17/F18 (beyond window),
      // so both stay retained while playing, whereas r2 has no future occurrence and is released.
      for (let step = 1; step <= 4; step++) {
        player.audio._currentTime = step / 24;
        player.stepRaf(1000 / 24 + 1);
      }
      expect(player.images.some(img => img._src === 'r0.png')).toBe(true);
      expect(player.images.some(img => img._src === 'r1.png')).toBe(true);
      expect(player.images.some(img => img._src === 'r2.png')).toBe(false);
      // Pausing immediately releases retained repeating frames down to PAUSED_RADIUS (2).
      play.click();
      expect(player.images.some(img => img._src === 'r0.png')).toBe(false);
      expect(player.images.some(img => img._src === 'r1.png')).toBe(false);
      expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(5);
    } finally {
      player.cleanup();
    }
  });

  it('keeps decoded alternatives for real draws, falls back to the image and closes late results on invalidation', async () => {
    const first = { width: 4, height: 4, close: vi.fn() };
    const late = { width: 4000, height: 4000, close: vi.fn() };
    let resolveLate!: (bitmap: typeof late) => void;
    const prepare = vi.fn(async (image: { src: string }) => {
      if (image.src === 'b1.png') return first;
      if (image.src === 'b3.png') return new Promise<typeof late>(resolve => { resolveLate = resolve; });
      throw Error('Optional bitmap unavailable');
    });
    vi.stubGlobal('createImageBitmap', prepare);
    const frames = Array.from({ length: 16 }, (_, i) => ({ frameIndex: i, path: '/tmp/out/a' + i + '.png', region: null }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [
      { label: '原版', frames },
      { label: '候选', frames: frames.map((row, i) => i > 0 && i < 5 ? { ...row, path: '/tmp/out/b' + i + '.png' } : row) },
    ]));
    try {
      player.loadAllAssignedImages();
      document.getElementById('play')!.click();
      player.loadAllAssignedImages();
      // b3 fits, but while its promise is pending neither large F4 image fits.
      for (const image of player.images) {
        if (['b3.png', 'a4.png', 'b4.png'].includes(image.src)) {
          image.naturalWidth = image.naturalHeight = 4000;
        }
      }
      await flushMicrotasks();
      expect(prepare.mock.calls.map(([image]) => image.src).sort()).toEqual([
        'a1.png', 'a2.png', 'a3.png', 'b1.png', 'b2.png', 'b3.png',
      ]);
      player.stepRaf(45);
      expect(player.drawImage.mock.calls.some(([image]) => image === first)).toBe(true);
      player.stepRaf(42);
      expect(player.drawImage.mock.calls.some(([image]) => image.src === 'b2.png')).toBe(true);
      player.stepRaf(42);
      player.stepRaf(42);
      expect(player.drawImage.mock.calls.some(([image]) => image.src === 'b4.png')).toBe(true);
      player.deliverControl('invalidate');
      resolveLate(late);
      await flushMicrotasks();
      expect(first.close).toHaveBeenCalledOnce();
      expect(late.close).toHaveBeenCalledOnce();
      expect(player.drawImage.mock.calls.some(([image]) => image === late)).toBe(false);
    } finally { player.cleanup(); }
  });

  it('prioritizes dual-lane differing frames ahead of later shared frames while keeping current frame first, survives sync decode throws, enforces REPEAT_RETAIN_CAP, and falls back on opening pre-decode timeout', async () => {
    // A) Dual-lane diffSrcs priority order: F0 first, then differing F5 (f5/b5), before shared F1..F4.
    const laneA = Array.from({ length: 20 }, (_, i) => ({ frameIndex: i, path: `/tmp/out/s${i}.png`, region: null }));
    const laneB = Array.from({ length: 20 }, (_, i) => ({ frameIndex: i, path: i === 5 ? '/tmp/out/b5.png' : `/tmp/out/s${i}.png`, region: null }));
    const diffOrder: string[] = [];
    const dual = mountPlayer(comparisonHtml('/tmp/out', 24, [
      { label: '原版', frames: laneA },
      { label: '候选', frames: laneB },
    ]));
    try {
      const proto = Object.getPrototypeOf(dual.images[0]!);
      const origDecode = proto.decode;
      proto.decode = function (this: { _src: string | null }) {
        if (this._src) diffOrder.push(this._src);
        return origDecode.call(this);
      };
      dual.loadAllAssignedImages();
      document.getElementById('play')!.click();
      dual.loadAllAssignedImages();
      await flushMicrotasks();
      expect(diffOrder[0]).toBe('s0.png');
      const idxB5 = diffOrder.indexOf('b5.png');
      const idxS5 = diffOrder.indexOf('s5.png');
      const idxS1 = diffOrder.indexOf('s1.png');
      expect(idxB5).toBeGreaterThan(0);
      expect(idxS5).toBeGreaterThan(0);
      expect(idxB5).toBeLessThan(idxS1);
      expect(idxS5).toBeLessThan(idxS1);
    } finally {
      dual.cleanup();
    }

    // B) Sync decode() throw does not wedge the queue; next frame decodes cleanly.
    const throwFrames = Array.from({ length: 4 }, (_, i) => ({ frameIndex: i, path: `/tmp/out/t${i}.png`, region: null }));
    const throwing = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames: throwFrames }]));
    try {
      let threw = false;
      const proto = Object.getPrototypeOf(throwing.images[0]!);
      const orig = proto.decode;
      proto.decode = function (this: { _src: string | null }) {
        if (this._src === 't0.png' && !threw) { threw = true; throw new Error('boom'); }
        return orig.call(this);
      };
      throwing.loadAllAssignedImages();
      document.getElementById('play')!.click();
      throwing.loadAllAssignedImages();
      await flushMicrotasks();
      expect(threw).toBe(true);
      expect(throwing.images.some(img => img._src === 't1.png' && img.decodeCalls > 0)).toBe(true);
    } finally {
      throwing.cleanup();
    }

    // C) Opening pre-decode timeout (1500 ms) falls back to starting audio instead of hanging forever.
    vi.useFakeTimers();
    try {
      const stalledFrames = Array.from({ length: 4 }, (_, i) => ({ frameIndex: i, path: `/tmp/out/w${i}.png`, region: null }));
      const stalled = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', audioPath: '/tmp/out/a.wav', frames: stalledFrames }]));
      try {
        const proto = Object.getPrototypeOf(stalled.images[0]!);
        const pending: Array<() => void> = [];
        proto.decode = () => new Promise<void>(resolve => pending.push(resolve));
        stalled.loadAllAssignedImages();
        document.getElementById('play')!.click();
        expect(stalled.audio.play).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1500);
        expect(stalled.audio.play).toHaveBeenCalledTimes(1);
        expect(pending).toHaveLength(2);
        pending[0]!(); // late completion cannot release the second frame's slot
        await flushMicrotasks();
        expect(pending).toHaveLength(2);
        pending[1]!();
        await flushMicrotasks();
        expect(pending).toHaveLength(3);
      } finally {
        stalled.cleanup();
      }
    } finally {
      vi.useRealTimers();
    }

    // D) REPEAT_RETAIN_CAP (64) bounds retained repeating decoded images while playing.
    const capFrames = Array.from({ length: 180 }, (_, i) => ({
      frameIndex: i, path: `/tmp/out/c${i < 90 ? i : i - 90}.png`, region: null,
    }));
    const capped = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames: capFrames }]));
    try {
      capped.loadAllAssignedImages();
      document.getElementById('play')!.click();
      for (let step = 1; step <= 85; step++) {
        capped.loadAllAssignedImages();
        await flushMicrotasks(20);
        capped.stepRaf(1000 / 24 + 1);
      }
      // 64 retained repeats + 14 sliding window (KEEP_BEHIND 1 + current 1 + WARM_AHEAD 12) = 78 max.
      expect(capped.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(78);
      document.getElementById('play')!.click(); // stop -> immediately shrinks to PAUSED_RADIUS (2)
      expect(capped.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(5);
    } finally {
      capped.cleanup();
    }
  });

  it('releases a stalled idle decode on seek and ignores its late completion', async () => {
    vi.useFakeTimers();
    const frames = Array.from({ length: 35 }, (_, frameIndex) => ({
      frameIndex, path: '/tmp/out/seek' + frameIndex + '.png', region: null,
    }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', audioPath: '/tmp/out/a.wav', frames }]));
    try {
      const pending: Array<() => void> = [];
      for (const image of player.images) image.decode = () => new Promise<void>(resolve => pending.push(resolve));
      player.loadAllAssignedImages();
      await vi.advanceTimersByTimeAsync(5);
      expect(pending).toHaveLength(1);
      const seek = document.getElementById('seek') as HTMLInputElement;
      seek.value = '20';
      seek.dispatchEvent(new Event('change'));
      document.getElementById('play')!.click();
      player.loadAllAssignedImages();
      expect(pending).toHaveLength(2);
      pending[0]!();
      await flushMicrotasks();
      expect(pending).toHaveLength(2);
      for (let i = 1; i <= 12; i++) {
        pending[i]!();
        await flushMicrotasks();
      }
      expect(player.audio.play).toHaveBeenCalledTimes(1);
    } finally {
      player.cleanup();
      vi.useRealTimers();
    }
  });

  it('retains asynchronously loaded idle frames when Image.decode is unavailable', async () => {
    vi.useFakeTimers();
    const frames = Array.from({ length: 5 }, (_, frameIndex) => ({
      frameIndex, path: '/tmp/out/load' + frameIndex + '.png', region: null,
    }));
    const player = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames }]));
    try {
      for (const image of player.images) Object.defineProperty(image, 'decode', { value: undefined });
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(1);
        player.loadAllAssignedImages();
      }
      expect(player.images.filter(image => image.complete)).toHaveLength(5);
    } finally {
      player.cleanup();
      vi.useRealTimers();
    }
  });

  it('idly pre-warms short comparisons without blocking mount, retains them on natural end for zero-decode replay, and releases on explicit pause', async () => {
    vi.useFakeTimers();
    try {
      const frames = Array.from({ length: 12 }, (_, i) => ({
        frameIndex: i, path: `/tmp/out/iw${i}.png`, region: null,
      }));
      const player = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', frames }]));
      try {
        // Synchronous mount stays bounded to PAUSED_RADIUS (2).
        expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(5);
        // Idle timer warms one image at a time without blocking UI.
        for (let i = 0; i < 16; i++) {
          await vi.advanceTimersByTimeAsync(1);
          player.loadAllAssignedImages();
          await flushMicrotasks(8);
        }
        expect(player.images.filter(img => img._src !== null && img.decodeCalls > 0).length).toBe(12);
        const play = document.getElementById('play') as HTMLButtonElement;
        for (const img of player.images) img.decodeCalls = 0;

        // Play to natural end: zero additional decodes, frames retained for replay.
        play.click();
        for (let step = 1; step <= 12; step++) player.stepRaf(1000 / 24 + 1);
        expect(play.textContent).toBe('播放');
        expect(player.images.reduce((sum, img) => sum + img.decodeCalls, 0)).toBe(0);
        expect(player.images.filter(img => img._src !== null).length).toBe(12);

        // Replay also does zero decodes.
        play.click();
        for (let step = 1; step <= 4; step++) player.stepRaf(1000 / 24 + 1);
        expect(player.images.reduce((sum, img) => sum + img.decodeCalls, 0)).toBe(0);

        // Explicit pause releases back down to PAUSED_RADIUS (2).
        play.click();
        expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(5);
        // Idle pre-warm stays paused after explicit Pause even when timers advance.
        await vi.advanceTimersByTimeAsync(50);
        expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(5);
      } finally {
        player.cleanup();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands off an in-flight idle decode to active playback, ignores explicit-pause rewarm, and survives broken or throwing idle images', async () => {
    vi.useFakeTimers();
    try {
      const frames = Array.from({ length: 6 }, (_, i) => ({
        frameIndex: i, path: `/tmp/out/ih${i}.png`, region: null,
      }));
      const player = mountPlayer(comparisonHtml('/tmp/out', 24, [{ label: '原版', audioPath: '/tmp/out/a.wav', frames }]));
      try {
        const pending = new Map<string, () => void>();
        let threwOnce = false;
        const proto = Object.getPrototypeOf(player.images[0]!);
        const origDecode = proto.decode;
        proto.decode = function (this: { _src: string | null }) {
          const src = this._src ?? '';
          if (src === 'ih0.png' && !threwOnce) {
            threwOnce = true;
            throw new Error('sync idle fail');
          }
          if (src === 'ih1.png') {
            return new Promise<void>(resolve => { pending.set(src, resolve); });
          }
          return origDecode.call(this);
        };
        player.loadAllAssignedImages();
        // Trigger idle pre-warm: ih0 throws synchronously (must not leak in idlePrewarmed),
        // then ih1 holds the single decode slot.
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks(8);
        expect(threwOnce).toBe(true);
        expect(pending.has('ih1.png')).toBe(true);

        // User clicks Play while ih1 is still decoding on idle -> Play waits for ih1,
        // and completing ih1 immediately hands the slot back to playback & starts audio.
        const play = document.getElementById('play') as HTMLButtonElement;
        play.click();
        player.loadAllAssignedImages();
        expect(player.audio.play).not.toHaveBeenCalled();
        pending.get('ih1.png')!();
        await waitMicrotasks(() => (player.audio.play as ReturnType<typeof vi.fn>).mock.calls.length === 1);
        expect(player.audio.play).toHaveBeenCalledTimes(1);
        expect(player.images.some(img => img._src === 'ih2.png' && img.decodeCalls > 0)).toBe(true);

        // Explicit pause clears ih0 (never leaked from sync throw) and stays paused.
        play.click();
        await vi.advanceTimersByTimeAsync(200);
        expect(player.images.filter(img => img._src !== null).length).toBeLessThanOrEqual(5);
      } finally {
        player.cleanup();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each(['already-ready', 'buffered-before-drag', 'buffered-before-step'] as const)('separates four-lane current-generation decode, canvas submission and selected audio buffer readiness, preserving final drag (%s)', async scenario => {
  const frames = (lane: number) => Array.from({ length: 15 }, (_, index) => ({
    frameIndex: 114 + index, path: '/tmp/out/f' + lane + '-' + index + '.png', region: null,
  }));
  const player = mountPlayer(comparisonHtml('/tmp/out', 24, Array.from({ length: 4 }, (_, index) => ({
    label: '版本' + index, frames: frames(index), audioPath: '/tmp/out/a' + index + '.wav',
  }))));
  try {
    let bufferedEnd = 0;
    Object.defineProperty(player.audio, 'duration', { get: () => 15 / 24, configurable: true });
    Object.defineProperty(player.audio, 'buffered', { get: () => ({
      length: bufferedEnd > 0 ? 1 : 0, start: () => 0, end: () => bufferedEnd,
    }), configurable: true });
    player.loadAllAssignedImages();
    expect(player.readMetricsText()).toContain('首次共同可播 —');
    expect(player.readMetricsText()).toContain('当前各版画布提交 4/4');
    const play = document.getElementById('play') as HTMLButtonElement;
    play.click();
    player.loadAllAssignedImages();
    player.audio.triggerMetadata();
    await waitMicrotasks(() => (player.audio.play as ReturnType<typeof vi.fn>).mock.calls.length === 1, 500);
    expect(player.audio.play).toHaveBeenCalledTimes(1);
    player.audio.resolvePlay();
    await flushMicrotasks();
    expect(player.readMetricsText()).toContain('明确解码 48/48');
    expect(player.readMetricsText()).toContain('同期声缓冲未齐');
    expect(player.readMetricsText()).toContain('首次共同可播 —');
    player.audio._readyState = 3;
    bufferedEnd = .2;
    player.audio.dispatchEvent(new Event('progress'));
    expect(player.readMetricsText()).toContain('同期声缓冲未齐');
    expect(player.readMetricsText()).toContain('首次共同可播 —');
    expect(player.readMetricsText()).toContain('非物理显示或听感证明');
    bufferedEnd = .5;
    if (scenario === 'already-ready') {
      player.audio.dispatchEvent(new Event('progress'));
      expect(player.readMetricsText()).toContain('共同可播（缓冲 500 ms）');
      expect(player.readMetricsText()).toContain('首次共同可播 F114');
    }
    // Otherwise the buffer arrives immediately before the user's move, with no
    // progress dispatch or metrics read yet. stop() must not capture obsolete readiness.

    if (scenario === 'buffered-before-step') {
      (document.getElementById('next') as HTMLButtonElement).click();
      expect(document.getElementById('frame')?.textContent).toBe('F115');
      expect(player.readMetricsText()).not.toContain('首次共同可播 F114');
      return;
    }
    const seek = document.getElementById('seek') as HTMLInputElement;
    seek.value = '5'; seek.dispatchEvent(new Event('input'));
    seek.value = '9'; seek.dispatchEvent(new Event('input'));
    expect(player.readMetricsText()).toContain('等待最终拖动');
    player.audio.dispatchEvent(new Event('progress'));
    if (scenario === 'buffered-before-drag') expect(player.readMetricsText()).toContain('首次共同可播 —');
    seek.value = '12'; seek.dispatchEvent(new Event('change'));
    player.stepRaf(16);
    expect(document.getElementById('frame')?.textContent).toBe('F126');
    expect(player.readMetricsText()).not.toContain('客户端 F114');
    expect(player.readMetricsText()).toContain(scenario === 'already-ready' ? '首次共同可播 F114' : '首次共同可播 —');
    expect(player.readMetricsText()).not.toContain('共同可播（缓冲 500 ms）');
    // Seeking releases or reassigns obsolete readers. A fresh event cannot
    // establish ready status for the old frozen frame.
    player.audio.dispatchEvent(new Event('progress'));
    expect(document.getElementById('frame')?.textContent).toBe('F126');
    if (scenario === 'buffered-before-drag') expect(player.readMetricsText()).not.toContain('首次共同可播 F114');
  } finally { player.cleanup(); }
});

it('requires the expanded target-local tail beyond 12 frames before starting synchronized sound', async () => {
  const lanes = ['a', 'b'].map(label => ({ label, audioPath: '/tmp/out/' + label + '.wav',
    frames: Array.from({ length: 15 }, (_, i) => ({ frameIndex: 86 + i,
      path: '/tmp/out/' + (label === 'b' && i === 14 ? 'required-tail.png' : label + '-same.png'), region: null })) }));
  const player = mountPlayer(comparisonHtml('/tmp/out', 24, lanes, undefined, { endFrame: 119, targetLocal: true }));
  try {
    let releaseTail: (() => void) | undefined;
    const proto = Object.getPrototypeOf(player.images[0]!);
    proto.decode = function(this: { _src: string }) {
      return this._src === 'required-tail.png' ? new Promise<void>(resolve => { releaseTail = resolve; }) : Promise.resolve();
    };
    player.loadAllAssignedImages();
    document.getElementById('play')!.click();
    for (let turn = 0; turn < 20 && !releaseTail; turn++) { player.loadAllAssignedImages(); await flushMicrotasks(); }
    expect(releaseTail).toBeDefined();
    expect(player.audio.play).not.toHaveBeenCalled();
    releaseTail!();
    await waitMicrotasks(() => vi.mocked(player.audio.play).mock.calls.length > 0);
    expect(player.audio.play).toHaveBeenCalledTimes(1);
  } finally { player.deliverTail(null); player.cleanup(); }
});

it('ties actual canvas submissions and native media crossing samples to the same beat observation without manufacturing physical evidence', async () => {
  const lanes = ['准点', '提前'].map((label, lane) => ({ label, audioPath: '/tmp/out/lane' + lane + '.wav',
    frames: Array.from({ length: 12 }, (_, i) => ({ frameIndex: 86 + i, path: '/tmp/out/' + lane + '-same.png', region: null })) }));
  const diagnostic = { jobId: 'fixed-observation', targetFrame: 89,
    main: { targetReadableMs: 230, openingPicturesReadableMs: 500, openingSoundReadyMs: 700 },
    lanes: [{ candidateId: 'correct', sound: 'scheduled' as const, onsetOffsetMs: 375, tailEndOffsetMs: 495 },
      { candidateId: 'early', sound: 'scheduled' as const, onsetOffsetMs: 250, tailEndOffsetMs: 370 }] };
  const player = mountPlayer(comparisonHtml('/tmp/out', 24, lanes, undefined, { endFrame: 119, targetLocal: true }, undefined, diagnostic));
  try {
    player.loadAllAssignedImages();
    expect(document.getElementById('playback-metrics-body')?.dataset.observationJob).toBe('fixed-observation');
    const reviewState = () => document.querySelector('#playback-metrics > summary')!.textContent;
    expect(reviewState()).toContain('目标 F89 待提交');
    expect(reviewState()).toContain('短窗待核对');
    expect(reviewState()).toContain('原速播放待证');
    expect(reviewState()).toContain('未记录导演认可');
    const before = player.readMetricsText();
    expect(before).toContain('目标 PNG 齐 230 ms · 节拍画格齐 500 ms · 节拍同期声准备 700 ms');
    expect(before).toContain('本页目标共同画布 F89 —');
    expect(before).toContain('准点 计划响点 375 ms · 媒体前进 — · 响点穿越 —');
    document.getElementById('play')!.click();
    player.audio.triggerMetadata();
    for(let turn=0; turn<20 && !vi.mocked(player.audio.play).mock.calls.length; turn++) {
      player.loadAllAssignedImages(); await flushMicrotasks();
    }
    player.audio.resolvePlay(); await flushMicrotasks();
    expect(reviewState()).toContain('原速播放待证'); // play() acceptance is not a traversal.
    expect(player.readMetricsText()).toContain('响点穿越 —'); // play() acceptance is not a traversal.
    Object.defineProperty(player.audio, 'duration', { value: 0.5 });
    Object.defineProperty(player.audio, 'buffered', { value: { length: 1, start: () => 0, end: () => 0.5 } });
    player.audio._readyState=3;
    player.audio.dispatchEvent(new Event('progress'));
    expect(reviewState()).toContain('短窗可播');
    expect(reviewState()).toContain('原速播放待证');
    for(let i=1;i<=9;i++) {
      player.audio._currentTime=i/24;
      player.stepRaf(1000/24+0.001);
    }
    expect(reviewState()).toContain('目标 F89 已提交画布');
    expect(reviewState()).toContain('准点 · 原速画声已推进');
    expect(reviewState()).toContain('未记录导演认可');
    let report=player.readMetricsText();
    expect(report).toMatch(/本页目标共同画布 F89 \d+ ms/);
    expect(report).toMatch(/准点 计划响点 375 ms · 媒体前进 \d+ ms · 响点穿越 \d+ ms（媒体 333–375 ms）/);
    expect(report).toContain('提前 计划响点 250 ms · 媒体前进 — · 响点穿越 —');
    expect(report).toContain('与本页计时不相加');
    expect(report).toContain('未核验具体波形、物理呈现或听感');
    const observed=JSON.parse(document.getElementById('playback-metrics-body')!.dataset.observationClientTiming!);
    expect(observed).toMatchObject({ jobId: diagnostic.jobId, basis: 'player-page-performance-now',
      physicalDisplay: 'unknown', physicalHearing: 'unknown', targetFrame: 89, targetPairDrawMs: expect.any(Number),
      lanes: [{ candidateId: 'correct', beatCrossed: { atMs: expect.any(Number) }, tailCrossed: null },
        { candidateId: 'early', beatCrossed: null, tailCrossed: null }] });
    player.audio._currentTime=0.499;player.stepRaf(124);
    expect(player.readMetricsText()).toMatch(/尾音边界穿越 \d+ ms（媒体 375–499 ms）/);
    // Jumping the unplayed lane past its anchor must not report a crossing.
    const listen=document.getElementById('listen') as HTMLSelectElement;
    listen.value='1';listen.dispatchEvent(new Event('change'));
    expect(reviewState()).toContain('提前 · 原速播放待证');
    expect(reviewState()).not.toContain('准点 · 原速画声已推进');
    player.audio.triggerMetadata();
    await flushMicrotasks();player.audio.resolvePlay();await flushMicrotasks();
    player.audio._currentTime=0.45;
    player.stepRaf(42);
    report=player.readMetricsText();
    expect(report).toMatch(/提前 计划响点 250 ms · 媒体前进 (?:—|\d+ ms) · 响点穿越 —/);
    const readDiagnostic=()=>JSON.parse(document.getElementById('playback-metrics-body')!.dataset.observationClientTiming!);
    const switched=readDiagnostic();
    expect(switched.firstMediaPlayOrigin).toMatchObject({ candidateId: 'correct', runNumber: 1 });
    expect(switched.firstJointReadyOrigin).toMatchObject({ candidateId: 'correct', runNumber: 1 });
    expect(switched.previousRun).toMatchObject({ number: 1, endReason: 'candidate', lanes: [
      { candidateId: 'correct', jointReady: { atMs: expect.any(Number) }, playAcknowledgedMs: expect.any(Number), beatCrossed: { atMs: expect.any(Number) } },
      { candidateId: 'early', playAcknowledgedMs: null, beatCrossed: null },
    ]});
    expect(switched.lanes[1].playAcknowledgedMs).toEqual(expect.any(Number));
    expect(report).toContain('本页首次起播归属 准点 / 第 1 段播放');
    // Pausing, moving, and changing rate must not combine disconnected segments.
    const play=document.getElementById('play')!;
    play.click();
    const seek=document.getElementById('seek') as HTMLInputElement;
    seek.value='2';seek.dispatchEvent(new Event('change'));
    const speed=document.getElementById('speed') as HTMLSelectElement;
    speed.value='.5';speed.dispatchEvent(new Event('change'));
    const prepared=readDiagnostic();
    expect(prepared.currentRun).toMatchObject({ started: false, rate: 0.5 });
    expect(prepared.previousRun).toMatchObject({ number: switched.currentRun.number, endReason: 'pause' });
    expect(prepared.lanes).toMatchObject([{displayedCount:0,beatCrossed:null},{displayedCount:0,beatCrossed:null}]);
    play.click();await flushMicrotasks();player.audio.resolvePlay();await flushMicrotasks();
    player.audio._currentTime=0.35;player.stepRaf(100);
    const resumed=readDiagnostic();
    expect(resumed.currentRun).toMatchObject({ started:true,rate:0.5 });
    expect(resumed.currentRun.number).not.toBe(switched.currentRun.number);
    expect(resumed.lanes).toMatchObject([{beatCrossed:null,tailCrossed:null},{beatCrossed:null,tailCrossed:null}]);
    expect(resumed.previousRun.number).toBe(switched.currentRun.number);
    expect(reviewState()).toContain('原速播放待证');
    player.deliverTail(null);
    expect(reviewState()).toContain('观察已失效');
    expect(reviewState()).not.toContain('原速画声已推进');
  } finally { player.deliverTail(null); player.cleanup(); }
});

it('archives a failed mid-window beat run and does not combine it with an audio retry', async () => {
  const frames=Array.from({ length:12 },(_,i)=>({ frameIndex:86+i,path:'/tmp/out/beat'+i+'.png',region:null }));
  const diagnostic={ jobId:'audio-retry',targetFrame:89,main:{},lanes:[
    {candidateId:'one',sound:'scheduled' as const,onsetOffsetMs:125,tailEndOffsetMs:167},
  ]};
  const player=mountPlayer(comparisonHtml('/tmp/out',24,[{label:'候选',audioPath:'/tmp/out/a.wav',frames}],undefined,undefined,undefined,diagnostic));
  try {
    const play=document.getElementById('play')!;
    const read=()=>{player.readMetricsText();return JSON.parse(document.getElementById('playback-metrics-body')!.dataset.observationClientTiming!);};
    player.loadAllAssignedImages();
    play.click();player.audio.triggerMetadata();
    await waitMicrotasks(()=>{player.loadAllAssignedImages();return vi.mocked(player.audio.play).mock.calls.length===1;});
    expect(player.audio.play).toHaveBeenCalledTimes(1);
    player.audio.resolvePlay();await flushMicrotasks();
    player.audio._currentTime=1/24;player.stepRaf(1000/24+1);
    player.audio._currentTime=5/24;player.stepRaf(4000/24+1);
    const failedFrame=document.getElementById('frame')!.textContent;
    expect(failedFrame).toBe('F91');
    const prior=read();
    expect(prior.lanes[0]).toMatchObject({displayedCount:expect.any(Number),skippedCount:expect.any(Number),
      beatCrossed:{atMs:expect.any(Number)},tailCrossed:{atMs:expect.any(Number)},playAcknowledgedMs:expect.any(Number)});
    expect(prior.lanes[0].displayedCount).toBeGreaterThan(1);
    expect(prior.lanes[0].skippedCount).toBeGreaterThan(0);
    player.audio._error={code:4} as MediaError;
    player.audio.dispatchEvent(new Event('error'));
    expect(document.getElementById('audio-status')!.textContent).toContain('同期声无法播放');
    const failure=read();
    expect(failure.previousRun).toMatchObject({number:prior.currentRun.number,endReason:'audio-failed',failed:true});
    expect(failure.previousRun.lanes[0]).toMatchObject({beatCrossed:prior.lanes[0].beatCrossed,tailCrossed:prior.lanes[0].tailCrossed,displayedCount:prior.lanes[0].displayedCount,skippedCount:prior.lanes[0].skippedCount,playAcknowledgedMs:prior.lanes[0].playAcknowledgedMs});
    expect(failure.currentRun).toMatchObject({started:false});
    expect(failure.lanes[0]).toMatchObject({displayedCount:0,skippedCount:0,beatCrossed:null,tailCrossed:null,playAcknowledgedMs:null});
    play.click();player.audio.triggerMetadata();
    await waitMicrotasks(()=>{player.loadAllAssignedImages();return vi.mocked(player.audio.play).mock.calls.length===2;});
    expect(player.audio.play).toHaveBeenCalledTimes(2);
    expect(read().lanes[0].playAcknowledgedMs).toBeNull();
    player.audio.resolvePlay();await flushMicrotasks();
    expect(document.getElementById('frame')!.textContent).toBe(failedFrame);
    const retry=read();
    expect(retry.currentRun.number).not.toBe(prior.currentRun.number);
    expect(retry.previousRun).toEqual(failure.previousRun);
    expect(retry.lanes[0]).toMatchObject({displayedCount:1,skippedCount:0,beatCrossed:null,tailCrossed:null,playAcknowledgedMs:expect.any(Number)});
    expect(retry.lanes[0].playAcknowledgedMs).toBeGreaterThan(prior.lanes[0].playAcknowledgedMs);
  } finally {player.cleanup();}
});

it.each(['step','seek-input','seek-change','candidate-roundtrip','rate-roundtrip','direction-roundtrip','resume'] as const)(
  'keeps immediate paused picture evidence distinct from later %s and retains detailed history', async action => {
  const frames=Array.from({ length: 4 }, (_, i) => ({frameIndex:20+i,path:'/tmp/out/silent'+i+'.png',region:null}));
  const diagnostic={jobId:'silent-review',targetFrame:20,main:{},lanes:[{candidateId:'original',sound:'silent' as const}]};
  const player=mountPlayer(comparisonHtml('/tmp/out',24,[{label:'原版',frames}],undefined,{endFrame:30,targetLocal:true},undefined,diagnostic));
  try {
    const review=()=>document.querySelector('#playback-metrics > summary')!.textContent;
    const play=document.getElementById('play')!;
    player.loadAllAssignedImages();
    expect(review()).toContain('目标 F20 已提交画布');
    play.click();
    for(let turn=0;turn<10;turn++){player.loadAllAssignedImages();await flushMicrotasks();}
    expect(player.audio.play).not.toHaveBeenCalled();
    expect(review()).toContain('短窗仅画面');
    expect(review()).toContain('原速播放待证');
    player.stepRaf(1000/24+1);
    expect(review()).toContain('原速画面已推进（计划静音）');
    expect(review()).not.toContain('原速画声已推进');
    play.click();
    expect(review()).toContain('原速画面已推进（计划静音）（上段）');
    expect(review()).toContain('未记录导演认可');
    const read=()=>{player.readMetricsText();return JSON.parse(document.getElementById('playback-metrics-body')!.dataset.observationClientTiming!);};
    const paused=read();
    expect(paused.previousRun).toMatchObject({endReason:'pause', allDisplayed:2});
    const change=(id:string,value:string,event='change')=>{
      const control=document.getElementById(id) as HTMLInputElement|HTMLSelectElement;
      control.value=value;control.dispatchEvent(new Event(event));
    };
    if(action==='step')document.getElementById('next')!.click();
    else if(action==='seek-input')change('seek','2','input');
    else if(action==='seek-change')change('seek','2');
    else if(action==='candidate-roundtrip'){change('listen','mute');change('listen','0');}
    else if(action==='rate-roundtrip'){change('speed','.5');change('speed','1');}
    else if(action==='direction-roundtrip'){change('direction','reverse');change('direction','forward');}
    else if(action==='resume')play.click();
    expect(review()).toContain('原速播放待证');
    expect(review()).not.toContain('（上段）');
    expect(read().previousRun).toEqual(paused.previousRun);
  } finally { player.deliverTail(null); player.cleanup(); }
});
