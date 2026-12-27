import { beforeEach, describe, expect, it } from 'vitest';
import {
  FlaGraphicStructureSchema,
  LayerService,
  ProjectSchema,
  evaluateShotAtTime,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import {
  resolveFlaGraphicEditTarget,
  type FlaGraphicEditScopeState,
  type FlaGraphicEditTarget,
} from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { resolveFlaGraphicInternalTimelineContext } from '../../src/renderer/features/canvas/flaGraphicInternalTimelineScope';
import {
  flaGraphicExposureSelectionFromContext,
  isFlaGraphicInternalTimelineInteractive,
  isSameFlaGraphicInternalTimelineTarget,
  timelineUiStore,
} from '../../src/renderer/features/timeline/timelineUiStore';
import { buildProjectWithAnimation, IDS } from './domain/testProject';
import { buildHeldNativeProject } from '../helpers/nativeFrameTargetFixtures';

const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\p3-02-internal-time.pandastage';
const FLA_FRAME_ASSET_ID = '10000000-0000-4000-8000-000000000004';
const OTHER_SHOT_ID = '70000000-0000-4000-8000-000000000302';
const NODE_PATH = ['torso'];

interface InternalTimeGraphicFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerAId: string;
  readonly layerBId: string;
  readonly service: LayerService;
}

/**
 * A real Graphic definition with an internal timeline (keyframes at 0ms and
 * 1000ms). The static R06 character fixture has no internal clock and does not
 * count as P3-02 coverage.
 */
function internalTimeGraphicFixture(): InternalTimeGraphicFixture {
  const base = buildProjectWithAnimation();
  const baseAnimation = base.animations[0]!;
  const structure = FlaGraphicStructureSchema.parse({
    version: 1,
    frames: [
      {
        ordinal: 0,
        layers: [
          {
            name: 'Body',
            nodes: [
              {
                type: 'bitmap',
                id: 'torso',
                sourceAddress: 'Hero/Body/torso',
                drawOrder: 0,
                localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 20, ty: 30 },
                bitmapRef: 'Library/torso.png',
                assetId: IDS.assetChar,
              },
            ],
          },
        ],
      },
    ],
  });
  const frameAsset = {
    id: FLA_FRAME_ASSET_ID,
    kind: 'image' as const,
    name: 'Graphic frame',
    relativePath: 'assets/graphic-frame.svg',
    mimeType: 'image/svg+xml',
    sha256: 'e'.repeat(64),
    width: 640,
    height: 640,
    usage: 'uncategorized' as const,
    keywords: [],
    flaGraphicFrame: { definitionId: baseAnimation.id, ordinal: 0 },
  };
  const frameDurationMs = 1000 / 24;
  const definition: FlaGraphicDefinition = {
    ...baseAnimation,
    kind: 'fla-graphic',
    durationMs: frameDurationMs,
    source: {
      ...baseAnimation.source,
      targetKind: 'graphic-symbol',
      sourceFps: 24,
      endFrameIndex: baseAnimation.source.startFrameIndex,
    },
    frames: [
      {
        ...baseAnimation.frames[0]!,
        ordinal: 0,
        durationMs: frameDurationMs,
        assetId: frameAsset.id,
        sha256: frameAsset.sha256,
        createdBySequenceImport: false,
      },
    ],
    structure,
  };
  let project = ProjectSchema.parse({
    ...base,
    assets: [...base.assets, frameAsset],
    animations: [definition],
  });
  const service = new LayerService();
  const shotId = project.shots[0]!.id;
  const createdA = service.createFromAsset(project, shotId, {
    version: 3,
    type: 'animation',
    animationId: definition.id,
    position: { x: 400, y: 300 },
    startTimeMs: 0,
  });
  project = createdA.project;
  const createdB = service.createFromAsset(project, shotId, {
    version: 3,
    type: 'animation',
    animationId: definition.id,
    position: { x: 900, y: 300 },
    startTimeMs: 0,
  });
  project = createdB.project;
  // Real internal time: a 0 → 1000ms definition timeline on the A instance.
  project = service.addFlaGraphicTimelineKeyframe(
    project,
    shotId,
    createdA.layer.id,
    0,
    NODE_PATH,
    0,
    'linear',
  );
  project = service.addFlaGraphicTimelineKeyframe(
    project,
    shotId,
    createdA.layer.id,
    0,
    NODE_PATH,
    1000,
    'linear',
  );
  return {
    project,
    shotId,
    layerAId: createdA.layer.id,
    layerBId: createdB.layer.id,
    service,
  };
}

