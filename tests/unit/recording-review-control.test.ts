// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { resolveMuseAdaptation } from '../../src/domain/scene/museAdaptation';
import { RecordingReviewControl } from '../../src/renderer/features/shots/RecordingReviewControl';
import { inspectDialogueAlignment } from '../../src/shared/dialogue-alignment';
import { reviewDialogueRecording } from '../../src/renderer/shell/desktopAutomationRecordingReview';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('distinguishes automatic script creation receipts from a confirmed voice or revised row', () => {
  const project = buildProject(), recordingAssetId = crypto.randomUUID();
  project.assets.push({ id: recordingAssetId, kind: 'audio', relativePath: 'assets/voice.wav', name: '实录',
    durationMs: 2000, mimeType: 'audio/wav', sha256: 'a'.repeat(64) });
  const plan = planScriptPerformance({ ...project, shots: [] }, '镜头：开场\n时长：2s\n对白：\n旁白：继续');
  const fresh = captureGenesisScriptSource(plan, crypto.randomUUID(), 'b'.repeat(64))!;
  const source = fresh.genesisScriptSources![0]!, shot = fresh.shots[0]!, id = shot.dialogues[0]!.id;
  const args = { scriptSourceId: source.id, shotId: shot.id, recordingAssetId, recordingEpisodeStartMs: 0 };
  const inspect = () => inspectDialogueAlignment(fresh, { ...args, lines: [{ ordinal: 1, dialogueId: id, text: '继续' }],
    timing: { kind: 'time-table', cues: [{ text: '继续', startMs: 150, endMs: 890 }] } }).rows[0]!;
  const review = (text = '继续') => reviewDialogueRecording(fresh, { ...args, rows: [{ rowId: id, dialogueId: id,
    heard: { text, speaker: { kind: 'narrator' }, sourceStartMs: 150, sourceEndMs: 890,
      judgment: { meaning: 'unchanged', basis: '试音' } } }] }).rows[0]!;
  expect(source.shots[0]!.dialogues[0]!.confirmationReceipt).toBeTruthy();
  expect(inspect().recordingReviewCandidate?.row.dialogueId).toBe(id);
  expect(review()).toMatchObject({ mayConfirmTiming: true, protected: true });
  expect(review('改词')).toMatchObject({ status: 'keep-script', mayConfirmTiming: false });
  source.shots[0]!.dialogues[0]!.confirmationReceipt = 'later';
  expect(inspect().recordingReviewCandidate).toBeUndefined();
  expect(review().mayConfirmTiming).toBe(false);
});

it.each([['继续！', '继续', true], ['好，继续。', '好继续', true], ['3.5', '35', false]])(
  'preserves script punctuation on an exact voice match without joining numbers: %s', (script, text, match) => {
    const project = buildProject(), recordingAssetId = crypto.randomUUID();
    project.assets.push({ id: recordingAssetId, kind: 'audio', relativePath: 'assets/voice.wav', name: '实录',
      durationMs: 2000, mimeType: 'audio/wav', sha256: 'a'.repeat(64) });
    const plan = planScriptPerformance({ ...project, shots: [] }, '镜头：开场\n时长：2s\n对白：\n旁白：' + script);
    const fresh = captureGenesisScriptSource(plan, crypto.randomUUID(), 'b'.repeat(64))!;
    const source = fresh.genesisScriptSources![0]!, shot = fresh.shots[0]!, dialogueId = shot.dialogues[0]!.id;
    const args = { scriptSourceId: source.id, shotId: shot.id, recordingAssetId, recordingEpisodeStartMs: 0 };
    const result = inspectDialogueAlignment(fresh, { ...args, lines: [{ ordinal: 1, dialogueId, text: script }],
      timing: { kind: 'local-asr' } }, { status: 'recognized', engine: 'sherpa-onnx', version: '1.13.8',
      modelRelease: 'sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03', modelSha256: 'c'.repeat(64),
      text, tokenStarts: [...text].map((token, i) => ({ token, startMs: 100 + i * 200 })), pauses: [[900, 1300]] });
    const row = result.rows[0]!, candidate = row.recordingReviewCandidate?.row;
    if (!match) {
      expect(row.status).toBe('window-unresolved');
      expect(candidate).toBeUndefined();
      return;
    }
    expect(row.candidates[0]?.text).toBe(text);
    expect(candidate?.heard.text).toBe(script);
    const review = reviewDialogueRecording(fresh, { ...args, rows: [{ ...candidate!, heard: { ...candidate!.heard,
      speaker: { kind: 'narrator' }, judgment: { meaning: 'unchanged', basis: '试音' } } }] });
    expect(review.rows[0]?.mayConfirmTiming).toBe(true);
  });

