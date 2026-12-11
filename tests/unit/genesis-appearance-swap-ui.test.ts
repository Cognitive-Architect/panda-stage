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

it('shows the donor-only slot in the shared borrowed rig and in a shot with mixed occurrences', async () => {
  const { CharacterService } = await import('../../src/domain/services/CharacterService');
  const { LayerService } = await import('../../src/domain/services/LayerService');
  const model = buildProject();
  const project = ProjectSchema.parse({ ...model, assets: model.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })) });
  const part = (label: string, drawOrder: number) => ({
    partId: crypto.randomUUID(), assetId: IDS.assetChar,
    source: { kind: 'manual' as const, sourceId: `fixture:${label}` },
    displayName: label, restTransform: { a: 1, b: 0, c: 0, d: 1, tx: drawOrder * 25, ty: 0 },
    imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
    visible: true, drawOrder, staticAdjustment: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0 },
  });
  const body = part('躯干', 0);
  const pack = part('借用结构才有的背包', 1);
  const characters = new CharacterService();
  const withOwner = characters.createAdaptiveParts(project, { name: '出场角色', parts: [body] });
  const owner = withOwner.characters.at(-1)!;
  const withDonor = characters.createAdaptiveParts(withOwner, { name: '借用来源', parts: [{ ...body, partId: crypto.randomUUID() }, pack] });
  const donor = withDonor.characters.at(-1)!;
  const layers = new LayerService();
  const original = layers.createFromAdaptiveCharacter(withDonor, IDS.shot, owner.id, { x: 460, y: 390 });
  const occurrence = layers.createFromAdaptiveCharacter(original.project, IDS.shot, owner.id, { x: 780, y: 390 });
  const input = { characterId: owner.id, rigDonorId: donor.id, choices: [] };
  const shared = planCharacterAppearance(occurrence.project, input).project;
  const mixed = planCharacterAppearance(occurrence.project, { ...input,
    scope: { kind: 'instance', shotId: IDS.shot, layerId: occurrence.layer.id } }).project;
  const store = new EditorProjectStore();
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const render = (p: typeof shared, key: string) => {
    store.open('D:/borrowed-appearance.pandastage', p);
    act(() => root.render(createElement(CharacterAppearanceSwapDialog, {
      key, snapshot: store.getSnapshot()!, character: p.characters.find(character => character.id === owner.id)!,
      thumbnails: {}, assets: p.assets.filter((item): item is ImageAsset => item.kind === 'image'),
      initialShotId: IDS.shot, returnFocusTo: null, onThumbnailError: vi.fn(), onCancel: vi.fn(), onApply: vi.fn(),
    })));
  };
  const dialog = () => document.querySelector('[data-testid=character-resource-swap-dialog]')!;
  const hasPack = () => [...dialog().querySelectorAll<HTMLOptionElement>('option')].some(option => option.value === pack.partId);
  try {
    render(shared, 'shared');
    expect(hasPack()).toBe(true);
    render(mixed, 'mixed');
    expect(hasPack()).toBe(false);
    const scope = [...dialog().querySelectorAll<HTMLSelectElement>('select')].find(select =>
      [...select.options].some(option => option.value === 'shot'))!;
    act(() => { scope.value = 'shot'; scope.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(hasPack()).toBe(true);
    expect(store.getSnapshot()?.project).toEqual(mixed);
    expect(store.history.getSnapshot().undoCount).toBe(0);
  } finally {
    act(() => root.unmount());
    host.remove();
    delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});
