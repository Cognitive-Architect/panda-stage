import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, resolveLayerVisualParts, type Project } from '../../src/domain';
import type { EditorialCueRetimeBatch } from '../../src/domain/models/editorialCueRetimeBatch';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { exportFrameTimeMs } from '../../src/domain/timeline/frame-grid';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { planEditorialCueRetime } from '../../src/domain/services/EditorialCueRetimeService';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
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

it.each([
  { rate: 4, protectedFrame: 6, firstFromFrame: 3, firstToFrame: 2, starts: [500, 1700], ends: [1001, 1900] },
  { rate: 0.5, protectedFrame: 7, firstFromFrame: 2, firstToFrame: 1, starts: [42, 210], ends: [72, 253] },
])('guards the sampled $rate x event at its source boundary, without blocking the next frame',
  ({ rate, protectedFrame, firstFromFrame, firstToFrame, starts, ends }) => {
  const linkedShake = rate === 0.5 ? randomUUID() : undefined;
  const [sequenceId, occurrenceId, firstMove, secondMove, assetId, firstSfx, secondSfx] =
    Array.from({ length: 7 }, () => randomUUID()) as [string, string, string, string, string, string, string];
  const base = new ShotService().setDuration(buildProject(), IDS.shot, 3500);
  const seed = ProjectSchema.parse({ ...base, fps: 24, activeEditorialSequenceId: sequenceId,
    assets: [...base.assets, { id: assetId, name: '保留音效', kind: 'audio', mimeType: 'audio/wav', relativePath: 'audio.wav', durationMs: 1200 }],
    shots: base.shots.map(shot => ({ ...shot, audioClips: [firstSfx, secondSfx].map((id, index) => ({
      id, name: '保留音效', assetId, role: 'sfx', startMs: 2500 + 200 * index, endMs: 2600 + 200 * index, volume: 1, offsetMs: 0,
    })), timelineEvents: [
      { id: firstMove, type: 'move', layerId: IDS.layerChar, startMs: starts[0], endMs: ends[0],
        from: { x: 0, y: 0 }, to: { x: 2000, y: 0 } },
      { id: secondMove, type: 'move', layerId: IDS.layerChar, startMs: starts[1], endMs: ends[1],
        from: { x: 2000, y: 0 }, to: { x: 2100, y: 0 } },
      ...(linkedShake ? [{ id: linkedShake, type: 'shake', layerId: IDS.layerChar, startMs: 100, endMs: 146,
        amplitudeX: 20, amplitudeY: 0, frequencyHz: 5 }] : []),
    ] })),
    editorialSequences: [{ id: sequenceId, name: '快速演法', occurrences: [
      { id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 3500, rate },
    ] }],
  });
  const bind = (project: Project, id: string, sfx: string) => bindEffectCue(project, IDS.shot, { name: id,
    driver: { kind: 'event', id, edge: 'start' }, layerIds: [], eventIds: id === firstMove && linkedShake ? [linkedShake] : [], audioClipIds: [sfx], lockedAudioClipIds: [sfx] });
  const first = bind(seed, firstMove, firstSfx);
  const second = bind(first.project, secondMove, secondSfx);
  try {
    editor.open('C:/tmp/fast-editorial.pandastage', second.project);
    const snapshot = editor.getSnapshot()!;
    const sessionId = randomUUID();
    const scoped = (frame: number): EditorialCueRetimeBatch => ({ sequenceId, steps: [
      { occurrenceId, cueId: first.cue.id, deltaFrames: -1 },
      { occurrenceId, cueId: second.cue.id, deltaFrames: +1 },
    ], protectedFrames: [{ startFrame: frame, endFrame: frame + 1, reason: 'manual-edit' }] });
    const call = (kind: 'plan' | 'apply', input: EditorialCueRetimeBatch) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(),
        deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'editorial.cue-retime-batch.' + kind, expectedRevision: snapshot.revision, input,
          ...(kind === 'plan' && { preview: 'candidate' }),
          session: { sessionId, projectId: second.project.id, instanceId: editor.getProjectInstanceId() } },
      }), () => true);
    expect(call('plan', scoped(protectedFrame))).toMatchObject({ ok: true, data: { status: 'blocked', previewed: false, changed: false,
      conflict: { kind: 'protected-frame', step: 1, sweep: { kind: 'event', id: linkedShake ?? firstMove, endFrame: protectedFrame + 1 } } } });
    expect(call('apply', scoped(protectedFrame))).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    expect(call('plan', scoped(protectedFrame + 1))).toMatchObject({ ok: true, data: { status: 'ready', changed: false, previewed: 'candidate',
      steps: [{ occurrenceId, cueId: first.cue.id, fromFrame: firstFromFrame, toFrame: firstToFrame }, { occurrenceId, cueId: second.cue.id }] } });
    expect(call('apply', scoped(protectedFrame + 1))).toMatchObject({ ok: true, data: { status: 'ready', changed: true } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    editor.clear();
  }
});

