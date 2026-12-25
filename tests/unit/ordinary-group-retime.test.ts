// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, frameTimeMs, evaluateShotAtTime, type Project } from '../../src/domain';
import { inspectOrdinarySoundGroup, planOrdinaryPositionGroupRetime } from '../../src/domain/ordinary-layer-performance';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { sampleAttachedParticles } from '../../src/domain/particle-attachment';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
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
  const sound = project.shots[0]!.audioClips[0]!;
  const chosenAnchor = entries[0]!.expectedKeys[1]!;
  const withSound = planOrdinaryPositionGroupRetime(project, IDS.shot, { ...input,
    soundGroup: { eventMapping: 'selected-key', anchor: { layerId: entries[0]!.layerId, property: entries[0]!.property,
      timeMs: chosenAnchor.timeMs }, clips: [{ expected: sound, mode: 'follow' }], markers: [] } });
  const mapped = plan.entries[0]!.keys[1]!.timeMs;
  expect(withSound.entries).toEqual(plan.entries);
  expect(withSound.soundGroup?.eventMapping).toEqual({ beforeMs: chosenAnchor.timeMs, afterMs: mapped });
  const occurrenceShot = editorialClock(withSound.project).spans[1]!.shot;
  expect(occurrenceShot.audioClips[0]).toEqual({ ...sound, startMs: sound.startMs + mapped - chosenAnchor.timeMs,
    endMs: sound.endMs + mapped - chosenAnchor.timeMs });
  expect(occurrenceShot.layers.find(row => row.id === layers[2])).toEqual(project.shots[0]!.layers.find(row => row.id === layers[2]));
  expect(withSound.project.shots).toEqual(project.shots);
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

