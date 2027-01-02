// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { ProductPreviewOverlay } from '../../src/renderer/shell/ProductPreviewOverlay';
import { StageImageResourceSession } from '../../src/renderer/stage/stageImageResourceSession';
import { ProductPreviewAudioTransport, useProductPreviewAudio } from '../../src/renderer/shell/productPreviewAudio';
import { buildProject, IDS } from './domain/testProject';

const assetId = '10000000-0000-4000-8000-000000002008';
const fixture = () => {
  const base = buildProject();
  return ProjectSchema.parse({ ...base, assets: [...base.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })),
    { id: assetId, kind: 'audio', name: '声音', relativePath: 'voice.wav', mimeType: 'audio/wav', sha256: 'b'.repeat(64), durationMs: 3000 }],
    characters: [{ ...base.characters[0], mouthOpenAssetId: IDS.assetChar2 }],
    shots: [{ ...base.shots[0], backgroundLayerId: null, layers: base.shots[0]!.layers.filter(row => row.id === IDS.layerChar),
      timelineEvents: [{ id: crypto.randomUUID(), type: 'mouth-cue', layerId: IDS.layerChar, state: 'open', startMs: 900, endMs: 900 }],
      audioClips: [{ id: crypto.randomUUID(), assetId, name: '声音', role: 'sfx', startMs: 500, endMs: 2500, offsetMs: 0, volume: 1 }] }],
  });
};

it.each(['suppressed', 'layer', 'ordinary-cancelled', 'ordinary', 'cut', 'cut-seek'] as const)('starts real preview transport only when preparation permits: %s', async mode => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage: vi.fn(async ({ assetId }: { assetId: string }) =>
    ({ ok: true, status: 'ready', assetId, mimeType: 'image/png', width: 1, height: 1, byteLength: 1, bytes: new Uint8Array([1]) })),
    readAudio: vi.fn() } });
  const delayed: HTMLImageElement[] = [];
  let delayDecode = false;
  vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement) {
    if (delayDecode) { delayed.push(this); return; }
    queueMicrotask(() => this.dispatchEvent(new Event('load')));
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => new Proxy({
    measureText: () => ({ width: 0 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => undefined) })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  let now = 1000, frameId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window.performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++frameId, callback); return frameId; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const advanceFrame = async (ms = 16) => { await act(async () => {
    now += ms;
    const pending = [...frames]; frames.clear();
    for (const [, callback] of pending) callback(now);
  }); };
  const prepare = vi.spyOn(ProductPreviewAudioTransport.prototype, 'prepareForPlayback').mockResolvedValue(mode === 'ordinary' || mode.startsWith('cut')
    ? { ready: true, reason: 'ready', waitedMs: 0 } : { ready: false, reason: 'cancelled', waitedMs: 0 });
  const sync = vi.spyOn(ProductPreviewAudioTransport.prototype, 'sync');
  const prewarm = vi.spyOn(StageImageResourceSession.prototype, 'prewarm');
  const project = fixture();
  const cancel = vi.spyOn(ProductPreviewAudioTransport.prototype, 'cancelPlaybackImmediately');
  if (mode.startsWith('cut')) {
    const id = crypto.randomUUID();
    project.activeEditorialSequenceId = id;
    project.editorialSequences = [{ id, name: '重用', occurrences: [0, 1500].map(sourceInMs => ({
      id: crypto.randomUUID(), shotId: IDS.shot, sourceInMs, sourceOutMs: sourceInMs + 1000,
    })) }];
  }
  const mount = document.createElement('div'); document.body.append(mount);
  const root = createRoot(mount);
  const props = { projectRoot: '/preview', project, shotId: IDS.shot, initialRange: mode.startsWith('cut') ? 'project' as const : 'shot' as const, initialTimeMs: 500,
    embedded: true, surfaceActive: true, previewClip: { startMs: 500, endMs: 2500 },
    suppressAudio: mode === 'suppressed', outputLayerId: mode === 'layer' ? IDS.layerChar : undefined,
    autoCameraEnabled: false, onAutoCameraChange: vi.fn(), onHandoffReady: vi.fn(), onClose: vi.fn() };
  const overlay = () => mount.querySelector('[data-preview-playing]')!;
  const playing = () => overlay().getAttribute('data-preview-playing');
  const time = () => Number(overlay().getAttribute('data-preview-time'));
  const press = async (name: string) => { await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="' + name + '"]')!.click()); };
  const reveal = async () => {
    for (let i = 0; i < 10 && overlay().getAttribute('data-preview-surface') !== 'active'; i += 1) await advanceFrame();
    expect(overlay().getAttribute('data-preview-surface')).toBe('active');
  };
  try {
    await act(async () => root.render(createElement(ProductPreviewOverlay, props))); await reveal();
    await press('播放');
    if (mode === 'ordinary-cancelled') {
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(playing()).toBe('false');
      return;
    }
    expect(playing()).toBe('true');
    await advanceFrame(80);
    expect(time()).toBeGreaterThan(500);
    if (mode.startsWith('cut')) {
      delayDecode = true;
      cancel.mockClear();
      await advanceFrame(435);
      expect(playing()).toBe('false');
      expect(cancel).toHaveBeenCalled();
      expect(delayed.length).toBeGreaterThan(0);
      const boundary = overlay().getAttribute('data-preview-project-time');
      expect(boundary).toBe('1000');
      await advanceFrame(400);
      expect(overlay().getAttribute('data-preview-project-time')).toBe(boundary);
      if (mode === 'cut-seek') await press('首帧');
      delayDecode = false;
      await act(async () => { for (const image of delayed) image.dispatchEvent(new Event('load')); });
      await advanceFrame();
      await advanceFrame();
      expect(playing()).toBe(String(mode === 'cut'));
      if (mode === 'cut') expect(time()).toBeGreaterThanOrEqual(1500);
      else expect(time()).toBe(0);
      return;
    }
    if (mode === 'ordinary') {
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(sync.mock.calls.some(([input]) => input.playing)).toBe(true);
      expect(time()).toBeLessThan(900);
      expect(prewarm.mock.calls.some(([sources]) => sources.some(source => source.assetId === IDS.assetChar2))).toBe(true);
      await press('暂停'); expect(playing()).toBe('false');
      expect(prewarm.mock.lastCall?.[0]).toEqual([]);
      return;
    }
    await press('暂停'); expect(playing()).toBe('false');
    await press('重播'); expect(playing()).toBe('true'); expect(time()).toBeGreaterThanOrEqual(500);
    await act(async () => root.render(createElement(ProductPreviewOverlay, { ...props, key: 'autoplay', autoPlay: true }))); await reveal();
    expect(playing()).toBe('true');
    await advanceFrame(2100);
    expect(playing()).toBe('false');
    expect(time()).toBe(2500);
    expect(prepare).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(window.pandaStage.assets.readAudio).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    mount.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});

it('keeps absent input cancelled rather than treating every null input as intentional silence', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const mount = document.createElement('div');
  const root = createRoot(mount);
  let controller: ReturnType<typeof useProductPreviewAudio> | undefined;
  function Harness() { controller = useProductPreviewAudio(null); return null; }
  try {
    await act(async () => root.render(createElement(Harness)));
    expect(await controller!.prepareForPlayback(0)).toEqual({ ready: false, reason: 'cancelled', waitedMs: 0 });
  } finally {
    await act(async () => root.unmount()); vi.unstubAllGlobals();
  }
});
