import { describe, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, mapProjectTime, scanAssetReferences } from '../../src/domain';
import { editorialSequence } from '../../src/domain/selectors/editorialClock';
import { editorialAudioForSpan } from '../../src/domain/selectors/editorialAudio';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { editorialSubtitles, inspectSrt, projectEditorialPresentation, saveSequencePresentation,
  saveSequenceSubtitles, sequenceSubtitleCaptions, writeSrt } from '../../src/domain/services/EditorialPresentationService';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { resolveExportScope } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

const id = (suffix: string) => 'e0140000-0000-4000-8000-' + suffix.padStart(12, '0');
const seq = id('1'), profile = id('2'), audioId = id('3');
const sample = '1\n00:00:00,300 --> 00:00:01,100\n第一句。\n\n2\n00:00:01,250 --> 00:00:02,000\n第二句。\n';
function seed() {
  const shots = new ShotService();
  const original = shots.duplicate(buildProject(), IDS.shot);
  const credit = original.shots[1]!;
  const withCredits = shots.setDuration(original, credit.id, 500);
  const prepared = ProjectSchema.parse({ ...withCredits, assets: [...withCredits.assets, { kind: 'audio', id: audioId,
    name: '音乐', relativePath: 'assets/music.wav', mimeType: 'audio/wav', durationMs: 3000 }] });
  const withSequence = saveEditorialSequence(prepared, { id: seq, name: '正片', occurrences: [
    { id: id('4'), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 3000 },
  ], range: { startMs: 200, endMs: 2400 },
  audioMix: { clips: [{ id: id('5'), assetId: audioId, name: '音乐', bus: 'music', startMs: 0, endMs: 3000, offsetMs: 0, gain: 1 }] } });
  return saveSequencePresentation(withSequence, seq, { id: profile, name: '竖版', width: 1080, height: 1920, fit: 'cover',
    introShotId: credit.id, outroShotId: credit.id, centerX: 0.63, subtitleAnchorY: 0.81,
    watermark: { assetId: IDS.assetBg, opacity: 0.75, scale: 0.1 }, grade: { contrast: 1.1, brightness: 1, saturation: 0.8 } });
}

