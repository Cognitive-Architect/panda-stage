// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { sceneCameraCutFixture } from '../helpers/sceneCameraCutFixture';
import { IDS } from './domain/testProject';
import { DirectorCameraPanel } from '../../src/renderer/features/shots/DirectorCameraPanel';
import { GenesisScriptContext } from '../../src/renderer/features/shots/GenesisScriptContext';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { editorialClock } from '../../src/domain/selectors/editorialClock';

it('creator can audition two independent framing choices, cancel, then commit the chosen occurrence through one native undo', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { base, input, targetId } = sceneCameraCutFixture();
  editorProjectStore.open('director-camera-gui.pandastage', base);
  const snapshot = editorProjectStore.getSnapshot()!;
  const sequence = snapshot.project.editorialSequences!.find(row => row.id === input.sourceSequenceId)!;
  const preview = vi.fn(() => true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const select = (label: string, value: string) => {
    const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
    node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const button = (text: string) => [...host.querySelectorAll('button')].find(row => row.textContent === text)!;
  try {
    await act(async () => root.render(createElement(GenesisScriptContext.Provider,
      { value: { plan: vi.fn(), commit: vi.fn(), preview } }, createElement(DirectorCameraPanel, { snapshot, sequence, disabled: false }))));
    await act(async () => select('出镜', targetId));
    await act(async () => select('演员', IDS.layerChar));
    await act(async () => button('试拍候选').click());
    expect(preview).toHaveBeenCalledTimes(1);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(async () => button('放弃').click());
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(async () => select('取景', 'wide'));
    await act(async () => button('试拍候选').click());
    expect(preview).toHaveBeenCalledTimes(2);
    await act(async () => button('采纳本次出镜').click());
    const after = editorProjectStore.getSnapshot()!.project;
    const span = editorialClock({ ...after, activeEditorialSequenceId: sequence.id }).spans[1]!;
    expect(span.occurrence?.id).toBe(targetId);
    expect(span.shot.camera?.mode).toBe('hybrid');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(snapshot.project);
  } finally { await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
