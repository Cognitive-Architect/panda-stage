import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { planMixedEpisodeSheet } from '../../src/domain/scene/mixedEpisodeCompile';
import { EpisodeCompileMixedSheetSchema } from '../../src/shared/episode-compile-sheet';
import { EpisodeCompileCreateCommand } from '../../src/shared/episode-production';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';
import { readEditBase, validateProjectEdit, withValidatedProjectBatch } from '../../src/domain/editor-project-edit';

it('drops trust for derived snapshots when a batch exits exceptionally', () => {
  let snapshot = buildProject();
  expect(() => withValidatedProjectBatch(snapshot, root => {
    snapshot = validateProjectEdit(root, { ...root, name: '临时制作单' });
    expect(readEditBase(snapshot)).toBe(snapshot);
    throw new Error('cancel');
  })).toThrow('cancel');
  expect(readEditBase(snapshot)).not.toBe(snapshot);
});

describe('#2707 unified episode sheet O(N) assembly, catalogSummary, and lifted limits', () => {
  it('compiles a 50-shot episode with <= 4 full ProjectSchema.parse calls and under 1.5s assembly core', () => {
    const base = buildProject();
    const shots = Array.from({ length: 50 }, (_, index) => ({
      key: `shot${index + 1}`,
      fidelity: 'storyboard-dialogue' as const,
      script: `镜头：第${index + 1}镜\n时长：3000ms\n背景：背景\n出场：熊猫\n对白：\n旁白：第${index + 1}句台词。`,
      scene: {
        background: { kind: 'image' as const, assetId: IDS.assetBg },
        cast: { 0: { characterId: IDS.character } },
        castPositions: { 0: { x: 400, y: 500 } },
      },
    }));

    const sheet = EpisodeCompileMixedSheetSchema.parse({
      version: 2,
      source: { key: 'ep01-fast', version: 'v1' },
      operation: 'create',
      productionMode: 'strict',
      authorizationRefs: [],
      deliveryChecks: [],
      shots,
    });

    const parseSpy = vi.spyOn(ProjectSchema, 'parse');
    const started = performance.now();
    try {
      const planned = planMixedEpisodeSheet(base, sheet);
      const elapsedMs = performance.now() - started;

      expect(planned.receipt.complete).toBe(true);
      expect(planned.receipt.impact.candidateNewShots).toBe(50);
      // Previously ~102 full ProjectSchema.parse calls (O(N^2)); with validated batch <= 4!
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(elapsedMs).toBeLessThan(1500);

      // Aggregated catalogSummary & per-shot readiness for 3-5 turn AI loop
      expect(planned.receipt.catalogSummary).toBeDefined();
      expect(planned.receipt.catalogSummary.availableCharacters.length).toBeGreaterThanOrEqual(1);
      expect(planned.receipt.catalogSummary.readyShotKeys).toHaveLength(50);
      expect(planned.receipt.catalogSummary.blockedShotKeys).toHaveLength(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('reports isolated blockedShotKeys alongside readyShotKeys for patch-only recovery', () => {
    const base = buildProject();
    const sheet = EpisodeCompileMixedSheetSchema.parse({
      version: 2,
      source: { key: 'ep01-partial', version: 'v1' },
      operation: 'create',
      productionMode: 'strict',
      authorizationRefs: [],
      deliveryChecks: [],
      shots: [
        {
          key: 'goodShot',
          fidelity: 'storyboard-dialogue',
          script: '镜头：好镜头\n时长：2000ms\n背景：背景\n出场：熊猫',
          scene: {
            background: { kind: 'image', assetId: IDS.assetBg },
            cast: { 0: { characterId: IDS.character } },
          },
        },
        {
          key: 'blockedShot',
          fidelity: 'director',
          script: '镜头：缺项镜头\n时长：2000ms',
          requirements: [{ key: 'req1', kind: 'effect', detail: '未接线特效', required: true }],
        },
      ],
    });

    const planned = planMixedEpisodeSheet(base, sheet);
    expect(planned.receipt.complete).toBe(false);
    expect(planned.receipt.catalogSummary.readyShotKeys).toEqual(['goodShot']);
    expect(planned.receipt.catalogSummary.blockedShotKeys).toEqual(['blockedShot']);
  });

  it('admits >64 shots in EpisodeCompileMixedSheetSchema, >100 media in EpisodeCompileCreateCommand, and >32 ops in batch', () => {
    const manyShots = Array.from({ length: 80 }, (_, i) => ({
      key: `s${i + 1}`,
      fidelity: 'script-cast' as const,
      script: `镜头：镜${i + 1}\n时长：1500ms`,
    }));
    expect(() =>
      EpisodeCompileMixedSheetSchema.parse({
        version: 2,
        source: { key: 'ep-big', version: 'v1' },
        operation: 'create',
        productionMode: 'draft',
        authorizationRefs: [],
        deliveryChecks: [],
        shots: manyShots,
      }),
    ).not.toThrow();

    const media: Record<string, string> = {};
    for (let i = 1; i <= 150; i++) media[`m${i}`] = `D:/assets/bg_${i}.png`;
    expect(() =>
      EpisodeCompileCreateCommand.parse({
        name: 'episode.compile',
        mode: 'create',
        sessionId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        action: {
          kind: 'submit',
          parentDirectory: 'D:/projects',
          name: 'BigEp',
          sheet: {
            version: 2,
            source: { key: 'ep-big', version: 'v1' },
            operation: 'create',
            productionMode: 'draft',
            authorizationRefs: [],
            deliveryChecks: [],
            shots: [{ key: 's1', fidelity: 'script-cast', script: '镜头：镜1\n时长：1500ms' }],
          },
          media,
          recordings: {},
        },
      }),
    ).not.toThrow();

    const batchOps = Array.from({ length: 64 }, () => ({
      name: 'shot.edit' as const,
      shotId: IDS.shot,
      edit: { kind: 'duration' as const, durationMs: 2000 },
    }));
    expect(() =>
      DesktopAutomationSocketCommandSchema.parse({
        name: 'batch',
        session: { sessionId: crypto.randomUUID(), instanceId: 1, projectId: IDS.project },
        operations: batchOps,
      }),
    ).not.toThrow();
  });
});
