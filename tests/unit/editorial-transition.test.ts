import { describe, expect, it } from 'vitest';
import { AudioClipService, mapProjectTime, ProjectSchema, ShotService } from '../../src/domain';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';
import { editorialTransitionWeights, placeEditorialOccurrences } from '../../src/domain/selectors/editorialTiming';
import { editorialAudioForSpan } from '../../src/domain/selectors/editorialAudio';
import { replaceEditorialOccurrences, saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { iterateScopedExportFrames, resolveExportScope } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

const id = (tail: string) => 'e0120000-0000-4000-8000-' + tail.padStart(12, '0');
const seq = id('1'), clipA = id('2'), clipB = id('3'), asset = id('4');
function seed() {
  const shots = new ShotService();
  const original = shots.duplicate(shots.setDuration(buildProject(), IDS.shot, 4000), IDS.shot);
  const doc = ProjectSchema.parse({ ...original, assets: [...original.assets, { kind: 'audio', id: asset, name: '片段',
    relativePath: 'assets/clip.wav', mimeType: 'audio/wav', durationMs: 1500 }] });
  const right = doc.shots[1]!;
  const voiced = new AudioClipService().create(doc, { shotId: right.id, assetId: asset, role: 'sfx', startMs: 1200 });
  return saveEditorialSequence(voiced, { id: seq, name: '叠化剪法', occurrences: [
    { id: clipA, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 4000 },
    { id: clipB, shotId: right.id, sourceInMs: 0, sourceOutMs: 4000, transitionIn: { kind: 'dissolve', durationMs: 1000 } },
  ] });
}

describe('rate and transition clock', () => {
  it('overlaps two four-second sources for one second with both exactly sampled in the middle', () => {
    const source = seed();
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(source)));
    const view = editorialView(reopened, seq);
    const target = { kind: 'sequence' as const, sequenceId: seq };
    expect(resolveExportScope(view, target).durationMs).toBe(7000);
    expect(mapProjectTime(view, 2999)).toMatchObject({ occurrenceId: clipA, shotLocalTimeMs: 2999 });
    const middle = mapProjectTime(view, 3500);
    expect(middle).toMatchObject({ occurrenceId: clipB, shotLocalTimeMs: 500, transition: {
      outgoingOccurrenceId: clipA, outgoingTimeMs: 3500, progress: 0.5,
    } });
    expect(editorialTransitionWeights('dissolve', middle.transition!.progress)).toMatchObject({ from: 1, to: 0.5 });
    expect(editorialTransitionWeights('flash', 0.5)).toMatchObject({ from: 0, to: 0, fill: '#fff' });
    expect(editorialTransitionWeights('wipe', 0.5)).toMatchObject({ from: 1, to: 1, wipe: 0.5 });
    expect(mapProjectTime(view, 4000).transition).toBeUndefined();
    expect([...iterateScopedExportFrames(view, target, 24)]).toHaveLength(168);
  });

  it('reverses a timed occurrence and its own source audio, without altering the other occurrence', () => {
    const original = seed();
    const seqDoc = original.editorialSequences![0]!;
    const clipped = replaceEditorialOccurrences(original, seq, seqDoc.occurrences.map(row => row.id !== clipB ? row : {
      ...row, rate: 2, reverse: true, sourceInMs: 200, sourceOutMs: 3000,
      transitionIn: { kind: 'wipe', durationMs: 2000 },
    }));
    const view = editorialView(clipped, seq);
    const [a, b] = editorialClock(view).spans;
    expect(a?.occurrence).toEqual(seqDoc.occurrences[0]);
    expect(b).toMatchObject({ rate: 2, reverse: true, transitionMs: 1399 });
    expect(mapProjectTime(view, b!.startMs)).toMatchObject({ occurrenceId: clipB, shotLocalTimeMs: 2999 });
    const sound = editorialAudioForSpan(view, b!);
    expect(sound).toMatchObject([{ startMs: 150, endMs: 900, playbackRate: 2, reverse: true, offsetMs: 0, sourceEndMs: 1500 }]);
    expect(placeEditorialOccurrences([...clipped.editorialSequences![0]!.occurrences, { ...a!.occurrence!, id: id('9'),
      transitionIn: { kind: 'dissolve', durationMs: 1500 } }]).at(-1)?.transitionMs).toBe(0);
  });
});
