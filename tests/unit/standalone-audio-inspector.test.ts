// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AudioClipService, ProjectSchema } from '../../src/domain';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { audioClipSelectionStore } from '../../src/renderer/stores/audioClipSelectionStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

it('trims the selected audio clip through the docked inspector and undoes it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const source = buildProject();
  const assetId = '10000000-0000-4000-8000-000000000777';
  const project = new AudioClipService().create(ProjectSchema.parse({
    ...source, assets: [...source.assets, {
      id: assetId, name: 'Ambient', kind: 'audio', relativePath: 'assets/ambient.wav',
      mimeType: 'audio/wav', durationMs: 2000, metadata: { status: 'ready', warnings: [] },
    }],
  }), { shotId: IDS.shot, assetId, role: 'bgm', startMs: 500 });
  const clipId = project.shots[0]!.audioClips[0]!.id;
  const clip = () => editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    editorProjectStore.open('D:/test-audio-properties', project);
    shotStore.select(IDS.shot);
    audioClipSelectionStore.select(clipId);
    await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, { embedded: true, shellMode: 'landscape' })));
    const input = container.querySelector<HTMLInputElement>('[aria-label="裁剪入点（ms）"]')!;
    await act(async () => {
      input.closest('details')!.open = true;
      input.focus();
      input.value = '825';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      input.blur();
    });
    expect(clip()).toMatchObject({ startMs: 825, endMs: 2500, offsetMs: 325 });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await act(async () => { editorProjectStore.undo(); });
    expect(clip()).toMatchObject({ startMs: 500, endMs: 2500, offsetMs: 0 });
  } finally {
    await act(async () => root.unmount());
    audioClipSelectionStore.clear();
    editorProjectStore.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
