import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  computeFlaShapeRegionBounds,
  decomposeSvgToEditableShapeRegions,
  evaluateFlaGraphicVisual,
  findFlaShapeTweenTrackById,
  type EvaluatedFlaGraphicNode,
  type FlaEditableShapeRegion,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type Project,
} from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { buildProjectWithAnimation, IDS } from '../unit/domain/testProject';

const GRAPHIC_ID = 'e2000000-0000-4000-8000-000000000104';
const TWEEN_LAYER_ID = 'e3000000-0000-4000-8000-000000000104';
const SHAPE_PATH = ['group-shape', 'shape-mouth'] as const;
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;
const FRAME_DURATION_MS = 1_000 / 24;

const SHAPE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 200" width="240" height="200">' +
  '<path d="M 40 100 L 120 40 L 200 100 L 120 160 Z" fill="#ff0000" fill-opacity="1" stroke="#112233" stroke-opacity="1" stroke-width="2" fill-rule="nonzero"/>' +
  '</svg>';

const BASE_REGION = decomposeSvgToEditableShapeRegions(SHAPE_SVG).regions[0]!;

function shapeStructure(): FlaGraphicStructure {
  return {
    version: 1,
    frames: [
      {
        ordinal: 0,
        layers: [
          {
            name: 'main',
            nodes: [
              {
                type: 'group',
                id: 'group-shape',
                sourceAddress: 'graphic:Tween/layer-0-frame-0/0',
                drawOrder: 0,
                localTransform: { ...IDENTITY },
                groupId: 'shape-group',
                children: [
                  {
                    type: 'opaque',
                    id: 'shape-mouth',
                    sourceAddress: 'graphic:Tween/layer-0-frame-0/0/0',
                    drawOrder: 0,
                    localTransform: { ...IDENTITY },
                    opaqueKind: 'shape',
                    sourceRef: 'shape-mouth',
                    fallbackScope: 'subtree',
                    fallbackAssetId: IDS.assetChar,
                    fallbackViewBox: { x: 0, y: 0, width: 240, height: 200 },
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
    throw new Error('Lifecycle Style Tween Graphic definition is missing.');
  }
  return definition;
}

function findNode(
  nodes: readonly EvaluatedFlaGraphicNode[],
  target: readonly string[],
): EvaluatedFlaGraphicNode | null {
  for (const node of nodes) {
    if (node.path.length === target.length && node.path.every((part, index) => part === target[index])) {
      return node;
    }
    const nested = findNode(node.children, target);
    if (nested) return nested;
  }
  return null;
}

function evaluateRegion(project: Project, internalTimeMs: number): FlaEditableShapeRegion | null {
  const definition = findDefinition(project);
  const layer = project.shots[0]!.layers.find((candidate) => candidate.id === TWEEN_LAYER_ID)!;
  const visual = evaluateFlaGraphicVisual({
    definition,
    frameOrdinal: 0,
    mode: 'instance',
    internalTimeMs,
    instanceTransformOverrides: layer.flaGraphicInstanceTransformOverrides,
    instanceShapeOverrides: layer.flaGraphicInstanceShapeOverrides,
  });
  const node = findNode(visual?.layers?.flatMap((entry) => entry.nodes) ?? [], SHAPE_PATH);
  return node?.vectorVisual?.regions[0] ?? null;
}

function makeRegion(
  color: string,
  opacity: number,
  lineWidth: number,
): FlaEditableShapeRegion {
  return {
    ...BASE_REGION,
    fill: { kind: 'solid', color, opacity, fillRule: 'nonzero' },
    contours: BASE_REGION.contours.map((contour) => ({
      closed: contour.closed,
      commands: contour.commands.map((command) => ({ ...command })),
    })),
    strokes: BASE_REGION.strokes.map((stroke) => ({
      ...stroke,
      color: '#112233',
      opacity: 1,
      lineWidth,
      commands: stroke.commands.map((command) => ({ ...command })),
    })),
    bounds: computeFlaShapeRegionBounds({
      contours: BASE_REGION.contours,
      strokes: BASE_REGION.strokes.map((stroke) => ({ ...stroke, lineWidth })),
    }),
  };
}

function buildTweenProject(): Project {
  const base = buildProjectWithAnimation();
  const template = base.animations[0]!;
  const definition = FlaGraphicDefinitionSchema.parse({
    id: GRAPHIC_ID,
    kind: 'fla-graphic',
    name: 'Lifecycle Style Tween',
    source: {
      ...template.source,
      targetKind: 'graphic-symbol',
      targetName: 'LifecycleStyleTween',
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: 24,
      canvas: { width: 240, height: 200 },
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
        sourceViewport: { x: 0, y: 0, width: 240, height: 200 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: FRAME_DURATION_MS,
        createdBySequenceImport: false,
      },
    ],
    structure: shapeStructure(),
  });
  const shot = base.shots[0]!;
  const templateLayer = shot.layers[1]!;
  const layer = {
    ...templateLayer,
    id: TWEEN_LAYER_ID,
    name: '样式持久化图层',
    source: { kind: 'animation' as const, animationId: definition.id },
    startTimeMs: 0,
    animationPlayback: { mode: 'once' as const, endBehavior: 'hold' as const },
    zIndex: Math.max(...shot.layers.map((candidate) => candidate.zIndex)) + 1,
  };
  const project = ProjectSchema.parse({
    ...base,
    animations: [definition],
    shots: [{ ...shot, layers: [...shot.layers, layer] }],
  });
  const service = new LayerService();
  const created = service.createFlaGraphicShapeTween(project, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    frameOrdinal: 0,
    nodePath: [...SHAPE_PATH],
    regionRef: BASE_REGION.regionRef,
    mode: 'definition',
    svgText: SHAPE_SVG,
    startTimeMs: 0,
    durationMs: 1_000,
  });
  const tweenId = findDefinition(created).structure!.shapeTweenTracks![0]!.tweenId;
  const withFrom = service.updateFlaGraphicShapeTween(created, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId,
    pose: 'from',
    region: makeRegion('#ff0000', 1, 2),
  });
  const withTo = service.updateFlaGraphicShapeTween(withFrom, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId,
    pose: 'to',
    region: makeRegion('#0000ff', 0.5, 6),
  });
  return service.addFlaGraphicShapeTweenHint(withTo, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId,
    from: { contourIndex: 0, segmentIndex: 0, t: 0 },
    to: { contourIndex: 0, segmentIndex: 1, t: 0 },
  });
}

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Shape Tween style + hints survive formal save/reopen and arbitrary seek (#1489)', () => {
  it('persists compatible style interpolation and hint pairing with identical formal output', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'panda-shape-tween-style-'));
    tempRoots.push(parent);
    const projectRoot = path.join(parent, 'StyleTweenLifecycle.pandastage');
    const projectService = new ProjectService();
    const created = await projectService.create(projectRoot, { name: 'Style Tween Lifecycle' });
    const baseProject = buildTweenProject();
    const project = ProjectSchema.parse({
      ...baseProject,
      id: created.project.id,
      name: created.project.name,
      createdAt: created.project.createdAt,
      updatedAt: created.project.updatedAt,
    });
    const tweenId = findDefinition(project).structure!.shapeTweenTracks![0]!.tweenId;
    const before = [0, 250, 500, 750, 1_000].map((time) => evaluateRegion(project, time));
    await projectService.save(projectRoot, project, 1);
    const reopened = (await projectService.open(projectRoot)).project;
    const reopenedTrack = findFlaShapeTweenTrackById(
      findDefinition(reopened).structure!.shapeTweenTracks,
      tweenId,
    )!;
    expect(reopenedTrack.hints).toHaveLength(1);
    for (const [index, time] of [0, 250, 500, 750, 1_000].entries()) {
      const after = evaluateRegion(reopened, time);
      expect(JSON.stringify(after)).toBe(JSON.stringify(before[index]));
    }
    const middle = evaluateRegion(reopened, 500)!;
    expect(middle.fill.color).toBe('#800080');
    expect(middle.fill.opacity).toBe(0.75);
    expect(middle.strokes[0]!.lineWidth).toBe(4);
    expect(middle.bounds).toEqual(
      computeFlaShapeRegionBounds({
        contours: middle.contours,
        strokes: middle.strokes,
      }),
    );
  });
});
