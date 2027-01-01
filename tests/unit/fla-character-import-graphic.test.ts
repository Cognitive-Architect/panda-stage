// @vitest-environment happy-dom
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { prepareEpisodeActorParts } from '../../src/main/services/episode-actor-parts';
import { faceCenterFromAnchor } from '../../src/domain/services/actorFaceCalibration';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CharacterService,
  ProjectSchema,
  LayerService,
  evaluateShotAtTime,
  resolveLayerVisualParts,
  FlaGraphicDefinitionSchema,
  buildAdaptivePartsFromFlaGraphicSubtrees,
  collectFlaGraphicSubtreeSelections,
  doFlaGraphicSubtreeSelectionsOverlap,
  type AdaptivePartsCharacter,
  type FlaGraphicDefinition,
  type FlaGraphicStructureNode,
  type Project,
} from '../../src/domain';
import {
  createAdaptiveCharacterFromFlaGraphic,
  formatFlaGraphicSkippedSummary,
} from '../../src/renderer/features/fla-import/createAdaptiveCharacterFromGraphic';
import {
  FlaCharacterImportFlow,
  type FlaCharacterImportAttempt,
} from '../../src/renderer/features/fla-import/FlaCharacterImportFlow';
import { CharacterAssemblyWorkbench } from '../../src/renderer/features/characters/CharacterAssemblyWorkbench';
import { isAdaptivePartsAssemblySnapshot } from '../../src/renderer/features/characters/characterAssemblyPreview';
import { CharacterManager } from '../../src/renderer/features/characters/CharacterManager';
import { FlaGraphicInstanceWorkbench } from '../../src/renderer/fla-import/FlaGraphicInstanceWorkbench';
import type { FlaRenderTarget } from '../../src/shared/fla-static-snapshot-api';
import { characterAssemblySessionStore } from '../../src/renderer/stores/characterAssemblySessionStore';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { CharacterStore } from '../../src/renderer/stores/characterStore';
import { characterStore } from '../../src/renderer/stores/characterStore';
import type { FlaGraphicInstanceCommitRequest, FlaGraphicInstanceCommitResponse } from '../../src/shared/fla-graphic-instance-api';
import {
  FLA_PARSER_COMMIT,
  FLA_PARSER_ENTRYPOINT,
  FLA_PARSER_PACKAGE,
  type FlaInspectionResponse,
} from '../../src/shared/fla-import-api';
import type { FlaPartPreviewResponse } from '../../src/shared/fla-part-preview-api';
import type { FlaRenderableTargetCatalogResponse } from '../../src/shared/fla-static-snapshot-api';
import { buildProject, IDS } from './domain/testProject';
import { projectShotDialogueVisual } from '../../src/domain/selectors/temporalRender';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';

const GRAPHIC_ID = 'c3000000-0000-4000-8000-000000000001';
const FRAME0_ASSET_ID = 'c5000000-0000-4000-8000-000000000001';
const BITMAP_ASSET_ID = 'c5000000-0000-4000-8000-000000000002';
const SHAPE_ASSET_ID = 'c5000000-0000-4000-8000-000000000003';
const FRAME_CROP_ASSET_ID = 'c5000000-0000-4000-8000-000000000004';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);

function matrix(tx = 0, ty = 0, scale = 1) {
  return { a: scale, b: 0, c: 0, d: scale, tx, ty };
}

