import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DialogueService, LayerService, ProjectSchema, planScriptPerformance } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { editShotTake, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { readShotTake } from '../../src/domain/services/RehearsalChanges';
import { resolveMuseAdaptation } from '../../src/domain/scene/museAdaptation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { inspectDialogueAlignment } from '../../src/renderer/shell/desktopAutomationDialogueAlignment';
import { executeRecordingDecision, recordingDecision, reviewDialogueRecording } from '../../src/renderer/shell/desktopAutomationRecordingReview';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

function wave(durationMs: number) {
  const wav = Buffer.alloc(44 + durationMs * 32);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < durationMs * 16; i++) wav.writeInt16LE(Math.round(12000 * Math.sin(i / 8)), 44 + i * 2);
  return wav;
}
it.skipIf(!['ffmpeg', 'ffprobe'].every(name => spawnSync(name, ['-version']).status === 0))('uses the same exact sentence decision on actual saved WAV, preserves wrong speaker and missing lines, and locally withdraws after reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'recording-decision-'));
  const root = path.join(dir, 'review.pandastage');
  try {
    const service = new ProjectService();
    const empty = (await service.create(root, { name: '逐句试听' })).project;
    const bytes = wave(12000);
    const asset = { id: randomUUID(), kind: 'audio' as const, relativePath: 'assets/episode.wav', name: 'episode.wav',
      durationMs: 12000, sha256: createHash('sha256').update(bytes).digest('hex'), mimeType: 'audio/wav' as const };
    await writeFile(path.join(root, asset.relativePath), bytes);
    const base = buildProject(), rest = randomUUID(), open = randomUUID();
    base.characters[0]!.mouthPoseSet = { driveMode: 'mouth-poses', restPoseId: rest, poses: [
      { id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: open, name: '开口', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
    ], analyzerMapping: { rest, closed: rest, open, wide: open, round: open } };
    const plan = planScriptPerformance({ ...base, id: empty.id, assets: [...base.assets, asset], shots: [] },
      '镜头：开场\n时长：12s\n出场：熊猫\n对白：\n熊猫：好\n熊猫：好\n熊猫：别开门\n熊猫：继续\n---\n镜头：再见\n时长：4s\n出场：熊猫\n对白：\n熊猫：下一场', { bindSpeakerInstances: true });
    const adaptationPreview = resolveMuseAdaptation(plan, { workId: randomUUID(), version: 'V1', title: '原稿', mode: 'compressed',
      readThrough: { chapter: '第一章', start: 1, end: 2 }, excerpts: [{ key: 'first', at: { chapter: '第一章', start: 1, end: 2 }, text: '原稿对白' }], links: [], claims: [], clues: [] });
    const draft = plan.candidateProject!;
    const shot = draft.shots[0]!, [first, second, third, fourth] = shot.dialogues;
    const dialogues = new DialogueService();
    let arranged = draft;
    for (const [i, line] of shot.dialogues.entries()) arranged = dialogues.setTiming(arranged, { shotId: shot.id, dialogueId: line.id,
      startMs: i * 1500 + 100, endMs: i * 1500 + 800 });
    const forked = editShotTake(arranged, shot.id, { kind: 'fork', name: '独立演法B' });
    const set = forked.shotTakes!.find(row => row.shotId === shot.id)!;
    const bId = set.activeId, aId = set.takes.find(row => row.id !== bId)!.id;
    let b = dialogues.update(forked, { shotId: shot.id, dialogueId: first!.id, text: '好啊' });
    b = dialogues.bindAudio(b, { shotId: shot.id, dialogueId: first!.id, assetId: asset.id, sourceStartMs: 250, sourceEndMs: 550,
      recordingStartMs: 250, durationPolicy: 'adjust' });
    const bProject = preserveShotTakes(forked, b);
    const bShot = bProject.shots.find(row => row.id === shot.id)!;
    const selectedA = editShotTake(bProject, shot.id, { kind: 'switch', takeId: aId });
    const initial = ProjectSchema.parse(captureGenesisScriptSource({ ...plan, candidateProject: selectedA, adaptationPreview }));
    const otherTake = (project: typeof initial) => readShotTake(project.shots.find(row => row.id === shot.id)!,
      project.shotTakes!.find(row => row.shotId === shot.id)!.takes.find(row => row.id === bId)!.overrides);
    const source = initial.genesisScriptSources![0]!;
    await service.save(root, initial);
    editor.open(root, (await service.openReadOnly(root)).project);
    const native = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => editor.getSnapshot(), audioTiming: new FFmpegAdapter() });
    const api = { readAudio: (r: unknown) => native.read(r), analyzeDialogueSilence: (r: unknown) => native.analyzeDialogueSilence(r),
      analyzeMouthPoses: (r: unknown) => native.analyzeMouthPoses(r), cancelMouthPoseAnalysis: async (id: string) => { native.cancelMouthPoseAnalysis(id); } };
    const speaker = { kind: 'character' as const, characterId: IDS.character };
    const heard = (text: string, start: number) => ({ text, sourceStartMs: start, sourceEndMs: start + 300, speaker,
      judgment: { meaning: 'unchanged' as const, basis: '人工试听确认语义不变' } });
    const rows = [{ rowId: 'first', dialogueId: first!.id, heard: heard('好啊', 250) },
      { rowId: 'second', dialogueId: second!.id, heard: { ...heard('好', 1700), speaker: { kind: 'narrator' as const } } },
      { rowId: 'third', dialogueId: third!.id, heard: { ...heard('开门', 3200), judgment: { meaning: 'changed' as const, basis: '人工发现含义相反' } } },
      { rowId: 'fourth', dialogueId: fourth!.id }];
    const args = { scriptSourceId: source.id, shotId: shot.id, recordingAssetId: asset.id, recordingEpisodeStartMs: 0 };
    expect(reviewDialogueRecording(editor.getSnapshot()!.project, { ...args, rows }).rows.map(row => row.status))
      .toEqual(['may-review-for-adoption', 'different-speaker', 'meaning-changed', 'missing']);
    const sessionId = randomUUID();
    async function call(row: typeof rows[number], decision: 'accept' | 'decline' | 'withdraw' | 'preview', auditionKey?: string) {
      const before = editor.getSnapshot()!;
      const request = DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 20_000,
        appVersion: 'test', command: { ...args, row, decision, auditionKey, name: 'dialogue.recording-review.decide', expectedRevision: before.revision,
          session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() } } });
      if (request.command.name !== 'dialogue.recording-review.decide') throw new Error('incorrect command');
      return executeRecordingDecision(request, request.command, api, () => true, () => true);
    }
    const baseline = editor.getSnapshot()!;
    expect(await call(rows[1]!, 'accept')).toMatchObject({ ok: false });
    expect(await call(rows[2]!, 'accept')).toMatchObject({ ok: false });
    expect(await call(rows[3]!, 'accept')).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(baseline);
    const preview = await call(rows[0]!, 'preview');
    if (!preview.ok) throw new Error(preview.message);
    expect(preview).toMatchObject({ ok: true, data: { changed: false } });
    expect(await call(rows[0]!, 'accept')).toMatchObject({ ok: false, message: expect.stringContaining('试听') });
    expect(editor.getSnapshot()).toBe(baseline);
    const firstKey = reviewDialogueRecording(baseline.project, { ...args, rows: [rows[0]!] }).rows[0]!.auditionKey;
    const changed = { ...rows[0]!, heard: { ...rows[0]!.heard!, text: '好呀' } };
    expect(await call(changed, 'accept', firstKey)).toMatchObject({ ok: false, message: expect.stringContaining('试听') });
    expect(editor.getSnapshot()).toBe(baseline);
    expect(await call(rows[0]!, 'accept', firstKey)).toMatchObject({ ok: true });
    expect(await call(rows[1]!, 'decline')).toMatchObject({ ok: true });
    const accepted = editor.getSnapshot()!.project;
    expect(otherTake(accepted)).toEqual(bShot);
    expect(accepted.shots[0]!.dialogues[0]).toMatchObject({ text: '好啊', startMs: 250, endMs: 550 });
    expect(accepted.shots[0]!.audioClips.find(row => row.id === accepted.shots[0]!.dialogues[0]!.audioClipId))
      .toMatchObject({ assetId: asset.id, offsetMs: 250, startMs: 250, endMs: 550 });
    expect(accepted.shots[0]!.timelineEvents.some(row => row.type === 'mouth-pose' && row.origin === 'generated' && row.dialogueId === first!.id)).toBe(true);
    expect(accepted.shots[0]!.dialogues.slice(1)).toEqual(baseline.project.shots[0]!.dialogues.slice(1));
    expect(accepted.shots[1]).toEqual(baseline.project.shots[1]);
    await service.save(root, accepted);
    editor.open(root, (await service.openReadOnly(root)).project);
    const reopened = editor.getSnapshot()!;
    expect(otherTake(reopened.project)).toEqual(bShot);
    editor.editProject(project => dialogues.setTiming(project, { shotId: shot.id, dialogueId: second!.id, startMs: 500, endMs: 900 }), '后来移入邻句');
    const conflicting = editor.getSnapshot()!;
    expect(await call(rows[0]!, 'withdraw')).toMatchObject({ ok: false, message: expect.stringContaining('覆盖') });
    expect(editor.getSnapshot()).toBe(conflicting);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(reopened.project.shots);
    expect(await call(rows[0]!, 'withdraw')).toMatchObject({ ok: true });
    const restored = editor.getSnapshot()!.project;
    expect(restored.shots).toEqual(baseline.project.shots);
    expect(otherTake(restored)).toEqual(bShot);
    expect(restored.genesisScriptSources![0]!.recordingReviews?.map(row => row.decision).sort()).toEqual(['declined', 'withdrawn']);
    expect(restored.genesisScriptSources![0]!.shots).toEqual(baseline.project.genesisScriptSources![0]!.shots);
    expect(await readFile(path.join(root, asset.relativePath))).toEqual(bytes);
    const aligned = inspectDialogueAlignment(restored, { ...args, lines: [{ ordinal: 4, dialogueId: fourth!.id, text: '继续' }],
      timing: { kind: 'srt', text: '1\n00:00:04,600 --> 00:00:04,900\n继续\n' } });
    const supplied = aligned.rows[0]!.recordingReviewCandidate;
    expect(supplied).toMatchObject({ scriptSourceId: source.id, recordingAssetId: asset.id, recordingSha256: asset.sha256, changesProject: false,
      row: { dialogueId: fourth!.id, heard: { text: '继续', sourceStartMs: 4600, sourceEndMs: 4900, speaker: { kind: 'unknown' } } } });
    const confirmed = { rowId: fourth!.id, dialogueId: fourth!.id, heard: heard('继续', 4600) };
    const timingReview = reviewDialogueRecording(restored, { ...args, rows: [confirmed] }).rows[0]!;
    expect(timingReview).toMatchObject({ status: 'same-text', mayConfirmTiming: true });
    expect(await call(confirmed, 'accept')).toMatchObject({ ok: false, message: expect.stringContaining('试听') });
    expect(await call(confirmed, 'accept', timingReview.auditionKey)).toMatchObject({ ok: true });
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues[3]).toMatchObject({ text: '继续', startMs: 4600, endMs: 4900 });
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues.slice(0, 3)).toEqual(restored.shots[0]!.dialogues.slice(0, 3));
    const timingAccepted = editor.getSnapshot()!.project;
    await service.save(root, timingAccepted);
    editor.open(root, (await service.openReadOnly(root)).project);
    expect(inspectDialogueAlignment(editor.getSnapshot()!.project, { ...args, lines: [{ ordinal: 4, dialogueId: fourth!.id, text: '继续' }],
      timing: { kind: 'time-table', cues: [{ text: '继续', startMs: 4600, endMs: 4900 }] } }).rows[0]!.recordingReviewCandidate).toBeUndefined();
    expect(await call(confirmed, 'withdraw')).toMatchObject({ ok: true });
    expect(editor.getSnapshot()!.project.shots).toEqual(restored.shots);

    // A withdrawn SRT timing is evidence, not a permanent prohibition. Reopen
    // the real project and choose a corrected range with a fresh audition key.
    await service.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await service.openReadOnly(root)).project);
    const beforeCorrection = editor.getSnapshot()!.project;
    const oldReviews = beforeCorrection.genesisScriptSources![0]!.recordingReviews!;
    const correctedSrt = { ...args, lines: [{ ordinal: 4, dialogueId: fourth!.id, text: '继续' }],
      timing: { kind: 'srt' as const, text: '1\n00:00:04,750 --> 00:00:05,050\n继续\n' } };
    const corrected = { ...confirmed, heard: heard('继续', 4750) };
    expect(inspectDialogueAlignment(beforeCorrection, correctedSrt).rows[0]!.recordingReviewCandidate).toMatchObject({
      row: { dialogueId: fourth!.id, heard: { sourceStartMs: 4750, sourceEndMs: 5050, speaker: { kind: 'unknown' } } },
    });
    const correctedReview = reviewDialogueRecording(beforeCorrection, { ...args, rows: [corrected] }).rows[0]!;
    expect(correctedReview).toMatchObject({ mayConfirmTiming: true, decision: { decision: 'withdrawn', row: confirmed } });
    expect(correctedReview.auditionKey).not.toBe(timingReview.auditionKey);
    const currentProject = () => editor.getSnapshot()!.project;
    editor.editProject(project => new LayerService().setLocked(project, shot.id,
      project.shots[0]!.dialogues[3]!.speakerLayerId!, true), '新锁定说话人');
    expect(inspectDialogueAlignment(currentProject(), correctedSrt).rows[0]!.recordingReviewCandidate).toBeUndefined();
    expect(await call(corrected, 'accept', correctedReview.auditionKey)).toMatchObject({ ok: false });
    expect(editor.undo()).toBe(true);
    editor.editProject(project => dialogues.setTiming(project, { shotId: shot.id, dialogueId: fourth!.id,
      startMs: 4700, endMs: 5300 }), '后来手修');
    expect(inspectDialogueAlignment(currentProject(), correctedSrt).rows[0]!.recordingReviewCandidate).toBeUndefined();
    expect(await call(corrected, 'accept', correctedReview.auditionKey)).toMatchObject({ ok: false });
    expect(editor.undo()).toBe(true);
    const preAccept = editor.getSnapshot()!;
    expect(await call(corrected, 'accept', timingReview.auditionKey)).toMatchObject({ ok: false, message: expect.stringContaining('试听') });
    expect(editor.getSnapshot()).toBe(preAccept);
    await writeFile(path.join(root, asset.relativePath), Buffer.from('changed bytes'));
    expect(await call(corrected, 'accept', correctedReview.auditionKey)).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(preAccept);
    await writeFile(path.join(root, asset.relativePath), bytes);
    expect(await call(corrected, 'accept', correctedReview.auditionKey)).toMatchObject({ ok: true });
    const correctedProject = editor.getSnapshot()!.project;
    expect(correctedProject.shots[0]!.dialogues[3]).toMatchObject({ text: '继续', startMs: 4750, endMs: 5050 });
    expect(correctedProject.shots[0]!.dialogues.slice(0, 3)).toEqual(beforeCorrection.shots[0]!.dialogues.slice(0, 3));
    expect(otherTake(correctedProject)).toEqual(bShot);
    expect(correctedProject.genesisScriptSources![0]!.recordingReviews!.slice(0, -1)).toEqual(oldReviews);
    expect(recordingDecision(correctedProject, source.id, shot.id, fourth!.id)).toMatchObject({
      decision: 'accepted', row: corrected,
    });
    expect(inspectDialogueAlignment(correctedProject, correctedSrt).rows[0]!.recordingReviewCandidate).toBeUndefined();
    expect(await call(corrected, 'accept', correctedReview.auditionKey)).toMatchObject({ ok: false });
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(preAccept.project);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await service.openReadOnly(root)).project);
    // Old withdrawal cannot target the new accepted attempt.
    expect(await call(confirmed, 'withdraw')).toMatchObject({ ok: false });
    expect(await call(corrected, 'withdraw')).toMatchObject({ ok: true });
    const afterSecondWithdrawal = editor.getSnapshot()!.project;
    expect(afterSecondWithdrawal.shots).toEqual(beforeCorrection.shots);
    expect(afterSecondWithdrawal.genesisScriptSources![0]!.recordingReviews!.slice(0, -1)).toEqual(oldReviews);
    expect(recordingDecision(afterSecondWithdrawal, source.id, shot.id, fourth!.id)).toMatchObject({ decision: 'withdrawn', row: corrected });

    // The earlier expressly declined same-text row can also be accepted once
    // its speaker is actually confirmed; duplicate SRT text is still ambiguous.
    const retryDeclined = { ...rows[1]!, heard: heard('好', 1700) };
    const retry = reviewDialogueRecording(afterSecondWithdrawal, { ...args, rows: [retryDeclined] }).rows[0]!;
    expect(retry).toMatchObject({ mayConfirmTiming: true, decision: { decision: 'declined' } });
    expect(await call(retryDeclined, 'accept', retry.auditionKey)).toMatchObject({ ok: true });
    const afterDeclineRetry = editor.getSnapshot()!.project;
    expect(recordingDecision(afterDeclineRetry, source.id, shot.id, second!.id)).toMatchObject({ decision: 'accepted', row: retryDeclined });
    expect(afterDeclineRetry.genesisScriptSources![0]!.recordingReviews!.slice(0, -1))
      .toEqual(afterSecondWithdrawal.genesisScriptSources![0]!.recordingReviews);
    expect(await readFile(path.join(root, asset.relativePath))).toEqual(bytes);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
}, 40_000);
