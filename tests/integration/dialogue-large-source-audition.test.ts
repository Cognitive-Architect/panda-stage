// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { MediaInspectionService } from '../../src/main/services/MediaInspectionService';
import { ASSET_PREVIEW_AUDIO_MAX_BYTES, AssetPreviewAudioInfoResponseSchema } from '../../src/shared/asset-preview-audio-api';
import { AudioMotionControls } from '../../src/renderer/features/actions/AudioMotionControls';
import { useTimelineAudio } from '../../src/renderer/features/timeline/useTimelineAudio';
import { DialogueInspector } from '../../src/renderer/features/dialogue/DialogueInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../unit/domain/testProject';

const LARGE = '10000000-0000-4000-8000-000000000097';
const BAD = '10000000-0000-4000-8000-000000000098';
const NORMAL = '10000000-0000-4000-8000-000000000099';

// A real canonical PCM WAV, with a sparse zero-valued sample interval. No
// renderer byte payload or real playback device is needed to discover its size.
async function makeWav(file: string, dataBytes: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8); header.write('fmt ', 12); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48_000, 24); header.writeUInt32LE(192_000, 28);
  header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(dataBytes, 40);
  const handle = await open(file, 'wx');
  try { await handle.writeFile(header); await handle.truncate(44 + dataBytes); }
  finally { await handle.close(); }
}

