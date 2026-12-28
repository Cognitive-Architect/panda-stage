import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../../src/domain';
import { occurrenceId } from '../../../src/domain/composition-audio-occurrences';
import type { EditorialReveal } from '../../../src/domain/models/editorialReveal';
import { editorialView } from '../../../src/domain/selectors/editorialClock';
import { resolveEditorialAudioMix } from '../../../src/domain/selectors/editorialMix';
import { inspectEditorialKnowledgeAt, inspectEditorialReveal, moveEditorialReveal, moveEditorialRevealSound, moveEditorialRevealVisual, saveEditorialReveal } from '../../../src/domain/services/EditorialRevealService';
import { replaceEditorialOccurrences, saveEditorialSequence } from '../../../src/domain/services/EditorialSequenceService';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { buildProject, IDS } from './testProject';

function fixture() {
  const source = buildProject();
  const [sequenceId, assetId, clipId, actorId, first, chosen, markerId] = Array.from({ length: 7 }, randomUUID) as [string,string,string,string,string,string,string];
  const sister = { ...source.shots[0]!.layers.find(row => row.id === IDS.layerChar)!, id: randomUUID(),
    name: '妹妹 · 保留表演', source: { kind: 'character', characterId: actorId, expressionId: IDS.expressionNormal } };
  const voiceId = randomUUID();
  const project = ProjectSchema.parse({ ...source, voiceProfiles: [...source.voiceProfiles,
    { ...source.voiceProfiles[0]!, id: voiceId, characterId: actorId }], characters: [...source.characters,
    { ...source.characters[0]!, id: actorId, name: '妹妹', defaultVoiceProfileId: voiceId }],
    assets: [...source.assets, { id: assetId, kind: 'audio', name: '手响', relativePath: 'assets/hand.wav',
      mimeType: 'audio/wav', durationMs: 4000 }],
    shots: [{ ...source.shots[0]!, durationMs: 4000, layers: [...source.shots[0]!.layers, sister], timelineMarkers: [{ id: markerId, name: '偷伸手', timeMs: 1000 }],
      audioClips: [{ id: clipId, name: '手响', role: 'dialogue', assetId, startMs: 900, endMs: 1200, offsetMs: 0, volume: 1 }] }] });
  const model = saveEditorialSequence(project, { id: sequenceId, name: '两次出镜', occurrences: [
    { id: first, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1400 },
    { id: chosen, shotId: IDS.shot, sourceInMs: 500, sourceOutMs: 3600, dialogueOffsetMs: -80 },
  ] });
  const frame = (sourceTimeMs: number) => ({ kind: 'frame' as const, occurrenceId: chosen, shotId: IDS.shot, sourceTimeMs });
  const clue: EditorialReveal = {
    id: randomUUID(), name: '偷伸手', happens: frame(600), audienceTargetMs: 2100,
    knowledge: [
      { kind: 'character', characterId: actorId, state: 'saw', at: frame(1200), note: '妹妹发现，表情保留' },
      { kind: 'character', characterId: IDS.character, state: 'misread', at: frame(1100), note: '以为是在拿纸' },
      { kind: 'character', characterId: IDS.character, state: 'pretends', at: frame(1400), note: '已知且故意不表态' },
      { kind: 'character', characterId: IDS.character, state: 'unaware', at: frame(750), note: '此处还没发现' },
      { kind: 'narrator', at: frame(550), note: '叙述者独知' },
    ],
    evidence: [
      { id: randomUUID(), at: frame(700), note: '刻意给观众提示', disposition: 'intentional-early' },
      { id: randomUUID(), at: { kind: 'driver', shotId: IDS.shot, occurrenceId: chosen, driver: { kind: 'marker', id: markerId } },
        note: '画面露出手', disposition: 'review' },
      { id: randomUUID(), at: { kind: 'audio', shotId: IDS.shot, occurrenceId: chosen, clipId }, note: '手响泄底', disposition: 'review' },
    ],
    reactions: [{ id: randomUUID(), at: frame(1500), note: '只复看观众揭晓后的反应', characterId: actorId }],
  };
  return { model, clue, sequenceId, clipId, first, chosen };
}

