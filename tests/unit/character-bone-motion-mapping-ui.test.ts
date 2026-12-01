// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterBoneService, ProjectSchema, planMappedCharacterBoneMotion } from '../../src/domain';
import { AnimationCurveDraftDispatch, type AnimationCurveDraft } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { CharacterMotionMappingControl } from '../../src/renderer/features/properties/CharacterMotionMappingControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { IDS } from './domain/testProject';
import {
  ACTION, SOURCE_ARM, TARGET_ARM, TARGET_ROOT, adaptive, retargetRig,
} from '../helpers/characterBoneRetargetFixtures';

const TARGET_DUPLICATE_ARM = '79000000-0000-4000-8000-000000000016';

it.each(['scale', 'property', 'mirror', 'time', 'source', 'instance', 'revision'] as const)(
  'invalidates the Bone preview when %s changes and only applies a fresh plan (#1541 R06)', async change => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const rig = retargetRig();
    const project = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(character =>
      character.id === rig.sourceId ? { ...character, actions: [rig.sourceAction,
        { ...rig.sourceAction, id: TARGET_DUPLICATE_ARM, name: '另一个动作' }] } : character) });
    editorProjectStore.open('D:/mapping-stale-preview', project);
    let snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots.find(({ id }) => id === IDS.shot)!;
    const layer = shot.layers.find(({ id }) => id === rig.targetLayerId)!;
    timelineUiStore.seek(0, shot.durationMs);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const drafts: (AnimationCurveDraft | null)[] = [];
    const dispatch = (draft: AnimationCurveDraft | null) => { drafts.push(draft); };
    const render = () => root.render(createElement(AnimationCurveDraftDispatch.Provider, { value: dispatch },
      createElement(CharacterMotionMappingControl, { snapshot, shot, layer })));
    const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(entry => entry.textContent === text);
    const chooseSource = async (id = ACTION) => act(async () => {
      const select = host.querySelector('select')!;
      select.value = `${rig.sourceId}:${id}`;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    try {
      await act(async () => render());
      await chooseSource();
      await act(async () => host.querySelector<HTMLInputElement>('input[aria-label^="按骨骼比例适配位移"]')!.click());
      await act(async () => button('预览骨骼映射')!.click());
      expect(button('应用骨骼动作')).toBeDefined();
      const before = editorProjectStore.getSnapshot()!;
      await act(async () => {
        if (change === 'scale') {
          const input = host.querySelector<HTMLInputElement>('input[aria-label^="骨骼位移比例"]')!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '3');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        } else if (change === 'property') {
          host.querySelector<HTMLInputElement>('[aria-label^="骨骼覆盖属性"] input')!.click();
        } else if (change === 'mirror') {
          host.querySelector<HTMLInputElement>('input[aria-label^="镜像骨骼"]')!.click();
        } else if (change === 'time') {
          timelineUiStore.seek(250, shot.durationMs);
        } else if (change === 'source') {
          const select = host.querySelector('select')!;
          select.value = `${rig.sourceId}:${TARGET_DUPLICATE_ARM}`;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (change === 'instance') {
          editorProjectStore.open('D:/mapping-new-instance', project);
          snapshot = editorProjectStore.getSnapshot()!;
          render();
        } else {
          editorProjectStore.updateProject({ ...before.project, name: '改名' }, '改名');
          snapshot = editorProjectStore.getSnapshot()!;
          render();
        }
      });
      const afterChange = editorProjectStore.getSnapshot()!;
      const undoCount = editorProjectStore.history.getSnapshot().undoCount;
      expect(button('应用骨骼动作')).toBeUndefined();
      expect(drafts.at(-1)).toBeNull();
      // A stale UI event cannot write Project or add History.
      await act(async () => button('应用骨骼动作')?.click());
      expect(editorProjectStore.getSnapshot()).toBe(afterChange);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);
      if (change === 'instance') await chooseSource();
      await act(async () => button('预览骨骼映射')!.click());
      const fresh = drafts.at(-1)!;
      expect(fresh?.project).toBeDefined();
      await act(async () => button('应用骨骼动作')!.click());
      expect(editorProjectStore.getSnapshot()!.project).toEqual(fresh.project);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount + 1);
      await act(async () => editorProjectStore.undo());
      expect(editorProjectStore.getSnapshot()!.project).toEqual(afterChange.project);
      await act(async () => editorProjectStore.redo());
      expect(editorProjectStore.getSnapshot()!.project).toEqual(fresh.project);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      editorProjectStore.clear();
      vi.unstubAllGlobals();
    }
  },
);

