import { visibleStageHits } from '../../src/renderer/features/canvas/visibleStagePick';
import { buildEditorStageRenderModel } from '../../src/domain/selectors/stageRenderModel';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  evaluateShotAtTime,
  evaluatedLayerWorldMatrix,
  frameTimeMs,
  ProjectSchema,
  resolveStagePickStack,
  pickNextLayerInStack,
  verifyStagePickTarget,
  type StagePickToken,
} from '../../src/domain';
import { insertIsolatedPlacementGuards, planLayerPointKeys } from '../../src/domain/services/LayerPointPlacement';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { applyDesktopLayerKeyframe } from '../../src/renderer/shell/desktopAutomationLayerKeyframe';
import { buildProject, IDS } from './domain/testProject';

const projectPoint = (
  m: { a: number; b: number; c: number; d: number; tx: number; ty: number },
  p: { x: number; y: number },
) => ({ x: m.a * p.x + m.c * p.y + m.tx, y: m.b * p.x + m.d * p.y + m.ty });

function buildOverlappingScene() {
  const base = buildProject();
  const bagAssetId = randomUUID();
  const handAssetId = randomUUID();
  const parentId = randomUUID();
  const personId = randomUUID();
  const handId = randomUUID();
  const bagBackId = randomUUID();
  const bagTwinId = randomUUID();
  const sequenceId = randomUUID();
  const occurrence1Id = randomUUID();
  const occurrence2Id = randomUUID();
  const takeId = randomUUID();
  const t0 = 0;
  const tTarget = frameTimeMs(12); // 500 ms at 24 fps

  const project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: bagAssetId,
        kind: 'image',
        name: '袋子素材',
        relativePath: 'bag.png',
        mimeType: 'image/png',
        width: 240,
        height: 240,
        usage: 'uncategorized',
        keywords: [],
      },
      {
        id: handAssetId,
        kind: 'image',
        name: '手素材',
        relativePath: 'hand.png',
        mimeType: 'image/png',
        width: 180,
        height: 180,
        usage: 'uncategorized',
        keywords: [],
      },
    ],
    shots: [
      {
        ...base.shots[0]!,
        durationMs: 2_000,
        camera: {
          mode: 'manual',
          keys: [
            { timeMs: t0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
            { timeMs: tTarget, centerX: 1020, centerY: 500, zoom: 1.5, rotationDeg: 10, interpolationToNext: 'linear' },
          ],
        },
        layers: [
          base.shots[0]!.layers[0]!,
          {
            id: parentId,
            name: '父级支点',
            source: { kind: 'control' },
            anchor: 'center',
            x: 900,
            y: 480,
            scaleX: 1,
            scaleY: 1,
            flipX: true,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 1,
          },
          {
            id: bagBackId,
            name: '袋子',
            source: { kind: 'asset', assetId: bagAssetId },
            parentLayerId: parentId,
            parentSpaceOffset: { a: 1, b: 0, c: 0, d: 1, tx: -120, ty: 20 },
            anchor: 'center',
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            flipX: true,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 2,
          },
          {
            id: bagTwinId,
            name: '袋子',
            source: { kind: 'asset', assetId: bagAssetId },
            anchor: 'center',
            x: 1500,
            y: 300,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 3,
          },
          {
            id: handId,
            name: '手',
            source: { kind: 'asset', assetId: handAssetId },
            parentLayerId: parentId,
            parentSpaceOffset: { a: 1, b: 0, c: 0, d: 1, tx: -120, ty: 20 },
            anchor: 'center',
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 4,
          },
          {
            id: personId,
            name: '小渔',
            source: { kind: 'character', characterId: IDS.character, expressionId: IDS.expressionNormal },
            parentLayerId: parentId,
            parentSpaceOffset: { a: 1, b: 0, c: 0, d: 1, tx: -120, ty: 20 },
            anchor: 'center',
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 5,
          },
        ],
      },
    ],
    shotTakes: [
      {
        shotId: IDS.shot,
        activeId: takeId,
        takes: [
          {
            id: takeId,
            name: '第二次出镜演法',
            overrides: [],
          },
        ],
      },
    ],
    activeEditorialSequenceId: sequenceId,
    editorialSequences: [
      {
        id: sequenceId,
        name: '主序列',
        occurrences: [
          { id: occurrence1Id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_000 },
          { id: occurrence2Id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_000, takeId },
        ],
      },
    ],
  });

  return {
    project,
    tTarget,
    parentId,
    personId,
    handId,
    bagBackId,
    bagTwinId,
    sequenceId,
    occurrence1Id,
    occurrence2Id,
    takeId,
  };
}

