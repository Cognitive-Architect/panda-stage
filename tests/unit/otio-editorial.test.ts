import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { ProjectSchema, ShotService, mapProjectTime } from '../../src/domain';
import { exportEditorialOtio, importEditorialOtio } from '../../src/domain/editorial/otio';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { editorialSequence, editorialView } from '../../src/domain/selectors/editorialClock';
import { editorialMixClips } from '../../src/domain/selectors/editorialMix';
import { buildProject, IDS } from './domain/testProject';

const id = (suffix: string) => 'e0190000-0000-4000-8000-' + suffix.padStart(12, '0');
const seq = id('1'), first = id('2'), second = id('3'), gap = id('4'), repeat = id('5');
function editable(withGap = true) {
  const original = buildProject();
  const simple = ProjectSchema.parse({ ...original, shots: original.shots.map(shot => ({
    ...shot, durationMs: 4000, layers: shot.layers.filter(layer => layer.id === IDS.layerBg),
  })) });
  const service = new ShotService();
  const duplicate = service.duplicate(simple, IDS.shot);
  const project = service.create(duplicate, { name: '空隙', durationMs: 500 });
  return saveEditorialSequence(project, { id: seq, name: '可交换剪法', occurrences: [
    { id: first, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 4000 },
    { id: second, shotId: duplicate.shots[1]!.id, sourceInMs: 0, sourceOutMs: 4000,
      transitionIn: { kind: 'dissolve', durationMs: 1000 } },
    ...(withGap ? [{ id: gap, shotId: project.shots[2]!.id, sourceInMs: 0, sourceOutMs: 350, exchange: { gap: true } },
      { id: repeat, shotId: IDS.shot, sourceInMs: 100, sourceOutMs: 900 }] : []),
  ] });
}