it('moves selected occurrence X/Y and exact sound once when explicitly selected and marker-followed', async () => {
  const source = fixture();
  const shot = source.shots[0]!;
  const clip = { ...shot.audioClips[0]!, startMs: 713, endMs: 963, offsetMs: 0, syncPointSourceMs: 120 };
  const sameName = { ...clip, id: randomUUID() };
  const mark = { id: randomUUID(), name: '击中', timeMs: 958 };
  const cue = { id: randomUUID(), name: '击中声', driver: { kind: 'marker' as const, id: mark.id },
    lastDriverMs: mark.timeMs, layerIds: [], eventIds: [], audioClipIds: [clip.id],
    audioSyncOffsets: [{ clipId: clip.id, offsetMs: -125 }] };
  const p = ProjectSchema.parse({ ...source, shots: [{ ...shot, audioClips: [clip, sameName], timelineMarkers: [mark], effectCues: [cue],
    layers: shot.layers.map(layer => layer.id !== layers[0] ? layer : { ...layer,
      shotMotion: { tracks: [layer.shotMotion!.tracks[0]!, { ...layer.shotMotion!.tracks[0]!, property: 'transform.offsetY' }] } }) }] });
  const keys = nativeKeys(p, layers[0]!).slice(1, 4);
  const entries = [property, 'transform.offsetY' as const].map(property => ({ layerId: layers[0]!, property,
    expectedKeys: keys, offsetFrames: -2 }));
  const input = { sequenceId, occurrenceId: secondOccurrence, startMs: frameTimeMs(2), endMs: 1200, entries,
    soundGroup: { anchor: { layerId: layers[0]!, property, timeMs: keys[1]!.timeMs },
      clips: [{ expected: clip, mode: 'follow' as const }], markers: [mark] } };
  const planned = planOrdinaryPositionGroupRetime(p, IDS.shot, input);
  const [a, b] = editorialClock(planned.project).spans;
  const delta = frameTimeMs(6) - frameTimeMs(8);
  expect(planned.project.shots).toEqual(p.shots);
  expect(a!.shot).toEqual(p.shots[0]);
  expect(b!.shot.audioClips).toEqual([{ ...clip, startMs: clip.startMs + delta, endMs: clip.endMs + delta }, sameName]);
  expect(b!.startMs + b!.shot.timelineMarkers![0]!.timeMs).toBe(3875);
  expect(b!.startMs + b!.shot.audioClips[0]!.startMs + 120).toBe(3750);
  expect(b!.shot.timelineMarkers).toEqual([{ ...mark, timeMs: mark.timeMs + delta }]);
  expect(b!.shot.effectCues![0]!.lastDriverMs).toBe(mark.timeMs + delta);
  expect(b!.shot.layers.find(row => row.id === layers[2])).toEqual(p.shots[0]!.layers.find(row => row.id === layers[2]));
  const fixedPlan = planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input, soundGroup: { ...input.soundGroup,
    clips: [{ expected: clip, mode: 'fixed' }] } });
  const fixedShot = editorialClock(fixedPlan.project).spans[1]!.shot;
  expect(fixedShot.audioClips).toEqual(p.shots[0]!.audioClips);
  expect(fixedShot.effectCues![0]!.lockedAudioClipIds).toEqual([clip.id]);
  const markerOnly = planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input, soundGroup: { ...input.soundGroup, clips: [] } });
  expect(editorialClock(markerOnly.project).spans[1]!.shot.audioClips).toEqual(b!.shot.audioClips);
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input, soundGroup: { ...input.soundGroup,
    markers: [] } })).toThrow(/关联|接点/);
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input, soundGroup: { ...input.soundGroup,
    clips: [{ expected: { ...clip, startMs: clip.startMs + 1 }, mode: 'follow' }] } })).toThrow(/变化/);
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input,
    protectedRanges: [{ startMs: clip.startMs - 30, endMs: clip.startMs + 1 }] })).toThrow(/保护/);

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editor.open('/tmp/sound-group.pandastage', p);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([layers[0]!], layers[0]!);
  const selected = [...entries.flatMap(row => row.expectedKeys.map(key => ({
    kind: 'property-key' as const, target: { kind: 'layer' as const, layerId: row.layerId },
    layerId: row.layerId, property: row.property, timeMs: key.timeMs,
  }))), { kind: 'clip' as const, clipKind: 'sfx' as const, clipId: clip.id }];
  selectionStore.selectTimeItems(selected);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const onDraft = vi.fn();
  const change = async (el: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
    if (el instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const command = (preview: boolean) => run({ name: 'layer.keyframe', shotId: IDS.shot, layerId: layers[0],
      session: state.data.session, expectedRevision: editor.getSnapshot()!.revision,
      edit: { kind: 'retime-position-group', preview, ...input } });
    const probe = command(true);
    expect(probe.ok).toBe(true);
    if (probe.ok) expect(probe.data.soundGroup).toMatchObject({ clips: [{ id: clip.id, markerFollow: true, explicit: true }] });
    expect(editor.getSnapshot()!.project).toEqual(p);
    expect(command(false).ok).toBe(true);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editorialClock(editor.getSnapshot()!.project).spans[1]!.shot.audioClips).toEqual(b!.shot.audioClips);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(p);
    selectionStore.selectTimeItems(selected);
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot: p.shots[0]!, layerId: layers[0]!, selected, onDraft,
    })));
    await change(host.querySelector<HTMLSelectElement>('select')!, sequenceId + ':' + secondOccurrence);
    const markerLabel = [...host.querySelectorAll('label')].find(row => row.textContent?.includes(mark.name))!;
    await act(async () => markerLabel.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'none');
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-sound-anchor]')!, layers[0] + ':' + property + ':' + keys[1]!.timeMs);
    const offset = [...host.querySelectorAll('label')].find(row => row.textContent === '移动（帧）')!;
    await change(offset.querySelector<HTMLInputElement>('input')!, '-2');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.textContent).not.toContain('请明确');
    expect(onDraft.mock.lastCall?.[0]?.project.shots[0]?.audioClips).toEqual(b!.shot.audioClips);
    expect(editor.getSnapshot()!.project).toEqual(p);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    expect(editorialClock(editor.getSnapshot()!.project).spans[1]!.shot.audioClips).toEqual(b!.shot.audioClips);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(p);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('maps a selected native event through a mixed retime while preserving the sound source and shifted marker', async () => {
  const source = fixture();
  const shot = source.shots[0]!;
  const clip = { ...shot.audioClips[0]!, startMs: 500, endMs: 750, offsetMs: 25, syncPointSourceMs: 145 };
  const sameName = { ...clip, id: randomUUID() };
  const marker = { id: randomUUID(), name: '击中', timeMs: 745 };
  const cue = { id: randomUUID(), name: '击中声', driver: { kind: 'marker' as const, id: marker.id },
    lastDriverMs: marker.timeMs, layerIds: [], eventIds: [], audioClipIds: [clip.id],
    audioSyncOffsets: [{ clipId: clip.id, offsetMs: -125 }] };
  const p = ProjectSchema.parse({ ...source, shots: [{ ...shot, audioClips: [clip, sameName], timelineMarkers: [marker], effectCues: [cue],
    layers: shot.layers.map(layer => layer.id !== layers[0] ? layer : { ...layer,
      shotMotion: { tracks: [layer.shotMotion!.tracks[0]!, { ...layer.shotMotion!.tracks[0]!, property: 'transform.offsetY' }] } }) }] });
  const keys = nativeKeys(p, layers[0]!).slice(1, 4);
  const entries = [property, 'transform.offsetY' as const].map(property => ({ layerId: layers[0]!, property,
    expectedKeys: keys, offsetFrames: 2, frames: 16 }));
  const input = { sequenceId, occurrenceId: secondOccurrence, startMs: frameTimeMs(3), endMs: 1400, entries,
    soundGroup: { eventMapping: 'selected-key' as const, anchor: { layerId: layers[0]!, property, timeMs: keys[1]!.timeMs },
      clips: [{ expected: clip, mode: 'follow' as const }], markers: [marker] } };
  const result = planOrdinaryPositionGroupRetime(p, IDS.shot, input);
  const delta = frameTimeMs(14) - frameTimeMs(8);
  expect(result.entries.map(row => row.keys.map(key => key.timeMs))).toEqual([['6','14','22'], ['6','14','22']].map(row => row.map(frame => frameTimeMs(Number(frame)))));
  expect(result.soundGroup).toMatchObject({ deltaMs: delta, eventMapping: { beforeMs: frameTimeMs(8), afterMs: frameTimeMs(14) } });
  const [a, b] = editorialClock(result.project).spans;
  expect(a!.shot).toEqual(p.shots[0]);
  expect(b!.shot.audioClips).toEqual([{ ...clip, startMs: clip.startMs + delta, endMs: clip.endMs + delta }, sameName]);
  expect(b!.shot.timelineMarkers).toEqual([{ ...marker, timeMs: marker.timeMs + delta }]);
  expect(b!.shot.audioClips[0]!.startMs + clip.syncPointSourceMs! - clip.offsetMs - b!.shot.timelineMarkers![0]!.timeMs).toBe(-125);
  expect(b!.shot.layers.find(row => row.id === layers[2])).toEqual(p.shots[0]!.layers.find(row => row.id === layers[2]));
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input, soundGroup: { ...input.soundGroup, eventMapping: undefined } })).toThrow(/映射/);
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input, entries: [entries[0]!, { ...entries[1]!, frames: 18 }] })).toThrow();
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input, startMs: 0, protectedRanges: [{ startMs: 800, endMs: 850 }] })).toThrow(/保护/);
  const unchangedAnchor = planOrdinaryPositionGroupRetime(p, IDS.shot, { ...input,
    entries: entries.map(row => ({ ...row, offsetFrames: 0 })),
    soundGroup: { ...input.soundGroup, anchor: { ...input.soundGroup.anchor, timeMs: keys[0]!.timeMs } } });
  expect(unchangedAnchor.soundGroup?.deltaMs).toBe(0);
  expect(editorialClock(unchangedAnchor.project).spans[1]!.shot.audioClips).toEqual(p.shots[0]!.audioClips);

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editor.open('/tmp/sound-scale.pandastage', p);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([layers[0]!], layers[0]!);
  const selected = [...entries.flatMap(row => row.expectedKeys.map(key => ({
    kind: 'property-key' as const, target: { kind: 'layer' as const, layerId: row.layerId },
    layerId: row.layerId, property: row.property, timeMs: key.timeMs,
  }))), { kind: 'clip' as const, clipKind: 'sfx' as const, clipId: clip.id }];
  selectionStore.selectTimeItems(selected);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const onDraft = vi.fn();
  const change = async (el: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
    if (el instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const command = (preview: boolean) => run({ name: 'layer.keyframe', shotId: IDS.shot, layerId: layers[0],
      session: state.data.session, expectedRevision: editor.getSnapshot()!.revision,
      edit: { kind: 'retime-position-group', preview, ...input } });
    const probe = command(true);
    expect(probe.ok).toBe(true);
    if (probe.ok) expect(probe.data.soundGroup).toMatchObject({ eventMapping: { beforeMs: frameTimeMs(8), afterMs: frameTimeMs(14) } });
    expect(editor.getSnapshot()!.project).toEqual(p);
    expect(command(false).ok).toBe(true);
    expect(editorialClock(editor.getSnapshot()!.project).spans[1]!.shot.audioClips).toEqual(b!.shot.audioClips);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(p);
    selectionStore.selectTimeItems(selected);
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot: p.shots[0]!, layerId: layers[0]!, selected, onDraft,
    })));
    await change(host.querySelector<HTMLSelectElement>('select')!, sequenceId + ':' + secondOccurrence);
    const markerLabel = [...host.querySelectorAll('label')].find(row => row.textContent?.includes(marker.name))!;
    await act(async () => markerLabel.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'none');
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-sound-anchor]')!, layers[0] + ':' + property + ':' + keys[1]!.timeMs);
    const duration = [...host.querySelectorAll('label')].find(row => row.textContent === '新时长（0 保持）')!;
    await change(duration.querySelector<HTMLInputElement>('input')!, '16');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(onDraft.mock.lastCall?.[0]?.project.shots[0]?.audioClips).toEqual(b!.shot.audioClips);
    expect(host.textContent).toContain('拟音保持原速');
    expect(editor.getSnapshot()!.project).toEqual(p);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    expect(editorialClock(editor.getSnapshot()!.project).spans[1]!.shot.audioClips).toEqual(b!.shot.audioClips);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(p);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('authorizes marker-driven layer with two open-flight spores and bound sound without double-moving or silent drift', async () => {
  const source = fixture();
  const shot = source.shots[0]!;
  const image = shot.layers.find(row => row.id === layers[0])!;
  const sackId = randomUUID();
  const audioAssetId = shot.audioClips[0]!.assetId;
  const boundClip = { id: randomUUID(), assetId: audioAssetId, name: '麻袋落门板', role: 'sfx' as const,
    startMs: 838, endMs: 1258, offsetMs: 0, volume: 1, syncPointSourceMs: 120 };
  const mutedBoundClip = { ...boundClip, id: randomUUID(), name: '静音补声', startMs: 860, endMs: 1200, muted: true, syncPointSourceMs: 98 };
  const independentClip = { id: randomUUID(), assetId: audioAssetId, name: '摔', role: 'sfx' as const,
    startMs: 708, endMs: 1357, offsetMs: 0, volume: 1 };
  const mark = { id: randomUUID(), name: '麻袋落地', timeMs: 958 };
  const cue = { id: randomUUID(), name: '麻袋落地关联', driver: { kind: 'marker' as const, id: mark.id },
    lastDriverMs: mark.timeMs, layerIds: [sackId], eventIds: [], audioClipIds: [boundClip.id, mutedBoundClip.id],
    audioSyncOffsets: [{ clipId: boundClip.id, offsetMs: 0 }, { clipId: mutedBoundClip.id, offsetMs: 0 }] };
  const openTrack = (layerId: string, prop: 'transform.offsetX' | 'transform.offsetY', times: number[], values: number[]) => ({
    target: { kind: 'layer' as const, layerId }, property: prop,
    keys: times.map((timeMs, i) => ({ timeMs, value: values[i]!, interpolationToNext: 'linear' as const })),
  });
  const sackLayer = { ...image, id: sackId, name: '麻袋', zIndex: 9, shotMotion: { tracks: [
    openTrack(sackId, 'transform.offsetX', [0, 250, 583, 833, 1167], [0, 21, 341, 372, 378]),
    openTrack(sackId, 'transform.offsetY', [0, 250, 583, 833, 1167], [0, -147, -53, 76, 84]),
  ] } };
  const sporeTimes = [
    [0, 375, 708, 1042, 1208, 1542],
    [0, 458, 792, 1125, 1292, 1667],
    [0, 542, 875, 1208, 1375, 1792],
  ];
  const layerSet = new Set<string>(layers);
  const p = ProjectSchema.parse({ ...source, shots: [{ ...shot, durationMs: 3208,
    audioClips: [boundClip, mutedBoundClip, independentClip], timelineMarkers: [mark], effectCues: [cue],
    layers: [...shot.layers.filter(row => !layerSet.has(row.id)), sackLayer, ...layers.map((id, index) => ({
      ...image, id, name: '孢子' + (index + 1), zIndex: 10 + index, shotMotion: { tracks: [
        openTrack(id, 'transform.offsetX', sporeTimes[index]!, [0, 0, 186, 312, 377, 452 + index * 87]),
        openTrack(id, 'transform.offsetY', sporeTimes[index]!, [0, 0, -118, 44, -29, 70 + index * 18]),
      ] },
    }))] }] });
  const sporeEntries = (offsetFrames: number, frames?: number) => layers.slice(0, 2).flatMap(layerId =>
    (['transform.offsetX', 'transform.offsetY'] as const).map(prop => {
      const keys = p.shots[0]!.layers.find(row => row.id === layerId)!.shotMotion!.tracks
        .find(row => row.property === prop)!.keys.slice(1);
      return { layerId, property: prop, expectedKeys: keys, offsetFrames, ...(frames !== undefined ? { frames } : {}) };
    }));
  const baseInput = { sequenceId, occurrenceId: secondOccurrence, startMs: 0, endMs: 2000, entries: sporeEntries(-2),
    soundGroup: { anchor: { layerId: layers[0]!, property, timeMs: 708 },
      clips: [{ expected: boundClip, mode: 'follow' as const }, { expected: mutedBoundClip, mode: 'follow' as const }],
      markers: [mark] } };

  // Unauthorized marker-driven layer must never move silently and must name the conflict & next step.
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, baseInput)).toThrow(/麻袋.*授权|授权.*麻袋/);
  // Selecting only the bound sound without its marker explains the bound marker/layer conflict.
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...baseInput,
    soundGroup: { ...baseInput.soundGroup, markers: [], clips: [{ expected: boundClip, mode: 'follow' }] } })).toThrow(/麻袋落地|关联/);

  // Explicit authorization moves marker, sounds, authorized sack, and both spores X/Y ONCE in 2nd occurrence only.
  const authorizedInput = { ...baseInput, soundGroup: { ...baseInput.soundGroup, authorizedLayerIds: [sackId] } };
  const planned = planOrdinaryPositionGroupRetime(p, IDS.shot, authorizedInput);
  const [occ1, occ2] = editorialClock(planned.project).spans;
  expect(planned.project.shots).toEqual(p.shots);
  expect(occ1!.shot).toEqual(p.shots[0]);
  expect(occ2!.shot.timelineMarkers).toEqual([{ ...mark, timeMs: 875 }]);
  expect(occ2!.shot.audioClips.find(row => row.id === boundClip.id)).toEqual({ ...boundClip, startMs: 755, endMs: 1175 });
  expect(occ2!.shot.audioClips.find(row => row.id === mutedBoundClip.id)).toEqual({ ...mutedBoundClip, startMs: 777, endMs: 1117, muted: true });
  expect(occ2!.shot.audioClips.find(row => row.id === independentClip.id)).toEqual(independentClip);
  expect(occ2!.startMs + occ2!.shot.audioClips.find(row => row.id === boundClip.id)!.startMs + 120).toBe(3875);
  expect(occ2!.shot.layers.find(row => row.id === sackId)!.shotMotion!.tracks.map(t => t.keys.map(k => k.timeMs)))
    .toEqual([[0, 167, 500, 750, 1083], [0, 167, 500, 750, 1083]]);
  expect(occ2!.shot.layers.find(row => row.id === layers[0])!.shotMotion!.tracks.map(t => t.keys.map(k => k.timeMs)))
    .toEqual([[0, 292, 625, 958, 1125, 1458], [0, 292, 625, 958, 1125, 1458]]);
  expect(occ2!.shot.layers.find(row => row.id === layers[1])!.shotMotion!.tracks.map(t => t.keys.map(k => k.timeMs)))
    .toEqual([[0, 375, 708, 1042, 1208, 1583], [0, 375, 708, 1042, 1208, 1583]]);
  expect(occ2!.shot.layers.find(row => row.id === layers[2])).toEqual(p.shots[0]!.layers.find(row => row.id === layers[2]));
  expect(planned.soundGroup?.layers).toEqual([expect.objectContaining({ id: sackId, name: '麻袋', authorized: true, mode: 'follow', beforeMs: 250, afterMs: 167 })]);

  // Early-3f take (impact 3833 ms) moves -83 ms to 3750 ms while preserving 120 ms pre-roll.
  const origTakeId = randomUUID(), earlyTakeId = randomUUID();
  const earlyClip = { ...boundClip, startMs: 713, endMs: 1133 };
  const earlyShot = { ...p.shots[0]!, audioClips: p.shots[0]!.audioClips.map(row => row.id === boundClip.id ? earlyClip : row) };
  const earlyProject = ProjectSchema.parse({ ...p,
    shotTakes: [{ shotId: IDS.shot, activeId: origTakeId, takes: [
      { id: origTakeId, name: '原版', overrides: [] },
      { id: earlyTakeId, name: '提前3帧', overrides: shotTakeOverrides(p.shots[0]!, earlyShot) },
    ] }],
    editorialSequences: [{ ...p.editorialSequences![0]!, occurrences: p.editorialSequences![0]!.occurrences.map(occ =>
      occ.id === secondOccurrence ? { ...occ, takeId: earlyTakeId } : occ) }],
  });
  const earlyPlanned = planOrdinaryPositionGroupRetime(earlyProject, IDS.shot, { ...authorizedInput,
    soundGroup: { ...authorizedInput.soundGroup, clips: [{ expected: earlyClip, mode: 'follow' }, { expected: mutedBoundClip, mode: 'follow' }] } });
  const earlyOcc2 = editorialClock(earlyPlanned.project).spans[1]!;
  expect(earlyOcc2.shot.audioClips.find(row => row.id === boundClip.id)).toEqual({ ...earlyClip, startMs: 630, endMs: 1050 });
  expect(earlyOcc2.startMs + earlyOcc2.shot.audioClips.find(row => row.id === boundClip.id)!.startMs + 120).toBe(3750);

  // Scaling maps once via selected key (708 -> 667 ms, -41 ms) and keeps muted clip muted.
  const scaled = planOrdinaryPositionGroupRetime(p, IDS.shot, { ...authorizedInput,
    entries: sporeEntries(0, 24),
    soundGroup: { ...authorizedInput.soundGroup, eventMapping: 'selected-key' } });
  const scaledOcc2 = editorialClock(scaled.project).spans[1]!;
  expect(scaled.soundGroup?.eventMapping).toEqual({ beforeMs: 708, afterMs: 667 });
  expect(scaledOcc2.shot.timelineMarkers).toEqual([{ ...mark, timeMs: 917 }]);
  expect(scaledOcc2.shot.audioClips.find(row => row.id === boundClip.id)).toEqual({ ...boundClip, startMs: 797, endMs: 1217 });
  expect(scaledOcc2.shot.audioClips.find(row => row.id === mutedBoundClip.id)).toEqual({ ...mutedBoundClip, startMs: 819, endMs: 1159, muted: true });
  expect(scaledOcc2.shot.layers.find(row => row.id === sackId)!.shotMotion!.tracks[0]!.keys.map(k => k.timeMs))
    .toEqual([0, 208, 542, 792, 1125]);

  // Independent SFX path remains intact.
  const indep = planOrdinaryPositionGroupRetime(p, IDS.shot, { sequenceId, occurrenceId: secondOccurrence, startMs: 0, endMs: 2000,
    entries: sporeEntries(-2), soundGroup: { anchor: { layerId: layers[0]!, property, timeMs: 708 },
      clips: [{ expected: independentClip, mode: 'follow' }], markers: [] } });
  expect(editorialClock(indep.project).spans[1]!.shot.audioClips.find(row => row.id === independentClip.id)?.startMs).toBe(625);

  // Conflict cases: locked layer, non-unique cues, protected range hitting sack.
  const lockedSack = ProjectSchema.parse({ ...p, shots: [{ ...p.shots[0]!,
    layers: p.shots[0]!.layers.map(row => row.id === sackId ? { ...row, locked: true } : row) }] });
  expect(() => planOrdinaryPositionGroupRetime(lockedSack, IDS.shot, authorizedInput)).toThrow(/麻袋.*锁定/);
  const duplicateCue = ProjectSchema.parse({ ...p, shots: [{ ...p.shots[0]!,
    effectCues: [cue, { ...cue, id: randomUUID(), name: '第二条关联', layerIds: [], audioClipIds: [independentClip.id], audioSyncOffsets: undefined }] }] });
  expect(() => planOrdinaryPositionGroupRetime(duplicateCue, IDS.shot, authorizedInput)).toThrow(/麻袋落地.*唯一|不唯一/);
  expect(() => planOrdinaryPositionGroupRetime(p, IDS.shot, { ...authorizedInput,
    protectedRanges: [{ startMs: 150, endMs: 200 }] })).toThrow(/麻袋.*保护|保护/);

  // Desktop automation & UI preview -> adopt -> undo in one transaction.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editor.open('/tmp/sack-group.pandastage', p);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([layers[0]!, layers[1]!], layers[0]!);
  const selected = [...sporeEntries(-2).flatMap(row => row.expectedKeys.map(key => ({
    kind: 'property-key' as const, target: { kind: 'layer' as const, layerId: row.layerId },
    layerId: row.layerId, property: row.property, timeMs: key.timeMs,
  }))), { kind: 'clip' as const, clipKind: 'sfx' as const, clipId: boundClip.id }];
  selectionStore.selectTimeItems(selected);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const onDraft = vi.fn();
  const change = async (el: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
    if (el instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const call = (preview: boolean, extra: object = authorizedInput) => run({ name: 'layer.keyframe', shotId: IDS.shot, layerId: layers[0],
      session: state.data.session, expectedRevision: editor.getSnapshot()!.revision,
      edit: { kind: 'retime-position-group', preview, ...extra } });
    expect(call(true, baseInput).ok).toBe(false);
    expect(editor.getSnapshot()!.project).toEqual(p);
    const probe = call(true);
    expect(probe.ok).toBe(true);
    if (probe.ok) expect(probe.data.soundGroup).toMatchObject({ layers: [{ id: sackId, authorized: true }] });
    expect(editor.getSnapshot()!.project).toEqual(p);
    expect(call(false).ok).toBe(true);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(p);

    selectionStore.selectTimeItems(selected);
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot: p.shots[0]!, layerId: layers[0]!, selected, onDraft,
    })));
    await change(host.querySelector<HTMLSelectElement>('select')!, sequenceId + ':' + secondOccurrence);
    const markerLabel = [...host.querySelectorAll('label')].find(row => row.textContent?.includes(mark.name))!;
    await act(async () => markerLabel.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    expect(host.textContent).toContain('需额外授权');
    expect(host.textContent).toContain('麻袋');
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'none');
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-sound-anchor]')!, layers[0] + ':' + property + ':708');
    const offset = [...host.querySelectorAll('label')].find(row => row.textContent === '移动（帧）')!;
    await change(offset.querySelector<HTMLInputElement>('input')!, '-2');
    // Preview before authorizing sack fails cleanly without writing.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.querySelector('[role=alert]')?.textContent).toContain('麻袋');
    expect(editor.getSnapshot()!.project).toEqual(p);
    // Explicitly authorize sack, then preview -> adopt -> undo.
    const authLabel = [...host.querySelectorAll('label')].find(row => row.textContent?.includes('需额外授权') && row.textContent?.includes('麻袋'))!;
    await act(async () => authLabel.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(host.textContent).toContain('已授权跟随');
    expect(editor.getSnapshot()!.project).toEqual(p);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    expect(editorialClock(editor.getSnapshot()!.project).spans[1]!.shot.layers.find(row => row.id === sackId)!
      .shotMotion!.tracks[0]!.keys.map(k => k.timeMs)).toEqual([0, 167, 500, 750, 1083]);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(p);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

function makeSackShotFixture(options: {
  sackX?: number[];
  sackY?: number[];
  firstInterpolation?: 'linear' | 'step';
  sackStartTimeMs?: number;
  sackAsAnimation?: boolean;
} = {}) {
  const source = fixture();
  const shot = source.shots[0]!;
  const image = shot.layers.find(row => row.id === layers[0])!;
  const sackId = randomUUID();
  const audioAssetId = shot.audioClips[0]!.assetId;
  const boundClip = { id: randomUUID(), assetId: audioAssetId, name: '麻袋落门板', role: 'sfx' as const,
    startMs: 838, endMs: 1258, offsetMs: 0, volume: 1, syncPointSourceMs: 120 };
  const mark = { id: randomUUID(), name: '麻袋落地', timeMs: 958 };
  const cue = { id: randomUUID(), name: '麻袋落地关联', driver: { kind: 'marker' as const, id: mark.id },
    lastDriverMs: mark.timeMs, layerIds: [sackId], eventIds: [], audioClipIds: [boundClip.id],
    audioSyncOffsets: [{ clipId: boundClip.id, offsetMs: 0 }] };
  const openTrack = (
    layerId: string,
    prop: 'transform.offsetX' | 'transform.offsetY',
    times: number[],
    values: number[],
    firstInterpolation: 'linear' | 'step' = 'linear',
  ) => ({
    target: { kind: 'layer' as const, layerId }, property: prop,
    keys: times.map((timeMs, i) => ({
      timeMs, value: values[i]!, interpolationToNext: i === 0 ? firstInterpolation : ('linear' as const),
    })),
  });
  const sackTimes = [0, 375, 583, 833, 1167];
  const sackX = options.sackX ?? [0, 21, 341, 372, 378];
  const sackY = options.sackY ?? [0, -147, -53, 76, 84];
  const videoAssetId = options.sackAsAnimation ? randomUUID() : undefined;
  const sackLayer = {
    ...image,
    id: sackId,
    name: '麻袋',
    zIndex: 9,
    ...(options.sackStartTimeMs !== undefined ? { startTimeMs: options.sackStartTimeMs } : {}),
    ...(videoAssetId ? { source: { kind: 'video' as const, assetId: videoAssetId, playbackMode: 'loop' as const } } : {}),
    ...(options.sackAsAnimation ? { shotMotion: undefined } : {
      shotMotion: { tracks: [
        openTrack(sackId, 'transform.offsetX', sackTimes, sackX, options.firstInterpolation ?? 'linear'),
        openTrack(sackId, 'transform.offsetY', sackTimes, sackY, options.firstInterpolation ?? 'linear'),
      ] },
    }),
  };
  const sporeTimes = [
    [0, 375, 708, 1042, 1208, 1542],
    [0, 458, 792, 1125, 1292, 1667],
    [0, 542, 875, 1208, 1375, 1792],
  ];
  const layerSet = new Set<string>(layers);
  const assets = videoAssetId
    ? [...source.assets, {
      id: videoAssetId, kind: 'video' as const, name: '麻袋视频',
      relativePath: 'assets/sack.mp4', mimeType: 'video/mp4', sha256: 'b'.repeat(64),
      width: 120, height: 120, durationMs: 1000,
      videoTiming: { codec: 'h264' as const, timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 24, presentationTicks: [0, 1], hasAudio: false },
    }]
    : source.assets;
  const project = ProjectSchema.parse({ ...source, assets, shots: [{ ...shot, durationMs: 3208,
    audioClips: [boundClip], timelineMarkers: [mark], effectCues: [cue],
    layers: [...shot.layers.filter(row => !layerSet.has(row.id)), sackLayer, ...layers.map((id, index) => ({
      ...image, id, name: '孢子' + (index + 1), zIndex: 10 + index, shotMotion: { tracks: [
        openTrack(id, 'transform.offsetX', sporeTimes[index]!, [0, 0, 186, 312, 377, 452 + index * 87]),
        openTrack(id, 'transform.offsetY', sporeTimes[index]!, [0, 0, -118, 44, -29, 70 + index * 18]),
      ] },
    }))] }] });
  const makeEntries = (offsetFrames: number, frames?: number) => layers.slice(0, 2).flatMap(layerId =>
    (['transform.offsetX', 'transform.offsetY'] as const).map(prop => ({
      layerId, property: prop,
      expectedKeys: project.shots[0]!.layers.find(row => row.id === layerId)!.shotMotion!.tracks
        .find(row => row.property === prop)!.keys.slice(1),
      offsetFrames,
      ...(frames !== undefined ? { frames } : {}),
    })));
  const makeInput = (opts: { startMs: number; endMs: number; offsetFrames: number; frames?: number; protectedRanges?: { startMs: number; endMs: number }[] }) => ({
    sequenceId, occurrenceId: secondOccurrence,
    startMs: opts.startMs, endMs: opts.endMs,
    entries: makeEntries(opts.offsetFrames, opts.frames),
    soundGroup: {
      ...(opts.frames !== undefined && { eventMapping: 'selected-key' as const }),
      anchor: { layerId: layers[0]!, property, timeMs: 708 },
      clips: [{ expected: boundClip, mode: 'follow' as const }],
      markers: [mark],
      authorizedLayerIds: [sackId],
    },
    ...(opts.protectedRanges && { protectedRanges: opts.protectedRanges }),
  });
  return { project, sackId, boundClip, mark, cue, makeInput };
}

it('rejects cue-driven layer interpolation and playback timing changing protected or unauthorized ranges while allowing static holds', () => {
  // Moving segment 0:0 -> 375:21 changes interpolated values inside [125, 200) and [0, 292).
  const moving = makeSackShotFixture();
  const protectedInput = moving.makeInput({ startMs: 0, endMs: 2000, offsetFrames: -2, protectedRanges: [{ startMs: 125, endMs: 200 }] });
  const narrowedInput = moving.makeInput({ startMs: 292, endMs: 1800, offsetFrames: -2 });
  const delayProtectedInput = moving.makeInput({ startMs: 0, endMs: 2000, offsetFrames: 2, protectedRanges: [{ startMs: 125, endMs: 200 }] });
  const delayNarrowedInput = moving.makeInput({ startMs: 375, endMs: 2000, offsetFrames: 2 });
  const scaleProtectedInput = moving.makeInput({ startMs: 0, endMs: 2000, offsetFrames: 0, frames: 24, protectedRanges: [{ startMs: 125, endMs: 200 }] });
  const scaleNarrowedInput = moving.makeInput({ startMs: 333, endMs: 2000, offsetFrames: 0, frames: 24 });

  // Advance, delay, and scale must all reject protected-range & out-of-authorization interpolation changes.
  expect(() => planOrdinaryPositionGroupRetime(moving.project, IDS.shot, protectedInput)).toThrow(/麻袋.*0–1167ms.*125–200ms/);
  expect(() => planOrdinaryPositionGroupRetime(moving.project, IDS.shot, narrowedInput)).toThrow(/麻袋.*0–1167ms.*292–1800ms/);
  expect(() => planOrdinaryPositionGroupRetime(moving.project, IDS.shot, delayProtectedInput)).toThrow(/麻袋.*0–1250ms.*125–200ms/);
  expect(() => planOrdinaryPositionGroupRetime(moving.project, IDS.shot, delayNarrowedInput)).toThrow(/麻袋.*0–1250ms.*375–2000ms/);
  expect(() => planOrdinaryPositionGroupRetime(moving.project, IDS.shot, scaleProtectedInput)).toThrow(/麻袋.*0–1167ms.*125–200ms/);
  expect(() => planOrdinaryPositionGroupRetime(moving.project, IDS.shot, scaleNarrowedInput)).toThrow(/麻袋.*0–1167ms.*333–2000ms/);

  // Time-varying video layer whose startTimeMs shifts affects playback frames after max(beforeStart, afterStart).
  const animTiming = makeSackShotFixture({ sackStartTimeMs: 417, sackAsAnimation: true });
  expect(() => planOrdinaryPositionGroupRetime(animTiming.project, IDS.shot,
    animTiming.makeInput({ startMs: 0, endMs: 2000, offsetFrames: -2, protectedRanges: [{ startMs: 1750, endMs: 1850 }] })))
    .toThrow(/麻袋.*333–3208ms.*1750–1850ms/);
  expect(() => planOrdinaryPositionGroupRetime(animTiming.project, IDS.shot,
    animTiming.makeInput({ startMs: 0, endMs: 2000, offsetFrames: -2 })))
    .toThrow(/麻袋.*333–3208ms.*0–2000ms/);

  // Desktop automation preview and direct adopt must both reject and leave project + history untouched.
  editor.open('/tmp/sack-protect.pandastage', moving.project);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    for (const input of [protectedInput, narrowedInput]) {
      for (const preview of [true, false]) {
        const res = run({ name: 'layer.keyframe', shotId: IDS.shot, layerId: layers[0],
          session: state.data.session, expectedRevision: editor.getSnapshot()!.revision,
          edit: { kind: 'retime-position-group', preview, ...input } });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.message).toMatch(/麻袋.*0–1167ms/);
        expect(editor.getSnapshot()!.project).toEqual(moving.project);
        expect(editor.history.getSnapshot().undoCount).toBe(0);
      }
    }
  } finally { editor.clear(); }

  // Conflict-free -2 frames persists cleanly across serialized save/reopen round-trip.
  const okPlan = planOrdinaryPositionGroupRetime(moving.project, IDS.shot,
    moving.makeInput({ startMs: 0, endMs: 2000, offsetFrames: -2 }));
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(okPlan.project)));
  const [occ1, occ2] = editorialClock(reopened).spans;
  expect(occ1!.shot).toEqual(moving.project.shots[0]);
  expect(occ2!.shot.timelineMarkers).toEqual([{ ...moving.mark, timeMs: 875 }]);
  expect(occ2!.shot.audioClips[0]).toEqual({ ...moving.boundClip, startMs: 755, endMs: 1175 });
  expect(occ2!.shot.layers.find(row => row.id === layers[2])).toEqual(moving.project.shots[0]!.layers.find(row => row.id === layers[2]));

  // Static constant-hold prefix (0:0 -> 375:0) does not change [0, 292) and must remain allowed.
  const staticHold = makeSackShotFixture({ sackX: [0, 0, 341, 372, 378], sackY: [0, 0, -53, 76, 84] });
  const staticProtected = planOrdinaryPositionGroupRetime(staticHold.project, IDS.shot,
    staticHold.makeInput({ startMs: 0, endMs: 2000, offsetFrames: -2, protectedRanges: [{ startMs: 125, endMs: 200 }] }));
  expect(editorialClock(staticProtected.project).spans[1]!.shot.timelineMarkers).toEqual([{ ...staticHold.mark, timeMs: 875 }]);
  const staticNarrowed = planOrdinaryPositionGroupRetime(staticHold.project, IDS.shot,
    staticHold.makeInput({ startMs: 292, endMs: 1800, offsetFrames: -2 }));
  expect(editorialClock(staticNarrowed.project).spans[1]!.shot.audioClips[0]).toEqual({ ...staticHold.boundClip, startMs: 755, endMs: 1175 });
  // Delaying static hold also keeps [0, 375) unchanged, so [125, 200) and [375, 2000) remain valid.
  expect(planOrdinaryPositionGroupRetime(staticHold.project, IDS.shot,
    staticHold.makeInput({ startMs: 375, endMs: 2000, offsetFrames: 2, protectedRanges: [{ startMs: 125, endMs: 200 }] }))
    .soundGroup?.markers).toEqual([{ id: staticHold.mark.id, beforeMs: 958, afterMs: 1042 }]);

  // Step-hold prefix (0:0 step -> 375:21) holds 0 on [0, 292) and must also remain allowed.
  const stepHold = makeSackShotFixture({ firstInterpolation: 'step' });
  expect(planOrdinaryPositionGroupRetime(stepHold.project, IDS.shot,
    stepHold.makeInput({ startMs: 292, endMs: 1800, offsetFrames: -2, protectedRanges: [{ startMs: 125, endMs: 200 }] }))
    .soundGroup?.markers).toEqual([{ id: stepHold.mark.id, beforeMs: 958, afterMs: 875 }]);
});

