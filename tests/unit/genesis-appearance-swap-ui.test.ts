// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, type ImageAsset } from '../../src/domain';
import { planCharacterAppearance, type CharacterAppearanceInput } from '../../src/domain/services/CharacterAppearanceService';
import { CharacterAppearanceSwapDialog } from '../../src/renderer/features/characters/CharacterAppearanceSwapDialog';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { IDS, buildProject } from './domain/testProject';

it('stages a whole-image choice in the real picker, cancels by Escape, then applies once on explicit confirmation', async () => {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const model = buildProject();
  const bundledFace = {
    ...model.assets.find(asset => asset.id === IDS.assetChar2)!,
    id: '10000000-0000-4000-8000-000000001677', name: '原替身高兴', relativePath: 'assets/old-genesis-happy.png',
    sha256: '76049ac5c9ec9abe50e1559ef51460bcb1f92343ce562ae02ab99c8826b94cda',
  };
  const project = ProjectSchema.parse({
    ...model, shots: [],
    assets: [...model.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })), bundledFace],
    characters: model.characters.map(character => character.mode === 'single-image'
      ? { ...character, appearanceStatus: 'placeholder', expressions: [...character.expressions,
        { id: '10000000-0000-4000-8000-000000001678', name: '高兴', assetId: bundledFace.id }] } : character),
  });
  const store = new EditorProjectStore();
  store.open('D:/genesis-appearance.pandastage', project);
  const apply = vi.fn(async (input: CharacterAppearanceInput) => {
    store.editProject(current => planCharacterAppearance(current, input).project, '兼容换源');
  });
  function TestSurface() {
    const [open, setOpen] = useState(true);
    const snapshot = store.getSnapshot()!;
    return open ? createElement(CharacterAppearanceSwapDialog, {
      snapshot, character: snapshot.project.characters[0]!, thumbnails: {},
      assets: snapshot.project.assets.filter((asset): asset is ImageAsset => asset.kind === 'image'),
      initialShotId: null, returnFocusTo: null, onThumbnailError: vi.fn(),
      onCancel: () => setOpen(false), onApply: async input => { await apply(input); setOpen(false); },
    }) : createElement('button', { onClick: () => setOpen(true) }, '重新打开');
  }
  const dialog = () => document.querySelector('[data-testid=character-resource-swap-dialog]');
  const option = () => dialog()?.querySelector<HTMLButtonElement>(`[data-asset-id="${IDS.assetChar2}"]`);
  const confirm = () => dialog()?.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]');
  try {
    act(() => root.render(createElement(TestSurface)));
    expect(confirm()?.disabled).toBe(true);
    act(() => option()?.click());
    expect(confirm()?.disabled).toBe(true);
    expect(dialog()?.textContent).toContain('旧替身表情「高兴」');
    expect(store.history.getSnapshot().undoCount).toBe(0);
    expect(store.getSnapshot()?.project.characters).toEqual(project.characters);
    act(() => dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(dialog()).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    act(() => host.querySelector('button')?.click());
    expect(confirm()?.disabled).toBe(true);
    act(() => option()?.click());
    const promotion = dialog()?.querySelector<HTMLInputElement>('input[type=checkbox]');
    expect(promotion?.checked).toBe(false);
    act(() => promotion?.click());
    expect(confirm()?.disabled).toBe(true);
    const faceChoice = [...dialog()!.querySelectorAll<HTMLSelectElement>('select')]
      .find(select => [...select.options].some(option => option.value === 'default'))!;
    act(() => {
      faceChoice.value = 'default';
      faceChoice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(confirm()?.disabled).toBe(false);
    await act(async () => confirm()?.click());
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ legacyFaceChoices: { [bundledFace.id]: 'default' } }));
    expect(dialog()).toBeNull();
    expect(store.getSnapshot()?.project.characters[0]).toMatchObject({ id: IDS.character, baseAssetId: IDS.assetChar2 });
    expect(store.getSnapshot()?.project.characters[0]?.appearanceStatus).toBeUndefined();
    expect(store.history.getSnapshot().undoCount).toBe(1);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project).toEqual(project);
  } finally {
    act(() => root.unmount());
    host.remove();
    delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});

it('opens a stage-launched appearance plan on the captured occurrence without editing the project', () => {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const model = buildProject();
  const layer = model.shots[0]!.layers.find(item => item.id === IDS.layerChar)!;
  const secondId = '60000000-0000-4000-8000-000000010069';
  const project = ProjectSchema.parse({ ...model, shots: model.shots.map(shot => ({
    ...shot, layers: [...shot.layers, { ...layer, id: secondId, name: '第二个出场', zIndex: layer.zIndex + 10 }],
  })) });
  const store = new EditorProjectStore();
  store.open('D:/appearance.pandastage', project);
  const apply = vi.fn();
  try {
    act(() => root.render(createElement(CharacterAppearanceSwapDialog, {
      snapshot: store.getSnapshot()!, character: project.characters[0]!,
      thumbnails: {}, assets: project.assets.filter((item): item is ImageAsset => item.kind === 'image'),
      initialShotId: IDS.shot, initialLayerId: secondId, preferInstance: true,
      returnFocusTo: null, onThumbnailError: vi.fn(), onCancel: vi.fn(), onApply: apply,
    })));
    const dialog = document.querySelector('[data-testid=character-resource-swap-dialog]');
    const selects = [...dialog!.querySelectorAll('select')];
    expect(selects.map(select => select.value)).toEqual(expect.arrayContaining(['instance', secondId]));
    expect(apply).not.toHaveBeenCalled();
    expect(store.history.getSnapshot().undoCount).toBe(0);
  } finally {
    act(() => root.unmount());
    host.remove();
    delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});