describe('OpenTimelineIO editorial interchange', () => {
  it.each([-4000, 4000, 500])('preserves dialogue offset %s as native occurrence metadata without reviving muted time', offset => {
    const original = editable(false);
    const audio = id('981'), clipId = id('982');
    const voiced = ProjectSchema.parse({ ...original, assets: [...original.assets, { id: audio, name: '完整对白',
      kind: 'audio', relativePath: 'voice.wav', mimeType: 'audio/wav', sha256: 'a'.repeat(64), durationMs: 4000 }],
      shots: original.shots.map(shot => shot.id === IDS.shot ? { ...shot, audioClips: [{
        id: clipId, assetId: audio, name: '完整对白', role: 'dialogue', startMs: 0, endMs: 4000, offsetMs: 0, volume: 1,
      }] } : shot) });
    const source = saveEditorialSequence(voiced, { id: seq, name: '偏移对白', occurrences: [
      { id: first, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 4000, dialogueOffsetMs: offset },
    ] });
    const current = editorialMixClips(editorialView(source, seq));
    expect(current?.length).toBe(Math.abs(offset) === 4000 ? 0 : 1);
    const exported = exportEditorialOtio(source, seq, { includeAudio: true });
    const imported = importEditorialOtio(source, exported.text);
    expect(editorialSequence(imported.project, imported.sequenceId)?.occurrences[0]?.dialogueOffsetMs).toBe(offset);
    const audible = editorialMixClips(editorialView(imported.project, imported.sequenceId));
    expect(audible).toEqual(current);
    expect(imported.findings).toEqual([]);
    const older = JSON.parse(exported.text);
    delete older.metadata.PandaStage.sequenceId;
    delete older.tracks.children[0].children[0].metadata.PandaStage.dialogueOffsetMs;
    const withoutOffset = importEditorialOtio(source, JSON.stringify(older));
    expect(editorialSequence(withoutOffset.project, withoutOffset.sequenceId)?.occurrences[0]?.dialogueOffsetMs).toBe(offset);
    expect(editorialMixClips(withoutOffset.project)).toEqual(current);
    const unrelated = saveEditorialSequence(source, { id: id('984'), name: '同一出现的其他剪法',
      occurrences: [{ id: first, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 4000, dialogueOffsetMs: 125 }] });
    const ambiguous = importEditorialOtio(unrelated, JSON.stringify(older));
    expect(ambiguous.findings).toContainEqual(expect.objectContaining({ occurrenceId: first, details: expect.stringContaining('对白偏移') }));

    const external = importEditorialOtio({ ...source, id: id('983') }, exported.text);
    expect(external.findings).toContainEqual(expect.objectContaining({ occurrenceId: first,
      details: expect.stringContaining('对白偏移') }));
  });

  it.each([false, true])('keeps an exported zero dialogue offset after the original changes (audio tracks: %s)', includeAudio => {
    const root = editable(false), audioId = id('985');
    const source = ProjectSchema.parse({ ...root, assets: [...root.assets, { id: audioId, name: '原对白',
      kind: 'audio', relativePath: 'voice.wav', mimeType: 'audio/wav', sha256: 'a'.repeat(64), durationMs: 4000 }],
      shots: root.shots.map(shot => shot.id === IDS.shot ? { ...shot, audioClips: [{
        id: id('986'), assetId: audioId, name: '原对白', role: 'dialogue', startMs: 0, endMs: 4000, offsetMs: 0, volume: 1,
      }] } : shot) });
    const exported = exportEditorialOtio(source, seq, { includeAudio });
    const sequences = source.editorialSequences!;
    const updated = saveEditorialSequence(source, { ...sequences[0]!,
      occurrences: sequences[0]!.occurrences.map(row => row.id === first ? { ...row, dialogueOffsetMs: 4000 } : row) });
    const result = importEditorialOtio(updated, exported.text);
    expect(editorialSequence(result.project, result.sequenceId)?.occurrences[0]?.dialogueOffsetMs).toBe(0);
    expect(editorialMixClips(result.project)).toMatchObject([{ assetId: audioId, role: 'dialogue', startMs: 0, endMs: 4000 }]);
    expect(editorialSequence(result.project, result.sequenceId)?.audioMix).toBeUndefined();
    expect(result.findings).toEqual([]);
  });

  it('keeps two four-second clips at seven seconds with valid OTIO handles and preserves editable repeats and gaps', async () => {
    const project = editable(false);
    const clean = exportEditorialOtio(project, seq);
    expect(clean.durationMs).toBe(7000);
    const parsed = JSON.parse(clean.text);
    const [a, transition, b] = parsed.tracks.children[0].children;
    expect(a).toMatchObject({ OTIO_SCHEMA: 'Clip.2', source_range: { duration: { value: 84, rate: 24 } },
      media_references: { DEFAULT_MEDIA: { available_range: { duration: { value: 96, rate: 24 } } } } });
    expect(transition).toMatchObject({ OTIO_SCHEMA: 'Transition.1', in_offset: { value: 12 }, out_offset: { value: 12 } });
    expect(b).toMatchObject({ source_range: { start_time: { value: 12 }, duration: { value: 84 } } });
    const decorated = editable();
    const withGap = exportEditorialOtio(decorated, seq);
    if (process.env.PANDA_STAGE_OTIO_FIXTURE) await writeFile(process.env.PANDA_STAGE_OTIO_FIXTURE, withGap.text);
    const restored = importEditorialOtio(decorated, withGap.text);
    expect(restored.durationMs).toBe(8150);
    const cut = editorialSequence(restored.project, restored.sequenceId)!;
    expect(cut.occurrences.map(row => row.id)).toEqual([first, second, gap, repeat]);
    expect(cut.occurrences[0]?.shotId).toBe(cut.occurrences[3]?.shotId);
    expect(mapProjectTime(restored.project, 3500)).toMatchObject({ occurrenceId: second,
      transition: { outgoingOccurrenceId: first, outgoingTimeMs: 3500, progress: 0.5 } });
    expect(cut.occurrences[2]).toMatchObject({ sourceInMs: 0, sourceOutMs: 350, exchange: { gap: true } });
    expect(cut.occurrences[3]).toMatchObject({ sourceInMs: 100, sourceOutMs: 900 });
    expect(exportEditorialOtio(restored.project, restored.sequenceId).durationMs).toBe(8150);
    expect(decorated.editorialSequences).toHaveLength(1);
  });

  it('uses an externally trimmed standard range instead of stale private source points', () => {
    const project = editable(false);
    const parsed = JSON.parse(exportEditorialOtio(project, seq).text);
    // Edit the cut without touching Panda Stage identity or its private ranges.
    const [a] = parsed.tracks.children[0].children;
    parsed.tracks.children[0].children = [a];
    a.source_range.start_time.value = 24;
    a.source_range.duration.value = 48;
    const result = importEditorialOtio(project, JSON.stringify(parsed));
    expect(result.durationMs).toBe(2000);
    expect(editorialSequence(result.project, result.sequenceId)?.occurrences).toMatchObject([
      { id: first, shotId: IDS.shot, sourceInMs: 1000, sourceOutMs: 3000 },
    ]);
  });

  it('does not import native shot audio twice but preserves a deliberate extra copy', () => {
    const root = editable(false), audioId = id('30'), clipId = id('31');
    const audio = { id: audioId, kind: 'audio', name: '台词', relativePath: 'assets/voices/line.wav',
      mimeType: 'audio/wav', durationMs: 4000, sha256: 'a'.repeat(64) };
    const project = ProjectSchema.parse({ ...root, assets: [...root.assets, audio],
      shots: root.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot, audioClips: [{
        id: clipId, name: '台词', assetId: audioId, role: 'dialogue', startMs: 0, endMs: 3000, offsetMs: 0, volume: 1,
      }] }) });
    const parsed = JSON.parse(exportEditorialOtio(project, seq, { includeAudio: true }).text);
    const result = importEditorialOtio(project, JSON.stringify(parsed));
    expect(editorialMixClips(result.project)).toMatchObject([{ assetId: audioId, role: 'dialogue' }]);
    expect(editorialSequence(result.project, result.sequenceId)?.audioMix).toBeUndefined();
    const audioTrack = parsed.tracks.children.find((value: { kind: string }) => value.kind === 'Audio');
    const disabled = structuredClone(parsed);
    disabled.tracks.children[1].enabled = false;
    const silence = importEditorialOtio(project, JSON.stringify(disabled));
    expect(editorialMixClips(silence.project)).toEqual([]);
    expect(silence.findings).toContainEqual(expect.objectContaining({ details: expect.stringContaining('音轨已禁用') }));
    expect(editorialMixClips(editorialView(project, seq))).toHaveLength(1);

    const trimmed = structuredClone(parsed);
    const importedClip = trimmed.tracks.children[1].children[0];
    delete importedClip.metadata.PandaStage;
    importedClip.source_range.duration.value -= 1;
    const inspected = importEditorialOtio(project, JSON.stringify(trimmed));
    expect(editorialMixClips(inspected.project)).toHaveLength(1);
    expect(inspected.findings).toContainEqual(expect.objectContaining({ occurrenceId: 'audio:2:1',
      details: expect.stringContaining('未叠加') }));
    const explicit = importEditorialOtio(project, JSON.stringify(trimmed), { relink: { 'audio:2:1': audioId } });
    expect(editorialMixClips(explicit.project)).toHaveLength(2);

    const ambiguousCopy = structuredClone(parsed);
    const unmarked = structuredClone(audioTrack);
    delete unmarked.children[0].metadata.PandaStage;
    for (const audioTracks of [[unmarked, audioTrack], [audioTrack, unmarked]]) {
      ambiguousCopy.tracks.children = [parsed.tracks.children[0], ...audioTracks];
      const restored = importEditorialOtio(project, JSON.stringify(ambiguousCopy));
      expect(editorialMixClips(restored.project)).toMatchObject([{ assetId: audioId, role: 'dialogue' }]);
      expect(editorialSequence(restored.project, restored.sequenceId)?.audioMix).toBeUndefined();
      expect(restored.findings).toContainEqual(expect.objectContaining({ details: expect.stringContaining('未叠加') }));
    }

    for (const marked of [false, true]) for (const disabledTrack of [false, true]) {
      const disabledCopy = structuredClone(marked ? audioTrack : unmarked);
      (disabledTrack ? disabledCopy : disabledCopy.children[0]).enabled = false;
      for (const audioTracks of [[unmarked, disabledCopy], [disabledCopy, unmarked]]) {
        const restored = importEditorialOtio(project, JSON.stringify({ ...parsed,
          tracks: { ...parsed.tracks, children: [parsed.tracks.children[0], ...audioTracks] },
        }));
        expect(editorialMixClips(restored.project)).toMatchObject([{ assetId: audioId, role: 'dialogue' }]);
        expect(editorialSequence(restored.project, restored.sequenceId)?.audioMix).toBeUndefined();
        expect(restored.findings).not.toContainEqual(expect.objectContaining({ details: expect.stringContaining('保持静音') }));
      }
    }

    parsed.tracks.children.push(structuredClone(audioTrack));
    const copied = importEditorialOtio(project, JSON.stringify(parsed));
    expect(editorialMixClips(copied.project)?.map(row => row.assetId)).toEqual([audioId, audioId]);
  });

  it('does not silently rasterize a native rig; a selected replacement only relinks its one repeat', () => {
    const project = editable();
    const complex = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== IDS.shot ? shot : ({
      ...shot, layers: buildProject().shots[0]!.layers,
    })) });
    const exported = exportEditorialOtio(complex, seq);
    expect(exported.findings).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'unexchanged', occurrenceId: first,
      details: expect.stringContaining('骨骼') })]));
    const data = JSON.parse(exported.text);
    expect(data.tracks.children[0].children[0].media_references.DEFAULT_MEDIA.OTIO_SCHEMA).toBe('MissingReference.1');
    const read = importEditorialOtio(complex, exported.text, { relink: { [repeat]: IDS.assetBg } });
    const rows = editorialSequence(editorialView(read.project, read.sequenceId))!.occurrences;
    expect(rows[0]?.shotId).toBe(IDS.shot);
    expect(rows[3]?.shotId).not.toBe(IDS.shot);
    expect(complex.shots).toHaveLength(3);
  });
});