it('orders occluded layers front-to-back under camera motion, parent offset, and flipX and disambiguates duplicate names and occurrences', () => {
  const scene = buildOverlappingScene();
  // Project bagBackId's center through world + manual camera at frame 12 (zoom 1.5, pan (1020,500), rot 10°).
  const shot = scene.project.shots[0]!;
  const bagEvaluated = evaluateShotAtTime(shot, scene.tTarget, scene.project).layers.find(
    (row) => row.id === scene.bagBackId,
  )!;
  const bagWorld = evaluatedLayerWorldMatrix(bagEvaluated);
  // Hand-computed Konva camera projection: T(960,540) * R(-10°) * S(1.5,1.5) * T(-1020,-500).
  const rad = (-10 * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = bagWorld.tx - 1020;
  const dy = bagWorld.ty - 500;
  const stagePoint = {
    x: 960 + 1.5 * (cos * dx - sin * dy),
    y: 540 + 1.5 * (sin * dx + cos * dy),
  };

  const stack = resolveStagePickStack({
    project: scene.project,
    shotId: IDS.shot,
    timeMs: scene.tTarget,
    point: stagePoint,
    throughCamera: true,
    location: { sequenceId: scene.sequenceId, occurrenceId: scene.occurrence2Id },
  });

  expect(stack.occurrence).toEqual(
    expect.objectContaining({
      sequenceId: scene.sequenceId,
      occurrenceId: scene.occurrence2Id,
      takeId: scene.takeId,
      index: 2,
    }),
  );
  expect(stack.items.map((item) => item.layerId)).toEqual([
    scene.personId,
    scene.handId,
    scene.bagBackId,
  ]);
  const bagItem = stack.items.find((item) => item.layerId === scene.bagBackId)!;
  expect(bagItem.duplicateNameCount).toBe(2);
  expect(bagItem.flipX).toBe(true);
  expect(bagItem.parentLayerId).toBe(scene.parentId);
  expect(bagItem.editable).toBe(true);
  expect(bagItem.editablePivot.stage.x).toBeCloseTo(stagePoint.x, 4);
  expect(bagItem.editablePivot.stage.y).toBeCloseTo(stagePoint.y, 4);
  expect(bagItem.availableEdits.some((edit) => edit.command === 'layer.keyframe.place-points' && edit.enabled)).toBe(true);

  // Cycling walks front -> middle -> back -> front.
  const ids = stack.items.map((item) => item.layerId);
  expect(pickNextLayerInStack(ids, null)).toBe(scene.personId);
  expect(pickNextLayerInStack(ids, scene.personId)).toBe(scene.handId);
  expect(pickNextLayerInStack(ids, scene.handId)).toBe(scene.bagBackId);
  expect(pickNextLayerInStack(ids, scene.bagBackId)).toBe(scene.personId);
});

it('reports editable alternatives when the picked layer is locked or missing its asset', () => {
  const scene = buildOverlappingScene();
  const lockedProject = ProjectSchema.parse({
    ...scene.project,
    shots: scene.project.shots.map((shot) => ({
      ...shot,
      layers: shot.layers.map((layer) =>
        layer.id === scene.bagBackId ? { ...layer, locked: true } : layer,
      ),
    })),
  });
  const bagEvaluated = evaluateShotAtTime(lockedProject.shots[0]!, scene.tTarget, lockedProject).layers.find(
    (row) => row.id === scene.bagBackId,
  )!;
  const world = evaluatedLayerWorldMatrix(bagEvaluated);
  const stack = resolveStagePickStack({
    project: lockedProject,
    shotId: IDS.shot,
    timeMs: scene.tTarget,
    point: { x: world.tx, y: world.ty },
    throughCamera: false,
  });
  const bagItem = stack.items.find((item) => item.layerId === scene.bagBackId)!;
  expect(bagItem.editable).toBe(false);
  expect(bagItem.blockedReasons).toContain('locked');
  expect(bagItem.editableAlternatives.map((alt) => alt.layerId)).toContain(scene.parentId);
  expect(bagItem.editableAlternatives.map((alt) => alt.layerId)).toContain(scene.handId);
  expect(bagItem.editableAlternatives.some((alt) => alt.relation === 'same-spot')).toBe(true);
  expect(bagItem.editableAlternatives.some((alt) => alt.relation === 'parent')).toBe(true);
  expect(bagItem.availableEdits.find((edit) => edit.command === 'layer.keyframe.place-points')?.enabled).toBe(false);

  // Also flag a missing/broken asset while still offering unlocked alternatives.
  const bagSource = lockedProject.shots[0]!.layers.find((l) => l.id === scene.bagBackId)?.source;
  const bagAssetId = bagSource?.kind === 'asset' ? bagSource.assetId : undefined;
  const brokenAssetProject = ProjectSchema.parse({
    ...scene.project,
    assets: scene.project.assets.map((asset) =>
      asset.id === bagAssetId
        ? { ...asset, metadata: { status: 'error', code: 'ASSET_METADATA_FILE_UNREADABLE', message: 'missing' } }
        : asset,
    ),
  });
  const brokenStack = resolveStagePickStack({
    project: brokenAssetProject,
    shotId: IDS.shot,
    timeMs: scene.tTarget,
    point: { x: world.tx, y: world.ty },
    throughCamera: false,
  });
  const brokenBag = brokenStack.items.find((item) => item.layerId === scene.bagBackId)!;
  expect(brokenBag.editable).toBe(false);
  expect(brokenBag.blockedReasons).toContain('missing-asset');
  expect(brokenBag.missingAssetIds.length).toBe(1);
  expect(brokenBag.editableAlternatives.map((alt) => alt.layerId)).toContain(scene.handId);
});

it('rejects stale picks after changing frame, shot, occurrence, take, or camera mode', () => {
  const scene = buildOverlappingScene();
  const token = {
    projectId: scene.project.id,
    instanceId: 7,
    shotId: IDS.shot,
    layerId: scene.bagBackId,
    timeMs: scene.tTarget,
    sequenceId: scene.sequenceId,
    occurrenceId: scene.occurrence2Id,
    takeId: scene.takeId,
    throughCamera: true,
  };
  expect(verifyStagePickTarget(scene.project, token, token)).toEqual({ valid: true });
  expect(verifyStagePickTarget(scene.project, token, { ...token, timeMs: frameTimeMs(13) })).toEqual({
    valid: false,
    reason: 'frame-changed',
  });
  expect(verifyStagePickTarget(scene.project, token, { ...token, occurrenceId: scene.occurrence1Id })).toEqual({
    valid: false,
    reason: 'occurrence-changed',
  });
  expect(verifyStagePickTarget(scene.project, token, { ...token, shotId: randomUUID() })).toEqual({
    valid: false,
    reason: 'shot-changed',
  });
  expect(verifyStagePickTarget(scene.project, token, { ...token, throughCamera: false })).toEqual({
    valid: false,
    reason: 'camera-mode-changed',
  });
  expect(verifyStagePickTarget(scene.project, token, { ...token, instanceId: 8 })).toEqual({
    valid: false,
    reason: 'instance-changed',
  });
  expect(verifyStagePickTarget(scene.project, token, { ...token, takeId: randomUUID() })).toEqual({
    valid: false,
    reason: 'take-changed',
  });
});

it('preserves step holds, bezier curves, and untouched transform tracks when isolating one placed frame', () => {
  const scene = buildOverlappingScene();
  const motion = new LayerMotionService();
  // Seed a linear X track (0 -> 24), a step-held Y track (0 -> 24), a bezier X track alternative via rotationDeg (0 -> 24).
  let project = motion.applyKeys(
    scene.project,
    { shotId: IDS.shot, layerId: scene.bagBackId, timeMs: 0 },
    { 'transform.offsetX': 0, 'transform.offsetY': 0, 'transform.rotationDeg': 0 },
  );
  project = motion.applyKeys(
    project,
    { shotId: IDS.shot, layerId: scene.bagBackId, timeMs: frameTimeMs(24) },
    { 'transform.offsetX': 120, 'transform.offsetY': 90, 'transform.rotationDeg': 40 },
  );
  // Make offsetX cubic bezier and offsetY step-held from frame 0 -> frame 24.
  project = ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot) =>
      shot.id !== IDS.shot
        ? shot
        : {
            ...shot,
            layers: shot.layers.map((layer) =>
              layer.id !== scene.bagBackId || !layer.shotMotion
                ? layer
                : {
                    ...layer,
                    shotMotion: {
                      ...layer.shotMotion,
                      tracks: layer.shotMotion.tracks.map((track) => {
                        if (track.property === 'transform.offsetX') {
                          return {
                            ...track,
                            keys: track.keys.map((key, idx) =>
                              idx === 0
                                ? { ...key, curveToNext: { bezier: { x1: 0.25, y1: 0.1, x2: 0.25, y2: 1 } } }
                                : key,
                            ),
                          };
                        }
                        if (track.property === 'transform.offsetY') {
                          return {
                            ...track,
                            keys: track.keys.map((key, idx) =>
                              idx === 0 ? { ...key, interpolationToNext: 'step' as const } : key,
                            ),
                          };
                        }
                        return track;
                      }),
                    },
                  },
            ),
          },
    ),
  });

  const beforePrevFrame = frameTimeMs(10);
  const prevMs = frameTimeMs(11);
  const nextMs = frameTimeMs(13);
  const afterNextFrame = frameTimeMs(14);
  const poseAt = (proj: typeof project, t: number) =>
    evaluateShotAtTime(proj.shots[0]!, t, proj).layers.find((row) => row.id === scene.bagBackId)!;
  const before = {
    f10: poseAt(project, beforePrevFrame),
    f11: poseAt(project, prevMs),
    f13: poseAt(project, nextMs),
    f14: poseAt(project, afterNextFrame),
  };

  // Without explicit rotation/scale, planLayerPointKeys emits only offsetX and offsetY.
  const desiredStage = { x: 1125, y: 615 };
  const planned = planLayerPointKeys(project, IDS.shot, scene.bagBackId, scene.bagBackId, [
    { timeMs: scene.tTarget, localPoint: { x: 10, y: -15 }, stagePoint: desiredStage },
  ]);
  expect(Object.keys(planned[0]!.values).sort()).toEqual(['transform.offsetX', 'transform.offsetY']);

  // Guard insertion should split only offsetX/offsetY tracks, leaving rotationDeg untouched.
  const guarded = insertIsolatedPlacementGuards(project, IDS.shot, scene.bagBackId, planned);
  const guardedBag = guarded.shots[0]!.layers.find((row) => row.id === scene.bagBackId)!;
  const rotTrack = guardedBag.shotMotion!.tracks.find((row) => row.property === 'transform.rotationDeg')!;
  expect(rotTrack.keys.map((k) => k.timeMs)).toEqual([0, frameTimeMs(24)]);

  const applied = applyDesktopLayerKeyframe(project, {
    name: 'layer.keyframe',
    shotId: IDS.shot,
    layerId: scene.bagBackId,
    edit: {
      kind: 'place-points',
      anchorLayerId: scene.bagBackId,
      isolateFrame: true,
      keys: [{ timeMs: scene.tTarget, localPoint: { x: 10, y: -15 }, stagePoint: desiredStage }],
    },
  }).project;

  const afterBag = applied.shots[0]!.layers.find((row) => row.id === scene.bagBackId)!;
  const yTrack = afterBag.shotMotion!.tracks.find((row) => row.property === 'transform.offsetY')!;
  expect(yTrack.keys.find((k) => k.timeMs === prevMs)?.interpolationToNext).toBe('step');
  expect(yTrack.keys.find((k) => k.timeMs === nextMs)?.interpolationToNext).toBe('step');
  const xTrack = afterBag.shotMotion!.tracks.find((row) => row.property === 'transform.offsetX')!;
  expect(xTrack.keys.find((k) => k.timeMs === 0)?.curveToNext).toBeDefined();
  expect(xTrack.keys.find((k) => k.timeMs === nextMs)?.curveToNext).toBeDefined();

  // Neighbors on both sides match the pre-edit bezier/step samples and rotationDeg is unchanged.
  for (const [label, t] of [
    ['f10', beforePrevFrame],
    ['f11', prevMs],
    ['f13', nextMs],
    ['f14', afterNextFrame],
  ] as const) {
    const pose = poseAt(applied, t);
    expect(pose.x).toBeCloseTo(before[label].x, 3);
    expect(pose.y).toBeCloseTo(before[label].y, 3);
    expect(pose.rotationDeg).toBeCloseTo(before[label].rotationDeg, 4);
  }
  const targetPoint = projectPoint(evaluatedLayerWorldMatrix(poseAt(applied, scene.tTarget)), { x: 10, y: -15 });
  expect(targetPoint.x).toBeCloseTo(desiredStage.x, 3);
  expect(targetPoint.y).toBeCloseTo(desiredStage.y, 3);
});

