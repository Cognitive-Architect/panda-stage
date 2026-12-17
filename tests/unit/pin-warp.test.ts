import { createBlankNativeGraphicDefinition, setNativeGraphicDrawing } from '../../src/domain/services/NativeGraphicDefinitionService';
import { addPinWarpHandle, evaluatePinWarpAtTime, listPinWarpHandles, pinWarpRestPointForPaintedPoint, readPinWarpTopology, requirePinWarpHandleIndex, retirePinWarpHandle } from '../../src/domain/pin-warp';
import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  LayerSchema,
  LayerService,
  ShotService,
  TimelineEventBatchService,
  PinWarpAuthoringSchema,
  ProjectSchema,
  addPinWarpPoseAtTime,
  buildPinWarpGrid,
  createPinWarp,
  evaluatePinWarpMesh,
  evaluateShotAtTime,
  migrateProject,
  pinWarpRectForImage,
  removePinWarpPoseAtTime,
  reseedPinWarpPins,
  resolvePinWarpPoseAtTime,
  seedPinWarpPoints,
  setPinWarpMeshDensity,
  setPinWarpPinAtTime,
  validatePinWarpForShot,
  type PinWarp,
  type PinWarpPoint,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { LayerSelectionStore } from '../../src/renderer/stores/selectionStore';

const IMAGE_RECT = pinWarpRectForImage(400, 300)!;
const MESH = { columns: 3, rows: 2 };

/** Real editor store + LayerStore/LayerService, mirroring the layer-store suite. */
function harness(initialProject: Project = migrateProject(exampleProject)) {
  const editor = new EditorProjectStore();
  editor.open('D:\\pin-warp.pandastage', initialProject);
  const listeners = new Set<() => void>();
  let shotId = initialProject.shots[0]!.id;
  const shots = {
    getCurrentShotId: () => shotId,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    select: (nextShotId: string) => {
      shotId = nextShotId;
      listeners.forEach((listener) => listener());
    },
  };
  let id = 0;
  const service = new LayerService({
    createId: () => `f1460000-0000-4000-8000-${String(++id).padStart(12, '0')}`,
    now: () => new Date('2026-11-28T00:00:00.000Z'),
  });
  const selection = new LayerSelectionStore(editor, shots);
  return {
    project: initialProject,
    editor,
    shots,
    service,
    selection,
    layers: new LayerStore(editor, shots, service, selection),
  };
}

/** Adds one ordinary bitmap Layer from the demo background asset and returns its id. */
function addBitmapLayer(input: ReturnType<typeof harness>): string {
  const layer = input.layers.createFromAsset({
    version: 2,
    assetId: input.project.assets[0]!.id,
    type: 'asset-image',
    position: { x: 960, y: 540 },
  });
  return layer.id;
}

function snapshotProject(input: ReturnType<typeof harness>): Project {
  const snapshot = input.editor.getSnapshot();
  if (!snapshot) throw new Error('missing snapshot');
  return snapshot.project;
}

function findLayer(project: Project, layerId: string) {
  const layer = project.shots[0]!.layers.find((candidate) => candidate.id === layerId);
  if (!layer) throw new Error(`missing layer ${layerId}`);
  return layer;
}

function displacement(from: PinWarpPoint, to: PinWarpPoint): number {
  return Math.hypot(to.x - from.x, to.y - from.y);
}

