import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance, applyMouthPoseDraft, setManualMouthPose, upsertCharacterActionEvent } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { buildLegPairFixture } from '../helpers/boneTreeFixtures';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { editDialogueAnchor } from '../../src/domain/services/DialogueAnchorService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { assertUnchangedVoiceParticleDependencies, planScriptLineVoiceRevision, planShortScriptLineVoiceAlternative } from '../../src/domain/scene/scriptLineVoiceRevision';
import { buildProject, IDS } from './domain/testProject';

const oldId = '10000000-0000-4000-8000-000000001001', shortId = '10000000-0000-4000-8000-000000001002', longId = '10000000-0000-4000-8000-000000001003';
const rest = '20000000-0000-4000-8000-000000001001', open = '20000000-0000-4000-8000-000000001002';
function fixture() {
  const base = buildProject();
  base.characters[0]!.mouthPoseSet = { driveMode: 'mouth-poses', restPoseId: rest,
    poses: [{ id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: open, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } }],
    analyzerMapping: { rest, closed: rest, open, round: open, wide: open } };
  base.assets.push(...[{ id: oldId, name: '原音', durationMs: 500 }, { id: shortId, name: '短录音', durationMs: 250 },
    { id: longId, name: '长录音', durationMs: 1900 }].map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'a'.repeat(64) })));
  const script = '镜头：开场\n背景：背景\n出场：熊猫\n时长：4s\n对白：\n熊猫：测试。\n熊猫：下一句。';
  const sourceProject = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] }, script, { bindSpeakerInstances: true })));
  const shot = sourceProject.shots[0]!, line = shot.dialogues[0]!, next = shot.dialogues[1]!;
  const service = new DialogueService();
  let project = service.setTiming(sourceProject, { shotId: shot.id, dialogueId: line.id, startMs: 0, endMs: 1000 });
  project = service.setTiming(project, { shotId: shot.id, dialogueId: next.id, startMs: 1300, endMs: 2000 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: line.id, assetId: oldId, sourceStartMs: 0, sourceEndMs: 500 });
  const manualId = crypto.randomUUID();
  project = setManualMouthPose(project, shot.id, line.speakerLayerId!, manualId, { dialogueId: line.id, poseId: open, startMs: 300, endMs: 750 });
  project = applyMouthPoseDraft(project, { shotId: shot.id, dialogueId: line.id, layerId: line.speakerLayerId!, startMs: 0, endMs: 500 },
    [{ category: 'open', startMs: 0, endMs: 500 }], () => crypto.randomUUID());
  return { project, shot, line, next, manualId, input: { sourceId: project.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: line.id, text: '新句。' } };
}
it('offers fixed timing with short recording leaving silence and resized timing without touching manual mouth keys or other lines', () => {
  const f = fixture();
  const plan = planScriptLineVoiceRevision(f.project, { ...f.input, assetId: shortId });
  const fixed = plan.choices.find(row => row.mode === 'keep')!, resized = plan.choices.find(row => row.mode === 'adjust')!;
  expect(fixed).toMatchObject({ blockers: [], dialogueTiming: { startMs: 0, endMs: 1000 }, recordingTiming: { startMs: 0, endMs: 250 }, remainingSilenceMs: 750 });
  expect(resized).toMatchObject({ blockers: [], dialogueTiming: { startMs: 0, endMs: 250 }, recordingTiming: { startMs: 0, endMs: 250 } });
  for (const choice of [fixed, resized]) {
    const before = f.project.shots[0]!, after = choice.project!.shots[0]!;
    expect(after.dialogues[0]).toMatchObject({ id: f.line.id, text: '新句。' });
    expect(after.dialogues[1]).toEqual(before.dialogues[1]);
    expect(after.audioClips[0]).toMatchObject({ assetId: shortId, startMs: 0, endMs: 250 });
    expect(after.timelineEvents.find(row => row.id === f.manualId)).toMatchObject({ startMs: 300, endMs: 750, origin: 'manual', poseId: open });
    expect(after.timelineEvents.some(row => row.type === 'mouth-pose' && row.origin === 'generated')).toBe(false);
    expect(choice.project!.assets).toEqual(f.project.assets);
    expect(choice.project!.genesisScriptSources).toEqual(f.project.genesisScriptSources);
  }
});
it('offers no replacement using a restricted recording version while retaining the original and other actual candidates', () => {
  const f = fixture();
  const version = f.project.assets.find(row => row.id === longId)!.sha256!;
  const restricted = recordPartSourceEvidence(f.project, longId, version, { use: 'project-use', decision: 'restricted', basis: '作者撤回许可' });
  const denied = planScriptLineVoiceRevision(restricted, { ...f.input, assetId: longId, allowExtendShot: true });
  expect(denied.choices.every(choice => !choice.project && choice.blockers.some(reason => reason.includes('限制工程使用')))).toBe(true);
  expect(denied.oldAssetId).toBe(oldId);
  const alternate = planShortScriptLineVoiceAlternative(restricted, { ...f.input, assetId: longId }, denied, shortId).plan;
  expect(alternate.choices.find(choice => choice.mode === 'keep')!.project!.shots[0]!.audioClips[0]!.assetId).toBe(shortId);
  expect(restricted.shots).toEqual(f.project.shots);
});

it('identifies the exact next dialogue and refuses both unapproved collision and silent truncation', () => {
  const f = fixture();
  const plan = planScriptLineVoiceRevision(f.project, { ...f.input, assetId: longId });
  expect(plan.choices[0]!.blockers).toContain('新录音超出保留时段，不会自动截断。');
  expect(plan.choices[1]!.conflicts).toMatchObject([{ dialogueId: f.next.id, text: '下一句。', startMs: 1300, endMs: 2000 }]);
  expect(plan.choices.filter(row => row.mode !== 'borrow-tail').every(row => row.project === null)).toBe(true);
});

