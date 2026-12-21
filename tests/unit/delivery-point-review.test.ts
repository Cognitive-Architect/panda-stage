// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DeliveryPointReview } from '../../src/renderer/shell/DeliveryPointReview';
import { DeliveryProvenanceResultSchema, type DeliveryProvenanceAction } from '../../src/shared/delivery-provenance';

it('only binds a deliberate exact occurrence declaration and never calls an absent audio stream heard', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const one = crypto.randomUUID(), two = crypto.randomUUID(), jobId = crypto.randomUUID();
  const shotId = crypto.randomUUID(), timeMs = 500;
  const picture = (occurrenceId: string, index: number) => ({ occurrenceId, shotId, shotName: '重复镜头', index,
    startMs: 0, endMs: 1000, sourceInMs: 0, sourceOutMs: 1000, sourceTimeMs: timeMs, rate: 1, reverse: false,
    role: index === 0 ? 'outgoing' : 'incoming' });
  const trace = DeliveryProvenanceResultSchema.parse({ status: 'frozen', jobId, projectId: crypto.randomUUID(),
    revision: 1, capturedAt: '2026-12-20T00:00:00Z', sequenceId: crypto.randomUUID(), sequenceName: '剪法',
    frameIndex: 12, outputFrameMs: timeMs, sequenceTimeMs: timeMs, outputTimeMs: timeMs,
    audioEvidence: 'stream-absent', sound: [], omittedSounds: 0, picture: [picture(one, 0), picture(two, 1)] });
  if (trace.status !== 'frozen') throw new Error('Expected a real frozen result shape.');
  let changed = false;
  const queue = vi.fn(async (action: DeliveryProvenanceAction) => {
    if (changed) return { ok: true, data: { status: 'unknown', jobId, reason: 'OUTPUT_CHANGED' } };
    const point = action.reviewPoints![0]!;
    return { ok: true, data: DeliveryProvenanceResultSchema.parse({ ...trace,
      reviewCoverage: { mode: 'director-declared', wholeFilm: 'not-certified',
        points: [{ ...point, status: 'bound', picture: 'declared-viewed', sound: 'stream-absent',
          position: { occurrenceId: two, shotId, frameIndex: 12, outputFrameMs: timeMs, sequenceTimeMs: timeMs,
            sourceTimeMs: timeMs, role: 'incoming' } }],
      },
    }) };
  });
  vi.stubGlobal('pandaStage', { exportPreparation: { queue } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(DeliveryPointReview, { trace, disabled: false })));
    const submit = host.querySelector('button')!;
    const [appearance, status] = host.querySelectorAll('select');
    const note = host.querySelector('input[maxlength]')!;
    const choices = host.querySelectorAll('input[type=checkbox]');
    expect(submit.disabled).toBe(true);
    const select = (input: HTMLSelectElement, value: string) => { input.value = value; input.dispatchEvent(new Event('change', { bubbles: true })); };
    await act(async () => {
      select(appearance!, two);
      select(status!, 'intentional');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(note, '这刻原片无声');
      note.dispatchEvent(new Event('input', { bubbles: true }));
      (choices[0] as HTMLInputElement).click();
      (choices[1] as HTMLInputElement).click();
    });
    await act(async () => submit.click());
    expect(queue).toHaveBeenLastCalledWith({ kind: 'provenance', jobId, timeMs, reviewPoints: [{
      occurrenceId: two, timeMs, note: '这刻原片无声', disposition: 'intentional', pictureViewed: true, soundListened: true,
    }] });
    expect(host.textContent).toContain('画面：你声明已看；声音：成片无音轨');
    expect(host.textContent).not.toContain('声音：你声明已听');
    expect(host.textContent).toContain('其余时段未核验');
    changed = true;
    await act(async () => submit.click());
    expect(host.textContent).not.toContain('画面：你声明已看');
    expect(host.textContent).toContain('请重新查这一刻');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
