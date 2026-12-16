import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  evaluateAnimationTrackAtTime,
  evaluateLayerMotionAtTime,
  evaluateLayerMotionFromEvents,
  evaluatePreparedShotAtTime,
  evaluatePreparedShotObjectAtTime,
  evaluateShotAtTime,
  preparedLayerEvents,
  prepareShot,
  prepareShotCached,
  ProjectSchema,
  type AnimationTrack,
  type Project,
  type TimelineEvent,
} from '../../../src/domain';
import { buildProjectWithAnimation, IDS } from './testProject';

/**
 * #1616: PreparedShot must be a pure preparation, never a second evaluator.
 * Every frame of a fixed Shot has to stay byte-identical to the pure entry
 * while the grouping/ordering/ID lookups happen once per Snapshot.
 */

function addAnimationLayer(project: Project, shotId: string): Project {
  const shot = project.shots.find((candidate) => candidate.id === shotId)!;
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((candidate) =>
      candidate.id !== shotId
        ? candidate
        : {
            ...shot,
            layers: [
              ...shot.layers,
              {
                id: randomUUID(),
                name: '序列动画',
                source: { kind: 'animation', animationId: IDS.animation },
                anchor: 'center',
                x: 700,
                y: 500,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                opacity: 1,
                visible: true,
                zIndex: 3,
                locked: false,
                flipX: false,
                startTimeMs: 200,
                animationPlayback: { mode: 'loop', endBehavior: 'hold' },
              },
            ],
          },
    ),
  });
}

/** Events of every authored kind over the fixture layers. */
function addEvents(project: Project, shotId: string, layerIds: {
  asset: string;
  character: string;
}): Project {
  const events: TimelineEvent[] = [
    {
      id: randomUUID(),
      layerId: layerIds.asset,
      type: 'move',
      startMs: 0,
      endMs: 480,
      from: { x: 0, y: 0 },
      to: { x: 320, y: 180 },
      easing: 'ease-in-out',
    },
    {
      id: randomUUID(),
      layerId: layerIds.asset,
      type: 'move',
      startMs: 600,
      endMs: 900,
      from: { x: 320, y: 180 },
      to: { x: -40, y: 60 },
      easing: 'linear',
    },
    {
      id: randomUUID(),
      layerId: layerIds.asset,
      type: 'shake',
      startMs: 120,
      endMs: 720,
      amplitudeX: 6,
      amplitudeY: 3,
      frequencyHz: 4,
    },
    {
      id: randomUUID(),
      layerId: layerIds.asset,
      type: 'scale',
      startMs: 240,
      endMs: 960,
      from: { x: 1, y: 1 },
      to: { x: 1.4, y: 1.2 },
      easing: 'ease-in-out',
    },
    {
      id: randomUUID(),
      layerId: layerIds.asset,
      type: 'opacity',
      startMs: 0,
      endMs: 240,
      from: 1,
      to: 0.25,
      easing: 'ease-in-out',
    },
    {
      id: randomUUID(),
      layerId: layerIds.asset,
      type: 'flip',
      startMs: 480,
      endMs: 480,
      axis: 'horizontal',
      flipped: true,
    },
    {
      id: randomUUID(),
      layerId: layerIds.character,
      type: 'visibility',
      startMs: 720,
      endMs: 720,
      visible: false,
    },
    {
      id: randomUUID(),
      layerId: layerIds.character,
      type: 'expression',
      startMs: 360,
      endMs: 360,
      expressionId: IDS.expressionAngry,
    },
    {
      id: randomUUID(),
      layerId: layerIds.character,
      type: 'mouth-cue',
      startMs: 200,
      endMs: 200,
      state: 'open',
    },
    {
      id: randomUUID(),
      layerId: layerIds.character,
      type: 'mouth-cue',
      startMs: 840,
      endMs: 840,
      state: 'rest',
    },
  ];
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((candidate) =>
      candidate.id === shotId
        ? { ...candidate, timelineEvents: events, durationMs: 1_920 }
        : candidate,
    ),
  });
}

