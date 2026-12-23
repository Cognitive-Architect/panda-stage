import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectService } from '../../src/main/services/ProjectService';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { saveDirectorStyle } from '../../src/domain/scene/director-style-pass';
import { buildProject, IDS } from '../unit/domain/testProject';

it.each([false, true])('blind compares a single native camera setting using authored rule=%s, then adopts or undoes it without changing the script', (authored) => {
  const fixture = buildProject();
  const shot = fixture.shots[0]!;
  const assetId = randomUUID(), clipId = randomUUID();
  const key = (timeMs: number) => ({ timeMs, centerX: 960, centerY: 540, zoom: 1,
    rotationDeg: 0, interpolationToNext: 'linear' as const });
  const savedRule = { id: 'local-restraint', name: '作者保存的克制镜头', pace: 1, spacing: 1, cameraZoom: 1.2, reactionMs: 150, intensity: 0.6, tailMs: 200, composition: 'wide' };
  const project = ProjectSchema.parse({ ...fixture, directorStyles: [savedRule],
    assets: [...fixture.assets, { id: assetId, kind: 'audio', name: '固定声音', relativePath: 'assets/fixed.wav',
      mimeType: 'audio/wav', durationMs: 1000 }],
    shots: [{ ...shot, camera: { mode: 'manual', keys: [key(0), key(500), key(1000)] },
      audioClips: [{ id: clipId, assetId, name: '固定声音', role: 'sfx', startMs: 0, endMs: 1000, offsetMs: 0, volume: 1 }],
    }, ...fixture.shots.slice(1)],
  });
  editor.open('shared-camera.pandastage', project);
  try {
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId() };
    const original = editor.getSnapshot()!;
    let preview: Project | undefined;
    const run = (action: object, context: Record<string, unknown> = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      ...context, appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), value => { preview = value; return true; });
    const revision = original.revision;
    const start = { kind: 'style-camera-start', expectedRevision: revision, shotId: shot.id, timeMs: 500, inheritedZoom: 1.2, exceptionZoom: 1.45, ...(authored && { inheritedStyleId: savedRule.id }) };
    expect(run({ ...start, timeMs: 750 })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedZoom: 1 })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedStyleId: 'absurd' })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedStyleId: 'unknown' })).toMatchObject({ ok: false });
    expect(run({ ...start, inheritedStyleId: savedRule.id, inheritedZoom: 1.22 })).toMatchObject({ ok: false });
    const begun = run(start);
    if (!begun.ok) throw Error(begun.message);
    const setId = begun.data.setId;
    const candidates = begun.data.candidates as { id: string; label: string; changed: number }[];
    expect(candidates.map(item => item.label)).toEqual(['盲看 1', '盲看 2', '盲看 3']);
    expect(candidates.every(item => item.changed === 0)).toBe(true);
    expect(run({ kind: 'intent-reveal', setId, expectedRevision: revision })).toMatchObject({ ok: false });
    expect(run({ kind: 'compare', setId, candidateIds: candidates.map(item => item.id) })).toMatchObject({ ok: false });
    expect(run({ kind: 'intent-note', setId, candidateId: candidates[0]!.id, expectedRevision: revision, saw: '未看', unclear: '未看' })).toMatchObject({ ok: false });
    const zooms: number[] = [];
    for (const { id: candidateId } of candidates) {
      expect(run({ kind: 'preview', setId, candidateId, shotId: shot.id })).toMatchObject({
        ok: true, data: { silent: false, subtitlesHidden: false, artisticApproval: false },
      });
      const viewed = preview!.shots[0]!;
      zooms.push(viewed.camera!.keys[1]!.zoom);
      expect({ ...viewed, camera: original.project.shots[0]!.camera }).toEqual(original.project.shots[0]);
      expect(run({ kind: 'intent-note', setId, candidateId, expectedRevision: revision, saw: '看到了道具', unclear: '下一句才懂' }))
        .toMatchObject({ ok: true });
    }
    expect(zooms.sort((a, b) => a - b)).toEqual([1, 1.2, 1.45]);
    expect(editor.getSnapshot()).toBe(original);
    const revealed = run({ kind: 'intent-reveal', setId, expectedRevision: revision });
    if (!revealed.ok) throw Error(revealed.message);
    const choice = (revealed.data.candidates as typeof candidates).find(item => item.label.startsWith('继承'))!;
    expect(choice.label).toBe(authored ? '继承 · 已保存规则：作者保存的克制镜头' : '继承 · 本次指定倍率');
    expect(run({ kind: 'retain', setId, candidateId: choice.id, expectedRevision: revision })).toMatchObject({ ok: false });
    expect(run({ kind: 'confirm', setId, candidateId: choice.id, expectedRevision: revision })).toMatchObject({ ok: false });
    const prepared = run({ kind: 'confirm', setId, candidateId: choice.id, expectedRevision: revision, directorNote: '先看见道具，再听说法' },
      { prepareRehearsalConfirmation: true });
    if (!prepared.ok) throw Error(prepared.message);
    expect(prepared.data).toMatchObject({ status: 'confirmation-draft-ready',
      retainedDraft: { repairReadOnly: true, retainedForConfirmation: true,
        goal: authored ? '机位风格盲比 · 已保存规则 local-restraint / 倍率 1.2 · 500 ms' : '机位风格盲比' } });
    const reopened = run({ kind: 'resume', draftId: choice.id, expectedRevision: revision }, { rehearsalDraft: prepared.data.retainedDraft });
    if (!reopened.ok) throw Error(reopened.message);
    const resumedCandidate = reopened.data.candidate as { id: string };
    expect(run({ kind: 'confirm', setId: reopened.data.setId, candidateId: resumedCandidate.id, expectedRevision: revision }))
      .toMatchObject({ ok: false });
    expect(run({ kind: 'confirm', setId, candidateId: choice.id, expectedRevision: revision, directorNote: '先看见道具，再听说法' }))
      .toMatchObject({ ok: true, data: { changed: true } });
    const adopted = editor.getSnapshot()!.project;
    expect(adopted.shots[0]!.camera?.keys).toEqual([key(0), { ...key(500), zoom: 1.2 }, key(1000)]);
    expect({ ...adopted.shots[0], camera: original.project.shots[0]!.camera }).toEqual(original.project.shots[0]);
    expect(adopted.directorStyles).toEqual(original.project.directorStyles);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(original.project);
    if (authored) {
      const currentRevision = editor.getSnapshot()!.revision;
      const again = run({ ...start, expectedRevision: currentRevision });
      if (!again.ok) throw Error(again.message);
      editor.editProject(current => saveDirectorStyle(current, { ...savedRule, composition: 'wide', cameraZoom: 1.25 }), '修改保存规则');
      expect(run({ kind: 'intent-reveal', setId: again.data.setId, expectedRevision: currentRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(run({ ...start, expectedRevision: editor.getSnapshot()!.revision })).toMatchObject({ ok: false });
    }
  } finally {
    editor.clear();
  }
});