it('borrows tail time for a longer replacement line while keeping shot duration, expressions, sfx, and camera intact', () => {
  const base = buildProject();
  const a1 = '10000000-0000-4000-8000-000000002001';
  const a2 = '10000000-0000-4000-8000-000000002002';
  const a3 = '10000000-0000-4000-8000-000000002003';
  const aLong = '10000000-0000-4000-8000-000000002004';
  const sfxAsset = '10000000-0000-4000-8000-000000002005';
  base.assets.push(...[
    { id: a1, name: '21精灵', durationMs: 2438 },
    { id: a2, name: '22狗蛋', durationMs: 3012 },
    { id: a3, name: '23狗蛋', durationMs: 1862 },
    { id: aLong, name: '21精灵长版', durationMs: 2563 },
    { id: sfxAsset, name: '拳', durationMs: 550 },
  ].map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'b'.repeat(64) })));
  const script = '镜头：09 职业病\n背景：背景\n出场：熊猫\n时长：7.792s\n对白：\n熊猫：Ex……cel 修真辅助系统！\n熊猫：到异世界了，还逃不过打工的命吗？\n熊猫：连金手指都要欺负我……';
  let project = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] }, script, { bindSpeakerInstances: true })));
  const shot = project.shots[0]!;
  project = ProjectSchema.parse({ ...project, shots: [{ ...shot, durationMs: 7792 }] });
  const [d1, d2, d3] = project.shots[0]!.dialogues;
  const service = new DialogueService();
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d1!.id, startMs: 0, endMs: 2438 });
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d2!.id, startMs: 2438, endMs: 5450 });
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d3!.id, startMs: 5450, endMs: 7312 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d1!.id, assetId: a1, sourceStartMs: 0, sourceEndMs: 2438 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d2!.id, assetId: a2, sourceStartMs: 0, sourceEndMs: 3012 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d3!.id, assetId: a3, sourceStartMs: 0, sourceEndMs: 1862 });
  project = service.update(project, { shotId: shot.id, dialogueId: d2!.id, subtitleWindow: { startMs: 2480, endMs: 5400 } });
  const sfxClipId = crypto.randomUUID(), secondSfxId = crypto.randomUUID();
  const exprEventId = crypto.randomUUID();
  project = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(s => s.id !== shot.id ? s : {
      ...s,
      dialogues: [...s.dialogues, { ...d3!, id: crypto.randomUUID(), text: '待录', startMs: 7450, endMs: 7450 }],
      audioClips: [...s.audioClips, { id: sfxClipId, name: '拳', assetId: sfxAsset, startMs: 1417, endMs: 1967, offsetMs: 0, volume: 1, role: 'sfx' as const },
        { id: secondSfxId, name: '枪', assetId: sfxAsset, startMs: 1750, endMs: 2100, offsetMs: 0, volume: 0.8, role: 'sfx' as const }],
      timelineEvents: [...s.timelineEvents, { id: exprEventId, type: 'expression' as const, layerId: d1!.speakerLayerId!, startMs: 1208, endMs: 1208, expressionId: base.characters[0]!.expressions![0]!.id }],
    }),
  });
  const plan = planScriptLineVoiceRevision(project, {
    sourceId: project.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong,
  });
  const borrow = plan.choices.find(row => row.mode === 'borrow-tail')!;
  expect(borrow).toBeDefined();
  expect(borrow.blockers).toEqual([]);
  expect(borrow.borrowTail).toMatchObject({ borrowMs: 125, availableTailMs: 480, shortfallMs: 0, remainingTailMs: 355, movedDialogueIds: [d2!.id, d3!.id] });
  const after = borrow.project!.shots[0]!;
  expect(after.durationMs).toBe(7792);
  expect(after.dialogues[0]).toMatchObject({ id: d1!.id, startMs: 0, endMs: 2563 });
  expect(after.dialogues[1]).toMatchObject({ id: d2!.id, startMs: 2563, endMs: 5575, subtitleWindow: { startMs: 2605, endMs: 5525 } });
  expect(after.dialogues[3]).toEqual(project.shots[0]!.dialogues[3]);
  expect(after.dialogues[2]).toMatchObject({ id: d3!.id, startMs: 5575, endMs: 7437 });
  expect(after.audioClips.find(c => c.id === after.dialogues[1]!.audioClipId)).toMatchObject({ startMs: 2563, endMs: 5575 });
  expect(after.audioClips.find(c => c.id === after.dialogues[2]!.audioClipId)).toMatchObject({ startMs: 5575, endMs: 7437 });
  expect(after.audioClips.find(c => c.id === sfxClipId)).toEqual(project.shots[0]!.audioClips.find(c => c.id === sfxClipId));
  expect(after.audioClips.find(c => c.id === secondSfxId)).toEqual(project.shots[0]!.audioClips.find(c => c.id === secondSfxId));
  expect(after.timelineEvents.find(e => e.id === exprEventId)).toEqual(project.shots[0]!.timelineEvents.find(e => e.id === exprEventId));
  expect(after.camera).toEqual(project.shots[0]!.camera);
  expect(after.layers).toEqual(project.shots[0]!.layers);

  const cueId = crypto.randomUUID();
  const withCue = ProjectSchema.parse({ ...project, shots: project.shots.map(s => s.id !== shot.id ? s : {
    ...s, effectCues: [{ id: cueId, name: '跟句拳声', driver: { kind: 'dialogue', id: d2!.id, edge: 'start' },
      lastDriverMs: 2438, layerIds: [], eventIds: [], audioClipIds: [sfxClipId] }],
  }) });
  const voiceInput = { sourceId: project.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong };
  const approved = (mode: 'follow' | 'lock') => planScriptLineVoiceRevision(withCue, {
    ...voiceInput, soundCuePolicies: [{ cueId, clipId: sfxClipId, mode }],
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(planScriptLineVoiceRevision(withCue, voiceInput).choices.find(c => c.mode === 'borrow-tail')!.project).toBeNull();
  const following = approved('follow');
  expect(following.project!.shots[0]!.audioClips.find(c => c.id === sfxClipId)).toMatchObject({ startMs: 1542, endMs: 2092, volume: 1, offsetMs: 0 });
  expect(following.project!.shots[0]!.effectCues![0]!.lastDriverMs).toBe(2563);
  expect(following.soundChanges).toMatchObject([{ cueId, clipId: sfxClipId, mode: 'follow', before: { startMs: 1417, endMs: 1967 }, after: { startMs: 1542, endMs: 2092 } }]);
  const fixed = approved('lock');
  expect(fixed.project!.shots[0]!.audioClips.find(c => c.id === sfxClipId)).toEqual(project.shots[0]!.audioClips.find(c => c.id === sfxClipId));
  expect(fixed.project!.shots[0]!.effectCues![0]!.lockedAudioClipIds).toEqual([sfxClipId]);
  const guarded = planScriptLineVoiceRevision(withCue, { ...voiceInput, protectedRanges: [{ startMs: 1500, endMs: 1600 }],
    soundCuePolicies: [{ cueId, clipId: sfxClipId, mode: 'follow' }] }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(guarded.project).toBeNull();
  const lateCue = ProjectSchema.parse({ ...withCue, shots: withCue.shots.map(s => s.id !== shot.id ? s : {
    ...s, audioClips: s.audioClips.map(clip => clip.id === sfxClipId ? { ...clip, startMs: 7350, endMs: 7450 } : clip),
  }) });
  // Borrowing ends the last dialogue at 7437; the reserve starts at
  // 7552. The explicit SFX would newly cross the protected silence.
  const reserve = planScriptLineVoiceRevision(lateCue, { ...voiceInput, reservedTailSilenceMs: 240,
    soundCuePolicies: [{ cueId, clipId: sfxClipId, mode: 'follow' }] }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(reserve.borrowTail?.shortfallMs).toBe(0);
  expect(reserve.project).toBeNull();
  expect(reserve.blockers.join('；')).toContain('保护区间');
  const still = planScriptLineVoiceRevision(withCue, { ...voiceInput, sourceEndMs: 2400,
    soundCuePolicies: [{ cueId, clipId: sfxClipId, mode: 'lock' }] }).choices.find(c => c.mode === 'keep')!;
  expect(still.project!.shots[0]!.effectCues![0]!.lockedAudioClipIds).toEqual([sfxClipId]);
  expect(still.soundChanges).toMatchObject([{ cueId, clipId: sfxClipId, mode: 'lock', before: { startMs: 1417, endMs: 1967 }, after: { startMs: 1417, endMs: 1967 } }]);
  const unlocked = planScriptLineVoiceRevision(still.project!, { ...voiceInput, assetId: a1,
    soundCuePolicies: [{ cueId, clipId: sfxClipId, mode: 'follow' }] }).choices.find(c => c.mode === 'keep')!;
  expect(unlocked.project!.shots[0]!.effectCues![0]!.lockedAudioClipIds).toBeUndefined();
  expect(unlocked.soundChanges).toMatchObject([{ mode: 'follow', before: { startMs: 1417, endMs: 1967 }, after: { startMs: 1417, endMs: 1967 } }]);
  expect(plan.unassociatedSounds).toMatchObject([{ clipId: sfxClipId, disposition: 'unknown-kept-fixed' }, { clipId: secondSfxId, disposition: 'unknown-kept-fixed' }]);
});

it('reports the exact shortfall when borrowing 250ms exceeds 236ms remaining tail and blocks locked subsequent speakers', () => {
  const base = buildProject();
  base.characters[0]!.mouthPoseSet = { driveMode: 'mouth-poses', restPoseId: rest,
    poses: [{ id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: open, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } }],
    analyzerMapping: { rest, closed: rest, open, round: open, wide: open } };
  const a1 = '10000000-0000-4000-8000-000000003001';
  const a2 = '10000000-0000-4000-8000-000000003002';
  const aTooLong = '10000000-0000-4000-8000-000000003003';
  const aFits = '10000000-0000-4000-8000-000000003004';
  base.assets.push(...[
    { id: a1, name: '48狗蛋', durationMs: 3105 },
    { id: a2, name: '49狗蛋', durationMs: 2659 },
    { id: aTooLong, name: '48长250', durationMs: 3355 },
    { id: aFits, name: '48长100', durationMs: 3205 },
  ].map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'c'.repeat(64) })));
  const script = '镜头：20 好牙口\n背景：背景\n出场：熊猫\n时长：6s\n对白：\n熊猫：修仙界的牙口都这么顶的吗？\n熊猫：刚才砸地上，连层皮都没擦破！';
  let project = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] }, script, { bindSpeakerInstances: true })));
  const shot = project.shots[0]!;
  const [d1, d2] = shot.dialogues;
  const service = new DialogueService();
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d1!.id, startMs: 0, endMs: 3105 });
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d2!.id, startMs: 3105, endMs: 5764 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d1!.id, assetId: a1, sourceStartMs: 0, sourceEndMs: 3105 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d2!.id, assetId: a2, sourceStartMs: 0, sourceEndMs: 2659 });

  const planShortfall = planScriptLineVoiceRevision(project, {
    sourceId: project.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aTooLong,
  });
  const borrowShortfall = planShortfall.choices.find(row => row.mode === 'borrow-tail')!;
  expect(borrowShortfall.project).toBeNull();
  expect(borrowShortfall.borrowTail).toMatchObject({ borrowMs: 250, availableTailMs: 236, shortfallMs: 14 });
  expect(borrowShortfall.blockers.some(m => m.includes('14'))).toBe(true);
  const protectedTail = planScriptLineVoiceRevision(project, {
    sourceId: project.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aTooLong,
    reservedTailSilenceMs: 80,
  }).choices.find(row => row.mode === 'borrow-tail')!;
  expect(protectedTail.project).toBeNull();
  expect(protectedTail.borrowTail).toMatchObject({ borrowMs: 250, availableTailMs: 156, shortfallMs: 94, reservedTailSilenceMs: 80 });
  const followingShot = { ...project.shots[0]!, id: crypto.randomUUID(), name: '21 后镜', durationMs: 1000,
    dialogues: [], audioClips: [], timelineEvents: [] };
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID(), nextOccurrenceId = crypto.randomUUID();
  const editorial = ProjectSchema.parse({ ...project, shots: [...project.shots, followingShot], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '正片', occurrences: [
      { id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 6000 },
      { id: nextOccurrenceId, shotId: followingShot.id, sourceInMs: 0, sourceOutMs: 1000,
        transitionIn: { kind: 'dissolve', durationMs: 100 } },
    ] }] });
  const extensionInput = { sourceId: project.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: d1!.id, text: d1!.text,
    assetId: aTooLong, reservedTailSilenceMs: 80 };
  const noApproval = planScriptLineVoiceRevision(editorial, extensionInput).choices.find(row => row.mode === 'extend')!;
  expect(noApproval.project).toBeNull();
  expect(noApproval.extension).toMatchObject({ addedMs: 94, shotBeforeMs: 6000, shotAfterMs: 6094, episodeBeforeMs: 6900, episodeAfterMs: 6994 });
  const extended = planScriptLineVoiceRevision(editorial, { ...extensionInput, allowExtendShot: true }).choices.find(row => row.mode === 'extend')!;
  expect(extended.blockers).toEqual([]);
  expect(extended.extension?.affectedSpans).toContainEqual(expect.objectContaining({ occurrenceId: nextOccurrenceId,
    before: {startMs: 5900, endMs: 6900}, after: {startMs: 5994, endMs: 6994}, transitionMs: 100 }));
  expect(extended.project!.shots[0]!.durationMs).toBe(6094);
  expect(extended.project!.shots[0]!.dialogues[1]).toMatchObject({ startMs:3355, endMs:6014 });
  expect(extended.project!.shots[1]).toEqual(editorial.shots[1]);
  expect(extended.project!.editorialSequences![0]!.occurrences[0]!.sourceOutMs).toBe(6094);
  expect(extended.project!.editorialSequences![0]!.occurrences[1]).toEqual(editorial.editorialSequences![0]!.occurrences[1]);
  expect(editorial.shots[0]!.durationMs).toBe(6000);
  // The duration must cover actual explicitly following sounds too: the
  // 250ms driver shift puts this sound's end at 6230, so 80ms reserve needs 6310.
  const tailSfx = crypto.randomUUID(), tailCue = crypto.randomUUID(), lateExpression = crypto.randomUUID();
  const withDependencies = ProjectSchema.parse({ ...editorial, shots: editorial.shots.map(row => row.id !== shot.id ? row : {
    ...row, audioClips: [...row.audioClips, { id: tailSfx, name: '跟句尾声', assetId: a2, role: 'sfx',
      startMs: 5890, endMs: 5980, offsetMs: 0, volume: 1 }],
    effectCues: [{ id: tailCue, name: '后句声效', driver: { kind: 'dialogue', id: d2!.id, edge: 'start' },
      lastDriverMs: 3105, layerIds: [], eventIds: [], audioClipIds: [tailSfx] }],
    timelineEvents: [...row.timelineEvents, { id: lateExpression, type: 'expression', layerId: d2!.speakerLayerId!,
      startMs: 5700, endMs: 5990, expressionId: base.characters[0]!.expressions![0]!.id }],
  }) });
  const followInput = { ...extensionInput, allowExtendShot: true,
    soundCuePolicies: [{ cueId: tailCue, clipId: tailSfx, mode: 'follow' as const }],
    manualPerformancePolicy: 'follow-dialogue' as const, followPerformanceEventIds: [lateExpression] };
  const withFollow = planScriptLineVoiceRevision(withDependencies, followInput).choices.find(row => row.mode === 'extend')!;
  expect(withFollow.blockers).toEqual([]);
  expect(withFollow.extension).toMatchObject({ addedMs: 310, shotAfterMs: 6310, episodeAfterMs: 7210 });
  expect(withFollow.project!.shots[0]!.audioClips.find(row => row.id === tailSfx)).toMatchObject({ startMs: 6140, endMs: 6230 });
  expect(withFollow.project!.shots[0]!.timelineEvents.find(row => row.id === lateExpression)).toMatchObject({ startMs: 5950, endMs: 6240 });
  expect(withDependencies.shots[0]!.durationMs).toBe(6000);
  expect(planScriptLineVoiceRevision(withDependencies, { ...followInput, soundCuePolicies: [] })
    .choices.find(row => row.mode === 'extend')!.project).toBeNull();
  expect(planScriptLineVoiceRevision(withDependencies, { ...followInput, protectedRanges: [{startMs: 5920,endMs:5930}] })
    .choices.find(row => row.mode === 'extend')!.project).toBeNull();
  // An authorized non-point visual expression can continue during silent tail.
  // Locking the sound needs no extra silent audio budget for it.
  const visualOnly = planScriptLineVoiceRevision(withDependencies, { ...followInput,
    soundCuePolicies: [{ cueId: tailCue, clipId: tailSfx, mode: 'lock' }] }).choices.find(row => row.mode === 'extend')!;
  expect(visualOnly.blockers).toEqual([]);
  expect(visualOnly.extension).toMatchObject({ addedMs: 240, shotAfterMs: 6240 });
  expect(visualOnly.project!.shots[0]!.audioClips.find(row => row.id === tailSfx)).toEqual(withDependencies.shots[0]!.audioClips.find(row => row.id === tailSfx));
  const absoluteSound = ProjectSchema.parse({ ...editorial, editorialSequences: [{ ...editorial.editorialSequences![0]!,
    audioMix: { clips: [{ id: crypto.randomUUID(), assetId: a1, name:'整集声音', bus:'effects', startMs: 5900, endMs: 6000, offsetMs: 0, gain: 1 }] } }] });
  const guarded = planScriptLineVoiceRevision(absoluteSound, { ...extensionInput, allowExtendShot: true }).choices.find(row => row.mode === 'extend')!;
  expect(guarded.project).toBeNull();
  expect(guarded.blockers.join('；')).toContain('整集音轨');
  expect(guarded.extension?.affectedAudio).toEqual([{name:'整集声音',timing:{startMs:5900,endMs:6000}}]);
  const finalized = planScriptLineVoiceRevision(editShotApproval(editorial, followingShot.id, 'finalize'),
    { ...extensionInput, allowExtendShot: true }).choices.find(row => row.mode === 'extend')!;
  expect(finalized.project).toBeNull();
  expect(finalized.extension?.affectedSpans).toContainEqual(expect.objectContaining({ shotId: followingShot.id, finalized: true }));
  expect(finalized.blockers.join('；')).toContain('定稿');

  const lockedNext = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(s => s.id !== shot.id ? s : {
      ...s,
      layers: s.layers.map(l => l.id === d2!.speakerLayerId ? { ...l, locked: true } : l),
    }),
  });
  // Lock only d2 by giving d1 narrator or separate layer? Here both share layer so d1 is also blocked by revision.impact.blockedReason.
  // Verify borrow-tail is blocked when a moved line has a manual mouth-pose.
  const manualOnNext = setManualMouthPose(project, shot.id, d2!.speakerLayerId!, crypto.randomUUID(), { dialogueId: d2!.id, poseId: open, startMs: 3200, endMs: 3500 });
  const planManual = planScriptLineVoiceRevision(manualOnNext, {
    sourceId: manualOnNext.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aFits,
  });
  const borrowManual = planManual.choices.find(row => row.mode === 'borrow-tail')!;
  expect(borrowManual.borrowTail?.conflicts.some(c => c.kind === 'manual-mouth-pose' && c.dialogueId === d2!.id)).toBe(true);
  expect(planScriptLineVoiceRevision(lockedNext, {
    sourceId: lockedNext.genesisScriptSources![0]!.id, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aFits,
  }).choices.every(c => c.project === null)).toBe(true);
});

