// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FootContactControls, type RequestFootContactPick } from '../../src/renderer/features/timeline/FootContactControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectSchema } from '../../src/domain/models/project';
import { IDS, buildProject } from './domain/testProject';

it('preserves the original marker across suspension and allows only an explicit, re-marked move', async () => {
  const project = buildProject();
  editorProjectStore.open('foot-contact-controls', project);
  shotStore.select(IDS.shot);
  const duration = project.shots[0]!.durationMs;
  timelineUiStore.setPlaybackLoopRange({ startMs: frameTimeMs(20), endMs: frameTimeMs(38), enabled: true }, duration);
  timelineUiStore.seek(frameTimeMs(20), duration);
  let accept: Parameters<RequestFootContactPick>[1] | undefined;
  const onPick: RequestFootContactPick = (layer, apply) => { expect(layer).toBe(IDS.layerChar); accept = apply; };
  function Editor({ suspended }: { suspended?: boolean }) {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getEditingSnapshot);
    return createElement(FootContactControls, { shot: snapshot!.project.shots[0]!, layerId: IDS.layerChar,
      onPick, onClose() {}, suspended });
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
    await act(() => root.render(createElement(Editor, {})));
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
    await click('点前掌');
    const stale = accept;
    await act(() => root.render(createElement(Editor, { suspended: true })));
    expect(host.querySelector('[data-testid="foot-contact-controls"]')).toBeNull();
    await act(() => stale?.({ point: { x: 80, y: 100 } }));
    await act(() => root.render(createElement(Editor, {})));
    await act(() => stale?.({ point: { x: 80, y: 100 } }));
    expect(host.textContent).toContain('重选鞋跟');
    expect(host.textContent).not.toContain('重选前掌');
    await click('点前掌');
    await act(() => accept?.({ point: { x: 230, y: 310 } }));
    await click('保存标定');
    expect(markers()[0]).toMatchObject({ timeMs: 1583, footContact: { heel: { x: 200, y: 300 },
      forefoot: { x: 230, y: 310 }, source: { version: `${project.id}/${IDS.shot}/manual`, frame: 38 } } });
    const side = host.querySelector<HTMLSelectElement>('select[aria-label="左右脚"]')!;
    await act(() => { side.value = 'right'; side.dispatchEvent(new Event('change', { bubbles: true })); });
    const beforeSuspending = markers()[0];
    await act(() => root.render(createElement(Editor, { suspended: true })));
    await act(() => timelineUiStore.seek(frameTimeMs(30), duration));
    await act(() => root.render(createElement(Editor, {})));
    await click('保存标定');
    expect(markers()[0]).toEqual(beforeSuspending);
    expect(host.textContent).toContain('F38');
    await click('回 F38');
    await click('保存标定');
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
    expect(reopened.shots[0]!.timelineMarkers![0]).toMatchObject({ footContact: { side: 'right',
      heel: { x: 200, y: 300 }, forefoot: { x: 230, y: 310 } } });
    await click('点位留空');
    await click('保存标定');
    expect(markers()[0]?.footContact?.heel).toBeUndefined();
    expect(markers()[0]?.footContact?.forefoot).toBeUndefined();
    await act(() => { editorProjectStore.undo(); });
    expect(markers()[0]).toEqual(reopened.shots[0]!.timelineMarkers![0]);
    await act(() => timelineUiStore.seek(frameTimeMs(30), duration));
    await click('移到当前帧重标');
    await click('保存标定');
    expect(markers()[0]).toEqual(reopened.shots[0]!.timelineMarkers![0]);
    await click('点鞋跟');
    await act(() => accept?.({ point: { x: 260, y: 330 } }));
    await click('保存标定');
    expect(markers()[0]).toMatchObject({ id: beforeSuspending!.id, timeMs: frameTimeMs(30),
      footContact: { side: 'right', heel: { x: 260, y: 330 }, source: beforeSuspending!.footContact!.source } });
    expect(markers()[0]!.footContact?.forefoot).toBeUndefined();
  } finally {
    await act(() => root.unmount());
    host.remove();
    editorProjectStore.clear();
    timelineUiStore.setPlaybackLoopRange(null, duration);
    vi.unstubAllGlobals();
  }
});
