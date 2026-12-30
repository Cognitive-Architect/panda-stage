import { afterEach, expect, it, vi } from 'vitest';
import { CharacterService, DialogueService, ProjectSchema, evaluateShotAtTime, projectShotDialogueVisual } from '../../src/domain';
import type { SpeechPerformance } from '../../src/domain/models/speechPerformance';
import { prepareEpisodeAudio } from '../../src/renderer/shell/desktopAutomationEpisode';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

const sessionId = crypto.randomUUID();
function execute(command: unknown, episodeAudioMs?: ReadonlyMap<string, number>) {
  return executeDesktopAutomation({ ...DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  }), episodeAudioMs }, () => false);
}
afterEach(() => { vi.unstubAllGlobals(); store.clear(); });

function setup(locked = false, implicit = false, contextualVoices = false, performance?: SpeechPerformance) {
  const base = buildProject();
  if (performance !== undefined) base.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
  const shot = base.shots[0]!;
  const second = crypto.randomUUID();
  const audio = { id: crypto.randomUUID(), kind: 'audio', name: '录音', mimeType: 'audio/mpeg',
    relativePath: 'assets/line.mp3', sha256: 'f'.repeat(64), durationMs: 871 };
  const actor = shot.layers.find(l => l.id === IDS.layerChar)!;
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, audio],
    shots: [{ ...shot, layers: [...shot.layers, { ...actor, id: second, zIndex: 3, locked }] }] });
  let voiceProject = performance === undefined ? project : new CharacterService().setDefaultSpeechPerformance(project, IDS.character, performance);
  if (contextualVoices) {
    const actors = new CharacterService();
    voiceProject = actors.createVoiceProfile(voiceProject, IDS.character, { name: '心声', locale: 'zh-CN', rate: 0.9, pitch: -0.1 });
    voiceProject = actors.setThoughtVoiceProfile(voiceProject, IDS.character, voiceProject.voiceProfiles.at(-1)!.id);
  }
  const source = implicit ? new DialogueService().createManyTimedWithAudio(project, { shotId: shot.id,
    lines: [{ characterId: IDS.character, text: '正说', audioAssetId: audio.id, startMs: 4, endMs: 875 }] }).project : voiceProject;
  store.open('C:/tmp/scene.pandastage', source);
  const state = execute({ name: 'state' });
  if (!state.ok) throw Error(state.message);
  const snapshot = () => store.getSnapshot()!;
  const key = { layerId: second, timeMs: 1010, values: { 'transform.offsetX': 30 } };
  const sheet = { version: 1, backgroundLayerId: shot.backgroundLayerId, lines: [
    { characterId: IDS.character, layerId: IDS.layerChar, startMs: 4, text: '正说', assetId: audio.id, mode: 'spoken' },
    { characterId: IDS.character, layerId: second, startMs: 1000, text: '心声', assetId: audio.id, mode: 'thought' },
  ], sounds: [{ assetId: audio.id, startMs: 2011, volume: 0.2 }],
  camera: [{ timeMs: 1001, zoom: 1.15 }], keys: [key, { ...key, timeMs: 1001 }] };
  const run = (input: unknown = sheet, mode = 'apply', duration?: number) => execute({ name: 'episode.compile', mode,
    session: state.data.session, shotId: shot.id, expectedRevision: snapshot().revision, sheet: input },
    duration ? new Map([[audio.id, duration]]) : undefined);
  return { run, sheet, second, snapshot, project, key };
}

