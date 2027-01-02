import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateFlaGraphicVisual,
  isFlaGraphicEditableSubtreeShapeNode,
  isFlaGraphicNodeTransformable,
  reconstructFlaGraphicStructure,
  ShotService,
  LayerService,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { isGeneratedFlaSvgAsset } from '../../src/domain/selectors/isGeneratedFlaSvgAsset';
import { FlaGraphicInstanceCommitService } from '../../src/main/services/FlaGraphicInstanceCommitService';
import type { FlaImportService } from '../../src/main/services/FlaImportService';
import { FlaPartPreviewService } from '../../src/main/services/FlaPartPreviewService';
import type { FlaStaticSnapshotRasterizer } from '../../src/main/services/fla-static-snapshot-render-session';
import {
  prepareFlaStaticSnapshotDisplaySource,
  stableRenderTargetId,
} from '../../src/main/services/fla-static-snapshot-svg-builder';
import { ProjectService } from '../../src/main/services/ProjectService';
import { renderSvgPng } from '../../src/main/services/SafeImageConversionService';
import { decodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { FlaGraphicInstanceCommitRequestSchema } from '../../src/shared/fla-graphic-instance-api';
import { evaluateFlaGraphicFrame } from '../../src/shared/fla-graphic-playback';
import { FlaPartPreviewRequestSchema } from '../../src/shared/fla-part-preview-api';
import {
  FLA_STATIC_TEXT_PLACEHOLDER_BASE64,
} from '../../src/shared/fla-static-text';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makeSolidPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height, 0);
  const idat = zlib.deflateSync(raw);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', idat),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const ONE_PIXEL_PNG = Buffer.from(makeSolidPng(1, 1));

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function buildFlaBytes(
  docXml: string,
  libraryEntries: readonly { name: string; xml: string }[],
): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', docXml);
  for (const entry of libraryEntries) {
    zip.file(entry.name, entry.xml);
  }
  return new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
}

function makeRectShapeXml(color: string, x: number, y: number, w: number, h: number): string {
  const x0 = Math.round(x * 20);
  const y0 = Math.round(y * 20);
  const x1 = Math.round((x + w) * 20);
  const y1 = Math.round((y + h) * 20);
  return (
    `<DOMShape><fills><FillStyle index="1"><SolidColor color="${color}"/></FillStyle></fills>` +
    `<edges><Edge fillStyle1="1" edges="!${x0} ${y0}|${x1} ${y0}|${x1} ${y1}|${x0} ${y1}|${x0} ${y0}"/></edges></DOMShape>`
  );
}

function makeRasterizer(options: { failTextOnMatch?: string } = {}): FlaStaticSnapshotRasterizer {
  const resolvedTextBase64 = ONE_PIXEL_PNG.toString('base64');
  return {
    async rasterize(input) {
      let resolvedSvg = input.svg;
      if (input.returnResolvedSvg && input.staticTexts?.length) {
        if (options.failTextOnMatch && input.svg.includes(options.failTextOnMatch)) {
          return {
            pngBytes: makeSolidPng(input.width, input.height),
            width: input.width,
            height: input.height,
            pixelCount: input.width * input.height,
            resolvedSvg: input.svg,
          };
        }
        resolvedSvg = resolvedSvg.replaceAll(
          FLA_STATIC_TEXT_PLACEHOLDER_BASE64,
          resolvedTextBase64,
        );
      }
      return {
        pngBytes: makeSolidPng(input.width, input.height),
        width: input.width,
        height: input.height,
        pixelCount: input.width * input.height,
        ...(input.returnResolvedSvg ? { resolvedSvg } : {}),
      };
    },
    cancel: () => true,
    close: () => {},
  };
}

async function setupCommitPipeline(
  flaBytes: Uint8Array,
  rasterizer: FlaStaticSnapshotRasterizer = makeRasterizer(),
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'panda-s02-a-'));
  tempRoots.push(root);
  const projectRoot = path.join(root, 'sample.pandastage');
  const flaPath = path.join(root, 'sample.fla');
  await fs.writeFile(flaPath, flaBytes);

  const projectService = new ProjectService();
  const created = await projectService.create(projectRoot, { name: 'S02-A Test' });
  const shotService = new ShotService();
  const withShot = shotService.create(created.project, { name: 'Shot 1', durationMs: 3_000 });
  const savedWithShot = await projectService.save(projectRoot, withShot);
  let currentProject: Project = savedWithShot.project;
  let currentRevision = 1;

  const sha256 = crypto.createHash('sha256').update(flaBytes).digest('hex');
  const prepared = await prepareFlaStaticSnapshotDisplaySource(flaBytes, 'preview');
  if (!prepared.ok) {
    throw new Error(`Display source prepare failed: ${prepared.message}`);
  }
  const sessionId = crypto.randomUUID();
  const ir = {
    source: { basename: 'sample.fla', sha256 },
    document: {
      width: prepared.source.stageWidth,
      height: prepared.source.stageHeight,
      frameRate: 24,
    },
    media: [],
  };

  const partPreviewService = new FlaPartPreviewService({
    flaImportService: {
      getSession: (id: string) =>
        id === sessionId ? { sessionId, ir, originalSourceSha256: sha256, sourceBytes: flaBytes } : null,
    } as unknown as FlaImportService,
    renderSession: {
      prepareDisplaySourceForPartPreview: async () => ({
        ok: true as const,
        source: prepared.source,
        xmlByteLength: prepared.xmlByteLength,
        cacheHit: false,
      }),
    } as never,
    rasterizer,
    wallTimeMs: 30_000,
  });

  const commitService = new FlaGraphicInstanceCommitService({
    projectService,
    partPreviewService,
    getCurrentProjectSnapshot: (targetRoot) =>
      targetRoot === projectRoot
        ? { project: currentProject, revision: currentRevision, openInstanceId: 1 }
        : null,
  });

  const sceneTargetId = stableRenderTargetId(flaBytes, 'scene\u0000timeline\u00000');
  const preview = await partPreviewService.preview(
    FlaPartPreviewRequestSchema.parse({
      format: 'fla-part-preview',
      version: 1,
      requestId: crypto.randomUUID(),
      sessionId,
      generation: 1,
      purpose: 'graphic-instance',
      target: {
        renderTargetId: sceneTargetId,
        selectedFrameIndex: 0,
      },
    }),
  );
  if (!preview.ok || preview.status !== 'PREVIEW_READY' || preview.capability !== 'GRAPHIC_INSTANCES_READY') {
    throw new Error(`Part preview failed: ${JSON.stringify(preview)}`);
  }
  const plan = partPreviewService.getPlan(preview.planId);
  if (!plan) throw new Error('Held PartPlan missing after preview');

  const commitUnit = async (unitIndex: number, acceptFullFrame?: true) => {
    const unit = plan.units[unitIndex];
    if (!unit) throw new Error(`Missing unit at index ${unitIndex}`);
    const response = await commitService.commit(FlaGraphicInstanceCommitRequestSchema.parse({
      format: 'fla-graphic-instance-commit',
      version: 1,
      requestId: crypto.randomUUID(),
      projectRoot,
      projectId: currentProject.id,
      baseRevision: currentRevision,
      openInstanceId: 1,
      ...(acceptFullFrame && { acceptFullFrame }),
      shotId: currentProject.shots[0]!.id,
      startTimeMs: 0,
      plan: {
        sessionId,
        planId: plan.planId,
        generation: 1,
        poseIdentity: plan.poseIdentity,
        unitId: unit.unitId,
      },
    }));
    if (response.ok) {
      currentProject = response.project;
      currentRevision += 1;
    }
    return response;
  };

  return {
    projectRoot,
    projectService,
    partPreviewService,
    commitService,
    preview,
    plan,
    sessionId,
    commitUnit,
    getCurrentProject: () => currentProject,
    replaceCurrentProject: async (next: Project) => {
      currentRevision++;
      currentProject = (await projectService.save(projectRoot, next, currentRevision)).project;
    },
    cleanup: () => {
      partPreviewService.close();
    },
  };
}

