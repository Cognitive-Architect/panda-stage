// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, evaluateShotAtTime, frameTimeMs, type Project } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { OrdinaryPositionCompositionControl } from '../../src/renderer/features/properties/OrdinaryPositionCompositionControl';
import { OrdinaryPopShakeControl } from '../../src/renderer/features/properties/OrdinaryPopShakeControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

it('reopens an Agent-authored native second shake, previews exactly that GUI candidate, and resumes by Agent receipt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-pop-shake-'));
  const rootPath = path.join(dir, '双抖.pandastage');
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const sessionId = randomUUID(), projectService = new ProjectService();
  const preview = vi.fn<(project: Project, startMs: number) => void>();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const command = (edit: object) => {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    return run({ name: 'layer.keyframe', session: state.data.session, expectedRevision: editor.getSnapshot()!.revision,
      shotId: IDS.shot, layerId: IDS.layerAsset, edit });
  };
  const getLayer = (project: Project) => project.shots.find(row => row.id === IDS.shot)!.layers.find(row => row.id === IDS.layerAsset)!;
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    const shot = snapshot.project.shots.find(row => row.id === IDS.shot)!;
    return createElement(OrdinaryPopShakeControl, { snapshot, shot, layer: getLayer(snapshot.project), suspended: false, onPreview: preview });
  };
  const click = (label: string) => act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === label)!.click());
  const setAmplitude = (value: string) => act(async () => {
    const field = host.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    const created = await projectService.create(rootPath, { name: '双抖' });
    const base = buildProject();
    const fixture = ProjectSchema.parse({ ...base, id: created.project.id, shots: base.shots.map(shot => ({ ...shot, durationMs: 7000 })) });
    editor.open(rootPath, fixture);
    expect(command({ kind: 'upsert', timeMs: frameTimeMs(118), values: { 'transform.offsetX': -50 } }).ok).toBe(true);
    const authored = command({ kind: 'author-pop-shake', startFrame: 120, waitFrames: 4, entranceFrames: 6, settleFrames: 2,
      shakeFrames: 6, betweenShakesFrames: 4, holdFrames: 5, exitFrames: 6, entryOffsetX: -700, overshootOffsetX: 25,
      firstShake: 9, secondShake: 8, exitOffsetX: 800 });
    // The preceding manual key is F118; authoring after F120 preserves it.
    expect(authored.ok).toBe(true);
    const generated = editor.getSnapshot()!.project;
    const first = getLayer(generated).ordinaryPopShakes![0]!;
    expect(first.receipt.repeat).toBe(2);
    await projectService.save(rootPath, generated);
    editor.clear();
    editor.open(rootPath, (await projectService.openReadOnly(rootPath)).project);
    shotStore.select(IDS.shot); selectionStore.setSelectedLayerIds([IDS.layerAsset], IDS.layerAsset);
    const saved = editor.getSnapshot()!;
    await act(async () => root.render(createElement(Harness)));
    await act(async () => {
      const select = host.querySelector('select')!;
      select.value = first.id; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await setAmplitude('18'); await click('核对第二抖'); await click('试看第二抖');
    expect(preview).toHaveBeenCalledTimes(1);
    expect(editor.getSnapshot()).toBe(saved);
    const privateDraft = preview.mock.calls[0]![0];
    expect(getLayer(privateDraft).ordinaryPopShakes?.[0]?.input.secondShake).toBe(18);
    await click('取消第二抖预览');
    expect(editor.getSnapshot()).toBe(saved);
    await click('核对第二抖');
    await act(async () => selectionStore.setSelectedLayerIds([IDS.layerChar], IDS.layerChar));
    await click('仅采用此第二抖');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('当前图层');
    expect(editor.getSnapshot()).toBe(saved);
    await act(async () => selectionStore.setSelectedLayerIds([IDS.layerAsset], IDS.layerAsset));
    await click('核对第二抖'); await click('仅采用此第二抖');
    const adopted = editor.getSnapshot()!.project;
    expect(getLayer(adopted).shotMotion).toEqual(getLayer(privateDraft).shotMotion);
    expect(getLayer(adopted).ordinaryPopShakes).toEqual(getLayer(privateDraft).ordinaryPopShakes);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const nextReceipt = getLayer(adopted).ordinaryPopShakes![0]!.receipt;
    const inspected = run({ name: 'query', target: { kind: 'object', shotId: IDS.shot, layerId: IDS.layerAsset } });
    expect(inspected).toMatchObject({ ok: true, data: { object: { ordinaryPopShakes: [{ receipt: nextReceipt }] } } });
    await act(async () => { expect(command({ kind: 'revise-second-shake', receipt: nextReceipt, amplitude: 22 }).ok).toBe(true); });
    const agent = editor.getSnapshot()!.project;
    expect(getLayer(agent).ordinaryPopShakes?.[0]?.input.secondShake).toBe(22);
    const track = (project: Project) => getLayer(project).shotMotion!.tracks.find(row => row.property === 'transform.offsetX')!.keys;
    const editedPeaks = nextReceipt.keys.slice(1, 3).map(row=>row.timeMs);
    expect(track(agent).filter(row => !editedPeaks.includes(row.timeMs))).toEqual(track(saved.project).filter(row => !editedPeaks.includes(row.timeMs)));
    const peak = editedPeaks[0]!, shot = agent.shots.find(row => row.id === IDS.shot)!;
    expect(evaluateShotAtTime(shot, peak, agent).layers.find(row => row.id === IDS.layerAsset)?.x).toBeCloseTo(getLayer(agent).x - 50 + 22);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(adopted);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(saved.project);
  } finally {
    await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});


it('compares and adopts ordinary position combination through the actual inspector control', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const sessionId = randomUUID();
  const preview = vi.fn<(project: Project, startMs: number) => void>();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    editor.open('C:/tmp/ordinary-composition.pandastage', buildProject());
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const session = state.data.session;
    const place = (x: number) => {
      const r = run({ name: 'layer.place', session, expectedRevision: editor.getSnapshot()!.revision,
        shotId: IDS.shot, source: { kind: 'image', assetId: IDS.assetBg }, position: { x, y: 200 } });
      if (!r.ok) throw Error(r.message);
      return r.data.layerId as string;
    };
    const a = place(100), b = place(200), target = place(300);
    for (const [layerId, value] of [[a, 20], [b, 40]] as const) {
      const r = run({ name: 'layer.keyframe', session, expectedRevision: editor.getSnapshot()!.revision, shotId: IDS.shot,
        layerId, edit: { kind: 'upsert', timeMs: frameTimeMs(10), values: { 'transform.offsetX': value } } });
      expect(r.ok).toBe(true);
    }
    const Harness = () => {
      const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
      const shot = snapshot.project.shots.find(row => row.id === IDS.shot)!;
      return createElement(OrdinaryPositionCompositionControl, { snapshot, shot,
        layer: shot.layers.find(row => row.id === target)!, suspended: false, onPreview: preview });
    };
    shotStore.select(IDS.shot); selectionStore.setSelectedLayerIds([target], target);
    const before = editor.getSnapshot()!;
    await act(async () => root.render(createElement(Harness)));
    const select = (index: number, value: string) => act(async () => {
      const field = host.querySelectorAll('select')[index]!;
      field.value = value; field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const click = (label: string) => act(async () => {
      [...host.querySelectorAll('button')].find(item => item.textContent === label)!.click();
    });
    await select(0, a); await select(1, b); await select(2, 'add');
    await click('核对组合'); await click('试看候选');
    expect(preview).toHaveBeenCalledTimes(1);
    expect(editor.getSnapshot()).toBe(before);
    const candidate = preview.mock.calls[0]![0];
    const candidateShot = candidate.shots.find(row => row.id === IDS.shot)!;
    expect(evaluateShotAtTime(candidateShot, frameTimeMs(10), candidate).layers.find(row => row.id === target)?.x).toBeCloseTo(360);
    await click('取消组合'); expect(editor.getSnapshot()).toBe(before);
    await click('核对组合'); await click('采用此候选');
    expect(editor.getSnapshot()!.project).toEqual(candidate);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(before.project);
    // A newly authored pair of opposite frame switches requires a discrete
    // choice in the same inspector. Its reviewed private candidate is adopted
    // unchanged in one transaction, including the restoration switch.
    await act(async () => {
      for (const [layerId, frame, visible] of [[a, 3, false], [a, 6, true], [b, 5, false]] as const) {
        const result = run({ name: 'layer.temporal.edit', session, expectedRevision: editor.getSnapshot()!.revision,
          shotId: IDS.shot, layerId, edit: { kind: 'visibility.set', timeMs: frameTimeMs(frame), visible } });
        if (!result.ok) throw Error(result.message);
      }
    });
    const authored = editor.getSnapshot()!;
    await click('核对组合');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('显隐');
    expect(editor.getSnapshot()).toBe(authored);
    await select(3, 'second');
    await click('核对组合'); await click('试看候选');
    const visibilityCandidate = preview.mock.calls.at(-1)![0];
    const visibilityShot = visibilityCandidate.shots.find(row => row.id === IDS.shot)!;
    expect(evaluateShotAtTime(visibilityShot, frameTimeMs(5), visibilityCandidate).layers.find(row => row.id === target)?.visible).toBe(false);
    expect(evaluateShotAtTime(visibilityShot, frameTimeMs(11), visibilityCandidate).layers.find(row => row.id === target)?.visible).toBe(true);
    expect(editor.getSnapshot()).toBe(authored);
    const historyBefore = editor.history.getSnapshot().undoCount;
    await click('采用此候选');
    expect(editor.getSnapshot()!.project).toEqual(visibilityCandidate);
    expect(editor.history.getSnapshot().undoCount).toBe(historyBefore + 1);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(authored.project);
  } finally {
    await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals();
  }
});
