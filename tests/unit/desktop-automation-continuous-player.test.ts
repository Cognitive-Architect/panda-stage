import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { Window, type HTMLInputElement, type HTMLSelectElement, type HTMLAudioElement } from 'happy-dom';
import { expect, it, vi } from 'vitest';
import { writeContinuousComparison } from '../../src/main/ipc/desktop-automation-continuous-observation';

it('coalesces a fast scrub and pins the exact released frame on the shared clock', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-comparison-player-'));
  const view = new Window();
  try {
    const frames = Array.from({ length: 8 }, (_, offset) => ({ frameIndex: 20 + offset, path: null, region: null }));
    const file = await writeContinuousComparison(directory, 24, [
      { label: '原版', frames }, { label: '候选', frames, audioPath: path.join(directory, 'audition.wav') },
    ], () => undefined);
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
    doc.body.innerHTML = html.replace(/<script>[\s\S]*?<\/script>/u, '');
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/u)![1]!, {
      document: doc, Image: view.Image, performance: view.performance,
      requestAnimationFrame: view.requestAnimationFrame.bind(view),
      cancelAnimationFrame: view.cancelAnimationFrame.bind(view),
    });

    const seek = doc.querySelector<HTMLInputElement>('#seek')!;
    const listen = doc.querySelector<HTMLSelectElement>('#listen')!;
    const audio = doc.querySelector<HTMLAudioElement>('#audio')!;
    const frame = () => doc.querySelector('#frame')!.textContent;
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
    // An intervening render (e.g. image ready or crop visibility toggle) must
    // not write an earlier frame index back into the native slider.
    doc.querySelector('#full')!.dispatchEvent(new view.Event('change'));
    expect(seek.value).toBe('6');
    expect(queued.size).toBe(1);
    for (const [id, redraw] of [...queued]) { queued.delete(id); redraw(16); }
    expect(frame()).toBe('F26');
    set('5');
    set('3', 'change');
    expect(frame()).toBe('F23');
    expect(audio.currentTime).toBe(3 / 24);
    expect(queued.size).toBe(0);
    expect(doc.querySelector('#play')!.textContent).toBe('播放');
  } finally {
    await view.close();
    await rm(directory, { recursive: true, force: true });
  }
});
