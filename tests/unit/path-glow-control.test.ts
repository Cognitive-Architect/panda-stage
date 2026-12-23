// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildProject, IDS } from './domain/testProject';
import { PathGlowControl } from '../../src/renderer/features/properties/PathGlowControl';
import { editLayerEffectStack } from '../../src/domain/services/LayerEffectStackService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';

it('draws ordered local path points in the real inspector and adopts one effect-only history edit', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: async () => ({ ok: true, status: 'ready', dataUrl: 'data:image/png;base64,AA==' }) } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const project = buildProject();
  editor.open('/door.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([IDS.layerAsset]);
  const snapshot = editor.getEditingSnapshot()!;
  const shot = snapshot.project.shots[0]!;
  const layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
  try {
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: 0, suspended: false })));
    const svg = container.querySelector('svg')!;
    expect(svg).not.toBeNull();
    vi.spyOn(svg,'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, width: 100, height: 100 } as DOMRect);
    await act(async () => svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 40 })));
    await act(async () => svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 90, clientY: 80 })));
    const save = [...container.querySelectorAll('button')].find(row => row.textContent === '保存路径与四阶段')!;
    await act(async () => save.click());
    const current = editor.getEditingSnapshot()!;
    const newDoor = current.project.shots[0]!.layers.find(row => row.id === layer.id)!;
    expect(newDoor.effectStack?.[0]?.settings).toMatchObject({ kind: 'path-glow', points: [{ x: .2, y: .2 }, { x: .8, y: .6 }] });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(current.project.shots[0]!.timelineEvents).toEqual(shot.timelineEvents);
    expect(editor.undo()).toBe(true);
    expect(editor.getEditingSnapshot()!.project.shots).toEqual(project.shots);
  } finally {
    await act(async () => root.unmount()); editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});

it('shows registered artwork as unsupported instead of offering a misplaced local path', async () => {
  const { ProjectSchema } = await import('../../src/domain');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({
    ...shot, layers: shot.layers.map(row => row.id === IDS.layerAsset ? {
      ...row, source: { ...row.source, artworkRegistration: { x: 0, y: 0, scale: 2, rotationDeg: 30 } },
    } : row),
  })) });
  const rootNode = document.body.appendChild(document.createElement('div'));
  const root = createRoot(rootNode);
  editor.open('/registered-door.pandastage', project);
  try {
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!, layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: 0, suspended: false })));
    expect(rootNode.textContent).toContain('暂不支持已注册校准');
    expect(rootNode.querySelector('svg,textarea,button')).toBeNull();
  } finally {
    await act(async () => root.unmount()); editor.clear(); rootNode.remove(); vi.unstubAllGlobals();
  }
});

it.each([false, true])('retimes the authored end without moving a manual brightness key (ambiguous legacy %s)', async legacy => {
  const settings = { kind: 'path-glow' as const, points: [{ x: .1, y: .2 }, { x: .8, y: .9 }],
    radius: 4, width: 3, color: '#ffcc88', progress: 0, strength: 0 };
  const initial = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], {
    kind: 'path-glow.schedule', settings, startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  });
  const effectId = initial.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!.id;
  const key = { property: 'strength', timeMs: 900, value: legacy ? 0 : .3, interpolation: 'ease-in' as const };
  const project = editLayerEffectStack(initial, IDS.shot, [IDS.layerAsset], { kind: 'key.set', effectId, key });
  const effect = project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!;
  if (legacy) delete effect.pathGlowPhases;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editor.open('/door.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([IDS.layerAsset]);
  try {
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!;
    const layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: 0, suspended: false })));
    const [,,fade,end] = host.querySelectorAll<HTMLInputElement>('input[type="number"]');
    expect(fade?.value).toBe('800');
    const save = [...host.querySelectorAll('button')].find(row => row.textContent === '保存路径与四阶段')!;
    if (legacy) {
      expect(save.disabled).toBe(true);
      const selection = host.querySelector<HTMLSelectElement>('select[aria-label="原完全消退关键帧"]')!;
      expect([...selection.options].map(option => option.value)).toEqual(['', '900', '1000']);
      await act(async () => {
        selection.value = '1000';
        selection.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    expect(save.disabled).toBe(false);
    expect(end?.value).toBe('1000');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(end, '1200');
      end!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === '保存路径与四阶段')!.click());
    const updated = editor.getEditingSnapshot()!.project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.effectStack![0]!;
    expect(updated.keys).toEqual(expect.arrayContaining([
      { property: 'strength', timeMs: 800, value: 1, interpolation: 'linear' },
      key, { property: 'strength', timeMs: 1200, value: 0, interpolation: 'linear' },
    ]));
    expect(updated.keys).toHaveLength(6);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    if (legacy) {
      const { ProjectSchema } = await import('../../src/domain');
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editor.getEditingSnapshot()!.project)));
      expect(reopened.shots[0]!.layers.find(row => row.id === layer.id)!.effectStack![0]).toEqual(updated);
      expect(editor.undo()).toBe(true);
      expect(editor.getEditingSnapshot()!.project.shots[0]!.layers.find(row => row.id === layer.id)!.effectStack![0]).toEqual(effect);
    }
  } finally {
    await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals();
  }
});

