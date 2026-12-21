import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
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

it('describes the dialogue that was actually checked in the selected output take', () => {
  const base = buildProjectWithAnimation(), original = base.shots[0]!;
  const [lineId, activeId, takeId, sequenceId, firstId, secondId] = Array.from({ length: 6 }, () => randomUUID());
  const line = { id: lineId!, speakerType: 'narrator' as const, text: '留步', startMs: 0, endMs: 250,
    subtitleStyleId: original.defaultSubtitleStyleId };
  const shot = { ...original, dialogues: [line] };
  const old = { ...shot, dialogues: [{ ...line, text: '快走' }] };
  const project = ProjectSchema.parse({ ...base, shots: [shot], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '成片', occurrences: [
      { id: firstId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 250 },
      { id: secondId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 250, takeId },
    ] }], shotTakes: [{ shotId: shot.id, activeId, takes: [{ id: activeId, name: '编辑演法', overrides: [] },
      { id: takeId, name: '旧演法', overrides: shotTakeOverrides(shot, old) }] }] });
  let description: unknown;
  const requireLine = (occurrenceId: string) => rehearsalRequiredCues(project, [shot.id],
    [{ kind: 'dialogue', id: line.id, shotId: shot.id, location: { sequenceId: sequenceId!, occurrenceId } }],
    (_, target) => { description = target; });
  expect(requireLine(secondId!)).toMatchObject([{ error: expect.stringContaining('同期录音') }]);
  expect(description).toEqual({ shotName: shot.name, occurrence: 2, takeName: '旧演法', cueName: '快走' });
  expect(requireLine(randomUUID())).toMatchObject([{ error: expect.stringContaining('确切出镜') }]);
  expect(description).toEqual({ shotName: shot.name });
});
