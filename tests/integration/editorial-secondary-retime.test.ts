import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { EditorialCueRetimeBatch } from '../../src/domain/models/editorialCueRetimeBatch';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import { selectExportAudioGroups } from '../../src/domain/selectors/editorialMix';
import * as editorialMix from '../../src/domain/selectors/editorialMix';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { planEditorialCueRetimeBatch } from '../../src/domain/services/EditorialCueRetimeService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { LayerService, ProjectSchema, type Project } from '../../src/domain';
import { IDS } from '../unit/domain/testProject';
import { editorialSecondaryRetimeFixture } from '../helpers/editorialSecondaryRetimeFixture';

it('borrows the existing pause before ever shortening an authorized secondary move', () => {
  const fixture = editorialSecondaryRetimeFixture(undefined, true);
  const result = planEditorialCueRetimeBatch(fixture.project, fixture.input);
  expect(result.receipt).toMatchObject({ status: 'ready', checkedSteps: 2 });
  if (result.receipt.status !== 'ready') throw Error('Expected original gap.');
  expect(result.receipt.steps.every(row => !row.secondaryCompression)).toBe(true);
  expect(editorialClock(result.project).spans[0]!.shot.timelineEvents.find(row => row.id === fixture.secondary))
    .toEqual(fixture.project.shots[0]!.timelineEvents.find(row => row.id === fixture.secondary));
});

it('does not offer a secondary concession where the layer contains independently authored motion keys', () => {
  const fixture = editorialSecondaryRetimeFixture();
  const edited = ProjectSchema.parse({ ...fixture.project, shots: fixture.project.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id !== fixture.project.shots[0]!.timelineEvents[2]!.layerId ? layer :
      { ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: frameTimeMs(16, fixture.project.fps), value: 13, interpolationToNext: 'linear' }] }] } }),
  })) });
  const blocked = planEditorialCueRetimeBatch(edited, fixture.input);
  expect(blocked.project).toBe(edited);
  expect(blocked.receipt).toMatchObject({ status: 'blocked', conflict: { step: 2 } });
  if (blocked.receipt.status === 'blocked') expect(blocked.receipt.conflict.secondaryOption).toBeUndefined();
});

it.each(['static', 'timed'] as const)('refuses secondary concessions when an independently attached prop depends on the actor (%s)', relation => {
  const fixture = editorialSecondaryRetimeFixture();
  const initial = planEditorialCueRetimeBatch(fixture.project, fixture.input);
  if (initial.receipt.status !== 'blocked' || !initial.receipt.conflict.secondaryOption) throw Error('Expected a measured original option.');
  const option = initial.receipt.conflict.secondaryOption;
  const layers = new LayerService();
  const attached = relation === 'static'
    ? layers.setParent(fixture.project, IDS.shot, IDS.layerAsset, IDS.layerChar, frameTimeMs(14))
    : layers.setParentKey(fixture.project, IDS.shot, IDS.layerAsset, frameTimeMs(14), IDS.layerChar);
  const prop = attached.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
  expect(relation === 'static' ? prop.parentLayerId : prop.parentKeys?.[0]?.parentLayerId).toBe(IDS.layerChar);
  // The actor's event digest has not changed; this is a new actual reverse
  // dependency on another layer, not a failure of the stale event hash guard.
  expect(attached.shots[0]!.timelineEvents).toEqual(fixture.project.shots[0]!.timelineEvents);
  const authorized: EditorialCueRetimeBatch = { ...fixture.input, steps: [
    fixture.input.steps[0]!, { ...fixture.input.steps[1]!, secondary: {
      eventId: option.eventId, expectedEventDigest: option.expectedEventDigest, maxTrimFrames: option.trimFrames,
    } },
  ] };
  const rejected = planEditorialCueRetimeBatch(attached, authorized);
  expect(rejected.project).toBe(attached);
  expect(rejected.receipt).toMatchObject({ status: 'blocked', conflict: { step: 2 } });
  if (rejected.receipt.status === 'blocked') expect(rejected.receipt.conflict.secondaryOption).toBeUndefined();
  editor.open('secondary-dependent-prop.pandastage', attached);
  const original = editor.getSnapshot()!, sessionId = randomUUID();
  try {
    const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'editorial.cue-retime-batch.apply', expectedRevision: original.revision, input: authorized,
        session: { sessionId, projectId: attached.id, instanceId: editor.getProjectInstanceId() } },
    }), () => false);
    expect(response).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
    expect(editor.getSnapshot()).toBe(original);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally { editor.clear(); }
});

