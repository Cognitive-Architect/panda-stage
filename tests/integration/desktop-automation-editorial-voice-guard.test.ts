import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import type { EditorialOccurrence, EditorialVoiceGuard } from '../../src/domain/models/editorialSequence';
import { editorialMixClips } from '../../src/domain/selectors/editorialMix';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('guards one named native voice and subtitle during picture edits and keeps ordinary accepted truncation separate', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'editorial-voice-guard-'));
  const root = path.join(folder, 'voice-lock.pandastage');
  try {
    const projects = new ProjectService();
    const { project } = await projects.create(root, { name: '原声锁样板' });
    const svc = new ShotService();
    const base = svc.duplicate(svc.duplicate(buildProject(), IDS.shot), IDS.shot);
    const others = base.shots.filter(row => row.id !== IDS.shot);
    const sequenceId = randomUUID(), assetId = randomUUID();
    const row = (shotId: string, sourceOutMs: number, dialogueOffsetMs?: number): EditorialOccurrence =>
      ({ id: randomUUID(), shotId, sourceInMs: 0, sourceOutMs, ...(dialogueOffsetMs !== undefined ? { dialogueOffsetMs } : {}) });
    const [lead, source, tail] = [row(others[0]!.id, 1000), row(IDS.shot, 1400, -200), row(others[1]!.id, 800)];
    const recordings = Buffer.alloc(44 + 9600 * 2);
    recordings.write('RIFF', 0); recordings.writeUInt32LE(recordings.length - 8, 4);
    recordings.write('WAVEfmt ', 8); recordings.writeUInt32LE(16, 16);
    recordings.writeUInt16LE(1, 20); recordings.writeUInt16LE(1, 22);
    recordings.writeUInt32LE(8000, 24); recordings.writeUInt32LE(16000, 28);
    recordings.writeUInt16LE(2, 32); recordings.writeUInt16LE(16, 34);
    recordings.write('data', 36); recordings.writeUInt32LE(recordings.length - 44, 40);
    for (let i = 0; i < 9600; i++) recordings.writeInt16LE(Math.round(1000 * Math.sin(i / 7)), 44 + i * 2);
    await writeFile(path.join(root, 'assets', 'voice.wav'), recordings);
    const seeded = ProjectSchema.parse({ ...base, id: project.id, name: project.name,
      assets: [...base.assets, { id: assetId, kind: 'audio', name: '原声', relativePath: 'assets/voice.wav', mimeType: 'audio/wav',
        durationMs: 1200, sha256: createHash('sha256').update(recordings).digest('hex') }],
      activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '可剪原声', occurrences: [lead, source, tail] }],
    });
    const adopted = new DialogueService().createManyTimed(seeded, { shotId: IDS.shot, lines: [{
      text: '镜头变了，原声不动。', speakerType: 'character', characterId: IDS.character, audioAssetId: assetId,
      startMs: 300, endMs: 1100, audioEndMs: 1100, offsetMs: 100,
    }] });
    const selection: EditorialVoiceGuard = { occurrenceId: source.id, dialogueId: adopted.dialogueIds[0]!, clipId: adopted.audioClipIds[0]! };
    const sessionId = randomUUID();
    const call = (occurrences: EditorialOccurrence[], preserveVoice?: EditorialVoiceGuard, allowTrim = false) => {
      const current = editor.getSnapshot()!;
      const session = { sessionId, projectId: current.project.id, instanceId: editor.getProjectInstanceId()! };
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
        command: { name: 'editorial.sequence', session, action: { kind: 'occurrences', expectedRevision: current.revision,
          sequenceId, occurrences, ...(preserveVoice ? { preserveVoice } : {}), ...(allowTrim ? { allowCrosscutVoiceTrim: true } : {}) } },
      }), () => false);
    };
    const clipped = [lead, { ...source, sourceOutMs: 900 }, tail];
    const recut = [lead, source, { ...tail, sourceOutMs: 700 }];
    const shifted = [{ ...lead, sourceOutMs: 900 }, source, tail];
    const soundOnlyCompensated = [{ ...lead, sourceOutMs: 900 }, { ...source, dialogueOffsetMs: -100 }, tail];
    editor.open(root, adopted.project);
    const before = editor.getSnapshot();
    expect(call(clipped, selection)).toMatchObject({ ok: false, message: expect.stringContaining('应保留源 100–900 ms，当前为100–700 ms') });
    expect(call(shifted, selection)).toMatchObject({ ok: false, message: expect.stringContaining('作品时间：1100–1900 ms → 1000–1800 ms') });
    expect(call([lead, source, tail, { ...source, id: randomUUID(), dialogueOffsetMs: -1800 }], selection))
      .toMatchObject({ ok: false, message: expect.stringContaining('作品 1700–1900 ms的同一录音样本会重复混入') });
    const faded = [lead, source, { ...tail, transitionIn: { kind: 'fade' as const, durationMs: 500 } }];
    const originally = adopted.project.editorialSequences![0]!;
    const justFade = ProjectSchema.parse({ ...adopted.project, editorialSequences: [{ ...originally, occurrences: faded }] });
    expect(editorialMixClips(justFade)).toEqual(editorialMixClips(adopted.project));
    expect(call(faded, selection)).toMatchObject({ ok: false, message: expect.stringContaining('原生字幕 1300–2100 ms 进入转场') });
    const distantRate = [lead, source, { ...tail, sourceOutMs: 1200, rate: 1.5 }];
    const distantView = ProjectSchema.parse({ ...adopted.project,
      editorialSequences: [{ ...originally, occurrences: distantRate }] });
    expect(editorialMixClips(distantView)).toEqual(editorialMixClips(adopted.project));
    expect(call(recut, { ...selection, clipId: randomUUID() })).toMatchObject({ ok: false, message: expect.stringContaining('独占') });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    const proof = { occurrenceId: source.id, dialogueId: selection.dialogueId, clipId: selection.clipId, assetId,
      startMs: 1100, endMs: 1900, sourceStartMs: 100, sourceEndMs: 900,
      speaker: { kind: 'character', characterId: IDS.character, layerId: IDS.layerChar } };
    expect(call(recut, selection)).toMatchObject({ ok: true, data: { changed: true, preservedVoice: { ...proof,
      subtitle: { origin: 'native-dialogue', startMs: 1100, endMs: 1900 } } } });
    expect(editor.getSnapshot()!.project.shots).toEqual(adopted.project.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(before!.project);
    expect(editor.redo()).toBe(true);
    expect(call(distantRate, selection)).toMatchObject({ ok: true, data: { changed: true, preservedVoice: { ...proof,
      subtitle: { origin: 'native-dialogue', startMs: 1100, endMs: 1900 } } } });
    expect(editor.getSnapshot()!.project.shots).toEqual(adopted.project.shots);
    expect(editor.undo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    const reopened = (await new ProjectService().openReadOnly(root)).project;
    expect(editorialMixClips(reopened)).toMatchObject([{ assetId, startMs: 1100, endMs: 1900, offsetMs: 100 }]);
    const compensatedAfterReopen = [lead, source, { ...tail, sourceOutMs: 700 }];
    compensatedAfterReopen[0] = { ...compensatedAfterReopen[0]!, sourceOutMs: 900 };
    compensatedAfterReopen[1] = { ...compensatedAfterReopen[1]!, dialogueOffsetMs: -100 };
    editor.open(root, reopened);
    expect(call(compensatedAfterReopen, selection)).toMatchObject({ ok: true, data: { changed: true,
      preservedVoice: { ...proof, subtitle: { origin: 'native-dialogue', startMs: 1100, endMs: 1900 } },
    } });
    expect(editor.getSnapshot()!.project.shots).toEqual(reopened.shots);

    const subtitleCueId = randomUUID();
    const withNamed = ProjectSchema.parse({ ...reopened, editorialSequences: reopened.editorialSequences?.map(sequence => ({
      ...sequence, subtitleCues: [{ id: subtitleCueId, text: '独立编排的字幕', startMs: 1250, endMs: 1800 }],
    })) });
    editor.open(root, withNamed);
    const namedBefore = editor.getSnapshot();
    expect(call(soundOnlyCompensated, selection)).toMatchObject({ ok: false, message: expect.stringContaining('点名') });
    expect(call(soundOnlyCompensated, { ...selection, subtitleCueId: randomUUID() })).toMatchObject({ ok: false,
      message: expect.stringContaining('指定字幕') });
    expect(editor.getSnapshot()).toBe(namedBefore);
    expect(call(soundOnlyCompensated, { ...selection, subtitleCueId })).toMatchObject({ ok: true, data: { changed: true,
      preservedVoice: { ...proof, subtitle: { id: subtitleCueId, origin: 'selected-sequence-cue', startMs: 1250, endMs: 1800 } },
    } });

    const longCaption = ProjectSchema.parse({ ...withNamed, editorialSequences: withNamed.editorialSequences?.map(sequence => ({
      ...sequence, subtitleCues: sequence.subtitleCues?.map(cue => ({ ...cue, endMs: 3050 })),
    })) });
    const suffix = { ...tail, id: randomUUID(), sourceOutMs: 1000 };
    const expanded = [lead, source, tail, suffix];
    editor.open(root, longCaption);
    expect(call(expanded, { ...selection, subtitleCueId })).toMatchObject({ ok: true, data: {
      changed: true, preservedVoice: { ...proof, subtitle: { id: subtitleCueId, startMs: 1250, endMs: 3050 } },
    } });
    const expandedBefore = editor.getSnapshot()!;
    const wiped = [...expanded.slice(0, 3), { ...suffix, transitionIn: { kind: 'wipe' as const, durationMs: 300 } }];
    const justWipe = ProjectSchema.parse({ ...expandedBefore.project, editorialSequences: expandedBefore.project.editorialSequences?.map(sequence =>
      ({ ...sequence, occurrences: wiped })) });
    expect(editorialMixClips(justWipe)).toEqual(editorialMixClips(expandedBefore.project));
    expect(call(wiped, { ...selection, subtitleCueId })).toMatchObject({ ok: false,
      message: expect.stringContaining('指定字幕 1250–3050 ms 与转场 2900–3200 ms 重叠') });
    expect(editor.getSnapshot()).toBe(expandedBefore);
    expect(editor.history.getSnapshot().undoCount).toBe(1);

    const shorter = [lead, source, { ...tail, sourceOutMs: 400 }];
    // The sound itself still fits through 1900 ms, but the protected
    // explicit cue would run past the new 2800 ms film end.
    const audioOnlyShortened = { ...expandedBefore.project, editorialSequences: expandedBefore.project.editorialSequences?.map(sequence =>
      ({ ...sequence, occurrences: shorter })) };
    expect(editorialMixClips(audioOnlyShortened)).toEqual(editorialMixClips(expandedBefore.project));
    expect(call(shorter, { ...selection, subtitleCueId })).toMatchObject({ ok: false,
      message: expect.stringContaining('字幕超出序列范围') });
    expect(editor.getSnapshot()).toBe(expandedBefore);
    expect(editor.history.getSnapshot().undoCount).toBe(1);

    const offstage = ProjectSchema.parse({ ...reopened, shots: reopened.shots.map(shot => shot.id === IDS.shot ? {
      ...shot, dialogues: shot.dialogues.map(line => line.id === selection.dialogueId ? { ...line, speakerLayerId: null } : line),
    } : shot) });
    editor.open(root, offstage);
    const offstageBefore = editor.getSnapshot();
    expect(editorialMixClips(offstage)).toEqual(editorialMixClips(reopened));
    expect(call(recut, selection)).toMatchObject({ ok: false, message: expect.stringContaining('唯一画内说话实例') });
    expect(editor.getSnapshot()).toBe(offstageBefore);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    editor.open(root, reopened);
    const unchanged = editor.getSnapshot();
    expect(call(clipped)).toMatchObject({ ok: false, message: expect.stringContaining('1700–1900 ms') });
    expect(call(clipped, selection, true)).toMatchObject({ ok: false, message: expect.stringContaining('应保留源') });
    expect(editor.getSnapshot()).toBe(unchanged);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(call(clipped, undefined, true)).toMatchObject({ ok: true, data: { changed: true } });
    expect(editorialMixClips(editor.getSnapshot()!.project)).toMatchObject([{ assetId, startMs: 1100, endMs: 1700 }]);
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
}, 25_000);
