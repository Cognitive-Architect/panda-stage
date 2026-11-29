// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  decomposeSvgToEditableShapeRegions,
  evaluateFlaGraphicVisual,
  findFlaShapeTweenTrackById,
  type FlaEditableShapeRegion,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import type { AffineMatrix2D } from '../../src/shared/affine-matrix';
import { FlaGraphicChildTransform } from '../../src/renderer/features/properties/FlaGraphicChildTransform';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { resolveFlaGraphicEditTarget } from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { recoverFlaGraphicEditScope } from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

/**
 * Issue #1506 fourth group (#1489 entry) — the existing Shape Tween start/end
 * pose Inspector gains direct opacity and stroke-width authoring controls that
 * reuse the already interpolated compatible style channels.
 *
 * Endpoint edits write the formal track (`from`/`to` pose) plus the authored
 * pose, a mid-range time cannot rewrite an endpoint, and incompatible fills /
 * stroke sets stay locally degraded.
 */

const GRAPHIC_ID = 'e2000000-0000-4000-8000-0000000001a9';
const TWEEN_LAYER_ID = 'e3000000-0000-4000-8000-0000000001a9';
const SHAPE_PATH = ['group-shape', 'shape-mouth'] as const;
const IDENTITY: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
const FRAME_DURATION_MS = 1_000 / 24;
const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\issue-1506-1489-entry';
const TWEEN_END_MS = 1_000;

const STROKED_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">' +
  '<path d="M 0 0 L 100 0 L 100 100 L 0 100 Z" fill="#ff0000" fill-opacity="1" fill-rule="nonzero" ' +
  'stroke="#003366" stroke-opacity="1" stroke-width="4" stroke-linecap="butt" stroke-linejoin="miter" stroke-miterlimit="4"/>' +
  '</svg>';

const SQUARE = decomposeSvgToEditableShapeRegions(STROKED_SVG).regions[0]!;

