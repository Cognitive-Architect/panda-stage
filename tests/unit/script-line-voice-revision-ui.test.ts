// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance, type Project } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import type { EditorialPreviewGeometry } from '../../src/renderer/features/shots/GenesisScriptContext';
import { ScriptLineVoiceRevisionControl } from '../../src/renderer/features/shots/ScriptLineVoiceRevisionControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { buildProject, IDS } from './domain/testProject';

it.each([false,true])('from the selected line compares timing, previews without a write and applies an exact recording (takes: %s)', async (withTakes) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const old = crypto.randomUUID(), short = crypto.randomUUID(), long = crypto.randomUUID(), extraLong = crypto.randomUUID(), denied = crypto.randomUUID();
  const base = buildProject();
  const rest = crypto.randomUUID(), open = crypto.randomUUID();
  base.characters[0]!.mouthPoseSet = { driveMode: 'mouth-poses', restPoseId: rest, poses: [
    { id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
    { id: open, name: '开口', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
  ], analyzerMapping: { rest, closed: rest, open, wide: open, round: open } };
  base.assets.push(...[{ id: old, durationMs: 500, name: '原录音' }, { id: short, durationMs: 200, name: '新短录音' }, { id: long, durationMs: 1500, name: '长录音' }, { id: extraLong, durationMs: 5000, name: '需要延镜' }, { id: denied, durationMs: 100, name: '限制录音' }]
    .map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'a'.repeat(64) })));
  const model = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] },
    '镜头：开场\n背景：背景\n出场：熊猫\n时长：4s\n对白：\n熊猫：原句。\n熊猫：下一句。', { bindSpeakerInstances: true })));
  const shot = model.shots[0]!, [line, next] = shot.dialogues, source = model.genesisScriptSources![0]!;
  const service = new DialogueService();
  let voiced = service.setTiming(model, { shotId: shot.id, dialogueId: line!.id, startMs: 0, endMs: 1000 });
  voiced = service.setTiming(voiced, { shotId: shot.id, dialogueId: next!.id, startMs: 1200, endMs: 2000 });
  voiced = service.bindAudio(voiced, { shotId: shot.id, dialogueId: line!.id, assetId: old, sourceStartMs: 0, sourceEndMs: 500 });
  const cueId = crypto.randomUUID(), sfxId = crypto.randomUUID();
  voiced = ProjectSchema.parse({ ...voiced, shots: voiced.shots.map(s => s.id !== shot.id ? s : {
    ...s, audioClips: [...s.audioClips, { id: sfxId, name: '拳声', assetId: old, role: 'sfx', startMs: 550, endMs: 650, offsetMs: 0, volume: 0.8 }],
    effectCues: [{ id: cueId, name: '跟后句', driver: { kind: 'dialogue', id: next!.id, edge: 'start' }, lastDriverMs: 1200,
      layerIds: [], eventIds: [], audioClipIds: [sfxId] }],
  }) });
  let aId: string | undefined;
  if (withTakes) {
    voiced = editShotTake(voiced, shot.id, { kind: 'fork', name: 'B' });
    aId = voiced.shotTakes![0]!.takes.find(row => row.id !== voiced.shotTakes![0]!.activeId)!.id;
    const sequenceId = crypto.randomUUID();
    voiced = ProjectSchema.parse({ ...voiced, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '正片', occurrences: [{ id: crypto.randomUUID(), shotId: shot.id,
        takeId: aId, sourceInMs: 0, sourceOutMs: shot.durationMs }] }] });
  }
  voiced = recordPartSourceEvidence(voiced, denied, 'a'.repeat(64), { use: 'project-use', decision: 'restricted', basis: '作者撤回许可' });
  editor.open('C:/synthetic-voice-revision.pandastage', voiced);
  let before = editor.getSnapshot()!;
  const analyzeMouthPoses = vi.fn(async ({ durationMs }: { durationMs: number }) =>
    [{ category: 'open', startMs: 0, endMs: durationMs }]);
  vi.stubGlobal('pandaStage', { assets: { analyzeMouthPoses, readAudio: vi.fn(async ({ assetId }: { assetId: string }) => ({ ok: true, status: 'ready', assetId,
    mimeType: 'audio/wav', bytes: new Uint8Array([1]), byteLength: 1 })), cancelMouthPoseAnalysis: vi.fn(async () => undefined) } });
  const preview = vi.fn<(draft: Project, shotId: string, range: 'shot', geometry: EditorialPreviewGeometry) => boolean>(() => true);
  const rootNode = document.createElement('div'); document.body.append(rootNode);
  const root = createRoot(rootNode);
  function Surface() {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot)!;
    return createElement(ScriptLineVoiceRevisionControl, { snapshot, sourceId: source.id, shotId: shot.id,
      dialogueId: line!.id, text: '新句。', disabled: false, onPreview: preview, onAdopt: () => undefined });
  }
  const button = (name: string) => [...rootNode.querySelectorAll('button')].find(row => row.textContent === name)! as HTMLButtonElement;
  const choose = async (id: string) => act(() => {
    const select = rootNode.querySelector<HTMLSelectElement>('select[aria-label="选择本句新录音"]')!;
    select.value = id; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const click = async (name: string) => act(async () => { button(name).click(); });
  try {
    await act(() => root.render(createElement(Surface)));
    expect(rootNode.querySelector<HTMLOptionElement>(`select[aria-label="选择本句新录音"] option[value="${denied}"]`)?.disabled).toBe(true);
    if (withTakes) {
      expect(rootNode.textContent).toContain('当前编辑演法：B');
      expect(rootNode.textContent).toContain('正片 · 原版（与当前编辑不一致）');
      await choose(short); await click('比较时段方案');
      expect(button('听原版').disabled).toBe(true);
      expect(button('试听保留版').disabled).toBe(true);
      expect(button('采纳保留版').disabled).toBe(true);
      expect(editor.getSnapshot()).toBe(before);
      await click('切换至作品演法“原版”并重新核对');
      before = editor.getSnapshot()!;
      expect(before.project.shotTakes![0]!.activeId).toBe(aId);
      expect(rootNode.textContent).toContain('当前编辑演法：原版');
    }
    await choose(long); await click('比较时段方案');
    const deniedShort = rootNode.querySelector<HTMLOptionElement>(`select[aria-label="选择已确认的短录"] option[value="${denied}"]`);
    expect(deniedShort?.disabled).toBe(true);
    expect(deniedShort?.textContent).toContain('限制工程使用');
    expect(rootNode.textContent).toContain('相邻对白：下一句。');
    expect(button('采纳保留版').disabled).toBe(true); expect(button('采纳调整版').disabled).toBe(true);
    expect(button('试听借尾版').disabled).toBe(true); expect(button('采纳借尾版').disabled).toBe(true);
    await act(() => {
      const sound = rootNode.querySelector<HTMLSelectElement>('select[aria-label="声音归属 拳声"]')!;
      sound.value = 'follow'; sound.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('比较时段方案');
    expect(button('试听借尾版').disabled).toBe(false); expect(button('采纳借尾版').disabled).toBe(false);
    await choose(extraLong); await click('比较时段方案');
    expect(button('试听延镜版').disabled).toBe(true);
    expect(rootNode.textContent).toContain('镜头 4s → 5.8s');
    const extend = [...rootNode.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find(row => row.parentElement?.textContent?.includes('允许仅按差额延长'))!;
    await act(() => extend.click()); await click('比较时段方案');
    expect(button('采纳延镜版').disabled).toBe(false);
    await click('试听延镜版');
    expect(preview.mock.calls[0]![0].shots[0]!.durationMs).toBe(5800);
    const extension = preview.mock.calls[0]![3];
    expect(extension.readOnlySource).toBe(before.project);
    expect(extension.soundAudition?.variants.map(row => ({ id: row.id, window: row.window }))).toEqual(expect.arrayContaining([
      { id: 'original', window: { startMs: 0, endMs: 4000 } },
      { id: 'primary:extend', window: { startMs: 0, endMs: 5800 } },
    ]));
    expect(extension.soundAudition?.initialTakeId).toBe('primary:extend');
    if (withTakes) expect(preview.mock.calls[0]![0].editorialSequences![0]!.occurrences[0]!.sourceOutMs).toBe(5800);
    expect(editor.getSnapshot()).toBe(before);
    preview.mockClear();
    await choose(long); await click('比较时段方案');
    // Explicit-only with no approved ranges must refuse the very same borrow.
    const only = [...rootNode.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find(row => row.parentElement?.textContent?.includes('仅借明确获准区间'))!;
    await act(() => only.click());
    await click('比较时段方案');
    expect(button('采纳借尾版').disabled).toBe(true);
    expect(rootNode.textContent).toContain('差额 0.3s');
    expect(editor.getSnapshot()).toBe(before);
    await act(() => only.click());
    await click('比较时段方案');
    await click('试听借尾版');
    expect(preview).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0]![0].shots[0]!.dialogues[0]).toMatchObject({ startMs: 0, endMs: 1500 });
    expect(preview.mock.calls[0]![0].shots[0]!.dialogues[1]).toMatchObject({ startMs: 1500, endMs: 2300 });
    expect(preview.mock.calls[0]![0].shots[0]!.audioClips.find(row => row.id === sfxId)).toMatchObject({ startMs: 850, endMs: 950, volume: 0.8 });
    expect(editor.getSnapshot()).toBe(before);
    preview.mockClear();
    // Compare an explicitly chosen shorter take alongside the longer recording.
    // Its audition must use that actual asset rather than cropping the long take.
    await act(() => {
      const alternate = rootNode.querySelector<HTMLSelectElement>('select[aria-label="选择已确认的短录"]')!;
      alternate.value = short; alternate.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('比较时段方案');
    expect(button('采纳保留版').disabled).toBe(true);
    expect(button('采纳短录保留版').disabled).toBe(false);
    await click('试听短录保留版');
    expect(preview).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0]![0].shots[0]!.audioClips[0]).toMatchObject({ assetId: short, startMs: 0, endMs: 200 });
    const comparison = preview.mock.calls[0]![3].soundAudition!;
    expect(comparison.variants.map(row => row.id)).toEqual(expect.arrayContaining(['original', 'primary:borrow-tail', 'short:keep']));
    expect(comparison.variants.find(row => row.id === 'original')?.project).toBe(before.project);
    expect(comparison.variants.find(row => row.id === 'short:keep')?.project.shots[0]!.audioClips[0]).toMatchObject({ assetId: short, startMs: 0, endMs: 200 });
    expect(comparison.variants.find(row => row.id === 'primary:borrow-tail')?.window).toEqual({ startMs: 0, endMs: 2300 });
    expect(editor.getSnapshot()).toBe(before);
    const otherNode = document.createElement('div'); document.body.append(otherNode);
    const otherRoot = createRoot(otherNode);
    const otherPreview = vi.fn(() => true);
    try {
      await act(() => otherRoot.render(createElement(ScriptLineVoiceRevisionControl, {
        snapshot: before, sourceId: source.id, shotId: shot.id, dialogueId: next!.id, text: '后句。', disabled: false,
        onPreview: otherPreview, onAdopt: () => undefined,
      })));
      await act(() => {
        const select = otherNode.querySelector<HTMLSelectElement>('select[aria-label="选择本句新录音"]')!;
        select.value = short; select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const clickOther = async (name: string) => act(async () => {
        ([...otherNode.querySelectorAll('button')].find(row => row.textContent === name)! as HTMLButtonElement).click();
      });
      await clickOther('比较时段方案');
      await clickOther('试听保留版');
      expect(otherPreview).toHaveBeenCalledOnce();
      expect(editor.getSnapshot()).toBe(before);
      const staleAnalysisCount = analyzeMouthPoses.mock.calls.length;
      await click('采纳短录保留版');
      expect(editor.getSnapshot()).toBe(before);
      expect(rootNode.querySelector('[role="alert"]')?.textContent).toContain('重新试听');
      expect(analyzeMouthPoses).toHaveBeenCalledTimes(staleAnalysisCount);
    } finally {
      await act(() => otherRoot.unmount()); otherNode.remove();
    }
    // An explicit recheck establishes the new exact candidate. The old
    // audition must never silently regenerate or apply after another line.
    preview.mockClear();
    await click('试听短录保留版');
    const reviewedMouth = preview.mock.calls[0]![3].soundAudition!.variants
      .find(row => row.id === 'short:keep')!.project.shots[0]!.timelineEvents;
    expect(reviewedMouth.some(row => row.type === 'mouth-pose' && row.origin === 'generated')).toBe(true);
    const analysisCount = analyzeMouthPoses.mock.calls.length;
    await click('采纳短录保留版');
    expect(analyzeMouthPoses).toHaveBeenCalledTimes(analysisCount);
    expect(editor.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual(reviewedMouth);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({ text: '新句。', startMs: 0, endMs: 1000 });
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[1]).toEqual(before.project.shots[0]!.dialogues[1]);
    expect(editor.history.getSnapshot().undoCount).toBe(withTakes ? 2 : 1);
    if (withTakes) expect(editorialClock(editor.getSnapshot()!.project).spans[0]!.shot.audioClips[0]!.assetId).toBe(short);
    // The default leaves the following dialogue in place. Tightening is a separate
    // explicit choice and consumes only the newly released 300ms, not the old hold.
    await act(() => { expect(editor.undo()).toBe(true); });
    before = editor.getSnapshot()!;
    await choose(short);
    await act(() => {
      const sound = rootNode.querySelector<HTMLSelectElement>('select[aria-label="声音归属 拳声"]')!;
      sound.value = 'lock'; sound.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('比较时段方案');
    expect(button('采纳收紧版').disabled, rootNode.textContent ?? '').toBe(false);
    preview.mockClear();
    await click('试听收紧版');
    expect(preview.mock.calls[0]![0].shots[0]!.dialogues[1]).toMatchObject({ startMs: 900, endMs: 1700 });
    expect(editor.getSnapshot()).toBe(before);
    await click('采纳收紧版');
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[1]).toMatchObject({ startMs: 900, endMs: 1700 });
    expect(editor.getSnapshot()!.project.shots[0]!.audioClips.find(row => row.id === sfxId)).toEqual(before.project.shots[0]!.audioClips.find(row => row.id === sfxId));
    expect(editor.history.getSnapshot().undoCount).toBe(withTakes ? 2 : 1);
    await act(() => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toEqual(before.project.shots[0]!.dialogues);
  } finally { await act(() => root.unmount()); rootNode.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('shows protected-range extension conflict, legal shortfall, and alternatives before approval in the UI', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const a1 = crypto.randomUUID(), a2 = crypto.randomUUID(), aPlus250 = crypto.randomUUID();
  const base = buildProject();
  base.assets.push(...[
    { id: a1, durationMs: 3105, name: '48狗蛋' },
    { id: a2, durationMs: 2659, name: '49狗蛋' },
    { id: aPlus250, durationMs: 3355, name: '48长250' },
  ].map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'e'.repeat(64) })));
  let model = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] },
    '镜头：20 好牙口\n背景：背景\n出场：熊猫\n时长：6s\n对白：\n熊猫：修仙界的牙口都这么顶的吗？\n熊猫：刚才砸地上，连层皮都没擦破！', { bindSpeakerInstances: true })));
  const shot = model.shots[0]!, [line, next] = shot.dialogues, source = model.genesisScriptSources![0]!;
  const service = new DialogueService();
  model = service.setTiming(model, { shotId: shot.id, dialogueId: line!.id, startMs: 0, endMs: 3105 });
  model = service.setTiming(model, { shotId: shot.id, dialogueId: next!.id, startMs: 3105, endMs: 5764 });
  model = service.bindAudio(model, { shotId: shot.id, dialogueId: line!.id, assetId: a1, sourceStartMs: 0, sourceEndMs: 3105 });
  model = service.bindAudio(model, { shotId: shot.id, dialogueId: next!.id, assetId: a2, sourceStartMs: 0, sourceEndMs: 2659 });
  editor.open('C:/synthetic-voice-protected-extend.pandastage', model);
  const rootNode = document.createElement('div'); document.body.append(rootNode);
  const root = createRoot(rootNode);
  function Surface() {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot)!;
    return createElement(ScriptLineVoiceRevisionControl, { snapshot, sourceId: source.id, shotId: shot.id,
      dialogueId: line!.id, text: line!.text, disabled: false, onPreview: () => true, onAdopt: () => undefined });
  }
  const setInput = async (label: string, value: string) => act(() => {
    const input = rootNode.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const button = (name: string) => [...rootNode.querySelectorAll('button')].find(row => row.textContent === name)! as HTMLButtonElement;
  try {
    await act(() => root.render(createElement(Surface)));
    await act(() => {
      const select = rootNode.querySelector<HTMLSelectElement>('select[aria-label="选择本句新录音"]')!;
      select.value = aPlus250; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Mark borrowable 5.764–6s and protected 5.92–6s without enabling allowExtendShot.
    await act(() => {
      const kind = rootNode.querySelector<HTMLSelectElement>('select[aria-label="时段用途"]')!;
      kind.value = 'borrow'; kind.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await setInput('作者时段起点', '5.764');
    await setInput('作者时段终点', '6');
    await act(async () => { button('标记时段').click(); });
    await act(() => {
      const kind = rootNode.querySelector<HTMLSelectElement>('select[aria-label="时段用途"]')!;
      kind.value = 'protect'; kind.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await setInput('作者时段起点', '5.92');
    await setInput('作者时段终点', '6');
    await act(async () => { button('标记时段').click(); });
    await act(async () => { button('比较时段方案').click(); });
    const extendItem = [...rootNode.querySelectorAll('li')].find(row => row.textContent?.includes('按差额延长镜头'))!;
    expect(extendItem.textContent).toContain('理论增量 +0.014s');
    expect(extendItem.textContent).toContain('合法缺口 0.094s');
    expect(extendItem.textContent).toContain('存在冲突，不可执行');
    expect(extendItem.textContent).toContain('5920–6000ms');
    expect(extendItem.textContent).not.toContain('延长镜头需明确授权');
    expect(button('采纳延镜版').disabled).toBe(true);
  } finally { await act(() => root.unmount()); rootNode.remove(); editor.clear(); vi.unstubAllGlobals(); }
});