function buildFixture(): { project: Project; shotId: string } {
  const base = addAnimationLayer(buildProjectWithAnimation(), IDS.shot);
  const shot = base.shots[0]!;
  const assetLayerId = shot.layers.find((layer) => layer.source.kind === 'asset')!.id;
  const characterLayerId = shot.layers.find((layer) => layer.source.kind === 'character')!.id;
  return {
    project: addEvents(base, IDS.shot, { asset: assetLayerId, character: characterLayerId }),
    shotId: IDS.shot,
  };
}

const SAMPLE_TIMES = [0, 1, 120, 240, 360, 480, 600, 720, 840, 960, 1_200, 1_919, 1_920, 2_400];

describe('PreparedShot preparation seam (#1616)', () => {
  it('orders Layers once by author zIndex and exposes per-layer event groups', () => {
    const { project, shotId } = buildFixture();
    const shot = project.shots.find((candidate) => candidate.id === shotId)!;
    const prepared = prepareShot(project, shot);

    expect(prepared.layers.map((layer) => layer.id)).toEqual(
      [...shot.layers].sort((left, right) => left.zIndex - right.zIndex).map((layer) => layer.id),
    );
    expect(prepared.layersById.size).toBe(shot.layers.length);
    // Indexes come from this exact snapshot, never a copy.
    expect(prepared.project).toBe(project);
    expect(prepared.shot).toBe(shot);

    const assetLayer = shot.layers.find((layer) => layer.source.kind === 'asset')!;
    const groups = preparedLayerEvents(prepared, assetLayer.id);
    expect(groups.moves).toHaveLength(2);
    expect(groups.shakes).toHaveLength(1);
    // Formal Move order is (startMs, id); Shake keeps its payload order.
    expect(groups.moves.map((event) => event.startMs)).toEqual([0, 600]);
    expect(groups.all.map((event) => event.startMs)).toEqual(
      [...groups.all].sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id))
        .map((event) => event.startMs),
    );

    const characterLayer = shot.layers.find((layer) => layer.source.kind === 'character')!;
    expect(preparedLayerEvents(prepared, characterLayer.id).mouthCues?.map((event) => event.startMs))
      .toEqual([200, 840]);
    // Layers without events share the empty record instead of allocating.
    expect(preparedLayerEvents(prepared, 'missing-layer')).toBe(prepared.emptyLayerEvents);
  });

  it('evaluates every frame identically to the pure entry', () => {
    const { project, shotId } = buildFixture();
    const shot = project.shots.find((candidate) => candidate.id === shotId)!;
    const prepared = prepareShot(project, shot);

    for (const timeMs of SAMPLE_TIMES) {
      expect(evaluatePreparedShotAtTime(prepared, timeMs)).toEqual(
        evaluateShotAtTime(shot, timeMs, project),
      );
    }
  });

  it('keeps Shake exclusion and the export Graphic authoring clock identical', () => {
    const { project, shotId } = buildFixture();
    const shot = project.shots.find((candidate) => candidate.id === shotId)!;
    const prepared = prepareShot(project, shot);

    for (const timeMs of SAMPLE_TIMES) {
      expect(evaluatePreparedShotAtTime(prepared, timeMs, { includeShake: false })).toEqual(
        evaluateShotAtTime(shot, timeMs, project, { includeShake: false }),
      );
      expect(
        evaluatePreparedShotAtTime(prepared, timeMs, { graphicFrameTimeMs: timeMs + 40 }),
      ).toEqual(
        evaluateShotAtTime(shot, timeMs, project, { graphicFrameTimeMs: timeMs + 40 }),
      );
    }
  });

  it('preserves authored precedence for same-time skins instead of reordering by UUID', () => {
    const { project, shotId } = buildFixture();
    const shot = project.shots.find(candidate => candidate.id === shotId)!;
    const first = '71000000-0000-4000-8000-000000000001';
    const second = '71000000-0000-4000-8000-000000000002';
    const authored = { ...shot, timelineEvents: [
      ...shot.timelineEvents,
      { type: 'character-skin' as const, layerId: IDS.layerChar, startMs: 240, endMs: 300,
        id: '72000000-0000-4000-8000-000000000002', skinId: first },
      { type: 'character-skin' as const, layerId: IDS.layerChar, startMs: 240, endMs: 300,
        id: '72000000-0000-4000-8000-000000000001', skinId: second },
    ] };
    const prepared = prepareShotCached(project, authored);
    expect(evaluatePreparedShotAtTime(prepared, 240).layers.find(layer => layer.id === IDS.layerChar)?.activeSkinId)
      .toBe(second);
  });

  it('reuses one preparation per snapshot and rebuilds for a new revision', () => {
    const { project, shotId } = buildFixture();
    const shot = project.shots.find((candidate) => candidate.id === shotId)!;

    const first = prepareShotCached(project, shot);
    expect(prepareShotCached(project, shot)).toBe(first);

    // A revision replaces the Project snapshot; the prepared structure must
    // follow it instead of serving stale indexes.
    const revised = ProjectSchema.parse({ ...project, updatedAt: '2026-02-02T00:00:00.000Z' });
    const revisedShot = revised.shots.find((candidate) => candidate.id === shotId)!;
    const second = prepareShotCached(revised, revisedShot);
    expect(second).not.toBe(first);
    expect(second.project).toBe(revised);
    expect(evaluatePreparedShotAtTime(second, 480)).toEqual(
      evaluateShotAtTime(revisedShot, 480, revised),
    );
  });

  it('seeks backward across overlapping Moves without changing authored tie or hold semantics', () => {
    const moves = [
      { id: 'a', startMs: 0, endMs: 100, from: { x: 0, y: 0 }, to: { x: 100, y: 10 } },
      { id: 'b', startMs: 40, endMs: 60, from: { x: 400, y: 4 }, to: { x: 600, y: 6 } },
      { id: 'c', startMs: 40, endMs: 80, from: { x: 40, y: 0 }, to: { x: 80, y: 4 } },
    ].map(event => ({ ...event, type: 'move' as const, layerId: IDS.layerAsset, easing: 'linear' as const }));
    const positions = [100, 55, 40, 39, 0, 82].map(time =>
      evaluateLayerMotionFromEvents({ x: -10, y: -10 }, moves, [], time).mainPosition.x);
    expect(positions).toEqual([80, 55, 40, 39, 0, 80]);
  });

  it('resolves Position + Shake from grouped events without changing the result', () => {
    const { project, shotId } = buildFixture();
    const shot = project.shots.find((candidate) => candidate.id === shotId)!;
    const prepared = prepareShot(project, shot);
    const assetLayer = shot.layers.find((layer) => layer.source.kind === 'asset')!;
    const groups = preparedLayerEvents(prepared, assetLayer.id);

    for (const timeMs of SAMPLE_TIMES) {
      expect(
        evaluateLayerMotionFromEvents(assetLayer, groups.moves, groups.shakes, timeMs),
      ).toEqual(evaluateLayerMotionAtTime(assetLayer, shot.timelineEvents, timeMs));
    }
  });
});

