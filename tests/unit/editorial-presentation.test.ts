import { presentationCaptionArea, layoutSubtitleStack, layoutSubtitleText, subtitleStyleOrDefault } from '../../src/shared/preview/subtitle-layout';
import { fitExportRectangle } from '../../src/shared/export-output-profile';
import { describe, expect, it } from 'vitest';
import { DialogueService, evaluateShotAtTime, ProjectSchema, type Project, ShotService, mapProjectTime, scanAssetReferences } from '../../src/domain';
import { editorialSequence } from '../../src/domain/selectors/editorialClock';
import { editorialAudioForSpan } from '../../src/domain/selectors/editorialAudio';
import { resolveCompositionDialogues } from '../../src/domain/composition-playback';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { editorialSubtitles, inspectSrt, inspectPresentationCaptionLayout, projectEditorialPresentation, saveSequencePresentation,
  saveSequenceSubtitles, sequenceSubtitleCaptions, writeSrt } from '../../src/domain/services/EditorialPresentationService';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { editorialMixClips } from '../../src/domain/selectors/editorialMix';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { projectProductPreviewDialogue } from '../../src/renderer/shell/productPreviewModel';
import { resolveExportScope } from '../../src/shared/export-types';
import { resolveSavedSeriesScene, savedReviewTargets } from '../../src/shared/series-saved-scene';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../src/shared/preview/dialogue-subtitle';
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

function visibleCaptions(project: Project, timeMs: number) {
  const frame = mapProjectTime(project, timeMs);
  const shot = frame.shot!;
  const dialogues = resolveCompositionDialogues(project, shot);
  return sequenceSubtitleCaptions(project, timeMs) ?? resolveActiveSubtitleCaptions(project.subtitleStyles,
    buildDialogueSubtitleCues(dialogues), frame.shotLocalTimeMs, { ...shot, dialogues }, project.characters);
}