it('reports locked dialogue, reserved tail silence, and manual mouth/expression conflicts and compares keep-in-place vs follow-dialogue (#2134)', () => {
  const base = buildProject();
  base.characters[0]!.mouthPoseSet = { driveMode: 'mouth-poses', restPoseId: rest,
    poses: [{ id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: open, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } }],
    analyzerMapping: { rest, closed: rest, open, round: open, wide: open } };
  const a1 = '10000000-0000-4000-8000-000000004001';
  const a2 = '10000000-0000-4000-8000-000000004002';
  const a3 = '10000000-0000-4000-8000-000000004003';
  const aLong1 = '10000000-0000-4000-8000-000000004004';
  const aLong2 = '10000000-0000-4000-8000-000000004005';
  const aTooLong2 = '10000000-0000-4000-8000-000000004006';
  base.assets.push(...[
    { id: a1, name: '21精灵', durationMs: 2438 },
    { id: a2, name: '22狗蛋', durationMs: 3012 },
    { id: a3, name: '23狗蛋', durationMs: 1862 },
    { id: aLong1, name: '21长125', durationMs: 2563 },
    { id: aLong2, name: '22长200', durationMs: 3212 },
    { id: aTooLong2, name: '22长400', durationMs: 3412 },
  ].map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'd'.repeat(64) })));
  const script = '镜头：09 职业病\n背景：背景\n出场：熊猫\n时长：7.792s\n对白：\n熊猫：首句。\n熊猫：次句。\n熊猫：三句。';
  let project = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] }, script, { bindSpeakerInstances: true })));
  const shot = project.shots[0]!;
  project = ProjectSchema.parse({ ...project, shots: [{ ...shot, durationMs: 7792 }] });
  const [d1, d2, d3] = project.shots[0]!.dialogues;
  const service = new DialogueService();
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d1!.id, startMs: 0, endMs: 2438 });
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d2!.id, startMs: 2438, endMs: 5450 });
  project = service.setTiming(project, { shotId: shot.id, dialogueId: d3!.id, startMs: 5450, endMs: 7312 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d1!.id, assetId: a1, sourceStartMs: 0, sourceEndMs: 2438 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d2!.id, assetId: a2, sourceStartMs: 0, sourceEndMs: 3012 });
  project = service.bindAudio(project, { shotId: shot.id, dialogueId: d3!.id, assetId: a3, sourceStartMs: 0, sourceEndMs: 1862 });
  const manualId = crypto.randomUUID();
  // Place manual mouth-pose near the start of d2 (inside [2438, 2563)) to verify reconcileDialogueMouthPoses never clips it.
  project = setManualMouthPose(project, shot.id, d2!.speakerLayerId!, manualId, { dialogueId: d2!.id, poseId: open, startMs: 2450, endMs: 2550 });
  const exprId = crypto.randomUUID();
  project = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(s => s.id !== shot.id ? s : {
      ...s,
      timelineEvents: [...s.timelineEvents, { id: exprId, type: 'expression' as const, layerId: d2!.speakerLayerId!, startMs: 2708, endMs: 2708, expressionId: base.characters[0]!.expressions![0]!.id }],
    }),
  });
  const sourceId = project.genesisScriptSources![0]!.id;

  const generatedProject = applyMouthPoseDraft(project, { shotId: shot.id, dialogueId: d2!.id, layerId: d2!.speakerLayerId!, startMs: 2438, endMs: 5450 },
    [{ category: 'open', startMs: 2438, endMs: 5450 }], () => crypto.randomUUID());
  const generated = generatedProject.shots[0]!.timelineEvents.find(event => event.type === 'mouth-pose' && event.origin === 'generated' && event.dialogueId === d2!.id)!;
  const generatedInput = { sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1 };
  expect(planScriptLineVoiceRevision(generatedProject, generatedInput).choices.find(c => c.mode === 'borrow-tail')!.project).toBeNull();
  const generatedFollow = planScriptLineVoiceRevision(generatedProject, { ...generatedInput, followGeneratedDialogueIds: [d2!.id] }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(generatedFollow.blockers).toEqual([]);
  expect(generatedFollow.project!.shots[0]!.timelineEvents.find(event => event.id === generated.id)).toMatchObject({ startMs: generated.startMs + 125, endMs: generated.endMs + 125 });
  expect(generatedFollow.project!.shots[0]!.timelineEvents.find(event => event.id === manualId)).toMatchObject({ startMs: 2450, endMs: 2550 });
  const ownedGenerated = ProjectSchema.parse({ ...generatedProject, shots: generatedProject.shots.map(s => s.id !== shot.id ? s : {
    ...s, effectCues: [{ id: crypto.randomUUID(), name: '不应绕过联动', driver: { kind: 'dialogue', id: d1!.id, edge: 'start' },
      lastDriverMs: 0, layerIds: [], eventIds: [generated.id], audioClipIds: [] }],
  }) });
  expect(planScriptLineVoiceRevision(ownedGenerated, { ...generatedInput, followGeneratedDialogueIds: [d2!.id] }).choices.find(c => c.mode === 'borrow-tail')!.project).toBeNull();


  // 1. Locked next dialogue
  const lockedPlan = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1, lockedDialogueIds: [d2!.id],
  });
  const lockedBorrow = lockedPlan.choices.find(c => c.mode === 'borrow-tail')!;
  expect(lockedBorrow.project).toBeNull();
  expect(lockedBorrow.borrowTail?.conflicts).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'locked-dialogue', severity: 'blocker', dialogueId: d2!.id, dialogueText: '次句。', startMs: 2438, endMs: 5450 }),
  ]));
  // Trimming the recording to fit original duration still works without disabling revision
  const trimmedPlan = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1, sourceStartMs: 0, sourceEndMs: 2400, lockedDialogueIds: [d2!.id],
  });
  expect(trimmedPlan.choices.find(c => c.mode === 'keep')!.project).not.toBeNull();

  // 2. Reserved tail silence (400ms reserved out of 480ms raw tail -> only 80ms borrowable, 125ms needs 45ms more)
  const silencePlan = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1, reservedTailSilenceMs: 400,
  });
  const silenceBorrow = silencePlan.choices.find(c => c.mode === 'borrow-tail')!;
  expect(silenceBorrow.project).toBeNull();
  expect(silenceBorrow.borrowTail).toMatchObject({ borrowMs: 125, availableTailMs: 80, shortfallMs: 45, reservedTailSilenceMs: 400 });
  expect(silenceBorrow.borrowTail?.conflicts).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'reserved-tail-silence', severity: 'blocker' }),
  ]));

  // Only an explicitly continuous 111ms tail is authorized; later space
  // across a protected/unknown gap cannot pay the remaining 14ms.
  const selectedRanges = { protectedRanges: [{ startMs: 7423, endMs: 7480 }],
    borrowableRanges: [{ startMs: 7312, endMs: 7423 }, { startMs: 7480, endMs: 7792 }] };
  const bounded = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1, reservedTailSilenceMs: 50, ...selectedRanges,
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(bounded.project).toBeNull();
  expect(bounded.borrowTail).toMatchObject({ availableTailMs: 111, shortfallMs: 14 });
  expect(bounded.borrowTail?.conflicts.some(c => c.kind === 'reserved-tail-silence')).toBe(false);
  expect(bounded.borrowTail?.conflicts).toContainEqual(expect.objectContaining({ kind: 'borrowable-range', severity: 'blocker' }));

  const cutExpressionId = crypto.randomUUID();
  const cutProject = ProjectSchema.parse({ ...project,
    editorialSequences: [{ id: crypto.randomUUID(), name: '截短作品', occurrences: [{
      id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 7500,
    }] }],
    shots: project.shots.map(s => s.id !== shot.id ? s : { ...s, timelineEvents: [...s.timelineEvents,
      { id: cutExpressionId, type: 'expression' as const, layerId: d3!.speakerLayerId!,
        startMs: 7000, endMs: 7450, expressionId: base.characters[0]!.expressions![0]!.id }] }),
  });
  // Dialogues alone fit the cut (7312+125=7437), but the selected
  // expression would end at 7575, beyond this occurrence's 7500 endpoint.
  const cutBlocked = planScriptLineVoiceRevision(cutProject, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1,
    manualPerformancePolicy: 'follow-dialogue', followPerformanceEventIds: [cutExpressionId],
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(cutBlocked.project).toBeNull();
  expect(cutBlocked.blockers.join('；')).toContain('出场切点');
  expect(cutProject.shots[0]!.timelineEvents.find(e => e.id === cutExpressionId)?.endMs).toBe(7450);
  const cutKept = planScriptLineVoiceRevision(cutProject, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1,
    manualPerformancePolicy: 'keep-in-place',
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(cutKept.project!.shots[0]!.timelineEvents.find(e => e.id === cutExpressionId)?.endMs).toBe(7450);
  const authorized = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1,
    borrowableRanges: [{ startMs: 7312, endMs: 7500 }],
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(authorized.project).not.toBeNull();
  expect(authorized.borrowTail).toMatchObject({ availableTailMs: 188, shortfallMs: 0 });
  const protectedReaction = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1,
    protectedRanges: [{ startMs: 2700, endMs: 2710 }],
    borrowableRanges: [{ startMs: 7312, endMs: 7792 }],
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(protectedReaction.project).toBeNull();
  expect(protectedReaction.borrowTail?.conflicts).toContainEqual(expect.objectContaining({ kind: 'protected-range', startMs: 2700, endMs: 2710 }));
  expect(project.shots[0]!.dialogues[1]!.startMs).toBe(2438);

  const inside = crypto.randomUUID();
  project = setManualMouthPose(project, shot.id, d2!.speakerLayerId!, inside, { dialogueId: d2!.id, poseId: open, startMs: 3450, endMs: 3550 });
  // 3. Manual mouth-pose + expression on subsequent dialogue: compare keep-in-place vs follow-dialogue
  const keepInPlacePlan = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1, manualPerformancePolicy: 'keep-in-place',
  });
  const keepBorrow = keepInPlacePlan.choices.find(c => c.mode === 'borrow-tail')!;
  expect(keepBorrow.project).not.toBeNull();
  expect(keepBorrow.borrowTail?.conflicts).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'manual-mouth-pose', severity: 'warning', dialogueId: d2!.id, eventId: manualId, startMs: 2450, endMs: 2550 }),
    expect.objectContaining({ kind: 'expression-event', severity: 'warning', dialogueId: d2!.id, eventId: exprId, startMs: 2708, endMs: 2708 }),
  ]));
  expect(keepBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === manualId)).toMatchObject({ startMs: 2450, endMs: 2550, origin: 'manual', poseId: open });
  expect(keepBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === exprId)).toMatchObject({ startMs: 2708, endMs: 2708 });

  expect(keepBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === inside)).toMatchObject({ startMs: 3450, endMs: 3550, dialogueId: d2!.id });
  expect(keepBorrow.borrowTail?.conflicts.find(c => c.eventId === manualId)?.label).toContain('解除对白关联');
  const secondBorrow = planScriptLineVoiceRevision(keepBorrow.project!, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong2, sourceEndMs: 2688,
    manualPerformancePolicy: 'follow-dialogue', followPerformanceEventIds: [inside],
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(secondBorrow.borrowTail?.followedEventIds).toContain(inside);
  expect(secondBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === inside)).toMatchObject({
    startMs: 3575, endMs: 3675, dialogueId: d2!.id,
  });
  const baseFollowInput = {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1,
    manualPerformancePolicy: 'follow-dialogue' as const,
  };
  for (const ids of [undefined, []]) {
    const omittedOrEmpty = planScriptLineVoiceRevision(project, { ...baseFollowInput, followPerformanceEventIds: ids })
      .choices.find(c => c.mode === 'borrow-tail')!;
    expect(omittedOrEmpty.borrowTail?.followedEventIds).toEqual([]);
    expect(omittedOrEmpty.project!.shots[0]!.timelineEvents).toEqual(keepBorrow.project!.shots[0]!.timelineEvents);
    expect(omittedOrEmpty.project!.shots[0]!.dialogues).toEqual(keepBorrow.project!.shots[0]!.dialogues);
  }
  const singleAuthorized = planScriptLineVoiceRevision(project, { ...baseFollowInput, followPerformanceEventIds: [inside] })
    .choices.find(c => c.mode === 'borrow-tail')!;
  expect(singleAuthorized.borrowTail?.followedEventIds).toEqual([inside]);
  expect(singleAuthorized.project!.shots[0]!.timelineEvents.find(e => e.id === inside)).toMatchObject({ startMs: 3575, endMs: 3675, dialogueId: d2!.id });
  for (const keptId of [manualId, exprId]) {
    expect(singleAuthorized.project!.shots[0]!.timelineEvents.find(e => e.id === keptId))
      .toEqual(keepBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === keptId));
  }
  const followPlan = planScriptLineVoiceRevision(project, {
    sourceId, shotId: shot.id, dialogueId: d1!.id, text: d1!.text, assetId: aLong1, manualPerformancePolicy: 'follow-dialogue',
    followPerformanceEventIds: [exprId, manualId, inside],
  });
  const followBorrow = followPlan.choices.find(c => c.mode === 'borrow-tail')!;
  expect(followBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === inside)).toMatchObject({ startMs: 3575, endMs: 3675, dialogueId: d2!.id });
  expect(followBorrow.project).not.toBeNull();
  expect(followBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === manualId)).toMatchObject({ startMs: 2575, endMs: 2675, origin: 'manual', poseId: open });
  expect(followBorrow.project!.shots[0]!.timelineEvents.find(e => e.id === exprId)).toMatchObject({ startMs: 2833, endMs: 2833 });

  // 4. Sequential replacement of two lines recalculates remaining tail (355ms left after step 1)
  // A native authored dialogue-anchor is the proof of association, not
  // proximity to a speaker. Explicitly authorize this one reaction, route
  // through the actual anchor owner, and keep its exact authored offset.
  const anchored = editDialogueAnchor(project, { shotId: shot.id, dialogueId: d2!.id, edge: 'start', eventId: exprId });
  expect(planScriptLineVoiceRevision(anchored, baseFollowInput).choices.find(c => c.mode === 'borrow-tail')!.project).toBeNull();
  const anchoredFollow = planScriptLineVoiceRevision(anchored, { ...baseFollowInput, followPerformanceEventIds: [exprId] })
    .choices.find(c => c.mode === 'borrow-tail')!;
  expect(anchoredFollow.blockers).toEqual([]);
  expect(anchoredFollow.project!.shots[0]!.timelineEvents.find(e => e.id === exprId)).toMatchObject({ startMs: 2833, endMs: 2833 });
  expect(anchoredFollow.project!.shots[0]!.dialogueAnchors).toEqual(anchored.shots[0]!.dialogueAnchors);
  expect(anchoredFollow.timingImpact).toContainEqual(expect.objectContaining({ kind: 'performance', id: exprId, disposition: 'follow',
    before: { startMs: 2708, endMs: 2708 }, after: { startMs: 2833, endMs: 2833 } }));
  expect(planScriptLineVoiceRevision(anchored, { ...baseFollowInput, followPerformanceEventIds: [exprId],
    protectedRanges: [{ startMs: 2820, endMs: 2840 }] }).choices.find(c => c.mode === 'borrow-tail')!.project).toBeNull();
  // An independently timed emitter can still consume the moved action's
  // part pose at birth, even when its driver clock and layer data are unchanged.
  const rig = buildLegPairFixture(), actionId = crypto.randomUUID();
  const movingPart = rig.partIds[0]!, fixedPart = rig.partIds[1]!;
  const listener = rig.project.shots[0]!.layers.find(row => row.id === rig.layerId)!;
  const actor = rig.project.characters.find(row => row.id === rig.characterId)!;
  const withActor = ProjectSchema.parse({ ...project, voiceProfiles: [...project.voiceProfiles, ...rig.project.voiceProfiles.filter(row => row.characterId === rig.characterId)], characters: [...project.characters, { ...actor,
    actions: [{ id: actionId, name: '偏头', kind: 'layered', tracks: [{ partId: movingPart, property: 'transform.offsetX',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 125, value: 20, interpolationToNext: 'linear' }] }] }] }],
    shots: project.shots.map(row => row.id !== shot.id ? row : { ...row,
      layers: [...row.layers, { ...listener, zIndex: Math.max(...row.layers.map(layer => layer.zIndex)) + 1 }] }) });
  const withAction = upsertCharacterActionEvent(withActor, shot.id, listener.id, { actionId, startMs: 2708, endMs: 3000 });
  const action = withAction.shots[0]!.timelineEvents.find(event => event.type === 'character-action' && event.layerId === listener.id)!;
  const withAnchor = editDialogueAnchor(withAction, { shotId: shot.id, dialogueId: d2!.id, edge: 'start', eventId: action.id });
  const emitter = (partId: string, model = withAnchor) => setParticleEmitter(model, shot.id, { emitter: {
    ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ff0000' }, space: 'world',
    startMs: 2792, lifetimeMs: 1000, anchor: { layerId: listener.id, target: { kind: 'part', partId } },
  } }).project;
  const followAction = (model: typeof project) => planScriptLineVoiceRevision(model, { ...baseFollowInput,
    followPerformanceEventIds: [action.id] }).choices.find(c => c.mode === 'borrow-tail')!;
  const attached = emitter(movingPart), unchanged = structuredClone(attached);
  expect(followAction(attached).project).toBeNull();
  expect(followAction(attached).blockers.join('；')).toMatch(/粒子.*部件/);
  expect(attached).toEqual(unchanged);
  const unrelated = emitter(fixedPart);
  expect(followAction(unrelated).project!.shots[0]!.layers).toEqual(unrelated.shots[0]!.layers);
  expect(followAction(unrelated).project!.shots[0]!.timelineEvents.find(row => row.id === action.id)?.startMs).toBe(2833);
  // Head following also changes parts not directly listed in tracks.
  const withHeadFollow = ProjectSchema.parse({ ...withAnchor, characters: withAnchor.characters.map(row =>
    row.id !== rig.characterId ? row : { ...row, headMotionBinding: { partIds: [movingPart, fixedPart] },
      actions: row.actions?.map(item => item.id !== actionId ? item : { ...item, headAnchorPartId: movingPart }) }) });
  const followingHead = followAction(emitter(fixedPart, withHeadFollow));
  expect(followingHead.project).toBeNull();
  expect(followingHead.blockers.join('；')).toMatch(/粒子.*部件/);
  // A different contributor may supply the head basis while the moved
  // action supplies the actual combined translation on that anchor.
  const contributorId = crypto.randomUUID(), contributorEventId = crypto.randomUUID();
  const mixed = ProjectSchema.parse({ ...unrelated, characters: unrelated.characters.map(row =>
    row.id !== rig.characterId ? row : { ...row, headMotionBinding: { partIds: [movingPart, fixedPart] },
      actions: [...row.actions!, { ...row.actions![0], id: contributorId, name: '并行头部基准', headAnchorPartId: movingPart }] }),
    shots: unrelated.shots.map(row => row.id !== shot.id ? row : { ...row, timelineEvents: [...row.timelineEvents,
      { id: contributorEventId, type: 'character-action', layerId: listener.id, actionId: contributorId, startMs: 2708, endMs: 3000 }] }) });
  const mixedShot = mixed.shots[0]!;
  const movedMixed = { ...mixedShot, timelineEvents: mixedShot.timelineEvents.map(event => event.id === action.id
    ? { ...event, startMs: event.startMs + 125, endMs: event.endMs + 125 } : event) };
  expect(() => assertUnchangedVoiceParticleDependencies(mixed, mixedShot, movedMixed)).toThrow(/粒子.*部件/);
  const afterStep1 = followBorrow.project!;
  const step2Ok = planScriptLineVoiceRevision(afterStep1, {
    sourceId, shotId: shot.id, dialogueId: d2!.id, text: d2!.text, assetId: aLong2,
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(step2Ok.project).not.toBeNull();
  expect(step2Ok.borrowTail).toMatchObject({ borrowMs: 200, availableTailMs: 355, shortfallMs: 0, remainingTailMs: 155 });

  const step2Shortfall = planScriptLineVoiceRevision(afterStep1, {
    sourceId, shotId: shot.id, dialogueId: d2!.id, text: d2!.text, assetId: aTooLong2,
  }).choices.find(c => c.mode === 'borrow-tail')!;
  expect(step2Shortfall.project).toBeNull();
  expect(step2Shortfall.borrowTail).toMatchObject({ borrowMs: 400, availableTailMs: 355, shortfallMs: 45 });
});

