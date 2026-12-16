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