describe('editorial subtitle interchange and packaging', () => {
  it('reopens a review point after the exact saved intro without shifting the original take', () => {
    const project = seed();
    const root = 'D:/包装.pandastage';
    const [target] = savedReviewTargets(project, root, seq, { rangeOffset: 64, ranges: [{
      status: 'bound', sound: 'unverified',
      declaration: { startFrame: 18, endFrame: 21, occurrenceId: id('4'), note: '开口', disposition: 'unresolved',
        pictureViewed: true, soundListened: false, subtitlesChecked: false, cutsChecked: false },
      position: { frameIndex: 18, outputFrameMs: 750, sequenceTimeMs: 750, sourceTimeMs: 250,
        occurrenceId: id('4'), shotId: IDS.shot, role: 'single' },
    }] }, profile);
    expect(target?.rangeIndex).toBe(64);
    const reopened = { project, projectRoot: root, dirty: false };
    expect(resolveSavedSeriesScene(reopened, target!.scene)).toMatchObject({ projectTimeMs: 750, shotLocalTimeMs: 250 });
    expect(resolveSavedSeriesScene(reopened, { ...target!.scene, profileId: id('99') })).toBeUndefined();
  });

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
    expect(visibleCaptions(view, 500)).toMatchObject([{ text: '独立字幕' }]);
    expect(sequenceSubtitleCaptions(view, 800)).toMatchObject([{ text: '原声字幕' }, { text: '独立字幕' }]);
    expect(sequenceSubtitleCaptions(view, 1050)).toMatchObject([{ text: '原声字幕' }]);
    expect(visibleCaptions(view, 1100)).toMatchObject([{ text: '较早听者字幕' }]);
    expect(visibleCaptions(view, 1250)).toMatchObject([{ text: '较晚听者字幕' }, { text: '较早听者字幕' }]);
    const sequence = view.editorialSequences![0]!;
    const cropped = saveEditorialSequence(view, { ...sequence, occurrences: sequence.occurrences.map((item, index) =>
      index === 1 ? { ...item, sourceInMs: 300 } : item) });
    // Crop gives both visible ranges the same start. The existing native
    // winner still uses the authored clock (later original start), not the longer tail.
    expect(visibleCaptions(cropped, 1150)).toMatchObject([{ text: '较晚听者字幕' }, { text: '较早听者字幕' }]);
    const explicit = saveSequenceSubtitles(view, seq, [{ id: id('8'), text: '外加字幕', startMs: 800, endMs: 900 }]);
    expect(sequenceSubtitleCaptions(explicit, 850)).toMatchObject([{ text: '外加字幕' }]);
    expect(sequenceSubtitleCaptions(explicit, 1050)).toEqual([]);
  });

  it('keeps crosscut captions and automatic mouth on their actual mix clock after unrelated speed or local gain changes', () => {
    const shots = new ShotService();
    let project = shots.setDuration(buildProject(), IDS.shot, 1000);
    for (const durationMs of [500, 750, 1000]) project = shots.create(project, { name: '听者 ' + durationMs, durationMs });
    project = ProjectSchema.parse({ ...project,
      assets: [...project.assets, { kind: 'audio', id: audioId, name: '原声',
        relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000 }],
      characters: project.characters.map(character => character.id === IDS.character ?
        { ...character, mouthOpenAssetId: IDS.assetChar2 } : character),
    });
    const spoken = new DialogueService().createManyTimed(project, { shotId: IDS.shot, lines: [
      { speakerType: 'character', characterId: IDS.character, text: '原声跨镜。', startMs: 100, endMs: 1000,
        audioAssetId: audioId, offsetMs: 100, audioEndMs: 1000, durationMode: 'auto' },
    ] }).project;
    const second = new DialogueService().createManyTimed(spoken, { shotId: spoken.shots[1]!.id, lines: [
      { speakerType: 'narrator', text: '听者接话', startMs: 101, endMs: 200, durationMode: 'manual' },
    ] }).project;
    const listener = new DialogueService().createManyTimed(second, { shotId: second.shots[3]!.id, lines: [
      { speakerType: 'narrator', text: '第四镜自己的字幕', startMs: 200, endMs: 400, durationMode: 'manual' },
    ] }).project;
    const active = { ...listener, activeEditorialSequenceId: seq };
    const elapsedBeforeLast = 2250;
    for (const rate of [1, 0.5, 2]) {
      const view = ProjectSchema.parse(JSON.parse(JSON.stringify(saveEditorialSequence(active, {
        id: seq, name: '正片', occurrences: listener.shots.map((shot, index) => ({
          id: id(String(20 + index)), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs,
          ...(index === 0 ? { dialogueOffsetMs: 750 } : index === 3 ? { rate } : {}),
        })),
        audioMix: { buses: { dialogue: { gain: 1, keys: [
          { timeMs: 899, gain: 1 }, { timeMs: 900, gain: 0 }, { timeMs: 950, gain: 0 }, { timeMs: 951, gain: 1 },
          { timeMs: 1199, gain: 1 }, { timeMs: 1200, gain: 0 }, { timeMs: 1400, gain: 0 }, { timeMs: 1401, gain: 1 },
        ] } } },
      }))));
      expect(editorialMixClips(view)).toMatchObject([{ startMs: 850, endMs: 1750 }]);
      expect(editorialSubtitles(view, seq)).toMatchObject([
        { text: '原声跨镜。', startMs: 850, endMs: 1750 },
        { text: '听者接话', startMs: 1101, endMs: 1200 },
        { text: '第四镜自己的字幕', startMs: elapsedBeforeLast + 200 / rate, endMs: elapsedBeforeLast + 400 / rate },
      ]);
      expect(sequenceSubtitleCaptions(view, 200)).toEqual([]);
      expect(sequenceSubtitleCaptions(view, 850)).toMatchObject([{ text: '原声跨镜。' }]);
      expect(sequenceSubtitleCaptions(view, 1600)).toMatchObject([{ text: '原声跨镜。' }]);
      expect(sequenceSubtitleCaptions(view, elapsedBeforeLast + 200 / rate)).toBeUndefined();
      expect(visibleCaptions(view, elapsedBeforeLast + 200 / rate)).toMatchObject([{ text: '第四镜自己的字幕' }]);
      const sequence = editorialSequence(view)!;
      const slowListener = saveEditorialSequence(view, { ...sequence, occurrences: sequence.occurrences.map(
        (item, index) => index === 1 ? { ...item, rate: 0.5 } : item,
      ) });
      // At sequence 1201 the native 0.5× clock rounds to source 101,
      // even though the exported interchange boundary is sequence 1202.
      expect(sequenceSubtitleCaptions(slowListener, 1200)).toMatchObject([{ text: '原声跨镜。' }]);
      expect(sequenceSubtitleCaptions(slowListener, 1201)).toMatchObject([{ text: '听者接话' }, { text: '原声跨镜。' }]);
      expect(sequenceSubtitleCaptions(slowListener, 1250)).toMatchObject([{ text: '听者接话' }, { text: '原声跨镜。' }]);
      const crosscutReverse = ProjectSchema.parse({ ...view, shots: view.shots.map((shot, index) => index === 1 ? {
        ...shot, dialogues: [...shot.dialogues, { ...shot.dialogues[0]!, id: id('25'),
          text: '倒放镜内仍保留原生优先级', startMs: 150, endMs: 300 }],
      } : shot), editorialSequences: [{ ...sequence, occurrences: sequence.occurrences.map(
        (item, index) => index === 1 ? { ...item, reverse: true } : item,
      ) }] });
      expect(sequenceSubtitleCaptions(crosscutReverse, 1324)).toMatchObject([
        { text: '倒放镜内仍保留原生优先级' }, { text: '听者接话' }, { text: '原声跨镜。' },
      ]);
      const disjointReverse = ProjectSchema.parse({ ...view, shots: view.shots.map((shot, index) => index === 3 ? {
        ...shot, dialogues: [...shot.dialogues, { ...shot.dialogues[0]!, id: id('24'),
          text: '原生较晚起点优先', startMs: 300, endMs: 500 }],
      } : shot), editorialSequences: [{ ...sequence, occurrences: sequence.occurrences.map(
        (item, index) => index === 3 ? { ...item, rate: 1, reverse: true } : item,
      ) }] });
      const reverseTime = elapsedBeforeLast + 649; // exact native source 350
      expect(sequenceSubtitleCaptions(disjointReverse, reverseTime)).toBeUndefined();
      expect(visibleCaptions(disjointReverse, reverseTime)).toMatchObject([
        { text: '原生较晚起点优先' }, { text: '第四镜自己的字幕' },
      ]);
      for (const [timeMs, open] of [[200, false], [849, false], [850, true], [925, false], [951, true]] as const) {
        const frame = mapProjectTime(view, timeMs);
        const preview = projectProductPreviewDialogue(view, frame.shot!,
          evaluateShotAtTime(frame.shot!, frame.shotLocalTimeMs, view), undefined, undefined, frame.occurrenceId);
        const exported = evaluateExportShotAtTime(view, frame.shot!, frame.shotLocalTimeMs,
          undefined, undefined, undefined, undefined, frame.occurrenceId);
        for (const picture of [preview, exported]) {
          expect(picture.layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId === IDS.assetChar2).toBe(open);
        }
      }
    }
  });

  it('reports malformed time and inline styles separately without shifting valid cues', () => {
    const result = inspectSrt(sample.replace('第一句。', '<b>第一句。</b>').replace('00:00:02,000', '00:00:09,000'), 3000);
    expect(result.cues).toMatchObject([{ text: '第一句。', startMs: 300, endMs: 1100 }]);
    expect(result.issues).toMatchObject([{ block: 1, message: expect.stringContaining('样式') },
      { block: 2, message: expect.stringContaining('超出') }]);
  });
});


