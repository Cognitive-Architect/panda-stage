import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import type { EditorialCueRetimeBatch } from '../../src/domain/models/editorialCueRetimeBatch';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { planEditorialCueRetime } from '../../src/domain/services/EditorialCueRetimeService';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('rehearses two native moves together, locates conflict in a following sound and adopts only the complete safe version', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'editorial-retime-batch-'));
  const root = path.join(folder, 'small-reaction.pandastage');
  try {
    const projects = new ProjectService();
    const { project: created } = await projects.create(root, { name: '接点节奏测试' });
    const base = new ShotService().duplicate(buildProject(), IDS.shot);
    const nextScene = base.shots[1]!.id;
    const [assetId, firstMove, secondMove, firstSfx, secondSfx, fixedSfx, sequenceId, occurrenceId] =
      Array.from({ length: 8 }, () => randomUUID()) as [string, string, string, string, string, string, string, string];
    const seed = ProjectSchema.parse({ ...base, id: created.id, activeEditorialSequenceId: sequenceId,
      assets: [...base.assets, { id: assetId, name: '选定原声', kind: 'audio', mimeType: 'audio/wav', relativePath: 'audio.wav', durationMs: 1200 }],
      shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot,
        timelineEvents: [firstMove, secondMove].map((id, index) => ({ id, type: 'move', layerId: IDS.layerChar,
          startMs: index ? 400 : 100, endMs: index ? 500 : 200, from: { x: 0, y: 0 }, to: { x: 20, y: 0 } })),
        audioClips: [{ id: firstSfx, startMs: 75, endMs: 110 }, { id: secondSfx, startMs: 370, endMs: 420 },
          { id: fixedSfx, startMs: 590, endMs: 640 }].map(row => ({
          ...row, assetId, role: 'sfx', name: '同名效果声', volume: 1, offsetMs: 0,
        })),
      }),
      editorialSequences: [{ id: sequenceId, name: '反应续作', occurrences: [
        { id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
        { id: randomUUID(), shotId: nextScene, sourceInMs: 0, sourceOutMs: 1000 },
      ] }],
    });
    const spoken = new DialogueService().createManyTimed(seed, { shotId: IDS.shot, lines: [{
      text: '原对白节奏不动。', speakerType: 'character', characterId: IDS.character,
      audioAssetId: assetId, startMs: 720, endMs: 800, audioEndMs: 800, offsetMs: 500,
    }] });
    const marked = setEffectMarker(spoken.project, IDS.shot, { name: '留住认可落脚', timeMs: 850 });
    const one = bindEffectCue(marked.project, IDS.shot, { name: '晚躲', driver: { kind: 'event', id: firstMove, edge: 'start' },
      layerIds: [], eventIds: [], audioClipIds: [firstSfx] });
    const two = bindEffectCue(one.project, IDS.shot, { name: '停后收腿', driver: { kind: 'event', id: secondMove, edge: 'start' },
      layerIds: [], eventIds: [], audioClipIds: [secondSfx, fixedSfx], lockedAudioClipIds: [fixedSfx] });
    editor.open(root, two.project);
    const sessionId = randomUUID();
    const current = () => editor.getSnapshot()!.project;
    const safe: EditorialCueRetimeBatch = { sequenceId, steps: [
      { occurrenceId, cueId: one.cue.id, deltaFrames: 2 },
      { occurrenceId, cueId: two.cue.id, deltaFrames: 3 },
    ], protectedFrames: [
      { startFrame: 24, endFrame: 25, reason: 'approved-cut' },
      { startFrame: 17, endFrame: 20, reason: 'original-voice' },
      { startFrame: 20, endFrame: 22, reason: 'support' },
    ] };
    let previewProject: Project | undefined;
    let previewRange: 'shot' | 'project' | undefined;
    const call = (kind: 'plan' | 'apply', input: EditorialCueRetimeBatch,
      preview?: 'candidate' | 'original', expectedRevision = editor.getSnapshot()!.revision) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(),
        deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'editorial.cue-retime-batch.' + kind, expectedRevision, input, ...(preview ? { preview } : {}),
          session: { sessionId, projectId: created.id, instanceId: editor.getProjectInstanceId() } },
      }), (model, _shotId, range) => {
        previewProject = model; previewRange = range;
        return true;
      });
    const before = editor.getSnapshot()!;
    const soundConflict: EditorialCueRetimeBatch = { ...safe, protectedFrames: [
      { startFrame: 8, endFrame: 9, reason: 'manual-edit' },
    ] };
    expect(call('plan', soundConflict, 'candidate')).toMatchObject({ ok: true, data: {
      status: 'blocked', checkedSteps: 1, previewed: false, changed: false,
      conflict: { kind: 'protected-frame', step: 2, occurrenceId, cueId: two.cue.id,
        sweep: { kind: 'audio', id: secondSfx, startFrame: 8 }, protectedFrame: { startFrame: 8, endFrame: 9, reason: 'manual-edit' } },
    } });
    expect(previewProject).toBeUndefined();
    expect(call('apply', soundConflict)).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
    expect(call('plan', soundConflict, 'original')).toMatchObject({ ok: true, data: {
      status: 'blocked', previewed: 'original', changed: false,
    } });
    expect(previewRange).toBe('project');
    expect(previewProject).toBe(before.project);

    const interacting: EditorialCueRetimeBatch = { ...safe, steps: [safe.steps[0]!, { ...safe.steps[1]!, deltaFrames: -4 }],
      protectedFrames: [] };
    // This second move fits the original, but not the staged first move on the same native channel.
    expect(planEditorialCueRetime(before.project, { sequenceId, ...interacting.steps[1]! }).receipt.changed).toBe(true);
    expect(call('plan', interacting, 'candidate')).toMatchObject({ ok: true, data: {
      status: 'blocked', checkedSteps: 1, changed: false, previewed: false,
      conflict: { kind: 'native', step: 2, message: expect.stringContaining('重叠') },
    } });
    expect(call('apply', interacting)).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });

    const cut = { ...safe, steps: [safe.steps[0]!, { ...safe.steps[1]!, deltaFrames: 40 }] };
    expect(call('plan', cut)).toMatchObject({ ok: true, data: { status: 'blocked',
      conflict: { kind: 'native', step: 2, message: expect.stringContaining('切点') } } });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    expect(call('plan', safe, 'candidate')).toMatchObject({ ok: true, data: {
      status: 'ready', checkedSteps: 2, previewed: 'candidate', changed: false, wouldChange: true,
      steps: [{ occurrenceId, cueId: one.cue.id, fromFrame: 3, toFrame: 5, previousTakeId: null },
        { occurrenceId, cueId: two.cue.id, fromFrame: 10, toFrame: 13, previousTakeId: null }],
    } });
    const verify = (project: Project) => {
      expect(project.shots).toEqual(two.project.shots);
      const [first, next] = editorialClock(project).spans;
      expect(next?.startMs).toBe(1000);
      expect(next?.shot.id).toBe(nextScene);
      expect(first?.shot.timelineEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: firstMove, startMs: 208, endMs: 308 }),
        expect.objectContaining({ id: secondMove, startMs: 541, endMs: 641 }),
      ]));
      expect(first?.shot.effectCues?.map(row => row.lastDriverMs)).toEqual([208, 541]);
      expect(first?.shot.timelineMarkers).toEqual(two.project.shots[0]!.timelineMarkers);
      expect(first?.shot.dialogues).toEqual(two.project.shots[0]!.dialogues);
      expect(first?.shot.audioClips).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: firstSfx, startMs: 183 }), expect.objectContaining({ id: secondSfx, startMs: 511 }),
        two.project.shots[0]!.audioClips.find(row => row.id === fixedSfx),
        two.project.shots[0]!.audioClips.find(row => row.id === spoken.audioClipIds[0]),
      ]));
      expect(project.shotTakes?.[0]?.takes).toHaveLength(2); // original + final, no intermediate Take
    };
    verify(previewProject!);
    expect(current()).toBe(before.project);
    expect(call('apply', safe)).toMatchObject({ ok: true, data: { status: 'ready', changed: true, takes: [{ occurrenceId, takeId: expect.any(String) }] } });
    expect(call('apply', safe, undefined, before.revision)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    verify(current());
    expect(editor.undo()).toBe(true);
    expect(current()).toEqual(before.project);
    expect(editor.redo()).toBe(true);
    verify(current());
    await projects.save(root, current());
    verify((await new ProjectService().openReadOnly(root)).project);

    const gap = ProjectSchema.parse({ ...two.project, editorialSequences: two.project.editorialSequences?.map(sequence => ({
      ...sequence, occurrences: sequence.occurrences.map(row => row.id === occurrenceId ?
        { ...row, exchange: { gap: true } } : row),
    })) });
    editor.open(root, gap);
    const gapBefore = editor.getSnapshot();
    expect(() => planEditorialCueRetime(gap, { sequenceId, ...safe.steps[0]! })).toThrow('交换占位');
    expect(call('plan', safe, 'candidate')).toMatchObject({ ok: true, data: { status: 'blocked', previewed: false, changed: false,
      checkedSteps: 0, conflict: { kind: 'native', step: 1, message: expect.stringContaining('交换占位') } } });
    expect(call('apply', safe)).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
    expect(editor.getSnapshot()).toBe(gapBefore);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
}, 25_000);
