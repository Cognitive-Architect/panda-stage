import { expect, it } from 'vitest';
import { ProjectSchema, evaluateShotAtTime, type Project } from '../../src/domain';
import { ComicPerfCueSchema, ComicListenerTrialAuthorizationSchema } from '../../src/domain/models/comicPerfCue';
import { rehearseComicPerfCue } from '../../src/domain/services/ComicPerfCueService';
import { listenerEndLeadFixture } from '../helpers/listenerEndLeadFixture';
import { IDS } from './domain/testProject';
import { randomUUID } from 'node:crypto';

it('projects an explicit lead before the selected dialogue end without altering other occurrences or authored keys', () => {
  const { source, listener, bystander, dialogueId, authored } = listenerEndLeadFixture();
  const shot = source.shots[0]!, selection = { dialogueId, listenerLayerId: listener, expressionId: IDS.expressionAngry,
    knowledge: 'heard' as const, holdFrames: 4, beforeEndFrames: 8 };
  const trial = (mode: 'immediate' | 'pause-two', model = source) => rehearseComicPerfCue(model, shot.id, { listenerExpression: { ...selection, mode } });
  expect(trial('immediate').shots[0]!.timelineEvents.filter(row => row.layerId === listener).map(row => row.startMs)).toEqual([667, 833]);
  expect(trial('pause-two').shots[0]!.timelineEvents.filter(row => row.layerId === listener).map(row => row.startMs)).toEqual([750, 917]);
  const early = trial('immediate');
  const expressionAt = (model: Project, layerId: string, timeMs: number) => evaluateShotAtTime(model.shots[0]!, timeMs, model)
    .layers.find(layer => layer.id === layerId)?.currentExpressionId;
  expect(expressionAt(early, listener, 625)).toBe(IDS.expressionNormal);
  expect(expressionAt(early, listener, 667)).toBe(IDS.expressionAngry);
  expect(expressionAt(early, listener, 833)).toBe(IDS.expressionNormal);
  for (const timeMs of [625, 667, 750, 833, 917]) {
    expect(expressionAt(early, bystander, timeMs)).toBe(expressionAt(source, bystander, timeMs));
    expect(expressionAt(early, IDS.layerChar, timeMs)).toBe(expressionAt(source, IDS.layerChar, timeMs));
  }
  expect(early.shots[0]!.timelineEvents.find(row => row.id === authored.id)).toEqual(authored);
  expect(() => rehearseComicPerfCue(source, shot.id, { listenerExpression: { ...selection, beforeEndFrames: 40, mode: 'immediate' } })).toThrow();
  expect(() => rehearseComicPerfCue(source, shot.id, { listenerExpression: { ...selection, beforeEndFrames: 3, mode: 'pause-two' } })).toThrow();
  const handEdited = ProjectSchema.parse({ ...source, shots: source.shots.map(row => ({ ...row, timelineEvents: [...row.timelineEvents,
    { ...authored, id: randomUUID(), layerId: listener, startMs: 750, endMs: 750 }] })) });
  expect(() => trial('immediate', handEdited)).toThrow(/表演|保护/u);
  const locked = ProjectSchema.parse({ ...source, shots: source.shots.map(row => ({ ...row,
    layers: row.layers.map(layer => layer.id === listener ? { ...layer, locked: true } : layer) })) });
  expect(() => trial('immediate', locked)).toThrow(/可编辑/u);
  const shorter = ProjectSchema.parse({ ...source, shots: source.shots.map(row => ({ ...row,
    audioClips: row.audioClips.map(clip => ({ ...clip, endMs: 900 })) })) });
  expect(() => trial('immediate', shorter)).toThrow(/核对录音/u);
  const { dialogueId: ignored, ...selectionWithoutDialogue } = selection; void ignored;
  expect(ComicPerfCueSchema.safeParse({ listenerExpression: { ...selectionWithoutDialogue,
    eventTrigger: { kind: 'action', eventId: randomUUID() }, mode: 'immediate' } }).success).toBe(false);
  expect(ComicListenerTrialAuthorizationSchema.safeParse({ channel: 'expression', shotId: shot.id, selection }).success).toBe(true);
  const reparsed = ProjectSchema.parse(JSON.parse(JSON.stringify(early)));
  expect(expressionAt(reparsed, listener, 667)).toBe(IDS.expressionAngry);
});
