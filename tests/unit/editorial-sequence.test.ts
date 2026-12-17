import { editorialSourceTime } from '../../src/domain/selectors/editorialTiming';
import { editorialAudioForSpan } from '../../src/domain/selectors/editorialAudio';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { describe, expect, it } from 'vitest';
import { AudioClipService, mapProjectTime, ProjectSchema, ShotService } from '../../src/domain';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { rebindEditorialOccurrence, replaceEditorialOccurrences, saveEditorialSequence, sequencesReferencingShot,
  switchEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { iterateScopedExportFrames, resolveExportScope } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

const shots = new ShotService();
const uuid = (tail: string) => 'fe010000-0000-4000-8000-' + tail.padStart(12, '0');
const featureId = uuid('1'), trailerId = uuid('2'), first = uuid('3'), repeat = uuid('4'), tail = uuid('5');

function seed() {
  const project = shots.duplicate(buildProject(), IDS.shot);
  const other = project.shots[1]!;
  const full = { shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 3000 };
  const late = { shotId: other.id, sourceInMs: 400, sourceOutMs: 1800 };
  const feature = saveEditorialSequence(project, { id: featureId, name: '正片',
    occurrences: [{ ...full, id: uuid('6') }, { ...late, id: uuid('7') }] });
  return saveEditorialSequence(feature, { id: trailerId, name: '预告',
    occurrences: [{ ...full, id: first, sourceOutMs: 1500 }, { ...full, id: repeat, sourceInMs: 500, sourceOutMs: 2600 }, { ...late, id: tail }],
    markers: [{ id: uuid('8'), label: '第二次出现', timeMs: 2000, occurrenceId: repeat }],
    range: { startMs: 1500, endMs: 3500 },
  });
}

describe('editorial occurrence clock', () => {
  it('trims only the second shared reference and maps the same source time in preview and formal export after reopen', () => {
    const baseline = seed();
    const trailer = baseline.editorialSequences![1]!;
    const changes = trailer.occurrences.map(row => row.id !== repeat ? row : { ...row, sourceInMs: 750, sourceOutMs: 2000 });
    const project = replaceEditorialOccurrences(baseline, trailerId, changes);
    const opened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    expect(opened.shots).toEqual(baseline.shots);
    expect(opened.editorialSequences![0]).toEqual(baseline.editorialSequences![0]);
    expect(opened.editorialSequences![1]?.occurrences[0]).toEqual(trailer.occurrences[0]);
    expect(opened.editorialSequences![1]?.markers?.[0]).toMatchObject({ occurrenceId: repeat, timeMs: 1750 });
    const view = editorialView(opened, trailerId);
    expect(mapProjectTime(view, 1499)).toMatchObject({ occurrenceId: first, shotLocalTimeMs: 1499 });
    expect(mapProjectTime(view, 1500)).toMatchObject({ occurrenceId: repeat, shotLocalTimeMs: 750 });
    expect(mapProjectTime(view, 2750)).toMatchObject({ occurrenceId: tail, shotLocalTimeMs: 400 });
    const scope = { kind: 'sequence' as const, sequenceId: trailerId, selectedRange: true };
    const selected = resolveExportScope(opened, scope);
    expect(selected).toMatchObject({ startMs: 1500, endMs: 3500, durationMs: 2000 });
    const frames = [...iterateScopedExportFrames(opened, scope, 24)];
    expect(frames).toHaveLength(48);
    expect(frames[0]).toMatchObject({ sourceTimeMs: 1500, shotId: IDS.shot, shotLocalTimeMs: 750 });
    for (const frame of frames) {
      const preview = mapProjectTime(view, frame.sourceTimeMs ?? frame.timeMs);
      expect(frame).toMatchObject({ shotId: preview.shot?.id, shotLocalTimeMs: preview.shotLocalTimeMs });
    }
  });

  it('slices the same audio differently for repeated picture and retains distinct playback voices', () => {
    const base = seed();
    const audioId = uuid('12');
    const library = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: audioId, kind: 'audio',
      relativePath: 'assets/recording.wav', mimeType: 'audio/wav', name: '记录', durationMs: 1000 }] });
    const project = new AudioClipService().create(library, { shotId: IDS.shot, assetId: audioId, role: 'sfx', startMs: 400 });
    const view = editorialView(project, trailerId);
    const [firstSpan, repeatedSpan] = editorialClock(view).spans;
    const original = editorialAudioForSpan(view, firstSpan!)[0]!;
    const repeated = editorialAudioForSpan(view, repeatedSpan!)[0]!;
    expect(original).toMatchObject({ assetId: audioId, startMs: 400, endMs: 1400, offsetMs: 0 });
    expect(repeated).toMatchObject({ assetId: audioId, startMs: 0, endMs: 900, offsetMs: 100 });
    expect(original.id).not.toEqual(repeated.id);
  });

  it('blocks referenced source removal until rebind, and leaves legacy open and timing unchanged', () => {
    const legacy = buildProject();
    expect(JSON.stringify(ProjectSchema.parse(JSON.parse(JSON.stringify(legacy))))).toEqual(JSON.stringify(legacy));
    expect(switchEditorialSequence(legacy).activeEditorialSequenceId).toBeUndefined();
    expect(mapProjectTime(legacy, 1500)).toMatchObject({ shot: { id: IDS.shot }, shotLocalTimeMs: 1500 });
    const original = seed();
    expect(sequencesReferencingShot(original, IDS.shot).map(item => item.occurrenceIds)).toEqual([[uuid('6')], [first, repeat]]);
    expect(() => shots.remove(original, IDS.shot)).toThrow(/正片.*预告/);
    const other = original.shots[1]!.id;
    const changed = [[featureId, uuid('6')], [trailerId, first], [trailerId, repeat]].reduce((value, [sequenceId, occurrenceId]) =>
      rebindEditorialOccurrence(value, sequenceId!, occurrenceId!, other), original);
    expect(shots.remove(changed, IDS.shot).shots.map(row => row.id)).toEqual([other]);
  });
});

it('keeps the last slow-playback sample inside the exclusive source out point', () => {
  const span = { startMs: 0, endMs: 8504, sourceInMs: 0, sourceOutMs: 1063, rate: 0.125, reverse: false };
  expect(editorialSourceTime(span, 8500)).toBe(1062);
  expect(editorialSourceTime(span, 8500)).toBeLessThan(span.sourceOutMs);
});
