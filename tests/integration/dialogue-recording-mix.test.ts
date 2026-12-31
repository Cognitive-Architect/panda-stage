// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, buildFormalExportAudioMixPlan } from '../../src/domain';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { DialogueInspector } from '../../src/renderer/features/dialogue/DialogueInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectExportAudioGroups } from '../../src/domain/selectors/editorialMix';
import { resolveProductPreviewAudios } from '../../src/renderer/shell/productPreviewAudio';
import { buildProject, IDS } from '../unit/domain/testProject';

const AUDIO = '10000000-0000-4000-8000-000000000595';

function recording() {
  // Real original 2s mono PCM tone, with deliberately asymmetric edit spans.
  const frames = 22050 * 2, bytes = Buffer.alloc(44 + frames * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(22050, 24); bytes.writeUInt32LE(44100, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) bytes.writeInt16LE(Math.round(4000 * Math.sin(2 * Math.PI * 440 * i / 22050)), 44 + 2 * i);
  return bytes;
}

async function fixture() {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? tmpdir(), 'panda-dialogue-mix-'));
  const projects = new ProjectService();
  const projectRoot = path.join(parent, 'episode.pandastage');
  try {
    const created = await projects.create(projectRoot, { name: 'Episode' });
    const bytes = recording(), relativePath = 'assets/source.wav', sourcePath = path.join(projectRoot, relativePath);
    await writeFile(sourcePath, bytes);
    const base = buildProject();
    base.id = created.project.id;
    base.voiceProfiles[0]!.rate = 1.2;
    base.voiceProfiles[0]!.pitch = 0.3;
    base.assets.push({ id: AUDIO, kind: 'audio', name: '原录音', relativePath, mimeType: 'audio/wav',
      durationMs: 2000, sha256: createHash('sha256').update(bytes).digest('hex') });
    const project = new DialogueService().createManyTimedWithAudio(ProjectSchema.parse(base), { shotId: IDS.shot,
      lines: [{ characterId: IDS.character, text: '原音', audioAssetId: AUDIO, startMs: 100, endMs: 900, offsetMs: 250 },
        { characterId: IDS.character, text: '邻句共用源', audioAssetId: AUDIO, startMs: 1100, endMs: 1900, offsetMs: 500 }],
    }).project;
    await projects.save(projectRoot, project);
    return { parent, projects, projectRoot, sourcePath, bytes, project };
  } catch (error) { await rm(parent, { recursive: true, force: true }); throw error; }
}

function mockAudioDevice(bytes: Buffer) {
  const contexts: TestContext[] = [];
  class TestContext {
    currentTime = 4; state = 'running'; sampleRate = 22050; destination = {};
    gains: { gain: { value: number } }[] = [];
    sources: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] = [];
    constructor() { contexts.push(this); }
    decodeAudioData(input: ArrayBuffer) {
      expect(Buffer.from(input)).toEqual(bytes);
      return Promise.resolve({ duration: 2, length: 44100, numberOfChannels: 1, sampleRate: 22050 });
    }
    createGain() {
      const node = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }; this.gains.push(node); return node;
    }
    createBufferSource() {
      const node = { buffer: null, onended: null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }; this.sources.push(node); return node;
    }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
  }
  vi.stubGlobal('AudioContext', TestContext);
  return contexts;
}

