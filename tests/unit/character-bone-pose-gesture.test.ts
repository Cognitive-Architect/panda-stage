import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  evaluateShotAtTime,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import { CharacterBonePoseGesture } from '../../src/renderer/features/canvas/characterBonePoseGesture';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';

const BONE_ROOT = '00000000-0000-4000-8000-000000000301';
const BONE_CHILD = '00000000-0000-4000-8000-000000000302';

function boneRoot(): CharacterBone {
  return {
    id: BONE_ROOT,
    name: '躯干',
    parentBoneId: null,
    restLocal: { x: 320, y: 320, rotationDeg: 0 },
  };
}

function boneChild(): CharacterBone {
  return {
    id: BONE_CHILD,
    name: '上臂',
    parentBoneId: BONE_ROOT,
    restLocal: { x: 120, y: 0, rotationDeg: 0 },
    minDeg: -140,
    maxDeg: 140,
  };
}

function boneFixture(): {
  project: Project;
  shotId: string;
  layerId: string;
  boneId: string;
} {
  const base = buildBoneFixture(3);
  const withTree = withBones(base.project, base.characterId, [boneRoot(), boneChild()]);
  return {
    project: withClip(withTree, base.shotId, base.layerId),
    shotId: base.shotId,
    layerId: base.layerId,
    boneId: BONE_ROOT,
  };
}

function poseRotation(project: Project, layerId: string, boneId: string): number {
  const shot = project.shots[0]!;
  return evaluateShotAtTime(shot, 0, project).layers
    .find(({ id }) => id === layerId)!.characterBonePose!
    .find((candidate) => candidate.boneId === boneId)!.values.rotationDeg;
}

function setup() {
  const fixture = boneFixture();
  const editor = new EditorProjectStore();
  editor.open('D:/test-bone-gesture', fixture.project);
  return { ...fixture, editor };
}

describe('CharacterBonePoseGesture', () => {
  it('previews formal candidates without any revision, dirty or History write', () => {
    const { editor, shotId, layerId, boneId } = setup();
    const gesture = new CharacterBonePoseGesture(
      editor,
      { shotId, layerId, boneId, timeMs: 0 },
      () => true,
    );
    expect(gesture.values).toMatchObject({
      'transform.offsetX': 0,
      'transform.offsetY': 0,
      'transform.rotationDeg': 0,
      'transform.scaleX': 1,
      'transform.scaleY': 1,
    });
    const candidate = gesture.preview({ 'transform.rotationDeg': 45 });
    expect(candidate).not.toBeNull();
    expect(candidate).not.toBe(editor.getSnapshot()!.project);
    expect(editor.getSnapshot()!.revision).toBe(0);
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(poseRotation(editor.getSnapshot()!.project, layerId, boneId)).toBe(0);
  });

  it('commits the last preview exactly once and records one Undo', () => {
    const { editor, shotId, layerId, boneId } = setup();
    const gesture = new CharacterBonePoseGesture(
      editor,
      { shotId, layerId, boneId, timeMs: 0 },
      () => true,
    );
    gesture.preview({ 'transform.rotationDeg': 20 });
    gesture.preview({ 'transform.rotationDeg': 30 });
    const finalCandidate = gesture.preview({ 'transform.rotationDeg': 60 });
    expect(gesture.commit()).toBe('committed');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.getSnapshot()!.project).toEqual(finalCandidate);
    expect(poseRotation(editor.getSnapshot()!.project, layerId, boneId)).toBe(60);
    // A second commit cannot write again.
    expect(gesture.commit()).toBe('stale');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  });

  it('writes nothing for a no-op preview', () => {
    const { editor, shotId, layerId, boneId } = setup();
    const gesture = new CharacterBonePoseGesture(
      editor,
      { shotId, layerId, boneId, timeMs: 0 },
      () => true,
    );
    expect(gesture.preview({ 'transform.rotationDeg': 0 })).toBeNull();
    expect(gesture.commit()).toBe('noop');
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(editor.getSnapshot()!.revision).toBe(0);
  });

  it('cancels without touching the Project', () => {
    const { editor, shotId, layerId, boneId } = setup();
    const before = editor.getSnapshot()!;
    const gesture = new CharacterBonePoseGesture(
      editor,
      { shotId, layerId, boneId, timeMs: 0 },
      () => true,
    );
    gesture.preview({ 'transform.rotationDeg': 75 });
    gesture.cancel();
    expect(gesture.commit()).toBe('stale');
    expect(editor.getSnapshot()!).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  });

  it('turns stale when the Project changes mid-gesture and never writes', () => {
    const { editor, shotId, layerId, boneId } = setup();
    const gesture = new CharacterBonePoseGesture(
      editor,
      { shotId, layerId, boneId, timeMs: 0 },
      () => true,
    );
    gesture.preview({ 'transform.rotationDeg': 45 });
    const otherProject = new CharacterBoneService().applyBonePose(
      editor.getSnapshot()!.project,
      { shotId, layerId, boneId: BONE_CHILD, timeMs: 0 },
      { 'transform.rotationDeg': 10 },
    );
    editor.updateProject(otherProject, '外部修改');
    const undoAfterExternal = editor.history.getSnapshot().undoCount;
    expect(() => gesture.preview({ 'transform.rotationDeg': 90 })).toThrow(/已变化/);
    expect(gesture.commit()).toBe('stale');
    expect(editor.history.getSnapshot().undoCount).toBe(undoAfterExternal);
  });

  it('turns stale when the owning context is no longer current', () => {
    const { editor, shotId, layerId, boneId } = setup();
    let current = true;
    const gesture = new CharacterBonePoseGesture(
      editor,
      { shotId, layerId, boneId, timeMs: 0 },
      () => current,
    );
    gesture.preview({ 'transform.rotationDeg': 45 });
    current = false;
    expect(gesture.isStale()).toBe(true);
    expect(gesture.commit()).toBe('stale');
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(poseRotation(editor.getSnapshot()!.project, layerId, boneId)).toBe(0);
  });

  it('previews the clamped rotation of a limited Bone through the Inspector rule', () => {
    const { editor, shotId, layerId } = setup();
    const gesture = new CharacterBonePoseGesture(
      editor,
      { shotId, layerId, boneId: BONE_CHILD, timeMs: 0 },
      () => true,
    );
    const candidate = gesture.preview({ 'transform.rotationDeg': 250 })!;
    expect(poseRotation(candidate, layerId, BONE_CHILD)).toBe(140);
    expect(gesture.commit()).toBe('committed');
    expect(poseRotation(editor.getSnapshot()!.project, layerId, BONE_CHILD)).toBe(140);
  });
});
