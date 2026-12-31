import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime, ShotService } from '../../src/domain';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from '../unit/domain/testProject';

it.each([false, true])('allows only opted-in isolated work to finish across a revision (liveReview=%s)', async liveReview => {
  vi.useFakeTimers();
  try {
    const project = buildProject(), shot = project.shots[0]!, layer = shot.layers[1]!;
    editorProjectStore.open('live-review.pandastage', project);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const setId = randomUUID();
    const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), () => true);
    const move = { name: 'layer.edit', shotId: shot.id, layerId: layer.id,
      edit: { kind: 'transform', scope: 'base', mode: 'absolute', transform: { x: 730 } } };
    expect(run({ kind: 'start-sequence', planId: setId, shotIds: [shot.id], goal: '站位',
      expectedRevision: editorProjectStore.getSnapshot()!.revision, ...(liveReview && { liveReview }),
      variant: { label: '调整', operations: [move] } })).toMatchObject({ ok: true, data: { status: 'running' } });
    editorProjectStore.editProject(p => ({ ...p, name: '导演手改' }), '改名');
    await vi.advanceTimersByTimeAsync(100);
    expect(run({ kind: 'sequence-status', setId })).toMatchObject({ ok: true,
      data: { status: liveReview ? 'ready' : 'stopped-revision' } });
    const current = editorProjectStore.getSnapshot()!.project;
    expect(current.name).toBe('导演手改');
    expect(current.shots).toEqual(project.shots);
  } finally {
    editorProjectStore.clear();
    vi.useRealTimers();
  }
});

