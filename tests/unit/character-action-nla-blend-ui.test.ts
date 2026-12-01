// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  evaluateShotAtTime,
  resolveLayerVisualParts,
  setCharacterActionEventBlend,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type Project,
} from '../../src/domain';
import { CharacterActionAtTimeControl } from '../../src/renderer/features/properties/CharacterActionAtTimeControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_WALK = '71000000-0000-4000-8000-000000000420';
const ACTION_WAVE = '71000000-0000-4000-8000-000000000421';
const EVENT_WALK = '71000000-0000-4000-8000-000000000422';
const EVENT_WAVE = '71000000-0000-4000-8000-000000000423';

interface BlendUiRig {
  project: Project;
  layerId: string;
  walkPartId: string;
  wavePartId: string;
  facePartId: string;
}

function blendUiRig(): BlendUiRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '混合 UI 角色', parts });
  const characterId = created.characters.at(-1)!.id;
  const [walkPartId, wavePartId, facePartId] = parts.map((part) => part.partId) as [string, string, string];
  const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 650, y: 450 });
  const base = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      faceBinding: {
        targetPartId: facePartId,
        replacePartIds: [],
        anchorRect: { x: 0, y: 0, width: 10, height: 10 },
        placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
      },
      actions: [{
        id: ACTION_WALK, name: '走路', kind: 'layered' as const,
        tracks: [{
          partId: walkPartId, property: 'transform.rotationDeg' as const,
          keys: [0, 1000].map((timeMs) => ({ timeMs, value: timeMs === 0 ? 0 : 20, interpolationToNext: 'linear' as const })),
        }],
      }, {
        id: ACTION_WAVE, name: '挥手', kind: 'layered' as const,
        tracks: [{
          partId: wavePartId, property: 'transform.rotationDeg' as const,
          keys: [0, 1000].map((timeMs) => ({ timeMs, value: timeMs === 0 ? 0 : 90, interpolationToNext: 'linear' as const })),
        }],
      }],
    }),
  });
  let project = upsertCharacterActionEvent(base, IDS.shot, placed.layer.id, {
    actionId: ACTION_WALK, startMs: 0, endMs: 1000,
  }, () => EVENT_WALK);
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_WAVE, startMs: 0, endMs: 1000, priority: 1,
  }, () => EVENT_WAVE);
  return { project, layerId: placed.layer.id, walkPartId, wavePartId, facePartId };
}

function eventOf(project: Project, eventId: string): CharacterActionEvent {
  return project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  )!;
}

function partRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const transform = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function mountControl() {
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const draw = () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    const layerId = selectionStore.getSelectedLayerId()!;
    root.render(createElement(CharacterActionAtTimeControl, {
      project: snapshot.project,
      shot,
      layer: shot.layers.find((layer) => layer.id === layerId)!,
    }));
  };
  const buttons = (label: string) => Array.from(element.querySelectorAll('button'))
    .filter((entry) => entry.textContent === label);
  const inputByLabel = (label: string) =>
    element.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
  };
  return { element, draw, buttons, inputByLabel, cleanup };
}

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.seek(0, 3000);
  vi.unstubAllGlobals();
});

