// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  CharacterMotionService, CharacterService, LayerService, evaluateShotAtTime, planCharacterBodyPose,
  resolveLayerVisualParts, saveCharacterBodyPose,
} from '../../src/domain';
import { CharacterBodyPoseControl } from '../../src/renderer/features/properties/CharacterBodyPoseControl';
import { AnimationCurveDraftDispatch } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './domain/testProject';

/** One Character with a two-key arm and leg pose captured at the middle frame. */
function poseRig() {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2);
  const base = new CharacterService().createAdaptiveParts(buildProject(), { name: 'Actor', parts });
  const { project, layer } = new LayerService().createFromAdaptiveCharacter(
    base, IDS.shot, base.characters.at(-1)!.id, { x: 650, y: 450 },
  );
  const address = { shotId: IDS.shot, layerId: layer.id, timeMs: 500 };
  const motion = new CharacterMotionService();
  let posed = motion.apply(project, { ...address, partId: parts[0]!.partId, autoKey: true },
    { 'transform.offsetX': 35 });
  posed = motion.apply(posed, { ...address, partId: parts[1]!.partId, autoKey: true },
    { 'transform.offsetX': 25 });
  // A second key keeps the captured pose distinct from the later apply frame.
  posed = motion.apply(posed, { ...address, timeMs: 1000, partId: parts[0]!.partId, autoKey: true },
    { 'transform.offsetX': 0 });
  posed = motion.apply(posed, { ...address, timeMs: 1000, partId: parts[1]!.partId, autoKey: true },
    { 'transform.offsetX': 0 });
  const captured = saveCharacterBodyPose(posed, address, '基础姿态',
    [parts[0]!.partId, parts[1]!.partId], () => '75000000-0000-4000-8000-000000000099');
  const character = captured.characters.find((candidate) => candidate.id === base.characters.at(-1)!.id)!;
  const savedPoseId = character.mode === 'adaptive-parts' ? character.bodyPoses?.at(-1)?.id : undefined;
  if (!savedPoseId) throw new Error('Missing saved body pose.');
  return { project: captured, layerId: layer.id, shotId: IDS.shot, timeMs: 875,
    armPartId: parts[0]!.partId, legPartId: parts[1]!.partId, savedPoseId };
}

function partTx(project: Parameters<typeof evaluateShotAtTime>[2], layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots.find((entry) => entry.id === IDS.shot)!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  return resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!.imageTransform!.tx;
}

it('replans a pose preview with the scope of this operation and commits exactly that scope', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const rig = poseRig();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const preview = vi.fn();
  const button = (name: string) => [...host.querySelectorAll('button')].find(entry => entry.textContent === name);
  const partCheckboxes = () => [...host.querySelectorAll<HTMLInputElement>('details.animation-key-selection input[type="checkbox"]')]
    .filter((input) => !input.getAttribute('aria-label'));
  try {
    editorProjectStore.open('D:/body-pose-scope', rig.project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = rig.project.shots.find((entry) => entry.id === IDS.shot)!;
    const layer = shot.layers.find((entry) => entry.id === rig.layerId)!;
    await act(async () => {
      timelineUiStore.seek(875, shot.durationMs);
      root.render(createElement(AnimationCurveDraftDispatch.Provider, { value: preview },
        createElement(CharacterBodyPoseControl, { snapshot, shot, layer })));
    });
    await act(async () => {
      const section = host.querySelector('details')!;
      section.open = true;
      section.dispatchEvent(new Event('toggle'));
    });
    // Choose only the arm as the local scope.
    const [armBox] = partCheckboxes();
    await act(async () => armBox!.click());
    expect(armBox!.checked).toBe(true);
    // Full-body preview first: both Parts are planned.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="body-pose-card"]')!.click());
    expect(button('应用并落键')).toBeDefined();
    const fullBodyDraft = preview.mock.lastCall?.[0] as { project: unknown } | null;
    expect(fullBodyDraft).not.toBeNull();
    // Toggling the local scope must replan with the NEW scope, never the stale
    // full-body plan, and the commit must not touch the unselected leg.
    const scopeToggle = host.querySelector<HTMLInputElement>('[aria-label="仅作用于已选部件"]')!;
    await act(async () => scopeToggle.click());
    expect(scopeToggle.checked).toBe(true);
    const scopedDraft = preview.mock.lastCall?.[0] as { project: typeof rig.project } | null;
    expect(scopedDraft).not.toBeNull();
    expect(scopedDraft!.project).not.toBe(fullBodyDraft!.project);
    const legBefore = partTx(editorProjectStore.getSnapshot()!.project, rig.layerId, rig.legPartId, 875);
    const armBefore = partTx(editorProjectStore.getSnapshot()!.project, rig.layerId, rig.armPartId, 875);
    await act(async () => button('应用并落键')!.click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const applied = editorProjectStore.getSnapshot()!.project;
    expect(partTx(applied, rig.layerId, rig.legPartId, 875)).toBeCloseTo(legBefore, 6);
    expect(partTx(applied, rig.layerId, rig.armPartId, 875)).not.toBeCloseTo(armBefore, 6);
    // One confirm is one History entry; undo restores the captured project exactly.
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()?.project).toEqual(rig.project);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('clears a stale local draft when the Part selection changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const rig = poseRig();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const preview = vi.fn();
  const button = (name: string) => [...host.querySelectorAll('button')].find(entry => entry.textContent === name);
  const partCheckboxes = () => [...host.querySelectorAll<HTMLInputElement>('details.animation-key-selection input[type="checkbox"]')]
    .filter((input) => !input.getAttribute('aria-label'));
  try {
    editorProjectStore.open('D:/body-pose-scope-stale', rig.project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = rig.project.shots.find((entry) => entry.id === IDS.shot)!;
    const layer = shot.layers.find((entry) => entry.id === rig.layerId)!;
    await act(async () => {
      timelineUiStore.seek(0, shot.durationMs);
      root.render(createElement(AnimationCurveDraftDispatch.Provider, { value: preview },
        createElement(CharacterBodyPoseControl, { snapshot, shot, layer })));
    });
    await act(async () => {
      const section = host.querySelector('details')!;
      section.open = true;
      section.dispatchEvent(new Event('toggle'));
    });
    const [armBox, legBox] = partCheckboxes();
    await act(async () => armBox!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="body-pose-card"]')!.click());
    const scopeToggle = host.querySelector<HTMLInputElement>('[aria-label="仅作用于已选部件"]')!;
    await act(async () => scopeToggle.click());
    expect(button('应用并落键')).toBeDefined();
    // Changing the selection invalidates the draft made from the old scope.
    await act(async () => legBox!.click());
    expect(button('应用并落键')).toBeUndefined();
    expect(button('取消预览')).toBeUndefined();
    expect(preview.mock.lastCall?.[0]).toBeNull();
    const before = editorProjectStore.getSnapshot()!;
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('treats an explicitly empty Part scope as an error instead of a full-body write', () => {
  const rig = poseRig();
  const address = { shotId: rig.shotId, layerId: rig.layerId, timeMs: 875 };
  const before = rig.project;
  expect(() => planCharacterBodyPose(before, address, rig.savedPoseId, { partIds: [] }))
    .toThrow(/选择要应用的部件/);
  // No project object was produced by the rejected call.
  expect(before).toBe(rig.project);
});