/** The pre-#1616 linear scan, kept as the reference for the binary lookup. */
function referenceTrackValue(track: Pick<AnimationTrack, 'keys'>, requestedTimeMs: number): number {
  const timeMs = Number.isFinite(requestedTimeMs) ? Math.max(0, Math.round(requestedTimeMs)) : 0;
  const keys = track.keys;
  const first = keys[0]!;
  if (timeMs <= first.timeMs) return first.value;
  for (let index = 0; index < keys.length - 1; index += 1) {
    const from = keys[index]!;
    const to = keys[index + 1]!;
    if (timeMs > to.timeMs) continue;
    if (timeMs === to.timeMs) return to.value;
    const progress = Math.min(1, Math.max(0, (timeMs - from.timeMs) / Math.max(1, to.timeMs - from.timeMs)));
    if (from.interpolationToNext === 'step') return progress < 1 ? from.value : to.value;
    return from.value + (to.value - from.value) * progress;
  }
  return keys[keys.length - 1]!.value;
}

describe('Animation track key lookup (#1616)', () => {
  it('matches the linear reference for exact keys, steps, gaps and out-of-range times', () => {
    const track: Pick<AnimationTrack, 'keys'> = {
      keys: [
        { timeMs: 0, value: 10, interpolationToNext: 'linear' },
        { timeMs: 0, value: 10, interpolationToNext: 'linear' },
        { timeMs: 240, value: 90, interpolationToNext: 'step' },
        { timeMs: 480, value: -30, interpolationToNext: 'linear' },
        { timeMs: 1_440, value: 120, interpolationToNext: 'linear' },
      ],
    };
    for (let timeMs = -50; timeMs <= 1_600; timeMs += 7) {
      expect(evaluateAnimationTrackAtTime(track, timeMs)).toBe(referenceTrackValue(track, timeMs));
    }
    expect(evaluateAnimationTrackAtTime(track, 1_440)).toBe(120);
    expect(evaluateAnimationTrackAtTime(track, 4_000)).toBe(120);
    expect(evaluateAnimationTrackAtTime(track, 240)).toBe(90);
  });

  it('evaluates a single-key and a dense track without scanning past the key', () => {
    const single: Pick<AnimationTrack, 'keys'> = {
      keys: [{ timeMs: 0, value: 6, interpolationToNext: 'linear' }],
    };
    expect(evaluateAnimationTrackAtTime(single, 0)).toBe(6);
    expect(evaluateAnimationTrackAtTime(single, 9_999)).toBe(6);

    const dense: Pick<AnimationTrack, 'keys'> = {
      keys: Array.from({ length: 500 }, (_, index) => ({
        timeMs: index * 10,
        value: index * 2,
        interpolationToNext: 'linear' as const,
      })),
    };
    for (let timeMs = 0; timeMs <= 4_990; timeMs += 37) {
      expect(evaluateAnimationTrackAtTime(dense, timeMs)).toBe(referenceTrackValue(dense, timeMs));
    }
  });
});

