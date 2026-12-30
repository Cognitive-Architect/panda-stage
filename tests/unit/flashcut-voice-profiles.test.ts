import { recordingVoiceProfileMatches } from '../../src/domain/selectors/dialogueVoiceProfile';
import { describe, expect, it } from 'vitest';
import { CharacterService, DialogueService, ProjectSchema } from '../../src/domain';
import { buildProject, IDS } from './domain/testProject';

describe('FLASHCUT actor voice profiles', () => {
  it('keeps distinct voice settings and changes only dialogue selections following their context', () => {
    const actors = new CharacterService();
    const lines = new DialogueService();
    let project = buildProject();
    project = actors.createVoiceProfile(project, IDS.character, {
      name: '正说', locale: 'zh-CN', rate: 1.12, pitch: 0, pitchHz: 20, volume: 0.9,
      source: { kind: 'edge', voiceId: 'voice-A', version: 'test-version' },
    });
    const speech = project.voiceProfiles.at(-1)!.id;
    project = actors.createVoiceProfile(project, IDS.character, {
      name: '心声', locale: 'zh-CN', rate: 0.8, pitch: 0, pitchHz: -30, volume: 0.8,
      source: { kind: 'edge', voiceId: 'voice-A', version: 'test-version' },
    });
    const thought = project.voiceProfiles.at(-1)!.id;
    project = actors.setDefaultVoiceProfile(project, IDS.character, speech);
    project = actors.setThoughtVoiceProfile(project, IDS.character, thought);
    project = lines.createMany(project, { shotId: IDS.shot, pointTimeMs: 0, lines: [
      { characterId: IDS.character, text: '默认' },
      { characterId: IDS.character, text: '心声', voiceContext: 'thought' },
      { characterId: IDS.character, text: '单句覆盖', voiceContext: 'thought', voiceProfileId: IDS.voiceProfile },
    ] });
    expect(project.shots[0]!.dialogues.map(row => row.voiceProfileId)).toEqual([speech, thought, IDS.voiceProfile]);
    project = actors.setDefaultVoiceProfile(project, IDS.character, IDS.voiceProfile);
    expect(project.shots[0]!.dialogues.map(row => row.voiceProfileId)).toEqual([IDS.voiceProfile, thought, IDS.voiceProfile]);
    project = lines.update(project, { shotId: IDS.shot, dialogueId: project.shots[0]!.dialogues[2]!.id, voiceProfileId: null });
    expect(project.shots[0]!.dialogues.map(row => row.voiceProfileId)).toEqual([IDS.voiceProfile, thought, thought]);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    expect(reopened.voiceProfiles.find(row => row.id === speech)).toMatchObject({ rate: 1.12, pitchHz: 20, volume: 0.9, source: { voiceId: 'voice-A', version: 'test-version' } });
    expect(reopened.voiceProfiles.find(row => row.id === thought)).toMatchObject({ rate: 0.8, pitchHz: -30, volume: 0.8, thoughtDefault: true });
    expect(reopened.voiceProfiles[0]).not.toHaveProperty('pitchHz');
  });
});

it('retains a legacy bound local recording when the prospective default and its configuration change', () => {
  const actors = new CharacterService();
  const lines = new DialogueService();
  const base = buildProject();
  const assetId = crypto.randomUUID();
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, name: '旧录音', kind: 'audio', relativePath: 'assets/original.wav',
    mimeType: 'audio/wav', durationMs: 2000, metadata: { status: 'ready', warnings: [] },
  }] });
  project = lines.createManyTimed(project, { shotId: IDS.shot, lines: [{
    characterId: IDS.character, text: '原声', startMs: 0, endMs: 1000, audioAssetId: assetId,
  }] }).project;
  // The old persisted contract lacks an inheritance flag.
  const line = { ...project.shots[0]!.dialogues[0]! };
  delete line.voiceProfileInherits;
  delete line.recordedVoiceProfileHash;
  project = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0], dialogues: [line] }] });
  const audio = project.shots[0]!.audioClips;
  const assets = project.assets;
  project = actors.createVoiceProfile(project, IDS.character, { name: '新的语速', locale: 'zh-CN', rate: 1.4, pitch: 0.2 });
  const id = project.voiceProfiles.at(-1)!.id;
  project = actors.setDefaultVoiceProfile(project, IDS.character, id);
  project = actors.updateVoiceProfile(project, IDS.character, id, { name: '变慢', locale: 'zh-CN', rate: 0.9, pitch: -0.1 });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  expect(reopened.shots[0]!.dialogues[0]).toEqual(line);
  expect(reopened.shots[0]!.audioClips).toEqual(audio);
  expect(reopened.assets).toEqual(assets);
  expect(reopened.shots[0]!.dialogues[0]!.voiceProfileId).toBe(IDS.voiceProfile);
  expect(reopened.voiceProfiles.find(row => row.id === id)).toMatchObject({ rate: 0.9, pitch: -0.1 });
  expect(() => lines.update(reopened, { shotId: IDS.shot, dialogueId: line.id, voiceProfileId: crypto.randomUUID() })).toThrow('当前说话角色');
});

