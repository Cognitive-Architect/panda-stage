import { afterEach, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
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
  shotStore.select(IDS.shot);
  const current = run({ name: 'state' });
  if (!current.ok) throw new Error(current.message);
  return (command: Record<string, unknown>) => run({
    session: current.data.session, shotId, expectedRevision: editorProjectStore.getSnapshot()!.revision, ...command,
  });
}

afterEach(() => { editorProjectStore.clear(); });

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
    { kind: 'trim-end', endMs: 900 }, { kind: 'volume', volume: 1.5 }]) {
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