it('reports an explicit video bake for just one native occurrence and uses its available media range', () => {
  const root = editable();
  const videoId = id('20');
  const project = ProjectSchema.parse({ ...root, shots: root.shots.map(shot => shot.id === IDS.shot ?
    { ...shot, layers: buildProject().shots[0]!.layers } : shot),
  assets: [...root.assets, { id: videoId, kind: 'video', name: '显式烘焙',
    relativePath: 'assets/verified-bake.mp4', mimeType: 'video/mp4', width: 1920, height: 1080, durationMs: 4000,
    videoTiming: { codec: 'h264', streamIndex: 0, timeBase: { numerator: 1, denominator: 1000 },
      startTick: 0, endTick: 4000, presentationTicks: [0, 42, 83], hasAudio: false } }],
  });
  const exported = exportEditorialOtio(project, seq, { bakes: { [first]: { assetId: videoId, sourceInMs: 0, sourceOutMs: 4000 } } });
  expect(exported.findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ occurrenceId: first, status: 'baked' }),
    expect.objectContaining({ occurrenceId: repeat, status: 'unexchanged' }),
  ]));
  const [baked] = JSON.parse(exported.text).tracks.children[0].children;
  expect(baked.media_references.DEFAULT_MEDIA).toMatchObject({ OTIO_SCHEMA: 'ExternalReference.1', target_url: 'assets/verified-bake.mp4',
    available_range: { duration: { value: 96, rate: 24 } } });
  expect(project.shots[0]?.layers).toHaveLength(3);
});

