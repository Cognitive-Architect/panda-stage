// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService } from '../../src/domain';
import { applyDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { DialogueInspector } from '../../src/renderer/features/dialogue/DialogueInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const A = '10000000-0000-4000-8000-000000000095';
const B = '10000000-0000-4000-8000-000000000096';
const C = '10000000-0000-4000-8000-000000000097';
const rootPath = '/tmp/audition.pandastage';

it('auditions the current trimmed source and another project recording without editing; explicit adoption is one undo', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const audioInstances: TestAudio[] = [];
  class TestAudio extends EventTarget {
    paused = true; ended = false; duration = 2; currentTime = 0; src = '';
    constructor() { super(); audioInstances.push(this); }
    async play() { this.dispatchEvent(new Event('loadedmetadata')); this.paused = false; this.dispatchEvent(new Event('playing')); }
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
    removeAttribute() { this.src = ''; }
    load() {}
  }
  vi.stubGlobal('Audio', TestAudio);
  const getAudioInfo = vi.fn(async ({ assetId }: { assetId: string }) => assetId === C
    ? { ok: false, error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED', assetId, message: 'broken' } }
    : { ok: true, status: 'ready', assetId, mimeType: 'audio/wav', byteLength: 1 });
  const readAudio = vi.fn(async ({ assetId }: { assetId: string }) => ({
    ok: true, status: 'ready', assetId, mimeType: 'audio/wav', byteLength: 1, bytes: new Uint8Array([1]),
  }));
  vi.stubGlobal('pandaStage', { assets: { getAudioInfo, readAudio, readThumbnail: vi.fn().mockResolvedValue({ ok: false, error: { code: "ASSET_THUMBNAIL_SOURCE_MISSING" } }) } });
  const base = buildProject();
  for (const [id, name, hash] of [[A, '原录音', 'a'], [B, '候选录音', 'b'], [C, '损坏录音', 'c']] as const)
    base.assets.push({ id, name, kind: 'audio', relativePath: 'assets/' + id + '.wav', mimeType: 'audio/wav', sha256: hash.repeat(64), durationMs: 2000 });
  const project = new DialogueService().createManyTimedWithAudio(base, {
    shotId: IDS.shot, lines: [
      { audioAssetId: A, characterId: IDS.character, text: '第一句', startMs: 0, endMs: 1000, offsetMs: 250 },
      { audioAssetId: A, characterId: IDS.character, text: '第二句', startMs: 2000, endMs: 3000 },
    ],
  }).project;
  const [line, other] = project.shots[0]!.dialogues;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const click = async (selector: string) => act(async () => {
    const button = host.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull(); button!.click();
  });
  try {
    editorProjectStore.open(rootPath, project); shotStore.select(IDS.shot); dialogueSelectionStore.select(line!.id);
    await act(async () => root.render(createElement(DialogueInspector, { dialogueId: line!.id, presentation: 'properties' })));
    const initial = editorProjectStore.getSnapshot()!;
    await click('[data-testid="dialogue-inspector-audio"]');
    await click('button[aria-label="试听原录音"]');
    expect(getAudioInfo).toHaveBeenLastCalledWith({ projectRoot: rootPath, assetId: A, sha256: 'a'.repeat(64) });
    expect(audioInstances[0]!.currentTime).toBe(0.25);
    await click('button[aria-label="试听损坏录音"]');
    expect(audioInstances[0]!.paused).toBe(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('无法读取音频');
    const failedOption = () => host.querySelector<HTMLButtonElement>(`[data-testid="dialogue-inspector-audio-option"][data-asset-id="${C}"]`)!;
    expect(failedOption().disabled).toBe(true);
    expect(failedOption().textContent).toContain('试听失败');
    expect(host.querySelector<HTMLButtonElement>(`[data-testid="dialogue-inspector-audio-option"][data-asset-id="${B}"]`)?.disabled).toBe(false);
    await click('button[aria-label="试听候选录音"]');
    expect(readAudio).toHaveBeenLastCalledWith({ projectRoot: rootPath, assetId: B, sha256: 'b'.repeat(64), expectedByteLength: 1 });
    expect(audioInstances[1]!.currentTime).toBe(0);
    await click('button[aria-label="停止试听"]');
    expect(audioInstances[1]!.paused).toBe(true);
    // Closing the picker does not turn the same known-failed version into a usable source.
    await click('[data-testid="dialogue-inspector-audio"]');
    await click('[data-testid="dialogue-inspector-audio"]');
    expect(failedOption().disabled).toBe(true);
    let finishRetry!: (value: Awaited<ReturnType<typeof getAudioInfo>>) => void;
    getAudioInfo.mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve; }));
    await click('button[aria-label="试听损坏录音"]');
    expect(failedOption().disabled).toBe(true);
    await act(async () => finishRetry({ ok: true, status: 'ready', assetId: C, mimeType: 'audio/wav', byteLength: 1 }));
    expect(failedOption().disabled).toBe(false);
    await click('button[aria-label="停止试听"]');
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await click(`[data-testid="dialogue-inspector-audio-option"][data-asset-id="${B}"]`);
    const adopted = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(adopted.audioClips.find(clip => clip.id === adopted.dialogues[0]!.audioClipId)?.assetId).toBe(B);
    expect(adopted.dialogues[1]).toEqual(other);
    expect(adopted.audioClips.find(clip => clip.id === other!.audioClipId)).toEqual(project.shots[0]!.audioClips.find(clip => clip.id === other!.audioClipId));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(project.shots[0]);

    // A late native read must not start the old source in a different dialogue.
    let complete!: (value: Awaited<ReturnType<typeof getAudioInfo>>) => void;
    getAudioInfo.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await click('[data-testid="dialogue-inspector-audio"]');
    await click('button[aria-label="试听候选录音"]');
    expect(host.querySelector('[data-preview-state]')?.getAttribute('data-preview-state')).toBe('loading');
    await act(async () => {
      dialogueSelectionStore.select(other!.id);
      root.render(createElement(DialogueInspector, { dialogueId: other!.id, presentation: 'properties' }));
    });
    const playerCount = audioInstances.length;
    const readCount = readAudio.mock.calls.length;
    await act(async () => complete({ ok: true, status: 'ready', assetId: B, mimeType: 'audio/wav', byteLength: 1 }));
    expect(audioInstances).toHaveLength(playerCount);
    expect(readAudio).toHaveBeenCalledTimes(readCount);
    expect(host.querySelector('[data-preview-state]')).toBeNull();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); dialogueSelectionStore.clear(); vi.unstubAllGlobals();
  }
});