it('separates earlier, simultaneous and 1s-later audience plans from role knowledge and authored reactions, and reopens', async () => {
  const { model, clue, sequenceId, chosen } = fixture();
  const saved = saveEditorialReveal(model, sequenceId, clue);
  const earlier = moveEditorialReveal(saved, sequenceId, clue.id, 1390).project;
  const simultaneous = moveEditorialReveal(earlier, sequenceId, clue.id, 2100).project;
  const moved = moveEditorialReveal(simultaneous, sequenceId, clue.id, 3100);
  const reports = [earlier, simultaneous, await saveAndReopenProject(moved.project)].map(project => inspectEditorialReveal(project, sequenceId, clue.id));
  expect(reports.map(report => report.knowledge[0]?.audienceOrder)).toEqual(['audience-earlier', 'simultaneous', 'audience-later']);
  expect(reports[2]).toMatchObject({ target: { atMs: 3100 }, earliest: { occurrenceId: chosen, atMs: 1720, basis: 'scheduled-audio' } });
  expect(reports[2]!.knowledge.filter(row => row.audienceOrder === undefined)).toHaveLength(4);
  expect(reports[2]?.evidence[0]?.finding).toBe('intentional-early');
  expect(reports[0]?.earliest).toBeUndefined();
  expect(moved.affected.map(row => row.id)).toEqual(clue.reactions.map(row => row.id));
  expect(moved.project.shots).toEqual(saved.shots);
  expect(resolveEditorialAudioMix(editorialView(moved.project, sequenceId))).toEqual(resolveEditorialAudioMix(editorialView(saved, sequenceId)));
});

it('projects only the selected occurrence and role’s explicitly past knowledge, never future facts or other roles', async () => {
  const { model, clue, sequenceId, first, chosen } = fixture();
  const saved = await saveAndReopenProject(saveEditorialReveal(model, sequenceId, clue));
  const inspect = (atMs: number, occurrenceId = chosen, project = saved, id = sequenceId) => inspectEditorialKnowledgeAt(project, id,
    { clueId: clue.id, characterId: IDS.character, occurrenceId, atMs });
  expect(inspect(1500)).toMatchObject({ status: 'unknown', reason: 'NO_VERIFIED_PRIOR_KNOWLEDGE' });
  const unaware = inspect(1700);
  expect(unaware).toMatchObject({ status: 'recorded', state: 'unaware', actorLayerId: IDS.layerChar,
    evidence: { location: { occurrenceId: chosen, atMs: 1650, sourceTimeMs: 750 } } });
  expect(JSON.stringify(unaware)).not.toMatch(/妹妹|装不知|故意不表态|以为是在拿纸|偷伸手|叙述者|reactions|note|heard|pretends/u);
  expect(inspect(2000)).toMatchObject({ status: 'recorded', state: 'misread' });
  expect(inspect(2300)).toMatchObject({ status: 'recorded', state: 'pretends' });
  // The earlier repeated source frame does not inherit knowledge attached to
  // the later exact occurrence; nor can the caller substitute its ID.
  expect(inspect(1000, first)).toMatchObject({ status: 'unknown', reason: 'NO_VERIFIED_PRIOR_KNOWLEDGE' });
  expect(inspect(1700, first)).toMatchObject({ status: 'unknown', reason: 'POINT_UNAVAILABLE' });
  const sequence = saved.editorialSequences!.find(row => row.id === sequenceId)!;
  const reversed = saveEditorialSequence(saved, { ...sequence, occurrences: sequence.occurrences.map(row => row.id === chosen
    ? { ...row, reverse: true as const } : row) });
  expect(inspect(2300, chosen, reversed)).toMatchObject({ status: 'unknown', reason: 'POINT_UNAVAILABLE' });
  const sister = clue.knowledge[0]!;
  if (sister.kind !== 'character') throw Error('Missing sister');
  const sisterResult = inspectEditorialKnowledgeAt(saved, sequenceId, { clueId: clue.id, characterId: sister.characterId,
    occurrenceId: chosen, atMs: 1700 });
  expect(sisterResult).toMatchObject({ status: 'unknown' });
  const collision = saveEditorialReveal(saved, sequenceId, { ...clue, knowledge: [...clue.knowledge,
    { kind: 'character', characterId: IDS.character, state: 'heard', at: { kind: 'frame', occurrenceId: chosen, shotId: IDS.shot, sourceTimeMs: 750 },
      note: '矛盾的人工说明' }] });
  expect(inspect(1700, chosen, collision)).toMatchObject({ status: 'unknown', reason: 'AMBIGUOUS_AUTHOR_STATE' });
  const later = inspect(2300, chosen, collision);
  expect(later).toMatchObject({ status: 'recorded', state: 'pretends' });
  const otherId = randomUUID(), other = randomUUID();
  const another = saveEditorialSequence(saved, { id: otherId, name: '另一部作品', occurrences: [
    { id: other, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 4000 },
  ] });
  expect(inspect(2300, other, another, otherId)).toMatchObject({ status: 'unknown', reason: 'NO_VERIFIED_PRIOR_KNOWLEDGE' });
  const hidden = { ...saved, shots: saved.shots.map(shot => ({ ...shot, layers: shot.layers.map(row =>
    row.id === IDS.layerChar ? { ...row, visible: false } : row) })) };
  expect(inspect(1700, chosen, hidden)).toMatchObject({ status: 'unknown', reason: 'ROLE_UNAVAILABLE' });
  const ambiguousRole = { ...saved, shots: saved.shots.map(shot => ({ ...shot, layers: [...shot.layers,
    { ...shot.layers.find(row => row.id === IDS.layerChar)!, id: randomUUID(), zIndex: 999 }] })) };
  expect(inspect(1700, chosen, ambiguousRole)).toMatchObject({ status: 'unknown', reason: 'ROLE_UNAVAILABLE' });

  editorProjectStore.open('knowledge.pandastage', saved);
  try {
    const snapshot = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
    const session = { sessionId, projectId: saved.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (atMs: number, revision = snapshot.revision) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'editorial.reveal', session, expectedRevision: revision, sequenceId,
        action: { kind: 'knowledge-at', clueId: clue.id, characterId: IDS.character, occurrenceId: chosen, atMs } },
    }), () => { throw Error('Unexpected preview'); });
    expect(run(1700)).toMatchObject({ ok: true, data: { status: 'recorded', state: 'unaware', revision: snapshot.revision, changed: false } });
    expect(run(2300)).toMatchObject({ ok: true, data: { status: 'recorded', state: 'pretends' } });
    expect(run(1700, snapshot.revision + 1)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { editorProjectStore.clear(); }
});

