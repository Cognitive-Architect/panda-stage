// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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