describe('pin-warp deterministic triangulated mesh', () => {
  it('builds a stable row-major grid with alternating cell diagonals', () => {
    const grid = buildPinWarpGrid(IMAGE_RECT, MESH)!;
    expect(grid.restVertices).toHaveLength((MESH.columns + 1) * (MESH.rows + 1));
    expect(grid.uvPerVertex).toHaveLength(grid.restVertices.length);
    expect(grid.triangles).toHaveLength(MESH.columns * MESH.rows * 2);
    // Same input -> identical output (stable order, no hidden state).
    expect(buildPinWarpGrid(IMAGE_RECT, MESH)).toEqual(grid);
    expect(grid.restVertices[0]).toEqual({ x: -200, y: -150 });
    // Row-major: vertices 0..3 are the first row.
    expect(grid.restVertices[3]).toEqual({ x: 200, y: -150 });
    expect(grid.restVertices[4]).toEqual({ x: -200, y: 0 });
    // Cell (0,0) falls top-left -> bottom-right; cell (1,0) rises.
    expect(grid.triangles[0]).toEqual([0, 1, 5]);
    expect(grid.triangles[1]).toEqual([0, 5, 4]);
    expect(grid.triangles[2]).toEqual([1, 2, 5]);
    expect(grid.triangles[3]).toEqual([2, 6, 5]);
    // UVs are image pixels, the rect's top-left is the origin.
    expect(grid.uvPerVertex[0]).toEqual({ x: 0, y: 0 });
    expect(grid.uvPerVertex[grid.uvPerVertex.length - 1]).toEqual({
      x: 400,
      y: 300,
    });
  });

  it('evaluates the same pins to byte-identical vertices/triangles every call', () => {
    const restPins = seedPinWarpPoints(IMAGE_RECT);
    const pins = restPins.map((pin, index) =>
      index === 1 ? { x: pin.x, y: pin.y + 60 } : pin,
    );
    const first = evaluatePinWarpMesh({ restPins, pins, mesh: MESH, rect: IMAGE_RECT });
    const second = evaluatePinWarpMesh({ restPins, pins, mesh: MESH, rect: IMAGE_RECT });
    expect(first.status).toBe('valid');
    expect(second).toEqual(first);
    if (first.status !== 'valid') return;
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('rigid MLS is the identity when every pin is at rest', () => {
    const restPins = seedPinWarpPoints(IMAGE_RECT);
    const result = evaluatePinWarpMesh({
      restPins,
      pins: restPins.map((pin) => ({ ...pin })),
      mesh: MESH,
      rect: IMAGE_RECT,
    });
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.mesh.vertices).toEqual(result.mesh.restVertices);
    expect(result.mesh.flippedTriangleCount).toBe(0);
  });

  it('moves nearby vertices for one dragged pin and leaves far ones ~fixed', () => {
    const restPins = seedPinWarpPoints(IMAGE_RECT);
    const drag = { dx: 0, dy: 60 };
    const pins = restPins.map((pin, index) =>
      index === 1 ? { x: pin.x + drag.dx, y: pin.y + drag.dy } : pin,
    );
    const result = evaluatePinWarpMesh({ restPins, pins, mesh: MESH, rect: IMAGE_RECT });
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    const { restVertices, vertices } = result.mesh;
    // Vertex (1) is near the dragged center-top pin: it must visibly move.
    expect(displacement(restVertices[1]!, vertices[1]!)).toBeGreaterThan(10);
    // Vertex (8) sits exactly on the far bottom-left pin: the deformation
    // interpolates that pin, so it must not move at all.
    expect(vertices[8]).toEqual(restVertices[8]);
    // A far, non-pin vertex only picks up a small rigid share of the drag.
    expect(displacement(restVertices[6]!, vertices[6]!)).toBeLessThan(15);
  });

  it('reports invalid meshes instead of NaN for degenerate input', () => {
    const restPins = seedPinWarpPoints(IMAGE_RECT);
    expect(
      evaluatePinWarpMesh({
        restPins,
        pins: restPins.slice(0, 3),
        mesh: MESH,
        rect: IMAGE_RECT,
      }),
    ).toEqual({ status: 'invalid', reason: 'pin-count-mismatch' });
    expect(
      evaluatePinWarpMesh({
        restPins: [restPins[0]!, { ...restPins[0]! }, restPins[2]!],
        pins: [restPins[0]!, { ...restPins[0]! }, restPins[2]!],
        mesh: MESH,
        rect: IMAGE_RECT,
      }),
    ).toEqual({ status: 'invalid', reason: 'duplicate-pins' });
    expect(
      evaluatePinWarpMesh({
        restPins,
        pins: restPins.map(() => ({ x: 0, y: 0 })),
        mesh: MESH,
        rect: IMAGE_RECT,
      }),
    ).toEqual({ status: 'invalid', reason: 'degenerate-triangle' });
    expect(
      evaluatePinWarpMesh({
        restPins,
        pins: restPins.map((pin) => ({ x: pin.x, y: pin.y })),
        mesh: MESH,
        rect: { ...IMAGE_RECT, width: 0 },
      }),
    ).toEqual({ status: 'invalid', reason: 'invalid-local-rect' });
    expect(
      evaluatePinWarpMesh({
        restPins,
        pins: restPins.map((pin, index) =>
          index === 1 ? { x: Number.NaN, y: pin.y } : pin,
        ),
        mesh: MESH,
        rect: IMAGE_RECT,
      }),
    ).toEqual({ status: 'invalid', reason: 'non-finite' });
  });
});

describe('pin-warp pose interpolation', () => {
  const restPins = seedPinWarpPoints(IMAGE_RECT);
  const draggedPins = restPins.map((pin, index) =>
    index === 1 ? { x: pin.x + 40, y: pin.y + 80 } : pin,
  );

  it('is exact at authored times, linear between, and holds outside', () => {
    const pinWarp: PinWarp = {
      mesh: MESH,
      restPins,
      poses: [
        { timeMs: 125, pins: restPins.map((pin) => ({ ...pin })) },
        { timeMs: 500, pins: draggedPins.map((pin) => ({ ...pin })) },
      ],
    };
    const atFirst = resolvePinWarpPoseAtTime(pinWarp, 125);
    expect(atFirst).toMatchObject({ status: 'valid', mode: 'exact' });
    if (atFirst.status === 'valid') expect(atFirst.pins).toEqual(restPins);

    const atLast = resolvePinWarpPoseAtTime(pinWarp, 500);
    expect(atLast).toMatchObject({ status: 'valid', mode: 'exact' });
    if (atLast.status === 'valid') expect(atLast.pins).toEqual(draggedPins);

    const between = resolvePinWarpPoseAtTime(pinWarp, 312);
    expect(between).toMatchObject({ status: 'valid', mode: 'between' });
    if (between.status === 'valid') {
      const progress = (312 - 125) / (500 - 125);
      between.pins.forEach((pin, index) => {
        expect(pin.x).toBeCloseTo(
          restPins[index]!.x + (draggedPins[index]!.x - restPins[index]!.x) * progress,
          12,
        );
        expect(pin.y).toBeCloseTo(
          restPins[index]!.y + (draggedPins[index]!.y - restPins[index]!.y) * progress,
          12,
        );
      });
    }

    const before = resolvePinWarpPoseAtTime(pinWarp, 0);
    expect(before).toMatchObject({ status: 'valid', mode: 'hold-before' });
    if (before.status === 'valid') expect(before.pins).toEqual(restPins);

    const after = resolvePinWarpPoseAtTime(pinWarp, 2_900);
    expect(after).toMatchObject({ status: 'valid', mode: 'hold-after' });
    if (after.status === 'valid') expect(after.pins).toEqual(draggedPins);

    // Deterministic: the same query always resolves the same pose.
    expect(resolvePinWarpPoseAtTime(pinWarp, 312)).toEqual(between);
  });

  it('reports unordered poses and pin-count mismatches as invalid', () => {
    expect(
      resolvePinWarpPoseAtTime(
        {
          mesh: MESH,
          restPins,
          poses: [
            { timeMs: 500, pins: restPins },
            { timeMs: 125, pins: restPins },
          ],
        },
        0,
      ),
    ).toEqual({ status: 'invalid', reason: 'pose-times-not-ascending' });
    expect(
      resolvePinWarpPoseAtTime(
        {
          mesh: MESH,
          restPins,
          poses: [{ timeMs: 0, pins: restPins.slice(0, 2) }],
        },
        0,
      ),
    ).toEqual({ status: 'invalid', reason: 'pin-count-mismatch' });
  });

  it('auto-keys a pose when a pin is written at a new time', () => {
    const pinWarp: PinWarp = {
      mesh: MESH,
      restPins,
      poses: [{ timeMs: 0, pins: restPins }],
    };
    const next = setPinWarpPinAtTime({
      pinWarp,
      timeMs: 500,
      pinIndex: 1,
      point: { x: 0, y: 60 },
    });
    expect(next.poses).toHaveLength(2);
    expect(next.poses.map((pose) => pose.timeMs)).toEqual([0, 500]);
    expect(next.poses[1]!.pins[1]).toEqual({ x: 0, y: 60 });
    // An unchanged write at the same time is idempotent.
    expect(
      setPinWarpPinAtTime({
        pinWarp: next,
        timeMs: 500,
        pinIndex: 1,
        point: { x: 0, y: 60 },
      }),
    ).toEqual(next);
    // Pose editing helpers are pure and keep ascending order.
    const added = addPinWarpPoseAtTime(next, 250);
    expect(added.poses.map((pose) => pose.timeMs)).toEqual([0, 250, 500]);
    const removed = removePinWarpPoseAtTime(added, 250);
    expect(removed.poses.map((pose) => pose.timeMs)).toEqual([0, 500]);
    expect(() => removePinWarpPoseAtTime({ ...pinWarp, poses: [pinWarp.poses[0]!] }, 0)).toThrow();
    expect(setPinWarpMeshDensity(next, { columns: 6, rows: 5 }).mesh).toEqual({
      columns: 6,
      rows: 5,
    });
    expect(reseedPinWarpPins(next, IMAGE_RECT).poses[1]!.pins).toEqual(
      seedPinWarpPoints(IMAGE_RECT),
    );
  });

  it('accepts the authoring contract only for on-grid, in-shot, matching poses', () => {
    const valid = createPinWarp(IMAGE_RECT, 0);
    expect(PinWarpAuthoringSchema.safeParse(valid).success).toBe(true);
    expect(validatePinWarpForShot(valid, 3_000)).toEqual([]);
    expect(
      PinWarpAuthoringSchema.safeParse({
        ...valid,
        poses: [{ timeMs: 0, pins: valid.restPins.slice(1) }],
      }).success,
    ).toBe(false);
    const offGrid = createPinWarp(IMAGE_RECT, 0);
    offGrid.poses.push({ timeMs: 1, pins: valid.restPins });
    expect(
      validatePinWarpForShot(offGrid, 3_000).map((issue) => issue.message),
    ).toContain('姿态时间必须落在项目帧网格上。');
    const outOfShot = createPinWarp(IMAGE_RECT, 0);
    outOfShot.poses.push({ timeMs: 3_500, pins: valid.restPins });
    expect(
      validatePinWarpForShot(outOfShot, 3_000).map((issue) => issue.message),
    ).toContain('姿态时间超出镜头时长。');
  });
});

describe('pin-warp evaluation and authoring on the formal project', () => {
  it('flows one evaluated mesh per Layer frame through evaluateShotAtTime', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    const project = snapshotProject(input);
    const shot = project.shots[0]!;

    const atRest = evaluateShotAtTime(shot, 0, project).layers.find(
      (layer) => layer.id === layerId,
    );
    expect(atRest?.pinWarp?.status).toBe('valid');
    if (atRest?.pinWarp?.status !== 'valid') return;
    expect(atRest.pinWarp.mode).toBe('exact');
    expect(atRest.pinWarp.mesh.vertices).toEqual(
      atRest.pinWarp.mesh.restVertices,
    );

    const layer = findLayer(project, layerId);
    expect(layer.pinWarp?.restPins).toHaveLength(6);
    expect(layer.pinWarp?.poses).toHaveLength(1);
  });

  it('keeps Layers without pinWarp byte-identical (no new evaluated field)', () => {
    const project = migrateProject(exampleProject);
    const evaluated = evaluateShotAtTime(project.shots[0]!, 0, project);
    for (const layer of evaluated.layers) {
      expect(Object.hasOwn(layer, 'pinWarp')).toBe(false);
    }
    expect(JSON.stringify(evaluated)).not.toContain('pinWarp');
  });

  it('degrades locally to the un-warped image for invalid or unsupported warp data', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    const project = snapshotProject(input);
    const shot = project.shots[0]!;
    const layer = findLayer(project, layerId);
    expect(layer.pinWarp).toBeDefined();

    // The load-tolerant reader accepts semantically broken data; the formal
    // evaluation reports `invalid` so renderers keep the plain image path.
    const brokenProject = ProjectSchema.parse({
      ...project,
      shots: [
        {
          ...shot,
          layers: shot.layers.map((entry) =>
            entry.id === layerId
              ? {
                  ...entry,
                  pinWarp: {
                    ...layer.pinWarp!,
                    poses: [
                      {
                        timeMs: 0,
                        pins: layer.pinWarp!.restPins.slice(0, 3),
                      },
                    ],
                  },
                }
              : entry,
          ),
        },
      ],
    });
    const brokenShot = brokenProject.shots[0]!;
    const evaluated = evaluateShotAtTime(brokenShot, 0, brokenProject);
    const broken = evaluated.layers.find((entry) => entry.id === layerId);
    expect(broken?.pinWarp).toEqual({
      status: 'invalid',
      reason: 'pin-count-mismatch',
    });
    // Other Layers keep their exact pre-change evaluation.
    const control = evaluateShotAtTime(shot, 0, project);
    for (const entry of evaluated.layers.filter((candidate) => candidate.id !== layerId)) {
      expect(entry).toEqual(control.layers.find((candidate) => candidate.id === entry.id));
    }

    // Non-bitmap Layers also degrade instead of throwing.
    const characterLayer = shot.layers.find((entry) => entry.source.kind === 'character')!;
    const unsupported = ProjectSchema.parse({
      ...project,
      shots: [
        {
          ...shot,
          layers: shot.layers.map((entry) =>
            entry.id === characterLayer.id
              ? { ...entry, pinWarp: layer.pinWarp }
              : entry,
          ),
        },
      ],
    });
    const unsupportedEvaluated = evaluateShotAtTime(
      unsupported.shots[0]!,
      0,
      unsupported,
    ).layers.find((entry) => entry.id === characterLayer.id);
    expect(unsupportedEvaluated?.pinWarp).toEqual({
      status: 'invalid',
      reason: 'unsupported-layer',
    });

    // LayerSchema itself accepts the additive field on a normal Layer.
    expect(LayerSchema.safeParse(findLayer(project, layerId)).success).toBe(true);
  });
});