describe('S02-A (#1298): isolated static text & static filter subtree partial fidelity', () => {
  it('keeps healthy sibling shapes A/C editable while isolating static text B without baking neighbors', async () => {
    const badgeSymbolXml =
      '<DOMSymbolItem name="BadgeWithText" symbolType="graphic"><timeline><DOMTimeline name="BadgeWithText"><layers>' +
      '<DOMLayer name="Content"><frames><DOMFrame index="0"><elements>' +
      makeRectShapeXml('#ff0000', 0, 0, 40, 40) +
      '<DOMStaticText width="100" height="30">' +
      '<matrix><Matrix tx="60" ty="10"/></matrix>' +
      '<textRuns><DOMTextRun><characters>Hello Panda</characters>' +
      '<textAttrs><DOMTextAttrs size="18" fillColor="#111111"/></textAttrs></DOMTextRun></textRuns>' +
      '</DOMStaticText>' +
      makeRectShapeXml('#0000ff', 180, 0, 40, 40) +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';

    const docXml =
      '<DOMDocument width="400" height="200" frameRate="24">' +
      '<symbols><Include href="BadgeWithText.xml"/></symbols>' +
      '<timelines><DOMTimeline name="Scene 1"><layers>' +
      '<DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="BadgeWithText" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="20" ty="20"/></matrix>' +
      '</DOMSymbolInstance>' +
      '<DOMSymbolInstance libraryItemName="BadgeWithText" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="200" ty="80"/></matrix>' +
      '</DOMSymbolInstance>' +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timelines></DOMDocument>';

    const flaBytes = await buildFlaBytes(docXml, [{ name: 'LIBRARY/BadgeWithText.xml', xml: badgeSymbolXml }]);
    const ctx = await setupCommitPipeline(flaBytes);
    try {
      const firstCommit = await ctx.commitUnit(0);
      if (!firstCommit.ok) throw new Error(`${firstCommit.error.code}: ${firstCommit.error.message}`);
      expect(firstCommit.ok).toBe(true);

      const def = firstCommit.project.animations.find(
        (candidate): candidate is FlaGraphicDefinition =>
          'kind' in candidate && candidate.kind === 'fla-graphic' && candidate.id === firstCommit.animationId,
      );
      expect(def).toBeDefined();
      expect(def!.structure).toBeDefined();

      const flat = reconstructFlaGraphicStructure(def!.structure!);
      expect(flat).toHaveLength(3);
      const [nodeA, nodeB, nodeC] = flat.map((entry) => entry.node);

      // Healthy siblings A and C remain editable subtree shapes with drawOrder 0 and 2.
      expect(nodeA).toMatchObject({ type: 'opaque', opaqueKind: 'shape', drawOrder: 0, fallbackScope: 'subtree' });
      expect(nodeC).toMatchObject({ type: 'opaque', opaqueKind: 'shape', drawOrder: 2, fallbackScope: 'subtree' });
      expect(isFlaGraphicEditableSubtreeShapeNode(nodeA!)).toBe(true);
      expect(isFlaGraphicEditableSubtreeShapeNode(nodeC!)).toBe(true);
      expect(isFlaGraphicNodeTransformable(nodeA!)).toBe(true);
      expect(isFlaGraphicNodeTransformable(nodeC!)).toBe(true);

      // Static text B is an isolated subtree opaque node preserving localTransform, sourceAddress, and drawOrder 1.
      expect(nodeB).toMatchObject({
        type: 'opaque',
        opaqueKind: 'text',
        drawOrder: 1,
        fallbackScope: 'subtree',
        localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 60, ty: 10 },
      });
      expect(nodeB!.sourceAddress).toBeTruthy();
      expect(isFlaGraphicNodeTransformable(nodeB!)).toBe(false);
      if (nodeB!.type !== 'opaque' || !nodeB!.fallbackAssetId) throw new Error('Expected bound text fallback asset');

      // B's asset is owned as a generated FLA SVG asset and does NOT contain neighbors A (#ff0000) or C (#0000ff).
      const textAsset = firstCommit.project.assets.find((asset) => asset.id === nodeB!.fallbackAssetId);
      expect(textAsset).toBeDefined();
      expect(isGeneratedFlaSvgAsset(firstCommit.project, textAsset!)).toBe(true);
      const textSvgContent = await fs.readFile(path.join(ctx.projectRoot, textAsset!.relativePath), 'utf8');
      expect(textSvgContent).not.toContain('#ff0000');
      expect(textSvgContent).not.toContain('#0000ff');
      expect(textSvgContent).not.toContain(FLA_STATIC_TEXT_PLACEHOLDER_BASE64);

      // Second instance shares the exact same Definition and assets without duplicating files.
      const assetCountAfterFirst = firstCommit.project.assets.length;
      const secondCommit = await ctx.commitUnit(1);
      expect(secondCommit.ok).toBe(true);
      if (!secondCommit.ok) throw new Error(secondCommit.error.message);
      expect(secondCommit.animationId).toBe(firstCommit.animationId);
      expect(secondCommit.project.animations).toHaveLength(1);
      expect(secondCommit.project.assets).toHaveLength(assetCountAfterFirst);

      // Moving healthy sibling A in instance 1 leaves B intact and does not affect instance 2.
      const movedVisual = evaluateFlaGraphicVisual({
        definition: def!,
        frameOrdinal: 0,
        mode: 'instance',
        instanceTransformOverrides: {
          '0': {
            [JSON.stringify([nodeA!.id])]: { a: 1, b: 0, c: 0, d: 1, tx: 25, ty: 15 },
          },
        },
      });
      const untouchedVisual = evaluateFlaGraphicVisual({
        definition: def!,
        frameOrdinal: 0,
        mode: 'instance',
      });
      expect(movedVisual).not.toBeNull();
      expect(untouchedVisual).not.toBeNull();
      expect(movedVisual!.resourceAssetIds).toContain(nodeB!.fallbackAssetId);
      const movedNodes = movedVisual!.layers![0]!.nodes;
      const untouchedNodes = untouchedVisual!.layers![0]!.nodes;
      expect(movedNodes[0]!.worldTransform.tx - untouchedNodes[0]!.worldTransform.tx).toBeCloseTo(25, 6);
      expect(movedNodes[0]!.worldTransform.ty - untouchedNodes[0]!.worldTransform.ty).toBeCloseTo(15, 6);
      expect(movedNodes[1]!.renderable).toBe(true);
      expect(movedNodes[1]!.worldTransform).toEqual(untouchedNodes[1]!.worldTransform);
      expect(movedNodes[1]!.authoredLocalTransform).toMatchObject({ tx: 60, ty: 10 });

      // Save & reopen preserves structure and bound fallback assets.
      const reopened = await ctx.projectService.open(ctx.projectRoot);
      const reopenedDef = reopened.project.animations.find(
        (candidate): candidate is FlaGraphicDefinition =>
          'kind' in candidate && candidate.kind === 'fla-graphic' && candidate.id === firstCommit.animationId,
      );
      expect(reopenedDef?.structure).toEqual(def!.structure);
    } finally {
      ctx.cleanup();
    }
  });

  it('isolates a static Glow/DropShadow filtered symbol subtree B while keeping siblings A/C editable and external mask runtime-evaluated', async () => {
    const glowTargetXml =
      '<DOMSymbolItem name="GlowCore" symbolType="graphic"><timeline><DOMTimeline name="GlowCore"><layers>' +
      '<DOMLayer name="Core"><frames><DOMFrame index="0"><elements>' +
      makeRectShapeXml('#00ff00', 0, 0, 50, 50) +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';

    const compositeGraphicXml =
      '<DOMSymbolItem name="CardWithGlow" symbolType="graphic"><timeline><DOMTimeline name="CardWithGlow"><layers>' +
      '<DOMLayer name="MaskLayer" layerType="mask"><frames><DOMFrame index="0"><elements>' +
      makeRectShapeXml('#ffffff', 50, 0, 100, 100) +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '<DOMLayer name="MaskedGlow" parentLayerIndex="0"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="GlowCore" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="70" ty="20"/></matrix>' +
      '<filters><GlowFilter blurX="6" blurY="6" color="#ff9900" strength="1"/></filters>' +
      '</DOMSymbolInstance>' +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '<DOMLayer name="HealthySiblings"><frames><DOMFrame index="0"><elements>' +
      makeRectShapeXml('#ff0000', 0, 0, 30, 30) +
      makeRectShapeXml('#0000ff', 180, 0, 30, 30) +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';

    const docXml =
      '<DOMDocument width="400" height="200" frameRate="24">' +
      '<symbols><Include href="GlowCore.xml"/><Include href="CardWithGlow.xml"/></symbols>' +
      '<timelines><DOMTimeline name="Scene 1"><layers>' +
      '<DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="CardWithGlow" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="10" ty="10"/></matrix>' +
      '</DOMSymbolInstance>' +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timelines></DOMDocument>';

    const flaBytes = await buildFlaBytes(docXml, [
      { name: 'LIBRARY/GlowCore.xml', xml: glowTargetXml },
      { name: 'LIBRARY/CardWithGlow.xml', xml: compositeGraphicXml },
    ]);
    const ctx = await setupCommitPipeline(flaBytes);
    try {
      const committed = await ctx.commitUnit(0);
      if (!committed.ok) throw new Error(`${committed.error.code}: ${committed.error.message}`);
      expect(committed.ok).toBe(true);

      const def = committed.project.animations.find(
        (candidate): candidate is FlaGraphicDefinition =>
          'kind' in candidate && candidate.kind === 'fla-graphic' && candidate.id === committed.animationId,
      );
      expect(def?.structure).toBeDefined();

      const flat = reconstructFlaGraphicStructure(def!.structure!);
      const filterNode = flat.find((entry) => entry.node.type === 'opaque' && entry.node.opaqueKind === 'filter')?.node;
      const editableShapes = flat
        .map((entry) => entry.node)
        .filter((node) => isFlaGraphicEditableSubtreeShapeNode(node));

      expect(editableShapes).toHaveLength(2);
      expect(filterNode).toBeDefined();
      expect(filterNode).toMatchObject({
        type: 'opaque',
        opaqueKind: 'filter',
        fallbackScope: 'subtree',
        localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 70, ty: 20 },
      });
      // External mask is preserved on the structure node for runtime evaluation, not baked into the isolated SVG.
      expect(filterNode!.clipPaths?.length).toBe(1);
      if (filterNode!.type !== 'opaque' || !filterNode!.fallbackAssetId) {
        throw new Error('Expected bound filter fallback asset');
      }
      const filterAsset = committed.project.assets.find((asset) => asset.id === filterNode!.fallbackAssetId);
      expect(filterAsset).toBeDefined();
      expect(isGeneratedFlaSvgAsset(committed.project, filterAsset!)).toBe(true);

      const filterSvg = await fs.readFile(path.join(ctx.projectRoot, filterAsset!.relativePath), 'utf8');
      expect(filterSvg).toContain('<filter ');
      expect(filterSvg).toContain('#00ff00');
      expect(filterSvg).not.toContain('#ff0000');
      expect(filterSvg).not.toContain('#0000ff');
      expect(filterSvg).not.toContain('clip-path=');

      // Evaluated visual keeps filterNode renderable with evaluated clipPaths.
      const visual = evaluateFlaGraphicVisual({
        definition: def!,
        frameOrdinal: 0,
        mode: 'instance',
      });
      expect(visual).not.toBeNull();
      const evaluatedFilter = visual!.layers!
        .flatMap((layer) => layer.nodes)
        .find((node) => node.source.id === filterNode!.id);
      expect(evaluatedFilter?.renderable).toBe(true);
      expect(evaluatedFilter?.clipPaths.length).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it('falls back safely to requiresFullFrame when an isolated text subtree cannot be finalized', async () => {
    const symbolXml =
      '<DOMSymbolItem name="BrokenTextIsolation" symbolType="graphic"><timeline><DOMTimeline name="BrokenTextIsolation"><layers>' +
      '<DOMLayer name="L1"><frames><DOMFrame index="0"><elements>' +
      makeRectShapeXml('#ff0000', 0, 0, 30, 30) +
      '<DOMStaticText width="80" height="24">' +
      '<textRuns><DOMTextRun><characters>FallbackCheck</characters>' +
      '<textAttrs><DOMTextAttrs size="16" fillColor="#111111"/></textAttrs></DOMTextRun></textRuns>' +
      '</DOMStaticText>' +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';

    const docXml =
      '<DOMDocument width="300" height="200" frameRate="24">' +
      '<symbols><Include href="BrokenTextIsolation.xml"/></symbols>' +
      '<timelines><DOMTimeline name="Scene 1"><layers>' +
      '<DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="BrokenTextIsolation" symbolType="graphic" loop="single frame" firstFrame="0"/>' +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timelines></DOMDocument>';

    const flaBytes = await buildFlaBytes(docXml, [{ name: 'LIBRARY/BrokenTextIsolation.xml', xml: symbolXml }]);
    // Succeed on full-frame render (which contains #ff0000), fail on isolated text render (which does not).
    const resolvedTextBase64 = ONE_PIXEL_PNG.toString('base64');
    const selectiveRasterizer: FlaStaticSnapshotRasterizer = {
      async rasterize(input) {
        if (input.returnResolvedSvg && input.staticTexts?.length) {
          const isFullFrame = input.svg.includes('#ff0000');
          return {
            pngBytes: makeSolidPng(input.width, input.height),
            width: input.width,
            height: input.height,
            pixelCount: input.width * input.height,
            resolvedSvg: isFullFrame
              ? input.svg.replaceAll(FLA_STATIC_TEXT_PLACEHOLDER_BASE64, resolvedTextBase64)
              : input.svg, // leave placeholder unresolved for isolated text
          };
        }
        return {
          pngBytes: makeSolidPng(input.width, input.height),
          width: input.width,
          height: input.height,
          pixelCount: input.width * input.height,
        };
      },
      cancel: () => true,
      close: () => {},
    };

    const ctx = await setupCommitPipeline(flaBytes, selectiveRasterizer);
    try {
      const batchResult = await ctx.partPreviewService.buildGraphicDefinitionFrameBatch({
        sessionId: ctx.sessionId,
        planId: ctx.plan.planId,
        generation: 1,
        poseIdentity: ctx.plan.poseIdentity,
        unitId: ctx.plan.units[0]!.unitId,
      });
      expect(batchResult.ok).toBe(true);
      if (!batchResult.ok) throw new Error(batchResult.message);
      expect(batchResult.batch.requiresFullFrame).toBe(true);
      expect(batchResult.batch.structure).toBeUndefined();
      const before = ctx.getCurrentProject();
      const blocked = await ctx.commitUnit(0);
      expect(blocked).toMatchObject({ ok: false, error: {
        code: 'FULL_FRAME_REQUIRED', message: expect.stringMatching(/第 1 帧.*无法.*分开编辑/),
      } });
      expect((await ctx.projectService.open(ctx.projectRoot)).project).toEqual(before);
      const adopted = await ctx.commitUnit(0, true);
      if (!adopted.ok) throw Error(adopted.error.message);
      expect(adopted.project.animations.at(-1)).not.toHaveProperty('structure');
      expect(adopted.project.shots[0]!.layers.length).toBe(before.shots[0]!.layers.length + 1);
    } finally {
      ctx.cleanup();
    }
  });
});

describe('S02-B (#1299): dynamic complex subtree partial fidelity & time evaluation', () => {
  it('switches isolated filtered-subtree assets across start/mid/repeated/end/seek/loop while reusing static & repeated states and keeping siblings editable', async () => {
    const glowCoreXml =
      '<DOMSymbolItem name="GlowCore" symbolType="graphic"><timeline><DOMTimeline name="GlowCore"><layers>' +
      '<DOMLayer name="Core"><frames><DOMFrame index="0"><elements>' +
      makeRectShapeXml('#00ff00', 0, 0, 40, 40) +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';

    // 4-frame Graphic:
    // - Layer 0 ("Healthy"): static sibling shapes A (#ff0000) and C (#0000ff) held across all 4 frames.
    // - Layer 1 ("DynamicGlow"): filtered symbol B changes glow color:
    //   frame 0 = #ff9900 (start), frame 1 = #00ccff (mid), frame 2 = #ff9900 (repeated start), frame 3 = #ff00ff (end).
    const dynamicCardXml =
      '<DOMSymbolItem name="DynamicGlowCard" symbolType="graphic"><timeline><DOMTimeline name="DynamicGlowCard"><layers>' +
      '<DOMLayer name="Healthy"><frames>' +
      '<DOMFrame index="0" duration="4"><elements>' +
      makeRectShapeXml('#ff0000', 0, 0, 30, 30) +
      makeRectShapeXml('#0000ff', 160, 0, 30, 30) +
      '</elements></DOMFrame>' +
      '</frames></DOMLayer>' +
      '<DOMLayer name="DynamicGlow"><frames>' +
      '<DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="GlowCore" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="60" ty="10"/></matrix>' +
      '<filters><GlowFilter blurX="6" blurY="6" color="#ff9900" strength="1"/></filters>' +
      '</DOMSymbolInstance></elements></DOMFrame>' +
      '<DOMFrame index="1"><elements>' +
      '<DOMSymbolInstance libraryItemName="GlowCore" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="60" ty="10"/></matrix>' +
      '<filters><GlowFilter blurX="6" blurY="6" color="#00ccff" strength="1"/></filters>' +
      '</DOMSymbolInstance></elements></DOMFrame>' +
      '<DOMFrame index="2"><elements>' +
      '<DOMSymbolInstance libraryItemName="GlowCore" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="60" ty="10"/></matrix>' +
      '<filters><GlowFilter blurX="6" blurY="6" color="#ff9900" strength="1"/></filters>' +
      '</DOMSymbolInstance></elements></DOMFrame>' +
      '<DOMFrame index="3"><elements>' +
      '<DOMSymbolInstance libraryItemName="GlowCore" symbolType="graphic" loop="single frame" firstFrame="0">' +
      '<matrix><Matrix tx="60" ty="10"/></matrix>' +
      '<filters><GlowFilter blurX="6" blurY="6" color="#ff00ff" strength="1"/></filters>' +
      '</DOMSymbolInstance></elements></DOMFrame>' +
      '</frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';

    const docXml =
      '<DOMDocument width="400" height="200" frameRate="24">' +
      '<symbols><Include href="GlowCore.xml"/><Include href="DynamicGlowCard.xml"/></symbols>' +
      '<timelines><DOMTimeline name="Scene 1"><layers>' +
      '<DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="DynamicGlowCard" symbolType="graphic" loop="loop" firstFrame="0">' +
      '<matrix><Matrix tx="10" ty="10"/></matrix>' +
      '</DOMSymbolInstance>' +
      '<DOMSymbolInstance libraryItemName="DynamicGlowCard" symbolType="graphic" loop="loop" firstFrame="2">' +
      '<matrix><Matrix tx="200" ty="50"/></matrix>' +
      '</DOMSymbolInstance>' +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timelines></DOMDocument>';

    const flaBytes = await buildFlaBytes(docXml, [
      { name: 'LIBRARY/GlowCore.xml', xml: glowCoreXml },
      { name: 'LIBRARY/DynamicGlowCard.xml', xml: dynamicCardXml },
    ]);
    const ctx = await setupCommitPipeline(flaBytes);
    try {
      const firstCommit = await ctx.commitUnit(0);
      if (!firstCommit.ok) throw new Error(`${firstCommit.error.code}: ${firstCommit.error.message}`);

      const def = firstCommit.project.animations.find(
        (candidate): candidate is FlaGraphicDefinition =>
          'kind' in candidate && candidate.kind === 'fla-graphic' && candidate.id === firstCommit.animationId,
      );
      expect(def?.structure?.frames).toHaveLength(4);

      // Extract B's fallbackAssetId and healthy A's fallbackAssetId at each frame ordinal.
      const filterAssetByFrame: string[] = [];
      const shapeAAssetByFrame: string[] = [];
      for (let ordinal = 0; ordinal < 4; ordinal += 1) {
        const flat = reconstructFlaGraphicStructure(def!.structure!, ordinal);
        const filterNode = flat.find((entry) => entry.node.type === 'opaque' && entry.node.opaqueKind === 'filter')?.node;
        const shapes = flat.map((entry) => entry.node).filter((node) => isFlaGraphicEditableSubtreeShapeNode(node));
        expect(shapes).toHaveLength(2);
        expect(filterNode?.type === 'opaque' && filterNode.fallbackScope === 'subtree').toBe(true);
        if (filterNode?.type !== 'opaque' || !filterNode.fallbackAssetId) {
          throw new Error(`Missing filter fallbackAssetId on frame ${ordinal}`);
        }
        if (shapes[0]?.type !== 'opaque' || !shapes[0].fallbackAssetId) {
          throw new Error(`Missing shape A fallbackAssetId on frame ${ordinal}`);
        }
        filterAssetByFrame.push(filterNode.fallbackAssetId);
        shapeAAssetByFrame.push(shapes[0].fallbackAssetId);
      }

      // Dynamic states switch assets; repeated state (frame 2 == frame 0) and static shape A reuse assets!
      expect(filterAssetByFrame[0]).not.toBe(filterAssetByFrame[1]);
      expect(filterAssetByFrame[0]).not.toBe(filterAssetByFrame[3]);
      expect(filterAssetByFrame[1]).not.toBe(filterAssetByFrame[3]);
      expect(filterAssetByFrame[2]).toBe(filterAssetByFrame[0]); // repeated state reused!
      expect(new Set(shapeAAssetByFrame).size).toBe(1); // static healthy sibling reused across all 4 frames!

      // Verify SVG contents of the 3 distinct filter assets match start/mid/end colors and contain no neighbors.
      for (const [ordinal, expectedColor] of [[0, '#ff9900'], [1, '#00ccff'], [3, '#ff00ff']] as const) {
        const asset = firstCommit.project.assets.find((candidate) => candidate.id === filterAssetByFrame[ordinal]);
        expect(asset).toBeDefined();
        expect(isGeneratedFlaSvgAsset(firstCommit.project, asset!)).toBe(true);
        const svg = await fs.readFile(path.join(ctx.projectRoot, asset!.relativePath), 'utf8');
        expect(svg).toContain(expectedColor);
        expect(svg).not.toContain('#ff0000');
        expect(svg).not.toContain('#0000ff');
      }

      // Evaluate playback across start (0), mid (1), seek (3 -> 1), pause (1 -> 1), and loop wrap (4 -> 0).
      const evalAt = (elapsedFrames: number, firstFrameIndex = 0) => {
        const selected = evaluateFlaGraphicFrame('loop', firstFrameIndex, undefined, 4, elapsedFrames);
        if (!selected.ok) throw new Error('Expected valid frame selection');
        const visual = evaluateFlaGraphicVisual({
          definition: def!,
          frameOrdinal: selected.frameIndex,
          mode: 'instance',
        });
        expect(visual).not.toBeNull();
        const filterEval = visual!.layers!
          .flatMap((layer) => layer.nodes)
          .find((node) => node.source.type === 'opaque' && node.source.opaqueKind === 'filter');
        return filterEval?.source.type === 'opaque' ? filterEval.source.fallbackAssetId : undefined;
      };
      expect(evalAt(0)).toBe(filterAssetByFrame[0]); // start
      expect(evalAt(1)).toBe(filterAssetByFrame[1]); // mid
      expect(evalAt(3)).toBe(filterAssetByFrame[3]); // end
      expect(evalAt(1)).toBe(filterAssetByFrame[1]); // seek back + pause
      expect(evalAt(4)).toBe(filterAssetByFrame[0]); // loop wrap

      // Two instances sharing the same Definition evaluate independently (instance 1 at frame 1, instance 2 at frame 3).
      const assetCountAfterFirst = firstCommit.project.assets.length;
      const secondCommit = await ctx.commitUnit(1);
      if (!secondCommit.ok) throw new Error(`${secondCommit.error.code}: ${secondCommit.error.message}`);
      expect(secondCommit.animationId).toBe(firstCommit.animationId);
      expect(secondCommit.project.assets).toHaveLength(assetCountAfterFirst);
      expect(evalAt(1, 0)).toBe(filterAssetByFrame[1]);
      expect(evalAt(1, 2)).toBe(filterAssetByFrame[3]);

      // Save & reopen preserves all 4 structure frames and asset bindings.
      const reopened = await ctx.projectService.open(ctx.projectRoot);
      const reopenedDef = reopened.project.animations.find(
        (candidate): candidate is FlaGraphicDefinition =>
          'kind' in candidate && candidate.kind === 'fla-graphic' && candidate.id === firstCommit.animationId,
      );
      expect(reopenedDef?.structure).toEqual(def!.structure);
    } finally {
      ctx.cleanup();
    }
  });

  it('switches isolated dynamic static-text assets across frames and reuses repeated text states', async () => {
    const dynamicTextXml =
      '<DOMSymbolItem name="DynamicTextBadge" symbolType="graphic"><timeline><DOMTimeline name="DynamicTextBadge"><layers>' +
      '<DOMLayer name="Bg"><frames><DOMFrame index="0" duration="3"><elements>' +
      makeRectShapeXml('#ff0000', 0, 0, 30, 30) +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '<DOMLayer name="Label"><frames>' +
      '<DOMFrame index="0"><elements>' +
      '<DOMStaticText width="100" height="24"><matrix><Matrix tx="40" ty="5"/></matrix>' +
      '<textRuns><DOMTextRun><characters>State A</characters><textAttrs><DOMTextAttrs size="16" fillColor="#111111"/></textAttrs></DOMTextRun></textRuns>' +
      '</DOMStaticText></elements></DOMFrame>' +
      '<DOMFrame index="1"><elements>' +
      '<DOMStaticText width="100" height="24"><matrix><Matrix tx="40" ty="5"/></matrix>' +
      '<textRuns><DOMTextRun><characters>State B</characters><textAttrs><DOMTextAttrs size="16" fillColor="#111111"/></textAttrs></DOMTextRun></textRuns>' +
      '</DOMStaticText></elements></DOMFrame>' +
      '<DOMFrame index="2"><elements>' +
      '<DOMStaticText width="100" height="24"><matrix><Matrix tx="40" ty="5"/></matrix>' +
      '<textRuns><DOMTextRun><characters>State A</characters><textAttrs><DOMTextAttrs size="16" fillColor="#111111"/></textAttrs></DOMTextRun></textRuns>' +
      '</DOMStaticText></elements></DOMFrame>' +
      '</frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';

    const docXml =
      '<DOMDocument width="300" height="200" frameRate="24">' +
      '<symbols><Include href="DynamicTextBadge.xml"/></symbols>' +
      '<timelines><DOMTimeline name="Scene 1"><layers>' +
      '<DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="DynamicTextBadge" symbolType="graphic" loop="loop" firstFrame="0"/>' +
      '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timelines></DOMDocument>';

    const flaBytes = await buildFlaBytes(docXml, [{ name: 'LIBRARY/DynamicTextBadge.xml', xml: dynamicTextXml }]);
    // Content-dependent text rasterizer so distinct strings produce distinct resolved SVGs while identical strings match.
    const pngStateA = Buffer.from(makeSolidPng(2, 1)).toString('base64');
    const pngStateB = Buffer.from(makeSolidPng(3, 1)).toString('base64');
    const isolatedTexts: string[] = [];
    const contentAwareRasterizer: FlaStaticSnapshotRasterizer = {
      async rasterize(input) {
        let resolvedSvg = input.svg;
        if (input.returnResolvedSvg && input.staticTexts?.length) {
          const text = input.staticTexts.map((item) => item.descriptor.runs.map((r) => r.characters).join('')).join('|');
          if (!input.svg.includes('#ff0000')) isolatedTexts.push(text);
          const payload = text.includes('State B') ? pngStateB : pngStateA;
          resolvedSvg = resolvedSvg.replaceAll(FLA_STATIC_TEXT_PLACEHOLDER_BASE64, payload);
        }
        return {
          pngBytes: makeSolidPng(input.width, input.height),
          width: input.width,
          height: input.height,
          pixelCount: input.width * input.height,
          ...(input.returnResolvedSvg ? { resolvedSvg } : {}),
        };
      },
      cancel: () => true,
      close: () => {},
    };

    const ctx = await setupCommitPipeline(flaBytes, contentAwareRasterizer);
    try {
      const committed = await ctx.commitUnit(0);
      if (!committed.ok) throw new Error(`${committed.error.code}: ${committed.error.message}`);

      const def = committed.project.animations.find(
        (candidate): candidate is FlaGraphicDefinition =>
          'kind' in candidate && candidate.kind === 'fla-graphic' && candidate.id === committed.animationId,
      );
      expect(def?.structure?.frames).toHaveLength(3);

      const textAssets = [0, 1, 2].map((ordinal) => {
        const flat = reconstructFlaGraphicStructure(def!.structure!, ordinal);
        const textNode = flat.find((entry) => entry.node.type === 'opaque' && entry.node.opaqueKind === 'text')?.node;
        if (textNode?.type !== 'opaque' || !textNode.fallbackAssetId) {
          throw new Error(`Missing text fallbackAssetId on frame ${ordinal}`);
        }
        return textNode.fallbackAssetId;
      });
      expect(isolatedTexts).toEqual(['State A', 'State B']);
      expect(textAssets[0]).not.toBe(textAssets[1]);
      expect(textAssets[2]).toBe(textAssets[0]); // repeated State A reuses frame 0's text asset!
    } finally {
      ctx.cleanup();
    }
  });
});

it('retains direct authored-hidden and local held-start Shape Tween evidence through actual Graphic commit and reopen', async () => {
  const symbol = '<DOMSymbolItem name="EvidenceCard" symbolType="graphic"><timeline><DOMTimeline name="EvidenceCard"><layers>' +
    '<DOMLayer name="Hidden drawing" visible="false"><frames><DOMFrame index="0" duration="5"><elements>' +
    makeRectShapeXml('#ff00ff', 0, 80, 30, 30) + '</elements></DOMFrame></frames></DOMLayer>' +
    '<DOMLayer name="Incompatible tween"><frames><DOMFrame index="0" duration="4" tweenType="shape"><elements>' +
    makeRectShapeXml('#ff0000', 60, 0, 30, 30) + '</elements></DOMFrame>' +
    '<DOMFrame index="4"><elements>' + makeRectShapeXml('#0000ff', 70, 0, 30, 30) +
    makeRectShapeXml('#0055ff', 100, 0, 20, 20) + '</elements></DOMFrame></frames></DOMLayer>' +
    '<DOMLayer name="Healthy"><frames><DOMFrame index="0" duration="5"><elements>' +
    makeRectShapeXml('#00ff00', 0, 0, 30, 30) + '</elements></DOMFrame></frames></DOMLayer>' +
    '</layers></DOMTimeline></timeline></DOMSymbolItem>';
  const doc = '<DOMDocument width="300" height="200" frameRate="24"><symbols><Include href="EvidenceCard.xml"/></symbols>' +
    '<timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
    '<DOMSymbolInstance libraryItemName="EvidenceCard" symbolType="graphic" loop="single frame" firstFrame="0"/>' +
    '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>';
  const ctx = await setupCommitPipeline(await buildFlaBytes(doc, [{ name: 'LIBRARY/EvidenceCard.xml', xml: symbol }]));
  try {
    const result = await ctx.commitUnit(0);
    if (!result.ok) throw Error(result.error.message);
    const definition = result.project.animations.find((row): row is FlaGraphicDefinition =>
      'kind' in row && row.kind === 'fla-graphic' && row.id === result.animationId)!;
    expect(definition.sourceLayerEvidence).toMatchObject({ rows: [
      { kind: 'authored-hidden', layerIndex: 0, layerName: 'Hidden drawing', startFrame: 0, endFrameExclusive: 5, reason: 'layer-flag' },
      { kind: 'shape-tween-held-start', layerIndex: 1, layerName: 'Incompatible tween', startFrame: 1, endFrameExclusive: 4,
        sourceSpanStart: 0, sourceSpanEndExclusive: 4, fallbackFrame: 0 },
    ], omitted: 0 });
    expect(definition.structure?.frames).toHaveLength(5);
    const middle = definition.structure!.frames[2]!;
    expect(middle.layers.some(layer => layer.name === 'Hidden drawing' && layer.nodes.length)).toBe(false);
    const healthy = middle.layers.find(layer => layer.name === 'Healthy');
    expect(healthy?.nodes.length).toBeGreaterThan(0);
    const baseline = evaluateFlaGraphicVisual({ definition, frameOrdinal: 2, mode: 'instance' });
    const moved = evaluateFlaGraphicVisual({ definition, frameOrdinal: 2, mode: 'instance',
      instanceTransformOverrides: { '2': { [JSON.stringify([healthy!.nodes[0]!.id])]:
        { a: 1, b: 0, c: 0, d: 1, tx: 12, ty: 0 } } } });
    const healthyBefore = baseline?.layers?.find(layer => layer.name === 'Healthy')?.nodes[0];
    const healthyAfter = moved?.layers?.find(layer => layer.name === 'Healthy')?.nodes[0];
    expect(healthyAfter!.worldTransform.tx - healthyBefore!.worldTransform.tx).toBeCloseTo(12, 6);
    expect(moved?.layers?.find(layer => layer.name === 'Incompatible tween')?.nodes)
      .toEqual(baseline?.layers?.find(layer => layer.name === 'Incompatible tween')?.nodes);
    const readFrame = async (ordinal: number) => {
      const asset = result.project.assets.find(row => row.id === definition.frames[ordinal]!.assetId)!;
      return fs.readFile(path.join(ctx.projectRoot, asset.relativePath), 'utf8');
    };
    expect(await readFrame(2)).toContain('#ff0000');
    expect(await readFrame(2)).toContain('#00ff00');
    expect(await readFrame(2)).not.toContain('#ff00ff');
    expect(await readFrame(4)).toContain('#0000ff');
    const reopened = await ctx.projectService.open(ctx.projectRoot);
    const saved = reopened.project.animations.find((row): row is FlaGraphicDefinition =>
      'kind' in row && row.kind === 'fla-graphic' && row.id === definition.id)!;
    expect(saved.sourceLayerEvidence).toEqual(definition.sourceLayerEvidence);
    expect(saved.structure).toEqual(definition.structure);
    // An older saved definition may lack the receipt. Reimport of the exact
    // same source/target restores metadata only, not a duplicate occurrence.
    const legacy = { ...saved };
    delete legacy.sourceLayerEvidence;
    await ctx.replaceCurrentProject({ ...reopened.project,
      animations: reopened.project.animations.map(row => row.id === saved.id ? legacy : row) });
    const reused = await ctx.commitUnit(0);
    if (!reused.ok) throw Error(reused.error.message);
    expect(reused.animationId).toBe(result.animationId);
    expect(reused.layerId).toBe(result.layerId);
    expect(reused.project.assets).toHaveLength(result.project.assets.length);
    const recovered = reused.project.animations.find((row): row is FlaGraphicDefinition =>
      'kind' in row && row.kind === 'fla-graphic' && row.id === saved.id)!;
    expect(recovered.sourceLayerEvidence).toEqual(saved.sourceLayerEvidence);
    expect(recovered.structure).toEqual(saved.structure);
  } finally { ctx.cleanup(); }
});


it('records the exact first and last direct source frames skipped by a failing mask dependency without claiming pixel parity', async () => {
  const rect = (color: string) => makeRectShapeXml(color, 0, 0, 30, 30);
  const frame = (index: number, duration: number, content: string) =>
    '<DOMFrame index="' + index + '" duration="' + duration + '"><elements>' + content + '</elements></DOMFrame>';
  const symbol = '<DOMSymbolItem name="MaskEvidence" symbolType="graphic"><timeline><DOMTimeline name="MaskEvidence"><layers>' +
    '<DOMLayer name="Mask" layerType="mask"><frames>' + frame(0, 1, rect('#000000')) +
    frame(1, 2, '<DOMSymbolInstance libraryItemName="MissingWindow" symbolType="graphic"/>') +
    frame(3, 1, rect('#000000')) +
    frame(4, 2, '<DOMSymbolInstance libraryItemName="MissingWindow" symbolType="graphic"/>') +
    frame(6, 1, rect('#000000')) + '</frames></DOMLayer>' +
    '<DOMLayer name="Masked ink" layerType="masked" parentLayerIndex="0"><frames>' +
    frame(0, 7, rect('#ffaa00')) + '</frames></DOMLayer>' +
    '<DOMLayer name="Healthy"><frames>' + frame(0, 7, makeRectShapeXml('#00ff00', 60, 0, 30, 30)) +
    '</frames></DOMLayer>' +
    '<DOMLayer name="Masked ink" visible="false"><frames>' + frame(0, 7, rect('#ff00ff')) +
    '</frames></DOMLayer>' +
    '</layers></DOMTimeline></timeline></DOMSymbolItem>';
  const doc = '<DOMDocument width="300" height="200" frameRate="24"><symbols><Include href="MaskEvidence.xml"/></symbols>' +
    '<timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
    '<DOMSymbolInstance libraryItemName="MaskEvidence" symbolType="graphic" loop="single frame" firstFrame="0"/>' +
    '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>';
  const ctx = await setupCommitPipeline(await buildFlaBytes(doc, [{ name: 'LIBRARY/MaskEvidence.xml', xml: symbol }]));
  try {
    const result = await ctx.commitUnit(0);
    if (!result.ok) throw Error(result.error.message);
    const definition = result.project.animations.find((row): row is FlaGraphicDefinition =>
      'kind' in row && row.kind === 'fla-graphic' && row.id === result.animationId)!;
    expect(definition.sourceLayerEvidence).toMatchObject({ rows: [
      { kind: 'authored-hidden', layerIndex: 3, layerName: 'Masked ink', startFrame: 0, endFrameExclusive: 7 },
      { kind: 'mask-dependency-skipped', layerIndex: 1, layerName: 'Masked ink', startFrame: 1, endFrameExclusive: 3 },
      { kind: 'mask-dependency-skipped', layerIndex: 1, layerName: 'Masked ink', startFrame: 4, endFrameExclusive: 6 },
    ], omitted: 0 });
    const readFrame = async (ordinal: number) => {
      const asset = result.project.assets.find(row => row.id === definition.frames[ordinal]!.assetId)!;
      return fs.readFile(path.join(ctx.projectRoot, asset.relativePath), 'utf8');
    };
    for (const ordinal of [0, 1, 2, 3, 4, 5, 6]) {
      const svg = await readFrame(ordinal);
      expect(svg).toContain('#00ff00');
      expect(svg).not.toContain('#ff00ff');
      if (ordinal === 0 || ordinal === 3 || ordinal === 6) expect(svg).toContain('#ffaa00');
      else expect(svg).not.toContain('#ffaa00');
    }
    const reopened = await ctx.projectService.open(ctx.projectRoot);
    expect(reopened.project.animations.find(row => row.id === definition.id)).toMatchObject({
      sourceLayerEvidence: definition.sourceLayerEvidence,
    });
    // An explicitly corrected original is a new source, never a silent write
    // to the old import. Compare at the exact previously failing source time.
    const correctedXml = symbol.replaceAll(
      '<DOMSymbolInstance libraryItemName="MissingWindow" symbolType="graphic"/>', rect('#000000'));
    const corrected = await setupCommitPipeline(await buildFlaBytes(doc,
      [{name:'LIBRARY/MaskEvidence.xml', xml:correctedXml}]));
    try {
      const repair = await corrected.commitUnit(0);
      if (!repair.ok) throw Error(repair.error.message);
      const newDefinition = repair.project.animations.find((row): row is FlaGraphicDefinition =>
        'kind' in row && row.kind === 'fla-graphic' && row.id === repair.animationId)!;
      expect(newDefinition.source.sha256).not.toBe(definition.source.sha256);
      expect(newDefinition.sourceLayerEvidence?.rows).toMatchObject([
        {kind:'authored-hidden', layerIndex:3, startFrame:0, endFrameExclusive:7},
      ]);
      for (const oldFrame of [1, 4]) {
        const newFrame = newDefinition.frames.find(row => row.sourceFrameIndex === oldFrame)!;
        const asset = repair.project.assets.find(row => row.id === newFrame.assetId)!;
        const correctedSvg = await fs.readFile(path.join(corrected.projectRoot, asset.relativePath), 'utf8');
        expect(correctedSvg).toContain('#ffaa00');
        expect(correctedSvg).toContain('#00ff00');
        expect(correctedSvg).not.toContain('#ff00ff');
        expect(await readFrame(oldFrame)).not.toContain('#ffaa00'); // original unchanged
      }
    } finally { corrected.cleanup(); }
  } finally { ctx.cleanup(); }
});

describe('B37 closed masked frame-effect layer', () => {
  it.each([
    ['none', 'motion'], ['all', 'motion'], ['last', 'motion'], ['none', 'hold'],
  ])('retains only a closed clipped layer effect (backdrop blend: %s, span: %s)', async (blend, span) => {
    const backdropBlend = blend !== 'none';
    const held = span === 'hold';
    const core = '<DOMSymbolItem name="Effect" symbolType="graphic"><timeline><DOMTimeline name="Effect"><layers>' +
      '<DOMLayer name="Core"><frames><DOMFrame index="0"><elements>' +
      makeRectShapeXml('#00ff00', 0, 0, 60, 60) +
      '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>';
    const offset = blend === 'last' ? 2 : 0;
    const duration = offset + 3;
    const frame = (index: number, tx: number, radius: number, start: boolean) =>
      '<DOMFrame index="' + (index + offset) + '"' + (start ? ' duration="2"' : '') +
      (start && !held ? ' tweenType="motion" keyMode="22017"' : ' keyMode="9728"') +
      '><elements><DOMSymbolInstance libraryItemName="Effect" symbolType="graphic"' + (backdropBlend ? ' blendMode="multiply"' : '') + '>' +
      '<matrix><Matrix tx="' + tx + '" ty="10"/></matrix></DOMSymbolInstance></elements>' +
      '<frameFilters><GlowFilter blurX="' + radius + '" blurY="10" color="#ffaa00"/></frameFilters></DOMFrame>';
    const graphic = '<DOMSymbolItem name="MaskedEffect" symbolType="graphic"><timeline><DOMTimeline name="MaskedEffect"><layers>' +
      '<DOMLayer name="Mask" layerType="mask"><frames><DOMFrame index="0" duration="' + duration + '"><elements>' +
      makeRectShapeXml('#ffffff', 50, 0, 40, 100) + '</elements></DOMFrame></frames></DOMLayer>' +
      '<DOMLayer name="ClippedEffect" parentLayerIndex="0"><frames>' +
      (offset ? '<DOMFrame index="0" duration="2"><elements/></DOMFrame>' : '') + frame(0, 40, 10, true) + frame(2, 60, 20, false) +
      '</frames></DOMLayer>' +
      '<DOMLayer name="Editable"><frames><DOMFrame index="0" duration="' + duration + '"><elements>' +
      makeRectShapeXml('#ff0000', 150, 0, 30, 30) + '</elements></DOMFrame></frames></DOMLayer>' +
      '</layers></DOMTimeline></timeline></DOMSymbolItem>';
    const doc = '<DOMDocument width="300" height="200" frameRate="24"><symbols><Include href="Effect.xml"/><Include href="MaskedEffect.xml"/></symbols><timelines>' +
      '<DOMTimeline name="Scene 1"><layers><DOMLayer name="Main"><frames><DOMFrame index="0"><elements>' +
      '<DOMSymbolInstance libraryItemName="MaskedEffect" symbolType="graphic" loop="loop" firstFrame="0"/>' +
      '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>';
    const bytes = await buildFlaBytes(doc, [
      { name: 'LIBRARY/Effect.xml', xml: core }, { name: 'LIBRARY/MaskedEffect.xml', xml: graphic },
    ]);
    const ctx = await setupCommitPipeline(bytes);
    try {
      if (backdropBlend) {
        const refused = await ctx.commitUnit(0);
        expect(refused).toMatchObject({ ok: false, error: {
          code: 'FULL_FRAME_REQUIRED', message: expect.stringContaining(blend === 'last' ? '第 3 帧' : '第 1 帧'),
        } });
      }
      const response = await ctx.commitUnit(0, backdropBlend ? true : undefined);
      if (!response.ok) throw Error(response.error.message);
      const reopened = await ctx.projectService.openReadOnly(ctx.projectRoot);
      const def = reopened.project.animations.find((row): row is FlaGraphicDefinition => row.id === response.animationId && 'kind' in row && row.kind === 'fla-graphic')!;
      if (backdropBlend) {
        expect(def.structure).toBeUndefined();
        expect(def.frames).toHaveLength(duration);
        return; // A backdrop-dependent layer still uses the existing complete-frame path.
      }
      expect(def.structure?.frames).toHaveLength(3);
      const effectIds: string[] = [];
      const neighborIds: string[] = [];
      for (let ordinal = 0; ordinal < 3; ordinal++) {
        const visual = evaluateFlaGraphicVisual({ definition: def, frameOrdinal: ordinal, mode: 'instance' });
        const nodes = reconstructFlaGraphicStructure(def.structure!, ordinal).map(row => row.node);
        const effect = nodes.find(node => node.type === 'opaque' && node.opaqueKind === 'filter');
        const neighbor = nodes.find(node => isFlaGraphicEditableSubtreeShapeNode(node));
        if (effect?.type !== 'opaque' || neighbor?.type !== 'opaque' || !effect.fallbackAssetId || !neighbor.fallbackAssetId) throw Error('Missing isolated effect or editable neighbor');
        expect(effect.fallbackScope).toBe('subtree');
        expect(effect.clipPaths).toBeUndefined(); // source clip is already applied before layer filter inside the local SVG.
        expect(visual?.layers?.some(layer => layer.nodes.some(node => node.source.id === effect.id && node.renderable))).toBe(true);
        const asset = reopened.project.assets.find(row => row.id === effect.fallbackAssetId)!;
        const svg = await fs.readFile(path.join(ctx.projectRoot, asset.relativePath), 'utf8');
        expect(svg).toContain('<clipPath ');
        expect(svg).toContain('clip-path="url(#');
        const blurX = held && ordinal === 1 ? 10 : 10 + ordinal * 5;
        expect(svg).toContain('stdDeviation="' + (blurX / 2) + ' 5"');
        expect(svg).not.toContain('#ff0000');
        expect(effect.reason).toContain('逐帧局部画面');
        const sourceFrame = def.frames[ordinal]!;
        const frameAsset = reopened.project.assets.find(row => row.id === sourceFrame.assetId)!;
        const render = async (relativePath: string, name: string) => {
          const out = path.join(path.dirname(ctx.projectRoot), name + ordinal + '.png');
          await renderSvgPng(path.join(ctx.projectRoot, relativePath), out, 1024);
          return decodeRgbaPng(await fs.readFile(out));
        };
        const local = await render(asset.relativePath, 'local');
        const full = await render(frameAsset.relativePath, 'full');
        type Viewport = { x: number; y: number; width: number; height: number };
        const pixel = (image: ReturnType<typeof decodeRgbaPng>, vb: Viewport, x: number, y: number) => {
          const ix = Math.floor((x - vb.x) / vb.width * image.width);
          const iy = Math.floor((y - vb.y) / vb.height * image.height);
          if (ix < 0 || iy < 0 || ix >= image.width || iy >= image.height) return [0, 0, 0, 0];
          return [...image.data.subarray((iy * image.width + ix) * 4, (iy * image.width + ix) * 4 + 4)];
        };
        for (const x of [75, 95]) {
          const localPixel = pixel(local, effect.fallbackViewBox!, x, 30);
          const fullPixel = pixel(full, sourceFrame.sourceViewport, x, 30);
          // Independent SVG viewports round raster sizes separately. Compare
          // known interior and clipped-edge pixels, not a claim of complete parity.
          expect(localPixel.every((value, i) => Math.abs(value - fullPixel[i]!) <= 16)).toBe(true);
          if (x === 75) expect(localPixel[1]).toBeGreaterThan(220);
          if (x === 95) {
            expect(localPixel[0]).toBeGreaterThan(100); // glow, not the unmasked green core
            expect(localPixel[3]).toBeGreaterThan(0);
          }
        }
        effectIds.push(effect.fallbackAssetId);
        neighborIds.push(neighbor.fallbackAssetId);
      }
      expect(new Set(effectIds).size).toBe(held ? 2 : 3);
      expect(new Set(neighborIds).size).toBe(1);
      const loop = evaluateFlaGraphicFrame('loop', 0, undefined, 3, 3);
      expect(loop).toMatchObject({ ok: true, frameIndex: 0 });

      // Actual existing editing owner: only the healthy sibling may be
      // transformed. Undo restores the original, redo and save/reopen preserve
      // the edit without modifying the effect assets or source FLA.
      const neighbor = reconstructFlaGraphicStructure(def.structure!, 0).find(row => isFlaGraphicEditableSubtreeShapeNode(row.node))!.node;
      const store = new EditorProjectStore();
      store.open(ctx.projectRoot, reopened.project);
      const original = store.getSnapshot()!.project;
      const shot = original.shots[0]!;
      const layer = shot.layers.find(row => row.id === response.layerId)!;
      const moved = { ...neighbor.localTransform, tx: neighbor.localTransform.tx + 12 };
      store.updateProject(new LayerService().updateFlaGraphicInstanceTransform(
        original, shot.id, layer.id, 0, [neighbor.id], moved,
      ), 'Move editable neighbor');
      const currentLayer = () => store.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === layer.id)!;
      expect(currentLayer().flaGraphicInstanceTransformOverrides?.['0']?.[JSON.stringify([neighbor.id])]).toEqual(moved);
      expect(store.undo()).toBe(true);
      expect(currentLayer().flaGraphicInstanceTransformOverrides).toBeUndefined();
      expect(store.redo()).toBe(true);
      const final = store.getSnapshot()!.project;
      expect(final.animations.find(row => row.id === def.id)).toEqual(def);
      await ctx.replaceCurrentProject(final);
      const edited = await ctx.projectService.openReadOnly(ctx.projectRoot);
      expect(edited.project.shots[0]!.layers.find(row => row.id === layer.id)?.flaGraphicInstanceTransformOverrides?.['0']?.[JSON.stringify([neighbor.id])]).toEqual(moved);
      expect(await fs.readFile(path.join(path.dirname(ctx.projectRoot), 'sample.fla'))).toEqual(Buffer.from(bytes));
    } finally {
      ctx.cleanup();
    }
  });
});
