// @vitest-environment happy-dom
import type { AssetCanvasImageReadResponse } from '../../src/shared/asset-canvas-image-api';
import { compareGenesisPlans } from '../../src/domain/scene/compareGenesisPlans';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { planScriptPerformance, ProjectSchema } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { readMuseAdaptation, resolveMuseAdaptation } from '../../src/domain/scene/museAdaptation';
import { AutoScenePanel } from '../../src/renderer/features/shots/AutoScenePanel';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { GenesisScriptUpdatePanel } from '../../src/renderer/features/shots/GenesisScriptUpdatePanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

import { performanceCheckpoints } from '../../src/domain/scene/performanceReview';

it('jumps to a missing target at its intended frame and keeps the rest playable (#2569)', () => {
  const base = buildProject();
  const plan = planScriptPerformance({ ...base, shots: [] },
    '镜头：上菜\n背景：背景\n出场：熊猫\n时长：4s\n表演：镜头时间=700ms｜移动｜目标=道具2｜x=700｜y=360');
  const shot = plan.candidateProject!.shots[0]!;
  const rows = plan.blocks[0]!.performances;
  expect(rows[0]).toMatchObject({ status: 'issue', startMs: null });
  const cues = performanceCheckpoints(shot, base.fps, rows);
  expect(cues.find(row => row.issues.length)).toMatchObject({ frame: 17 });
  expect(cues.at(-1)?.labels).toContain('收势');
});

function fixture() {
  const base = buildProject(), script = '镜头：原版\n背景：背景\n出场：熊猫\n时长：3s\n对白：\n熊猫：你好。';
  const plan = planScriptPerformance({ ...base, shots: [] }, script);
  const at = { chapter: '第一章', start: 1, end: 3 };
  const adaptationPreview = resolveMuseAdaptation(plan, { workId: crypto.randomUUID(), version: 'A', title: '旧原著', mode: 'compressed', readThrough: at,
    excerpts: [{ key: 'line', at, text: '原句' }, { key: 'omit', at, text: '删除的旧叙述' }], claims: [], clues: [],
    links: [{ block: 1, dialogueOrdinal: 1, sourceKeys: ['line'], action: 'keep', reason: '保留原句' },
      { block: 1, sourceKeys: ['omit'], action: 'omit', reason: '撤去原旁白' }] });
  return ProjectSchema.parse(captureGenesisScriptSource({ ...plan, adaptationPreview }));
}