it('only shortens the explicitly examined next secondary move, compares complete private candidate and preserves saved source and protected clock', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-secondary-retime-'));
  const root = path.join(folder, 'story.pandastage');
  try {
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '让时' });
    const fixture = editorialSecondaryRetimeFixture(created.id);
    editor.open(root, fixture.project);
    const snapshot = editor.getSnapshot()!;
    const sessionId = randomUUID();
    let preview: Project | undefined;
    let previewRange: string | undefined;
    const call = (kind: 'plan' | 'apply', input: EditorialCueRetimeBatch, mode?: 'original' | 'candidate', expectedRevision = snapshot.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'editorial.cue-retime-batch.' + kind, expectedRevision, input, ...(mode && { preview: mode }),
          session: { sessionId, projectId: created.id, instanceId: editor.getProjectInstanceId() } },
      }), (model, _shot, range) => { preview = model; previewRange = range; return true; });
    const blocked = call('plan', fixture.input, 'candidate');
    expect(blocked).toMatchObject({ ok: true, data: { status: 'blocked', checkedSteps: 1, previewed: false,
      conflict: { step: 2, secondaryOption: { eventId: fixture.secondary, fromStartMs: fixture.frame(13),
        toStartMs: fixture.frame(15), endMs: fixture.frame(18), trimFrames: 2, expectedEventDigest: expect.stringMatching(/^[0-9a-f]{64}$/) } } } });
    expect(preview).toBeUndefined();
    // At this exact 24fps rounding even +1ms-frame overlaps by 1ms.
    // Keep that cue and its bound sound untouched; re-plan the other cue.
    expect(blocked).toMatchObject({ ok: true, data: { alternative: {
      kind: 'retain-cue', requestedStep: 2, originalDeltaFrames: 3, acceptedDeltaFrames: 0,
      steps: [{ fromFrame: 2, toFrame: 4 }],
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    } } });
    if (!blocked.ok) throw Error(blocked.message);
    const option = (blocked.data.conflict as { secondaryOption: { eventId: string; expectedEventDigest: string } }).secondaryOption;
    const authorized: EditorialCueRetimeBatch = { ...fixture.input, steps: [
      fixture.input.steps[0]!, { ...fixture.input.steps[1]!, secondary: { eventId: option.eventId, expectedEventDigest: option.expectedEventDigest, maxTrimFrames: 2 } },
    ] };
    const limited = { ...authorized, steps: [authorized.steps[0]!, { ...authorized.steps[1]!, secondary: { ...authorized.steps[1]!.secondary!, maxTrimFrames: 1 } }] };
    const wrong = { ...authorized, steps: [authorized.steps[0]!, { ...authorized.steps[1]!, secondary: { ...authorized.steps[1]!.secondary!, expectedEventDigest: '0'.repeat(64) } }] };
    for (const rejected of [fixture.input, limited, wrong]) {
      expect(call('apply', rejected)).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
      expect(editor.getSnapshot()).toBe(snapshot);
    }
    const protectedSecondary = { ...authorized, protectedFrames: [...authorized.protectedFrames!,
      { startFrame: 17, endFrame: 18, reason: 'manual-edit' as const }] };
    expect(call('apply', protectedSecondary)).toMatchObject({ ok: true, data: { status: 'blocked', conflict: {
      kind: 'protected-frame', sweep: { id: fixture.secondary }, protectedFrame: { reason: 'manual-edit' } }, changed: false } });
    expect(call('plan', fixture.input, 'original')).toMatchObject({ ok: true, data: { status: 'blocked', previewed: 'original' } });
    expect(preview).toBe(snapshot.project);
    expect(call('plan', authorized, 'candidate')).toMatchObject({ ok: true, data: { status: 'ready', checkedSteps: 2,
      previewed: 'candidate', changed: false, steps: [{ fromFrame: 2, toFrame: 4 }, { fromFrame: 10, toFrame: 13,
        secondaryCompression: { eventId: fixture.secondary, trimFrames: 2 } }] } });
    expect(previewRange).toBe('project');
    const verify = (project: Project) => {
      expect(project.shots).toEqual(fixture.project.shots);
      const [span, next] = editorialClock(project).spans;
      const before = fixture.project.shots[0]!;
      expect(next?.shot.id).toBe(fixture.nextScene);
      expect(next?.startMs).toBe(1000);
      expect(span?.shot.timelineEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: fixture.firstMove, startMs: fixture.frame(4) }),
        expect.objectContaining({ id: fixture.secondMove, startMs: fixture.frame(13) }),
        { ...before.timelineEvents.find(row => row.id === fixture.secondary), startMs: fixture.frame(15) },
      ]));
      expect(span?.shot.timelineMarkers).toEqual(before.timelineMarkers);
      expect(span?.shot.dialogues).toEqual(before.dialogues);
      expect(span?.shot.audioClips).toEqual(expect.arrayContaining([
        before.audioClips.find(row => row.id === fixture.originalVoiceId),
        before.audioClips.find(row => row.id === fixture.fixedSfx),
        expect.objectContaining({ id: fixture.firstSfx, startMs: 75 + fixture.frame(4) - fixture.frame(2) }),
        expect.objectContaining({ id: fixture.secondSfx, startMs: 370 + fixture.frame(13) - fixture.frame(10) }),
      ]));
      expect(project.shotTakes?.[0]?.takes).toHaveLength(2);
    };
    verify(preview!);
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(call('apply', authorized)).toMatchObject({ ok: true, data: { status: 'ready', changed: true } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    verify(editor.getSnapshot()!.project);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(snapshot.project);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    verify((await new ProjectService().openReadOnly(root)).project);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});