it('reports a muted dialogue as unresolved rather than relocating it to a repeated occurrence, then flags the marked frame', () => {
  const { model, clue, sequenceId, chosen, first, clipId } = fixture();
  const saved = saveEditorialReveal(model, sequenceId, clue);
  const sequence = saved.editorialSequences![0]!;
  const muted = saveEditorialSequence(saved, { ...sequence, audioMix: { mutedNativeClipIds: [occurrenceId(chosen, [], clipId)] } });
  expect(inspectEditorialReveal(muted, sequenceId, clue.id)).toMatchObject({ earliest: { atMs: 1900, occurrenceId: chosen },
    evidence: [{}, {}, { resolution: { status: 'unresolved' } }] });
  const removed = replaceEditorialOccurrences(saved, sequenceId, sequence.occurrences.filter(row => row.id === first));
  expect(inspectEditorialReveal(removed, sequenceId, clue.id).happens.status).toBe('unresolved');
  expect(inspectEditorialReveal(removed, sequenceId, clue.id).earliest).toBeUndefined();
});

it('uses the shared Agent command, native preview clock, and revision guard', () => {
  const { model, clue, sequenceId } = fixture();
  editorProjectStore.open('reveal.pandastage', model);
  try {
    const sessionId = randomUUID();
    const session = { sessionId, projectId: model.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object, expectedRevision = editorProjectStore.getSnapshot()!.revision) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'editorial.reveal', session, expectedRevision, sequenceId, action },
    }), (project, _shot, mode, geometry) => mode === 'project' && project.activeEditorialSequenceId === sequenceId && geometry?.startTimeMs === 1120);
    const rev = editorProjectStore.getSnapshot()!.revision;
    expect(run({ kind: 'save', clue })).toMatchObject({ ok: true, data: { clueId: clue.id } });
    expect(run({ kind: 'inspect', clueId: clue.id, audition: 'earliest' })).toMatchObject({ ok: true, data: { previewed: true, earliest: { atMs: 1720 } } });
    expect(run({ kind: 'move', clueId: clue.id, audienceTargetMs: 3100 }, rev)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(run({ kind: 'move', clueId: clue.id, audienceTargetMs: 3100 })).toMatchObject({ ok: true, data: { affected: [{ id: clue.reactions[0]!.id }] } });
  } finally { editorProjectStore.clear(); }
});