it('keeps a thought-only line out of new automatic mouth analysis while preserving hand-edited performance', () => {
  const f = fixture();
  const thought = new DialogueService().update(f.project, { shotId: f.shot.id, dialogueId: f.line.id, autoSpeechDisabled: true });
  const plan = planScriptLineVoiceRevision(thought, { ...f.input, assetId: shortId });
  expect(plan.mouth).toBe('none');
  expect(plan.choices[0]!.project!.shots[0]!.dialogues[0]!.autoSpeechDisabled).toBe(true);
  expect(plan.choices[0]!.project!.shots[0]!.timelineEvents.some(row => row.type === 'mouth-pose' && row.origin === 'generated')).toBe(false);
  expect(plan.choices[0]!.project!.shots[0]!.timelineEvents.find(row => row.id === f.manualId)).toEqual(thought.shots[0]!.timelineEvents.find(row => row.id === f.manualId));
});

it('borrows an explicitly authorized internal pause without moving the later dialogue, consuming the tail, or guessing silence', () => {
  const f = fixture();
  const third = { ...f.project.shots[0]!.dialogues[1]!, id: crypto.randomUUID(), text: '最后一句。', startMs: 2750, endMs: 3800 };
  const project = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(s => s.id !== f.shot.id ? s : {
    ...s, dialogues: [...s.dialogues, third],
  }) });
  const input = { ...f.input, assetId: longId };
  const plan = (ranges: { startMs: number; endMs: number }[], protectedRanges?: { startMs: number; endMs: number }[]) =>
    planScriptLineVoiceRevision(project, { ...input, borrowableRanges: ranges, protectedRanges });
  const authorized = [{ startMs: 1000, endMs: 1300 }, { startMs: 2000, endMs: 2600 }];
  const choice = plan(authorized).choices.find(row => row.mode === 'borrow-pause')!;
  expect(choice?.blockers).toEqual([]);
  expect(choice.borrowTail?.borrowedPause).toEqual({ startMs: 2000, endMs: 2600 });
  const result = choice.project!.shots[0]!;
  expect(result.durationMs).toBe(4000);
  expect(result.dialogues[0]).toMatchObject({ startMs: 0, endMs: 1900 });
  expect(result.dialogues[1]).toMatchObject({ startMs: 1900, endMs: 2600 });
  expect(result.dialogues[2]).toEqual(third);
  expect(result.audioClips[0]).toMatchObject({ assetId: longId, startMs: 0, endMs: 1900, offsetMs: 0 });
  expect(result.timelineEvents.find(row => row.id === f.manualId)).toMatchObject({ startMs: 300, endMs: 750 });
  expect(project.shots[0]!.dialogues[1]).toMatchObject({ startMs: 1300, endMs: 2000 });
  expect(plan([{ startMs: 1000, endMs: 1300 }]).choices.find(row => row.mode === 'borrow-pause')!.project).toBeNull();
  expect(plan(authorized, [{ startMs: 2400, endMs: 2450 }]).choices.find(row => row.mode === 'borrow-pause')!.project).toBeNull();
  const expression = { id: crypto.randomUUID(), type: 'expression' as const, layerId: f.line.speakerLayerId!,
    startMs: 1900, endMs: 2200, expressionId: project.characters[0]!.expressions![0]!.id };
  const withExpression = ProjectSchema.parse({ ...project, shots: project.shots.map(s => s.id !== f.shot.id ? s : {
    ...s, timelineEvents: [...s.timelineEvents, expression],
  }) });
  const follow = planScriptLineVoiceRevision(withExpression, { ...input, borrowableRanges: authorized, manualPerformancePolicy: 'follow-dialogue',
    followPerformanceEventIds: [expression.id] }).choices.find(row => row.mode === 'borrow-pause')!;
  expect(follow.project).toBeNull();
  expect(follow.blockers.join('；')).toContain('停顿的批准范围');
  const keep = planScriptLineVoiceRevision(withExpression, { ...input, borrowableRanges: authorized }).choices.find(row => row.mode === 'borrow-pause')!;
  expect(keep.project!.shots[0]!.timelineEvents.find(row => row.id === expression.id)).toEqual(expression);
});