function makeRichGraphicProject(nodes: FlaGraphicStructureNode[], includeFrameCrop = false): {
  project: Project;
  definition: FlaGraphicDefinition;
} {
  const base = buildProject();
  const assets = [
    ...base.assets,
    {
      id: FRAME0_ASSET_ID,
      kind: 'image' as const,
      name: 'frame0.svg',
      relativePath: 'assets/frame0.svg',
      mimeType: 'image/svg+xml',
      sha256: SHA_A,
      width: 400,
      height: 400,
      usage: 'uncategorized' as const,
      keywords: [],
      flaGraphicFrame: { definitionId: GRAPHIC_ID, ordinal: 0 },
    },
    {
      id: BITMAP_ASSET_ID,
      kind: 'image' as const,
      name: 'part-bitmap.png',
      relativePath: 'assets/part-bitmap.png',
      mimeType: 'image/png',
      sha256: SHA_B,
      width: 64,
      height: 64,
      usage: 'uncategorized' as const,
      keywords: [],
    },
    {
      id: SHAPE_ASSET_ID,
      kind: 'image' as const,
      name: 'part-shape.svg',
      relativePath: 'assets/part-shape.svg',
      mimeType: 'image/svg+xml',
      sha256: SHA_C,
      width: 80,
      height: 90,
      usage: 'uncategorized' as const,
      keywords: [],
    },
    ...(includeFrameCrop
      ? [
          {
            id: FRAME_CROP_ASSET_ID,
            kind: 'image' as const,
            name: 'frame-crop.svg',
            relativePath: 'assets/frame-crop.svg',
            mimeType: 'image/svg+xml',
            sha256: SHA_D,
            width: 400,
            height: 400,
            usage: 'uncategorized' as const,
            keywords: [],
          },
        ]
      : []),
  ];

  const definition = FlaGraphicDefinitionSchema.parse({
    id: GRAPHIC_ID,
    name: 'HeroRig',
    kind: 'fla-graphic',
    source: {
      basename: 'hero.fla',
      sha256: SHA_A,
      renderTargetId: 'fla-render-target-12345678',
      targetKind: 'graphic-symbol',
      targetName: 'HeroRig',
      sourceLibraryItemName: 'Lib/HeroRig',
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: 24,
      canvas: { width: 400, height: 400 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 400, height: 400 },
    },
    durationMs: 1000 / 24,
    frames: [
      {
        ordinal: 0,
        sourceFrameIndex: 0,
        assetId: FRAME0_ASSET_ID,
        sha256: SHA_A,
        sourceViewport: { x: 0, y: 0, width: 400, height: 400 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: 1000 / 24,
        createdBySequenceImport: false,
      },
    ],
    structure: {
      version: 1,
      symbolDefinitions: {
        'Sym/Head': {
          symbolRef: 'Sym/Head',
          children: [
            {
              id: 'head-shape',
              type: 'opaque',
              opaqueKind: 'shape',
              drawOrder: 0,
              localTransform: matrix(0, 0),
              fallbackScope: 'subtree',
              fallbackAssetId: SHAPE_ASSET_ID,
              fallbackViewBox: { x: 0, y: 0, width: 80, height: 90 },
            },
          ],
        },
      },
      frames: [
        {
          ordinal: 0,
          layers: [
            {
              name: 'main',
              nodes,
            },
          ],
        },
      ],
    },
  });

  const project: Project = {
    ...base,
    assets,
    animations: [definition],
  };
  return { project, definition };
}

function makeSubtreeGroupNode(id: string, groupId: string, drawOrder: number, tx: number, ty: number): FlaGraphicStructureNode {
  return {
    id,
    type: 'group',
    groupId,
    drawOrder,
    localTransform: matrix(tx, ty),
    children: [
      {
        id: `${id}-leaf`,
        type: 'opaque',
        opaqueKind: 'shape',
        drawOrder: 0,
        localTransform: matrix(0, 0),
        fallbackScope: 'subtree',
        fallbackAssetId: SHAPE_ASSET_ID,
        fallbackViewBox: { x: 0, y: 0, width: 80, height: 90 },
      },
    ],
  };
}

describe('collectFlaGraphicSubtreeSelections (#1203 V1-A)', () => {
  it('collects non-overlapping mixed Group/Symbol/Shape parts while degrading unsafe nodes locally', () => {
    const nodes: FlaGraphicStructureNode[] = [
      makeSubtreeGroupNode('g-back', '披风', 0, 10, 20),
      {
        id: 'sym-head',
        type: 'symbol',
        symbolRef: '角色部位/头部',
        nestedDefinitionId: 'Sym/Head',
        drawOrder: 1,
        localTransform: matrix(50, 30),
      },
      {
        id: 'shape-torso',
        type: 'opaque',
        opaqueKind: 'shape',
        drawOrder: 2,
        localTransform: matrix(100, 120),
        fallbackScope: 'subtree',
        fallbackAssetId: SHAPE_ASSET_ID,
        fallbackViewBox: { x: 0, y: 0, width: 80, height: 90 },
      },
      {
        id: 'g-unsafe-filter',
        type: 'opaque',
        opaqueKind: 'filter',
        drawOrder: 3,
        localTransform: matrix(0, 0),
        reason: '滤镜节点暂不支持独立拆分',
      },
      {
        id: 'g-mixed-rescue',
        type: 'group',
        groupId: 'fla-group-mixed',
        drawOrder: 4,
        localTransform: matrix(200, 100),
        children: [
          {
            id: 'arm-bitmap',
            type: 'bitmap',
            bitmapRef: '左臂.png',
            assetId: BITMAP_ASSET_ID,
            drawOrder: 0,
            localTransform: matrix(0, 0),
          },
          {
            id: 'overlapping-crop',
            type: 'opaque',
            opaqueKind: 'shape',
            drawOrder: 1,
            localTransform: matrix(0, 0),
            fallbackScope: 'frame-crop',
            fallbackAssetId: FRAME_CROP_ASSET_ID,
            fallbackViewBox: { x: 90, y: 110, width: 100, height: 100 },
          },
        ],
      },
    ];

    const { project, definition } = makeRichGraphicProject(nodes, true);
    const result = collectFlaGraphicSubtreeSelections({
      definition,
      frameOrdinal: 0,
      assets: project.assets,
    });

    expect(result.selections.map((s) => s.label)).toEqual([
      '披风',
      '头部',
      '零件 3',
      '左臂',
    ]);
    expect(result.selections.some((s) => (s.label ?? '').includes('未命名'))).toBe(false);
    expect(result.selections.some((s) => (s.label ?? '').includes('小师妹'))).toBe(false);
    expect(result.skipped.length).toBe(2);
    for (let i = 0; i < result.selections.length; i += 1) {
      for (let j = i + 1; j < result.selections.length; j += 1) {
        expect(
          doFlaGraphicSubtreeSelectionsOverlap(result.selections[i]!, result.selections[j]!),
        ).toBe(false);
      }
    }

    const built = buildAdaptivePartsFromFlaGraphicSubtrees({
      project,
      definition,
      frameOrdinal: 0,
      selections: result.selections,
      characterName: '测试混排角色',
    });
    expect(built.parts).toHaveLength(4);
    expect(built.parts.map((p) => p.drawOrder)).toEqual([0, 1, 2, 3]);
    expect(built.parts.every((p) => p.visualSource?.kind === 'fla-graphic')).toBe(true);
  });

  it('unwraps a single whole-artwork container one level and bypasses the 24-part PNG cap (28 subtrees)', () => {
    const innerParts: FlaGraphicStructureNode[] = Array.from({ length: 28 }, (_, index) =>
      makeSubtreeGroupNode(
        `part-${index}`,
        index % 2 === 0 ? `部件-${index + 1}` : `fla-group-${index}`,
        index,
        (index % 7) * 40,
        Math.floor(index / 7) * 40,
      ),
    );
    const singleRootWrapper: FlaGraphicStructureNode = {
      id: 'whole-wrapper',
      type: 'group',
      groupId: 'fla-group-root',
      drawOrder: 0,
      localTransform: matrix(0, 0),
      children: innerParts,
    };

    const { project, definition } = makeRichGraphicProject([singleRootWrapper]);
    const result = collectFlaGraphicSubtreeSelections({
      definition,
      frameOrdinal: 0,
      assets: project.assets,
    });

    expect(result.selections).toHaveLength(28);
    expect(result.selections[0]?.label).toBe('部件-1');
    expect(result.selections[1]?.label).toBe('零件 2');

    const built = buildAdaptivePartsFromFlaGraphicSubtrees({
      project,
      definition,
      frameOrdinal: 0,
      selections: result.selections,
    });
    expect(built.parts).toHaveLength(28);
    const charService = new CharacterService();
    const withChar = charService.createAdaptiveParts(project, built);
    const created = withChar.characters.at(-1) as AdaptivePartsCharacter;
    expect(created.mode).toBe('adaptive-parts');
    expect(created.parts).toHaveLength(28);
  });

  it('reuses a validated assembly plan across episodes with fresh part identities', async () => {
    const { project, definition } = makeRichGraphicProject([
      makeSubtreeGroupNode('g0', 'body', 0, 0, 0), makeSubtreeGroupNode('g1', 'head', 1, 20, 50),
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), 'episode-assembly-'));
    try {
      const productionCache = new ProductionCacheManager({ rootDir: dir, allowTempDirForTests: true });
      const input = { project, definition, productionCache, sourceSha256: 'a'.repeat(64), poses: { still: 'body' }, name: 'Actor' };
      const first = await prepareEpisodeActorParts({ ...input, owner: 'e1' });
      const second = await prepareEpisodeActorParts({ ...input, owner: 'e2' });
      expect(productionCache.getMetrics().crossEpisodeHits).toBe(1);
      expect(second.parts.map(p => p.displayName)).toEqual(first.parts.map(p => p.displayName));
      expect(second.parts[0]!.partId).not.toBe(first.parts[0]!.partId);
      await prepareEpisodeActorParts({ ...input, owner: 'e2', sourceSha256: 'b'.repeat(64) });
      expect(productionCache.getMetrics().misses).toBe(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('keeps authored layer names and back-to-front order for anonymous groups, including repeated hair', () => {
    const { project, definition } = makeRichGraphicProject([]);
    const layers = ['头发', '下手', '身体', '上手', '脸', '头发', '帽子'].map((name, i) => ({
      name,
      nodes: [makeSubtreeGroupNode(`g${i}`, `fla-group-${i}`, 0, 10 * i, 0)],
    }));
    const actor = FlaGraphicDefinitionSchema.parse({
      ...definition, structure: { version: 1, frames: [{ ordinal: 0, layers }] },
    });
    const { selections } = collectFlaGraphicSubtreeSelections({ definition: actor, frameOrdinal: 0, assets: project.assets });
    const { parts } = buildAdaptivePartsFromFlaGraphicSubtrees({ project, definition: actor, frameOrdinal: 0, selections });
    expect(parts.map(part => part.displayName)).toEqual(['头发', '下手', '身体', '上手', '脸', '头发 (2)', '帽子']);
    expect(parts.map(part => part.drawOrder)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(selections.map(item => item.nodePath)).toEqual(layers.map(layer => [layer.nodes[0]!.id]));
  });

  it('unwraps deep neutral wrappers but keeps an overlapping translucent group composited once', () => {
    const children = [makeSubtreeGroupNode('back', '后发', 0, 0, 0), makeSubtreeGroupNode('front', '前发', 1, 20, 0)];
    function wrapped(id: string, nodes: FlaGraphicStructureNode[], opacity = 1): FlaGraphicStructureNode {
      return { id, type: 'group', groupId: id, localTransform: matrix(), drawOrder: 0, children: nodes, opacity };
    }
    const { definition } = makeRichGraphicProject([wrapped('outer', [wrapped('hair', children, 0.5)])]);
    const { selections, warnings } = collectFlaGraphicSubtreeSelections({ definition, frameOrdinal: 0 });
    expect(selections.map(item => item.nodePath)).toEqual([['outer', 'hair']]);
    expect(warnings.join('')).toContain('整组');

    const neutral = makeRichGraphicProject([wrapped('a', [wrapped('b', [wrapped('c', children)])])]);
    const separate = collectFlaGraphicSubtreeSelections({ definition: neutral.definition, frameOrdinal: 0 });
    expect(separate.selections.map(item => item.label)).toEqual(['后发', '前发']);
  });

  it('retains the authored backdrop when a sibling blends across an otherwise neutral wrapper', () => {
    const back = makeSubtreeGroupNode('back', '脸', 0, 0, 0);
    const tint: FlaGraphicStructureNode = {
      id: 'tint', type: 'symbol', symbolRef: '阴影', nestedDefinitionId: 'Sym/Head',
      blendMode: 'multiply', drawOrder: 1, localTransform: matrix(10, 10),
    };
    const wrapper: FlaGraphicStructureNode = {
      id: 'wrapper', type: 'group', groupId: '人物', drawOrder: 0, localTransform: matrix(),
      children: [back, tint],
    };
    const collect = (nodes: FlaGraphicStructureNode[]) => {
      const { project, definition } = makeRichGraphicProject(nodes);
      return collectFlaGraphicSubtreeSelections({ definition, frameOrdinal: 0, assets: project.assets });
    };
    expect(collect([wrapper]).selections.map(s => s.nodePath)).toEqual([['wrapper']]);
    expect(collect([wrapper, makeSubtreeGroupNode('hat', '帽子', 1, 0, 0)]).selections.map(s => s.label))
      .toEqual(['人物', '帽子']);
    const direct = collect([back, tint]);
    expect(direct.selections).toHaveLength(0);
    expect(direct.warnings.join('')).toContain('混合');
    expect(collect([back, { ...tint, localTransform: matrix(200, 0) }]).selections).toHaveLength(2);
  });

  it('does not auto-split a single Shape into multiple parts', () => {
    const singleShape: FlaGraphicStructureNode = {
      id: 'only-shape',
      type: 'opaque',
      opaqueKind: 'shape',
      drawOrder: 0,
      localTransform: matrix(0, 0),
      fallbackScope: 'subtree',
      fallbackAssetId: SHAPE_ASSET_ID,
      fallbackViewBox: { x: 0, y: 0, width: 80, height: 90 },
    };
    const { project, definition } = makeRichGraphicProject([singleShape]);
    const result = collectFlaGraphicSubtreeSelections({
      definition,
      frameOrdinal: 0,
      assets: project.assets,
    });

    expect(result.selections).toHaveLength(1);
  });
});

describe('createAdaptiveCharacterFromFlaGraphic & FlaCharacterImportFlow (#1203 V1-A)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let priorPandaStageDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    priorPandaStageDescriptor = Object.getOwnPropertyDescriptor(window, 'pandaStage');
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:mock-preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    characterAssemblySessionStore.getActiveSessionHandle()?.cancel();
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    editorProjectStore.clear();
    if (priorPandaStageDescriptor) {
      Object.defineProperty(window, 'pandaStage', priorPandaStageDescriptor);
    } else {
      Reflect.deleteProperty(window, 'pandaStage');
    }
  });

  function makeGraphicPreview(sessionId: string): Extract<
    FlaPartPreviewResponse,
    { ok: true; status: 'PREVIEW_READY'; capability: 'GRAPHIC_INSTANCES_READY' }
  > & { sessionId: string; generation: number } {
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    return {
      ok: true,
      status: 'PREVIEW_READY',
      capability: 'GRAPHIC_INSTANCES_READY',
      requestId: '00000000-0000-4000-8000-000000000101',
      sessionId,
      generation: 1,
      planId: '00000000-0000-4000-8000-000000000102',
      poseIdentity: SHA_A,
      target: {
        renderTargetId: 'fla-render-target-scene000001',
        userLabel: '主场景',
        frameCount: 1,
        selectedFrameIndex: 0,
      },
      stage: { width: 400, height: 400, pixelCount: 160000 },
      nativePreview: {
        width: 400,
        height: 400,
        pixelCount: 160000,
        sha256: SHA_A,
        byteLength: pngBytes.byteLength,
        bytes: pngBytes,
      },
      partPreviews: [
        {
          unitId: 'part-001-graphic0001',
          occurrenceId: 'occ-11111111111111111111111111111111',
          sourceKind: 'graphic-symbol-occurrence',
          sourceSymbolId: 'Lib/HeroRig',
          sourceAddress: 'scene/layer-0/0',
          adapterIdentity: 'Lib/HeroRig',
          sourceDefinitionFrameCount: 1,
          layerName: 'Layer 1',
          drawOrder: 0,
          graphicInstanceImportable: true,
          image: {
            width: 400,
            height: 400,
            pixelCount: 160000,
            sha256: SHA_B,
            byteLength: pngBytes.byteLength,
            bytes: pngBytes,
          },
        },
      ],
      reassembledPreview: null,
      metrics: {
        preparedSourceCacheHit: false,
        sourcePreparationCountForRequest: 1,
        displayListResolveCount: 1,
        rasterCount: 2,
        unitCount: 1,
        totalPngBytes: 8,
        elapsedMs: 1,
      },
    };
  }

  it('draws and calibrates the chosen native face exposure without moving original foreground or the other pose', async () => {
    const { project, definition } = makeRichGraphicProject([]);
    const layers = (x: number) => [
      { name: '脸', nodes: [makeSubtreeGroupNode('face-' + x, '脸', 0, x, 15)] },
      { name: '嘴', nodes: [makeSubtreeGroupNode('mouth-' + x, '嘴', 0, x, 45),
        ...(x === 20 ? [] : [makeSubtreeGroupNode('teeth', '牙', 1, x, 46)])] },
      { name: '帽檐', nodes: [makeSubtreeGroupNode(x === 20 ? 'cap' : 'original-mouth', '帽檐', 0, x, 10)] },
      { name: '后头发', nodes: [{
        type: 'symbol' as const, id: 'eye-' + x, symbolRef: '原始人-侧面眼',
        drawOrder: 0, localTransform: matrix(x, 28), children: [makeSubtreeGroupNode('lid-' + x, '眼', 0, 0, 0)],
      }] },
    ];
    // A node id is unique within a definition, but reusable in another pose.
    const restLayers = layers(20);
    restLayers[1]!.nodes = [makeSubtreeGroupNode('original-mouth', '嘴', 0, 20, 45)];
    const rest = FlaGraphicDefinitionSchema.parse({ ...definition,
      structure: { ...definition.structure, frames: [{ ordinal: 0, layers: restLayers }] } });
    const frame = definition.frames[0]!;
    const firstId = crypto.randomUUID();
    const nextId = crypto.randomUUID();
    const moving = FlaGraphicDefinitionSchema.parse({
      ...definition, id: crypto.randomUUID(), name: '侧移', source: { ...definition.source, endFrameIndex: 1 },
      durationMs: frame.durationMs * 2,
      frames: [{ ...frame, assetId: firstId }, { ...frame, ordinal: 1, startMs: frame.durationMs, sourceFrameIndex: 1, assetId: nextId }],
      structure: { ...definition.structure, frames: [0, 1].map(ordinal => ({ ordinal, layers: layers(20 + ordinal * 25) })) },
    });
    const owner = project.assets.find(a => a.id === FRAME0_ASSET_ID)!;
    const input = { ...project, animations: [rest, moving], assets: [...project.assets,
      ...[firstId, nextId].map((id, ordinal) => ({ ...owner, id, relativePath: 'assets/' + id + '.svg',
        flaGraphicFrame: { definitionId: moving.id, ordinal } }))] };
    const { selections } = collectFlaGraphicSubtreeSelections({ definition: rest, frameOrdinal: 0, assets: input.assets });
    const parts = buildAdaptivePartsFromFlaGraphicSubtrees({
      project: input, definition: rest, frameOrdinal: 0, selections, characterName: '换姿',
    });
    const created = new CharacterService().createAdaptiveParts(input, {
      ...parts, name: '换姿', graphicActions: [{ name: '侧移', animationId: moving.id }],
    });
    const hero = created.characters.at(-1)!;
    if (hero.mode !== 'adaptive-parts') throw Error('Expected an assembled character');
    const firstAction = hero.actions![0]!;
    const secondAction = { ...firstAction, id: crypto.randomUUID(), name: '另一装配动作' };
    hero.actions!.push(secondAction);
    const faceId = hero.parts[0]!.partId;
    const mouthId = hero.parts[1]!.partId;
    const poseId = crypto.randomUUID();
    const closedId = crypto.randomUUID();
    hero.mouthPoseSet = {
      poses: [{ id: closedId, name: '闭', target: { kind: 'mouth', partId: mouthId },
        source: { kind: 'image', assetId: SHAPE_ASSET_ID } },
      { id: poseId, name: '开', target: { kind: 'mouth', partId: mouthId },
        source: { kind: 'image', assetId: BITMAP_ASSET_ID } }],
      driveMode: 'mouth-poses', restPoseId: closedId,
      analyzerMapping: { rest: closedId, open: poseId, closed: closedId, wide: poseId, round: poseId },
    };
    const expressionId = crypto.randomUUID();
    hero.expressions = [{ id: expressionId, name: '笑', assetId: IDS.assetChar }];
    hero.defaultExpressionId = expressionId;
    hero.faceBinding = { targetPartId: faceId, keepBase: true, replacePartIds: [hero.parts[3]!.partId],
      anchorRect: { x: 20, y: 15, width: 80, height: 90 },
      placement: { scale: 0.8, offsetX: 0, offsetY: 0, rotationDeg: 0, flipX: false } };
    const staged = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, hero.id, { x: 400, y: 200 }).project;
    const shot = staged.shots[0]!;
    shot.timelineEvents.push({ id: crypto.randomUUID(), type: 'character-action', layerId: shot.layers.at(-1)!.id,
      actionId: hero.actions![0]!.id, startMs: 200, endMs: 500 });
    shot.timelineEvents.push({ id: crypto.randomUUID(), type: 'mouth-cue', state: 'open',
      layerId: shot.layers.at(-1)!.id, startMs: 200, endMs: 200 });
    const sample = (t: number) => resolveLayerVisualParts(staged, shot,
      projectShotDialogueVisual(staged, shot, evaluateShotAtTime(shot, t, staged)).layers.at(-1)!, t);
    const first = sample(210), next = sample(250);
    for (const visual of [first, next]) {
      expect(visual.parts.flatMap(p => p.flaGraphic?.layers?.map(l => l.name) ?? [p.assetId]))
        .toEqual(['脸', IDS.assetChar, BITMAP_ASSET_ID, '帽檐']);
      expect(visual.parts[2]!.partId).toBe(shot.layers.at(-1)!.id + ':' + mouthId);
    }
    expect(next.parts[2]!.imageTransform!.tx - first.parts[2]!.imageTransform!.tx).toBeCloseTo(25);
    expect(next.parts[1]!.imageTransform!.tx - first.parts[1]!.imageTransform!.tx).toBeCloseTo(25);
    expect(first.activeFace?.currentExpressionId).toBe(expressionId);
    expect(first.parts[0]!.flaGraphic?.frameOrdinal).toBe(0);
    expect(next.parts[3]!.flaGraphic?.frameOrdinal).toBe(1);
    expect(first.resources.required.some(ref => ref.assetId === IDS.assetChar)).toBe(true);
    const service = new CharacterPartInstanceService();
    const target = { layerId: shot.layers.at(-1)!.id, shotId: shot.id, partId: mouthId };
    const adjustment = { offsetX: 3, offsetY: 1, rotationDeg: 0, scaleX: 1, scaleY: 1 };
    expect(() => service.setAdjustment(staged, { ...target, partId: faceId }, adjustment)).toThrow();
    const moved = service.setAdjustment(staged, target, adjustment);
    const atNext = (project: Project) => {
      const current = project.shots[0]!;
      return resolveLayerVisualParts(project, current,
        projectShotDialogueVisual(project, current, evaluateShotAtTime(current, 250, project)).layers.at(-1)!, 250);
    };
    // A saved profile must select the active action, not the first override.
    const calibratedActor = { ...hero, faceCalibration: { version: 1, poseOverrides: {
      [secondAction.name]: { offsetX: -6, offsetY: 0, scaleMultiplier: 1 },
      [firstAction.name]: { offsetX: 4, offsetY: 0, scaleMultiplier: 1 },
    } } };
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify({ ...staged,
      characters: staged.characters.map(c => c.id === hero.id ? calibratedActor : c) })));
    const calibratedPose = atNext(reopened);
    for (const i of [1, 2]) {
      expect(calibratedPose.parts[i]!.imageTransform!.tx - next.parts[i]!.imageTransform!.tx).toBeCloseTo(4);
    }
    const scaled = structuredClone(reopened);
    const saved = scaled.characters.find(c => c.id === hero.id)!;
    if (saved.mode !== 'adaptive-parts') throw Error('Expected assembled character');
    saved.faceCalibration!.poseOverrides![firstAction.name]!.scaleMultiplier = 2;
    const enlarged = atNext(scaled);
    expect(faceCenterFromAnchor(saved.faceBinding!.anchorRect).y).toBeCloseTo(15 + 59 * 80 / 132);
    for (const index of [1, 2]) {
      const before = calibratedPose.parts[index]!.imageTransform!;
      const after = enlarged.parts[index]!.imageTransform!;
      expect(after.d).toBeCloseTo(2 * before.d);
      // Both controls must scale around the same point after the native action projection.
      const other = 3 - index;
      expect(2 * before.ty - after.ty).toBeCloseTo(
        2 * calibratedPose.parts[other]!.imageTransform!.ty - enlarged.parts[other]!.imageTransform!.ty);
    }
    // A correction is tied to the chosen native exposure, not the shared face.
    const calibration = next.nativeFaceCalibrationTarget;
    expect(calibration).toMatchObject({ frameOrdinal: 1, targetPartId: faceId });
    const corrected = new CharacterService().setNativeFaceFrameOffset(staged, hero.id, hero.actions![0]!.id,
      { ...calibration!, offsetX: 0.125, offsetY: 0 });
    expect(corrected.shots).toEqual(staged.shots);
    expect(() => new CharacterService().setNativeFaceFrameOffset(staged, hero.id, firstAction.id,
      { ...calibration!, targetPath: ['obsolete'], offsetX: 0.125, offsetY: 0 })).toThrow();
    expect(new CharacterService().setNativeFaceFrameOffset(corrected, hero.id, firstAction.id,
      { ...calibration!, offsetX: 0.125, offsetY: 0 })).toBe(corrected);
    expect((corrected.characters.at(-1) as AdaptivePartsCharacter).faceBinding).toEqual(hero.faceBinding);
    expect(corrected.characters.at(-1)?.actions?.[1]).toEqual(secondAction);
    const correctedPose = atNext(corrected);
    expect(correctedPose.parts[0]).toEqual(next.parts[0]);
    expect(correctedPose.parts[3]).toEqual(next.parts[3]);
    expect(atNext(ProjectSchema.parse(JSON.parse(JSON.stringify(corrected)))).parts).toEqual(correctedPose.parts);
    expect(correctedPose.parts[1]!.imageTransform!.tx - next.parts[1]!.imageTransform!.tx).toBeCloseTo(10);
    expect(correctedPose.parts[2]!.imageTransform!.tx - next.parts[2]!.imageTransform!.tx).toBeCloseTo(10);
    const firstAfter = resolveLayerVisualParts(corrected, corrected.shots[0]!,
      projectShotDialogueVisual(corrected, corrected.shots[0]!, evaluateShotAtTime(corrected.shots[0]!, 210, corrected)).layers.at(-1)!, 210);
    expect(firstAfter.parts).toEqual(first.parts);
    const history = new EditorProjectStore();
    history.open('D:/Temp/Pose', staged);
    const edits = new CharacterStore(history, new CharacterService());
    const beforeEdit = history.getSnapshot()!;
    edits.setNativeFaceFrameOffset(hero.id, hero.actions![0]!.id,
      { ...calibration!, offsetX: 0.125, offsetY: 0 }, beforeEdit);
    expect(history.getSnapshot()!.project.characters).toEqual(corrected.characters);
    history.undo();
    expect(history.getSnapshot()!.project.characters).toEqual(staged.characters);
    history.redo();
    expect(history.getSnapshot()!.project.characters).toEqual(corrected.characters);
    // Exercise the real workbench with the same native actor, not a scripted side player.
    Object.defineProperty(window, 'pandaStage', { configurable: true, value: { assets: {
      readThumbnail: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'synthetic test' } }),
      readAssetUrl: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'synthetic test' } }),
    } } });
    editorProjectStore.open('D:/Temp/ActionPose', staged);
    characterAssemblySessionStore.beginAdaptiveParts(hero.id);
    characterAssemblySessionStore.setAssemblyContinuityOwner(hero.id);
    function Harness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      const session = useSyncExternalStore(characterAssemblySessionStore.subscribe, characterAssemblySessionStore.getSnapshot);
      return snapshot && session && isAdaptivePartsAssemblySnapshot(session)
        ? createElement(CharacterAssemblyWorkbench, { projectSnapshot: snapshot, session }) : null;
    }
    await act(async () => root.render(createElement(Harness)));
    const baseSnapshot = editorProjectStore.getSnapshot()!;
    const click = async (label: string, within: ParentNode = container) => {
      const button = [...within.querySelectorAll('button')].find(item => item.textContent === label || item.getAttribute('aria-label') === label);
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    };
    await click('动作');
    const actionButton = container.querySelector<HTMLButtonElement>('.character-action-item')!;
    await act(async () => actionButton.click());
    expect(container.querySelector('[data-testid="native-action-pose-preview"]')).not.toBeNull();
    await click('更换');
    expect(container.querySelector('[data-testid="native-action-pose-preview"]')).toBeNull();
    await click(rest.name, container.querySelector('.character-action-sources')!);
    await click('使用此动画');
    expect(container.querySelector('[data-testid="native-action-pose-preview"]')).toBeNull();
    expect(container.querySelector('[data-testid="animation-preview"]')?.getAttribute('data-animation-id')).toBe(rest.id);
    expect(editorProjectStore.getSnapshot()).toBe(baseSnapshot);
    await click('更换');
    await click(moving.name, container.querySelector('.character-action-sources')!);
    await click('使用此动画');
    const preview = container.querySelector<HTMLElement>('[data-testid="native-action-pose-preview"]')!;
    expect(preview).not.toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(baseSnapshot);
    await act(async () => {
      const selector = preview.querySelector<HTMLSelectElement>('select[aria-label="动作画格"]')!;
      selector.value = '1';
      selector.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="adaptive-parts-assembly-canvas"]')?.getAttribute('data-native-action-frame')).toBe('1');
    await click('向右微调', preview);
    await click('取消校准', preview);
    expect(editorProjectStore.getSnapshot()).toBe(baseSnapshot);
    await click('向右微调', preview);
    await click('调整前', preview);
    expect(editorProjectStore.getSnapshot()).toBe(baseSnapshot);
    await click('采纳此格', preview);
    const actual = editorProjectStore.getSnapshot()!;
    expect(actual.revision).toBe(baseSnapshot.revision + 1);
    const actualActor = actual.project.characters.at(-1) as AdaptivePartsCharacter;
    expect(actualActor.actions?.[0]).toMatchObject({ nativeFaceFrameOffsets: [
      { frameOrdinal: 1, targetPartId: faceId, offsetX: 0.01, offsetY: 0 },
    ] });
    expect(actualActor.faceBinding).toEqual(hero.faceBinding);
    expect(actual.project.shots).toEqual(staged.shots);
    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(staged.characters);
    await act(async () => { editorProjectStore.redo(); });
    expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(actual.project.characters);
    const adjusted = atNext(moved);
    expect(adjusted.parts[1]!.imageTransform).toEqual(next.parts[1]!.imageTransform);
    expect(adjusted.parts[2]!.imageTransform!.tx - next.parts[2]!.imageTransform!.tx).toBeCloseTo(3);
    expect(adjusted.parts[2]!.imageTransform!.ty - next.parts[2]!.imageTransform!.ty).toBeCloseTo(1);
    const hidden = atNext(service.setAppearance(moved, target, { visible: false }));
    expect(hidden.parts.flatMap(part => part.flaGraphic?.layers?.map(l => l.name) ?? [part.assetId]))
      .toEqual(['脸', IDS.assetChar, '帽檐']);

    // A lower brim leaves only the bottom half of the second face available.
    // Both controls follow the smaller rectangle, still behind the brim.
    const lowered = structuredClone(staged);
    const cover = (group: FlaGraphicStructureNode, contour: string) => {
      const leaf = group.type === 'group' && group.children[0];
      if (!leaf || leaf.type !== 'opaque') throw Error('Expected a native fill');
      leaf.coveragePathData = [contour];
    };
    for (const animation of lowered.animations) {
      if (!('structure' in animation) || !animation.structure) continue;
      for (const pose of animation.structure.frames) {
        cover(pose.layers[0]!.nodes[0]!, 'M 0 0 H 80 V 90 H 0 Z');
        const hat = pose.layers[2]!.nodes[0]!;
        const brim = hat.type === 'group' && hat.children[0];
        if (!brim || brim.type !== 'opaque') throw Error('Expected hat');
        brim.fallbackAssetId = BITMAP_ASSET_ID;
        if (pose.ordinal === 1) {
          cover(hat, 'M 0 5 H 80 V 50 H 0 Z');
          const hair = pose.layers[3]!;
          hair.nodes = [{ type: 'group', id: 'hair-group', groupId: 'hair', drawOrder: 0,
            localTransform: matrix(0, 0), children: hair.nodes }];
        }
      }
    }
    const fitted = atNext(lowered);
    expect(fitted.parts.flatMap(p => p.flaGraphic?.layers?.map(l => l.name) ?? [p.assetId]))
      .toEqual(['脸', IDS.assetChar, BITMAP_ASSET_ID, '帽檐']);
    for (const index of [1, 2]) {
      const before = next.parts[index]!.imageTransform!;
      const after = fitted.parts[index]!.imageTransform!;
      expect(after.a).toBeCloseTo(before.a / 2);
      expect(after.d).toBeCloseTo(before.d / 2);
      expect(after.ty).toBeGreaterThan(before.ty);
    }
  });

  it.each(['structured', 'playback-only first', 'playback-only last'])(
    'retains native actions at original frame times with a %s occurrence', async (order) => {
    const { project, definition } = makeRichGraphicProject([
      makeSubtreeGroupNode('head', '头', 0, 0, 0),
      makeSubtreeGroupNode('body', '衣服', 1, 0, 10),
    ]);
    const secondId = crypto.randomUUID();
    const frame = definition.frames[0]!;
    const second = FlaGraphicDefinitionSchema.parse({
      ...definition, id: secondId, name: '走路', durationMs: frame.durationMs * 2,
      source: { ...definition.source, endFrameIndex: 1, sourceLibraryItemName: 'Lib/Walk', canvas: { width: 400, height: 450 } },
      frames: [0, 1].map(ordinal => ({
        ...frame, ordinal, sourceFrameIndex: ordinal, startMs: frame.durationMs * ordinal, assetId: crypto.randomUUID(),
      })),
      structure: order !== 'structured' ? undefined : { ...definition.structure, frames: [
        definition.structure!.frames[0],
        { ordinal: 1, layers: [{ name: 'main', nodes: [makeSubtreeGroupNode('head-1', '头', 0, 35, 0)] }] },
      ] },
    });
    const store = new EditorProjectStore();
    store.open('D:/Temp/Batch', project);
    const commitGraphicInstance = vi.fn(async (request: FlaGraphicInstanceCommitRequest): Promise<FlaGraphicInstanceCommitResponse> => {
      const current = store.getSnapshot()!;
      const owner = project.assets.find(asset => asset.id === FRAME0_ASSET_ID)!;
      return {
        ok: true, status: 'completed', requestId: request.requestId,
        projectRoot: current.projectRoot, projectId: project.id, openInstanceId: store.getProjectInstanceId()!,
        baseRevision: current.revision, savedRevision: current.revision + 1, projectChanged: true,
        project: {
          ...project, animations: [...project.animations, second],
          assets: [...project.assets, ...second.frames.map(({ assetId, ordinal }) => ({
            ...owner, id: assetId!, relativePath: `assets/walk-${ordinal}.svg`,
            flaGraphicFrame: { definitionId: secondId, ordinal },
          }))],
        },
        animationId: secondId, layerId: null,
      };
    });
    const preview = makeGraphicPreview(crypto.randomUUID());
    const unitId = preview.partPreviews[0]!.unitId;
    const actionUnits = [
      { unitId, name: '动作', reusedAnimationId: GRAPHIC_ID },
      { unitId: 'part-002-graphic0002', name: '动作' },
    ];
    const walkIndex = order === 'playback-only first' ? 0 : 1;
    if (!walkIndex) actionUnits.reverse();
    const result = await createAdaptiveCharacterFromFlaGraphic({
      preview, unitId, reusedAnimationId: GRAPHIC_ID, actionUnits,
      api: { commitGraphicInstance }, store, characters: new CharacterStore(store, new CharacterService()),
    });
    expect(result).toMatchObject({ ok: true, animationId: GRAPHIC_ID, partCount: 2 });
    if (order !== 'structured' && result.ok) {
      expect(result.warnings.join('')).toContain(`「${walkIndex ? '动作 (2)' : '动作'}」可播放，不能拆件编辑`);
    }
    expect(commitGraphicInstance).toHaveBeenCalledTimes(1);
    const updated = store.getSnapshot()!.project;
    const actor = updated.characters.at(-1)!;
    expect(actor.actions).toMatchObject([
      { animationId: walkIndex ? GRAPHIC_ID : secondId, name: '动作' },
      { animationId: walkIndex ? secondId : GRAPHIC_ID, name: '动作 (2)' },
    ]);
    const staged = new LayerService().createFromAdaptiveCharacter(updated, IDS.shot, actor.id, { x: 400, y: 200 }).project;
    const shot = staged.shots[0]!;
    shot.timelineEvents.push({
      id: crypto.randomUUID(), type: 'character-action', layerId: shot.layers.at(-1)!.id,
      actionId: actor.actions![walkIndex]!.id, startMs: 200, endMs: 500,
    });
    const sample = (timeMs: number) => resolveLayerVisualParts(
      staged, shot, evaluateShotAtTime(shot, timeMs, staged).layers.at(-1)!,
    );
    const rest = sample(0);
    expect(rest.parts).toHaveLength(2);
    const action = sample(240);
    // The native canvas uses its center, while assembly parts use their top-left.
    expect(action.ownerTransform.x - second.source.canvas.width / 2)
      .toBeCloseTo(rest.ownerTransform.x + rest.parts[0]!.imageTransform!.tx);
    expect(action.ownerTransform.y + second.source.canvas.height / 2)
      .toBeCloseTo(rest.ownerTransform.y + rest.parts[0]!.imageTransform!.ty + definition.source.canvas.height);
    expect(sample(240).parts).toHaveLength(1);
    expect(sample(240).flaGraphic?.frameOrdinal).toBe(0);
    expect(sample(245).flaGraphic?.frameOrdinal).toBe(1);
  });

  it.each([false, true])('preserves the no-structure notice when no pose can be assembled (batch=%s)', async batch => {
    const { project, definition } = makeRichGraphicProject([]);
    const store = new EditorProjectStore();
    store.open('D:/Temp/NoStructure', { ...project, animations: [{ ...definition, structure: undefined }] });
    const preview = makeGraphicPreview(crypto.randomUUID());
    const unitId = preview.partPreviews[0]!.unitId;
    const commitGraphicInstance = vi.fn();
    const result = await createAdaptiveCharacterFromFlaGraphic({
      preview, unitId, reusedAnimationId: GRAPHIC_ID,
      actionUnits: batch ? [unitId, 'part-002-graphic0002'].map(id => ({
        unitId: id, name: id, reusedAnimationId: GRAPHIC_ID,
      })) : undefined,
      api: { commitGraphicInstance }, store, characters: new CharacterStore(store, new CharacterService()),
    });
    expect(result).toMatchObject({
      ok: false, kind: 'no-multipart-candidates', message: expect.stringContaining('缺少可用于自动拆件的结构信息'),
    });
    expect(commitGraphicInstance).not.toHaveBeenCalled();
    expect(store.getSnapshot()!.project.characters).toHaveLength(project.characters.length);
  });

  it('never treats a FULL_FRAME_REQUIRED refusal as a saved playable occurrence', async () => {
    const { project } = makeRichGraphicProject([
      makeSubtreeGroupNode('head', '头', 0, 0, 0), makeSubtreeGroupNode('body', '身体', 1, 0, 10),
    ]);
    const store = new EditorProjectStore();
    store.open('D:/Temp/Prompt', project);
    const preview = makeGraphicPreview(crypto.randomUUID());
    const unitId = preview.partPreviews[0]!.unitId;
    const commitGraphicInstance = vi.fn().mockResolvedValue({
      ok: false, error: { code: 'FULL_FRAME_REQUIRED', message: '需要整帧确认' },
    });
    const result = await createAdaptiveCharacterFromFlaGraphic({
      preview, unitId, actionUnits: [
        { unitId, name: '站', reusedAnimationId: GRAPHIC_ID }, { unitId: 'part-002-graphic0002', name: '坐' },
      ],
      api: { commitGraphicInstance }, store, characters: new CharacterStore(store, new CharacterService()),
    });
    expect(result).toMatchObject({ ok: false, code: 'FULL_FRAME_REQUIRED' });
    expect(commitGraphicInstance).toHaveBeenCalledTimes(1);
    expect(commitGraphicInstance.mock.calls[0]![0].acceptFullFrame).toBeUndefined();
    expect(store.getSnapshot()!.project.characters).toHaveLength(project.characters.length);
  });

  it('commits Definition without shotId, survives character creation failure, and reuses Definition on retry', async () => {
    const store = new EditorProjectStore();
    const baseProject = buildProject();
    store.open('D:\\Temp\\TestProject', baseProject);
    const characters = new CharacterStore(store, new CharacterService());
    const nodes = Array.from({ length: 12 }, (_, index) =>
      makeSubtreeGroupNode(`part-${index}`, `部件-${index + 1}`, index, index * 10, 0),
    );
    const { project: withGraphicProject } = makeRichGraphicProject(nodes);
    const committedProject: Project = {
      ...baseProject,
      assets: withGraphicProject.assets,
      animations: withGraphicProject.animations,
    };

    const commitGraphicInstance = vi.fn<
      (request: FlaGraphicInstanceCommitRequest) => Promise<FlaGraphicInstanceCommitResponse>
    >(async () => {
      const current = store.getSnapshot()!;
      const alreadyExists = current.project.animations.some((a) => a.id === GRAPHIC_ID);
      return {
        ok: true,
        status: 'completed',
        requestId: '00000000-0000-4000-8000-000000000201',
        projectRoot: current.projectRoot,
        projectId: current.project.id,
        openInstanceId: store.getProjectInstanceId()!,
        baseRevision: current.revision,
        savedRevision: alreadyExists ? current.revision : current.revision + 1,
        projectChanged: !alreadyExists,
        project: committedProject,
        animationId: GRAPHIC_ID,
        layerId: null,
      };
    });

    const spyCreateAdaptive = vi.spyOn(characters, 'createAdaptiveParts')
      .mockImplementationOnce(() => {
        throw new Error('模拟角色写入失败');
      });

    const sessionId = '00000000-0000-4000-8000-000000000301';
    const preview = makeGraphicPreview(sessionId);

    const firstAttempt = await createAdaptiveCharacterFromFlaGraphic({
      preview,
      unitId: 'part-001-graphic0001',
      characterName: '英雄角色',
      api: { commitGraphicInstance },
      store,
      characters,
    });

    expect(firstAttempt.ok).toBe(false);
    if (firstAttempt.ok) throw new Error('expected failure on first attempt');
    expect(firstAttempt.kind).toBe('character-create-failed');
    expect(firstAttempt.animationId).toBe(GRAPHIC_ID);
    expect(commitGraphicInstance).toHaveBeenCalledTimes(1);
    expect(commitGraphicInstance.mock.calls[0]?.[0]).not.toHaveProperty('shotId');
    // Definition persisted cleanly; no duplicate character created and no shot layers added.
    expect(store.getSnapshot()!.project.animations.filter((a) => a.id === GRAPHIC_ID)).toHaveLength(1);
    expect(store.getSnapshot()!.project.characters).toHaveLength(baseProject.characters.length);
    expect(store.getSnapshot()!.project.shots[0]!.layers).toHaveLength(baseProject.shots[0]!.layers.length);

    spyCreateAdaptive.mockRestore();

    const retryAttempt = await createAdaptiveCharacterFromFlaGraphic({
      preview,
      unitId: 'part-001-graphic0001',
      characterName: '英雄角色',
      reusedAnimationId: firstAttempt.animationId,
      api: { commitGraphicInstance },
      store,
      characters,
    });

    expect(retryAttempt.ok).toBe(true);
    if (!retryAttempt.ok) throw new Error('expected retry to succeed');
    expect(retryAttempt.partCount).toBe(12);
    // Definition was reused directly without re-committing source files!
    expect(commitGraphicInstance).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()!.project.animations.filter((a) => a.id === GRAPHIC_ID)).toHaveLength(1);
    const createdChar = store.getSnapshot()!.project.characters.find(
      (c) => c.id === retryAttempt.characterId,
    ) as AdaptivePartsCharacter;
    expect(createdChar.mode).toBe('adaptive-parts');
    expect(createdChar.parts).toHaveLength(12);
    expect(createdChar.parts.every((p) => p.visualSource?.kind === 'fla-graphic')).toBe(true);
  });

  it.each([
    { partCount: 11, deferred: false }, { partCount: 27, deferred: false }, { partCount: 11, deferred: true },
  ])('creates $partCount editable parts from the role picker (deferred $deferred) and opens assembly', async ({ partCount, deferred }) => {
    const baseProject = buildProject();
    editorProjectStore.open('D:\\Temp\\FlowProject', baseProject);
    const sessionId = '00000000-0000-4000-8000-000000000401';
    const preview = makeGraphicPreview(sessionId);
    const partPreview = vi.fn(async (request: { deferMultiple?: true; generation: number; requestId: string }) =>
      deferred && request.deferMultiple ? {
        ok: true, status: 'CHOICES_READY', capability: 'GRAPHIC_CHOICES', sessionId,
        generation: request.generation, requestId: request.requestId,
        choices: [
          { unitId: 'part-002-graphic0002', sourceSymbolId: 'Lib/Other', sourceDefinitionFrameCount: 2 },
          { unitId: 'part-001-graphic0001', sourceSymbolId: 'Lib/HeroRig', sourceDefinitionFrameCount: 1 },
        ],
      } : { ...preview, generation: request.generation, requestId: request.requestId });
    const nodes = Array.from({ length: partCount }, (_, index) =>
      makeSubtreeGroupNode(`part-${index}`, `部件-${index + 1}`, index, (index % 12) * 20, Math.floor(index / 12) * 30),
    );
    const { project: withGraphicProject } = makeRichGraphicProject(nodes);

    const catalogResponse: FlaRenderableTargetCatalogResponse = {
      ok: true,
      sessionId,
      omittedCandidateCount: 0,
      summary: 'ok',
      entries: [
        {
          target: {
            renderTargetId: 'fla-render-target-scene000001',
            kind: 'scene',
            userLabel: '主场景 · 第 1 帧',
            sourceTimelineIndex: 0,
            frameCount: 1,
            selectedFrameIndex: 0,
            compatibility: ['degraded'],
          },
          catalogRole: 'scene',
          previewSupported: true,
          isBlank: false,
        },
      ],
    };

    const inspectionResponse: FlaInspectionResponse = {
      ok: true,
      sessionId,
      ir: {
        source: {
          format: 'fla',
          basename: 'hero.fla',
          byteLength: 100,
          sha256: SHA_A,
          parser: {
            package: FLA_PARSER_PACKAGE,
            entrypoint: FLA_PARSER_ENTRYPOINT,
            commit: FLA_PARSER_COMMIT,
          },
        },
        document: {
          width: 400,
          height: 400,
          frameRate: 24,
          backgroundColor: '#FFFFFF',
        },
        media: [],
        timelines: [],
        compatibility: [],
        summary: {
          placedInstanceCount: 1,
          libraryOnlyMediaCount: 0,
        },
      },
      diagnostics: [],
    };

    const commitGraphicInstance = vi.fn(async (): Promise<FlaGraphicInstanceCommitResponse> => {
      const snap = editorProjectStore.getSnapshot()!;
      return {
        ok: true,
        status: 'completed',
        requestId: '00000000-0000-4000-8000-000000000403',
        projectRoot: snap.projectRoot,
        projectId: snap.project.id,
        openInstanceId: editorProjectStore.getProjectInstanceId()!,
        baseRevision: snap.revision,
        savedRevision: snap.revision + 1,
        projectChanged: true,
        project: {
          ...snap.project,
          assets: withGraphicProject.assets,
          animations: withGraphicProject.animations,
        },
        animationId: GRAPHIC_ID,
        layerId: null,
      };
    });

    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        fla: {
          chooseAndInspect: vi.fn(),
          onInspectionStarted: vi.fn(() => () => undefined),
          cancel: vi.fn(async () => undefined),
          staticSnapshotCatalog: vi.fn(async () => catalogResponse),
          staticSnapshotCancel: vi.fn(async () => ({ accepted: true })),
          partPreview,
          partPreviewCancel: vi.fn(async () => ({ accepted: true })),
          commitGraphicInstance,
        },
      },
    });

    const attempt: FlaCharacterImportAttempt = {
      lifecycle: { cancel: vi.fn(async () => undefined) } as unknown as FlaCharacterImportAttempt['lifecycle'],
      operation: {
        requestId: '00000000-0000-4000-8000-000000000404',
        inspectionStarted: Promise.resolve(),
        response: Promise.resolve(inspectionResponse),
      },
    };

    const openedCharacters: string[] = [];
    const onClose = vi.fn();

    let inspectionResult = attempt.operation.response;
    const showPicker = async () => act(async () => {
      root.render(
        createElement(FlaCharacterImportFlow, {
          snapshot: editorProjectStore.getSnapshot(),
          attempt: { ...attempt, operation: { ...attempt.operation, response: inspectionResult } },
          onCreateCharacter: vi.fn(),
          onCreateCharacterFromGraphic: (input) =>
            createAdaptiveCharacterFromFlaGraphic({
              ...input,
              api: { commitGraphicInstance },
              store: editorProjectStore,
              characters: characterStore,
            }),
          onQueryCharacterCreateStatus: vi.fn(),
          onCreatedCharacter: (characterId) => {
            openedCharacters.push(characterId);
            return true;
          },
          onClose,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    await showPicker();
    if (deferred) {
      const options = document.querySelectorAll<HTMLButtonElement>('[data-candidate-mode="graphic"]');
      expect(options).toHaveLength(2);
      expect(options[1]!.textContent).toContain('HeroRig');
      expect(document.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-create"]')!.disabled).toBe(true);
      expect(commitGraphicInstance).not.toHaveBeenCalled();
      await act(async () => options[1]!.click());
      expect(partPreview.mock.calls.map(([input]) => input.deferMultiple)).toEqual([true, undefined]);
    }
    const createButton = document.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-create"]');
    expect(createButton).not.toBeNull();
    expect(createButton!.disabled).toBe(false);
    expect(document.querySelector('[data-testid="fla-character-import-graphic-badge"]')?.textContent)
      .toContain('Graphic 元件');

    await act(async () => {
      createButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(openedCharacters).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    const createdChar = editorProjectStore.getSnapshot()!.project.characters.find(
      (c) => c.id === openedCharacters[0],
    ) as AdaptivePartsCharacter;
    expect(createdChar.name).toBe('HeroRig');
    expect(createdChar.parts).toHaveLength(partCount);
    expect(createdChar.parts.every((p) => p.visualSource?.kind === 'fla-graphic')).toBe(true);
    expect(IDS.shot).toBeDefined();

    // Re-opening an unchanged symbol should offer the edited actor, even after a rename.
    await act(async () => root.render(null));
    const saved = editorProjectStore.getSnapshot()!.project;
    const edited = {
      ...createdChar, name: '修过的角色',
      parts: createdChar.parts.map((part, index) => index ? part : {
        ...part, staticAdjustment: { offsetX: 6, offsetY: 0, scale: 1, rotationDeg: 0 },
      }),
    };
    const keep = saved.characters.filter(c => c.id !== createdChar.id);
    const reopen = async (actors: AdaptivePartsCharacter[]) => {
      const originalVoice = saved.voiceProfiles.find(profile => profile.id === edited.defaultVoiceProfileId)!;
      const extraVoices = actors.slice(1).map(actor => ({
        ...originalVoice, id: actor.defaultVoiceProfileId, characterId: actor.id,
      }));
      editorProjectStore.open('D:\\Temp\\FlowProject', {
        ...saved, characters: [...keep, ...actors], voiceProfiles: [...saved.voiceProfiles, ...extraVoices],
      });
      await showPicker();
      if (deferred) await act(async () => document.querySelectorAll<HTMLButtonElement>('[data-candidate-mode="graphic"]')[1]!.click());
    };
    await reopen([edited]);
    const choice = () => document.querySelector<HTMLSelectElement>('select[aria-label="已导入角色"]');
    const action = () => document.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-create"]')!;
    expect(choice()?.value).toBe(edited.id);
    expect(choice()?.textContent).toContain(edited.name);
    expect(action().textContent).toContain('装到新出场');
    await act(async () => {
      choice()!.value = '';
      choice()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(action().textContent).toContain('创建角色');
    expect(commitGraphicInstance).toHaveBeenCalledTimes(1);
    expect(editorProjectStore.getSnapshot()!.project.characters).toEqual([...keep, edited]);

    if (!deferred) return;
    await act(async () => root.render(null));
    await reopen([edited, { ...edited, id: crypto.randomUUID(), defaultVoiceProfileId: crypto.randomUUID(), name: '另一个版本' }]);
    expect(choice()?.value).toBe('');
    expect(choice()?.options.length).toBe(3);
    await act(async () => root.render(null));
    inspectionResult = Promise.resolve({
      ...inspectionResponse,
      ir: { ...inspectionResponse.ir, source: { ...inspectionResponse.ir.source, sha256: SHA_B } },
    });
    await reopen([edited]);
    expect(choice()).toBeNull();
    expect(action().textContent).toContain('创建角色');
  });

  it('keeps legacy PNG character import path working when no Graphic instances exist (#1203 V1-A non-regression)', async () => {
    const baseProject = buildProject();
    editorProjectStore.open('D:\\Temp\\LegacyPngProject', baseProject);
    const sessionId = '00000000-0000-4000-8000-000000000501';
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const wholeImageFallback: FlaPartPreviewResponse = {
      ok: true,
      status: 'PREVIEW_READY',
      capability: 'WHOLE_IMAGE_ONLY',
      reason: 'No importable source-addressed Graphic instance was found.',
      requestId: '00000000-0000-4000-8000-000000000502',
      sessionId,
      generation: 1,
      planId: '00000000-0000-4000-8000-000000000503',
      poseIdentity: SHA_A,
      target: {
        renderTargetId: 'fla-render-target-scene000001',
        userLabel: '主场景 · 第 1 帧',
        frameCount: 1,
        selectedFrameIndex: 0,
      },
      stage: { width: 400, height: 400, pixelCount: 160000 },
      nativePreview: {
        width: 400,
        height: 400,
        pixelCount: 160000,
        sha256: SHA_A,
        byteLength: pngBytes.byteLength,
        bytes: pngBytes,
      },
      partPreviews: [],
      reassembledPreview: null,
      metrics: {
        preparedSourceCacheHit: false,
        sourcePreparationCountForRequest: 1,
        displayListResolveCount: 1,
        rasterCount: 1,
        unitCount: 0,
        totalPngBytes: 4,
        elapsedMs: 1,
      },
    };
    const editablePngPreview: FlaPartPreviewResponse = {
      ok: true,
      status: 'PREVIEW_READY',
      capability: 'EDITABLE_PARTS_READY',
      requestId: '00000000-0000-4000-8000-000000000504',
      sessionId,
      generation: 2,
      planId: '00000000-0000-4000-8000-000000000505',
      poseIdentity: SHA_B,
      target: {
        renderTargetId: 'fla-render-target-scene000001',
        userLabel: '主场景 · 第 1 帧',
        frameCount: 1,
        selectedFrameIndex: 0,
      },
      stage: { width: 400, height: 400, pixelCount: 160000 },
      nativePreview: {
        width: 400,
        height: 400,
        pixelCount: 160000,
        sha256: SHA_A,
        byteLength: pngBytes.byteLength,
        bytes: pngBytes,
      },
      partPreviews: [
        {
          unitId: 'part-001-shape01',
          occurrenceId: 'occ-11111111111111111111111111111111',
          sourceKind: 'shape-occurrence',
          sourceSymbolId: null,
          sourceAddress: 'scene/0/0',
          adapterIdentity: null,
          sourceDefinitionFrameCount: null,
          layerName: 'Layer 1',
          drawOrder: 0,
          image: {
            width: 400,
            height: 400,
            pixelCount: 160000,
            sha256: SHA_B,
            byteLength: pngBytes.byteLength,
            bytes: pngBytes,
          },
        },
        {
          unitId: 'part-002-shape02',
          occurrenceId: 'occ-22222222222222222222222222222222',
          sourceKind: 'shape-occurrence',
          sourceSymbolId: null,
          sourceAddress: 'scene/0/1',
          adapterIdentity: null,
          sourceDefinitionFrameCount: null,
          layerName: 'Layer 1',
          drawOrder: 1,
          image: {
            width: 400,
            height: 400,
            pixelCount: 160000,
            sha256: SHA_C,
            byteLength: pngBytes.byteLength,
            bytes: pngBytes,
          },
        },
      ],
      reassembledPreview: {
        width: 400,
        height: 400,
        pixelCount: 160000,
        sha256: SHA_A,
        byteLength: pngBytes.byteLength,
        bytes: pngBytes,
      },
      metrics: {
        preparedSourceCacheHit: false,
        sourcePreparationCountForRequest: 0,
        displayListResolveCount: 3,
        rasterCount: 4,
        unitCount: 2,
        totalPngBytes: 16,
        elapsedMs: 1,
      },
    };
    const catalogResponse: FlaRenderableTargetCatalogResponse = {
      ok: true,
      sessionId,
      omittedCandidateCount: 0,
      summary: 'ok',
      entries: [
        {
          target: {
            renderTargetId: 'fla-render-target-scene000001',
            kind: 'scene',
            userLabel: '主场景 · 第 1 帧',
            sourceTimelineIndex: 0,
            frameCount: 1,
            selectedFrameIndex: 0,
            compatibility: ['degraded'],
          },
          catalogRole: 'scene',
          previewSupported: true,
          isBlank: false,
        },
      ],
    };
    const inspectionResponse: FlaInspectionResponse = {
      ok: true,
      sessionId,
      ir: {
        source: {
          format: 'fla',
          basename: 'legacy-png.fla',
          byteLength: 100,
          sha256: SHA_A,
          parser: {
            package: FLA_PARSER_PACKAGE,
            entrypoint: FLA_PARSER_ENTRYPOINT,
            commit: FLA_PARSER_COMMIT,
          },
        },
        document: { width: 400, height: 400, frameRate: 24, backgroundColor: '#FFFFFF' },
        media: [],
        timelines: [],
        compatibility: [],
        summary: { placedInstanceCount: 2, libraryOnlyMediaCount: 0 },
      },
      diagnostics: [],
    };
    const partPreviewMock = vi.fn(async (req: { purpose?: string }) =>
      req.purpose === 'graphic-instance' ? wholeImageFallback : editablePngPreview,
    );
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        fla: {
          chooseAndInspect: vi.fn(),
          onInspectionStarted: vi.fn(() => () => undefined),
          cancel: vi.fn(async () => undefined),
          staticSnapshotCatalog: vi.fn(async () => catalogResponse),
          staticSnapshotCancel: vi.fn(async () => ({ accepted: true })),
          partPreview: partPreviewMock,
          partPreviewCancel: vi.fn(async () => ({ accepted: true })),
        },
      },
    });
    const attempt: FlaCharacterImportAttempt = {
      lifecycle: { cancel: vi.fn(async () => undefined) } as unknown as FlaCharacterImportAttempt['lifecycle'],
      operation: {
        requestId: '00000000-0000-4000-8000-000000000506',
        inspectionStarted: Promise.resolve(),
        response: Promise.resolve(inspectionResponse),
      },
    };
    const onCreateCharacter = vi.fn(async () => ({
      operationId: 'op-1',
      projectRoot: 'D:\\Temp\\LegacyPngProject',
      projectId: baseProject.id,
      openInstanceId: editorProjectStore.getProjectInstanceId()!,
      baseRevision: 0,
      savedRevision: 1,
      characterId: 'legacy-char-1',
      voiceProfileId: 'vp-1',
      identity: {
        planId: editablePngPreview.planId,
        sessionId,
        requestId: '00000000-0000-4000-8000-000000000504',
        generation: 2,
        rawSourceSha256: SHA_A,
        normalizedSourceSha256: SHA_A,
        poseIdentity: editablePngPreview.poseIdentity,
        target: {
          renderTargetId: 'fla-render-target-scene000001',
          kind: 'scene' as const,
          sceneIndex: 0,
          sourceLibraryItemName: null,
          selectedFrameIndex: 0,
        },
      },
      assets: [],
      createdAssetCount: 0,
      reusedAssetCount: 0,
    }));

    await act(async () => {
      root.render(
        createElement(FlaCharacterImportFlow, {
          snapshot: editorProjectStore.getSnapshot(),
          attempt,
          onCreateCharacter,
          onCreateCharacterFromGraphic: vi.fn(),
          onQueryCharacterCreateStatus: vi.fn(),
          onCreatedCharacter: () => true,
          onClose: vi.fn(),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(document.querySelector('[data-testid="fla-character-import-graphic-badge"]')).toBeNull();
    expect(document.querySelector('[data-testid="fla-character-import-parts-toggle"]')?.textContent)
      .toContain('零件 2');
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-create"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onCreateCharacter).toHaveBeenCalledTimes(1);
  });

  it('formats skipped-only, warnings-only, merged+deduped, and clean summaries (#1206)', () => {
    expect(formatFlaGraphicSkippedSummary(4, [], [])).toBeUndefined();
    expect(
      formatFlaGraphicSkippedSummary(4, [
        { nodePath: ['bad'], label: '滤镜', reason: '滤镜节点暂不支持独立拆分' },
      ]),
    ).toBe('已创建 4 个可编辑零件，已跳过 1 个不支持独立提取的节点（滤镜节点暂不支持独立拆分）');

    expect(
      formatFlaGraphicSkippedSummary(
        2,
        [],
        ['包含不支持独立提取的子节点，创建零件时会跳过这些子节点。'],
      ),
    ).toBe(
      '角色已创建（2 个可编辑零件），部分内容存在限制或已跳过：包含不支持独立提取的子节点，创建零件时会跳过这些子节点。',
    );

    expect(
      formatFlaGraphicSkippedSummary(
        3,
        [{ nodePath: ['bad'], label: '滤镜', reason: '原因 A' }],
        ['原因 A', '原因 B', '原因 B'],
      ),
    ).toBe('角色已创建（3 个可编辑零件），已跳过 1 个不支持独立提取的节点（原因 A；原因 B）');
  });

  it('surfaces mixed-Group descendant warnings identically across both 主入口 and 快捷入口 (#1206)', async () => {
    const mixedNodes: FlaGraphicStructureNode[] = [
      {
        id: 'mixed-group',
        type: 'group',
        groupId: '混合部位',
        drawOrder: 0,
        localTransform: matrix(10, 10),
        children: [
          {
            id: 'mixed-valid-shape',
            type: 'opaque',
            opaqueKind: 'shape',
            drawOrder: 0,
            localTransform: matrix(0, 0),
            fallbackScope: 'subtree',
            fallbackAssetId: SHAPE_ASSET_ID,
            fallbackViewBox: { x: 0, y: 0, width: 80, height: 90 },
          },
          {
            id: 'mixed-unrenderable-child',
            type: 'opaque',
            opaqueKind: 'filter',
            drawOrder: 1,
            localTransform: matrix(0, 0),
            reason: '滤镜节点暂不支持独立拆分',
          },
        ],
      },
      makeSubtreeGroupNode('clean-group', '完整部位', 1, 100, 20),
    ];

    const { project: withMixedGraphic } = makeRichGraphicProject(mixedNodes);
    const mixedCollection = collectFlaGraphicSubtreeSelections({
      definition: withMixedGraphic.animations[0] as FlaGraphicDefinition,
      frameOrdinal: 0,
      assets: withMixedGraphic.assets,
    });
    expect(mixedCollection.selections).toHaveLength(2);
    expect(mixedCollection.skipped).toEqual([]);
    expect(mixedCollection.warnings).toEqual([
      '包含不支持独立提取的子节点，创建零件时会跳过这些子节点。',
    ]);

    // 1) 主入口「导入角色」: FlaCharacterImportFlow -> CharacterManager.character-manager-status
    const baseProject = buildProject();
    editorProjectStore.open('D:\\Temp\\MixedGroupEntry1', baseProject);
    const sessionId1 = '00000000-0000-4000-8000-000000000601';
    const preview1 = makeGraphicPreview(sessionId1);
    const catalogResponse1: FlaRenderableTargetCatalogResponse = {
      ok: true,
      sessionId: sessionId1,
      omittedCandidateCount: 0,
      summary: 'ok',
      entries: [
        {
          target: {
            renderTargetId: 'fla-render-target-scene000001',
            kind: 'scene',
            userLabel: '主场景 · 第 1 帧',
            sourceTimelineIndex: 0,
            frameCount: 1,
            selectedFrameIndex: 0,
            compatibility: ['degraded'],
          },
          catalogRole: 'scene',
          previewSupported: true,
          isBlank: false,
        },
      ],
    };
    const inspectionResponse1: FlaInspectionResponse = {
      ok: true,
      sessionId: sessionId1,
      ir: {
        source: {
          format: 'fla',
          basename: 'mixed-group.fla',
          byteLength: 100,
          sha256: SHA_A,
          parser: {
            package: FLA_PARSER_PACKAGE,
            entrypoint: FLA_PARSER_ENTRYPOINT,
            commit: FLA_PARSER_COMMIT,
          },
        },
        document: { width: 400, height: 400, frameRate: 24, backgroundColor: '#FFFFFF' },
        media: [],
        timelines: [],
        compatibility: [],
        summary: { placedInstanceCount: 1, libraryOnlyMediaCount: 0 },
      },
      diagnostics: [],
    };
    const commitGraphicInstance = vi.fn(async (): Promise<FlaGraphicInstanceCommitResponse> => {
      const snap = editorProjectStore.getSnapshot()!;
      return {
        ok: true,
        status: 'completed',
        requestId: '00000000-0000-4000-8000-000000000602',
        projectRoot: snap.projectRoot,
        projectId: snap.project.id,
        openInstanceId: editorProjectStore.getProjectInstanceId()!,
        baseRevision: snap.revision,
        savedRevision: snap.revision + 1,
        projectChanged: true,
        project: {
          ...snap.project,
          assets: withMixedGraphic.assets,
          animations: withMixedGraphic.animations,
        },
        animationId: GRAPHIC_ID,
        layerId: null,
      };
    });

    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        assets: {
          readThumbnail: vi.fn(async () => ({
            ok: false,
            error: { code: 'NOT_FOUND', message: 'not mocked' },
          })),
        },
        fla: {
          chooseAndInspect: vi.fn(),
          onInspectionStarted: vi.fn(() => () => undefined),
          cancel: vi.fn(async () => undefined),
          staticSnapshotCatalog: vi.fn(async () => catalogResponse1),
          staticSnapshotCancel: vi.fn(async () => ({ accepted: true })),
          partPreview: vi.fn(async () => preview1),
          partPreviewCancel: vi.fn(async () => ({ accepted: true })),
          commitGraphicInstance,
        },
      },
    });
    const attempt1: FlaCharacterImportAttempt = {
      lifecycle: { cancel: vi.fn(async () => undefined) } as unknown as FlaCharacterImportAttempt['lifecycle'],
      operation: {
        requestId: '00000000-0000-4000-8000-000000000603',
        inspectionStarted: Promise.resolve(),
        response: Promise.resolve(inspectionResponse1),
      },
    };

    function CharacterManagerHost() {
      const snap = useSyncExternalStore(
        editorProjectStore.subscribe,
        editorProjectStore.getSnapshot,
        editorProjectStore.getSnapshot,
      );
      return createElement(CharacterManager, {
        snapshot: snap,
        view: 'list',
        flaCharacterImportAttempt: attempt1,
        onCreateFlaCharacter: vi.fn(),
        onCreateCharacterFromGraphic: (input) =>
          createAdaptiveCharacterFromFlaGraphic({
            ...input,
            api: { commitGraphicInstance },
            store: editorProjectStore,
            characters: characterStore,
          }),
        onQueryFlaCharacterCreateStatus: vi.fn(),
      });
    }

    await act(async () => {
      root.render(createElement(CharacterManagerHost));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="fla-character-import-create"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const expectedNotice =
      '角色已创建（2 个可编辑零件），部分内容存在限制或已跳过：包含不支持独立提取的子节点，创建零件时会跳过这些子节点。';
    const entry1Statuses = container.querySelectorAll('.character-manager-status');
    expect(entry1Statuses).toHaveLength(1);
    expect(entry1Statuses[0]?.textContent).toBe(expectedNotice);
    expect(characterAssemblySessionStore.getSnapshot()?.kind).toBe('adaptive-parts');

    // 2) 快捷入口「导入 FLA → 创建为角色」: FlaGraphicInstanceWorkbench -> CharacterManager
    characterAssemblySessionStore.getActiveSessionHandle()?.cancel();
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    editorProjectStore.open('D:\\Temp\\MixedGroupEntry2', baseProject);
    const sessionId2 = '00000000-0000-4000-8000-000000000701';
    const preview2 = makeGraphicPreview(sessionId2);
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        assets: {
          readThumbnail: vi.fn(async () => ({
            ok: false,
            error: { code: 'NOT_FOUND', message: 'not mocked' },
          })),
        },
        fla: {
          partPreview: vi.fn(async () => preview2),
          partPreviewCancel: vi.fn(async () => ({ accepted: true })),
        },
      },
    });

    let createdFromWorkbench: {
      characterId: string;
      notice?: string;
      nonce: number;
    } | null = null;
    function Entry2Host() {
      const snap = useSyncExternalStore(
        editorProjectStore.subscribe,
        editorProjectStore.getSnapshot,
        editorProjectStore.getSnapshot,
      );
      if (!createdFromWorkbench) {
        return createElement(FlaGraphicInstanceWorkbench, {
          enabled: true,
          sessionId: sessionId2,
          source: { basename: 'mixed-group.fla', sha256: SHA_A },
          targetRenderTargetId: 'fla-render-target-scene000001' as FlaRenderTarget['renderTargetId'],
          targetLookupPending: false,
          importDisabledReason: null,
          onCreateCharacterFromGraphic: (input) =>
            createAdaptiveCharacterFromFlaGraphic({
              ...input,
              api: { commitGraphicInstance },
              store: editorProjectStore,
              characters: characterStore,
            }),
          onCharacterCreated: (result) => {
            expect(result.skipped).toEqual([]);
            expect(result.warnings).toEqual([
              '包含不支持独立提取的子节点，创建零件时会跳过这些子节点。',
            ]);
            createdFromWorkbench = {
              characterId: result.characterId,
              notice: formatFlaGraphicSkippedSummary(
                result.partCount,
                result.skipped,
                result.warnings,
              ),
              nonce: 1,
            };
          },
        });
      }
      return createElement(CharacterManager, {
        snapshot: snap,
        view: 'list',
        externalCreatedCharacter: createdFromWorkbench,
      });
    }

    await act(async () => {
      root.render(createElement(Entry2Host));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="fla-graphic-instance-candidate-part-001-graphic0001"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="fla-graphic-instance-create-character"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // Re-render host once createdFromWorkbench is captured so CharacterManager mounts with it.
    await act(async () => {
      root.render(createElement(Entry2Host));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const entry2Statuses = container.querySelectorAll('.character-manager-status');
    expect(entry2Statuses).toHaveLength(1);
    expect(entry2Statuses[0]?.textContent).toBe(expectedNotice);
    const assemblySnap = characterAssemblySessionStore.getSnapshot();
    expect(assemblySnap?.kind).toBe('adaptive-parts');
    if (assemblySnap?.kind === 'adaptive-parts') {
      expect(assemblySnap.characterId).toBe(createdFromWorkbench!.characterId);
    }
  });
});
