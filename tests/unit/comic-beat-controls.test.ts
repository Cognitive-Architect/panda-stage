// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ComicBeatControls } from '../../src/renderer/shell/ComicBeatControls';
import type { Shot } from '../../src/domain/models/shot';
import type { ComicPerfCue } from '../../src/domain/models/comicPerfCue';
import { buildProject, IDS } from './domain/testProject';
import { randomUUID } from 'node:crypto';

function fixture() {
  const base = buildProject().shots[0]!;
  const visual = randomUUID(), inner = randomUUID(), reactionId = randomUUID(), sfx = randomUUID();
  const shot: Shot = { ...base, dialogues: [
    { id: visual, text: '先露线索', startMs: 500, endMs: 800, characterId: IDS.character,
      voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle },
    { id: inner, text: '心声', startMs: 850, endMs: 1000, speakerType: 'narrator', subtitleStyleId: IDS.subtitle,
      audioClipId: randomUUID() },
  ], timelineEvents: [{ id: reactionId, type: 'character-action', layerId: IDS.layerChar,
    actionId: randomUUID(), startMs: 750, endMs: 900 }],
  audioClips: [{ id: sfx, role: 'sfx', assetId: randomUUID(), startMs: 800, endMs: 950, name: '掌声', offsetMs: 0, volume: 1 }] };
  return { shot, visual, inner, reactionId, sfx };
}

it('uses distinct visual and inner-voice lines and releases even when the pending start resolves after closing', async () => {
  const { shot, visual, inner, reactionId } = fixture();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const release = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
  let settle!: (data: Record<string, unknown>) => void;
  const pending = new Promise<Record<string, unknown>>(resolve => { settle = resolve; });
  const run = vi.fn<(action: unknown) => Promise<Record<string, unknown>>>().mockReturnValue(pending);
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(ComicBeatControls, { shot, revision: 5, blocked: false, dispatch, release })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    select('略去一次反应', reactionId);
    select('静默版字幕／心声', inner);
    act(() => [...host.querySelectorAll('label')].find(row => row.textContent?.includes('静默版关闭此句'))!.querySelector('input')!.click());
    select('少一拍版画面参照', visual);
    select('少一拍版画面线索', IDS.layerAsset);
    const text = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('对白触发字'))!.querySelector('input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(text, '线索');
      text.dispatchEvent(new Event('input', { bubbles: true })); });
    const start = [...host.querySelectorAll('button')].find(row => row.textContent === '试播三版及仅反应')!;
    expect(start.disabled).toBe(false);
    act(() => start.click());
    const request = run.mock.calls[0]?.[0] as { variants: { operations: { input: ComicPerfCue }[] }[] } | undefined;
    expect(request?.variants[0]?.operations[0]?.input.cue?.dialogueId).toBe(visual);
    expect(request?.variants[1]?.operations[0]?.input.linePresentation?.dialogueId).toBe(inner);
    expect(request?.variants[2]?.operations).toHaveLength(1);
    expect(request?.variants[2]?.operations[0]?.input).toEqual({ omitReactionEventId: reactionId });
    act(() => root.unmount());
    await act(async () => { settle({ setId: 'late-set', candidates: [] }); await task; });
    expect(release).toHaveBeenCalledExactlyOnceWith('late-set');
  } finally { host.remove(); vi.unstubAllGlobals(); }
});

it('asks before accepting a retention-incomplete candidate and never sends acceptance on the first confirmation', async () => {
  const { shot, reactionId } = fixture();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const calls: unknown[] = [];
  const release = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => {
    task = work(async action => {
      calls.push(action);
      if (action.kind === 'start') return { setId: 'group', candidates: [{ id: 'B', label: 'B · 少一拍', version: 1, changed: 1 }] };
      if (action.kind === 'preview') return { status: 'previewed' };
      if (action.kind === 'confirm') return action.acceptPartialMedia
        ? { status: 'confirmed', changed: true } : { status: 'retention-incomplete', mediaScopeIncomplete: true, omittedImageCount: 27 };
      return {};
    });
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(ComicBeatControls, { shot, revision: 5, blocked: false, dispatch, release })));
    const pick = host.querySelector('select')!;
    act(() => { pick.value = reactionId; pick.dispatchEvent(new Event('change', { bubbles: true })); });
    act(() => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    const click = async (name: string) => {
      const button = [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
      expect(button.disabled).toBe(false);
      await act(async () => { button.click(); await task; });
    };
    await click('试播三版');
    await click('原速带声回看');
    await click('采纳此版');
    expect(calls.at(-1)).toMatchObject({ kind: 'confirm', candidateId: 'B' });
    expect(calls.at(-1)).not.toHaveProperty('acceptPartialMedia');
    expect(host.textContent).toContain('尚未采纳');
    expect(host.textContent).toContain('素材覆盖清单不完整');
    expect(host.textContent).toContain('27 张图片未列入');
    await click('接受缺件并采纳');
    expect(calls.at(-2)).toMatchObject({ kind: 'confirm', candidateId: 'B', acceptPartialMedia: true });
    expect(calls.at(-1)).toMatchObject({ kind: 'release', setId: 'group' });
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