it('allows a resting cue key to cross protected frames without editing a protected key or pose', () => {
  const { project, sackId, makeInput } = makeSackShotFixture({
    sackX: [0, 0, 341, 372, 378], sackY: [0, 0, -53, 76, 84],
  });
  const tracks = project.shots[0]!.layers.find(layer => layer.id === sackId)!.shotMotion!.tracks;
  for (const track of tracks) track.keys.splice(1, 0, { ...track.keys[0]!, timeMs: 250 });
  const move = (offsetFrames: number, startMs: number, endMs: number) =>
    planOrdinaryPositionGroupRetime(project, IDS.shot, makeInput({
      startMs: 0, endMs: 2000, offsetFrames, protectedRanges: [{ startMs, endMs }],
    }));

  // The stationary key crosses F5 (208 ms) moving left, or F7 (292 ms) moving right.
  for (const [offset, start, end, destination] of [[-2, 200, 220, 167], [2, 280, 300, 333]] as const) {
    const shot = editorialClock(move(offset, start, end).project).spans[1]!.shot;
    const moved = shot.layers.find(layer => layer.id === sackId)!.shotMotion!.tracks;
    expect(moved.map(track => track.keys[1]!.timeMs)).toEqual([destination, destination]);
    expect(() => move(offset, 250, 251)).toThrow(/麻袋.*保护/);
    expect(() => move(offset, destination, destination + 1)).toThrow(/麻袋.*保护/);
  }
  tracks[0]!.keys[1]!.value = 10;
  expect(() => move(-2, 200, 220)).toThrow(/麻袋.*相邻插值/);
});

