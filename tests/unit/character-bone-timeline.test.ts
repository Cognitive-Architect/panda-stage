// @vitest-environment happy-dom
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CharacterBoneService,
  CharacterMotionService,
  characterBoneCompositeKeyEasing,
  characterBoneCompositeKeyTimes,
  characterBonePoseValues,
  evaluateShotAtTime,
  duplicateCharacterActionForInstance, ProjectSchema, upsertCharacterActionEvent,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { AnimationCurvePanel, hasAnimationCurveTracks } from '../../src/renderer/features/timeline/AnimationCurvePanel';
import { TimelineDock } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const BONE_ROOT = '00000000-0000-4000-8000-000000000301';
const BONE_CHILD = '00000000-0000-4000-8000-000000000302';

function rootBone(): CharacterBone {
  return {
    id: BONE_ROOT,
    name: '躯干',
    parentBoneId: null,
    restLocal: { x: 320, y: 320, rotationDeg: 0 },
    length: 90,
  };
}

function childBone(): CharacterBone {
  return {
    id: BONE_CHILD,
    name: '上臂',
    parentBoneId: BONE_ROOT,
    restLocal: { x: 90, y: 0, rotationDeg: 0 },
  };
}

interface BoneTimelineFixture {
  project: Project;
  layerId: string;
  partId: string;
  durationMs: number;
}

function boneTimelineFixture(options: { withBoneKeys?: boolean } = {}): BoneTimelineFixture {
  const base = buildBoneFixture(3);
  let project = withBones(base.project, base.characterId, [rootBone(), childBone()]);
  project = withClip(project, base.shotId, base.layerId);
  if (options.withBoneKeys !== false) {
    const boneService = new CharacterBoneService();
    project = boneService.applyBonePose(project, {
      shotId: base.shotId,
      layerId: base.layerId,
      boneId: BONE_ROOT,
      timeMs: 500,
    }, { 'transform.rotationDeg': 30 });
    project = boneService.applyBonePose(project, {
      shotId: base.shotId,
      layerId: base.layerId,
      boneId: BONE_CHILD,
      timeMs: 500,
    }, { 'transform.offsetX': 12 });
  }
  // One authored Part row keeps the existing Part lane selectable in this lane.
  project = new CharacterMotionService().apply(project, {
    shotId: base.shotId,
    layerId: base.layerId,
    partId: base.partIds[0]!,
    timeMs: 750,
    autoKey: true,
  }, { 'transform.rotationDeg': 15 });
  return {
    project,
    layerId: base.layerId,
    partId: base.partIds[0]!,
    durationMs: base.project.shots.find(({ id }) => id === IDS.shot)!.durationMs,
  };
}

function EditorBoneTimelineHarness(): React.ReactElement {
  return createElement(
    PendingDialoguePlacementProvider,
    null,
    createElement(
      Fragment,
      null,
      createElement(RightInspector, { layerListDocked: true }),
      createElement(TimelineDock),
    ),
  );
}

function openFixture(fixture: BoneTimelineFixture): void {
  editorProjectStore.open('D:/test-bone-timeline', fixture.project);
  shotStore.select(IDS.shot);
  selectionStore.select(fixture.layerId);
  timelineUiStore.setExpanded(true);
  timelineUiStore.seek(0, fixture.durationMs);
}

function boneRow(host: HTMLElement, boneId: string): HTMLElement {
  const row = host.querySelector<HTMLElement>(
    `[data-testid="character-bone-lane"][data-bone-id="${boneId}"]`,
  );
  if (!row) throw new Error(`Missing Bone lane ${boneId}`);
  return row;
}

function boneKey(host: HTMLElement, boneId: string, timeMs: number): HTMLButtonElement {
  const marker = boneRow(host, boneId).querySelector<HTMLButtonElement>(
    `button[data-time-ms="${timeMs}"]`,
  );
  if (!marker) throw new Error(`Missing Bone key ${boneId}@${timeMs}`);
  return marker;
}

