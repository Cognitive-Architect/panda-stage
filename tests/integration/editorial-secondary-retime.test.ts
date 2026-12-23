import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { EditorialCueRetimeBatch } from '../../src/domain/models/editorialCueRetimeBatch';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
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