it('reuses only exact discrete local intervals and re-evaluates parent space on each seek', () => {
  const project = buildProjectWithAnimation();
  const original = project.shots[0]!;
  const shot: Project['shots'][number] = {
    ...original,
    layers: original.layers.map(layer => layer.id === IDS.layerAsset
      ? { ...layer, visible: true, flipX: false, parentLayerId: IDS.layerChar }
      : layer),
    timelineEvents: [
      { id: randomUUID(), type: 'visibility', layerId: IDS.layerAsset, startMs: 120, endMs: 350, visible: false },
      { id: randomUUID(), type: 'visibility', layerId: IDS.layerAsset, startMs: 350, endMs: 600, visible: true },
      { id: randomUUID(), type: 'flip', axis: 'horizontal', layerId: IDS.layerAsset, startMs: 350, endMs: 600, flipped: true },
      { id: randomUUID(), type: 'move', layerId: IDS.layerChar, startMs: 0, endMs: 600,
        from: { x: 0, y: 0 }, to: { x: 600, y: 0 }, easing: 'linear' },
    ],
  };
  const prepared = prepareShotCached(project, shot);
  expect(prepared.localActivityByLayerId.get(IDS.layerAsset)?.boundaries).toEqual([120, 350]);
  expect(prepared.localActivityByLayerId.has(IDS.layerChar)).toBe(false);
  const at = (t: number) => evaluatePreparedShotAtTime(prepared, t, { graphicFrameTimeMs: t + 1 })
    .layers.find(layer => layer.id === IDS.layerAsset)!;
  const a = at(130), b = at(245);
  expect(a).toMatchObject({ visible: false, flipX: false });
  expect(b).toMatchObject({ visible: false, flipX: false });
  expect(a.parentSpace).toBeDefined();
  expect(b.parentSpace?.tx).not.toEqual(a.parentSpace?.tx);
  expect(at(350)).toMatchObject({ visible: true, flipX: true });
  expect(evaluatePreparedShotObjectAtTime(prepared, IDS.layerAsset, 350)?.layer.parentSpace?.tx).toBe(350);
  expect(at(349)).toMatchObject({ visible: false, flipX: false });
  expect(at(119)).toMatchObject({ visible: true, flipX: false });
  const edited = { ...shot, timelineEvents: [] };
  expect(evaluatePreparedShotAtTime(prepareShotCached(project, edited), 350)
    .layers.find(layer => layer.id === IDS.layerAsset)).toMatchObject({ visible: true, flipX: false });
});