it('edits one segment NLA blend from the inspector with one Undo and a cancel path', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = blendUiRig();
  editorProjectStore.open('D:/nla-blend-ui-test', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  timelineUiStore.seek(500, 3000);
  const ui = mountControl();
  try {
    await act(async () => ui.draw());
    expect(ui.buttons('分层混合')).toHaveLength(2);
    // The second row is the wave segment (sorted by start then id).
    await act(async () => ui.buttons('分层混合')[1]!.click());
    const fields = ui.element.querySelector('[data-testid="character-action-blend-fields"]')!;
    expect(fields).not.toBeNull();
    // Face Parts are protected and never offered as a mask target.
    const maskPartIds = [...fields.querySelectorAll('select[aria-label="动作作用部件"] option')]
      .map((option) => option.getAttribute('value'));
    expect(maskPartIds).not.toContain(rig.facePartId);
    expect(maskPartIds).toContain(rig.wavePartId);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const before = partRotation(rig.project, rig.layerId, rig.wavePartId, 500);
    expect(before).toBeCloseTo(45, 6);
    // Cancel leaves the Project untouched.
    await act(async () => ui.buttons('取消').at(-1)!.click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    // Weight 0.5 halves the wave contribution over the walking base.
    await act(async () => ui.buttons('分层混合')[1]!.click());
    await act(async () => setInputValue(ui.inputByLabel('动作权重'), '0.5'));
    await act(async () => ui.buttons('应用')[0]!.click());
    const saved = editorProjectStore.getSnapshot()!.project;
    expect(eventOf(saved, EVENT_WAVE)).toMatchObject({ weight: 0.5, priority: 1, blendMode: 'override' });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect(partRotation(saved, rig.layerId, rig.wavePartId, 500)).toBeCloseTo(22.5, 6);
    // The walking segment keeps its own channel untouched.
    expect(partRotation(saved, rig.layerId, rig.walkPartId, 500)).toBeCloseTo(10, 6);
  } finally {
    await ui.cleanup();
  }
});

it('clears mask and fades through the real inspector as one Undo entry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = blendUiRig();
  const seeded = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT_WAVE, {
    mask: { partIds: [rig.wavePartId] },
    fadeInMs: 100,
    fadeOutMs: 100,
  });
  editorProjectStore.open('D:/nla-blend-clear-ui-test', seeded);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  timelineUiStore.seek(500, 3000);
  const ui = mountControl();
  try {
    await act(async () => ui.draw());
    await act(async () => ui.buttons('分层混合')[1]!.click());
    const fields = ui.element.querySelector('[data-testid="character-action-blend-fields"]')!;
    const partSelect = fields.querySelector<HTMLSelectElement>('select[aria-label="动作作用部件"]')!;
    // happy-dom caches `selectedOptions` and never invalidates it when an
    // option's selectedness changes, so expose the live set for this select.
    Object.defineProperty(partSelect, 'selectedOptions', {
      configurable: true,
      get(this: HTMLSelectElement) {
        return Array.from(this.options).filter((option) => option.selected);
      },
    });
    expect([...partSelect.selectedOptions].map((option) => option.value)).toEqual([rig.wavePartId]);
    expect(ui.inputByLabel('动作渐入时长').value).toBe('100');
    expect(ui.inputByLabel('动作渐出时长').value).toBe('100');
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    // Clear both mask lists (deselect every Part) and both fade numbers.
    await act(async () => {
      for (const option of Array.from(partSelect.options)) option.selected = false;
      partSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => setInputValue(ui.inputByLabel('动作渐入时长'), ''));
    await act(async () => setInputValue(ui.inputByLabel('动作渐出时长'), ''));
    await act(async () => ui.buttons('应用')[0]!.click());
    const saved = editorProjectStore.getSnapshot()!.project;
    const clearedEvent = eventOf(saved, EVENT_WAVE);
    expect(clearedEvent).not.toHaveProperty('mask');
    expect(clearedEvent).not.toHaveProperty('fadeInMs');
    expect(clearedEvent).not.toHaveProperty('fadeOutMs');
    expect(clearedEvent).toMatchObject({ weight: 1, priority: 1, blendMode: 'override', actionId: ACTION_WAVE });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    // Without the fades the wave Part follows the plain 90deg over 1000ms ramp.
    expect(partRotation(saved, rig.layerId, rig.wavePartId, 250)).toBeCloseTo(22.5, 6);
    // Undo restores the masked/faded event exactly; redo re-applies the removal.
    await act(async () => { editorProjectStore.undo(); });
    expect(eventOf(editorProjectStore.getSnapshot()!.project, EVENT_WAVE))
      .toEqual(eventOf(seeded, EVENT_WAVE));
    await act(async () => { editorProjectStore.redo(); });
    expect(eventOf(editorProjectStore.getSnapshot()!.project, EVENT_WAVE))
      .toEqual(clearedEvent);
  } finally {
    await ui.cleanup();
  }
});
