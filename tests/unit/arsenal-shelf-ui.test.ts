// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildProjectWithAnimation, IDS } from './domain/testProject';
import { usageLabels } from '../../src/renderer/features/assets/ArsenalImpact';
import { comparisonBox, handoffCandidates, handoffObservation } from '../../src/renderer/features/assets/ArsenalCompare';
import { editCard } from '../../src/renderer/features/assets/ArsenalBatch';
import { ArsenalAccess } from '../../src/renderer/features/assets/ArsenalAccess';
import { ArsenalShelf } from '../../src/renderer/features/assets/ArsenalShelf';
import { ArsenalShelfTransfer } from '../../src/renderer/features/assets/ArsenalShelfTransfer';
import { ArsenalActor } from '../../src/renderer/features/assets/ArsenalActor';
import type { Invoke } from '../../src/renderer/features/assets/FlaPictureGrid';
import type { ArsenalCard, ArsenalFilter } from '../../src/shared/fla-library-api';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';

it('allows source-only preferences on inherited permission scopes without sending new cap values', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const onSave = vi.fn(async () => true), onSavePreferences = vi.fn(async () => true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalAccess, {
      scope: { level: 4, inherited: true, projectId: crypto.randomUUID(), visualRemaining: 7, externalAnalysis: true },
      disabled: false, onSave, onSavePreferences,
    })));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label=助手权限]')!.click());
    expect(host.querySelector<HTMLSelectElement>('[aria-label=助手操作上限]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLSelectElement>('[aria-label=入镜工程]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>('[aria-label=视觉查找剩余件数]')!.disabled).toBe(true);
    const priority = host.querySelector<HTMLInputElement>('[aria-label=来源优先级]')!;
    priority.value = '12';
    host.querySelector<HTMLInputElement>('input[name=externalAnalysis]')!.checked = false;
    await act(async () => priority.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(onSave).not.toHaveBeenCalled();
    expect(onSavePreferences).toHaveBeenCalledWith({ sourcePriority: 12, externalAnalysis: false });
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('traces only the original symbol to current still and animated layers without touching the project', async () => {
  const project = buildProjectWithAnimation();
  const image = project.assets.find(asset => asset.id === IDS.assetBg)!;
  if (image.kind !== 'image') throw Error('expected a background');
  const digest = 'b'.repeat(64);
  image.flaSnapshot = { sourceBasename: 'a.fla', sourceSha256: digest, sourceLibraryItemName: '夜市/灯',
    targetName: '灯', selectedFrameIndex: 0, renderTargetId: 'light', previewSha256: 'a'.repeat(64) };
  const animation = project.animations[0]!;
  animation.source.targetKind = 'graphic-symbol';
  animation.source.targetName = '灯';
  const layer = project.shots[0]!.layers.find(item => item.id === IDS.layerAsset)!;
  layer.source = { kind: 'animation', animationId: animation.id } as typeof layer.source;
  // An actual referenced legacy animation display label is not exact provenance.
  expect(usageLabels(project, new Set([animation.source.sha256 + ':灯']))).toEqual([]);
  animation.source.sourceLibraryItemName = '夜市/灯';
  const before = JSON.stringify(project);
  expect(usageLabels(project, new Set(['c'.repeat(64) + ':夜市/灯', digest + ':灯']))).toEqual([]);
  const labels = usageLabels(project, new Set([digest + ':夜市/灯']));
  expect(labels).toEqual([expect.stringContaining('背景'), expect.stringContaining('道具')]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const card: ArsenalCard = { id: crypto.randomUUID(), source: 'director', candidate: {
    libraryItemName: '夜市/灯', code: 'AAA00001', relativePath: '街道/灯笼.zip', archiveEntry: '小样/a.fla', sourceVersion: 'v1',
  }, frameIndex: 0, frameCount: 3, decision: 'keep', favorite: false, approved: false, note: '', tags: [] };
  const invoke: Invoke = vi.fn(async op => {
    if (op.kind !== 'shelf') throw Error('Unexpected source read');
    if (op.action.type === 'actor-impact') return { kind: 'shelf' as const, items: [], next: null,
      impact: [{ id: card.id, cards: 1, confirmed: 0, sourceSha256: digest }] };
    return { kind: 'shelf' as const, offline: true as const, items: [card], next: null };
  });
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(ArsenalShelf, {
      project, invoke, query: '', onPick: vi.fn(), isSelected: () => false, locked: false, revision: 0,
    })));
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label=来源与使用记录]')!.click());
    const history = el.querySelector('[aria-label=素材来源]')!;
    expect(history.textContent).toContain('街道/灯笼.zip');
    expect(history.textContent).toContain('小样/a.fla');
    expect(history.textContent).toContain('当前工程引用 2 处');
    expect(history.textContent).toContain('道具');
    expect(history.querySelector('[aria-label=查找原件]')).toBeNull();
    expect(JSON.stringify(project)).toBe(before);
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('aligns visible feet despite transparent margins and preserves ratios in original-size mode', () => {
  const actor = { width: 1000, height: 2000, area: { x: .2, y: .25, width: .6, height: .5 } };
  const prop = { width: 1800, height: 500, area: { x: 0, y: 0, width: 1, height: 1 } };
  const a = comparisonBox(actor, prop, false), b = comparisonBox(prop, actor, false);
  expect(a.height * .5).toBeCloseTo(b.height);
  expect(a.top + a.height * .75).toBeCloseTo(b.top + b.height);
  expect(b.left).toBeGreaterThanOrEqual(0);
  expect(b.left + b.width).toBeLessThanOrEqual(100);
  const x = comparisonBox(actor, prop, true), y = comparisonBox(prop, actor, true);
  expect(x.height * .5 / y.height).toBeCloseTo(2);
  expect(x.left + x.width / 2).toBeCloseTo(50);
  expect(x.top + x.height * .75).toBeCloseTo(y.top + y.height);
});

it('aligns explicit ground points at one baseline without cropping lower artwork or changing original proportions', () => {
  const actor = { width: 1000, height: 2000, area: { x: .2, y: .2, width: .6, height: .7 }, ground: .65 };
  const prop = { width: 1800, height: 500, area: { x: .1, y: .1, width: .8, height: .8 }, ground: .8 };
  const a = comparisonBox(actor, prop, true), b = comparisonBox(prop, actor, true);
  expect(a.top + a.height * actor.ground).toBeCloseTo(b.top + b.height * prop.ground, 10);
  expect(a.height / b.height).toBeCloseTo(actor.height / prop.height, 10);
  for (const [box, value] of [[a, actor], [b, prop]] as const) {
    expect(box.top + box.height * value.area.y).toBeGreaterThanOrEqual(2 - 1e-8);
    expect(box.top + box.height * (value.area.y + value.area.height)).toBeLessThanOrEqual(98 + 1e-8);
    expect(box.width * 1.5 / box.height).toBeCloseTo(value.width / value.height, 10);
  }
  const uniformA = comparisonBox(actor, prop, false), uniformB = comparisonBox(prop, actor, false);
  expect(uniformA.top + uniformA.height * actor.ground).toBeCloseTo(uniformB.top + uniformB.height * prop.ground, 10);
  expect(uniformA.height * actor.area.height).toBeCloseTo(uniformB.height * prop.area.height, 10);
  const defaultA = comparisonBox({ ...actor, ground: undefined }, { ...prop, ground: undefined }, true);
  const scale = Math.min(144 / Math.max(actor.width * actor.area.width, prop.width * prop.area.width),
    96 / Math.max(actor.height * actor.area.height, prop.height * prop.area.height));
  expect(defaultA).toEqual({ width: actor.width * scale / 1.5, height: actor.height * scale,
    left: 50 - actor.width * scale / 1.5 * (actor.area.x + actor.area.width / 2),
    top: 98 - actor.height * scale * (actor.area.y + actor.area.height) });
});

it('saves a live search, adds tags without replacing earlier labels, and undoes the batch', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let filters: ArsenalFilter[] = [];
  let agentAccess = { level: 5, inherited: false };
  let agentPreview: 'allowed' | 'blocked' = 'allowed';
  const cards: ArsenalCard[] = ['侠客', '女侠'].map((libraryItemName, index) => ({
    id: crypto.randomUUID(), source: 'agent', candidate: { libraryItemName, code: 'AAAA000' + index, relativePath: 'a.fla', sourceVersion: '1' },
    frameIndex: 0, frameCount: 1, originalSize: { width: 150, height: 250 }, decision: 'keep', favorite: false, approved: false, note: '', tags: [libraryItemName],
  }));
  cards[0] = { ...cards[0]!, source: 'director', approved: true, approvedBy: 'agent' };
  cards[1] = { ...cards[1]!, approved: true };
  expect(editCard(cards[0], { approved: true }).expected).toEqual({ approved: false });
  const actorReceipt = crypto.randomUUID();
  let priorActors: (string | null)[] = [];
  const invoke: Invoke = vi.fn<Invoke>(async op => {
    if (op.kind === 'agent-access') {
      agentAccess = { ...op.scope, inherited: false };
      return { kind: 'shelf' as const, items: [], next: null, agentAccess };
    }
    if (op.kind === 'agent-preview') {
      agentPreview = op.allowed ? 'allowed' : 'blocked';
      return { kind: 'shelf' as const, items: [], next: null, agentPreview };
    }
    if (op.kind !== 'shelf') return null;
    const action = op.action;
    if (action.type === 'actor-impact') return { kind: 'shelf' as const, items: [], next: null,
      impact: action.ids.map((id: string) => ({ id, cards: 25, confirmed: 1 })) };
    if (action.type === 'save-filter') filters.push({ id: crypto.randomUUID(), query: action.query, group: action.group });
    if (action.type === 'remove-filter') filters = filters.filter(f => f.id !== action.id);
    const edits = action.type === 'edit' ? [action] : action.type === 'batch' ? action.edits : [];
    const actorsChanged = edits.some(edit => edit.change.actor !== undefined);
    if (actorsChanged) priorActors = cards.map(card => card.actor ?? null);
    for (const edit of edits) {
      const row = cards.findIndex(card => card.id === edit.id);
      cards[row] = { ...cards[row]!, ...edit.change };
    }
    if (action.type === 'actor-undo') {
      expect(action.receipt).toBe(actorReceipt);
      for (const [index, actor] of priorActors.entries()) cards[index] = { ...cards[index]!, actor };
    }
    return { kind: 'shelf' as const, items: [...cards], next: null, agentAccess, agentPreview, filters: [...filters],
      ...(actorsChanged ? { actorUndo: actorReceipt } : {}) };
  });
  function Host() {
    const [query, onQuery] = useState('侠');
    return createElement(ArsenalShelf, { query, onQuery, invoke, onPick: vi.fn(), isSelected: () => false,
      locked: false, revision: 0 });
  }
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  const click = async (label: string, index = 0) => act(async () =>
    el.querySelectorAll<HTMLButtonElement>('[aria-label="' + label + '"]')[index]!.click());
  try {
    await act(async () => root.render(createElement(Host)));
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: expect.objectContaining({ type: 'list', query: '侠' }) });
    expect(el.querySelector('.arsenal-shelf-list')?.textContent).toContain('助手推荐');
    expect(el.querySelector('.arsenal-shelf-list')?.textContent).toContain('认可人未知');
    expect(el.querySelector('[aria-label="认可候选"]')?.getAttribute('aria-pressed')).toBe('false');
    await click('助手权限');
    const limit = el.querySelector<HTMLSelectElement>('[aria-label=助手操作上限]')!;
    await act(async () => { limit.value = '1'; limit.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(el.querySelector('[aria-label=入镜工程]')).toBeNull();
    el.querySelector<HTMLInputElement>('[aria-label=视觉查找剩余件数]')!.value = '12';
    await act(async () => limit.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(invoke).toHaveBeenCalledWith({ kind: 'agent-access', scope: { level: 1, visualRemaining: 12 } });
    expect(el.querySelector('[aria-label=助手权限]')?.getAttribute('title')).toContain('仅查找');
    await click('助手权限');
    const priority = el.querySelector<HTMLInputElement>('[aria-label=来源优先级]')!;
    priority.value = '25';
    el.querySelector<HTMLInputElement>('input[name=externalAnalysis]')!.checked = true;
    await act(async () => priority.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(invoke).toHaveBeenCalledWith({ kind: 'agent-access', scope: { level: 1, sourcePriority: 25, externalAnalysis: true } });
    expect(el.querySelector('[aria-label=助手权限]')?.getAttribute('title')).toContain('来源优先级 25');
    await click('关闭此目录的助手预览');
    expect(invoke).toHaveBeenCalledWith({ kind: 'agent-preview', allowed: false });
    await click('刷新选集');
    expect(el.querySelector('.arsenal-shelf-list')?.textContent).toContain('侠客');
    await click('允许助手预览此目录');
    expect(agentPreview).toBe('allowed');
    await click('保存智能集合');
    expect(filters).toMatchObject([{ query: '侠', group: 'active' }]);
    await click('加入对比'); await click('加入对比', 1);
    const toggleCompare = async (label: string) => act(async () => [...el.querySelectorAll('button')].find(b => b.textContent === label)!.click());
    await toggleCompare('对比 2');
    await click('原图比例');
    expect(el.querySelector('[aria-label=原图比例]')?.getAttribute('aria-pressed')).toBe('true');
    await click('同步放大');
    expect(el.querySelector('[aria-label=同步放大]')?.getAttribute('aria-pressed')).toBe('true');
    await toggleCompare('返回选集');
    expect(el.querySelector('[aria-label=同步放大]')).toBeNull();
    await click('批量编辑');
    const tags = el.querySelector<HTMLInputElement>('[aria-label=批量标签]')!;
    tags.value = '夜景、侠客、夜景';
    await act(async () => tags.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(cards.map(c => c.tags)).toEqual([['侠客', '夜景'], ['女侠', '夜景', '侠客']]);
    await click('撤销选集修改');
    expect(cards.map(c => c.tags)).toEqual([['侠客'], ['女侠']]);
    await click('移除智能集合');
    expect(filters).toEqual([]);
    await click('加入对比'); await click('加入对比', 1);
    await click('批量编辑');
    const operation = el.querySelector<HTMLSelectElement>('[aria-label=批量操作]')!;
    await act(async () => { operation.value = 'actor'; operation.dispatchEvent(new Event('change', { bubbles: true })); });
    const name = el.querySelector<HTMLInputElement>('[aria-label=归入演员档案]')!;
    name.value = '小陆';
    expect(el.querySelector('.arsenal-batch')?.textContent).toContain('2 个造型');
    expect(el.querySelector('.arsenal-batch')?.textContent).toContain('共 50 张卡 · 2 张已锁定或导演认可');
    expect(cards.every(c => !c.actor)).toBe(true);
    await act(async () => name.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(cards.map(c => c.actor)).toEqual(['小陆', '小陆']);
    await click('撤销选集修改');
    expect(cards.map(c => c.actor)).toEqual([null, null]);
    await click('标签与批注');
    const preference = el.querySelector<HTMLSelectElement>('[aria-label=长期偏好]')!;
    preference.value = 'prefer';
    await act(async () => preference.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(cards[0]!.preference).toBe('prefer');
    expect(el.querySelector('.arsenal-shelf-item small')?.textContent).toContain('长期优先');
    await click('撤销选集修改');
    expect(cards[0]!.preference).toBeNull();
  } finally {
    await act(async () => root.unmount());
    el.remove(); vi.unstubAllGlobals();
  }
});

it('restores selected cards only after a native preview and keeps unavailable frames viewable without dragging', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const libraryToken = crypto.randomUUID(), plan = crypto.randomUUID();
  const id = crypto.randomUUID(), spare = crypto.randomUUID();
  const card: ArsenalCard = { id, source: 'director', candidate: { relativePath: '岸边.fla', libraryItemName: '守夜人',
    sourceVersion: 'shelf:11223344', code: '11223344' }, frameIndex: 1, frameCount: 4, note: '多留一帧',
    decision: 'locked', approved: false, tags: [], favorite: true };
  const report = { total: 2, matched: 1, added: 0, existing: 0, missing: 1, changed: 0, conflicts: 0, unverified: 0,
    filters: 1, issues: [], next: null, bytes: 2048, samples: [
      { id, name: '守夜人', relativePath: '岸边.fla', frameIndex: 1 },
      { id: spare, name: '海鸟', relativePath: '海鸟.fla', frameIndex: 0 },
    ], detached: 1, damaged: 0 };
  let restored = false, interrupted = false;
  const api = vi.fn(async req => {
    if (req.apply && !interrupted) { interrupted = true; return { status: 'error', message: '预览已变化' }; }
    if (req.apply) restored = true;
    return { status: 'shelf-transfer', label: '港口.arsenal', plan, report: { ...report, ...(req.ids?.length ? { total: 1, filters: 0, samples: report.samples.filter(item => req.ids.includes(item.id)) } : {}), added: restored ? 1 : 0,
      ...(req.includeKnowledge && !req.ids?.length ? {
        issues: [{ reason: 'conflicts', conflict: 'link-state', relativePath: '岸边.fla', companionPath: '岸边.png', records: 2 }],
        knowledge: { actorHistory: 1, taxonomy: 0, links: 2, suggestions: 0, trials: 0, added: 0, pending: 0,
          existing: 0, conflicts: 2, conflictingPairs: 1, damaged: 0 },
      } : req.includeKnowledge ? { knowledge: { actorHistory: 1, taxonomy: 0, links: 0, suggestions: 0, trials: 0, added: restored ? 1 : 0,
        pending: 0, existing: 0, conflicts: 0, damaged: 0 } } : {}) } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  const invoke: Invoke = vi.fn(async op => {
    if (op.kind === 'search') return { kind: 'page' as const, next: null, skipped: 0, scanned: 3,
      items: ['港口/新版.fla', '外滩/岸边.fla', '陌生人.fla'].map((relativePath, i) => ({
        ...card.candidate, relativePath, sourceVersion: 'v' + i, libraryItemName: i === 2 ? '另一个人' : '守夜人',
      })) };
    if (op.kind !== 'shelf') return null;
    if (op.action.type === 'actor-impact') return { kind: 'shelf' as const, items: [], next: null,
      impact: [{ id, cards: 1, confirmed: 1, sourceSha256: 'a'.repeat(64) }] };
    if (op.action.type === 'cover') return { kind: 'thumbnail' as const, pngBase64: 'AQID' };
    return { kind: 'shelf' as const, items: restored ? [card] : [], next: null };
  });
  const onPick = vi.fn();
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  const press = async (name: string) => act(async () =>
    [...el.querySelectorAll('button')].find(e => e.getAttribute('aria-label') === name || e.textContent?.trim() === name)!.click());
  try {
    await act(async () => root.render(createElement(ArsenalShelf, {
      libraryToken, query: '', invoke, onPick, isSelected: () => false, locked: false, revision: 0, draggable: true,
    })));
    await press('备份与迁移');
    await press('恢复选集');
    expect(restored).toBe(false);
    expect(el.textContent).toContain('港口.arsenal');
    expect(el.textContent).toContain('仅封面');
    await act(async () => el.querySelector<HTMLInputElement>('[aria-label=附带辅助知识]')!.click());
    expect([...el.querySelectorAll('button')].find(button => button.textContent === '恢复全部')).toBeUndefined();
    await press('预览全部');
    const conflict = el.querySelector('.arsenal-transfer-issue');
    expect(conflict?.closest('details')?.open).toBe(true);
    expect(conflict?.textContent).toContain('岸边.fla ↔ 岸边.png');
    expect(conflict?.textContent).toContain('关联与解除');
    expect(conflict?.textContent).toContain('不导入');
    expect(el.textContent).toContain('已有或重复');
    await act(async () => el.querySelector<HTMLInputElement>('.arsenal-transfer-samples input[type=checkbox]')!.click());
    expect([...el.querySelectorAll('button')].find(button => button.textContent === '恢复 1 项')).toBeUndefined();
    await press('预览所选 1 项');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'restore', libraryToken, plan, apply: false, ids: [id], includeKnowledge: true }));
    expect(restored).toBe(false);
    expect(el.textContent).toContain('辅助知识 · 1 条');
    expect(el.textContent).toContain('所选范围仅附演员修正');
    await press('恢复 1 项');
    expect(restored).toBe(false);
    expect(el.textContent).toContain('预览已变化');
    await press('重新预览');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'restore', libraryToken, plan, apply: false, ids: [id], includeKnowledge: true }));
    await press('恢复 1 项');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'restore', libraryToken, plan, apply: true, ids: [id], includeKnowledge: true }));
    await press('返回选集');
    const button = el.querySelector<HTMLButtonElement>('.arsenal-shelf-item')!;
    expect(button.getAttribute('draggable')).toBe('false');
    await act(async () => button.click());
    expect(onPick).toHaveBeenCalledWith(card, undefined);
    await press('重连原件');
    expect(onPick).toHaveBeenLastCalledWith(card, expect.any(Function));
    await press('来源与使用记录');
    await press('查找原件');
    const area = el.querySelector('[aria-label=素材来源]')!;
    expect(area.textContent).toContain('港口/新版.fla');
    expect(area.textContent).toContain('外滩/岸边.fla');
    expect(area.textContent).not.toContain('陌生人.fla');
    expect(invoke).not.toHaveBeenCalledWith({ kind: 'shelf', action: expect.objectContaining({ type: 'reconnect' }) });
    await press('外滩/岸边.fla');
    await act(async () => { await onPick.mock.lastCall![1](); });
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: {
      type: 'reconnect', id, relativePath: '外滩/岸边.fla', sourceVersion: 'v1',
    } });
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('uses distinct native classification lookup modes and displays the registered relationship source', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const mapping = { id: crypto.randomUUID(), category: '机甲', term: '机器人', relation: 'related' as const };
  let added = false;
  const invoke: Invoke = vi.fn(async op => {
    if (op.kind !== 'shelf') return null;
    if (op.action.type === 'taxonomy-add') added = true;
    if (op.action.type === 'taxonomy-remove') added = false;
    return { kind: 'shelf' as const, items: [], next: null, taxonomy: added ? [mapping] : [],
      ...(op.action.type === 'list' && op.action.lookup === 'related' ? { expansions: added ? ['机器人'] : [] } : {}) };
  });
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { query: '机甲', invoke, onPick: vi.fn(), isSelected: () => false, locked: false, revision: 0 })));
    await act(async () => Array.from(el.querySelectorAll('button')).find(b => b.textContent === '分类词表')!.click());
    const form = el.querySelector('[aria-label="分类词表编辑"] form')!;
    form.querySelector<HTMLInputElement>('[name=category]')!.value = '机甲';
    form.querySelector<HTMLInputElement>('[name=term]')!.value = '机器人';
    form.querySelector<HTMLSelectElement>('[name=relation]')!.value = 'related';
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'taxonomy-add', mapping: { category: '机甲', term: '机器人', relation: 'related' } } });
    const select = el.querySelector<HTMLSelectElement>('[aria-label="分类词检索方式"]')!;
    select.value = 'related';
    await act(async () => select.dispatchEvent(new Event('change', { bubbles: true })));
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'list', group: 'active', offset: 0, query: '机甲', lookup: 'related' } });
    expect(el.textContent).toContain('匹配已标记分类：机器人');
    await act(async () => Array.from(el.querySelectorAll('button')).find(b => b.textContent === '移除关系')!.click());
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'taxonomy-remove', id: mapping.id } });
    expect(el.textContent).toContain('没有登记此词的直接关系');
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('compares recorded duplicate frames by selected purpose and opens an independent exact original', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const cards: ArsenalCard[] = ['one.fla', 'copy.fla'].map((relativePath, i) => ({
    id: crypto.randomUUID(), source: 'director', candidate: { relativePath, libraryItemName: '同名/演员',
      sourceVersion: 'v' + i, code: '1122334' + i }, frameIndex: 1, frameCount: 4, note: '',
    decision: 'none', approved: false, tags: [], favorite: false, originalSize: { width: 100 + i, height: 100 },
  }));
  const invoke: Invoke = vi.fn(async op => {
    if (op.kind !== 'shelf') return null;
    if (op.action.type === 'cover') return { kind: 'thumbnail' as const, pngBase64: 'AQID' };
    if (op.action.type === 'variant-groups') {
      const purpose = op.action.purpose;
      return { kind: 'shelf' as const, items: [], next: null, variants: { purpose, groups: [{
        basis: 'same-recorded-frame' as const, members: cards, sourceSha256: 'a'.repeat(64),
        reason: purpose === 'cover' ? 'recorded-size' as const : 'editable-parts-unverified' as const,
        preferredIds: purpose === 'cover' ? [cards[1]!.id] : [],
      }] } };
    }
    return { kind: 'shelf' as const, items: cards, next: null };
  });
  const onPick = vi.fn();
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { query: '', invoke, onPick, isSelected: () => false, locked: false, revision: 0 })));
    for (const button of el.querySelectorAll<HTMLButtonElement>('[aria-label="加入对比"]')) await act(async () => button.click());
    await act(async () => [...el.querySelectorAll('button')].find(b => b.textContent === '核对重复版本')!.click());
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'variant-groups', ids: cards.map(c => c.id), purpose: 'cover' } });
    const section = el.querySelector('[aria-label="重复版本核对"]')!;
    expect(section.textContent).toContain('不代表实际清晰度');
    expect(section.textContent).toContain('尺寸候选');
    const purpose = section.querySelector<HTMLSelectElement>('select')!;
    purpose.value = 'edit';
    await act(async () => purpose.dispatchEvent(new Event('change', { bubbles: true })));
    expect(section.textContent).toContain('未核对可编辑分件');
    expect(section.textContent).not.toContain('尺寸候选');
    await act(async () => [...section.querySelectorAll('button')].find(b => b.textContent?.includes('copy.fla'))!.click());
    expect(onPick).toHaveBeenCalledWith(cards[1], expect.any(Function));
    expect(invoke).not.toHaveBeenCalledWith({ kind: 'shelf', action: expect.objectContaining({ type: 'reconnect' }) });
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('lets the director split and restore a visual hypothesis without reconnecting a source', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const cards: ArsenalCard[] = ['whole.fla','same.zip','same.zip'].map((relativePath, i) => ({
    id: crypto.randomUUID(), source: 'director', candidate: { relativePath, libraryItemName: '演员',
      sourceVersion: 'v' + i, ...(i ? {archiveEntry: 'actor-' + i + '.fla'} : {}), code: '1122334' + i }, frameIndex: 0, frameCount: 1, note: '',
    decision: 'keep', approved: false, tags: [], favorite: false, originalSize: { width: 100, height: 100 },
  }));
  let split = false;
  const invoke: Invoke = vi.fn<Invoke>(async op => {
    if (op.kind !== 'shelf') return null;
    if (op.action.type === 'cover') return { kind: 'thumbnail', pngBase64: 'AQID' };
    if (op.action.type === 'variant-separate') {
      split = op.action.separated;
      return {kind: 'shelf', items: [], next: null};
    }
    if (op.action.type === 'variant-groups') return {kind: 'shelf', items: [], next: null, variants: {
      purpose: op.action.purpose,
      groups: cards.map((card, i) => ({basis:'recorded-frame' as const, sourceSha256: String(i).repeat(64),
        members:[card], reason:'recorded-size' as const, preferredIds:[card.id]})),
      similarGroups: split ? [] : [{basis:'retained-cover-hypothesis' as const, members:cards,
        reasons:['appearance' as const,'parts-variant-possible' as const], reason:'recorded-size' as const, preferredIds:[cards[0]!.id]}],
      separated: split ? [[cards[1]!.id,cards[2]!.id]] : [],
      actorLinks:{basis:'selected-historical-records',comparedPairs:3,unknownPairs:0,omitted:0,rows:[{
        members:[{...cards[1]!,sourceSha256:'1'.repeat(64),actor:'甲'},{...cards[2]!,sourceSha256:'2'.repeat(64),actor:'乙'}],
        status:'recorded-conflict',name:'same-authored-name',structure:'different-recorded-class',visual:'similar-retained-cover',
        variantSeparated:split,
      }]},

    }};
    return {kind: 'shelf', items: cards, next: null};
  });
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { query: '', invoke, onPick: vi.fn(), isSelected: () => false, locked: false, revision: 0 })));
    for (const button of el.querySelectorAll<HTMLButtonElement>('[aria-label="加入对比"]')) await act(async () => button.click());
    await act(async () => [...el.querySelectorAll('button')].find(b => b.textContent === '核对重复版本')!.click());
    const section = el.querySelector('[aria-label="重复版本核对"]')!;
    expect(section.textContent).toContain('可能是整图与分件版');
    expect(section.textContent).toContain('演员归属冲突');
    expect(section.textContent).toContain('历史留图布局相近');
    expect(section.textContent).toContain('不等于身份确认');

    const similar = section.querySelector('[aria-label="疑似相似版本组"]')!;
    const picker = [...similar.querySelectorAll<HTMLSelectElement>('select')].find(select => select.getAttribute('aria-label')?.includes('actor-1.fla'))!;
    picker.value = cards[2]!.id;
    await act(async () => picker.dispatchEvent(new Event('change', {bubbles:true})));
    const button = picker.closest('div')!.querySelector('button')!;
    expect(similar.textContent).toContain('actor-1.fla');
    expect(similar.textContent).toContain('版本 v1');
    expect(similar.textContent).toContain('actor-2.fla');
    expect(similar.textContent).toContain('版本 v2');
    await act(async () => button.click());
    expect(invoke).toHaveBeenCalledWith({kind:'shelf', action:{type:'variant-separate',ids:[cards[1]!.id,cards[2]!.id],separated:true}});
    expect(section.textContent).not.toContain('疑似相似版本（3）');
    expect(section.textContent).toContain('已分开 same.zip / actor-1.fla');
    expect(section.textContent).toContain('版本 v2');
    await act(async () => [...section.querySelectorAll('button')].find(b => b.textContent === '恢复相似核对')!.click());
    expect(section.textContent).toContain('疑似相似版本（3）');
    expect(invoke).not.toHaveBeenCalledWith({ kind: 'shelf', action: expect.objectContaining({ type: 'reconnect' }) });
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('keeps exact-collision actor corrections separately selectable, shows the reason and recorded evidence', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const cards: ArsenalCard[] = [0, 1].map(() => ({
    id: crypto.randomUUID(), source: 'director', candidate: { relativePath: 'same.fla', libraryItemName: '同名/演员',
      sourceVersion: 'v1', code: '11223344' }, frameIndex: 0, frameCount: 2, note: '', decision: 'keep',
    approved: false, tags: [], favorite: false,
  }));
  const correction = { before: null, after: '另一个演员', source: 'director' as const, reason: '导演纠正错组',
    at: '2026-01-01T00:00:00Z', candidate: cards[1]!.candidate, frameIndex: 0, sourceSha256: 'b'.repeat(64) };
  const invoke: Invoke = vi.fn(async op => {
    if (op.kind !== 'shelf') return null;
    const action = op.action;
    if (action.type === 'cover') return { kind: 'thumbnail' as const, pngBase64: 'AQID' };
    if (action.type === 'actor-impact') return { kind: 'shelf' as const, items: [], next: null,
      impact: action.ids.map((id: string) => ({ id, cards: 1, confirmed: 0, identityConflict: true as const,
        sourceSha256: (id === cards[0]!.id ? 'a' : 'b').repeat(64),
        ...(action.includeHistory && id === cards[1]!.id ? { actorHistory: [correction] } : {}) })) };
    if (action.type === 'batch') for (const edit of action.edits) {
      const index = cards.findIndex(card => card.id === edit.id);
      cards[index] = { ...cards[index]!, ...edit.change };
    }
    return { kind: 'shelf' as const, items: [...cards], next: null };
  });
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  const click = async (name: string, i = 0) => act(async () => [...el.querySelectorAll<HTMLButtonElement>('button')]
    .filter(b => b.getAttribute('aria-label') === name || b.textContent === name)[i]!.click());
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { query: '', invoke, onPick: vi.fn(), isSelected: () => false, locked: false, revision: 0 })));
    await click('加入对比'); await click('加入对比', 1); await click('批量编辑');
    const operation = el.querySelector<HTMLSelectElement>('[aria-label=批量操作]')!;
    await act(async () => { operation.value = 'actor'; operation.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(el.querySelector('.arsenal-batch')?.textContent).toContain('2 个造型');
    expect(el.querySelector('.arsenal-batch')?.textContent).toContain('同元数据存在不同原件');
    el.querySelector<HTMLInputElement>('[aria-label=归入演员档案]')!.value = '另一个演员';
    el.querySelector<HTMLInputElement>('[aria-label=演员修正理由]')!.value = '导演纠正错组';
    await act(async () => operation.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'batch',
      edits: cards.map(c => ({ id: c.id, expected: { actor: null }, change: { actor: '另一个演员' }, actorReason: '导演纠正错组' })) } });
    await click('来源与使用记录', 1);
    const panel = el.querySelector('[aria-label=素材来源]')!;
    expect(panel.textContent).toContain('导演纠正错组');
    expect(panel.textContent).toContain('历史精查摘要');
    expect(panel.textContent).toContain('同一目录元数据下有不同原件记录');
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('labels name-based actor profiles as historical until the explicit original is verified', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: 'same.fla', sourceVersion: 'metadata', code: '11223344', libraryItemName: '同名/演员' };
  let verified = false;
  const invoke: Invoke = vi.fn(async op => op.kind === 'profile' ? {
    kind: 'profile' as const, label: '旧演员', recordedAssignment: true as const, total: 1,
    ...(verified ? { assigned: true, selectedAssignmentVerified: true as const } : {}),
    items: [{ ...anchor, variant: '同名/演员' }], next: null,
  } : null);
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  const render = async () => act(async () => root.render(createElement(ArsenalActor, {
    anchor: { ...anchor }, invoke, busy: true, query: '', onPick: vi.fn(), onClose: vi.fn(),
  })));
  try {
    await render();
    expect(el.querySelector('.arsenal-caption')?.textContent).toContain('旧演员（历史归组，需核对现版本）');
    verified = true; await render();
    expect(el.querySelector('.arsenal-caption')?.textContent).toBe('旧演员');
    expect(el.querySelector('.arsenal-caption')?.getAttribute('title')).toContain('所选原件已核对');
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('opens the exact assistant handoff in the existing comparison, jumps to pinned gaps and restores the prior search', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  const batchId = crypto.randomUUID(), digest = 'a'.repeat(64);
  const rows: ArsenalCard[] = ['甲', '乙', '旧查找'].map((libraryItemName, i) => ({
    id: crypto.randomUUID(), source: 'agent', candidate: { libraryItemName, code: 'AAAA000' + i, relativePath: 'a.fla', sourceVersion: 'v1' },
    frameIndex: i, frameCount: 4, decision: 'keep', approved: false, favorite: false, note: '', tags: [],
  }));
  const gap = { ...rows[0]!.candidate, libraryItemName: '缺段' };
  const invoke: Invoke = vi.fn(async op => {
    if (op.kind === 'inspection-handoff') return { kind: 'inspection-handoff' as const, batchId: op.batchId,
      ...(op.coverId && { cover: { cardId: op.coverId, pngBase64: 'AQID' } }), rows: [
      ...rows.slice(0, 2).map(card => ({ id: card.id, status: 'retained' as const, card, sourceDigest: digest })),
      { id: crypto.randomUUID(), status: 'failed' as const, reason: 'inspection-failed' as const, candidate: gap, frameIndex: 2, sourceDigest: digest },
      { id: crypto.randomUUID(), status: 'unavailable' as const, reason: 'restricted-or-outside' as const },
    ] };
    if (op.kind === 'shelf' && op.action.type === 'list') return { kind: 'shelf' as const, items: [rows[2]!], next: null };
    return null;
  });
  const onPick = vi.fn(), onGap = vi.fn();
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { invoke, query: '原筛选', onPick, onGap,
      isSelected: () => false, locked: false, revision: 0 })));
    const field = el.querySelector<HTMLInputElement>('input[aria-label="助手精查批次 ID"]')!;
    await act(async () => { field.value = batchId; field.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(invoke).toHaveBeenCalledWith({ kind: 'inspection-handoff', batchId });
    const view = el.querySelector('[aria-label="助手候选对比"]')!;
    expect(view.querySelector('[data-compare="true"] article')).not.toBeNull();
    expect(view.querySelectorAll('[data-compare="true"] article')).toHaveLength(2);
    expect(view.textContent).toContain('缺段');
    expect(view.querySelector('p')?.textContent).not.toContain(batchId);
    expect(view.querySelector('details:not([open])')?.textContent).toContain(batchId);
    expect(view.textContent).not.toContain('旧查找');
    const button = (label: string) => [...view.querySelectorAll('button')].find(node => node.textContent === label)!;
    await act(async () => button('核对该候选帧').click());
    expect(onGap).toHaveBeenCalledWith(gap, 2, digest);
    await act(async () => view.querySelector<HTMLButtonElement>('[aria-label="选集 甲 第 1 帧"]')!.click());
    expect(onPick).toHaveBeenCalledWith(rows[0], expect.any(Function), digest, expect.objectContaining({ verify: expect.any(Function) }));
    expect(await onPick.mock.calls[0]![1]()).toEqual(rows[0]!.candidate);
    expect(invoke).toHaveBeenCalledWith({ kind: 'inspection-handoff', batchId, coverId: rows[0]!.id });
    await act(async () => button('返回原选集').click());
    expect(el.querySelector('[aria-label="助手候选对比"]')).toBeNull();
    expect(el.textContent).toContain('旧查找');
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'list', group: 'active', offset: 0, query: '原筛选' } });
    expect((invoke as ReturnType<typeof vi.fn>).mock.calls.some(([op]) => op.kind === 'shelf' && ['edit', 'batch', 'keep'].includes(op.action.type))).toBe(false);
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('ranks a scene chain before endorsements and actual alternatives while keeping its interval and missing beats searchable', () => {
  const card: ArsenalCard = { id: crypto.randomUUID(), source: 'agent', frameIndex: 4, frameCount: 24,
    decision: 'keep', approved: false, favorite: false, tags: [], note: '',
    candidate: { code: '00000000', libraryItemName: '托碗', sourceVersion: 'v1', relativePath: '酒楼.fla' } };
  const receipt = { id: crypto.randomUUID(), status: 'retained' as const, card, cue: { role: '掌柜', beat: '端出',
    tier: 'chain' as const, range: { startFrameIndex: 4, endFrameIndex: 17 }, gaps: ['缺右手'], sounds: ['落桌'] } };
  const chain = { ...card, receipt }, locked = { ...card, decision: 'locked' as const };
  const alt = { ...card, receipt: { ...receipt, cue: { ...receipt.cue, tier: 'alternate' as const, sounds: [], gaps: [] } } };
  expect(handoffCandidates([alt, locked, chain], 'all', '')).toEqual([chain, locked, alt]);
  expect(handoffCandidates([alt, chain], 'action', '右手')).toEqual([chain]);
  expect(handoffCandidates([alt, chain], 'sound', '')).toEqual([chain, alt]);
  expect(handoffObservation(chain, 'sound')).toBe('落桌');
  expect(handoffObservation(chain, 'all')).toBe('推荐连演 · 掌柜 · 端出 · 第 5–18 帧');
});

