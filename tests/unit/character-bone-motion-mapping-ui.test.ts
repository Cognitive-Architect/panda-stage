// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterBoneService, ProjectSchema } from '../../src/domain';
import { AnimationCurveDraftDispatch, type AnimationCurveDraft } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { CharacterMotionMappingControl } from '../../src/renderer/features/properties/CharacterMotionMappingControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { IDS } from './domain/testProject';
import {
  ACTION, TARGET_ARM, TARGET_ROOT, adaptive, retargetRig,
} from '../helpers/characterBoneRetargetFixtures';

const TARGET_DUPLICATE_ARM = '79000000-0000-4000-8000-000000000016';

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