it.each([
  { start: 0, full: 400, fade: 750, end: 1000, sampleMs: 875, brightness: .5 },
  { start: 2850, full: 2950, fade: 2950, end: 3000, sampleMs: 2958, brightness: .84 },
])('reserves a visible fade for a new inspector path at $start ms', async ({ start, full, fade, end, sampleMs, brightness }) => {
  const { evaluateShotAtTime } = await import('../../src/domain');
  const { evaluateExportShotAtTime } = await import('../../src/export-renderer/evaluateExportShotAtTime');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: async () => ({ ok: true, status: 'ready', dataUrl: 'data:image/png;base64,AA==' }) } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  editor.open('/door.pandastage', buildProject());
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([IDS.layerAsset]);
  const snapshot = editor.getEditingSnapshot()!;
  const shot = snapshot.project.shots[0]!, layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
  try {
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: start, suspended: false })));
    expect([...container.querySelectorAll<HTMLInputElement>('input[type="number"]')].slice(0,4).map(row => row.valueAsNumber))
      .toEqual([start, full, fade, end]);
    const svg = container.querySelector('svg')!;
    vi.spyOn(svg,'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, width: 100, height: 100 } as DOMRect);
    await act(async () => svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 40 })));
    await act(async () => svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 90, clientY: 80 })));
    await act(async () => [...container.querySelectorAll('button')].find(row => row.textContent === '保存路径与四阶段')!.click());
    const saved = editor.getEditingSnapshot()!.project, savedShot = saved.shots[0]!;
    const effect = (frame: ReturnType<typeof evaluateShotAtTime>) => frame.layers.find(row => row.id === layer.id)!.effectStack![0]!.settings;
    const preview = effect(evaluateShotAtTime(savedShot, sampleMs, saved));
    const output = effect(evaluateExportShotAtTime(saved, savedShot, sampleMs));
    expect(preview).toMatchObject({ kind: 'path-glow', progress: 1 });
    expect(preview.kind === 'path-glow' && preview.strength).toBeCloseTo(brightness);
    expect(output).toEqual(preview);
  } finally {
    await act(async () => root.unmount()); editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});

it('preserves an unsaved path and hand-entered timing across unrelated revisions, but resets on actual target changes', async () => {
  const { LayerService, ProjectSchema } = await import('../../src/domain');
  const base = buildProject();
  const second = new LayerService().createFromAsset(base, IDS.shot, { version: 2, type: 'asset-image', assetId: IDS.assetBg, position: { x: 900, y: 500 } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editor.open('/door.pandastage', second.project);
  shotStore.select(IDS.shot);
  const render = async (layerId: string = IDS.layerAsset) => {
    selectionStore.setSelectedLayerIds([layerId]);
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!;
    const layer = shot.layers.find(row => row.id === layerId)!;
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: 0, suspended: false })));
  };
  const textarea = () => container.querySelector('textarea')!;
  const end = () => container.querySelectorAll<HTMLInputElement>('input[type="number"]')[3]!;
  const save = () => [...container.querySelectorAll('button')].find(row => row.textContent === '保存路径与四阶段')!;
  const editInput = async (node: HTMLTextAreaElement | HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value);
      node.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const draft = '.2,.4\n.7,.8';
  try {
    await render();
    await editInput(textarea(), draft);
    await editInput(end(), '1200');
    // A different editor operation increments the formal revision.
    editor.editProject(project => ProjectSchema.parse({ ...project, name: '无关工程名修改' }));
    await render();
    expect(textarea().value).toBe(draft);
    expect(end().value).toBe('1200');
    await act(async () => save().click());
    const savedProject = editor.getEditingSnapshot()!.project;
    expect(savedProject.name).toBe('无关工程名修改');
    const effect = savedProject.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.effectStack![0]!;
    expect(effect.settings).toMatchObject({ points: [{ x: .2, y: .4 }, { x: .7, y: .8 }] });
    expect(effect.pathGlowPhases?.endMs).toBe(1200);
    await render();
    await editInput(textarea(), '.1,.1\n.3,.3');
    // A different writer changes this selected effect. Do not overwrite it with the old draft.
    editor.editProject(project => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], {
      kind: 'path-glow.schedule', effectId: effect.id,
      settings: { kind: 'path-glow', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], radius: 4, width: 3, color: '#ffcc88', progress: 0, strength: 0 },
      startMs: 0, fullMs: 400, fadeMs: 750, endMs: 1500,
    }));
    // Before the new snapshot renders, the existing stale click guard must keep the new writer's version.
    await act(async () => save().click());
    expect(editor.getEditingSnapshot()!.project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.effectStack![0]!.pathGlowPhases?.endMs).toBe(1500);
    await render();
    expect(textarea().value).toBe('0,0\n1,1');
    expect(end().value).toBe('1500');
    await editInput(textarea(), draft);
    await render(second.layer.id);
    expect(textarea().value).toBe('');
    expect(save().disabled).toBe(true);
    await editInput(textarea(), draft);
    // Replacing the referenced artwork invalidates the old local coordinates even
    // when its layer ID, asset ID and image dimensions remain the same.
    editor.editProject(project => ProjectSchema.parse({ ...project, assets: project.assets.map(asset =>
      asset.id === IDS.assetBg ? { ...asset, sha256: 'd'.repeat(64) } : asset) }));
    await render(second.layer.id);
    expect(textarea().value).toBe('');
    await editInput(textarea(), draft);
    // Same path and same persisted project ID are not the same open instance.
    editor.open('/door.pandastage', editor.getEditingSnapshot()!.project);
    await render(second.layer.id);
    expect(textarea().value).toBe('');
    expect(save().disabled).toBe(true);
  } finally {
    await act(async () => root.unmount()); editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});

