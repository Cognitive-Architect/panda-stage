// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, migrateProject, type Project, type ProjectAnimationDefinition } from '../../src/domain';
import {
  AnimationLibraryCard,
  resolveAnimationCoverDependency,
} from '../../src/renderer/features/assets/AnimationLibraryPanel';
import exampleProject from '../../demo-project/project-v1.example.json';

function buildFixtureProject(): {
  project: Project;
  unrelatedImageId: string;
  frameImageId: string;
  structuredImageIds: [string, string];
  frameSeqAnimation: ProjectAnimationDefinition;
  structuredGraphic: Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>;
} {
  const base = migrateProject(exampleProject);
  const existingImage = base.assets.find((asset) => asset.kind === 'image');
  if (!existingImage || existingImage.kind !== 'image') {
    throw new Error('Expected image fixture in demo project.');
  }

  const unrelatedImageId = '10000000-0000-4000-8000-000000000101';
  const frameImageId = '10000000-0000-4000-8000-000000000102';
  const structuredImageA = '10000000-0000-4000-8000-000000000103';
  const structuredImageB = '10000000-0000-4000-8000-000000000104';
  const shaUnrelated = '1'.repeat(64);
  const shaFrame = '2'.repeat(64);
  const shaStructA = '3'.repeat(64);
  const shaStructB = '4'.repeat(64);
  const frameDurationMs = 1_000 / 12;

  const makeImage = (id: string, name: string, sha256: string) => ({
    ...existingImage,
    id,
    name,
    sha256,
    width: 64,
    height: 64,
    relativePath: `assets/${name}.png`,
    metadata: {
      status: 'ready' as const,
      warnings: [],
    },
  });

  const frameSeqAnimation = {
    id: '70000000-0000-4000-8000-000000000011',
    name: 'Walk Seq',
    source: {
      basename: 'walk.fla',
      sha256: 'a'.repeat(64),
      renderTargetId: 'fla-render-target-walk-seq',
      targetKind: 'graphic-symbol' as const,
      targetName: 'WalkSeq',
      startFrameIndex: 0,
      endFrameIndex: 1,
      sourceFps: 12,
      canvas: { width: 200, height: 200 },
      documentCanvas: { width: 200, height: 200 },
      anchor: { x: 100, y: 100 },
    },
    durationMs: 2 * frameDurationMs,
    frames: [0, 1].map((ordinal) => ({
      ordinal,
      sourceFrameIndex: ordinal,
      assetId: frameImageId,
      sha256: shaFrame,
      sourceViewport: { x: 100, y: 100, width: 200, height: 200 },
      offset: { x: 0, y: 0 },
      startMs: ordinal * frameDurationMs,
      durationMs: frameDurationMs,
      createdBySequenceImport: true,
    })),
  };

  const structuredGraphic = {
    id: '70000000-0000-4000-8000-000000000012',
    kind: 'fla-graphic' as const,
    name: 'Multi-Image Graphic',
    source: {
      basename: 'hero.fla',
      sha256: 'b'.repeat(64),
      renderTargetId: 'fla-render-target-hero-graphic',
      targetKind: 'graphic-symbol' as const,
      targetName: 'HeroGraphic',
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: 12,
      canvas: { width: 320, height: 320 },
      documentCanvas: { width: 320, height: 320 },
      anchor: { x: 160, y: 160 },
    },
    durationMs: frameDurationMs,
    frames: [
      {
        ordinal: 0,
        sourceFrameIndex: 0,
        assetId: frameImageId,
        sha256: shaFrame,
        sourceViewport: { x: 160, y: 160, width: 320, height: 320 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: frameDurationMs,
        createdBySequenceImport: false,
      },
    ],
    structure: {
      version: 1 as const,
      frames: [
        {
          ordinal: 0,
          layers: [
            {
              name: 'Body',
              nodes: [
                {
                  type: 'bitmap' as const,
                  id: 'bmp-a',
                  drawOrder: 0,
                  bitmapRef: 'Struct A.png',
                  assetId: structuredImageA,
                  localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 },
                },
                {
                  type: 'bitmap' as const,
                  id: 'bmp-b',
                  drawOrder: 1,
                  bitmapRef: 'Struct B.png',
                  assetId: structuredImageB,
                  localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 80, ty: 20 },
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      makeImage(unrelatedImageId, 'Unrelated A', shaUnrelated),
      makeImage(frameImageId, 'Frame 0', shaFrame),
      makeImage(structuredImageA, 'Struct A', shaStructA),
      makeImage(structuredImageB, 'Struct B', shaStructB),
    ],
    animations: [frameSeqAnimation, structuredGraphic],
  });

  return {
    project,
    unrelatedImageId,
    frameImageId,
    structuredImageIds: [structuredImageA, structuredImageB],
    frameSeqAnimation: project.animations[0]!,
    structuredGraphic: project.animations[1] as Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>,
  };
}

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  vi.restoreAllMocks();
});

describe('F007 precise animation cover invalidation (#1576)', () => {
  it('keeps cover dependency key identical on unrelated image rebuild and author name edit', () => {
    const { project, unrelatedImageId, frameSeqAnimation, structuredGraphic } = buildFixtureProject();

    const seqBefore = resolveAnimationCoverDependency({
      animation: frameSeqAnimation,
      project,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-1',
    });
    const structBefore = resolveAnimationCoverDependency({
      animation: structuredGraphic,
      project,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-1',
    });

    // Simulate unrelated image A rebuild + animation rename (new object references via ProjectSchema.parse)
    const rebuiltProject = ProjectSchema.parse({
      ...project,
      assets: project.assets.map((asset) =>
        asset.id === unrelatedImageId
          ? { ...asset, sha256: '9'.repeat(64), width: 128, height: 128 }
          : { ...asset },
      ),
      animations: project.animations.map((anim) => ({
        ...anim,
        name: `${anim.name} Renamed`,
      })),
    });

    const seqAfter = resolveAnimationCoverDependency({
      animation: rebuiltProject.animations[0]!,
      project: rebuiltProject,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-1',
    });
    const structAfter = resolveAnimationCoverDependency({
      animation: rebuiltProject.animations[1]!,
      project: rebuiltProject,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-1',
    });

    expect(seqAfter.key).toBe(seqBefore.key);
    expect(structAfter.key).toBe(structBefore.key);
  });

  it('invalidates cover dependency key when a multi-image structured Graphic resource or projectInstanceId changes', () => {
    const { project, structuredImageIds, structuredGraphic } = buildFixtureProject();
    const before = resolveAnimationCoverDependency({
      animation: structuredGraphic,
      project,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-1',
    });

    // Change the SECOND resource image referenced by structured Graphic
    const updatedResourceProject = ProjectSchema.parse({
      ...project,
      assets: project.assets.map((asset) =>
        asset.id === structuredImageIds[1]
          ? { ...asset, sha256: 'f'.repeat(64) }
          : asset,
      ),
    });
    const afterResourceChange = resolveAnimationCoverDependency({
      animation: updatedResourceProject.animations[1]!,
      project: updatedResourceProject,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-1',
    });
    expect(afterResourceChange.key).not.toBe(before.key);

    // Same projectRoot & same project, but reopened with new projectInstanceId
    const afterReopen = resolveAnimationCoverDependency({
      animation: structuredGraphic,
      project,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-2',
    });
    expect(afterReopen.key).not.toBe(before.key);

    // Change structure transform on first frame
    const updatedStructureProject = ProjectSchema.parse({
      ...project,
      animations: [
        project.animations[0]!,
        {
          ...structuredGraphic,
          structure: {
            ...structuredGraphic.structure!,
            frames: [
              {
                ...structuredGraphic.structure!.frames[0]!,
                layers: [
                  {
                    ...structuredGraphic.structure!.frames[0]!.layers[0]!,
                    nodes: structuredGraphic.structure!.frames[0]!.layers[0]!.nodes.map((node, index) =>
                      index === 0 && node.type === 'bitmap'
                        ? { ...node, localTransform: { ...node.localTransform, tx: 99 } }
                        : node,
                    ),
                  },
                ],
              },
            ],
          },
        },
      ],
    });
    const afterStructureChange = resolveAnimationCoverDependency({
      animation: updatedStructureProject.animations[1]!,
      project: updatedStructureProject,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 'inst-1',
    });
    expect(afterStructureChange.key).not.toBe(before.key);
  });

  it('does not revoke URL or call readCanvasImage when an unrelated image is rebuilt in a mounted AnimationLibraryCard', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { project, unrelatedImageId, frameImageId } = buildFixtureProject();
    const readCanvasImage = vi.fn().mockResolvedValue({
      ok: true,
      mimeType: 'image/png',
      bytes: new Uint8Array([137, 80, 78, 71]),
    });
    const createObjectURL = vi.fn().mockReturnValueOnce('blob:cover-1').mockReturnValueOnce('blob:cover-2');
    const revokeObjectURL = vi.fn();

    class ImmediateIntersectionObserver {
      private readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element): void {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect(): void {}
      unobserve(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      root = null;
      rootMargin = '';
      thresholds = [];
    }

    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL,
      revokeObjectURL,
    });
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: { assets: { readCanvasImage } },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(AnimationLibraryCard, {
          animation: project.animations[0]!,
          project,
          projectRoot: 'D:\\demo.pandastage',
          projectInstanceId: 'inst-1',
        }),
      );
      await Promise.resolve();
    });

    expect(readCanvasImage).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(0);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cover-1');

    // Rebuild unrelated image A (creates completely new Project + animation references)
    const afterUnrelatedRebuild = ProjectSchema.parse({
      ...project,
      assets: project.assets.map((asset) =>
        asset.id === unrelatedImageId
          ? { ...asset, sha256: '8'.repeat(64), metadata: { ...asset.metadata, status: 'ready' } }
          : { ...asset },
      ),
      animations: project.animations.map((anim) => ({ ...anim, name: `${anim.name} v2` })),
    });

    await act(async () => {
      root.render(
        createElement(AnimationLibraryCard, {
          animation: afterUnrelatedRebuild.animations[0]!,
          project: afterUnrelatedRebuild,
          projectRoot: 'D:\\demo.pandastage',
          projectInstanceId: 'inst-1',
        }),
      );
      await Promise.resolve();
    });

    // Zero extra reads, zero revocations, cover stays mounted!
    expect(readCanvasImage).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(0);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cover-1');

    // Now change the RELATED first-frame asset -> must revoke old URL and reload
    const newSha = '7'.repeat(64);
    const afterRelatedChange = ProjectSchema.parse({
      ...afterUnrelatedRebuild,
      assets: afterUnrelatedRebuild.assets.map((asset) =>
        asset.id === frameImageId ? { ...asset, sha256: newSha } : asset,
      ),
      animations: afterUnrelatedRebuild.animations.map((anim) => ({
        ...anim,
        frames: anim.frames.map((frame) =>
          frame.assetId === frameImageId ? { ...frame, sha256: newSha } : frame,
        ),
      })),
    });

    await act(async () => {
      root.render(
        createElement(AnimationLibraryCard, {
          animation: afterRelatedChange.animations[0]!,
          project: afterRelatedChange,
          projectRoot: 'D:\\demo.pandastage',
          projectInstanceId: 'inst-1',
        }),
      );
      await Promise.resolve();
    });

    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:cover-1');
    expect(readCanvasImage).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cover-2');
  });
});
