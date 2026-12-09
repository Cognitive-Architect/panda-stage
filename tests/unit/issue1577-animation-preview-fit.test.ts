import { describe, expect, it } from 'vitest';
import { ProjectSchema, migrateProject, type ProjectAnimationDefinition } from '../../src/domain';
import {
  computeAnimationPreviewDisplaySize,
  computePreviewFramePlacement,
  rasterRectToCanvasCoords,
  resolveAnimationPreviewSessionViewport,
} from '../../src/renderer/features/assets/animationPreviewGeometry';
import exampleProject from '../../demo-project/project-v1.example.json';

function makeBaseProject() {
  const base = migrateProject(exampleProject);
  const existingImage = base.assets.find((a) => a.kind === 'image');
  if (!existingImage || existingImage.kind !== 'image') {
    throw new Error('Expected image fixture');
  }
  const bmpId = '20000000-0000-4000-8000-000000000001';
  const frameImgId = '20000000-0000-4000-8000-000000000002';
  const sha = 'c'.repeat(64);
  const project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        ...existingImage,
        id: bmpId,
        name: 'SmallPart',
        sha256: sha,
        width: 120,
        height: 160,
        relativePath: 'assets/small-part.png',
      },
      {
        ...existingImage,
        id: frameImgId,
        name: 'FrameImg',
        sha256: sha,
        width: 1920,
        height: 1080,
        relativePath: 'assets/frame-img.png',
      },
    ],
  });
  return { project, bmpId, frameImgId, sha };
}

