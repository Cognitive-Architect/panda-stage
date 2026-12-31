import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance, setManualMouthPose } from '../../src/domain';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { planScriptLineVoiceRevision } from '../../src/domain/scene/scriptLineVoiceRevision';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import type { EditorialPreviewGeometry } from '../../src/renderer/features/shots/GenesisScriptContext';
import { executeDesktopScriptLineVoiceRevision } from '../../src/renderer/shell/desktopAutomationScriptLineVoiceRevision';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { editDialogueAnchor } from '../../src/domain/services/DialogueAnchorService';
import { editShotTake, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { readShotTake } from '../../src/domain/services/RehearsalChanges';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { resolveEditorialAudioMix } from '../../src/domain/selectors/editorialMix';
import { buildProject, IDS } from '../unit/domain/testProject';

function wave(durationMs: number, silentMs: number) {
  const wav = Buffer.alloc(44 + durationMs * 48 * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(96_000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = silentMs * 48; i < durationMs * 48; i++) wav.writeInt16LE(Math.round(12000 * Math.sin(i / 8)), 44 + i * 2);
  return wav;
}
function pcmAt(bytes: Buffer, ms: number) {
  for (let pos = 12; pos + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(pos + 4);
    if (bytes.toString('ascii', pos, pos + 4) === 'data') {
      const offset = pos + 8 + ms * 96;
      return Math.max(...Array.from({ length: 48 }, (_, i) => Math.abs(bytes.readInt16LE(offset + i * 2))));
    }
    pos += 8 + length + length % 2;
  }
  throw new Error('No PCM data');
}
const hasFFmpeg = ['ffmpeg', 'ffprobe'].every(name => spawnSync(name, ['-version']).status === 0);
it.skipIf(!hasFFmpeg).each([false,true])('verifies replacement audio and opening in the selected take, previews read-only, saves, reopens, and renders chosen soundtrack (named takes: %s)', async (withTakes) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'script-line-voice-revision-'));
  const root = path.join(dir, 'revision.pandastage');
  try {
    const projects = new ProjectService();
    const empty = (await projects.create(root, { name: '单句换录' })).project;
    const beforeBytes = wave(600, 0), afterBytes = wave(500, 260);
    const [oldAsset, replacement] = await Promise.all([['old.wav', 600, beforeBytes] as const, ['new.wav', 500, afterBytes] as const].map(async ([name, durationMs, bytes]) => {
      const relativePath = `assets/${name}`;
      await writeFile(path.join(root, relativePath), bytes);
      return { id: randomUUID(), kind: 'audio' as const, relativePath, name, durationMs, mimeType: 'audio/wav' as const,
        sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const base = buildProject(), rest = randomUUID(), open = randomUUID();
    base.characters[0]!.mouthPoseSet = { driveMode: 'mouth-poses', restPoseId: rest, poses: [
      { id: rest, name: '闭嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: open, name: '开口', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
    ], analyzerMapping: { rest, closed: rest, open, wide: open, round: open } };
    const model = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, id: empty.id,
      assets: [...base.assets, oldAsset!, replacement!], shots: [] }, '镜头：开场\n背景：背景\n出场：熊猫\n时长：4s\n对白：\n熊猫：旧句。\n熊猫：下一句。', { bindSpeakerInstances: true })));
    const source = model.genesisScriptSources![0]!, shot = model.shots[0]!, [line, other] = shot.dialogues;
    const service = new DialogueService();
    let project = service.setTiming(model, { shotId: shot.id, dialogueId: line!.id, startMs: 0, endMs: 1000 });
    project = service.setTiming(project, { shotId: shot.id, dialogueId: other!.id, startMs: 1400, endMs: 2000 });
    project = service.bindAudio(project, { shotId: shot.id, dialogueId: line!.id, assetId: oldAsset!.id, sourceStartMs: 0, sourceEndMs: 600 });
    const manualId = randomUUID(), relatedReaction = randomUUID(), independentReaction = randomUUID();
    const linkedTail = randomUUID(), unrelatedTail = randomUUID();
    project = setManualMouthPose(project, shot.id, line!.speakerLayerId!, manualId, { dialogueId: line!.id, poseId: open, startMs: 420, endMs: 720 });
    project = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shot.id ? row : {
      ...row, timelineEvents: [...row.timelineEvents,
        { id: relatedReaction, type: 'expression', layerId: line!.speakerLayerId!, startMs: 2800, endMs: 2800, expressionId: base.characters[0]!.expressions![0]!.id },
        { id: independentReaction, type: 'expression', layerId: line!.speakerLayerId!, startMs: 3600, endMs: 3600, expressionId: base.characters[0]!.expressions![0]!.id }],
    }) });
    project = editDialogueAnchor(project, { shotId: shot.id, dialogueId: line!.id, edge: 'start', eventId: relatedReaction });
    if (withTakes) project = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shot.id ? row : {
      ...row, audioClips: [...row.audioClips,
        { id: linkedTail, name: '明确关联的反应尾音', assetId: oldAsset!.id, role: 'sfx', startMs: 2900, endMs: 3100, offsetMs: 0, volume: 0.7 },
        { id: unrelatedTail, name: '无关尾音', assetId: oldAsset!.id, role: 'sfx', startMs: 3500, endMs: 3700, offsetMs: 0, volume: 0.7 }],
      effectCues: [{ id: randomUUID(), name: '反应声音', driver: { kind: 'event', id: relatedReaction, edge: 'start' },
        lastDriverMs: 2800, layerIds: [], eventIds: [], audioClipIds: [linkedTail] }],
    }) });
    let bId: string | undefined, activeTakeId: string | undefined, bShot: typeof shot | undefined;
    if (withTakes) {
      const forked = editShotTake(project, shot.id, { kind: 'fork', name: 'B' });
      const set = forked.shotTakes![0]!;
      bId = set.activeId; activeTakeId = set.takes.find(row => row.id !== bId)!.id;
      const revisedB = preserveShotTakes(forked, service.update(forked, { shotId: shot.id, dialogueId: line!.id,
        subtitleWindow: { startMs: 90, endMs: 950 } }));
      bShot = revisedB.shots[0]!;
      const sequenceId = randomUUID();
      project = ProjectSchema.parse({ ...revisedB, activeEditorialSequenceId: sequenceId,
        editorialSequences: [{ id: sequenceId, name: '正片', occurrences: [{ id: randomUUID(), shotId: shot.id,
          takeId: activeTakeId, sourceInMs: 0, sourceOutMs: shot.durationMs }] }] });
    }
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    let before = editor.getSnapshot()!;
    const adapter = new FFmpegAdapter();
    const native = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => editor.getSnapshot(), audioTiming: adapter });
    const api = { readAudio: (r: unknown) => native.read(r), analyzeDialogueSilence: (r: unknown) => native.analyzeDialogueSilence(r),
      analyzeMouthPoses: (r: unknown) => native.analyzeMouthPoses(r), cancelMouthPoseAnalysis: async (id: string) => { native.cancelMouthPoseAnalysis(id); } };
    const sessionId = randomUUID(), session = { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId()! };
    const args = { session, sourceId: source.id, shotId: shot.id, dialogueId: line!.id,
      text: '新句。', expectedCurrentText: '旧句。', assetId: replacement!.id, mode: 'keep', subtitleOpening: 'onset' };
    let seen: typeof project | undefined;
    async function call(name: 'dialogue.script-line.voice.preview' | 'dialogue.script-line.voice.apply', auditionKey?: string, subtitleOpening = args.subtitleOpening, requestedSession = sessionId, initialRecording?: 'original') {
      const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: requestedSession, requestId: randomUUID(), deadlineMs: Date.now() + 30_000,
        appVersion: 'test', command: { ...args, session: { ...session, sessionId: requestedSession }, subtitleOpening, expectedRevision: before.revision, name, ...(auditionKey && { auditionKey }), ...(initialRecording && { initialRecording }) } });
      const command = request.command;
      if (command.name !== 'dialogue.script-line.voice.preview' && command.name !== 'dialogue.script-line.voice.apply') throw Error('Invalid fixture command');
      return executeDesktopScriptLineVoiceRevision(request, command, api, () => true, candidate => { seen = candidate; return true; });
    }
    const otherTake = (project: typeof before.project) => {
      const set = project.shotTakes?.find(row => row.shotId === shot.id);
      const b = set?.takes.find(row => row.id === bId);
      return b ? readShotTake(project.shots[0]!, b.overrides) : undefined;
    };
    if (withTakes) {
      const target = planScriptLineVoiceRevision(before.project, { ...args }).target;
      expect(target).toMatchObject({ editingTakeId: bId, switchTo: { id: activeTakeId },
        occurrences: [{ takeId: activeTakeId, matchesEditing: false }] });
      expect(await call('dialogue.script-line.voice.preview')).toMatchObject({ ok: false, message: expect.stringContaining('实际作品出场不一致') });
      expect(await call('dialogue.script-line.voice.apply')).toMatchObject({ ok: false, message: expect.stringContaining('实际作品出场不一致') });
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      expect(resolveEditorialAudioMix(before.project)?.clips[0]?.assetId).toBe(oldAsset!.id);
      editor.editProject(p => editShotTake(p, shot.id, { kind: 'switch', takeId: activeTakeId! }), '切换到作品实际演法');
      before = editor.getSnapshot()!;
      expect(otherTake(before.project)).toEqual(bShot);
    }
    // The selected, physically present recording is nevertheless unavailable
    // under its current project-use declaration. Neither native audition nor
    // adoption may read it, mutate the line or create a history entry.
    editor.editProject(p => recordPartSourceEvidence(p, replacement!.id, replacement!.sha256,
      { use: 'project-use', decision: 'restricted', basis: '作者撤回许可' }), '撤回录音工程使用许可');
    before = editor.getSnapshot()!;
    const restrictedHistory = editor.history.getSnapshot().undoCount;
    const read = api.readAudio;
    const readAssetIds: string[] = [];
    api.readAudio = async request => { readAssetIds.push((request as { assetId: string }).assetId); return read(request); };
    expect(await call('dialogue.script-line.voice.preview')).toMatchObject({ ok: false, message: expect.stringContaining('限制工程使用') });
    expect(await call('dialogue.script-line.voice.apply')).toMatchObject({ ok: false, message: expect.stringContaining('限制工程使用') });
    expect(readAssetIds).toEqual([]);
    expect(await call('dialogue.script-line.voice.preview', undefined, args.subtitleOpening, sessionId, 'original')).toMatchObject({ ok: true, data: { audition: { initialId: 'original', variants: [expect.objectContaining({ id: 'original' })] } } });
    expect(readAssetIds).toContain(oldAsset!.id);
    expect(readAssetIds).not.toContain(replacement!.id);
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(restrictedHistory);
    api.readAudio = read;
    expect(editor.undo()).toBe(true);
    before = editor.getSnapshot()!;
    const baselineHistory = editor.history.getSnapshot().undoCount;
    // A hash mismatch stops even a formally valid preview before any mutation.
    await writeFile(path.join(root, replacement!.relativePath), beforeBytes);
    expect(await call('dialogue.script-line.voice.preview')).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(before);
    await writeFile(path.join(root, replacement!.relativePath), afterBytes);
    // Direct adoption has no prior approved preview: native analysis still
    // must revalidate original bytes after asynchronous generation.
    const analyze = api.analyzeMouthPoses;
    api.analyzeMouthPoses = async request => {
      const result = await analyze(request);
      await writeFile(path.join(root, replacement!.relativePath), beforeBytes);
      return result;
    };
    expect(await call('dialogue.script-line.voice.apply')).toMatchObject({ ok: false, message: expect.stringContaining('无法核验') });
    expect(editor.getSnapshot()).toBe(before);
    api.analyzeMouthPoses = analyze;
    await writeFile(path.join(root, replacement!.relativePath), afterBytes);
    const audition = await call('dialogue.script-line.voice.preview');
    expect(audition).toMatchObject({ ok: true, data: { changed: false, mouth: 'analyze', dialogueTiming: { startMs: 0, endMs: 1000 }, mouthPoseCount: expect.any(Number) } });
    expect(audition).toMatchObject({ ok: true, data: { audition: { variants: expect.arrayContaining([
      expect.objectContaining({ id: 'original', window: { startMs: 0, endMs: withTakes ? 3100 : 2842 } }),
      expect.objectContaining({ id: 'primary:keep', window: { startMs: 0, endMs: withTakes ? 3100 : 2842 },
        timingImpact: expect.arrayContaining([expect.objectContaining({ id: relatedReaction, disposition: 'fixed' })]) }),
    ]) } } });
    expect(seen?.shots[0]!.dialogues[0]!.subtitleWindow?.startMs).toBeGreaterThan(200);
    expect(seen?.shots[0]!.timelineEvents.some(row => row.type === 'mouth-pose' && row.origin === 'generated' && row.dialogueId === line!.id)).toBe(true);
    expect(editor.getSnapshot()).toBe(before);
    if (withTakes) {
      expect(audition).toMatchObject({ ok: true, data: { target: { editingTakeId: activeTakeId, occurrences: [{ takeId: activeTakeId, matchesEditing: true }] } } });
      expect(resolveEditorialAudioMix(seen!)?.clips[0]?.assetId).toBe(replacement!.id);
      expect(otherTake(seen!)).toEqual(bShot);
    }
    if (!audition.ok) throw Error('候选未试听');
    const firstAuditionKey = (audition.data.audition as { variants: { id: string; auditionKey?: string }[] }).variants
      .find(row => row.id === 'primary:keep')!.auditionKey!;
    expect(firstAuditionKey).toMatch(/^[a-f0-9-]{36}$/u);
    if (withTakes) {
      // Another CLI session admits a comparison without changing the
      // project; the first session cannot fall back to a newly generated
      // candidate even when using the legacy keyless apply call.
      expect(await call('dialogue.script-line.voice.preview', undefined, args.subtitleOpening, randomUUID())).toMatchObject({ ok: true });
      expect(await call('dialogue.script-line.voice.apply')).toMatchObject({ ok: false, message: expect.stringContaining('重新试听') });
      expect(await call('dialogue.script-line.voice.apply', firstAuditionKey)).toMatchObject({ ok: false, message: expect.stringContaining('重新试听') });
      expect(editor.getSnapshot()).toBe(before);
    }
    const renewed = withTakes ? await call('dialogue.script-line.voice.preview') : audition;
    if (!renewed.ok) throw Error('候选未重新试听');
    const auditionKey = (renewed.data.audition as { variants: { id: string; auditionKey?: string }[] }).variants
      .find(row => row.id === 'primary:keep')!.auditionKey!;
    if (withTakes) expect(auditionKey).not.toBe(firstAuditionKey);
    const selectedProject = seen!;
    expect(await call('dialogue.script-line.voice.apply', randomUUID())).toMatchObject({ ok: false, message: expect.stringContaining('重新试听') });
    expect(await call('dialogue.script-line.voice.apply', auditionKey, 'keep')).toMatchObject({ ok: false, message: expect.stringContaining('重新试听') });
    expect(editor.getSnapshot()).toBe(before);
    // The already prepared candidate is the reviewed result. Changing the
    // source at the same revision must block adoption; restoring it permits
    // the exact auditioned candidate without another mouth-analysis pass.
    api.analyzeMouthPoses = async () => { throw Error('不得重新生成已试听口型'); };
    await writeFile(path.join(root, replacement!.relativePath), beforeBytes);
    expect(await call('dialogue.script-line.voice.apply')).toMatchObject({ ok: false, message: expect.stringContaining('无法核验') });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(baselineHistory);
    expect(await readFile(path.join(root, oldAsset!.relativePath))).toEqual(beforeBytes);
    await writeFile(path.join(root, replacement!.relativePath), afterBytes);
    expect(await call('dialogue.script-line.voice.apply', withTakes ? auditionKey : undefined)).toMatchObject({ ok: true, data: { changed: true, auditionKey } });
    api.analyzeMouthPoses = analyze;
    const accepted = editor.getSnapshot()!.project;
    expect(accepted.shots[0]!.timelineEvents).toEqual(selectedProject.shots[0]!.timelineEvents);
    expect(editor.history.getSnapshot().undoCount).toBe(baselineHistory + 1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(accepted.shots);
    if (withTakes) {
      expect(editorialClock(reopened).spans[0]!.shot.dialogues[0]!.text).toBe('新句。');
      expect(resolveEditorialAudioMix(reopened)?.clips[0]?.assetId).toBe(replacement!.id);
      expect(otherTake(reopened)).toEqual(bShot);
    }
    expect(reopened.shots[0]!.dialogues[1]).toEqual(before.project.shots[0]!.dialogues[1]);
    expect(reopened.shots[0]!.timelineEvents.find(row => row.id === manualId)).toEqual(before.project.shots[0]!.timelineEvents.find(row => row.id === manualId));
    expect(await readFile(path.join(root, oldAsset!.relativePath))).toEqual(beforeBytes);
    expect(planScriptLineVoiceRevision(reopened, { sourceId: source.id, shotId: shot.id, dialogueId: line!.id,
      text: '新句。', assetId: oldAsset!.id }).choices[0]!.project).not.toBeNull();
    const soundtrack = path.join(dir, 'accepted.wav');
    await adapter.renderObservationSoundtrack(buildFormalExportAudioMixPlan(shot.durationMs, (withTakes ? resolveEditorialAudioMix(reopened)!.clips : reopened.shots[0]!.audioClips).map(clip => ({
      clipId: clip.id, assetId: clip.assetId, role: clip.role, sourcePath: path.join(root, reopened.assets.find(row => row.id === clip.assetId)!.relativePath),
      startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume,
    }))), soundtrack, AbortSignal.timeout(10_000));
    const exported = await readFile(soundtrack);
    expect(pcmAt(exported, 100)).toBe(0);
    expect(pcmAt(exported, 340)).toBeGreaterThan(1000);
    expect(pcmAt(exported, 700)).toBe(0);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
}, 40_000);

