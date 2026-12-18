// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FootContactControls, type RequestFootContactPick } from '../../src/renderer/features/timeline/FootContactControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { IDS, buildProject } from './domain/testProject';

it('rejects a picked point after a seek, a changed range, or a formal edit, while stable picks save', async () => {
  const project = buildProject();
  editorProjectStore.open('foot-contact-controls', project);
  shotStore.select(IDS.shot);
  const duration = project.shots[0]!.durationMs;
  timelineUiStore.setPlaybackLoopRange({ startMs: frameTimeMs(20), endMs: frameTimeMs(38), enabled: true }, duration);
  timelineUiStore.seek(frameTimeMs(20), duration);
  let accept: Parameters<RequestFootContactPick>[1] | undefined;
  const onPick: RequestFootContactPick = (layer, apply) => { expect(layer).toBe(IDS.layerChar); accept = apply; };
  function Editor() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getEditingSnapshot);
    return createElement(FootContactControls, { shot: snapshot!.project.shots[0]!, layerId: IDS.layerChar,
      onPick, onClose() {} });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const click = (label: string) => act(() => {
    const btn = [...host.querySelectorAll('button')].find(el => el.textContent === label);
    expect(btn, label).toBeDefined();
    btn!.click();
  });
  const markers = () => editorProjectStore.getSnapshot()!.project.shots[0]!.timelineMarkers ?? [];
  try {
    await act(() => root.render(createElement(Editor)));
    await click('点鞋跟');
    await act(() => accept?.({ point: { x: 50, y: 60 } }));
    await act(() => timelineUiStore.seek(frameTimeMs(38), duration));
    await click('保存标定');
    expect(markers()).toHaveLength(0);
    await click('点鞋跟');
    await act(() => timelineUiStore.setPlaybackLoopRange({ startMs: frameTimeMs(22), endMs: frameTimeMs(38), enabled: true }, duration));
    await act(() => accept?.({ point: { x: 70, y: 80 } }));
    expect(host.textContent).not.toContain('重选鞋跟');
    await click('点鞋跟');
    await act(() => { editorProjectStore.editProject(prev => ({ ...prev, name: 'Edited by desktop command' })); });
    await act(() => accept?.({ point: { x: 90, y: 100 } }));
    expect(host.textContent).not.toContain('重选鞋跟');
    await click('点鞋跟');
    await act(() => accept?.({ point: { x: 200, y: 300 } }));
    await click('保存标定');
    expect(markers()[0]).toMatchObject({ timeMs: 1583, footContact: { heel: { x: 200, y: 300 },
      source: { version: `${project.id}/${IDS.shot}/manual`, frame: 38 } } });
  } finally {
    await act(() => root.unmount());
    host.remove();
    editorProjectStore.clear();
    timelineUiStore.setPlaybackLoopRange(null, duration);
    vi.unstubAllGlobals();
  }
});
