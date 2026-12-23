// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSoundReview } from '../../src/renderer/fla-import/FlaSoundReview';
import { UniversalMotionControl } from '../../src/renderer/features/properties/UniversalMotionControl';
import { AnimationCurveDraftDispatch } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildLegPairFixture } from '../helpers/boneTreeFixtures';
import { AssetAudioPreview } from '../../src/renderer/features/assets/AssetAudioPreview';
import { ExportForegroundPlaybackProvider, useExportForegroundPlayback } from '../../src/renderer/shell/exportForegroundPlayback';

it('holds one scoped foreground lease until every overlapping transport has released it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const resources = vi.fn(async () => ({ kind: 'foreground', accepted: true }));
  vi.stubGlobal('pandaStage', { exportPreparation: { resources } });
  const root = createRoot(document.createElement('div'));
  const context = { projectRoot: 'D:/story', projectId: 'p', openInstanceId: 3 };
  function Transport({ active }: { active: boolean }) {
    useExportForegroundPlayback(active);
    return null;
  }
  const paint = async (a: boolean, b: boolean, editorPlaybackActive = false, instance = 3) => act(async () => {
    root.render(createElement(ExportForegroundPlaybackProvider, {
      ...context, openInstanceId: instance, editorPlaybackActive,
      children: [createElement(Transport, { key: 'a', active: a }), createElement(Transport, { key: 'b', active: b })],
    }));
  });
  try {
    await paint(false, false);
    expect(resources).not.toHaveBeenCalled();
    await paint(true, false);
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: true });
    await paint(true, true, true);
    await paint(false, true, false);
    expect(resources).toHaveBeenCalledTimes(1);
    await paint(false, false);
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: false });
    await paint(true, false);
    await paint(true, false, false, 4);
    expect(resources.mock.calls.slice(-2)).toEqual([
      [{ operation: 'foreground', context, active: false }],
      [{ operation: 'foreground', context: { ...context, openInstanceId: 4 }, active: true }],
    ]);
    await act(async () => root.unmount());
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground',
      context: { ...context, openInstanceId: 4 }, active: false });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('holds the actual saved-recording audition through decode, play and resume, then releases on pause or stop', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const resources = vi.fn(async () => ({ kind: 'foreground', accepted: true }));
  vi.stubGlobal('pandaStage', { exportPreparation: { resources } });
  class TestAudio extends EventTarget {
    ended = false;
    paused = true;
    src = '';
    async play() {
      if (!this.paused) return; // HTML media play() need not emit another playing event.
      this.paused = false;
      this.dispatchEvent(new Event('playing'));
    }
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
    removeAttribute() {}
    load() {}
  }
  vi.stubGlobal('Audio', TestAudio);
  const host = document.createElement('div');
  const root = createRoot(host);
  const context = { projectRoot: 'D:/story', projectId: 'p', openInstanceId: 3 };
  let loaded!: (value: { bytes: Uint8Array; mimeType: string }) => void;
  const readSavedRecording = () => new Promise<{ bytes: Uint8Array; mimeType: string }>(resolve => { loaded = resolve; });
  const render = () => act(async () => root.render(createElement(ExportForegroundPlaybackProvider, { ...context, editorPlaybackActive: false,
    children: createElement(AssetAudioPreview, { projectRoot: context.projectRoot, assetId: 'a', sha256: 'hash', name: '录音',
      onClose: vi.fn(), readSavedRecording: () => readSavedRecording() }),
  })));
  try {
    await render();
    expect(host.querySelector('[data-preview-state]')?.getAttribute('data-preview-state')).toBe('loading');
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: true });
    await act(async () => loaded({ bytes: new Uint8Array(1), mimeType: 'audio/wav' }));
    expect(host.querySelector('[data-preview-state]')?.getAttribute('data-preview-state')).toBe('playing');
    expect(resources).toHaveBeenCalledTimes(1);
    await render();
    expect(host.querySelector('[data-preview-state]')?.getAttribute('data-preview-state')).toBe('playing');
    expect(resources).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="暂停试听"]')!.click());
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: false });
    await render();
    expect(host.querySelector('[data-preview-state]')?.getAttribute('data-preview-state')).toBe('paused');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="继续试听"]')!.click());
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: true });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="停止试听"]')!.click());
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: false });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('holds native FLA audio while preparing and playing, releases on pause, end, error and category switch', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const resources = vi.fn(async () => ({ kind: 'foreground', accepted: true }));
  let loaded!: (result: { ok: true; bytes: Uint8Array<ArrayBuffer>; mimeType: string; durationMs: number }) => void;
  const previewSound = vi.fn(() => new Promise(resolve => { loaded = resolve; }));
  vi.stubGlobal('pandaStage', { exportPreparation: { resources },
    fla: { previewSound, cancelSoundPreview: vi.fn(async () => undefined) } });
  let paused = true;
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(() => paused);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    paused = false;
    this.dispatchEvent(new Event('play'));
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    paused = true;
    this.dispatchEvent(new Event('pause'));
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  const context = { projectRoot: 'D:/story', projectId: 'p', openInstanceId: 3 };
  const render = (enabled: boolean) => act(async () => root.render(createElement(ExportForegroundPlaybackProvider, {
    ...context, editorPlaybackActive: false, children: createElement(FlaSoundReview, {
      sessionId: 's', enabled, sounds: [{ id: 'sound', name: '录音', href: 'sound.wav' }],
      snapshot: null, importing: false, createPreviewUrl: () => 'blob:test-audio', onImported: vi.fn(async () => undefined), onImporting: vi.fn(),
    }),
  })));
  const last = (active: boolean) => expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active });
  try {
    await render(true);
    const start = [...host.querySelectorAll('button')].find(button => button.textContent === '试听')!;
    await act(async () => start.click());
    last(true);
    await act(async () => loaded({ ok: true, bytes: new Uint8Array(1), mimeType: 'audio/wav', durationMs: 3000 }));
    const audio = host.querySelector('audio')!;
    expect(audio).toBeTruthy();
    expect(resources).toHaveBeenCalledTimes(1);
    await act(async () => audio.pause());
    last(false);
    await act(async () => audio.play());
    last(true);
    await act(async () => audio.dispatchEvent(new Event('ended')));
    last(false);
    await act(async () => audio.play());
    last(true);
    await act(async () => audio.dispatchEvent(new Event('error')));
    last(false);
    await act(async () => audio.play());
    last(true);
    await render(false);
    last(false);
    expect(host.querySelector('audio')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('holds the real universal motion loop only while playing, not when paused or cancelled', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const resources = vi.fn(async () => ({ kind: 'foreground', accepted: true }));
  vi.stubGlobal('pandaStage', { exportPreparation: { resources } });
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  const fixture = buildLegPairFixture();
  editorProjectStore.open('D:/story', fixture.project);
  timelineUiStore.resetForShot();
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots.find(item => item.id === fixture.shotId)!;
  const layer = shot.layers.find(item => item.id === fixture.layerId)!;
  const context = { projectRoot: snapshot.projectRoot, projectId: snapshot.project.id, openInstanceId: editorProjectStore.getProjectInstanceId()! };
  const host = document.createElement('div');
  const root = createRoot(host);
  const named = (text: string) => [...host.querySelectorAll('button')].find(button => button.textContent === text)!;
  const last = (active: boolean) => expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active });
  try {
    await act(async () => root.render(createElement(ExportForegroundPlaybackProvider, {
      ...context, editorPlaybackActive: false,
      children: createElement(AnimationCurveDraftDispatch.Provider, { value: vi.fn(),
        children: createElement(UniversalMotionControl, { snapshot, shot, layer }),
      }),
    })));
    expect(named('舞台预览').disabled).toBe(false);
    await act(async () => named('舞台预览').click());
    expect(host.querySelector('[data-testid="universal-motion-live-preview"]')).not.toBeNull();
    last(true);
    await act(async () => named('暂停').click());
    last(false);
    await act(async () => named('播放').click());
    last(true);
    await act(async () => named('结束预览').click());
    last(false);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