describe('pin-warp editor store: independence, seek, persistence, undo', () => {
  it('keeps two instances with different pins independent', () => {
    const input = harness();
    const firstId = addBitmapLayer(input);
    const secondId = addBitmapLayer(input);
    input.layers.bindPinWarp(firstId, 0);
    input.layers.bindPinWarp(secondId, 0);
    const project = snapshotProject(input);

    input.layers.setPinWarpPin(firstId, 500, 1, { x: 0, y: 120 });
    const nextProject = snapshotProject(input);
    const evaluated = evaluateShotAtTime(nextProject.shots[0]!, 500, nextProject);
    const first = evaluated.layers.find((layer) => layer.id === firstId)!;
    const second = evaluated.layers.find((layer) => layer.id === secondId)!;
    expect(first.pinWarp?.status).toBe('valid');
    expect(second.pinWarp?.status).toBe('valid');
    if (first.pinWarp?.status !== 'valid' || second.pinWarp?.status !== 'valid') return;
    expect(first.pinWarp.pins[1]).toEqual({ x: 0, y: 120 });
    // The other instance keeps its authored rest pose.
    const control = evaluateShotAtTime(project.shots[0]!, 500, project).layers.find(
      (layer) => layer.id === secondId,
    )!;
    if (control.pinWarp?.status !== 'valid') return;
    expect(second.pinWarp).toEqual(control.pinWarp);
  });

  it('is stable across random seeks and never accumulates deformation', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    input.layers.setPinWarpPin(layerId, 500, 1, { x: 0, y: 120 });
    input.layers.setPinWarpPin(layerId, 1_000, 1, { x: 0, y: -120 });
    const project = snapshotProject(input);
    const shot = project.shots[0]!;
    const times = [0, 125, 250, 417, 500, 750, 958, 1_000, 1_500, 2_500, 3_000];
    const direct = new Map(
      times.map((timeMs) => [
        timeMs,
        evaluateShotAtTime(shot, timeMs, project).layers.find(
          (layer) => layer.id === layerId,
        )?.pinWarp,
      ]),
    );
    // Evaluate in a different (random) order; every result must be identical.
    for (const timeMs of [...times].reverse()) {
      const again = evaluateShotAtTime(shot, timeMs, project).layers.find(
        (layer) => layer.id === layerId,
      )?.pinWarp;
      expect(again).toEqual(direct.get(timeMs));
    }
    // Resting frame keeps the identity mesh; only the authored pose moves.
    const atZero = direct.get(0);
    if (atZero?.status !== 'valid') throw new Error('expected valid warp');
    expect(atZero.mesh.vertices).toEqual(atZero.mesh.restVertices);
  });

  it('reproduces the evaluated mesh after save/reopen', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    input.layers.setPinWarpPin(layerId, 500, 1, { x: 0, y: 120 });
    const saved = snapshotProject(input);
    const reopened = migrateProject(JSON.parse(JSON.stringify(saved)));
    const before = evaluateShotAtTime(saved.shots[0]!, 500, saved).layers.find(
      (layer) => layer.id === layerId,
    )?.pinWarp;
    const after = evaluateShotAtTime(
      reopened.shots[0]!,
      500,
      reopened,
    ).layers.find((layer) => layer.id === layerId)?.pinWarp;
    expect(after).toEqual(before);
    expect(findLayer(reopened, layerId).pinWarp).toEqual(
      findLayer(saved, layerId).pinWarp,
    );
  });

  it('commits one pin drag as exactly one undo entry, and no-op drags write nothing', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    const binding = input.editor.getSnapshot()!;
    let notifications = 0;
    const unsubscribe = input.editor.subscribe(() => {
      notifications += 1;
    });

    input.layers.setPinWarpPin(layerId, 500, 1, { x: 0, y: 120 });
    expect(notifications).toBe(1);
    expect(input.editor.getSnapshot()!.revision).toBe(binding.revision + 1);
    const draggedProject = snapshotProject(input);

    // Writing the same pin value again is a no-op: no history entry.
    input.layers.setPinWarpPin(layerId, 500, 1, { x: 0, y: 120 });
    expect(notifications).toBe(1);
    expect(input.editor.getSnapshot()!.revision).toBe(binding.revision + 1);

    expect(input.editor.undo()).toBe(true);
    // Undo replays the previous Project snapshot and advances the live revision.
    expect(input.editor.getSnapshot()!.project).toEqual(binding.project);
    expect(notifications).toBe(2);
    expect(input.editor.redo()).toBe(true);
    expect(input.editor.getSnapshot()!.project).toEqual(draggedProject);
    expect(notifications).toBe(3);
    unsubscribe();
  });

  it('rejects authoring on unsupported Layers and out-of-range density', () => {
    const input = harness();
    const shot = input.project.shots[0]!;
    const characterLayer = shot.layers.find((layer) => layer.source.kind === 'character')!;
    expect(() => input.layers.bindPinWarp(characterLayer.id, 0)).toThrow(
      '仅普通位图和原生 Graphic 图层支持控制点变形。',
    );
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    expect(() =>
      input.layers.setPinWarpMeshDensity(layerId, { columns: 0, rows: 3 }),
    ).toThrow();
    expect(() =>
      input.layers.setPinWarpMeshDensity(layerId, { columns: 25, rows: 3 }),
    ).toThrow();
  });

  it('treats an interpolated-frame net-zero drag as no project update, no pose, and no History (#1471 R5)', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    input.layers.setPinWarpPin(layerId, 1_000, 1, { x: 0, y: 120 });
    const projectBefore = snapshotProject(input);
    const snapshotBefore = input.editor.getSnapshot()!;
    const undoBefore = input.editor.history.getSnapshot().undoCount;
    let notifications = 0;
    const unsubscribe = input.editor.subscribe(() => {
      notifications += 1;
    });

    // The Canvas commit path: the current time is snapped inside the service and
    // the committed point is the evaluated pin the handle was drawn at (drag out
    // and back to the same place).
    const evaluated = evaluateShotAtTime(projectBefore.shots[0]!, 500, projectBefore)
      .layers.find((layer) => layer.id === layerId)!;
    let evaluatedPin: PinWarpPoint | undefined;
    if (evaluated.pinWarp?.status === 'valid') evaluatedPin = evaluated.pinWarp.pins[1];
    expect(evaluated.pinWarp?.status).toBe('valid');
    if (!evaluatedPin) throw new Error('Expected an evaluated pin.');
    input.layers.setPinWarpPin(layerId, 505, 1, evaluatedPin);

    expect(notifications).toBe(0);
    expect(input.editor.getSnapshot()!.revision).toBe(snapshotBefore.revision);
    expect(input.editor.getSnapshot()!.project).toBe(projectBefore);
    expect(input.editor.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(findLayer(snapshotProject(input), layerId).pinWarp!.poses).toHaveLength(2);

    // Net-zero writes at an authored pose time stay no-ops too.
    input.layers.setPinWarpPin(layerId, 1_000, 1, { x: 0, y: 120 });
    expect(notifications).toBe(0);
    expect(input.editor.history.getSnapshot().undoCount).toBe(undoBefore);

    // A real drag on that same interpolated frame commits exactly one update,
    // one new pose, and one undo entry.
    input.layers.setPinWarpPin(layerId, 505, 1, {
      x: evaluatedPin.x + 10,
      y: evaluatedPin.y,
    });
    expect(notifications).toBe(1);
    expect(input.editor.getSnapshot()!.revision).toBe(snapshotBefore.revision + 1);
    expect(input.editor.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect(
      findLayer(snapshotProject(input), layerId).pinWarp!.poses.map((pose) => pose.timeMs),
    ).toEqual([0, 500, 1_000]);
    // One undo removes exactly that one drag.
    expect(input.editor.undo()).toBe(true);
    expect(
      findLayer(snapshotProject(input), layerId).pinWarp!.poses.map((pose) => pose.timeMs),
    ).toEqual([0, 1_000]);
    unsubscribe();
  });

  it('still inserts a pose through the explicit “记录当前姿态” action on an interpolated frame (#1471 R5)', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    input.layers.bindPinWarp(layerId, 0);
    input.layers.setPinWarpPin(layerId, 1_000, 1, { x: 0, y: 120 });
    const before = input.editor.getSnapshot()!;
    const undoBefore = input.editor.history.getSnapshot().undoCount;
    const projectBefore = snapshotProject(input);
    const evaluated = evaluateShotAtTime(projectBefore.shots[0]!, 500, projectBefore)
      .layers.find((layer) => layer.id === layerId)!;
    if (evaluated.pinWarp?.status !== 'valid') throw new Error('Expected a valid warp.');

    input.layers.addPinWarpPose(layerId, 500);

    expect(input.editor.getSnapshot()!.revision).toBe(before.revision + 1);
    expect(input.editor.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const pinWarp = findLayer(snapshotProject(input), layerId).pinWarp!;
    expect(pinWarp.poses.map((pose) => pose.timeMs)).toEqual([0, 500, 1_000]);
    expect(pinWarp.poses[1]!.pins).toEqual(evaluated.pinWarp.pins);
  });
});