function shapeStructure() {
  return {
    version: 1 as const,
    frames: [
      {
        ordinal: 0,
        layers: [
          {
            name: 'main',
            nodes: [
              {
                type: 'group' as const,
                id: 'group-shape',
                sourceAddress: 'graphic:Tween/layer-0-frame-0/0',
                drawOrder: 0,
                localTransform: { ...IDENTITY },
                groupId: 'shape-group',
                children: [
                  {
                    type: 'opaque' as const,
                    id: 'shape-mouth',
                    sourceAddress: 'graphic:Tween/layer-0-frame-0/0/0',
                    drawOrder: 0,
                    localTransform: { ...IDENTITY },
                    opaqueKind: 'shape' as const,
                    sourceRef: 'shape-mouth',
                    fallbackScope: 'subtree' as const,
                    fallbackAssetId: IDS.assetChar,
                    fallbackViewBox: { x: 0, y: 0, width: 200, height: 200 },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function findDefinition(project: Project): FlaGraphicDefinition {
  const definition = project.animations.find((candidate) => candidate.id === GRAPHIC_ID);
  if (!definition || !('kind' in definition) || definition.kind !== 'fla-graphic') {
    throw new Error('Style tween Graphic definition is missing.');
  }
  return definition;
}

/** `to` pose: same geometry, darker/translucent paint with a wider stroke. */
function toPoseRegion(): FlaEditableShapeRegion {
  return {
    ...SQUARE,
    fill: { ...SQUARE.fill, color: '#0000ff', opacity: 0.2 },
    strokes: SQUARE.strokes.map((stroke) => ({
      ...stroke,
      color: '#ffaa00',
      lineWidth: 12,
    })),
  };
}

interface StyleFixture {
  readonly project: Project;
  readonly definition: FlaGraphicDefinition;
  readonly shotId: string;
  readonly layerId: string;
  readonly tweenId: string;
  readonly nodePath: readonly string[];
}

function buildStyleFixture(): StyleFixture {
  const base = buildProjectWithAnimation();
  const template = base.animations[0]!;
  const definition = FlaGraphicDefinitionSchema.parse({
    id: GRAPHIC_ID,
    kind: 'fla-graphic',
    name: 'Style Tween Graphic',
    source: {
      ...template.source,
      targetKind: 'graphic-symbol',
      targetName: 'StyleTweenGraphic',
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: 24,
      canvas: { width: 200, height: 200 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 1920, height: 1080 },
    },
    durationMs: FRAME_DURATION_MS,
    frames: [
      {
        ordinal: 0,
        sourceFrameIndex: 0,
        assetId: IDS.assetChar,
        sha256: 'b'.repeat(64),
        sourceViewport: { x: 0, y: 0, width: 200, height: 200 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: FRAME_DURATION_MS,
        createdBySequenceImport: false,
      },
    ],
    structure: shapeStructure(),
    flaGraphicSharedShapeOverrides: {
      '0': {
        [JSON.stringify(SHAPE_PATH)]: {
          baseViewBox: { x: 0, y: 0, width: 200, height: 200 },
          regions: [SQUARE],
          excludedRegionRefs: [],
          extractedRegions: [],
        },
      },
    },
  });
  const shot = base.shots[0]!;
  const templateLayer = shot.layers[1]!;
  const layer = {
    ...templateLayer,
    id: TWEEN_LAYER_ID,
    name: '样式补间图层',
    source: { kind: 'animation' as const, animationId: definition.id },
    startTimeMs: 0,
    animationPlayback: { mode: 'once' as const, endBehavior: 'hold' as const },
    zIndex: Math.max(...shot.layers.map((candidate) => candidate.zIndex)) + 1,
  };
  const seeded = ProjectSchema.parse({
    ...base,
    animations: [definition],
    shots: [{ ...shot, layers: [...shot.layers, layer] }],
  });
  const service = new LayerService();
  const created = service.createFlaGraphicShapeTween(seeded, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    frameOrdinal: 0,
    nodePath: [...SHAPE_PATH],
    regionRef: SQUARE.regionRef,
    mode: 'definition',
    svgText: STROKED_SVG,
    startTimeMs: 0,
    durationMs: TWEEN_END_MS,
  });
  const tweenId = findDefinition(created).structure!.shapeTweenTracks![0]!.tweenId;
  const withTo = service.updateFlaGraphicShapeTween(created, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId,
    pose: 'to',
    region: toPoseRegion(),
  });
  return {
    project: withTo,
    definition: findDefinition(withTo),
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId,
    nodePath: [...SHAPE_PATH],
  };
}

function trackOf(project: Project, tweenId: string) {
  return findFlaShapeTweenTrackById(
    findDefinition(project).structure!.shapeTweenTracks,
    tweenId,
  )!;
}

function evaluatedRegion(
  project: Project,
  internalTimeMs: number,
): FlaEditableShapeRegion {
  const visual = evaluateFlaGraphicVisual({
    definition: findDefinition(project),
    frameOrdinal: 0,
    mode: 'definition',
    internalTimeMs,
  });
  const node = visual?.layers?.[0]?.nodes?.[0]?.children?.[0];
  const region = node?.vectorVisual?.regions?.[0];
  if (!region) throw new Error('evaluated region is missing');
  return region;
}

describe('issue #1506 #1489 entry: endpoint opacity / stroke width domain writes', () => {
  it('writes the editable endpoint pose only and keeps the other pose exact', () => {
    const fixture = buildStyleFixture();
    const service = new LayerService();
    expect(SQUARE.strokes.length).toBeGreaterThan(0);
    const fromBefore = trackOf(fixture.project, fixture.tweenId).from;
    const toBefore = trackOf(fixture.project, fixture.tweenId).to;

    // Start-pose opacity edit.
    const withOpacity = service.updateFlaGraphicShapeRegionFillOpacity(fixture.project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_PATH],
      regionRef: SQUARE.regionRef,
      mode: 'definition',
      opacity: 0.35,
      internalTimeMs: 0,
    });
    const opacityTrack = trackOf(withOpacity, fixture.tweenId);
    expect(opacityTrack.from.fill.opacity).toBeCloseTo(0.35, 8);
    expect(opacityTrack.to.fill.opacity).toBeCloseTo(toBefore.fill.opacity, 8);
    // The authored pose source used as fallback also carries the edit.
    expect(
      findDefinition(withOpacity).flaGraphicSharedShapeOverrides!['0']![
        JSON.stringify(SHAPE_PATH)
      ]!.regions[0]!.fill.opacity,
    ).toBeCloseTo(0.35, 8);
    // Formal evaluation at both endpoints and an eased midpoint.
    expect(evaluatedRegion(withOpacity, 0).fill.opacity).toBeCloseTo(0.35, 8);
    expect(evaluatedRegion(withOpacity, TWEEN_END_MS).fill.opacity).toBeCloseTo(
      toBefore.fill.opacity,
      8,
    );
    expect(evaluatedRegion(withOpacity, TWEEN_END_MS / 2).fill.opacity).toBeCloseTo(
      (0.35 + toBefore.fill.opacity) / 2,
      6,
    );

    // End-pose stroke-width edit.
    const withStroke = service.updateFlaGraphicShapeRegionStrokeWidth(withOpacity, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_PATH],
      regionRef: SQUARE.regionRef,
      mode: 'definition',
      lineWidth: 9,
      internalTimeMs: TWEEN_END_MS,
    });
    const strokeTrack = trackOf(withStroke, fixture.tweenId);
    expect(strokeTrack.to.strokes[0]!.lineWidth).toBeCloseTo(9, 8);
    expect(strokeTrack.from.strokes[0]!.lineWidth).toBeCloseTo(
      fromBefore.strokes[0]!.lineWidth,
      8,
    );
    expect(evaluatedRegion(withStroke, TWEEN_END_MS).strokes[0]!.lineWidth).toBeCloseTo(9, 8);
    expect(evaluatedRegion(withStroke, 0).strokes[0]!.lineWidth).toBeCloseTo(
      fromBefore.strokes[0]!.lineWidth,
      8,
    );
    // Geometry stays the authored pair; the endpoints are never replaced by the
    // in-between interpolation.
    expect(JSON.stringify(evaluatedRegion(withStroke, 0).contours)).toBe(
      JSON.stringify(fromBefore.contours),
    );
    expect(JSON.stringify(evaluatedRegion(withStroke, TWEEN_END_MS).contours)).toBe(
      JSON.stringify(toBefore.contours),
    );
  });

  it('rejects a mid-range endpoint edit without writing either pose', () => {
    const fixture = buildStyleFixture();
    const service = new LayerService();
    const before = JSON.stringify(fixture.project);
    expect(() =>
      service.updateFlaGraphicShapeRegionFillOpacity(fixture.project, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        frameOrdinal: 0,
        nodePath: [...SHAPE_PATH],
        regionRef: SQUARE.regionRef,
        mode: 'definition',
        opacity: 0.5,
        internalTimeMs: TWEEN_END_MS / 2,
      }),
    ).toThrow(/区间内不能直接编辑端点姿态/u);
    expect(JSON.stringify(fixture.project)).toBe(before);
    expect(() =>
      service.updateFlaGraphicShapeRegionStrokeWidth(fixture.project, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        frameOrdinal: 0,
        nodePath: [...SHAPE_PATH],
        regionRef: SQUARE.regionRef,
        mode: 'definition',
        lineWidth: 20,
        internalTimeMs: TWEEN_END_MS / 2,
      }),
    ).toThrow(/区间内不能直接编辑端点姿态/u);
    expect(JSON.stringify(fixture.project)).toBe(before);
  });

  it('degrades incompatible fill / missing stroke and uses the same eased progress', () => {
    const fixture = buildStyleFixture();
    const service = new LayerService();
    const gradientProject = ProjectSchema.parse({
      ...fixture.project,
      animations: fixture.project.animations.map((animation) =>
        animation.id !== GRAPHIC_ID
          ? animation
          : {
              ...animation,
              flaGraphicSharedShapeOverrides: {
                '0': {
                  [JSON.stringify(SHAPE_PATH)]: {
                    ...findDefinition(fixture.project).flaGraphicSharedShapeOverrides!['0']![
                      JSON.stringify(SHAPE_PATH)
                    ]!,
                    regions: [
                      {
                        ...SQUARE,
                        fill: {
                          kind: 'gradient-ref' as const,
                          opacity: 1,
                          fillRule: 'nonzero' as const,
                          svgPaint: 'url(#grad-1)',
                        },
                      },
                    ],
                  },
                },
              },
            },
      ),
    });
    expect(() =>
      service.updateFlaGraphicShapeRegionFillOpacity(gradientProject, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        frameOrdinal: 0,
        nodePath: [...SHAPE_PATH],
        regionRef: SQUARE.regionRef,
        mode: 'definition',
        opacity: 0.5,
        internalTimeMs: 0,
      }),
    ).toThrow(/仅纯色填充/u);

    // No stroke at all: width stays read-only instead of fabricating a stroke.
    const noStrokeProject = ProjectSchema.parse({
      ...fixture.project,
      animations: fixture.project.animations.map((animation) => {
        if (animation.id !== GRAPHIC_ID) return animation;
        const definition = animation as FlaGraphicDefinition;
        return {
          ...definition,
          flaGraphicSharedShapeOverrides: {
            '0': {
              [JSON.stringify(SHAPE_PATH)]: {
                ...definition.flaGraphicSharedShapeOverrides!['0']![
                  JSON.stringify(SHAPE_PATH)
                ]!,
                regions: [{ ...SQUARE, strokes: [] }],
              },
            },
          },
          structure: {
            ...definition.structure!,
            shapeTweenTracks: (definition.structure!.shapeTweenTracks ?? []).map(
              (track) => ({
                ...track,
                from: { ...track.from, strokes: [] },
                to: { ...track.to, strokes: [] },
              }),
            ),
          },
        };
      }),
    });
    expect(() =>
      service.updateFlaGraphicShapeRegionStrokeWidth(noStrokeProject, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        frameOrdinal: 0,
        nodePath: [...SHAPE_PATH],
        regionRef: SQUARE.regionRef,
        mode: 'definition',
        lineWidth: 8,
        internalTimeMs: 0,
      }),
    ).toThrow(/没有可编辑的统一描边/u);

    // Eased progress: 0.5 raw progress samples the same style progress.
    const eased = service.updateFlaGraphicShapeTween(fixture.project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      tweenId: fixture.tweenId,
      easing: 'ease',
    });
    const easedFrom = trackOf(eased, fixture.tweenId).from;
    const easedTo = trackOf(eased, fixture.tweenId).to;
    const midpoint = evaluatedRegion(eased, TWEEN_END_MS / 2);
    expect(midpoint.fill.opacity).toBeCloseTo(
      (easedFrom.fill.opacity + easedTo.fill.opacity) / 2,
      6,
    );
    expect(midpoint.strokes[0]!.lineWidth).toBeCloseTo(
      (easedFrom.strokes[0]!.lineWidth + easedTo.strokes[0]!.lineWidth) / 2,
      6,
    );
  });
});

