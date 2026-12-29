import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import type { Project } from '../../src/domain/models/project';
import type { PropHandoff } from '../../src/domain/models/propHandoff';
import { LayerService } from '../../src/domain/services/LayerService';
import { ShotService } from '../../src/domain/services/ShotService';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { mouthFixture } from '../helpers/propMouthFixture';

it('rechecks nearby grip candidates on adoption and previews a constraint without writing', () => {
  const { project, shotId, input } = handoffFixture();
  const shot = project.shots.find(row => row.id === shotId)!;
  const marks = shot.layers.find(l => l.id === input.propId)!.contactMarks!;
  marks.push({ ...structuredClone(marks[1]!), id: randomUUID() });
  marks[1]!.start.x += 40;
  const sessionId = randomUUID(), preview = vi.fn(() => true);
  editor.open('/reach.pandastage', project);
  try {
    const run = (name: 'prop.handoff.plan' | 'prop.handoff.apply') =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: editor.getSnapshot()!.revision, shotId, input, reach: { posture: 'unknown', maxOfferPx: 0 },
          ...(name === 'prop.handoff.plan' && { previewInEditor: true }) },
      }), preview);
    const before = editor.getSnapshot()!;
    expect(run('prop.handoff.plan')).toMatchObject({ ok: true, data: { chosen: '换握点', previewed: true } });
    expect(editor.getSnapshot()).toBe(before);
    expect(run('prop.handoff.apply')).toMatchObject({ ok: true, data: { chosen: '换握点', status: 'applied' } });
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    const far = structuredClone(project);
    far.shots.find(s => s.id === shotId)!.layers.find(l => l.id === input.second.actorId)!.x -= 200;
    editor.open('/far.pandastage', far);
    const original = editor.getSnapshot()!;
    expect(run('prop.handoff.plan')).toMatchObject({ ok: true, data: { status: 'constraint', previewed: true,
      firstMiss: input.second.graspFrame, changed: false } });
    expect(run('prop.handoff.apply')).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(original);
  } finally { editor.clear(); }
});

it.each([false, true])('aligns an animated pair without changing the actor (palm hold %s)', carry => {
  const { project, shotId, input: baseInput, palm } = mouthFixture();
  const input = carry ? { ...baseInput, palmHold: { markId: palm.id, releaseFrame: 9 } } : baseInput;
  const sessionId = randomUUID(), preview = vi.fn(() => true);
  editor.open('/mouth-shell.pandastage', project);
  try {
    const before = editor.getSnapshot()!;
    const run = (name: 'prop.mouth-action.plan' | 'prop.mouth-action.apply') =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: before.revision, shotId, input, ...(name === 'prop.mouth-action.plan' && { previewInEditor: true }) },
      }), preview);
    const alignedLayerIds = [input.propId, ...input.companionIds];
    expect(run('prop.mouth-action.plan')).toMatchObject({ ok: true, data: { status: 'planned', mode: 'align-authored',
      previewed: true, alignedLayerIds, maxMouthGapPx: expect.any(Number),
      ...(carry && { palmHold: { releaseFrame: 9, maxEditGapPx: expect.closeTo(0, 6), maxExportGapPx: expect.any(Number) } }) } });
    expect(editor.getSnapshot()).toBe(before);
    expect(run('prop.mouth-action.apply')).toMatchObject({ ok: true, data: { status: 'applied', alignedLayerIds } });
    const actor = (project: typeof before.project) => project.shots[0]!.layers.find(l => l.id === input.actorId);
    expect(actor(editor.getSnapshot()!.project)).toEqual(actor(before.project));
    expect(run('prop.mouth-action.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    editor.undo();
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
  } finally { editor.clear(); }
});

