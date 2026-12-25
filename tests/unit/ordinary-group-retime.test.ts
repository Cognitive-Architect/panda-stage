// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, frameTimeMs, evaluateShotAtTime, type Project } from '../../src/domain';
import { planOrdinaryPositionGroupRetime } from '../../src/domain/ordinary-layer-performance';
import { AnimationCurvePanel } from '../../src/renderer/features/timeline/AnimationCurvePanel';
import { OrdinaryGroupRetimeControls } from '../../src/renderer/features/timeline/OrdinaryGroupRetimeControls';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore, timelineTimeSelectionKey, type TimelineTimeSelectionRef } from '../../src/renderer/stores/selectionStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { buildProject, IDS } from './domain/testProject';

const layers = [IDS.layerAsset, randomUUID(), randomUUID()];
const sequenceId = randomUUID(), occurrenceId = randomUUID(), secondOccurrence = randomUUID();
const property = 'transform.offsetX' as const;
function fixture(withOccurrences = true) {
  const base = buildProject(), shot = base.shots[0]!, image = shot.layers.find(row => row.id === IDS.layerAsset)!;
  const audioAssetId = randomUUID();
  return ProjectSchema.parse({ ...base, assets: [...base.assets, { id: audioAssetId, kind: 'audio', name: '音效',
    relativePath: 'fx.wav', mimeType: 'audio/wav', durationMs: 1000, usage: 'uncategorized', keywords: [] }],
    ...(withOccurrences ? { activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '双出场',
      occurrences: [{ id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 3000 },
        { id: secondOccurrence, shotId: shot.id, sourceInMs: 0, sourceOutMs: 3000 }] }] } : {}),
    shots: [{ ...shot, audioClips: [{ id: randomUUID(), assetId: audioAssetId, name: '音效', role: 'sfx',
      startMs: 500, endMs: 750, offsetMs: 0, volume: 1 }],
      layers: [...shot.layers.filter(row => row.id !== IDS.layerAsset), ...layers.map((id, index) => ({
        ...image, id, name: '孢子' + index, zIndex: 10 + index, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: id },
          property, keys: [0, 4, 8, 12, 28, 35].map((frame, i) => ({
            timeMs: frameTimeMs(frame), value: i === 2 ? 18 + index : i === 5 ? 50 : 0, interpolationToNext: 'linear',
          })) }] } }))] }] });
}
const nativeKeys = (project: Project, layerId: string) => project.shots[0]!.layers.find(row => row.id === layerId)!.shotMotion!.tracks[0]!.keys;
const chosen = (project: Project) => layers.slice(0, 2).map((layerId, index) => ({ layerId, property,
  expectedKeys: nativeKeys(project, layerId).slice(1, 4), offsetFrames: index * 2, frames: 12 }));
