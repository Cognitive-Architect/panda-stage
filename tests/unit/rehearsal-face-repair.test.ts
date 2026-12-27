import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { verifyFaceRepairMedia } from '../../src/main/services/FaceRepairMediaProof';
import { createRepairBudgetStore } from '../../src/main/ipc/desktop-automation-repair-budget';
import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { faceRepairCaptureRange, faceRepairTargetsAt, planRehearsalFaceRepair } from '../../src/domain/services/RehearsalFaceRepairPolicy';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { buildFaceRepairFixture as fixture, originalSha256, missingSha256 } from '../helpers/faceRepairFixture';
import { IDS } from './domain/testProject';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { compareFaceRepairFrames } from '../../src/main/services/FaceRepairMediaProof';
import { editReviewMarks } from '../../src/domain/services/ReviewMarkService';
import { editorialClock } from '../../src/domain/selectors/editorialClock';


describe('trusted native face attachment repair', () => {
  it('compares an edited appearance on the final sequence clock and keeps an unproved clock read-only', () => {
    const { project, scope } = fixture();
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    const clip = { id: occurrenceId, shotId: scope.shotId, sourceInMs: 100, sourceOutMs: 900 };
    const focus = { ...scope, occurrence: { sequenceId, occurrenceId } };
    const edited = (rate: number, sourceInMs = 100) => ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '剪去片头', occurrences: [{ ...clip, sourceInMs, rate }] }] });
    expect(faceRepairCaptureRange(edited(1), focus)).toEqual({ startFrame: 3, endFrame: 6 });
    expect(faceRepairCaptureRange(edited(2), focus)).toBeUndefined();
    expect(faceRepairCaptureRange(edited(1, 200), focus)).toBeUndefined();
  });

  it('offers only the current bounded expression to the workbench and never assumes approval', () => {
    const { project, scope } = fixture();
    const [target] = faceRepairTargetsAt(project, scope.shotId, 250);
    expect(target?.scope).toMatchObject(scope);
    expect(target?.scope.allowVerifiedRestore).toBeUndefined();
    expect(faceRepairTargetsAt(project, scope.shotId, 200)).toEqual([]);
    expect(faceRepairTargetsAt(project, scope.shotId, 375)).toEqual([]);
    const shot = project.shots.find(shot => shot.id === scope.shotId)!;
    shot.layers.find(layer => layer.id === scope.layerId)!.locked = true;
    expect(faceRepairTargetsAt(project, scope.shotId, 250)).toEqual([]);
  });

  it('requires both neighbors, every missing frame and the same native soundtrack before classifying a visible recovery', async () => {
    const png = (value: number) => encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.of(value, 4, 5, 255) });
    const original = png(91), empty = png(0), wrong = png(27);
    const lane = [original, empty, empty, original];
    const after = [original, original, original, original];
    const check = (result: (Uint8Array | undefined)[], sound = true) => compareFaceRepairFrames(
      { startFrame: 5, endFrame: 6 }, { width: 1, height: 1 },
      async frame => ({ before: lane[frame - 4], after: result[frame - 4] }), sound);
    expect(await check(after)).toMatchObject({ verdict: 'improved', changedFrames: [5, 6], checkedFrames: 4 });
    expect(await check(lane)).toMatchObject({ verdict: 'no-gain', changedFrames: [] });
    for (const bad of [[original, original, wrong, original], [wrong, original, original, original],
      [original, empty, original, original], [original, original, original, undefined]]) {
      expect(await check(bad)).toMatchObject({ verdict: 'uncertain' });
    }
    expect(await check(after, false)).toMatchObject({ verdict: 'uncertain' });
  });

  it('keeps the original scope and exact authorized face; only that native attachment changes', () => {
    const { project, scope, originalId, missingId } = fixture();
    const result = planRehearsalFaceRepair(project, scope);
    expect(result.frames).toEqual(scope.range);
    expect(result.neighborFrames).toEqual([4, 9]);
    expect(result).toMatchObject({ original: { id: IDS.assetChar }, missing: { id: IDS.assetChar2 } });
    const shot = result.candidate.shots.find(row => row.id === scope.shotId)!;
    expect(shot.timelineEvents.find(row => row.id === scope.expressionEventId)).toMatchObject({ expressionId: originalId });
    expect(project.shots[0]!.timelineEvents.find(row => row.id === scope.expressionEventId)).toMatchObject({ expressionId: missingId });
    expect(shot.layers).toEqual(project.shots[0]!.layers);
    expect(shot.audioClips).toEqual(project.shots[0]!.audioClips);
    expect(result.candidate.characters).toEqual(project.characters);
    expect(() => planRehearsalFaceRepair(project, { ...scope, originalAssetId: IDS.assetChar2, originalSha256: missingSha256 })).toThrow();
    expect(() => planRehearsalFaceRepair(project, { ...scope, protectedRanges: [{ startFrame: 6, endFrame: 10 }] })).toThrow();
    expect(() => planRehearsalFaceRepair(recordPartSourceEvidence(project, IDS.assetChar, originalSha256,
      { use: 'project-use', decision: 'restricted', basis: 'Permission revoked' }), scope)).toThrow();
    const locked = ProjectSchema.parse({ ...project, shots: project.shots.map(row => ({ ...row,
      layers: row.layers.map(layer => layer.id === scope.layerId ? { ...layer, locked: true } : layer) })) });
    expect(() => planRehearsalFaceRepair(locked, scope)).toThrow();
  });

  it('does not confuse intentionally hidden native face parts with a mechanical missing source', () => {
    const { project, scope } = fixture();
    const actorId = project.shots.find(row => row.id === scope.shotId)!.layers.find(row => row.id === scope.layerId)!.source;
    if (actorId.kind !== 'character') throw Error('fixture actor');
    const hidden = ProjectSchema.parse({ ...project, characters: project.characters.map(row =>
      row.id === actorId.characterId && row.mode === 'adaptive-parts'
        ? { ...row, parts: row.parts.map(part => part.partId === scope.facePartId ? { ...part, visible: false } : part) } : row) });
    expect(() => planRehearsalFaceRepair(hidden, scope)).toThrow('故意隐藏');
  });

  it('verifies actual contained missing-file evidence and original digest; durable face identity survives restart', async () => {
    const bytes = encodeRgbaPng({ width: 640, height: 640, data: new Uint8Array(640 * 640 * 4).fill(255) });
    const { project, scope } = fixture(createHash('sha256').update(bytes).digest('hex'));
    const root = await mkdtemp(path.join(tmpdir(), 'panda-face-repair-'));
    try {
      await mkdir(path.join(root, 'assets'));
      const originalPath = path.join(root, 'assets/original.png'), missingPath = path.join(root, 'assets/missing.png');
      await writeFile(originalPath, bytes);
      await expect(verifyFaceRepairMedia(root, project, scope)).resolves.toBeUndefined();
      await writeFile(missingPath, bytes);
      await expect(verifyFaceRepairMedia(root, project, scope)).rejects.toThrow('并非确定缺失');
      await rm(missingPath);
      await writeFile(originalPath, new Uint8Array(bytes.length));
      await expect(verifyFaceRepairMedia(root, project, scope)).rejects.toThrow();
      const first = createRepairBudgetStore(root);
      const key = { root, projectId: project.id, shotId: scope.shotId,
        markerId: scope.expressionEventId, faceOccurrence: 'source' };
      const directory = await first.locate(key);
      const request = { attemptId: randomUUID(), requestFingerprint: 'a'.repeat(64) };
      const reservation = await first.reserve(directory, 3, request);
      expect(reservation).not.toBeNull();
      await first.settle(directory, reservation!, { outcome: 'candidate', candidateId: randomUUID() });
      const reopened = createRepairBudgetStore(root);
      expect(await reopened.read(await reopened.locate(key))).toMatchObject({ consumed: 1, known: 1 });
      expect(await reopened.lookup(directory, request)).toMatchObject({ outcome: 'candidate' });
      expect(await reopened.reserve(directory, 3, request)).toBeNull();
      expect(await reopened.locate({ ...key, faceOccurrence: randomUUID() })).not.toBe(directory);
      expect(await reopened.locate({ root, projectId: project.id, shotId: scope.shotId, markerId: scope.expressionEventId })).not.toBe(directory);
      const rejected = { attemptId: randomUUID(), requestFingerprint: 'b'.repeat(64) };
      const second = await reopened.reserve(directory, 3, rejected);
      expect(second).not.toBeNull();
      await reopened.settle(directory, second!, { outcome: 'no-candidate', admission: 'not-dispatched' });
      const reopenedAgain = createRepairBudgetStore(root);
      expect(await reopenedAgain.lookup(directory, rejected)).toMatchObject({ outcome: 'no-candidate', admission: 'not-dispatched' });
      expect(await reopenedAgain.read(directory)).toMatchObject({ consumed: 2, known: 2 });
      expect(await reopenedAgain.reserve(directory, 3, rejected)).toBeNull();
      const sequenceId = randomUUID(), occurrenceId = randomUUID();
      const a = { ...key, faceOccurrence: occurrenceId, faceSequenceId: sequenceId };
      const b = { ...a, faceSequenceId: randomUUID() };
      const aDir = await reopenedAgain.locate(a), bDir = await reopenedAgain.locate(b);
      await reopenedAgain.reserve(aDir, 3);
      expect(await reopenedAgain.read(bDir)).toMatchObject({ consumed: 0 });
      const old = { ...key, faceOccurrence: randomUUID() };
      const oldDir = await reopenedAgain.locate(old);
      await reopenedAgain.reserve(oldDir, 3);
      expect(await reopenedAgain.locate({ ...old, faceSequenceId: sequenceId, singleOwner: true })).toBe(oldDir);
      expect(await createRepairBudgetStore(root).locate({ ...old, faceSequenceId: sequenceId })).toBe(oldDir);
      expect(await reopenedAgain.locate({ ...old, faceSequenceId: randomUUID() })).not.toBe(oldDir);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('preserves a signed intentional occlusion and distinguishes a neighboring half-open mark', () => {
    const { project, scope } = fixture();
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    const focus = { ...scope, occurrence: { sequenceId, occurrenceId } };
    const view = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '遮挡', occurrences: [{ id: occurrenceId, shotId: scope.shotId, sourceInMs: 0, sourceOutMs: 900 }] }] });
    function mark(endMs: number) {
      const p = editReviewMarks(view, scope.shotId, { action: 'add', layerId: scope.layerId, timeMs: 125,
        occurrence: focus.occurrence, range: { startMs: 125, endMs }, tool: 'ellipse', points: [{ x: 420, y: 480 }, { x: 560, y: 670 }] });
      return editReviewMarks(p, scope.shotId, { action: 'recognize-occlusion', id: p.shots[0]!.reviewMarks![0]!.id });
    }
    expect(() => planRehearsalFaceRepair(mark(208), focus)).not.toThrow();
    const blocked = mark(250);
    expect(() => planRehearsalFaceRepair(blocked, focus)).toThrow('故意遮挡');
    const otherId = randomUUID();
    const other = ProjectSchema.parse({ ...blocked, editorialSequences: [...blocked.editorialSequences!,
      { ...blocked.editorialSequences![0], id: otherId, name: '同号出场' }] });
    expect(() => planRehearsalFaceRepair(other, { ...scope, occurrence: { sequenceId: otherId, occurrenceId } })).not.toThrow();
  });

  it.each([false, true])('binds a preapproved restore to one measured pair and applies it as one undoable edit (repeat %s)', repeated => {
    const base = fixture(), { originalId } = base;
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    const scope = { ...base.scope, ...(repeated && { occurrence: { sequenceId, occurrenceId } }) };
    const project = repeated ? ProjectSchema.parse({ ...base.project, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '两次', occurrences: [randomUUID(), occurrenceId].map(id => ({
        id, shotId: scope.shotId, sourceInMs: 0, sourceOutMs: 1000 })) }] }) : base.project;
    editorProjectStore.open('face-verified.pandastage', project);
    try {
      const before = editorProjectStore.getSnapshot()!, expectedRevision = before.revision;
      const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      const run = (action: object, extra: object) => {
        const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
          sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
          command: { name: 'rehearsal', session, action: { ...action, expectedRevision } }, ...extra }), () => true);
        if (!response.ok) throw Error(response.message);
        return response.data;
      };
      const start = run({ kind: 'repair-start', scope: { ...scope, allowVerifiedRestore: true } },
        { mainRepairBudget: { kind: 'start', consumed: 0, known: 0, limit: 3 } });
      const setId = start.setId;
      const attempt = run({ kind: 'repair-derive', setId, attempt: { cause: 'restore-original-face' } },
        { mainRepairBudget: { kind: 'reserved', setId, consumed: 1, known: 0, limit: 3, curveFingerprints: [] } });
      const candidate = attempt.candidate as { id: string; version: number };
      const observe = attempt.faceComparison as { jobId: string };
      expect(observe).toMatchObject({ kind: 'observe', setId, shotId: scope.shotId,
        continuous: repeated ? { startFrame: 28, endFrame: 33, editorialSequenceId: sequenceId, editorialOccurrenceId: occurrenceId } :
          { startFrame: 4, endFrame: 9, audit: { pictureComparison: { candidateId: candidate.id } } } });
      const confirm = { kind: 'confirm', setId, candidateId: candidate.id, repairApproval: true, faceComparisonJobId: observe.jobId };
      const prepared = run(confirm, { prepareRehearsalConfirmation: true });
      expect(prepared.status).toBe('confirmation-draft-ready');
      const permit = { kind: 'checked', action: 'confirm', setId, consumed: 1, known: 1, limit: 3 };
      const approve = (jobId: string) => run(confirm, { rehearsalConfirmationId: prepared.confirmationId, mainRepairBudget: {
        ...permit, verifiedFace: { jobId, candidateId: candidate.id, version: candidate.version } } });
      expect(approve(randomUUID()).status).toBe('repair-authorization-required');
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(approve(observe.jobId)).toMatchObject({ status: 'confirmed', changed: true });
      const current = editorProjectStore.getSnapshot()!.project;
      if (repeated) {
        expect(current.shots).toEqual(before.project.shots);
        const [untouched, restored] = editorialClock(current).spans;
        expect(untouched!.shot).toEqual(before.project.shots[0]);
        expect(restored!.shot.timelineEvents.find(e => e.id === scope.expressionEventId)).toMatchObject({ expressionId: originalId });
        expect(restored!.shot.audioClips).toEqual(untouched!.shot.audioClips);
        const next = { ...scope, occurrence: { sequenceId, occurrenceId: untouched!.occurrence!.id } };
        expect(() => planRehearsalFaceRepair(current, next)).not.toThrow();
        expect(() => planRehearsalFaceRepair(current, scope)).toThrow();
      } else expect(current.shots[0]!.timelineEvents.find(e => e.id === scope.expressionEventId)).toMatchObject({ expressionId: originalId });
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    } finally { editorProjectStore.clear(); }
  });

  it('requires Main durable permission and keeps the preview read-only, even with a director claim of improvement', () => {
    const { project, scope } = fixture();
    editorProjectStore.open('face-repair.pandastage', project);
    try {
      const before = editorProjectStore.getSnapshot()!;
      const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      const run = (action: object, mainRepairBudget?: object) => executeDesktopAutomation(
        DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
          deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action }, mainRepairBudget }),
        () => true);
      const start = { kind: 'repair-start', expectedRevision: before.revision, scope };
      expect(run(start)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
      const initialized = run(start, { kind: 'start', consumed: 0, known: 0, limit: 3 });
      if (!initialized.ok) throw Error(initialized.message);
      const setId = initialized.data.setId;
      const derive = { kind: 'repair-derive', setId, expectedRevision: before.revision, attempt: { cause: 'restore-original-face' } };
      const reserved = { kind: 'reserved', setId, consumed: 1, known: 0, limit: 3, curveFingerprints: [] };
      const attempt = run(derive, reserved);
      if (!attempt.ok) throw Error(attempt.message);
      expect(attempt.data).toMatchObject({ status: 'repair-candidate', verdict: 'needs-human-review',
        evidence: { pixelImprovementVerified: false, audioListeningVerified: false } });
      const candidate = attempt.data.candidate as { id: string };
      expect(run({ kind: 'preview', setId, candidateId: candidate.id, shotId: scope.shotId })).toMatchObject({ ok: true });
      expect(run({ kind: 'repair-review', setId, candidateId: candidate.id, expectedRevision: before.revision, verdict: 'improved' },
        { kind: 'checked', action: 'review', setId, consumed: 1, known: 1, limit: 3 })).toMatchObject({ ok: true });
      expect(run({ kind: 'confirm', setId, candidateId: candidate.id, expectedRevision: before.revision, repairApproval: true },
        { kind: 'checked', action: 'confirm', setId, consumed: 1, known: 1, limit: 3 }))
        .toMatchObject({ ok: true, data: { status: 'repair-authorization-required' } });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      const repeated = run(derive, { ...reserved, consumed: 2, known: 1, curveFingerprints: [attempt.data.curveFingerprint] });
      expect(repeated).toMatchObject({ ok: true, data: { status: 'repair-stopped', reason: 'oscillation' } });
    } finally { editorProjectStore.clear(); }
  });
});
