// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildProject, IDS } from './domain/testProject';
import { PathGlowControl } from '../../src/renderer/features/properties/PathGlowControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';

it('draws ordered local path points in the real inspector and adopts one effect-only history edit', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: async () => ({ ok: true, status: 'ready', dataUrl: 'data:image/png;base64,AA==' }) } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const project = buildProject();
  editor.open('/door.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([IDS.layerAsset]);
  const snapshot = editor.getEditingSnapshot()!;
  const shot = snapshot.project.shots[0]!;
  const layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
  try {
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: 0, suspended: false })));
    const svg = container.querySelector('svg')!;
    expect(svg).not.toBeNull();
    vi.spyOn(svg,'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, width: 100, height: 100 } as DOMRect);
    await act(async () => svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 40 })));
    await act(async () => svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 90, clientY: 80 })));
    const save = [...container.querySelectorAll('button')].find(row => row.textContent === '保存路径与四阶段')!;
    await act(async () => save.click());
    const current = editor.getEditingSnapshot()!;
    const newDoor = current.project.shots[0]!.layers.find(row => row.id === layer.id)!;
    expect(newDoor.effectStack?.[0]?.settings).toMatchObject({ kind: 'path-glow', points: [{ x: .2, y: .2 }, { x: .8, y: .6 }] });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(current.project.shots[0]!.timelineEvents).toEqual(shot.timelineEvents);
    expect(editor.undo()).toBe(true);
    expect(editor.getEditingSnapshot()!.project.shots).toEqual(project.shots);
  } finally {
    await act(async () => root.unmount()); editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});

it('shows registered artwork as unsupported instead of offering a misplaced local path', async () => {
  const { ProjectSchema } = await import('../../src/domain');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({
    ...shot, layers: shot.layers.map(row => row.id === IDS.layerAsset ? {
      ...row, source: { ...row.source, artworkRegistration: { x: 0, y: 0, scale: 2, rotationDeg: 30 } },
    } : row),
  })) });
  const rootNode = document.body.appendChild(document.createElement('div'));
  const root = createRoot(rootNode);
  editor.open('/registered-door.pandastage', project);
  try {
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!, layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: 0, suspended: false })));
    expect(rootNode.textContent).toContain('暂不支持已注册校准');
    expect(rootNode.querySelector('svg,textarea,button')).toBeNull();
  } finally {
    await act(async () => root.unmount()); editor.clear(); rootNode.remove(); vi.unstubAllGlobals();
  }
});