it('discloses a spliced dialogue and keeps the simple source audition away from its first partial clip', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const getAudioInfo = vi.fn();
  vi.stubGlobal('pandaStage', { assets: { getAudioInfo, readThumbnail: vi.fn().mockResolvedValue({
    ok: false, error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING' },
  }) } });
  const base = buildProject();
  for (const [id, name, hash] of [[A, '原录音', 'a'], [B, '替录', 'b']] as const)
    base.assets.push({ id, name, kind: 'audio', relativePath: 'assets/' + id + '.wav', mimeType: 'audio/wav',
      sha256: hash.repeat(64), durationMs: 2000 });
  const created = new DialogueService().createManyTimedWithAudio(base, {
    shotId: IDS.shot, lines: [{ audioAssetId: A, characterId: IDS.character, text: '中间词换录',
      startMs: 0, endMs: 1000, offsetMs: 250 }],
  });
  const dialogueId = created.dialogueIds[0]!;
  const spliced = applyDialogueVoiceSplice(created.project, {
    shotId: IDS.shot, dialogueId, label: '中间词', selected: { startMs: 300, endMs: 500 },
    replacement: { assetId: B, startMs: 0, endMs: 200 },
  }, 'fixed');
  expect(spliced.shots[0]!.dialogues[0]!.voiceSplice?.clips.length).toBe(3);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  try {
    editorProjectStore.open(rootPath, spliced); shotStore.select(IDS.shot); dialogueSelectionStore.select(dialogueId);
    await act(async () => root.render(createElement(DialogueInspector, { dialogueId, presentation: 'properties' })));
    const before = editorProjectStore.getSnapshot()!;
    expect(host.querySelector('[data-testid="dialogue-inspector-audio-summary"]')?.textContent).toContain('分段配音');
    expect(host.querySelector('[data-testid="dialogue-inspector-audio"]')).toBeNull();
    expect(host.textContent).toContain('局部换录与原速比较');
    expect(getAudioInfo).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); dialogueSelectionStore.clear(); vi.unstubAllGlobals();
  }
});