describe('pin-warp net-zero pin writes (#1471 R5)', () => {
  it('protects late recorded poses in shots and templates and leaves them in place during Spacer', () => {
    const input = harness();
    const layerId = addBitmapLayer(input);
    const shotId = input.project.shots[0]!.id;
    input.layers.bindPinWarp(layerId, 0);
    input.layers.setPinWarpPin(layerId, 1_000, 1, { x: 0, y: 120 });
    const base = snapshotProject(input);
    const shot = base.shots[0]!;
    const eventId = '23900000-0000-4000-8000-000000000001';
    const project = ProjectSchema.parse({
      ...base,
      shots: [{
        ...shot,
        dialogues: [],
        audioClips: [],
        camera: undefined,
        timelineEvents: [{
          id: eventId, type: 'flip', layerId, startMs: 500, endMs: 500,
          axis: 'horizontal', flipped: true,
        }],
      }],
    });
    const shots = new ShotService();
    expect(() => shots.setDuration(project, shotId, 750)).toThrow(/1000ms/);
    const saved = shots.saveShotTemplate(project, shotId, { name: 'Pin Warp template' });
    const templateId = saved.shotTemplates![0]!.id;
    expect(() => shots.createShotFromTemplate(saved, templateId, { durationMs: 750 })).toThrow(/1000ms/);
    const instantiated = shots.createShotFromTemplate(saved, templateId, { durationMs: 1_250 });
    expect(instantiated.shots.at(-1)!.layers.find((layer) => layer.pinWarp)?.pinWarp?.poses.at(-1)?.timeMs)
      .toBe(1_000);

    const spacer = new TimelineEventBatchService();
    const options = { shotId, atMs: 500, durationMs: 250, layerIds: [layerId] };
    const plan = spacer.planInsertGap(project, options);
    expect(plan.eventIds).toContain(eventId);
    expect(plan.unsupported).toContainEqual(expect.objectContaining({ kind: 'pin-warp-pose', layerId }));
    const after = spacer.applyInsertGap(project, options);
    expect(after.shots[0]!.timelineEvents.find(({ id }) => id === eventId)?.startMs).toBe(750);
    expect(findLayer(after, layerId).pinWarp).toEqual(findLayer(project, layerId).pinWarp);
  });


  const restPins = seedPinWarpPoints(IMAGE_RECT);
  const posedPins = restPins.map((pin, index) =>
    index === 1 ? { x: pin.x + 40, y: pin.y + 80 } : pin,
  );
  const pinWarp: PinWarp = {
    mesh: MESH,
    restPins,
    poses: [
      { timeMs: 0, pins: restPins.map((pin) => ({ ...pin })) },
      { timeMs: 1_000, pins: posedPins.map((pin) => ({ ...pin })) },
    ],
  };

  function evaluatedPinAt(timeMs: number): PinWarpPoint {
    const evaluated = resolvePinWarpPoseAtTime(pinWarp, timeMs);
    if (evaluated.status !== 'valid') throw new Error('Expected a valid pose.');
    expect(evaluated.mode).toBe('between');
    return evaluated.pins[1]!;
  }

  it('returns the same pinWarp for a drag back to the interpolated evaluated pin', () => {
    const evaluatedPin = evaluatedPinAt(500);
    const noop = setPinWarpPinAtTime({
      pinWarp,
      timeMs: 500,
      pinIndex: 1,
      point: evaluatedPin,
    });
    // Same reference: no auto-key, no new pose, and services can skip the write.
    expect(noop).toBe(pinWarp);
    expect(noop.poses).toHaveLength(2);
    expect(JSON.stringify(noop)).toBe(JSON.stringify(pinWarp));
    // The no-op tolerance accepts sub-pixel float noise from a real drag.
    expect(setPinWarpPinAtTime({
      pinWarp,
      timeMs: 500,
      pinIndex: 1,
      point: { x: evaluatedPin.x + 1e-7, y: evaluatedPin.y - 1e-7 },
    })).toBe(pinWarp);
    // A net-zero write on an authored pose time is also a no-op.
    expect(setPinWarpPinAtTime({
      pinWarp,
      timeMs: 1_000,
      pinIndex: 1,
      point: posedPins[1]!,
    })).toBe(pinWarp);
  });

  it('still auto-keys exactly one pose for an actual interpolated-frame change', () => {
    const evaluatedPin = evaluatedPinAt(500);
    const evaluated = resolvePinWarpPoseAtTime(pinWarp, 500);
    if (evaluated.status !== 'valid') throw new Error('Expected a valid pose.');
    const changed = setPinWarpPinAtTime({
      pinWarp,
      timeMs: 500,
      pinIndex: 1,
      point: { x: evaluatedPin.x + 10, y: evaluatedPin.y },
    });
    expect(changed).not.toBe(pinWarp);
    expect(changed.poses.map((pose) => pose.timeMs)).toEqual([0, 500, 1_000]);
    expect(changed.poses[1]!.pins[1]).toEqual({
      x: evaluatedPin.x + 10,
      y: evaluatedPin.y,
    });
    // Other pins keep their evaluated interpolation, not the authored endpoints.
    expect(changed.poses[1]!.pins[0]).toEqual(evaluated.pins[0]);
    expect(changed.poses[1]!.pins[1]).not.toEqual(restPins[1]);
    expect(changed.poses[1]!.pins[1]).not.toEqual(posedPins[1]);
  });

  it('keeps the explicit pose-recording action inserting the evaluated pose', () => {
    const added = addPinWarpPoseAtTime(pinWarp, 500);
    expect(added).not.toBe(pinWarp);
    expect(added.poses.map((pose) => pose.timeMs)).toEqual([0, 500, 1_000]);
    const evaluated = resolvePinWarpPoseAtTime(pinWarp, 500);
    if (evaluated.status !== 'valid') throw new Error('Expected a valid pose.');
    expect(added.poses[1]!.pins).toEqual(evaluated.pins);
    // An existing exact-time pose still makes the explicit action idempotent.
    expect(addPinWarpPoseAtTime(added, 500)).toBe(added);
  });
});

