// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { planEditorialTakeAudition, saveEditorialSequence, type EditorialTakeAudition } from '../../src/domain/services/EditorialSequenceService';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { resolveEditorialAudioMix } from '../../src/domain/selectors/editorialMix';
import { EditorialTakeAuditionPanel } from '../../src/renderer/features/shots/EditorialTakeAuditionPanel';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { ProductPreviewOverlay } from '../../src/renderer/shell/ProductPreviewOverlay';
import { ProductPreviewAudioTransport } from '../../src/renderer/shell/productPreviewAudio';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildProject, IDS } from './domain/testProject';

function fixture(brokenCandidate = false) {
  const base = buildProject(), takeIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()] as EditorialTakeAudition['takeIds'];
  const assets = Array.from({ length: 4 }, (_, i) => ({ id: crypto.randomUUID(), kind: 'audio' as const, name: '声音' + i,
    relativePath: 'sound' + i + '.wav', durationMs: 3000, sha256: 'a'.repeat(64), mimeType: 'audio/wav' }));
  const clip = { id: crypto.randomUUID(), assetId: assets[0]!.id, role: 'sfx' as const, name: '声效', startMs: 0, endMs: 1000, offsetMs: 0, volume: 1 };
  const shot = { ...base.shots[0]!, durationMs: 3000, backgroundLayerId: null,
    layers: base.shots[0]!.layers.filter(layer => layer.id === IDS.layerChar), audioClips: [clip] };
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID(), sibling = crypto.randomUUID();
  const currentTake = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })), ...assets], shots: [shot], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '同镜两次', occurrences: [occurrenceId, sibling].map(id => ({
      id, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 })) }],
    shotTakes: [{ shotId: shot.id, activeId: currentTake, takes: [{ id: currentTake, name: '原版', overrides: [] },
      ...takeIds.map((id, i) => ({ id, name: '候选' + (i + 1), overrides: shotTakeOverrides(shot, { ...shot,
        layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, x: layer.x + 10 * (i + 1),
          ...(brokenCandidate && i === 2 && { source: { kind: 'asset' as const, assetId: IDS.assetBg } }) } : layer),
        audioClips: [{ ...clip, assetId: assets[i + 1]!.id }] }) }))] }] });
  return { project, takeIds, assets, currentTake, sibling, request: { sequenceId, occurrenceId, takeIds, reason: '结尾待定', atMs: 400 } };
}