describe('Character Motion Lane — character-bone track (#1490)', () => {
  afterEach(() => {
    selectionStore.clear();
    editorProjectStore.clear();
    timelineUiStore.setCharacterMotionAutoKey(false);
    timelineUiStore.setExpanded(true);
    timelineUiStore.seek(0, 3000);
    document.body.innerHTML = '';
  });

  it('lists every Bone once direct posing is active and keeps Timeline ⇄ Inspector selection in sync', async () => {
    const fixture = boneTimelineFixture();
    openFixture(fixture);
    selectionStore.selectBone(BONE_ROOT);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorBoneTimelineHarness)));
      const rows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="character-bone-lane"]')];
      expect(rows().map((row) => row.dataset.boneId)).toEqual([BONE_ROOT, BONE_CHILD]);
      expect(rows().map((row) => row.querySelector('.timeline-lane-label-text')!.textContent))
        .toEqual(['躯干', '上臂']);
      expect(boneRow(host, BONE_ROOT).dataset.selectedBone).toBe('true');
      expect(boneRow(host, BONE_CHILD).dataset.selectedBone).toBe('false');

      // Selecting the child Bone row syncs the Inspector's Bone selector.
      const inspectorBoneSelect = () => host.querySelector<HTMLSelectElement>(
        '[data-testid="character-bone"] select',
      )!;
      expect(inspectorBoneSelect().value).toBe(BONE_ROOT);
      await act(async () => boneRow(host, BONE_CHILD)
        .querySelector<HTMLButtonElement>('.character-motion-part-select')!.click());
      expect(selectionStore.getSelectedBoneId()).toBe(BONE_CHILD);
      expect(boneRow(host, BONE_CHILD).dataset.selectedBone).toBe('true');
      expect(inspectorBoneSelect().value).toBe(BONE_CHILD);

      // Choosing a Part row leaves direct Bone posing.
      const partRow = host.querySelector<HTMLElement>(
        `[data-testid="character-motion-part-lane"][data-part-id="${fixture.partId}"]`,
      )!;
      await act(async () => partRow
        .querySelector<HTMLButtonElement>('.character-motion-part-select')!.click());
      expect(selectionStore.getSelectedBoneId()).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('projects a selected private Bone source, edits it and undoes without writing the shot clip', async () => {
    const fixture = boneTimelineFixture();
    const actor = fixture.project.shots[0]!.layers.find(layer => layer.id === fixture.layerId)!.source;
    if (actor.kind !== 'character') throw new Error('Missing actor');
    const actionId = '23000000-0000-4000-8000-000000000021';
    const firstId = '23000000-0000-4000-8000-000000000022';
    const secondId = '23000000-0000-4000-8000-000000000023';
    const copyId = '23000000-0000-4000-8000-000000000024';
    const shared = { id: actionId, name: 'Nod', kind: 'layered', tracks: [], boneTracks: [{
      boneId: BONE_ROOT, property: 'transform.rotationDeg', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 500, value: 25, interpolationToNext: 'linear' },
        { timeMs: 1000, value: 50, interpolationToNext: 'linear' },
      ],
    }] };
    const authored = ProjectSchema.parse({ ...fixture.project, characters: fixture.project.characters.map(character =>
      character.id === actor.characterId ? { ...character, actions: [shared] } : character) });
    const add = (project: Project, eventId: string) => upsertCharacterActionEvent(project, IDS.shot, fixture.layerId,
      { actionId, startMs: 0, endMs: 2000 }, () => eventId);
    const privateProject = duplicateCharacterActionForInstance(add(add(authored, firstId), secondId),
      { shotId: IDS.shot, layerId: fixture.layerId, eventId: secondId }, () => copyId).project;
    openFixture({ ...fixture, project: privateProject });
    selectionStore.selectBone(BONE_ROOT);
    selectionStore.selectCharacterAction(secondId);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorBoneTimelineHarness)));
      expect(boneKey(host, BONE_ROOT, 500).dataset.eventId).toBe(secondId);
      await act(async () => boneKey(host, BONE_ROOT, 500).click());
      const easing = host.querySelector<HTMLSelectElement>('[data-testid="character-motion-easing"]')!;
      await act(async () => { easing.value = 'ease-in'; easing.dispatchEvent(new Event('change', { bubbles: true })); });
      const read = () => editorProjectStore.getSnapshot()!.project;
      expect(read().shots[0]!.layers).toEqual(privateProject.shots[0]!.layers);
      const actions = () => read().characters.find(character => character.id === actor.characterId)!.actions!;
      expect(actions().find(action => action.id === actionId)).toEqual(shared);
      expect(actions().find(action => action.id === copyId)).toMatchObject({ boneTracks: [
        { keys: expect.arrayContaining([expect.objectContaining({ timeMs: 500, interpolationToNext: 'ease-in' })]) },
      ] });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => { editorProjectStore.undo(); });
      expect(read()).toEqual(privateProject);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('edits the fade-out in the existing Bézier panel without changing the fade-in or keyframes', async () => {
    const fixture = boneTimelineFixture();
    const actor = fixture.project.shots[0]!.layers.find(layer => layer.id === fixture.layerId)!.source;
    if (actor.kind !== 'character') throw new Error('Missing actor');
    const actionId = '23000000-0000-4000-8000-000000000031';
    const eventId = '23000000-0000-4000-8000-000000000032';
    const prepared = ProjectSchema.parse({ ...fixture.project, characters: fixture.project.characters.map(character =>
      character.id !== actor.characterId ? character : { ...character, actions: [{ id: actionId, name: 'Nod', kind: 'layered', tracks: [],
        boneTracks: [{ boneId: BONE_ROOT, property: 'transform.rotationDeg', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 30, interpolationToNext: 'linear' },
        ] }],
      }] }) });
    const project = upsertCharacterActionEvent(prepared, IDS.shot, fixture.layerId, {
      actionId, startMs: 0, endMs: 1200, blend: { fadeInMs: 400, fadeOutMs: 500, fadeInCurve: { interpolation: 'ease-out' } },
    }, () => eventId);
    openFixture({ ...fixture, project });
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    const layer = shot.layers.find(layer => layer.id === fixture.layerId)!;
    expect(hasAnimationCurveTracks(shot, layer)).toBe(true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(AnimationCurvePanel, { snapshot, shot, layer })));
      const select = host.querySelector<HTMLSelectElement>('select')!;
      await act(async () => { select.value = `${eventId}:fadeOutCurve`; select.dispatchEvent(new Event('change', { bubbles: true })); });
      const preset = host.querySelector<HTMLButtonElement>('[data-testid="easing-mini-preset-ease-in"]')!;
      await act(async () => preset.click());
      const actual = editorProjectStore.getSnapshot()!.project;
      expect(actual.shots[0]!.timelineEvents.find(row => row.id === eventId)).toMatchObject({
        fadeInMs: 400, fadeOutMs: 500, fadeInCurve: { interpolation: 'ease-out' },
        fadeOutCurve: { interpolation: 'ease-in', curve: { bezier: expect.any(Object) } },
      });
      expect(actual.shots[0]!.layers).toEqual(shot.layers);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('supports copy/paste, easing, delete and drag retime of Bone keys as one History unit each', async () => {
    const fixture = boneTimelineFixture();
    openFixture(fixture);
    selectionStore.selectBone(BONE_ROOT);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const dispatchPointer = (target: EventTarget, type: string, clientX: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'pointerType', { configurable: true, value: 'mouse' });
      Object.defineProperty(event, 'pointerId', { configurable: true, value: 9 });
      Object.defineProperty(event, 'button', { configurable: true, value: 0 });
      Object.defineProperty(event, 'clientX', { configurable: true, value: clientX });
      target.dispatchEvent(event);
    };
    const clientWidthSpy = vi.spyOn(HTMLDivElement.prototype, 'clientWidth', 'get').mockReturnValue(3000);
    const layer = () => editorProjectStore.getSnapshot()!.project.shots[0]!.layers
      .find(({ id }) => id === fixture.layerId)!;
    try {
      await act(async () => root.render(createElement(EditorBoneTimelineHarness)));
      const copyBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="character-motion-copy-pose"]')!;
      const pasteBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="character-motion-paste-pose"]')!;
      const deleteBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="character-motion-delete-key"]')!;
      const easingSelect = () => host.querySelector<HTMLSelectElement>('[data-testid="character-motion-easing"]');
      expect(characterBoneCompositeKeyTimes(layer(), BONE_ROOT)).toEqual([0, 500]);
      expect(characterBoneCompositeKeyTimes(layer(), BONE_CHILD)).toEqual([0, 500]);

      // Copy the authored Bone pose at 500ms, then paste at 1000ms.
      await act(async () => boneKey(host, BONE_ROOT, 500).click());
      expect(copyBtn().disabled).toBe(false);
      await act(async () => copyBtn().click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => timelineUiStore.seek(1000, fixture.durationMs));
      await act(async () => pasteBtn().click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(characterBoneCompositeKeyTimes(layer(), BONE_ROOT)).toEqual([0, 500, 1000]);
      expect(characterBonePoseValues(editorProjectStore.getSnapshot()!.project, {
        shotId: IDS.shot,
        layerId: fixture.layerId,
        boneId: BONE_ROOT,
        timeMs: 1000,
      })['transform.rotationDeg']).toBe(30);

      // Easing on the 500ms Bone key (it now has an outgoing interval).
      await act(async () => boneKey(host, BONE_ROOT, 500).click());
      expect(easingSelect()).not.toBeNull();
      await act(async () => {
        easingSelect()!.value = 'ease-in-out';
        easingSelect()!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
      expect(characterBoneCompositeKeyEasing(layer(), BONE_ROOT, 500)).toBe('ease-in-out');

      // Delete the pasted 1000ms key.
      await act(async () => boneKey(host, BONE_ROOT, 1000).click());
      expect(deleteBtn().disabled).toBe(false);
      await act(async () => deleteBtn().click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
      expect(characterBoneCompositeKeyTimes(layer(), BONE_ROOT)).toEqual([0, 500]);

      // Drag the 500ms key to 750ms.
      const pxPerMs = Number.parseFloat(boneKey(host, BONE_ROOT, 500).style.left) / 500;
      await act(async () => dispatchPointer(boneKey(host, BONE_ROOT, 500), 'pointerdown', 500 * pxPerMs));
      await act(async () => dispatchPointer(boneKey(host, BONE_ROOT, 500), 'pointermove', 750 * pxPerMs));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
      await act(async () => dispatchPointer(boneKey(host, BONE_ROOT, 500), 'pointerup', 750 * pxPerMs));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
      expect(characterBoneCompositeKeyTimes(layer(), BONE_ROOT)).toEqual([0, 750]);
      expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(750);
    } finally {
      clientWidthSpy.mockRestore();
      await act(async () => root.unmount());
    }
  });

  it('copies and pastes a relative Bone key without double-clamping the instance base', async () => {
    const fixture = boneTimelineFixture({ withBoneKeys: false });
    const layer = fixture.project.shots[0]!.layers.find(item => item.id === fixture.layerId)!;
    if (layer.source.kind !== 'character') throw new Error('Expected a Character Layer');
    const base = withBones(fixture.project, layer.source.characterId,
      [rootBone(), { ...childBone(), minDeg: -45, maxDeg: 45 }]);
    const editor = new CharacterBoneService();
    const address = { shotId: IDS.shot, layerId: fixture.layerId, boneId: BONE_CHILD, timeMs: 500 };
    const field = 'transform.rotationDeg';
    fixture.project = editor.applyBonePose(editor.applyBonePose(base, { ...address, autoKey: false }, {
      [field]: 30,
    }), address, { [field]: -60 });
    openFixture(fixture);
    selectionStore.selectBone(BONE_CHILD);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorBoneTimelineHarness)));
      await act(async () => boneKey(host, BONE_CHILD, 500).click());
      const copy = host.querySelector<HTMLButtonElement>('[data-testid="character-motion-copy-pose"]')!;
      expect(copy.disabled).toBe(false);
      await act(async () => copy.click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => timelineUiStore.seek(1000, fixture.durationMs));
      const paste = host.querySelector<HTMLButtonElement>('[data-testid="character-motion-paste-pose"]')!;
      expect(paste.disabled).toBe(false);
      await act(async () => paste.click());
      const project = editorProjectStore.getSnapshot()!.project;
      expect(characterBonePoseValues(project, { ...address, timeMs: 1000 })[field]).toBe(-60);
      const effective = (timeMs: number) => evaluateShotAtTime(project.shots[0]!, timeMs, project)
        .layers.find(item => item.id === fixture.layerId)?.characterBonePose?.find(pose => pose.boneId === BONE_CHILD)?.values.rotationDeg;
      expect([effective(500), effective(1000)]).toEqual([-30, -30]);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(project.characters).toEqual(fixture.project.characters);
      expect(project.shots[0]!.layers.find(item => item.id === fixture.layerId)?.characterBoneBasePose?.[BONE_CHILD]?.rotationDeg).toBe(30);
      await act(async () => editorProjectStore.undo());
      expect(editorProjectStore.getSnapshot()!.project).toEqual(fixture.project);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('toggles direct Bone posing from the Inspector and shows all Bone lanes on demand', async () => {
    const fixture = boneTimelineFixture({ withBoneKeys: false });
    openFixture(fixture);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorBoneTimelineHarness)));
      // No Bone selected and no authored Bone keys: the lane stays quiet.
      expect(host.querySelectorAll('[data-testid="character-bone-lane"]')).toHaveLength(0);
      const toggle = () => host.querySelector<HTMLButtonElement>(
        '[data-testid="character-bone"] button[aria-pressed]',
      )!;
      expect(toggle().textContent).toBe('在画布摆骨骼');
      await act(async () => toggle().click());
      expect(selectionStore.getSelectedBoneId()).toBe(BONE_ROOT);
      expect(host.querySelectorAll('[data-testid="character-bone-lane"]')).toHaveLength(2);
      expect(toggle().textContent).toBe('退出画布摆骨骼');
      await act(async () => toggle().click());
      expect(selectionStore.getSelectedBoneId()).toBeNull();
      expect(host.querySelectorAll('[data-testid="character-bone-lane"]')).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