it('keeps three original meshes exact while inserting and retiring controls, then scopes a correction to its neighborhood', () => {
  const rect = pinWarpRectForImage(100, 100)!;
  let warp = createPinWarp(rect, 0, { columns: 8, rows: 8 });
  for (const [timeMs, dy] of [[0, 5], [200, 13], [400, 18]] as const) {
    const initial = warp.restPins[1]!;
    warp = setPinWarpPinAtTime({ pinWarp: warp, timeMs, pinIndex: 1, point: { x: initial.x, y: initial.y + dy } });
  }
  const times = [0, 200, 400], before = times.map(time => evaluatePinWarpAtTime(warp, time, rect));
  expect(before.every(result => result.status === 'valid')).toBe(true);
  const centre = { x: 0, y: 0 };
  const withPoint = addPinWarpHandle(warp, centre, 'new-cuff');
  const removed = retirePinWarpHandle(withPoint, 'legacy-pin-2');
  expect(times.map(time => evaluatePinWarpAtTime(removed, time, rect))).toEqual(before);
  expect(listPinWarpHandles(removed)[1]?.id).toBe('legacy-pin-3');
  expect(requirePinWarpHandleIndex(removed, 'legacy-pin-3')).toBe(2);
  expect(() => requirePinWarpHandleIndex(removed, 'legacy-pin-2')).toThrow(/移除/);
  const mid = resolvePinWarpPoseAtTime(removed, 200);
  if (mid.status !== 'valid') throw new Error('Cannot sample fixture pose');
  const index = requirePinWarpHandleIndex(removed, 'new-cuff');
  const point = mid.pins[index]!;
  expect(point.y).toBeGreaterThan(0);
  const edited = setPinWarpPinAtTime({ pinWarp: removed, timeMs: 200, pinIndex: index, point: { x: point.x, y: point.y + 8 } });
  const changed = evaluatePinWarpAtTime(edited, 200, rect);
  const original = before[1]!;
  if (changed.status !== 'valid' || original.status !== 'valid') throw new Error('Mesh changed to invalid');
  expect(changed.mesh.vertices[0]).toEqual(original.mesh.vertices[0]);
  expect(changed.mesh.vertices[40]!.y).toBeCloseTo(original.mesh.vertices[40]!.y + 8);
  expect(pinWarpRestPointForPaintedPoint(changed.mesh, changed.mesh.vertices[40]!)).toEqual(centre);
  const near = addPinWarpHandle(edited, { x: 12.5, y: 0 }, 'nearby-cuff');
  expect([0, 100, 200, 300, 400].map(time => evaluatePinWarpAtTime(near, time, rect)))
    .toEqual([0, 100, 200, 300, 400].map(time => evaluatePinWarpAtTime(edited, time, rect)));
  const nearby = resolvePinWarpPoseAtTime(near, 200, rect);
  if (nearby.status !== 'valid') throw new Error('Expected valid detail pose.');
  expect(nearby.pins[requirePinWarpHandleIndex(near, 'nearby-cuff')]).toEqual(changed.mesh.vertices[41]);
  expect(PinWarpAuthoringSchema.parse(JSON.parse(JSON.stringify(near)))).toEqual(near);
  const remodel = setPinWarpMeshDensity(edited, { columns: 10, rows: 10 });
  expect(readPinWarpTopology(remodel).version).toBe(3);
  const remeshed = evaluatePinWarpAtTime(remodel, 200, rect);
  if (remeshed.status !== 'valid') throw new Error('Remesh changed to invalid');
  expect(remeshed.mesh.vertices[0]).toEqual(changed.mesh.vertices[0]);
  expect(remeshed.mesh.vertices[60]).toEqual(changed.mesh.vertices[40]);
  expect(PinWarpAuthoringSchema.parse(JSON.parse(JSON.stringify(remodel)))).toEqual(remodel);
});

