import { describe, expect, it } from 'vitest';
import {
  LayerService,
  ProjectSchema,
  addNativeGraphicBlankKeyframe,
  addNativeGraphicLayer,
  addNativeGraphicNode,
  copyNativeGraphicFrame,
  evaluateFlaGraphicVisual,
  evaluateShotAtTime,
  extendNativeGraphicExposure,
  listNativeGraphicExposureFrames,
  removeNativeGraphicNode,
  resolveFlaGraphicStructureFrame,
  resolveFlaGraphicTimelineTarget,
  type Project,
} from '../../src/domain';
import type { AffineMatrix2D } from '../../src/shared/affine-matrix';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { resolveFlaGraphicEditTarget } from '../../src/renderer/features/canvas/flaGraphicEditScope';
import {
  FRAME_DURATION_MS,
  PROJECT_ROOT,
  authoredNodeIds,
  buildHeldNativeProject,
  buildThreeFrameNativeProject,
  definitionOf,
  frameTargetAt,
  identity,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1487 — non-zero internal frame direct authoring.
 *
 * The renderer must distinguish the played/exposure ordinal from the
 * authoritative authored ordinal. These expect tests pin the resolver and the
 * formal domain write path to that split before the renderer wiring changes.
 */

describe('issue #1487 authoritative frame target resolution', () => {
  it('resolves the requested non-zero exposure cell to its authored frame content', () => {
    const fixture = buildThreeFrameNativeProject();
    for (const ordinal of [0, 1, 2]) {
      const target = frameTargetAt(fixture, ordinal);
      expect(target).not.toBeNull();
      expect(target?.exposureFrameOrdinal).toBe(ordinal);
      expect(target?.frameOrdinal).toBe(ordinal);
      expect(target?.frame.ordinal).toBe(ordinal);
      expect(target?.heldExposure).toBe(false);
      expect(target?.frame.layers[0]?.nodes[0]?.id).toBe(`frame-${ordinal}-node`);
    }
  });

  it('keeps the resolver default at frame 0 so source-backed callers do not change', () => {
    const fixture = buildThreeFrameNativeProject();
    const target = frameTargetAt(fixture);
    expect(target?.frameOrdinal).toBe(0);
    expect(target?.exposureFrameOrdinal).toBe(0);
    expect(target?.frame.layers[0]?.nodes[0]?.id).toBe('frame-0-node');
  });

  it('opens a picked occurrence at its displayed starting pose until a user selects an exposure (#2609)', () => {
    const fixture = buildThreeFrameNativeProject();
    const shot = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    shot.layers.find(({ id }) => id === fixture.layerId)!.animationFirstFrame = 2;
    const displayed = evaluateShotAtTime(shot, 0, fixture.project).layers
      .find(({ id }) => id === fixture.layerId)?.animationFrame;
    expect(displayed?.frameOrdinal).toBe(2);
    const target = frameTargetAt(fixture);
    expect(target?.exposureFrameOrdinal).toBe(displayed?.frameOrdinal);
    expect(target?.frame.layers[0]?.nodes[0]?.id).toBe('frame-2-node');
    expect(frameTargetAt(fixture, 0)?.frameOrdinal).toBe(0);
    expect(frameTargetAt(fixture, 1)?.frameOrdinal).toBe(1);
  });

  it('clamps an out-of-range exposure ordinal to a legal cell instead of exposing frame 0', () => {
    const fixture = buildThreeFrameNativeProject();
    expect(frameTargetAt(fixture, 99)?.frameOrdinal).toBe(2);
    expect(frameTargetAt(fixture, -3)?.frameOrdinal).toBe(0);
    const target = frameTargetAt(fixture, 2);
    const valid = new Set(listNativeGraphicExposureFrames(fixture.definition).map((cell) => cell.ordinal));
    expect(valid.has(target!.exposureFrameOrdinal)).toBe(true);
  });

  it('keeps the edit instance/session identity stable when only the exposure cell changes', () => {
    const fixture = buildThreeFrameNativeProject();
    const frameZero = frameTargetAt(fixture, 0);
    const frameTwo = frameTargetAt(fixture, 2);
    expect(frameTwo?.key).toBe(frameZero?.key);
    expect(frameTwo?.sessionKey).toBe(frameZero?.sessionKey);
    // A different instance/image identity still invalidates drafts.
    const shot = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    const otherInstance = resolveFlaGraphicEditTarget({
      project: fixture.project,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 74,
      shot,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: 2 },
    });
    expect(otherInstance?.key).not.toBe(frameTwo?.key);
  });

  it('resolves a held exposure cell to the real authored frame it displays', () => {
    const fixture = buildHeldNativeProject();
    const cells = listNativeGraphicExposureFrames(fixture.definition);
    expect(cells.map((cell) => ({ ordinal: cell.ordinal, authoredOrdinal: cell.authoredOrdinal, held: cell.held })))
      .toEqual([
        { ordinal: 0, authoredOrdinal: 0, held: false },
        { ordinal: 1, authoredOrdinal: 1, held: false },
        { ordinal: 2, authoredOrdinal: 1, held: true },
      ]);
    const target = frameTargetAt(fixture, 2);
    expect(target?.exposureFrameOrdinal).toBe(2);
    expect(target?.frameOrdinal).toBe(1);
    expect(target?.heldExposure).toBe(true);
    expect(target?.frame.ordinal).toBe(1);
    expect(target?.frame.layers[0]?.nodes[0]?.id).toBe('frame-1-node');
    expect(authoredNodeIds(fixture.definition, 1)).toEqual(['frame-1-node']);
    expect(authoredNodeIds(fixture.definition, 2)).toEqual(['frame-1-node']);
  });

  it('resolves the same authored frame after save/reopen and for any seeked playback cell', () => {
    const fixture = buildThreeFrameNativeProject();
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(fixture.project)));
    const reopenedShot = reopened.shots.find(({ id }) => id === fixture.shotId)!;
    const reopenedTarget = resolveFlaGraphicEditTarget({
      project: reopened,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 73,
      shot: reopenedShot,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: 2 },
    });
    expect(reopenedTarget?.frame.ordinal).toBe(2);

    for (const cellOrdinal of [0, 1, 2]) {
      const shot = reopened.shots.find(({ id }) => id === fixture.shotId)!;
      const playback = evaluateShotAtTime(
        shot,
        cellOrdinal * FRAME_DURATION_MS + 1,
        reopened,
      ).layers.find((layer) => layer.id === fixture.layerId);
      const playedOrdinal = playback?.animationFrame?.frameOrdinal ?? 0;
      const seekTarget = resolveFlaGraphicEditTarget({
        project: reopened,
        projectRoot: PROJECT_ROOT,
        projectInstanceId: 73,
        shot,
        layerId: fixture.layerId,
        exposure: { animationId: fixture.animationId, exposureFrameOrdinal: playedOrdinal },
      });
      // The formal evaluator (Stage/Preview/Export) and the edit target resolve
      // the same authored frame for the played exposure cell.
      expect(seekTarget?.frame).toEqual(
        resolveFlaGraphicStructureFrame(
          definitionOf(reopened, fixture.animationId).structure!,
          playedOrdinal,
        )?.frame,
      );
      expect(authoredNodeIds(definitionOf(reopened, fixture.animationId), playedOrdinal))
        .toEqual(authoredNodeIds(fixture.definition, playedOrdinal));
    }
  });
});