it('from the actual Genesis workbench binds selected evidence into its native plan and checks needs without writes; edits invalidate the binding', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = fixture(), source = project.genesisScriptSources![0]!;
  editorProjectStore.open('C:/muse-workbench.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const nativePlan = vi.fn<GenesisScriptActions['plan']>(async input => {
    const plan = planScriptPerformance(input.project, input.script);
    return { ok: true, token: crypto.randomUUID(), plan: input.adaptation ? { ...plan, adaptationPreview: resolveMuseAdaptation(plan, input.adaptation) } : plan };
  });
  const commit = vi.fn<GenesisScriptActions['commit']>();
  const actions: GenesisScriptActions = { plan: nativePlan, commit, preview: () => true };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const label = (name: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(name))!;
  const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
    act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
  const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
  const enter = (node: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 180)); });
  try {
    await act(() => root.render(createElement(GenesisScriptContext.Provider, { value: actions }, createElement(AutoScenePanel,
      { snapshot, onBack: () => undefined }))));
    const script = '镜头：第二分集\n背景：背景\n出场：熊猫\n道具：不存在的道具\n时长：4s\n对白：\n熊猫：你好。';
    const field = host.querySelector<HTMLTextAreaElement>('[data-testid="auto-scene-input"]')!;
    enter(field, script); await settle();
    select('原著来源', source.id);
    act(() => [...host.querySelectorAll('label')].find(row => row.textContent?.includes('原句') && row.querySelector('input[type=checkbox]'))!.querySelector('input')!.click());
    select('绑定镜头', '1'); select('绑定台词', '1');
    enter(label('理由').querySelector('input')!, '第二分集保留原句');
    act(() => button('加入明确依据').click());
    act(() => button('以本次原著依据重新预览').click()); await settle();
    expect(nativePlan.mock.calls.at(-1)?.[0]).toMatchObject({ script, adaptation: { excerpts: [{ key: 'line' }], links: [{ block: 1, dialogueOrdinal: 1, reason: '第二分集保留原句' }] } });
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    act(() => button('检查背景、演员、道具和录音').click());
    expect(host.textContent).toContain('不存在的道具');
    const order = host.querySelector<HTMLInputElement>('[aria-label="开拍顺序"]')!;
    enter(order, '2'); act(() => button('检查背景、演员、道具和录音').click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('所有未跳过');
    enter(order, '1'); act(() => button('检查背景、演员、道具和录音').click());
    expect(host.textContent).toContain('按开拍顺序 1 查看工程匹配与缺口；不自动导入');
    expect(host.textContent).toContain('prop · 不存在的道具 · missing · 镜头 1');
    enter(host.querySelector<HTMLInputElement>('[aria-label="补充选材名称"]')!, '冷光');
    act(() => button('添加选材需求').click());
    enter(host.querySelector<HTMLInputElement>('[aria-label="补充选材名称"]')!, '暖光');
    act(() => button('添加选材需求').click());
    act(() => button('检查背景、演员、道具和录音').click());
    expect(host.textContent).toContain('effect · 冷光 · missing');
    expect(host.textContent).toContain('effect · 暖光 · missing');
    const kind = host.querySelector<HTMLSelectElement>('[aria-label="补充选材类别"]')!;
    act(() => { kind.value = 'action'; kind.dispatchEvent(new Event('change', { bubbles: true })); });
    enter(host.querySelector<HTMLInputElement>('[aria-label="补充选材名称"]')!, '倚靠');
    act(() => button('添加选材需求').click());
    act(() => button('检查背景、演员、道具和录音').click());
    expect(host.textContent).toContain('action · 倚靠 · missing');
    const cast = [...host.querySelectorAll('select')].find(node => [...node.options].some(option => option.textContent === '跳过此角色'))!;
    act(() => { cast.value = 'skip'; cast.dispatchEvent(new Event('change', { bubbles: true })); });
    await settle();
    act(() => button('检查背景、演员、道具和录音').click());
    expect(host.textContent).toContain('effect · 冷光 · missing');
    expect(host.textContent).toContain('effect · 暖光 · missing');
    expect(host.textContent).toContain('action · 倚靠 · unusable');
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="移除补充选材 1"]')!.click());
    act(() => button('检查背景、演员、道具和录音').click());
    expect(host.textContent).not.toContain('effect · 冷光 · missing');
    expect(host.textContent).toContain('effect · 暖光 · missing');
    expect(host.textContent).toContain('prop · 不存在的道具 · missing · 镜头 1');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(commit).not.toHaveBeenCalled();
    enter(field, script.replace('你好。', '再见。')); await settle();
    expect(host.textContent).toContain('剧本已改，旧绑定不能继续确认');
    expect(host.querySelector('[aria-label="移除补充选材 1"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="auto-scene-confirm"]')!.disabled).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    select('原著来源', 'archive');
    const at = { chapter: '第400章', start: 2_000_001, end: 2_000_002 };
    enter(label('所选原著依据 JSON').querySelector('textarea')!, JSON.stringify({ workId: crypto.randomUUID(), title: '获准长篇',
      version: '第二版', readThrough: at, excerpts: [{ key: 'segment-2000001', at, text: '证据' }],
      citations: [{ key: 'other', citation: '仅可引用不可作原文' }] }));
    act(() => button('读取所选摘录').click());
    act(() => [...host.querySelectorAll('label')].find(row => row.textContent?.includes('第400章') && row.querySelector('input[type=checkbox]'))!.querySelector('input')!.click());
    select('绑定镜头', '1'); select('绑定台词', '1');
    enter(label('理由').querySelector('input')!, '明确保存本次新句依据');
    act(() => button('加入明确依据').click());
    act(() => button('以本次原著依据重新预览').click()); await settle();
    const chosen = nativePlan.mock.calls.at(-1)?.[0].adaptation;
    expect(chosen).toMatchObject({ title: '获准长篇', version: '第二版', excerpts: [{ key: 'segment-2000001', at }] });
    expect(JSON.stringify(chosen)).not.toContain('仅可引用不可作原文');
  } finally { await act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('real update panel locates exact line or exact omitted link without exposing the other excerpt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const original = fixture(), source = original.genesisScriptSources![0]!, shot = original.shots[0]!;
  const revised = { ...source, shots: source.shots.map(row => ({ ...row, dialogues: row.dialogues.map(line => ({
    ...line, sourceRevision: { workId: source.adaptation!.workId, version: 'B', removedKeys: [],
      replacements: [{ ...source.adaptation!.excerpts[0]!, text: '新版有效原句' }] },
  })) })) };
  const project = ProjectSchema.parse({ ...original, genesisScriptSources: [revised] });
  editorProjectStore.open('C:/muse-locator.pandastage', project); const snapshot = editorProjectStore.getSnapshot()!;
  const actions: GenesisScriptActions = { plan: vi.fn(), commit: vi.fn(), preview: () => false };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const label = (name: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(name))!;
  const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
    act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
  try {
    await act(() => root.render(createElement(GenesisScriptUpdatePanel, { snapshot, actions, disabled: false, initialScript: '', back: () => undefined, done: () => undefined })));
    select('作品', source.id); select('回查具体镜头', shot.id); select('回查具体台词', shot.dialogues[0]!.id);
    expect([...host.querySelectorAll('blockquote')].map(row => row.textContent)).toEqual(['原句']);
    const currentEvidence = host.querySelector('section[aria-label="当前绑定有效原著依据"]')!;
    expect(currentEvidence.textContent).toContain('版本 B');
    expect(currentEvidence.textContent).toContain('新版有效原句');
    expect(currentEvidence.textContent).toContain('初始留存版本 A');
    select('回查删去的动作或内容', '1');
    expect([...host.querySelectorAll('blockquote')].map(row => row.textContent)).toEqual(['删除的旧叙述']);
    expect(host.textContent).toContain('撤去原旁白');
    expect(host.querySelector('section[aria-label="当前绑定有效原著依据"]')?.textContent).toContain('版本 A');
    expect(host.querySelector('section[aria-label="当前绑定有效原著依据"]')?.textContent).not.toContain('新版有效原句');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { await act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('keeps historical excerpt but never presents a removed or foreign-version source as current', () => {
  const original = fixture(), source = original.genesisScriptSources![0]!, shot = original.shots[0]!;
  const query = { kind: 'script-source' as const, sourceId: source.id, shotId: shot.id, dialogueId: shot.dialogues[0]!.id };
  const withRevision = (workId: string) => ProjectSchema.parse({ ...original, genesisScriptSources: [{ ...source,
    shots: source.shots.map(row => ({ ...row, dialogues: row.dialogues.map(line => ({ ...line,
      sourceRevision: { workId, version: 'B', removedKeys: ['line'], replacements: [] },
    })) })) }] });
  expect(readMuseAdaptation(withRevision(source.adaptation!.workId), query)).toMatchObject({
    excerpts: [{ text: '原句' }], effectiveEvidence: [{ state: 'removed', sourceVersion: 'B', sourceKey: 'line' }],
  });
  const invalid = readMuseAdaptation(withRevision(crypto.randomUUID()), query)?.effectiveEvidence;
  expect(invalid).toMatchObject([{ state: 'unavailable', sourceVersion: 'B' }]);
  expect(invalid?.[0]).not.toHaveProperty('excerpt');
});

it('retains an actual current planning token as A and compares the newly selected independent B without rebuilding or applying either', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = fixture();
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map((asset, i) => ({ ...asset, sha256: String(i + 1).repeat(64) })) });
  editorProjectStore.open('C:/muse-plan-compare.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const plans = new Map<string, ReturnType<typeof planScriptPerformance>>();
  const plan = vi.fn<GenesisScriptActions['plan']>(async input => {
    const token = crypto.randomUUID(), result = planScriptPerformance(input.project, input.script, { overrides: { scene: input.scene } });
    plans.set(token, result); return { ok: true, token, plan: result };
  });
  const compare = vi.fn<NonNullable<GenesisScriptActions['compare']>>(async request => {
    const { a, b } = compareGenesisPlans(plans.get(request.tokenA)!, plans.get(request.tokenB)!, project, request.blockIndex)!;
    // Only this four-field camera projection is present. Equality must not
    // claim complete camera/framing equality even if projected keys coincide.
    a.cameraKeys = b.cameraKeys = [{ timeMs: 0, zoom: 1, centerX: 960, centerY: 540 }];

    return { ok: true, tokenA: request.tokenA, tokenB: request.tokenB, blockIndex: request.blockIndex,
      a, b, risk: 'unknown', cost: 'unknown', changed: false, pixelsChecked: false, mediaFilesChecked: false };
  });
  const commit = vi.fn(), preview = vi.fn(() => true);
  const actions: GenesisScriptActions = { plan, compare, commit, preview };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
  const enter = (node: HTMLTextAreaElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 180)); });
  try {
    await act(() => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(AutoScenePanel, { snapshot, onBack: () => undefined }))));
    const script = `镜头：对照试摆
背景：背景
出场：熊猫
道具：缺碗
时长：4s`;
    const field = host.querySelector<HTMLTextAreaElement>('[data-testid="auto-scene-input"]')!;
    enter(field, script); await settle();
    const tokenA = [...plans.keys()].at(-1)!;
    act(() => button('留作方案 A').click());
    expect(button('核对 A 与当前方案 B').disabled).toBe(true);
    const cast = [...host.querySelectorAll('select')].find(node => [...node.options].some(option => option.textContent === '跳过此角色'))!;
    act(() => { cast.value = 'skip'; cast.dispatchEvent(new Event('change', { bubbles: true })); });
    await settle();
    const tokenB = [...plans.keys()].at(-1)!;
    expect(tokenB).not.toBe(tokenA);
    const planCount = plan.mock.calls.length;
    await act(async () => { button('核对 A 与当前方案 B').click(); });
    expect(compare.mock.calls[0]?.[0]).toMatchObject({ tokenA, tokenB, blockIndex: 1, baseRevision: snapshot.revision });
    expect(host.querySelector('[aria-label="方案 A"]')?.textContent).toContain('matched');
    expect(host.querySelector('[aria-label="方案 B"]')?.textContent).toContain('skipped');
    expect(host.querySelector('[aria-label="两方案规划回执"]')?.textContent).toContain('画面风险');
    expect(host.querySelector('[aria-label="方案 A"]')?.textContent).toContain('已观察的待处理项');
    expect(host.querySelector('[aria-label="方案 A"]')?.textContent).toContain('不是总工作量或工时');
    expect(button('固定全景机位并排试摆')).toBeTruthy();
    const deferred: Array<() => void> = [];
    const readImage = vi.fn((request: { assetId: string }) => new Promise<AssetCanvasImageReadResponse>(resolve => {
      deferred.push(() => resolve({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING',
        assetId: request.assetId, message: 'fixture intentionally delayed' } }));
    }));
    vi.stubGlobal('pandaStage', { assets: { readCanvasImage: readImage } });
    const comparison = button('固定全景机位并排试摆').closest('details')!;
    await act(() => { comparison.open = true; comparison.dispatchEvent(new Event('toggle')); });
    await act(async () => button('固定全景机位并排试摆').click());
    expect(host.querySelector('[aria-label="试摆 A"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="试摆 B"]')).toBeTruthy();
    expect(readImage).toHaveBeenCalled();
    const clock = host.querySelector<HTMLInputElement>('[aria-label="双方案播放帧"]')!;
    expect(clock.value).toBe('0');
    const control = (name: string) => host.querySelector<HTMLButtonElement>('[aria-label="' + name + '"]')!;
    await act(async () => control('对照下一帧').click());
    expect(clock.value).toBe('1');
    await act(async () => control('对照上一帧').click());
    expect(clock.value).toBe('0');
    expect(control('同步试播')).toBeTruthy();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(async () => button('关闭并排试摆').click());
    await act(async () => deferred.forEach(resolve => resolve()));
    expect(host.querySelector('[aria-label="固定机位开场试摆"]')).toBeNull();
    expect(host.querySelector('[aria-label="两方案规划回执"]')?.textContent).toContain('缺件方案：借用、改造或补件');
    const gap = [...host.querySelectorAll('[aria-label="方案 A"] details')].find(node => node.textContent?.includes('缺件方案'))!;
    await act(() => { gap.setAttribute('open', ''); gap.dispatchEvent(new Event('toggle')); });
    expect(gap.textContent).toContain('目标「缺碗」尺寸与可借原件尺寸均待核对');
    expect(gap.textContent).toContain('独立副本');
    expect(gap.textContent).toContain('按真实持握需求制作握点、安排前后层级');
    expect(gap.textContent).toContain('实际工作量及工时未知');
    expect(host.querySelector('[aria-label="两方案规划回执"]')?.textContent).toContain('其他机位参数未核对，不能确认同机位');
    expect(host.querySelector('[aria-label="两方案规划回执"]')?.textContent).not.toContain('已登记相机键参数相同');

    expect(plan.mock.calls.length).toBe(planCount); expect(commit).not.toHaveBeenCalled(); expect(preview).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(() => button('放弃方案 A').click());
    expect(host.querySelector('[aria-label="两方案规划回执"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(commit).not.toHaveBeenCalled(); expect(preview).not.toHaveBeenCalled();
    enter(field, script.replace('缺碗', '杯')); await settle();
    expect(host.querySelector('[aria-label="两方案规划回执"]')).toBeNull();
    expect(button('核对 A 与当前方案 B').disabled).toBe(true);
    expect(compare).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