it('previews both release orders, applies only the accepted cut, and preserves editable hand paths on native reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-prop-handoff-'));
  const root = path.join(dir, '争抢.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '鸡腿' });
    const { project, shotId, input } = handoffFixture();
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    const duration = project.shots.find(row => row.id === shotId)!.durationMs;
    await projects.save(root, { ...project, id: created.project.id, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '交接剪辑', occurrences: [
        { id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: duration },
      ] }] });
    const editorialCut = { sequenceId, occurrenceId, frame: 8 };
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID(), preview = vi.fn(() => true);
    const run = (name: 'prop.handoff.plan' | 'prop.handoff.apply', reversed = false, requestPreview = true) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: before.revision, shotId, input: reversed ? { ...input, editorialCut,
            first: { ...input.first, releaseFrame: 10 }, second: { ...input.second, releaseFrame: 7 } } : { ...input, editorialCut },
          ...(name === 'prop.handoff.plan' && requestPreview && { previewInEditor: true }) },
      }), preview);
    expect(run('prop.handoff.plan')).toMatchObject({ ok: true, data: { status: 'planned', previewed: true } });
    expect(run('prop.handoff.plan', true)).toMatchObject({ ok: true, data: { status: 'planned', previewed: true } });
    expect(run('prop.handoff.plan', false, false)).toMatchObject({ ok: true, data: { status: 'planned', previewed: false } });
    expect(preview).toHaveBeenCalledTimes(2);
    expect(editor.getSnapshot()).toBe(before);
    expect(run('prop.handoff.apply', true)).toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(run('prop.handoff.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    const shot = reopened.shots.find(row => row.id === shotId)!;
    const prop = shot.layers.find(row => row.id === input.propId)!;
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(8)).parentLayerId).toBe(input.first.actorId);
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(10)).parentLayerId).toBeUndefined();
    expect(shot.layers.find(row => row.id === input.second.actorId)?.endEffectorLocks?.[0]?.targetSamples?.length).toBe(6);
    expect(reopened.characters).toEqual(before.project.characters);
    const clock = editorialClock(reopened);
    expect(clock.spans).toHaveLength(2);
    expect(clock.spans[0]?.endMs).toBe(frameTimeMs(8));
    expect(clock.spans[1]?.sourceInMs).toBe(frameTimeMs(8));
    expect(clock.spans[1]?.shot.id).not.toBe(shotId);
    expect(clock.durationMs).toBe(duration);
    expect(clock.spans[1]?.shot.layers.some(row => row.endEffectorLocks?.some(lock => lock.targetSamples?.length))).toBe(true);

    editor.open(root, reopened);
    const beforeReorder = editor.getSnapshot()!;
    const revise = (frame: number) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'prop.handoff.apply', session: { sessionId, projectId: beforeReorder.project.id,
        instanceId: editor.getProjectInstanceId() }, expectedRevision: editor.getSnapshot()!.revision, shotId,
        input: { ...input, editorialCut: { ...editorialCut, frame } } },
    }), preview);
    expect(revise(9)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editor.getSnapshot()).toBe(beforeReorder);
    expect(revise(8)).toMatchObject({ ok: true, data: { status: 'applied' } });
    const changed = editor.getSnapshot()!.project, updatedClock = editorialClock(changed);
    expect(updatedClock.spans.map(span => [span.occurrence?.id, span.shot.id, span.sourceInMs, span.sourceOutMs]))
      .toEqual(clock.spans.map(span => [span.occurrence?.id, span.shot.id, span.sourceInMs, span.sourceOutMs]));
    const link = prop.contactPasses?.[0]?.handoffLink;
    if (link?.kind !== 'editorial') throw new Error('missing cross-cut ledger');
    const rightSecond = link.actorPairs.find(pair => pair.left === input.second.actorId)?.right;
    const rightFirst = link.actorPairs.find(pair => pair.left === input.first.actorId)?.right;
    for (const span of updatedClock.spans) {
      const asset = prop.source.kind === 'asset' ? prop.source.assetId : '';
      const visibleProps = evaluateShotAtTime(span.shot, frameTimeMs(8), changed).layers.filter(row =>
        row.visible && span.shot.layers.some(item => item.id === row.id && item.source.kind === 'asset' && item.source.assetId === asset));
      expect(visibleProps).toHaveLength(1);
      const chosenProp = span.shot.layers.find(row => row.id === visibleProps[0]!.id)!;
      expect(resolveLayerParentBindingAtTime(chosenProp, frameTimeMs(8)).parentLayerId)
        .toBe(span.shot.id === shotId ? input.second.actorId : rightSecond);
    }
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(beforeReorder.project);
    expect(editor.redo()).toBe(true);
    const alternateId = randomUUID();
    const withUnrelated = new ShotService().duplicate(changed, shotId);
    const unrelatedShot = withUnrelated.shots.find(row => !changed.shots.some(old => old.id === row.id))!;
    const staged = { ...withUnrelated,
      activeEditorialSequenceId: alternateId, editorialSequences: [...changed.editorialSequences!, {
        id: alternateId, name: '无关剪辑', occurrences: [{
          id: randomUUID(), shotId: unrelatedShot.id, sourceInMs: 0, sourceOutMs: unrelatedShot.durationMs,
        }],
      }] };
    editor.open(root, staged);
    const beforePreview = editor.getSnapshot()!;
    const show = vi.fn<(project: Project) => boolean>(() => true);
    expect(executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'prop.handoff.plan', session: { sessionId, projectId: staged.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: beforePreview.revision, shotId, input: { ...input, editorialCut }, previewInEditor: true },
    }), show)).toMatchObject({ ok: true, data: { previewed: true } });
    const view = show.mock.calls[0]?.[0];
    expect(view?.activeEditorialSequenceId).toBe(sequenceId);
    expect(mapProjectTime(view!, frameTimeMs(8) + 1).shot?.id).toBe(link.rightShotId);
    expect(editor.getSnapshot()).toBe(beforePreview);
    expect(editor.getSnapshot()?.project.activeEditorialSequenceId).toBe(alternateId);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    const edited = { ...changed, shots: changed.shots.map(row => row.id !== link.rightShotId ? row : {
      ...row, layers: row.layers.map(layer => layer.id !== rightFirst ? layer : { ...layer,
        endEffectorLocks: layer.endEffectorLocks?.map(lock => ({ ...lock, target: { ...lock.target, x: lock.target.x + 1 } })),
      }),
    }) };
    await projects.save(root, edited);
    editor.clear();
    editor.open(root, (await projects.openReadOnly(root)).project);
    const beforeRefusal = editor.getSnapshot();
    expect(revise(8)).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('已手修') });
    expect(editor.getSnapshot()).toBe(beforeRefusal);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});


