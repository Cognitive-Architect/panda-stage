// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialPresentationPanel } from '../../src/renderer/features/shots/EditorialPresentationPanel';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { sequenceSubtitleCaptions, saveSequencePresentation } from '../../src/domain/services/EditorialPresentationService';
import { editorialSequence } from '../../src/domain/selectors/editorialClock';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { buildProject, IDS } from './domain/testProject';

it('native packaging panel opens both versions at the same authored contact and adjusts only the selected profile', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const id = crypto.randomUUID(), profileId = crypto.randomUUID();
  const source = new DialogueService().createManyTimed(buildProject(), { shotId: IDS.shot, lines: [{ speakerType: 'narrator',
    text: '片头长字幕'.repeat(18), startMs: 100, endMs: 400, durationMode: 'manual' }] }).project;
  let project = saveSequencePresentation(saveEditorialSequence(source, { id, name: '现成横屏', occurrences: [
    { id: crypto.randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
  ], markers: [{ id: crypto.randomUUID(), timeMs: 375, label: '道具接触' }],
  subtitleCues: [{ id: crypto.randomUUID(), text: '触碰道具', startMs: 250, endMs: 750 }] }), id,
  { id: profileId, name: '竖版', width: 1080, height: 1920, fit: 'cover', cropPosition: .8, subtitleFit: 'viewport' });
  const preview = vi.fn(() => true);
  const actions = { preview } as unknown as GenesisScriptActions;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const render = async () => act(() => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
    createElement(EditorialPresentationPanel, { project, sequence: editorialSequence(project, id)!, durationMs: 1000,
      saveCaptions: () => { throw new Error('Unexpected captions edit'); },
      saveProfile: row => { project = saveSequencePresentation(project, id, row); } }))));
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  try {
    await render();
    const picker = [...host.querySelectorAll('select')].find(row => row.querySelector('option[value="' + profileId + '"]'))!;
    await act(() => { picker.value = profileId; picker.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(() => button('道具接触 · 375ms').click());
    await act(() => button('回看原横版').click());
    await act(() => button('回看本版').click());
    expect(preview).toHaveBeenCalledTimes(2);
    const horizontal = preview.mock.calls[0] as unknown as Parameters<GenesisScriptActions['preview']>;
    const portrait = preview.mock.calls[1] as unknown as Parameters<GenesisScriptActions['preview']>;
    expect(horizontal[3]).toMatchObject({ width: 1920, height: 1080, startTimeMs: 375, startPaused: true });
    expect(portrait[3]).toMatchObject({ width: 1080, height: 1920, cropPosition: .8, startTimeMs: 375, startPaused: true });
    expect(horizontal[0].shots).toEqual(portrait[0].shots);
    expect(editorialSequence(portrait[0])?.subtitleViewport?.cropPosition).toBe(.8);
    await act(() => button('检查本版字幕边界').click());
    expect(host.textContent).toContain('字幕边界未发现估算问题');
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!;
    await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '.2');
      slider.dispatchEvent(new Event('input', { bubbles: true })); slider.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.textContent).not.toContain('字幕边界未发现估算问题');
    await act(() => button('回看本版').click());
    const adjusted = preview.mock.calls.at(-1) as unknown as Parameters<GenesisScriptActions['preview']>;
    expect(adjusted[3]).toMatchObject({ cropPosition: .2, startTimeMs: 375 });
    expect(editorialSequence(project, id)?.presentations?.[0]?.cropPosition).toBe(.8);
    const hide = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input =>
      input.parentElement?.textContent === '本版显示字幕')!;
    await act(() => hide.click());
    await act(() => button('回看本版').click());
    const hidden = preview.mock.calls.at(-1) as unknown as Parameters<GenesisScriptActions['preview']>;
    expect(sequenceSubtitleCaptions(hidden[0], 375)).toEqual([]);
    expect(editorialSequence(project, id)?.presentations?.[0]?.hideSubtitles).toBeUndefined();
    await act(() => hide.click());
    // Draft intro cue at 100ms must jump to its absolute time, not to the
    // first source scene after the prepended credit.
    const intro = [...host.querySelectorAll('select')].find(row => row.parentElement?.textContent?.startsWith('片头'))!;
    await act(() => { intro.value = IDS.shot; intro.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(() => button('检查本版字幕边界').click());
    const finding = [...host.querySelectorAll('button')].find(row => row.textContent?.includes('100ms · 定位'))!;
    expect(finding).toBeDefined();
    await act(() => finding.click());
    const introPreview = preview.mock.calls.at(-1) as unknown as Parameters<GenesisScriptActions['preview']>;
    expect(introPreview[3]).toMatchObject({ startTimeMs: 100, startPaused: true });
    await act(() => { intro.value = ''; intro.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(() => hide.click());
    await act(() => button('保存包装').click());
    await render();
    expect(editorialSequence(project, id)?.presentations?.[0]?.hideSubtitles).toBe(true);
    expect(editorialSequence(project, id)?.subtitleCues?.[0]?.text).toBe('触碰道具');
    expect(project.shots).toEqual(source.shots);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('lets the creator locate warnings beyond the first page on the prefixed presentation clock', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const id = crypto.randomUUID(), profileId = crypto.randomUUID();
  const source = buildProject(), durationMs = source.shots[0]!.durationMs;
  const project = saveSequencePresentation(saveEditorialSequence(source, {
    id, name: '长字幕作品', occurrences: [
      { id: crypto.randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: durationMs },
    ], subtitleCues: Array.from({ length: 25 }, (_, i) => ({
      id: crypto.randomUUID(), text: '超长字幕'.repeat(100), startMs: 20 + i * 100, endMs: 80 + i * 100,
    })),
  }), id, { id: profileId, name: '含片头竖版', width: 1080, height: 1920,
    fit: 'cover', subtitleFit: 'viewport', introShotId: IDS.shot });
  const original = JSON.stringify(project);
  const preview = vi.fn(() => true);
  const actions = { preview } as unknown as GenesisScriptActions;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  const findings = () => [...host.querySelectorAll('button')].filter(row => row.textContent?.endsWith('· 定位'));
  try {
    await act(() => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(EditorialPresentationPanel, { project, sequence: editorialSequence(project, id)!, durationMs,
        saveCaptions: () => { throw new Error('Unexpected captions edit'); },
        saveProfile: () => { throw new Error('Unexpected profile edit'); } }))));
    const picker = [...host.querySelectorAll('select')].find(row => row.querySelector('option[value="' + profileId + '"]'))!;
    await act(() => { picker.value = profileId; picker.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(() => button('检查本版字幕边界').click());
    expect(host.textContent).toContain('字幕边界待复查 25 处');
    expect(findings()).toHaveLength(24);
    await act(() => button('下一页').click());
    expect(findings()).toHaveLength(1);
    expect(findings()[0]?.textContent).toContain('5420ms · 定位');
    await act(() => findings()[0]!.click());
    const result = preview.mock.calls.at(-1) as unknown as Parameters<GenesisScriptActions['preview']>;
    expect(result[3]).toMatchObject({ startTimeMs: 5420, startPaused: true });
    const review = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(row =>
      row.parentElement?.textContent?.startsWith('复查位置'))!;
    expect(review.value).toBe('2420');
    await act(() => button('上一页').click());
    expect(findings()).toHaveLength(24);
    await act(() => button('下一页').click());
    await act(() => button('检查本版字幕边界').click());
    expect(findings()).toHaveLength(24);
    expect(JSON.stringify(project)).toBe(original);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