it('projects exactly three saved candidate takes and original at one clock, without changing the saved sibling; formal adoption survives reopen', async () => {
  const f = fixture();
  const reopened = await saveAndReopenProject(f.project);
  const plan = planEditorialTakeAudition(reopened, f.request);
  const before = JSON.stringify(reopened);
  for (const [index, variant] of plan.variants.entries()) {
    const clock = editorialClock(variant.project);
    expect(clock.durationMs).toBe(2000);
    expect(resolveEditorialAudioMix(variant.project)!.clips.map(clip => clip.assetId)).toEqual([f.assets[index]!.id, f.assets[0]!.id]);
    expect(clock.spans[1]?.occurrence?.id).toBe(f.sibling);
    expect(clock.spans[1]?.shot).toEqual(reopened.shots[0]);
    expect(clock.spans[0]?.shot.layers.find(layer => layer.id === IDS.layerChar)?.x)
      .toBe(reopened.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.x + 10 * index);
  }
  expect(JSON.stringify(reopened)).toBe(before);
  const sequence = reopened.editorialSequences![0]!;
  const formal = saveEditorialSequence(reopened, { ...sequence, occurrences: sequence.occurrences.map(row => row.id === f.request.occurrenceId
    ? { ...row, takeId: f.takeIds[2]!, selectionReason: '明确采纳', selectionReasonTakeId: f.takeIds[2]! } : row) });
  const saved = await saveAndReopenProject(formal);
  expect(editorialClock(saved).spans[0]?.occurrence?.takeId).toBe(f.takeIds[2]);
  expect(editorialClock(saved).spans[1]?.occurrence?.takeId).toBeUndefined();
  expect(() => planEditorialTakeAudition(saved, f.request)).toThrow('已有选版或定稿');
  expect(() => planEditorialTakeAudition(reopened, { ...f.request, atMs: 1000 })).toThrow('起点');
  expect(() => planEditorialTakeAudition(reopened, { ...f.request, takeIds: [f.takeIds[0], f.takeIds[0], f.takeIds[1]] })).toThrow('三个不同');
  editorProjectStore.open('/preview/test.pandastage', reopened);
  try {
    const beforeSnapshot = editorProjectStore.getSnapshot()!;
    const sessionId = crypto.randomUUID(), session = { sessionId, projectId: reopened.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const preview = vi.fn(() => true);
    const reply = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: crypto.randomUUID(),
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: { name: 'editorial.sequence', session,
        action: { kind: 'take-audition', expectedRevision: beforeSnapshot.revision, ...f.request } } }), preview);
    expect(reply).toMatchObject({ ok: true, data: { previewed: true, status: 'unresolved', atMs: 400, audition: 'unverified', variants: plan.variants.map(({ id, label }) => ({ id, label })) } });
    expect(preview).toHaveBeenCalledWith(expect.anything(), IDS.shot, 'project', expect.objectContaining({
      startTimeMs: 400, takeAudition: f.request, readOnlySource: beforeSnapshot.project }));
    expect(editorProjectStore.getSnapshot()).toBe(beforeSnapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { editorProjectStore.clear(); }
});