it('keeps later performance after choosing a shorter recording unless the director explicitly chooses to tighten', () => {
  const f = fixture();
  const plan = planScriptLineVoiceRevision(f.project, { ...f.input, assetId: shortId });
  const keep = plan.choices.find(row => row.mode === 'keep')!;
  expect(keep.project!.shots[0]!.dialogues[1]).toEqual(f.project.shots[0]!.dialogues[1]);
  expect(keep.remainingSilenceMs).toBe(750);
  const tight = plan.choices.find(row => row.mode === 'tighten')!;
  expect(tight.blockers).toEqual([]);
  expect(tight.project!.shots[0]!.durationMs).toBe(4000);
  expect(tight.project!.shots[0]!.dialogues[1]).toMatchObject({startMs:1050, endMs:1750});
  expect(tight.project!.shots[0]!.timelineEvents.find(row=>row.id===f.manualId)).toMatchObject({startMs:300, endMs:750});
  const protectedPlan = planScriptLineVoiceRevision(f.project, { ...f.input, assetId:shortId, protectedRanges:[{startMs:1200,endMs:1250}] });
  expect(protectedPlan.choices.find(row=>row.mode==='keep')!.project).not.toBeNull();
  expect(protectedPlan.choices.find(row=>row.mode==='tighten')!.project).toBeNull();
});

