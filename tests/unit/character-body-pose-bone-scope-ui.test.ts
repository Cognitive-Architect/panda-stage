// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  CharacterBoneService,
  CharacterMotionService,
  CharacterService,
  LayerService,
  evaluateShotAtTime,
  saveCharacterBodyPose,
} from '../../src/domain';
import { CharacterBodyPoseControl } from '../../src/renderer/features/properties/CharacterBodyPoseControl';
import { AnimationCurveDraftDispatch, type AnimationCurveDraft } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './domain/testProject';

const BONE_ROOT = '75000000-0000-4000-8000-000000000201';
const BONE_ARM = '75000000-0000-4000-8000-000000000202';
const BONE_OTHER = '75000000-0000-4000-8000-000000000203';

it('saves and applies a pure-Bone pose without touching other Bones or Parts (#1539 R08)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  // Build the rig inline so every id is under this test's control.
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2);
  let project = new CharacterService().createAdaptiveParts(buildProject(), { name: '骨姿态角色', parts });
  const characterId = project.characters.at(-1)!.id;
  let service = new CharacterBoneService({ createId: () => BONE_ROOT });
  project = service.createBone(project, characterId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 5,
  });
  service = new CharacterBoneService({ createId: () => BONE_ARM });
  project = service.createBone(project, characterId, {
    parentBoneId: BONE_ROOT, partId: parts[0]!.partId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 60,
  });
  service = new CharacterBoneService({ createId: () => BONE_OTHER });
  project = service.createBone(project, characterId, {
    parentBoneId: BONE_ROOT, name: 'upperArm.R',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 60,
  });
  const { project: layered, layer } = new LayerService().createFromAdaptiveCharacter(
    project, IDS.shot, characterId, { x: 650, y: 450 },
  );
  const address = { shotId: IDS.shot, layerId: layer.id, timeMs: 500 };
  let posed = new CharacterBoneService().applyBonePose(layered, {
    ...address, boneId: BONE_ARM, actionEdit: null,
  }, { 'transform.rotationDeg': 45 });
  posed = new CharacterBoneService().applyBonePose(posed, {
    ...address, boneId: BONE_OTHER, actionEdit: null,
  }, { 'transform.rotationDeg': 20 });
  posed = new CharacterMotionService().apply(posed, {
    ...address, partId: parts[0]!.partId, autoKey: true,
  }, { 'transform.offsetX': 30 });
  const neutral = { shotId: IDS.shot, layerId: layer.id, timeMs: 1000 };
  posed = new CharacterBoneService().applyBonePose(posed, {
    ...neutral, boneId: BONE_ARM, actionEdit: null,
  }, { 'transform.rotationDeg': 0 });
  posed = new CharacterMotionService().apply(posed, {
    ...neutral, partId: parts[0]!.partId, autoKey: true,
  }, { 'transform.offsetX': 0 });
  project = saveCharacterBodyPose(posed, address, '举臂', [parts[0]!.partId], {
    boneIds: [BONE_ARM],
    createId: () => '75000000-0000-4000-8000-0000000002f1',
  });
  const savedCharacter = project.characters.find(({ id }) => id === characterId)!;
  if (savedCharacter.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
  expect(savedCharacter.bodyPoses?.at(-1)?.bones?.map((bone) => bone.boneId)).toEqual([BONE_ARM]);

  editorProjectStore.open('D:/body-pose-bone-scope', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots.find(({ id }) => id === IDS.shot)!;
  const layerValue = shot.layers.find(({ id }) => id === layer.id)!;
  timelineUiStore.seek(875, shot.durationMs);
  selectionStore.select(layer.id);
  selectionStore.selectBone(BONE_ARM);
  const drafts: (AnimationCurveDraft | null)[] = [];
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const boneRotation = (boneId: string): number => {
    const current = editorProjectStore.getSnapshot()!.project;
    const currentShot = current.shots.find(({ id }) => id === IDS.shot)!;
    const evaluated = evaluateShotAtTime(currentShot, 875, current)
      .layers.find((entry) => entry.id === layer.id)!;
    return evaluated.characterBonePose?.find((pose) => pose.boneId === boneId)?.values.rotationDeg
      ?? Number.NaN;
  };
  try {
    await act(async () => root.render(createElement(
      AnimationCurveDraftDispatch.Provider,
      { value: (draft: AnimationCurveDraft | null) => { drafts.push(draft); } },
      createElement(CharacterBodyPoseControl, { snapshot, shot, layer: layerValue }),
    )));
    await act(async () => {
      const section = host.querySelector('details')!;
      section.open = true;
      section.dispatchEvent(new Event('toggle'));
    });
    const boneScopeBox = host.querySelector<HTMLInputElement>(
      'input[aria-label="仅作用于已选骨骼"]',
    )!;
    expect(boneScopeBox.disabled).toBe(false);
    await act(async () => boneScopeBox.click());
    expect(boneScopeBox.checked).toBe(true);

    // A pure-Bone local preview writes only that Bone.
    const previewButton = [...host.querySelectorAll('button')]
      .find((button) => button.textContent === '应用并落键');
    const draft = drafts.at(-1);
    expect(draft?.project).toBeTruthy();
    const plan = (draft!.project.shots.find(({ id }) => id === IDS.shot)!
      .layers.find(({ id }) => id === layer.id)!);
    expect(plan.animationClip?.version).toBe(1);
    const boneKeys = (plan.animationClip as { tracks: { target: { kind: string; boneId?: string }; property: string; keys: { timeMs: number; value: number }[] }[] })
      .tracks.filter((track) => track.target.kind === 'character-bone' &&
        track.property === 'transform.rotationDeg');
    // The unselected Bone is never written at all; the selected one holds the
    // stored pose value at this frame.
    const otherKeys = boneKeys.find((track) => track.target.boneId === BONE_OTHER)!.keys;
    expect(otherKeys.some((key) => key.timeMs === 875)).toBe(false);
    expect(otherKeys.at(-1)!.value).toBeCloseTo(20, 6);
    expect(boneKeys.find((track) => track.target.boneId === BONE_ARM)
      ?.keys.find((key) => key.timeMs === 875)?.value).toBeCloseTo(45, 6);
    // No Part channel was written at this frame by the preview.
    expect((plan.animationClip as { tracks: { target: { kind: string }; keys: { timeMs: number }[] }[] })
      .tracks.some((track) => track.target.kind === 'character-part' &&
        track.keys.some((key) => key.timeMs === 875))).toBe(false);
    // Confirming commits exactly the preview.
    expect(previewButton).toBeDefined();
    await act(async () => previewButton!.click());
    expect(boneRotation(BONE_ARM)).toBeCloseTo(45, 6);
    expect(boneRotation(BONE_OTHER)).toBeCloseTo(20, 6);

    // A pure-Bone save works with no Part selected at all.
    const partBoxes = [...host.querySelectorAll<HTMLInputElement>(
      'details.animation-key-selection input[type="checkbox"]',
    )].filter((input) => !input.getAttribute('aria-label'));
    // Clear every Part checkbox.
    for (const box of partBoxes) {
      if (box.checked) await act(async () => box.click());
    }
    const nameInput = [...host.querySelectorAll('input')]
      .find((input) => input.getAttribute('maxLength') === '64')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(nameInput, '纯骨姿态');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveButton = host.querySelector<HTMLButtonElement>('[data-testid="character-body-pose-save"]')!;
    expect(saveButton.disabled).toBe(false);
    expect(host.querySelector('[data-testid="character-body-pose-bone-save-scope"]')?.textContent)
      .toContain('upperArm.L');
    await act(async () => saveButton.click());
    const character = editorProjectStore.getSnapshot()!.project.characters.find(({ id }) => id === characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
    const saved = character.bodyPoses!.at(-1)!;
    expect(saved.name).toBe('纯骨姿态');
    expect(saved.parts).toEqual([]);
    expect(saved.bones?.map((bone) => bone.boneId)).toEqual([BONE_ARM]);
    // Undo restores the previous library exactly.
    await act(async () => editorProjectStore.undo());
    const undone = editorProjectStore.getSnapshot()!.project.characters
      .find(({ id }) => id === characterId)!;
    if (undone.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
    expect(undone.bodyPoses?.some((pose) => pose.name === '纯骨姿态')).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