it('deduplicates repeated sound conflicts and clears stale preview errors on selection edits', async () => {
  const { project: p, sackId, boundClip, mark, cue } = makeSackShotFixture();

  // Multi-marker inspection sharing one locked layer deduplicates identical (code, subjectId) conflicts.
  const secondMark = { id: randomUUID(), name: '第二标记', timeMs: 1100 };
  const duplicateLockedShot = {
    ...p.shots[0]!,
    layers: p.shots[0]!.layers.map(row => row.id === sackId ? { ...row, locked: true } : row),
    timelineMarkers: [mark, secondMark],
    effectCues: [cue, { ...cue, id: randomUUID(), name: '第二关联', driver: { kind: 'marker' as const, id: secondMark.id }, audioClipIds: [] }],
  };
  const inspectedDup = inspectOrdinarySoundGroup(duplicateLockedShot, [mark, secondMark], []);
  expect(inspectedDup.conflicts.filter(c => c.code === 'layer-locked' && c.subjectId === sackId)).toHaveLength(1);

  const selected: TimelineTimeSelectionRef[] = [
    ...layers.slice(0, 2).flatMap(layerId => (['transform.offsetX', 'transform.offsetY'] as const).flatMap(prop =>
      p.shots[0]!.layers.find(row => row.id === layerId)!.shotMotion!.tracks
        .find(row => row.property === prop)!.keys.slice(1).map(key => ({
          kind: 'property-key' as const, target: { kind: 'layer' as const, layerId },
          layerId, property: prop, timeMs: key.timeMs,
        })))),
    { kind: 'clip' as const, clipKind: 'sfx' as const, clipId: boundClip.id },
  ];

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editor.open('/tmp/sack-ui-conflict.pandastage', p);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds([layers[0]!, layers[1]!], layers[0]!);
  selectionStore.selectTimeItems(selected);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const onDraft = vi.fn();
  const change = async (el: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
    if (el instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const alerts = () => [...host.querySelectorAll('[role=alert]')];
  try {
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot: p.shots[0]!, layerId: layers[0]!, selected, onDraft,
    })));
    await change(host.querySelector<HTMLSelectElement>('select')!, sequenceId + ':' + secondOccurrence);
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'none');
    const offset = [...host.querySelectorAll('label')].find(row => row.textContent === '移动（帧）')!;
    await change(offset.querySelector<HTMLInputElement>('input')!, '-2');

    // Bound SFX selected without its marker: live conflict shown once with structured code.
    expect(alerts()).toHaveLength(1);
    expect(host.querySelector('[data-conflict-code="audio-unbound-cue"]')?.textContent).toContain('麻袋落门板');
    expect(host.querySelector('[data-conflict-code="audio-unbound-cue"]')?.textContent).toContain('麻袋落地');

    // Distinct preview error (missing anchor) displays alongside live conflict, then clears when anchor is selected.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(alerts()).toHaveLength(2);
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-sound-anchor]')!, layers[0] + ':' + property + ':708');
    expect(alerts()).toHaveLength(1);
    expect(host.querySelector('[data-conflict-code="audio-unbound-cue"]')).not.toBeNull();

    // Previewing while still missing marker fails without duplicating the same conflict message.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(alerts()).toHaveLength(1);
    expect(host.querySelectorAll('[data-conflict-code="audio-unbound-cue"]')).toHaveLength(1);
    expect(editor.getSnapshot()!.project).toEqual(p);

    // Selecting the marker immediately clears the unbound-cue conflict and exposes sack authorization.
    const markerLabel = [...host.querySelectorAll('label')].find(row => row.textContent?.includes(mark.name))!;
    await act(async () => markerLabel.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    expect(alerts()).toHaveLength(0);
    expect(host.querySelector('[data-conflict-code="audio-unbound-cue"]')).toBeNull();

    // Previewing before authorizing sack shows one error; checking authorization immediately clears it.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]?.textContent).toContain('麻袋');
    const authLabel = [...host.querySelectorAll('label')].find(row => row.textContent?.includes('需额外授权') && row.textContent?.includes('麻袋'))!;
    await act(async () => authLabel.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    expect(alerts()).toHaveLength(0);

    // Valid selection previews and adopts cleanly, then restores in one Undo.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(alerts()).toHaveLength(0);
    expect(host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.disabled).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    expect(editorialClock(editor.getSnapshot()!.project).spans[1]!.shot.timelineMarkers).toEqual([{ ...mark, timeMs: 875 }]);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(p);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('keeps fixed motion and separately shifts an exact independent sound from its own anchor, atomically', () => {
  const project = fixture();
  const shot = project.shots[0]!;
  const clip = shot.audioClips[0]!;
  const rows = chosen(project).map((entry, i) => ({ ...entry, frames: undefined,
    offsetFrames: i ? 0 : 2, mode: i ? 'fixed' as const : 'follow' as const }));
  const input = { sequenceId, occurrenceId: secondOccurrence, startMs: 0, endMs: 2000, entries: rows,
    soundGroup: { anchor: { layerId: rows[0]!.layerId, property, timeMs: rows[0]!.expectedKeys[1]!.timeMs },
      clips: [{ expected: clip, mode: 'independent' as const, deltaMs: -125 }], markers: [] } };
  const plan = planOrdinaryPositionGroupRetime(project, IDS.shot, input);
  const [first, second] = editorialClock(plan.project).spans;
  expect(first!.shot).toEqual(shot);
  expect(second!.shot.layers.find(row => row.id === layers[1])).toEqual(shot.layers.find(row => row.id === layers[1]));
  expect(second!.shot.audioClips[0]).toEqual({ ...clip, startMs: 375, endMs: 625 });
  expect(plan.members).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: layers[0], kind: 'position', mode: 'follow', beforeMs: 167, afterMs: 250, timeDomain: 'shot-source-ms' }),
    expect.objectContaining({ id: layers[1], kind: 'position', mode: 'fixed', beforeMs: 167, afterMs: 167 }),
    expect.objectContaining({ id: clip.id, kind: 'audio', mode: 'independent', beforeMs: 500, afterMs: 375 }),
  ]));
  expect(() => planOrdinaryPositionGroupRetime(project, IDS.shot, { ...input,
    protectedRanges: [{ startMs: 600, endMs: 700 }] })).toThrow(/音效.*保护/);
  expect(project.shotTakes).toBeUndefined();
  const subset = planOrdinaryPositionGroupRetime(project, IDS.shot, { ...input, soundGroup: undefined,
    protectedRanges: [{ startMs: 600, endMs: 700 }] });
  expect(editorialClock(subset.project).spans[1]!.shot.audioClips).toEqual(shot.audioClips);
});

