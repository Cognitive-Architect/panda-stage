import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { expect, it } from 'vitest';
import { ProjectSchema, ShotService, type Project } from '../../src/domain';
import { buildProject, IDS } from '../unit/domain/testProject';
import { buildVoiceAudition } from '../../src/domain/services/VoiceAudition';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { prepareDesktopVoiceAudition } from '../../src/renderer/shell/desktopAutomationVoiceAudition';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

function makeWave(gain: number) {
  const frames = 72000, byteLength = frames * 2;
  const wav = Buffer.alloc(44 + byteLength);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(byteLength, 40);
  for (let frame = 0; frame < frames; frame++) wav.writeInt16LE((frame % 2 ? 1 : -1) *
    (frame < 90 * 48 || frame >= 390 * 48 ? 16000 : gain), 44 + frame * 2);
  return wav;
}

function fixture() {
  let initial = buildProject();
  for (const name of ['排练一', '排练二']) initial = new ShotService().create(initial, { name, durationMs: 2000 });
  const lines = ['谁敢管我！', '对不起。'];
  const original = initial.shots[0]!;
  const sounds = initial.shots.flatMap((shot, si) => lines.map((text, li) => ({
    shotId: shot.id, text, startMs: 200 + li * 900, endMs: 700 + li * 900,
    dialogueId: randomUUID(), clipId: randomUUID(), wave: makeWave(1000 * (si * 2 + li + 1)),
    sample: { id: randomUUID(), name: '样音-' + (si * 2 + li + 1), relativePath: 'assets/trial-' + (si * 2 + li + 1) + '.wav',
      kind: 'audio' as const, mimeType: 'audio/wav', durationMs: 1500, sha256: createHash('sha256').update(makeWave(1000 * (si * 2 + li + 1))).digest('hex'),
      usage: 'dialogue' as const, keywords: ['编号：U' + (si * 2 + li + 1), '口音:普通话', '演法:' + (li === 0 ? '喊' : '轻声')] },
  })));
  const project = ProjectSchema.parse({ ...initial, assets: [...initial.assets, ...sounds.map(sound => sound.sample)],
    shots: initial.shots.map(shot => {
      const list = sounds.filter(sound => sound.shotId === shot.id);
      return { ...shot, durationMs: Math.max(2000, shot.durationMs),
        dialogues: list.map(row => ({ id: row.dialogueId, speakerType: 'narrator', text: row.text,
          startMs: row.startMs, endMs: row.endMs, subtitleStyleId: IDS.subtitle, audioClipId: row.clipId })),
        audioClips: list.map(row => ({ id: row.clipId, assetId: row.sample.id, role: 'dialogue', name: row.sample.name,
          startMs: row.startMs, endMs: shot.id === original.id ? row.endMs : row.startMs + 300, offsetMs: 90, volume: 1 })) };
    }) });
  const [lead, partner, first, firstMate, second, secondMate] = sounds as [typeof sounds[number], typeof sounds[number],
    typeof sounds[number], typeof sounds[number], typeof sounds[number], typeof sounds[number]];
  return { project, lead, partner, first, firstMate, second, secondMate };
}
function sessionRun(project: Project, root = 'panda-stage-voice-audition') {
  editorProjectStore.open(root, project);
  const previous = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const request = (action: unknown) => DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId: session.sessionId,
    deadlineMs: Date.now() + 20_000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
  let preview: Project | undefined;
  const raw = (action: unknown) => executeDesktopAutomation(request(action), movie => { preview = movie; return true; });
  const run = (action: unknown) => {
    const response = raw(action);
    if (!response.ok) throw Error(response.message);
    return response.data;
  };
  return { request, run, raw, previous, revision: previous.revision, getPreview: () => preview };
}

