import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { verifyFaceRepairMedia } from '../../src/main/services/FaceRepairMediaProof';
import { createRepairBudgetStore } from '../../src/main/ipc/desktop-automation-repair-budget';
import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { planRehearsalFaceRepair } from '../../src/domain/services/RehearsalFaceRepairPolicy';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { buildFaceRepairFixture as fixture, originalSha256, missingSha256 } from '../helpers/faceRepairFixture';
import { IDS } from './domain/testProject';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';


describe('trusted native face attachment repair', () => {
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
    } finally { await rm(root, { recursive: true, force: true }); }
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