function targetFor(
  project: Project,
  layerId: string,
  options: { projectInstanceId?: number; shotId?: string } = {},
): FlaGraphicEditTarget {
  const shot = project.shots[0]!;
  const target = resolveFlaGraphicEditTarget({
    project,
    projectRoot: PROJECT_ROOT,
    projectInstanceId: options.projectInstanceId ?? 1,
    shot: options.shotId ? { ...shot, id: options.shotId } : shot,
    layerId,
  });
  if (!target) throw new Error('Expected a valid FLA Graphic edit target');
  return target;
}

function definitionScope(target: FlaGraphicEditTarget): FlaGraphicEditScopeState {
  return {
    targetKey: target.key,
    sessionKey: target.sessionKey,
    editMode: 'definition',
    frameOrdinal: target.frameOrdinal,
    path: [],
  };
}

/** Resolve exactly like CanvasStage does, reading the live kept context. */
function resolveContext(input: {
  target: FlaGraphicEditTarget | null;
  scope: FlaGraphicEditScopeState | null;
  playbackActive?: boolean;
  cameraViewActive?: boolean;
  cameraTool?: boolean;
  selectedNodePath?: readonly string[] | null;
}) {
  return resolveFlaGraphicInternalTimelineContext({
    target: input.target,
    scope: input.scope,
    cameraViewActive: input.cameraViewActive ?? false,
    cameraTool: input.cameraTool ?? false,
    playbackActive: input.playbackActive ?? false,
    selectedNodePath:
      input.selectedNodePath === undefined ? NODE_PATH : input.selectedNodePath,
    existingContext: timelineUiStore.getSnapshot().flaGraphicInternalContext,
  });
}

function currentContext() {
  return timelineUiStore.getSnapshot().flaGraphicInternalContext;
}

/** Put the shared timeline store in a known definition-session state. */
function enterDefinitionWithInternalTime(
  target: FlaGraphicEditTarget,
  internalTimeMs: number,
  authoringActive: boolean,
): void {
  timelineUiStore.setFlaGraphicInternalContext(
    resolveContext({ target, scope: definitionScope(target) }),
  );
  timelineUiStore.seekFlaGraphicInternalTime(internalTimeMs);
  timelineUiStore.setFlaGraphicTimelineAuthoringActive(authoringActive);
}

beforeEach(() => {
  timelineUiStore.setFlaGraphicInternalContext(null);
});

