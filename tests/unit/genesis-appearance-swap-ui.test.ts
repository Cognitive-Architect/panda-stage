// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, type ImageAsset } from '../../src/domain';
import { planCharacterAppearance, type CharacterAppearanceInput } from '../../src/domain/services/CharacterAppearanceService';
import { CharacterManager } from '../../src/renderer/features/characters/CharacterManager';
import { CharacterAppearanceSwapDialog } from '../../src/renderer/features/characters/CharacterAppearanceSwapDialog';
import { EditorProjectStore, editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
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

it('locks the knee fallback picker to whole art on its captured occurrence', async () => {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), store = new EditorProjectStore();
  const fixture = buildBoneFixture();
  const project = ProjectSchema.parse({ ...fixture.project,
    assets: fixture.project.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })) });
  const shot = project.shots.find(row => row.id === fixture.shotId)!;
  const layer = shot.layers.find(row => row.id === fixture.layerId)!;
  if (layer.source.kind !== 'character') throw new Error('expected character');
  const id = layer.source.characterId;
  const assetList = project.assets.filter((item): item is ImageAsset => item.kind === 'image');
  store.open('D:/knee-fallback.pandastage', project);
  const apply = vi.fn(async (input: CharacterAppearanceInput) => {
    const plan = planCharacterAppearance(store.getSnapshot()!.project, input);
    store.updateProject(plan.project, '整图替代');
  });
  try {
    act(() => root.render(createElement(CharacterAppearanceSwapDialog, {
      snapshot: store.getSnapshot()!, character: project.characters.find(row => row.id === id)!,
      thumbnails: {}, assets: assetList, initialShotId: shot.id, initialLayerId: layer.id,
      preferInstance: true, wholeFallback: true, returnFocusTo: null, onThumbnailError: vi.fn(),
      onCancel: vi.fn(), onApply: apply,
    })));
    const dialog = document.querySelector('[data-testid=character-resource-swap-dialog]')!;
    const selects = [...dialog.querySelectorAll('select')];
    for (const value of ['instance', layer.id, 'whole']) expect(selects.find(control => control.value === value)?.disabled).toBe(true);
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')!;
    expect(confirm.disabled).toBe(true);
    const first = dialog.querySelector<HTMLButtonElement>('button[data-asset-id]')!;
    const before = JSON.stringify(store.getSnapshot()!.project);
    act(() => first.click());
    expect(JSON.stringify(store.getSnapshot()!.project)).toBe(before);
    expect(apply).not.toHaveBeenCalled();
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      rigAppearance: 'whole', scope: { kind: 'instance', shotId: shot.id, layerId: layer.id },
    }), undefined);
    expect(store.getSnapshot()?.project.characters).toEqual(project.characters);
    expect(store.getSnapshot()?.project.shots[0]?.layers.filter(row => row.id !== layer.id))
      .toEqual(project.shots[0]?.layers.filter(row => row.id !== layer.id));
    expect(store.history.getSnapshot().undoCount, dialog.textContent ?? '').toBe(1);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project).toEqual(project);
  } finally {
    act(() => root.unmount());
    host.remove();
    delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});