it('reports protected-range conflict, legal shortfall, and alternatives before extension authorization while preserving unprotected extension and tail-borrow paths', () => {
  const base = buildProject();
  const a1 = crypto.randomUUID(), a2 = crypto.randomUUID(), aPlus250 = crypto.randomUUID(), aShort = crypto.randomUUID();
  const a9_1 = crypto.randomUUID(), a9_2 = crypto.randomUUID(), a9_3 = crypto.randomUUID(), a9_plus125 = crypto.randomUUID();
  const aPunch = crypto.randomUUID(), aBounce = crypto.randomUUID();
  base.assets.push(...[
    { id: a1, name: '48狗蛋', durationMs: 3105 },
    { id: a2, name: '49狗蛋', durationMs: 2659 },
    { id: aPlus250, name: '48狗蛋加长', durationMs: 3355 },
    { id: aShort, name: '48狗蛋短录', durationMs: 3200 },
    { id: a9_1, name: '21精灵', durationMs: 2438 },
    { id: a9_2, name: '22狗蛋', durationMs: 3012 },
    { id: a9_3, name: '23狗蛋', durationMs: 1862 },
    { id: a9_plus125, name: '21精灵加长', durationMs: 2563 },
    { id: aPunch, name: '拳', durationMs: 550 },
    { id: aBounce, name: '弹', durationMs: 590 },
  ].map(row => ({ ...row, kind: 'audio' as const, relativePath: `assets/${row.id}.wav`, mimeType: 'audio/wav' as const, sha256: 'd'.repeat(64) })));
  const mkShotProject = (script: string) =>
    ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, shots: [] }, script, { bindSpeakerInstances: true })));
  let project20 = mkShotProject('镜头：20 好牙口\n背景：背景\n出场：熊猫\n时长：6s\n对白：\n熊猫：修仙界的牙口都这么顶的吗？\n熊猫：刚才砸地上，连层皮都没擦破！');
  const shot20 = project20.shots[0]!, shot20Id = shot20.id;
  const [d20_1, d20_2] = shot20.dialogues;
  const source20Id = project20.genesisScriptSources![0]!.id;
  const service = new DialogueService();
  project20 = service.setTiming(project20, { shotId: shot20Id, dialogueId: d20_1!.id, startMs: 0, endMs: 3105 });
  project20 = service.setTiming(project20, { shotId: shot20Id, dialogueId: d20_2!.id, startMs: 3105, endMs: 5764 });
  project20 = service.bindAudio(project20, { shotId: shot20Id, dialogueId: d20_1!.id, assetId: a1, sourceStartMs: 0, sourceEndMs: 3105 });
  project20 = service.bindAudio(project20, { shotId: shot20Id, dialogueId: d20_2!.id, assetId: a2, sourceStartMs: 0, sourceEndMs: 2659 });

  let project9 = mkShotProject('镜头：09 职业病\n背景：背景\n出场：熊猫\n时长：8s\n对白：\n熊猫：Ex……cel 修真辅助系统！\n熊猫：到异世界了，还逃不过打工的命吗？\n熊猫：连金手指都要欺负我……');
  const shot9 = project9.shots[0]!, shot9Id = shot9.id;
  const [d9_1, d9_2, d9_3] = shot9.dialogues;
  const source9Id = project9.genesisScriptSources![0]!.id;
  project9 = service.setTiming(project9, { shotId: shot9Id, dialogueId: d9_1!.id, startMs: 0, endMs: 2438 });
  project9 = service.setTiming(project9, { shotId: shot9Id, dialogueId: d9_2!.id, startMs: 2438, endMs: 5450 });
  project9 = service.setTiming(project9, { shotId: shot9Id, dialogueId: d9_3!.id, startMs: 5450, endMs: 7312 });
  project9 = service.bindAudio(project9, { shotId: shot9Id, dialogueId: d9_1!.id, assetId: a9_1, sourceStartMs: 0, sourceEndMs: 2438 });
  project9 = service.bindAudio(project9, { shotId: shot9Id, dialogueId: d9_2!.id, assetId: a9_2, sourceStartMs: 0, sourceEndMs: 3012 });
  project9 = service.bindAudio(project9, { shotId: shot9Id, dialogueId: d9_3!.id, assetId: a9_3, sourceStartMs: 0, sourceEndMs: 1862 });
  project9 = ProjectSchema.parse({ ...project9, shots: project9.shots.map(row => row.id !== shot9Id ? row : {
    ...row, durationMs: 7792, audioClips: [
      ...row.audioClips,
      { id: crypto.randomUUID(), name: '拳', assetId: aPunch, role: 'sfx', startMs: 1417, endMs: 1967, offsetMs: 0, volume: 1 },
      { id: crypto.randomUUID(), name: '弹', assetId: aBounce, role: 'sfx', startMs: 1750, endMs: 2340, offsetMs: 0, volume: 1 },
    ],
  }) });

  // Shot 20 without protection: theoretical +14 ms is executable once authorized (6014 ms, line 2 -> 3355..6014 ms).
  const baseInput20 = {
    sourceId: source20Id, shotId: shot20Id, dialogueId: d20_1!.id, text: d20_1!.text, assetId: aPlus250,
    borrowableRanges: [{ startMs: 5764, endMs: 6000 }],
  };
  const unprotectedBefore = planScriptLineVoiceRevision(project20, baseInput20).choices.find(row => row.mode === 'extend')!;
  expect(unprotectedBefore.project).toBeNull();
  expect(unprotectedBefore.extension).toMatchObject({ addedMs: 14, legalShortfallMs: 14, executableWhenAuthorized: true, shotAfterMs: 6014 });
  expect(unprotectedBefore.blockers.join('；')).toContain('需明确授权');

  const unprotectedAfter = planScriptLineVoiceRevision(project20, { ...baseInput20, allowExtendShot: true }).choices.find(row => row.mode === 'extend')!;
  expect(unprotectedAfter.blockers).toEqual([]);
  expect(unprotectedAfter.project!.shots[0]!.durationMs).toBe(6014);
  expect(unprotectedAfter.project!.shots[0]!.dialogues[1]).toMatchObject({ startMs: 3355, endMs: 6014 });

  // Shot 20 with protected 5920–6000 ms: BEFORE authorization, extend must NOT claim +14 ms is executable upon approval,
  // and must NOT fake addedMs=94 across the fixed protected range. It distinguishes theoretical 14 ms vs legal shortfall 94 ms.
  const protectedInput20 = { ...baseInput20, protectedRanges: [{ startMs: 5920, endMs: 6000 }] };
  const protectedPlan = planScriptLineVoiceRevision(project20, protectedInput20);
  const protectedBorrow = protectedPlan.choices.find(row => row.mode === 'borrow-tail')!;
  expect(protectedBorrow.borrowTail).toMatchObject({ availableTailMs: 156, shortfallMs: 94 });
  const protectedExtendBefore = protectedPlan.choices.find(row => row.mode === 'extend')!;
  expect(protectedExtendBefore.project).toBeNull();
  expect(protectedExtendBefore.extension).toMatchObject({
    addedMs: 14, legalShortfallMs: 94, executableWhenAuthorized: false, shotBeforeMs: 6000, shotAfterMs: 6014,
  });
  expect(protectedExtendBefore.borrowTail?.conflicts).toContainEqual(expect.objectContaining({ kind: 'protected-range', startMs: 5920, endMs: 6000 }));
  expect(protectedExtendBefore.blockers.join('；')).toContain('5920–6000ms');
  expect(protectedExtendBefore.blockers.join('；')).toMatch(/短录|停顿/);
  expect(protectedExtendBefore.blockers.join('；')).not.toContain('延长镜头需明确授权');
  expect(protectedExtendBefore.blockers.join('；')).not.toContain('另开延镜方案');
  expect(planScriptLineVoiceRevision(project20, { ...protectedInput20, allowExtendShot: true }).choices.find(row => row.mode === 'extend')!.project).toBeNull();
  // Single-line / last-line shot with fixed protected tail also reports legal shortfall and alternatives before approval.
  const singleLineProject = ProjectSchema.parse({ ...project20, shots: [{ ...project20.shots[0]!,
    dialogues: [project20.shots[0]!.dialogues[1]!], audioClips: [project20.shots[0]!.audioClips[1]!] }] });
  const lastLineLong = crypto.randomUUID();
  const singleLineWithLong = ProjectSchema.parse({ ...singleLineProject, assets: [...singleLineProject.assets, {
    id: lastLineLong, name: '末句加长', durationMs: 2909, kind: 'audio', relativePath: 'assets/last-long.wav', mimeType: 'audio/wav', sha256: 'f'.repeat(64),
  }] });
  const singleExtend = planScriptLineVoiceRevision(singleLineWithLong, {
    sourceId: source20Id, shotId: shot20Id, dialogueId: d20_2!.id, text: d20_2!.text, assetId: lastLineLong,
    borrowableRanges: [{ startMs: 5764, endMs: 6000 }], protectedRanges: [{ startMs: 5920, endMs: 6000 }],
  }).choices.find(row => row.mode === 'extend')!;
  expect(singleExtend.project).toBeNull();
  expect(singleExtend.extension).toMatchObject({ addedMs: 14, legalShortfallMs: 94, executableWhenAuthorized: false });
  expect(singleExtend.blockers.join('；')).toContain('5920–6000ms');
  expect(singleExtend.blockers.join('；')).toMatch(/短录|停顿/);
  expect(singleExtend.blockers.join('；')).not.toContain('延长镜头需明确授权');
  // Real shorter recording (3200 ms, +95 ms <= 156 ms available) succeeds cleanly while preserving 5920–6000 ms protection.
  const shortAlt = planShortScriptLineVoiceAlternative(project20, protectedInput20, protectedPlan, aShort);
  const shortBorrow = shortAlt.plan.choices.find(row => row.mode === 'borrow-tail')!;
  expect(shortBorrow.blockers).toEqual([]);
  expect(shortBorrow.project!.shots[0]!.durationMs).toBe(6000);
  expect(shortBorrow.project!.shots[0]!.dialogues[1]).toMatchObject({ startMs: 3200, endMs: 5859 });

  // Shot 9 (+125 ms on line 1): line 2 starts 2563 ms, line 3 starts 5575 ms, punch/bounce stay 1417/1750 ms, duration stays 7792 ms.
  const shot9Plan = planScriptLineVoiceRevision(project9, {
    sourceId: source9Id, shotId: shot9Id, dialogueId: d9_1!.id, text: d9_1!.text, assetId: a9_plus125,
  });
  const shot9Borrow = shot9Plan.choices.find(row => row.mode === 'borrow-tail')!;
  expect(shot9Borrow.blockers).toEqual([]);
  const shot9After = shot9Borrow.project!.shots.find(row => row.id === shot9Id)!;
  expect(shot9After.durationMs).toBe(7792);
  expect(shot9After.dialogues[1]).toMatchObject({ startMs: 2563 });
  expect(shot9After.dialogues[2]).toMatchObject({ startMs: 5575 });
  expect(shot9After.audioClips.find(row => row.name === '拳')?.startMs).toBe(1417);
  expect(shot9After.audioClips.find(row => row.name === '弹')?.startMs).toBe(1750);
  // The existing 480ms of authored tail can be kept instead of consumed.
  // This is a separate meaningful, explicitly approved extension, even
  // though the ordinary borrowing candidate is already legal.
  const shot9Extension = shot9Plan.choices.find(row => row.mode === 'extend')!;
  expect(shot9Extension.project).toBeNull();
  expect(shot9Extension.extension).toMatchObject({ purpose: 'preserve-tail', addedMs: 125, legalShortfallMs: 0,
    executableWhenAuthorized: true, shotAfterMs: 7917 });
  const both = planScriptLineVoiceRevision(project9, {
    sourceId: source9Id, shotId: shot9Id, dialogueId: d9_1!.id, text: d9_1!.text, assetId: a9_plus125, allowExtendShot: true,
  });
  expect(both.choices.find(row => row.mode === 'borrow-tail')!.project!.shots[0]!.durationMs).toBe(7792);
  expect(both.choices.find(row => row.mode === 'extend')!.project!.shots[0]!.durationMs).toBe(7917);
  expect(shot9Borrow.timingImpact).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'dialogue', id: d9_2!.id, disposition: 'follow', before: { startMs: 2438, endMs: 5450 }, after: { startMs: 2563, endMs: 5575 } }),
    expect.objectContaining({ kind: 'subtitle', id: d9_3!.id, disposition: 'follow', before: { startMs: 5450, endMs: 7312 }, after: { startMs: 5575, endMs: 7437 } }),
    expect.objectContaining({ kind: 'sound', label: '拳', disposition: 'fixed', before: { startMs: 1417, endMs: 1967 }, after: { startMs: 1417, endMs: 1967 } }),
    expect.objectContaining({ kind: 'sound', label: '弹', disposition: 'fixed', before: { startMs: 1750, endMs: 2340 }, after: { startMs: 1750, endMs: 2340 } }),
  ]));
});
