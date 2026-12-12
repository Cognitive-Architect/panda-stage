// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectSchema, editCreativeIntent } from '../../src/domain';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock, type TimelineDockProps } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { IDS, buildProject } from './domain/testProject';

let detach: (() => void) | undefined;
afterEach(() => {
  detach?.();
  editorProjectStore.clear();
  timelineUiStore.resetForShot();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('creates a real silent BGM arrangement from the Timeline and never applies a canceled async binding', async () => {
  const assetId = '60000000-0000-4000-8000-000000000777';
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: assetId,
    kind: 'audio', mimeType: 'audio/wav', name: '伴奏', relativePath: 'assets/music.wav', durationMs: 1500, sha256: 'a'.repeat(64),
  }] });
  const sfx = editCreativeIntent(project, IDS.shot, { kind: 'create', intent: {
    kind: 'sfx', name: '后来再配', startMs: 1250, endMs: 1600,
  } });
  editorProjectStore.open('/test/arrange', sfx.project);
  shotStore.select(IDS.shot);
  timelineUiStore.resetForShot();
  timelineUiStore.setExpanded(true);
  timelineUiStore.seek(250, project.shots[0]!.durationMs);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  let release: (() => void) | undefined;
  const readAudio = vi.fn(() => new Promise(resolve => { release = () => resolve({ ok: true, assetId }); }));
  vi.stubGlobal('pandaStage', { assets: { readAudio } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  detach = () => { act(() => root.unmount()); host.remove(); detach = undefined; };
  const preview = vi.fn();
  act(() => root.render(createElement(PendingDialoguePlacementProvider, null,
    createElement<TimelineDockProps>(TimelineDock, { presentation: 'desktop', onPreviewCreativeIntent: preview }))));
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('form button')].find(el => el.textContent === text)!;
  click('[aria-label="安排待绑定BGM"]');
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  act(() => button('添加安排').click());
  const bgm = editorProjectStore.getSnapshot()!.project.shots[0]!.creativeIntents?.find(entry => entry.kind === 'bgm');
  expect(bgm).toMatchObject({ kind: 'bgm', startMs: 250, endMs: 1250 });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips).toEqual([]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

  function choose() {
    click(`[data-intent-id="${bgm!.id}"]`);
    const select = host.querySelector<HTMLSelectElement>('form[aria-label="待绑定BGM"] select')!;
    act(() => { select.value = assetId; select.dispatchEvent(new Event('change', { bubbles: true })); });
  }
  choose();
  const before = editorProjectStore.getSnapshot();
  act(() => button('预演').click());
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ shots: [expect.objectContaining({
    audioClips: [expect.objectContaining({ id: bgm!.id, assetId, startMs: 250, endMs: 1250 })],
  })] }), 250);
  expect(editorProjectStore.getSnapshot()).toBe(before);
  act(() => button('确认绑定').click());
  expect(readAudio).toHaveBeenCalledWith({ projectRoot: '/test/arrange', assetId, sha256: 'a'.repeat(64) });
  click('[aria-label="关闭安排编辑"]');
  await act(async () => { release!(); });
  expect(editorProjectStore.getSnapshot()).toBe(before);

  choose();
  act(() => button('确认绑定').click());
  await act(async () => { release!(); });
  const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot.audioClips).toMatchObject([{ id: bgm!.id, assetId, role: 'bgm' }]);
  expect(shot.creativeIntents).toMatchObject([{ id: sfx.intentId }]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  act(() => editorProjectStore.undo());
  expect(editorProjectStore.getSnapshot()?.project.shots[0]!.creativeIntents).toEqual(before?.project.shots[0]!.creativeIntents);
});