it('replans an adopted handoff after real save and reopen without trampling a later hand lock edit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-prop-reedit-'));
  const root = path.join(dir, '再排.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '再排' });
    const { project, shotId, input } = handoffFixture();
    await projects.save(root, { ...project, id: created.project.id });
    const reopen = async () => {
      editor.clear();
      editor.open(root, (await projects.openReadOnly(root)).project);
    };
    await reopen();
    const sessionId = randomUUID();
    const apply = (input: ReturnType<typeof handoffFixture>['input']) => {
      const snap = editor.getSnapshot()!;
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'prop.handoff.apply', session: { sessionId, projectId: snap.project.id,
          instanceId: editor.getProjectInstanceId() }, expectedRevision: snap.revision, shotId, input },
      }), () => true);
    };
    expect(apply(input)).toMatchObject({ ok: true, data: { status: 'applied' } });
    await projects.save(root, editor.getSnapshot()!.project);
    await reopen();
    const reversed = { ...input, first: { ...input.first, releaseFrame: 10 }, second: { ...input.second, releaseFrame: 7 } };
    expect(apply(reversed)).toMatchObject({ ok: true, data: { status: 'applied' } });
    const after = editor.getSnapshot()!.project, shot = after.shots.find(row => row.id === shotId)!;
    const prop = shot.layers.find(row => row.id === input.propId)!;
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(8)).parentLayerId).toBe(input.first.actorId);
    const adjusted = { ...after, shots: after.shots.map(row => row.id !== shotId ? row : {
      ...row, layers: row.layers.map(layer => layer.id !== input.first.actorId ? layer : {
        ...layer, endEffectorLocks: layer.endEffectorLocks?.map(lock => ({ ...lock, target: { ...lock.target, x: lock.target.x + 2 } })),
      }),
    }) };
    await projects.save(root, adjusted);
    await reopen();
    const beforeConflict = editor.getSnapshot();
    expect(apply(input)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editor.getSnapshot()).toBe(beforeConflict);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});