it('can change prospective voice defaults without modifying finalized shot contents', () => {
  const actors = new CharacterService();
  const lines = new DialogueService();
  let project = lines.create(buildProject(), { shotId: IDS.shot, characterId: IDS.character, text: '已定稿', pointTimeMs: 10 });
  const before = project.shots[0]!;
  project = ProjectSchema.parse({ ...project, shotFinals: [{ shotId: before.id, shot: 'a'.repeat(64), assets: 'b'.repeat(64),
    cast: 'c'.repeat(64), dialogue: 'd'.repeat(64), scene: 'e'.repeat(64) }] });
  project = actors.createVoiceProfile(project, IDS.character, { name: '下次正说', locale: 'zh-CN', rate: 1, pitch: 0 });
  project = actors.setDefaultVoiceProfile(project, IDS.character, project.voiceProfiles.at(-1)!.id);
  expect(project.shots[0]).toEqual(before);
  expect(project.characters[0]!.defaultVoiceProfileId).not.toEqual(IDS.voiceProfile);
});

it('preserves the declared recording identity when a default or profile changes, without reopening automatic speech for thoughts', () => {
  const actors = new CharacterService();
  const lines = new DialogueService();
  const base = buildProject();
  const assetId = crypto.randomUUID(), newAudioId = crypto.randomUUID();
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets, ...[assetId, newAudioId].map(id => ({
    id, name: '录音', kind: 'audio', relativePath: id + '.wav', mimeType: 'audio/wav', durationMs: 2000,
  }))] });
  project = lines.createManyTimed(project, { shotId: IDS.shot, lines: [{
    characterId: IDS.character, text: '原声', startMs: 0, endMs: 1000, audioAssetId: assetId, voiceContext: 'thought',
  }] }).project;
  const original = project.shots[0]!.dialogues[0]!;
  expect(original.autoSpeechDisabled).toBe(true);
  expect(recordingVoiceProfileMatches(original, project.voiceProfiles[0]!)).toBe(true);
  project = actors.createVoiceProfile(project, IDS.character, { name: '新心声', locale: 'zh-CN', rate: 1.4, pitch: 0.2 });
  const thoughtId = project.voiceProfiles.at(-1)!.id;
  project = actors.setThoughtVoiceProfile(project, IDS.character, thoughtId);
  const line = () => project.shots[0]!.dialogues[0]!;
  expect(line().voiceProfileId).toBe(thoughtId);
  expect(line().recordedVoiceProfileHash).toBe(original.recordedVoiceProfileHash);
  expect(project.shots[0]!.audioClips[0]!.assetId).toBe(assetId);
  expect(recordingVoiceProfileMatches(line(), project.voiceProfiles.at(-1)!)).toBe(false);
  project = lines.bindAudio(project, { shotId: IDS.shot, dialogueId: original.id, assetId: newAudioId, preserveRecordingLength: true });
  expect(recordingVoiceProfileMatches(line(), project.voiceProfiles.at(-1)!)).toBe(true);
  project = actors.updateVoiceProfile(project, IDS.character, thoughtId, { name: '新心声', locale: 'zh-CN', rate: 0.8, pitch: 0.1 });
  expect(recordingVoiceProfileMatches(line(), project.voiceProfiles.at(-1)!)).toBe(false);
  project = lines.update(project, { shotId: IDS.shot, dialogueId: original.id, voiceContext: 'speech' });
  expect(line().autoSpeechDisabled).toBeUndefined();
  project = lines.update(project, { shotId: IDS.shot, dialogueId: original.id, autoSpeechDisabled: true });
  project = lines.update(project, { shotId: IDS.shot, dialogueId: original.id, voiceContext: 'thought' });
  project = lines.update(project, { shotId: IDS.shot, dialogueId: original.id, voiceContext: 'speech' });
  expect(line().autoSpeechDisabled).toBe(true);
});