function standalone(project: Pick<ReturnType<typeof fixture>, 'model' | 'clue' | 'sequenceId'>) {
  const { model, clue, sequenceId } = project;
  const sequence = model.editorialSequences![0]!, id = randomUUID();
  const audioMix = { clips: [{ id, assetId: model.assets.at(-1)!.id, name: '观众专属音效', bus: 'effects' as const,
    startMs: 2100, endMs: 2400, offsetMs: 0, gain: 1 }] };
  const live = saveEditorialSequence(model, { ...sequence, audioMix });
  const at = { kind: 'mix-audio' as const, clipId: id };
  return { id, at, saved: saveEditorialReveal(live, sequenceId, { ...clue, evidence: [...clue.evidence,
    { id: randomUUID(), at, disposition: 'review', note: '观众专属音效' }] }) };
}

it('can move a standalone audience sound one second and refuses shared or unplayable cues', () => {
  const example = fixture(), { clue, sequenceId } = example;
  const { id, at, saved } = standalone(example);
  const moved = moveEditorialRevealSound(saved, sequenceId, clue.id, id, 3100);
  expect(moved.project.shots).toEqual(saved.shots);
  expect(moved.project.editorialSequences![0]!.audioMix?.clips?.[0]).toMatchObject({ startMs: 3100, endMs: 3400 });
  const result = inspectEditorialReveal(moved.project, sequenceId, clue.id);
  expect(result.knowledge[0]).toMatchObject({ audienceOrder: 'audience-later', resolution: { location: { atMs: 2100 } } });
  expect(result.evidence.at(-1)?.resolution).toMatchObject({ location: { atMs: 3100 }, basis: 'scheduled-audio' });
  expect(result.earliest).toMatchObject({ atMs: 1720 }); // independent soundtrack leakage is not silently muted
  const original = inspectEditorialReveal(saved, sequenceId, clue.id).clue;
  const shared = saveEditorialReveal(saved, sequenceId, { ...original, knowledge: [...original.knowledge,
    { kind: 'narrator', at }] });
  expect(() => moveEditorialRevealSound(shared, sequenceId, clue.id, id, 3100)).toThrow('同时是其他事实');
  expect(() => moveEditorialRevealSound(saved, sequenceId, clue.id, id, 4400)).toThrow('超出');
});

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('renders real PCM before and after the located audio leak without shifting the performance', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { buildFormalExportAudioMixPlan } = await import('../../../src/domain/export-audio-mix-plan');
  const { FFmpegAdapter } = await import('../../../src/main/services/FFmpegAdapter');
  const { model, clue, sequenceId } = fixture();
  const saved = saveEditorialReveal(model, sequenceId, clue);
  const later = moveEditorialReveal(saved, sequenceId, clue.id, 3100).project;
  const independent = standalone({ model, clue, sequenceId });
  const actuallyRetimed = moveEditorialRevealSound(independent.saved, sequenceId, clue.id, independent.id, 3100).project;
  const endpoint = inspectEditorialReveal(later, sequenceId, clue.id).earliest!;
  const run = promisify(execFile), folder = await mkdtemp(join(tmpdir(), 'muse-reveal-audition-'));
  try {
    const ffmpeg = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
    const adapter = new FFmpegAdapter({ ffmpegPath: ffmpeg, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    const source = join(folder, 'hand.wav');
    await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=730:duration=4:sample_rate=48000', source]);
    async function audition(project: typeof model, filename: string) {
      const clips = resolveEditorialAudioMix(editorialView(project, sequenceId))!.clips;
      const target = join(folder, filename);
      const plan = buildFormalExportAudioMixPlan(4500, clips.map(clip => ({ clipId: clip.id, sourcePath: source, assetId: clip.assetId, role: clip.role, startMs: clip.startMs,
        endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume, gainEnvelope: clip.gainEnvelope })));
      await adapter.renderObservationSoundtrack(plan, target, new AbortController().signal);
      return (await run(ffmpeg, ['-v', 'error', '-i', target, '-f', 'f32le', '-ac', '1', '-ar', '48000', '-'],
        { encoding: 'buffer', maxBuffer: 1_000_000 })).stdout as Buffer;
    }
    const before = await audition(saved, 'original.wav'), after = await audition(later, 'later.wav');
    const rms = (pcm: Buffer, ms: number) => {
      let sum = 0;
      for (let sample = ms * 48; sample < (ms + 25) * 48; sample++) sum += pcm.readFloatLE(sample * 4) ** 2;
      return Math.sqrt(sum / 1200);
    };
    expect(endpoint.atMs).toBe(1720);
    expect(rms(after, endpoint.atMs - 70)).toBeLessThan(0.001);
    expect(rms(after, endpoint.atMs + 30)).toBeGreaterThan(0.03);
    expect(after).toEqual(before);
    const actualBefore = await audition(independent.saved, 'sound-before.wav'), actualAfter = await audition(actuallyRetimed, 'sound-after.wav');
    expect(rms(actualBefore, 2180)).toBeGreaterThan(0.03);
    expect(rms(actualAfter, 2180)).toBeLessThan(0.001);
    expect(rms(actualAfter, 3180)).toBeGreaterThan(0.03);
    expect(rms(actualBefore, 3180)).toBeLessThan(0.001);
  } finally { await rm(folder, { recursive: true, force: true }); }
}, 30000);

it('moves the actual native visual reveal one second on one occurrence without touching the sister reaction or mix', async () => {
  const { model, clue, sequenceId, chosen, first } = fixture();
  const eventId = randomUUID();
  const evidenceId = randomUUID();
  const propLayer = IDS.layerAsset;
  const staged = ProjectSchema.parse({ ...model, shots: model.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === propLayer ? { ...layer, visible: false } : layer),
    timelineEvents: [...shot.timelineEvents, { id: eventId, layerId: propLayer, type: 'visibility', visible: true, startMs: 1000, endMs: 1000 }],
  })) });
  const saved = saveEditorialReveal(staged, sequenceId, { ...clue,
    evidence: [...clue.evidence, { id: evidenceId, disposition: 'review', note: '独立手部遮挡解除',
      at: { kind: 'driver', occurrenceId: chosen, shotId: IDS.shot, driver: { kind: 'event', id: eventId, edge: 'start' } } }],
  });
  const { evaluateShotAtTime } = await import('../../../src/domain/evaluate-shot-at-time');
  const { mapProjectTime } = await import('../../../src/domain/selectors/projectTime');
  const { editorialClock } = await import('../../../src/domain/selectors/editorialClock');
  const canSee = (project: typeof model, atMs: number) => {
    const view = editorialView(project, sequenceId), position = mapProjectTime(view, atMs);
    if (!position.shot) throw Error('Expected selected occurrence.');
    return evaluateShotAtTime(position.shot, position.shotLocalTimeMs, view).layers.find(row => row.id === propLayer)?.visible;
  };
  const move = (project: typeof model, at: number) => moveEditorialRevealVisual(project, sequenceId, clue.id, evidenceId, at);
  const baseline = move(saved, 1900);
  const later = move(saved, 2900);
  const reopened = await saveAndReopenProject(later.project);
  expect(later.firstGateFrame - baseline.firstGateFrame).toBe(24);
  expect(canSee(saved, baseline.firstGateFrameMs)).toBe(true);
  expect(canSee(reopened, baseline.firstGateFrameMs)).toBe(false);
  expect(canSee(reopened, 2899)).toBe(false);
  expect(canSee(reopened, later.firstGateFrameMs)).toBe(true);
  expect(canSee(reopened, 1100)).toBe(canSee(saved, 1100));
  expect(reopened.shots).toEqual(saved.shots);
  expect(reopened.editorialSequences![0]!.occurrences.find(row => row.id === first)).toEqual(saved.editorialSequences![0]!.occurrences.find(row => row.id === first));
  expect(inspectEditorialReveal(reopened, sequenceId, clue.id).reactions).toEqual(inspectEditorialReveal(saved, sequenceId, clue.id).reactions);
  expect(resolveEditorialAudioMix(editorialView(reopened, sequenceId))).toEqual(resolveEditorialAudioMix(editorialView(saved, sequenceId)));
  expect(editorialClock(editorialView(reopened, sequenceId)).spans[1]?.shot.timelineEvents.find(row => row.id === eventId))
    .toMatchObject({ startMs: 2000 });
  const earlier = move(reopened, 1700);
  expect(canSee(earlier.project, earlier.firstGateFrameMs)).toBe(true);
  expect(canSee(earlier.project, 1699)).toBe(false);
  const shared = saveEditorialReveal(saved, sequenceId, { ...clue, evidence: saved.editorialSequences![0]!.reveals![0]!.evidence,
    knowledge: [...clue.knowledge, { kind: 'narrator', at: saved.editorialSequences![0]!.reveals![0]!.evidence.at(-1)!.at }],
  });
  expect(() => move(shared, 2900)).toThrow('同时是其他事实');
  const reusedId = saved.editorialSequences![0]!.reveals![0]!.evidence.at(-1)!;
  const copiedClue = saveEditorialReveal(saved, sequenceId, { ...clue, id: randomUUID(), name: '保留另一条刻意提前的线索',
    evidence: [{ ...reusedId, disposition: 'intentional-early' }], reactions: [], knowledge: [] });
  const originalClock = editorialView(copiedClue, sequenceId);
  expect(() => move(copiedClue, 2900)).toThrow('同时是其他事实');
  expect(canSee(copiedClue, baseline.firstGateFrameMs)).toBe(true);
  expect(editorialView(copiedClue, sequenceId)).toEqual(originalClock);
  expect(() => move(saved, 900)).toThrow('同一次');
});