it.each([['borrow-tail', false], ['borrow-pause', false], ['extend', false], ['borrow-tail', true]] as const)('auditions authorized %s (particle dependency: %s) via desktop automation with exact read-only and undo boundaries', async (mode, withParticle) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'script-line-voice-borrow-'));
  const root = path.join(dir, 'borrow.pandastage');
  try {
    const projects = new ProjectService();
    const empty = (await projects.create(root, { name: '借镜尾换录' })).project;
    const oldBytes = wave(600, 0), nextBytes = wave(500, 0), longBytes = wave(725, 0), shortBytes = wave(400, 0), lateBytes = wave(250, 0);
    const [oldAsset, nextAsset, longAsset, shortAsset, lateAsset] = await Promise.all([
      ['old.wav', 600, oldBytes] as const,
      ['next.wav', 500, nextBytes] as const,
      ['long.wav', 725, longBytes] as const,
      ['short.wav', 400, shortBytes] as const,
      ['late.wav', 250, lateBytes] as const,
    ].map(async ([name, durationMs, bytes]) => {
      const relativePath = `assets/${name}`;
      await writeFile(path.join(root, relativePath), bytes);
      return { id: randomUUID(), kind: 'audio' as const, relativePath, name, durationMs, mimeType: 'audio/wav' as const,
        sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const base = buildProject();
    const originalDurationMs = mode === 'extend' ? 1200 : 4000;
    const model = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, id: empty.id,
      assets: [...base.assets, oldAsset!, nextAsset!, longAsset!, shortAsset!, lateAsset!], shots: [] },
    `镜头：09 职业病\n背景：背景\n出场：熊猫\n时长：${originalDurationMs / 1000}s\n对白：\n熊猫：首句。\n熊猫：次句。` + (mode === 'borrow-pause' ? '\n熊猫：后面一句。' : ''), { bindSpeakerInstances: true })));
    const source = model.genesisScriptSources![0]!, shot = model.shots[0]!, [line1, line2, line3] = shot.dialogues;
    const service = new DialogueService();
    let project = service.setTiming(model, { shotId: shot.id, dialogueId: line1!.id, startMs: 0, endMs: 600 });
    project = service.setTiming(project, { shotId: shot.id, dialogueId: line2!.id, startMs: 600, endMs: 1100 });
    project = service.bindAudio(project, { shotId: shot.id, dialogueId: line1!.id, assetId: oldAsset!.id, sourceStartMs: 0, sourceEndMs: 600 });
    project = service.bindAudio(project, { shotId: shot.id, dialogueId: line2!.id, assetId: nextAsset!.id, sourceStartMs: 0, sourceEndMs: 500 });
    if (line3) project = service.setTiming(project, { shotId: shot.id, dialogueId: line3.id, startMs: 1300, endMs: 3960 });
    project = service.update(project, { shotId: shot.id, dialogueId: line2!.id, subtitleWindow: { startMs: 620, endMs: 1080 } });
    const sfxClipId = randomUUID(), independentClipId = randomUUID(), cueId = randomUUID(), reactionId = randomUUID();
    project = ProjectSchema.parse({ ...project, shots: project.shots.map(s => s.id !== shot.id ? s : {
      ...s, durationMs: originalDurationMs, audioClips: [...s.audioClips,
        { id: sfxClipId, name: '绑定响点', assetId: oldAsset!.id, role: 'sfx', startMs: 300, endMs: 500, offsetMs: 0, volume: 0.7 },
        { id: independentClipId, name: '独立响点', assetId: nextAsset!.id, role: 'sfx', startMs: 100, endMs: 300, offsetMs: 0, volume: 0.6 },
        ...(mode === 'borrow-tail' ? [{ id: randomUUID(), name: '较长版末尾独立响点', assetId: lateAsset!.id, role: 'sfx' as const,
          startMs: 1150, endMs: 1400, offsetMs: 0, volume: 0.8 }] : [])],
      effectCues: [{ id: cueId, name: '跟句声音', driver: { kind: 'dialogue', id: line2!.id, edge: 'start' },
        lastDriverMs: 600, layerIds: [], eventIds: [], audioClipIds: [sfxClipId] }],
    }) });
    if (mode === 'borrow-tail') {
      project = ProjectSchema.parse({ ...project, shots: project.shots.map(s => s.id !== shot.id ? s : {
        ...s, timelineEvents: [...s.timelineEvents, { id: reactionId, type: 'expression', layerId: line2!.speakerLayerId!,
          startMs: 750, endMs: 750, expressionId: base.characters[0]!.expressions![0]!.id }],
      }) });
      project = editDialogueAnchor(project, { shotId: shot.id, dialogueId: line2!.id, edge: 'start', eventId: reactionId });
      if (withParticle) project = setParticleEmitter(project, shot.id, {
        name: '独立粒子', emitter: { ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ffffff' },
          driver: { kind: 'event', id: reactionId, edge: 'start' } },
      }).project;
    }
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const native = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => editor.getSnapshot(), audioTiming: new FFmpegAdapter() });
    const api = { readAudio: (r: unknown) => native.read(r), analyzeDialogueSilence: (r: unknown) => native.analyzeDialogueSilence(r),
      analyzeMouthPoses: (r: unknown) => native.analyzeMouthPoses(r), cancelMouthPoseAnalysis: async (id: string) => { native.cancelMouthPoseAnalysis(id); } };
    const sessionId = randomUUID(), session = { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId()! };
    let seen: typeof project | undefined;
    let geometry: EditorialPreviewGeometry | undefined;
    async function call(name: 'dialogue.script-line.voice.preview' | 'dialogue.script-line.voice.apply', protectedRanges: {startMs: number; endMs: number}[] = [], borrowableRanges = [{startMs: 1100, endMs: mode === 'extend' ? 1200 : 1300}], authorized = true, extensionAuthorized = true, initialRecording?: 'original' | 'short', selectedShortAssetId = shortAsset!.id, compareExtension = false, authorizeAnchor = true) {
      const request = DesktopAutomationRendererRequestSchema.parse({
        sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 30_000, appVersion: 'test',
        command: { session, sourceId: source.id, shotId: shot.id, dialogueId: line1!.id, text: '首句。', expectedCurrentText: '首句。',
          assetId: longAsset!.id, mode, allowExtendShot: compareExtension || mode === 'extend' && extensionAuthorized, subtitleOpening: 'keep', expectedRevision: before.revision, name,
          ...(name === 'dialogue.script-line.voice.preview' && { shortAssetId: selectedShortAssetId, initialRecording }),
          protectedRanges, borrowableRanges,
          ...(mode === 'borrow-tail' && authorizeAnchor && { manualPerformancePolicy: 'follow-dialogue', followPerformanceEventIds: [reactionId] }),
          ...(authorized ? { soundCuePolicies: [{ cueId, clipId: sfxClipId, mode: 'follow' }] } : {}) },
      });
      const command = request.command;
      if (command.name !== 'dialogue.script-line.voice.preview' && command.name !== 'dialogue.script-line.voice.apply') throw Error('Invalid');
      return executeDesktopScriptLineVoiceRevision(request, command, api, () => true, (candidate, _shotId, _range, previewGeometry) => { seen = candidate; geometry = previewGeometry; return true; });
    }
    if (withParticle) {
      expect(await call('dialogue.script-line.voice.apply')).toMatchObject({ ok: false, message: expect.stringContaining('独立粒子') });
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      expect(await call('dialogue.script-line.voice.preview')).toMatchObject({ ok: false, message: expect.stringContaining('独立粒子') });
      expect(await call('dialogue.script-line.voice.preview', [], undefined, true, true, 'original', shortAsset!.id, true))
        .toMatchObject({ ok: true, data: { audition: { initialId: 'original' } } });
      expect(geometry?.soundAudition?.variants.some(row => row.id === 'short:keep')).toBe(true);
      expect(geometry?.soundAudition?.variants.some(row => row.id.startsWith('primary:'))).toBe(false);
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
      return;
    }
    if (mode === 'extend') {
      expect(await call('dialogue.script-line.voice.apply', [], [{startMs: 1100, endMs: 1200}], true, false))
        .toMatchObject({ ok: false, message: expect.stringContaining('延长镜头需明确授权') });
    } else {
      expect(await call('dialogue.script-line.voice.apply', [], [{ startMs: 1100, endMs: 1211 }])).toMatchObject({ ok: false, message: expect.stringContaining(mode === 'borrow-tail' ? '差 14ms' : '明确获准内部停顿') });
    }
    expect(await call('dialogue.script-line.voice.apply', [{ startMs: 700, endMs: 710 }])).toMatchObject({ ok: false, message: expect.stringContaining('作者保护区间') });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(await call('dialogue.script-line.voice.apply', [], [{startMs: 1100, endMs: mode === 'extend' ? 1200 : 1300}], false)).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(before);
    if (mode === 'borrow-tail') {
      expect(await call('dialogue.script-line.voice.apply', [], undefined, true, true, undefined, shortAsset!.id, false, false))
        .toMatchObject({ ok: false, message: expect.stringContaining('关联表演') });
      expect(editor.getSnapshot()).toBe(before);
      // This selected optional alternate is not actually shorter than primary.
      const invalidShort = await call('dialogue.script-line.voice.preview', [], undefined, true, true, 'original', longAsset!.id);
      expect(invalidShort).toMatchObject({ ok: true, data: { audition: { initialId: 'original',
        shortRecording: 'unavailable', unavailable: expect.arrayContaining([expect.objectContaining({ id: 'short' })]) } } });
      expect(seen).toBe(before.project);
      expect(await call('dialogue.script-line.voice.preview', [], undefined, true, true, 'short', longAsset!.id))
        .toMatchObject({ ok: false, message: expect.stringContaining('实际时长更短') });
      // An incidental late SFX is audible in the longer primary window only.
      // Its missing bytes must not prevent the legal original and short windows.
      await writeFile(path.join(root, lateAsset!.relativePath), oldBytes);
      const late = await call('dialogue.script-line.voice.preview', [], undefined, true, true, 'original');
      expect(late).toMatchObject({ ok: true, data: { audition: { initialId: 'original',
        unavailable: expect.arrayContaining([expect.objectContaining({ id: 'primary:borrow-tail', reason: expect.stringContaining('无法核验') })]) } } });
      expect(geometry?.soundAudition?.variants.some(row => row.id === 'short:keep')).toBe(true);
      expect(geometry?.soundAudition?.variants.some(row => row.id === 'primary:borrow-tail')).toBe(false);
      expect(await call('dialogue.script-line.voice.preview')).toMatchObject({ ok: false, message: expect.stringContaining('无法核验') });
      await writeFile(path.join(root, lateAsset!.relativePath), lateBytes);
      // The explicit shorter source was replaced; don't play it, but a legal
      // primary comparison stays available and explains the missing alternate.
      await writeFile(path.join(root, shortAsset!.relativePath), oldBytes);
      const fallback = await call('dialogue.script-line.voice.preview');
      expect(fallback).toMatchObject({ ok: true, data: { audition: { shortRecording: 'unavailable',
        unavailable: expect.arrayContaining([expect.objectContaining({ id: 'short:keep', reason: expect.stringContaining('无法核验') })]) } } });
      expect(geometry?.soundAudition?.variants.some(row => row.id.startsWith('short:'))).toBe(false);
      await writeFile(path.join(root, shortAsset!.relativePath), shortBytes);
      await writeFile(path.join(root, longAsset!.relativePath), oldBytes);
      expect(await call('dialogue.script-line.voice.preview', [], undefined, true, true, 'original'))
        .toMatchObject({ ok: true, data: { audition: { initialId: 'original' } } });
      expect(seen).toBe(before.project);
      await writeFile(path.join(root, longAsset!.relativePath), longBytes);
      const both = await call('dialogue.script-line.voice.preview', [], undefined, true, true, undefined, shortAsset!.id, true);
      expect(both).toMatchObject({ ok: true, data: { audition: { variants: expect.arrayContaining([
        expect.objectContaining({ id: 'primary:borrow-tail', shotDurationMs: 4000,
          window: { startMs: 0, endMs: 1400 }, timingImpact: expect.arrayContaining([
            expect.objectContaining({ kind: 'dialogue', id: line2!.id, before: { startMs: 600, endMs: 1100 }, after: { startMs: 725, endMs: 1225 }, disposition: 'follow' }),
            expect.objectContaining({ kind: 'sound', id: independentClipId, before: { startMs: 100, endMs: 300 }, after: { startMs: 100, endMs: 300 }, disposition: 'fixed' }),
          ]) }),
        expect.objectContaining({ id: 'primary:extend', shotDurationMs: 4125, window: { startMs: 0, endMs: 4125 } }),
      ]) } } });
      expect(editor.getSnapshot()).toBe(before);
    }
    const previewRes = await call('dialogue.script-line.voice.preview');
    expect(previewRes).toMatchObject({ ok: true, data: { changed: false, mode, borrowTail: { borrowMs: 125, shortfallMs: 0 } } });
    const startMs = 0;
    const oldEndMs = mode === 'extend' ? 1200 : line3 ? 3960 : 1100;
    const newEndMs = mode === 'borrow-tail' ? 1400 : line3 ? 3960 : 1225;
    expect(geometry?.readOnlySource).toBe(before.project);
    expect(geometry?.soundAudition?.variants.map(row => ({ id: row.id, window: row.window }))).toEqual(expect.arrayContaining([
      { id: 'original', window: { startMs, endMs: oldEndMs } },
      { id: 'primary:' + mode, window: { startMs, endMs: newEndMs } },
      { id: 'short:keep', window: { startMs, endMs: oldEndMs } },
    ]));
    expect(geometry?.soundAudition?.variants.find(row => row.id === 'short:keep')?.project.shots[0]!.audioClips.find(row => row.role === 'dialogue')).toMatchObject({ assetId: shortAsset!.id, startMs: 0, endMs: 400 });
    expect(geometry?.soundAudition?.variants.find(row => row.id === 'original')?.project).toBe(before.project);
    expect(previewRes).toMatchObject({ ok: true, data: { audition: { initialId: 'primary:' + mode, shortRecording: 'provided' } } });
    expect(seen?.shots[0]!.dialogues[1]).toMatchObject({ startMs: 725, endMs: 1225, subtitleWindow: { startMs: 745, endMs: 1205 } });
    if (line3) expect(seen?.shots[0]!.dialogues[2]).toEqual(before.project.shots[0]!.dialogues[2]);
    expect(seen?.shots[0]!.audioClips.find(row => row.id === sfxClipId)).toMatchObject({ startMs: 425, endMs: 625, volume: 0.7, offsetMs: 0 });
    expect(seen?.shots[0]!.audioClips.find(row => row.id === independentClipId)).toMatchObject({ startMs: 100, endMs: 300, volume: 0.6 });
    if (mode === 'borrow-tail') {
      expect(seen?.shots[0]!.timelineEvents.find(event => event.id === reactionId)).toMatchObject({ startMs: 875, endMs: 875 });
      expect(seen?.shots[0]!.dialogueAnchors).toEqual(before.project.shots[0]!.dialogueAnchors);
      expect(previewRes).toMatchObject({ ok: true, data: { timingImpact: expect.arrayContaining([
        expect.objectContaining({ kind: 'performance', id: reactionId, before: { startMs: 750, endMs: 750 }, after: { startMs: 875, endMs: 875 }, disposition: 'follow' }),
      ]) } });
    }
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    // The following dialogue's bound WAV is retimed, even without a
    // generated-mouth authorization. A same-revision source substitution
    // after successful preview must not be accepted into History.
    await writeFile(path.join(root, nextAsset!.relativePath), oldBytes);
    await expect(geometry?.validateSoundAudition?.('primary:' + mode)).rejects.toThrow('无法核验');
    expect(await call('dialogue.script-line.voice.apply')).toMatchObject({ ok: false, message: expect.stringContaining('无法核验') });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await writeFile(path.join(root, nextAsset!.relativePath), nextBytes);
    const applyRes = await call('dialogue.script-line.voice.apply');
    expect(applyRes).toMatchObject({ ok: true, data: { changed: true, mode } });
    await expect(geometry?.validateSoundAudition?.('original')).rejects.toThrow('工程或会话');
    const accepted = editor.getSnapshot()!.project;
    expect(accepted.shots[0]!.durationMs).toBe(mode === 'extend' ? 1225 : 4000);
    if (mode === 'extend') expect(previewRes).toMatchObject({ ok: true, data: { extension: { addedMs: 25, shotBeforeMs: 1200, shotAfterMs: 1225, episodeBeforeMs: 1200, episodeAfterMs: 1225 } } });
    if (line3) {
      expect(previewRes).toMatchObject({ ok: true, data: { borrowTail: { borrowedPause: { startMs: 1100, endMs: 1225 } } } });
      expect(accepted.shots[0]!.dialogues[2]).toEqual(before.project.shots[0]!.dialogues[2]);
    }
    expect(accepted.shots[0]!.audioClips.find(row => row.id === sfxClipId)).toEqual(seen?.shots[0]!.audioClips.find(row => row.id === sfxClipId));
    expect(accepted.shots[0]!.effectCues![0]!.lastDriverMs).toBe(725);
    if (mode === 'borrow-tail') {
      expect(accepted.shots[0]!.timelineEvents.find(event => event.id === reactionId)).toMatchObject({ startMs: 875, endMs: 875 });
      expect(accepted.shots[0]!.dialogueAnchors).toEqual(before.project.shots[0]!.dialogueAnchors);
    }
    expect(accepted.shots[0]!.dialogues[0]).toMatchObject({ startMs: 0, endMs: 725 });
    expect(accepted.shots[0]!.dialogues[1]).toMatchObject({ startMs: 725, endMs: 1225, subtitleWindow: { startMs: 745, endMs: 1205 } });
    await projects.save(root, accepted);
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots[0]!.durationMs).toBe(accepted.shots[0]!.durationMs);
    expect(reopened.shots[0]!.dialogues).toEqual(accepted.shots[0]!.dialogues);
    expect(reopened.shots[0]!.audioClips).toEqual(accepted.shots[0]!.audioClips);

    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.durationMs).toBe(originalDurationMs);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toEqual(before.project.shots[0]!.dialogues);
    expect(editor.getSnapshot()!.project.shots[0]!.audioClips).toEqual(before.project.shots[0]!.audioClips);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
}, 40_000);