it('recalculates explicit next-shot flight carry after save/reopen and refuses edited target base position', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-prop-carry-reedit-'));
  const root = path.join(dir, '接续.pandastage');
  try {
    const projects = new ProjectService(), created = await projects.create(root, { name: '接续' });
    const { project, shotId, input } = handoffFixture();
    const bounded = { ...project, id: created.project.id, shots: project.shots.map(row => row.id !== shotId ? row : {
      ...row, durationMs: frameTimeMs(15),
    }) };
    const source = bounded.shots.find(row => row.id === shotId)!;
    const staged = new ShotService().duplicate(bounded, shotId);
    const right = staged.shots[staged.shots.findIndex(row => row.id === shotId) + 1]!;
    const propId = right.layers[source.layers.findIndex(row => row.id === input.propId)]!.id;
    const cut = { shotId: right.id, propId, afterFrame: 14, ownerId: null, carry: true as const };
    await projects.save(root, staged);
    const reopen = async () => {
      editor.clear();
      editor.open(root, (await projects.openReadOnly(root)).project);
    };
    await reopen();
    const sessionId = randomUUID();
    const apply = (reversed: boolean, carry = true) => {
      const snap = editor.getSnapshot()!;
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name: 'prop.handoff.apply', session: { sessionId, projectId: snap.project.id,
          instanceId: editor.getProjectInstanceId() }, expectedRevision: snap.revision, shotId,
          input: { ...input, cut: { ...cut, carry: carry ? true : undefined }, ...(reversed && {
            first: { ...input.first, releaseFrame: 10 }, second: { ...input.second, releaseFrame: 7 }, releasePush: { x: 9, y: -3 },
          }) },
        },
      }), () => true);
    };
    expect(apply(false)).toMatchObject({ ok: true, data: { transfer: { carried: true } } });
    await projects.save(root, editor.getSnapshot()!.project);
    await reopen();
    const unshared = editor.getSnapshot()!.project;
    const beforeModeChange = editor.getSnapshot();
    expect(apply(true, false)).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('核对模式') });
    expect(editor.getSnapshot()).toBe(beforeModeChange);
    await projects.save(root, { ...unshared, editorialSequences: [1].map(i => ({
      id: randomUUID(), name: '接续引用 ' + i, occurrences: [{
        id: randomUUID(), shotId: right.id, sourceInMs: 0, sourceOutMs: right.durationMs,
      }],
    })) });
    await reopen();
    const shared = editor.getSnapshot();
    expect(apply(true)).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('复用') });
    expect(editor.getSnapshot()).toBe(shared);
    const validSequenceId = randomUUID();
    await projects.save(root, { ...unshared, activeEditorialSequenceId: validSequenceId, editorialSequences: [{
      id: validSequenceId, name: '唯一真实接续', occurrences: [{
        id: randomUUID(), shotId, sourceInMs: 0, sourceOutMs: source.durationMs,
      }, {
        id: randomUUID(), shotId: right.id, sourceInMs: 0, sourceOutMs: right.durationMs,
      }],
    }] });
    await reopen();
    expect(apply(true)).toMatchObject({ ok: true, data: { transfer: { carried: true } } });
    const changed = editor.getSnapshot()!.project;
    const currentSource = changed.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!;
    expect(resolveLayerParentBindingAtTime(currentSource, frameTimeMs(8)).parentLayerId).toBe(input.first.actorId);
    const rightLayer = changed.shots.find(row => row.id === right.id)!.layers.find(row => row.id === propId)!;
    await projects.save(root, { ...changed, shots: changed.shots.map(row => row.id !== right.id ? row : {
      ...row, layers: row.layers.map(layer => layer.id !== propId ? layer : { ...layer, x: rightLayer.x + 1 }),
    }) });
    await reopen();
    const before = editor.getSnapshot();
    expect(apply(false)).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('基准已手修') });
    expect(editor.getSnapshot()).toBe(before);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});


