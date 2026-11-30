import {
  FlaGraphicDefinitionSchema,
  ProjectSchema,
  evaluateFlaGraphicVisual,
  isFlaGraphicDefinition,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import type { AffineMatrix2D } from '../../src/shared/affine-matrix';
import { resolveFlaGraphicEditTarget } from '../../src/renderer/features/canvas/flaGraphicEditScope';
import {
  buildSourceGraphicFixture,
  placeGraphicLayer,
  UNUSED_MEDIA_ASSET_ID,
} from './nativeGraphicProject';

/**
 * Issue #1487 fixtures: native Graphic Definitions whose played/exposure cells
 * are distinct from their authoritative authored frames.
 */

export const FPS = 24;
export const FRAME_DURATION_MS = 1_000 / FPS;
export const GRAPHIC_ID = '70000000-0000-4000-8000-0000000000cc';
export const HELD_GRAPHIC_ID = '70000000-0000-4000-8000-0000000000cd';
export const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\issue-1487';

export function identity(tx = 0, ty = 0): AffineMatrix2D {
  return { a: 1, b: 0, c: 0, d: 1, tx, ty };
}

function frameRecord(ordinal: number) {
  return {
    ordinal,
    sourceFrameIndex: ordinal,
    sourceViewport: { x: 0, y: 0, width: 40, height: 30 },
    offset: { x: 0, y: 0 },
    startMs: ordinal * FRAME_DURATION_MS,
    durationMs: FRAME_DURATION_MS,
    createdBySequenceImport: false,
  };
}

function nativeFrame(ordinal: number) {
  return {
    ordinal,
    layers: [
      {
        name: `原生图层 ${ordinal + 1}`,
        nodes: [
          {
            type: 'bitmap' as const,
            id: `frame-${ordinal}-node`,
            authored: 'native' as const,
            drawOrder: 0,
            localTransform: identity(ordinal * 120, ordinal * 10),
            bitmapRef: `星形-${ordinal + 1}.png`,
            assetId: UNUSED_MEDIA_ASSET_ID,
          },
        ],
      },
    ],
  };
}

function nativeDefinitionBase(id: string, name: string, frameCount: number) {
  return {
    id,
    kind: 'fla-graphic' as const,
    name,
    source: {
      origin: 'native' as const,
      targetKind: 'graphic-symbol' as const,
      targetName: name,
      startFrameIndex: 0,
      endFrameIndex: frameCount - 1,
      sourceFps: FPS,
      canvas: { width: 40, height: 30 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 40, height: 30 },
    },
    durationMs: frameCount * FRAME_DURATION_MS,
    frames: Array.from({ length: frameCount }, (_unused, ordinal) => frameRecord(ordinal)),
  };
}

function placeNativeLayer(
  project: Project,
  shotId: string,
  animationId: string,
): { project: Project; layerId: string } {
  const placed = placeGraphicLayer(project, shotId, animationId);
  return {
    project: ProjectSchema.parse(placed.project),
    layerId: placed.layerId,
  };
}

export interface FrameFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
  readonly animationId: string;
  readonly definition: FlaGraphicDefinition;
}

function finishFixture(
  project: Project,
  shotId: string,
  layerId: string,
  animationId: string,
): FrameFixture {
  const definition = project.animations.find((candidate) => candidate.id === animationId);
  if (!definition || !isFlaGraphicDefinition(definition)) {
    throw new Error('native frame fixture is missing its Definition');
  }
  return { project, shotId, layerId, animationId, definition };
}

/** Native Definition with three distinct authored frames (0/1/2). */
export function buildThreeFrameNativeProject(): FrameFixture {
  const base = buildSourceGraphicFixture();
  const definition = FlaGraphicDefinitionSchema.parse({
    ...nativeDefinitionBase(GRAPHIC_ID, '三帧原生元件', 3),
    structure: {
      version: 1,
      frames: [0, 1, 2].map(nativeFrame),
    },
  });
  const withDefinition = ProjectSchema.parse({
    ...base.project,
    animations: [definition],
  });
  const placed = placeNativeLayer(withDefinition, base.shotId, definition.id);
  return finishFixture(placed.project, base.shotId, placed.layerId, definition.id);
}