it('evaluates one reusable native Graphic through the same formal warp without altering its definition', () => {
  const base = migrateProject(exampleProject);
  const author = createBlankNativeGraphicDefinition(base, { width: 80, height: 64 });
  const painted = setNativeGraphicDrawing(author.project, { animationId: author.animationId, frameOrdinal: 0,
    drawing: { geometry: { kind: 'rectangle', x: 10, y: 10, width: 50, height: 40 },
      fill: '#4488cc', stroke: null, opacity: 1 } });
  const service = new LayerService();
  const shotId = painted.project.shots[0]!.id;
  const placed = service.createFromAnimation(painted.project, shotId, { animationId: author.animationId, startTimeMs: 0, position: { x: 200, y: 200 } });
  const bound = service.bindPinWarp(placed.project, shotId, placed.layer.id, 0);
  const added = service.addPinWarpControl(bound, shotId, placed.layer.id, { x: 0, y: 0 });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(added)));
  expect(reopened.animations).toEqual(painted.project.animations);
  const sample = (project: Project) => evaluateShotAtTime(project.shots[0]!, 0, project).layers.find(row => row.id === placed.layer.id)?.pinWarp;
  expect(sample(reopened)).toMatchObject({ status: 'valid', mesh: { rect: { x: -40, y: -32, width: 80, height: 64 } } });
  const old = sample(bound), next = sample(reopened);
  if (old?.status !== 'valid' || next?.status !== 'valid') throw new Error('Vector mesh is invalid');
  expect(next.mesh).toEqual(old.mesh);
});