it('copies a character default performance into new dialogue; batch and single-line changes preserve recording selections and round-trip', () => {
  const actors = new CharacterService();
  const lines = new DialogueService();
  let project = actors.setDefaultSpeechPerformance(buildProject(), IDS.character, 'calm');
  project = lines.createMany(project, { shotId: IDS.shot, pointTimeMs: 0, lines: [
    { characterId: IDS.character, text: '甲' }, { characterId: IDS.character, text: '乙' },
    { characterId: IDS.character, text: '丙' },
  ] });
  const original = project.shots[0]!.dialogues;
  expect(original.map(row => row.speechPerformance)).toEqual(['calm', 'calm', 'calm']);
  for (const line of original) project = lines.update(project, { shotId: IDS.shot, dialogueId: line.id, speechPerformance: 'calm' });
  project = lines.update(project, { shotId: IDS.shot, dialogueId: original[1]!.id, speechPerformance: 'excited' });
  project = lines.update(project, { shotId: IDS.shot, dialogueId: original[2]!.id, speechPerformance: 'offscreen' });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  expect(saved.shots[0]!.dialogues.map(row => row.speechPerformance)).toEqual(['calm', 'excited', 'offscreen']);
  expect(saved.shots[0]!.dialogues.map(row => row.voiceProfileId)).toEqual(original.map(row => row.voiceProfileId));
});

it('leaves a retained narration recording unknown on both single and batched speaker changes (#2685)', () => {
  const service = new DialogueService();
  const base = buildProject();
  const assetId = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, name: '旁白旧录音', kind: 'audio', relativePath: 'assets/narration.wav',
    mimeType: 'audio/wav', durationMs: 2000,
  }] });
  const lineInput = { text: '原旁白', startMs: 200, endMs: 1200, audioAssetId: assetId, offsetMs: 100 };
  const narrator = service.createManyTimed(project, { shotId: IDS.shot, lines: [
    { ...lineInput, speakerType: 'narrator' },
  ] }).project;
  const original = narrator.shots[0]!.dialogues[0]!;
  const clip = narrator.shots[0]!.audioClips[0]!;
  const profile = narrator.voiceProfiles[0]!;
  expect(profile.settingsEdited).toBeUndefined();
  const single = service.update(narrator, { shotId: IDS.shot, dialogueId: original.id, characterId: IDS.character });
  const batch = service.createManyTimed(narrator, { shotId: IDS.shot, lines: [
    { ...lineInput, existingDialogueId: original.id, characterId: IDS.character },
  ] }).project;
  for (const next of [single, batch]) {
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(next)));
    const line = reopened.shots[0]!.dialogues[0]!;
    expect(line).toMatchObject({ id: original.id, characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
      audioClipId: clip.id, recordedVoiceProfileHash: 'unknown' });
    expect(recordingVoiceProfileMatches(line, profile)).toBe(false);
    expect(reopened.shots[0]!.audioClips).toEqual([clip]);
    expect(reopened.assets).toEqual(narrator.assets);
  }
  // A genuinely character-bound source retains its exact declaration on a
  // subsequent batch update, so the cross-episode sample check still accepts it.
  const known = service.createManyTimed(project, { shotId: IDS.shot, lines: [
    { ...lineInput, characterId: IDS.character },
  ] }).project;
  const source = known.shots[0]!.dialogues[0]!;
  const retimed = service.createManyTimed(known, { shotId: IDS.shot, lines: [
    { ...lineInput, startMs: 400, endMs: 1400, existingDialogueId: source.id, characterId: IDS.character },
  ] }).project;
  const retained = retimed.shots[0]!.dialogues[0]!;
  expect(retained.recordedVoiceProfileHash).toBe(source.recordedVoiceProfileHash);
  expect(recordingVoiceProfileMatches(retained, profile)).toBe(true);
  expect(retimed.shots[0]!.audioClips[0]!).toMatchObject({ id: source.audioClipId, assetId });
});

it('does not retrospectively declare a prepared narration recording as a character sample when arranging it', () => {
  const service = new DialogueService();
  const base = buildProject();
  const assetId = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, name: '待排旁白', kind: 'audio', relativePath: 'assets/narration.wav',
    mimeType: 'audio/wav', durationMs: 2000,
  }] });
  const narrator = service.create(project, { shotId: IDS.shot, speakerType: 'narrator',
    text: '待排旁白', pointTimeMs: 200, prepareAudio: { assetId } });
  const original = narrator.shots[0]!.dialogues[0]!;
  const next = service.createManyTimed(narrator, { shotId: IDS.shot, lines: [
    { existingDialogueId: original.id, characterId: IDS.character, text: original.text, startMs: 200, endMs: 1200, audioAssetId: assetId },
  ] }).project;
  const line = next.shots[0]!.dialogues[0]!;
  expect(line).toMatchObject({ id: original.id, recordedVoiceProfileHash: 'unknown' });
  expect(line.preparedAudio).toBeUndefined();
  expect(recordingVoiceProfileMatches(line, next.voiceProfiles[0]!)).toBe(false);
  expect(next.shots[0]!.audioClips[0]!).toMatchObject({ assetId, startMs: 200, endMs: 1200 });
});