it('keeps continuous tween samples exact, across holds, reverse seeks and edited snapshots', () => {
  const project = buildProjectWithAnimation();
  const original = project.shots[0]!;
  const first = { id: randomUUID(), type: 'move', layerId: IDS.layerAsset,
    startMs: 100, endMs: 300, from: { x: 10, y: 0 }, to: { x: 210, y: 0 },
    easing: 'linear' } as const;
  const jump = { ...first, id: randomUUID(), startMs: 400, endMs: 400,
    from: { x: 10, y: 0 }, to: { x: 90, y: 0 } };
  const shot = { ...original, timelineEvents: [first, jump] };
  const x = (s: typeof shot, t: number) => evaluatePreparedShotAtTime(prepareShotCached(project, s), t)
    .layers.find(layer => layer.id === IDS.layerAsset)!.x;
  expect([150, 250, 350, 400, 401, 450, 200].map(t => x(shot, t)))
    .toEqual([60, 160, 210, 10, 90, 90, 110]);
  expect(x({ ...shot, timelineEvents: [{ ...first, to: { x: 410, y: 0 } }, jump] }, 350)).toBe(410);
  expect(x(shot, 350)).toBe(210);
  expect(evaluatePreparedShotObjectAtTime(prepareShotCached(project, shot), IDS.layerAsset, 250))
    .toMatchObject({ timeMs: 250, layer: { x: 160 } });
});