it('links a saved original clue and resolves five explicitly marked channels on the chosen repeat, then auditions only that evidence', async () => {
  const { model, clue, sequenceId, clipId, chosen } = fixture();
  const sourceId = randomUUID(), dialogueId = randomUUID(), narrationId = randomUUID(), narrationClip = randomUUID(), soundClip = randomUUID();
  const at = { chapter: '第80章', start: 80, end: 80 };
  const current = ProjectSchema.parse({ ...model, genesisScriptSources: [{ id: sourceId, name: '原著', shots: [], adaptation: {
    workId: randomUUID(), version: 'V1', title: '修表铺', readThrough: at, excerpts: [{ key: 'ledger', at, text: '账本揭晓父亲来修表。' }],
    claims: [{ key: 'fact', kind: 'fact', text: '父亲回来修表', sourceKeys: ['ledger'] }],
    clues: [{ key: 'clue', text: '怀表', claimKeys: ['fact'], occurred: 35, sourceReveal: 80, adaptationRevealMs: 2300,
      knowledge: [{ actor: '妹妹', atMs: 1200, opportunity: '见表' }], cues: [] }], links: [] } }],
    shots: model.shots.map(shot => ({ ...shot, dialogues: [
      { id: dialogueId, text: '你见过这块表吗？', characterId: model.characters[0]!.id, voiceProfileId: model.voiceProfiles[0]!.id,
        audioClipId: clipId, subtitleStyleId: model.subtitleStyles[0]!.id, startMs: 900, endMs: 1200 },
      { id: narrationId, text: '此时她还不知道。', speakerType: 'narrator', audioClipId: narrationClip,
        subtitleStyleId: model.subtitleStyles[0]!.id, startMs: 1200, endMs: 1400, subtitleHidden: true }],
      audioClips: [...shot.audioClips, { ...shot.audioClips[0]!, id: narrationClip, startMs: 1200, endMs: 1400 }, { ...shot.audioClips[0]!, id: soundClip, role: 'sfx' }] })) });
  const pin = { shotId: IDS.shot, occurrenceId: chosen };
  const evidence = [
    { id: randomUUID(), at: { kind: 'frame' as const, ...pin, sourceTimeMs: 700 }, channel: 'picture' as const, note: '特写', disposition: 'intentional-early' as const },
    { id: randomUUID(), at: { kind: 'dialogue' as const, ...pin, dialogueId, channel: 'dialogue' as const }, note: '对白', disposition: 'review' as const },
    { id: randomUUID(), at: { kind: 'dialogue' as const, ...pin, dialogueId: narrationId, channel: 'narration' as const }, note: '旁白', disposition: 'review' as const },
    { id: randomUUID(), at: { kind: 'subtitle' as const, ...pin, dialogueId }, note: '字幕', disposition: 'review' as const },
    { id: randomUUID(), at: { kind: 'audio' as const, ...pin, clipId: soundClip }, channel: 'sound' as const, note: '声响', disposition: 'review' as const },
  ];
  const saved = saveEditorialReveal(current, sequenceId, { ...clue, sourceClue: { sourceId, clueKey: 'clue' }, evidence });
  const reopened = await saveAndReopenProject(saved);
  const report = inspectEditorialReveal(reopened, sequenceId, clue.id);
  expect(report.source).toMatchObject({ sourceId, version: 'V1', clue: { occurred: 35, sourceReveal: 80 }, excerpts: [{ key: 'ledger' }] });
  expect(report.channels.map(row => [row.channel, row.status])).toEqual(['picture','dialogue','narration','subtitle','sound'].map(channel => [channel,'located']));
  expect(report.evidence.map(row => row.resolution.status === 'located' && row.resolution.location.atMs)).toEqual([1600,1720,2020,1800,1800]);
  expect(report.evidence[0]?.finding).toBe('intentional-early');
  const sequence = reopened.editorialSequences![0]!;
  const muted = saveEditorialSequence(reopened, { ...sequence, audioMix: { mutedNativeClipIds: [occurrenceId(chosen, [], narrationClip)] }, subtitleCues: [] });
  expect(inspectEditorialReveal(muted, sequenceId, clue.id).channels.map(row => row.status)).toEqual(['located','located','unknown','unknown','located']);
  editorProjectStore.open('clue.pandastage', reopened);
  try {
    const sessionId = randomUUID(), snapshot = editorProjectStore.getSnapshot()!;
    const session = { sessionId, projectId: reopened.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    let previewStart: number | undefined;
    const reply = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now()+5000,
      command: { name: 'editorial.reveal', session, expectedRevision: snapshot.revision, sequenceId, action: {kind:'inspect',clueId:clue.id,evidenceId:evidence[2]!.id} } }),
      (_candidate,_shot,mode,geometry) => { previewStart = geometry?.startTimeMs; return mode === 'project'; });
    expect(reply).toMatchObject({ok:true,data:{previewed:true}}); expect(previewStart).toBe(2020);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { editorProjectStore.clear(); }
});