it('changes the purpose and bounded handoff groups with fresh source checks, preserving real gaps', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  const batchId = crypto.randomUUID();
  const cards: ArsenalCard[] = ['演员原件', '整图', '可编辑侧面', '第一个场'].map((libraryItemName, i) => ({
    id: crypto.randomUUID(), source: 'agent', candidate: { libraryItemName, code: 'AAAA000' + i,
      relativePath: 'folder/a.fla', sourceVersion: 'v' + i, ...(i === 3 && { sourceTimelineIndex: 0 }) },
    frameIndex: i, frameCount: 4, decision: 'keep', approved: false, favorite: false, note: '',
    tags: i === 2 ? ['侧面'] : [], ...(i === 0 && { actor: '甲' }),
    ...(i === 1 && { partEvidence: 'whole-image-observed' as const }),
    ...(i === 2 && { partEvidence: 'editable-parts-observed' as const, originalSize: { width: 80, height: 90 } }),
    ...(i === 3 && { originalSize: { width: 160, height: 100 } }),
  }));
  const digests = cards.map((_, i) => String(i + 1).repeat(64));
  const batchRows = cards.map(() => crypto.randomUUID());
  const failed = { id: crypto.randomUUID(), status: 'failed' as const, reason: 'inspection-failed' as const,
    candidate: { ...cards[0]!.candidate, libraryItemName: '失败画格' }, frameIndex: 1, sourceDigest: 'a'.repeat(64) };
  let revoked = false;
  const invoke: Invoke = vi.fn(async op => {
    if (op.kind === 'inspection-handoff') {
      const allowed = cards.filter((_, i) => !revoked || i !== 2);
      const cover = op.coverId && allowed.find(card => card.id === op.coverId);
      return { kind: 'inspection-handoff' as const, batchId,
        ...(op.presentationPins && { presentationBasis: 'retained-receipt-metadata-only' as const }),
        ...(cover ? { cover: { cardId: cover.id, pngBase64: 'AQID' } } : {}),
        ...(!op.coverId && !revoked && { surveyRequirements: {
          evidenceBasis: 'name-window-observation' as const,
          items: [{ requirement: '转身', status: 'name-observed' as const },
            { requirement: '接物', status: 'not-found-in-name-scope' as const },
            { requirement: '放回', status: 'unknown' as const }],
        } }),
        rows: [...cards.map((card, i) => revoked && i === 2 ?
          { id: batchRows[i]!, status: 'unavailable' as const, reason: 'restricted-or-outside' as const } :
          { id: batchRows[i]!, status: 'retained' as const, card, candidate: card.candidate, frameIndex: card.frameIndex, sourceDigest: digests[i]! }), failed] };
    }
    if (op.kind === 'shelf' && op.action.type === 'list') return { kind: 'shelf' as const, items: [], next: null };
    return null;
  });
  const onPick = vi.fn(), onGap = vi.fn();
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const view = () => el.querySelector('[aria-label="助手候选对比"]')!;
  const observed = () => [...view().querySelectorAll('.arsenal-observation')].map(node => node.textContent);
  const titles = () => [...view().querySelectorAll('.arsenal-shelf-item')].map(node => node.getAttribute('aria-label'));
  const select = async (label: string, value: string) => act(async () => {
    const field = view().querySelector<HTMLSelectElement>('[aria-label="' + label + '"]')!;
    field.value = value; field.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const button = (label: string) => [...view().querySelectorAll('button')].find(node => node.textContent === label)!;
  try {
    await act(async () => root.render(createElement(ArsenalShelf, {
      invoke, query: '', onPick, onGap, isSelected: () => false, locked: false, revision: 0, draggable: true,
    })));
    const field = el.querySelector<HTMLInputElement>('[aria-label="助手精查批次 ID"]')!;
    field.value = batchId;
    await act(async () => field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(titles()).toHaveLength(4);
    expect(view().querySelector<HTMLButtonElement>('.arsenal-shelf-item')?.getAttribute('draggable')).toBe('true');
    const calls = () => (invoke as ReturnType<typeof vi.fn>).mock.calls.flatMap(([op]) => op.kind === 'inspection-handoff' ? [op] : []);
    const covers = calls().filter(op => op.coverId).length;
    await select('观察目的', 'actor');
    expect(view().textContent).toContain('本次仅核对权限与元数据');
    expect(observed()[0]).toBe('演员归组：甲');
    expect(calls().filter(op => op.coverId)).toHaveLength(covers);
    expect(calls().filter(op => op.presentationPins).at(-1)?.presentationPins).toHaveLength(5);
    await select('每组候选数量', '2');
    await select('观察目的', 'parts');
    expect(titles()).toEqual(['选集 可编辑侧面 第 3 帧', '选集 整图 第 2 帧']);
    expect(observed()).toEqual(['已观察到可编辑部件', '仅整图证据']);
    await act(async () => button('下一组').click());
    expect(titles()).toHaveLength(2);
    expect(observed()).toEqual(['部件未查', '部件未查']);
    await select('观察目的', 'ratio');
    expect(observed()).toEqual(['原图 80 × 90', '原图 160 × 100']);
    expect(view().querySelector('[aria-label="原图比例"]')?.textContent).toBe('原图比例');
    await select('观察目的', 'orientation');
    const search = view().querySelector<HTMLInputElement>('[aria-label="图板原名、演员或标签"]')!;
    search.value = '侧面';
    await act(async () => search.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(titles()).toEqual(['选集 可编辑侧面 第 3 帧']);
    expect(observed()).toEqual(['标签：侧面 · 朝向未核实']);
    await act(async () => view().querySelector<HTMLButtonElement>('.arsenal-shelf-item')!.click());
    expect(onPick).toHaveBeenCalledWith(cards[2], expect.any(Function), digests[2], expect.objectContaining({ id: batchRows[2] }));
    await act(async () => button('核对该候选帧').click());
    expect(onGap).toHaveBeenCalledWith(failed.candidate, 1, failed.sourceDigest);
    await select('观察目的', 'trial');
    expect(view().textContent).toContain('缺失动作段未核实');
    expect(view().textContent).toContain('转身 · 有名称线索');
    expect(view().textContent).toContain('接物 · 当时查找范围未发现');
    expect(view().textContent).toContain('放回 · 未知');
    expect(view().textContent).toContain('失败画格');
    const picked = onPick.mock.calls.at(-1)![3];
    revoked = true;
    await select('每组候选数量', '4');
    expect(titles()).toHaveLength(0);
    expect(view().textContent).not.toContain('转身');
    expect(view().textContent).not.toContain('可编辑侧面');
    expect(view().textContent).toContain('非当前目录、受限或无法核实');
    expect(invoke).toHaveBeenCalledWith({ kind: 'inspection-handoff', batchId, coverId: cards[2]!.id });
    expect(calls().filter(op => !op.coverId && !op.presentationPins)).toHaveLength(1);
    expect(calls().filter(op => op.presentationPins)).toHaveLength(9);
    await act(async () => button('重新核对批次').click());
    expect(calls().filter(op => !op.coverId && !op.presentationPins)).toHaveLength(2);
    await act(async () => { await expect(picked.verify()).rejects.toThrow(/许可/u); });
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('restores scroll and zoom focus independently across the seven handoff views', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.stubGlobal('IntersectionObserver',undefined);
  const batchId = crypto.randomUUID(), id = crypto.randomUUID();
  const card: ArsenalCard = { id, source:'agent', candidate:{ libraryItemName:'走路', code:'AAAA0001',
    relativePath:'folder/a.fla', sourceVersion:'v1' }, frameIndex:4, frameCount:13,
    decision:'keep', approved:false, favorite:false, note:'', tags:['赤脚'] };
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const board = () => el.querySelector<HTMLElement>('[aria-label="助手候选对比"]')!;
  const focus = () => board().querySelector<HTMLElement>('.arsenal-shelf-list')!.style.getPropertyValue('--compare-focus');
  const invoke: Invoke = async op => {
    if (op.kind !== 'inspection-handoff') return null;
    // In Chromium the hidden cards shorten the scroll range during the source check.
    if (op.presentationPins) board().scrollTop = Math.min(101,board().scrollTop);
    return { kind:'inspection-handoff', batchId,
      ...(op.presentationPins && { presentationBasis:'retained-receipt-metadata-only' as const }),
      ...(op.coverId && { cover:{ cardId:id,pngBase64:'AQID' } }),
      rows:[{ id,status:'retained',card,candidate:card.candidate,frameIndex:4,sourceDigest:'a'.repeat(64) }] };
  };
  const switchTo = async (value: string) => act(async () => {
    const field = board().querySelector<HTMLSelectElement>('[aria-label="观察目的"]')!;
    field.value = value; field.dispatchEvent(new Event('change',{bubbles:true}));
  });
  try {
    await act(async () => root.render(createElement(ArsenalShelf,{ invoke,query:'',locked:false,revision:0,
      onPick:vi.fn(),isSelected:(_,rowId)=>rowId===id })));
    const batch = el.querySelector<HTMLInputElement>('[aria-label="助手精查批次 ID"]')!;
    batch.value=batchId;
    await act(async () => batch.form!.requestSubmit());
    const search = board().querySelector<HTMLInputElement>('[aria-label="图板原名、演员或标签"]')!;
    search.value='赤脚';
    await act(async () => search.form!.requestSubmit());
    const zoom = board().querySelector<HTMLButtonElement>('[aria-label="同步放大"]')!;
    await act(async () => zoom.click());
    const purposes = ['all','actor','action','expression','scene','sound','imported'];
    const saved = new Map<string,{scroll:number;focus:string}>();
    for (const [i,purpose] of purposes.entries()) {
      if (i) {
        await switchTo(purpose);
        expect(board().scrollTop).toBe(270+i-1);
      }
      board().scrollTop=270+i;
      const button=board().querySelector<HTMLButtonElement>('.arsenal-shelf-item')!;
      button.querySelector('.arsenal-shelf-art')!.getBoundingClientRect=()=>new DOMRect(0,0,100,100);
      await act(async () => { button.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:24+5*i,clientY:79-5*i})); });
      expect(focus()).not.toBe('');
      saved.set(purpose,{scroll:board().scrollTop,focus:focus()});
    }
    expect(new Set([...saved.values()].map(row=>row.focus)).size).toBe(7);
    for (const purpose of purposes) {
      await switchTo(purpose);
      expect({scroll:board().scrollTop,focus:focus()}).toEqual(saved.get(purpose));
      expect(search.value).toBe('赤脚');
      expect(zoom.getAttribute('aria-pressed')).toBe('true');
      expect(board().querySelector('.arsenal-shelf-item')?.getAttribute('aria-pressed')).toBe('true');
    }
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('uses temporary explicit still ground points in the actual handoff comparison and clears changed or animated cards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  const rgba = new Uint8ClampedArray(4 * 4 * 4).fill(255);
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(), getImageData: () => ({ data: rgba }),
  } as unknown as CanvasRenderingContext2D);
  const batchId = crypto.randomUUID(), digest = 'a'.repeat(64);
  let cards: ArsenalCard[] = ['甲', '乙'].map((libraryItemName, i) => ({
    id: crypto.randomUUID(), source: 'agent', candidate: { libraryItemName, code: 'AAAA000' + i, relativePath: 'a.fla', sourceVersion: 'v1' },
    frameIndex: i, frameCount: 4, originalSize: { width: i ? 100 : 200, height: i ? 100 : 200 },
    decision: 'keep', approved: false, favorite: false, note: '', tags: [],
  }));
  const invoke: Invoke = vi.fn(async operation => {
    if (operation.kind === 'inspection-handoff') return { kind: 'inspection-handoff' as const, batchId,
      ...(operation.coverId && { cover: { cardId: operation.coverId, pngBase64: 'AQID' } }),
      rows: cards.map(card => ({ id: card.id, status: 'retained' as const, card, sourceDigest: digest })) };
    if (operation.kind === 'motion') {
      const size = operation.position > 0 && operation.libraryItemName === '甲' ? 200 : 100;
      return { kind: 'motion' as const, frameIndex: operation.position > 0 ? 1 : 0, frameCount: 4, originalSize: { width: size, height: size }, pngBase64: 'AQID' };
    }
    if (operation.kind === 'shelf' && operation.action.type === 'list') return { kind: 'shelf' as const, items: cards, next: null };
    return null;
  });
  const onPick = vi.fn();
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const textButton = (label: string) => [...el.querySelectorAll('button')].find(button => button.textContent === label)!;
  const compare = () => el.querySelector('[aria-label="助手候选对比"]')!;
  const lines = () => [...el.querySelectorAll<HTMLElement>('.arsenal-shelf-ground-line')];
  const resets = () => [...el.querySelectorAll('button')].filter(button => button.textContent === '重置该卡地面');
  async function open() {
    const field = el.querySelector<HTMLInputElement>('input[aria-label="助手精查批次 ID"]')!;
    field.value = batchId;
    await act(async () => field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  }
  async function measure() {
    await act(async () => {
      for (const image of compare().querySelectorAll('img')) {
        Object.defineProperties(image, { naturalWidth: { value: 4, configurable: true }, naturalHeight: { value: 4, configurable: true } });
        image.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 100, width: 100, height: 100, toJSON: () => ({}) });
        image.dispatchEvent(new Event('load', { bubbles: true }));
      }
    });
  }
  const pick = async (index: number, y: number) => act(async () => {
    compare().querySelectorAll<HTMLButtonElement>('.arsenal-shelf-item')[index]!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: y, detail: 1 }));
  });
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { invoke, query: '原筛选', onPick,
      isSelected: () => false, locked: false, revision: 0 })));
    await open(); await measure();
    await act(async () => textButton('标记静帧地面').click());
    await pick(0, 110); // outside the actual contained image
    expect(resets()).toHaveLength(0);
    await pick(0, 65); await pick(1, 80);
    expect(onPick).not.toHaveBeenCalled();
    expect(resets()).toHaveLength(2);
    expect(lines()).toHaveLength(2);
    expect(parseFloat(lines()[0]!.style.top)).toBeCloseTo(parseFloat(lines()[1]!.style.top), 9);
    await act(async () => resets()[0]!.click());
    expect(resets()).toHaveLength(1);
    expect(lines()).toHaveLength(2);
    const slider = compare().querySelector<HTMLInputElement>('[aria-label="地面位置 甲"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '45');
      slider.dispatchEvent(new Event('input', { bubbles: true })); slider.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(resets()).toHaveLength(2);
    await act(async () => resets()[0]!.click());
    cards = [cards[0]!, { ...cards[1]!, candidate: { ...cards[1]!.candidate, sourceVersion: 'v2' }, frameIndex: 2 }];
    await act(async () => textButton('重新核对批次').click());
    await measure();
    expect(resets()).toHaveLength(0);
    expect(lines()).toHaveLength(0);
    await pick(0, 60);
    expect(resets()).toHaveLength(1);
    await act(async () => textButton('标记静帧地面').click());
    // Starting the existing synchronized hover clears manual marks, rather
    // than applying a still observation to moving samples.
    await act(async () => compare().querySelector<HTMLButtonElement>('[aria-label="原图比例"]')!.click());
    const staticImage = compare().querySelector('img')!;
    const firstCard = compare().querySelector<HTMLButtonElement>('.arsenal-shelf-item')!;
    await act(async () => {
      firstCard.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 365));
    });
    expect(firstCard.textContent).toContain('试播');
    const movingImage = compare().querySelector('img')!;
    expect(movingImage.src).toBe(staticImage.src);
    // Same native PNG in both modes: force a distinct load, otherwise the
    // moving measurement persists when the static data URL never changes.
    expect(movingImage).not.toBe(staticImage);
    await measure();
    const sameSizePeer = compare().querySelectorAll('img')[1]!;
    const firstMotionHeight = parseFloat(movingImage.style.height);
    expect(firstMotionHeight).toBeCloseTo(parseFloat(sameSizePeer.style.height), 9);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
    expect(firstCard.textContent).toContain('试播 · 第 2 帧');
    const largerMovingImage = compare().querySelector('img')!;
    expect(largerMovingImage.src).toBe(movingImage.src);
    expect(largerMovingImage).not.toBe(movingImage);
    expect(compare().querySelectorAll('img')[1]).toBe(sameSizePeer);
    await measure();
    expect(parseFloat(largerMovingImage.style.height) / parseFloat(compare().querySelectorAll('img')[1]!.style.height)).toBeCloseTo(2, 9);
    await act(async () => firstCard.dispatchEvent(new PointerEvent('pointerout', { bubbles: true })));
    expect(firstCard.textContent).not.toContain('试播');
    const restoredImage = compare().querySelector('img')!;
    expect(restoredImage.src).toBe(largerMovingImage.src);
    expect(restoredImage).not.toBe(largerMovingImage);
    await measure();
    expect(resets()).toHaveLength(0);
    expect(lines()).toHaveLength(0);
    await act(async () => textButton('标记静帧地面').click());
    await pick(0, 50);
    expect(resets()).toHaveLength(1);
    await act(async () => textButton('返回原选集').click());
    await open(); await measure();
    expect(resets()).toHaveLength(0);
    expect(lines()).toHaveLength(0);
    expect((invoke as ReturnType<typeof vi.fn>).mock.calls.some(([operation]) => operation.kind === 'shelf' &&
      ['edit','batch','keep','reconnect'].includes(operation.action.type))).toBe(false);
  } finally { await act(async () => root.unmount()); el.remove(); context.mockRestore(); vi.unstubAllGlobals(); }
});