describe('editorial subtitle interchange and packaging', () => {
  it('roundtrips ordinary SRT, shifts picture, music and captions when a head is inserted, and never changes the source', () => {
    const original = seed();
    const parsed = inspectSrt(sample, 3000, IDS.subtitle);
    expect(parsed.issues).toEqual([]);
    expect(writeSrt(parsed.cues)).toEqual({ text: sample.replace(/\n$/u, '') + '\n', omittedStyleCount: 2 });
    const project = saveSequenceSubtitles(original, seq, parsed.cues);
    const before = JSON.stringify(project);
    const { project: view, profile: selected, prependedMs } = projectEditorialPresentation(project, seq, profile);
    expect(prependedMs).toBe(500);
    expect(selected).toMatchObject({ width: 1080, height: 1920, fit: 'cover' });
    expect(resolveExportScope(project, { kind: 'sequence', sequenceId: seq, profileId: profile })).toMatchObject({ durationMs: 4000 });
    expect(resolveExportScope(project, { kind: 'sequence', sequenceId: seq, profileId: profile, selectedRange: true }))
      .toMatchObject({ startMs: 700, endMs: 2900 });
    expect(mapProjectTime(view, 500)).toMatchObject({ shot: { id: IDS.shot }, shotLocalTimeMs: 0 });
    expect(editorialSubtitles(view, seq)[0]).toMatchObject({ startMs: 800, endMs: 1600, anchorY: 0.81 });
    expect(sequenceSubtitleCaptions(view, 799)).toEqual([]);
    expect(sequenceSubtitleCaptions(view, 800)?.[0]).toMatchObject({ text: '第一句。', anchorY: 0.81 });
    expect(editorialSequence(view)?.audioMix?.clips?.[0]).toMatchObject({ startMs: 500, endMs: 3500 });
    expect(editorialAudioForSpan(view, editorialClock(view).spans[0]!)).toEqual([]);
    expect(view.shots[0]?.layers.some(layer => layer.cameraSpace === 'screen' && layer.source.kind === 'asset')).toBe(true);
    expect(scanAssetReferences(project, IDS.assetBg)).toContainEqual(expect.objectContaining({ kind: 'editorial-watermark' }));
    expect(JSON.stringify(project)).toBe(before);
    expect(ProjectSchema.parse(JSON.parse(before)).editorialSequences?.[0]?.presentations?.[0]).toEqual(selected);
  });

  it('only follows bound automatic captions; preserves independent dialogue timing and explicit sequence text', () => {
    const shots = new ShotService();
    const first = shots.setDuration(buildProject(), IDS.shot, 1000);
    const project = shots.create(first, { name: '听者', durationMs: 1200 });
    const source = ProjectSchema.parse({ ...project, assets: [...project.assets, { kind: 'audio', id: audioId,
      name: '对白', relativePath: 'assets/line.wav', mimeType: 'audio/wav', durationMs: 1200 }] });
    const created = new DialogueService().createManyTimed(source, { shotId: IDS.shot, lines: [
      { speakerType: 'narrator', text: '原声字幕', startMs: 100, endMs: 500, offsetMs: 0,
        audioAssetId: audioId, audioEndMs: 500, durationMode: 'auto' },
      { speakerType: 'narrator', text: '独立字幕', startMs: 500, endMs: 900, offsetMs: 400,
        audioAssetId: audioId, audioEndMs: 800, durationMode: 'manual' },
    ] });
    const independent = new DialogueService().createManyTimed(created.project, { shotId: project.shots[1]!.id, lines: [
      { speakerType: 'narrator', text: '较早听者字幕', startMs: 100, endMs: 400, durationMode: 'manual' },
      { speakerType: 'narrator', text: '较晚听者字幕', startMs: 450, endMs: 650, durationMode: 'manual' },
    ] });
    const legacyOverlap = ProjectSchema.parse({ ...independent.project, shots: independent.project.shots.map((shot, index) =>
      index === 1 ? { ...shot, dialogues: shot.dialogues.map((line, position) => position === 0 ?
        { ...line, endMs: 600 } : { ...line, startMs: 200, endMs: 500 }) } : shot) });
    const edit = saveEditorialSequence(legacyOverlap, { id: seq, name: '声音晚出', occurrences: [
      { id: id('6'), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, dialogueOffsetMs: 600 },
      { id: id('7'), shotId: project.shots[1]!.id, sourceInMs: 0, sourceOutMs: 1200 },
    ] });
    const view = ProjectSchema.parse({ ...edit, activeEditorialSequenceId: seq });
    expect(editorialSubtitles(view, seq)).toMatchObject([
      { text: '独立字幕', startMs: 500, endMs: 900 }, { text: '原声字幕', startMs: 700, endMs: 1100 },
      { text: '较早听者字幕', startMs: 1100, endMs: 1600 }, { text: '较晚听者字幕', startMs: 1200, endMs: 1500 },
    ]);
    expect(sequenceSubtitleCaptions(view, 500)).toMatchObject([{ text: '独立字幕' }]);
    expect(sequenceSubtitleCaptions(view, 1050)).toMatchObject([{ text: '原声字幕' }]);
    expect(sequenceSubtitleCaptions(view, 1100)).toMatchObject([{ text: '较早听者字幕' }]);
    expect(sequenceSubtitleCaptions(view, 1250)).toMatchObject([{ text: '较晚听者字幕' }, { text: '较早听者字幕' }]);
    const sequence = view.editorialSequences![0]!;
    const cropped = saveEditorialSequence(view, { ...sequence, occurrences: sequence.occurrences.map((item, index) =>
      index === 1 ? { ...item, sourceInMs: 300 } : item) });
    // Crop gives both visible ranges the same start. The existing native
    // winner still uses the authored clock (later original start), not the longer tail.
    expect(sequenceSubtitleCaptions(cropped, 1150)).toMatchObject([{ text: '较晚听者字幕' }, { text: '较早听者字幕' }]);
    const explicit = saveSequenceSubtitles(view, seq, [{ id: id('8'), text: '外加字幕', startMs: 800, endMs: 900 }]);
    expect(sequenceSubtitleCaptions(explicit, 850)).toMatchObject([{ text: '外加字幕' }]);
    expect(sequenceSubtitleCaptions(explicit, 1050)).toEqual([]);
  });

  it('reports malformed time and inline styles separately without shifting valid cues', () => {
    const result = inspectSrt(sample.replace('第一句。', '<b>第一句。</b>').replace('00:00:02,000', '00:00:09,000'), 3000);
    expect(result.cues).toMatchObject([{ text: '第一句。', startMs: 300, endMs: 1100 }]);
    expect(result.issues).toMatchObject([{ block: 1, message: expect.stringContaining('样式') },
      { block: 2, message: expect.stringContaining('超出') }]);
  });
});
