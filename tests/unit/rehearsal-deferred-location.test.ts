import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { locateRehearsalDeferredBeat } from '../../src/domain/services/RehearsalAdoption';
import type { RehearsalDeferredBeat } from '../../src/shared/desktop-automation-rehearsal-api';
import { buildProject, IDS } from './domain/testProject';

it('locates the recorded current occurrence rather than another same-source shot, with native rate and reverse', () => {
  const base = buildProject(), sequenceId = randomUUID(), first = randomUUID(), second = randomUUID(), takeId = randomUUID(), active = randomUUID();
  const beat: RehearsalDeferredBeat = {
    shotId: IDS.shot, kind: 'secondary-sound', startMs: 900, endMs: 1000, label: '笑声', reason: '先保留同期对白',
    location: { sequenceId, occurrenceId: second },
  };
  const project = (reverse?: true) => ProjectSchema.parse({
    ...base, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '剪法', occurrences: [
      { id: first, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1100 },
      { id: second, shotId: IDS.shot, sourceInMs: 500, sourceOutMs: 1500, rate: 2, reverse, takeId },
    ] }],
    shotTakes: [{ shotId: IDS.shot, activeId: active, takes: [
      { id: active, name: '当前', overrides: [] },
      { id: takeId, name: '这次出镜指定', overrides: [] },
    ] }],
  });
  const current = project();
  expect(locateRehearsalDeferredBeat(current, beat)).toEqual({ kind: 'occurrence', timeMs: 1300 });
  expect(locateRehearsalDeferredBeat(project(true), beat)).toEqual({ kind: 'occurrence', timeMs: 1350 });
  expect(locateRehearsalDeferredBeat(current, { ...beat, location: undefined })).toEqual({ kind: 'source', timeMs: 900 });
  expect(locateRehearsalDeferredBeat({ ...current, shotTakes: [] }, beat)).toBeUndefined();
  expect(locateRehearsalDeferredBeat({ ...current, activeEditorialSequenceId: undefined }, beat)).toBeUndefined();
  expect(locateRehearsalDeferredBeat(current, { ...beat, startMs: 499 })).toBeUndefined();
  expect(locateRehearsalDeferredBeat(current, { ...beat, startMs: 901, endMs: 902 })).toBeUndefined();
  expect(locateRehearsalDeferredBeat(current, { ...beat, location: { sequenceId, occurrenceId: randomUUID() } })).toBeUndefined();
});
