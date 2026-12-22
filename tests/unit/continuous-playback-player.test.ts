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

function mountPlayer(html: string) {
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
  vi.stubGlobal('rehearsalPlayback', {
    onTail: (handler: (update: unknown) => void) => {
      tailHandler = handler;
    },
  });

  const images: Array<{
    complete: boolean;
    naturalWidth: number;
    naturalHeight: number;
    _src: string | null;
    onload: (() => void) | null;
    onerror: (() => void) | null;
    set src(value: string);
    get src(): string;
    hasAttribute: (name: string) => boolean;
    removeAttribute: (name: string) => void;
  }> = [];

  class FakeImage {
    complete = false;
    naturalWidth = 0;
    naturalHeight = 0;
    _src: string | null = null;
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

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
    drawImage: vi.fn(),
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
    currentTimeWrites,
    loadAllAssignedImages,
    stepRaf,
    readMetricsText,
    deliverTail: (update: unknown) => tailHandler?.(update),
    cleanup,
  };
}

describe('comparisonHtml playback continuity and isolation', () => {
  it('waits for loadedmetadata before seeking new audio, reuses full WAV on replay, keeps opening frames loaded, and exposes metrics in DOM without globals', async () => {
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
      play.click();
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

      // Advance past opening frame 12 -> switch to full.wav and wait for metadata before seeking to 12/24.
      player.audio._currentTime = 0.5;
      player.stepRaf(500);
      expect(player.audio.getAttribute('src')).toBe('full.wav');
      expect(player.currentTimeWrites.some(w => w.src === 'full.wav' && w.readyState === 0)).toBe(false);
      player.audio.triggerMetadata();
      expect(player.currentTimeWrites).toContainEqual({ readyState: 1, src: 'full.wav', value: 12 / 24 });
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
      const playCallsBeforeSeek = (player.audio.play as ReturnType<typeof vi.fn>).mock.calls.length;
      seek.value = '1';
      seek.dispatchEvent(new Event('change'));
      expect(player.audio.onloadedmetadata).not.toBe(staleMetadata);
      staleMetadata?.call(player.audio, new Event('loadedmetadata'));
      expect((player.audio.play as ReturnType<typeof vi.fn>).mock.calls.length).toBe(playCallsBeforeSeek);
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
});