it('compares original and processed dialogue gain through the existing audio transport, then commits one reversible mix edit', async () => {
  const { parent, projects, projectRoot, sourcePath, bytes, project } = await fixture();
  const [line, other] = project.shots[0]!.dialogues;
  const [clip, neighbor] = project.shots[0]!.audioClips;
  const contexts = mockAudioDevice(bytes);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  try {
    editorProjectStore.open(projectRoot, project); shotStore.select(IDS.shot); dialogueSelectionStore.select(line!.id);
    const native = new AssetPreviewAudioService({ getCurrentProjectSnapshot: root => root === projectRoot ? editorProjectStore.getSnapshot() : null });
    vi.stubGlobal('pandaStage', { assets: { getAudioInfo: (request: unknown) => native.getInfo(request), readAudio: (request: unknown) => native.read(request),
      readThumbnail: vi.fn().mockResolvedValue({ ok: false, error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING' } }) } });
    await act(async () => root.render(createElement(DialogueInspector, { dialogueId: line!.id, presentation: 'properties' })));
    const button = (label: string) => [...host.querySelectorAll('button')].find(node => node.textContent === label)!;
    const click = async (label: string) => act(async () => { expect(button(label), label).toBeDefined(); button(label).click(); });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="对白后期音量"]')!;
    expect(input).not.toBeNull();
    await act(async () => { input.closest('details')!.open = true; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '50'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    const before = editorProjectStore.getSnapshot();
    await click('试听原音');
    await act(async () => { await vi.waitFor(() => expect(contexts.at(-1)?.sources[0]?.start).toHaveBeenCalledWith(4.02, 0.25, 0.8)); });
    expect(contexts.at(-1)?.gains[0]?.gain.value).toBe(1);
    await click('试听处理后');
    await act(async () => { await vi.waitFor(() => expect(contexts.at(-1)?.gains[0]?.gain.value).toBe(0.5)); });
    expect(contexts.at(-1)?.sources[0]?.start).toHaveBeenCalledWith(4.02, 0.25, 0.8);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await click('应用混音');
    const updated = editorProjectStore.getSnapshot()!.project;
    expect(updated.shots[0]!.audioClips).toEqual([{ ...clip, volume: 0.5 }, neighbor]);
    expect(updated.shots[0]!.dialogues).toEqual([line, other]);
    expect(updated.voiceProfiles).toEqual(project.voiceProfiles);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
    await act(async () => { editorProjectStore.redo(); });
    await projects.save(projectRoot, editorProjectStore.getSnapshot()!.project);
    const reopened = (await projects.openReadOnly(projectRoot)).project;
    expect(reopened.shots[0]!.audioClips).toEqual(updated.shots[0]!.audioClips);
    expect(await readFile(sourcePath)).toEqual(bytes);
    expect(resolveProductPreviewAudios(reopened, reopened.shots[0]!, 500)[0]!.clip.volume).toBe(0.5);
    expect(selectExportAudioGroups(reopened)[0]!.clips[0]!.volume).toBe(0.5);
    await act(async () => { const input = host.querySelector<HTMLInputElement>('input[aria-label="对白后期音量"]')!; input.closest('details')!.open = true;
      const mute = [...host.querySelectorAll('label')].find(node => node.textContent?.includes('本句静音'))!.querySelector('input')!;
      mute.click(); });
    await click('试听处理后');
    expect(host.textContent).toContain('本段不发声');
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!.muted).toBeUndefined();
    await click('应用混音');
    const silent = editorProjectStore.getSnapshot()!.project;
    expect(silent.shots[0]!.audioClips[0]).toMatchObject({ volume: 0.5, muted: true });
    expect(silent.shots[0]!.audioClips[1]).toEqual(neighbor);
    expect(resolveProductPreviewAudios(silent, silent.shots[0]!, 500)[0]!.clip.volume).toBe(0);
    expect(selectExportAudioGroups(silent)[0]!.clips[0]!.volume).toBe(0);
    await act(async () => { const input = host.querySelector<HTMLInputElement>('input[aria-label="对白后期音量"]')!; input.closest('details')!.open = true; });
    await click('恢复原音量'); await click('应用混音');
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips).toEqual([clip, neighbor]);
    expect(await readFile(sourcePath)).toEqual(bytes);
  } finally {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); dialogueSelectionStore.clear(); vi.unstubAllGlobals();
    await rm(parent, { recursive: true, force: true });
  }
});

/** Mount the same docked landscape inspector used by RightInspector during suspension. */
async function dockedMixInspector() {
  const { parent, projectRoot, bytes, project } = await fixture();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const contexts = mockAudioDevice(bytes);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const [line, neighbor] = project.shots[0]!.dialogues;
  editorProjectStore.open(projectRoot, project); shotStore.select(IDS.shot); dialogueSelectionStore.select(line!.id);
  const native = new AssetPreviewAudioService({ getCurrentProjectSnapshot: root => root === projectRoot ? editorProjectStore.getSnapshot() : null });
  const readAudio = vi.fn((request: unknown) => native.read(request));
  const getAudioInfo = vi.fn((request: unknown) => native.getInfo(request));
  vi.stubGlobal('pandaStage', { assets: { getAudioInfo, readAudio,
    readThumbnail: vi.fn().mockResolvedValue({ ok: false, error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING' } }) } });
  const render = (readOnly = false, dialogueId = line!.id) => act(async () => {
    dialogueSelectionStore.select(dialogueId);
    root.render(createElement(DialogueInspector, { dialogueId, readOnly, docked: true, presentation: 'landscape' }));
  });
  const volume = () => host.querySelector<HTMLInputElement>('input[aria-label="对白后期音量"]')!;
  const mute = () => [...host.querySelectorAll('label')].find(node => node.textContent?.includes('本句静音'))!.querySelector('input')!;
  const outer = () => host.querySelector<HTMLDetailsElement>('[data-testid="dialogue-inspector-audio-section"]')!;
  const click = (label: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(node => node.textContent === label);
    expect(button, label).toBeDefined();
    button!.click();
  });
  const setVolume = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(volume(), value);
    volume().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const cleanup = async () => {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); dialogueSelectionStore.clear(); vi.unstubAllGlobals();
    await rm(parent, { recursive: true, force: true });
  };
  await render();
  await act(async () => { outer().open = true; volume().closest('details')!.open = true; });
  return { host, contexts, render, volume, mute, outer, click, setVolume, getAudioInfo, readAudio, cleanup, neighbor: neighbor!.id };
}

it('retains the same recording mix draft across docked suspension without writing or resuming audio, and does not copy it to another dialogue', async () => {
  const ui = await dockedMixInspector();
  try {
    const before = editorProjectStore.getSnapshot();
    await ui.setVolume('50');
    await ui.click('试听处理后');
    await act(async () => { await vi.waitFor(() => expect(ui.contexts.at(-1)?.sources[0]?.start).toHaveBeenCalled()); });
    const source = ui.contexts.at(-1)!.sources[0]!;
    await ui.render(true);
    expect(source.stop).toHaveBeenCalled();
    await ui.render(false);
    expect(ui.volume().value).toBe('50');
    expect(ui.contexts).toHaveLength(1);
    await act(async () => ui.mute().click());
    await ui.render(true);
    await ui.render(false);
    expect(ui.volume().value).toBe('50');
    expect(ui.mute().checked).toBe(true);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await ui.render(false, ui.neighbor);
    expect(ui.volume().value).toBe('100');
    expect(ui.mute().checked).toBe(false);
  } finally { await ui.cleanup(); }
});

it('stops a live mix audition on either fold and cancels a pending read without losing the draft', async () => {
  const ui = await dockedMixInspector();
  try {
    const before = editorProjectStore.getSnapshot();
    await ui.setVolume('65');
    const setOpen = (details: HTMLDetailsElement, open: boolean) => act(async () => {
      details.open = open;
      details.dispatchEvent(new Event('toggle'));
    });
    const play = async () => {
      await ui.click('试听处理后');
      await act(async () => { await vi.waitFor(() => expect(ui.contexts.at(-1)?.sources[0]?.start).toHaveBeenCalled()); });
      return ui.contexts.at(-1)!.sources[0]!;
    };
    const first = await play();
    await setOpen(ui.outer(), false);
    expect(first.stop).toHaveBeenCalled();
    await setOpen(ui.outer(), true);
    expect(ui.volume().value).toBe('65');
    const next = await play();
    const inner = ui.volume().closest('details')!;
    await setOpen(inner, false);
    expect(next.stop).toHaveBeenCalled();
    await setOpen(inner, true);

    const pending = ui.readAudio.getMockImplementation()!;
    let finish!: () => void;
    const barrier = new Promise<void>(resolve => { finish = resolve; });
    const delayed = ui.readAudio.mockImplementationOnce(async request => {
      const response = await pending(request);
      await barrier;
      return response;
    });
    const calls = delayed.mock.calls.length;
    await ui.click('试听处理后');
    await act(async () => { await vi.waitFor(() => expect(delayed.mock.calls.length).toBe(calls + 1)); });
    const loading = ui.contexts.at(-1)!;
    await setOpen(ui.outer(), false);
    expect(loading.state).toBe('closed');
    finish();
    await act(async () => { await delayed.mock.results.at(-1)?.value; });
    expect(loading.sources).toHaveLength(0);
    expect(ui.host.textContent).not.toContain('停止混音试听');
    await setOpen(ui.outer(), true);
    expect(ui.volume().value).toBe('65');
    await play();
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await ui.cleanup(); }
});

it('reports an exact source capacity response separately from unavailable recording data in both mix auditions', async () => {
  const ui = await dockedMixInspector();
  try {
    const before = editorProjectStore.getSnapshot();
    const capacity = { ok: false as const, error: { code: 'ASSET_PREVIEW_AUDIO_CAPACITY_EXCEEDED' as const,
      assetId: AUDIO, message: 'The audio source exceeds the 64 MiB audition capacity; the complete source has not been verified.' } };
    ui.getAudioInfo.mockResolvedValueOnce(capacity);
    await ui.click('试听原音');
    await act(async () => { await vi.waitFor(() => expect(ui.host.textContent).toContain('超过 64 MiB')); });
    expect(ui.readAudio).not.toHaveBeenCalled();

    // The formal read seam may also yield a capacity response; don't erase it
    // just because source metadata was available.
    ui.readAudio.mockResolvedValueOnce(capacity);
    await ui.setVolume('50');
    await ui.click('试听处理后');
    await act(async () => { await vi.waitFor(() => expect(ui.readAudio.mock.settledResults[0]?.type).toBe('fulfilled')); });
    expect(ui.host.textContent).toContain('超过 64 MiB');
    expect(ui.contexts.every(context => context.sources.length === 0)).toBe(true);

    ui.readAudio.mockResolvedValueOnce({ ok: false, error: { code: 'ASSET_PREVIEW_AUDIO_READ_FAILED',
      assetId: AUDIO, message: 'The audio source is unavailable.' } });
    await ui.click('试听处理后');
    await act(async () => { await vi.waitFor(() => expect(ui.readAudio.mock.settledResults[1]?.type).toBe('fulfilled')); });
    expect(ui.host.textContent).toContain('核对音源与设备');
    expect(ui.host.textContent).not.toContain('超过 64 MiB');
    await ui.click('试听处理后');
    await act(async () => { await vi.waitFor(() => expect(ui.contexts.at(-1)?.sources[0]?.start).toHaveBeenCalled()); });
    expect(ui.contexts.at(-1)?.gains[0]?.gain.value).toBe(0.5);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await ui.cleanup(); }
});

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('uses the same gain and mute in actual formal encoded output, keeping source timing and unaffected dialogue', async () => {
  const { parent, projects, projectRoot, sourcePath, bytes, project } = await fixture();
  try {
    const service = new DialogueService(), line = project.shots[0]!.dialogues[0]!;
    const changed = service.setIndependentRecordingMix(project, IDS.shot, line.id, { volume: 0.5, muted: false });
    expect(service.setIndependentRecordingMix(changed, IDS.shot, line.id, { volume: 0.5, muted: false })).toBe(changed);
    await projects.save(projectRoot, changed);
    const reopened = (await projects.openReadOnly(projectRoot)).project;
    const silent = service.setIndependentRecordingMix(reopened, IDS.shot, line.id, { volume: 0.5, muted: true });
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
    const adapter = new FFmpegAdapter({ ffmpegPath: executable, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    async function render(name: string, candidate: typeof project) {
      const group = selectExportAudioGroups(candidate)[0]!;
      const mix = buildFormalExportAudioMixPlan(candidate.shots[0]!.durationMs, group.clips.map(clip => ({
        clipId: clip.id, assetId: clip.assetId, role: clip.role, sourcePath,
        startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume,
      })));
      const output = path.join(parent, name + '.m4a');
      await adapter.renderFormalMp4Soundtrack(mix, output, new AbortController().signal);
      const { stdout } = await promisify(execFile)(executable, ['-v', 'error', '-i', output, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'],
        { encoding: 'buffer', maxBuffer: 3_000_000 });
      return stdout;
    }
    const baseline = await render('original', project), processed = await render('gain', reopened), muted = await render('mute', silent);
    expect(processed.length).toBe(baseline.length); expect(muted.length).toBe(baseline.length);
    const rms = (pcm: Buffer, ms: number) => {
      let total = 0;
      for (let i = 0; i < 4800; i++) total += pcm.readFloatLE((ms * 48 + i) * 4) ** 2;
      return Math.sqrt(total / 4800);
    };
    expect(rms(baseline, 350)).toBeGreaterThan(0.03);
    expect(rms(processed, 350) / rms(baseline, 350)).toBeCloseTo(0.5, 1);
    expect(rms(muted, 350)).toBeLessThan(0.001);
    expect(rms(processed, 1400) / rms(baseline, 1400)).toBeCloseTo(1, 1);
    expect(rms(muted, 1400) / rms(baseline, 1400)).toBeCloseTo(1, 1);
    expect(rms(processed, 950)).toBeLessThan(0.001);
    expect(reopened.shots[0]!.dialogues).toEqual(project.shots[0]!.dialogues);
    expect(reopened.voiceProfiles).toEqual(project.voiceProfiles);
    expect(await readFile(sourcePath)).toEqual(bytes);
    expect(() => service.setIndependentRecordingMix(project, IDS.shot, line.id, { volume: 2.1, muted: false })).toThrow();
    const shared = structuredClone(project);
    shared.shots[0]!.dialogues[1]!.audioClipId = line.audioClipId;
    expect(() => service.setIndependentRecordingMix(shared, IDS.shot, line.id, { volume: 0.7, muted: false })).toThrow('独立');
  } finally { await rm(parent, { recursive: true, force: true }); }
});
