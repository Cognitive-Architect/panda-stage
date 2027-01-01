import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { characterEndEffectorLayerStageMatrix, evaluateShotAtTime, ProjectSchema, ShotService } from '../../src/domain';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createRepairBudgetStore } from '../../src/main/ipc/desktop-automation-repair-budget';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { multiplyAffineMatrices } from '../../src/shared/affine-matrix';
import type { RepairScope } from '../../src/shared/rehearsal-repair-api';
import { adaptiveCharacterOf, buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import * as commitPrimitives from '../../src/main/services/fla-commit-primitives';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

it('keeps one same-root heel suspicion capped across actual desktop socket restarts, with unknown and known attempts distinct', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-repair-durable-'));
  const projectPath = path.join(dir, 'original.pandastage');
  const projects = new ProjectService();
  let stop: (() => void) | undefined;
  let loseReply = false, nativeDerives = 0, nativeConfirms = 0;
  let heldReview: { setId: string; ready: (deliver: () => void) => void } | undefined;
  try {
    const { project: created } = await projects.create(projectPath, { name: '脚部试修样片' });
    const fixture = buildLegPairFixture();
    const actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
    const actionId = randomUUID();
    const withDefinition = ProjectSchema.parse({ ...fixture.project, id: created.id, name: created.name,
      characters: fixture.project.characters.map(row => row.id === actor.id ? { ...actor, actions: [{
        id: actionId, kind: 'layered', name: '原动作', tracks: [], boneTracks: [{
          boneId: LEG_PAIR_BONE_IDS.leftShin, property: 'transform.rotationDeg',
          keys: [{ timeMs: 0, value: 18, interpolationToNext: 'linear' }, { timeMs: frameTimeMs(35), value: 24, interpolationToNext: 'linear' }],
        }],
      }] } : row),
    });
    const base = upsertCharacterActionEvent(withDefinition, fixture.shotId, fixture.layerId,
      { actionId, startMs: 0, endMs: frameTimeMs(35) });
    const shot = base.shots.find(row => row.id === fixture.shotId)!;
    const source = shot.timelineEvents.find(row => row.type === 'character-action' && row.actionId === actionId)!;
    const layer = evaluateShotAtTime(shot, frameTimeMs(5), base).layers.find(row => row.id === fixture.layerId)!;
    const bone = layer.characterBonePose!.find(row => row.boneId === LEG_PAIR_BONE_IDS.leftFoot)!;
    const matrix = multiplyAffineMatrices(characterEndEffectorLayerStageMatrix(layer, fixture.clipCenter), bone.world);
    const marks = [1, 2, 3, 4, 5, 6, 7].flatMap(occurrence => {
      const common = { layerId: fixture.layerId, occurrence, side: 'left' as const, origin: 'manual' as const };
      return [{ id: randomUUID(), name: '抬跟 ' + occurrence, timeMs: frameTimeMs(5), footContact: {
        ...common, source: { version: 'controlled fixture', frame: 5, fps: 24 }, phase: 'heel-lift' as const,
        heel: { x: matrix.tx - 10 * matrix.a, y: matrix.ty - 10 * matrix.b },
        forefoot: { x: matrix.tx + 32 * matrix.a, y: matrix.ty + 32 * matrix.b },
      } }, { id: randomUUID(), name: '落地 ' + occurrence, timeMs: frameTimeMs(15), footContact: {
        ...common, source: { version: 'controlled fixture', frame: 15, fps: 24 }, phase: 'landing' as const,
      } }];
    });
    const authored = ProjectSchema.parse({ ...base, shots: base.shots.map(row => row === shot ? { ...row, timelineMarkers: marks } : row) });
    await projects.save(projectPath, authored);
    const projectFile = path.join(projectPath, 'project.json');
    let savedBytes = await readFile(projectFile);
    const copy = path.join(dir, 'same-id-copy.pandastage');
    await cp(projectPath, copy, { recursive: true });
    const scope: RepairScope = { shotId: shot.id, layerId: fixture.layerId, markerId: marks[0]!.id, sourceEventId: source.id,
      footBoneId: LEG_PAIR_BONE_IDS.leftFoot, range: { startFrame: 5, endFrame: 15 }, tier: 'continuous',
      maxAttempts: 8, maxElapsedMs: 20_000, maxCostMinor: 0, durableLocalBudget: true };
    const attempt = { cause: 'ground', heelLiftDeg: 10, delayFrames: 0 };
    const connect = async () => {
      stop?.();
      editor.clear();
      editor.open(projectPath, (await projects.openReadOnly(projectPath)).project);
      const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
      const senderFrame = { routingId: 2 };
      const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
        const request = DesktopAutomationRendererRequestSchema.parse(raw);
        const isDerive = request.command.name === 'rehearsal' && request.command.action.kind === 'repair-derive';
        if (isDerive && !loseReply) nativeDerives++;
        if (request.command.name === 'rehearsal' && request.command.action.kind === 'confirm') nativeConfirms++;
        const result = loseReply && isDerive
          ? { ok: false as const, code: 'TIMEOUT' as const, outcomeUnknown: true as const, message: 'controlled lost result' }
          : executeDesktopAutomation(request, () => true);
        if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
          hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
          lifecycleAvailable: true, visualAvailable: true,
        };
        const deliver = () => { ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result }); };
        if (request.command.name === 'rehearsal' && request.command.action.kind === 'repair-review' &&
            heldReview?.setId === request.command.action.setId) {
          const { ready } = heldReview;
          heldReview = undefined;
          ready(deliver);
        } else deliver();
      } };
      stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'test', userData: dir, appVersion: 'test',
        getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
      const socket = await desktopAutomationSocket(path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!));
      const { data } = await socket('query', { target: { kind: 'project' } });
      const session = data.session;
      const expectedRevision = data.revision;
      return { session, expectedRevision, socket, call: (action: object) =>
        socket('rehearsal', { session, action: { expectedRevision, ...action } }).then(result => result.data) };
    };

    const first = await connect();
    const start = (api: Awaited<ReturnType<typeof connect>>, selection: RepairScope = scope) => api.call({ kind: 'repair-start', scope: selection });
    const derive = (api: Awaited<ReturnType<typeof connect>>, setId: string, heelLiftDeg = attempt.heelLiftDeg, attemptId?: string) =>
      api.call({ kind: 'repair-derive', setId, attempt: { ...attempt, heelLiftDeg }, ...(attemptId && { attemptId }) });
    const manual = await start(first, { ...scope, tier: 'trial', durableLocalBudget: undefined, maxAttempts: 3 });
    expect(await derive(first, manual.setId)).toMatchObject({ status: 'repair-candidate', attempts: 1 });
    const tracked = await start(first);
    expect(tracked).toMatchObject({ durableBudget: { consumed: 0, known: 0, limit: 2 } });
    await expect(first.call({ kind: 'repair-batch', items: [{ setId: tracked.setId, attempt }] })).rejects.toThrow('不通过批量');
    const rawRequest = DesktopAutomationRendererRequestSchema.parse({ sessionId: first.session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session: first.session,
        action: { kind: 'repair-derive', setId: tracked.setId, expectedRevision: first.expectedRevision, attempt } } });
    expect(executeDesktopAutomation(rawRequest, () => false)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    const knownId = randomUUID(), unknownId = randomUUID();
    const known = await derive(first, tracked.setId, attempt.heelLiftDeg, knownId);
    expect(known).toMatchObject({ status: 'repair-candidate', attemptId: knownId, durableBudget: { consumed: 1, known: 1 } });
    expect(await derive(first, tracked.setId, attempt.heelLiftDeg, knownId)).toMatchObject({
      status: 'repair-attempt-recorded', outcome: 'candidate', historicalCandidateId: known.candidate.id, candidateAvailability: 'unavailable',
      durableBudget: { consumed: 1, known: 1 } });
    await first.socket('rehearsal', { session: first.session, action: { kind: 'release', setId: tracked.setId, candidateId: known.candidate.id } });
    const afterRelease = await derive(first, tracked.setId, attempt.heelLiftDeg, knownId);
    expect(afterRelease).toMatchObject({ status: 'repair-attempt-recorded', outcome: 'candidate',
      historicalCandidateId: known.candidate.id, candidateAvailability: 'unavailable',
      durableBudget: { consumed: 1, known: 1 } });
    expect(afterRelease).not.toHaveProperty('candidateId');

    const second = await connect();
    const reopened = await start(second);
    expect(reopened).toMatchObject({ durableBudget: { consumed: 1, known: 1, limit: 2 } });
    expect(reopened.setId).not.toBe(tracked.setId);
    await expect(second.socket('rehearsal', { session: first.session, action: { kind: 'repair-derive',
      setId: tracked.setId, attempt, expectedRevision: first.expectedRevision } })).rejects.toThrow();
    expect(await derive(second, reopened.setId, attempt.heelLiftDeg, knownId)).toMatchObject({
      status: 'repair-attempt-recorded', outcome: 'candidate', candidateAvailability: 'unavailable', durableBudget: { consumed: 1, known: 1 } });
    loseReply = true;
    await expect(derive(second, reopened.setId, 12, unknownId)).rejects.toThrow('controlled lost result');
    loseReply = false;

    let third = await connect();
    const remaining = await start(third);
    expect(remaining).toMatchObject({ durableBudget: { consumed: 2, known: 1, limit: 2 } });
    expect(await derive(third, remaining.setId, 12, unknownId)).toMatchObject({
      status: 'repair-attempt-recorded', outcome: 'unknown', durableBudget: { consumed: 2, known: 1 } });
    await expect(derive(third, remaining.setId, 13, unknownId)).rejects.toThrow();
    expect(await derive(third, remaining.setId, 12)).toMatchObject({ status: 'repair-stopped', reason: 'attempt-cap' });
    expect(await derive(third, remaining.setId)).toMatchObject({ status: 'repair-stopped', reason: 'attempt-cap' });
    expect(await start(third)).toMatchObject({ durableBudget: { consumed: 2, known: 1, limit: 2 } });
    const oldCaller = await start(third, { ...scope, durableLocalBudget: undefined });
    expect(oldCaller).toMatchObject({ durableBudget: { consumed: 2, known: 1, limit: 2 } });
    expect(await derive(third, oldCaller.setId)).toMatchObject({ status: 'repair-stopped', reason: 'attempt-cap' });
    await expect(third.call({ kind: 'repair-batch', items: [{ setId: oldCaller.setId, attempt }] })).rejects.toThrow('不通过批量');
    const other = await start(third, { ...scope, markerId: marks[2]!.id });
    expect(other).toMatchObject({ durableBudget: { consumed: 0, known: 0, limit: 2 } });
    expect(await derive(third, other.setId)).toMatchObject({ durableBudget: { consumed: 1, known: 1 } });
    const scopeAt = (index: number) => ({ ...scope, markerId: marks[index * 2]!.id });
    const reviewed = await start(third, scopeAt(2));
    const candidate = await derive(third, reviewed.setId);
    const verdict = (api: typeof third, setId: string, candidateId: string, verdict: string) =>
      api.call({ kind: 'repair-review', setId, candidateId, verdict });
    await expect(verdict(third, reviewed.setId, randomUUID(), 'no-gain')).rejects.toThrow('尚未得到本地确认');
    const unverifiedReview = DesktopAutomationRendererRequestSchema.parse({ sessionId: third.session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session: third.session,
        action: { kind: 'repair-review', setId: reviewed.setId, candidateId: candidate.candidate.id,
          expectedRevision: third.expectedRevision, verdict: 'no-gain' } } });
    expect(executeDesktopAutomation(unverifiedReview, () => false)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await verdict(third, reviewed.setId, candidate.candidate.id, 'no-gain')).toMatchObject({
      status: 'repair-stopped', role: 'director-judgment', reason: 'no-gain',
      durableBudget: { consumed: 1, known: 1, limit: 2, stopped: 'no-gain' },
    });
    const repeated = await start(third, scopeAt(3));
    const repeatCandidate = await derive(third, repeated.setId);
    expect(repeatCandidate).toMatchObject({ status: 'repair-candidate' });
    expect(repeatCandidate).not.toHaveProperty('curveFingerprint');
    expect(await readFile(projectFile)).toEqual(savedBytes);
    const renamed = new ShotService().rename(authored, shot.id, '同一动作，镜头改名');
    await projects.save(projectPath, renamed);
    savedBytes = await readFile(projectFile);
    third = await connect();
    const sameSuspicion = await start(third, scopeAt(3));
    expect(sameSuspicion.setId).not.toBe(repeated.setId);
    expect(await derive(third, sameSuspicion.setId)).toMatchObject({ status: 'repair-stopped', reason: 'oscillation',
      durableBudget: { consumed: 2, known: 2, stopped: 'oscillation' } });
    const uncertain = await start(third, scopeAt(4));
    const uncertainCandidate = await derive(third, uncertain.setId);
    await expect(verdict(third, uncertain.setId, randomUUID(), 'uncertain')).rejects.toThrow('尚未得到本地确认');
    expect(await verdict(third, uncertain.setId, uncertainCandidate.candidate.id, 'uncertain')).toMatchObject({
      status: 'repair-stopped', reason: 'uncertain', role: 'director-judgment',
      durableBudget: { consumed: 1, known: 1, stopped: 'uncertain', limit: 2 },
    });

    const durable = createRepairBudgetStore(dir);
    const location = (index: number) => durable.locate({ root: projectPath, projectId: authored.id, shotId: scope.shotId,
      markerId: scopeAt(index).markerId });
    const reviewedDirectory = await location(2), repeatedDirectory = await location(3);
    const readProof = async (directory: string, file: string) => JSON.parse(await readFile(path.join(directory, file), 'utf8'));
    const originalCandidate = await readProof(reviewedDirectory, '1.result');
    expect(await readProof(reviewedDirectory, '1.review')).toEqual({ attemptId: originalCandidate.attemptId,
      candidateId: candidate.candidate.id, reason: 'no-gain', source: 'director-judgment' });
    expect(await readProof(repeatedDirectory, '1.result')).toMatchObject({ outcome: 'candidate',
      curveFingerprint: expect.stringMatching(/^v1:[0-9a-f]{64}$/u) });
    expect(await readProof(repeatedDirectory, '2.result')).toMatchObject({ outcome: 'stopped',
      terminalStop: { reason: 'oscillation', source: 'native-repeated-motion' } });

    // Two independently authorized sets address the same authenticated marker. The
    // native renderer has already judged A; hold its response before Main settles.
    const raceScope = scopeAt(5);
    const setA = await start(third, raceScope), setB = await start(third, raceScope);
    const candidateA = await derive(third, setA.setId), candidateB = await derive(third, setB.setId, 12);
    const candidateBId = candidateB.candidate.id;
    await third.socket('rehearsal', { session: third.session, action: { kind: 'preview',
      setId: setB.setId, candidateId: candidateBId, shotId: raceScope.shotId } });
    expect(await verdict(third, setB.setId, candidateBId, 'improved')).toMatchObject({ status: 'repair-reviewed' });
    const ready = new Promise<() => void>(resolve => { heldReview = { setId: setA.setId, ready: resolve }; });
    const pendingStop = verdict(third, setA.setId, candidateA.candidate.id, 'no-gain');
    const deliver = await ready;
    const confirmB = () => third.call({ kind: 'confirm', setId: setB.setId, candidateId: candidateBId, repairApproval: true, authorizeSharedImpact: true, acceptPartialMedia: true });
    try {
      const [confirmCount, deriveCount] = [nativeConfirms, nativeDerives];
      await expect(confirmB()).rejects.toThrow('仍在结算');
      await expect(derive(third, setB.setId)).rejects.toThrow('仍在结算');
      expect(nativeConfirms).toBe(confirmCount);
      expect(nativeDerives).toBe(deriveCount);
      expect((await start(third, raceScope)).durableBudget).toMatchObject({ consumed: 2, known: 2 });
      const unrelated = await start(third, scopeAt(1));
      expect(await derive(third, unrelated.setId, 12)).toMatchObject({ status: 'repair-candidate',
        durableBudget: { consumed: 2, known: 2 } });
    } finally { deliver(); }
    expect(await pendingStop).toMatchObject({ status: 'repair-stopped', reason: 'no-gain',
      durableBudget: { consumed: 2, known: 2, stopped: 'no-gain' } });
    expect(await derive(third, setB.setId)).toMatchObject({ status: 'repair-stopped', reason: 'no-gain' });
    expect(await confirmB()).toMatchObject({ status: 'repair-stopped', reason: 'no-gain' });

    // A trusted result alone blocks this Main when the exact receipt write
    // fails; no durable stop or new attempt may be fabricated from that failure.
    const failingScope = scopeAt(6);
    const failedA = await start(third, failingScope), failedB = await start(third, failingScope);
    const failedCandidateA = await derive(third, failedA.setId), failedCandidateB = await derive(third, failedB.setId, 12);
    const failedDirectory = await location(6);
    const failedReviewPath = path.join(failedDirectory, '1.review');
    const writeReal = commitPrimitives.writeDurableJsonFile;
    const refusedWrite = vi.spyOn(commitPrimitives, 'writeDurableJsonFile').mockImplementation(async (value, options) => {
      if (options.targetPath === failedReviewPath) throw new Error('controlled decision receipt write error');
      return writeReal(value, options);
    });
    try {
      await expect(verdict(third, failedA.setId, failedCandidateA.candidate.id, 'worse')).rejects.toThrow('尚未确认保存');
      expect(refusedWrite.mock.calls.some(([, options]) => options.targetPath === failedReviewPath)).toBe(true);
      const [confirmCount, deriveCount] = [nativeConfirms, nativeDerives];
      await expect(derive(third, failedB.setId)).rejects.toThrow('尚未确认保存');
      await expect(third.call({ kind: 'confirm', setId: failedB.setId, candidateId: failedCandidateB.candidate.id,
        repairApproval: true, authorizeSharedImpact: true, acceptPartialMedia: true })).rejects.toThrow('尚未确认保存');
      await expect(start(third, failingScope)).rejects.toThrow('尚未确认保存');
      expect([nativeConfirms, nativeDerives]).toEqual([confirmCount, deriveCount]);
      expect(await durable.read(failedDirectory)).toEqual({ consumed: 2, known: 2,
        curveFingerprints: [expect.any(String), expect.any(String)] });
    } finally { refusedWrite.mockRestore(); }

    const fourth = await connect();
    expect((await start(fourth, failingScope)).durableBudget).toEqual({ consumed: 2, known: 2, limit: 2 });
    const reopenedReview = await start(fourth, scopeAt(2)), reopenedRepeat = await start(fourth, scopeAt(3));
    expect(reopenedReview.durableBudget).toMatchObject({ consumed: 1, known: 1, stopped: 'no-gain' });
    expect(reopenedRepeat.durableBudget).toMatchObject({ consumed: 2, known: 2, stopped: 'oscillation' });
    const previousDispatches = nativeDerives;
    const stoppedReads = await Promise.all([
      derive(fourth, reopenedReview.setId), derive(fourth, reopenedReview.setId), derive(fourth, reopenedRepeat.setId),
    ]);
    expect(stoppedReads).toMatchObject([
      { status: 'repair-stopped', reason: 'no-gain', attempts: 1 },
      { status: 'repair-stopped', reason: 'no-gain', attempts: 1 },
      { status: 'repair-stopped', reason: 'oscillation', attempts: 2 },
    ]);
    expect(nativeDerives).toBe(previousDispatches);
    const retryUncertain = await start(fourth, scopeAt(4));
    expect(retryUncertain.durableBudget).toMatchObject({ consumed: 1, known: 1, stopped: 'uncertain', limit: 2 });
    const beforeUncertain = nativeDerives;
    expect(await derive(fourth, retryUncertain.setId, 12)).toMatchObject({ status: 'repair-stopped',
      reason: 'uncertain', durableBudget: { consumed: 1, known: 1 } });
    expect(nativeDerives).toBe(beforeUncertain);
    const unclearDirectory = await location(4);
    const unclearResult = await readProof(unclearDirectory, '1.result');
    expect(await readProof(unclearDirectory, '1.review')).toEqual({ attemptId: unclearResult.attemptId,
      candidateId: uncertainCandidate.candidate.id, reason: 'uncertain', source: 'director-judgment' });
    const manualUncertain = await start(fourth, { ...scopeAt(4), tier: 'trial', durableLocalBudget: undefined });
    expect(await derive(fourth, manualUncertain.setId, 12)).toMatchObject({ status: 'repair-candidate', attempts: 1 });
    expect((await start(fourth, scopeAt(4))).durableBudget).toMatchObject({ consumed: 1, stopped: 'uncertain' });
    const independent = await start(fourth, scopeAt(1));
    expect(await derive(fourth, independent.setId, 14)).toMatchObject({ status: 'repair-stopped', reason: 'attempt-cap',
      durableBudget: { consumed: 2, known: 2 } });
    const manualAfterStop = await start(fourth, { ...scopeAt(2), tier: 'trial', durableLocalBudget: undefined });
    expect(await derive(fourth, manualAfterStop.setId)).toMatchObject({ status: 'repair-candidate', attempts: 1 });
    expect((await start(fourth, scopeAt(2))).durableBudget).toMatchObject({ consumed: 1, stopped: 'no-gain' });
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    const fifth = await connect();
    const twiceReopened = await start(fifth, scopeAt(4));
    expect(twiceReopened.durableBudget).toMatchObject({ consumed: 1, known: 1, stopped: 'uncertain' });
    expect(await derive(fifth, twiceReopened.setId)).toMatchObject({ status: 'repair-stopped', reason: 'uncertain', attempts: 1 });
    const sameRoot = await start(fifth);
    editor.open(copy, (await projects.openReadOnly(copy)).project);
    const { data: current } = await fifth.socket('query', { target: { kind: 'project' } });
    await expect(fifth.socket('rehearsal', { session: current.session, action: { kind: 'repair-derive',
      setId: sameRoot.setId, attempt, expectedRevision: current.revision } })).rejects.toThrow('重新明确授权');
    expect(await readFile(projectFile)).toEqual(savedBytes);
  } finally {
    stop?.();
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);
