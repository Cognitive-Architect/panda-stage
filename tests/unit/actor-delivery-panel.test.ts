// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ExportOptionsDialog } from '../../src/renderer/shell/ExportOptionsDialog';
import { DEFAULT_EXPORT_PREFERENCES } from '../../src/domain/models/exportPreferences';
import { buildProject, IDS } from './domain/testProject';
import { actorSegment, projectActorDelivery, type ActorDeliveryBatch } from '../../src/shared/actor-delivery';
import { formalFrameCount } from '../../src/shared/export-types';
import { exportFrameTimeMs } from '../../src/domain/timeline/frame-grid';

vi.mock('../../src/renderer/shell/ProductPreviewOverlay', () => ({
  ProductPreviewOverlay: (props: { previewClip?: { startMs: number; endMs: number }; suppressAudio?: boolean;
    project: ReturnType<typeof buildProject>; previewGeometry?: { actorCrop?: { x: number; width: number } } }) => createElement('output', {
      'data-testid': 'actor-preview', 'data-range': JSON.stringify(props.previewClip), 'data-muted': String(props.suppressAudio),
      'data-layers': props.project.shots[0]?.layers.filter(row => row.visible).map(row => row.id).join(','),
      'data-crop': JSON.stringify(props.previewGeometry?.actorCrop),
    }),
}));