it('forks only the targeted occurrence on occurrence-scoped place-points and rejects stale tokens', () => {
  const scene = buildOverlappingScene();
  const desiredStage = { x: 1110, y: 605 };

  // Stale expectedTakeId and expectedTimeMs must throw before mutating.
  expect(() =>
    applyDesktopLayerKeyframe(scene.project, {
      name: 'layer.keyframe',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      edit: {
        kind: 'place-points',
        anchorLayerId: scene.bagBackId,
        sequenceId: scene.sequenceId,
        occurrenceId: scene.occurrence2Id,
        expectedTakeId: randomUUID(),
        keys: [{ timeMs: scene.tTarget, localPoint: { x: 0, y: 0 }, stagePoint: desiredStage }],
      },
    }),
  ).toThrow(/目标校验已失效/);
  expect(() =>
    applyDesktopLayerKeyframe(scene.project, {
      name: 'layer.keyframe',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      edit: {
        kind: 'place-points',
        anchorLayerId: scene.bagBackId,
        sequenceId: scene.sequenceId,
        occurrenceId: scene.occurrence2Id,
        expectedTimeMs: frameTimeMs(13),
        keys: [{ timeMs: scene.tTarget, localPoint: { x: 0, y: 0 }, stagePoint: desiredStage }],
      },
    }),
  ).toThrow(/目标校验已失效/);

  const applied = applyDesktopLayerKeyframe(
    scene.project,
    {
      name: 'layer.keyframe',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      edit: {
        kind: 'place-points',
        anchorLayerId: scene.bagBackId,
        sequenceId: scene.sequenceId,
        occurrenceId: scene.occurrence2Id,
        expectedTakeId: scene.takeId,
        expectedTimeMs: scene.tTarget,
        isolateFrame: true,
        keys: [{ timeMs: scene.tTarget, localPoint: { x: 0, y: 0 }, stagePoint: desiredStage }],
      },
    },
    { instanceId: 3 },
  );

  // Source shot stays untouched; occurrence 1 keeps no takeId; only occurrence 2 points at the new take.
  expect(applied.project.shots[0]).toEqual(scene.project.shots[0]);
  const seq = applied.project.editorialSequences![0]!;
  expect(seq.occurrences[0]!.takeId).toBeUndefined();
  expect(seq.occurrences[1]!.takeId).toBe(applied.value.takeId);
  expect(seq.occurrences[1]!.takeId).not.toBe(scene.takeId);
});

