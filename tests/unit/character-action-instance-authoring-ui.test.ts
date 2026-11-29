// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  resolveLayerVisualParts,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { CharacterActionAtTimeControl } from '../../src/renderer/features/properties/CharacterActionAtTimeControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000410';
const COPY_ID = '71000000-0000-4000-8000-000000000411';
const EVENT_A = '71000000-0000-4000-8000-000000000413';
const EVENT_B = '71000000-0000-4000-8000-000000000414';

interface InstanceUiRig {
  project: Project;
  characterId: string;
  layerId: string;
  armId: string;
  facePartId: string;
}

function instanceUiRig(): InstanceUiRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Instance authoring ui rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const [armId, , facePartId] = parts.map((part) => part.partId) as [string, string, string];
  const placed = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, {
    x: 650,
    y: 450,
  });
  const withFace = ProjectSchema.parse({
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
        id: ACTION_ID,
        name: '挥手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 500, value: 20, interpolationToNext: 'linear' as const },
          ],
        }, {
          // A protected face Part technically has a mapped track; the pivot UI
          // must still exclude it from calibration targets.
          partId: facePartId,
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 500, value: 5, interpolationToNext: 'linear' as const },
          ],
        }],
      }],
    }),
  });
  const project = upsertCharacterActionEvent(withFace, IDS.shot, placed.layer.id, {
    actionId: ACTION_ID,
    startMs: 0,
    endMs: 1000,
  }, () => EVENT_A);
  return { project, characterId, layerId: placed.layer.id, armId, facePartId };
}

function eventOf(project: Project, eventId: string): CharacterActionEvent {
  return project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  )!;
}

function adaptiveCharacter(project: Project, characterId: string) {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('Missing adaptive character fixture.');
  }
  return character;
}

function actionsOf(project: Project, characterId: string): LayeredCharacterAction[] {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  return (character?.actions ?? []).filter(
    (action): action is LayeredCharacterAction => 'kind' in action && action.kind === 'layered',
  );
}

function partVisual(project: Project, layerId: string, partId: string, timeMs: number) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  return resolveLayerVisualParts(project, shot, evaluated, timeMs).parts
    .find((part) => part.partId === `${layerId}:${partId}`)!;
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
  const button = (label: string) => Array.from(element.querySelectorAll('button'))
    .find((entry) => entry.textContent === label)!;
  const inputByLabel = (label: string) =>
    element.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
  };
  return { element, draw, button, inputByLabel, cleanup };
}

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.seek(0, 3000);
  vi.unstubAllGlobals();
});