it('manual review and native adoption use exact selected row; another line can be returned without changing it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject(), audio = crypto.randomUUID();
  base.assets.push({ id: audio, kind: 'audio', relativePath: 'assets/recording.wav', name: '实录', durationMs: 5000, mimeType: 'audio/wav', sha256: 'a'.repeat(64) });
  const plan = planScriptPerformance({ ...base, shots: [] }, '镜头：开场\n背景：背景\n出场：熊猫\n时长：6s\n对白：\n熊猫：好\n熊猫：好\n熊猫：继续', { bindSpeakerInstances: true });
  const adaptationPreview = resolveMuseAdaptation(plan, { workId: crypto.randomUUID(), version: 'V1', title: '原稿', mode: 'compressed',
    readThrough: { chapter: '第一章', start: 1, end: 2 }, excerpts: [{ key: 'first', at: { chapter: '第一章', start: 1, end: 2 }, text: '原稿对白' }], links: [], claims: [], clues: [] });
  const draft = plan.candidateProject!, shot = draft.shots[0]!, [first, second, third] = shot.dialogues;
  const service = new DialogueService();
  let arranged = service.setTiming(draft, { shotId: shot.id, dialogueId: first!.id, startMs: 100, endMs: 500 });
  arranged = service.setTiming(arranged, { shotId: shot.id, dialogueId: second!.id, startMs: 1000, endMs: 1500 });
  arranged = service.setTiming(arranged, { shotId: shot.id, dialogueId: third!.id, startMs: 2500, endMs: 3000 });
  const project = ProjectSchema.parse(captureGenesisScriptSource({ ...plan, candidateProject: arranged, adaptationPreview }));
  editor.open('C:/recording-review.pandastage', project);
  const before = editor.getSnapshot()!;
  let unreadable = false;
  let delayRead: Promise<void> | undefined;
  const recognizeDialogue = vi.fn(async () => ({
    status: 'recognized', version: '1.13.8', engine: 'sherpa-onnx', text: '继续', pauses: [[0, 2490], [2900, 3300]],
    tokenStarts: [{ token: '继', startMs: 2600 }, { token: '续', startMs: 2760 }],
  }));
  vi.stubGlobal('pandaStage', { assets: { recognizeDialogue, readAudio: vi.fn(async ({ assetId }: { assetId: string }) => {
    await delayRead;
    return unreadable ? { ok: false, status: 'failed', assetId }
      : { ok: true, status: 'ready', assetId, mimeType: 'audio/wav', bytes: new Uint8Array([1]), byteLength: 1 };
  }), cancelMouthPoseAnalysis: vi.fn(async () => undefined) } });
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
  const textarea = (value: string) => { const node = label('可选 SRT').querySelector('textarea')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
  const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
  try {
    await act(() => root.render(createElement(Surface)));
    select('镜头', shot.id); select('原稿对白', first!.id); select('原录音', audio);
    textarea('1\n00:00:00,100 --> 00:00:00,500\n好\n');
    await act(async () => button('提取本句时间候选（需试听确认）').click());
    expect(host.querySelector('[role=alert]')?.textContent).toContain('未找到唯一');
    expect(label('实录文本').querySelector('input')!.value).toBe('');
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
    select('原稿对白', third!.id);
    textarea('1\n00:00:02,600 --> 00:00:02,900\n继续\n');
    unreadable = true;
    await act(async () => button('提取本句时间候选（需试听确认）').click());
    expect(host.querySelector('[role=alert]')?.textContent).toContain('无法核验');
    expect(label('实录文本').querySelector('input')!.value).toBe('');
    unreadable = false;
    let finishRead!: () => void;
    delayRead = new Promise<void>(resolve => { finishRead = resolve; });
    act(() => button('提取本句时间候选（需试听确认）').click());
    act(() => editor.editProject(project => ({ ...project, name: '另一次编辑' }), '另一次编辑'));
    await act(async () => { finishRead(); await delayRead; });
    delayRead = undefined;
    expect(label('实录文本').querySelector('input')!.value).toBe('');
    act(() => { expect(editor.undo()).toBe(true); });
    await act(async () => button('提取本句时间候选（需试听确认）').click());
    expect(label('实录文本').querySelector('input')!.value).toBe('继续');
    expect(label('录音源起点').querySelector('input')!.value).toBe('2600');
    expect(label('录音源终点').querySelector('input')!.value).toBe('2900');
    expect(label('实录说话人').querySelector('select')!.value).toBe('');
    act(() => button('核对本句').click());
    expect(button('采纳实录').disabled).toBe(true);
    select('实录说话人', IDS.character); select('导演语义判断', 'unchanged'); input('判断依据', '人工试听确认');
    act(() => button('核对本句').click());
    expect(button('采纳实录').disabled).toBe(true);
    act(() => button('试听原录音该句').click());
    act(() => label('已试听核对').querySelector('input')!.click());
    await act(async () => button('采纳实录').click());
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[2]).toMatchObject({ text: '继续', startMs: 2600, endMs: 2900 });
    await act(async () => button('撤回本句采纳').click());
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    textarea('1\n00:00:02,700 --> 00:00:03,000\n继续\n');
    await act(async () => button('提取本句时间候选（需试听确认）').click());
    expect(label('录音源起点').querySelector('input')!.value).toBe('2700');
    expect(label('实录说话人').querySelector('select')!.value).toBe('');
    select('实录说话人', IDS.character); select('导演语义判断', 'unchanged'); input('判断依据', '重新试听');
    act(() => button('核对本句').click());
    await act(async () => button('退回，保留原稿和录音证据').click());
    const declined = editor.getSnapshot()!.project;
    expect(declined.shots).toEqual(before.project.shots);
    const oldReviews = declined.genesisScriptSources![0]!.recordingReviews!;
    expect(oldReviews.filter(row => row.dialogueId === third!.id).map(row => row.decision)).toEqual(['withdrawn', 'declined']);
    // The same precise SRT can be reviewed after decline, but cannot inherit
    // speaker/meaning or the previous audition confirmation.
    await act(async () => button('提取本句时间候选（需试听确认）').click());
    expect(label('录音源起点').querySelector('input')!.value).toBe('2700');
    expect(label('实录说话人').querySelector('select')!.value).toBe('');
    select('实录说话人', IDS.character); select('导演语义判断', 'unchanged'); input('判断依据', '重新试听');
    act(() => button('核对本句').click());
    expect(button('采纳实录').disabled).toBe(true);
    act(() => button('试听原录音该句').click());
    act(() => label('已试听核对').querySelector('input')!.click());
    await act(async () => button('采纳实录').click());
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[2]).toMatchObject({ text: '继续', startMs: 2700, endMs: 3000 });
    expect(editor.getSnapshot()!.project.genesisScriptSources![0]!.recordingReviews!.slice(0, -1)).toEqual(oldReviews);
    act(() => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(declined);
    expect(recognizeDialogue).not.toHaveBeenCalled();
    textarea('');
    await act(async () => button('本机识别本句').click());
    expect(recognizeDialogue).toHaveBeenCalledWith(expect.objectContaining({ kind: 'recognize', assetId: audio, shotId: shot.id }));
    expect(label('录音源起点').querySelector('input')!.value).toBe('2600');
    expect(label('录音源终点').querySelector('input')!.value).toBe('2900');
    expect(label('实录说话人').querySelector('select')!.value).toBe('');
    expect(editor.getSnapshot()!.project).toEqual(declined);
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const recognize = recognizeDialogue.getMockImplementation()!;
    recognizeDialogue.mockImplementationOnce(async () => { await delayed; return recognize(); });
    act(() => button('本机识别本句').click());
    act(() => button('取消识别').click());
    expect(recognizeDialogue).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'cancel' }));
    input('录音源起点', '2740');
    await act(async () => { release(); await delayed; });
    expect(label('录音源起点').querySelector('input')!.value).toBe('2740');
    expect(editor.getSnapshot()!.project).toEqual(declined);
  } finally { await act(() => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});
