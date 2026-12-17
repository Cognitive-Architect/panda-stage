import { describe, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, evaluateShotAtTime, mapProjectTime } from '../../src/domain';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';
import { editorialAudioForSpan } from '../../src/domain/selectors/editorialAudio';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { planShotMerge, planShotSplit } from '../../src/domain/services/ShotStructureService';
import { buildProject, IDS } from './domain/testProject';

const uuid = (tail: string) => 'ed120000-0000-4000-8000-' + tail.padStart(12, '0');
const eventId = uuid('3'), seq = uuid('4'), tail = uuid('5'), marker = uuid('6'), receipt = uuid('7'), audio = uuid('8');
const cut = 1500;

function seed() {
  const project = buildProject();
  const base = ProjectSchema.parse({ ...project, assets: [...project.assets, { id: audio, kind: 'audio',
    name: '原录音', relativePath: 'assets/rehearsal.wav', mimeType: 'audio/wav', durationMs: 1000 }],
  shots: project.shots.map(shot => ({ ...shot, timelineEvents: [
    { id: uuid('1'), layerId: IDS.layerChar, type: 'opacity', startMs: 1000, endMs: 2000, from: 0.1, to: 1, easing: 'ease-in-out' },
    { id: eventId, layerId: IDS.layerChar, type: 'expression', startMs: cut, endMs: cut, expressionId: IDS.expressionAngry },
  ] })) });
  const voiced = new DialogueService().createManyTimed(base, { shotId: IDS.shot, lines: [{
    text: '跨过切点的台词。', speakerType: 'character', characterId: IDS.character, speakerLayerId: IDS.layerChar,
    audioAssetId: audio, startMs: 1000, endMs: 2000, audioEndMs: 2000,
  }] }).project;
  const feature = saveEditorialSequence(voiced, { id: uuid('9'), name: '正片',
    occurrences: [{ id: uuid('10'), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 3000 }] });
  return saveEditorialSequence(feature, { id: seq, name: '预告',
    occurrences: [{ id: uuid('11'), shotId: IDS.shot, sourceInMs: 1000, sourceOutMs: 2100 },
      { id: tail, shotId: IDS.shot, sourceInMs: 1700, sourceOutMs: 2200 }],
    markers: [{ id: marker, label: '切点后一帧', occurrenceId: uuid('11'), timeMs: 520 }],
  });
}