it('calibrates the private copy pivot from the direct UI with one Undo and a visible scope note', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = instanceUiRig();
  let copied = duplicateCharacterActionForInstance(rig.project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, () => COPY_ID).project;
  // One source pass loops twice inside the 0-1000ms segment.
  copied = applyCharacterActionEventSourceMapping(copied, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, { sourceStartMs: 0, sourceEndMs: 500, playbackRate: 1, loop: true });
  editorProjectStore.open('D:/pivot-ui-test', copied);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  timelineUiStore.seek(250, 3000);
  const ui = mountControl();
  try {
    await act(async () => ui.draw());
    expect(ui.button('复制为可编辑副本')).toBeUndefined();
    expect(ui.button('枢轴校准')).toBeDefined();
    const beforeCycle0 = partVisual(copied, rig.layerId, rig.armId, 250);
    const beforeCycle1 = partVisual(copied, rig.layerId, rig.armId, 750);
    const characterPivotBefore = adaptiveCharacter(copied, rig.characterId).parts
      .find((part) => part.partId === rig.armId)!.restTransform;
    await act(async () => ui.button('枢轴校准').click());
    const pivotFields = ui.element.querySelector('[data-testid="character-action-pivot-fields"]')!;
    expect(pivotFields.textContent).toContain('影响此副本的全部时刻与循环');
    // Face Parts are protected and never offered as calibration targets.
    expect([...pivotFields.querySelectorAll('option')].map((option) => option.getAttribute('value')))
      .not.toContain(rig.facePartId);
    expect([...pivotFields.querySelectorAll('option')].map((option) => option.getAttribute('value')))
      .toContain(rig.armId);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    // Cancel writes nothing.
    await act(async () => {
      setInputValue(ui.inputByLabel('枢轴水平偏移'), '40');
      ui.button('取消').click();
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    // Apply writes partPivotOffsets on the private copy only, once.
    await act(async () => ui.button('枢轴校准').click());
    await act(async () => {
      setInputValue(ui.inputByLabel('枢轴水平偏移'), '40');
      setInputValue(ui.inputByLabel('枢轴垂直偏移'), '10');
      ui.button('应用').click();
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const project = editorProjectStore.getSnapshot()!.project;
    expect(actionsOf(project, rig.characterId).find((action) => action.id === COPY_ID)!.partPivotOffsets)
      .toEqual([{ partId: rig.armId, offset: { x: 40, y: 10 } }]);
    expect(actionsOf(project, rig.characterId).find((action) => action.id === ACTION_ID)!.partPivotOffsets)
      .toBeUndefined();
    // The compensation matrix is formally evaluated for every time of the copy,
    // including the repeated cycle (source [0,500] loops twice over 0-1000ms).
    expect(partVisual(project, rig.layerId, rig.armId, 250)).not.toEqual(beforeCycle0);
    expect(partVisual(project, rig.layerId, rig.armId, 750)).not.toEqual(beforeCycle1);
    expect(adaptiveCharacter(project, rig.characterId).parts
      .find((part) => part.partId === rig.armId)!.restTransform).toEqual(characterPivotBefore);
    act(() => editorProjectStore.undo());
    expect(actionsOf(editorProjectStore.getSnapshot()!.project, rig.characterId)
      .find((action) => action.id === COPY_ID)!.partPivotOffsets).toBeUndefined();
  } finally {
    await ui.cleanup();
  }
});

it('offers a cancel-safe per-segment independent copy when several segments share one private copy', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = instanceUiRig();
  let project = duplicateCharacterActionForInstance(rig.project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, () => COPY_ID).project;
  // A second segment of the same layer reuses the same private copy.
  project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
    actionId: COPY_ID,
    startMs: 1500,
    endMs: 2500,
  }, () => EVENT_B);
  editorProjectStore.open('D:/per-segment-copy-ui-test', project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  timelineUiStore.seek(250, 3000);
  const ui = mountControl();
  try {
    await act(async () => ui.draw());
    expect(ui.button('仅此段独立副本')).toBeDefined();
    const otherSegmentBefore = actionsOf(project, rig.characterId)
      .find((action) => action.id === COPY_ID)!;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    // Opening the inline confirmation and cancelling writes nothing.
    await act(async () => ui.button('仅此段独立副本').click());
    expect(ui.button('确认')).toBeDefined();
    await act(async () => ui.button('取消').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(eventOf(editorProjectStore.getSnapshot()!.project, EVENT_A).actionId).toBe(COPY_ID);
    // Confirm: clone exactly this segment, keep the original origin, leave the
    // other segment on the previous private copy.
    await act(async () => ui.button('仅此段独立副本').click());
    await act(async () => ui.button('确认').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const after = editorProjectStore.getSnapshot()!.project;
    const cloneId = eventOf(after, EVENT_A).actionId;
    expect(cloneId).not.toBe(COPY_ID);
    expect(eventOf(after, EVENT_B).actionId).toBe(COPY_ID);
    const actions = actionsOf(after, rig.characterId);
    const clone = actions.find((action) => action.id === cloneId)!;
    expect(clone.originActionId).toBe(ACTION_ID);
    expect(clone.instanceScope).toEqual({ layerId: rig.layerId });
    expect(clone.tracks).toEqual(otherSegmentBefore.tracks);
    expect(actions.find((action) => action.id === COPY_ID)).toEqual(otherSegmentBefore);
    expect(actions.find((action) => action.id === ACTION_ID)!.partPivotOffsets).toBeUndefined();
    // Undo restores the single shared private copy reference.
    act(() => editorProjectStore.undo());
    expect(eventOf(editorProjectStore.getSnapshot()!.project, EVENT_A).actionId).toBe(COPY_ID);
  } finally {
    vi.restoreAllMocks();
    await ui.cleanup();
  }
});
