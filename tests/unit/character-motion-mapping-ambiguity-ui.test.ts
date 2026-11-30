// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { migrateProject } from '../../src/domain';
import { AnimationCurveDraftDispatch, type AnimationCurveDraft } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { CharacterMotionMappingControl } from '../../src/renderer/features/properties/CharacterMotionMappingControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { IDS } from './domain/testProject';
import { SEMANTIC_ACTION_ID, buildSemanticRig } from '../helpers/characterSemanticSlotFixtures';

it('shows the slot ambiguity notice, then previews and applies the author\'s manual choice', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = buildSemanticRig({
    source: [
      { displayName: 'Source arm', boneName: 'upper arm L' },
      { displayName: 'Source hand', boneName: 'hand L' },
    ],
    target: [
      { displayName: 'First arm', boneName: 'upper arm L' },
      { displayName: 'Second arm', boneName: 'upper arm L' },
      { displayName: 'Only hand', boneName: 'hand L' },
    ],
  });
  const [armId, handId] = rig.sourcePartIds;
  const [, secondArm, onlyHand] = rig.targetPartIds;
  editorProjectStore.open('D:/test-1528-mapping-ambiguity', rig.project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots.find(({ id }) => id === IDS.shot)!;
  const layer = snapshot.project.shots
    .flatMap(({ layers }) => layers)
    .find(({ id }) => id === rig.layerId)!;
  timelineUiStore.seek(0, shot.durationMs);
  const drafts: (AnimationCurveDraft | null)[] = [];
  const element = document.createElement('div');
  const root = createRoot(element);
  const render = () => root.render(createElement(AnimationCurveDraftDispatch.Provider,
    { value: (draft: AnimationCurveDraft | null) => { drafts.push(draft); } },
    createElement(CharacterMotionMappingControl, { snapshot, shot, layer })));
  try {
    await act(async () => render());
    const sourceSelect = element.querySelector('select')!;
    await act(async () => {
      sourceSelect.value = `${rig.sourceId}:${SEMANTIC_ACTION_ID}`;
      sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const notice = element.querySelector('[data-testid="character-motion-mapping-ambiguity"]');
    expect(notice?.textContent).toContain('手动选择目标部件');
    expect(notice?.closest('fieldset')?.textContent).toContain('Source arm');

    const ruleSelects = element.querySelectorAll<HTMLSelectElement>('fieldset select');
    expect(ruleSelects).toHaveLength(2);
    expect(ruleSelects[0]!.value).toBe('');
    await act(async () => {
      ruleSelects[0]!.value = secondArm!;
      ruleSelects[0]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(element.querySelector('[data-testid="character-motion-mapping-ambiguity"]')).toBeNull();

    const previewButton = [...element.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === '预览映射')!;
    expect(previewButton.disabled).toBe(false);
    await act(async () => previewButton.click());
    expect(drafts.at(-1)?.project).toBeTruthy();

    const applyButton = [...element.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === '应用到当前实例')!;
    await act(async () => applyButton.click());
    const target = editorProjectStore.getSnapshot()!.project.characters
      .find(({ id }) => id === rig.targetId)!;
    if (target.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
    const saved = target.motionMappings![0]!.rules;
    expect(saved.find((rule) => rule.sourcePartId === armId)?.targetPartId).toBe(secondArm);
    expect(saved.find((rule) => rule.sourcePartId === handId)?.targetPartId).toBe(onlyHand);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('keeps the same-name target unpaired and does not repeat the ambiguity in the preview notice (#1530 F03)',
  async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const rig = buildSemanticRig({
      source: [
        { displayName: 'Left arm', boneName: 'upper arm L' },
        { displayName: 'Left hand', boneName: 'hand L' },
      ],
      target: [
        // Same display name as the source arm, but `upperArm.L` is doubled.
        { displayName: 'Left arm', boneName: 'upper arm L' },
        { displayName: 'Spare arm', boneName: 'upper arm L' },
        { displayName: 'Left hand', boneName: 'hand L' },
      ],
    });
    const [armId, handId] = rig.sourcePartIds as [string, string];
    const [, , targetHand] = rig.targetPartIds as [string, string, string];
    editorProjectStore.open('D:/test-1530-f03-mapping-ambiguity', rig.project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots.find(({ id }) => id === IDS.shot)!;
    const layer = snapshot.project.shots
      .flatMap(({ layers }) => layers)
      .find(({ id }) => id === rig.layerId)!;
    timelineUiStore.seek(0, shot.durationMs);
    const drafts: (AnimationCurveDraft | null)[] = [];
    const element = document.createElement('div');
    const root = createRoot(element);
    const render = () => root.render(createElement(AnimationCurveDraftDispatch.Provider,
      { value: (draft: AnimationCurveDraft | null) => { drafts.push(draft); } },
      createElement(CharacterMotionMappingControl, { snapshot, shot, layer })));
    try {
      await act(async () => render());
      const sourceSelect = element.querySelector('select')!;
      await act(async () => {
        sourceSelect.value = `${rig.sourceId}:${SEMANTIC_ACTION_ID}`;
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });

      // One panel, and exactly one permanent per-rule ambiguity line.
      expect(element.querySelectorAll('[data-testid="character-motion-mapping"]')).toHaveLength(1);
      const ambiguityLines = () => element.querySelectorAll(
        '[data-testid="character-motion-mapping-ambiguity"]');
      expect(ambiguityLines()).toHaveLength(1);
      expect(ambiguityLines()[0]!.closest('fieldset')?.textContent).toContain('Left arm');

      // No silent pairing: the same-named target Part is not pre-selected.
      const ruleSelects = () => element.querySelectorAll<HTMLSelectElement>('fieldset select');
      expect(ruleSelects()).toHaveLength(2);
      expect(ruleSelects()[0]!.value).toBe('');
      await act(async () => {
        ruleSelects()[1]!.value = targetHand!;
        ruleSelects()[1]!.dispatchEvent(new Event('change', { bubbles: true }));
      });

      // Preview leaves the arm ambiguous; the transient notice must not repeat
      // the permanent ambiguity fact.
      const previewButton = [...element.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === '预览映射')!;
      expect(previewButton.disabled).toBe(false);
      await act(async () => previewButton.click());
      expect(drafts.at(-1)?.project).toBeTruthy();
      expect(ambiguityLines()).toHaveLength(1);
      const transient = [...element.querySelectorAll<HTMLParagraphElement>('p[role="status"]')]
        .find((paragraph) => !paragraph.dataset.testid);
      expect(transient?.textContent).toContain('保留目标现状');
      expect(transient?.textContent).not.toContain('多个部件对应同一语义部位');
      expect(transient?.textContent).not.toContain('手动选择目标部件');

      const applyButton = [...element.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === '应用到当前实例')!;
      await act(async () => applyButton.click());
      const project = editorProjectStore.getSnapshot()!.project;
      const target = project.characters.find(({ id }) => id === rig.targetId)!;
      if (target.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
      const saved = target.motionMappings![0]!.rules;
      expect(saved.find((rule) => rule.sourcePartId === armId)?.targetPartId).toBeUndefined();
      expect(saved.find((rule) => rule.sourcePartId === handId)?.targetPartId).toBe(targetHand);

      const reopened = migrateProject(JSON.parse(JSON.stringify(project)));
      expect(reopened).toEqual(project);
      const reopenedTarget = reopened.characters.find(({ id }) => id === rig.targetId)!;
      if (reopenedTarget.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
      expect(reopenedTarget.motionMappings![0]!.rules).toEqual(saved);
    } finally {
      await act(async () => root.unmount());
      editorProjectStore.clear();
      vi.unstubAllGlobals();
    }
  });
