import { CharacterService } from '../../src/domain';
import { expect, it } from 'vitest';
import { episodeTimeline } from '../../src/main/services/episode-timeline';
import { EpisodeProductionCommand, type EpisodeSheet } from '../../src/shared/episode-production';
import { buildProject, IDS } from './domain/testProject';

function setup(contextualVoices = false) {
  let project = buildProject();
  if (contextualVoices) {
    const actors = new CharacterService();
    project = actors.createVoiceProfile(project, IDS.character, { name: '心声', locale: 'zh-CN', rate: 0.9, pitch: -0.1 });
    project = actors.setThoughtVoiceProfile(project, IDS.character, project.voiceProfiles.at(-1)!.id);
  }
  const voice = crypto.randomUUID();
  project.assets.push({ id: voice, name: '说话', kind: 'audio', mimeType: 'audio/wav',
    relativePath: 'voice.wav', sha256: 'f'.repeat(64), durationMs: 2300 });
  const sheet: EpisodeSheet = { version: 1, name: '正说与心声', voice: '本地', faceLibraryPath: 'D:/a.fla',
    cast: [{ name: '掌门', role: 'a', sourcePath: 'D:/b.fla', poses: { stand: '站' } }],
    media: { bg: 'D:/bg.png' }, shots: [false, true].map((thought, i) => ({
      id: String(i), title: '镜' + i, text: '开饭了', speaker: 'a', thought, voice: { rate: 1, pitch: 2 },
      pauseMs: 350, background: 'bg', actors: [{ role: 'a', pose: 'stand', x: 960, floor: 955, height: 800 }],
      camera: [{ at: 0, zoom: 1, x: 960, y: 540 }, { at: .016, zoom: 1.2, x: 10, y: 540 }],
    })) };
  const cast = new Map([['a', { characterId: IDS.character, expressionIds: {}, poses: {
    stand: { actionId: crypto.randomUUID(), width: 400, height: 800, bounds: { x: 0, y: 0, width: 400, height: 800 } },
  } }]]);
  return { sheet, project, run: (id = voice) => episodeTimeline(project, sheet, cast, new Map([['bg', IDS.assetBg]]), [id, id]) };
}

it('projects measured audio and distinct appearances on the editor frame grid', () => {
  const { run } = setup();
  const [first, second] = run();
  expect(first!.camera?.keys[1]).toMatchObject({ timeMs: 42, centerX: 800 });
  expect(first!.dialogues[0]).toMatchObject({ endMs: 2425, autoSpeechDisabled: false });
  expect(second!.dialogues[0]).toMatchObject({ text: '（心声）开饭了', autoSpeechDisabled: true });
  expect(first!.dialogues[0]!.speakerLayerId).not.toBe(second!.dialogues[0]!.speakerLayerId);
  expect(first!.layers[1]).toMatchObject({ x: 960, y: 555 });
  expect(() => run(crypto.randomUUID())).toThrow('实测音长');
});

it('accepts local inputs and declines remote media before starting production', () => {
  const { sheet } = setup();
  const command = { name: 'episode.produce', operationId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
    action: { kind: 'submit', sheet, parentDirectory: 'D:/out' } };
  expect(EpisodeProductionCommand.safeParse(command).success).toBe(true);
  sheet.media.bg = 'https://example.org/test.png';
  expect(EpisodeProductionCommand.safeParse(command).success).toBe(false);
});

it('headless episode shot authoring retains contextual choice and declared recording evidence', () => {
  const { run, project } = setup(true);
  const [spoken, thought] = run();
  expect(spoken!.dialogues[0]).toMatchObject({ voiceProfileId: IDS.voiceProfile, voiceProfileInherits: true, autoSpeechDisabled: false,
    recordedVoiceProfileHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(thought!.dialogues[0]).toMatchObject({ voiceProfileId: project.voiceProfiles.at(-1)!.id, voiceProfileInherits: true, voiceContext: 'thought',
    autoSpeechDisabled: true, recordedVoiceProfileHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(thought!.dialogues[0]!.recordedVoiceProfileHash).not.toBe(spoken!.dialogues[0]!.recordedVoiceProfileHash);
});
