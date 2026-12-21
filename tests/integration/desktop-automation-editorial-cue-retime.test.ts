import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('moves only the second of three replay occurrences on the output frame clock and preserves locked sound on reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-local-cue-retime-'));
  const root = path.join(dir, '第二遍重放.pandastage');
  try {
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '第二遍重放' });
    const base = buildProject(), sequenceId = randomUUID(), soundId = randomUUID(), follow = randomUUID(), fixed = randomUUID();
    const occurrences = [1, .5, .5, .25].map(rate => ({ id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, rate }));
    const fixture = ProjectSchema.parse({ ...base, id: created.id, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '复核', occurrences }],
      assets: [...base.assets, { id: soundId, name: '原声', kind: 'audio', mimeType: 'audio/wav',
        durationMs: 1500, relativePath: 'sound.wav' }],
      shots: base.shots.map(shot => ({ ...shot, audioClips: [follow, fixed].map((id, index) => ({
        id, assetId: soundId, name: '同名声', startMs: 450 + 150 * index, endMs: 500 + 150 * index, volume: 1, offsetMs: 0, role: 'sfx',
      })) })),
    });
    const marked = setEffectMarker(fixture, IDS.shot, { name: '接点', timeMs: 500 });
    const bound = bindEffectCue(marked.project, IDS.shot, { name: '动作接点', driver: { kind: 'marker', id: marked.marker.id },
      layerIds: [], eventIds: [], audioClipIds: [follow, fixed], lockedAudioClipIds: [fixed] });
    editor.open(root, bound.project);
    const sessionId = randomUUID(), occurrenceId = occurrences[2]!.id;
    const current = () => editor.getSnapshot()!.project;
    const command = (action: 'plan' | 'apply', deltaFrames: number, expectedRevision = editor.getSnapshot()!.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'editorial.cue-retime.' + action, sequenceId, occurrenceId, deltaFrames, cueId: bound.cue.id,
          expectedRevision, session: { sessionId, projectId: created.id, instanceId: editor.getProjectInstanceId() } },
      }), () => false);
    const before = editor.getSnapshot()!;
    expect(command('plan', 2)).toMatchObject({ ok: true, data: {
      fromFrame: 96, toFrame: 98, frameClock: 'project-editing', fps: 24, fromMs: 500, toMs: 542, rate: .5, occurrenceId, changed: false, wouldChange: true,
      fixed: [{ id: fixed, beforeMs: 600, afterMs: 600 }], following: [{ id: follow, beforeMs: 450, afterMs: 492 }],
    } });
    expect(command('apply', 40)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editor.getSnapshot()).toBe(before);
    expect(command('apply', 2)).toMatchObject({ ok: true, data: { changed: true } });
    expect(command('apply', 2, before.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const verify = (project: Project) => {
      expect(project.shots).toEqual(bound.project.shots);
      const spans = editorialClock(project).spans;
      expect(spans.map(span => [span.rate, span.shot.effectCues?.[0]?.lastDriverMs, span.shot.audioClips[0]?.startMs,
        span.shot.audioClips[1]?.startMs])).toEqual([[1, 500, 450, 600], [.5, 500, 450, 600], [.5, 542, 492, 600], [.25, 500, 450, 600]]);
      expect(spans.filter(span => span.occurrence?.takeId).map(span => span.occurrence?.id)).toEqual([occurrenceId]);
    };
    verify(current());
    expect(editor.undo()).toBe(true);
    expect(current().editorialSequences).toEqual(bound.project.editorialSequences);
    expect(current().shotTakes).toEqual(bound.project.shotTakes);
    expect(editor.redo()).toBe(true);
    await projects.save(root, current());
    verify((await projects.openReadOnly(root)).project);

    const mixed = ProjectSchema.parse({ ...bound.project, editorialSequences: bound.project.editorialSequences!.map(sequence => ({
      ...sequence, occurrences: sequence.occurrences.map(row => row.id === occurrenceId ? { ...row,
        transitionIn: { kind: 'dissolve', durationMs: 500 } } : row),
    })) });
    editor.open(root, mixed);
    const beforeMix = editor.getSnapshot();
    // Driver remains outside the transition, but the leading following
    // sound (450 → 242 ms) would enter its first 250 ms of source overlap.
    expect(command('plan', -10)).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('转场独占范围') });
    expect(command('apply', -10)).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('转场独占范围') });
    expect(editor.getSnapshot()).toBe(beforeMix);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