it('replaces only the video occurrence whose standard URL changed, even with stale private IDs', () => {
  const root = editable();
  const video = (id: string, name: string) => ({ id, kind: 'video' as const, name,
    relativePath: 'assets/' + name + '.mp4', mimeType: 'video/mp4', width: 1920, height: 1080, durationMs: 4000,
    videoTiming: { codec: 'h264', streamIndex: 0, timeBase: { numerator: 1, denominator: 1000 },
      startTick: 0, endTick: 4000, presentationTicks: [0, 42, 83], hasAudio: false } });
  const original = video(id('41'), 'scene'), replacement = video(id('42'), 'new');
  const project = ProjectSchema.parse({ ...root, assets: [...root.assets, original, replacement],
    shots: root.shots.map(row => row.id !== IDS.shot ? row : { ...row, backgroundLayerId: null,
      layers: row.layers.map(layer => ({ ...layer, source: { kind: 'video', assetId: original.id } })) }) });
  const parsed = JSON.parse(exportEditorialOtio(project, seq).text);
  const changed = parsed.tracks.children[0].children.at(-1).media_references.DEFAULT_MEDIA;
  changed.target_url = replacement.relativePath;
  const result = importEditorialOtio(project, JSON.stringify(parsed));
  const cut = editorialSequence(result.project, result.sequenceId)!;
  expect(cut.occurrences[0]?.shotId).toBe(IDS.shot);
  expect(cut.occurrences.at(-1)).toMatchObject({ id: repeat, sourceInMs: 100, sourceOutMs: 900 });
  expect(result.project.shots.find(row => row.id === cut.occurrences.at(-1)?.shotId)?.layers[0]?.source)
    .toEqual({ kind: 'video', assetId: replacement.id });
  expect(result.findings).not.toContainEqual(expect.objectContaining({ details: expect.stringContaining('对白偏移') }));
  changed.target_url = 'assets/unavailable.mp4';
  const missing = importEditorialOtio(project, JSON.stringify(parsed));
  expect(missing.findings).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'missing', occurrenceId: repeat })]));
  expect(missing.project.shots.find(row => row.id === editorialSequence(missing.project)?.occurrences.at(-1)?.shotId)?.layers).toEqual([]);
});