it('leaves real oversized valid recordings bindable when audition is capped, while failed sources remain distinct', async () => {
  const projectRoot = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? tmpdir(), 'panda-large-audition-'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The actual native size refusal must arrive before any device decode.
  const decodeAudioData = vi.fn(() => Promise.reject(new Error('Unexpected decode of oversized source')));
  vi.stubGlobal('AudioContext', class {
    currentTime = 0; state = 'running'; sampleRate = 48_000; destination = {};
    decodeAudioData = decodeAudioData;
    async close() { this.state = 'closed'; }
  });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  try {
    await mkdir(path.join(projectRoot, 'assets'));
    const base = buildProject();
    const inspection = new MediaInspectionService();
    for (const [id, name, length] of [[LARGE, '长录音', ASSET_PREVIEW_AUDIO_MAX_BYTES], [NORMAL, '普通录音', 192_000], [BAD, '坏录音', 0]] as const) {
      const relativePath = 'assets/' + id + '.wav';
      const file = path.join(projectRoot, relativePath);
      if (length) await makeWav(file, length);
      else await writeFile(file, 'not a wave');
      const hash = createHash('sha256');
      for await (const bytes of createReadStream(file)) hash.update(bytes);
      const durationMs = length ? (await inspection.inspectForImport(file, 'audio/wav')).pcmDurationMs! : 1000;
      expect(durationMs).toBeGreaterThan(0);
      base.assets.push({ id, name, kind: 'audio', relativePath, mimeType: 'audio/wav', sha256: hash.digest('hex'), durationMs });
    }
    base.shots[0]!.durationMs = 400_000;
    const result = new DialogueService().createManyTimed(base, {
      shotId: IDS.shot, lines: [{ characterId: IDS.character, speakerLayerId: IDS.layerChar, text: '待换录', startMs: 0, endMs: 1000, durationMode: 'manual' }],
    });
    const project = ProjectSchema.parse(result.project);
    const dialogueId = result.dialogueIds[0]!;
    editorProjectStore.open(projectRoot, project); shotStore.select(IDS.shot); dialogueSelectionStore.select(dialogueId);
    const service = new AssetPreviewAudioService({
      getCurrentProjectSnapshot: trackedRoot => trackedRoot === projectRoot ? editorProjectStore.getSnapshot() : null,
    });
    const getAudioInfo = vi.fn(async (request: unknown) => AssetPreviewAudioInfoResponseSchema.parse(await service.getInfo(request)));
    const readAudio = vi.fn((request: unknown) => service.read(request));
    vi.stubGlobal('pandaStage', { assets: { getAudioInfo, readAudio,
      readThumbnail: vi.fn().mockResolvedValue({ ok: false, error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING' } }),
    } });
    await act(async () => root.render(createElement(DialogueInspector, { dialogueId, presentation: 'properties' })));
    const before = editorProjectStore.getSnapshot()!;
    const click = async (selector: string) => act(async () => {
      const button = host.querySelector<HTMLButtonElement>(selector);
      expect(button, selector).not.toBeNull(); button!.click();
    });
    const option = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="dialogue-inspector-audio-option"][data-asset-id="${id}"]`)!;
    await click('[data-testid="dialogue-inspector-audio"]');
    expect(option(LARGE).disabled).toBe(false);
    await click('button[aria-label="试听长录音"]');
    await act(async () => { await vi.waitFor(() => expect(getAudioInfo.mock.settledResults.at(-1)?.type).toBe('fulfilled')); });
    expect(option(LARGE).disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('超过 64 MiB');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('未核对');
    expect(readAudio).not.toHaveBeenCalled();

    await click('button[aria-label="试听坏录音"]');
    await act(async () => { await vi.waitFor(() => expect(readAudio.mock.settledResults.at(-1)?.type).toBe('fulfilled')); });
    expect(option(BAD).disabled).toBe(true);
    expect(option(NORMAL).disabled).toBe(false);
    expect(option(LARGE).disabled).toBe(false);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await click(`[data-testid="dialogue-inspector-audio-option"][data-asset-id="${LARGE}"]`);
    const adopted = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(adopted.audioClips.find(clip => clip.id === adopted.dialogues[0]!.audioClipId)?.assetId).toBe(LARGE);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const bound = editorProjectStore.getSnapshot();
    const volume = host.querySelector<HTMLInputElement>('input[aria-label="对白后期音量"]')!;
    expect(volume).not.toBeNull();
    await act(async () => { volume.closest('details')!.open = true;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(volume, '50');
      volume.dispatchEvent(new Event('input', { bubbles: true })); });
    const readCount = readAudio.mock.calls.length;
    for (const label of ['试听原音', '试听处理后']) {
      const count = getAudioInfo.mock.calls.length;
      const button = [...host.querySelectorAll('button')].find(node => node.textContent === label)!;
      await act(async () => { button.click();
        await vi.waitFor(() => expect(getAudioInfo.mock.settledResults[count]?.type).toBe('fulfilled')); });
      expect(host.textContent).toContain('超过 64 MiB');
      expect(host.textContent).toContain('未核对完整录音');
    }
    expect(readAudio.mock.calls.length).toBe(readCount);
    expect(decodeAudioData).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(bound);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await click('[data-testid="dialogue-inspector-audio"]');
    expect(option(NORMAL).disabled).toBe(false);

    // The formal selected timeline lease must distinguish the same source cap
    // from a real decode error, without spinning on unavailable waveforms.
    const selected = adopted.audioClips.find(clip => clip.assetId === LARGE)!;
    function TimelineCapacity() {
      const result = useTimelineAudio(IDS.shot, selected, true);
      return createElement('output', null, result.status);
    }
    const count = getAudioInfo.mock.calls.length;
    await act(async () => root.render(createElement(TimelineCapacity)));
    await act(async () => { await vi.waitFor(() => expect(getAudioInfo.mock.settledResults[count]?.type).toBe('fulfilled')); });
    expect(host.textContent).toBe('source-capacity');
    expect(getAudioInfo.mock.calls.length).toBe(count + 1);
    expect(readAudio.mock.calls.length).toBe(readCount);

    // The motion panel consumes the same status. It must not look like a waveform still loading.
    await act(async () => root.render(createElement(AudioMotionControls, {
      embedded: true, shot: adopted, layer: adopted.layers.find(layer => layer.id === IDS.layerAsset)!, onPreview: vi.fn(),
    })));
    const choice = host.querySelector('select')!;
    await act(async () => {
      choice.value = selected.id;
      choice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => { await vi.waitFor(() => expect(getAudioInfo.mock.settledResults[count + 1]?.type).toBe('fulfilled')); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain('超过 64 MiB');
    expect(readAudio.mock.calls.length).toBe(readCount);
    expect(editorProjectStore.getSnapshot()).toBe(bound);

    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(project.shots[0]);
  } finally {
    await act(async () => root.unmount());
    host.remove(); editorProjectStore.clear(); dialogueSelectionStore.clear(); vi.unstubAllGlobals();
    await rm(projectRoot, { recursive: true, force: true });
  }
});
