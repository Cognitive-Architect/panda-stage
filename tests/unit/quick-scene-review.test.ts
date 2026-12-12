// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { planScriptPerformance, ShotService } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { AutoScenePanel } from '../../src/renderer/features/shots/AutoScenePanel';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { GenesisActorCreationController } from '../../src/renderer/features/characters/createGenesisActor';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { scenePreviewStore } from '../../src/renderer/stores/scenePreviewStore';
import type { GenesisScriptCommitResponse } from '../../src/shared/genesis-script-api';
import { buildProject, IDS } from './domain/testProject';

function setText(element: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

async function open(project = buildProject(), actions: GenesisScriptActions | null = null) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  editorProjectStore.open('D:/quick-scene-review', project);
  function Workspace() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
    return createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(AutoScenePanel, { snapshot, quick: true, onBack: () => {} }));
  }
  await act(async () => root.render(createElement(Workspace)));
  const get = <T extends HTMLElement>(selector: string) => {
    const element = host.querySelector<T>(selector);
    expect(element, selector).not.toBeNull();
    return element!;
  };
  const button = (name: string, within: ParentNode = host) => {
    const element = [...within.querySelectorAll('button')].find(item => item.textContent?.trim() === name);
    expect(element, name).toBeDefined();
    return element!;
  };
  const click = async (target: HTMLElement) => { await act(async () => target.click()); };
  const input = () => get<HTMLTextAreaElement>('[data-testid="auto-scene-input"]');
  const author = async (value: string) => { await act(async () => setText(input(), value)); };
  const confirm = () => get<HTMLButtonElement>('[data-testid="auto-scene-confirm"]');
  const close = async () => { await act(async () => root.unmount()); host.remove(); };
  return { host, get, button, click, input, author, confirm, close };
}

