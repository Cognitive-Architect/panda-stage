// @vitest-environment happy-dom
import { act, createElement, Fragment, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { ShotManager, type ShotWorkspaceView } from '../../src/renderer/features/shots/ShotManager';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { scenePreviewStore } from '../../src/renderer/stores/scenePreviewStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject } from './domain/testProject';

it('previews without writing and commits the included subset once while retaining unfinished drafts', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const before = buildProject();
  editorProjectStore.open('D:/quick-scene', before);
  function Workspace() {
    const [view, setView] = useState<ShotWorkspaceView>('auto-scene');
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
    return createElement(Fragment, null,
      createElement('button', { type: 'button', 'data-enter': true, onClick: () => setView('auto-scene') }, 'Open'),
      createElement(ShotManager, { snapshot, view, onViewChange: setView }));
  }
  const click = async (selector: string) => {
    const element = host.querySelector<HTMLElement>(selector);
    expect(element).not.toBeNull();
    await act(async () => element!.click());
  };
  const buttonText = (label: string) => Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === label);
  try {
    await act(async () => root.render(createElement(Workspace)));
    expect(host.querySelector('[data-testid="auto-scene-input"]')?.hasAttribute('hidden')).toBe(true);
    await act(async () => buttonText('新增草稿镜头')!.click());
    await act(async () => buttonText('新增草稿镜头')!.click());
    await click('input[aria-label="纳入 新镜头 2"]');
    await act(async () => buttonText('新镜头')!.click());
    await click('button[aria-label^="背景："]');
    await act(async () => buttonText('背景')!.click());
    await click('button[aria-label="复制草稿"]');
    await act(async () => buttonText('预览当前草稿')!.click());
    const copied = scenePreviewStore.getSnapshot();
    expect(copied?.previewShotName).toBe('新镜头 副本');
    const copyShot = copied?.previewProject.shots.find(shot => shot.id === copied.previewShotId);
    expect(copyShot?.backgroundLayerId).not.toBeNull();
    expect(copyShot?.layers.find(layer => layer.id === copyShot.backgroundLayerId)?.source).toMatchObject({ kind: 'asset' });
    await act(async () => buttonText('结束预览')!.click());
    await click('button[aria-label="删除草稿"]');
    await act(async () => buttonText('新镜头')!.click());
    await act(async () => buttonText('预览当前草稿')!.click());
    expect(scenePreviewStore.getSnapshot()?.previewShotName).toBe('新镜头');
    expect(editorProjectStore.getSnapshot()?.revision).toBe(0);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await click('[data-testid="auto-scene-confirm"]');
    expect(scenePreviewStore.getSnapshot()).toBeNull();
    const generated = editorProjectStore.getSnapshot()!.project;
    expect(generated.shots).toHaveLength(before.shots.length + 1);
    expect(generated.shots.at(-1)?.name).toBe('新镜头');
    expect(shotStore.getCurrentShotId()).toBe(generated.shots.at(-1)?.id);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await click('[data-enter]');
    expect(host.querySelector<HTMLInputElement>('input[aria-label="纳入 新镜头 2"]')?.checked).toBe(false);
    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()?.project.shots).toHaveLength(before.shots.length);
    await act(async () => { editorProjectStore.redo(); });
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()?.project))).shots.at(-1)?.name).toBe('新镜头');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