it('keeps the initially selected path draft across effect reorder without applying it to another path', async () => {
  const settings = { kind: 'path-glow' as const, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    radius: 4, width: 3, color: '#ffcc88', progress: 0, strength: 0 };
  const addPath = (project: ReturnType<typeof buildProject>) => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], {
    kind: 'path-glow.schedule', settings, startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  });
  const project = addPath(addPath(buildProject()));
  const getStack = () => editor.getEditingSnapshot()!.project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.effectStack!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editor.open('/door.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([IDS.layerAsset]);
  const [a, b] = getStack();
  const render = async () => {
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!;
    const layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
    await act(async () => root.render(createElement(PathGlowControl, { snapshot, shot, layer, timeMs: 0, suspended: false })));
  };
  const textarea = () => host.querySelector('textarea')!;
  const end = () => host.querySelectorAll<HTMLInputElement>('input[type="number"]')[3]!;
  const select = () => host.querySelector('select')!;
  const save = () => [...host.querySelectorAll('button')].find(row => row.textContent === '保存路径与四阶段')!;
  const editInput = async (node: HTMLTextAreaElement | HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value);
      node.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const draft = '.2,.4\n.7,.8';
  try {
    await render();
    expect(select().value).toBe(a!.id);
    await editInput(textarea(), draft);
    await editInput(end(), '1200');
    editor.editProject(current => editLayerEffectStack(current, IDS.shot, [IDS.layerAsset], {
      kind: 'order', effectIds: [b!.id, a!.id],
    }));
    await render();
    expect(select().value).toBe(a!.id);
    expect(textarea().value).toBe(draft);
    expect(end().value).toBe('1200');
    await act(async () => save().click());
    expect(getStack()[0]).toEqual(b);
    expect(getStack()[1]).toMatchObject({
      id: a!.id, settings: { points: [{ x: .2, y: .4 }, { x: .7, y: .8 }] },
      pathGlowPhases: { endMs: 1200 },
    });

    await render();
    await editInput(textarea(), '.3,.4\n.5,.6');
    editor.editProject(current => addPath(editLayerEffectStack(current, IDS.shot, [IDS.layerAsset], {
      kind: 'remove', effectIds: [a!.id],
    })));
    const replacementStack = getStack();
    // Even a stale event from the previous inspector render cannot change the replacement.
    await act(async () => save().click());
    expect(getStack()).toEqual(replacementStack);
    await render();
    expect(select().value).toBe('new');
    expect(textarea().value).toBe('');
    expect(save().disabled).toBe(true);

    // Once a deleted target has fallen back to a fresh path, restoring the
    // old effect via Undo must not silently select it or discard the new draft.
    const newDraft = '.1,.3\n.6,.9';
    await editInput(textarea(), newDraft);
    await editInput(end(), '1300');
    expect(editor.undo()).toBe(true);
    const restoredStack = getStack();
    expect(restoredStack.map(effect => effect.id)).toEqual([b!.id, a!.id]);
    await render();
    expect(select().value).toBe('new');
    expect(textarea().value).toBe(newDraft);
    expect(end().value).toBe('1300');
    await act(async () => save().click());
    expect(getStack().slice(0, 2)).toEqual(restoredStack);
    expect(getStack()).toHaveLength(3);
    expect(getStack()[2]).toMatchObject({
      settings: { points: [{ x: .1, y: .3 }, { x: .6, y: .9 }] },
      pathGlowPhases: { endMs: 1300 },
    });
  } finally {
    await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals();
  }
});