describe('WP02 animation & Graphic preview geometry (#1577)', () => {
  it('fits small structured Graphic content inside a large 1920x1080 transparent canvas', () => {
    const { project, bmpId, frameImgId, sha } = makeBaseProject();
    const frameDurationMs = 1000 / 12;
    const animation: ProjectAnimationDefinition = ProjectSchema.parse({
      ...project,
      animations: [
        {
          id: '70000000-0000-4000-8000-000000000701',
          kind: 'fla-graphic',
          name: 'Small Character In Huge Canvas',
          source: {
            basename: 'an06.fla',
            sha256: 'd'.repeat(64),
            renderTargetId: 'fla-render-target-small-char',
            targetKind: 'graphic-symbol',
            targetName: 'SmallChar',
            startFrameIndex: 0,
            endFrameIndex: 0,
            sourceFps: 12,
            canvas: { width: 1920, height: 1080 },
            documentCanvas: { width: 1920, height: 1080 },
            anchor: { x: 960, y: 540 },
          },
          durationMs: frameDurationMs,
          frames: [
            {
              ordinal: 0,
              sourceFrameIndex: 0,
              assetId: frameImgId,
              sha256: sha,
              sourceViewport: { x: 960, y: 540, width: 1920, height: 1080 },
              offset: { x: 0, y: 0 },
              startMs: 0,
              durationMs: frameDurationMs,
              createdBySequenceImport: false,
            },
          ],
          structure: {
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
                        id: 'bmp-body',
                        drawOrder: 0,
                        bitmapRef: 'SmallPart.png',
                        assetId: bmpId,
                        localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 1000, ty: 600 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    }).animations[0]!;

    const result = resolveAnimationPreviewSessionViewport({
      animation,
      assets: project.assets,
    });

    expect(result.mode).toBe('fit-content');
    // anchor is (960, 540), bitmap is at (1000, 600) with size 120x160 -> canvas coords (40, 60, 120, 160)
    expect(result.viewport).toEqual({ x: 40, y: 60, width: 120, height: 160 });

    const display = computeAnimationPreviewDisplaySize(result.viewport, { width: 1280, height: 800 });
    // Upscaled gently from 120x160 to 240x320 (2x) instead of being tiny inside 1920x1080!
    expect(display.width).toBe(240);
    expect(display.height).toBe(320);
  });

  it('unions motion across all frames so later motion is never clipped and viewport stays locked', () => {
    const { project, bmpId, frameImgId, sha } = makeBaseProject();
    const frameDurationMs = 1000 / 12;
    const animation: ProjectAnimationDefinition = ProjectSchema.parse({
      ...project,
      animations: [
        {
          id: '70000000-0000-4000-8000-000000000702',
          kind: 'fla-graphic',
          name: 'Moving Symbol',
          source: {
            basename: 'move.fla',
            sha256: 'e'.repeat(64),
            renderTargetId: 'fla-render-target-move',
            targetKind: 'graphic-symbol',
            targetName: 'Move',
            startFrameIndex: 0,
            endFrameIndex: 1,
            sourceFps: 12,
            canvas: { width: 1000, height: 600 },
            documentCanvas: { width: 1000, height: 600 },
            anchor: { x: 0, y: 0 },
          },
          durationMs: 2 * frameDurationMs,
          frames: [0, 1].map((ordinal) => ({
            ordinal,
            sourceFrameIndex: ordinal,
            assetId: frameImgId,
            sha256: sha,
            sourceViewport: { x: 0, y: 0, width: 1000, height: 600 },
            offset: { x: 0, y: 0 },
            startMs: ordinal * frameDurationMs,
            durationMs: frameDurationMs,
            createdBySequenceImport: false,
          })),
          structure: {
            version: 1,
            frames: [
              {
                ordinal: 0,
                layers: [
                  {
                    name: 'Mover',
                    nodes: [
                      {
                        type: 'bitmap',
                        id: 'bmp-f0',
                        drawOrder: 0,
                        bitmapRef: 'SmallPart.png',
                        assetId: bmpId,
                        localTransform: { a: 1, b: 0, c: 0, d: 1, tx: -50, ty: 100 },
                      },
                    ],
                  },
                ],
              },
              {
                ordinal: 1,
                layers: [
                  {
                    name: 'Mover',
                    nodes: [
                      {
                        type: 'bitmap',
                        id: 'bmp-f1',
                        drawOrder: 0,
                        bitmapRef: 'SmallPart.png',
                        assetId: bmpId,
                        localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 400, ty: 120 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    }).animations[0]!;

    const result = resolveAnimationPreviewSessionViewport({
      animation,
      assets: project.assets,
    });

    expect(result.mode).toBe('fit-content');
    // Frame 0: [-50..70, 100..260]; Frame 1: [400..520, 120..280] -> Union: [-50..520, 100..280]
    expect(result.viewport).toEqual({ x: -50, y: 100, width: 570, height: 180 });

    // Verify extended raster (including negative offset) maps accurately into sessionViewport
    const rasterCanvasCoords = rasterRectToCanvasCoords(
      { x: -550, y: -300, width: 1050, height: 600 },
      { width: 1000, height: 600 },
    );
    expect(rasterCanvasCoords).toEqual({ x: -50, y: 0, width: 1050, height: 600 });
    const placement = computePreviewFramePlacement(rasterCanvasCoords, result.viewport);
    expect(placement.left).toBe('0%');
    expect(Number.parseFloat(placement.width)).toBeCloseTo((1050 / 570) * 100, 4);
  });

  it('safely falls back to fit-canvas when all nodes are transparent', () => {
    const { project, frameImgId, sha } = makeBaseProject();
    const frameDurationMs = 1000 / 12;
    const animation: ProjectAnimationDefinition = ProjectSchema.parse({
      ...project,
      animations: [
        {
          id: '70000000-0000-4000-8000-000000000703',
          kind: 'fla-graphic',
          name: 'Zero Alpha Graphic',
          source: {
            basename: 'empty.fla',
            sha256: 'f'.repeat(64),
            renderTargetId: 'fla-render-target-empty',
            targetKind: 'graphic-symbol',
            targetName: 'Empty',
            startFrameIndex: 0,
            endFrameIndex: 0,
            sourceFps: 12,
            canvas: { width: 400, height: 300 },
            documentCanvas: { width: 400, height: 300 },
            anchor: { x: 200, y: 150 },
          },
          durationMs: frameDurationMs,
          frames: [
            {
              ordinal: 0,
              sourceFrameIndex: 0,
              assetId: frameImgId,
              sha256: sha,
              sourceViewport: { x: 200, y: 150, width: 400, height: 300 },
              offset: { x: 0, y: 0 },
              startMs: 0,
              durationMs: frameDurationMs,
              createdBySequenceImport: false,
            },
          ],
          structure: {
            version: 1,
            frames: [
              {
                ordinal: 0,
                layers: [
                  {
                    name: 'Hidden',
                    nodes: [],
                  },
                ],
              },
            ],
          },
        },
      ],
    }).animations[0]!;

    const result = resolveAnimationPreviewSessionViewport({
      animation,
      assets: project.assets,
    });

    expect(result.mode).toBe('fit-canvas');
    expect(result.viewport).toEqual({ x: 0, y: 0, width: 400, height: 300 });
  });

  it('bounds extreme aspect ratios and small windows bidirectionally while preserving ratio', () => {
    const banner = computeAnimationPreviewDisplaySize(
      { x: 0, y: 0, width: 1200, height: 48 },
      { width: 640, height: 480 },
    );
    expect(banner.width).toBeLessThanOrEqual(640 - 68);
    expect(banner.height).toBeLessThanOrEqual(480 - 176);
    expect(banner.width / banner.height).toBeCloseTo(1200 / 48, 0);

    const pillar = computeAnimationPreviewDisplaySize(
      { x: 0, y: 0, width: 48, height: 1200 },
      { width: 640, height: 480 },
    );
    expect(pillar.width).toBeLessThanOrEqual(640 - 68);
    expect(pillar.height).toBeLessThanOrEqual(480 - 176);
    expect(pillar.height / pillar.width).toBeCloseTo(1200 / 48, 0);
  });
});