it('keeps cues and excluded actions through text editing, partial generation and scene reordering', async () => {
  const project = buildProject();
  const voice = { id: crypto.randomUUID(), kind: 'audio' as const, mimeType: 'audio/wav' as const,
    name: '第一句录音', relativePath: 'assets/audio/first.wav', sha256: 'a'.repeat(64), durationMs: 600 };
  const ui = await open({ ...project, assets: [...project.assets, voice] });
  const start = '镜头：甲\n对白：旁白：先开始。\n---\n镜头：乙\n出场：熊猫\n对白：\n熊猫：第一句。\n熊猫：第二句。\n表演：\n3｜移动｜x=180｜y=220\n镜头时间=1600ms｜淡入｜目标=角色1';
  try {
    await ui.click(ui.button('剧本文本'));
    await ui.author(start);
    const duration = (ordinal: number) => ui.get<HTMLInputElement>(`[aria-label="第 ${ordinal} 句对白时长（毫秒）"]`);
    await act(async () => {
      const select = ui.get<HTMLSelectElement>('[aria-label="第 2 句配音选择"]');
      select.value = voice.id; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => setText(duration(3), '400'));
    await ui.click(ui.get('[aria-label="包含表演 镜头时间=1600ms｜淡入｜目标=角色1"]'));
    await ui.author(start.replace('先开始。', '先开始。\n旁白：增加一句。').replace('第二句。', '第二句改文案。'));
    await ui.author(ui.input().value.replace('镜头：乙', '镜头：乙改名'));
    expect(ui.input().value).toContain('4｜移动');
    expect(duration(4).value).toBe('400');
    expect(ui.get<HTMLSelectElement>('[aria-label="第 3 句配音选择"]').value).toBe(voice.id);
    await ui.click(ui.button('可视化'));
    await ui.click(ui.button('乙改名'));
    await ui.click(ui.get('[aria-label="上移草稿"]'));
    expect(ui.input().value).toContain('2｜移动');
    await ui.click(ui.get('[aria-label="纳入 乙改名"]'));
    await ui.click(ui.confirm());
    expect(editorProjectStore.getSnapshot()!.project.shots.at(-1)?.name).toBe('甲');
    expect(ui.input().value).toContain('2｜移动');
    await ui.click(ui.get('[aria-label="纳入 乙改名"]'));
    expect(ui.get<HTMLInputElement>('[aria-label="包含表演 镜头时间=1600ms｜淡入｜目标=角色1"]').checked).toBe(false);
    await ui.click(ui.confirm());
    const shot = editorProjectStore.getSnapshot()!.project.shots.at(-1)!;
    expect(shot.name).toBe('乙改名');
    expect(shot.dialogues.map(row => row.text)).toEqual(['第一句。', '第二句改文案。']);
    expect(shot.dialogues[1]!.endMs - shot.dialogues[1]!.startMs).toBe(400);
    expect(shot.audioClips).toEqual([expect.objectContaining({ assetId: voice.id })]);
    expect(shot.timelineEvents).toHaveLength(1);
    expect(shot.timelineEvents[0]?.startMs).toBe(shot.dialogues[1]?.startMs);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  } finally { await ui.close(); }
});

it('keeps inherited template targets separate from reordered and copied text objects', async () => {
  const fixture = buildProject();
  const art = fixture.assets.find(asset => asset.id === IDS.assetBg)!;
  const props = ['圆凳', '杯子', '灯笼'].map(name => ({ ...art, id: crypto.randomUUID(), name }));
  const project = new ShotService().saveShotTemplate({ ...fixture, assets: [...fixture.assets, ...props] }, IDS.shot, { name: '店面' });
  const ui = await open(project);
  const original = '镜头：开店\n模板：店面\n出场：张三、李四\n道具：圆凳、杯子\n表演：镜头时间=300ms｜移动｜目标=道具3｜x=55｜y=66';
  const choose = async (label: string, name: string) => {
    await ui.click(ui.get(`button[aria-label^="${label}："]`));
    await ui.click(ui.button(name, ui.get(`ul[aria-label="${label}"]`)));
  };
  const x = async (name: string, value: string) => {
    const field = ui.get<HTMLInputElement>(`input[aria-label="${name} X"]`);
    await act(async () => { field.focus(); field.value = value; field.blur(); });
  };
  try {
    await ui.click(ui.button('剧本文本'));
    await ui.author(original);
    await choose('角色 熊猫', '熊猫 · 生气');
    await choose('角色 李四', '熊猫 · 正常');
    await choose('道具 杯子', '灯笼');
    await x('道具', '111');
    await x('灯笼', '777');
    await ui.author(original.replace('张三、李四', '李四').replace('圆凳、杯子', '杯子'));
    expect(ui.input().value).toContain('目标=道具2');
    expect(ui.get('button[aria-label^="角色 李四："]').getAttribute('aria-label')).toContain('熊猫 · 正常');
    expect(ui.get('button[aria-label^="角色 熊猫："]').getAttribute('aria-label')).toContain('熊猫 · 生气');
    expect(ui.get('button[aria-label^="道具 杯子："]').getAttribute('aria-label')).toContain('灯笼');
    await ui.click(ui.button('可视化'));
    await ui.click(ui.get('[aria-label="复制草稿"]'));
    await ui.click(ui.confirm());
    const result = editorProjectStore.getSnapshot()!.project;
    const copies = result.shots.slice(-2);
    expect(copies[0]?.layers[0]?.id).not.toBe(copies[1]?.layers[0]?.id);
    for (const shot of copies) {
      expect(shot.layers.find(layer => layer.name === '角色')?.source).toMatchObject({
        kind: 'character', characterId: IDS.character, expressionId: IDS.expressionAngry,
      });
      const inherited = shot.layers.find(layer => layer.name === '道具');
      expect(inherited?.x).toBe(111);
      const moved = shot.layers.find(layer => layer.id === shot.timelineEvents[0]?.layerId);
      expect(moved?.source).toEqual({ kind: 'asset', assetId: props[2]!.id });
      expect(moved?.x).toBe(777);
      expect(moved?.id).not.toBe(inherited?.id);
    }
    expect(result.shotTemplates).toEqual(project.shotTemplates);
    expect(result.characters).toEqual(project.characters);
  } finally { await ui.close(); }
});

it.each(['shot', 'dialogue'] as const)('creates a real GUI movement with signed decimal coordinates (%s time)', async basis => {
  const ui = await open();
  try {
    await ui.click(ui.button('剧本文本'));
    await ui.author('镜头：位移\n出场：熊猫\n对白：熊猫：走。');
    await act(async () => setText(ui.get('[aria-label="第 1 句对白时长（毫秒）"]'), '500'));
    await ui.click(ui.button('可视化'));
    const form = ui.button('加入表演').closest('form')!;
    const select = async (index: number, value: string) => {
      await act(async () => {
        const field = form.querySelectorAll('select')[index]!;
        field.value = value; field.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    await select(0, 'move');
    await select(1, '角色1');
    if (basis === 'dialogue') {
      await select(2, 'end');
      await select(3, '1');
    }
    form.querySelector<HTMLInputElement>('[name="x"]')!.value = '-12.5';
    form.querySelector<HTMLInputElement>('[name="y"]')!.value = '200.25';
    form.querySelector<HTMLInputElement>('[name="time"]')!.value = '100';
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(ui.input().value).toContain('｜移动｜');
    expect(ui.input().value).toContain('｜x=-12.5｜y=200.25');
    await ui.click(ui.confirm());
    const shot = editorProjectStore.getSnapshot()!.project.shots.at(-1)!;
    expect(shot.timelineEvents).toHaveLength(1);
    expect(shot.timelineEvents[0]?.startMs).toBe(basis === 'shot' ? 100 : shot.dialogues[0]!.endMs + 100);
    expect(shot.timelineEvents[0]).toMatchObject({ type: 'move', to: { x: 0, y: 200.25 } });
  } finally { await ui.close(); }
});

it('keeps drafts isolated from incremental update text and locks creation through trusted receipt recovery', async () => {
  const existing = planScriptPerformance(buildProject(), '镜头：已生成');
  const project = captureGenesisScriptSource(existing, crypto.randomUUID(), 'a'.repeat(64))!;
  const controller = new GenesisActorCreationController(editorProjectStore);
  let candidate: ReturnType<typeof planScriptPerformance>;
  let resolve!: (reply: GenesisScriptCommitResponse) => void;
  let replyMode: 'delay' | 'unknown' | 'recover' = 'delay';
  let calls = 0;
  const actions: GenesisScriptActions = {
    async plan(request) {
      candidate = planScriptPerformance(request.project, request.script, {
        previousDialogueRows: request.previousDialogueRows,
        previousDialogueRowsAreMapped: request.previousDialogueRowsAreMapped,
        overrides: { scene: request.scene, pendingUnvoiced: true, excludedDirectiveIds: request.excludedDirectiveIds },
      });
      return { ok: true, token: crypto.randomUUID(), plan: candidate };
    },
    commit(request, label, present, settled) {
      const plan = candidate;
      return controller.startScript(request, async () => {}, async payload => {
        calls++;
        if (replyMode === 'delay') return new Promise(done => { resolve = done; });
        if (replyMode === 'unknown') return { ok: false, uncertain: true, message: '未结算' };
        return { ok: true, operationId: payload.token, savedRevision: payload.baseRevision + 1,
          createdShotIds: [...plan.createdShotIds], firstShotId: plan.createdShotIds[0]!,
          project: plan.candidateProject!, performanceLinks: [] };
      }, label, present, undefined, settled);
    },
    preview: () => false,
  };
  const ui = await open(project, actions);
  const raw = '镜头：待生成甲\n---\n镜头：保留乙';
  const waitForPlan = async () => {
    await act(async () => { await new Promise(done => setTimeout(done, 150)); });
    expect(ui.confirm().disabled).toBe(false);
  };
  try {
    await ui.click(ui.button('剧本文本'));
    await ui.author(raw);
    await ui.click(ui.button('更新已有剧本'));
    await act(async () => setText(ui.get('textarea[aria-label="更新后的剧本"]'), '镜头：只是改旧作品'));
    await ui.click(ui.button('返回生成新内容'));
    expect(ui.input().value).toBe(raw);
    await ui.click(ui.button('可视化'));
    await ui.click(ui.get('[aria-label="纳入 保留乙"]'));
    await ui.click(ui.button('剧本文本'));
    await waitForPlan();
    await ui.click(ui.confirm());
    await act(async () => {
      ui.input().dispatchEvent(Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
        clipboardData: { getData: () => '镜头：不应被粘贴' },
      }));
      setText(ui.input(), '镜头：不应写入');
      ui.button('填入示例').click();
      ui.confirm().click();
    });
    expect(ui.input().value).toBe(raw);
    expect(calls).toBe(1);
    await act(async () => resolve({ ok: false, message: '保存失败，请重试' }));
    expect(ui.get('[role="alert"]').textContent).toBe('保存失败，请重试');
    expect(ui.confirm().disabled).toBe(false);
    replyMode = 'unknown';
    await ui.click(ui.confirm());
    expect(ui.confirm().disabled).toBe(true);
    expect(controller.getSnapshot().kind).toBe('unknown');
    replyMode = 'recover';
    await act(async () => { await controller.query(); });
    expect(ui.input().value).toBe('镜头：保留乙');
    expect(editorProjectStore.getSnapshot()!.project.shots.at(-1)?.name).toBe('待生成甲');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(calls).toBe(4);
  } finally { await ui.close(); }
});

it('keeps a template draft configured through invalid header input without generating it or touching the other shot', async () => {
  const fixture = buildProject();
  const art = fixture.assets.find(asset => asset.id === IDS.assetBg)!;
  const lamp = { ...art, id: crypto.randomUUID(), name: '灯笼' };
  const voice = { id: crypto.randomUUID(), kind: 'audio' as const, mimeType: 'audio/wav' as const,
    name: '店门录音', relativePath: 'assets/audio/open.wav', sha256: 'a'.repeat(64), durationMs: 600 };
  const project = new ShotService().saveShotTemplate({ ...fixture, assets: [...fixture.assets, lamp, voice] }, IDS.shot, { name: '店面' });
  const ui = await open(project);
  const extraShot = '镜头：正常镜头\n时长：2s\n对白：旁白：其他镜头。';
  const source = [
    '镜头：旧店名\n时长：3s\n模板：店面\n出场：伙计\n道具：招牌',
    '对白：\n伙计：欢迎。\n伙计：请进。',
    '表演：\n2｜移动｜目标=道具2｜x=350｜y=250\n镜头时间=2100ms｜淡入｜目标=道具2',
  ].join('\n') + '\n---\n' + extraShot;
  const choose = async (label: string, name: string) => {
    await ui.click(ui.get(`button[aria-label^="${label}："]`));
    await ui.click(ui.button(name, ui.get(`ul[aria-label="${label}"]`)));
  };
  const x = async (name: string, value: string) => {
    const field = ui.get<HTMLInputElement>(`input[aria-label="${name} X"]`);
    await act(async () => { field.focus(); field.value = value; field.blur(); });
  };
  try {
    await ui.click(ui.button('剧本文本'));
    await ui.author(source);
    await choose('角色 熊猫', '熊猫 · 生气');
    await choose('角色 伙计', '熊猫 · 正常');
    await choose('道具 招牌', '灯笼');
    await x('道具', '111');
    await x('灯笼', '777');
    await act(async () => {
      const select = ui.get<HTMLSelectElement>('[aria-label="第 1 句配音选择"]');
      select.value = voice.id; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => setText(ui.get('[aria-label="第 2 句对白时长（毫秒）"]'), '430'));
    await ui.click(ui.get('[aria-label="包含表演 镜头时间=2100ms｜淡入｜目标=道具2"]'));
    await ui.click(ui.get('[aria-label="包含镜头 正常镜头"]'));
    await ui.author(source.replace('镜头：旧店名', '镜头：'));
    expect(ui.get('[data-testid="auto-scene-parse-issues"]').textContent).toContain('缺少有效');
    expect(ui.confirm().disabled).toBe(true);
    await ui.author(ui.input().value.replace('镜头：\n', '镜头：新\n'));
    await ui.author(ui.input().value.replace('镜头：新\n', '镜头：新店名\n'));
    await ui.author(ui.input().value.replace('时长：3s', '时长：'));
    expect(ui.get('[data-testid="auto-scene-parse-issues"]').textContent).toContain('时长');
    await ui.author(ui.input().value.replace('时长：\n', '时长：1x\n'));
    expect(ui.get('[data-testid="auto-scene-parse-issues"]').textContent).toContain('时长');
    expect(ui.confirm().disabled).toBe(true);
    await ui.click(ui.get('[aria-label="包含镜头 正常镜头"]'));
    expect(ui.get<HTMLButtonElement>('[data-testid="auto-scene-preview-1"]').disabled).toBe(true);
    await ui.click(ui.get('[data-testid="auto-scene-preview-2"]'));
    expect(scenePreviewStore.getSnapshot()?.previewShotName).toBe('正常镜头');
    await ui.click(ui.confirm());
    expect(editorProjectStore.getSnapshot()!.project.shots.at(-1)?.name).toBe('正常镜头');
    expect(ui.input().value).not.toContain(extraShot);
    expect(ui.input().value).toContain('2｜移动｜目标=道具2');
    await ui.author(ui.input().value.replace('时长：1x', '时长：4s'));
    expect(ui.get<HTMLInputElement>('[aria-label="包含表演 镜头时间=2100ms｜淡入｜目标=道具2"]').checked).toBe(false);
    expect(ui.get<HTMLInputElement>('[aria-label="第 2 句对白时长（毫秒）"]').value).toBe('430');
    expect(ui.get<HTMLSelectElement>('[aria-label="第 1 句配音选择"]').value).toBe(voice.id);
    await ui.click(ui.confirm());
    const saved = editorProjectStore.getSnapshot()!.project;
    const shot = saved.shots.at(-1)!;
    expect(shot).toMatchObject({ name: '新店名', durationMs: 4000 });
    expect(shot.layers.find(row => row.name === '角色')?.source).toMatchObject({ expressionId: IDS.expressionAngry });
    expect(shot.layers.find(row => row.name === '道具')?.x).toBe(111);
    expect(shot.audioClips).toEqual([expect.objectContaining({ assetId: voice.id })]);
    expect(shot.dialogues[1]!.endMs - shot.dialogues[1]!.startMs).toBe(430);
    expect(shot.timelineEvents).toEqual([expect.objectContaining({ type: 'move', startMs: shot.dialogues[1]!.startMs })]);
    expect(shot.layers.find(row => row.id === shot.timelineEvents[0]!.layerId)).toMatchObject({
      source: { kind: 'asset', assetId: lamp.id }, x: 777,
    });
    expect(saved.shotTemplates).toEqual(project.shotTemplates);
    expect(saved.characters).toEqual(project.characters);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  } finally { await ui.close(); }
});
