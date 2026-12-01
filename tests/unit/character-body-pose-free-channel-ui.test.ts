// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
  duplicateCharacterActionForInstance,
  saveCharacterBodyPose,
  upsertCharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { CharacterBodyPoseControl } from '../../src/renderer/features/properties/CharacterBodyPoseControl';
import { AnimationCurveDraftDispatch } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ARM = '76000000-0000-4000-8000-000000000031';
const EVENT_ARM = '76000000-0000-4000-8000-000000000032';
const COPY_ARM = '76000000-0000-4000-8000-000000000033';
const POSE_ID = '76000000-0000-4000-8000-000000000034';

interface FreeChannelRig {
  project: Project;
  characterId: string;
  layerId: string;
  armPartId: string;
  legPartId: string;
  poseId: string;
}

/**
 * #1530 F04: a leg pose exists, and the playhead sits inside a private copy that
 * drives only the arm. Confirming the pose must write the free leg channel to
 * the base Layer Clip, never into that unrelated private action.
 */
function freeChannelRig(): FreeChannelRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 70, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 70, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '空闲通道角色', parts });
  const characterId = created.characters.at(-1)!.id;
  const [armPartId, legPartId] = parts.map((part) => part.partId) as [string, string];
  const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 650, y: 450 });
  let project = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [{
        id: ACTION_ARM, name: '手臂动作', kind: 'layered' as const,
        tracks: [{
          partId: armPartId,
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 1000, value: 30, interpolationToNext: 'linear' as const },
          ],
        }],
      }],
    }),
  });
  const captureAddress = { shotId: IDS.shot, layerId: placed.layer.id, timeMs: 500 };
  const motion = new CharacterMotionService();
  let posed = motion.apply(project, { ...captureAddress, partId: legPartId, autoKey: true },
    { 'transform.offsetX': 25 });
  posed = motion.apply(posed, { ...captureAddress, timeMs: 1000, partId: legPartId, autoKey: true },
    { 'transform.offsetX': 0 });
  project = saveCharacterBodyPose(posed, captureAddress, '腿部姿态', [legPartId], () => POSE_ID);
  // Private copy of the arm action `[0, 1000)` at the playhead is the auto-route trap.
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_ARM, startMs: 0, endMs: 1000,
  }, () => EVENT_ARM);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: placed.layer.id,
    eventId: EVENT_ARM,
  }, () => COPY_ARM).project;
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const poseId = character?.mode === 'adaptive-parts' ? character.bodyPoses?.at(-1)?.id : undefined;
  if (!poseId) throw new Error('Missing saved body pose.');
  return { project, characterId, layerId: placed.layer.id, armPartId, legPartId, poseId };
}

function privateCopy(project: Project, characterId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const action = character && character.mode === 'adaptive-parts'
    ? (character.actions ?? []).find((candidate) => candidate.id === COPY_ARM)
    : undefined;
  if (!action || !('kind' in action)) throw new Error('Missing private copy.');
  return action;
}

function baseClip(project: Project, layerId: string) {
  const clip = project.shots[0]!.layers.find((layer) => layer.id === layerId)?.animationClip;
  return clip?.version === 1 ? clip : undefined;
}

it('confirms a free-channel pose into the base Layer Clip with one History entry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const rig = freeChannelRig();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const draft = vi.fn();
  const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name);
  try {
    editorProjectStore.open('D:/pose-free-channel', rig.project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = rig.project.shots[0]!;
    const layer = shot.layers.find((entry) => entry.id === rig.layerId)!;
    await act(async () => {
      timelineUiStore.seek(875, shot.durationMs);
      root.render(createElement(AnimationCurveDraftDispatch.Provider, { value: draft },
        createElement(CharacterBodyPoseControl, { snapshot, shot, layer })));
    });
    await act(async () => {
      const section = host.querySelector('details')!;
      section.open = true;
      section.dispatchEvent(new Event('toggle'));
    });
    const copyBefore = privateCopy(rig.project, rig.characterId);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="body-pose-card"]')!.click());
    expect(draft.mock.lastCall?.[0]).not.toBeNull();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    // Cancel writes nothing.
    await act(async () => button('取消预览')!.click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="body-pose-card"]')!.click());
    await act(async () => button('应用并落键')!.click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const applied = editorProjectStore.getSnapshot()!.project;
    // The write landed on the base Layer Clip, not inside the private action.
    expect(baseClip(applied, rig.layerId)?.tracks.some((track) =>
      track.target.kind === 'character-part' && track.target.partId === rig.legPartId)).toBe(true);
    expect(privateCopy(applied, rig.characterId)).toEqual(copyBefore);
    // Save/reopen keeps both the base write and the untouched private copy.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(applied)));
    expect(baseClip(reopened, rig.layerId)).toEqual(baseClip(applied, rig.layerId));
    expect(privateCopy(reopened, rig.characterId)).toEqual(copyBefore);
    // One Undo restores the exact pre-apply project.
    await act(async () => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(rig.project);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    timelineUiStore.seek(0, 3000);
    vi.unstubAllGlobals();
  }
});