describe('issue #1487 non-zero authored frame domain writes', () => {
  it('writes only the selected authored frame through the target ordinal', () => {
    const fixture = buildThreeFrameNativeProject();
    const service = new LayerService();
    const target = frameTargetAt(fixture, 2)!;
    const next: AffineMatrix2D = { ...identity(55, 66), a: 1.25, d: 0.75 };
    const edited = service.updateFlaGraphicSharedDefinitionTransform(
      fixture.project,
      fixture.shotId,
      fixture.layerId,
      target.frameOrdinal,
      ['frame-2-node'],
      next,
    );
    expect(edited).not.toBe(fixture.project);
    const definition = definitionOf(edited, fixture.animationId);
    const frame = (ordinal: number) => definition.structure!.frames[ordinal]!;
    expect(frame(2).layers[0]?.nodes[0]?.localTransform).toEqual(next);
    expect(frame(0).layers[0]?.nodes[0]?.localTransform).toEqual(identity(0, 0));
    expect(frame(1).layers[0]?.nodes[0]?.localTransform).toEqual(identity(120, 10));
    // Frame 0 (and any other authoritative frame) must never be pulled along.
    expect(evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'definition' })?.layers)
      .toEqual(evaluateFlaGraphicVisual({ definition: fixture.definition, frameOrdinal: 0, mode: 'definition' })?.layers);
  });

  it('edits the shared exposure segment so every held cell of that authored frame updates', () => {
    const fixture = buildHeldNativeProject();
    const service = new LayerService();
    const target = frameTargetAt(fixture, 2)!;
    const next: AffineMatrix2D = identity(77, 88);
    const edited = service.updateFlaGraphicSharedDefinitionTransform(
      fixture.project,
      fixture.shotId,
      fixture.layerId,
      target.frameOrdinal,
      ['frame-1-node'],
      next,
    );
    const definition = definitionOf(edited, fixture.animationId);
    const exposedMatrix = (ordinal: number): AffineMatrix2D | undefined => {
      const node = evaluateFlaGraphicVisual({ definition, frameOrdinal: ordinal, mode: 'definition' })
        ?.layers?.[0]?.nodes[0];
      return node?.localTransform;
    };
    expect(exposedMatrix(1)).toEqual(next);
    expect(exposedMatrix(2)).toEqual(next);
    expect(exposedMatrix(0)).toEqual(identity(0, 0));
    // The held cell itself keeps carrying no layer content.
    expect(definition.structure!.frames[2]?.holdFromOrdinal).toBe(1);
    expect(definition.structure!.frames[2]?.layers).toEqual([]);
  });

  it('shows a real blank authored frame and keeps authoring it without rewriting other frames', () => {
    const fixture = buildThreeFrameNativeProject();
    const blanked = addNativeGraphicBlankKeyframe(fixture.project, {
      animationId: fixture.animationId,
      frameOrdinal: 1,
    });
    const blankTarget = resolveFlaGraphicEditTarget({
      project: blanked.project,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 73,
      shot: blanked.project.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: 1 },
    });
    expect(blankTarget?.frameOrdinal).toBe(1);
    expect(blankTarget?.frame.ordinal).toBe(1);
    expect(blankTarget?.heldExposure).toBe(false);
    const blankDefinition = definitionOf(blanked.project, fixture.animationId);
    expect(blankDefinition.structure!.frames.map((frame) => frame.ordinal)).toEqual([0, 1, 2]);
    expect(blankDefinition.structure!.frames[1]!.layers.flatMap((layer) => layer.nodes)).toEqual([]);
    expect(authoredNodeIds(blankDefinition, 1)).toEqual([]);
    // The overwrite must not ripple: frame 0 and 2 keep their own content.
    expect(authoredNodeIds(blankDefinition, 0)).toEqual(['frame-0-node']);
    expect(authoredNodeIds(blankDefinition, 2)).toEqual(['frame-2-node']);

    const withLayer = addNativeGraphicLayer(blanked.project, {
      animationId: fixture.animationId,
      frameOrdinal: blankTarget!.exposureFrameOrdinal,
      name: '空白层',
    });
    const grownDefinition = definitionOf(withLayer, fixture.animationId);
    const layerCounts = grownDefinition.structure!.frames.map((frame) => frame.layers.length);
    expect(layerCounts).toEqual([1, 2, 1]);
    const grownTarget = resolveFlaGraphicEditTarget({
      project: withLayer,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 73,
      shot: withLayer.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: 1 },
    });
    expect(grownTarget?.frameOrdinal).toBe(1);
    expect(grownTarget?.frame.layers).toHaveLength(2);
  });

  it('copies a held/displayed frame into a new independent authored frame only', () => {
    const fixture = buildHeldNativeProject();
    const copied = copyNativeGraphicFrame(fixture.project, {
      animationId: fixture.animationId,
      sourceFrameOrdinal: 2,
      createId: () => '91000000-0000-4000-8000-0000000000aa',
    });
    expect(copied.frameOrdinal).toBe(3);
    const copiedTarget = resolveFlaGraphicEditTarget({
      project: copied.project,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 73,
      shot: copied.project.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: copied.frameOrdinal },
    });
    expect(copiedTarget?.frameOrdinal).toBe(3);
    expect(copiedTarget?.heldExposure).toBe(false);
    const copiedDefinition = definitionOf(copied.project, fixture.animationId);
    expect(copiedDefinition.structure!.frames[3]!.layers.flatMap((layer) => layer.nodes))
      .toHaveLength(1);
    // Copying never rewrites the previously authored frames.
    expect(authoredNodeIds(copiedDefinition, 0)).toEqual(['frame-0-node']);
    expect(authoredNodeIds(copiedDefinition, 1)).toEqual(['frame-1-node']);
    const service = new LayerService();
    const next: AffineMatrix2D = identity(9, 10);
    const copiedNodePath = [
      copiedDefinition.structure!.frames[3]!.layers[0]!.nodes[0]!.id,
    ];
    const edited = service.updateFlaGraphicSharedDefinitionTransform(
      copied.project,
      fixture.shotId,
      fixture.layerId,
      copiedTarget!.frameOrdinal,
      copiedNodePath,
      next,
    );
    const editedDefinition = definitionOf(edited, fixture.animationId);
    expect(editedDefinition.structure!.frames[3]!.layers[0]!.nodes[0]!.localTransform)
      .toEqual(next);
    expect(editedDefinition.structure!.frames[1]!.layers[0]!.nodes[0]!.localTransform)
      .toEqual(identity(120, 10));
  });

  it('keeps exposure extend legal and never retargets the resolver to frame 0', () => {
    const fixture = buildThreeFrameNativeProject();
    const extended = extendNativeGraphicExposure(fixture.project, {
      animationId: fixture.animationId,
      count: 2,
    });
    const cells = listNativeGraphicExposureFrames(definitionOf(extended.project, fixture.animationId));
    expect(cells).toHaveLength(5);
    const lastCell = cells[4]!;
    expect(lastCell).toMatchObject({ ordinal: 4, authoredOrdinal: 2, held: true });
    const heldTarget = frameTargetAt({ ...fixture, project: extended.project }, 4);
    expect(heldTarget?.frameOrdinal).toBe(2);
    expect(heldTarget?.heldExposure).toBe(true);
    expect(heldTarget?.frame.layers[0]?.nodes[0]?.id).toBe('frame-2-node');
  });

  it('applies a supported structural node operation to the selected authored frame only', () => {
    const fixture = buildThreeFrameNativeProject();
    const target = frameTargetAt(fixture, 2)!;
    const created = addNativeGraphicNode(fixture.project, {
      animationId: fixture.animationId,
      frameOrdinal: target.frameOrdinal,
      source: {
        animationId: fixture.animationId,
        frameOrdinal: target.frameOrdinal,
        nodePath: ['frame-2-node'],
      },
      afterNodePath: ['frame-2-node'],
    });
    expect(created.nodePath).toHaveLength(1);
    const duplicated = definitionOf(created.project, fixture.animationId);
    const nodeIds = (project: Project, ordinal: number) =>
      definitionOf(project, fixture.animationId).structure!.frames[ordinal]!.layers
        .flatMap((layer) => layer.nodes.map((node) => node.id));
    expect(nodeIds(created.project, 2)).toEqual(['frame-2-node', created.nodePath[0]]);
    expect(nodeIds(created.project, 0)).toEqual(['frame-0-node']);
    expect(nodeIds(created.project, 1)).toEqual(['frame-1-node']);
    expect(duplicated.structure!.frames[0]!.layers[0]!.nodes[0]!.localTransform)
      .toEqual(identity(0, 0));

    // Deleting the duplicate is a second legal structural step on frame 2 only.
    const removed = removeNativeGraphicNode(created.project, {
      animationId: fixture.animationId,
      frameOrdinal: target.frameOrdinal,
      nodePath: created.nodePath,
    });
    expect(nodeIds(removed, 2)).toEqual(['frame-2-node']);
    expect(nodeIds(removed, 0)).toEqual(['frame-0-node']);
    expect(nodeIds(removed, 1)).toEqual(['frame-1-node']);
    // Layer-level structural authoring on the same authored frame stays local.
    const withLayer = addNativeGraphicLayer(removed, {
      animationId: fixture.animationId,
      frameOrdinal: target.frameOrdinal,
      name: '第三帧新层',
    });
    const grown = definitionOf(withLayer, fixture.animationId);
    expect(grown.structure!.frames.map((frame) => frame.layers.length)).toEqual([1, 1, 2]);
  });

  it('keeps stable-identity internal transform tracks on the selected authored frame', () => {
    const fixture = buildThreeFrameNativeProject();
    const service = new LayerService();
    // Authored-native node ids are proven cross-frame identities, so the track
    // is keyed by `node:<id>` and only the authored frame that owns the node
    // renders the internal-time pose.
    const withKey = service.addFlaGraphicTimelineKeyframe(
      fixture.project,
      fixture.shotId,
      fixture.layerId,
      2,
      ['frame-2-node'],
      0,
    );
    const timelineTarget = resolveFlaGraphicTimelineTarget(
      definitionOf(withKey, fixture.animationId).structure!,
      2,
      ['frame-2-node'],
    );
    expect(timelineTarget?.trackId).toBe('node:frame-2-node');
    expect(timelineTarget?.authoringCapability).toBe('editable');
    const posed = service.updateFlaGraphicTimelineKeyframeTransform(
      withKey,
      fixture.shotId,
      fixture.layerId,
      2,
      ['frame-2-node'],
      0,
      identity(500, 60),
    );
    const definition = definitionOf(posed, fixture.animationId);
    const poseAt = (ordinal: number) =>
      evaluateFlaGraphicVisual({
        definition,
        frameOrdinal: ordinal,
        mode: 'definition',
        internalTimeMs: 0,
      })?.layers?.[0]?.nodes[0]?.localTransform;
    const expectPose = (ordinal: number, tx: number, ty: number): void => {
      const pose = poseAt(ordinal);
      expect(pose).toBeDefined();
      expect(pose!.tx).toBeCloseTo(tx, 8);
      expect(pose!.ty).toBeCloseTo(ty, 8);
      expect(pose!.a).toBeCloseTo(1, 8);
      expect(pose!.d).toBeCloseTo(1, 8);
      expect(pose!.b).toBeCloseTo(0, 8);
      expect(pose!.c).toBeCloseTo(0, 8);
    };
    expectPose(2, 500, 60);
    expectPose(0, 0, 0);
    expectPose(1, 120, 10);
    // The authored (non-timeline) transforms of every frame stay untouched.
    expect(definition.structure!.frames.map((frame) => frame.layers[0]!.nodes[0]!.localTransform))
      .toEqual([identity(0, 0), identity(120, 10), identity(240, 20)]);
  });

  it('commits one History entry for a non-zero authored frame transform and undoes it once', () => {
    const fixture = buildThreeFrameNativeProject();
    const store = new EditorProjectStore();
    store.open(PROJECT_ROOT, fixture.project);
    const layerStore = new LayerStore(
      store,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
      { select: () => undefined },
    );
    const project = (): Project => store.getSnapshot()!.project;
    const before = JSON.stringify(project());
    const target = frameTargetAt(fixture, 2)!;
    const next: AffineMatrix2D = identity(31, 32);
    layerStore.updateFlaGraphicSharedDefinitionTransform(
      fixture.layerId,
      target.frameOrdinal,
      ['frame-2-node'],
      next,
    );
    expect(JSON.stringify(project())).not.toBe(before);
    expect(store.undo()).toBe(true);
    expect(JSON.stringify(project())).toBe(before);
  });
});