it('independently retimes a marker with its explicitly authorized followers, preserving the 120ms prelude', () => {
  const { project, mark, boundClip, sackId, makeInput } = makeSackShotFixture();
  const input = makeInput({ startMs: 0, endMs: 2000, offsetFrames: -2 });
  const chosen = { ...input, soundGroup: { ...input.soundGroup,
    markerPolicies: [{ id: mark.id, mode: 'independent' as const, deltaMs: -125 }] } };
  const plan = planOrdinaryPositionGroupRetime(project, IDS.shot, chosen);
  const [first, second] = editorialClock(plan.project).spans;
  expect(first!.shot).toEqual(project.shots[0]);
  expect(second!.shot.timelineMarkers).toEqual([{ ...mark, timeMs: 833 }]);
  expect(second!.shot.audioClips).toEqual([{ ...boundClip, startMs: 713, endMs: 1133 }]);
  expect(second!.shot.layers.find(layer => layer.id === sackId)!.shotMotion!.tracks[0]!.keys.map(row => row.timeMs))
    .toEqual([0, 250, 458, 708, 1042]);
  expect(plan.members).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: mark.id, mode: 'independent', beforeMs: 958, afterMs: 833 }),
    expect.objectContaining({ id: boundClip.id, mode: 'follow', beforeMs: 838, afterMs: 713 }),
  ]));
  // A fixed cue may retain its followers but cannot secretly authorize a separate movement.
  const fixed = planOrdinaryPositionGroupRetime(project, IDS.shot, { ...input,
    soundGroup: { ...input.soundGroup, authorizedLayerIds: [], clips: [{ expected: boundClip, mode: 'fixed' }],
      markerPolicies: [{ id: mark.id, mode: 'fixed' }] } });
  expect(editorialClock(fixed.project).spans[1]!.shot.timelineMarkers).toEqual([mark]);
  expect(editorialClock(fixed.project).spans[1]!.shot.audioClips).toEqual([boundClip]);
  expect(() => planOrdinaryPositionGroupRetime(project, IDS.shot, { ...chosen,
    soundGroup: { ...chosen.soundGroup, clips: [{ expected: boundClip, mode: 'independent', deltaMs: -125 }] } }))
    .toThrow(/麻袋落门板.*解除关联/);
  expect(project.shotTakes).toBeUndefined();
});