it('plans and commits both appearances once, using the exact voice length and a silent mouth for thought', () => {
  const { run, second, snapshot } = setup();
  const before = snapshot();
  const plan = run(undefined, 'plan');
  if (!plan.ok) throw Error(plan.message);
  expect(plan).toMatchObject({ ok: true, data: { changed: false, status: 'planned' } });
  expect(snapshot().revision).toBe(before.revision);
  const result = run();
  expect(result).toMatchObject({ ok: true, data: { changed: true, status: 'applied' } });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(snapshot().project)));
  const shot = saved.shots[0]!;
  expect(shot.dialogues).toMatchObject([
    { speakerLayerId: IDS.layerChar, startMs: 4, endMs: 875, autoSpeechDisabled: false },
    { speakerLayerId: second, startMs: 1000, endMs: 1871, autoSpeechDisabled: true, voiceProfileId: IDS.voiceProfile },
  ]);
  expect(shot.audioClips).toHaveLength(3);
  expect(shot.audioClips.find(c => c.role === 'sfx')).toMatchObject({ startMs: 2011, volume: 0.2 });
  expect(shot.camera?.keys.some(k => k.timeMs === 1000 && k.zoom === 1.15)).toBe(true);
  expect(run()).toMatchObject({ ok: true, data: { changed: false, status: 'reused' } });
  store.undo();
  expect(snapshot().project.shots[0]).toEqual(before.project.shots[0]);
  store.redo();
  expect(snapshot().project.shots[0]).toEqual(shot);
});

it('keeps imports, rejects mismatched speakers and rolls back late key conflicts, then retries', () => {
  const { run, key, snapshot, sheet } = setup();
  const before = snapshot();
  expect(run({ ...sheet, lines: [{ ...sheet.lines[0], layerId: IDS.layerBg }] })).toMatchObject({ ok: false });
  expect(run({ ...sheet, keys: [key, { ...key, timeMs: 1000, values: { 'transform.offsetX': 40 } }] }))
    .toMatchObject({ ok: false, message: expect.stringMatching(/F24.*offsetX/) });
  expect(snapshot().project).toBe(before.project);
  expect(snapshot().revision).toBe(before.revision);
  expect(run()).toMatchObject({ ok: true });
});

it('protects a locked second appearance and preserves the first', () => {
  const { run, snapshot } = setup(true);
  const before = snapshot();
  expect(run()).toMatchObject({ ok: false });
  expect(snapshot().project).toBe(before.project);
});

it('binds the existing implicit line to the requested appearance without adding a second recording', () => {
  const { run, sheet, snapshot } = setup(false, true);
  const original = snapshot().project.shots[0]!.dialogues[0]!;
  const input = { version: 1, lines: [sheet.lines[0]] };
  expect(run(input)).toMatchObject({ ok: true, data: { changed: true } });
  expect(snapshot().project.shots[0]!.dialogues).toEqual([{ ...original, speakerLayerId: IDS.layerChar }]);
  expect(run(input)).toMatchObject({ ok: true, data: { changed: false } });
  expect(snapshot().project.shots[0]!.audioClips).toHaveLength(1);
});

it('uses decoded lengths for adjacent recordings and effects and merges compatible camera values', () => {
  const { run, sheet, snapshot } = setup();
  const line = sheet.lines[0]!;
  const input = { ...sheet, lines: [{ ...line, startMs: 0 }, { ...line, startMs: 840 }],
    camera: [...sheet.camera, { timeMs: 1000, zoom: 1.15, centerX: 850 }] };
  expect(run(input, 'apply', 840)).toMatchObject({ ok: true });
  const shot = snapshot().project.shots[0]!;
  expect(shot.dialogues.map(d => [d.startMs, d.endMs])).toEqual([[0, 840], [840, 1680]]);
  expect(shot.audioClips.find(c => c.role === 'sfx')?.endMs).toBe(2851);
  expect(shot.camera?.keys).toContainEqual(expect.objectContaining({ timeMs: 1000, centerX: 850 }));
  expect(run(input, 'apply', 840)).toMatchObject({ ok: true, data: { status: 'reused' } });
});

it('formal episode scene compilation chooses the actor thought default without changing spoken voice or duplicating recordings', () => {
  const { run, snapshot } = setup(false, false, true);
  expect(run()).toMatchObject({ ok: true, data: { changed: true } });
  const project = snapshot().project;
  const thought = project.voiceProfiles.at(-1)!.id;
  expect(project.shots[0]!.dialogues).toMatchObject([
    { voiceProfileId: IDS.voiceProfile, voiceProfileInherits: true, autoSpeechDisabled: false },
    { voiceProfileId: thought, voiceContext: 'thought', voiceProfileInherits: true, autoSpeechDisabled: true },
  ]);
  expect(run()).toMatchObject({ ok: true, data: { changed: false } });
});