it('uses the same authored cut, dialogue and mix in horizontal and portrait; only delivery framing and captions change', () => {
  const project = seed();
  const pure = { id: profile, name: '竖版', width: 1080, height: 1920, fit: 'cover' as const, cropPosition: .8, subtitleFit: 'viewport' as const, subtitleAnchorY: .85 };
  const withShared = saveSequenceSubtitles(saveSequencePresentation(project, seq, pure), seq, inspectSrt(sample, 3000, IDS.subtitle).cues);
  const source = editorialSequence(withShared, seq)!;
  const snapshot = JSON.stringify(withShared);
  const output = projectEditorialPresentation(withShared, seq, profile).project;
  const view = editorialSequence(output)!;
  expect(view.occurrences).toEqual(source.occurrences);
  expect(view.audioMix).toEqual(source.audioMix);
  expect(output.shots).toEqual(withShared.shots);
  expect(editorialClock(output).durationMs).toBe(3000);
  expect(view.subtitleViewport).toMatchObject({ cropPosition: .8, subtitleAnchorY: .85 });
  expect(inspectPresentationCaptionLayout(output)?.findings.map(row => row.truncated)).toEqual([false, false]);
  const area = presentationCaptionArea(output.width, output.height, view.subtitleViewport!);
  const crop = fitExportRectangle(output.width, output.height, pure.width, pure.height, 'crop', .8);
  expect(crop.x + area.x * crop.scale).toBeCloseTo(64.8);
  expect(crop.x + (area.x + area.width) * crop.scale).toBeCloseTo(1015.2);
  const caption = visibleCaptions(output, 500)[0]!;
  const box = layoutSubtitleStack([{...caption, anchorY: .85}], output.height, area)[0]!;
  const two = layoutSubtitleStack([caption, { ...caption, id: 'other', text: '另一条' }], output.height, area, .85);
  expect(two.every(row => !row.overcrowded)).toBe(true);
  expect(two[0]!.y >= two[1]!.y + two[1]!.height || two[1]!.y >= two[0]!.y + two[0]!.height).toBe(true);
  const pinned = layoutSubtitleStack([{ ...caption, anchorY: .1 }, { ...caption, id: 'automatic' }], output.height, area, .85);
  expect(pinned[0]!.y).toBeLessThan(pinned[1]!.y);

  expect(crop.y + box.y * crop.scale).toBeGreaterThan(0);
  expect(crop.y + (box.y + box.height) * crop.scale).toBeLessThan(1920);
  expect(layoutSubtitleText(caption.text, subtitleStyleOrDefault(caption.style), area).width).toBeLessThan(area.width);
  const hidden = saveSequencePresentation(withShared, seq, { ...pure, hideSubtitles: true });
  expect(sequenceSubtitleCaptions(projectEditorialPresentation(hidden, seq, profile).project, 500)).toEqual([]);
  expect(editorialSubtitles(hidden, seq)).toEqual(editorialSubtitles(withShared, seq));
  const sharedEdit = saveSequenceSubtitles(ProjectSchema.parse({ ...withShared,
    shots: withShared.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
      layer.id === IDS.layerAsset ? { ...layer, x: layer.x + 25 } : layer) })),
  }), seq, editorialSubtitles(withShared, seq).map(cue => ({ ...cue, text: cue.text + '!' })));
  const updatedPortrait = projectEditorialPresentation(sharedEdit, seq, profile).project;
  expect(updatedPortrait.shots).toEqual(sharedEdit.shots);
  expect(updatedPortrait.shots).not.toEqual(output.shots);
  expect(sequenceSubtitleCaptions(updatedPortrait, 500)?.[0]?.text).toBe(editorialSubtitles(sharedEdit, seq)[0]!.text);
  expect(sequenceSubtitleCaptions(output, 500)?.[0]?.text).not.toBe(editorialSubtitles(sharedEdit, seq)[0]!.text);
  expect(JSON.stringify(withShared)).toBe(snapshot);
  expect(ProjectSchema.parse(output).editorialSequences?.find(row => row.id === seq)?.subtitleViewport).toEqual(view.subtitleViewport);
});