it('hands one prop from giver to receiver and then holds the authored placement when both performers move away', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-prop-place-'));
  const root = path.join(dir, '放下帐篷.pandastage');
  try {
    const projects = new ProjectService(), layers = new LayerService();
    const { project: created } = await projects.create(root, { name: '放下帐篷' });
    const { project, shotId, input } = handoffFixture();
    await projects.save(root, { ...project, id: created.id });
    editor.open(root, (await projects.openReadOnly(root)).project);
    const initial = editor.getSnapshot()!;
    const stationary = { ...input, leadSwitchFrame: undefined, releasePush: undefined, releaseMode: 'place' as const };
    const sessionId = randomUUID();
    const run = (name: 'prop.handoff.plan' | 'prop.handoff.apply', candidate: PropHandoff = stationary) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
        command: { name, session: { sessionId, projectId: created.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: editor.getSnapshot()!.revision, shotId, input: candidate },
      }), () => false);
    expect(run('prop.handoff.plan', { ...stationary, releasePush: { x: 2, y: 0 } }))
      .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(run('prop.handoff.plan')).toMatchObject({ ok: true, data: { releaseMode: 'place', velocity: { x: 0, y: 0 },
      changes: [{ frame: 1, ownerId: input.first.actorId }, { frame: 7, ownerId: input.second.actorId },
        { frame: 10, ownerId: null }] } });
    expect(editor.getSnapshot()).toBe(initial);
    expect(run('prop.handoff.apply')).toMatchObject({ ok: true, data: { status: 'applied', changed: true } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(initial.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    const saved = (await projects.openReadOnly(root)).project;
    const findShot = (from: Project) => from.shots.find(row => row.id === shotId)!;
    const prop = findShot(saved).layers.find(layer => layer.id === input.propId)!;
    expect(prop.contactPasses?.[0]?.handoffTiming?.releaseMode).toBe('place');
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(6)).parentLayerId).toBe(input.first.actorId);
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(7)).parentLayerId).toBe(input.second.actorId);
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(10)).parentLayerId).toBeUndefined();
    const transform = (from: Project, frame: number) => {
      const visible = evaluateShotAtTime(findShot(from), frameTimeMs(frame), from).layers.filter(layer => layer.id === prop.id && layer.visible);
      expect(visible).toHaveLength(1);
      return evaluatedLayerWorldMatrix(visible[0]!);
    };
    const close = (a: ReturnType<typeof transform>, b: ReturnType<typeof transform>) => {
      for (const channel of ['a', 'b', 'c', 'd', 'tx', 'ty'] as const) expect(a[channel]).toBeCloseTo(b[channel]);
    };
    close(transform(saved, 6), transform(saved, 7));
    close(transform(saved, 10), transform(saved, 14));
    const giverMoved = layers.updatePosition(saved, shotId, input.first.actorId, { x: 850, y: 550 });
    close(transform(saved, 8), transform(giverMoved, 8));
    const bothMoved = layers.updatePosition(giverMoved, shotId, input.second.actorId, { x: 900, y: 700 });
    close(transform(saved, 11), transform(bothMoved, 11));
    close(transform(saved, 14), transform(bothMoved, 14));

    // A legal millisecond visibility event can flicker between both
    // preview samples. Project root pose keys themselves are frame-aligned.
    const releaseTime = frameTimeMs(input.second.releaseFrame);
    const pulse: Project = { ...initial.project, shots: initial.project.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, timelineEvents: [...shot.timelineEvents, ...[16, 19].map((offset, index) => ({
        id: randomUUID(), layerId: prop.id, type: 'visibility' as const, startMs: releaseTime + offset,
        endMs: releaseTime + offset, visible: index === 1,
      }))],
    }) };
    editor.open(root, pulse);
    const beforeConflict = editor.getSnapshot();
    expect(run('prop.handoff.plan')).toMatchObject({ ok: false, code: 'COMMAND_FAILED',
      message: expect.stringContaining(`${releaseTime + 16} ms`) });
    expect(editor.getSnapshot()).toBe(beforeConflict);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    // An opacity event doesn't flip the evaluator's visibility flag.
    const fadeEnd = releaseTime + 18;
    const transparent: Project = { ...initial.project, shots: initial.project.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, timelineEvents: [...shot.timelineEvents, {
        id: randomUUID(), layerId: prop.id, type: 'opacity' as const, startMs: fadeEnd - 2,
        endMs: fadeEnd, from: 1, to: 0, easing: 'linear' as const,
      }],
    }) };
    expect(evaluateShotAtTime(findShot(transparent), fadeEnd, transparent).layers.find(layer => layer.id === prop.id))
      .toMatchObject({ visible: true, opacity: 0 });
    editor.open(root, transparent);
    const beforeOpacity = editor.getSnapshot();
    expect(run('prop.handoff.apply')).toMatchObject({ ok: false, code: 'COMMAND_FAILED',
      message: expect.stringContaining(`${fadeEnd} ms`) });
    expect(editor.getSnapshot()).toBe(beforeOpacity);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