it('first-pass scheduling creates only the explicit occurrence, uses decoded trim and leaves independent imports on Undo', () => {
  const { run, sheet, second, snapshot } = setup();
  const before = snapshot().project;
  const input = { version: 1, lines: [{ ...sheet.lines[0], layerId: second, startMs: 49,
    schedule: { sourceStartMs: 100, sourceEndMs: 800, subtitle: true, autoSpeech: true } }] };
  expect(run(input, 'plan', 840)).toMatchObject({ ok: true, data: { changed: false, status: 'planned',
    lines: [{ startMs: 42, endMs: 742, durationBasis: 'decoded', offsetMs: 100 }] } });
  expect(snapshot().project).toBe(before);
  expect(run(input, 'apply')).toMatchObject({ ok: false, message: expect.stringMatching(/尚未核对/) });
  expect(run(input, 'apply', 790)).toMatchObject({ ok: false, message: expect.stringMatching(/裁切超出/) });
  expect(snapshot().project).toBe(before);
  expect(run(input, 'apply', 840)).toMatchObject({ ok: true });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(snapshot().project)));
  saved.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
  const shot = saved.shots[0]!;
  const visual = projectShotDialogueVisual(saved, shot, evaluateShotAtTime(shot, 200, saved));
  expect(visual.layers.find(layer => layer.id === second)?.mouthOverrideAssetId).toBe(IDS.assetChar2);
  expect(visual.layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId).not.toBe(IDS.assetChar2);
  expect(shot.dialogues).toMatchObject([{ speakerLayerId: second, text: '正说', startMs: 42, endMs: 742, autoSpeechDisabled: false }]);
  expect(shot.dialogues).toHaveLength(1);
  expect(shot.audioClips).toMatchObject([{ assetId: sheet.lines[0]!.assetId, role: 'dialogue', startMs: 42, endMs: 742, offsetMs: 100 }]);
  expect(run(input, 'apply', 840)).toMatchObject({ ok: true, data: { status: 'reused' } });
  store.undo();
  expect(snapshot().project).toEqual(before);
});

it('unvoiced planning estimates or respects manual duration and supports opt-out without touches to existing lines', () => {
  const { run, sheet, snapshot, second } = setup();
  const line = { characterId: IDS.character, layerId: second, startMs: 100, mode: 'spoken', text: '先排一句' };
  const input = { version: 1, lines: [{ ...line, schedule: { durationMs: 500, subtitle: false, autoSpeech: false } },
    { ...line, startMs: 1000, text: '估时一句', schedule: {} }] };
  expect(run(input)).toMatchObject({ ok: true });
  const original = snapshot().project;
  const shot = original.shots[0]!;
  expect(shot.dialogues).toMatchObject([
    { speakerLayerId: second, startMs: 83, endMs: 583, audioDurationMode: 'manual', subtitleHidden: true, autoSpeechDisabled: true },
    { speakerLayerId: second, startMs: 1000, audioDurationMode: 'auto', autoSpeechDisabled: false },
  ]);
  expect(shot.dialogues[1]!.endMs).toBeGreaterThan(1000);
  expect(shot.audioClips).toEqual([]);
  expect(run(input)).toMatchObject({ ok: true, data: { status: 'reused' } });
  // A real recording which overlaps the manual plan cannot overwrite it.
  const conflict = { version: 1, lines: [{ ...line, assetId: sheet.lines[0]!.assetId, schedule: {} }] };
  expect(run(conflict, 'apply', 840)).toMatchObject({ ok: false, message: expect.stringMatching(/冲突/) });
  expect(snapshot().project).toBe(original);
  store.undo();
  expect(snapshot().project.shots[0]!.dialogues).toEqual([]);
});