it('blind compares one reaction sound within an explicit segment without changing the camera or recorded dialogue', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-style-sound-'));
  const root = path.join(folder, 'dining.pandastage'), projects = new ProjectService();
  try {
    const created = await projects.create(root, { name: '不突然特写' });
    const fixture = buildProject(), shot = fixture.shots[0]!;
    const voiceId = randomUUID(), sfxId = randomUUID(), voiceAsset = randomUUID(), soundAsset = randomUUID(), lineId = randomUUID();
    const wave = Buffer.alloc(44 + 16000);
    wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(16000, 40); wave.writeInt16LE(1234, 44);
    const hash = createHash('sha256').update(wave).digest('hex');
    await writeFile(path.join(root, 'assets/voice.wav'), wave);
    await writeFile(path.join(root, 'assets/swallow.wav'), wave);
    const png = await readFile('tests/fixtures/assets/熊猫 图片.png');
    const images = await Promise.all(fixture.assets.map(async asset => {
      const relativePath = 'assets/' + asset.relativePath;
      await writeFile(path.join(root, relativePath), png);
      return { ...asset, relativePath, sha256: createHash('sha256').update(png).digest('hex') };
    }));
    const rule = { id: 'restraint-reaction', name: '克制的迟到反应', pace: 1, spacing: 1, cameraZoom: 1, reactionMs: 150, intensity: 0.6, tailMs: 200, composition: 'wide' };
    const sound = { id: sfxId, assetId: soundAsset, name: '咽口水', role: 'sfx', startMs: 1200, endMs: 1300, offsetMs: 20, volume: 0.75 };
    const camera = { mode: 'manual', keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' }] };
    const project = ProjectSchema.parse({ ...fixture, id: created.project.id, directorStyles: [rule],
      assets: [...images, { id: voiceAsset, kind: 'audio', name: '录音', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: hash },
        { id: soundAsset, kind: 'audio', name: '反应声', relativePath: 'assets/swallow.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: hash }],
      shots: [{ ...shot, camera, dialogues: [{ id: lineId, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, text: '你先吃', startMs: 0, endMs: 1000, audioClipId: voiceId }],
        audioClips: [{ id: voiceId, assetId: voiceAsset, name: '原声', role: 'dialogue', startMs: 0, endMs: 800, offsetMs: 0, volume: 1 }, sound] }],
    });
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const original = editor.getSnapshot()!, session = { sessionId: randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId() };
    let preview: Project | undefined;
    const run = (action: object, context: Record<string, unknown> = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      ...context, appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId,
      command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), value => { preview = value; return true; });
    const start = { kind: 'style-sound-start', expectedRevision: original.revision, shotId: shot.id, dialogueId: lineId, clipId: sfxId,
      segment: { startMs: 800, endMs: 1600 }, inheritedStyleId: rule.id, inheritedReactionMs: 150, exceptionDelayMs: 500 };
    expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'rehearsal', session, action: start }).success).toBe(true);
    expect(run({ ...start, inheritedReactionMs: 151 })).toMatchObject({ ok: false });
    expect(run({ ...start, segment: { startMs: 1100, endMs: 1600 } })).toMatchObject({ ok: false });
    expect(run({ ...start, clipId: voiceId })).toMatchObject({ ok: false });
    const started = run(start);
    if (!started.ok) throw Error(started.message);
    const { setId } = started.data, candidates = started.data.candidates as { id: string; label: string }[];
    expect(candidates.map(row => row.label)).toEqual(['盲看 1', '盲看 2', '盲看 3']);
    expect(run({ kind: 'intent-reveal', setId, expectedRevision: original.revision })).toMatchObject({ ok: false });
    const starts: number[] = [];
    for (const { id } of candidates) {
      expect(run({ kind: 'preview', setId, candidateId: id, shotId: shot.id })).toMatchObject({ ok: true, data: { silent: false, artisticApproval: false } });
      const viewed = preview!.shots[0]!, moved = viewed.audioClips.find(clip => clip.id === sfxId)!;
      starts.push(moved.startMs);
      expect({ ...moved, startMs: sound.startMs, endMs: sound.endMs }).toEqual(sound);
      expect({ ...viewed, audioClips: original.project.shots[0]!.audioClips }).toEqual(original.project.shots[0]);
      expect(run({ kind: 'intent-note', setId, candidateId: id, expectedRevision: original.revision, saw: '先听到咽口水', unclear: '是不是饿了' })).toMatchObject({ ok: true });
    }
    expect(starts.sort((a,b) => a-b)).toEqual([950, 1200, 1300]); // anchor is recording end=800, not subtitle end=1000
    const reveal = run({ kind: 'intent-reveal', setId, expectedRevision: original.revision });
    if (!reveal.ok) throw Error(reveal.message);
    const selected = (reveal.data.candidates as typeof candidates).find(row => row.label.startsWith('继承'))!;
    expect(run({ kind: 'confirm', setId, candidateId: selected.id, expectedRevision: original.revision })).toMatchObject({ ok: false });
    const confirm = { kind: 'confirm', setId, candidateId: selected.id, expectedRevision: original.revision, directorNote: '保留宽机位，用局部反应声' };
    const prepared = run(confirm, { prepareRehearsalConfirmation: true });
    expect(prepared).toMatchObject({ ok: true, data: { status: 'confirmation-draft-ready', retainedDraft: { repairReadOnly: true,
      styleReaction: { shotId: shot.id, dialogueId: lineId, clipId: sfxId, sourceExitMs: 800, segment: start.segment, inheritedStyleId: rule.id, inheritedReactionMs: 150, exceptionDelayMs: 500 } } } });
    expect(run(confirm)).toMatchObject({ ok: true, data: { changed: true } });
    const adopted = editor.getSnapshot()!.project;
    expect(adopted.shots[0]!.audioClips.find(clip => clip.id === sfxId)).toMatchObject({ startMs: 950, endMs: 1050 });
    expect(adopted.directorStyles).toEqual(original.project.directorStyles);
    const saved = await projects.save(root, adopted);
    expect((await projects.openReadOnly(root)).project).toEqual(saved.project);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(original.project);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});