it('places only the targeted frame under parent offset and flipX without moving neighboring frames', () => {
  const scene = buildOverlappingScene();
  const motion = new LayerMotionService();
  // Give the bag an initial key at frame 0 and frame 24 so interpolation runs across the shot.
  const seeded = motion.applyKeys(
    scene.project,
    { shotId: IDS.shot, layerId: scene.bagBackId, timeMs: 0 },
    { 'transform.offsetX': 0, 'transform.offsetY': 0 },
  );
  const animated = motion.applyKeys(
    seeded,
    { shotId: IDS.shot, layerId: scene.bagBackId, timeMs: frameTimeMs(24) },
    { 'transform.offsetX': 120, 'transform.offsetY': -40 },
  );
  const prevMs = frameTimeMs(11);
  const nextMs = frameTimeMs(13);
  const worldAt = (proj: typeof animated, t: number) => {
    const pose = evaluateShotAtTime(proj.shots[0]!, t, proj).layers.find((row) => row.id === scene.bagBackId)!;
    return projectPoint(evaluatedLayerWorldMatrix(pose), { x: 10, y: -15 });
  };
  const beforePrev = worldAt(animated, prevMs);
  const beforeNext = worldAt(animated, nextMs);
  const desiredStage = { x: 1125, y: 615 };

  const planned = planLayerPointKeys(
    animated,
    IDS.shot,
    scene.bagBackId,
    scene.bagBackId,
    [{ timeMs: scene.tTarget, localPoint: { x: 10, y: -15 }, stagePoint: desiredStage }],
  );
  expect(planned.map((k) => k.timeMs)).toEqual([scene.tTarget]);
  expect(Object.keys(planned[0]!.values).sort()).toEqual(['transform.offsetX', 'transform.offsetY']);

  const applied = applyDesktopLayerKeyframe(animated, {
    name: 'layer.keyframe',
    shotId: IDS.shot,
    layerId: scene.bagBackId,
    edit: {
      kind: 'place-points',
      anchorLayerId: scene.bagBackId,
      isolateFrame: true,
      keys: [{ timeMs: scene.tTarget, localPoint: { x: 10, y: -15 }, stagePoint: desiredStage }],
    },
  }).project;

  const afterPrev = worldAt(applied, prevMs);
  const afterTarget = worldAt(applied, scene.tTarget);
  const afterNext = worldAt(applied, nextMs);

  expect(afterTarget.x).toBeCloseTo(desiredStage.x, 3);
  expect(afterTarget.y).toBeCloseTo(desiredStage.y, 3);
  expect(afterPrev.x).toBeCloseTo(beforePrev.x, 3);
  expect(afterPrev.y).toBeCloseTo(beforePrev.y, 3);
  expect(afterNext.x).toBeCloseTo(beforeNext.x, 3);
  expect(afterNext.y).toBeCloseTo(beforeNext.y, 3);
});

