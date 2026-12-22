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

function mountPlayer(html: string, options?: { withTail?: boolean }) {
  let tailHandler: ((update: unknown) => void) | undefined;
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
    readMetricsText,
    deliverTail: (update: unknown) => tailHandler?.(update),
    cleanup,
  };
}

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
      expect(player.readMetricsText()).toContain('自打开页：首画面 100 ms · 首声 — · 尾段备齐 — · 重播 — · 已备 12/12 帧');

      const play = document.getElementById('play') as HTMLButtonElement;
      document.getElementById('play-opening')!.click();
      expect(player.audio.getAttribute('src')).toBe('opening.wav');
      player.audio.triggerMetadata();
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('首声 100 ms');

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
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('首声 100 ms');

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
      expect(player.readMetricsText()).toContain('实显 120 帧 · 跳 0 帧 · 停顿 0 次');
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
      player.audio.dispatchEvent(new Event('error'));
      player.stepRaf(1300);
      play.click();
      player.audio.resolvePlay();
      await Promise.resolve();
      expect(player.readMetricsText()).toContain('首声 1400 ms · 尾段备齐 0 ms · 重播 —');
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
      expect(five.readMetricsText()).toContain('实显 3 帧 · 跳 2 帧');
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
      expect(text).toContain('实显 5 帧 · 跳 0 帧');
      expect(text).toContain('上轮 实显 3 帧 · 跳 2 帧');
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
      failReplay.audio.resolvePlay();
      await Promise.resolve();
      failReplay.stepRaf(100); // ends at F1 (2 displayed / 0 skipped)
      const originalPlay = failReplay.audio.play;
      failReplay.audio.play = vi.fn(() => Promise.reject(new Error('decode failed')));
      play.click(); // replay fails!
      await Promise.resolve();
      await Promise.resolve();
      expect(failReplay.readMetricsText()).toContain('重播 —');
      // Retry succeeds -> pass 1 stats stay preserved in 上轮.
      failReplay.audio.play = originalPlay;
      play.click();
      failReplay.audio.resolvePlay();
      await Promise.resolve();
      expect(failReplay.readMetricsText()).toContain('上轮 实显 2 帧 · 跳 0 帧');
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
      expect(wrapped).toContain('实显 1 帧 · 跳 0 帧');
      expect(wrapped).toContain('上轮 实显 2 帧 · 跳 0 帧');
      looped.stepRaf(85);
      expect(looped.readMetricsText()).toContain('实显 1 帧 · 跳 0 帧 · 上轮 实显 1 帧 · 跳 1 帧');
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
      expect(text).toContain('实显 4 帧 · 跳 1 帧');
      expect(text).toContain('未解 1 帧');
      expect(text).toContain('双版同显 3 帧');
      expect(text).toContain('原版 已备 2/6 实显 4/未解 1/跳 1');
      expect(text).toContain('候选 已备 2/6 实显 3/未解 2/跳 1');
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
      play.click(); // eagerly warms bounded window while audio metadata is pending!
      const assignedOnPlay = player.images.filter(img => img._src !== null).length;
      expect(assignedOnPlay).toBeGreaterThan(5);
      expect(assignedOnPlay).toBeLessThanOrEqual(20);
      expect(player.images.filter(img => img.decodeCalls > 0).length).toBeGreaterThan(5);
      // play.click() does not redraw the already-painted F0 on either lane,
      // and a background onload must not trigger a redundant redraw either.
      const afterStartDraws = player.drawImage.mock.calls.length;
      expect(afterStartDraws).toBe(drawsBefore);
      expect(drawsBefore).toBe(2);
      const prefetched = player.images.find(img => img._src === 'f6.png');
      expect(prefetched).toBeDefined();
      prefetched!.complete = true;
      prefetched!.naturalWidth = 4;
      prefetched!.naturalHeight = 4;
      prefetched!.onload?.();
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
});
