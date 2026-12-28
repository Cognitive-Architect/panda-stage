// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterMotionService, CharacterService, LayerService, ProjectSchema } from '../../src/domain';
import { editShotTake, listShotTakes, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { readShotTake } from '../../src/domain/services/RehearsalChanges';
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
  const { project: placed, layer } = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, base.characters.at(-1)!.id, { x: 650, y: 450 });
  const project = ProjectSchema.parse({ ...placed, characters: placed.characters.map(row => row.id === base.characters.at(-1)!.id
    ? { ...row, bodyPoses: [{ id: crypto.randomUUID(), name: '指定身体姿势', parts: [{ partId: parts[0]!.partId, properties: { 'transform.offsetX': 40 } }] }] } : row) });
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
    expect(host.textContent).toContain('观察帧图案手性与镜像中点成立');
    // The separate body mode reuses the exact pose planner and deliberately
    // does not adopt a protected authored part's mirrored movement.
    const pick = host.querySelector<HTMLSelectElement>('[aria-label="镜像对象"]')!;
    await act(async () => { pick.value = 'body'; pick.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(displayed).toBeNull();
    await act(async () => button('试看姿势原向与镜像').click());
    expect((displayed as CanvasPropertyPreview | null)?.project.shots[0]!.layers.find(l => l.id === layer.id)!.flipX).toBe(layer.flipX);
    expect(button('保存为独立镜像候选').disabled).toBe(true);
    expect(host.textContent).toContain('保护部件');
    await act(async () => { pick.value = 'whole'; pick.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button('试看整体与图案反射').click());
    await act(async () => button('试看原样').click());
    expect((displayed as CanvasPropertyPreview | null)?.project).toBe(snapshot.project);
    expect(button('保存为独立镜像候选').disabled).toBe(true);
    await act(async () => timelineUiStore.seek(500, shot.durationMs));
    expect(displayed).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    // Re-run at the second position, then retain the actual protected native candidate.
    await act(async () => button('试看整体与图案反射').click());
    await act(async () => button('保存为独立镜像候选').click());
    const stored = editorProjectStore.getSnapshot()!.project;
    expect(stored.shots).toEqual(project.shots);
    expect(stored.characters).toEqual(project.characters);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const takes = listShotTakes(stored, shot.id)!;
    const original = takes.find(take => take.active)!;
    const alternate = takes.find(take => !take.active)!;
    const candidate = editShotTake(stored, shot.id, { kind: 'switch', takeId: alternate.id });
    expect(candidate.shots.find(s => s.id === shot.id)!.layers.find(l => l.id === layer.id)!
      .characterPartOverrides?.[parts[0]!.partId]?.visual?.alignment.a).toBe(-1);
    const handAdjusted = preserveShotTakes(candidate, new CharacterMotionService().apply(candidate,
      { shotId: shot.id, layerId: layer.id, partId: parts[1]!.partId, timeMs: 500, autoKey: true }, { 'transform.offsetX': 21 }));
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(handAdjusted)));
    const reopenedOriginal = editShotTake(reopened, shot.id, { kind: 'switch', takeId: original.id });
    expect(reopenedOriginal.shots).toEqual(project.shots);
    expect(reopenedOriginal.characters).toEqual(project.characters);
    const mirrorTake = reopenedOriginal.shotTakes!.find(s => s.shotId === shot.id)!.takes.find(t => t.id === alternate.id)!;
    expect(readShotTake(reopenedOriginal.shots.find(s => s.id === shot.id)!, mirrorTake.overrides))
      .toEqual(handAdjusted.shots.find(s => s.id === shot.id));
  } finally {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals();
  }
});
