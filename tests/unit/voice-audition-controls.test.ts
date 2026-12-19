// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { VoiceAuditionInputSchema } from '../../src/domain/models/voiceAudition';
import type { Shot } from '../../src/domain/models/shot';
import { VoiceAuditionControls } from '../../src/renderer/shell/VoiceAuditionControls';
import { buildProject, IDS } from './domain/testProject';

it('requires individually bounded trial crops when the recording does not fit the target', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject().shots[0]!;
  const dialogue = (durationMs: number, clipId: string) => ({
    id: crypto.randomUUID(), speakerType: 'narrator' as const, text: '试一句',
    startMs: 200, endMs: 200 + durationMs, subtitleStyleId: IDS.subtitle, audioClipId: clipId,
  });
  const make = (name: string, durationMs: number): Shot => {
    const id = crypto.randomUUID(), clipId = crypto.randomUUID();
    return { ...base, id, name, dialogues: [dialogue(durationMs, clipId)], audioClips: [{
      id: clipId, assetId: crypto.randomUUID(), name, role: 'dialogue', startMs: 200,
      endMs: 200 + durationMs, offsetMs: 90, volume: 1,
    }] };
  };
  const [target, first, second] = [make('目标', 400), make('录音一', 900), make('录音二', 950)] as const;
  const submit = vi.fn((input: unknown) => VoiceAuditionInputSchema.parse(input));
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const control = (label: string) => [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith(label))!
    .querySelector('select')!;
  const choice = (shot: Shot) => shot.id + ':' + shot.dialogues[0]!.id;
  const choose = (label: string, value: string) => act(async () => {
    const select = control(label); select.value = value; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const type = (element: HTMLInputElement, text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, text);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const start = () => [...host.querySelectorAll('button')].find(item => item.textContent === '打乱顺序开始盲听')!;
  try {
    await act(async () => root.render(createElement(VoiceAuditionControls, { shot: target, shots: [target, first, second], disabled: false,
      search() {}, start: submit, preview() {}, reveal() {} })));
    await choose('第 1 组', choice(first));
    await choose('第 2 组', choice(second));
    expect(start().disabled).toBe(true);
    const [firstCrop, secondCrop] = [...host.querySelectorAll('details')].filter(details =>
      details.querySelector('summary')?.textContent?.startsWith('裁选'));
    await type(firstCrop!.querySelectorAll('input')[0]!, '300');
    await type(firstCrop!.querySelectorAll('input')[1]!, '650');
    await type(secondCrop!.querySelectorAll('input')[0]!, '400');
    await type(secondCrop!.querySelectorAll('input')[1]!, '800');
    expect(start().disabled).toBe(false);
    await act(async () => start().click());
    expect(submit.mock.calls[0]?.[0]).toMatchObject({ targets: [{ dialogueId: target.dialogues[0]!.id }],
      pairs: [{ recordings: [{ shotId: first.id, range: { startMs: 300, endMs: 650 } }] },
        { recordings: [{ shotId: second.id, range: { startMs: 400, endMs: 800 } }] }],
    });
    await choose('第 1 组', choice(second));
    expect(start().disabled).toBe(true);
    expect([...firstCrop!.querySelectorAll('input')].every(item => item.value === '')).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals();
  }
});
