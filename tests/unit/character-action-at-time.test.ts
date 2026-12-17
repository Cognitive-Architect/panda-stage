// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, LayerService, ProjectSchema } from '../../src/domain';
import { CharacterActionAtTimeControl } from '../../src/renderer/features/properties/CharacterActionAtTimeControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore, historyStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { characterActionGraphicFixture } from '../helpers/characterActionGraphicFixture';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';

it.each([
  { name: 'nested Graphic', project: characterActionGraphicFixture, durationMs: 542 },
  { name: 'ordinary sequence', project: () => new CharacterService().setAction(buildProjectWithAnimation(), IDS.character, {
    animationId: IDS.animation, name: '挥手',
  }), durationMs: 840 },
])('adds a full $name at the latest playhead and preserves explicit ranges', async ({ project: makeProject, durationMs }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = makeProject();
  project.shots[0]!.timelineEvents = [];
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const button = (label: string) => Array.from(element.querySelectorAll('button'))
    .find((entry) => entry.textContent === label)!;
  const range = () => [...element.querySelectorAll<HTMLInputElement>('input')];
  const currentShot = () => editorProjectStore.getSnapshot()!.project.shots[0]!;
  const draw = () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = currentShot();
    root.render(createElement(CharacterActionAtTimeControl, {
      project: snapshot.project, shot, layer: shot.layers.find((layer) => layer.id === IDS.layerChar)!,
    }));
  };
  const seek = (time: number) => timelineUiStore.seek(time, 3000);
  try {
    editorProjectStore.open('D:/action-range-test', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerChar);
    seek(0);
    await act(async () => draw());
    await act(async () => seek(1_000));
    expect(range()).toHaveLength(0);
    await act(async () => button('添加动作').click());
    const first = currentShot().timelineEvents[0]!;
    expect(first).toMatchObject({ startMs: 1_000, endMs: 1_000 + durationMs, layerId: IDS.layerChar });
    await act(async () => draw());
    await act(async () => button('编辑').click());
    await act(async () => seek(2_000));
    expect(range().map((field) => field.value)).toEqual(['1000', String(1_000 + durationMs)]);
    await act(async () => button('取消').click());
    await act(async () => button('调整时间').click());
    expect(range().map((field) => field.value)).toEqual(['2000', String(2_000 + durationMs)]);
    const start = range()[0]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(start, '2200');
      start.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => seek(2_750));
    expect(range().map((field) => field.value)).toEqual(['2200', String(2_000 + durationMs)]);
    await act(async () => button('取消').click());
    await act(async () => button('添加动作').click());
    expect(currentShot().timelineEvents).toContainEqual(expect.objectContaining({ startMs: 2_750, endMs: 3_000 }));
  } finally {
    await act(async () => root.unmount());
    element.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('does not pull focus into the range fields when selection arrives without an edit intent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = new CharacterService().setAction(buildProjectWithAnimation(), IDS.character, {
    animationId: IDS.animation, name: '挥手',
  });
  project.shots[0]!.timelineEvents = [];
  const element = document.createElement('div');
  const outside = document.createElement('button');
  outside.textContent = 'timeline owner';
  document.body.append(element, outside);
  const root = createRoot(element);
  const button = (label: string) => Array.from(element.querySelectorAll('button'))
    .find((entry) => entry.textContent === label)!;
  const range = () => [...element.querySelectorAll<HTMLInputElement>('input')];
  const currentShot = () => editorProjectStore.getSnapshot()!.project.shots[0]!;
  const draw = () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = currentShot();
    root.render(createElement(CharacterActionAtTimeControl, {
      project: snapshot.project, shot, layer: shot.layers.find((layer) => layer.id === IDS.layerChar)!,
    }));
  };
  try {
    editorProjectStore.open('D:/action-drag-focus-test', project);
    shotStore.select(IDS.shot);
    selectionStore.select(IDS.layerChar);
    timelineUiStore.seek(0, 3000);
    await act(async () => draw());
    await act(async () => button('添加动作').click());
    const eventId = currentShot().timelineEvents[0]!.id;
    await act(async () => draw());
    outside.focus();
    expect(document.activeElement).toBe(outside);
    // A timeline gesture syncs selection; it must keep the pointer target's focus.
    await act(async () => selectionStore.selectCharacterAction(null));
    await act(async () => selectionStore.selectCharacterAction(eventId));
    expect(range().length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(outside);
    // An explicit edit intent still moves focus to the start field.
    await act(async () => button('取消').click());
    await act(async () => button('编辑').click());
    expect(document.activeElement).toBe(range()[0]);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    outside.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});


it('authors overlapping Part segments from the inspector and undoes/redoes the second placement', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const parts = adaptivePartsFixture(IDS.assetChar);
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '演员', parts });
  const actor = created.characters.at(-1)!;
  const { project, layer } = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, actor.id, { x: 650, y: 450 });
  const rig = ProjectSchema.parse({ ...project, characters: project.characters.map(character =>
    character.id !== actor.id ? character : { ...character, actions: [{
      id: crypto.randomUUID(), kind: 'layered', name: '挥手', tracks: [{
        partId: parts[0]!.partId, property: 'transform.rotationDeg', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
        ],
      }],
    }] }) });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const current = () => editorProjectStore.getSnapshot()!.project;
  const events = () => current().shots[0]!.timelineEvents.filter(event => event.type === 'character-action');
  const draw = () => root.render(createElement(CharacterActionAtTimeControl, {
    project: current(), shot: current().shots[0]!, layer,
  }));
  const button = (label: string) => [...element.querySelectorAll('button')].find(entry => entry.textContent === label)!;
  try {
    editorProjectStore.open('D:/action-blend-test', rig);
    shotStore.select(IDS.shot);
    selectionStore.select(layer.id);
    timelineUiStore.seek(0, 3000);
    await act(async () => draw());
    await act(async () => button('添加动作').click());
    await act(async () => draw());
    await act(async () => button('调整时间').click());
    const field = element.querySelector<HTMLInputElement>('input[aria-label="动作占比（百分比）"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '50');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const select = [...element.querySelectorAll('select')].find(entry => entry.closest('label')?.textContent?.startsWith('混合'))!;
    await act(async () => {
      select.value = 'additive';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const rotation = [...element.querySelectorAll('label')].find(label => label.textContent === '旋转')!
      .querySelector<HTMLInputElement>('input')!;
    await act(async () => rotation.click());
    await act(async () => button('添加动作').click());
    expect(events()).toHaveLength(2);
    expect(events()[1]).toMatchObject({ startMs: 0, weight: 0.5, blendMode: 'additive',
      mask: { properties: expect.arrayContaining(['transform.offsetX']) } });
    expect(events()[1]!.mask?.properties).not.toContain('transform.rotationDeg');
    expect(events()[1]!.id).not.toBe(events()[0]!.id);
    await act(async () => { historyStore.undo(); });
    expect(events()).toHaveLength(1);
    await act(async () => { historyStore.redo(); });
    expect(events()).toHaveLength(2);
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(current()))).shots[0]!.timelineEvents).toEqual(events());
  } finally {
    await act(async () => root.unmount());
    element.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