describe('formal Shot split surgery', () => {
  it('remaps repeated references, carries exact visible state and voice across the cut, then rejoins after reopening', () => {
    const project = seed();
    const before = project.shots[0]!;
    const plan = planShotSplit(project, IDS.shot, cut, receipt);
    expect(plan.issues).toEqual([]);
    expect(plan.references.map(row => row.name)).toEqual(['正片', '预告']);
    const candidate = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const [left, right] = candidate.shots;
    expect(left?.id).toBe(IDS.shot);
    expect(right?.id).toBe(plan.rightId);
    expect(left?.timelineEvents.filter(event => event.type === 'expression')).toEqual([]);
    expect(right?.timelineEvents.filter(event => event.type === 'expression')).toMatchObject([{ startMs: 0, endMs: 0 }]);
    expect(left?.dialogues[0]).toMatchObject({ startMs: 1000, endMs: 1500 });
    expect(right?.dialogues[0]).toMatchObject({ startMs: 0, endMs: 500 });
    for (const at of [1200, 1490, 1500, 1580, 1900]) {
      const first = evaluateShotAtTime(before, at, project).layers.find(layer => layer.id === IDS.layerChar)!;
      const half = (at < cut ? left : right)!;
      const frame = evaluateShotAtTime(half, at < cut ? at : at - cut, candidate);
      const actorId = half.layers.find(layer => layer.source.kind === 'character')?.id;
      const actor = frame.layers.find(layer => layer.id === actorId);
      expect(actor?.opacity).toBeCloseTo(first.opacity, 6);
      expect(actor?.currentExpressionId).toEqual(first.currentExpressionId);
    }
    const trailer = editorialView(candidate, seq);
    expect(mapProjectTime(trailer, 499)).toMatchObject({ shot: { id: left!.id }, shotLocalTimeMs: 1499 });
    expect(mapProjectTime(trailer, 500)).toMatchObject({ shot: { id: right!.id }, shotLocalTimeMs: 0 });
    const [a, b, c] = editorialClock(trailer).spans;
    expect(editorialAudioForSpan(trailer, a!)[0]).toMatchObject({ offsetMs: 0, endMs: 500 });
    expect(editorialAudioForSpan(trailer, b!)[0]).toMatchObject({ offsetMs: 500, endMs: 500 });
    expect(editorialAudioForSpan(trailer, c!)[0]).toMatchObject({ offsetMs: 700, endMs: 300 });
    expect(candidate.editorialSequences?.[1]?.markers?.[0]).toMatchObject({ id: marker, occurrenceId: b!.occurrence?.id, timeMs: 520 });
    const merged = planShotMerge(candidate, receipt);
    expect(merged.issues).toEqual([]);
    expect(merged.project.shots).toEqual(project.shots);
    expect(merged.project.editorialSequences).toEqual(project.editorialSequences);
  });

  it('retains an independently retimed right reference when restoring the original shot', () => {
    const original = seed();
    const split = planShotSplit(original, IDS.shot, cut, receipt);
    const edit = split.project.editorialSequences!.find(sequence => sequence.id === seq)!;
    const [first, second] = edit.occurrences;
    const changed = saveEditorialSequence(split.project, { ...edit, occurrences: edit.occurrences.map(row =>
      row.id === second!.id ? { ...row, rate: 2, reverse: true, dialogueOffsetMs: 60 } : row) });
    const before = editorialClock(editorialView(changed, seq)).durationMs;
    const merged = planShotMerge(ProjectSchema.parse(JSON.parse(JSON.stringify(changed))), receipt);
    expect(merged.issues).toEqual([]);
    expect(merged.project.shots).toEqual(original.shots);
    expect(editorialClock(editorialView(merged.project, seq)).durationMs).toBe(before);
    expect(merged.project.editorialSequences!.find(sequence => sequence.id === seq)?.occurrences.slice(0, 2)).toMatchObject([
      { id: first!.id, shotId: IDS.shot, sourceInMs: 1000, sourceOutMs: 1500 },
      { id: second!.id, shotId: IDS.shot, sourceInMs: 1500, sourceOutMs: 2100, rate: 2, reverse: true, dialogueOffsetMs: 60 },
    ]);
  });

  it('assigns split markers on the actual clock after a faster earlier occurrence', () => {
    const source = seed();
    const withLeadingShot = new ShotService().create(source, { name: '快速前镜', durationMs: 4000 });
    const leading = withLeadingShot.shots.at(-1)!;
    const ref = uuid('31'), rapid = uuid('30');
    const markers = [3499, 3500, 3501].map((timeMs, i) => ({ id: uuid(String(32 + i)),
      label: String(timeMs), timeMs, occurrenceId: ref }));
    const sequenceId = uuid('29');
    const timed = saveEditorialSequence(withLeadingShot, { id: sequenceId, name: '实际剪辑时钟',
      occurrences: [{ id: rapid, shotId: leading.id, sourceInMs: 0, sourceOutMs: 4000, rate: 2 },
        { id: ref, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 3000 }], markers });
    const split = planShotSplit(timed, IDS.shot, cut, receipt);
    expect(split.issues).toEqual([]);
    const sequence = split.project.editorialSequences!.find(row => row.id === sequenceId)!;
    expect(sequence.markers?.map(row => [row.timeMs, row.occurrenceId])).toEqual([
      [3499, ref], [3500, sequence.occurrences[2]!.id], [3501, sequence.occurrences[2]!.id],
    ]);
    expect(editorialClock(editorialView(split.project, sequenceId)).durationMs).toBe(5000);
  });

  it('does not overwrite hand edits after split or attempt to cut an unsupported action', () => {
    const original = seed();
    const preview = planShotSplit(original, IDS.shot, cut, receipt);
    const manuallyEdited = ProjectSchema.parse({ ...preview.project,
      shots: preview.project.shots.map(shot => shot.id === preview.rightId ? { ...shot, name: '手改右段' } : shot) });
    expect(planShotMerge(manuallyEdited, receipt)).toMatchObject({ project: manuallyEdited, issues: [expect.stringContaining('手工')] });
    const shake = ProjectSchema.parse({ ...original, shots: original.shots.map(shot => ({ ...shot,
      timelineEvents: [...shot.timelineEvents, { id: uuid('18'), layerId: IDS.layerChar, type: 'shake',
        startMs: 1300, endMs: 1900, amplitudeX: 3, amplitudeY: 1, frequencyHz: 2 }],
    })) });
    expect(planShotSplit(shake, IDS.shot, cut, receipt)).toMatchObject({ project: shake, issues: [expect.stringContaining('shake')] });
  });
});