it('refuses a whole-knee fallback if the captured target changes while media is checked', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let resolveRead!: (value: { ok: true }) => void;
  const readCanvasImage = vi.fn(() => new Promise<{ ok: true }>(resolve => { resolveRead = resolve; }));
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage, readThumbnail: vi.fn(async () => ({ ok: false, error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING' } })) } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), fixture = buildBoneFixture();
  const project = ProjectSchema.parse({ ...fixture.project,
    assets: fixture.project.assets.map(asset => ({ ...asset, sha256: 'b'.repeat(64) })) });
  const shot = project.shots.find(row => row.id === fixture.shotId)!;
  const layer = shot.layers.find(row => row.id === fixture.layerId)!;
  if (layer.source.kind !== 'character') throw new Error('expected character');
  editorProjectStore.open('D:/stale-knee-fallback.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  let current = true;
  const launch = { shotId: shot.id, layerId: layer.id, characterId: layer.source.characterId,
    wholeFallback: { isCurrent: () => current, returnFocusTo: host } };
  try {
    await act(() => root.render(createElement(CharacterManager, { snapshot, view: 'list', appearanceLaunch: launch })));
    const dialog = document.querySelector('[data-testid=character-resource-swap-dialog]')!;
    const first = dialog.querySelector<HTMLButtonElement>('button[data-asset-id]')!;
    await act(() => first.click());
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')!;
    expect(confirm.disabled).toBe(false);
    await act(() => confirm.click());
    expect(readCanvasImage).toHaveBeenCalled();
    await act(() => { current = false; resolveRead({ ok: true }); });
    expect(dialog.textContent).toContain('替换目标已变化');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(() => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('offers selective supplemental parts on the chosen occurrence and applies exactly one edit', async () => {
  const { CharacterService, LayerService } = await import('../../src/domain');
  const { withBones } = await import('../helpers/boneTreeFixtures');
  const base = buildBoneFixture(2);
  let project = ProjectSchema.parse({ ...base.project, assets: base.project.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })) });
  const owner = project.characters.find(row => row.id === base.characterId)!;
  if (owner.mode !== 'adaptive-parts') throw new Error('Expected rig fixture');
  const rootBone = { id: crypto.randomUUID(), parentBoneId: null, partId: owner.parts[0]!.partId, restLocal: { x: 0, y: 0, rotationDeg: 0 } };
  project = withBones(project, owner.id, [rootBone]);
  const sourceBody = { ...owner.parts[0]!, partId: crypto.randomUUID() };
  const hand = { ...sourceBody, partId: crypto.randomUUID(), source: { kind: 'manual' as const, sourceId: 'trial-hand' }, displayName: '补手', drawOrder: 1 };
  const donor = new CharacterService().createAdaptiveParts(project, { name: '现有补件来源', parts: [sourceBody, hand] });
  const donorId = donor.characters.at(-1)!.id;
  const donorRoot = { ...rootBone, id: crypto.randomUUID(), partId: sourceBody.partId };
  project = withBones(donor, donorId, [donorRoot, { id: crypto.randomUUID(), partId: hand.partId, parentBoneId: donorRoot.id,
    restLocal: { x: 150, y: 0, rotationDeg: 0 }, semanticSlot: 'hand.R' }]);
  const second = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, owner.id, { x: 900, y: 500 });
  project = second.project;
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const store = new EditorProjectStore();
  store.open('D:/trial.pandastage', project);
  const apply = vi.fn(async (input: CharacterAppearanceInput) => store.editProject(p => planCharacterAppearance(p, input).project, '试装'));
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    act(() => root.render(createElement(CharacterAppearanceSwapDialog, { snapshot: store.getSnapshot()!,
      character: store.getSnapshot()!.project.characters.find(row => row.id === owner.id)!, thumbnails: {},
      assets: project.assets.filter((row): row is ImageAsset => row.kind === 'image'),
      initialShotId: IDS.shot, initialLayerId: second.layer.id, preferInstance: true, returnFocusTo: null,
      onThumbnailError: vi.fn(), onCancel: vi.fn(), onApply: async input => { await apply(input); } })));
    const dialog = document.querySelector('[data-testid=character-resource-swap-dialog]')!;
    const select = [...dialog.querySelectorAll('select')].find(row => [...row.options].some(opt => opt.value === 'local:' + donorId))!;
    act(() => { select.value = 'local:' + donorId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const option = (label: string) => [...dialog.querySelectorAll('label')].find(node => node.textContent?.includes(label))?.querySelector<HTMLInputElement>('input[type=checkbox]');
    const strictMode = option('仅完整表演时换角')!;
    expect(strictMode.checked).toBe(false);
    act(() => strictMode.click());
    expect(dialog.textContent).toContain('完整迁移的工程合同通过');
    expect(dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')!.disabled).toBe(true);
    expect(dialog.textContent).toContain('等待当前前后画面完整绘制');
    expect(apply).not.toHaveBeenCalled();
    act(() => strictMode.click());
    act(() => option('保留原骨骼，只补所选部件')?.click());
    act(() => option('补手')?.click());
    const assemblyPicture = option('核对本次局部装配的正式画面后采用')!;
    act(() => assemblyPicture.click());
    expect(dialog.textContent).toContain('等待当前前后画面完整绘制');
    expect(dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')!.disabled).toBe(true);
    expect(apply).not.toHaveBeenCalled();
    // The existing independent supplement operation remains legal.
    act(() => assemblyPicture.click());
    expect(store.getSnapshot()!.project).toEqual(project);
    expect(store.history.getSnapshot().undoCount).toBe(0);
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')?.click());
    expect(apply).toHaveBeenCalledOnce();
    expect(store.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === second.layer.id)?.characterAppearance?.rig).toMatchObject({
      supplementVisibility: {}, parts: expect.arrayContaining([expect.objectContaining({ partId: hand.partId })]),
    });
    expect(store.getSnapshot()!.project.characters).toEqual(project.characters);
    expect(store.history.getSnapshot().undoCount).toBe(1);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(project);
  } finally {
    act(() => root.unmount()); host.remove(); delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});

it('chooses a missing empty joint explicitly instead of replacing a donor rig', async () => {
  const { handoffFixture } = await import('../helpers/propHandoffFixture');
  const { LayerService } = await import('../../src/domain');
  const { project: base, input, shotId } = handoffFixture();
  const donorLayer = base.shots.find(shot => shot.id === shotId)!.layers.find(row => row.id === input.first.actorId)!;
  if (donorLayer.source.kind !== 'character') throw Error('Fixture needs actor');
  const donorId = donorLayer.source.characterId, donor = base.characters.find(row => row.id === donorId)!;
  if (donor.mode !== 'adaptive-parts') throw Error('Fixture needs rig');
  const hand = donor.bones!.find(bone => bone.id === input.first.handId)!;
  const elbow = donor.bones!.find(bone => bone.id === hand.parentBoneId)!;
  const ownerId = crypto.randomUUID(), voiceId = crypto.randomUUID();
  const owner = { ...donor, id: ownerId, name: '缺关节', defaultVoiceProfileId: voiceId,
    bones: donor.bones!.filter(bone => bone !== elbow).map(bone => bone === hand ? { ...bone,
      parentBoneId: elbow.parentBoneId, restLocal: { x: hand.restLocal.x + elbow.restLocal.x, y: hand.restLocal.y + elbow.restLocal.y, rotationDeg: 0 } } : bone) };
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })), characters: [...base.characters, owner], voiceProfiles: [...base.voiceProfiles,
    { ...base.voiceProfiles.find(row => row.id === donor.defaultVoiceProfileId)!, id: voiceId, characterId: ownerId }] });
  const placement = new LayerService().createFromAdaptiveCharacter(project, shotId, ownerId, { x: 1200, y: 500 });
  const store = new EditorProjectStore(); store.open('/joint', placement.project);
  const apply = vi.fn(async (input: CharacterAppearanceInput) => store.editProject(p => planCharacterAppearance(p, input).project, '补关节'));
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(CharacterAppearanceSwapDialog, { snapshot: store.getSnapshot()!, character: owner,
      thumbnails: {}, assets: project.assets.filter((row): row is ImageAsset => row.kind === 'image'), initialShotId: shotId,
      initialLayerId: placement.layer.id, preferInstance: true, returnFocusTo: null, onThumbnailError: vi.fn(), onCancel: vi.fn(),
      onApply: async input => { await apply(input); } })));
    const dialog = document.querySelector('[data-testid=character-resource-swap-dialog]')!;
    const select = [...dialog.querySelectorAll('select')].find(row => [...row.options].some(opt => opt.value === 'local:' + donorId))!;
    await act(async () => { select.value = 'local:' + donorId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const option = (label: string) => [...dialog.querySelectorAll('label')].find(node => node.textContent?.includes(label))?.querySelector<HTMLInputElement>('input[type=checkbox]');
    const strict = option('仅完整表演时换角')!;
    expect(strict.checked).toBe(false);
    await act(async () => strict.click());
    expect(dialog.textContent).toContain('来源骨骼的身份冲突');
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')!;
    expect(confirm.disabled).toBe(true);
    await act(async () => confirm.click());
    expect(apply).not.toHaveBeenCalled();
    await act(async () => strict.click());
    await act(async () => option('保留原骨骼，只补所选部件')!.click());
    await act(async () => option('只补空关节')!.click());
    await act(async () => option(elbow.name!)!.click());
    expect(store.history.getSnapshot().undoCount).toBe(0);
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')!.click());
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ rigSupplement: { partIds: [], jointIds: [elbow.id] }, scope: { kind: 'instance', shotId, layerId: placement.layer.id } }));
    expect(store.getSnapshot()!.project.characters).toEqual(placement.project.characters);
    const rig = store.getSnapshot()!.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === placement.layer.id)?.characterAppearance?.rig;
    expect(rig && rig.bones).toEqual(expect.arrayContaining(donor.bones!));
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