it('lists separately tagged local samples, then opens original-picture blind pairings without source or edit leakage', () => {
  const { project, lead, partner, first, firstMate, second, secondMate } = fixture();
  const { run, raw, previous, revision, getPreview } = sessionRun(project);
  const catalog = run({ kind: 'voice-sample-search', expectedRevision: revision, search: {
    query: 'u3', accent: '普通话', performance: '喊',
  } });
  expect(catalog).toMatchObject({ total: 1, rows: [{ assetId: first.sample.id, kind: 'local-sample', voiceCode: 'U3', rights: 'unverified' }] });
  expect(run({ kind: 'voice-sample-search', expectedRevision: revision, search: { pace: '喊' } }).total).toBe(0);
  const result = run({ kind: 'voice-audition', expectedRevision: revision, input: {
    shotId: lead.shotId, targets: [{ dialogueId: lead.dialogueId, range: { startMs: 250, endMs: 600 } }, { dialogueId: partner.dialogueId }],
    pairs: [{ recordings: [{ ...pick(first), gain: 0.6 }, pick(firstMate)] }, { recordings: [pick(first), pick(secondMate)] },
      { recordings: [pick(second), pick(firstMate)] }],
  } });
  const rows = result.candidates as { id: string; label: string }[];
  const setId = result.setId;
  expect(rows.map(row => row.label)).toEqual(['盲听 A', '盲听 B', '盲听 C']);
  expect(JSON.stringify(result)).not.toContain(first.sample.id);
  expect(raw({ kind: 'compare', setId, candidateIds: [rows[0]!.id], includeValues: true }).ok).toBe(false);
  expect(run({ kind: 'preview', setId, candidateId: rows[0]!.id, shotId: lead.shotId,
    auditLocation: { timeMs: 250, revision, layerIds: [] } })).toMatchObject({ status: 'previewed' });
  expect(raw({ kind: 'voice-audition-reveal', setId, candidateId: rows[0]!.id }).ok).toBe(false);
  const combos = [];
  for (const row of rows) {
    expect(run({ kind: 'preview', setId, candidateId: row.id, shotId: lead.shotId }).status).toBe('previewed');
    const viewed = getPreview()!;
    const selected = run({ kind: 'voice-audition-reveal', setId, candidateId: row.id });
    const evidence = selected.evidence as Array<{ trialAssetId: string; gain: number; sourceStartMs: number; sourceEndMs: number }>;
    expect(selected).toMatchObject({ applied: false, artisticApproval: false, level: 'manual-copy' });
    expect(viewed.shots[0]?.layers).toEqual(project.shots[0]?.layers);
    expect(viewed.shots[0]?.camera).toEqual(project.shots[0]?.camera);
    expect(viewed.shots.slice(1)).toEqual(project.shots.slice(1));
    expect(viewed.shots[0]?.audioClips[0]).toMatchObject({ id: lead.clipId, startMs: 250, endMs: 550, offsetMs: 90,
      volume: evidence[0]!.gain, assetId: evidence[0]!.trialAssetId });
    expect(evidence[0]).toMatchObject({ sourceStartMs: 90, sourceEndMs: 390, kind: 'bound-trial', originalVoice: 'unverified', rights: 'unverified' });
    combos.push(evidence.map(entry => entry.trialAssetId).join(':'));
    expect(raw({ kind: 'confirm', setId, candidateId: row.id, expectedRevision: revision }).ok).toBe(false);
  }
  expect(new Set(combos)).toEqual(new Set([first.sample.id + ':' + firstMate.sample.id, first.sample.id + ':' + secondMate.sample.id,
    second.sample.id + ':' + firstMate.sample.id]));
  expect(editorProjectStore.getSnapshot()).toBe(previous);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

const pick = (row: { shotId: string; dialogueId: string }) => ({ shotId: row.shotId, dialogueId: row.dialogueId });

it('reads the bounded source copy for matching, attenuates the louder crop, and rejects missing or stale sources', async () => {
  const { project: original, lead, first, firstMate, second } = fixture();
  const trial = new Set<string>([first.dialogueId, second.dialogueId]);
  const project = ProjectSchema.parse({ ...original, shots: original.shots.map(shot => ({
    ...shot, dialogues: shot.dialogues.map(line => trial.has(line.id) ? { ...line, endMs: line.startMs + 900 } : line),
    audioClips: shot.audioClips.map(clip => clip.id === first.clipId || clip.id === second.clipId ? { ...clip, endMs: clip.startMs + 900 } : clip),
  })) });
  const root = await mkdtemp(path.join(tmpdir(), 'muse-local-voice-'));
  try {
    await mkdir(path.join(root, 'assets'));
    await writeFile(path.join(root, first.sample.relativePath), first.wave);
    await writeFile(path.join(root, second.sample.relativePath), second.wave);
    const { request, revision, previous, run: send, getPreview } = sessionRun(project, root);
    const action = { kind: 'voice-audition' as const, expectedRevision: revision, input: {
      shotId: lead.shotId, targets: [{ dialogueId: lead.dialogueId, range: { startMs: 250, endMs: 650 } }], level: 'match' as const,
      pairs: [{ recordings: [{ ...pick(first), gain: 0.8, range: { startMs: 200, endMs: 500 } }] },
        { recordings: [{ ...pick(second), gain: 0.3, range: { startMs: 200, endMs: 500 } }] }],
    } };
    expect(() => buildVoiceAudition(project, { ...action.input,
      pairs: [{ recordings: [pick(first)] }, { recordings: [pick(second)] }] }, randomUUID)).toThrow('原速放入');
    const input = request(action);
    const command = input.command;
    if (command.name !== 'rehearsal' || command.action.kind !== 'voice-audition') throw Error('incorrect command');
    expect(executeDesktopAutomation(input, () => false).ok).toBe(false);
    const inspected: string[] = [];
    const native = new AssetPreviewAudioService({ getCurrentProjectSnapshot: trackedRoot => trackedRoot === root ? { project } : null });
    const bridge = { getAudioInfo: native.getInfo.bind(native), readAudio: (query: { assetId: string }) => {
      inspected.push(query.assetId);
      return native.read(query);
    } };
    let published = 0;
    const execute = (calibrated: typeof input) => {
      published++;
      if (calibrated.command.name !== 'rehearsal' || calibrated.command.action.kind !== 'voice-audition') throw Error('missing action');
      const gains = calibrated.command.action.input.pairs.map(pair => pair.recordings[0]?.gain ?? 0);
      expect(gains[0]).toBeCloseTo(0.5);
      expect(gains[1]).toBeCloseTo(0.3);
      expect(gains[0]! * 3000).toBeCloseTo(gains[1]! * 5000);
      return executeDesktopAutomation(calibrated, () => true, undefined, undefined, true);
    };
    const decode = async (bytes: ArrayBuffer) => {
      const wav = Buffer.from(bytes);
      const length = wav.readUInt32LE(40) / 2;
      return { length, sampleRate: wav.readUInt32LE(24), numberOfChannels: wav.readUInt16LE(22),
        getChannelData: () => Float32Array.from({ length }, (_, i) => wav.readInt16LE(44 + i * 2) / 32768) };
    };
    const run = () => prepareDesktopVoiceAudition(input, command, command.action as typeof action, bridge, () => true, execute, decode);
    const output = await run();
    if (!output.ok) throw Error(output.message);
    const choices = output.data.candidates as { id: string }[];
    for (const candidate of choices) {
      send({ kind: 'preview', setId: output.data.setId, candidateId: candidate.id, shotId: lead.shotId });
      const decodedPreview = getPreview()!.shots[0]!.audioClips.find(row => row.id === lead.clipId);
      expect(decodedPreview).toMatchObject({ startMs: 250, endMs: 550, offsetMs: 90 });
      const reveal = send({ kind: 'voice-audition-reveal', setId: output.data.setId, candidateId: candidate.id });
      expect(reveal.evidence).toMatchObject([{ sourceStartMs: 90, sourceEndMs: 390 }]);
    }
    expect(inspected).toEqual([first.sample.id, second.sample.id]);
    expect(await readFile(path.join(root, first.sample.relativePath))).toEqual(first.wave);
    await writeFile(path.join(root, first.sample.relativePath), makeWave(1234));
    expect((await run()).ok).toBe(false);
    expect(published).toBe(1);
    const wrongWords = request({ ...action, input: { ...action.input, pairs: [{ recordings: [pick(firstMate)] }, { recordings: [pick(second)] }] } });
    if (wrongWords.command.name !== 'rehearsal' || wrongWords.command.action.kind !== 'voice-audition') throw Error('bad action');
    await expect(prepareDesktopVoiceAudition(wrongWords, wrongWords.command, wrongWords.command.action, bridge, () => true, execute, decode))
      .resolves.toMatchObject({ ok: false, message: expect.stringContaining('同一句') });
    expect(editorProjectStore.getSnapshot()).toBe(previous);
    await expect(prepareDesktopVoiceAudition(input, command, command.action, {
      ...bridge,
      getAudioInfo: async query => {
        editorProjectStore.editProject(value => ({ ...value, name: '已切换修订' }), '手工编辑');
        return native.getInfo(query);
      },
    }, () => true, execute, decode)).resolves.toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(published).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('will not treat partially replaced dialogue as a complete original recording', () => {
  const { project, lead, first, second } = fixture();
  const input = { shotId: lead.shotId, targets: [{ dialogueId: lead.dialogueId }],
    pairs: [{ recordings: [pick(first)] }, { recordings: [pick(second)] }] };
  for (const dialogueId of [lead.dialogueId, first.dialogueId]) {
    const spliced = { ...project, shots: project.shots.map(shot => ({
      ...shot, dialogues: shot.dialogues.map(line => line.id === dialogueId ? { ...line, voiceSplice: { id: randomUUID() } } : line),
    })) };
    expect(() => buildVoiceAudition(spliced as Project, input, randomUUID)).toThrow('此对白已分段替录');
  }
});