it('anchors the delivery watermark inside each actual crop with unchanged margins and source', () => {
  const project = seed();
  const before = JSON.stringify(project);
  // Independently worked bounds: portrait source covers 607.5×1080;
  // the 1920×600 profile instead crops the vertical axis.
  const cases = [
    { width: 1080, height: 1920, cropPosition: 0, x: 540.675, y: 998.1140625 },
    { width: 1080, height: 1920, cropPosition: .5, x: 1196.925, y: 998.1140625 },
    { width: 1080, height: 1920, cropPosition: 1, x: 1853.175, y: 998.1140625 },
    { width: 1920, height: 600, cropPosition: 0, x: 1708.8, y: 510 },
    { width: 1920, height: 600, cropPosition: .5, x: 1708.8, y: 750 },
    { width: 1920, height: 600, cropPosition: 1, x: 1708.8, y: 990 },
    { width: 1920, height: 1080, cropPosition: 0, x: 1708.8, y: 961.2 },
  ];
  for (const { width, height, cropPosition, x, y } of cases) {
    const saved = saveSequencePresentation(project, seq, { id: profile, name: '交付', width, height, fit: 'cover', cropPosition,
      watermark: { assetId: IDS.assetBg, scale: .1, opacity: 1 } });
    const { project: packaged } = projectEditorialPresentation(saved, seq, profile);
    const shot = packaged.shots.find(shot => shot.id === IDS.shot)!;
    const mark = shot.layers.find(layer => layer.name === '交付水印')!;
    expect(mark.cameraSpace).toBe('screen');
    expect(mark.x).toBeCloseTo(x);
    expect(mark.y).toBeCloseTo(y);
    const preview = evaluateShotAtTime(shot, 0, packaged);
    const rendered = evaluateExportShotAtTime(packaged, shot, 0);
    for (const evaluated of [preview, rendered]) {
      const layer = evaluated.layers.find(layer => layer.id === mark.id)!;
      expect(layer.x).toBeCloseTo(x);
      expect(layer.y).toBeCloseTo(y);
    }
  }
  expect(JSON.stringify(project)).toBe(before);
});
