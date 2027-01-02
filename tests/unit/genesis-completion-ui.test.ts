// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectSchema, editCreativeIntent } from '../../src/domain';
import { GenesisCompletionPanel } from '../../src/renderer/features/assets/GenesisCompletionPanel';
import { GenesisScriptContext } from '../../src/renderer/features/shots/GenesisScriptContext';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { IDS, buildProject } from './domain/testProject';

let detach: (() => void) | undefined;
afterEach(() => {
  detach?.();
  editorProjectStore.clear();
  vi.unstubAllGlobals();
});

it('previews an explicitly selected visual without a write and confirms it alone from the resource panel', async () => {
  const seed = buildProject();
  const project = ProjectSchema.parse({ ...seed, shots: seed.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset
      ? { ...layer, locked: false, name: '待完善道具', visualPlaceholder: true } : layer),
  })) });
  const b = editCreativeIntent(project, IDS.shot, { kind: 'create', intent: { kind: 'sfx', name: '待绑定音效', startMs: 0, endMs: 250 } });
  editorProjectStore.open('/test/genesis-completion', b.project);
  const initial = editorProjectStore.getSnapshot()!;
  const genesisHealth = vi.fn(async ({ assetIds }: { assetIds: string[] }) =>
    ({ ok: true, health: Object.fromEntries(assetIds.map(id => [id, 'ready'])) }));
  const preview = vi.fn(() => true);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { genesisHealth } });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  detach = () => { act(() => root.unmount()); element.remove(); detach = undefined; };
  act(() => root.render(createElement(GenesisScriptContext.Provider, {
    value: { plan: vi.fn(), commit: vi.fn(), preview },
  }, createElement(GenesisCompletionPanel))));
  const click = (name: string) => act(async () => {
    const button = [...element.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === name);
    expect(button).toBeDefined();
    button!.click();
  });
  await click('完善素材');
  const select = element.querySelector<HTMLSelectElement>('select[aria-label="待完善道具的来源"]')!;
  expect(select).toBeDefined();
  act(() => { select.selectedIndex = 1; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('检查并预演所选');
  await click('播放候选');
  expect(preview).toHaveBeenCalledOnce();
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  await click('确认合法项');
  const after = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(after.layers.find(layer => layer.id === IDS.layerAsset)?.visualPlaceholder).toBeUndefined();
  expect(after.creativeIntents).toMatchObject([{ id: b.intentId }]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  act(() => editorProjectStore.undo());
  expect(editorProjectStore.getSnapshot()!.project).toEqual(initial.project);
});

it('defaults to exact matching copies, while allowing source changes and cancellation before restoring', async () => {
  const project = buildProject();
  editorProjectStore.open('/test/relink', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const first = crypto.randomUUID(), second = crypto.randomUUID(), third = crypto.randomUUID(), token = crypto.randomUUID();
  const planFolderRelink = vi.fn(async () => ({ ok: true as const, token, scanLimited: false, rows: [
    { assetId: IDS.assetBg, name: '背景', status: 'matched' as const, candidates: [{ id: first, label: 'bg.png' }], sameNameConflicts: 1 },
    { assetId: IDS.assetChar, name: '手型', status: 'matched' as const, candidates: [{ id: second, label: 'a.png' }, { id: third, label: 'b.png' }], sameNameConflicts: 0 },
  ] }));
  const applyFolderRelink = vi.fn(async () => ({ ok: true as const, rows: [{ assetId: IDS.assetChar, status: 'restored' as const }] }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { genesisHealth: vi.fn(async () => ({ ok: true, health: {} })) } });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  detach = () => { act(() => root.unmount()); element.remove(); detach = undefined; };
  act(() => root.render(createElement(GenesisScriptContext.Provider, {
    value: { plan: vi.fn(), commit: vi.fn(), preview: vi.fn(), planFolderRelink, applyFolderRelink },
  }, createElement(GenesisCompletionPanel))));
  const click = (name: string) => act(async () => {
    [...element.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === name)!.click();
  });
  await click('完善素材'); await click('从目录重连缺失素材');
  expect(element.textContent).toContain('同名不同内容');
  expect(element.textContent).toContain('多个内容一致的原文件副本，已默认匹配');
  const hand = () => element.querySelector<HTMLSelectElement>('select[aria-label="手型的原文件"]')!;
  expect(hand().value).toBe(second);
  expect(applyFolderRelink).not.toHaveBeenCalled();
  await click('取消重连');
  expect(applyFolderRelink).not.toHaveBeenCalled();
  await click('从目录重连缺失素材');
  expect(hand().value).toBe(second);
  await act(async () => { hand().value = third; hand().dispatchEvent(new Event('change', { bubbles: true })); });
  const bg = element.querySelector<HTMLSelectElement>('select[aria-label="背景的原文件"]')!;
  await act(async () => { bg.value = ''; bg.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('确认重连所选素材');
  expect(applyFolderRelink).toHaveBeenCalledWith(expect.objectContaining({ token, choices: [{ assetId: IDS.assetChar, candidateId: third }] }));
  applyFolderRelink.mockClear();
  await click('选目录自动接回同版原件');
  expect(element.textContent).toContain('同名不同内容');
  expect(applyFolderRelink).not.toHaveBeenCalled();
  await click('取消重连');
  const exact = await planFolderRelink();
  exact.rows[0]!.sameNameConflicts = 0;
  planFolderRelink.mockResolvedValueOnce(exact);
  await click('选目录自动接回同版原件');
  expect(applyFolderRelink).toHaveBeenCalledWith(expect.objectContaining({ token, choices: [
    { assetId: IDS.assetBg, candidateId: first }, { assetId: IDS.assetChar, candidateId: second },
  ] }));
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
});

it.each(['none','before','after','failed-recheck'])('rechecks only the chosen physical path plus aliases and retains latest unrelated health (file check: %s)', async (checkTiming) => {
  const project = buildProject();
  const chosen = project.assets.find(asset => asset.id === IDS.assetChar)!;
  chosen.relativePath = 'assets/hand.png';
  const alias = { ...chosen, id: crypto.randomUUID(), name: '同路径手型', relativePath: 'assets/./HAND.PNG' };
  const other = project.assets.find(asset => asset.id === IDS.assetChar2)!;
  other.name = '未选缺失原画'; other.relativePath = 'assets/other.png';
  const damaged = project.assets.find(asset => asset.id === IDS.assetBg)!;
  damaged.name = '既有损坏背景'; damaged.relativePath = 'assets/bg.png';
  const external = { ...chosen, id: crypto.randomUUID(), name: '后来外补的素材', relativePath: 'assets/external.png' };
  const extras = Array.from({ length: 43 }, (_, i) => ({ ...chosen, id: crypto.randomUUID(), name: '无关素材 ' + i, relativePath: `assets/other-${i}.png` }));
  const model = ProjectSchema.parse({ ...project, assets: [...project.assets, alias, external, ...extras] });
  editorProjectStore.open('/test/relink-scoped', model);
  const before = editorProjectStore.getSnapshot()!;
  let restored = false, externalReady = false, rejectRecheck = checkTiming === 'failed-recheck';
  const health = vi.fn(async ({ assetIds }: { assetIds: string[] }) => {
    if (restored && rejectRecheck) return { ok: false, message: '暂时无法复查' };
    return {
    ok: true, health: Object.fromEntries(assetIds.map(id => [id,
      id === external.id ? externalReady ? 'ready' : 'missing' : id === other.id ? 'missing' : id === damaged.id ? 'damaged' : id === chosen.id || id === alias.id ? restored ? 'ready' : 'missing' : 'ready'])),
  }; });
  const first = crypto.randomUUID(), token = crypto.randomUUID();
  const planFolderRelink = vi.fn(async () => ({ ok: true as const, token, scanLimited: false, rows: [
    { assetId: chosen.id, name: chosen.name, status: 'matched' as const, candidates: [{ id: first, label: 'hand.png' }], sameNameConflicts: 0 },
    { assetId: alias.id, name: alias.name, status: 'matched' as const, candidates: [{ id: first, label: 'hand.png' }], sameNameConflicts: 0 },
    { assetId: other.id, name: other.name, status: 'missing' as const, candidates: [], sameNameConflicts: 0 },
    { assetId: external.id, name: external.name, status: 'matched' as const, candidates: [{ id: first, label: 'external.png' }], sameNameConflicts: 0 },
  ] }));
  const applyFolderRelink = vi.fn(async () => { restored = true; return { ok: true as const, rows: [{ assetId: chosen.id, status: 'restored' as const }] }; });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { genesisHealth: health } });
  const element = document.createElement('div'); document.body.append(element);
  const root = createRoot(element);
  detach = () => { act(() => root.unmount()); element.remove(); detach = undefined; };
  await act(() => root.render(createElement(GenesisScriptContext.Provider, {
    value: { plan: vi.fn(), commit: vi.fn(), preview: vi.fn(), planFolderRelink, applyFolderRelink },
  }, createElement(GenesisCompletionPanel))));
  const click = (name: string) => act(async () => { [...element.querySelectorAll('button')].find(row => row.textContent === name)!.click(); });
  await click('完善素材');
  if (checkTiming === 'before' || checkTiming === 'failed-recheck') {
    await click('检查文件');
    expect(health).toHaveBeenCalledTimes(2);
    expect(element.textContent).toContain('既有损坏背景');
  }
  health.mockClear();
  await click('从目录重连缺失素材');
  if (checkTiming === 'after') {
    externalReady = true; // Outside the app, the file was recovered while the older plan stayed open.
    await click('检查文件');
    expect(health).toHaveBeenCalledTimes(2);
    expect(element.querySelector('section[aria-label="重连预览"]')).not.toBeNull();
    health.mockClear();
  }
  const externalInput = element.querySelector<HTMLSelectElement>('select[aria-label="后来外补的素材的原文件"]')!;
  act(() => { externalInput.value = ''; externalInput.dispatchEvent(new Event('change', { bubbles: true })); });
  const aliasInput = element.querySelector<HTMLSelectElement>('select[aria-label="同路径手型的原文件"]')!;
  act(() => { aliasInput.value = ''; aliasInput.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('确认重连所选素材');
  expect(applyFolderRelink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ choices: [{ assetId: chosen.id, candidateId: first }] }));
  expect(health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assetIds: [chosen.id, alias.id] }));
  expect(element.textContent).toContain('未选缺失原画');
  if (checkTiming === 'failed-recheck') {
    const pendingRow = (name: string) => [...element.querySelectorAll('li')].find(row => row.querySelector('strong')?.textContent === name);
    expect(pendingRow(chosen.name)?.textContent).toContain('待复查');
    expect(pendingRow(alias.name)?.textContent).toContain('待复查');
    expect(pendingRow(chosen.name)?.textContent).not.toContain('文件问题');
    expect(pendingRow(other.name)?.textContent).toContain('文件问题');
    expect(pendingRow(damaged.name)?.textContent).toContain('已损坏');
    rejectRecheck = false;
    health.mockClear();
    await click('重试复查已恢复素材');
    expect(health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assetIds: [chosen.id, alias.id] }));
    expect(pendingRow(alias.name)).toBeUndefined();
    expect(pendingRow(other.name)?.textContent).toContain('文件问题');
    expect(pendingRow(damaged.name)?.textContent).toContain('已损坏');
  }
  expect([...element.querySelectorAll('li > strong')].map(row => row.textContent)).not.toContain('同路径手型');
  if (checkTiming !== 'none') expect(element.textContent).toContain('既有损坏背景');
  const missingNames = [...element.querySelectorAll('li > strong')].map(row => row.textContent);
  if (checkTiming === 'after') expect(missingNames).not.toContain(external.name);
  else expect(missingNames).toContain(external.name);
  if (checkTiming !== 'failed-recheck') expect(element.textContent).toContain('恢复 1 项原文件');
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});