it('interpolates a newly dragged cuff from the inherited field and keeps a genuinely authored zero active', () => {
  const rect = { x: -50, y: -50, width: 100, height: 100 };
  let warp = createPinWarp(rect, 0, { columns: 8, rows: 8 });
  warp = addPinWarpHandle(warp, { x: 0, y: 0 }, 'old-support');
  warp = setPinWarpPinAtTime({ pinWarp: warp, timeMs: 0, pinIndex: 6, point: { x: 0, y: 8 }, rect });
  warp = addPinWarpHandle(warp, { x: 12.5, y: 0 }, 'new-cuff');
  const sample = (p: PinWarp, time: number, vertex = 41) => {
    const mesh = evaluatePinWarpAtTime(p, time, rect);
    if (mesh.status !== 'valid') throw new Error(mesh.reason);
    return mesh.mesh.vertices[vertex]!.y;
  };
  const moved = setPinWarpPinAtTime({ pinWarp: warp, timeMs: 1000, pinIndex: 7, point: { x: 12.5, y: 9 }, rect });
  const reopened = PinWarpAuthoringSchema.parse(JSON.parse(JSON.stringify(moved)));
  expect(sample(reopened, 0)).toBeCloseTo(8, 8);
  expect(sample(reopened, 42)).toBeCloseTo(8.042, 8);
  expect(sample(reopened, 500)).toBeCloseTo(8.5, 8);
  expect(sample(reopened, 1000)).toBeCloseTo(9, 8);
  const oldNeighbor = sample(warp, 0, 42);
  expect(sample(reopened, 0, 42)).toBeCloseTo(oldNeighbor, 8);
  expect(Math.abs(sample(reopened, 1, 42) - oldNeighbor)).toBeLessThan(0.1);
  expect(sample(reopened, 42, 42)).toBeGreaterThan(sample(reopened, 1, 42));
  expect(sample(reopened, 42, 42)).toBeLessThan(sample(reopened, 1000, 42));
  const recorded = PinWarpAuthoringSchema.parse(JSON.parse(JSON.stringify(addPinWarpPoseAtTime(reopened, 42, rect))));
  for (const time of [1, 41, 42, 43, 83, 500, 999]) {
    for (const vertex of [40, 41, 42, 43]) expect(sample(recorded, time, vertex)).toBeCloseTo(sample(reopened, time, vertex), 6);
  }
  const changedEarlierPin = setPinWarpPinAtTime({ pinWarp: reopened, timeMs: 42, pinIndex: 6, point: { x: 0, y: 8.5 }, rect });
  const keyed = PinWarpAuthoringSchema.parse(JSON.parse(JSON.stringify(changedEarlierPin)));
  expect(keyed.poses.find(row => row.timeMs === 42)?.detailInfluences).toEqual([{ id: 'new-cuff', weight: 0.042 }]);


  const lower = setPinWarpPinAtTime({ pinWarp: warp, timeMs: 0, pinIndex: 7, point: { x: 12.5, y: -1 }, rect });
  const crossing = setPinWarpPinAtTime({ pinWarp: lower, timeMs: 1000, pinIndex: 7, point: { x: 12.5, y: 1 }, rect });
  expect(sample(crossing, 458)).toBeCloseTo(-0.084, 8);
  expect(sample(crossing, 500)).toBeCloseTo(0, 8);
  expect(sample(crossing, 542)).toBeCloseTo(0.084, 8);
  const keyedZero = addPinWarpPoseAtTime(crossing, 500, rect);
  expect(sample(PinWarpAuthoringSchema.parse(JSON.parse(JSON.stringify(keyedZero))), 500)).toBeCloseTo(0, 8);
});