it('excludes a protected member in the existing GUI, reruns preview from the original, and adopts the same Agent candidate once', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = fixture(false);
  editor.open('/tmp/member-strategy.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.setSelectedLayerIds(layers.slice(0, 2), layers[0]!);
  const rows = chosen(project);
  const clip = project.shots[0]!.audioClips[0]!;
  const selected: TimelineTimeSelectionRef[] = [
    ...rows.flatMap(row => row.expectedKeys.map(key => ({ kind: 'property-key' as const,
      target: { kind: 'layer' as const, layerId: row.layerId }, layerId: row.layerId, property, timeMs: key.timeMs }))),
    { kind: 'clip', clipKind: 'sfx', clipId: clip.id },
  ];
  selectionStore.selectTimeItems(selected);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const onDraft = vi.fn();
  const change = async (el: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
    if (el instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  try {
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot: project.shots[0]!, layerId: layers[0]!, selected, onDraft,
    })));
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'range');
    for (const [label, value] of [['保护起点（源毫秒）', '600'], ['保护终点（源毫秒，不含）', '700']]) {
      await change([...host.querySelectorAll('label')].find(row => row.textContent === label)!.querySelector('input')!, value!);
    }
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-sound-anchor]')!, layers[0] + ':' + property + ':333');
    const sound = host.querySelector<HTMLSelectElement>('select[aria-label="音效 500ms 的声音随动"]')!;
    await change(sound, 'independent');
    await change(host.querySelector<HTMLInputElement>('input[aria-label="音效 独立偏移（毫秒）"]')!, '-125');
    await change(host.querySelector<HTMLSelectElement>('select[aria-label="孢子1 改时策略"]')!, 'fixed');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.querySelector('[role=alert]')?.textContent).toContain('音效');
    expect(editor.getSnapshot()!.project).toEqual(project);
    await change(sound, 'excluded');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.querySelector('[role=alert]')).toBeNull();
    const input = { startMs: 0, endMs: 1000, protectedRanges: [{ startMs: 600, endMs: 700 }], entries: [
      { ...rows[0]!, offsetFrames: 2, frames: undefined },
      { ...rows[1]!, mode: 'fixed' as const, offsetFrames: 0, frames: undefined },
    ] };
    const planned = planOrdinaryPositionGroupRetime(project, IDS.shot, input);
    expect(onDraft.mock.lastCall?.[0]?.project.shots).toEqual(planned.project.shots);
    const sessionId = randomUUID();
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
    }), () => false);
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const probe = run({ name: 'layer.keyframe', shotId: IDS.shot, layerId: layers[0], session: state.data.session,
      expectedRevision: editor.getSnapshot()!.revision, edit: { kind: 'retime-position-group', preview: true, ...input } });
    expect(probe.ok).toBe(true);
    if (probe.ok) expect(probe.data.members).toEqual(planned.members);
    expect(editor.getSnapshot()!.project).toEqual(project);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    expect(editor.getSnapshot()!.project.shots).toEqual(planned.project.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    expect(editor.redo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(planned.project.shots);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('requires explicit selected-key mapping for a scaled independent sound anchor', () => {
  const project = fixture();
  const clip = project.shots[0]!.audioClips[0]!;
  const entry = { ...chosen(project)[0]!, mode: 'independent' as const, offsetFrames: 2, frames: 16 };
  const input = { sequenceId, occurrenceId: secondOccurrence, startMs: 0, endMs: 2000, entries: [entry],
    soundGroup: { anchor: { layerId: entry.layerId, property, timeMs: entry.expectedKeys[1]!.timeMs },
      clips: [{ expected: clip, mode: 'follow' as const }], markers: [] } };
  expect(() => planOrdinaryPositionGroupRetime(project, IDS.shot, input)).toThrow(/变速需明确节拍键时间映射/);
  const planned = planOrdinaryPositionGroupRetime(project, IDS.shot, { ...input,
    soundGroup: { ...input.soundGroup, eventMapping: 'selected-key' } });
  expect(planned.soundGroup?.eventMapping).toEqual({ beforeMs: 333, afterMs: 583 });
  expect(editorialClock(planned.project).spans[1]!.shot.audioClips[0]).toEqual({ ...clip, startMs: 750, endMs: 1000 });
});

it.each([false, true])('protects a direct unselected particle audio clock during independent SFX group edits (occurrence=%s)', (withOccurrence) => {
  const original = fixture(withOccurrence);
  const shot = original.shots[0]!, driven = shot.audioClips[0]!, unrelated = { ...driven, id: randomUUID(), name: '独立拟音' };
  const withAudio = ProjectSchema.parse({ ...original, shots: [{ ...shot, audioClips: [driven, unrelated] }] });
  const particle = setParticleEmitter(withAudio, IDS.shot, { name: '直接响点粒子', emitter: {
    ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ff0000' },
    driver: { kind: 'audio', id: driven.id, edge: 'start' }, space: 'world',
  } });
  const project = particle.project;
  const source = project.shots[0]!;
  expect(source.effectCues ?? []).toEqual([]);
  const sample = (candidate: Project, view: typeof source) => {
    const layer = view.layers.find(row => row.id === particle.layer.id)!;
    const at = 550;
    const evaluated = evaluateShotAtTime(view, at, candidate).layers.find(row => row.id === layer.id)!;
    return sampleAttachedParticles(candidate, view, layer, evaluated, at);
  };
  const originalParticles = sample(project, source);
  expect(originalParticles.length).toBeGreaterThan(0);
  editor.open('/tmp/group-retime-direct-particle.pandastage', project);
  shotStore.select(IDS.shot);
  const sessionId = randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const revision = editor.getSnapshot()!.revision;
    const command = (preview: boolean, moveDriven: boolean) => run({
      name: 'layer.keyframe', shotId: IDS.shot, layerId: layers[0], session: state.data.session,
      expectedRevision: editor.getSnapshot()!.revision, edit: {
        kind: 'retime-position-group', preview, startMs: 0, endMs: source.durationMs,
        ...(withOccurrence && { sequenceId, occurrenceId }),
        entries: [{ layerId: layers[0], property, expectedKeys: nativeKeys(project, layers[0]!).slice(1, 4), offsetFrames: 2 }],
        soundGroup: { anchor: { layerId: layers[0], property, timeMs: frameTimeMs(8) }, markers: [],
          clips: moveDriven ? [{ expected: driven, mode: 'independent', deltaMs: 125 }] :
            [{ expected: driven, mode: 'fixed' }, { expected: unrelated, mode: 'independent', deltaMs: 125 }] },
      },
    });
    for (const preview of [true, false]) {
      const refused = command(preview, true);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.message).toMatch(/粒子/);
      expect(editor.getSnapshot()!.project).toEqual(project);
      expect(editor.getSnapshot()!.revision).toBe(revision);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
    }
    const preview = command(true, false);
    expect(preview.ok, preview.ok ? undefined : preview.message).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    const adopted = command(false, false);
    expect(adopted.ok, adopted.ok ? undefined : adopted.message).toBe(true);
    const result = editor.getSnapshot()!.project;
    const target = withOccurrence ? editorialClock(result).spans[0]!.shot : result.shots[0]!;
    if (withOccurrence) {
      expect(result.shots[0]).toEqual(source);
      expect(editorialClock(result).spans[1]!.shot).toEqual(source);
    }
    expect(target.audioClips).toEqual([driven, { ...unrelated, startMs: 625, endMs: 875 }]);
    expect(target.layers.find(row => row.id === particle.layer.id)).toEqual(particle.layer);
    expect(sample(result, target)).toEqual(originalParticles);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
  } finally { editor.clear(); }
});
