import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { Window, type HTMLInputElement, type HTMLSelectElement, type HTMLAudioElement, type HTMLImageElement } from 'happy-dom';
import { expect, it, vi } from 'vitest';
import { parseRehearsalPlaybackTail, type RehearsalPlaybackTail } from '../../src/shared/rehearsal-playback';
import { writeContinuousComparison } from '../../src/main/ipc/desktop-automation-continuous-observation';

async function withComparisonPlayer(test: (player: {
  view: Window; seek: HTMLInputElement; loop: HTMLInputElement; listen: HTMLSelectElement; audio: HTMLAudioElement;
  play: () => void; toggleFull: () => void; frame: () => string; status: () => string; playLabel: () => string;
  queuedCount: () => number; advance: (ms: number) => void;
  receiveTail: (update: RehearsalPlaybackTail | null) => void;
  decodeBoundary: (count?: number, error?: boolean) => void;
  overlayDraws: { source: string | null; alpha: number }[];
  differenceDraws: { source: string | null; operation: string }[];
}) => void | Promise<void>, pictured = false, opening = false, silentOpening = false, follow = false, openingError = false) {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-comparison-player-'));
  const view = new Window();
  try {
    const frames = (prefix: string) => Array.from({ length: 8 }, (_, offset) => ({
      frameIndex: 20 + offset, region: null,
      path: pictured && !(prefix === 'candidate' && offset === 1) ? path.join(directory, prefix + '-' + offset + '.png') : null,
    }));
    const file = await writeContinuousComparison(directory, 24, [
      { label: '原版', frames: frames('original') },
      { label: '候选', frames: frames('candidate'), audioPath: silentOpening ? undefined : path.join(directory, 'audition.wav'),
        ...(openingError && { audioError: '开头选中的同期声已失效' }),
        ...(pictured && { alignment: { alignedFrames: [{ frameIndex: 23, timeMs: 958, deltaMs: 125 }], unmatchedReference: [], unmatchedCandidate: [] } }) },
      { label: '第二候选', follow, frames: frames('alternate'), audioPath: silentOpening ? undefined : path.join(directory, 'alternate.wav') },
    ], () => undefined, undefined, undefined, opening ? { endFrame: 29 } : undefined);
    const html = await readFile(file, 'utf8');
    const doc = view.document;
    const queued = new Map<NodeJS.Immediate, (now: number) => void>();
    vi.spyOn(view, 'requestAnimationFrame').mockImplementation(callback => {
      const token = {} as NodeJS.Immediate;
      queued.set(token, callback);
      return token;
    });
    vi.spyOn(view, 'cancelAnimationFrame').mockImplementation(id => { queued.delete(id); });
    vi.spyOn(view.HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(view.HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    const overlayDraws: { source: string | null; alpha: number }[] = [];
    const differenceDraws: { source: string | null; operation: string }[] = [];
    if (pictured) {
      Object.defineProperties(view.HTMLImageElement.prototype, {
        complete: { configurable: true, get(this: HTMLImageElement) { return this.hasAttribute('src'); } },
        naturalWidth: { configurable: true, get(this: HTMLImageElement) { return this.getAttribute('src') === 'candidate-2.png' ? 640 : 1280; } },
        naturalHeight: { configurable: true, get: () => 720 },
      });
      const makeContext = (overlay: boolean) => ({
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        clearRect() {},
        fillRect() {},
        drawImage(this: { globalAlpha: number; globalCompositeOperation: string }, image: HTMLImageElement) {
          if (!overlay) return;
          if (this.globalCompositeOperation === 'difference') differenceDraws.push({
            source: image.getAttribute('src'), operation: this.globalCompositeOperation,
          });
          else overlayDraws.push({ source: image.getAttribute('src'), alpha: this.globalAlpha });
        },
      });
      const overlayContext = makeContext(true), laneContext = makeContext(false);
      vi.spyOn(view.HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: { id: string }) {
        return (this.id === 'overlay-picture' ? overlayContext : laneContext) as never;
      });
    }
    doc.body.innerHTML = html.replace(/<script>[\s\S]*?<\/script>/u, '');
    let now = 0;
    let handler: ((update: RehearsalPlaybackTail | null) => void) | undefined;
    const pendingImages: HTMLImageElement[] = [];
    const readyImages = new WeakSet<HTMLImageElement>();
    function PlaybackImage() {
      // No default decoder/network event races with the explicitly released
      // image loads in this test; keep standard Image state and callbacks.
      const image: HTMLImageElement = {
        src: '', onload: null, onerror: null,
        get complete() { return readyImages.has(image); },
        get naturalWidth() { return image.complete ? 128 : 0; },
        get naturalHeight() { return image.complete ? 72 : 0; },
        getAttribute(name: string) { return name === 'src' ? image.src || null : null; },
        hasAttribute(name: string) { return name === 'src' && !!image.src; },
        removeAttribute(name: string) { if (name === 'src') { image.src = ''; readyImages.delete(image); } },
      } as unknown as HTMLImageElement;
      pendingImages.push(image);
      return image;
    }
    if (opening) vi.spyOn(view.HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} } as never);
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/u)![1]!, {
      ...(opening && { rehearsalPlayback: { onTail(receive: (update: RehearsalPlaybackTail | null) => void) { handler = receive; } } }),
      document: doc, Image: opening ? PlaybackImage : view.Image, performance: { now: () => now },
      requestAnimationFrame: view.requestAnimationFrame.bind(view),
      cancelAnimationFrame: view.cancelAnimationFrame.bind(view),
    });

    const click = (selector: string) => doc.querySelector(selector)!.dispatchEvent(new view.Event('click'));
    await test({
      view, seek: doc.querySelector<HTMLInputElement>('#seek')!, loop: doc.querySelector<HTMLInputElement>('#loop')!,
      listen: doc.querySelector<HTMLSelectElement>('#listen')!, audio: doc.querySelector<HTMLAudioElement>('#audio')!,
      // These streaming tests exercise immediate opening playback, including delayed appends.
      play: () => click(doc.querySelector('#play-opening')!.hasAttribute('hidden') ? '#play' : '#play-opening'),
      toggleFull: () => doc.querySelector('#full')!.dispatchEvent(new view.Event('change')),
      frame: () => doc.querySelector('#frame')!.textContent,
      status: () => doc.querySelector('#audio-status')!.textContent,
      playLabel: () => doc.querySelector('#play')!.textContent,
      receiveTail: update => { if (!handler) throw new Error('No growing player.'); handler(update); },
      decodeBoundary: (count = 6, error = false) => {
        for (const image of pendingImages.filter(row => row.hasAttribute('src') && !readyImages.has(row)).slice(0, count)) {
          if (!error) readyImages.add(image);
          const event = new view.Event(error ? 'error' : 'load');
          if (error) image.onerror?.(event);
          else image.onload?.(event);
        }
      },
      overlayDraws, differenceDraws, queuedCount: () => queued.size,
      advance: ms => {
        now += ms;
        for (const [id, redraw] of [...queued]) if (queued.delete(id)) redraw(now);
      },
    });
  } finally {
    await view.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it('coalesces a fast scrub and pins the exact released frame on the shared clock', () =>
  withComparisonPlayer(({ view, seek, listen, audio, frame, toggleFull, queuedCount, advance, playLabel }) => {
    function set(value: string, event: 'input' | 'change' = 'input') {
      seek.value = value;
      seek.dispatchEvent(new view.Event(event));
    }
    listen.value = '1';
    listen.dispatchEvent(new view.Event('change'));
    expect(frame()).toBe('F20');
    set('1');
    set('4');
    set('6');
    expect(frame()).toBe('F20');
    expect(view.document.body.textContent).toContain('旧画格 · 等待定位 F26');
    // An intervening render (e.g. image ready or crop visibility toggle) must
    // not write an earlier frame index back into the native slider.
    toggleFull();
    expect(seek.value).toBe('6');
    expect(queuedCount()).toBe(1);
    advance(16);
    expect(frame()).toBe('F26');
    expect(view.document.body.textContent).not.toContain('旧画格 · 等待定位');
    set('5');
    set('3', 'change');
    expect(frame()).toBe('F23');
    expect(audio.currentTime).toBe(3 / 24);
    expect(queuedCount()).toBe(0);
    expect(playLabel()).toBe('播放');
  }));

it('starts the picture clock only when the selected audio can play and discards superseded starts', () =>
  withComparisonPlayer(async ({ view, seek, listen, audio, play, frame, status, queuedCount, advance, playLabel }) => {
    const starts: Array<{ resolve: () => void; reject: () => void }> = [];
    vi.spyOn(audio, 'play').mockImplementation(() => new Promise<void>((resolve, reject) => {
      starts.push({ resolve, reject: () => reject(new Error('Audio did not start')) });
    }));
    const select = (value: string) => {
      listen.value = value;
      listen.dispatchEvent(new view.Event('change'));
    };

    play(); // An original with no sound still plays immediately.
    advance(50);
    expect(frame()).toBe('F21');
    play();

    select('1');
    play();
    expect(queuedCount()).toBe(0);
    advance(250);
    expect(frame()).toBe('F21');
    select('2');
    starts[0]!.reject();
    await Promise.resolve();
    expect(queuedCount()).toBe(0);
    expect(status()).not.toContain('无法播放');
    starts[1]!.resolve();
    await Promise.resolve();
    advance(50);
    expect(frame()).toBe('F22');
    play();

    play();
    play(); // Pause while play() is still pending.
    starts[2]!.resolve();
    await Promise.resolve();
    expect(queuedCount()).toBe(0);
    expect(playLabel()).toBe('播放');

    play();
    seek.value = '5';
    seek.dispatchEvent(new view.Event('input'));
    starts[3]!.resolve(); // Cannot displace the pending released frame.
    await Promise.resolve();
    advance(16);
    expect(frame()).toBe('F25');
    expect(queuedCount()).toBe(0);

    play();
    select('mute');
    starts[4]!.reject();
    await Promise.resolve();
    advance(50);
    expect(frame()).toBe('F26');
    expect(status()).toBe('已静音');

    select('1');
    starts[5]!.reject();
    await Promise.resolve();
    expect(playLabel()).toBe('播放');
    expect(status()).toContain('重试或选择静音');
    expect(queuedCount()).toBe(0);
    expect(frame()).toBe('F26');
  }));

it('reanchors at an audio loop only after playback restarts and loops silently without media', () =>
  withComparisonPlayer(async ({ view, loop, listen, audio, play, frame, queuedCount, advance }) => {
    const starts: Array<() => void> = [];
    const startMedia = vi.spyOn(audio, 'play').mockImplementation(() => new Promise<void>(resolve => starts.push(resolve)));
    const select = (value: string) => {
      listen.value = value;
      listen.dispatchEvent(new view.Event('change'));
    };
    loop.checked = true;
    select('1');
    play();
    starts[0]!();
    await Promise.resolve();
    expect(queuedCount()).toBe(1);

    advance(350);
    expect(frame()).toBe('F20');
    expect(startMedia).toHaveBeenCalledTimes(2);
    expect(queuedCount()).toBe(0);
    advance(250);
    expect(frame()).toBe('F20');
    starts[1]!();
    await Promise.resolve();
    expect(queuedCount()).toBe(1);
    advance(50);
    expect(frame()).toBe('F21');

    select('mute');
    expect(queuedCount()).toBe(1);
    advance(300);
    expect(frame()).toBe('F20');
    expect(startMedia).toHaveBeenCalledTimes(2);
    expect(queuedCount()).toBe(1);
    advance(50);
    expect(frame()).toBe('F21');
  }));

it.each(['0', 'mute'])('keeps fractional frames across silent loops with selection %s', selection =>
  withComparisonPlayer(({ view, loop, listen, play, frame, advance }) => {
    loop.checked = true;
    listen.value = selection;
    listen.dispatchEvent(new view.Event('change'));
    play();
    for (let i = 1; i <= 590; i++) {
      advance(17);
      expect(frame()).toBe('F' + (20 + Math.floor(i * 17 * 24 / 1000) % 8));
    }
  }));

it('recovers a pose after a short delayed refresh without seeking or building up audio lag', () =>
  withComparisonPlayer(async ({ listen, audio, play, frame, advance }) => {
    vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    Object.defineProperty(audio, 'paused', { get: () => false });
    listen.value = '1';
    play();
    await Promise.resolve();
    audio.currentTime = .092;
    advance(97);
    expect(frame()).toBe('F21');
    expect(audio.currentTime).toBe(.092);
    audio.currentTime = .107;
    advance(15);
    expect(frame()).toBe('F22');
    audio.currentTime = .123;
    advance(16);
    expect(frame()).toBe('F23');
    audio.currentTime = .282;
    advance(159);
    expect(frame()).toBe('F26');
    expect(audio.currentTime).toBe(.282);
  }));

it('keeps the earliest pose still in sync after two delayed refreshes at the bag impact', () =>
  withComparisonPlayer(async ({ listen, audio, play, frame, advance }) => {
    vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    Object.defineProperty(audio, 'paused', { get: () => false });
    listen.value = '1';
    play();
    await Promise.resolve();
    for (const [interval, time, expected] of [
      [42, .040, 'F21'], [117, .157, 'F22'], [50, .209, 'F23'],
      [33, .240, 'F24'], [17, .257, 'F25'], [17, .274, 'F26'],
    ] as const) {
      audio.currentTime = time;
      advance(interval);
      expect(frame()).toBe(expected);
      expect(audio.currentTime).toBe(time);
    }
  }));

it('holds on buffering, resumes with the track and ignores recovery after muting', () =>
  withComparisonPlayer(async ({ view, listen, audio, play, frame, status, queuedCount, advance }) => {
    vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    listen.value = '1';
    play();
    await Promise.resolve();
    audio.currentTime = .05;
    advance(50);
    audio.dispatchEvent(new view.Event('waiting'));
    advance(450);
    expect(frame()).toBe('F21');
    expect(audio.currentTime).toBe(.05);
    expect(status()).toContain('同期声');
    expect(queuedCount()).toBe(0);
    audio.dispatchEvent(new view.Event('playing'));
    audio.currentTime = .1;
    advance(50);
    expect(frame()).toBe('F22');
    audio.dispatchEvent(new view.Event('waiting'));
    listen.value = '2';
    listen.dispatchEvent(new view.Event('change'));
    audio.dispatchEvent(new view.Event('playing'));
    expect(queuedCount()).toBe(0);
    await Promise.resolve();
    expect(queuedCount()).toBe(1);
    audio.dispatchEvent(new view.Event('waiting'));
    listen.value = 'mute';
    listen.dispatchEvent(new view.Event('change'));
    audio.dispatchEvent(new view.Event('playing'));
    expect(queuedCount()).toBe(1);
    advance(50);
    expect(frame()).toBe('F23');
    expect(status()).toBe('已静音');
  }));

it('overlays the selected same-size real-time pair on the shared scrub clock and clears unavailable frames', () =>
  withComparisonPlayer(({ view, seek, audio, frame, overlayDraws, queuedCount, advance, play }) => {
    const doc = view.document;
    const overlay = doc.querySelector<HTMLSelectElement>('#overlay')!;
    const aligned = doc.querySelector<HTMLSelectElement>('#view-clock')!;
    const canvas = doc.querySelector('#overlay-picture')!;
    const status = () => doc.querySelector('#overlay-status')!.textContent;
    const change = (select: HTMLSelectElement, value: string) => {
      select.value = value;
      select.dispatchEvent(new view.Event('change'));
    };
    const scrub = (index: number) => {
      seek.value = String(index);
      seek.dispatchEvent(new view.Event('change'));
    };
    expect(doc.querySelector('#overlay-pane')!.hasAttribute('hidden')).toBe(true);
    change(overlay, '1');
    expect(canvas.hasAttribute('hidden')).toBe(false);
    expect(overlayDraws.slice(-2)).toEqual([
      { source: 'original-0.png', alpha: 1 }, { source: 'candidate-0.png', alpha: .5 },
    ]);
    expect(audio.hasAttribute('src')).toBe(false);
    expect(queuedCount()).toBe(0);

    scrub(1);
    expect(frame()).toBe('F21');
    expect(canvas.hasAttribute('hidden')).toBe(true);
    expect(status()).toContain('缺少同帧');
    scrub(2);
    expect(canvas.hasAttribute('hidden')).toBe(true);
    expect(status()).toContain('尺寸不同');
    change(overlay, '2');
    expect(frame()).toBe('F22');
    expect(overlayDraws.slice(-2)).toEqual([
      { source: 'original-2.png', alpha: 1 }, { source: 'alternate-2.png', alpha: .5 },
    ]);

    play();
    change(overlay, '1');
    expect(queuedCount()).toBe(1);
    advance(48);
    expect(frame()).toBe('F23');
    expect(overlayDraws.slice(-2)).toEqual([
      { source: 'original-3.png', alpha: 1 }, { source: 'candidate-3.png', alpha: .5 },
    ]);
    change(aligned, 'aligned');
    expect(canvas.hasAttribute('hidden')).toBe(true);
    expect(status()).toContain('真实时间');
    change(aligned, 'real');
    expect(canvas.hasAttribute('hidden')).toBe(false);
    expect(frame()).toBe('F23');
  }, true));

it('loops marked source frames and restarts the selected soundtrack at the exact loop entry', () =>
  withComparisonPlayer(async ({ view, seek, loop, listen, audio, play, frame, queuedCount, advance, playLabel }) => {
    const starts: Array<() => void> = [];
    vi.spyOn(audio, 'play').mockImplementation(() => new Promise<void>(resolve => starts.push(resolve)));
    const click = (selector: string) => view.document.querySelector(selector)!.dispatchEvent(new view.Event('click'));
    const seekTo = (position: number) => {
      seek.value = String(position);
      seek.dispatchEvent(new view.Event('change'));
    };
    loop.checked = true;
    loop.dispatchEvent(new view.Event('change'));
    seekTo(2);
    click('#mark-loop-start');
    seekTo(4);
    click('#mark-loop-end');
    expect(view.document.querySelector('#loop-frames')!.textContent).toBe('F22–F24');
    listen.value = '1';
    listen.dispatchEvent(new view.Event('change'));
    play();
    expect(frame()).toBe('F22');
    expect(audio.currentTime).toBe(2 / 24);
    expect(queuedCount()).toBe(0);
    starts[0]!();
    await Promise.resolve();
    advance(100);
    expect(frame()).toBe('F24');
    advance(75); // A late refresh crosses more than one frame beyond the loop boundary.
    expect(frame()).toBe('F22');
    expect(audio.currentTime).toBe(2 / 24);
    expect(queuedCount()).toBe(0);
    starts[1]!();
    await Promise.resolve();
    expect(queuedCount()).toBe(1);
    play();
    seekTo(6);
    expect(frame()).toBe('F26');
    play();
    expect(frame()).toBe('F22');
    expect(playLabel()).toBe('暂停');
  }));

const growth: RehearsalPlaybackTail = {
  afterFrame: 27,
  lanes: [null, 'complete.wav', 'other-complete.wav'].map(audioSrc => ({
    frames: [28, 29].map(frameIndex => ({ frameIndex, src: 'frame-' + frameIndex + '.png', region: null })), audioSrc,
  })),
};

it('validates intermediate and final deliveries before exposing the update to the player', () => {
  const middle = { ...growth, more: true, lanes: growth.lanes.map(lane => ({ ...lane, audioSrc: null })) };
  expect(parseRehearsalPlaybackTail(middle)).toEqual(middle);
  expect(parseRehearsalPlaybackTail(growth)).toEqual(growth);
  const extension = (length: number) => ({ afterFrame: 11, lanes: [{ audioSrc: 'complete.wav',
    frames: Array.from({ length }, (_, i) => ({ frameIndex: i + 12, src: 'frame-' + (i + 12) + '.png', region: null })) }] });
  expect(parseRehearsalPlaybackTail(extension(108))?.lanes[0]?.frames.at(-1)?.frameIndex).toBe(119);
  expect(parseRehearsalPlaybackTail(extension(109))).toBeNull();
  for (const malformed of [{}, { ...growth, lanes: [{ audioSrc: null }] }, { ...growth, extra: true }]) {
    expect(parseRehearsalPlaybackTail(malformed)).toBeNull();
  }
});

it('reports a missing tracking region only in a lane that requested tracking', () =>
  withComparisonPlayer(({ view }) => {
    const doc = view.document;
    expect(doc.querySelectorAll('canvas[aria-label="跟拍区域"]')).toHaveLength(3);
    const messages = [...doc.querySelectorAll('#lanes section p')].map(row => row.textContent);
    expect(messages).toEqual(['', '', '未定位跟拍区域，保留原景']);
  }, true, false, false, true));

it('retains the opening if the last tracked crop fails even with no sound', () =>
  withComparisonPlayer(({ seek, play, frame, advance, receiveTail, decodeBoundary }) => {
    play();
    advance(380);
    receiveTail({ ...growth, lanes: growth.lanes.map(row => ({ ...row, audioSrc: null })) });
    decodeBoundary(5);
    expect(seek.max).toBe('7');
    decodeBoundary(1, true);
    expect(frame()).toBe('F27');
    expect(seek.max).toBe('7');
  }, false, true, true, true));

it.each(['ready', 'error'])('stops at the common frame when a later image is delayed: %s', outcome =>
  withComparisonPlayer(({ view, seek, play, frame, advance, receiveTail, decodeBoundary }) => {
    play();
    advance(380);
    receiveTail({ ...growth, lanes: growth.lanes.map(row => ({ ...row, audioSrc: null })) });
    // The first two lanes finish both frames before the third even starts.
    decodeBoundary(4);
    expect(seek.max).toBe('7');
    decodeBoundary(1);
    advance(100);
    expect(seek.max).toBe('8');
    expect(frame()).toBe('F28');
    decodeBoundary(1, outcome === 'error');
    expect(frame()).toBe(outcome === 'ready' ? 'F29' : 'F28');
    expect(seek.max).toBe(outcome === 'ready' ? '9' : '8');
    expect(view.document.querySelectorAll('canvas[aria-label="原景"][hidden]')).toHaveLength(0);
  }, false, true, true));

it('holds at the verified opening end and continues into the same selected soundtrack on its original clock', () =>
  withComparisonPlayer(async ({ view, seek, listen, audio, play, frame, status, advance, receiveTail, decodeBoundary }) => {
    vi.spyOn(audio, 'play').mockResolvedValue();
    listen.value = '1';
    listen.dispatchEvent(new view.Event('change'));
    play();
    await Promise.resolve();
    advance(7 / 24 * 1000 + 1);
    expect(frame()).toBe('F27');
    advance(50);
    expect(frame()).toBe('F27');
    expect(status()).not.toBe('正在补齐后续画格…');
    audio.currentTime = 8 / 24;
    advance(16);
    expect(frame()).toBe('F27');
    expect(seek.max).toBe('7');
    expect(audio.getAttribute('src')).toBe('audition.wav');
    expect(status()).toBe('正在补齐后续画格…');
    receiveTail(growth);
    decodeBoundary(5);
    expect(seek.max).toBe('7');
    expect(frame()).toBe('F27');
    expect(audio.getAttribute('src')).toBe('audition.wav');
    decodeBoundary(1);
    expect(seek.max).toBe('9');
    expect(frame()).toBe('F28');
    expect(listen.value).toBe('1');
    expect(audio.getAttribute('src')).toBe('complete.wav');
    expect(audio.currentTime).toBe(8 / 24);
    await Promise.resolve();
    advance(50);
    expect(frame()).toBe('F29');
  }, false, true));

it('extends the seek range without interrupting an already playing opening or moving a paused cursor', () =>
  withComparisonPlayer(async ({ view, seek, listen, audio, play, frame, advance, receiveTail, playLabel, decodeBoundary }) => {
    const start = vi.spyOn(audio, 'play').mockResolvedValue();
    listen.value = '1';
    listen.dispatchEvent(new view.Event('change'));
    play();
    await Promise.resolve();
    advance(90);
    expect(frame()).toBe('F22');
    receiveTail(growth);
    decodeBoundary();
    expect(frame()).toBe('F22');
    expect(audio.getAttribute('src')).toBe('audition.wav');
    expect(start).toHaveBeenCalledTimes(1);
    play();
    expect(playLabel()).toBe('播放');
    seek.value = '9';
    seek.dispatchEvent(new view.Event('change'));
    expect(frame()).toBe('F29');
    expect(audio.getAttribute('src')).toBe('complete.wav');
    expect(audio.currentTime).toBe(9 / 24);
    expect(start).toHaveBeenCalledTimes(1);
  }, false, true));

it('does not turn missing or mismatched tail data into playable frames', () =>
  withComparisonPlayer(({ seek, play, frame, advance, receiveTail, playLabel }) => {
    play();
    advance(380);
    expect(frame()).toBe('F27');
    receiveTail({ ...growth, afterFrame: 26 });
    expect(frame()).toBe('F27');
    expect(seek.max).toBe('7');
    expect(playLabel()).toBe('播放');
  }, false, true));

it('keeps the verified opening when any lane cannot decode its first appended frame', () =>
  withComparisonPlayer(({ seek, play, frame, advance, receiveTail, playLabel, decodeBoundary }) => {
    play();
    advance(380);
    receiveTail(growth);
    decodeBoundary(1, true);
    expect(frame()).toBe('F27');
    expect(seek.max).toBe('7');
    expect(playLabel()).toBe('播放');
  }, false, true));

it.each(['prefix-audible', 'tail-only-audio'])('keeps the soundtrack handoff after a long background refresh: %s', mode =>
  withComparisonPlayer(async ({ view, listen, audio, play, frame, advance, receiveTail, decodeBoundary }) => {
    vi.spyOn(audio, 'play').mockResolvedValue();
    listen.value = mode === 'prefix-audible' ? '1' : '0';
    listen.dispatchEvent(new view.Event('change'));
    play();
    await Promise.resolve();
    advance(90);
    expect(frame()).toBe('F22');
    receiveTail({ ...growth, lanes: growth.lanes.map(row => ({ ...row, audioSrc: 'complete.wav' })) });
    decodeBoundary();
    if (mode === 'prefix-audible') audio.currentTime = 8 / 24;
    advance(1200);
    expect(frame()).toBe('F28');
    expect(audio.getAttribute('src')).toBe('complete.wav');
    expect(audio.currentTime).toBe(8 / 24);
  }, false, true));

it('plays a silent common append before the final range without rewinding', () =>
  withComparisonPlayer(({ seek, play, frame, status, advance, receiveTail, decodeBoundary }) => {
    const silent = (afterFrame: number, frameIndex: number, more?: true): RehearsalPlaybackTail => ({
      afterFrame, ...(more && { more }),
      lanes: Array.from({ length: 3 }, () => ({
        frames: [{ frameIndex, src: 'frame-' + frameIndex + '.png', region: null }], audioSrc: null,
      })),
    });
    play();
    advance(380);
    expect(frame()).toBe('F27');
    expect(status()).toBe('正在补齐后续画格…');
    receiveTail(silent(27, 28, true));
    decodeBoundary(2);
    expect(frame()).toBe('F27');
    decodeBoundary(1);
    expect(frame()).toBe('F28');
    expect(seek.max).toBe('8');
    advance(100);
    expect(frame()).toBe('F28');
    expect(status()).toBe('正在补齐后续画格…');
    receiveTail(silent(28, 29));
    decodeBoundary();
    expect(frame()).toBe('F29');
    expect(seek.max).toBe('9');
  }, false, true, true));

it('serializes the final silent append behind an intermediate frame still decoding', () =>
  withComparisonPlayer(({ seek, play, frame, advance, receiveTail, decodeBoundary }) => {
    play();
    advance(380);
    const packet = (afterFrame: number, more?: true): RehearsalPlaybackTail => ({
      afterFrame, ...(more && { more }), lanes: Array.from({ length: 3 }, () => ({
        frames: [{ frameIndex: afterFrame + 1, src: 'still.png', region: null }], audioSrc: null,
      })),
    });
    receiveTail(packet(27, true));
    receiveTail(packet(28));
    expect(seek.max).toBe('7');
    decodeBoundary();
    expect(frame()).toBe('F28');
    expect(seek.max).toBe('8');
    decodeBoundary();
    expect(frame()).toBe('F28');
    expect(seek.max).toBe('9');
    advance(50);
    expect(frame()).toBe('F29');
  }, false, true, true));

it('keeps both decoded boundaries ready when silent appends arrive well ahead of a paused cursor', () =>
  withComparisonPlayer(({ view, frame, play, advance, receiveTail, decodeBoundary }) => {
    const packet = (afterFrame: number, more?: true): RehearsalPlaybackTail => ({
      afterFrame, ...(more && { more }), lanes: Array.from({ length: 3 }, () => ({
        frames: [{ frameIndex: afterFrame + 1, src: 'still-' + (afterFrame + 1) + '.png', region: null }], audioSrc: null,
      })),
    });
    receiveTail(packet(27, true));
    decodeBoundary();
    receiveTail(packet(28));
    decodeBoundary();
    expect(frame()).toBe('F20');
    const allLanesVisible = () => [...view.document.querySelectorAll('canvas[aria-label="原景"]')]
      .every(row => !row.hasAttribute('hidden'));
    play();
    advance(8 / 24 * 1000 + 2);
    expect(frame()).toBe('F28');
    expect(allLanesVisible()).toBe(true);
    advance(1 / 24 * 1000 + 2);
    expect(frame()).toBe('F29');
    expect(allLanesVisible()).toBe(true);
  }, false, true, true));

it('shows the previous frame of the chosen lane as a ghost and draws only valid same-time difference pairs', () =>
  withComparisonPlayer(({ view, seek, frame, overlayDraws, differenceDraws }) => {
    const doc = view.document;
    const select = (id: string, value: string) => {
      const input = doc.querySelector<HTMLSelectElement>(id)!;
      input.value = value;
      input.dispatchEvent(new view.Event('change'));
    };
    const at = (value: number) => {
      seek.value = String(value);
      seek.dispatchEvent(new view.Event('change'));
    };
    const picture = doc.querySelector('#overlay-picture')!;
    const status = doc.querySelector('#overlay-status')!;
    select('#overlay', '1');
    select('#comparison-mode', 'ghost');
    expect(picture.hasAttribute('hidden')).toBe(true);
    expect(status.textContent).toContain('缺少相邻原景');
    at(2); // Candidate F21 is missing, despite F22 being available.
    expect(frame()).toBe('F22');
    expect(picture.hasAttribute('hidden')).toBe(true);
    at(4);
    expect(picture.hasAttribute('hidden')).toBe(false);
    expect(overlayDraws.slice(-2)).toEqual([
      { source: 'candidate-4.png', alpha: 1 }, { source: 'candidate-3.png', alpha: .32 },
    ]);
    select('#comparison-mode', 'difference');
    expect(differenceDraws).toEqual([{ source: null, operation: 'difference' }]); // The second layer is flattened on the common backing.
    expect(overlayDraws.at(-1)).toEqual({ source: 'original-4.png', alpha: 1 });
    at(2);
    expect(picture.hasAttribute('hidden')).toBe(true);
    expect(status.textContent).toContain('原景尺寸不同');
    expect(differenceDraws).toHaveLength(1);
    select('#comparison-mode', 'overlay');
    at(4);
    expect(overlayDraws.slice(-2)).toEqual([
      { source: 'original-4.png', alpha: 1 }, { source: 'candidate-4.png', alpha: .5 },
    ]);
  }, true));

it('plays the exact reverse and bounce frames at a legal custom speed without attempting reverse audio', () =>
  withComparisonPlayer(async ({ view, seek, listen, audio, play, frame, status, advance, playLabel }) => {
    const media = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    const select = (id: string, value: string) => {
      const input = view.document.querySelector<HTMLInputElement | HTMLSelectElement>(id)!;
      input.value = value;
      input.dispatchEvent(new view.Event('change'));
      return input;
    };
    listen.value = '1';
    listen.dispatchEvent(new view.Event('change'));
    select('#direction', 'reverse');
    select('#speed', 'custom');
    select('#custom-speed', '1.5');
    expect(select('#custom-speed', '3').value).toBe('1.5');
    seek.value = '5';
    seek.dispatchEvent(new view.Event('change'));
    play();
    expect(frame()).toBe('F25');
    advance(40);
    expect(frame()).toBe('F24');
    advance(32);
    expect(frame()).toBe('F23');
    expect(status()).toContain('只看画面');
    expect(media).not.toHaveBeenCalled();
    play();
    select('#speed', '1');
    select('#direction', 'bounce');
    play();
    advance(171);
    expect(frame()).toBe('F27');
    advance(43);
    expect(frame()).toBe('F26');
    play();
    advance(120);
    expect(frame()).toBe('F26');
    play();
    advance(43);
    expect(frame()).toBe('F25');
    advance(300);
    expect(frame()).toBe('F20');
    expect(playLabel()).toBe('播放');
    expect(media).not.toHaveBeenCalled();
    select('#direction', 'forward');
    play();
    expect(media).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(frame()).toBe('F20');
  }));

it('does not start sound from a tail if the opening selected lane explicitly lost its audio', () =>
  withComparisonPlayer(({ view, listen, audio, play, frame, status, advance, receiveTail, decodeBoundary }) => {
    const media = vi.spyOn(audio, 'play').mockResolvedValue(undefined);
    listen.value = '1';
    listen.dispatchEvent(new view.Event('change'));
    expect(status()).toContain('同期声已失效');
    play();
    advance(380);
    expect(frame()).toBe('F27');
    receiveTail(growth);
    decodeBoundary();
    expect(frame()).toBe('F28');
    expect(status()).toContain('同期声已失效');
    expect(audio.hasAttribute('src')).toBe(false);
    expect(media).not.toHaveBeenCalled();
  }, false, true, true, false, true));

it('can replay an evicted first appearance after a later packet adopts the same picture again', () =>
  withComparisonPlayer(({ view, seek, frame, receiveTail, decodeBoundary }) => {
    const packet = (afterFrame: number, sources: string[], more?: true): RehearsalPlaybackTail => ({
      afterFrame, progressiveAudio: true, ...(more && { more }),
      lanes: Array.from({ length: 3 }, () => ({
        audioSrc: more ? 'middle.wav' : 'full.wav',
        frames: sources.map((src, i) => ({ frameIndex: afterFrame + 1 + i, src, region: null })),
      })),
    });
    const go = (position: number) => {
      seek.value = String(position);
      seek.dispatchEvent(new view.Event('change'));
      decodeBoundary(30);
      return [...view.document.querySelectorAll('#lanes section')].filter(section => !section.querySelector('canvas')!.hidden).length;
    };
    receiveTail(packet(27, ['sack.png', 'b.png', 'c.png', 'd.png', 'e.png'], true));
    decodeBoundary(15);
    expect(go(8)).toBe(3);
    expect(frame()).toBe('F28');
    // Leave the paused window, then append a later use of the same source.
    expect(go(12)).toBe(3);
    receiveTail(packet(32, ['sack.png']));
    decodeBoundary(3);
    expect(go(13)).toBe(3);
    expect(frame()).toBe('F33');
    expect(go(8)).toBe(3);
    expect(frame()).toBe('F28');
  }, false, true));

it('switches through two cumulative audible frontiers only after all three lanes decode', () =>
  withComparisonPlayer(async ({ view, listen, audio, play, frame, seek, advance, receiveTail, decodeBoundary }) => {
    vi.spyOn(audio, 'play').mockResolvedValue();
    listen.value = '1';
    listen.dispatchEvent(new view.Event('change'));
    play();
    await Promise.resolve();
    advance(90);
    expect(frame()).toBe('F22');
    const packet = (afterFrame: number, audioSrc: string, more?: true): RehearsalPlaybackTail => ({
      afterFrame, progressiveAudio: true, ...(more && { more }),
      lanes: Array.from({ length: 3 }, () => ({ audioSrc, frames: [
        { frameIndex: afterFrame + 1, src: 'still-' + (afterFrame + 1) + '.png', region: null },
      ] })),
    });
    receiveTail(packet(27, 'middle.wav', true));
    decodeBoundary(2);
    expect(seek.max).toBe('7');
    expect(audio.getAttribute('src')).toBe('audition.wav');
    decodeBoundary(1);
    expect(seek.max).toBe('8');
    audio.currentTime = 8 / 24;
    advance(500);
    expect(frame()).toBe('F28');
    expect(audio.getAttribute('src')).toBe('middle.wav');
    expect(audio.currentTime).toBe(8 / 24);
    await Promise.resolve();
    receiveTail(packet(28, 'complete.wav'));
    decodeBoundary();
    audio.currentTime = 9 / 24;
    advance(500);
    expect(frame()).toBe('F29');
    expect(audio.getAttribute('src')).toBe('complete.wav');
    expect(audio.currentTime).toBe(9 / 24);
  }, false, true));
