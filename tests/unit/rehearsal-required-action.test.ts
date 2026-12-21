import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { rehearsalRequiredCues } from '../../src/domain/services/RehearsalAdoption';
import { RehearsalAdoptionProofSchema, type RehearsalRequiredCue } from '../../src/shared/desktop-automation-rehearsal-api';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

it('requires the action to survive the exact current occurrence and pins its take on successful checks', () => {
  const base = buildProjectWithAnimation();
  const [actionId, eventId, sequenceId, trimmedId, fullId, activeId, takeId] = Array.from({ length: 7 }, () => randomUUID());
  const withoutAction = { ...base.shots[0]! };
  const shot = { ...withoutAction, timelineEvents: [{ type: 'character-action', id: eventId, actionId,
    layerId: IDS.layerChar, startMs: 500, endMs: 750 }] };
  const trimmed = { id: trimmedId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 300 };
  const full = { id: fullId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 750, takeId };
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId, shots: [shot],
    characters: base.characters.map(row => row.id === IDS.character ? { ...row, actions: [
      { id: actionId, name: '闪开', animationId: IDS.animation, placement: { offsetX: 0, offsetY: 0, scale: 1 } },
    ] } : row), editorialSequences: [{ id: sequenceId, name: '剪法', occurrences: [trimmed, full] }],
    shotTakes: [{ shotId: shot.id, activeId, takes: [{ id: activeId, name: '当前', overrides: [] },
      { id: takeId, name: '另一演法', overrides: [] }] }] });
  const required: RehearsalRequiredCue = { kind: 'action', shotId: shot.id, id: eventId! };
  const check = (occurrenceId: string) => rehearsalRequiredCues(project, [shot.id], [
    { ...required, location: { sequenceId: sequenceId!, occurrenceId } },
  ]);

  expect(check(trimmedId!)).toMatchObject([{ error: expect.stringContaining('完整保留区间') }]);
  expect(rehearsalRequiredCues(project, [shot.id], [required])).toMatchObject([{ error: expect.stringContaining('确切出镜') }]);
  const lone = ProjectSchema.parse({ ...project,
    editorialSequences: [{ ...project.editorialSequences![0]!, occurrences: [trimmed] }] });
  expect(rehearsalRequiredCues(lone, [shot.id], [required])).toMatchObject([{ error: expect.stringContaining('完整保留区间') }]);
  expect(RehearsalAdoptionProofSchema.parse(check(fullId!))).toMatchObject([{
    startMs: 500, endMs: 750, appearance: { sequenceId, occurrenceId: fullId, takeId },
  }]);
});
