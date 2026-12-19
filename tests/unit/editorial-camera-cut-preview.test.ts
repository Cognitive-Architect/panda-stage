// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { editSceneCut, loadSceneCutComparison, planSceneCuts } from '../../src/domain/services/EditorialCameraCutService';
import { ProductPreviewOverlay } from '../../src/renderer/shell/ProductPreviewOverlay';
import { createPreviewSceneCutEditor } from '../../src/renderer/shell/previewSceneCutEditor';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ProductPreviewAudioSyncInput } from '../../src/renderer/shell/productPreviewAudio';
import { sceneCameraCutFixture } from '../helpers/sceneCameraCutFixture';

const observed = vi.hoisted(() => ({ value: undefined as ProductPreviewAudioSyncInput | null | undefined }));
vi.mock('../../src/renderer/shell/productPreviewAudio', async original => {
  const module = await original<typeof import('../../src/renderer/shell/productPreviewAudio')>();
  const controller = { warning: null, prepareForPlayback: async () => ({ ready: true, reason: 'no-audio', waitedMs: 0 }),
    cancelPendingStartPreparation: () => undefined, cancelPlaybackImmediately: () => undefined, syncImmediately: () => undefined };
  return { ...module, useProductPreviewAudio: (input: ProductPreviewAudioSyncInput | null) => {
    observed.value = input;
    return controller;
  } };
});

it('switches three lenses in the same mounted native preview without changing source position, audio project or seek generation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => new Proxy({
    measureText: () => ({ width: 0 }),
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => undefined) })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  const { base, input } = sceneCameraCutFixture();
  const fixture = { ...base, shots: base.shots.map(shot => ({ ...shot, layers: [], backgroundLayerId: null })) };
  const comparison = planSceneCuts(fixture, input);
  const draft = editorialView(comparison.project, comparison.sequenceIds[0]);
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  try {
    await act(async () => root.render(createElement(ProductPreviewOverlay, {
      projectRoot: '/tmp/camera-cut-preview', project: fixture, draftProject: draft, shotId: comparison.shotId, initialRange: 'project',
      initialTimeMs: 1675, autoCameraEnabled: false, surfaceActive: false, onAutoCameraChange: vi.fn(), onHandoffReady: vi.fn(), onClose: vi.fn(),
    })));
    const original = observed.value!;
    const shotTime = mount.querySelector('[data-preview-time]')?.getAttribute('data-preview-time');
    expect(shotTime).toBe('1075');
    expect(original.project.activeEditorialSequenceId).toBe(input.sourceSequenceId);
    const clock = original.readMasterSnapshot(performance.now());
    for (const name of ['悬疑', '热血', '喜剧']) {
      const control = [...mount.querySelectorAll('button')].find(button => button.textContent === name);
      expect(control).toBeDefined();
      await act(async () => control?.click());
      expect(observed.value).toBe(original);
      expect(original.readMasterSnapshot(performance.now())).toMatchObject({ projectTimeMs: 1675, timeMs: 1075, clockGeneration: clock.clockGeneration });
      expect(mount.querySelector('[data-preview-time]')?.getAttribute('data-preview-time')).toBe(shotTime);
    }
  } finally {
    await act(async () => root.unmount());
    mount.remove(); context.mockRestore(); vi.unstubAllGlobals();
  }
});

it('allows two edits from one preview but rejects a stale edit after an unrelated project change', () => {
  const { base, input, targetId } = sceneCameraCutFixture();
  const plan = planSceneCuts(base, input);
  const store = new EditorProjectStore();
  store.open('/tmp/camera-cut-preview-edits', plan.project);
  const sequenceId = plan.sequenceIds[0];
  const saved = store.getSnapshot()!;
  const reanchored = editSceneCut(saved.project, { sequenceId, occurrenceId: targetId, atMs: 1892,
    angle: 'reaction', replaceSourceTimeMs: 1000 });
  expect(createPreviewSceneCutEditor(store, editorialView(reanchored.project, sequenceId))).toBeUndefined();
  expect(store.getSnapshot()).toBe(saved);
  const editor = createPreviewSceneCutEditor(store, editorialView(saved.project, sequenceId))!;
  expect(editor({ sequenceId, occurrenceId: targetId, atMs: 1725, angle: 'reaction', replaceSourceTimeMs: 1000 }))
    .toContain('1125 ms');
  expect(editor({ sequenceId, occurrenceId: targetId, atMs: 2225, angle: 'hand', replaceSourceTimeMs: 1500 }))
    .toContain('1625 ms');
  const cuts = loadSceneCutComparison(store.getSnapshot()!.project, sequenceId).variants[0]!.cuts;
  expect(cuts.map(cut => [cut.sourceTimeMs, cut.angle])).toEqual([[1125, 'reaction'], [1625, 'hand']]);
  const project = store.getSnapshot()!.project;
  store.updateProject({ ...project, name: '外部修改' });
  const snapshot = store.getSnapshot();
  expect(editor({ sequenceId, occurrenceId: targetId, atMs: 2300, angle: 'wide' })).toContain('当前试剪已变化');
  expect(store.getSnapshot()).toBe(snapshot);
});