/**
 * Native Definition with authored frames 0/1 and a held exposure cell 2 that
 * displays authored frame 1. Cells 1 and 2 must always render identical content.
 */
export function buildHeldNativeProject(): FrameFixture {
  const base = buildSourceGraphicFixture();
  const definition = FlaGraphicDefinitionSchema.parse({
    ...nativeDefinitionBase(HELD_GRAPHIC_ID, '保持曝光元件', 3),
    structure: {
      version: 1,
      frames: [
        nativeFrame(0),
        nativeFrame(1),
        { ordinal: 2, layers: [], holdFromOrdinal: 1 },
      ],
    },
  });
  const withDefinition = ProjectSchema.parse({
    ...base.project,
    animations: [definition],
  });
  const placed = placeNativeLayer(withDefinition, base.shotId, definition.id);
  return finishFixture(placed.project, base.shotId, placed.layerId, definition.id);
}

export function definitionOf(project: Project, animationId: string): FlaGraphicDefinition {
  const candidate = project.animations.find((animation) => animation.id === animationId);
  if (!candidate || !isFlaGraphicDefinition(candidate)) {
    throw new Error(`animation ${animationId} is not a Graphic Definition`);
  }
  return candidate;
}

export const MULTI_LAYER_GRAPHIC_ID = '70000000-0000-4000-8000-0000000000e2';

function bitmapLayerNode(
  id: string,
  tx: number,
  ty: number,
): {
  type: 'bitmap';
  id: string;
  authored: 'native';
  drawOrder: number;
  localTransform: { a: number; b: number; c: number; d: number; tx: number; ty: number };
  bitmapRef: string;
  assetId: string;
} {
  return {
    type: 'bitmap',
    id,
    authored: 'native',
    drawOrder: 0,
    localTransform: identity(tx, ty),
    bitmapRef: '星形.png',
    assetId: UNUSED_MEDIA_ASSET_ID,
  };
}

function multiLayerNativeFrame(ordinal: number) {
  return {
    ordinal,
    layers: [
      {
        name: `底层 ${ordinal + 1}`,
        nodes: [bitmapLayerNode(`frame-${ordinal}-lower`, 0, ordinal * 10)],
      },
      {
        name: `上层 ${ordinal + 1}`,
        nodes: [bitmapLayerNode(`frame-${ordinal}-upper`, 20, ordinal * 10 + 5)],
      },
    ],
  };
}

/**
 * Issue #1488 fixture: a native Definition with two content layers per frame so
 * "add to the selected content layer" is observable on a non-zero authored frame.
 */
export function buildMultiLayerNativeProject(): FrameFixture {
  const base = buildSourceGraphicFixture();
  const definition = FlaGraphicDefinitionSchema.parse({
    ...nativeDefinitionBase(MULTI_LAYER_GRAPHIC_ID, '双层原生元件', 3),
    structure: {
      version: 1,
      frames: [0, 1, 2].map(multiLayerNativeFrame),
    },
  });
  const withDefinition = ProjectSchema.parse({
    ...base.project,
    animations: [definition],
  });
  const placed = placeNativeLayer(withDefinition, base.shotId, definition.id);
  return finishFixture(placed.project, base.shotId, placed.layerId, definition.id);
}

export function frameTargetAt(
  fixture: Pick<FrameFixture, 'project' | 'shotId' | 'layerId' | 'animationId'>,
  exposureFrameOrdinal?: number,
) {
  const shot = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
  return resolveFlaGraphicEditTarget({
    project: fixture.project,
    projectRoot: PROJECT_ROOT,
    projectInstanceId: 73,
    shot,
    layerId: fixture.layerId,
    ...(exposureFrameOrdinal === undefined
      ? {}
      : {
          exposure: {
            animationId: fixture.animationId,
            exposureFrameOrdinal,
          },
        }),
  });
}

export function authoredNodeIds(
  definition: FlaGraphicDefinition,
  frameOrdinal: number,
): string[] {
  const visual = evaluateFlaGraphicVisual({
    definition,
    frameOrdinal,
    mode: 'definition',
  });
  return (
    visual?.layers?.flatMap((layer) => layer.nodes.map((node) => node.source.id)) ?? []
  );
}
