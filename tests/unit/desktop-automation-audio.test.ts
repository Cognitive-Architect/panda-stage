import { afterEach, expect, it } from 'vitest';
import { DialogueService, evaluateShotAtTime, LayerService, ProjectSchema, projectShotDialogueVisual, ShotService, type Project } from '../../src/domain';
import { occurrenceId } from '../../src/domain/composition-audio-occurrences';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { editShotTake, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { resolveEditorialAudioMix } from '../../src/domain/selectors/editorialMix';
import { applyDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { inspectSrt } from '../../src/domain/services/EditorialPresentationService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { inspectAudioOnset } from '../../src/renderer/shell/desktopAutomationAudioOnset';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { resolveActiveSubtitleCaptions } from '../../src/shared/preview/dialogue-subtitle';
import { buildProject, IDS } from './domain/testProject';

const sessionId = '14100000-0000-4000-8000-000000000001';
const requestId = '14100000-0000-4000-8000-000000000002';
const assetId = '14100000-0000-4000-8000-000000000003';

function run(command: unknown) {
  return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  }), () => false);
}

function fixture() {
  const project = buildProject();
  return ProjectSchema.parse({ ...project, assets: [...project.assets, {
    id: assetId, name: '现有声音', kind: 'audio', relativePath: 'assets/audio.wav',
    mimeType: 'audio/wav', durationMs: 2000, metadata: { status: 'ready', warnings: [] },
  }] });
}

function open(project: Project, shotId: string) {
  editorProjectStore.open('C:/tmp/cli-audio.pandastage', project);
  shotStore.select(project.shots.some(shot => shot.id === IDS.shot) ? IDS.shot : shotId);
  const current = run({ name: 'state' });
  if (!current.ok) throw new Error(current.message);
  return (command: Record<string, unknown>) => run({
    session: current.data.session, shotId, expectedRevision: editorProjectStore.getSnapshot()!.revision, ...command,
  });
}

afterEach(() => { editorProjectStore.clear(); });

it('moves applause and a turn together in one undo, with a common limit and untouched music', () => {
  const base = fixture();
  const clap = { id: crypto.randomUUID(), assetId, name: '掌声', role: 'sfx', volume: 0.7,
    startMs: 1375, endMs: 2375, offsetMs: 125 };
  const music = { ...clap, id: crypto.randomUUID(), name: '音乐', role: 'bgm', startMs: 1500, endMs: 3000 };
  const voice = { ...clap, id: crypto.randomUUID(), name: '主角', role: 'dialogue' };
  const scene = ProjectSchema.parse({ ...base, shots: [{ ...base.shots[0], audioClips: [clap, music, voice] }] });
  const edit = open(scene, IDS.shot);
  expect(edit({ name: 'layer.keyframe', layerId: IDS.layerAsset, edit: {
    kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 17 },
  } }).ok).toBe(true);
  const before = editorProjectStore.getSnapshot()!;
  const selection = { deltaMs: 500, audioClipIds: [clap.id],
    layerMotionSpans: [{ id: 'turn', layerId: IDS.layerAsset, startMs: 125, endMs: 250, keyTimesMs: [125] }] };
  const plan = { ...selection, name: 'timeline.shift.plan' };
  expect(edit(plan)).toMatchObject({ ok: true, data: { deltaMs: 500, deltaFrames: 12, changedCount: 2,
    audioMoves: [{ clipId: clap.id, role: 'sfx', fromStartMs: 1375, toStartMs: 1875, toEndMs: 2875 }] } });
  expect(edit({ ...plan, deltaMs: 1000, boundaryMode: 'clamp' })).toMatchObject({ ok: true, data: {
    deltaMs: 625, deltaFrames: 15, clamped: true, audioMoves: [{ toEndMs: 3000 }] } });
  expect(edit({ ...plan, deltaMs: 1000 }).ok).toBe(false);
  for (const id of [voice.id, crypto.randomUUID()]) {
    expect(edit({ ...selection, name: 'timeline.shift.apply', audioClipIds: [id] }).ok).toBe(false);
  }
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(edit({ ...selection, name: 'timeline.shift.apply' })).toMatchObject({ ok: true, data: { changed: true } });
  const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot.audioClips).toEqual([{ ...before.project.shots[0]!.audioClips[0], startMs: 1875, endMs: 2875 },
    ...before.project.shots[0]!.audioClips.slice(1)]);
  expect(shot.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.keys)
    .toContainEqual(expect.objectContaining({ timeMs: 625, value: 17 }));
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
});