it('undoes a mixed actor group through the Main receipt rather than the representative card label', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const cards: ArsenalCard[] = ['甲', '乙'].map((actor, frameIndex) => ({
    id: crypto.randomUUID(), source: 'director', candidate: { libraryItemName: '同一件', sourceVersion: 'v1',
      relativePath: 'same.fla', code: 'AAAA0001' }, actor, frameIndex, frameCount: 2,
    decision: 'keep', favorite: false, approved: false, note: '', tags: [],
  }));
  const receipt = crypto.randomUUID();
  const invoke: Invoke = vi.fn<Invoke>(async operation => {
    if (operation.kind === 'shelf') {
      const action = operation.action;
      if (action.type === 'actor-impact') return { kind: 'shelf', items: [], next: null,
        impact: [{ id: action.ids[0]!, cards: 2, confirmed: 0 }] };
      if (action.type === 'batch') {
        // The native grouping owner changes both frames, though the input
        // references only the representative. Undo must use the Main receipt.
        expect(action.edits).toHaveLength(1);
        for (const card of cards) card.actor = action.edits[0]!.change.actor;
        return { kind: 'shelf', items: [cards.find(c => c.id === action.edits[0]!.id)!], next: null, actorUndo: receipt };
      }
      if (action.type === 'actor-undo') {
        expect(action.receipt).toBe(receipt);
        cards[0]!.actor = '甲'; cards[1]!.actor = '乙';
      }
    }
    return { kind: 'shelf', items: cards.map(c => ({ ...c })), next: null };
  });
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const click = async (name: string, index = 0) => act(async () =>
    el.querySelectorAll<HTMLButtonElement>('[aria-label="' + name + '"]')[index]!.click());
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { query: '', invoke, onPick: vi.fn(), isSelected: () => false, locked: false, revision: 0 })));
    await click('加入对比'); await click('加入对比', 1); await click('批量编辑');
    const operation = el.querySelector<HTMLSelectElement>('[aria-label=批量操作]')!;
    await act(async () => { operation.value = 'actor'; operation.dispatchEvent(new Event('change', { bubbles: true })); });
    el.querySelector<HTMLInputElement>('[aria-label=归入演员档案]')!.value = '丙';
    await act(async () => operation.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(cards.map(c => c.actor)).toEqual(['丙', '丙']);
    await click('撤销选集修改');
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'actor-undo', receipt } });
    expect(cards.map(c => c.actor)).toEqual(['甲', '乙']);
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('displays both ambiguous actor frames before confirming a mixed transfer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const api = vi.fn(async () => ({ status: 'shelf-transfer', label: '新库', plan: crypto.randomUUID(), report: {
    total: 2, matched: 0, added: 0, existing: 0, conflicts: 2, missing: 0, changed: 0,
    unverified: 0, filters: 0, detached: 0, damaged: 0, bytes: 0, next: null,
    issues: ids.map((id, frameIndex) => ({ id, frameIndex, relativePath: '演员.fla', name: '过客/问路',
      reason: 'conflicts', conflict: 'incoming-actor' })),
    samples: ids.map((id, frameIndex) => ({ id, frameIndex, relativePath: '演员.fla', name: '过客/问路' })),
  } }));
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  try {
    await act(async () => root.render(createElement(ArsenalShelfTransfer, {
      libraryToken: crypto.randomUUID(), offline: false, onClose: vi.fn(), onRestore: vi.fn(),
    })));
    const move = [...el.querySelectorAll('button')].find(button => button.textContent === '整库搬家')!;
    await act(async () => move.click());
    const rows = [...el.querySelectorAll('.arsenal-transfer-issue')];
    expect(rows[0]?.closest('details')?.open).toBe(true);
    expect(rows.map(row => row.textContent)).toEqual([
      '同批演员冲突过客/问路 · 第 1 帧 · 演员.fla',
      '同批演员冲突过客/问路 · 第 2 帧 · 演员.fla',
    ]);
    expect([...el.querySelectorAll('button')].find(button => button.textContent === '迁移全部')?.disabled).toBe(true);
    expect(el.querySelector('summary')?.textContent).toBe('待处理 · 2');
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('previews standalone knowledge before confirming it and displays bounded source inventory', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const libraryToken = crypto.randomUUID(), plan = crypto.randomUUID(), id = crypto.randomUUID();
  const api = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'shelf-transfer') throw Error('unexpected operation');
    return { status: 'shelf-transfer', label: '知识.arsenal', plan, report: {
      total: request.knowledgeOnly ? 0 : 1, matched: request.knowledgeOnly ? 0 : 1,
      added: 0, existing: 0, conflicts: 0, missing: 0, changed: 0, unverified: 0,
      filters: 0, detached: 0, damaged: 0, bytes: 123, next: null, issues: [],
      samples: request.knowledgeOnly ? [] : [{ id, relativePath: '原卡.fla', name: '角色', frameIndex: 1 }],
      ...(request.includeKnowledge ? { knowledge: { actorHistory: 0, taxonomy: 1, links: 0,
        trials: 0, suggestions: 0, dossiers: 1, authorNotes: 1, added: request.apply ? 3 : 0,
        existing: 0, pending: 0, conflicts: 0, damaged: 0 },
      knowledgeSources: { total: 1, samples: [{ relativePath: '用途素材.png' }] } } : {}),
    } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const press = async (name: string) => act(async () =>
    [...el.querySelectorAll('button')].find(e => e.textContent?.trim() === name)!.click());
  try {
    await act(async () => root.render(createElement(ArsenalShelfTransfer, {
      libraryToken, offline: false, onClose: vi.fn(), onRestore: vi.fn(),
    })));
    await press('备份选集');
    await act(async () => el.querySelector<HTMLInputElement>('[aria-label=附带辅助知识]')!.click());
    await act(async () => el.querySelector<HTMLInputElement>('[aria-label=仅辅助知识]')!.click());
    expect([...el.querySelectorAll('button')].some(button => button.textContent === '备份辅助知识')).toBe(false);
    await press('预览仅辅助知识');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'shelf-transfer',
      mode: 'backup', plan, apply: false, includeKnowledge: true, knowledgeOnly: true }));
    expect(el.querySelector('.arsenal-transfer-samples')).toBeNull();
    expect(el.textContent).toContain('用途素材.png');
    expect(el.textContent).toContain('使用权须另核');
    await press('备份辅助知识');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'shelf-transfer',
      mode: 'backup', plan, apply: true, includeKnowledge: true, knowledgeOnly: true }));
    expect(el.textContent).toContain('已备份 3 条辅助知识');
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('B05 selects complete dossier chains across inventory pages and never restores a deselected scope', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const libraryToken = crypto.randomUUID(), plan = crypto.randomUUID();
  const rows = Array.from({ length: 49 }, (_, i) => ({ id: (i + 1).toString(16).padStart(64, '0'),
    relativePath: '素材' + i + '.png', sourceDigest: 'a'.repeat(64), category: 'prop', field: 'usage', records: 2 }));
  const api = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'shelf-transfer') throw Error('unexpected operation');
    const selected = request.knowledgeDossierIds ? rows.filter(row => request.knowledgeDossierIds!.includes(row.id)) : rows;
    const offset = request.sampleOffset ?? 0;
    return { status: 'shelf-transfer', plan, label: '旧档案.arsenal', report: {
      total: 0, matched: 0, added: 0, existing: 0, conflicts: 0, missing: 0, changed: 0,
      unverified: 0, filters: 0, detached: 0, damaged: 0, bytes: 10, next: null, issues: [], samples: [],
      ...(request.knowledgeOnly && { knowledge: { actorHistory: 0, taxonomy: 0, links: 0, trials: 0,
        suggestions: 0, dossiers: selected.length * 2, authorNotes: 0, added: request.apply ? selected.length * 2 : 0,
        existing: 0, pending: 0, conflicts: 0, damaged: 0 },
        knowledgeDossiers: { total: selected.length, samples: selected.slice(offset, offset + 48) } }),
    } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const button = (name: string) => [...el.querySelectorAll('button')].find(e => e.textContent?.trim() === name)!;
  const press = async (name: string) => act(async () => button(name).click());
  const check = async (index: number) => act(async () => el.querySelectorAll<HTMLInputElement>('.arsenal-transfer-samples input')[index]!.click());
  const onRestore = vi.fn();
  try {
    await act(async () => root.render(createElement(ArsenalShelfTransfer, { libraryToken, offline: false, onClose: vi.fn(), onRestore })));
    await act(async () => el.querySelector<HTMLInputElement>('[aria-label=附带辅助知识]')!.click());
    await act(async () => el.querySelector<HTMLInputElement>('[aria-label=仅辅助知识]')!.click());
    await press('恢复选集');
    await press('只恢复选中的用途档案');
    expect(button('预览所选 0 组档案').disabled).toBe(true);
    expect(button('恢复辅助知识')).toBeUndefined();
    expect(el.textContent).toContain('道具 · 用途 · 2 条历史');
    await check(0);
    await press('下一页');
    expect(el.textContent).toContain('素材48.png');
    await check(0);
    await press('上一页');
    await check(0); // first page row explicitly deselected
    await press('预览所选 1 组档案');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ plan, libraryToken, mode: 'restore', apply: false, knowledgeDossierIds: [rows[48]!.id] }));
    await check(0);
    expect(button('预览所选 0 组档案').disabled).toBe(true);
    expect(button('恢复辅助知识')).toBeUndefined();
    await check(0);
    await press('恢复所选 1 组档案');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ plan, libraryToken, mode: 'restore', apply: true, knowledgeDossierIds: [rows[48]!.id] }));
    expect(onRestore).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('offers a correction only on the live one-field preview and leaves the local choice untouched by default', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const libraryToken = crypto.randomUUID(), plan = crypto.randomUUID(), id = 'a'.repeat(64), priorId = crypto.randomUUID();
  const api = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'shelf-transfer') throw Error('unexpected operation');
    return { status: 'shelf-transfer', plan, label: '传入.arsenal', report: {
      total: 0, matched: 0, added: 0, existing: 0, conflicts: 0, missing: 0, changed: 0, unverified: 0, filters: 0,
      detached: 0, damaged: 0, bytes: 10, next: null, issues: [], samples: [],
      knowledge: { actorHistory: 0, taxonomy: 0, links: 0, trials: 0, suggestions: 0, dossiers: 2,
        added: 0, existing: 0, pending: 0, conflicts: 2, damaged: 0 },
      knowledgeDossiers: { total: 1, samples: [{ id, sourceDigest: 'b'.repeat(64), relativePath: '方块.png', category: 'prop', field: 'usage', records: 2,
        ...(request.knowledgeDossierIds && { comparison: { priorId, local: '终点', incoming: ['定位块', '起点'] } }) }] },
    } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const button = (name: string) => [...el.querySelectorAll('button')].find(e => e.textContent?.trim() === name);
  const press = async (name: string) => act(async () => button(name)!.click());
  const check = () => act(async () => el.querySelector<HTMLInputElement>('.arsenal-transfer-samples input')!.click());
  const choose = '采用来件并保留历史';
  try {
    await act(async () => root.render(createElement(ArsenalShelfTransfer, { libraryToken, offline: false, onClose: vi.fn(), onRestore: vi.fn() })));
    for (const label of ['附带辅助知识', '仅辅助知识'])
      await act(async () => el.querySelector<HTMLInputElement>('[aria-label=' + label + ']')!.click());
    await press('恢复选集');
    await press('只恢复选中的用途档案');
    await check();
    await press('预览所选 1 组档案');
    expect(el.textContent).toContain('本机 · 终点');
    expect(el.textContent).toContain('来件 · 定位块 → 起点');
    expect(button('保留本机')).toBeDefined();
    expect(api.mock.calls.some(([req]) => 'apply' in req && req.apply)).toBe(false);
    await check();
    expect(button(choose)).toBeUndefined();
    await check();
    await press(choose);
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ plan, mode: 'restore', apply: true,
      knowledgeDossierIds: [id], adoptDossier: priorId }));
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('P7 pages every knowledge source without changing selected transfer scope and describes local-only package boundaries', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const libraryToken = crypto.randomUUID(), plan = crypto.randomUUID();
  const sources = Array.from({ length: 49 }, (_, i) => ({ relativePath: '来源' + i + '.png',
    availability: 'not-checked', rights: 'separate-authorization' }));
  const api = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'shelf-transfer') throw Error('unexpected operation');
    const offset = 'knowledgeSourceOffset' in request ? Number(request.knowledgeSourceOffset ?? 0) : 0;
    return { status: 'shelf-transfer', label: '知识.arsenal', plan, report: {
      total: 0, matched: 0, added: 0, existing: 0, conflicts: 0, missing: 0, changed: 0, unverified: 0,
      filters: 0, detached: 0, damaged: 0, bytes: 123, next: null, issues: [], samples: [],
      knowledge: { actorHistory: 0, taxonomy: 0, links: 0, trials: 0, suggestions: 0, dossiers: 49,
        added: 0, existing: 0, pending: 0, conflicts: 0, damaged: 0 },
      knowledgeSources: { total: sources.length, samples: sources.slice(offset, offset + 48) },
    } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const press = async (name: string) => act(async () =>
    [...el.querySelectorAll('button')].find(e => e.textContent?.trim() === name)!.click());
  try {
    await act(async () => root.render(createElement(ArsenalShelfTransfer, { libraryToken, offline: false, onClose: vi.fn(), onRestore: vi.fn() })));
    await act(async () => el.querySelector<HTMLInputElement>('[aria-label=附带辅助知识]')!.click());
    await act(async () => el.querySelector<HTMLInputElement>('[aria-label=仅辅助知识]')!.click());
    await press('备份选集');
    expect(el.textContent).toContain('仅供本机恢复');
    expect(el.textContent).toContain('来源47.png');
    expect(el.textContent).not.toContain('来源48.png');
    await press('下一批知识来源');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ plan, mode: 'backup', apply: false,
      includeKnowledge: true, knowledgeOnly: true, knowledgeSourceOffset: 48 }));
    expect(el.textContent).toContain('来源48.png');
    expect(el.textContent).toContain('原件待核对');
    expect(el.textContent).toContain('使用权须另核');
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('P7 requires a fresh, explicitly selected redacted handoff preview before saving and keeps private backup separate', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const libraryToken = crypto.randomUUID(), plan = crypto.randomUUID();
  const rows = ['allowed.png', 'ungranted.png'].map((relativePath, i) => ({ id: (i + 1).toString(16).padStart(64, '0'),
    relativePath, sourceDigest: 'a'.repeat(64), category: 'prop', field: 'usage', records: 1 }));
  const api = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'shelf-transfer') throw Error('unexpected operation');
    const selected = request.knowledgeDossierIds ? rows.filter(row => request.knowledgeDossierIds!.includes(row.id)) : [];
    return { status: 'shelf-transfer', label: '交接.arsenal', plan, report: {
      total: 0, matched: 0, added: 0, existing: 0, conflicts: 0, missing: 0, changed: 0, unverified: 0,
      filters: 0, detached: 0, damaged: 0, bytes: 100, next: null, issues: [], samples: [],
      knowledge: { actorHistory: 0, taxonomy: 0, links: 0, trials: 0, suggestions: 0, dossiers: selected.length,
        authorNotes: 0, added: request.apply ? selected.length : 0, existing: 0, pending: 0, conflicts: 0, damaged: 0 },
      knowledgeDossiers: { total: selected.length || rows.length, samples: selected.length ? selected.map(row => ({ ...row, handoffValues: [{
        value: row.relativePath === 'allowed.png' ? '可交接用途' : '不可交接私人语义', basis: 'observed', enteredBy: 'director', recordedAt: 123,
      }] })) : rows },
      knowledgeSources: { total: selected.length, samples: selected.map(row => ({ relativePath: row.relativePath,
        availability: 'verified', rights: 'separate-authorization' })) },
    } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const button = (name: string) => [...el.querySelectorAll('button')].find(e => e.textContent?.trim() === name)!;
  const press = async (name: string) => act(async () => button(name).click());
  try {
    await act(async () => root.render(createElement(ArsenalShelfTransfer, { libraryToken, offline: false, onClose: vi.fn(), onRestore: vi.fn() })));
    expect(button('备份选集')).toBeDefined();
    await press('知识交接包');
    expect(button('预览所选 0 组档案').disabled).toBe(true);
    expect(button('确认并保存交接辅助知识')).toBeUndefined();
    await act(async () => el.querySelector<HTMLInputElement>('.arsenal-transfer-samples input')!.click());
    await press('预览所选 1 组档案');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'backup', includeKnowledge: true, knowledgeOnly: true,
      knowledgeHandoff: true, apply: false, knowledgeDossierIds: [rows[0]!.id] }));
    expect(el.textContent).not.toContain('ungranted.png');
    expect(el.textContent).toContain('隐藏私人备注');
    expect(el.textContent).toContain('可交接用途');
    expect(el.textContent).not.toContain('不可交接私人语义');
    await act(async () => el.querySelector<HTMLInputElement>('.arsenal-transfer-samples input')!.click());
    expect(button('预览所选 0 组档案').disabled).toBe(true);
    await act(async () => el.querySelector<HTMLInputElement>('.arsenal-transfer-samples input')!.click());
    await press('确认并保存交接所选 1 组档案');
    expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'backup', knowledgeHandoff: true, apply: true,
      knowledgeDossierIds: [rows[0]!.id] }));
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});