it('preserves native dialogue silence on same-project round trips and flags private-tagless audio collisions', () => {
  const root = editable(false), voice = id('51');
  const project = ProjectSchema.parse({ ...root, assets: [...root.assets, { id: voice, kind: 'audio',
    name: '对白', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 4000 }],
  shots: root.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot, audioClips: [{
    id: id('52'), name: '对白', assetId: voice, role: 'dialogue', startMs: 0, endMs: 3000, volume: 1, offsetMs: 0,
  }] }) });
  const silent = saveEditorialSequence(project, { ...editorialSequence(project, seq)!,
    audioMix: { buses: { dialogue: { gain: 1, mute: true } } } });
  expect(editorialMixClips(editorialView(silent, seq))).toEqual([]);
  const exportedSilent = exportEditorialOtio(silent, seq, { includeAudio: true });
  const restoredSilent = importEditorialOtio(silent, exportedSilent.text);
  expect(editorialMixClips(restoredSilent.project)).toEqual([]);
  const parsed = JSON.parse(exportEditorialOtio(project, seq, { includeAudio: true }).text);
  const audioTrack = parsed.tracks.children.find((row: { kind: string }) => row.kind === 'Audio');
  const audioClip = audioTrack.children.find((row: { OTIO_SCHEMA: string }) => row.OTIO_SCHEMA === 'Clip.2');
  audioClip.metadata = {};
  const unconfirmed = importEditorialOtio(project, JSON.stringify(parsed));
  expect(editorialMixClips(unconfirmed.project)).toMatchObject([{ assetId: voice, role: 'dialogue' }]);
  const finding = unconfirmed.findings.find(row => row.status === 'unexchanged' && row.occurrenceId?.startsWith('audio:'));
  expect(finding?.details).toContain('重连');
  const optedIn = importEditorialOtio(project, JSON.stringify(parsed), { relink: { [finding!.occurrenceId!]: voice } });
  expect(editorialMixClips(optedIn.project)?.map(row => row.assetId)).toEqual([voice, voice]);
});