it('real overlay keeps one clock and switches the audio transport to the selected take, closing without edits', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage: vi.fn(async ({ assetId }: { assetId: string }) =>
    assetId === IDS.assetBg ? ({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_READ_FAILED', message: 'missing candidate image', assetId } }) :
    ({ ok: true, status: 'ready', assetId, mimeType: 'image/png', width: 1, height: 1, byteLength: 1, bytes: new Uint8Array([1]) })), readAudio: vi.fn() } });
  vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement) { queueMicrotask(() => this.dispatchEvent(new Event('load'))); });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => new Proxy({
    measureText: () => ({ width: 0 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => undefined) })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  let now = 1000, frameId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window.performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++frameId, callback); return frameId; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const advance = async (ms = 16) => await act(async () => { now += ms; const pending = [...frames]; frames.clear(); for (const [, callback] of pending) callback(now); });
  vi.spyOn(ProductPreviewAudioTransport.prototype, 'prepareForPlayback').mockResolvedValue({ ready: true, reason: 'ready', waitedMs: 0 });
  const sync = vi.spyOn(ProductPreviewAudioTransport.prototype, 'sync');
  const f = fixture(true), mount = document.createElement('div'); document.body.append(mount); const root = createRoot(mount);
  editorProjectStore.open('/preview/test.pandastage', f.project);
  const before = editorProjectStore.getSnapshot(), onClose = vi.fn();
  const overlay = () => mount.querySelector('[data-preview-playing]')!;
  const button = (label: string) => [...mount.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!;
  const time = () => Number(overlay().getAttribute('data-preview-time'));
  try {
    await act(async () => root.render(createElement(ProductPreviewOverlay, { projectRoot: '/preview', project: f.project, draftProject: f.project,
      shotId: IDS.shot, initialRange: 'project', initialTimeMs: 400, surfaceActive: true, takeAudition: f.request,
      autoCameraEnabled: false, onAutoCameraChange: vi.fn(), onHandoffReady: vi.fn(), onClose })));
    for (let i = 0; i < 30 && overlay().getAttribute('data-preview-surface') !== 'active'; i++) await advance();
    expect(overlay().getAttribute('data-preview-surface')).toBe('active');
    await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
    await advance(80);
    expect(time()).toBeGreaterThan(400);
    await act(async () => button('候选1').click());
    const at = time();
    expect(overlay().getAttribute('data-preview-playing')).toBe('false');
    expect(sync.mock.calls.at(-1)?.[0].project).toMatchObject({ editorialSequences: [{ occurrences: [{ takeId: f.takeIds[0] }, {}] }] });
    await act(async () => button('候选2').click());
    expect(time()).toBe(at);
    expect(sync.mock.calls.at(-1)?.[0].project).toMatchObject({ editorialSequences: [{ occurrences: [{ takeId: f.takeIds[1] }, {}] }] });
    await act(async () => button('候选3').click());
    for (let i = 0; i < 30 && overlay().getAttribute('data-preview-readiness') !== 'error'; i++) await advance();
    expect(overlay().getAttribute('data-preview-readiness')).toBe('error');
    expect(time()).toBe(at);
    expect(button('保存原版').disabled).toBe(false);
    await act(async () => button('保存原版').click());
    for (let i = 0; i < 30 && overlay().getAttribute('data-preview-readiness') !== 'ready'; i++) await advance();
    expect(overlay().getAttribute('data-preview-readiness')).toBe('ready');
    expect(time()).toBe(at);
    await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
    expect(overlay().getAttribute('data-preview-playing')).toBe('true');
    await act(async () => mount.querySelector<HTMLButtonElement>('[data-testid="product-preview-close"]')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await act(async () => root.unmount()); mount.remove(); editorProjectStore.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

it.each([false, true])('local sound audition uses the same player and clock, bounded one-speed and lane switch (voice revision: %s)', async (voiceRevision) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage: vi.fn(async ({ assetId }: { assetId: string }) =>
    assetId === IDS.assetBg ? ({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_READ_FAILED', message: 'missing candidate image', assetId } }) :
    ({ ok: true, status: 'ready', assetId, mimeType: 'image/png', width: 1, height: 1, byteLength: 1, bytes: new Uint8Array([1]) })), readAudio: vi.fn() } });
  vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement) { queueMicrotask(() => this.dispatchEvent(new Event('load'))); });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => new Proxy({
    measureText: () => ({ width: 0 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => undefined) })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  let now = 1000, frameId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window.performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++frameId, callback); return frameId; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const advance = async (ms = 16) => await act(async () => { now += ms; const pending = [...frames]; frames.clear(); for (const [, callback] of pending) callback(now); });
  vi.spyOn(ProductPreviewAudioTransport.prototype, 'prepareForPlayback').mockResolvedValue({ ready: true, reason: 'ready', waitedMs: 0 });
  const sync = vi.spyOn(ProductPreviewAudioTransport.prototype, 'sync');
  const f = fixture(), mount = document.createElement('div'); document.body.append(mount); const root = createRoot(mount);
  editorProjectStore.open('/preview/test.pandastage', f.project);
  const before = editorProjectStore.getSnapshot(), onClose = vi.fn();
  const overlay = () => mount.querySelector('[data-preview-playing]')!;
  const button = (label: string) => [...mount.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!;
  const time = () => Number(overlay().getAttribute('data-preview-time'));
  const variants = planEditorialTakeAudition(f.project, f.request).variants.slice(1).map((row, index) => ({
    ...row, ...(voiceRevision ? { window: { startMs: 300, endMs: index === 0 ? 650 : 350 } } : {}),
  }));
  const soundAudition = {initialTakeId:variants[0]!.id,window:{startMs:300,endMs:650},reason:'局部响点',variants,
    ...(voiceRevision ? { kind: 'voice-revision' as const } : {})};
  const validateSoundAudition = vi.fn<(id: string) => Promise<void>>(async () => undefined);
  try {
    await act(async () => root.render(createElement(ProductPreviewOverlay, { projectRoot: '/preview', project: f.project, draftProject: variants[0]!.project,
      shotId: IDS.shot, initialRange: voiceRevision ? 'shot' : 'project', initialTimeMs: 300, surfaceActive: true, soundAudition,
      ...(voiceRevision ? { validateSoundAudition } : {}),
      autoCameraEnabled: false, onAutoCameraChange: vi.fn(), onHandoffReady: vi.fn(), onClose })));
    for (let i = 0; i < 30 && overlay().getAttribute('data-preview-surface') !== 'active'; i++) await advance();
    expect(overlay().getAttribute('data-preview-surface')).toBe('active');
    const scrubber=mount.querySelector<HTMLInputElement>('[data-testid="product-preview-scrubber"]')!;
    expect([scrubber.min,scrubber.max]).toEqual(['300','649']);
    expect(mount.querySelector<HTMLSelectElement>('[aria-label="播放倍速"]')!.disabled).toBe(true);
    if (voiceRevision) expect(mount.querySelector('[aria-label="循环"]')).toBeNull();
    else expect(mount.querySelector('[aria-label="循环"]')!.getAttribute('aria-pressed')).toBe('true');
    await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
    await advance(100);
    const input = sync.mock.calls.at(-1)![0];
    expect(input.playbackWindow).toEqual(soundAudition.window);
    // Sample the master independently without delivering the visual RAF.
    expect(input.readMasterSnapshot(now + 500)).toMatchObject(voiceRevision ? { timeMs: 650, playing: false } : { projectTimeMs: 650, playing: false });
    const at=time();
    expect(at).toBeGreaterThan(300);
    await act(async () => button('候选2').click());
    expect(overlay().getAttribute('data-preview-playing')).toBe('false');
    expect(time()).toBe(voiceRevision ? 349 : at);
    expect(sync.mock.calls.at(-1)?.[0].project).toBe(variants[1]!.project);
    for (let i = 0; i < 30 && overlay().getAttribute('data-preview-readiness') !== 'ready'; i++) await advance();
    if (voiceRevision) {
      expect(scrubber.max).toBe('349');
      expect(sync.mock.calls.at(-1)?.[0].playbackWindow).toEqual({ startMs: 300, endMs: 350 });
      // A held native validation from this version must not start the next one.
      let finish!: () => void;
      validateSoundAudition.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      await act(async () => mount.querySelector<HTMLButtonElement>('[aria-label="首帧"]')!.click());
      await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
      await act(async () => button('候选1').click());
      await act(async () => finish());
      expect(overlay().getAttribute('data-preview-playing')).toBe('false');
      for (let i = 0; i < 30 && overlay().getAttribute('data-preview-readiness') !== 'ready'; i++) await advance();
      validateSoundAudition.mockRejectedValueOnce(new Error('录音版本不符'));
      await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
      expect(mount.querySelector('[role="alert"]')?.textContent).toBe('录音版本不符');
      expect(overlay().getAttribute('data-preview-playing')).toBe('false');
      await act(async () => button('候选2').click());
      for (let i = 0; i < 30 && overlay().getAttribute('data-preview-readiness') !== 'ready'; i++) await advance();
      await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
      await advance(500);
      expect(overlay().getAttribute('data-preview-playing')).toBe('false');
      // No automatic loop can start a second, no-longer-verified iteration.
      validateSoundAudition.mockRejectedValueOnce(new Error('录音版本不符'));
      await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
      expect(mount.querySelector('[role="alert"]')?.textContent).toBe('录音版本不符');
      expect(overlay().getAttribute('data-preview-playing')).toBe('false');
    } else {
      await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="播放"]')!.click());
      await advance(500);
      expect(time()).toBe(300);
    }
    await act(async () => mount.querySelector<HTMLButtonElement>('[aria-label="末帧"]')!.click());
    expect(time()).toBe(voiceRevision ? 349 : 649);
    await act(async () => mount.querySelector<HTMLButtonElement>('[aria-label="首帧"]')!.click());
    expect(time()).toBe(300);
    await act(async () => mount.querySelector<HTMLButtonElement>('[data-testid="product-preview-close"]')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await act(async () => root.unmount()); mount.remove(); editorProjectStore.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

it('workbench opens only explicitly selected three saved takes and does not create history', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const f = fixture(); editorProjectStore.open('/preview/selection.pandastage', f.project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const mount = document.createElement('div'); document.body.append(mount); const root = createRoot(mount);
  const preview = vi.fn(() => true);
  const actions: GenesisScriptActions = { preview, plan: vi.fn(), commit: vi.fn() };
  try {
    await act(async () => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(EditorialTakeAuditionPanel, { snapshot, sequenceId: f.request.sequenceId, occurrenceId: f.request.occurrenceId }))));
    const button = [...mount.querySelectorAll('button')].find(row => row.textContent === '打开原版及三个候选')!;
    expect(button.disabled).toBe(true);
    for (const checkbox of mount.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) await act(async () => checkbox.click());
    const reason = [...mount.querySelectorAll('label')].find(row => row.textContent?.startsWith('未决原因'))!.querySelector('input')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(reason, f.request.reason);
      reason.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(preview).toHaveBeenCalledWith(expect.anything(), IDS.shot, 'project', expect.objectContaining({ readOnlySource: snapshot.project,
      takeAudition: { ...f.request, atMs: 0 } }));
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await act(async () => root.unmount()); mount.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('can select saved take 25 and 26 across pages while retaining the exact three-take native audition', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const f = fixture();
  const originals = f.project.shotTakes![0]!.takes;
  const candidates = Array.from({ length: 26 }, (_, i) => ({
    ...originals[(i % 3) + 1]!, id: crypto.randomUUID(), name: '备选 ' + (i + 1),
  }));
  const project = ProjectSchema.parse({ ...f.project, shotTakes: [{
    ...f.project.shotTakes![0]!, takes: [originals[0]!, ...candidates],
  }] });
  editorProjectStore.open('/preview/paged-selection.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const mount = document.createElement('div'); document.body.append(mount); const root = createRoot(mount);
  const preview = vi.fn(() => true);
  const actions: GenesisScriptActions = { preview, plan: vi.fn(), commit: vi.fn() };
  const button = (name: string) => [...mount.querySelectorAll('button')].find(row => row.textContent === name)!;
  const option = (name: string) => [...mount.querySelectorAll('label')].find(row => row.textContent === name)?.querySelector<HTMLInputElement>('input');
  try {
    await act(async () => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(EditorialTakeAuditionPanel, { snapshot, sequenceId: f.request.sequenceId, occurrenceId: f.request.occurrenceId }))));
    expect(option('备选 25')).toBeUndefined();
    await act(async () => option('备选 1')!.click());
    expect(button('下一页')).toBeDefined();
    await act(async () => button('下一页').click());
    expect(option('备选 1')).toBeUndefined();
    await act(async () => option('备选 25')!.click());
    await act(async () => option('备选 26')!.click());
    expect(option('备选 25')!.checked).toBe(true);
    expect(option('备选 26')!.checked).toBe(true);
    await act(async () => button('上一页').click());
    expect(option('备选 1')!.checked).toBe(true);
    expect(option('备选 2')!.disabled).toBe(true);
    await act(async () => option('备选 1')!.click());
    await act(async () => option('备选 2')!.click());
    await act(async () => button('下一页').click());
    expect(option('备选 25')!.checked).toBe(true);
    expect(option('备选 26')!.checked).toBe(true);
    const reason = [...mount.querySelectorAll('label')].find(row => row.textContent?.startsWith('未决原因'))!.querySelector('input')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(reason, f.request.reason);
      reason.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => button('打开原版及三个候选').click());
    expect(preview).toHaveBeenCalledWith(expect.anything(), IDS.shot, 'project', expect.objectContaining({ readOnlySource: snapshot.project,
      takeAudition: { ...f.request, atMs: 0, takeIds: [candidates[24]!.id, candidates[25]!.id, candidates[1]!.id] } }));
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await act(async () => root.unmount()); mount.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
