// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  CharacterBoneService,
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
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
import { retargetRig, TARGET_ARM, TARGET_MIRROR_ARM, TARGET_ROOT } from '../helpers/characterBoneRetargetFixtures';

const BONE_ROOT = '75000000-0000-4000-8000-000000000201';
const BONE_ARM = '75000000-0000-4000-8000-000000000202';
const BONE_OTHER = '75000000-0000-4000-8000-000000000203';

it.each(['X', 'Y'] as const)('preserves the other axis through mirrored %s preview, apply and History (#1569 F01)', async axis => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const rig = retargetRig();
  const selected = axis === 'X' ? 'transform.offsetX' : 'transform.offsetY';
  const untouched = axis === 'X' ? 'transform.offsetY' : 'transform.offsetX';
  const target = { shotId: IDS.shot, layerId: rig.targetLayerId, boneId: TARGET_MIRROR_ARM, actionEdit: null };
  const service = new CharacterBoneService();
  const first = service.applyBonePose(rig.project, { ...target, timeMs: 0 }, { [untouched]: 10 });
  const keyed = service.applyBonePose(first, { ...target, timeMs: 1000 }, { [untouched]: 30 });
  const project = ProjectSchema.parse({ ...keyed, characters: keyed.characters.map(character =>
    character.id === rig.targetId ? { ...character, bodyPoses: [{ id: BONE_ARM, name: 'Offset', parts: [],
      bones: [{ boneId: TARGET_ARM, properties: { [selected]: 10 } }],
    }] } : character) });
  editorProjectStore.open('D:/mirror-offset-pose', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots[0]!;
  const layer = shot.layers.find(entry => entry.id === rig.targetLayerId)!;
  timelineUiStore.seek(500, shot.durationMs);
  selectionStore.select(layer.id);
  selectionStore.selectBone(TARGET_MIRROR_ARM);
  const host = document.createElement('div');
  const root = createRoot(host);
  const draft = vi.fn();
  try {
    await act(async () => root.render(createElement(AnimationCurveDraftDispatch.Provider, { value: draft },
      createElement(CharacterBodyPoseControl, { snapshot, shot, layer }))));
    await act(async () => {
      const section = host.querySelector('details')!;
      section.open = true;
      section.dispatchEvent(new Event('toggle'));
    });
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="仅作用于已选骨骼"]')!.click());
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="镜像预览姿势"]')!.click());
    const preview = (draft.mock.lastCall![0] as AnimationCurveDraft).project;
    const pose = (current: typeof project) => evaluateShotAtTime(current.shots[0]!, 500, current).layers
      .find(entry => entry.id === rig.targetLayerId)!.characterBonePose!
      .find(entry => entry.boneId === TARGET_MIRROR_ARM)!.values;
    expect(pose(preview)).toMatchObject(axis === 'X' ? { offsetX: -10, offsetY: 20 } : { offsetX: 20, offsetY: 10 });
    const track = (clip: typeof layer.animationClip) => clip?.version === 1
      ? clip.tracks.find(entry => entry.target.kind === 'character-bone' &&
        entry.target.boneId === TARGET_MIRROR_ARM && entry.property === untouched) : undefined;
    expect(track(layer.animationClip)?.keys.map(key => key.timeMs)).toEqual([0, 1000]);
    expect(track(preview.shots[0]!.layers.find(entry => entry.id === layer.id)?.animationClip))
      .toEqual(track(layer.animationClip));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '应用并落键')!.click());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(preview);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await act(async () => editorProjectStore.undo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(snapshot.project);
    await act(async () => editorProjectStore.redo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(preview);
  } finally {
    await act(async () => root.unmount());
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('shows the local in-place result for an ambiguous mirror destination (#1541 R04)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const rig = retargetRig();
  const duplicated = new CharacterBoneService({ createId: () => BONE_OTHER }).createBone(rig.project, rig.targetId, {
    parentBoneId: TARGET_ROOT, name: 'upperArm.R', restLocal: { x: 0, y: 0, rotationDeg: 0 },
  });
  const project = ProjectSchema.parse({ ...duplicated, characters: duplicated.characters.map(character =>
    character.id === rig.targetId ? { ...character, bodyPoses: [{ id: BONE_ARM, name: '抬臂', parts: [],
      bones: [{ boneId: TARGET_ARM, properties: { 'transform.rotationDeg': 28 } }],
    }] } : character) });
  editorProjectStore.open('D:/ambiguous-bone-pose', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots[0]!;
  const layer = shot.layers.find(entry => entry.id === rig.targetLayerId)!;
  timelineUiStore.seek(500, shot.durationMs);
  const host = document.createElement('div');
  const root = createRoot(host);
  const draft = vi.fn();
  try {
    await act(async () => root.render(createElement(AnimationCurveDraftDispatch.Provider, { value: draft },
      createElement(CharacterBodyPoseControl, { snapshot, shot, layer }))));
    await act(async () => {
      const section = host.querySelector('details')!;
      section.open = true;
      section.dispatchEvent(new Event('toggle'));
    });
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="镜像预览姿势"]')!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toContain('对应骨骼不唯一，已原位镜像：upperArm.L');
    const preview = draft.mock.lastCall![0] as AnimationCurveDraft;
    const result = evaluateShotAtTime(preview.project.shots[0]!, 500, preview.project).layers
      .find(entry => entry.id === rig.targetLayerId)!;
    expect(result.characterBonePose?.find(entry => entry.boneId === TARGET_ARM)?.values.rotationDeg).toBe(-28);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it.each(['bone', 'part', 'both'] as const)('applies %s scope exactly and invalidates changed selections (#1541 R05)', async mode => {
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
    const partBox = host.querySelector<HTMLInputElement>('details.animation-key-selection input[type="checkbox"]:not([aria-label])')!;
    const partScopeBox = host.querySelector<HTMLInputElement>('input[aria-label="仅作用于已选部件"]')!;
    if (mode !== 'bone') {
      await act(async () => partBox.click());
      await act(async () => partScopeBox.click());
    }
    if (mode !== 'part') await act(async () => boneScopeBox.click());

    // A pure-Bone local preview writes only that Bone.
    const applyButton = () => [...host.querySelectorAll('button')]
      .find((button) => button.textContent === '应用并落键');
    expect(applyButton()).toBeDefined();
    const beforeBone = boneRotation(BONE_ARM);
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
    const selectedKey = boneKeys.find((track) => track.target.boneId === BONE_ARM)
      ?.keys.find((key) => key.timeMs === 875);
    if (mode === 'part') expect(selectedKey).toBeUndefined();
    else expect(selectedKey?.value).toBeCloseTo(45, 6);
    // No Part channel was written at this frame by the preview.
    expect((plan.animationClip as { tracks: { target: { kind: string }; keys: { timeMs: number }[] }[] })
      .tracks.some((track) => track.target.kind === 'character-part' &&
        track.keys.some((key) => key.timeMs === 875))).toBe(mode !== 'bone');
    // Changing the selected Bone clears the draft even before confirmation.
    await act(async () => selectionStore.selectBone(BONE_OTHER));
    expect(applyButton()).toBeUndefined();
    expect(drafts.at(-1)).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await act(async () => selectionStore.selectBone(BONE_ARM));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="body-pose-card"]')!.click());
    // Empty selection stays local and cannot widen to the whole body.
    if (mode === 'part') {
      await act(async () => partBox.click());
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="body-pose-card"]')!.click());
      expect(applyButton()).toBeUndefined();
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('选择');
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
      await act(async () => partBox.click());
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="body-pose-card"]')!.click());
    }
    // Confirming commits exactly the preview.
    expect(applyButton()).toBeDefined();
    await act(async () => applyButton()!.click());
    expect(boneRotation(BONE_ARM)).toBeCloseTo(mode === 'part' ? beforeBone : 45, 6);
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