it('previews and explicitly adopts the smaller voiced alternative, preserving the blocked request and saved source', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-voiced-retime-'));
  const root = path.join(folder, 'story.pandastage');
  try {
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '带声备选' });
    const source = editorialSecondaryRetimeFixture(created.id);
    // One extra millisecond makes the exact +1-frame shift feasible while
    // the requested +3 still overlaps. Do not grant secondary compression.
    const fixture = { ...source, project: ProjectSchema.parse({ ...source.project,
      shots: source.project.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot, timelineEvents: shot.timelineEvents.map(row =>
        row.id === source.secondary ? { ...row, startMs: row.startMs + 1 } : row) }),
    }) };
    editor.open(root, fixture.project);
    const snapshot = editor.getSnapshot()!;
    let sessionId = randomUUID();
    let preview: Project | undefined;
    const call = (kind: 'plan' | 'apply', options: object = {}, expectedRevision = editor.getSnapshot()!.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'editorial.cue-retime-batch.' + kind, expectedRevision, input: fixture.input, ...options,
          session: { sessionId, projectId: created.id, instanceId: editor.getProjectInstanceId() } },
      }), (model, _shot, range) => { expect(range).toBe('project'); preview = model; return true; });
    expect(call('plan', { preview: 'original' })).toMatchObject({ ok: true, data: { status: 'blocked', previewed: 'original' } });
    expect(preview).toBe(snapshot.project);
    const alternative = call('plan', { preview: 'alternative' });
    expect(alternative).toMatchObject({ ok: true, data: { status: 'blocked', changed: false, previewed: 'alternative',
      alternative: { kind: 'reduced-shift', originalDeltaFrames: 3, acceptedDeltaFrames: 1, takes: undefined } } });
    if (!alternative.ok) throw Error(alternative.message);
    const digest = (alternative.data.alternative as { digest: string }).digest;
    const verify = (project: Project) => {
      expect(project.shots).toEqual(snapshot.project.shots);
      const [first, next] = editorialClock(project).spans;
      const before = fixture.project.shots[0]!;
      expect(next).toMatchObject({ startMs: 1000, shot: { id: fixture.nextScene } });
      expect(first!.shot.timelineEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: fixture.firstMove, startMs: fixture.frame(4) }),
        expect.objectContaining({ id: fixture.secondMove, startMs: fixture.frame(11) }),
        before.timelineEvents.find(row => row.id === fixture.secondary),
      ]));
      expect(first!.shot.audioClips).toEqual(expect.arrayContaining([
        before.audioClips.find(row => row.id === fixture.originalVoiceId),
        before.audioClips.find(row => row.id === fixture.fixedSfx),
        expect.objectContaining({ id: fixture.firstSfx, startMs: 75 + fixture.frame(4) - fixture.frame(2) }),
        expect.objectContaining({ id: fixture.secondSfx, startMs: 370 + fixture.frame(11) - fixture.frame(10) }),
      ]));
      expect(first!.shot.dialogues).toEqual(before.dialogues);
      expect(first!.shot.timelineMarkers).toEqual(before.timelineMarkers);
    };
    verify(preview!);
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(call('apply')).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
    expect(call('apply', { acceptAlternativeDigest: '0'.repeat(64) })).toMatchObject({ ok: false });
    const originalSession = sessionId;
    sessionId = randomUUID();
    expect(call('apply', { acceptAlternativeDigest: digest })).toMatchObject({ ok: false });
    sessionId = originalSession;
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(call('apply', { acceptAlternativeDigest: digest })).toMatchObject({ ok: true, data: {
      status: 'blocked', changed: true, alternativeApplied: true, alternative: { takes: [{ takeId: expect.any(String) }] },
    } });
    expect(call('apply', { acceptAlternativeDigest: digest }, snapshot.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    verify(editor.getSnapshot()!.project);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(snapshot.project);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    const reopened = (await new ProjectService().openReadOnly(root)).project;
    verify(reopened);

    // The same sequence-clock audio projection used by product preview and
    // formal export is rendered with actual PCM; no human hearing claim.
    const run = promisify(execFile);
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (process.platform === 'win32'
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable])).stdout.trim();
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ??
      (process.platform === 'win32' ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe') });
    const sourceWav = path.join(root, fixture.project.assets.find(asset => asset.id === fixture.assetId)!.relativePath);
    await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=639:duration=1.2', '-ac', '2', sourceWav]);
    const render = async (project: Project, name: string) => {
      const clips = selectExportAudioGroups(project).flatMap(group => group.clips.map(clip => ({
        clipId: clip.id, assetId: clip.assetId, role: clip.role, sourcePath: path.join(root, project.assets.find(asset => asset.id === clip.assetId)!.relativePath),
        startMs: clip.startMs + group.startMs, endMs: clip.endMs + group.startMs, offsetMs: clip.offsetMs, volume: clip.volume,
      })));
      const output = path.join(folder, name + '.wav');
      await adapter.renderObservationSoundtrack(buildFormalExportAudioMixPlan(editorialClock(project).durationMs, clips),
        output, new AbortController().signal);
      return (await run(ffmpegPath, ['-v', 'error', '-i', output, '-f', 's16le', '-ac', '2', '-ar', '48000', '-'], { encoding: 'buffer' })).stdout;
    };
    const [original, alternate] = await Promise.all([render(snapshot.project, 'original'), render(reopened, 'alternate')]);
    const bytes = (ms: number) => ms * 48000 * 2 * 2 / 1000;
    const window = (pcm: Buffer, start: number, end: number) => pcm.subarray(bytes(start), bytes(end));
    expect(original.length).toBe(bytes(2000)); expect(alternate.length).toBe(bytes(2000));
    expect(window(original, 80, 100).some(value => value !== 0)).toBe(true);
    expect(window(alternate, 80, 100).every(value => value === 0)).toBe(true);
    expect(window(alternate, 160, 190).some(value => value !== 0)).toBe(true);
    expect(window(alternate, 820, 880).equals(window(original, 820, 880))).toBe(true);
    expect(window(alternate, 820, 880).some(value => value !== 0)).toBe(true);
    expect(window(alternate, 1000, 2000).equals(window(original, 1000, 2000))).toBe(true);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});

