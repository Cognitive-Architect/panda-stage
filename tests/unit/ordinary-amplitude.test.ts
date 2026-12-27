// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { AnimationCurvePanel } from '../../src/renderer/features/timeline/AnimationCurvePanel';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { randomUUID } from 'node:crypto';
import { ProjectSchema, frameTimeMs, evaluateShotAtTime, DialogueService, type Project } from '../../src/domain';
import { planOrdinaryTransformAmplitude } from '../../src/domain/ordinary-layer-performance';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { buildProject, IDS } from './domain/testProject';

const property = 'transform.offsetX' as const;
const trackKeys = (project: Project) => project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys;
function fixture() {
  const project = buildProject();
  const shot = project.shots[0]!;
  const layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
  layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property,
    keys: [0, 4, 8, 12, 16].map((f, i) => ({ timeMs: frameTimeMs(f), value: [0, 10, 30, 20, 40][i]!, interpolationToNext: 'linear' })) }] };
  return ProjectSchema.parse(project);
}
// #2277 / #2278
it('keeps built-in easing, outside poses and timing when shrinking a gesture, and protects holds and custom curves', () => {
  const source = fixture(), keys = trackKeys(source);
  keys[1]!.interpolationToNext = 'ease-in';
  keys[2]!.interpolationToNext = 'ease-out';
  const shrink = () => planOrdinaryTransformAmplitude(source, IDS.shot, IDS.layerAsset, {
    property, expectedKeys: keys.slice(1, 4), factor: 0.5,
  }).project;
  const result = shrink();
  expect(trackKeys(result)).toEqual(keys.map((key, i) => i === 2 ? { ...key, value: 22.5 } : key));
  for (const frame of [3, 4, 12, 13]) expect(evaluateShotAtTime(result.shots[0]!, frameTimeMs(frame), result).layers)
    .toEqual(evaluateShotAtTime(source.shots[0]!, frameTimeMs(frame), source).layers);
  keys[1]!.interpolationToNext = 'step';
  expect(shrink).toThrow();
  keys[1]!.interpolationToNext = 'ease-in';
  keys[2]!.curveToNext = { window: [0, 0.5] };
  expect(shrink).toThrow();
});

it('changes only the selected interior deviation from the same endpoint baseline, never timing or external pose', () => {
  const source = fixture();
  const expectedKeys = trackKeys(source).slice(1, 4);
  const before = JSON.stringify(source);
  const plan = planOrdinaryTransformAmplitude(source, IDS.shot, IDS.layerAsset, { property, expectedKeys, factor: 2 });
  expect(trackKeys(plan.project).map(k => k.value)).toEqual([0, 10, 45, 20, 40]);
  expect(trackKeys(plan.project).map(k => k.timeMs)).toEqual(trackKeys(source).map(k => k.timeMs));
  for (const f of [0, 1, 3, 4, 12, 13, 15, 16]) expect(evaluateShotAtTime(plan.project.shots[0]!, frameTimeMs(f), plan.project).layers)
    .toEqual(evaluateShotAtTime(source.shots[0]!, frameTimeMs(f), source).layers);
  expect(JSON.stringify(source)).toBe(before);
  expect(planOrdinaryTransformAmplitude(source, IDS.shot, IDS.layerAsset, { property, expectedKeys, factor: 1 }).project).toBe(source);
  expect(() => planOrdinaryTransformAmplitude(source, IDS.shot, IDS.layerAsset, { property, expectedKeys: expectedKeys.slice(1), factor: 2 })).toThrow();
  expect(() => planOrdinaryTransformAmplitude(source, IDS.shot, IDS.layerAsset, { property, expectedKeys: expectedKeys.map((k, i) => i === 1 ? { ...k, value: 99 } : k), factor: 2 })).toThrow();
});
it('changes only the explicitly selected occurrence while preserving the source and previous occurrence', () => {
  const source = fixture(), sequenceId = randomUUID(), occurrenceId = randomUUID(), secondId = randomUUID();
  source.editorialSequences = [{ id: sequenceId, name: '两次出场', occurrences: [occurrenceId, secondId].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, rate: 1 })) }];
  source.activeEditorialSequenceId = sequenceId;
  const valid = ProjectSchema.parse(source);
  const options = { property, expectedKeys: trackKeys(valid).slice(1, 4), factor: 0.5 };
  expect(() => planOrdinaryTransformAmplitude(valid, IDS.shot, IDS.layerAsset, options)).toThrow();
  const candidate = planOrdinaryTransformAmplitude(valid, IDS.shot, IDS.layerAsset, { ...options, sequenceId, occurrenceId: secondId });
  expect(candidate.project.shots).toEqual(valid.shots);
  const [a, b] = editorialClock(candidate.project).spans;
  expect(a!.shot).toEqual(valid.shots[0]);
  expect(b!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => k.value)).toEqual([0, 10, 22.5, 20, 40]);
});

