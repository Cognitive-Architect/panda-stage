import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  LayerService,
  PROJECT_SCHEMA_VERSION,
  migrateProject,
  evaluateShotAtTime,
  frameTimeMs,
} from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { applyDesktopLayerKeyframe } from '../../src/renderer/shell/desktopAutomationLayerKeyframe';
import { iterateFormalProjectFrameSchedule } from '../../src/shared/export-types';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe('layer placement persistence lifecycle', () => {
  it('creates, moves, locks, saves, and reopens the exact center coordinates', async () => {
    const parent = await mkdtemp(
      path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-stage-day22-'),
    );
    temporaryRoots.push(parent);
    const projectRoot = path.join(parent, 'placement.pandastage');
    const project = migrateProject(exampleProject);
    const shot = project.shots[0]!;
    const asset = project.assets[0]!;
    const service = new LayerService({
      createId: () =>
        'd2220000-0000-4000-8000-000000000001',
      now: () => new Date('2026-07-26T02:00:00.000Z'),
    });
    const created = service.createFromAsset(project, shot.id, {
      version: 2,
      assetId: asset.id,
      type: 'asset-image',
      position: { x: 420.5, y: 260.25 },
    });
    const moved = service.updatePosition(
      created.project,
      shot.id,
      created.layer.id,
      { x: 777.75, y: 444.5 },
    );
    const locked = service.setLocked(
      moved,
      shot.id,
      created.layer.id,
      true,
    );
    const projectService = new ProjectService();

    await mkdir(projectRoot, { recursive: true });
    await writeFile(
      path.join(projectRoot, 'project.json'),
      `${JSON.stringify(project, null, 2)}\n`,
      'utf8',
    );
    await projectService.save(projectRoot, locked, 3);
    const reopened = await projectService.open(projectRoot);
    const reopenedLayer = reopened.project.shots[0]!.layers.find(
      (layer) => layer.id === created.layer.id,
    );
    const serialized = JSON.parse(
      await readFile(
        path.join(projectRoot, 'project.json'),
        'utf8',
      ),
    );

    expect(reopened).toMatchObject({
      migrated: false,
      sourceVersion: PROJECT_SCHEMA_VERSION,
    });
    expect(reopenedLayer).toMatchObject({
      source: { kind: 'asset', assetId: asset.id },
      anchor: 'center',
      x: 777.75,
      y: 444.5,
      locked: true,
    });
    expect(serialized).not.toHaveProperty('selectedLayerId');
    expect(serialized.shots[0].layers).toContainEqual(
      expect.objectContaining({
        id: created.layer.id,
        x: 777.75,
        y: 444.5,
        locked: true,
      }),
    );
  });
  it('exports the first plain-image root key on its authored frame after saving and reopening', async () => {
    const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-image-key-'));
    temporaryRoots.push(parent);
    const projectRoot = path.join(parent, 'first-key.pandastage');
    const project = migrateProject(exampleProject);
    const shot = project.shots[0]!;
    shot.durationMs = 6000;
    const placed = new LayerService().createFromAsset(project, shot.id, {
      version: 2, assetId: project.assets[0]!.id, type: 'asset-image', position: { x: 600, y: 330 },
    });
    const keyframe = { name: 'layer.keyframe' as const, shotId: shot.id, layerId: placed.layer.id };
    const keyed = applyDesktopLayerKeyframe(placed.project, { ...keyframe,
      edit: { kind: 'upsert', timeMs: frameTimeMs(118), values: { 'transform.offsetX': -50 } },
    }).project;
    // A held preceding key makes an incorrect 1ms sample visible for a full output frame.
    const held = applyDesktopLayerKeyframe(keyed, { ...keyframe,
      edit: { kind: 'easing', timeMs: 0, property: 'transform.offsetX', curve: { kind: 'preset', easing: 'step' } },
    }).project;

    await mkdir(projectRoot);
    await writeFile(path.join(projectRoot, 'project.json'), JSON.stringify(project));
    const projects = new ProjectService();
    await projects.save(projectRoot, held);
    const { project: reopened } = await projects.open(projectRoot);
    const reopenedShot = reopened.shots[0]!;
    const schedule = [...iterateFormalProjectFrameSchedule(reopened)];
    const x = (sample: ReturnType<typeof evaluateShotAtTime>) =>
      sample.layers.find(layer => layer.id === placed.layer.id)?.x;
    expect(schedule[118]!.shotLocalTimeMs).toBe(frameTimeMs(118) - 1);
    for (const [frame, expectedX] of [[117, 600], [118, 550]] as const) {
      expect(x(evaluateShotAtTime(reopenedShot, frameTimeMs(frame), reopened))).toBe(expectedX);
      expect(x(evaluateExportShotAtTime(reopened, reopenedShot, schedule[frame]!.shotLocalTimeMs))).toBe(expectedX);
    }
    // Off-grid times still evaluate at the exact requested time, not the nearest key.
    expect(x(evaluateExportShotAtTime(reopened, reopenedShot, frameTimeMs(118) - 2))).toBe(600);
  });

});