it('when no stop can be borrowed, keeps the blocked occurrence exactly unchanged and offers only a validated independent edit', () => {
  const fixture = editorialSecondaryRetimeFixture();
  const sequence = fixture.project.editorialSequences![0]!;
  const second = sequence.occurrences[1]!;
  const project = ProjectSchema.parse({ ...fixture.project,
    shots: fixture.project.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot,
      timelineEvents: shot.timelineEvents.map(row => row.id === fixture.secondary ? { ...row, startMs: fixture.frame(12) } : row),
    }),
    editorialSequences: [{ ...sequence, occurrences: [sequence.occurrences[0]!, { ...second, shotId: IDS.shot }] }],
  });
  const request: EditorialCueRetimeBatch = { ...fixture.input, protectedFrames: [],
    steps: [fixture.input.steps[0]!, { ...fixture.input.steps[1]!, occurrenceId: second.id }] };
  const plan = planEditorialCueRetimeBatch(project, request);
  expect(plan.project).toBe(project);
  expect(plan.receipt).toMatchObject({ status: 'blocked', conflict: { step: 2 } });
  expect(plan.alternative?.receipt).toMatchObject({ kind: 'retain-occurrence', acceptedDeltaFrames: 0, steps: [{ fromFrame: 2, toFrame: 4 }] });
  expect(editorialClock(plan.alternative!.project).spans[1]).toEqual(editorialClock(project).spans[1]);
  const noAlternative = planEditorialCueRetimeBatch(project, { ...request, protectedFrames: [
    { startFrame: 2, endFrame: 24, reason: 'manual-edit' }, { startFrame: 24, endFrame: 48, reason: 'approved-cut' },
  ] });
  expect(noAlternative.project).toBe(project);
  expect(noAlternative.receipt.status).toBe('blocked');
  expect(noAlternative.alternative).toBeUndefined();
});

it('keeps the original blocked receipt if optional voiced-variant projection cannot be verified', () => {
  const fixture = editorialSecondaryRetimeFixture();
  const baseline = planEditorialCueRetimeBatch(fixture.project, fixture.input);
  expect(baseline.receipt.status).toBe('blocked');
  expect(baseline.alternative).toBeDefined();
  const projection = vi.spyOn(editorialMix, 'selectExportAudioGroups').mockImplementation(() => {
    throw Error('Cannot verify optional alternate mix');
  });
  try {
    const blocked = planEditorialCueRetimeBatch(fixture.project, fixture.input);
    expect(projection).toHaveBeenCalled();
    expect(blocked.project).toBe(fixture.project);
    expect(blocked.receipt).toEqual(baseline.receipt);
    expect(blocked.alternative).toBeUndefined();
  } finally { projection.mockRestore(); }
});