it('formal preparation derives time from decoded samples and rejects failed decoding without creating a half-line', async () => {
  const { sheet, second, snapshot } = setup();
  const state = execute({ name: 'state' });
  if (!state.ok) throw Error(state.message);
  const request = DesktopAutomationRendererRequestSchema.parse({ requestId: crypto.randomUUID(), sessionId,
    appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command: { name: 'episode.compile',
      session: state.data.session, mode: 'apply', shotId: IDS.shot, expectedRevision: snapshot().revision,
      sheet: { version: 1, lines: [{ ...sheet.lines[0], layerId: second, startMs: 0, schedule: {} }] } } });
  if (request.command.name !== 'episode.compile') throw Error('unexpected request');
  const bytes = new Uint8Array([1, 2, 3]);
  const getAudioInfo = vi.fn(async () => ({ ok: true, byteLength: bytes.length }));
  const readAudio = vi.fn(async () => ({ ok: true, bytes }));
  const decodeAudioData = vi.fn().mockRejectedValueOnce(Error('bad recording'))
    .mockResolvedValueOnce({ length: 40320, sampleRate: 48000 });
  vi.stubGlobal('window', { pandaStage: { assets: { getAudioInfo, readAudio } } });
  vi.stubGlobal('OfflineAudioContext', class { decodeAudioData = decodeAudioData; });
  const before = snapshot().project;
  const apply = (episodeAudioMs: ReadonlyMap<string, number>) => executeDesktopAutomation({ ...request, episodeAudioMs }, () => false);
  expect(await prepareEpisodeAudio(request, request.command, () => true, apply))
    .toMatchObject({ ok: false, message: expect.stringContaining(sheet.lines[0]!.assetId) });
  expect(snapshot().project).toBe(before);
  expect(await prepareEpisodeAudio(request, request.command, () => true, apply))
    .toMatchObject({ ok: true, data: { lines: [{ startMs: 0, endMs: 840, durationBasis: 'decoded' }] } });
  expect(snapshot().project.shots[0]!.audioClips).toMatchObject([{ startMs: 0, endMs: 840, offsetMs: 0 }]);
  expect(getAudioInfo).toHaveBeenCalledWith(expect.objectContaining({ assetId: sheet.lines[0]!.assetId, sha256: 'f'.repeat(64) }));
});

it.each([
  ['offscreen', 'spoken', true, false],
  ['thought', 'spoken', true, false],
  ['calm', 'thought', true, false],
  ['calm', 'spoken', false, false],
  ['calm', 'spoken', true, true],
] as const)('reports effective scheduled speech for %s default and %s line (requested %s)', (performance, mode, requested, effective) => {
  const { run, snapshot } = setup(false, false, false, performance);
  const input = { version: 1, lines: [{ characterId: IDS.character, layerId: IDS.layerChar, startMs: 0,
    mode, text: '可预演的台词', schedule: { durationMs: 500, autoSpeech: requested } }] };
  const before = snapshot();
  expect(run(input, 'plan')).toMatchObject({ ok: true, data: { status: 'planned', changed: false,
    lines: [{ autoSpeechRequested: requested, autoSpeech: effective }] } });
  expect(snapshot()).toBe(before);
  expect(run(input)).toMatchObject({ ok: true, data: { status: 'applied', changed: true,
    lines: [{ autoSpeechRequested: requested, autoSpeech: effective }] } });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(snapshot().project)));
  const shot = saved.shots[0]!;
  expect(shot.dialogues).toMatchObject([{ startMs: 0, endMs: 500, speakerLayerId: IDS.layerChar,
    speechPerformance: performance, autoSpeechDisabled: mode === 'thought' || !requested }]);
  const visual = projectShotDialogueVisual(saved, shot, evaluateShotAtTime(shot, 100, saved));
  expect(visual.layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId === IDS.assetChar2).toBe(effective);
  const applied = snapshot();
  expect(run(input)).toMatchObject({ ok: true, data: { status: 'reused', changed: false,
    lines: [{ autoSpeechRequested: requested, autoSpeech: effective }] } });
  expect(snapshot()).toBe(applied);
});
