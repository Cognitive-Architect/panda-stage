import { afterEach, expect, it } from 'vitest';
import { CharacterService, DialogueService, ProjectSchema } from '../../src/domain';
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
afterEach(() => store.clear());

function setup(locked = false, implicit = false, contextualVoices = false) {
  const base = buildProject();
  const shot = base.shots[0]!;
  const second = crypto.randomUUID();
  const audio = { id: crypto.randomUUID(), kind: 'audio', name: '录音', mimeType: 'audio/mpeg',
    relativePath: 'assets/line.mp3', sha256: 'f'.repeat(64), durationMs: 871 };
  const actor = shot.layers.find(l => l.id === IDS.layerChar)!;
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, audio],
    shots: [{ ...shot, layers: [...shot.layers, { ...actor, id: second, zIndex: 3, locked }] }] });
  let voiceProject = project;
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