it('maps the first audible sample after a source trim without editing the clip or following a later pause', async () => {
  const base = fixture();
  const clip = { id: crypto.randomUUID(), assetId, name: '摔', role: 'sfx', volume: 1,
    startMs: 430, endMs: 1430, offsetMs: 350 };
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map(asset =>
    asset.id === assetId ? { ...asset, sha256: 'a'.repeat(64) } : asset),
    shots: base.shots.map(shot => ({ ...shot, audioClips: [...shot.audioClips, clip] })) });
  open(project, IDS.shot);
  const before = editorProjectStore.getSnapshot()!;
  const state = run({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const request = DesktopAutomationRendererRequestSchema.parse({ requestId, sessionId, appVersion: '0.1.0',
    deadlineMs: Date.now() + 5000, command: { name: 'audio.onset', session: state.data.session,
      expectedRevision: before.revision, shotId: IDS.shot, clipId: clip.id } });
  if (request.command.name !== 'audio.onset') throw new Error('unexpected command');
  const command = request.command;
  const check = (pauses: [number, number][], allowed = true) => inspectAudioOnset(request, command,
    { analyzeDialogueSilence: async () => pauses }, () => allowed);
  await expect(check([[0, 600], [800, 970]])).resolves.toMatchObject({
    ok: true, data: { sourceTimeMs: 600, shotTimeMs: 680, leadingSilenceMs: 250 },
  });
  await expect(check([[0, 340], [800, 970]])).resolves.toMatchObject({ ok: true, data: { shotTimeMs: 430 } });
  await expect(check([[0, 1600]])).resolves.toMatchObject({ ok: false, code: 'UNAVAILABLE' });
  await expect(check([], false)).resolves.toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('places, moves, trims and adjusts the native standalone clip in the addressed Shot, with real Undo/Redo', () => {
  const project = new ShotService().create(fixture(), { name: '目标', durationMs: 3000 });
  const target = project.shots.at(-1)!;
  const command = open(project, target.id);
  const start = editorProjectStore.getSnapshot()!;
  const placed = command({ name: 'audio.place', assetId, role: 'bgm', startMs: 1100, endMs: 5000, offsetMs: 300, title: '背景音乐' });
  if (!placed.ok) throw new Error(placed.message);
  const clipId = placed.data.clipId;
  expect(placed.data).toMatchObject({ changed: true, dirty: true, revision: start.revision + 1, shotId: target.id, clipId,
    assetId, role: 'bgm', title: '背景音乐', startMs: 1100, endMs: 2800, offsetMs: 300, volume: 1 });
  const update = (edit: Record<string, unknown>) => command({ name: 'audio.edit', clipId, edit });
  const afterPlacement = editorProjectStore.getSnapshot();

  expect(command({ name: 'audio.edit', clipId, expectedRevision: start.revision, edit: { kind: 'volume', volume: 0.3 } }))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(afterPlacement);
  expect(update({ kind: 'trim-start', startMs: 1500 })).toMatchObject({ ok: true, data: { startMs: 1500, endMs: 2800, offsetMs: 700 } });
  expect(update({ kind: 'trim-end', endMs: 2600 })).toMatchObject({ ok: true, data: { startMs: 1500, endMs: 2600, offsetMs: 700 } });
  expect(update({ kind: 'move', startMs: 2800 })).toMatchObject({ ok: true, data: { startMs: 1900, endMs: 3000, offsetMs: 700 } });
  expect(update({ kind: 'volume', volume: 1.5 })).toMatchObject({ ok: true, data: { clipId, volume: 1.5 } });
  expect(update({ kind: 'volume', volume: 1.5 })).toMatchObject({ ok: true, data: { changed: false, revision: start.revision + 5 } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(5);
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(project.shots[0]);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots.at(-1)!.audioClips[0]!.volume).toBe(1);
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots.at(-1)!.audioClips[0]).toMatchObject({ id: clipId, volume: 1.5 });
  const operations = [{ clipId, edit: { kind: 'move', startMs: 2900 } }];
  expect(command({ name: 'audio.batch.plan', operations })).toMatchObject({ ok: true, data: { clampedCount: 1 } });
  expect(command({ name: 'audio.batch.apply', operations })).toMatchObject({ ok: false });
  expect(update({ kind: 'rename', title: '夜风' })).toMatchObject({ ok: true, data: { title: '夜风' } });
  expect(update({ kind: 'reset-trim' })).toMatchObject({ ok: true, data: { offsetMs: 0, startMs: 1200, volume: 1.5 } });
});

it('cannot mutate dialogue-bound audio, use pending-deletion or invalid assets, or bypass the editor lock', () => {
  const service = new DialogueService();
  let project = service.create(fixture(), { shotId: IDS.shot, speakerType: 'narrator', pointTimeMs: 200, text: '配音' });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  project = service.setTiming(project, { shotId: IDS.shot, dialogueId, startMs: 200, endMs: 950 });
  project = service.bindAudio(project, { shotId: IDS.shot, dialogueId, assetId });
  const clipId = project.shots[0]!.dialogues[0]!.audioClipId;
  expect(clipId).toBeTruthy();
  const command = open(project, IDS.shot);
  const before = editorProjectStore.getSnapshot()!;
  for (const edit of [{ kind: 'move', startMs: 300 }, { kind: 'trim-start', startMs: 300 },
    { kind: 'trim-end', endMs: 900 }, { kind: 'volume', volume: 1.5 },
    { kind: 'duplicate' }, { kind: 'split', atMs: 600 }, { kind: 'remove' }]) {
    expect(command({ name: 'audio.edit', clipId, edit })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  }
  expect(command({ name: 'audio.place', assetId: IDS.assetBg, role: 'sfx', startMs: 300 })).toMatchObject({ ok: false });
  const finishDelete = editorProjectStore.beginAssetDelete(assetId);
  try {
    expect(command({ name: 'audio.place', assetId, role: 'sfx', startMs: 300 })).toMatchObject({ ok: false });
  } finally { finishDelete(); }
  const lease = editorProjectStore.acquireProjectOperationLease({
    projectId: project.id, projectRoot: before.projectRoot, revision: before.revision,
    openInstanceId: editorProjectStore.getProjectInstanceId()!,
  });
  try {
    expect(command({ name: 'audio.place', assetId, role: 'sfx', startMs: 300 })).toMatchObject({ ok: false });
  } finally { editorProjectStore.releaseProjectOperationLease(lease); }
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('creates formal untimed narrator and Character lines without generating voice audio', () => {
  const command = open(fixture(), IDS.shot);
  const narrator = command({ name: 'dialogue.create', speaker: { kind: 'narrator' }, text: '旁白', pointTimeMs: 511 });
  if (!narrator.ok) throw new Error(narrator.message);
  expect(narrator.data).toMatchObject({ speakerType: 'narrator', characterId: null, startMs: 511, endMs: 511 });
  const line = command({ name: 'dialogue.create', speaker: { kind: 'character', characterId: IDS.character }, text: '对白', pointTimeMs: 1400 });
  if (!line.ok) throw new Error(line.message);
  expect(line.data).toMatchObject({ speakerType: 'character', characterId: IDS.character, startMs: 1400, endMs: 1400 });
  const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot.dialogues).toMatchObject([
    { id: narrator.data.dialogueId, text: '旁白', speakerType: 'narrator' },
    { id: line.data.dialogueId, text: '对白', characterId: IDS.character, voiceProfileId: IDS.voiceProfile },
  ]);
  expect(shot.audioClips).toEqual([]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
});

it('prepares and binds existing recordings with the formal Dialogue service, keeping each edit atomic', () => {
  const original = new ShotService().create(fixture(), { name: '目标', durationMs: 3000 });
  const shotId = original.shots.at(-1)!.id;
  const command = open(original, shotId);
  const created = command({ name: 'dialogue.create', speaker: { kind: 'narrator' }, text: '原声', pointTimeMs: 500 });
  if (!created.ok) throw new Error(created.message);
  const dialogueId = created.data.dialogueId;
  const edit = (operation: Record<string, unknown>) => command({ name: 'dialogue.edit', dialogueId, edit: operation });
  const shot = () => editorProjectStore.getSnapshot()!.project.shots.at(-1)!;
  const prepare = { kind: 'voice.prepare', source: { assetId, sourceStartMs: 200, sourceEndMs: 1000 } };
  expect(edit(prepare)).toMatchObject({ ok: true, data: {
    changed: true, audioClipId: null, preparedAudio: { assetId, sourceStartMs: 200, sourceEndMs: 1000 },
  } });
  expect(edit(prepare)).toMatchObject({ ok: true, data: { changed: false } });
  expect(shot().audioClips).toHaveLength(0);
  expect(edit({ kind: 'voice.bind', source: { assetId } })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });

  const staged = editorProjectStore.getSnapshot();
  const finishDelete = editorProjectStore.beginAssetDelete(assetId);
  try {
    expect(edit({ kind: 'arrange', startMs: 500 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  } finally { finishDelete(); }
  expect(editorProjectStore.getSnapshot()).toBe(staged);
  const placed = edit({ kind: 'arrange', startMs: 500 });
  if (!placed.ok) throw new Error(placed.message);
  const clipId = placed.data.audioClipId;
  expect(placed).toMatchObject({ ok: true, data: {
    audioDurationMode: 'auto', preparedAudio: null, startMs: 500, endMs: 1300,
    voice: { clipId, assetId, role: 'dialogue', startMs: 500, endMs: 1300, offsetMs: 200 },
  } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
  expect(editorProjectStore.undo()).toBe(true);
  expect(shot().audioClips).toHaveLength(0);
  expect(shot().dialogues[0]?.preparedAudio).toEqual(prepare.source);
  expect(editorProjectStore.redo()).toBe(true);
  expect(shot().audioClips[0]?.id).toBe(clipId);

  const beforeBadRange = editorProjectStore.getSnapshot();
  expect(edit({ kind: 'voice.edit', startMs: 2900, sourceStartMs: 100, sourceEndMs: 600 }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(beforeBadRange);
  expect(edit({ kind: 'voice.edit', startMs: 900, sourceStartMs: 100, sourceEndMs: 600 }))
    .toMatchObject({ ok: true, data: { audioClipId: clipId, startMs: 900, endMs: 1400, voice: { offsetMs: 100 } } });
  expect(edit({ kind: 'voice.fit' })).toMatchObject({ ok: true, data: { changed: false } });
  expect(edit({ kind: 'voice.unbind' })).toMatchObject({ ok: true, data: { audioClipId: null, voice: null } });
  expect(shot().audioClips).toHaveLength(0);
  const direct = edit({ kind: 'voice.bind', source: { assetId, sourceStartMs: 400, sourceEndMs: 1800 } });
  expect(direct).toMatchObject({ ok: true, data: { startMs: 900, endMs: 2300, voice: { assetId, offsetMs: 400 } } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(6);
  expect(edit({ kind: 'remove' })).toMatchObject({ ok: true, data: { shotId, dialogueId, removed: true } });
  expect(shot().dialogues).toHaveLength(0);
  expect(shot().audioClips).toHaveLength(0);
  expect(editorProjectStore.getSnapshot()!.project.assets.some(asset => asset.id === assetId)).toBe(true);
  expect(editorProjectStore.undo()).toBe(true);
  expect(shot().dialogues).toHaveLength(1);
  expect(shot().audioClips).toHaveLength(1);
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(original.shots[0]);
});

it('sets an admitted speaker instance and native subtitle overrides independently of the voice', () => {
  const command = open(fixture(), IDS.shot);
  const created = command({ name: 'dialogue.create', pointTimeMs: 300, text: '排练', speaker: { kind: 'narrator' } });
  if (!created.ok) throw new Error(created.message);
  const dialogueId = created.data.dialogueId;
  const edit = (operation: Record<string, unknown>) => command({ name: 'dialogue.edit', dialogueId, edit: operation });
  expect(edit({ kind: 'speaker', speaker: { kind: 'character', characterId: IDS.character, layerId: IDS.layerChar } }))
    .toMatchObject({ ok: true, data: { speakerType: 'character', characterId: IDS.character, speakerLayerId: IDS.layerChar } });
  expect(edit({ kind: 'speaker', speaker: { kind: 'character', characterId: IDS.character, layerId: IDS.layerAsset } }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(edit({ kind: 'subtitle', hidden: true, style: 'inherit', anchorY: 0.7,
    localStyle: { fontSize: 44 }, window: { startMs: 350, endMs: 950 } }))
    .toMatchObject({ ok: true, data: { voice: null, subtitle: { hidden: true, inheritsStyle: true, anchorY: 0.7,
      localStyle: { fontSize: 44 }, window: { startMs: 350, endMs: 950 } } } });
  const before = editorProjectStore.getSnapshot()!;
  expect(edit({ kind: 'subtitle', window: { startMs: 1000, endMs: 800 } })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(edit({ kind: 'subtitle', hidden: false, style: before.project.shots[0]!.defaultSubtitleStyleId, anchorY: null,
    localStyle: null, window: null })).toMatchObject({ ok: true, data: {
    subtitle: { hidden: false, inheritsStyle: false, anchorY: null, localStyle: null, window: null },
  } });
  expect(edit({ kind: 'speaker', speaker: { kind: 'narrator' } })).toMatchObject({ ok: true, data: {
    speakerType: 'narrator', characterId: null, speakerLayerId: null,
  } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(5);
});

it('writes manual mouth cues on the native frame grid and refuses incompatible or locked targets', () => {
  const base = fixture();
  const project = ProjectSchema.parse({ ...base, characters: base.characters.map(character =>
    character.id === IDS.character ? { ...character, mouthOpenAssetId: IDS.assetChar } : character) });
  const command = open(project, IDS.shot);
  const mouth = (edit: Record<string, unknown>, layerId: string = IDS.layerChar) => command({ name: 'mouth.cue', layerId, edit });
  expect(mouth({ kind: 'set', timeMs: 515, state: 'open' }, IDS.layerAsset)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  const first = mouth({ kind: 'set', timeMs: 515, state: 'open' });
  if (!first.ok) throw new Error(first.message);
  const eventId = first.data.eventId;
  expect(first).toMatchObject({ ok: true, data: { eventId, changed: true, timeMs: 500, state: 'open' } });
  expect(mouth({ kind: 'set', timeMs: 515, state: 'open' })).toMatchObject({ ok: true, data: { eventId, changed: false } });
  expect(mouth({ kind: 'set', timeMs: 700, state: 'open' })).toMatchObject({ ok: true, data: { eventId: null, changed: false } });
  expect(mouth({ kind: 'set', timeMs: 515, state: 'rest' })).toMatchObject({ ok: true, data: { eventId, changed: true, state: 'rest' } });
  const events = () => editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents;
  expect(events()).toMatchObject([{ id: eventId, type: 'mouth-cue', layerId: IDS.layerChar, startMs: 500, endMs: 500, state: 'rest' }]);
  expect(mouth({ kind: 'remove', eventId })).toMatchObject({ ok: true, data: { removed: true } });
  expect(events()).toEqual([]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
  expect(editorProjectStore.undo()).toBe(true);
  expect(events()[0]?.id).toBe(eventId);

  const locked = new LayerService().setLocked(project, IDS.shot, IDS.layerChar, true);
  const lockedCommand = open(locked, IDS.shot);
  expect(lockedCommand({ name: 'mouth.cue', layerId: IDS.layerChar, edit: { kind: 'set', timeMs: 100, state: 'open' } }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('duplicates, splits and removes only standalone sound with native source offsets', () => {
  const command = open(fixture(), IDS.shot);
  const placed = command({ name: 'audio.place', assetId, role: 'sfx', startMs: 100, endMs: 900, offsetMs: 200 });
  if (!placed.ok) throw new Error(placed.message);
  const clipId = placed.data.clipId;
  const edit = (operation: Record<string, unknown>, id = clipId) => command({ name: 'audio.edit', clipId: id, edit: operation });
  const beforePending = editorProjectStore.getSnapshot();
  const finishDelete = editorProjectStore.beginAssetDelete(assetId);
  try {
    expect(edit({ kind: 'split', atMs: 450 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(edit({ kind: 'duplicate' })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  } finally { finishDelete(); }
  expect(editorProjectStore.getSnapshot()).toBe(beforePending);
  const split = edit({ kind: 'split', atMs: 450 });
  if (!split.ok) throw new Error(split.message);
  expect(split).toMatchObject({ ok: true, data: {
    left: { clipId, startMs: 100, endMs: 450, offsetMs: 200 },
    right: { clipId: expect.any(String), startMs: 450, endMs: 900, offsetMs: 550 },
  } });
  const copy = edit({ kind: 'duplicate', startMs: 1000 });
  if (!copy.ok) throw new Error(copy.message);
  expect(copy).toMatchObject({ ok: true, data: { originalClipId: clipId, startMs: 1000, endMs: 1350, offsetMs: 200 } });
  expect(edit({ kind: 'remove' }, copy.data.clipId)).toMatchObject({ ok: true, data: { removed: true } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips).toHaveLength(2);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
});

it('plans an exact mixed BGM/SFX batch and applies all approved clip changes with one Undo', () => {
  const command = open(fixture(), IDS.shot);
  const music = command({ name: 'audio.place', assetId, role: 'bgm', startMs: 20, endMs: 800 });
  const sound = command({ name: 'audio.place', assetId, role: 'sfx', startMs: 500, endMs: 900, offsetMs: 300 });
  if (!music.ok || !sound.ok) throw new Error('Could not place the sound fixtures.');
  const original = editorProjectStore.getSnapshot()!;
  const operations = [
    { clipId: music.data.clipId, edit: { kind: 'volume', volume: 0.35 } },
    { clipId: sound.data.clipId, edit: { kind: 'trim-end', endMs: 3000 } },
  ];
  expect(command({ name: 'audio.batch.plan', operations })).toMatchObject({ ok: true, data: {
    changedCount: 2, clampedCount: 1, clips: [
      { before: { volume: 1 }, after: { volume: 0.35 }, clamped: false },
      { before: { endMs: 900 }, after: { endMs: 2200, offsetMs: 300 }, clamped: true },
    ],
  } });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(command({ name: 'audio.batch.apply', operations })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(command({ name: 'audio.batch.apply', allowClamped: true, operations: [
    operations[0], { ...operations[1], clipId: IDS.layerChar },
  ] })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(command({ name: 'audio.batch.apply', operations, allowClamped: true })).toMatchObject({ ok: true, data: {
    changed: true, revision: original.revision + 1, changedCount: 2,
  } });
  expect(command({ name: 'audio.batch.apply', operations, allowClamped: true, expectedRevision: original.revision }))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(original.project);
});

it('replaces only compatible standalone audio sources without losing the clip trim or touching bound dialogue', () => {
  const bound = new DialogueService();
  const short = '14100000-0000-4000-8000-000000000051';
  const usable = '14100000-0000-4000-8000-000000000052';
  const base = fixture();
  const template = base.assets.find(asset => asset.id === assetId)!;
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets,
    { ...template, id: short, name: '短样本', relativePath: 'assets/short.wav', durationMs: 600 },
    { ...template, id: usable, name: '新配乐', relativePath: 'assets/long.wav', durationMs: 1750 },
  ] });
  project = bound.create(project, { shotId: IDS.shot, speakerType: 'narrator', pointTimeMs: 200, text: '原声' });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  project = bound.setTiming(project, { shotId: IDS.shot, dialogueId, startMs: 200, endMs: 950 });
  project = bound.bindAudio(project, { shotId: IDS.shot, dialogueId, assetId });
  const command = open(project, IDS.shot);
  const bgm = command({ name: 'audio.place', assetId, role: 'bgm', startMs: 400, endMs: 1450, offsetMs: 300, volume: 0.5 });
  if (!bgm.ok) throw new Error(bgm.message);
  const before = editorProjectStore.getSnapshot()!;
  const clip = { kind: 'audio-clip', shotId: IDS.shot, clipId: bgm.data.clipId };
  const state = run({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  const request = (name: 'plan' | 'apply', replacementAssetId: string, scope: object = { kind: 'selected', targets: [clip] }) =>
    run({ name: `asset.replacement.${name}`, sourceAssetId: assetId, replacementAssetId, scope,
      session: state.data.session, expectedRevision: editorProjectStore.getSnapshot()!.revision });
  expect(request('plan', short)).toMatchObject({ ok: true, data: { canApply: false, targets: [
    { target: clip, state: 'blocked', note: expect.stringContaining('source range') },
  ] } });
  expect(request('apply', short)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(request('plan', short, { kind: 'project' })).toMatchObject({ ok: true, data: { canApply: false,
    remainingReferences: expect.arrayContaining([expect.objectContaining({ kind: 'dialogue-audio' })]),
  } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(request('apply', usable)).toMatchObject({ ok: true, data: { changed: true } });
  const after = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(after.audioClips.find(item => item.id === bgm.data.clipId)).toMatchObject({
    assetId: usable, startMs: 400, endMs: 1450, offsetMs: 300, volume: 0.5,
  });
  expect(after.dialogues).toEqual(before.project.shots[0]!.dialogues);
  const voice = after.audioClips.find(item => item.id === after.dialogues[0]!.audioClipId);
  expect(voice?.assetId).toBe(assetId);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
  expect(request('plan', usable, { kind: 'project' })).toMatchObject({ ok: true, data: {
    canApply: true, remainingReferenceCount: 0, requestedTargets: 2,
  } });
  expect(request('apply', usable, { kind: 'project' })).toMatchObject({ ok: true, data: { changed: true } });
  const replaced = editorProjectStore.getSnapshot()!.project;
  expect(replaced.assets).toEqual(before.project.assets);
  expect(replaced.shots[0]!.dialogues).toEqual(before.project.shots[0]!.dialogues);
  expect(replaced.shots[0]!.audioClips).toEqual(before.project.shots[0]!.audioClips.map(item => ({ ...item, assetId: usable })));
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
});

it('schedules numbered recordings and silent drafts in the requested shot with a shared undo', () => {
  const project = new ShotService().create(fixture(), { name: 'Target', durationMs: 5000 });
  const asset = project.assets.find(item => item.id === assetId)!;
  asset.name = '1_Narrator';
  asset.relativePath = 'assets/1_Narrator.wav';
  const command = open(project, project.shots.at(-1)!.id);
  const before = editorProjectStore.getSnapshot()!;
  const params = { startMs: 100, gapMs: 200, rows: [
    { ordinal: 1, speakerType: 'narrator', speakerName: 'Narrator', text: 'First' },
    { ordinal: 2, speakerType: 'narrator', speakerName: 'Narrator', text: 'Last', manualAudioAssetId: null, durationMs: 900 },
  ] };
  expect(command({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
    canApply: true, matches: [{ audioAssetId: assetId }, { audioAssetId: null }], plan: { endMs: 3200 },
  } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: true, data: {
    audioClipIds: [expect.any(String), null], dialogueIds: [expect.any(String), expect.any(String)],
  } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
});

it('places episode voice by exact milliseconds, preserves repeat identity and reports a one-ms source tail', () => {
  const service = new ShotService();
  const first = service.setDuration(fixture(), IDS.shot, 9125);
  const project = service.create(first, { name: 'Second scene', durationMs: 3000 });
  const target = project.shots.at(-1)!;
  const command = open(project, target.id);
  const before = editorProjectStore.getSnapshot()!;
  const rows = [
    { ordinal: 3, speakerType: 'narrator', speakerName: 'Narrator', text: 'Same line',
      episodeRange: { startMs: 9125, endMs: 9625 }, manualAudioAssetId: assetId, sourceStartMs: 0, sourceEndMs: 500 },
    { ordinal: 8, speakerType: 'narrator', speakerName: 'Narrator', text: 'Same line',
      episodeRange: { startMs: 10500, endMs: 11001 }, manualAudioAssetId: assetId, sourceStartMs: 1500, sourceEndMs: 2001 },
  ];
  const args = { startMs: 9125, rows };
  expect(command({ name: 'dialogue.schedule.plan', ...args, startMs: 9128 })).toMatchObject({ ok: false });
  expect(command({ name: 'dialogue.schedule.plan', ...args })).toMatchObject({ ok: true, data: {
    canApply: true,
    matches: [{ ordinal: 3, episodeRange: rows[0]!.episodeRange }, { ordinal: 8, sourceStartMs: 1500, sourceEndMs: 2000, sourceTailTrimmedMs: 1 }],
    plan: { rows: [{ startMs: 0, endMs: 500, audioEndMs: 500 }, { startMs: 1375, endMs: 1876, audioEndMs: 1875 }] },
  } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ name: 'dialogue.schedule.apply', ...args })).toMatchObject({ ok: true, data: { changed: true } });
  const after = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  expect(after.shots[0]).toEqual(project.shots[0]);
  const reloaded = after.shots[1]!;
  expect(new Set(reloaded.dialogues.map(row => row.id)).size).toBe(2);
  expect(reloaded.dialogues.map(row => [row.text, row.startMs, row.endMs])).toEqual([
    ['Same line', 0, 500], ['Same line', 1375, 1876],
  ]);
  expect(reloaded.audioClips.map(row => [row.assetId, row.startMs, row.endMs, row.offsetMs])).toEqual([
    [assetId, 0, 500, 0], [assetId, 1375, 1875, 1500],
  ]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);

  expect(command({ name: 'dialogue.schedule.apply', ...args, rows: [rows[0],
    { ...rows[1], episodeRange: { startMs: 9500, endMs: 10001 } }] })).toMatchObject({ ok: false });
  expect(command({ name: 'dialogue.schedule.apply', ...args, rows: [
    { ...rows[0], episodeRange: { startMs: 9124, endMs: 9625 } }] })).toMatchObject({ ok: false });
  expect(command({ name: 'dialogue.schedule.plan', ...args, rows: [
    { ...rows[1], episodeRange: { startMs: 10500, endMs: 10990 } }] })).toMatchObject({ ok: true, data: {
      canApply: false, matches: [{ issue: 'SOURCE_RANGE_CONFLICT' }],
    } });
  expect(command({ name: 'dialogue.schedule.plan', ...args, rows: [
    { ...rows[1], sourceEndMs: 2002 }] })).toMatchObject({ ok: true, data: {
      canApply: false, matches: [{ issue: 'SOURCE_RANGE_INVALID' }],
    } });
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);

  const tailProject = new DialogueService().createManyTimed(project, { shotId: target.id, lines: [{
    speakerType: 'narrator', text: '字幕先结束，配音仍在播', startMs: 0, endMs: 100,
    durationMode: 'manual', audioAssetId: assetId, offsetMs: 0, audioEndMs: 400,
  }] }).project;
  const tailCommand = open(tailProject, target.id);
  const tailRow = { ...rows[0], episodeRange: { startMs: 9325, endMs: 9525 }, sourceEndMs: 200 };
  const guarded = { name: 'dialogue.schedule.plan', startMs: 9125, rows: [tailRow] };
  expect(tailCommand(guarded)).toMatchObject({ ok: true, data: {
    canApply: false, plan: { blockers: [{ code: 'DIALOGUE_OVERLAP', conflictRangeMs: { startMs: 0, endMs: 400 } }] },
  } });
  expect(tailCommand({ ...guarded, overlap: true })).toMatchObject({ ok: true, data: { canApply: true } });
  const legacyRow = { ordinal: 3, speakerType: 'narrator', speakerName: 'Narrator', text: 'Legacy',
    manualAudioAssetId: assetId, sourceStartMs: 0, sourceEndMs: 200 };
  expect(tailCommand({ name: 'dialogue.schedule.plan', startMs: 200, rows: [legacyRow] }))
    .toMatchObject({ ok: true, data: { canApply: true } });
  expect(editorProjectStore.getSnapshot()!.project).toEqual(tailProject);
});

it('keeps existing splice parts and identifies their audio tail on the episode clock', () => {
  const service = new ShotService();
  const first = service.setDuration(fixture(), IDS.shot, 9125);
  const project = service.create(first, { name: 'Second scene', durationMs: 3000 });
  const target = project.shots.at(-1)!;
  const asset = project.assets.find(item => item.id === assetId)!;
  Object.assign(asset, { sha256: 'a'.repeat(64) });
  const created = new DialogueService().createManyTimed(project, { shotId: target.id, lines: [{
    speakerType: 'narrator', text: 'Manual caption', startMs: 0, endMs: 100, durationMode: 'manual',
    audioAssetId: assetId, offsetMs: 0, audioEndMs: 500,
  }] });
  const dialogueId = created.dialogueIds[0]!;
  const spliced = applyDialogueVoiceSplice(created.project, {
    shotId: target.id, dialogueId, label: '补录', selected: { startMs: 150, endMs: 200 },
    replacement: { assetId, startMs: 1000, endMs: 1050 },
  }, 'fixed');
  const command = open(spliced, target.id);
  const row = { ordinal: 1, speakerType: 'narrator', speakerName: 'Narrator', text: 'New',
    manualAudioAssetId: assetId, sourceStartMs: 0, sourceEndMs: 50,
    episodeRange: { startMs: 9425, endMs: 9475 } };
  expect(command({ name: 'dialogue.schedule.plan', startMs: 9125, rows: [row] })).toMatchObject({ ok: true, data: {
    canApply: false, plan: { blockers: [{ code: 'DIALOGUE_OVERLAP', conflictDialogueId: dialogueId,
      conflictRangeMs: { startMs: 200, endMs: 500 } }] },
  } });
  expect(command({ name: 'dialogue.schedule.plan', startMs: 9125, rows: [{ ...row, existingDialogueId: dialogueId }] }))
    .toMatchObject({ ok: true, data: { canApply: false, plan: { blockers: [{ code: 'SOURCE_RANGE_INVALID' }] } } });
  expect(command({ name: 'dialogue.schedule.apply', startMs: 9125, rows: [{ ...row, existingDialogueId: dialogueId }] }))
    .toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()!.project).toEqual(spliced);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('fits one longer and one shorter recording into existing pauses by dialogue ID without moving neighbours', () => {
  const shotService = new ShotService();
  const first = shotService.setDuration(fixture(), IDS.shot, 9125);
  const second = shotService.create(first, { name: 'Second scene', durationMs: 4000 });
  const project = shotService.create(second, { name: 'Third scene', durationMs: 1200 });
  const target = project.shots[1]!;
  const draft = new DialogueService().createManyTimed(project, { shotId: target.id, lines: [
    { speakerType: 'narrator', text: 'Long', startMs: 100, endMs: 400, durationMode: 'auto' },
    { speakerType: 'narrator', text: 'Short', startMs: 1000, endMs: 1800, durationMode: 'auto' },
    { speakerType: 'narrator', text: 'Missing', startMs: 2200, endMs: 2400, durationMode: 'auto' },
  ] });
  const command = open(draft.project, target.id);
  const before = editorProjectStore.getSnapshot()!;
  const [long, short, missing] = draft.dialogueIds;
  const params = { startMs: 0, recordingFit: 'existing-gaps', rows: [
    { ordinal: 1, text: 'Long', speakerName: 'Narrator', speakerType: 'narrator', existingDialogueId: long,
      manualAudioAssetId: assetId, sourceStartMs: 20, sourceEndMs: 620 },
    { ordinal: 2, text: 'Short', speakerName: 'Narrator', speakerType: 'narrator', existingDialogueId: short,
      manualAudioAssetId: assetId, sourceStartMs: 800, sourceEndMs: 1200 },
  ] };
  expect(command({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: { canApply: true, rows: [
    { dialogueId: long, status: 'fits', before: { endMs: 400 }, after: { startMs: 100, endMs: 700 } },
    { dialogueId: short, status: 'fits', before: { endMs: 1800 }, after: { startMs: 1000, endMs: 1400 } },
  ] } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  const tooLong = { ...params, rows: [{ ...params.rows[0]!, sourceEndMs: 1420 }, params.rows[1]!] };
  expect(command({ name: 'dialogue.schedule.plan', ...tooLong })).toMatchObject({ ok: true, data: { canApply: false, rows: [
    { dialogueId: long, status: 'needs-review' }, { dialogueId: short, status: 'fits' },
  ] } });
  expect(command({ name: 'dialogue.schedule.apply', ...tooLong })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: true, data: { changed: true } });
  const after = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  expect(after.shots[0]).toEqual(before.project.shots[0]);
  expect(after.shots[2]).toEqual(before.project.shots[2]);
  expect(after.shots[1]!.dialogues.map(line => [line.id, line.startMs, line.endMs, !!line.audioClipId])).toEqual([
    [long, 100, 700, true], [short, 1000, 1400, true], [missing, 2200, 2400, false],
  ]);
  expect(after.shots[1]!.audioClips.map(clip => [clip.assetId, clip.startMs, clip.endMs, clip.offsetMs])).toEqual([
    [assetId, 100, 700, 20], [assetId, 1000, 1400, 800],
  ]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: true, data: {
    changed: false, rows: [{ status: 'already-bound' }, { status: 'already-bound' }],
  } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);

  const sequenceId = '14100000-0000-4000-8000-000000000004';
  const occurrenceId = '14100000-0000-4000-8000-000000000005';
  const cut = ProjectSchema.parse({ ...draft.project, editorialSequences: [{
    id: sequenceId, name: 'Protected cut', occurrences: [{ id: occurrenceId, shotId: target.id, sourceInMs: 0, sourceOutMs: 500 }],
  }] });
  const cutCommand = open(cut, target.id);
  expect(cutCommand({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
    canApply: false, rows: [{ status: 'needs-review', editorialOccurrenceIds: [occurrenceId] }, { status: 'fits' }],
  } });
  expect(editorProjectStore.getSnapshot()!.project).toEqual(cut);
});

it('checks every relevant appearance against the formal mix instead of certifying a clipped recording', () => {
  const shots = new ShotService();
  const original = shots.setDuration(fixture(), IDS.shot, 1200);
  const project = shots.create(original, { name: 'Listener', durationMs: 1100 });
  const created = new DialogueService().createManyTimed(project, { shotId: IDS.shot, lines: [
    { speakerType: 'narrator', text: 'Complete line', startMs: 100, endMs: 700, durationMode: 'auto' },
  ] });
  const dialogueId = created.dialogueIds[0]!;
  const sequenceId = '14100000-0000-4000-8000-000000000010';
  const first = { id: '14100000-0000-4000-8000-000000000011', shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1100 };
  const repeat = { ...first, id: '14100000-0000-4000-8000-000000000012' };
  const listener = { ...first, id: '14100000-0000-4000-8000-000000000013', shotId: project.shots.at(-1)!.id };
  const cut = (occurrences: object[], audioMix?: object) => ProjectSchema.parse({ ...created.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '正式剪辑', occurrences, audioMix }] });
  const params = { recordingFit: 'existing-gaps', startMs: 0, rows: [{
    ordinal: 1, text: 'Complete line', speakerName: 'Narrator', speakerType: 'narrator', existingDialogueId: dialogueId,
    manualAudioAssetId: assetId, sourceStartMs: 10, sourceEndMs: 810,
  }] };
  for (const rejected of [
    cut([{ ...first, sourceOutMs: 350 }, listener]),
    cut([first, listener, { ...repeat, sourceInMs: 200 }]),
    cut([{ ...first, dialogueOffsetMs: -300 }, listener]),
    cut([listener, { ...first, dialogueOffsetMs: 300 }]),
    cut([first, listener], { buses: { dialogue: { gain: 1, keys: [
      { timeMs: 100, gain: 1 }, { timeMs: 500, gain: 0 }, { timeMs: 1000, gain: 0 },
    ] } } }),
  ]) {
    const command = open(rejected, IDS.shot);
    const before = editorProjectStore.getSnapshot();
    expect(command({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({
      ok: true, data: { canApply: false, rows: [{ status: 'needs-review', after: { startMs: 100, endMs: 900 } }] },
    });
    expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: false });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  }

  // The complete source is present; an authored delay can carry it across
  // the next picture cut as long as it still fits on the mix's actual clock.
  const command = open(cut([{ ...first, dialogueOffsetMs: 400 }, listener, { ...repeat, sourceInMs: 950 }]), IDS.shot);
  expect(command({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({
    ok: true, data: { canApply: true, rows: [{ status: 'fits' }] },
  });
  expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: true, data: { changed: true } });
  const adopted = editorProjectStore.getSnapshot()!.project;
  expect(resolveEditorialAudioMix(adopted)?.clips.filter(clip => clip.assetId === assetId)).toEqual([
    expect.objectContaining({ startMs: 500, endMs: 1300, offsetMs: 10 }),
  ]);
  expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({
    ok: true, data: { changed: false, rows: [{ status: 'already-bound' }] },
  });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('checks the selected take after the editor preserves inactive dialogue on save', () => {
  const shots = new ShotService();
  const original = shots.setDuration(fixture(), IDS.shot, 1200);
  const created = new DialogueService().createManyTimed(original, { shotId: IDS.shot, lines: [
    { speakerType: 'narrator', text: '估时对白', startMs: 100, endMs: 700, durationMode: 'auto' },
  ] });
  const dialogueId = created.dialogueIds[0]!;
  const project = editShotTake(created.project, IDS.shot, { kind: 'fork', name: 'B' });
  const set = project.shotTakes!.find(row => row.shotId === IDS.shot)!;
  const a = set.takes.find(row => row.id !== set.activeId)!;
  const sequenceId = '14100000-0000-4000-8000-000000000014';
  const used = { id: '14100000-0000-4000-8000-000000000015', shotId: IDS.shot,
    sourceInMs: 0, sourceOutMs: 1000, takeId: a.id };
  const trimmed = { ...used, id: '14100000-0000-4000-8000-000000000016', sourceInMs: 1000, sourceOutMs: 1200 };
  const view = (takeId: string) => ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '正片', occurrences: [{ ...used, takeId }, trimmed] }] });
  const params = { recordingFit: 'existing-gaps', startMs: 0, rows: [{
    ordinal: 1, text: '估时对白', speakerName: 'Narrator', speakerType: 'narrator', existingDialogueId: dialogueId,
    manualAudioAssetId: assetId, sourceStartMs: 100, sourceEndMs: 900,
  }] };
  const blocked = open(view(a.id), IDS.shot);
  const before = editorProjectStore.getSnapshot();
  expect(blocked({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
    canApply: false, rows: [{ status: 'needs-review', unfilledEditorialOccurrenceIds: [used.id] }],
  } });
  expect(blocked({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

  const selected = open(view(set.activeId), IDS.shot);
  expect(selected({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
    canApply: true, rows: [{ status: 'fits' }],
  } });
  expect(selected({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: true, data: { changed: true } });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  expect(resolveEditorialAudioMix(saved)?.clips).toMatchObject([{ assetId, startMs: 100, endMs: 900, offsetMs: 100 }]);
  expect(editorialClock(saved).spans[1]!.shot.dialogues[0]!.audioClipId).toBeUndefined();
  expect(selected({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
    canApply: true, rows: [{ status: 'already-bound' }],
  } });
});

it.each(['owned', 'spliced', 'mixed-muted'] as const)(
  'keeps an independently audible alternate take without certifying a silent one (%s)', mode => {
    const shots = new ShotService(), dialogue = new DialogueService();
    const initial = shots.setDuration(fixture(), IDS.shot, 1200);
    const original = ProjectSchema.parse({ ...initial, assets: initial.assets.map(asset =>
      asset.id === assetId ? { ...asset, sha256: 'a'.repeat(64) } : asset) });
    const created = dialogue.createManyTimed(original, { shotId: IDS.shot, lines: [
      { speakerType: 'narrator', text: '另一演法', startMs: 100, endMs: 700, durationMode: 'auto' },
    ] });
    const dialogueId = created.dialogueIds[0]!;
    const version = editShotTake(created.project, IDS.shot, { kind: 'fork', name: 'B' });
    const set = version.shotTakes!.find(row => row.shotId === IDS.shot)!;
    const a = set.takes.find(row => row.id !== set.activeId)!;
    const switched = editShotTake(version, IDS.shot, { kind: 'switch', takeId: a.id });
    const bound = preserveShotTakes(switched, dialogue.bindAudio(switched, {
      shotId: IDS.shot, dialogueId, assetId, sourceStartMs: 1000, sourceEndMs: 1600,
    }));
    const withA = mode !== 'spliced' ? bound : preserveShotTakes(bound, applyDialogueVoiceSplice(bound, {
      shotId: IDS.shot, dialogueId, label: 'A 的局部替配', selected: { startMs: 300, endMs: 400 },
      replacement: { assetId, startMs: 20, endMs: 120 },
    }, 'fixed'));
    const owned = withA.shots[0]!.audioClips;
    const backToB = editShotTake(withA, IDS.shot, { kind: 'switch', takeId: set.activeId });
    const sequenceId = '14100000-0000-4000-8000-000000000017';
    const selectedA = { id: '14100000-0000-4000-8000-000000000018', shotId: IDS.shot,
      sourceInMs: 0, sourceOutMs: 1000, takeId: a.id };
    const selectedB = { ...selectedA, id: '14100000-0000-4000-8000-000000000019', takeId: set.activeId };
    const edited = ProjectSchema.parse({ ...backToB, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '两种演法', occurrences: [selectedA, selectedB],
        ...(mode === 'mixed-muted' ? { audioMix: { mutedNativeClipIds: [occurrenceId(selectedA.id, [], owned[0]!.id)] } } : {}),
      }] });
    const command = open(edited, IDS.shot);
    const params = { recordingFit: 'existing-gaps', startMs: 0, rows: [{
      ordinal: 1, text: '另一演法', speakerName: 'Narrator', speakerType: 'narrator', existingDialogueId: dialogueId,
      manualAudioAssetId: assetId, sourceStartMs: 100, sourceEndMs: 900,
    }] };
    const before = editorProjectStore.getSnapshot();
    if (mode === 'mixed-muted') {
      expect(command({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
        canApply: false, rows: [{ status: 'needs-review', unfilledEditorialOccurrenceIds: [selectedA.id] }],
      } });
      expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: false });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      return;
    }
    expect(command({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
      canApply: true, rows: [{ status: 'fits' }],
    } });
    expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: true, data: { changed: true } });
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
    expect(editorialClock(saved).spans[0]!.shot.audioClips).toEqual(owned);
    expect(resolveEditorialAudioMix(saved)?.clips).toMatchObject([
      ...owned.map(clip => ({ id: occurrenceId(selectedA.id, [], clip.id), offsetMs: clip.offsetMs })),
      { startMs: 1100, endMs: 1900, offsetMs: 100 },
    ]);
  },
);

it.each(['audible', 'muted', 'music', 'gap', 'independent-trim'] as const)(
  'checks separately placed alternate-take dialogue against the actual sequence mix (%s)', mode => {
    const service = new DialogueService();
    const base = new ShotService().setDuration(fixture(), IDS.shot, 1200);
    const created = service.createManyTimed(base, { shotId: IDS.shot, lines: [
      { speakerType: 'narrator', text: '台词与录音错开', startMs: 100, endMs: 500, durationMode: 'auto' },
    ] });
    const dialogueId = created.dialogueIds[0]!;
    const recorded = service.bindAudio(created.project, { shotId: IDS.shot, dialogueId, assetId,
      sourceStartMs: 1000, sourceEndMs: 1600 });
    const line = recorded.shots[0]!.dialogues[0]!;
    const voiced = ProjectSchema.parse({ ...recorded, shots: recorded.shots.map(shot => shot.id !== IDS.shot ? shot :
      { ...shot, dialogues: [{ ...line, endMs: 500, audioDurationMode: 'manual' }],
        audioClips: shot.audioClips.map(clip => ({ ...clip, startMs: 500, endMs: 1100 })) },
    ) });
    const versioned = editShotTake(voiced, IDS.shot, { kind: 'fork', name: 'B' });
    const takes = versioned.shotTakes!.find(set => set.shotId === IDS.shot)!;
    const a = takes.takes.find(take => take.id !== takes.activeId)!;
    const b = preserveShotTakes(versioned, ProjectSchema.parse({ ...versioned, shots: versioned.shots.map(shot => shot.id !== IDS.shot ? shot :
      { ...shot, audioClips: [], dialogues: [{
        ...shot.dialogues[0]!, audioClipId: undefined, audioDurationMode: 'auto',
      }] },
    ) }));
    const sequenceId = '14100000-0000-4000-8000-000000000020';
    const selected = { id: '14100000-0000-4000-8000-000000000021', shotId: IDS.shot,
      sourceInMs: mode === 'gap' ? 200 : 500, sourceOutMs: mode === 'gap' ? 500 : 1100, takeId: a.id };
    const selectedB = { ...selected, id: '14100000-0000-4000-8000-000000000022',
      sourceInMs: 0, sourceOutMs: 1200, takeId: takes.activeId };
    const view = ProjectSchema.parse({ ...b, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '错开正片',
        occurrences: mode === 'independent-trim' ? [selected, selectedB] : [selected] }] });
    const command = open(view, IDS.shot);
    const nativeId = occurrenceId(selected.id, [], line.audioClipId!);
    const mix = mode === 'music' ? { mutedNativeClipIds: [nativeId],
      clips: [{ id: nativeId, assetId, name: '独立配乐', bus: 'music', startMs: 0, endMs: 600, offsetMs: 1000, gain: 1 }],
    } : mode === 'muted' ? { buses: { dialogue: { gain: 1, mute: true } } } : {};
    const state = run({ name: 'state' });
    if (!state.ok) throw new Error(state.message);
    expect(run({ name: 'editorial.mix', session: state.data.session, action: { kind: 'save', sequenceId,
      expectedRevision: editorProjectStore.getSnapshot()!.revision, mix } })).toMatchObject({ ok: true });
    const before = editorProjectStore.getSnapshot()!;
    const history = editorProjectStore.history.getSnapshot().undoCount;
    const initialMix = resolveEditorialAudioMix(before.project)!.clips;
    expect(initialMix.map(({ role, startMs, endMs, offsetMs }) => ({ role, startMs, endMs, offsetMs }))).toEqual(
      mode === 'audible' || mode === 'music' || mode === 'independent-trim' ? [{ role: mode === 'music' ? 'bgm' : 'dialogue', startMs: 0, endMs: 600, offsetMs: 1000 }] : [],
    );
    const params = { recordingFit: 'existing-gaps', startMs: 0, rows: [{
      ordinal: 1, text: '台词与录音错开', speakerName: 'Narrator', speakerType: 'narrator',
      existingDialogueId: dialogueId, manualAudioAssetId: assetId, sourceStartMs: 50, sourceEndMs: mode === 'independent-trim' ? 650 : 450,
    }] };
    const blocked = mode === 'muted' || mode === 'music';
    expect(command({ name: 'dialogue.schedule.plan', ...params })).toMatchObject({ ok: true, data: {
      canApply: !blocked, rows: [blocked
        ? { status: 'needs-review', unfilledEditorialOccurrenceIds: [selected.id] }
        : { status: 'fits' }],
    } });
    expect(command({ name: 'dialogue.schedule.apply', ...params })).toMatchObject({ ok: !blocked });
    if (mode === 'independent-trim') {
      const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
      expect(resolveEditorialAudioMix(saved)?.clips).toMatchObject([
        { id: nativeId, startMs: 0, endMs: 600, offsetMs: 1000 },
        { assetId, startMs: 700, endMs: 1300, offsetMs: 50 },
      ]);
      expect(editorialClock(saved).spans[0]!.shot.audioClips[0]).toMatchObject({ startMs: 500, endMs: 1100 });
      return;
    }
    if (blocked) {
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history);
    } else {
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
      expect(resolveEditorialAudioMix(reopened)?.clips).toEqual(initialMix);
      expect(editorialClock(reopened).spans[0]!.shot.dialogues[0]).toMatchObject({ startMs: 100, endMs: 500 });
    }
  },
);

it('only fits an exact current stage speaker or an explicitly preserved offscreen actor', () => {
  const service = new DialogueService();
  const created = service.createManyTimed(fixture(), { shotId: IDS.shot, lines: [
    { speakerType: 'character', characterId: IDS.character, text: 'Same face', startMs: 100, endMs: 400, durationMode: 'auto' },
  ] });
  const dialogueId = created.dialogueIds[0]!;
  const casting = { ordinal: 1, text: 'Same face', speakerName: 'Character', speakerType: 'character',
    characterId: IDS.character, speakerLayerId: IDS.layerChar, existingDialogueId: dialogueId, manualAudioAssetId: assetId,
    sourceStartMs: 0, sourceEndMs: 500 };
  const plan = (row: object) => ({ name: 'dialogue.schedule.plan', recordingFit: 'existing-gaps', startMs: 0, rows: [row] });
  const original = open(created.project, IDS.shot);
  expect(original(plan(casting))).toMatchObject({ ok: true, data: { canApply: true } });
  expect(original(plan({ ...casting, characterId: undefined }))).toMatchObject({ ok: true, data: { canApply: false } });
  expect(original(plan({ ...casting, speakerLayerId: undefined }))).toMatchObject({ ok: true, data: { canApply: false } });
  expect(original(plan({ ...casting, speakerType: 'narrator', characterId: undefined, speakerLayerId: undefined })))
    .toMatchObject({ ok: true, data: { canApply: false } });

  const cloneId = '14100000-0000-4000-8000-000000000006';
  const ambiguous = ProjectSchema.parse({ ...created.project, shots: created.project.shots.map(shot => ({
    ...shot, layers: [...shot.layers, { ...shot.layers.find(layer => layer.id === IDS.layerChar)!, id: cloneId, name: '同名替身', zIndex: 100 }],
  })) });
  expect(open(ambiguous, IDS.shot)(plan(casting))).toMatchObject({ ok: true, data: { canApply: false } });
  const locked = ProjectSchema.parse({ ...created.project, shots: created.project.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, locked: true } : layer),
  })) });
  expect(open(locked, IDS.shot)(plan(casting))).toMatchObject({ ok: true, data: { canApply: false } });
  const offscreen = ProjectSchema.parse({ ...created.project, shots: created.project.shots.map(shot => ({
    ...shot, dialogues: shot.dialogues.map(line => line.id === dialogueId ? { ...line, speakerLayerId: null } : line),
  })) });
  const offscreenCommand = open(offscreen, IDS.shot);
  expect(offscreenCommand(plan({ ...casting, speakerLayerId: null }))).toMatchObject({ ok: true, data: { canApply: true } });
  expect(offscreenCommand(plan(casting))).toMatchObject({ ok: true, data: { canApply: false } });
});

it('applies scoped speech, overlapping responses and voiced thoughts without silencing the other speaker or changing art', () => {
  const fixtureProject = fixture();
  const shot = fixtureProject.shots[0]!;
  const main = { ...fixtureProject.characters[0]!, mouthOpenAssetId: IDS.assetChar2 };
  const side = { ...main, id: '14100000-0000-4000-8000-000000000050', name: '同伴', defaultVoiceProfileId: '14100000-0000-4000-8000-000000000053' };
  const offscreen = { ...main, id: '14100000-0000-4000-8000-000000000051', name: '画外人', defaultVoiceProfileId: '14100000-0000-4000-8000-000000000054' };
  const layer = shot.layers.find(row => row.id === IDS.layerChar)!;
  const sideLayer = { ...layer, id: '14100000-0000-4000-8000-000000000052', name: '同伴', zIndex: 20,
    source: { ...layer.source, characterId: side.id } };
  const audio = fixtureProject.assets.find(asset => asset.id === assetId)!;
  const recordings = Array.from({ length: 5 }, (_, index) => ({
    ...audio, id: '14100000-0000-4000-8000-00000000006' + index, name: '台词录音 ' + index, relativePath: 'assets/line-' + index + '.wav',
  }));
  const project = ProjectSchema.parse({ ...fixtureProject, assets: [...fixtureProject.assets, ...recordings],
    characters: [main, side, offscreen, ...fixtureProject.characters.slice(1)],
    voiceProfiles: [...fixtureProject.voiceProfiles, ...[side, offscreen].map(actor => ({
      ...fixtureProject.voiceProfiles[0]!, id: actor.defaultVoiceProfileId, characterId: actor.id,
    }))],
    shots: [{ ...shot, layers: [...shot.layers, sideLayer] }] });
  const command = open(project, IDS.shot);
  const row = (index: number, actor: typeof main, speakerLayerId: string | null, startMs: number, endMs: number) => ({
    ordinal: index + 1, speakerType: 'character', characterId: actor.id, speakerName: actor.name, speakerLayerId,
    text: ['主句', '齐声', '心想', '画外回应', '下一句'][index], episodeRange: { startMs, endMs },
    manualAudioAssetId: recordings[index]!.id, sourceStartMs: 0, sourceEndMs: endMs - startMs,
  });
  const rows = [
    row(0, main, layer.id, 0, 700),
    { ...row(1, side, sideLayer.id, 350, 950), presentation: { subtitlePosition: 'top', voiceVolume: 0.4 } },
    { ...row(2, main, layer.id, 400, 900), presentation: { autoSpeechDisabled: true, voiceVolume: 0.6 } },
    row(3, offscreen, null, 420, 870),
    row(4, main, layer.id, 1000, 1350),
  ];
  const before = editorProjectStore.getSnapshot()!;
  expect(command({ name: 'dialogue.schedule.plan', startMs: 0, rows })).toMatchObject({ ok: true, data: { canApply: false } });
  expect(command({ name: 'dialogue.schedule.plan', startMs: 0, overlap: true,
    rows: [{ ...rows[1], manualAudioAssetId: null }] })).toMatchObject({ ok: true, data: { canApply: false,
    plan: { blockers: [{ code: 'INVALID_PRESENTATION' }] } } });
  expect(command({ name: 'dialogue.schedule.plan', startMs: 0, overlap: true, rows })).toMatchObject({ ok: true, data: { canApply: true,
    plan: { rows: [{ startMs: 0 }, { startMs: 350, presentation: { voiceVolume: 0.4 } }, { startMs: 400, presentation: { autoSpeechDisabled: true } },
      { startMs: 420, speakerLayerId: null }, { startMs: 1000 }] } } });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(command({ name: 'dialogue.schedule.apply', startMs: 0, overlap: true, rows })).toMatchObject({ ok: true, data: { changed: true } });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  const current = reopened.shots[0]!;
  expect(current.layers).toEqual(project.shots[0]!.layers);
  expect(current.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
  expect(current.audioClips.map(c => [c.assetId, c.startMs, c.endMs, c.volume])).toEqual(rows.map((item, index) => [
    recordings[index]!.id, item.episodeRange.startMs, item.episodeRange.endMs, [1, 0.4, 0.6, 1, 1][index],
  ]));
  const [lead, reply, thought, off, next] = current.dialogues;
  expect(thought).toMatchObject({ characterId: main.id, speakerLayerId: layer.id, autoSpeechDisabled: true });
  expect(off).toMatchObject({ characterId: offscreen.id, speakerLayerId: null });
  expect(resolveActiveSubtitleCaptions(reopened.subtitleStyles, [lead!, reply!].map(line =>
    ({ ...line, styleId: line.subtitleStyleId ?? current.defaultSubtitleStyleId })), 450, current, reopened.characters)
    .map(({ text, style }) => [text, style?.position])).toEqual(expect.arrayContaining([['主句', 'bottom'], ['齐声', 'top']]));
  const mouths = (at: number) => projectShotDialogueVisual(reopened, current, evaluateShotAtTime(current, at, reopened)).layers;
  const mouth = (at: number, id: string) => mouths(at).find(value => value.id === id)?.mouthOverrideAssetId;
  expect(mouth(450, layer.id)).toBe(IDS.assetChar2);
  expect(mouth(450, sideLayer.id)).toBe(IDS.assetChar2);
  expect(mouth(750, layer.id)).not.toBe(IDS.assetChar2);
  expect(mouth(1050, layer.id)).toBe(IDS.assetChar2);

  const intentionallyMuted = ProjectSchema.parse({ ...reopened, shots: [{ ...current, audioClips: current.audioClips.map(clip =>
    clip.id === thought!.audioClipId ? { ...clip, muted: true } : clip) }] });
  const mutedCommand = open(intentionallyMuted, IDS.shot);
  expect(mutedCommand({ name: 'dialogue.schedule.apply', startMs: 0, overlap: true, rows: [{
    ...rows[2], existingDialogueId: thought!.id, presentation: { autoSpeechDisabled: false, subtitlePosition: 'center' },
  }] })).toMatchObject({ ok: true, data: { changed: true } });
  const adjusted = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(adjusted.dialogues.find(line => line.id === thought!.id)).toMatchObject({
    autoSpeechDisabled: false, subtitleLocalStyle: { position: 'center' },
  });
  expect(adjusted.audioClips).toEqual(intentionallyMuted.shots[0]!.audioClips);
  expect(adjusted.dialogues.filter(line => line.id !== thought!.id)).toEqual(current.dialogues.filter(line => line.id !== thought!.id));

  expect(mutedCommand({ name: 'dialogue.schedule.apply', startMs: 0, overlap: true, rows: [{
    ...rows[2], existingDialogueId: thought!.id, manualAudioAssetId: recordings[4]!.id,
  }] })).toMatchObject({ ok: true, data: { changed: true } });
  const rebound = editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips.find(clip => clip.id === thought!.audioClipId);
  expect(rebound?.assetId).toBe(recordings[4]!.id);
  expect(rebound?.muted).toBeUndefined();

  const reopenedCommand = open(reopened, IDS.shot);
  expect(reopenedCommand({ name: 'dialogue.schedule.apply', startMs: 0, overlap: true, rows: [{
    ...rows[4], existingDialogueId: next!.id, episodeRange: { startMs: 1200, endMs: 1550 },
  }] })).toMatchObject({ ok: true, data: { changed: true } });
  const moved = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(moved.dialogues.find(item => item.id === next!.id)).toMatchObject({ startMs: 1200, endMs: 1550 });
  expect(moved.dialogues.filter(item => item.id !== next!.id)).toEqual(current.dialogues.filter(item => item.id !== next!.id));
  expect(moved.audioClips.filter(item => item.id !== next!.audioClipId)).toEqual(current.audioClips.filter(item => item.id !== next!.audioClipId));
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('reviews supplied transcript bounds without guessing or overwriting confirmed native dialogue', () => {
  const service = new ShotService();
  const first = service.setDuration(fixture(), IDS.shot, 9125);
  const draft = service.create(first, { name: '校对场', durationMs: 2200 });
  const target = draft.shots.at(-1)!;
  const project = new DialogueService().createManyTimed(draft, { shotId: target.id, lines: [
    { speakerType: 'narrator', text: '已确认原文', startMs: 10, endMs: 500, audioAssetId: assetId },
  ] }).project;
  const read = open(project, target.id);
  const request = { name: 'dialogue.alignment.inspect', recordingAssetId: assetId, recordingEpisodeStartMs: 9000, lines: [
    { ordinal: 1, text: '开头跨镜' }, { ordinal: 2, text: '好。' }, { ordinal: 3, text: '另一句' },
    { ordinal: 4, text: '漏掉了' }, { ordinal: 5, text: '空一会儿' }, { ordinal: 6, text: '好' },
  ] };
  const before = editorProjectStore.getSnapshot()!;
  const cues = [
    { text: '开头跨镜', startMs: 100, endMs: 180 }, { text: '好！', startMs: 250, endMs: 500 },
    { text: '另一句', startMs: 400, endMs: 600 }, { text: '好', startMs: 800, endMs: 950 },
    { text: '空一会儿', startMs: 1720, endMs: 1900 }, { text: '超出录音', startMs: 1900, endMs: 2100 },
  ];
  expect(read({ ...request, timing: { kind: 'time-table', cues } })).toMatchObject({ ok: true, data: {
    source: 'time-table', recognized: false, method: 'supplied-text-review', sourceReviewRange: { startMs: 125, endMs: 2000 },
    issues: [{ block: 6 }],
    rows: [
      { status: 'crosses-cut' },
      { status: 'repeated', candidateCount: 2, candidates: [
        { manualAudioAssetId: assetId, sourceStartMs: 250, sourceEndMs: 500, episodeRange: { startMs: 9250, endMs: 9500 } },
        { episodeRange: { startMs: 9800, endMs: 9950 } },
      ] },
      { status: 'overlap' }, { status: 'missing', candidates: [] },
      { status: 'exact-text-needs-listening', candidates: [{ sourceStartMs: 1720, episodeRange: { startMs: 10720, endMs: 10900 } }] },
      { status: 'repeated', candidateCount: 2 },
    ],
  } });
  expect(read({ ...request, lines: [{ ordinal: 1, text: '空一会儿' }], timing: { kind: 'srt',
    text: '1\n无效时间\n坏标记\n\n2\n00:00:01,720 --> 00:00:01,900\n空一会儿\n\n3\n00:00:00,400 --> 00:00:00,500\n先说\n' } })).toMatchObject({ ok: true, data: {
    source: 'srt', issues: [{ block: 1 }],
    rows: [{ status: 'exact-text-needs-listening', candidates: [{ chronologicalCandidateIndex: 2, sourceStartMs: 1720, sourceEndMs: 1900 }] }],
  } });
  expect(read({ ...request, timing: { kind: 'manual' } })).toMatchObject({ ok: true, data: {
    rows: request.lines.map(() => ({ status: 'manual', candidateCount: 0 })),
  } });
  expect(read({ ...request, recordingEpisodeStartMs: 0, timing: { kind: 'manual' } })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('aligns an exact one-ms recording tail in both supplied formats without relaxing subtitle import', () => {
  const scenes = new ShotService();
  const project = scenes.create(scenes.setDuration(fixture(), IDS.shot, 9125), { name: '校对场', durationMs: 3000 });
  const command = open(project, project.shots.at(-1)!.id);
  const before = editorProjectStore.getSnapshot();
  const text = '1\n00:00:00,100 --> 00:00:00,120\n前镜\n\n2\n00:00:01,700 --> 00:00:02,001\n有效尾音\n\n3\n00:00:01,100 --> 00:00:02,002\n超出录音\n\n4\n00:00:02,000 --> 00:00:02,001\n空尾音';
  const lines = ['有效尾音', '超出录音', '空尾音'].map((line, index) => ({ ordinal: index + 1, text: line }));
  for (const timing of [{ kind: 'srt', text }, { kind: 'time-table', cues: [
    { text: '前镜', startMs: 100, endMs: 120 },
    { text: '有效尾音', startMs: 1700, endMs: 2001 },
    { text: '超出录音', startMs: 1100, endMs: 2002 },
    { text: '空尾音', startMs: 2000, endMs: 2001 },
  ] }]) {
    expect(command({ name: 'dialogue.alignment.inspect', recordingAssetId: assetId, recordingEpisodeStartMs: 9000,
      timing, lines })).toMatchObject({ ok: true, data: {
      recognized: false, issues: [{ block: 2, message: expect.stringContaining('1 ms') }, { block: 3 }, { block: 4 }],
      rows: [
        { status: 'exact-text-needs-listening', candidates: [
          { sourceStartMs: 1700, sourceEndMs: 2000, episodeRange: { startMs: 10700, endMs: 11000 } },
        ] },
        { status: 'missing', candidates: [] }, { status: 'missing', candidates: [] },
      ],
    } });
  }
  expect(inspectSrt(text, 2000).cues.map(cue => cue.text)).toEqual(['前镜']);
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(command({ name: 'dialogue.schedule.plan', startMs: 9125, rows: [
    { ordinal: 1, text: '有效尾音', speakerType: 'narrator', speakerName: '旁白', manualAudioAssetId: assetId,
      sourceStartMs: 1700, sourceEndMs: 2001, episodeRange: { startMs: 10700, endMs: 11001 } },
  ] })).toMatchObject({ ok: true, data: { canApply: true, matches: [{ sourceEndMs: 2000, sourceTailTrimmedMs: 1 }] } });
});

it('compares a sourced take by exact dialogue identity without changing protected, repeated or omitted lines', async () => {
  const { planScriptPerformance } = await import('../../src/domain');
  const { captureGenesisScriptSource, applyGenesisScriptUpdate, planGenesisScriptUpdate } = await import('../../src/domain/scene/genesisScriptUpdate');
  const { resolveMuseAdaptation } = await import('../../src/domain/scene/museAdaptation');
  const raw = { ...fixture(), shots: [] };
  const scriptText = '镜头：第一个镜头\n时长：12s\n出场：熊猫\n对白：\n熊猫：好\n熊猫：好\n熊猫：别开门\n熊猫：马上\n熊猫：继续';
  const plan = planScriptPerformance(raw, scriptText, { bindSpeakerInstances: true });
  const adaptationPreview = resolveMuseAdaptation(plan, { workId: crypto.randomUUID(), version: 'A', title: '本机原稿', mode: 'compressed',
      readThrough: { chapter: '第一章', start: 1, end: 3 },
      excerpts: [{ key: 'keep-one', at: { chapter: '第一章', start: 1, end: 2 }, text: '有一处必留对白。' }],
      links: [{ block: 1, dialogueOrdinal: 4, sourceKeys: ['keep-one'], action: 'keep', reason: '必须原样保留。' }],
      claims: [], clues: [],
  });
  const project = ProjectSchema.parse(captureGenesisScriptSource({ ...plan, adaptationPreview }));
  const shot = project.shots[0]!;
  const scriptSourceId = project.genesisScriptSources![0]!.id;
  const [same, wrong, meaning, protectedLine, missing] = shot.dialogues;
  const sourceSpeaker = { kind: 'character', characterId: IDS.character };
  const utterance = (text: string, sourceStartMs: number, judgment: string = 'unchanged') => ({
    text, speaker: sourceSpeaker, sourceStartMs, sourceEndMs: sourceStartMs + 100, judgment: { meaning: judgment, basis: '编辑逐句校对录音' },
  });
  const rows = [
    { rowId: 'same', dialogueId: same!.id, heard: utterance('好啊', 100) },
    { rowId: 'wrong', dialogueId: wrong!.id, heard: { ...utterance('好', 300), speaker: { kind: 'narrator' } } },
    { rowId: 'meaning', dialogueId: meaning!.id, heard: utterance('开门', 500, 'changed') },
    { rowId: 'protected', dialogueId: protectedLine!.id, heard: utterance('稍等', 600) },
    { rowId: 'missing', dialogueId: missing!.id },
    { rowId: 'extra', heard: utterance('不用了', 800) },
    { rowId: 'unknown', dialogueId: crypto.randomUUID(), heard: utterance('好', 1000) },
  ];
  const args = { name: 'dialogue.recording-review', scriptSourceId, recordingAssetId: assetId, recordingEpisodeStartMs: 0, rows };
  const review = open(project, shot.id);
  const before = editorProjectStore.getSnapshot()!;
  expect(review(args)).toMatchObject({ ok: true, data: { adaptationMode: 'compressed', scriptBasis: 'saved-authored-baseline', recognized: false, changesProject: false,
    rows: [
      { rowId: 'same', status: 'may-review-for-adoption', script: { text: '好' }, currentText: '好', textDifference: 'changed',
        speaker: 'same', recordingRange: { startMs: 100, endMs: 200 } },
      { rowId: 'wrong', status: 'different-speaker', script: { text: '好' }, textDifference: 'exact' },
      { rowId: 'meaning', status: 'meaning-changed', heard: { judgment: { meaning: 'changed' } } },
      { rowId: 'protected', status: 'keep-script', protected: true, script: { sourceKeys: ['keep-one'] } },
      { rowId: 'missing', status: 'missing', textDifference: 'no-recorded-line' },
      { rowId: 'extra', status: 'extra', textDifference: 'no-script-line' },
      { rowId: 'unknown', status: 'unknown-target' },
    ],
  } });
  expect(review({ ...args, rows: [rows[0], { ...rows[0], rowId: 'duplicate' }] })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

  const state = run({ name: 'state' });
  if (!state.ok) throw new Error(state.message);
  expect(run({ name: 'script.rule-upgrade.apply', session: state.data.session,
    expectedRevision: before.revision, sourceId: scriptSourceId, ruleUpgrade: { mode: 'faithful', shotIds: [shot.id] } }))
    .toMatchObject({ ok: true, data: { appliedShotIds: [shot.id] } });
  expect(review({ ...args, rows: rows.slice(0, 1) })).toMatchObject({ ok: true, data: {
    adaptationMode: 'faithful', rows: [{ status: 'keep-script', protected: true }],
  } });
  expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.adaptation?.mode).toBe('compressed');
  expect(editorProjectStore.undo()).toBe(true);

  const faithful = ProjectSchema.parse({ ...project, genesisScriptSources: project.genesisScriptSources!.map(row => ({
    ...row, adaptation: { ...row.adaptation!, mode: 'faithful' },
  })) });
  expect(open(faithful, shot.id)({ ...args, rows: rows.slice(0, 1) })).toMatchObject({ ok: true, data: {
    rows: [{ status: 'keep-script', protected: true }],
  } });
  const manual = new DialogueService().update(project, { shotId: shot.id, dialogueId: same!.id, text: '手修已确认' });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(manual)));
  expect(open(reopened, shot.id)({ ...args, rows: rows.slice(0, 1) })).toMatchObject({ ok: true, data: {
    rows: [{ status: 'keep-script', protected: true, currentText: '手修已确认', script: { text: '好' } }],
  } });

  // A formal accepted rewrite updates the saved baseline, not the immutable
  // original source text. An explicitly inserted line carries creation proof.
  const desired = planScriptPerformance({ ...project, shots: [] },
    scriptText.replace('熊猫：好', '熊猫：新版本对白') + '\n熊猫：正式追加台词', { bindSpeakerInstances: true });
  const updated = applyGenesisScriptUpdate(project, planGenesisScriptUpdate(project, desired, { sourceId: scriptSourceId,
    blocks: { 1: shot.id }, dialogues: { ...Object.fromEntries(shot.dialogues.map((line, index) => [index + 1, line.id])), 6: null },
    revisionKey: 'known-script-revision',
  }));
  const migrated = ProjectSchema.parse(JSON.parse(JSON.stringify(updated)));
  const revisedSource = migrated.genesisScriptSources![0]!.shots[0]!;
  const revised = revisedSource.dialogues.find(line => line.dialogueId === same!.id);
  const added = revisedSource.dialogues.find(line => line.text === '正式追加台词')!;
  expect(revised).toMatchObject({ text: '新版本对白', confirmationReceipt: expect.any(String) });
  expect(added).toMatchObject({ creationReceipt: expect.any(String) });
  const after = open(migrated, shot.id);
  expect(after({ ...args, rows: [
    { ...rows[0], heard: utterance('再改一点', 100) },
    { rowId: 'added', dialogueId: added.dialogueId, heard: utterance('替换追加句', 300) },
  ] })).toMatchObject({ ok: true, data: {
    scriptBasis: 'saved-authored-baseline',
    rows: [
      { protected: true, status: 'keep-script', script: { text: '新版本对白' } },
      { protected: true, status: 'keep-script', script: { text: '正式追加台词' } },
    ],
  } });
});

it('tries three automatic dialogue arrangements and adopts only the selected line through one rehearsal history entry', () => {
  const original = fixture();
  const project = ProjectSchema.parse({ ...original, characters: original.characters.map(character =>
    character.id === IDS.character ? { ...character, mouthOpenAssetId: IDS.assetChar2 } : character) });
  const command = open(project, IDS.shot);
  const created = command({ name: 'dialogue.create', speaker: { kind: 'character', characterId: IDS.character }, text: '试演', pointTimeMs: 200 });
  if (!created.ok) throw new Error(created.message);
  const dialogueId = created.data.dialogueId;
  expect(command({ name: 'dialogue.edit', dialogueId, edit: { kind: 'voice.prepare', source: { assetId, sourceEndMs: 900 } } })).toMatchObject({ ok: true });
  expect(command({ name: 'dialogue.edit', dialogueId, edit: { kind: 'arrange', startMs: 200 } })).toMatchObject({ ok: true });
  expect(command({ name: 'mouth.cue', layerId: IDS.layerChar, edit: { kind: 'set', timeMs: 500, state: 'rest' } })).toMatchObject({ ok: true });
  const base = editorProjectStore.getSnapshot()!;
  const undoCount = editorProjectStore.history.getSnapshot().undoCount;
  const state = run({ name: 'state' });
  if (!state.ok) throw Error(state.message);
  const rehearsal = (action: Record<string, unknown>) => run({ name: 'rehearsal', session: state.data.session, action });
  const trial = rehearsal({ kind: 'start', goal: '三档演法', expectedRevision: base.revision, shotIds: [IDS.shot],
    variants: ['classic', 'natural', 'refined'].map(arrangement => ({ label: arrangement, operations: [
      { name: 'dialogue.edit', shotId: IDS.shot, dialogueId, edit: { kind: 'speech.arrangement', arrangement } },
    ] })) });
  if (!trial.ok) throw new Error(trial.message);
  expect(editorProjectStore.getSnapshot()).toBe(base);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);
  const candidates = trial.data.candidates as { id: string; label: string }[];
  expect(candidates.map(row => row.label)).toEqual(expect.arrayContaining(['classic', 'natural', 'refined']));
  for (const candidate of candidates.filter(row => ['classic', 'natural', 'refined'].includes(row.label))) {
    let seen: Project | undefined;
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
      command: { name: 'rehearsal', session: state.data.session, action: {
        kind: 'preview', setId: trial.data.setId, candidateId: candidate.id, shotId: IDS.shot,
      } },
    }), preview => { seen = preview; return true; });
    expect(result).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(seen?.shots[0]?.dialogues.find(line => line.id === dialogueId)?.speechArrangement).toBe(candidate.label);
    expect(seen?.shots[0]?.audioClips).toEqual(base.project.shots[0]!.audioClips);
    expect(seen?.shots[0]?.timelineEvents).toEqual(base.project.shots[0]!.timelineEvents);
    expect(editorProjectStore.getSnapshot()).toBe(base);
  }
  const refined = candidates.find(row => row.label === 'refined')!;
  expect(rehearsal({ kind: 'confirm', setId: trial.data.setId, candidateId: refined.id,
    expectedRevision: base.revision })).toMatchObject({ ok: true });
  const installed = editorProjectStore.getSnapshot()!.project;
  const beforeShot = base.project.shots[0]!;
  const afterShot = installed.shots[0]!;
  expect(afterShot).toEqual({ ...beforeShot, dialogues: beforeShot.dialogues.map(line => line.id === dialogueId
    ? { ...line, speechArrangement: 'refined' } : line) });
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(installed))).shots[0]).toEqual(afterShot);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount + 1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(base.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(installed);
  expect(command({ name: 'dialogue.edit', dialogueId, edit: { kind: 'speech.arrangement', arrangement: null } })).toMatchObject({ ok: true });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(beforeShot);
  const service = new DialogueService();
  const explicit = service.update(base.project, { shotId: IDS.shot, dialogueId: String(dialogueId), speechPerformance: 'angry' });
  expect(() => service.setSpeechArrangement(explicit, IDS.shot, String(dialogueId), 'classic')).toThrow('显式演法');
  const locked = new LayerService().setLocked(base.project, IDS.shot, IDS.layerChar, true);
  expect(() => service.setSpeechArrangement(locked, IDS.shot, String(dialogueId), 'classic')).toThrow('未锁定');
});

it.each(['lock', 'explicit', 'disabled', 'rebind', 'ambiguous', 'unrelated'] as const)(
  'rechecks every scoped automatic arrangement when a director makes a %s change before adoption',
  (change) => {
    const service = new DialogueService(), layers = new LayerService();
    const project = service.createManyTimed(fixture(), { shotId: IDS.shot, lines: [
      { characterId: IDS.character, speakerLayerId: IDS.layerChar, text: '第一句', startMs: 0, endMs: 500 },
      { characterId: IDS.character, text: '第二句', startMs: 500, endMs: 1000 },
    ] }).project;
    const shot = project.shots[0]!;
    const second = shot.dialogues[1]!;
    open(project, shot.id);
    const base = editorProjectStore.getSnapshot()!;
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const rehearse = (action: Record<string, unknown>) => run({ name: 'rehearsal', session: state.data.session, action });
    const trial = rehearse({ kind: 'start', goal: '本镜演法', expectedRevision: base.revision, shotIds: [shot.id], variants: [{
      label: '经典沙雕', operations: shot.dialogues.map(line => ({ name: 'dialogue.edit', shotId: shot.id, dialogueId: line.id,
        edit: { kind: 'speech.arrangement', arrangement: 'classic' } })),
    }] });
    if (!trial.ok) throw Error(trial.message);
    const candidate = (trial.data.candidates as Array<{ id: string; changed: number }>).find(row => row.changed > 0)!;
    expect(candidate).toBeDefined();
    expect(editorProjectStore.getSnapshot()).toBe(base);
    editorProjectStore.editProject(current => {
      if (change === 'lock') return layers.setLocked(current, shot.id, IDS.layerChar, true);
      if (change === 'explicit') return service.update(current, { shotId: shot.id, dialogueId: second.id, speechPerformance: 'angry' });
      if (change === 'disabled') return service.update(current, { shotId: shot.id, dialogueId: second.id, autoSpeechDisabled: true });
      if (change === 'unrelated') return service.update(current, { shotId: shot.id, dialogueId: second.id, text: '新手改台词' });
      const added = layers.duplicateLayer(current, shot.id, IDS.layerChar);
      return change === 'rebind'
        ? service.update(added.project, { shotId: shot.id, dialogueId: second.id, speakerLayerId: added.layer.id })
        : added.project;
    });
    const afterManualEdit = editorProjectStore.getSnapshot()!;
    const undoCount = editorProjectStore.history.getSnapshot().undoCount;
    const result = rehearse({ kind: 'confirm', setId: trial.data.setId, candidateId: candidate.id,
      expectedRevision: afterManualEdit.revision });
    if (change === 'unrelated') {
      expect(result).toMatchObject({ ok: true, data: { changed: true } });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues).toEqual(
        afterManualEdit.project.shots[0]!.dialogues.map(line => ({ ...line, speechArrangement: 'classic' })));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount + 1);
    } else {
      expect(result).toMatchObject({ ok: true, data: { status: 'conflict' } });
      expect(editorProjectStore.getSnapshot()).toBe(afterManualEdit);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);
    }
  });