it.each(['visibility', 'flip', 'expression', 'expression-baked', 'character-part-attachment'] as const)(
  'protects later exported %s after moving a switch past its restoring key', variant => {
  const bake = variant === 'expression-baked' ? randomUUID() : undefined;
  const type = variant === 'expression-baked' ? 'expression' : variant;
  const parts = type === 'character-part-attachment' ? characterPartAnimationFixture() : undefined;
  const layerId = parts?.layerId ?? IDS.layerChar;
  const startMs = parts ? 125 : 100, restoreMs = parts ? 167 : 180;
  const firstRestoredFrame = bake ? 15 : 18;
  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const firstMove = randomUUID(), secondMove = randomUUID(), hide = randomUUID(), shake = randomUUID();
  const switchValue = (normal: boolean) => parts ? { type, partId: parts.imagePartId,
    attachment: normal ? { kind: 'inherit' } : { kind: 'source', visual: {
      source: { kind: 'image', assetId: IDS.assetChar2, imageMapping: {
        crop: { x: 0, y: 0, width: 640, height: 640 }, sourceWidth: 640, sourceHeight: 640, exportScale: 1,
      } }, alignment: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    } },
  } : type === 'visibility' ? { type, visible: normal }
    : type === 'flip' ? { type, axis: 'horizontal' as const, flipped: !normal }
      : { type, expressionId: normal ? IDS.expressionNormal : IDS.expressionAngry };
  const base = parts?.project ?? buildProject();
  const seed = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId,
    shots: base.shots.map(shot => ({ ...shot, ...(bake && { layers: shot.layers.map(layer => layer.id === IDS.layerChar
      ? { ...layer, controllerUnboundRanges: [{ controllerId: bake, startMs: 0, endMs: 620 }] } : layer) }), timelineEvents: [
      { id: firstMove, type: 'move', layerId: IDS.layerChar, startMs, endMs: 200,
        from: { x: 0, y: 0 }, to: { x: 20, y: 0 } },
      { id: secondMove, type: 'move', layerId: IDS.layerChar, startMs: 950, endMs: 1000,
        from: { x: 20, y: 0 }, to: { x: 30, y: 0 } },
      { id: shake, type: 'shake', layerId: IDS.layerAsset, startMs: 960, endMs: 1000,
        amplitudeX: 20, amplitudeY: 0, frequencyHz: 5 },
      { id: hide, layerId, startMs, endMs: startMs, ...switchValue(false), ...(bake && { localControllerBakeId: bake }) },
      { id: randomUUID(), layerId, startMs: restoreMs, endMs: restoreMs, ...switchValue(true) },
      { id: randomUUID(), layerId, startMs: 750, endMs: 750, ...switchValue(true), ...(type === 'visibility' && { switchClock: 'frame' }) },
      ...(parts ? [{ id: randomUUID(), layerId, startMs: 250, endMs: 250, ...switchValue(true), partId: parts.graphicPartId }] : []),
    ] })),
    editorialSequences: [{ id: sequenceId, name: '显隐保护', occurrences: [
      { id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1500 },
    ] }],
  });
  const first = bindEffectCue(seed, IDS.shot, { name: '掩藏', driver: { kind: 'event', id: firstMove, edge: 'start' },
    layerIds: [], eventIds: [hide], audioClipIds: [] });
  const second = bindEffectCue(first.project, IDS.shot, { name: '转场步', driver: { kind: 'event', id: secondMove, edge: 'start' },
    layerIds: [], eventIds: [shake], audioClipIds: [] });
  try {
    editor.open('C:/tmp/visibility-retime.pandastage', second.project);
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID();
    const scoped = (frame: number): EditorialCueRetimeBatch => ({ sequenceId, steps: [
      { occurrenceId, cueId: first.cue.id, deltaFrames: 2 }, { occurrenceId, cueId: second.cue.id, deltaFrames: 1 },
    ], protectedFrames: [{ startFrame: frame, endFrame: frame + 1, reason: 'manual-edit' }] });
    const checkFrame = (project: Project, frame: number, original: boolean) => {
      const shot = editorialClock(project).spans[0]!.shot;
      const timeMs = exportFrameTimeMs(frame, project.fps);
      const layer = evaluateFormalExportFrame(project, shot, timeMs, []).evaluatedShot.layers.find(row => row.id === layerId);
      if (parts) {
        const image = resolveLayerVisualParts(project, shot, layer!, timeMs).parts
          .find(row => row.partId.endsWith(':' + parts.imagePartId));
        expect(image?.assetId).toBe(original ? IDS.assetChar : IDS.assetChar2);
      } else if (type === 'visibility') expect(!!layer).toBe(original);
      else if (type === 'flip') expect(layer?.flipX).toBe(!original);
      else expect(layer?.currentExpressionId).toBe(original ? IDS.expressionNormal : IDS.expressionAngry);
    };
    let previewProject: Project | undefined;
    const call = (kind: 'plan' | 'apply', frame: number) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(),
        deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'editorial.cue-retime-batch.' + kind, expectedRevision: before.revision, input: scoped(frame),
          ...(kind === 'plan' && { preview: 'candidate' }),
          session: { sessionId, projectId: second.project.id, instanceId: editor.getProjectInstanceId() } },
      }), project => { previewProject = project; return true; });
    checkFrame(before.project, 12, true);
    if (parts) expect(call('plan', 4)).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
    expect(call('plan', 12)).toMatchObject({ ok: true, data: {
      status: 'blocked', previewed: false, changed: false,
      conflict: { kind: 'protected-frame', step: 1, sweep: { kind: 'event', id: hide, endFrame: firstRestoredFrame },
        protectedFrame: { startFrame: 12, endFrame: 13 } },
    } });
    expect(previewProject).toBeUndefined();
    expect(call('apply', 12)).toMatchObject({ ok: true, data: { status: 'blocked', changed: false } });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    expect(call('plan', firstRestoredFrame)).toMatchObject({ ok: true, data: { status: 'ready', previewed: 'candidate' } });
    checkFrame(previewProject!, 12, false);
    checkFrame(previewProject!, firstRestoredFrame, true);
    if (parts) expect(editorialClock(previewProject!).spans[0]!.shot.timelineEvents.find(row => row.id === hide)?.startMs).toBe(208);
    expect(call('apply', firstRestoredFrame)).toMatchObject({ ok: true, data: { status: 'ready', changed: true } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    editor.clear();
  }
});
