// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { resolveMuseAdaptation } from '../../src/domain/scene/museAdaptation';
import { RecordingReviewControl } from '../../src/renderer/features/shots/RecordingReviewControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('manual review and native adoption use exact selected row; another line can be returned without changing it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject(), audio = crypto.randomUUID();
  base.assets.push({ id: audio, kind: 'audio', relativePath: 'assets/recording.wav', name: '实录', durationMs: 5000, mimeType: 'audio/wav', sha256: 'a'.repeat(64) });
  const plan = planScriptPerformance({ ...base, shots: [] }, '镜头：开场\n背景：背景\n出场：熊猫\n时长：6s\n对白：\n熊猫：好\n熊猫：好', { bindSpeakerInstances: true });
  const adaptationPreview = resolveMuseAdaptation(plan, { workId: crypto.randomUUID(), version: 'V1', title: '原稿', mode: 'compressed',
    readThrough: { chapter: '第一章', start: 1, end: 2 }, excerpts: [{ key: 'first', at: { chapter: '第一章', start: 1, end: 2 }, text: '原稿对白' }], links: [], claims: [], clues: [] });
  const draft = plan.candidateProject!, shot = draft.shots[0]!, [first, second] = shot.dialogues;
  const service = new DialogueService();
  let arranged = service.setTiming(draft, { shotId: shot.id, dialogueId: first!.id, startMs: 100, endMs: 500 });
  arranged = service.setTiming(arranged, { shotId: shot.id, dialogueId: second!.id, startMs: 1000, endMs: 1500 });
  const project = ProjectSchema.parse(captureGenesisScriptSource({ ...plan, candidateProject: arranged, adaptationPreview }));
  editor.open('C:/recording-review.pandastage', project);
  const before = editor.getSnapshot()!;
  vi.stubGlobal('pandaStage', { assets: { readAudio: vi.fn(async ({ assetId }: { assetId: string }) => ({ ok: true, status: 'ready', assetId,
    mimeType: 'audio/wav', bytes: new Uint8Array([1]), byteLength: 1 })), cancelMouthPoseAnalysis: vi.fn(async () => undefined) } });
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  function Surface() {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot)!;
    return createElement(RecordingReviewControl, { snapshot, source: snapshot.project.genesisScriptSources![0]!, disabled: false });
  }
  const label = (name: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(name))!;
  const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
    act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
  const input = (name: string, value: string) => { const node = label(name).querySelector('input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
  const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
  try {
    await act(() => root.render(createElement(Surface)));
    select('镜头', shot.id); select('原稿对白', first!.id); select('原录音', audio);
    input('实录文本', '好啊'); input('录音源起点', '200'); input('录音源终点', '600');
    select('实录说话人', IDS.character); select('导演语义判断', 'unchanged'); input('判断依据', '人工听写');
    act(() => button('核对本句').click());
    expect(button('采纳实录').disabled).toBe(true);
    expect(button('试听原录音该句').disabled).toBe(false);
    act(() => button('试听原录音该句').click());
    act(() => label('已试听核对').querySelector('input')!.click());
    expect(button('采纳实录').disabled).toBe(false);
    input('实录文本', '好呀'); act(() => button('核对本句').click());
    expect(button('采纳实录').disabled).toBe(true);
    input('实录文本', '好啊'); act(() => button('核对本句').click());
    act(() => button('试听原录音该句').click());
    act(() => label('已试听核对').querySelector('input')!.click());
    expect(button('采纳实录').disabled).toBe(false);
    expect(editor.getSnapshot()).toBe(before);
    await act(async () => button('采纳实录').click());
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[0]).toMatchObject({ text: '好啊', startMs: 200, endMs: 600 });
    select('原稿对白', second!.id);
    act(() => label('整句遗漏').querySelector('input')!.click());
    act(() => button('核对本句').click());
    expect(button('采纳实录').disabled).toBe(true);
    await act(async () => button('退回，保留原稿和录音证据').click());
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[1]).toEqual(before.project.shots[0]!.dialogues[1]);
    select('原稿对白', first!.id);
    await act(async () => button('撤回本句采纳').click());
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
  } finally { await act(() => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});