it('borrows only the order of two explicitly selected scheduled reveal effects, preserving source and all other target content', async () => {
  const { planEditorialRevealOrder } = await import('../../../src/domain/services/EditorialRevealService');
  const base = buildProject();
  const sourceId = randomUUID(), targetId = randomUUID(), a = randomUUID(), b = randomUUID(), c = randomUUID(), d = randomUUID();
  const ids: string[] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const assetId = randomUUID();
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: assetId, name:'效果', kind:'audio',
    relativePath:'assets/effect.wav', mimeType:'audio/wav', durationMs:4000 }], shots: base.shots.map(shot => ({...shot, durationMs:4000,
      camera:{mode:'manual',keys:[{timeMs:0,centerX:500,centerY:300,zoom:1.6,rotationDeg:0,interpolationToNext:'linear'}]},
      audioClips:[{id:randomUUID(),assetId,name:'原戏独立录音',role:'sfx',startMs:3200,endMs:3400,offsetMs:0,volume:0.8}]})) });
  const makeSequence = (id:string, name:string, clues:string[], clips:string[], times:number[]) => {
    const occurrence = randomUUID();
    project = saveEditorialSequence(project,{id,name,occurrences:[{id:occurrence,shotId:IDS.shot,sourceInMs:0,sourceOutMs:4000}],
      audioMix:{clips:clips.map((clipId,i)=>({id:clipId,assetId,name:'效果 '+i,bus:'effects' as const,
        startMs:times[i]!,endMs:times[i]!+200,offsetMs:i*50,gain:1}))}});
    for (const [i,clueId] of clues.entries()) project = saveEditorialReveal(project,id,{id:clueId,name:'线索 '+i,
      happens:{kind:'frame',shotId:IDS.shot,occurrenceId:occurrence,sourceTimeMs:100},audienceTargetMs:times[i]!,
      evidence:[{id:randomUUID(),at:{kind:'mix-audio',clipId:clips[i]!},channel:'sound',disposition:'review',note:'独立音效'}],
      knowledge:[],reactions:[]});
  };
  makeSequence(sourceId,'旧版',[a,b],ids.slice(0,2),[500,1000]);
  makeSequence(targetId,'新戏',[c,d],ids.slice(2),[2500,1500]);
  const input={sourceSequenceId:sourceId,mappings:[{sourceClueId:a,targetClueId:c},{sourceClueId:b,targetClueId:d}] as const};
  const original=project;
  const trial=planEditorialRevealOrder(project,targetId,input);
  expect(trial.changed).toBe(true);
  expect(trial.rows.map(row=>[row.sourceTimeMs,row.beforeMs,row.afterMs])).toEqual([[500,2500,1500],[1000,1500,2500]]);
  expect(trial.project.shots).toEqual(project.shots);
  const untouched = (value: typeof project) => resolveEditorialAudioMix(editorialView(value,targetId))!.clips.filter(row=>!ids.slice(2).includes(row.id));
  expect(untouched(trial.project)).toEqual(untouched(project));
  expect(untouched(project)).toHaveLength(1);

  expect(trial.project.editorialSequences!.find(row=>row.id===sourceId)).toEqual(project.editorialSequences!.find(row=>row.id===sourceId));
  expect(project).toBe(original);
  const reopened=await saveAndReopenProject(trial.project);
  const target=reopened.editorialSequences!.find(row=>row.id===targetId)!;
  expect(target.audioMix?.clips?.map(row=>[row.id,row.startMs,row.endMs,row.offsetMs])).toEqual([
    [ids[2],1500,1700,0],[ids[3],2500,2700,50]]);
  expect(inspectEditorialReveal(reopened,targetId,c).target?.atMs).toBe(1500);
  expect(inspectEditorialReveal(reopened,targetId,d).target?.atMs).toBe(2500);
  expect(planEditorialRevealOrder(reopened,targetId,input).changed).toBe(false);
  const targetBefore = project.editorialSequences!.find(row=>row.id===targetId)!;
  const collision = saveEditorialSequence(project,{...targetBefore,audioMix:{...targetBefore.audioMix,clips:[
    ...targetBefore.audioMix!.clips!,{id:randomUUID(),assetId,name:'其他效果',bus:'effects',startMs:1550,endMs:1600,offsetMs:0,gain:1}]}});
  expect(()=>planEditorialRevealOrder(collision,targetId,input)).toThrow('重叠');
  const shared = saveEditorialReveal(project,targetId,{...targetBefore.reveals![0]!,knowledge:[{kind:'narrator',
    at:{kind:'mix-audio',clipId:ids[2]!}}]});
  expect(()=>planEditorialRevealOrder(shared,targetId,input)).toThrow('同时是其他事实');
  editorProjectStore.open('reveal-order.pandastage',project);
  try {
    const snapshot=editorProjectStore.getSnapshot()!;
    const sessionId=randomUUID(),session={sessionId,projectId:project.id,instanceId:editorProjectStore.getProjectInstanceId()!};
    const run=(action:object,expectedRevision=editorProjectStore.getSnapshot()!.revision)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId,requestId:randomUUID(),appVersion:'test',deadlineMs:Date.now()+5000,
      command:{name:'editorial.reveal',session,expectedRevision,sequenceId:targetId,action}
    }), (draft,_shot,mode,geometry)=>mode==='project' && draft.activeEditorialSequenceId===targetId && geometry?.startTimeMs===900);
    expect(run({kind:'order-plan',selection:input,previewInEditor:true})).toMatchObject({ok:true,data:{previewed:true,planDigest:trial.planDigest,rows:trial.rows}});
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(run({kind:'order-apply',selection:input,expectedPlanDigest:'f'.repeat(64)})).toMatchObject({ok:false});
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(run({kind:'order-apply',selection:input,expectedPlanDigest:trial.planDigest},snapshot.revision+1)).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(run({kind:'order-apply',selection:input,expectedPlanDigest:trial.planDigest})).toMatchObject({ok:true});
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences!.find(row=>row.id===targetId)).toEqual(target);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
  } finally {editorProjectStore.clear();}

});