describe('P3-02 Graphic definition internal time continuity across playback', () => {
  it('keeps non-zero held exposure and the internal clock across frame changes and playback without leaking to a reopened project', () => {
    const fixture = buildHeldNativeProject();
    const resolveTarget = (projectInstanceId: number, exposure = flaGraphicExposureSelectionFromContext(currentContext(), fixture.layerId)) =>
      resolveFlaGraphicEditTarget({
        project: fixture.project,
        projectRoot: PROJECT_ROOT,
        projectInstanceId,
        shot: fixture.project.shots.find(({ id }) => id === fixture.shotId)!,
        layerId: fixture.layerId,
        exposure,
      })!;
    const initial = resolveTarget(1);
    const scope = definitionScope(initial);
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target: initial, scope, selectedNodePath: null }));
    timelineUiStore.seekFlaGraphicInternalTime(500);
    timelineUiStore.setFlaGraphicTimelineAuthoringActive(false);
    timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(2);
    const held = resolveTarget(1);
    expect(held).toMatchObject({ exposureFrameOrdinal: 2, frameOrdinal: 1, heldExposure: true });
    expect(held.sessionKey).toBe(initial.sessionKey);
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target: held, scope, selectedNodePath: null }));
    expect(currentContext()).toMatchObject({ internalTimeMs: 500, frameOrdinal: 1, exposureFrameOrdinal: 2 });

    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target: held, scope, playbackActive: true, selectedNodePath: null }));
    timelineUiStore.seekFlaGraphicInternalTime(750);
    timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(0, 0);
    timelineUiStore.setFlaGraphicTimelineAuthoringActive(true);
    expect(currentContext()).toMatchObject({ internalTimeMs: 500, exposureFrameOrdinal: 2, frameOrdinal: 1, timelineAuthoringActive: false, suspended: true });
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target: resolveTarget(1), scope, selectedNodePath: null }));
    expect(currentContext()).toMatchObject({ internalTimeMs: 500, exposureFrameOrdinal: 2, frameOrdinal: 1, suspended: false });

    // Same persisted IDs at the same root, but a different open instance. The
    // stale kept context must not supply its exposure even for one render.
    const reopened = resolveTarget(2);
    expect(reopened.sessionKey).not.toBe(held.sessionKey);
    expect(reopened).toMatchObject({ exposureFrameOrdinal: 0, frameOrdinal: 0 });
    expect(resolveContext({ target: reopened, scope })).toBeNull();
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target: reopened, scope: definitionScope(reopened), selectedNodePath: null }));
    expect(currentContext()).toMatchObject({ internalTimeMs: 0, exposureFrameOrdinal: 0, frameOrdinal: 0 });
  });

  it('keeps a non-zero internal time and non-default authoring state across real play and pause', () => {
    const fixture = internalTimeGraphicFixture();
    const target = targetFor(fixture.project, fixture.layerAId);
    const scope = definitionScope(target);

    // Enter definition scope on a Graphic with real internal time. The default
    // authoring state is ON because the definition timeline is non-empty.
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target, scope }));
    expect(currentContext()).toMatchObject({
      internalTimeMs: 0,
      timelineAuthoringActive: true,
      suspended: false,
    });

    // Author a non-zero internal time and a non-default (OFF) authoring state.
    timelineUiStore.seekFlaGraphicInternalTime(500);
    timelineUiStore.setFlaGraphicTimelineAuthoringActive(false);
    expect(currentContext()).toMatchObject({
      internalTimeMs: 500,
      timelineAuthoringActive: false,
      suspended: false,
    });

    // Playback starts: the interactive view is formally suspended, but the
    // still-valid context keeps its internal time and authoring state.
    const playing = resolveContext({ target, scope, playbackActive: true });
    expect(playing).toMatchObject({
      internalTimeMs: 500,
      timelineAuthoringActive: false,
      suspended: true,
    });
    timelineUiStore.setFlaGraphicInternalContext(playing);
    expect(currentContext()).toMatchObject({
      internalTimeMs: 500,
      timelineAuthoringActive: false,
      suspended: true,
    });

    // Real playback uses the formal shot evaluation, not the definition clock.
    const formalAt250 = evaluateShotAtTime(fixture.project.shots[0]!, 250, fixture.project);
    const layerAt250 = formalAt250.layers.find(
      (layer) => layer.id === fixture.layerAId,
    )!;
    expect(layerAt250.animationFrame?.internalTimeMs).toBe(250);

    // Pause: the same valid target resumes the kept internal time, not 0ms, and
    // the non-default authoring state, not the timeline default.
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target, scope }));
    expect(currentContext()).toMatchObject({
      internalTimeMs: 500,
      timelineAuthoringActive: false,
      suspended: false,
      selectedNodePath: NODE_PATH,
    });
  });

  it('hides the internal edit controls and rejects authoring writes while playback suspends the view', () => {
    const fixture = internalTimeGraphicFixture();
    const target = targetFor(fixture.project, fixture.layerAId);
    const scope = definitionScope(target);
    enterDefinitionWithInternalTime(target, 500, false);

    timelineUiStore.setFlaGraphicInternalContext(
      resolveContext({ target, scope, playbackActive: true }),
    );
    // TimelineDock renders the internal-time tools only when this gate passes.
    expect(isFlaGraphicInternalTimelineInteractive(currentContext())).toBe(false);

    // Even a stray caller cannot move the internal clock or toggle authoring.
    timelineUiStore.seekFlaGraphicInternalTime(750);
    timelineUiStore.setFlaGraphicTimelineAuthoringActive(true);
    expect(currentContext()).toMatchObject({
      internalTimeMs: 500,
      timelineAuthoringActive: false,
    });

    // After pause the tools become interactive again with the same values.
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target, scope }));
    expect(isFlaGraphicInternalTimelineInteractive(currentContext())).toBe(true);
    expect(currentContext()).toMatchObject({
      internalTimeMs: 500,
      timelineAuthoringActive: false,
    });
  });

  it('clears instead of restoring across project instance, shot, layer or invalid targets', () => {
    const fixture = internalTimeGraphicFixture();
    const targetA = targetFor(fixture.project, fixture.layerAId);
    const scopeA = definitionScope(targetA);
    enterDefinitionWithInternalTime(targetA, 500, false);

    // The same animationId on another layer is a different target: no restore.
    const targetB = targetFor(fixture.project, fixture.layerBId);
    expect(targetB.animation.id).toBe(targetA.animation.id);
    expect(resolveContext({ target: targetB, scope: scopeA })).toBeNull();

    // Project instance switch.
    expect(
      resolveContext({
        target: targetFor(fixture.project, fixture.layerAId, { projectInstanceId: 2 }),
        scope: scopeA,
      }),
    ).toBeNull();
    // Shot switch.
    expect(
      resolveContext({
        target: targetFor(fixture.project, fixture.layerAId, {
          shotId: OTHER_SHOT_ID,
        }),
        scope: scopeA,
      }),
    ).toBeNull();
    // Missing / invalid target or genuine scope exit.
    expect(resolveContext({ target: null, scope: scopeA })).toBeNull();
    expect(resolveContext({ target: targetA, scope: null })).toBeNull();
    expect(
      resolveContext({ target: targetA, scope: { ...scopeA, editMode: 'instance' } }),
    ).toBeNull();
    // Scope path no longer resolves in the current frame.
    expect(
      resolveContext({ target: targetA, scope: { ...scopeA, path: ['missing-node'] } }),
    ).toBeNull();
    // Camera view/tool while paused still clears the interactive view.
    expect(
      resolveContext({ target: targetA, scope: scopeA, cameraViewActive: true }),
    ).toBeNull();
    expect(
      resolveContext({ target: targetA, scope: scopeA, cameraTool: true }),
    ).toBeNull();

    // Applying the mismatched target transition clears the kept context.
    timelineUiStore.setFlaGraphicInternalContext(
      resolveContext({ target: targetB, scope: scopeA }),
    );
    expect(currentContext()).toBeNull();
  });

  it('never inherits the internal time from another target when only animationId matches', () => {
    const fixture = internalTimeGraphicFixture();
    const animationId = fixture.project.animations[0]!.id;
    const baseContext = {
      animationId,
      frameOrdinal: 0,
      selectedNodePath: NODE_PATH,
      fps: 24,
    };

    timelineUiStore.setFlaGraphicInternalContext({
      ...baseContext,
      layerId: fixture.layerAId,
    });
    timelineUiStore.seekFlaGraphicInternalTime(500);
    expect(currentContext()?.internalTimeMs).toBe(500);

    // Same animation on layer B, caller omits the time: inherit nothing.
    timelineUiStore.setFlaGraphicInternalContext({
      ...baseContext,
      layerId: fixture.layerBId,
    });
    expect(currentContext()?.internalTimeMs).toBe(0);
    expect(
      isSameFlaGraphicInternalTimelineTarget(
        { ...baseContext, layerId: fixture.layerAId },
        { ...baseContext, layerId: fixture.layerBId },
      ),
    ).toBe(false);

    // Same target (layer A) still inherits the kept internal time.
    timelineUiStore.setFlaGraphicInternalContext({
      ...baseContext,
      layerId: fixture.layerAId,
    });
    expect(currentContext()?.internalTimeMs).toBe(0);
    timelineUiStore.seekFlaGraphicInternalTime(500);
    timelineUiStore.setFlaGraphicInternalContext({
      ...baseContext,
      layerId: fixture.layerAId,
    });
    expect(currentContext()?.internalTimeMs).toBe(500);
  });

  it('keeps legal internal time while the same definition session changes its structure', () => {
    const fixture = internalTimeGraphicFixture();
    const target = targetFor(fixture.project, fixture.layerAId);
    const scope = definitionScope(target);
    enterDefinitionWithInternalTime(target, 750, false);

    // Formal authoring inside the definition changes the structure hash, so the
    // targetKey changes while the sessionKey (project/shot/layer/animation/
    // frame) stays the same.
    const editor = new EditorProjectStore();
    editor.open(PROJECT_ROOT, fixture.project);
    const layerStore = new LayerStore(
      editor,
      { getCurrentShotId: () => fixture.shotId },
      fixture.service,
    );
    layerStore.addFlaGraphicTimelineKeyframe(
      fixture.layerAId,
      0,
      NODE_PATH,
      500,
      'linear',
    );
    const updatedTarget = targetFor(
      editor.getSnapshot()!.project,
      fixture.layerAId,
    );
    expect(updatedTarget.key).not.toBe(target.key);
    expect(updatedTarget.sessionKey).toBe(target.sessionKey);

    // The stale scope key in the transient render must not reset the clock.
    const transient = resolveContext({ target: updatedTarget, scope });
    expect(transient).toMatchObject({
      internalTimeMs: 750,
      timelineAuthoringActive: false,
      suspended: false,
    });
    expect(transient?.internalTimeMs).not.toBe(500);
    expect(transient?.internalTimeMs).not.toBe(0);

    // The repaired scope keeps the same value as well.
    const repaired = resolveContext({
      target: updatedTarget,
      scope: { ...scope, targetKey: updatedTarget.key },
    });
    expect(repaired).toMatchObject({ internalTimeMs: 750 });
  });

  it('leaves Project revision, dirty and History untouched across suspension and restore', () => {
    const fixture = internalTimeGraphicFixture();
    const editor = new EditorProjectStore();
    editor.open(PROJECT_ROOT, fixture.project);
    const layerStore = new LayerStore(
      editor,
      { getCurrentShotId: () => fixture.shotId },
      fixture.service,
    );
    const target = targetFor(fixture.project, fixture.layerAId);
    const scope = definitionScope(target);
    const snapshotBefore = editor.getSnapshot();
    const historyBefore = editor.history.getSnapshot();

    // Full CanvasStage transition: enter, seek, suspend, rejected writes, restore.
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target, scope }));
    timelineUiStore.seekFlaGraphicInternalTime(500);
    timelineUiStore.setFlaGraphicTimelineAuthoringActive(false);
    timelineUiStore.setFlaGraphicInternalContext(
      resolveContext({ target, scope, playbackActive: true }),
    );
    timelineUiStore.seekFlaGraphicInternalTime(750);
    timelineUiStore.setFlaGraphicTimelineAuthoringActive(true);
    timelineUiStore.setFlaGraphicInternalContext(resolveContext({ target, scope }));

    expect(editor.getSnapshot()).toBe(snapshotBefore);
    expect(editor.history.getSnapshot()).toEqual(historyBefore);
    expect(editor.getSnapshot()!.revision).toBe(0);
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    // Sanity: this fixture really is wired to the formal contract; a real
    // keyframe authoring action (not the suspension) moves revision/dirty/History.
    layerStore.addFlaGraphicTimelineKeyframe(
      fixture.layerAId,
      0,
      NODE_PATH,
      500,
      'linear',
    );
    expect(editor.getSnapshot()!.revision).toBe(1);
    expect(editor.getSnapshot()!.dirty).toBe(true);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  });
});
