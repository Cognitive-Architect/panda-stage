import { expect, it } from 'vitest';
import { previewMuseCausalReview } from '../../../src/domain/scene/museAdaptation';
import { saveEditorialReveal, inspectEditorialKnowledgeAt } from '../../../src/domain/services/EditorialRevealService';
import { museWatchFixture } from '../../helpers/museWatchFixture';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { IDS } from './testProject';

it('traces both ways, distinguishes seeing a watch from knowing who repaired it and finds an earlier reaction', async () => {
  const { project, sourceId, sequenceId, occurrences, review } = museWatchFixture();
  const initial = structuredClone(project);
  const first = occurrences[0]!;
  const frame = (sourceTimeMs: number) => ({ kind: 'frame' as const, shotId: first.shotId, occurrenceId: first.id, sourceTimeMs });
  const clueId = crypto.randomUUID();
  const saved = saveEditorialReveal(project, sequenceId, { id: clueId, name: '表', sourceClue: { sourceId, clueKey: 'watch' },
    happens: frame(0), audienceTargetMs: 2500,
    knowledge: [{ kind: 'character', characterId: IDS.character, at: frame(200), state: 'saw' },
      { kind: 'character', characterId: IDS.character, at: frame(240), state: 'confirmed', inference: true }],
    evidence: [{ id: crypto.randomUUID(), at: frame(500), note: '刻痕', channel: 'picture', disposition: 'review', disclosure: 'hint' }],
    reactions: [{ id: crypto.randomUUID(), at: frame(300), note: '认出手法', characterId: IDS.character,
      storyFunction: 'setup', disclosure: 'strong-inference', disposition: 'review' }],
    directorNote: '示例判断', audienceFeedback: '示例反馈' });
  const reopened = await saveAndReopenProject(saved);
  const trace = previewMuseCausalReview(reopened, reopened.genesisScriptSources![0]!, review).trace;
  expect(trace.clues.map(clue => clue.key)).toEqual(['watch','effect']);
  expect(trace.suspected.map(clue => clue.clueKey)).toEqual(['guess']);
  expect(trace.filmed.map(row => row.occurrenceId)).toEqual(occurrences.map(row => row.id));
  expect(trace.events.map(row => row.storyFunction)).toEqual(['first-sight', 'setup', undefined, 'handover', 'reversal']);
  expect(trace.events[0]).toMatchObject({ finding: 'intentional-early' });
  expect(trace.earliest).toMatchObject({ channel: 'reaction', atMs: 300, shotId: first.shotId });
  expect(trace.knowledge.filter(row => row.basis === 'source-plan')).toMatchObject([
    { state: 'opportunity', atMs: 200 }, { state: 'confirmed', atMs: 2500 }]);
  expect(inspectEditorialKnowledgeAt(reopened, sequenceId, { clueId, characterId: IDS.character, occurrenceId: first.id, atMs: 400 }))
    .toMatchObject({ status: 'recorded', state: 'saw' });
  expect(trace.feedback).toEqual([{ name: '表', directorNote: '示例判断', audienceFeedback: '示例反馈' }]);
  expect(project).toEqual(initial);
});

it('keeps missing media unknown and never navigates to a stale locator', () => {
  const { project, review } = museWatchFixture();
  const { trace } = previewMuseCausalReview(project, project.genesisScriptSources![0]!, review, false, new Map());
  expect(trace.events.every(row => row.finding === 'unknown' && !row.location)).toBe(true);
  expect(trace.earliest).toBeUndefined();
});
