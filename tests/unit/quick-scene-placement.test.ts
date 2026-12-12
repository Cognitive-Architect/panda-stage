import { expect, it } from 'vitest';
import { parseAndPlanAutoScenes } from '../../src/domain';
import { buildProject } from './domain/testProject';
import { applyQuickSceneBatch } from '../../src/renderer/features/shots/quickScenePlacement';

it('batch binds exact semantic matches without overriding explicit choices, and plans precise coordinates', () => {
  const drafts = [
    { id: 'one', text: '镜头：一\n出场：熊猫' },
    { id: 'two', text: '镜头：二\n出场：熊猫' },
    { id: 'three', text: '镜头：三\n出场：熊猫' },
    { id: 'four', text: '镜头：四\n出场：熊猫(笑)' },
  ];
  const project = buildProject();
  const character = project.characters.find(item => item.name === '熊猫')!;
  const choice = { characterId: character.id };
  const next = applyQuickSceneBatch(drafts, { 1: { cast: { 0: choice } }, 3: { cast: { 0: 'skip' } } }, 1, 'cast', 0);
  expect(next[2]?.cast?.[0]).toEqual(choice);
  expect(next[3]?.cast?.[0]).toBe('skip');
  expect(next[4]?.cast).toBeUndefined();
  const source = '镜头：排练\n出场：熊猫[x=100,y=200]\n站位：居中';
  const candidate = parseAndPlanAutoScenes(project, source, { 1: { castPositions: { 0: { x: 543.25, y: 674.5 } } } }).plan!;
  const first = candidate.candidateProject?.shots.find(shot => shot.id === candidate.createdShotIds[0]);
  expect(first?.layers[0]).toMatchObject({ x: 543.25, y: 674.5 });
  const reset = parseAndPlanAutoScenes(project, source, { 1: { stance: '居中' } }).plan!;
  const second = reset.candidateProject?.shots.find(shot => shot.id === reset.createdShotIds[0]);
  expect(second?.layers[0]?.x).toBe(960);
});