it('evaluates the active parent closure for a timed object query without evaluating other layers', () => {
  const project = buildProjectWithAnimation();
  const original = project.shots[0]!;
  const target = original.layers.find(layer => layer.id === IDS.layerAsset)!;
  const firstId = randomUUID(), secondId = randomUUID(), hingeId = randomUUID(), maskId = randomUUID();
  const shot: Project['shots'][number] = {
    ...original,
    layers: [
      ...original.layers.filter(layer => layer.id !== IDS.layerAsset),
      { ...target, parentLayerId: hingeId },
      { ...target, id: firstId, zIndex: 4, x: 100, y: 20, depth: 20, cameraSpace: 'screen' },
      { ...target, id: secondId, zIndex: 5, x: 300, y: 40, depth: 40, cameraSpace: 'world' },
      { ...target, id: hingeId, zIndex: 6, x: 30, y: 0, parentLayerId: firstId,
        parentKeys: [
          { timeMs: 500, parentLayerId: secondId, depthMode: 'inherit' },
          { timeMs: 1000, parentLayerId: null, depth: 10, cameraSpace: 'screen' },
        ] },
      { ...target, id: maskId, zIndex: 7, maskTargets: [target.id] },
    ],
    timelineEvents: [],
  };
  const getCharacter = vi.fn((id: string) => project.characters.find(row => row.id === id));
  const lookups = {
    characters: { get: getCharacter },
    assets: { get: (id: string) => project.assets.find(row => row.id === id) },
    animations: { get: (id: string) => project.animations.find(row => row.id === id) },
  };
  const prepared = prepareShot(project, shot, lookups);
  const samples = [499, 500, 1000, 300, 999];
  expect(samples.map(time => evaluatePreparedShotObjectAtTime(prepared, target.id, time)?.layer.parentSpace?.tx))
    .toEqual([130, 330, 30, 130, 330]);
  expect(getCharacter).not.toHaveBeenCalled();
  for (const timeMs of samples) {
    const expected = evaluatePreparedShotAtTime(prepared, timeMs).layers.find(layer => layer.id === target.id);
    expect(evaluatePreparedShotObjectAtTime(prepared, target.id, timeMs)).toStrictEqual({ timeMs, layer: expected });
  }
  expect(getCharacter).toHaveBeenCalled();
  expect(evaluatePreparedShotObjectAtTime(prepared, target.id, 500)?.layer).toMatchObject({
    effectiveDepth: 40,
    effectiveCameraSpace: 'world',
    coverageMask: { role: 'masked-target', maskLayerId: maskId },
  });

  // A new immutable revision moves the active parent; the old snapshot can
  // still be queried independently (for example a frozen capture).
  const edited = { ...shot, layers: shot.layers.map(layer => layer.id === secondId ? { ...layer, x: 700 } : layer) };
  expect(evaluatePreparedShotObjectAtTime(prepareShot({ ...project, shots: [edited] }, edited), target.id, 500)
    ?.layer.parentSpace?.tx).toBe(730);
  expect(evaluatePreparedShotObjectAtTime(prepared, target.id, 500)?.layer.parentSpace?.tx).toBe(330);
});

it('retains solved parent worlds within a held interval and invalidates active keys and authored events', () => {
  const project = buildProjectWithAnimation();
  const original = project.shots[0]!;
  const target = original.layers.find(layer => layer.id === IDS.layerAsset)!;
  let depthReads = 0;
  const parent = {
    ...target, id: randomUUID(), zIndex: 4, x: 100, y: 20,
    get depth() { depthReads++; return 20; },
  };
  const child = {
    ...target, parentLayerId: parent.id,
    parentKeys: [{
      timeMs: 500, parentLayerId: parent.id, depthMode: 'inherit' as const,
      parentSpaceOffset: { a: 1, b: 0, c: 0, d: 1, tx: 15, ty: 0 },
    }],
  };
  const visibility = {
    id: randomUUID(), type: 'visibility' as const, layerId: child.id,
    startMs: 120, endMs: 350, visible: false,
  };
  const shot = { ...original, layers: [child, parent], timelineEvents: [visibility] };
  const at = (source: Project, time: number, candidate = shot) =>
    evaluatePreparedShotAtTime(prepareShotCached(source, candidate), time)
      .layers.find(row => row.id === child.id)!;

  expect(at(project, 130)).toMatchObject({ visible: false, parentSpace: { tx: 100 } });
  expect(depthReads).toBeGreaterThan(0);
  depthReads = 0;
  expect(at({ ...project, assets: [...project.assets] }, 245)).toMatchObject({
    visible: false, parentSpace: { tx: 100 },
  });
  expect(depthReads).toBe(0);

  expect(at(project, 500)).toMatchObject({ visible: false, parentSpace: { tx: 115 } });
  expect(depthReads).toBeGreaterThan(0);
  expect(at(project, 499)).toMatchObject({ visible: false, parentSpace: { tx: 100 } });
  expect(at(project, 499, { ...shot, timelineEvents: [{ ...visibility, visible: true }] }))
    .toMatchObject({ visible: true, parentSpace: { tx: 100 } });
  for (const time of [0, 119, 120, 199, 499, 500, 700, 140]) {
    expect(evaluatePreparedShotAtTime(prepareShotCached(project, shot), time))
      .toEqual(evaluateShotAtTime(shot, time, project));
  }
});