it('recalculates remaining tail across two sequential borrow-tail replacements and undoing the second keeps the first (#2134)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'script-line-voice-seq-'));
  const root = path.join(dir, 'seq.pandastage');
  try {
    const projects = new ProjectService();
    const empty = (await projects.create(root, { name: '连续两句借尾' })).project;
    const files = [
      ['a1.wav', 600], ['a2.wav', 500], ['a3.wav', 500], ['a1_long.wav', 725], ['a2_long.wav', 650],
    ] as const;
    const assets = await Promise.all(files.map(async ([name, durationMs]) => {
      const bytes = wave(durationMs, 0);
      const relativePath = `assets/${name}`;
      await writeFile(path.join(root, relativePath), bytes);
      return { id: randomUUID(), kind: 'audio' as const, relativePath, name, durationMs, mimeType: 'audio/wav' as const,
        sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const [a1, a2, a3, a1Long, a2Long] = assets;
    const base = buildProject();
    const model = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...base, id: empty.id,
      assets: [...base.assets, ...assets], shots: [] },
    '镜头：09 职业病\n背景：背景\n出场：熊猫\n时长：2s\n对白：\n熊猫：首句。\n熊猫：次句。\n熊猫：三句。', { bindSpeakerInstances: true })));
    const source = model.genesisScriptSources![0]!, shot = model.shots[0]!, [d1, d2, d3] = shot.dialogues;
    const service = new DialogueService();
    let project = service.setTiming(model, { shotId: shot.id, dialogueId: d1!.id, startMs: 0, endMs: 600 });
    project = service.setTiming(project, { shotId: shot.id, dialogueId: d2!.id, startMs: 600, endMs: 1100 });
    project = service.setTiming(project, { shotId: shot.id, dialogueId: d3!.id, startMs: 1100, endMs: 1600 });
    project = ProjectSchema.parse({ ...project, shots: project.shots.map(s => s.id === shot.id ? { ...s, durationMs: 2000 } : s) });
    project = service.bindAudio(project, { shotId: shot.id, dialogueId: d1!.id, assetId: a1!.id, sourceStartMs: 0, sourceEndMs: 600 });
    project = service.bindAudio(project, { shotId: shot.id, dialogueId: d2!.id, assetId: a2!.id, sourceStartMs: 0, sourceEndMs: 500 });
    project = service.bindAudio(project, { shotId: shot.id, dialogueId: d3!.id, assetId: a3!.id, sourceStartMs: 0, sourceEndMs: 500 });
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const native = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => editor.getSnapshot(), audioTiming: new FFmpegAdapter() });
    const api = { readAudio: (r: unknown) => native.read(r), analyzeDialogueSilence: (r: unknown) => native.analyzeDialogueSilence(r),
      analyzeMouthPoses: (r: unknown) => native.analyzeMouthPoses(r), cancelMouthPoseAnalysis: async (id: string) => { native.cancelMouthPoseAnalysis(id); } };
    const sessionId = randomUUID();
    async function applyLine(dialogueId: string, text: string, assetId: string) {
      const snap = editor.getSnapshot()!;
      const session = { sessionId, projectId: snap.project.id, instanceId: editor.getProjectInstanceId()! };
      const request = DesktopAutomationRendererRequestSchema.parse({
        sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 30_000, appVersion: 'test',
        command: { session, sourceId: source.id, shotId: shot.id, dialogueId, text, expectedCurrentText: text,
          assetId, mode: 'borrow-tail', subtitleOpening: 'keep', expectedRevision: snap.revision, name: 'dialogue.script-line.voice.apply' },
      });
      if (request.command.name !== 'dialogue.script-line.voice.apply') throw Error('Invalid');
      return executeDesktopScriptLineVoiceRevision(request, request.command, api, () => true, () => true);
    }
    // Raw tail = 400ms. Step 1 borrows 125ms -> remaining 275ms.
    const r1 = await applyLine(d1!.id, '首句。', a1Long!.id);
    expect(r1).toMatchObject({ ok: true, data: { changed: true, borrowTail: { borrowMs: 125, availableTailMs: 400, remainingTailMs: 275 } } });
    const afterFirst = editor.getSnapshot()!.project;
    // Step 2 borrows 150ms -> sees 275ms remaining, leaves 125ms.
    const r2 = await applyLine(d2!.id, '次句。', a2Long!.id);
    expect(r2).toMatchObject({ ok: true, data: { changed: true, borrowTail: { borrowMs: 150, availableTailMs: 275, remainingTailMs: 125 } } });
    // Undo second keeps first intact.
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toEqual(afterFirst.shots[0]!.dialogues);
    expect(editor.getSnapshot()!.project.shots[0]!.audioClips).toEqual(afterFirst.shots[0]!.audioClips);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
}, 40_000);
