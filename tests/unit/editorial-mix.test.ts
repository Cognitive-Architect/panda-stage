import { describe, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { editorialMixClips, gainEnvelopeAt, selectEditorialAudioBus, selectExportAudioGroups } from '../../src/domain/selectors/editorialMix';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { visualManifest } from '../../src/main/services/export-visual-inputs';
import { buildProject, IDS } from './domain/testProject';

const id = (suffix: string) => 'e0130000-0000-4000-8000-' + suffix.padStart(12, '0');
const sequenceId = id('1'), music = id('2'), tone = id('3'), bed = id('4');
function arrange() {
  const svc = new ShotService();
  const base = svc.duplicate(svc.setDuration(buildProject(), IDS.shot, 4000), IDS.shot);
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets, ...[music, tone].map((assetId, index) => ({
    kind: 'audio', id: assetId, name: index ? '对白声' : '跨镜配乐', relativePath: `assets/${index}.wav`,
    mimeType: 'audio/wav', durationMs: index ? 600 : 7000,
  }))] });
  const [a, b] = project.shots;
  const addVoice = (shotId: string, startMs: number) => new DialogueService().createManyTimed(project, { shotId, lines: [{
    text: '对白', speakerType: 'character', characterId: IDS.character, audioAssetId: tone, startMs, endMs: startMs + 600, audioEndMs: startMs + 600,
  }] }).project;
  project = addVoice(a!.id, 3150);
  project = addVoice(b!.id, 600);
  return saveEditorialSequence(project, { id: sequenceId, name: '双声过渡', occurrences: [
    { id: id('8'), shotId: a!.id, sourceInMs: 0, sourceOutMs: 4000, dialogueOffsetMs: 250 },
    { id: id('9'), shotId: b!.id, sourceInMs: 0, sourceOutMs: 4000, dialogueOffsetMs: -500, transitionIn: { kind: 'dissolve', durationMs: 1000 } },
  ], audioMix: { clips: [{ id: bed, assetId: music, name: '跨镜配乐', bus: 'music', startMs: 0, endMs: 7000, offsetMs: 0, gain: 1 }],
    buses: { music: { gain: 0.8 }, master: { gain: 1 } }, duck: { enabled: true, gain: 0.25, attackMs: 100, releaseMs: 300 } } });
}
describe('editorial sound buses', () => {
  it('leads the incoming line, extends the outgoing timing, and ducks one uninterrupted bed until both are done', () => {
    const raw = arrange();
    const opened = editorialView(ProjectSchema.parse(JSON.parse(JSON.stringify(raw))), sequenceId);
    const clips = editorialMixClips(opened)!;
    const dialogue = clips.filter(clip => clip.role === 'dialogue');
    expect(dialogue.map(clip => [clip.startMs, clip.endMs])).toEqual([[3100, 3700], [3400, 4000]]);
    expect(new Set(dialogue.map(clip => clip.id)).size).toBe(2);
    const beds = clips.filter(clip => clip.role === 'bgm');
    expect(beds).toHaveLength(1);
    expect(beds[0]).toMatchObject({ id: bed, endMs: 7000 });
    const gains = beds[0]?.gainEnvelope;
    expect(gainEnvelopeAt(gains, 2500)).toBeCloseTo(0.8);
    expect(gainEnvelopeAt(gains, 3550)).toBeCloseTo(0.2);
    expect(gainEnvelopeAt(gains, 4000)).toBeCloseTo(0.2);
    expect(gainEnvelopeAt(gains, 4150)).toBeCloseTo(0.5);
    expect(gainEnvelopeAt(gains, 4300)).toBeCloseTo(0.8);
    const sequence = opened.editorialSequences![0]!;
    const solo = saveEditorialSequence(opened, { ...sequence, audioMix: { ...sequence.audioMix,
      buses: { dialogue: { gain: 1, solo: true } } } });
    expect(editorialMixClips(solo)?.map(clip => clip.role)).toEqual(['dialogue', 'dialogue']);
  });

  it('mutes native dialogue and keeps the authored music, effects and ambience buses', () => {
    const project = editorialView(arrange(), sequenceId);
    const sequence = project.editorialSequences![0]!;
    const extra = (id: string, bus: 'effects' | 'ambience') => ({
      id, name: bus, bus, assetId: tone, startMs: 4500, endMs: 5100, offsetMs: 0, gain: 1,
    });
    const effects = id('12'), ambient = id('13');
    const priorClips = sequence.audioMix?.clips;
    if (!priorClips) throw new Error('The fixture must include the authored music bed.');
    const mixed = saveEditorialSequence(project, { ...sequence, audioMix: { ...sequence.audioMix,
      clips: [...priorClips, extra(effects, 'effects'), extra(ambient, 'ambience')],
    } });
    const groups = selectExportAudioGroups(mixed);
    const all = groups.flatMap(group => group.clips);
    expect(all.some(clip => clip.role === 'dialogue')).toBe(true);
    const unvoiced = selectEditorialAudioBus(groups, undefined, ['dialogue']).flatMap(group => group.clips);
    expect(unvoiced).toEqual(all.filter(clip => [bed, effects, ambient].includes(clip.id)));
    const noEffects = selectEditorialAudioBus(groups, undefined, ['sfx']).flatMap(group => group.clips);
    expect(noEffects).toEqual(all.filter(clip => clip.id !== effects && clip.id !== ambient));
    expect(groups.flatMap(group => group.clips)).toEqual(all);
  });

  it('preserves a zero-gain key surrounded by hundreds of redundant keys', () => {
    const project = editorialView(arrange(), sequenceId);
    const sequence = project.editorialSequences![0]!;
    const keys = [{ timeMs: 0, gain: 1 }, { timeMs: 500, gain: 0 },
      ...Array.from({ length: 740 }, (_, index) => ({ timeMs: 2000 + index * 6, gain: 1 }))];
    const mixed = saveEditorialSequence(project, { ...sequence, audioMix: { ...sequence.audioMix,
      buses: { music: { gain: 1, keys } }, duck: undefined } });
    const clip = editorialMixClips(mixed)?.find(row => row.id === bed);
    expect(gainEnvelopeAt(clip?.gainEnvelope, 500)).toBe(0);
    expect(gainEnvelopeAt(clip?.gainEnvelope, 250)).toBeCloseTo(0.5);
    expect(gainEnvelopeAt(clip?.gainEnvelope, 4000)).toBe(1);
  });

  it('keeps soundtrack edits out of the frozen picture key and source voice timing in it', () => {
    const original = editorialView(arrange(), sequenceId);
    const sequence = original.editorialSequences![0]!;
    const mixed = saveEditorialSequence(original, { ...sequence, audioMix: { ...sequence.audioMix,
      buses: { music: { gain: 0.3 } } } });
    const make = (project: typeof original) => visualManifest({ project, projectRoot: '/example', projectId: project.id,
      dirtyAtCapture: false, cameraMode: 'static', mediaManifest: project.assets.filter(asset => asset.kind === 'image')
        .map((asset, i) => ({ assetId: asset.id, kind: 'image', mimeType: asset.mimeType, sha256: String(i + 1).repeat(64) })),
    } as never, project.shots, 'fonts');
    expect(make(original)).toHaveProperty('common');
    expect(make(original)).toEqual(make(mixed));
    const changed = ProjectSchema.parse({ ...original, shots: original.shots.map((shot, index) => !index ? shot :
      { ...shot, dialogues: shot.dialogues.map(line => ({ ...line, text: '新字幕。' })) }) });
    expect(make(changed)).not.toEqual(make(original));
    const hardCuts = saveEditorialSequence(original, { ...sequence,
      occurrences: sequence.occurrences.map(row => ({ ...row, transitionIn: undefined })) });
    const movedVoice = saveEditorialSequence(hardCuts, { ...hardCuts.editorialSequences![0]!,
      occurrences: hardCuts.editorialSequences![0]!.occurrences.map((row, index) => index ? row : { ...row, dialogueOffsetMs: 450 }) });
    const musicOnly = saveEditorialSequence(hardCuts, { ...hardCuts.editorialSequences![0]!, audioMix: sequence.audioMix &&
      { ...sequence.audioMix, buses: { music: { gain: 0.3 } } } });
    const mutedVoice = saveEditorialSequence(hardCuts, { ...hardCuts.editorialSequences![0]!, audioMix: sequence.audioMix &&
      { ...sequence.audioMix, buses: { dialogue: { gain: 1, mute: true } } } });
    expect(make(movedVoice)).not.toEqual(make(hardCuts));
    expect(make(musicOnly)).toEqual(make(hardCuts));
    expect(make(mutedVoice)).not.toEqual(make(hardCuts));
  });
});