describe('issue #1506 #1489 entry: Inspector endpoint style controls', () => {
  let mountedRoot: Root | null = null;
  let mountedContainer: HTMLDivElement | null = null;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  afterEach(() => {
    if (mountedRoot) {
      act(() => mountedRoot!.unmount());
      mountedRoot = null;
    }
    mountedContainer?.remove();
    mountedContainer = null;
    editorProjectStore.clear();
    selectionStore.clear();
    timelineUiStore.setFlaGraphicInternalContext(null);
  });

  function mountAtInternalTime(
    fixture: StyleFixture,
    internalTimeMs: number,
  ): HTMLDivElement {
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    shotStore.select(fixture.shotId);
    selectionStore.selectExplicit(fixture.layerId);
    selectionStore.setSelectedStructuredNodeSelection([...SHAPE_PATH]);
    timelineUiStore.setFlaGraphicInternalContext({
      layerId: fixture.layerId,
      animationId: GRAPHIC_ID,
      frameOrdinal: 0,
      exposureFrameOrdinal: 0,
      selectedNodePath: [...SHAPE_PATH],
      internalTimeMs,
      fps: 24,
      timelineAuthoringActive: true,
    });
    const snapshot = editorProjectStore.getSnapshot()!;
    const target = resolveFlaGraphicEditTarget({
      project: snapshot.project,
      projectRoot: snapshot.projectRoot,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: snapshot.project.shots.find((shot) => shot.id === fixture.shotId)!,
      layerId: fixture.layerId,
    })!;
    selectionStore.setStructuredEditScope({
      targetKey: target.key,
      sessionKey: target.sessionKey,
      editMode: 'definition',
      frameOrdinal: target.frameOrdinal,
      path: [],
    });
    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);
    act(() => mountedRoot!.render(createElement(FlaGraphicChildTransform)));
    return mountedContainer;
  }

  it('writes one formal endpoint style edit and one Undo from the Inspector', () => {
    const fixture = buildStyleFixture();
    const container = mountAtInternalTime(fixture, 0);
    const opacityInput = container.querySelector<HTMLInputElement>(
      '[data-testid="fla-shape-tween-fill-opacity"]',
    )!;
    const strokeInput = container.querySelector<HTMLInputElement>(
      '[data-testid="fla-shape-tween-stroke-width"]',
    )!;
    expect(opacityInput).toBeTruthy();
    expect(strokeInput).toBeTruthy();
    expect(opacityInput.disabled).toBe(false);
    expect(strokeInput.disabled).toBe(false);
    expect(Number(strokeInput.defaultValue)).toBeCloseTo(4, 8);

    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    const fromBefore = trackOf(fixture.project, fixture.tweenId).from;
    const toBefore = trackOf(fixture.project, fixture.tweenId).to;
    act(() => {
      opacityInput.value = '35';
      opacityInput.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
    // A formal write changes the transient target key; the real Canvas re-keys
    // the active edit scope, which the mounted Inspector relies on.
    const rekey = (): void => {
      const liveSnapshot = editorProjectStore.getSnapshot()!;
      const liveTarget = resolveFlaGraphicEditTarget({
        project: liveSnapshot.project,
        projectRoot: liveSnapshot.projectRoot,
        projectInstanceId: editorProjectStore.getProjectInstanceId(),
        shot: liveSnapshot.project.shots.find((shot) => shot.id === fixture.shotId)!,
        layerId: fixture.layerId,
      })!;
      const recovered = recoverFlaGraphicEditScope({
        scope: selectionStore.getStructuredEditScope(),
        target: liveTarget,
        validTargetKeys: new Set([liveTarget.key]),
      });
      act(() => selectionStore.setStructuredEditScope(recovered.scope));
    };
    rekey();
    // The keyed endpoint inputs re-render after each formal write.
    const nextStrokeInput = container.querySelector<HTMLInputElement>(
      '[data-testid="fla-shape-tween-stroke-width"]',
    )!;
    expect(nextStrokeInput).toBeTruthy();
    act(() => {
      nextStrokeInput.value = '8';
      nextStrokeInput.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
    const live = editorProjectStore.getSnapshot()!.project;
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 2);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore + 2);
    const liveTrack = trackOf(live, fixture.tweenId);
    expect(liveTrack.from.fill.opacity).toBeCloseTo(0.35, 8);
    expect(liveTrack.from.strokes[0]!.lineWidth).toBeCloseTo(8, 8);
    expect(liveTrack.to.fill.opacity).toBeCloseTo(toBefore.fill.opacity, 8);
    expect(liveTrack.to.strokes[0]!.lineWidth).toBeCloseTo(
      toBefore.strokes[0]!.lineWidth,
      8,
    );
    expect(fromBefore.fill.opacity).toBeCloseTo(1, 8);
    // Formal evaluation follows the new endpoint.
    expect(evaluatedRegion(live, 0).fill.opacity).toBeCloseTo(0.35, 8);
    expect(evaluatedRegion(live, 0).strokes[0]!.lineWidth).toBeCloseTo(8, 8);

    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(
      JSON.stringify(fixture.project),
    );
  });

  it('disables the endpoint controls at a mid-tween internal time', () => {
    const fixture = buildStyleFixture();
    const container = mountAtInternalTime(fixture, TWEEN_END_MS / 2);
    const opacityInput = container.querySelector<HTMLInputElement>(
      '[data-testid="fla-shape-tween-fill-opacity"]',
    )!;
    const strokeInput = container.querySelector<HTMLInputElement>(
      '[data-testid="fla-shape-tween-stroke-width"]',
    )!;
    expect(opacityInput.disabled).toBe(true);
    expect(strokeInput.disabled).toBe(true);
    expect(container.textContent).toContain('补间区间内不能直接编辑端点样式');
    const before = JSON.stringify(editorProjectStore.getSnapshot()!.project);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    act(() => {
      opacityInput.value = '10';
      opacityInput.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
  });
});