it('scales and staggers only two exact independent pulses, then nudges only one occurrence once', () => {
  const source = fixture();
  const input = { sequenceId, occurrenceId, startMs: frameTimeMs(3), endMs: frameTimeMs(22), entries: chosen(source) };
  const transition = ProjectSchema.parse({ ...source, editorialSequences: source.editorialSequences!.map(sequence => ({
    ...sequence, occurrences: sequence.occurrences.map(occurrence => occurrence.id === secondOccurrence ? {
      ...occurrence, transitionIn: { kind: 'dissolve', durationMs: 1000 },
    } : { ...occurrence, sourceOutMs: 1500 }),
  })) });
  expect(() => planOrdinaryPositionGroupRetime(transition, IDS.shot, { ...input, occurrenceId: secondOccurrence })).toThrow('共享转场');
  expect(() => planOrdinaryPositionGroupRetime(transition, IDS.shot, input)).toThrow('共享转场');
  const plan = planOrdinaryPositionGroupRetime(source, IDS.shot, input);
  expect(plan.entries.map(row => row.keys.map(key => key.timeMs))).toEqual([[4, 10, 16], [6, 12, 18]].map(row => row.map(frame => frameTimeMs(frame))));
  expect(plan.project.shots).toEqual(source.shots);
  const [a, b] = editorialClock(plan.project).spans;
  expect(b!.shot).toEqual(source.shots[0]);
  for (const frame of [0, 2, 19, 21, 27, 28, 30, 35]) {
    const actual = evaluateShotAtTime(a!.shot, frameTimeMs(frame), plan.project).layers;
    const old = evaluateShotAtTime(source.shots[0]!, frameTimeMs(frame), source).layers;
    expect(actual).toEqual(old);
  }
  expect(a!.shot.layers.find(row => row.id === layers[2])).toEqual(source.shots[0]!.layers.find(row => row.id === layers[2]));
  expect(a!.shot.audioClips).toEqual(source.shots[0]!.audioClips);
  const next = planOrdinaryPositionGroupRetime(plan.project, IDS.shot, { ...input, entries: [{
    layerId: layers[0]!, property, expectedKeys: plan.entries[0]!.keys, offsetFrames: 1,
  }] });
  expect(next.entries[0]!.keys.map(key => key.timeMs)).toEqual([5, 11, 17].map(frame => frameTimeMs(frame)));
  const nextA = editorialClock(next.project).spans[0]!.shot;
  expect(nextA.layers.find(row => row.id === layers[1])).toEqual(a!.shot.layers.find(row => row.id === layers[1]));
  expect(next.project.shots).toEqual(source.shots);
  expect(() => planOrdinaryPositionGroupRetime(source, IDS.shot, { ...input, protectedRanges: [{ startMs: frameTimeMs(16), endMs: frameTimeMs(17) }] })).toThrow();
  expect(() => planOrdinaryPositionGroupRetime(source, IDS.shot, { ...input, entries: [input.entries[0]!, { ...input.entries[1]!, frames: 1 }] })).toThrow();
  expect(() => planOrdinaryPositionGroupRetime(source, IDS.shot, { ...input, sequenceId: undefined, occurrenceId: undefined })).toThrow();
  expect(() => planOrdinaryPositionGroupRetime(source, IDS.shot, { ...input, entries: [{ ...input.entries[0]!,
    expectedKeys: input.entries[0]!.expectedKeys.slice(1) }] })).toThrow();
  expect(source.shotTakes).toBeUndefined();
});
it('Agent preview is read-only, adopts as one Undo; GUI consumes the same selected IDs and keys', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = fixture(false);
  editor.open('/tmp/group-retime.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([layers[0]!, layers[1]!], layers[0]!);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const command = (preview: boolean) => {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    return run({ name: 'layer.keyframe', shotId: IDS.shot, layerId: layers[0], session: state.data.session,
      expectedRevision: editor.getSnapshot()!.revision,
      edit: { kind: 'retime-position-group', preview, startMs: frameTimeMs(4), endMs: frameTimeMs(20), entries: chosen(project) } });
  };
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  try {
    expect(command(true).ok).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    expect(selectionStore.getSelectedLayerIds()).toEqual(layers.slice(0, 2));
    expect(command(false).ok).toBe(true);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const adopted = editor.getSnapshot()!.project;
    expect(editor.undo()).toBe(true);
    const selected: TimelineTimeSelectionRef[] = chosen(project).flatMap(row => row.expectedKeys.map(key => ({
      kind: 'property-key', target: { kind: 'layer', layerId: row.layerId }, layerId: row.layerId, property, timeMs: key.timeMs,
    })));
    selectionStore.selectTimeItems(selected);
    timelineUiStore.seek(frameTimeMs(9), project.shots[0]!.durationMs);
    const onDraft = vi.fn();
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot: project.shots[0]!, layerId: layers[0]!, selected, onDraft,
    })));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('[data-testid="group-retime-protection"]')!;
      select.value = 'none'; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const duration = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(duration, '12');
      duration.dispatchEvent(new Event('input', { bubbles: true }));
      duration.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="group-retime-preview"]')!.click());
    expect(onDraft.mock.lastCall?.[0]?.project.shots).toEqual(adopted.shots);
    expect(editor.getSnapshot()!.project).toEqual(project);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="group-retime-adopt"]')!.click());
    expect(editor.getSnapshot()!.project.shots).toEqual(adopted.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    expect(selectionStore.getSelectedTimeItems()).toEqual(selected);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(frameTimeMs(9));
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('actual curve panel adopts occurrence group, then selects one private Take range, honors protected windows and parent Escape', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = fixture();
  editor.open('/tmp/group-retime-occurrence.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.restoreLayerSelection([layers[0]!], layers[0]!, layers[2]!, true);
  expect(selectionStore.isLayerSelectionScopeBound()).toBe(true);
  const selected: TimelineTimeSelectionRef[] = chosen(project).flatMap(row => row.expectedKeys.map(key => ({
    kind: 'property-key', target: { kind: 'layer', layerId: row.layerId }, layerId: row.layerId, property, timeMs: key.timeMs,
  })));
  const timeAnchor = timelineTimeSelectionKey(selected[0]!);
  selectionStore.selectTimeItems(selected, { anchorId: timeAnchor });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const onDraft = vi.fn();
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    const shot = snapshot.project.shots[0]!;
    return createElement(AnimationCurvePanel, { snapshot, shot, layer: shot.layers.find(row => row.id === layers[0])!, onDraft });
  };
  const change = async (el: HTMLInputElement | HTMLSelectElement, val: string) => act(async () => {
    if (el instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else el.value = val;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const button = (name: string) => host.querySelector<HTMLButtonElement>('[data-testid="group-retime-' + name + '"]')!;
  const click = async (name: string) => act(async () => button(name).click());
  const group = () => button('preview').parentElement!;
  const protection = () => group().querySelector<HTMLSelectElement>('[data-testid="group-retime-protection"]')!;
  const numberInput = (text: string) => [...group().querySelectorAll('label')].find(el => el.textContent!.startsWith(text))!.querySelector('input')!;
  try {
    await act(async () => root.render(createElement(Harness)));
    await change(group().querySelector('select')!, sequenceId + ':' + occurrenceId);
    expect(button('preview').disabled).toBe(true);
    await change(protection(), 'range');
    await change(numberInput('保护起点'), String(frameTimeMs(15)));
    await change(numberInput('保护终点'), String(frameTimeMs(17)));
    await change(numberInput('新时长'), '12');
    await click('preview');
    expect(group().querySelector('[role="alert"]')?.textContent).toContain('保护');
    expect(button('adopt').disabled).toBe(true);
    await change(protection(), 'none');
    await change(numberInput('新时长'), '-1');
    await click('preview');
    expect(group().querySelector('[role="alert"]')?.textContent).toContain('有效帧数');
    await change(numberInput('新时长'), '12');
    await click('preview');
    expect(button('adopt').disabled).toBe(false);
    expect(editor.getSnapshot()!.project).toEqual(project);
    await act(async () => button('preview').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(button('adopt').disabled).toBe(true);
    expect(onDraft.mock.lastCall?.[0]).toBeNull();
    await click('preview'); await click('adopt');
    const first = editor.getSnapshot()!.project;
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(first.shots).toEqual(project.shots);
    expect(selectionStore.isLayerSelectionScopeBound()).toBe(true);
    expect(selectionStore.getSelectionAnchorLayerId()).toBe(layers[2]);
    expect(selectionStore.getTimeSelectionAnchorId()).toBe(timeAnchor);
    const firstA = editorialClock(first).spans[0]!.shot;
    expect([...group().querySelectorAll<HTMLSelectElement>('[aria-label="出场尾键"]')].map(el => Number(el.value))).toEqual([16, 18].map(frame => frameTimeMs(frame)));
    await act(async () => group().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.click());
    await change(protection(), 'none');
    await change(numberInput('新时长'), '0');
    await change(numberInput('移动'), '1');
    await click('preview');
    expect(group().querySelector('[role="alert"]')?.textContent ?? '').toBe('');
    expect(button('adopt').disabled).toBe(false);
    await click('adopt');
    const second = editor.getSnapshot()!.project, [secondA, secondB] = editorialClock(second).spans;
    const keyFrames = secondA!.shot.layers.find(layer => layer.id === layers[0])!.shotMotion!.tracks[0]!.keys
      .filter(key => key.timeMs >= frameTimeMs(5) && key.timeMs <= frameTimeMs(17)).map(key => key.timeMs);
    expect(keyFrames).toEqual([5, 11, 17].map(frame => frameTimeMs(frame)));
    expect(secondA!.shot.layers.find(layer => layer.id === layers[1])).toEqual(firstA.layers.find(layer => layer.id === layers[1]));
    expect(secondB!.shot).toEqual(project.shots[0]);
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(selectionStore.isLayerSelectionScopeBound()).toBe(true);
    expect(selectionStore.getSelectionAnchorLayerId()).toBe(layers[2]);
    await act(async () => { expect(editor.redo()).toBe(true); });
    expect(selectionStore.isLayerSelectionScopeBound()).toBe(true);
    expect(selectionStore.getSelectionAnchorLayerId()).toBe(layers[2]);
    // Removing B with A still primary invalidates the old private two-object rows.
    await act(async () => selectionStore.setSelectedLayerIds([layers[0]!, layers[1]!], layers[0]!));
    await change(group().querySelector('select')!, sequenceId + ':' + occurrenceId);
    await act(async () => selectionStore.toggleLayerSelection(layers[1]!));
    expect(selectionStore.getSelectedLayerId()).toBe(layers[0]);
    expect(selectionStore.getSelectedTimeItems()).toEqual(selected.filter(item => item.kind === 'property-key' && item.layerId === layers[0]));
    expect(group().querySelector('select')!.value).toBe('');
    expect(button('preview').disabled).toBe(true);
    await change(group().querySelector('select')!, sequenceId + ':' + secondOccurrence);
    expect(group().querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    // Undo belongs to the first occurrence, not the current explicit second one.
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(group().querySelector('select')!.value).toBe(sequenceId + ':' + secondOccurrence);
    expect(group().querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(selectionStore.getSelectedTimeItems().every(item => item.kind === 'property-key' && item.layerId === layers[0])).toBe(true);
    await act(async () => { expect(editor.redo()).toBe(true); });
    expect(group().querySelector('select')!.value).toBe(sequenceId + ':' + secondOccurrence);
    // Explicitly selecting keys from B again is a legal key-only multi-track group.
    await act(async () => selectionStore.selectTimeItems(selected));
    await change(group().querySelector('select')!, sequenceId + ':' + secondOccurrence);
    expect(group().querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    // Same coordinates with changed actual keys require a fresh occurrence selection.
    const prior = editor.getSnapshot()!.project;
    await act(async () => editor.updateProject(ProjectSchema.parse({ ...prior,
      shots: prior.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === layers[0] ? {
        ...layer, shotMotion: { tracks: layer.shotMotion!.tracks.map(track => ({ ...track, keys: track.keys.map((key, i) =>
          i === 2 ? { ...key, value: 37 } : key) })) },
      } : layer) })),
    })));
    expect(group().querySelector('select')!.value).toBe('');
    expect(button('preview').disabled).toBe(true);
    await act(async () => selectionStore.restoreLayerSelection([layers[0]!], layers[0]!, layers[2]!, true));
    expect(selectionStore.isLayerSelectionScopeBound()).toBe(true);
    const otherSequence = randomUUID();
    await act(async () => editor.updateProject(ProjectSchema.parse({ ...second,
      activeEditorialSequenceId: otherSequence,
      editorialSequences: [...second.editorialSequences!, { id: otherSequence, name: '另一出场', occurrences: [{
        ...second.editorialSequences![0]!.occurrences[1]!, id: randomUUID(),
      }] }],
    })));
    expect(selectionStore.getSelectedLayerIds()).toEqual([]);
    expect(selectionStore.getSelectedTimeItems()).toEqual([]);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('retimes both axes of open flights together and keeps the authored stagger', () => {
  const base = fixture();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => {
      const i = layers.findIndex(id => id === layer.id);
      if (i < 0 || i > 1) return layer;
      const times = i ? [0, 458, 792, 1125, 1292, 1667] : [0, 375, 708, 1042, 1208, 1542];
      return { ...layer, name: '孢子', shotMotion: { tracks: [property, 'transform.offsetY'].map((axis, y) => ({
        target: { kind: 'layer', layerId: layer.id }, property: axis, keys: times.map((timeMs, k) => ({
          timeMs, interpolationToNext: 'linear',
          value: (y ? [0, 0, -118, 44, -29, i ? 88 : 70] : [0, 0, 186, 312, 377, i ? 539 : 452])[k],
        })),
      })) } };
    }),
  })) });
  const entries = layers.slice(0, 2).flatMap((layerId, i) =>
    project.shots[0]!.layers.find(l => l.id === layerId)!.shotMotion!.tracks.map(track => ({
      layerId, property: track.property as typeof property | 'transform.offsetY',
      expectedKeys: track.keys.slice(1), offsetFrames: i * 2, frames: 26,
    })));
  const input = { sequenceId, occurrenceId: secondOccurrence, startMs: 0, endMs: 2000, entries };
  const plan = planOrdinaryPositionGroupRetime(project, IDS.shot, input);
  expect(plan.entries.map(e => [e.keys[0]!.timeMs, e.keys.at(-1)!.timeMs])).toEqual(
    [[375, 1458], [375, 1458], [542, 1625], [542, 1625]]);
  expect(plan.entries.map(e => e.keys.map(k => k.value))).toEqual(entries.map(e => e.expectedKeys.map(k => k.value)));
  expect(plan.project.shots).toEqual(project.shots);
  const nudged = planOrdinaryPositionGroupRetime(plan.project, IDS.shot, { ...input,
    entries: plan.entries.slice(0, 2).map(({ layerId, property, keys }) =>
      ({ layerId, property, expectedKeys: keys, offsetFrames: 1 })) });
  expect(nudged.entries.map(e => e.keys[0]!.timeMs)).toEqual([417, 417]);

  const secondY = entries[3]!;
  const changeLast = (change: Partial<typeof secondY>) => [...entries.slice(0, 3), { ...secondY, ...change }];
  const rejects = (change: Partial<typeof secondY>, reason: RegExp) =>
    expect(() => planOrdinaryPositionGroupRetime(project, IDS.shot, { ...input, entries: changeLast(change) })).toThrow(reason);
  rejects({ offsetFrames: 1 }, /孢子.*Y 轴.*起点偏移/);
  rejects({ frames: 25 }, /Y 轴.*时长/);
  expect(() => planOrdinaryPositionGroupRetime(project, IDS.shot, { ...input,
    entries: entries.map(entry => ({ ...entry, frames: 2 })) })).toThrow(/孢子.*X 轴.*375–1542.*关键帧/);
  const resting = structuredClone(project);
  resting.shots[0]!.layers.find(l => l.id === secondY.layerId)!.shotMotion!.tracks[1]!.keys[0]!.interpolationToNext = 'step';
  expect(planOrdinaryPositionGroupRetime(resting, IDS.shot, input).entries).toEqual(plan.entries);
  rejects({ offsetFrames: 12 }, /Y 轴.*终点/);
  rejects({ offsetFrames: -11 }, /Y 轴.*起点/);
  const invalid = structuredClone(entries);
  invalid[3]!.expectedKeys[1]!.value++;
  rejects(invalid[3]!, /Y 轴.*选段已变更/);
  for (const problem of ['step', 'ease-in', 'anchor', 'next'] as const) {
    const changed = structuredClone(project);
    const keys = changed.shots[0]!.layers.find(l => l.id === secondY.layerId)!.shotMotion!.tracks[1]!.keys;
    if (problem === 'next') keys.push({ ...keys[5]!, timeMs: 1875, value: 100 });
    else if (problem === 'anchor') keys[2]!.dialogueAnchorId = randomUUID();
    else keys[2]!.interpolationToNext = problem;
    expect(() => planOrdinaryPositionGroupRetime(changed, IDS.shot, { ...input,
      entries: changeLast({ expectedKeys: keys.slice(1, 6) }) })).toThrow(problem === 'next' ? /Y 轴.*后键/ : /Y 轴.*锁点或非线性/);
  }
  editor.open('/tmp/open-flight.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds(layers.slice(0, 2), layers[0]!);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const command = (preview: boolean, rows = entries) => run({ name: 'layer.keyframe', shotId: IDS.shot,
      session: state.data.session, expectedRevision: editor.getSnapshot()!.revision, layerId: layers[0],
      edit: { kind: 'retime-position-group', preview, ...input, entries: rows } });
    expect(selectionStore.getSelectedLayerIds()).toEqual(layers.slice(0, 2));
    expect(command(false, changeLast({ offsetFrames: 1 })).ok).toBe(false);
    expect(command(false, invalid).ok).toBe(false);
    expect(command(true).ok).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    expect(selectionStore.getSelectedLayerIds()).toEqual(layers.slice(0, 2));
    expect(command(false).ok).toBe(true);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    expect(selectionStore.getSelectedLayerIds()).toEqual(layers.slice(0, 2));
  } finally { editor.clear(); }
});
