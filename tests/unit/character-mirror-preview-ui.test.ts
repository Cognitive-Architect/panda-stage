// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, LayerService } from '../../src/domain';
import { CharacterMirrorPreview } from '../../src/renderer/features/properties/CharacterMirrorPreview';
import { CanvasPropertyPreviewContext, SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from '../../src/renderer/features/properties/CanvasPropertyPreview';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './domain/testProject';

it('presents only a disposable native candidate and expires on seek without undo or project writes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2);
  const base = new CharacterService().createAdaptiveParts(buildProject(), { name: 'Actor', parts });
  const { project, layer } = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, base.characters.at(-1)!.id, { x: 650, y: 450 });
  const raw = project.characters.at(-1)!;
  if (raw.mode !== 'adaptive-parts') throw Error('fixture');
  const character = raw;
  const shot = project.shots.find(row => row.id === IDS.shot)!;
  editorProjectStore.open('D:/mirror-preview', project);
  selectionStore.setSelectedLayerIds([layer.id], layer.id);
  const snapshot = editorProjectStore.getSnapshot()!;
  let displayed: CanvasPropertyPreview | null = null;
  function Host() {
    const [draft, setDraft] = useState<CanvasPropertyPreview | null>(null);
    displayed = draft;
    return createElement(SetCanvasPropertyPreviewContext.Provider, { value: setDraft },
      createElement(CanvasPropertyPreviewContext.Provider, { value: draft },
        createElement(CharacterMirrorPreview, { snapshot, shot, layer, character, disabled: false })));
  }
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  try {
    await act(async () => { timelineUiStore.seek(0, shot.durationMs); root.render(createElement(Host)); });
    await act(async () => { host.querySelector('details')!.open = true; host.querySelector('details')!.dispatchEvent(new Event('toggle')); });
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => button('试看整体与图案反射').click());
    const preview = displayed as CanvasPropertyPreview | null;
    expect(preview?.project.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === layer.id)!.characterPartOverrides?.[parts[0]!.partId]?.visual?.alignment.a).toBe(-1);
    expect(host.textContent).toContain('两时刻图案手性与镜像中点成立');
    await act(async () => button('试看原样').click());
    expect((displayed as CanvasPropertyPreview | null)?.project).toBe(snapshot.project);
    await act(async () => timelineUiStore.seek(500, shot.durationMs));
    expect(displayed).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals();
  }
});