it('returns one background candidate across unsaved edits, combining only safe paths as one undo', async () => {
  vi.useFakeTimers();
  try {
    const project = buildProject(), shot = project.shots[0]!;
    const prop = shot.layers[1]!, actor = shot.layers[2]!;
    editorProjectStore.open('live-review-adoption.pandastage', project);
    const initial = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const setId = randomUUID();
    const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), () => true);
    const data = (action: unknown) => {
      const answer = run(action);
      if (!answer.ok) throw Error(answer.message);
      return answer.data;
    };
    const move = (layerId: string, transform: { x?: number; y?: number }) => ({
      name: 'layer.edit', shotId: shot.id, layerId,
      edit: { kind: 'transform', scope: 'base', mode: 'absolute', transform },
    });
    data({ kind: 'start-sequence', planId: setId, shotIds: [shot.id], goal: '背景生成', liveReview: true,
      expectedRevision: initial.revision, variant: { label: '返回候选', operations: [move(prop.id, { x: 730 }), move(actor.id, { y: 750 })] } });
    editorProjectStore.editProject(p => ({ ...p, name: '导演手改', shots: p.shots.map(s => ({
      ...s, layers: s.layers.map(l => l.id === prop.id ? { ...l, x: 840 } : l),
    })) }), '导演未保存手改');
    await vi.advanceTimersByTimeAsync(100);
    const director = editorProjectStore.getSnapshot()!;
    expect(director.dirty).toBe(true);
    const progress = data({ kind: 'sequence-status', setId });
    expect(progress.status).toBe('ready');
    const candidateId = (progress.candidate as { id: string }).id;
    const comparison = data({ kind: 'compare', setId, candidateIds: [candidateId], includeValues: true });
    expect(comparison.currentRevision).toBe(director.revision);
    const details = (comparison.candidates as Array<{ details: Array<{ path: unknown; before: unknown; current: unknown; after: unknown }> }>)[0]!.details;
    expect(details).toEqual(expect.arrayContaining([
      expect.objectContaining({ before: prop.x, current: 840, after: 730 }),
      expect.objectContaining({ before: actor.y, current: actor.y, after: 750 }),
    ]));
    const pick = { kind: 'combine', setId, label: '无冲突部分', conflictPolicy: 'skip-conflicts',
      picks: [{ candidateId, paths: details.map(row => row.path) }] };
    expect(run({ ...pick, expectedRevision: initial.revision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const combined = data({ ...pick, expectedRevision: director.revision });
    expect(combined).toMatchObject({ appliedCount: 1, skippedConflicts: [details.find(row => row.current === 840)!.path] });
    const partial = (combined.candidate as { id: string }).id;
    expect(data({ kind: 'preview', setId, candidateId: partial, shotId: shot.id })).toMatchObject({ status: 'previewed', candidateId: partial, shotId: shot.id });
    expect(editorProjectStore.getSnapshot()).toBe(director);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(data({ kind: 'confirm', setId, candidateId: partial, expectedRevision: director.revision })).toMatchObject({ changed: true });
    const adopted = editorProjectStore.getSnapshot()!;
    expect(adopted.dirty).toBe(true);
    expect(adopted.project.name).toBe(director.project.name);
    expect(adopted.project.shots[0]!.layers).toEqual(director.project.shots[0]!.layers.map(layer =>
      layer.id === actor.id ? { ...layer, y: 750 } : layer));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(director.project);
    expect(editorProjectStore.redo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(adopted.project);
  } finally {
    editorProjectStore.clear();
    vi.useRealTimers();
  }
});

it('automatically computes 48/49 ordered operations privately and confirms both Shots as one edit', async () => {
  vi.useFakeTimers();
  try {
    const base = buildProject();
    const project = new ShotService().duplicate(base, base.shots[0]!.id);
    const first = project.shots[0]!, last = project.shots[1]!;
    const selected = [first.id, last.id];
    editorProjectStore.open('ordered-rehearsal.pandastage', project);
    const initial = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    let projection: typeof project | undefined;
    const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), preview => { projection = preview; return true; });
    const expectOk = (action: unknown) => {
      const r = run(action);
      if (!r.ok) throw new Error(r.message);
      return r.data;
    };
    const controls = [randomUUID(), randomUUID()];
    const bind = (shot: typeof first, controllerLayerId: string) => {
      const actor = shot.layers.find(layer => layer.source.kind === 'character')!;
      if (actor.source.kind !== 'character') throw new Error('Missing actor');
      return { name: 'layer.controller.create-and-bind', shotId: shot.id, controllerLayerId, timeMs: 0,
        actors: [{ layerId: actor.id, characterId: actor.source.characterId }] };
    };
    const key = (shotId: string, layerId: string, frame: number, x: number) => ({ name: 'layer.keyframe', shotId, layerId,
      edit: { kind: 'upsert', timeMs: frameTimeMs(frame), values: { 'transform.offsetX': x } } });
    const first48 = [bind(first, controls[0]!), bind(last, controls[1]!),
      ...Array.from({ length: 46 }, (_, i) => key(first.id, controls[0]!, i + 1, i + 1))];
    const reaction = key(last.id, controls[1]!, 12, -30);
    const start = (planId: string, operations: unknown[]) => ({ kind: 'start-sequence', planId, shotIds: selected,
      goal: '两镜排演', expectedRevision: initial.revision, variant: { label: '整段', operations } });
    const status = (setId: string) => expectOk({ kind: 'sequence-status', setId });
    const preview = (setId: string, candidateId: string) => expectOk({ kind: 'preview', setId, candidateId, shotId: last.id });
    const readCandidate = (setId: string) => {
      const response = status(setId);
      expect(response).toMatchObject({ status: 'ready', candidate: { id: expect.any(String) } });
      const id = (response.candidate as { id: string }).id;
      expect(id).not.toBe(setId);
      return id;
    };
    const assertObservation = (setId: string, candidateId: string) => {
      const observation = { kind: 'observe', setId, shotId: last.id, expectedRevision: initial.revision };
      const still = expectOk({ ...observation, jobId: randomUUID(), candidateIds: [candidateId],
        samples: { kind: 'times', timesMs: [frameTimeMs(12)] } }).variants as Array<{ changes: unknown[] }>;
      expect(still[0]).toMatchObject({ id: candidateId, label: '整段' });
      expect(still[0]?.changes.length).toBeGreaterThan(0);
      const continuous = expectOk({ ...observation, jobId: randomUUID(), candidateIds: [setId, candidateId],
        continuous: { startFrame: 11, endFrame: 13 } });
      expect(continuous.variants).toEqual([{ id: setId, label: '原版', version: 1, changes: [] }, still[0]]);
      expect(run({ kind: 'confirm', setId, candidateId: setId, expectedRevision: initial.revision }))
        .toMatchObject({ ok: false });
    };
    const release = (setId: string) => expectOk({ kind: 'release', setId });

    // Same effective 48 operations as the ordinary synchronous candidate.
    const sync = expectOk({ kind: 'start', shotIds: selected, goal: '两镜排演', expectedRevision: initial.revision,
      variants: [{ label: '短排基准', operations: first48 }] });
    preview(sync.setId as string, (sync.candidates as Array<{ id: string }>)[0]!.id);
    const reference = projection!;
    release(sync.setId as string);
    const exact = randomUUID();
    expect(expectOk(start(exact, first48))).toMatchObject({ status: 'running', completed: 0, total: 48 });
    await vi.advanceTimersByTimeAsync(24);
    expect(status(exact)).toMatchObject({ status: 'running', completed: 12, remaining: 36 });
    await vi.advanceTimersByTimeAsync(24 * 3);
    expect(status(exact)).toMatchObject({ status: 'ready', completed: 48 });
    const exactCandidate = readCandidate(exact);
    const standard = status(exact);
    expect(expectOk({ kind: 'sequence-status', setId: exact, receiptMode: 'standard' })).toEqual(standard);
    const brief = expectOk({ kind: 'sequence-status', setId: exact, receiptMode: 'brief' });
    expect(brief).toMatchObject({ receiptMode: 'brief', status: 'ready', setId: exact, completed: 48,
      candidate: { id: exactCandidate, changed: (standard.candidate as { changed: number }).changed } });
    expect(brief.candidate).not.toHaveProperty('paths');
    expect(expectOk({ kind: 'sequence-status', setId: exact, receiptMode: 'detailed' })).toMatchObject({
      ...standard, receiptMode: 'detailed', evidenceSummary: { candidateChangeCount: (standard.candidate as { changed: number }).changed },
    });
    expect(expectOk({ kind: 'sequence-status', setId: exact, receiptMode: 'diagnostic' })).toMatchObject({
      ...standard, receiptMode: 'diagnostic', evidenceChecks: { candidate: 'recorded', retainedFailure: 'not-recorded' },
    });
    assertObservation(exact, exactCandidate);
    preview(exact, exactCandidate);
    expect(projection!.shots).toEqual(reference.shots);
    release(exact);

    const failure = randomUUID();
    expectOk(start(failure, [...first48, key(last.id, randomUUID(), 12, -30)]));
    await vi.advanceTimersByTimeAsync(24 * 5);
    expect(status(failure)).toMatchObject({ status: 'failed', completed: 48, failure: { step: 49, operation: 'layer.keyframe' } });
    const failedDiagnostic = expectOk({ kind: 'sequence-status', setId: failure, receiptMode: 'diagnostic' });
    expect(failedDiagnostic).toMatchObject({ status: 'failed', completed: 48, failure: { step: 49, operation: 'layer.keyframe', messageWithheld: true } });
    expect(failedDiagnostic.failure).not.toHaveProperty('message');
    expect(run({ kind: 'preview', setId: failure, candidateId: failure, shotId: last.id })).toMatchObject({ ok: false });
    release(failure);

    const cancelled = randomUUID();
    expectOk(start(cancelled, [...first48, reaction]));
    await vi.advanceTimersByTimeAsync(24);
    expect(status(cancelled)).toMatchObject({ completed: 12 });
    release(cancelled);
    await vi.advanceTimersByTimeAsync(24 * 8);
    expect(run({ kind: 'sequence-status', setId: cancelled })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    const candidate = randomUUID();
    expectOk(start(candidate, [...first48, reaction]));
    await vi.advanceTimersByTimeAsync(24 * 4);
    expect(status(candidate)).toMatchObject({ status: 'running', completed: 48, remaining: 1 });
    expect(run({ kind: 'confirm', setId: candidate, candidateId: candidate, expectedRevision: initial.revision }))
      .toMatchObject({ ok: false });
    await vi.advanceTimersByTimeAsync(24);
    expect(status(candidate)).toMatchObject({ status: 'ready', completed: 49, remaining: 0 });
    const candidateId = readCandidate(candidate);
    expect(expectOk(start(candidate, [...first48, reaction])))
      .toMatchObject({ status: 'ready', candidate: { id: candidateId } });
    assertObservation(candidate, candidateId);
    preview(candidate, candidateId);
    const finalShot = projection!.shots.find(shot => shot.id === last.id)!;
    const projected = evaluateShotAtTime(finalShot, frameTimeMs(12), projection!);
    expect(projected.layers.find(layer => layer.id === controls[1])?.x).toBeCloseTo(project.width / 2 - 30);
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(expectOk({ kind: 'confirm', setId: candidate, candidateId, expectedRevision: initial.revision }))
      .toMatchObject({ changed: true, revision: initial.revision + 1 });
    const applied = editorProjectStore.getSnapshot()!.project;
    expect(applied.shots).toEqual(projection!.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(initial.project);
    expect(editorProjectStore.redo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(applied);
    release(candidate);
  } finally {
    vi.useRealTimers();
  }
});

it('explicitly pauses an active native dependency graph and resumes only the remaining private steps from a retained receipt', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { createRehearsalDraftStore } = await import('../../src/main/ipc/desktop-automation-rehearsal-drafts');
  const { RetainedRehearsalSequenceSchema } = await import('../../src/shared/desktop-automation-api');
  const dir = await mkdtemp(path.join(tmpdir(), 'graph-pause-'));
  const base = buildProject();
  const project = { ...base, assets: base.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })) };
  const shot = project.shots[0]!, layer = shot.layers.find(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId)!;
  const planId = randomUUID();
  vi.useFakeTimers();
  try {
    editorProjectStore.open(dir, project);
    const session = () => ({ sessionId: sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! });
    const sessionId = randomUUID();
    const run = (action: object, retainedSequence?: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session: session(), action }, ...(retainedSequence !== undefined ? { retainedSequence } : {}),
    }), () => false);
    const revision = () => editorProjectStore.getSnapshot()!.revision;
    const operations = Array.from({ length: 13 }, (_, index) => ({ name: 'layer.keyframe', shotId: shot.id, layerId: layer.id,
      edit: { kind: 'upsert', timeMs: frameTimeMs(index + 2), values: { 'transform.offsetX': index + 1 } } }));
    const steps = operations.map(() => ({ id: randomUUID(), dependsOn: [] }));
    expect(run({ kind: 'start-sequence', planId, shotIds: [shot.id], goal: '暂停续排', expectedRevision: revision(), steps,
      variant: { label: '原生动作', operations } })).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(24);
    const pause = run({ kind: 'sequence-retain', setId: planId, expectedRevision: revision(), pause: true });
    expect(pause).toMatchObject({ ok: true, data: { sequence: { paused: true, completed: 12 } } });
    if (!pause.ok) throw Error(pause.message);
    const retained = RetainedRehearsalSequenceSchema.parse(pause.data.sequence);
    await vi.advanceTimersByTimeAsync(240);
    expect(run({ kind: 'sequence-status', setId: planId })).toMatchObject({ ok: true, data: { status: 'paused', completed: 12, remaining: 1 } });
    expect(run({ kind: 'confirm', setId: planId, candidateId: randomUUID(), expectedRevision: revision() })).toMatchObject({ ok: false });
    const store = createRehearsalDraftStore(dir);
    expect(await store.retainSequence(project.id, dir, retained)).toBe('stored');
    expect(await store.retainSequence(project.id, dir, retained)).toBe('existing');
    editorProjectStore.clear(); editorProjectStore.open(dir, project);
    const recalled = await createRehearsalDraftStore(dir).readSequence(project.id, dir, planId);
    const resume = randomUUID();
    const continuation = { kind: 'sequence-continue', setId: planId, expectedReceiptId: recalled.receiptId, planId: resume, expectedRevision: revision() };
    expect(run({ ...continuation, replacement: operations[12] }, recalled)).toMatchObject({ ok: false });
    // Fill the real native capacity with admitted private plans, without
    // advancing the scheduler. Use schema-valid bounded native operations.
    const filler = Array.from({ length: 32 }, () => ({ ...operations[0]!, edit: { kind: 'upsert-many',
      keys: Array.from({ length: 100 }, (_, index) => ({ timeMs: frameTimeMs(index),
        values: { 'transform.offsetX': index, 'transform.offsetY': -index } })) } }));
    const admitted: string[] = [];
    for (let n = 0; n < 128; n++) {
      const id = randomUUID();
      const outcome = run({ kind: 'start-sequence', planId: id, shotIds: [shot.id], goal: '容量占位',
        expectedRevision: revision(), variant: { label: '未运行', operations: filler } });
      if (!outcome.ok) {
        expect(outcome).toMatchObject({ code: 'UNAVAILABLE', sequenceAdmission: { planId: id, status: 'not-admitted' } });
        break;
      }
      admitted.push(id);
    }
    let rejected: string | undefined;
    for (let n = 0; n < 128; n++) {
      const id = randomUUID();
      const outcome = run({ ...continuation, planId: id }, recalled);
      if (!outcome.ok) {
        expect(outcome).toMatchObject({ code: 'UNAVAILABLE', sequenceAdmission: { planId: id, status: 'not-admitted' } });
        rejected = id;
        break;
      }
      admitted.push(id);
    }
    expect(rejected).toBeDefined();
    expect(run({ kind: 'sequence-status', setId: rejected })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    for (const setId of admitted) expect(run({ kind: 'release', setId })).toMatchObject({ ok: true });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(run(continuation, recalled)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(96);
    const ready = run({ kind: 'sequence-status', setId: resume });
    expect(ready).toMatchObject({ ok: true, data: { status: 'ready', completed: 13, reusedSteps: 12, recalculatedSteps: 1 } });
    if (!ready.ok) throw Error(ready.message);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(run({ kind: 'confirm', setId: resume, candidateId: (ready.data.candidate as { id: string }).id, expectedRevision: revision() })).toMatchObject({ ok: true });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally { editorProjectStore.clear(); vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); }
});