it('returns matching pick stack and editable object metadata through desktop automation query', async () => {
  const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
  const { editorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const scene = buildOverlappingScene();
  const bagEvaluated = evaluateShotAtTime(scene.project.shots[0]!, scene.tTarget, scene.project).layers.find(
    (row) => row.id === scene.bagBackId,
  )!;
  const bagWorld = evaluatedLayerWorldMatrix(bagEvaluated);
  const rad = (-10 * Math.PI) / 180;
  const dx = bagWorld.tx - 1020;
  const dy = bagWorld.ty - 500;
  const stagePoint = {
    x: 960 + 1.5 * (Math.cos(rad) * dx - Math.sin(rad) * dy),
    y: 540 + 1.5 * (Math.sin(rad) * dx + Math.cos(rad) * dy),
  };
  editorProjectStore.open('stage-pick-query.pandastage', scene.project);
  try {
    const sessionId = randomUUID();
    const pickResult = queryDesktopProject(sessionId, {
      kind: 'stage-pick',
      shotId: IDS.shot,
      timeMs: scene.tTarget,
      point: stagePoint,
      throughCamera: true,
      sequenceId: scene.sequenceId,
      occurrenceId: scene.occurrence2Id,
    });
    expect(pickResult.ok).toBe(true);
    if (!pickResult.ok) return;
    const items = pickResult.data.items as Array<{ layerId: string; occurrence?: { occurrenceId: string } }>;
    expect(items.map((item) => item.layerId)).toEqual([scene.personId, scene.handId, scene.bagBackId]);
    expect(items[2]?.occurrence?.occurrenceId).toBe(scene.occurrence2Id);

    const objResult = queryDesktopProject(sessionId, {
      kind: 'object',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      timeMs: scene.tTarget,
      throughCamera: true,
      sequenceId: scene.sequenceId,
      occurrenceId: scene.occurrence2Id,
    });
    expect(objResult.ok).toBe(true);
    if (!objResult.ok) return;
    const object = objResult.data.object as {
      id: string;
      pick: {
        duplicateNameCount: number;
        editable: boolean;
        occurrence?: { occurrenceId: string; takeId?: string };
        editablePivot: { stage: { x: number; y: number } };
      };
    };
    expect(object.id).toBe(scene.bagBackId);
    expect(object.pick.duplicateNameCount).toBe(2);
    expect(object.pick.editable).toBe(true);
    expect(object.pick.occurrence).toEqual(
      expect.objectContaining({ occurrenceId: scene.occurrence2Id, takeId: scene.takeId }),
    );
    expect(object.pick.editablePivot.stage.x).toBeCloseTo(stagePoint.x, 4);
    expect(object.pick.editablePivot.stage.y).toBeCloseTo(stagePoint.y, 4);
  } finally {
    editorProjectStore.clear();
  }
});

it('round-trips camera-projected editablePivot.stage through place-points without drifting', async () => {
  const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
  const { editorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const scene = buildOverlappingScene();
  editorProjectStore.open('stage-pick-roundtrip.pandastage', scene.project);
  try {
    const sessionId = randomUUID();
    const before = queryDesktopProject(sessionId, {
      kind: 'object',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      timeMs: scene.tTarget,
      throughCamera: true,
      sequenceId: scene.sequenceId,
      occurrenceId: scene.occurrence2Id,
    });
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    const beforePick = (before.data.object as {
      pick: { editablePivot: { world: { x: number; y: number }; stage: { x: number; y: number } }; pickToken: StagePickToken };
    }).pick;

    // Feeding editablePivot.stage with stagePointSpace: 'stage' keeps the camera position unchanged.
    const placedStage = applyDesktopLayerKeyframe(
      scene.project,
      {
        name: 'layer.keyframe',
        shotId: IDS.shot,
        layerId: scene.bagBackId,
        edit: {
          kind: 'place-points',
          anchorLayerId: scene.bagBackId,
          stagePointSpace: 'stage',
          throughCamera: true,
          sequenceId: scene.sequenceId,
          occurrenceId: scene.occurrence2Id,
          expectedPick: beforePick.pickToken,
          keys: [{ timeMs: scene.tTarget, localPoint: { x: 0, y: 0 }, stagePoint: beforePick.editablePivot.stage }],
        },
      },
      { projectId: scene.project.id, instanceId: editorProjectStore.getProjectInstanceId() ?? 0 },
    );
    editorProjectStore.open('stage-pick-roundtrip-after.pandastage', placedStage.project);
    const afterStage = queryDesktopProject(sessionId, {
      kind: 'object',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      timeMs: scene.tTarget,
      throughCamera: true,
      sequenceId: scene.sequenceId,
      occurrenceId: placedStage.value.occurrenceId as string,
    });
    expect(afterStage.ok).toBe(true);
    if (!afterStage.ok) return;
    const afterStagePivot = (afterStage.data.object as {
      pick: { editablePivot: { stage: { x: number; y: number } } };
    }).pick.editablePivot.stage;
    expect(afterStagePivot.x).toBeCloseTo(beforePick.editablePivot.stage.x, 4);
    expect(afterStagePivot.y).toBeCloseTo(beforePick.editablePivot.stage.y, 4);

    // Default world space still accepts editablePivot.world directly without drifting.
    const placedWorld = applyDesktopLayerKeyframe(scene.project, {
      name: 'layer.keyframe',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      edit: {
        kind: 'place-points',
        anchorLayerId: scene.bagBackId,
        keys: [{ timeMs: scene.tTarget, localPoint: { x: 0, y: 0 }, stagePoint: beforePick.editablePivot.world }],
      },
    });
    const afterWorld = evaluateShotAtTime(placedWorld.project.shots[0]!, scene.tTarget, placedWorld.project)
      .layers.find((row) => row.id === scene.bagBackId)!;
    const worldMat = evaluatedLayerWorldMatrix(afterWorld);
    expect(worldMat.tx).toBeCloseTo(beforePick.editablePivot.world.x, 4);
    expect(worldMat.ty).toBeCloseTo(beforePick.editablePivot.world.y, 4);
  } finally {
    editorProjectStore.clear();
  }
});

it('rejects reusing an occurrence 1 pickToken to edit occurrence 2 even when both share the same take and frame', async () => {
  const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
  const { editorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const scene = buildOverlappingScene();
  // Make occurrence 1 and occurrence 2 share the exact same takeId and frame.
  const shared = ProjectSchema.parse({
    ...scene.project,
    editorialSequences: scene.project.editorialSequences!.map((seq) => ({
      ...seq,
      occurrences: seq.occurrences.map((occ) => ({ ...occ, takeId: scene.takeId })),
    })),
  });
  editorProjectStore.open('stage-pick-cross-occ.pandastage', shared);
  try {
    const sessionId = randomUUID();
    const instanceId = editorProjectStore.getProjectInstanceId() ?? 0;
    const q1 = queryDesktopProject(sessionId, {
      kind: 'object',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      timeMs: scene.tTarget,
      throughCamera: true,
      sequenceId: scene.sequenceId,
      occurrenceId: scene.occurrence1Id,
    });
    expect(q1.ok).toBe(true);
    if (!q1.ok) return;
    const token1 = (q1.data.object as { pick: { pickToken: StagePickToken } }).pick.pickToken;

    const tryApply = (override: Record<string, unknown>, ctxOverride?: { instanceId?: number; projectId?: string }) =>
      applyDesktopLayerKeyframe(
        shared,
        {
          name: 'layer.keyframe',
          shotId: IDS.shot,
          layerId: scene.bagBackId,
          edit: {
            kind: 'place-points',
            anchorLayerId: scene.bagBackId,
            sequenceId: scene.sequenceId,
            occurrenceId: scene.occurrence2Id,
            expectedPick: token1,
            keys: [{ timeMs: scene.tTarget, localPoint: { x: 0, y: 0 }, stagePoint: { x: 1000, y: 600 } }],
            ...override,
          },
        },
        { projectId: shared.id, instanceId, ...ctxOverride },
      );

    expect(() => tryApply({})).toThrow(/occurrence-changed/);
    expect(() => tryApply({ occurrenceId: scene.occurrence1Id, throughCamera: false })).toThrow(/camera-mode-changed/);
    expect(() => tryApply({ occurrenceId: scene.occurrence1Id }, { instanceId: instanceId + 1 })).toThrow(/instance-changed/);
    expect(() => tryApply({ occurrenceId: scene.occurrence1Id, expectedPick: { ...token1, layerId: scene.handId } })).toThrow(/target-changed/);
    // Multi-key batch including the picked frame succeeds when the picked frame is not keys[0].
    expect(() =>
      tryApply({
        occurrenceId: scene.occurrence1Id,
        keys: [
          { timeMs: frameTimeMs(6), localPoint: { x: 0, y: 0 }, stagePoint: { x: 980, y: 580 } },
          { timeMs: scene.tTarget, localPoint: { x: 0, y: 0 }, stagePoint: { x: 1000, y: 600 } },
        ],
      }),
    ).not.toThrow();
    // Neither occurrence gained a new take.
    expect(shared.editorialSequences![0]!.occurrences.map((occ) => occ.takeId)).toEqual([scene.takeId, scene.takeId]);
  } finally {
    editorProjectStore.clear();
  }
});

it('rejects a direct shot pick after switching the active take without changing the layer or frame', async () => {
  const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
  const { editorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const { editShotTake } = await import('../../src/domain/services/ShotTakeService');
  const { project, bagBackId: layerId, tTarget: timeMs } = buildOverlappingScene();
  const shotId = IDS.shot;
  editorProjectStore.open('direct-pick.pandastage', project);
  try {
    const result = queryDesktopProject(randomUUID(), { kind: 'object', shotId, layerId, timeMs });
    if (!result.ok) throw new Error(result.message);
    const { pickToken } = (result.data.object as { pick: { pickToken: StagePickToken } }).pick;
    const place = (target: typeof project) => applyDesktopLayerKeyframe(target, {
      name: 'layer.keyframe', shotId, layerId,
      edit: {
        kind: 'place-points', anchorLayerId: layerId, expectedPick: pickToken,
        keys: [{ timeMs, localPoint: { x: 0, y: 0 }, stagePoint: { x: 1110, y: 605 } }],
      },
    }, { instanceId: editorProjectStore.getProjectInstanceId() ?? 0 });
    expect(() => place(project)).not.toThrow();
    const next = editShotTake(project, shotId, { kind: 'fork', name: '另一版' });
    expect(() => place(next)).toThrow(/take-changed/);
  } finally {
    editorProjectStore.clear();
  }
});

it('returns occurrence-scoped static info when object query omits timeMs and disables place-points for screen-space layers', async () => {
  const { queryDesktopProject } = await import('../../src/renderer/shell/desktopAutomationQuery');
  const { editorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const scene = buildOverlappingScene();
  const screenProject = ProjectSchema.parse({
    ...scene.project,
    shots: scene.project.shots.map((shot) => ({
      ...shot,
      layers: shot.layers.map((layer) =>
        layer.id === scene.bagTwinId ? { ...layer, cameraSpace: 'screen' as const } : layer,
      ),
    })),
  });
  editorProjectStore.open('stage-pick-occ-omit-time.pandastage', screenProject);
  try {
    const sessionId = randomUUID();
    const omitted = queryDesktopProject(sessionId, {
      kind: 'object',
      shotId: IDS.shot,
      layerId: scene.bagBackId,
      sequenceId: scene.sequenceId,
      occurrenceId: scene.occurrence2Id,
    });
    expect(omitted.ok).toBe(true);
    if (!omitted.ok) return;
    expect(omitted.data.object).toMatchObject({
      id: scene.bagBackId,
      missingTimeMs: true,
      occurrence: expect.objectContaining({ occurrenceId: scene.occurrence2Id, takeId: scene.takeId }),
    });

    const timed = queryDesktopProject(sessionId, {
      kind: 'object',
      shotId: IDS.shot,
      layerId: scene.bagTwinId,
      timeMs: scene.tTarget,
      throughCamera: true,
      sequenceId: scene.sequenceId,
      occurrenceId: scene.occurrence2Id,
    });
    expect(timed.ok).toBe(true);
    if (!timed.ok) return;
    const placeEdit = (timed.data.object as {
      pick: { availableEdits: Array<{ command: string; enabled: boolean; reason?: string }> };
    }).pick.availableEdits.find((row) => row.command === 'layer.keyframe.place-points');
    expect(placeEdit?.enabled).toBe(false);
    expect(placeEdit?.reason).toContain('屏幕空间');
  } finally {
    editorProjectStore.clear();
  }
});


it('checks local alpha in paint order using the shown mirrored parent pose and keeps the occluded object', () => {
  const scene = buildOverlappingScene();
  const shot = scene.project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, scene.tTarget, scene.project);
  const layers = buildEditorStageRenderModel(scene.project, shot, evaluated).layers
    .filter(item => item.layer.id === scene.bagBackId || item.layer.id === scene.handId);
  const view = { width: 1920, height: 1080 };
  const world = evaluatedLayerWorldMatrix(layers[0]!.evaluated);
  const point = projectPoint(world, { x: 24, y: 0 });
  const sampled: number[] = [];
  const hits = visibleStageHits(layers, point, view, (part, uv) => {
    sampled.push(uv.x);
    return part.ownerLayerId !== scene.handId;
  });
  expect(hits).toEqual([{ layerId: scene.bagBackId }]);
  expect(sampled[0]).toBeLessThan(0.5);
  expect(sampled[1]).toBeCloseTo(0.6);
  expect(visibleStageHits(layers, point, view, () => true)).toEqual([
    { layerId: scene.handId }, { layerId: scene.bagBackId },
  ]);
});

it('defers composition crop, ordered and temporal visual passes to compatibility picking', () => {
  const project = buildProject();
  const item = buildEditorStageRenderModel(project, project.shots[0]!).layers[1]!;
  const view = { width: 1920, height: 1080 };
  const point = { x: item.render.x, y: item.render.y };
  expect(visibleStageHits([item], point, view, () => true)).toEqual([{ layerId: item.layer.id }]);
  for (const complex of [
    { visual: { compositionCrop: { x: 100, y: 200, width: 40, height: 70 } } },
    { visual: { explicitCompositionCrop: true } },
    { visual: { adjustedEffects: [{}] } },
    { visual: { history: [{}] } },
    { evaluated: { effectStack: [{}] } },
    { evaluated: { adjustments: [{}] } },
  ]) {
    const layer = { ...item, visual: { ...item.visual, ...complex.visual },
      evaluated: { ...item.evaluated, ...complex.evaluated } } as typeof item;
    expect(visibleStageHits([layer], point, view, () => true)).toBeNull();
  }
});