it('initializes Part suggestions after a Bone-only mapping with empty Part rules (#1541 R02)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = retargetRig();
  const sourcePartId = adaptive(rig.project, rig.sourceId).parts[0]!.partId;
  const mixed = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(character =>
    character.id === rig.sourceId ? { ...character, actions: [{ ...rig.sourceAction, tracks: [{
      partId: sourcePartId, property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 30, interpolationToNext: 'linear' }],
    }] }] } : character) });
  const planned = planMappedCharacterBoneMotion(mixed, IDS.shot, rig.targetLayerId, 0, 1, {
    sourceCharacterId: rig.sourceId, sourceActionId: ACTION, boneRules: [{
      sourceBoneId: SOURCE_ARM, targetBoneId: TARGET_ARM, mirror: false, translationScale: 1,
      translationScaleMode: 'explicit', properties: ['transform.rotationDeg'],
    }],
  });
  expect(adaptive(planned.project, rig.targetId).motionMappings![0]!.rules).toEqual([]);
  editorProjectStore.open('D:/mapping-empty-parts', planned.project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots[0]!;
  const layer = shot.layers.find(entry => entry.id === rig.targetLayerId)!;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(CharacterMotionMappingControl, { snapshot, shot, layer })));
    await act(async () => {
      const select = host.querySelector('select')!;
      select.value = `${rig.sourceId}:${ACTION}`;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const form = host.querySelector('[data-testid="character-motion-mapping"]')!;
    const partFieldsets = [...form.querySelectorAll('fieldset')].filter(fieldset =>
      !fieldset.closest('[data-testid="character-bone-motion-mapping"]'));
    expect(partFieldsets).toHaveLength(1);
    expect(partFieldsets[0]!.querySelector('select')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

/**
 * #1539 R04/R05/R07/R09: the Bone mapping section of the existing control must
 * plan a real segment, report a duplicated slot instead of guessing, and expose
 * the same proportion/attribute calibration the Part rule has.
 */
it('calibrates a Bone mapping, reports ambiguity and writes a whole segment', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = retargetRig();
  // A second target Bone with the same semantic slot makes the pairing ambiguous.
  const project = new CharacterBoneService({ createId: () => TARGET_DUPLICATE_ARM }).createBone(
    rig.project, rig.targetId, {
      parentBoneId: TARGET_ROOT, name: 'upperArm.L', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 100,
    },
  );
  editorProjectStore.open('D:/test-1539-bone-mapping', ProjectSchema.parse(project));
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots.find(({ id }) => id === IDS.shot)!;
  const layer = shot.layers.find(({ id }) => id === rig.targetLayerId)!;
  timelineUiStore.seek(0, shot.durationMs);
  const drafts: (AnimationCurveDraft | null)[] = [];
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const render = () => root.render(createElement(
    AnimationCurveDraftDispatch.Provider,
    { value: (draft: AnimationCurveDraft | null) => { drafts.push(draft); } },
    createElement(CharacterMotionMappingControl, { snapshot, shot, layer }),
  ));
  const boneSection = () => element.querySelector<HTMLElement>('[data-testid="character-bone-motion-mapping"]');
  const boneGoalSelect = () => boneSection()!.querySelector<HTMLSelectElement>('select')!;
  try {
    await act(async () => render());
    const sourceSelect = element.querySelector('select')!;
    await act(async () => {
      sourceSelect.value = `${rig.sourceId}:${ACTION}`;
      sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(boneSection()).not.toBeNull();
    // The duplicated target slot is reported and left unpaired for the author.
    const notice = boneSection()!.querySelector('[data-testid="character-bone-motion-mapping-ambiguity"]');
    expect(notice?.textContent).toContain('手动选择目标骨骼');
    expect(boneGoalSelect().value).toBe('');
    await act(async () => {
      boneGoalSelect().value = TARGET_ARM;
      boneGoalSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(boneSection()!.querySelector('[data-testid="character-bone-motion-mapping-ambiguity"]')).toBeNull();

    // #1539 R09: the calibration the Part rule has, on the Bone rule.
    const autoProportion = boneSection()!.querySelector<HTMLInputElement>(
      'input[aria-label^="按骨骼比例适配位移"]',
    )!;
    expect(autoProportion.checked).toBe(true);
    const scaleInput = boneSection()!.querySelector<HTMLInputElement>('input[aria-label^="骨骼位移比例"]')!;
    expect(scaleInput.disabled).toBe(true);
    await act(async () => autoProportion.click());
    expect(scaleInput.disabled).toBe(false);
    await act(async () => {
      // A React-controlled number input ignores a plain value assignment.
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(scaleInput, '5');
      scaleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Attribute coverage is offered per authored channel.
    const propertyBoxes = [...boneSection()!.querySelectorAll<HTMLInputElement>(
      '[aria-label^="骨骼覆盖属性"] input[type="checkbox"]',
    )];
    expect(propertyBoxes.length).toBeGreaterThan(0);

    // #1539 R04: the planned event covers the mapped action, not 1 ms.
    const previewButton = [...boneSection()!.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === '预览骨骼映射')!;
    await act(async () => previewButton.click());
    const draft = drafts.at(-1);
    expect(draft?.project).toBeTruthy();
    const draftShot = draft!.project.shots.find(({ id }) => id === IDS.shot)!;
    const draftEvent = draftShot.timelineEvents.find(
      (candidate) => candidate.type === 'character-action' && candidate.layerId === rig.targetLayerId,
    )!;
    expect(draftEvent.endMs - draftEvent.startMs).toBe(1000);
    expect(draft!.timeMs).toBeGreaterThanOrEqual(draftEvent.startMs);
    expect(draft!.timeMs).toBeLessThan(draftEvent.endMs);

    const applyButton = [...boneSection()!.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === '应用骨骼动作')!;
    await act(async () => applyButton.click());
    const applied = adaptive(
      editorProjectStore.getSnapshot()!.project, rig.targetId,
    ).motionMappings!.find((entry) => entry.sourceActionId === ACTION)!;
    // #1539 R05: a pure-Bone mapping stores real identities only.
    expect(applied.rules).toEqual([]);
    expect(applied.boneRules?.[0]).toMatchObject({
      sourceBoneId: '79000000-0000-4000-8000-000000000001',
      targetBoneId: TARGET_ARM,
      translationScaleMode: 'explicit',
      translationScale: 5,
    });
  } finally {
    await act(async () => root.unmount());
    element.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
