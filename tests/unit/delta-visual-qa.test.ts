import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProject } from './domain/testProject';
import { runLocalQaPreflight } from '../../src/domain/services/localQaPreflight';
import {
  computeExceptionInputFingerprint,
  createCreativeException,
  matchCreativeException,
} from '../../src/domain/services/creativeExceptions';
import {
  evaluateAutonomousRepairEligibility,
  MAX_AUTONOMOUS_REPAIR_ROUNDS,
} from '../../src/domain/services/autonomousRepairGate';
import {
  DeltaVisualQaService,
  type CapturedQaFrame,
  type QaFrameTarget,
  type QaFrameVerdict,
} from '../../src/main/services/DeltaVisualQaService';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('#2711 local QA preflight, delta 6-frame inspection, creative exceptions, and 2-round autonomous repair cap', () => {
  it('runs local static/geometry/timing preflight in milliseconds, merges same-cause anomalies, and selects event-driven samples', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    // Introduce an out-of-shot dialogue and a missing asset on a background/foreground layer
    shot.dialogues = [
      {
        id: '10000000-0000-4000-8000-000000000011',
        speakerType: 'narrator',
        subtitleStyleId: project.subtitleStyles[0]!.id,
        startMs: 100,
        endMs: 1500,
        text: '第一句',
      },
      {
        id: '10000000-0000-4000-8000-000000000012',
        speakerType: 'narrator',
        subtitleStyleId: project.subtitleStyles[0]!.id,
        startMs: 1200,
        endMs: shot.durationMs + 500,
        text: '重叠且超时对白',
      },
    ];
    // Move foreground prop far off-canvas across all sampled frames -> should merge into 1 span!
    shot.layers[1]!.x = -5000;

    const report = runLocalQaPreflight(project, { maxSamplesPerShot: 4 });
    expect(report.elapsedMs).toBeLessThan(200);
    expect(report.inspectedShotCount).toBe(1);
    expect(report.samples.length).toBeGreaterThanOrEqual(2);
    expect(report.spans.some((s) => s.code === 'dialogue-overlap')).toBe(true);
    expect(report.spans.some((s) => s.code === 'dialogue-out-of-shot')).toBe(true);

    const offCanvasSpans = report.spans.filter(
      (s) => s.code === 'off-canvas' && s.layerIds.includes(shot.layers[1]!.id),
    );
    expect(offCanvasSpans).toHaveLength(1);
    expect(offCanvasSpans[0]!.sampleTimesMs.length).toBeGreaterThanOrEqual(2);
  });

  it('defaults creative exceptions to current shot, requires director approval for character/series scope, and auto-invalidates on input change', () => {
    const fp1 = computeExceptionInputFingerprint({ actionId: 'act-1', assetIds: ['a1'] });
    const fp2 = computeExceptionInputFingerprint({ actionId: 'act-2', assetIds: ['a1'] });

    // Default shot-scoped exception
    const shotExc = createCreativeException({
      id: 'exc-1',
      issueCode: 'off-canvas',
      shotId: 'shot-L08',
      reason: '角色半身入画属于刻意构图',
      inputFingerprint: fp1,
    });
    expect(shotExc.scope).toBe('shot');

    // Matches same shot + same input
    expect(
      matchCreativeException([shotExc], {
        issueCode: 'off-canvas',
        shotId: 'shot-L08',
        currentInputFingerprint: fp1,
      }).matched,
    ).toBe(true);

    // Does NOT leak to another shot
    expect(
      matchCreativeException([shotExc], {
        issueCode: 'off-canvas',
        shotId: 'shot-L17',
        currentInputFingerprint: fp1,
      }).matched,
    ).toBe(false);

    // Auto-invalidates when action/asset/composition changes
    expect(
      matchCreativeException([shotExc], {
        issueCode: 'off-canvas',
        shotId: 'shot-L08',
        currentInputFingerprint: fp2,
      }),
    ).toEqual({ matched: false, invalidatedReason: 'input-changed' });

    // Broader character/series scope rejected without explicit directorApproved = true
    expect(() =>
      createCreativeException({
        id: 'exc-broad-unapproved',
        scope: 'character',
        characterId: 'char-1',
        issueCode: 'layer-overlap',
        reason: '未获导演批准的跨镜头例外',
        inputFingerprint: fp1,
      }),
    ).toThrow(/directorApproved/);

    // Explicit director approval enables character-scoped exception
    const charExc = createCreativeException({
      id: 'exc-char-approved',
      scope: 'character',
      directorApproved: true,
      characterId: 'char-1',
      issueCode: 'layer-overlap',
      reason: '导演确认双道具叠放风格',
      inputFingerprint: fp1,
    });
    expect(
      matchCreativeException([charExc], {
        issueCode: 'layer-overlap',
        shotId: 'shot-L40',
        characterId: 'char-1',
        currentInputFingerprint: fp1,
      }).matched,
    ).toBe(true);
  });

  it('caps autonomous repair at strictly 2 consecutive rounds and enforces authorization, unique fix, and protection guards', () => {
    expect(MAX_AUTONOMOUS_REPAIR_ROUNDS).toBe(2);
    for (const invalid of [NaN, Infinity, 1.5]) {
      const request = { issueId: 'issue-1', authorized: true, candidateFixCount: 1, consecutiveRoundsUsed: 0 };
      expect(evaluateAutonomousRepairEligibility({ ...request, candidateFixCount: invalid }).allowed).toBe(false);
      expect(evaluateAutonomousRepairEligibility({ ...request, consecutiveRoundsUsed: invalid }).allowed).toBe(false);
    }

    // Round 1 & Round 2 allowed when authorized, unique deterministic fix, no conflicts
    expect(
      evaluateAutonomousRepairEligibility({
        issueId: 'issue-1',
        authorized: true,
        candidateFixCount: 1,
        consecutiveRoundsUsed: 0,
      }),
    ).toEqual({ allowed: true, nextRound: 1, remainingRoundsAfter: 1 });

    expect(
      evaluateAutonomousRepairEligibility({
        issueId: 'issue-1',
        authorized: true,
        candidateFixCount: 1,
        consecutiveRoundsUsed: 1,
      }),
    ).toEqual({ allowed: true, nextRound: 2, remainingRoundsAfter: 0 });

    // Round 3 blocked!
    expect(
      evaluateAutonomousRepairEligibility({
        issueId: 'issue-1',
        authorized: true,
        candidateFixCount: 1,
        consecutiveRoundsUsed: 2,
      }),
    ).toMatchObject({ allowed: false, reason: 'round-limit-reached', maxRounds: 2 });

    // Guards: unauthorized, ambiguous fix, locked, manual-edited, finalized, creative exception
    expect(
      evaluateAutonomousRepairEligibility({ issueId: 'i', authorized: false, candidateFixCount: 1, consecutiveRoundsUsed: 0 }),
    ).toMatchObject({ allowed: false, reason: 'not-authorized' });
    expect(
      evaluateAutonomousRepairEligibility({ issueId: 'i', authorized: true, candidateFixCount: 2, consecutiveRoundsUsed: 0 }),
    ).toMatchObject({ allowed: false, reason: 'ambiguous-fix' });
    expect(
      evaluateAutonomousRepairEligibility({ issueId: 'i', authorized: true, candidateFixCount: 1, isLocked: true, consecutiveRoundsUsed: 0 }),
    ).toMatchObject({ allowed: false, reason: 'locked-target' });
    expect(
      evaluateAutonomousRepairEligibility({ issueId: 'i', authorized: true, candidateFixCount: 1, isManualEdited: true, consecutiveRoundsUsed: 0 }),
    ).toMatchObject({ allowed: false, reason: 'manual-edited' });
    expect(
      evaluateAutonomousRepairEligibility({ issueId: 'i', authorized: true, candidateFixCount: 1, isFinalized: true, consecutiveRoundsUsed: 0 }),
    ).toMatchObject({ allowed: false, reason: 'finalized-shot' });
    expect(
      evaluateAutonomousRepairEligibility({ issueId: 'i', authorized: true, candidateFixCount: 1, hasActiveCreativeException: true, consecutiveRoundsUsed: 0 }),
    ).toMatchObject({ allowed: false, reason: 'creative-exception-active' });
  });

  it('performs 6-frame cross-shot delta QA (L08/L17/L20/L28/L40/L49), re-captures ONLY changed shot on single-shot edit, marks uncaptured pending, and separates overview vs fullReview timing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-delta-qa-'));
    tempDirs.push(dir);
    const service = new DeltaVisualQaService();

    const slots = ['L08', 'L17', 'L20', 'L28', 'L40', 'L49'] as const;
    const makeTargets = (l20Version: string): QaFrameTarget[] =>
      slots.map((slotId, idx) => ({
        slotId,
        shotId: `shot-${slotId}`,
        shotName: slotId,
        shotTimeMs: 500 + idx * 100,
        visualFingerprint: slotId === 'L20' ? `vis-${slotId}-${l20Version}` : `vis-${slotId}-v1`,
        audioFingerprint: `aud-${slotId}-v1`,
        ...(slotId === 'L20' ? { contextNeighborSlotIds: ['L17'] } : {}),
      }));

    const captureCalls: string[][] = [];
    const reviewCalls: string[][] = [];

    const captureBatch = vi.fn(async (batch: readonly QaFrameTarget[]) => {
      captureCalls.push(batch.map((t) => t.slotId));
      await new Promise((resolve) => setTimeout(resolve, 10));
      const map = new Map<string, CapturedQaFrame>();
      for (const target of batch) {
        map.set(target.slotId, {
          thumbnailPath: path.join(dir, `${target.slotId}.thumb.png`),
          fullResPath: path.join(dir, `${target.slotId}.full.png`),
          width: 320,
          height: 180,
        });
      }
      return map;
    });

    const reviewCaptured = vi.fn(async (items: readonly { target: QaFrameTarget; frame: CapturedQaFrame }[]) => {
      reviewCalls.push(items.map((i) => i.target.slotId));
      await new Promise((resolve) => setTimeout(resolve, 15));
      const verdicts = new Map<string, QaFrameVerdict>();
      for (const item of items) {
        verdicts.set(item.target.slotId, {
          verdict: 'pass',
          verifiedWithHighRes: true,
          verifiedWithAudio: true,
        });
      }
      return verdicts;
    });

    // Run 1: Initial 6-frame cross-shot inspection -> captures all 6 in 1 batch
    const run1 = await service.runBatch({
      outputDir: dir,
      title: '6-Frame QA Run 1',
      targets: makeTargets('v1'),
      captureBatch,
      reviewCaptured,
    });
    expect(run1.capturedCount).toBe(6);
    expect(run1.reusedCount).toBe(0);
    expect(run1.pendingCount).toBe(0);
    expect(run1.repeatFetchCount).toBe(0);
    expect(run1.aiObservationCount).toBe(6);
    expect(run1.fullReviewMs).toBeGreaterThanOrEqual(run1.overviewReadyMs);
    expect(JSON.parse(await readFile(run1.manifestPath, 'utf8')).fullReviewMs).toBe(run1.fullReviewMs);
    expect(run1.fullReviewMs).toBeLessThan(2000);
    expect((await stat(run1.contactSheetHtmlPath)).isFile()).toBe(true);

    // Run 2: Edit ONLY L20 -> re-captures ONLY L20 (1 frame!), carries over 5 unchanged frames,
    // reviews L20 + context neighbor L17 without re-fetching L17!
    const run2 = await service.runBatch({
      outputDir: dir,
      title: '6-Frame QA Run 2 (L20 edited)',
      targets: makeTargets('v2'),
      captureBatch,
      reviewCaptured,
    });
    expect(captureCalls[1]).toEqual(['L20']);
    expect(run2.capturedCount).toBe(1);
    expect(run2.reusedCount).toBe(5);
    expect(run2.pendingCount).toBe(0);
    expect(run2.repeatFetchCount).toBe(0);
    expect(run2.aiObservationCount).toBe(2); // L20 + context neighbor L17
    expect(reviewCalls[1]).toEqual(['L17', 'L20']);

    // Run 3: Uncaptured frame (capture callback omits L49 on a fresh edit) -> explicitly marked 'pending'!
    const targetsWithL49Edited = makeTargets('v2').map((t) =>
      t.slotId === 'L49' ? { ...t, visualFingerprint: 'vis-L49-v2' } : t,
    );
    const run3 = await service.runBatch({
      outputDir: dir,
      title: '6-Frame QA Run 3 (L49 pending)',
      targets: targetsWithL49Edited,
      captureBatch: async () => new Map(),
      reviewCaptured,
    });
    expect(run3.reusedCount).toBe(5);
    expect(run3.pendingCount).toBe(1);
    const l49Entry = run3.entries.find((e) => e.slotId === 'L49');
    expect(l49Entry).toMatchObject({
      status: 'pending',
      reason: 'uncaptured-frame-pending-review',
    });
    expect(l49Entry?.verdict).toBeUndefined();

    // Both the edit and its context changed. A missing neighbor must not inherit the old pixels.
    const changed = makeTargets('v3').map(t => t.slotId === 'L17' ? { ...t, visualFingerprint: 'new-context' } : t);
    const partial = await service.runBatch({
      outputDir: dir, title: 'Missing changed context', targets: changed, reviewCaptured,
      captureBatch: requested => captureBatch(requested.filter(t => t.slotId !== 'L17')),
    });
    expect(partial.entries.find(item => item.slotId === 'L17')).toMatchObject({ status: 'pending' });
    expect(reviewCalls.at(-1)).toEqual(['L20']);
  });
});