it('uses the actual export options to review both disjoint actor ranges and submit alpha delivery without mutating the project', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!, original = JSON.stringify(project);
  const onExport = vi.fn();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(row => row.textContent === label)!;
  try {
    await act(() => root.render(createElement(ExportOptionsDialog, { project, shot, selectedLayerId: IDS.layerChar,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene', initialPreviewRange: 'shot', autoCameraEnabled: false,
      onCancel: () => undefined, onExport })));
    await act(() => button('另存选中角色的两段透明素材').click());
    const preview = () => host.querySelector('[data-testid="actor-preview"]')!;
    expect(preview().getAttribute('data-layers')).toBe(IDS.layerChar);
    expect(preview().getAttribute('data-range')).toContain('"startMs":0');
    const review = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(el => el.textContent === '回看片段');
    await act(() => review[1]!.click());
    expect(preview().getAttribute('data-range')).toContain('"startMs":2250');
    const mute = [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(el => el.parentElement?.textContent?.includes('带此实例已绑定对白'))!;
    await act(() => mute.click());
    expect(preview().getAttribute('data-muted')).toBe('true');
    await act(() => button('另存两段并排队').click());
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport.mock.calls[0]).toMatchObject([{ format: 'webm' }, undefined, { kind: 'shot', shotId: IDS.shot },
      { transparent: true, audio: false, fps: 24, width: 1920, height: 1080 },
      { actorBatch: { layerId: IDS.layerChar, ranges: [{ startMs: 0, endMs: 750 }, { startMs: 2250, endMs: 3000 }] } }]);
    const checkbox = (label: string) => [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(el =>
      el.parentElement?.textContent?.includes(label))!;
    await act(() => checkbox('GIF（无声').click());
    await act(() => button('另存两段并排队').click());
    expect(onExport.mock.calls[1]![4].actorBatch.formats).toEqual(['webm', 'gif']);
    await act(() => checkbox('透明 WebM').click());
    await act(() => checkbox('循环播放 GIF').click());
    await act(() => button('另存两段并排队').click());
    expect(onExport.mock.calls[2]![0].format).toBe('gif');
    expect(onExport.mock.calls[2]![4].actorBatch).toMatchObject({ formats: ['gif'], gifLoop: false });
    expect(JSON.stringify(project)).toBe(original);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});


it.each([
  { durationMs: 1083, exclusiveFrame: 26, tailSamples: [1041] },
  { durationMs: 1082, exclusiveFrame: 26, tailSamples: [1041] },
  { durationMs: 1084, exclusiveFrame: 27, tailSamples: [1041, 1083] },
])('lets the actor clip end at the actual shot tail ($durationMs ms)', async ({ durationMs, exclusiveFrame, tailSamples }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!;
  shot.durationMs = durationMs;
  const original = JSON.stringify(project);
  const onExport = vi.fn();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(row => row.textContent === label)!;
  try {
    await act(() => root.render(createElement(ExportOptionsDialog, { project, shot, selectedLayerId: IDS.layerChar,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene', initialPreviewRange: 'shot', autoCameraEnabled: false,
      onCancel: () => undefined, onExport })));
    await act(() => button('另存选中角色的两段透明素材').click());
    const inputs = [...host.querySelectorAll<HTMLInputElement>('fieldset input[type=number]')];
    const start = inputs[2]!, end = inputs[3]!;
    expect(start.max).toBe(String(exclusiveFrame - 1));
    expect(end.max).toBe(String(exclusiveFrame));
    expect(end.value).toBe(String(exclusiveFrame));
    const edit = (input: HTMLInputElement, value: number) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(value));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Exercise editing the out-point back to the end, not merely the default.
    await edit(end, 25);
    expect(end.value).toBe('25');
    await edit(end, exclusiveFrame);
    expect(end.value).toBe(String(exclusiveFrame));
    await edit(start, 25);
    const reviews = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(el => el.textContent === '回看片段');
    await act(() => reviews[1]!.click());
    expect(JSON.parse(host.querySelector('[data-testid="actor-preview"]')!.getAttribute('data-range')!)).toMatchObject({
      startMs: 1041, endMs: durationMs,
    });
    await act(() => button('另存两段并排队').click());
    expect(onExport).toHaveBeenCalledTimes(1);
    const batch = onExport.mock.calls[0]![4].actorBatch as ActorDeliveryBatch;
    const projected = projectActorDelivery(project, actorSegment(batch, 1));
    expect(projected.scope).toMatchObject({ startMs: 1041, endMs: durationMs });
    const count = formalFrameCount(projected.scope.endMs - projected.scope.startMs, project.fps, projected.scope.sampleDurationMs);
    expect(Array.from({ length: count }, (_, i) => exportFrameTimeMs(projected.firstFrame + i, project.fps))).toEqual(tailSamples);
    expect(JSON.stringify(project)).toBe(original);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('identifies errors in actor crop and overlapping ranges, and restores review after correction', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!, original = JSON.stringify(project);
  const onExport = vi.fn();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(row => row.textContent === label)!;
  const input = (label: string) => [...host.querySelectorAll<HTMLLabelElement>('label')].find(row => row.textContent === label)!.querySelector('input')!;
  const edit = (field: HTMLInputElement, value: number) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, String(value));
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const preview = () => host.querySelector('[data-testid="actor-preview"]');
  try {
    await act(() => root.render(createElement(ExportOptionsDialog, { project, shot, selectedLayerId: IDS.layerChar,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene', initialPreviewRange: 'shot', autoCameraEnabled: false,
      onCancel: () => undefined, onExport })));
    await act(() => button('另存选中角色的两段透明素材').click());
    await act(() => input('裁掉透明空白（固定舞台像素范围）').click());
    await edit(input('宽'), 101);
    expect(preview()).toBeNull();
    expect(host.textContent).toContain('片段 1：裁切区域须在舞台内，且输出宽高为偶数');
    expect(host.textContent).toContain('片段 2：裁切区域须在舞台内，且输出宽高为偶数');
    expect(button('另存两段并排队').disabled).toBe(true);
    await edit(input('宽'), 102);
    expect(preview()?.getAttribute('data-crop')).toContain('"width":102');
    expect(host.textContent).not.toContain('输出宽高为偶数');
    const secondStart = host.querySelectorAll<HTMLInputElement>('fieldset input[type=number]')[2]!;
    await edit(secondStart, 10);
    expect(preview()).toBeNull();
    expect(host.textContent).toContain('片段 1 与片段 2');
    expect(host.textContent).toContain('重叠');
    expect(button('另存两段并排队').disabled).toBe(true);
    await edit(secondStart, 54);
    const secondEnd = host.querySelectorAll<HTMLInputElement>('fieldset input[type=number]')[3]!;
    // A valid first segment must not make an invalid second segment queueable.
    await edit(secondEnd, 73);
    expect(preview()).not.toBeNull();
    expect(host.textContent).toContain('片段 2：请选择有效的角色实例和所属镜头内的区间');
    expect(button('另存两段并排队').disabled).toBe(true);
    await edit(secondEnd, 72);
    expect(host.textContent).not.toContain('片段 2：请选择有效的角色实例和所属镜头内的区间');
    expect(preview()).not.toBeNull();
    expect(button('另存两段并排队').disabled).toBe(false);
    await act(() => button('另存两段并排队').click());
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(project)).toBe(original);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('reports shared-scene restrictions by actor segment instead of asking for another time range', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!;
  shot.sharedSceneLink = { sharedSceneId: crypto.randomUUID(), memberLayerIds: {}, memberOverrides: {} };
  const original = JSON.stringify(project);
  const onExport = vi.fn();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(row => row.textContent === label)!;
  try {
    await act(() => root.render(createElement(ExportOptionsDialog, { project, shot, selectedLayerId: IDS.layerChar,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene', initialPreviewRange: 'shot', autoCameraEnabled: false,
      onCancel: () => undefined, onExport })));
    await act(() => button('另存选中角色的两段透明素材').click());
    expect(host.querySelector('[data-testid="actor-preview"]')).toBeNull();
    expect(host.textContent).toContain('片段 1：该镜头含共享布景');
    expect(host.textContent).toContain('片段 2：该镜头含共享布景');
    expect(button('另存两段并排队').disabled).toBe(true);
    expect(onExport).not.toHaveBeenCalled();
    expect(JSON.stringify(project)).toBe(original);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('shows the exact proof preset before queueing separate editions, with no implicit change to the formal output', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!, original = JSON.stringify(project);
  const onExport = vi.fn(), host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() => root.render(createElement(ExportOptionsDialog, { project, shot, selectedLayerId: IDS.layerChar,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene', initialPreviewRange: 'shot', autoCameraEnabled: false,
      onCancel: () => undefined, onExport })));
    const purpose = [...host.querySelectorAll<HTMLLabelElement>('label')].find(row => row.textContent?.startsWith('输出用途'))!.querySelector('select')!;
    await act(() => { purpose.value = 'delivery'; purpose.dispatchEvent(new Event('change', { bubbles: true })); });
    const proof = [...host.querySelectorAll<HTMLLabelElement>('label')].find(row => row.textContent?.startsWith('另存审片版'))!;
    expect(proof.textContent).toContain('960×540 · 24 fps · 较小体积');
    await act(() => proof.querySelector('input')!.click());
    await act(() => host.querySelector<HTMLButtonElement>('button[type=submit]')!.click());
    expect(onExport.mock.calls[0]).toMatchObject([{ format: 'mp4' }, undefined, { kind: 'shot', shotId: IDS.shot },
      { width: 1920, height: 1080, fps: 24, quality: 'standard' }, { purpose: 'delivery', copies: ['proof'] }]);
    expect(JSON.stringify(project)).toBe(original);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('preserves ordinary direct export by default and queues explicitly chosen formal delivery with its purpose', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!;
  const onExport = vi.fn(), host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() => root.render(createElement(ExportOptionsDialog, { project, shot, selectedLayerId: IDS.layerChar,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene', initialPreviewRange: 'shot', autoCameraEnabled: false,
      onCancel: () => undefined, onExport })));
    const purpose = [...host.querySelectorAll<HTMLLabelElement>('label')].find(row => row.textContent?.startsWith('输出用途'))!.querySelector('select')!;
    expect(purpose.value).toBe('unlabelled');
    const submit = host.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(submit.textContent).toBe('选择输出位置');
    await act(() => { purpose.value = 'delivery'; purpose.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(submit.textContent).toContain('并排队');
    await act(() => submit.click());
    expect(onExport.mock.calls[0]).toMatchObject([{ format: 'mp4' }, undefined, { kind: 'shot', shotId: IDS.shot },
      { width: 1920, height: 1080, fps: 24, quality: 'standard' }, { purpose: 'delivery', copies: [] }]);
    await act(() => { purpose.value = 'unlabelled'; purpose.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(submit.textContent).toBe('选择输出位置');
    await act(() => submit.click());
    expect(onExport.mock.calls[1]).toHaveLength(4);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('does not turn a vanished reviewed shot into an implicit whole-project export', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), onExport = vi.fn();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  try {
    const props = { project, initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene',
      initialPreviewRange: 'shot' as const, autoCameraEnabled: false, onCancel: () => undefined, onExport };
    await act(() => root.render(createElement(ExportOptionsDialog, { ...props, shot: project.shots[0] })));
    await act(() => root.render(createElement(ExportOptionsDialog, { ...props, shot: undefined })));
    await act(() => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(onExport).not.toHaveBeenCalled();
    expect(host.textContent).toContain('所看镜头已不存在');
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