it('formal Agent and actual curve-panel preview/adopt use the same exact change and one Undo', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const source = fixture();
  editor.open('/tmp/ordinary-amplitude.pandastage', source);
  shotStore.select(IDS.shot); selectionStore.setSelectedLayerIds([IDS.layerAsset], IDS.layerAsset);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const command = (preview: boolean) => {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    return run({ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset, session: state.data.session,
      expectedRevision: editor.getSnapshot()!.revision, edit: { kind: 'refine-amplitude', property,
        expectedKeys: trackKeys(source).slice(1, 4), factor: 2, preview } });
  };
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host), onDraft = vi.fn();
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    const shot = snapshot.project.shots[0]!;
    return createElement(AnimationCurvePanel, { snapshot, shot, layer: shot.layers.find(row => row.id === IDS.layerAsset)!, onDraft });
  };
  const change = async (el: HTMLSelectElement, value: string) => act(async () => {
    el.value = value; el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label)!;
  try {
    expect(command(true).ok).toBe(true); expect(editor.getSnapshot()!.project).toEqual(source);
    expect(command(false).ok).toBe(true); const adopted = editor.getSnapshot()!.project;
    expect(trackKeys(adopted)[2]!.value).toBe(45); expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    await act(async () => root.render(createElement(Harness)));
    await change(host.querySelector('[data-testid="retime-range-start"]')!, String(frameTimeMs(4)));
    await change(host.querySelector('[data-testid="retime-range-end"]')!, String(frameTimeMs(12)));
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="ordinary-amplitude-controls"]')!;
    await act(async () => { details.closest('details')!.open = true; details.parentElement!.closest('details')!.open = true; });
    const field = details.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '2');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await act(async () => button('预览幅度').click());
    expect(onDraft.mock.lastCall?.[0]?.project.shots).toEqual(adopted.shots);
    expect(editor.getSnapshot()!.project).toEqual(source);
    await act(async () => button('采纳幅度').click());
    expect(editor.getSnapshot()!.project.shots).toEqual(adopted.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1); expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(source);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('private third appearance is labelled accurately and can be refined twice without switching the source', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const raw = fixture(), sequenceId = randomUUID(), firstId = randomUUID(), middleId = randomUUID(), thirdId = randomUUID();
  const middleShot = { ...raw.shots[0]!, id: randomUUID(), name: '中间镜头' };
  raw.shots.push(middleShot);
  raw.editorialSequences = [{ id: sequenceId, name: '三次剪辑', occurrences: [
    { id: firstId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, rate: 1 },
    { id: middleId, shotId: middleShot.id, sourceInMs: 0, sourceOutMs: 1000, rate: 1 },
    { id: thirdId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, rate: 1 },
  ] }];
  raw.activeEditorialSequenceId = sequenceId;
  const source = ProjectSchema.parse(raw);
  editor.open('/tmp/ordinary-amplitude-occurrence.pandastage', source); shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([IDS.layerAsset], IDS.layerAsset);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host), onDraft = vi.fn();
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    const shot = snapshot.project.shots[0]!;
    return createElement(AnimationCurvePanel, { snapshot, shot, layer: shot.layers.find(row => row.id === IDS.layerAsset)!, onDraft });
  };
  const change = async (el: HTMLSelectElement, value: string) => act(async () => {
    el.value = value; el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label)!;
  try {
    await act(async () => root.render(createElement(Harness)));
    await change(host.querySelector('[data-testid="retime-range-start"]')!, String(frameTimeMs(4)));
    await change(host.querySelector('[data-testid="retime-range-end"]')!, String(frameTimeMs(12)));
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="ordinary-amplitude-controls"]')!;
    await act(async () => { details.open = true; details.parentElement!.closest('details')!.open = true; });
    const select = details.querySelector('select')!;
    expect([...select.options].map(row => row.textContent)).toContain('三次剪辑 · 3');
    await change(select, sequenceId + ':' + thirdId);
    const field = details.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      field.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '2');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    for (const expected of [45, 75]) {
      await act(async () => button('预览幅度').click());
      await act(async () => button('采纳幅度').click());
      const result = editor.getSnapshot()!.project;
      expect(result.shots).toEqual(source.shots);
      const [first, , third] = editorialClock(result).spans;
      expect(first!.shot).toEqual(source.shots[0]);
      expect(third!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[2]!.value).toBe(expected);
    }
    expect(editor.history.getSnapshot().undoCount).toBe(2);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('rejects an invalid final scale instead of clamping the requested amount and preserves rotation endpoints', () => {
  const source = fixture();
  const layer = source.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
  const keys = trackKeys(source).map((key, index) => ({ ...key, value: [1, 1, 0.5, 1, 1][index]! }));
  const target = { kind: 'layer' as const, layerId: layer.id };
  layer.shotMotion!.tracks.push({ target, property: 'transform.scaleX', keys });
  layer.shotMotion!.tracks.push({ target, property: 'transform.rotationDeg', keys: keys.map((key, index) => ({ ...key, value: [0, 10, 30, 20, 40][index]! })) });
  const valid = ProjectSchema.parse(source);
  expect(() => planOrdinaryTransformAmplitude(valid, IDS.shot, layer.id, { property: 'transform.scaleX', expectedKeys: keys.slice(1, 4), factor: 4 })).toThrow();
  const legal = planOrdinaryTransformAmplitude(valid, IDS.shot, layer.id, { property: 'transform.rotationDeg',
    expectedKeys: layer.shotMotion!.tracks[2]!.keys.slice(1, 4), factor: 2 });
  expect(legal.keys.map(key => key.value)).toEqual([0, 10, 45, 20, 40]);
});

it('an explicitly bound dialogue anchor inside the selected range is never changed', () => {
  const dialogueId = randomUUID(), anchorId = randomUUID();
  const source = new DialogueService({ createId: () => dialogueId }).create(fixture(), {
    shotId: IDS.shot, text: '停顿', pointTimeMs: 0, speakerType: 'narrator',
  });
  const shot = source.shots[0]!;
  const key = trackKeys(source)[2]!;
  key.dialogueAnchorId = anchorId;
  shot.dialogueAnchors = [{ id: anchorId, dialogueId, edge: 'start', offsetMs: key.timeMs,
    target: { kind: 'motion', layerId: IDS.layerAsset, keyCount: 1 } }];
  const valid = ProjectSchema.parse(source), before = JSON.stringify(valid);
  expect(() => planOrdinaryTransformAmplitude(valid, IDS.shot, IDS.layerAsset, { property,
    expectedKeys: trackKeys(valid).slice(1, 4), factor: 2 })).toThrow('对白锚点');
  expect(JSON.stringify(valid)).toBe(before);
});
