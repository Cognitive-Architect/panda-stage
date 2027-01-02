import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  FLA_GRAPHIC_MAX_FRAMES,
  LAYER_MAX_SCALE,
  LAYER_MIN_SCALE,
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  FlaGraphicDefinitionSchema,
  ImageAssetSchema,
  isFlaGraphicDefinition,
  LayerService,
  ProjectSchema,
  pruneFlaGraphicInstanceTransformOverrides,
  resolveInstanceDrawings,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaGraphicStructureNode,
  sameAuthoredStructure,
  type FlaGraphicAuthorPoseReference,
  type ImageAsset,
  type Project,
} from '../../domain';
import { collectProjectResourceClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { assertShotEditable } from '../../domain/models/shotFinal';
import { CharacterPartInstanceService } from '../../domain/services/CharacterPartInstanceService';
import { CharacterPartAttachmentEventService } from '../../domain/services/CharacterPartAttachmentEventService';
import { fitLayerScale } from '../../domain/services/LayerPlacementService';
import { FLA_IMPORT_LIMITS } from '../../shared/fla-import-api';
import {
  FlaGraphicInstanceCommitRequestSchema,
  FLA_DEFINITION_UNIT_ID,
  FlaGraphicInstanceCommitResponseSchema,
  type FlaGraphicGroupEditPreview,
  type FlaGraphicInstanceCommitErrorCode,
  type FlaGraphicInstanceCommitRequest,
  type FlaGraphicInstanceCommitResponse,
} from '../../shared/fla-graphic-instance-api';
import {
  allocateAssetTargetName,
  assetDisplayName,
  sanitizeAssetFileName,
} from './AssetImportService';
import { hasUnresolvedFlaStaticTextPlaceholder } from '../../shared/fla-static-text';
import { isSafeGeneratedFlaSvg } from './AssetCanvasImageService';
import { AssetImportFileSystemService } from './AssetImportFileSystemService';
import { HashService } from './HashService';
import {
  allocateUniqueAnimationName,
  reconcileExplicitFlaShotEdit,
  checkSavedFlaImageAsset,
  pinSavedFlaImageAsset,
  savedFlaImagePinsStillCurrent,
  savedFlaImagePinsAreLocal,
  type FlaSavedImagePin,
  cleanupFlaCommitFiles,
  collectFlaAssetFileNameIndex,
  isStaleProjectRevisionError,
  runExclusiveFlaSessionCommit,
  stripFlaExtension,
} from './fla-commit-primitives';
import type { ActorDrawingOptions, FlaGraphicDefinitionFrameBatch } from './FlaPartPreviewService';
import {
  FlaPartPreviewService,
  isGraphicPlaybackRangeRepresentable,
} from './FlaPartPreviewService';
import { resolveFlaGraphicFirstFrame, resolveFlaGraphicPlaybackMode } from './fla-nested-graphic-frame-selector';
import { ProjectService, ProjectServiceError, type ProjectTransaction } from './ProjectService';
import { AtomicWriteCommitRejectedError } from './ProjectFileSystemService';

/** Re-open via the normal, permission-checked FLA inspection catalog. The
 * target is bound to the source bytes, not to the expiring draft session. */
export class ActorPosePreviewRequired extends Error {
  constructor(readonly preview: {
    kind: 'fla.inspect.preview'; sourceSha256: string; symbol: string; candidateId: string;
    frameIndex: number; frameCount: number;
  }) {
    super('姿势结构不完整，请核对原件后预览候选，未自动压平。');
  }
}

export interface FlaGraphicInstanceProjectSnapshot {
  readonly project: Project;
  readonly revision: number;
  readonly openInstanceId?: number | null;
  readonly dirty?: boolean;
}

export interface FlaGraphicInstanceCommitServiceOptions {
  readonly projectService: ProjectService;
  readonly partPreviewService: FlaPartPreviewService;
  readonly getCurrentProjectSnapshot: (projectRoot: string) => FlaGraphicInstanceProjectSnapshot | null;
  readonly fileSystem?: AssetImportFileSystemService;
  readonly hashService?: HashService;
  readonly layerService?: LayerService;
  readonly createId?: () => string;
  readonly now?: () => Date;
  readonly onProjectRollback?: (
    projectRoot: string, previous: FlaGraphicInstanceProjectSnapshot, failedProject: Project,
  ) => void;
  readonly onRecoveryRequired?: (sessionId: string) => void;
}

type StagedPose = { staged: true; project: Project; animationId: string; frameSvgBytes: number;
  writtenFallbacks: Record<string, number>; frameFallbacks: FrameFallbacks };

interface PendingFrameFile {
  readonly temporaryFileName: string;
  readonly targetFileName: string;
  targetCreated: boolean;
}

// Only a fresh actor draft may drop redundant frame media. A missing mask,
// missing artwork, or frame-space crop keeps its existing compatibility path.
type ActorDrawMode = 'structure' | 'local-fallback' | 'missing-mask' | 'missing-bitmap' |
  'non-isolated' | 'unresolved-symbol' | 'missing-structure';
export type FrameFallbacks = Record<string, { frames: number; bytes: number }>;
function actorDrawModes(structure: FlaGraphicStructure, vectors: ReadonlySet<string>,
  isolated: ReadonlyMap<string, string>, bitmaps: ReadonlyMap<string, string>) {
  const resolved = new Map<string, ActorDrawMode>();
  const classify = (nodes: readonly FlaGraphicStructureNode[]): ActorDrawMode => {
    let mode: ActorDrawMode = 'structure';
    for (const node of nodes) {
      if (node.clipPaths?.some(clip => !clip.shapes.length || clip.shapes.some(shape => !shape.pathData?.length))) return 'missing-mask';
      if (node.type === 'opaque') {
        if (node.fallbackScope !== 'subtree' || !node.fallbackViewBox ||
            node.fallbackViewBox.width <= 0 || node.fallbackViewBox.height <= 0 ||
            !node.sourceRef || !isolated.has(node.sourceRef)) return 'non-isolated';
        if (!vectors.has(node.sourceRef)) mode = 'local-fallback';
      } else if (node.type === 'bitmap') {
        if (!bitmaps.has(node.bitmapRef)) return 'missing-bitmap';
      } else {
        const key = node.type === 'symbol' && node.nestedDefinitionId;
        let child = key ? resolved.get(key) : undefined;
        if (!child) {
          if (key) resolved.set(key, 'unresolved-symbol');
          const children = key ? structure.symbolDefinitions?.[key]?.children : node.children;
          child = children ? classify(children) : 'unresolved-symbol';
          if (key) resolved.set(key, child);
        }
        if (child !== 'structure' && child !== 'local-fallback') return child;
        if (child === 'local-fallback') mode = child;
      }
    }
    return mode;
  };
  const modes = new Map<number, ActorDrawMode>();
  for (const frame of structure.frames) {
    if (frame.holdFromOrdinal !== undefined) continue;
    modes.set(frame.ordinal, classify(frame.layers.flatMap(layer => layer.nodes)));
  }
  // Shared definitions bind frame-space crops to the original first frame.
  const shared = [...resolved.values()].find(mode => mode !== 'structure' && mode !== 'local-fallback');
  if (shared && (modes.get(0) === 'structure' || modes.get(0) === 'local-fallback')) modes.set(0, shared);
  for (const frame of structure.frames) if (frame.holdFromOrdinal !== undefined)
    modes.set(frame.ordinal, modes.get(frame.holdFromOrdinal) ?? 'missing-structure');
  return modes;
}

function bindFallbackAssetToStructure(
  structure: FlaGraphicStructure,
  frameAssetIds: readonly (string | undefined)[],
  isolatedAssets: ReadonlyMap<string, string> = new Map(),
): FlaGraphicStructure {
  const fallbackAssetId = frameAssetIds[0];
  if (!fallbackAssetId && !isolatedAssets.size && !frameAssetIds.some(Boolean)) return structure;
  const visitNodes = (nodes: readonly FlaGraphicStructureNode[], frameFallback: string | undefined): FlaGraphicStructureNode[] =>
    nodes.map((node) => {
      if (node.type === 'opaque') {
        // Only bind fallbackAssetId if the node has verified fallbackViewBox and fallbackScope!
        // Unsafe opaque nodes without bounds must remain without fallbackAssetId.
        const assetId = node.fallbackScope === 'subtree'
          ? isolatedAssets.get(node.sourceRef ?? '')
          : frameFallback;
        if (node.fallbackViewBox && node.fallbackScope && !node.fallbackAssetId && assetId) {
          return {
            ...node,
            fallbackAssetId: assetId,
          };
        }
        return node;
      }
      if (node.type === 'group') {
        return {
          ...node,
          children: visitNodes(node.children, frameFallback),
        };
      }
      if (node.type === 'symbol') {
        return node.children
          ? {
              ...node,
              children: visitNodes(node.children, frameFallback),
            }
          : node;
      }
      return node;
    });

  const symbolDefinitions = structure.symbolDefinitions
    ? Object.fromEntries(
        Object.entries(structure.symbolDefinitions).map(([defId, def]) => [
          defId,
          { ...def, children: visitNodes(def.children, fallbackAssetId) },
        ]),
      )
    : undefined;

  return {
    ...structure,
    ...(symbolDefinitions ? { symbolDefinitions } : {}),
    frames: structure.frames.map((frame, index) => {
      const frameFallback = frameAssetIds[frame.ordinal] ?? frameAssetIds[index];
      return {
        ...frame,
        layers: frame.layers.map((layer) => ({
          ...layer,
          nodes: visitNodes(layer.nodes, frameFallback),
        })),
      };
    }),
  };
}

function bindBitmapAssetsToStructure(
  structure: FlaGraphicStructure,
  bitmapAssetMap: ReadonlyMap<string, string>,
  sourceBasename?: string,
): FlaGraphicStructure {
  const visitNodes = (nodes: readonly FlaGraphicStructureNode[]): FlaGraphicStructureNode[] =>
    nodes.map((node) => {
      if (node.type === 'bitmap') {
        const boundAssetId = bitmapAssetMap.get(node.bitmapRef);
        return {
          ...node,
          ...(boundAssetId ? { assetId: boundAssetId } : (node.assetId ? { assetId: node.assetId } : {})),
          ...(sourceBasename && !node.sourceBasename ? { sourceBasename } : {}),
        };
      }
      if (node.type === 'group') {
        return {
          ...node,
          children: visitNodes(node.children),
        };
      }
      if (node.type === 'symbol') {
        return node.children
          ? {
              ...node,
              children: visitNodes(node.children),
            }
          : node;
      }
      return node;
    });

  const symbolDefinitions = structure.symbolDefinitions
    ? Object.fromEntries(
        Object.entries(structure.symbolDefinitions).map(([defId, def]) => [
          defId,
          { ...def, children: visitNodes(def.children) },
        ]),
      )
    : undefined;

  return {
    ...structure,
    ...(symbolDefinitions ? { symbolDefinitions } : {}),
    frames: structure.frames.map((frame) => ({
      ...frame,
      layers: frame.layers.map((layer) => ({
        ...layer,
        nodes: visitNodes(layer.nodes),
      })),
    })),
  };
}

function buildGraphicDefinition(
  batch: FlaGraphicDefinitionFrameBatch,
  assetIds: readonly (string | undefined)[],
  id: string,
  name: string,
  bitmapAssetMap?: ReadonlyMap<string, string>,
  isolatedAssetMap?: ReadonlyMap<string, string>,
  modes?: ReadonlyMap<number, ActorDrawMode>,
): FlaGraphicDefinition {
  const viewports = batch.frames.map((frame) => frame.sourceViewport);
  const anchor = {
    x: Math.min(...viewports.map((viewport) => viewport.x)),
    y: Math.min(...viewports.map((viewport) => viewport.y)),
  };
  const right = Math.max(...viewports.map((viewport) => viewport.x + viewport.width));
  const bottom = Math.max(...viewports.map((viewport) => viewport.y + viewport.height));
  const canvas = { width: right - anchor.x, height: bottom - anchor.y };
  const frameDurationMs = 1_000 / batch.target.sourceFps;
  let boundStructure = batch.structure
    ? bindFallbackAssetToStructure(batch.structure, assetIds, isolatedAssetMap)
    : undefined;
  if (boundStructure && bitmapAssetMap && bitmapAssetMap.size > 0) {
    boundStructure = bindBitmapAssetsToStructure(boundStructure, bitmapAssetMap, batch.source.basename);
  }
  return FlaGraphicDefinitionSchema.parse({
    id,
    name,
    kind: 'fla-graphic',
    source: {
      basename: path.basename(batch.source.basename),
      sha256: batch.source.rawSha256,
      renderTargetId: batch.target.renderTargetId,
      targetKind: 'graphic-symbol',
      targetName: batch.target.name,
      ...(batch.target.sourceLibraryItemName ? { sourceLibraryItemName: batch.target.sourceLibraryItemName } : {}),
      startFrameIndex: 0,
      endFrameIndex: batch.target.frameCount - 1,
      sourceFps: batch.target.sourceFps,
      canvas,
      anchor,
      documentCanvas: {
        width: batch.target.documentWidth,
        height: batch.target.documentHeight,
      },
    },
    durationMs: batch.target.frameCount * frameDurationMs,
    ...(batch.sourceFrameLabels?.length ? { sourceFrameLabels: batch.sourceFrameLabels } : {}),
    ...(batch.sourceLayerEvidence ? { sourceLayerEvidence: batch.sourceLayerEvidence } : {}),
    ...(boundStructure ? { structure: boundStructure } : {}),
    frames: batch.frames.map((frame, index) => ({
      ordinal: index,
      sourceFrameIndex: frame.sourceFrameIndex,
      ...(assetIds[index] && { assetId: assetIds[index], sha256: frame.sha256 }),
      ...(modes && { drawMode: modes.get(frame.ordinal) === 'structure' ? 'structure' :
        modes.get(frame.ordinal) === 'local-fallback' ? 'local-fallback' : 'cropped' }),
      sourceViewport: frame.sourceViewport,
      offset: {
        x: frame.sourceViewport.x - anchor.x,
        y: frame.sourceViewport.y - anchor.y,
      },
      startMs: index * frameDurationMs,
      durationMs: frameDurationMs,
      createdBySequenceImport: false,
    })),
  });
}

function instancePlayback(batch: FlaGraphicDefinitionFrameBatch): {
  firstFrameIndex: number;
  playback: { mode: 'once' | 'loop' | 'single-frame'; endBehavior: 'hold' };
} | null {
  if (batch.unit.occurrenceId === null) {
    return { firstFrameIndex: batch.plan.target.selectedFrameIndex, playback: { mode: 'loop', endBehavior: 'hold' } };
  }
  const sourceFrame = batch.unit.sourceFrame;
  if (!isGraphicPlaybackRangeRepresentable(
    sourceFrame.lastFrame,
    batch.target.frameCount,
    sourceFrame.playbackMode,
  )) {
    return null;
  }
  const firstFrameIndex = resolveFlaGraphicFirstFrame(sourceFrame.firstFrame);
  if (firstFrameIndex === null || firstFrameIndex >= batch.target.frameCount) return null;
  const mode = resolveFlaGraphicPlaybackMode(sourceFrame.playbackMode);
  if (mode === 'loop') return { firstFrameIndex, playback: { mode: 'loop', endBehavior: 'hold' } };
  if (mode === 'play once') return { firstFrameIndex, playback: { mode: 'once', endBehavior: 'hold' } };
  if (mode === 'single frame') return { firstFrameIndex, playback: { mode: 'single-frame', endBehavior: 'hold' } };
  return null;
}

function placementTransform(
  batch: FlaGraphicDefinitionFrameBatch,
  definition: FlaGraphicDefinition,
  placement?: FlaGraphicInstanceCommitRequest['placement'],
): {
  position: { x: number; y: number };
  transform: { scaleX: number; scaleY: number; rotationDeg: number; flipX: boolean };
} | null {
  if (batch.unit.occurrenceId === null) {
    const scale = placement?.fit ? fitLayerScale(definition.source.canvas, placement.fit) : placement?.initialScale ?? 1;
    return {
      position: placement?.position ?? { x: PROJECT_WIDTH / 2, y: PROJECT_HEIGHT / 2 },
      transform: { scaleX: scale, scaleY: scale, rotationDeg: 0, flipX: false },
    };
  }
  const matrix = batch.unit.worldTransform;
  const scaleXSource = Math.hypot(matrix.a, matrix.b);
  const scaleYSource = Math.hypot(matrix.c, matrix.d);
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  const dot = matrix.a * matrix.c + matrix.b * matrix.d;
  const scaleProduct = scaleXSource * scaleYSource;
  if (
    ![scaleXSource, scaleYSource, determinant, dot, matrix.tx, matrix.ty].every(Number.isFinite) ||
    scaleXSource < 1e-8 ||
    scaleYSource < 1e-8 ||
    Math.abs(determinant) < 1e-12 ||
    Math.abs(dot) > Math.max(1e-8, scaleProduct * 1e-5)
  ) return null;
  const containScale = Math.min(
    PROJECT_WIDTH / batch.target.stageWidth,
    PROJECT_HEIGHT / batch.target.stageHeight,
  );
  if (!Number.isFinite(containScale) || containScale <= 0) return null;
  const localCenter = {
    x: definition.source.anchor.x + definition.source.canvas.width / 2,
    y: definition.source.anchor.y + definition.source.canvas.height / 2,
  };
  const stagePosition = {
    x: matrix.a * localCenter.x + matrix.c * localCenter.y + matrix.tx,
    y: matrix.b * localCenter.x + matrix.d * localCenter.y + matrix.ty,
  };
  const scaledStageWidth = batch.target.stageWidth * containScale;
  const scaledStageHeight = batch.target.stageHeight * containScale;
  const position = placement?.position ?? {
    x: (PROJECT_WIDTH - scaledStageWidth) / 2 + stagePosition.x * containScale,
    y: (PROJECT_HEIGHT - scaledStageHeight) / 2 + stagePosition.y * containScale,
  };
  const flipX = determinant < 0;
  const rotationDeg = Math.atan2(flipX ? -matrix.b : matrix.b, flipX ? -matrix.a : matrix.a) * 180 / Math.PI;
  const fit = placement?.fit;
  const scale = fit ? fitLayerScale(definition.source.canvas, fit) : placement?.initialScale;
  const transform = {
    scaleX: scale ?? scaleXSource * containScale,
    scaleY: scale ?? scaleYSource * containScale,
    rotationDeg,
    flipX,
  };
  if (
    ![position.x, position.y, transform.scaleX, transform.scaleY, transform.rotationDeg].every(Number.isFinite) ||
    transform.scaleX < LAYER_MIN_SCALE || transform.scaleX > LAYER_MAX_SCALE ||
    transform.scaleY < LAYER_MIN_SCALE || transform.scaleY > LAYER_MAX_SCALE
  ) return null;
  return { position, transform };
}

function sameStructure(left: unknown, right: unknown): boolean {
  return sameAuthoredStructure(
    left as FlaGraphicStructure | undefined,
    right as FlaGraphicStructure | undefined,
  );
}

/**
 * Reuse a Definition for the same source + frames. A Definition that lacks the
 * captured structure is upgraded in place; one with a different structure is
 * never merged, even when its pictures are identical.
 */
function existingDefinition(
  project: Project,
  batch: FlaGraphicDefinitionFrameBatch,
  shotId: string | undefined,
): { definition: FlaGraphicDefinition; upgrade: boolean } | null {
  const occurrence = batch.unit.occurrenceId === null ? undefined : project.shots.find((shot) => shot.id === shotId)?.layers.find((layer) =>
    layer.source.kind === 'animation' &&
    layer.source.flaOccurrence?.occurrenceId === batch.unit.occurrenceId &&
    layer.source.flaOccurrence.sourceAddress === batch.unit.sourceAddress,
  );
  const occurrenceDefinitionId = occurrence?.source.kind === 'animation' ? occurrence.source.animationId : undefined;
  const semanticCandidates = project.animations.filter((animation): animation is FlaGraphicDefinition =>
    'kind' in animation &&
    animation.kind === 'fla-graphic' &&
    animation.source.sha256 === batch.source.rawSha256 &&
    animation.source.targetKind === 'graphic-symbol' &&
    animation.source.targetName === batch.target.name &&
    // Taking the library original must not bring back a recolour shared by
    // existing layers. Authored occurrences still follow their existing edit.
    (batch.unit.occurrenceId !== null || (
      animation.source.renderTargetId === batch.target.renderTargetId &&
      animation.source.sourceLibraryItemName === batch.target.sourceLibraryItemName &&
      !Object.keys(animation.flaGraphicSharedShapeOverrides ?? {}).length
    )) &&
    animation.source.sourceFps === batch.target.sourceFps &&
    animation.frames.length === batch.frames.length &&
    animation.frames.every((frame, index) =>
      frame.sourceFrameIndex === batch.frames[index]?.sourceFrameIndex,
    ),
  );
  if (batch.structure) {
    const exactSemantic = semanticCandidates.find((match) =>
      Boolean(match.structure && sameStructure(match.structure, batch.structure)),
    );
    if (exactSemantic) return { definition: exactSemantic, upgrade: false };
    // The verified source identity/frame coordinates above own this upgrade.
    // SVG bytes are a rendering cache and can change between renderer versions.
    const upgradable = semanticCandidates.find((match) =>
      !match.structure && (!occurrenceDefinitionId || match.id === occurrenceDefinitionId),
    );
    if (upgradable) return { definition: { ...upgradable, structure: batch.structure }, upgrade: true };
    // Refresh only the selected source's verified Shape fallback metadata.
    // Preserve shared edits, timelines, node paths and every Layer override.
    if (batch.fallbacks?.length) {
      type OpaqueNode = Extract<FlaGraphicStructureNode, { type: 'opaque' }>;
      const sourceKey = (node: OpaqueNode) => JSON.stringify([node.sourceRef, node.id, node.sourceAddress]);
      const isolated = new Map<string, OpaqueNode>();
      const collect = (nodes: readonly FlaGraphicStructureNode[]): void => {
        for (const node of nodes) {
          if (node.type === 'opaque' && node.opaqueKind === 'shape' && node.fallbackScope === 'subtree' && node.sourceRef) {
            isolated.set(sourceKey(node), node);
          } else if (node.type === 'group' || node.type === 'symbol') {
            collect(node.children ?? []);
          }
        }
      };
      for (const frame of batch.structure.frames) for (const layer of frame.layers) collect(layer.nodes);
      for (const def of Object.values(batch.structure.symbolDefinitions ?? {})) collect(def.children);
      for (const match of semanticCandidates) {
        if (!match.structure || (occurrenceDefinitionId && match.id !== occurrenceDefinitionId)) continue;
        let changed = false;
        const refresh = (nodes: readonly FlaGraphicStructureNode[]): FlaGraphicStructureNode[] => nodes.map((node) => {
          if (node.type === 'opaque' && node.opaqueKind === 'shape') {
            const next = isolated.get(sourceKey(node));
            if (next && node.fallbackScope === 'frame-crop') {
              const refreshed = { ...node, fallbackScope: next.fallbackScope, fallbackViewBox: next.fallbackViewBox };
              if (next.coveragePathData) refreshed.coveragePathData = next.coveragePathData;
              if (next.coverageZeroAlphaColors) refreshed.coverageZeroAlphaColors = next.coverageZeroAlphaColors;
              delete refreshed.fallbackAssetId;
              changed = true;
              return refreshed;
            }
            const before = node.fallbackViewBox;
            const after = next?.fallbackViewBox;
            if (node.fallbackScope === 'subtree' && next?.coveragePathData &&
                before && after && before.x === after.x && before.y === after.y &&
                before.width === after.width && before.height === after.height) {
              if (!node.coveragePathData || (!node.coverageZeroAlphaColors && next.coverageZeroAlphaColors &&
                  node.coveragePathData.length === next.coveragePathData.length &&
                  node.coveragePathData.every((pathData, index) => pathData === next.coveragePathData?.[index]))) {
                changed = true;
                return { ...node, coveragePathData: next.coveragePathData,
                  ...(next.coverageZeroAlphaColors ? { coverageZeroAlphaColors: next.coverageZeroAlphaColors } : {}) };
              }
            }
          }
          if (node.type === 'group') return { ...node, children: refresh(node.children) };
          if (node.type === 'symbol' && node.children) return { ...node, children: refresh(node.children) };
          return node;
        });
        const structure: FlaGraphicStructure = {
          ...match.structure,
          frames: match.structure.frames.map((frame) => ({
            ...frame,
            layers: frame.layers.map((layer) => ({ ...layer, nodes: refresh(layer.nodes) })),
          })),
          ...(match.structure.symbolDefinitions ? {
            symbolDefinitions: Object.fromEntries(Object.entries(match.structure.symbolDefinitions).map(
              ([id, def]) => [id, { ...def, children: refresh(def.children) }],
            )),
          } : {}),
        };
        if (changed) return { definition: { ...match, structure }, upgrade: true };
      }
    }
    return null;
  }
  const legacyMatch = semanticCandidates.find((match) =>
    (!batch.requiresFullFrame || !match.structure) &&
    match.source.renderTargetId === batch.target.renderTargetId &&
    match.frames.every((frame, index) => frame.sha256 === batch.frames[index]?.sha256),
  );
  return legacyMatch ? { definition: legacyMatch, upgrade: false } : null;
}


export class FlaGraphicInstanceCommitService {
  private readonly projectService: ProjectService;
  private readonly partPreviewService: FlaPartPreviewService;
  private readonly getCurrentProjectSnapshot: FlaGraphicInstanceCommitServiceOptions['getCurrentProjectSnapshot'];
  private readonly fileSystem: AssetImportFileSystemService;
  private readonly hashService: HashService;
  private readonly layerService: LayerService;
  private readonly createId: () => string;
  private readonly now: () => Date;
  private readonly onProjectRollback: FlaGraphicInstanceCommitServiceOptions['onProjectRollback'];
  private readonly activeSessions = new Set<string>();
  private readonly recoverySessions = new Set<string>();
  private readonly onRecoveryRequired: FlaGraphicInstanceCommitServiceOptions['onRecoveryRequired'];

  constructor(options: FlaGraphicInstanceCommitServiceOptions) {
    this.projectService = options.projectService;
    this.partPreviewService = options.partPreviewService;
    this.getCurrentProjectSnapshot = options.getCurrentProjectSnapshot;
    this.fileSystem = options.fileSystem ?? new AssetImportFileSystemService();
    this.hashService = options.hashService ?? new HashService();
    this.layerService = options.layerService ?? new LayerService();
    this.createId = options.createId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
    this.onProjectRollback = options.onProjectRollback;
    this.onRecoveryRequired = options.onRecoveryRequired;
  }

  async commit(
    rawRequest: unknown,
    options?: ActorDrawingOptions,
  ): Promise<FlaGraphicInstanceCommitResponse> {
    let request: FlaGraphicInstanceCommitRequest;
    try {
      request = FlaGraphicInstanceCommitRequestSchema.parse(rawRequest);
    } catch {
      return this.failure(
        'INVALID_REQUEST',
        '(unknown project)',
        'Invalid FLA Graphic instance import request.',
      );
    }
    if (request.partReplacement && (request.placement || request.insertNewInstance || !request.shotId) ||
        request.insertNewInstance && !request.shotId) {
      return this.failure('INVALID_REQUEST', request.projectRoot, 'The explicit Graphic target is invalid.', request);
    }
    if (request.placement && !request.shotId) {
      return this.failure('INVALID_REQUEST', request.projectRoot, 'A staged Graphic needs a target Shot.', request);
    }
    if (this.recoverySessions.has(request.plan.sessionId)) {
      return this.failure('ROLLBACK_FAILED', request.projectRoot, 'This import session requires Project recovery. Reopen the Project before importing again.', request);
    }
    return runExclusiveFlaSessionCommit(
      this.activeSessions,
      request.plan.sessionId,
      () => this.failure('COMMIT_BUSY', request.projectRoot, 'This FLA instance import is already being committed.', request),
      async () => {
        try {
          const current = this.assertCurrentSnapshot(request);
          if (!current) {
            return this.failure(
              'PROJECT_NOT_TRACKED',
              request.projectRoot,
              'The project is no longer open in the Main Process.',
              request,
            );
          }
          const shot = current.project.shots.find((candidate) => candidate.id === request.shotId);
          if (request.shotId && (!shot || request.startTimeMs > shot.durationMs ||
            (request.insertNewInstance || request.partReplacement?.autoKey) && request.startTimeMs >= shot.durationMs)) {
            return this.failure('SHOT_NOT_FOUND', request.projectRoot, 'The selected Shot is unavailable.', request);
          }
          if (request.shotId && (request.partReplacement || request.insertNewInstance || request.plan.unitId === FLA_DEFINITION_UNIT_ID)) {
            assertShotEditable(current.project, request.shotId);
          }
          const rendered = await this.partPreviewService.buildGraphicDefinitionFrameBatch(
            {
              sessionId: request.plan.sessionId,
              planId: request.plan.planId,
              generation: request.plan.generation,
              poseIdentity: request.plan.poseIdentity,
              unitId: request.plan.unitId,
            },
            options,
          );
          if (!rendered.ok) {
            return this.failure(
              rendered.code === 'STALE_PLAN'
                ? 'STALE_PLAN'
                : rendered.code === 'UNSUPPORTED_SOURCE'
                  ? 'UNSUPPORTED_SOURCE'
                  : 'FRAME_RENDER_FAILED',
              request.projectRoot,
              rendered.message,
              request,
            );
          }
          this.assertCurrentPlan(request);
          return await this.projectService.transact(
            request.projectRoot,
            async (transaction) => this.commitInTransaction(transaction, request, rendered.batch),
          );
        } catch (error) {
          if (error instanceof FlaGraphicInstanceCommitError) {
            return this.failure(error.code, request.projectRoot, error.message, request, {
              currentProject: error.currentProject,
              currentRevision: error.currentRevision,
              openInstanceId: error.openInstanceId,
            });
          }
          if (isStaleProjectRevisionError(error)) {
            const current = this.currentSnapshot(request.projectRoot);
            return this.failure('STALE_PROJECT_REVISION', request.projectRoot, 'The Project changed before the FLA instance could be saved.', request, {
              currentProject: current?.project,
              currentRevision: current?.revision,
              openInstanceId: current?.openInstanceId ?? undefined,
            });
          }
          return this.failure('ASSET_COMMIT_FAILED', request.projectRoot, 'The FLA Graphic instance could not be committed.', request);
        }
      },
    );
  }

  /** Main-only fresh actor draft: import a Definition, never an editor occurrence.
   * Reuse the normal renderer, asset checks and rollback. The caller owns the
   * private staging tree and saves the assembled actor once, not once per pose. */
  async stageActorPose(transaction: ProjectTransaction, project: Project,
    plan: FlaGraphicInstanceCommitRequest['plan'], options: ActorDrawingOptions): Promise<StagedPose> {
    const request = FlaGraphicInstanceCommitRequestSchema.parse({
      format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(), projectRoot: transaction.projectRoot,
      projectId: project.id, baseRevision: 0, openInstanceId: 1, startTimeMs: 0, plan,
    });
    const rendered = await this.partPreviewService.buildGraphicDefinitionFrameBatch(request.plan, options);
    if (!rendered.ok) throw Error(rendered.message);
    // Never silently flatten a long tail just because the structure budget was exhausted.
    this.assertCurrentPlan(request);
    const { structure, source, target, frames, failedIsolationFrameIndex, requiresFullFrame } = rendered.batch;
    const missing = frames.find(frame => structure?.frames[frame.ordinal]?.ordinal !== frame.ordinal);
    if (missing || requiresFullFrame) {
      throw new ActorPosePreviewRequired({
        kind: 'fla.inspect.preview', sourceSha256: source.rawSha256, symbol: target.sourceLibraryItemName ?? target.name,
        candidateId: target.renderTargetId, frameCount: target.frameCount,
        frameIndex: failedIsolationFrameIndex ?? missing?.sourceFrameIndex ?? 0,
      });
    }
    const result = await this.commitInTransaction(transaction, request, rendered.batch, project);
    if ('staged' in result) return result;
    throw Error(result.ok ? '姿势未进入装配草稿' : result.error.message);
  }

  private commitInTransaction(transaction: ProjectTransaction, request: FlaGraphicInstanceCommitRequest,
    batch: FlaGraphicDefinitionFrameBatch): Promise<FlaGraphicInstanceCommitResponse>;
  private commitInTransaction(transaction: ProjectTransaction, request: FlaGraphicInstanceCommitRequest,
    batch: FlaGraphicDefinitionFrameBatch, draft: Project): Promise<FlaGraphicInstanceCommitResponse | StagedPose>;
  private async commitInTransaction(
    transaction: ProjectTransaction,
    request: FlaGraphicInstanceCommitRequest,
    batch: FlaGraphicDefinitionFrameBatch,
    draft?: Project,
  ): Promise<FlaGraphicInstanceCommitResponse | StagedPose> {
    const current: FlaGraphicInstanceProjectSnapshot | null = draft
      ? { project: draft, revision: 0, openInstanceId: 1 } : this.assertCurrentSnapshot(request);
    if (!current) {
      return this.failure('PROJECT_NOT_TRACKED', transaction.projectRoot, 'The project is no longer open in the Main Process.', request);
    }
    if (transaction.existingDocument.project.id !== current.project.id) {
      return this.failure('STALE_PROJECT_REVISION', transaction.projectRoot, 'The saved Project has a different identity. Reopen the intended project and retry.', request, {
        currentProject: current.project,
        currentRevision: current.revision,
        openInstanceId: current.openInstanceId ?? undefined,
      });
    }
    if (!batch.frames.length || batch.frames.length > FLA_GRAPHIC_MAX_FRAMES ||
        [...batch.frames, ...(batch.fallbacks ?? [])].some((frame) => {
          const svg = frame.svg;
          const bytes = Buffer.from(svg, 'utf8');
          return bytes.byteLength !== frame.byteLength ||
            this.hashService.hashBytes(bytes).hex !== frame.sha256 ||
            !isSafeGeneratedFlaSvg(bytes, frame.width, frame.height) ||
            hasUnresolvedFlaStaticTextPlaceholder(svg) ||
            bytes.byteLength > FLA_IMPORT_LIMITS.maxSingleEntryBytes;
        })) {
      return this.failure('FRAME_RENDER_FAILED', transaction.projectRoot, 'A generated SVG frame failed content validation.', request);
    }
    const previousShot = current.project.shots.find((candidate) => candidate.id === request.shotId);
    if (request.shotId && (!previousShot || request.startTimeMs > previousShot.durationMs ||
        (request.insertNewInstance || request.partReplacement?.autoKey) && request.startTimeMs >= previousShot.durationMs)) {
      return this.failure('SHOT_NOT_FOUND', transaction.projectRoot, 'The selected Shot is unavailable.', request);
    }
    const reserved = request.placement?.requestedLayerId;
    if (reserved && previousShot) {
      const layer = previousShot.layers.find(row => row.id === reserved);
      if (layer) {
        const source = layer.source.kind === 'animation' ? layer.source : undefined;
        const definition = current.project.animations.find(row => row.id === source?.animationId);
        const saved = transaction.existingDocument.project;
        const savedLayer = saved.shots.find(row => row.id === previousShot.id)?.layers.find(row => row.id === reserved);
        const savedDefinition = saved.animations.find(row => row.id === source?.animationId);
        if (JSON.stringify(saved) !== JSON.stringify(current.project) ||
            !source || !definition || !isFlaGraphicDefinition(definition) || !savedDefinition ||
            source.flaOccurrence?.occurrenceId !== batch.unit.occurrenceId || source.flaOccurrence.sourceAddress !== batch.unit.sourceAddress ||
            definition.source.sha256 !== batch.source.rawSha256 ||
            definition.source.sourceLibraryItemName !== batch.target.sourceLibraryItemName ||
            savedLayer?.source.kind !== 'animation' || savedLayer.source.animationId !== definition.id ||
            savedLayer.source.flaOccurrence?.occurrenceId !== source.flaOccurrence.occurrenceId ||
            savedLayer.source.flaOccurrence.sourceAddress !== source.flaOccurrence.sourceAddress ||
            JSON.stringify(savedDefinition.source) !== JSON.stringify(definition.source)) {
          return this.failure('INVALID_REQUEST', transaction.projectRoot, 'The reserved Graphic is not the exact saved occurrence from this source. No write was made.', request);
        }
        const closure = collectProjectResourceClosure(saved, [{ kind: 'animation', id: definition.id }]);
        if (closure.issues.length || !closure.animations.some(row => row.id === definition.id)) {
          return this.failure('INVALID_REQUEST', transaction.projectRoot, 'The reserved Graphic dependencies are not verified. No write was made.', request);
        }
        const pins: FlaSavedImagePin[] = [];
        for (const asset of closure.assets) {
          const pin = asset.kind === 'image' && asset.sha256 && await pinSavedFlaImageAsset(transaction.projectRoot, saved,
            { assetId: asset.id, sha256: asset.sha256 }, this.hashService);
          if (!pin) {
            return this.failure('INVALID_REQUEST', transaction.projectRoot, 'A saved Graphic dependency is missing or changed. No write was made.', request);
          }
          pins.push(pin);
        }
        const local = await savedFlaImagePinsAreLocal(pins);
        const verified = this.assertCurrentSnapshot(request);
        if (!verified || JSON.stringify(verified.project) !== JSON.stringify(current.project)) {
          return this.failure('STALE_PROJECT_REVISION', transaction.projectRoot, 'The Project changed during Graphic recovery.', request);
        }
        this.assertCurrentPlan(request);
        if (!local || !savedFlaImagePinsStillCurrent(pins)) return this.failure('INVALID_REQUEST', transaction.projectRoot,
          'Saved Graphic dependencies changed during recovery. No write was made.', request);
        return this.success(request, current.project, current.revision, current.revision, false, definition.id, reserved);
      }
      if (request.placement?.recoverOnly || !this.layerService.isLayerIdAvailable(current.project, reserved)) {
        return this.failure('INVALID_REQUEST', transaction.projectRoot, 'The reserved Graphic Layer cannot be verified in this Shot. Check the saved Project; no write was made.', request);
      }
    }
    const matchingOccurrence = batch.unit.occurrenceId && !request.partReplacement && !request.insertNewInstance ? previousShot?.layers.find((layer) =>
      layer.source.kind === 'animation' &&
      layer.source.flaOccurrence?.occurrenceId === batch.unit.occurrenceId &&
      layer.source.flaOccurrence.sourceAddress === batch.unit.sourceAddress) : undefined;
    if (reserved && matchingOccurrence) {
      return this.failure('INVALID_REQUEST', transaction.projectRoot, 'The source occurrence already exists at another Layer ID. Inspect that Layer before placing.', request);
    }
    const previousAnimationId = matchingOccurrence?.source.kind === 'animation'
      ? matchingOccurrence.source.animationId
      : undefined;
    const previousDefinition = current.project.animations.find((animation): animation is FlaGraphicDefinition =>
      animation.id === previousAnimationId && isFlaGraphicDefinition(animation) &&
      animation.source.sha256 === batch.source.rawSha256);
    const existingLayer = previousDefinition ? matchingOccurrence : undefined;
    if (batch.requiresFullFrame && !existingLayer) {
      const name = (batch.target.sourceLibraryItemName ?? batch.target.name).slice(0, 120);
      const frame = batch.failedIsolationFrameIndex === undefined ? '' : `第 ${batch.failedIsolationFrameIndex + 1} 帧`;
      const reason = `「${name}」${frame}无法单独保留局部效果。`;
      if (request.partReplacement) {
        return this.failure('UNSUPPORTED_SOURCE', transaction.projectRoot,
          `${reason}角色换件需要分层结构，已保留原部件。请回原件调整，或换一个可拆分的元件。`, request);
      }
      if (!request.acceptFullFrame) {
        return this.failure('FULL_FRAME_REQUIRED', transaction.projectRoot,
          `${reason}按整帧采用后，这 ${batch.target.frameCount} 帧的内部图层无法分开编辑。可返回预览，调整原件后再试。`, request);
      }
    }
    const reusedMatch = existingDefinition(current.project, batch, request.shotId);
    const explicitTarget = !!request.partReplacement || !!request.insertNewInstance || batch.unit.occurrenceId === null;
    const sourceEvidenceUpgrade = (definition: FlaGraphicDefinition) => !definition.sourceLayerEvidence && batch.sourceLayerEvidence &&
      definition.source.renderTargetId === batch.target.renderTargetId && definition.source.sourceLibraryItemName === batch.target.sourceLibraryItemName &&
      definition.source.startFrameIndex === 0 && definition.source.endFrameIndex === batch.target.frameCount - 1;
    // A targeted new occurrence/Part must never upgrade the shared old
    // Definition in place (that can prune private authored overrides).
    const reusableMatch = (!previousDefinition || reusedMatch?.definition.id === previousDefinition.id) &&
      !(explicitTarget && reusedMatch && (reusedMatch.upgrade || sourceEvidenceUpgrade(reusedMatch.definition))) ? reusedMatch : null;
    const reused = reusableMatch?.definition ?? previousDefinition ?? null;
    const upgradeStructure = reusableMatch?.upgrade ?? false;
    const upgradeSourceEvidence = !!(reused && reusableMatch && sourceEvidenceUpgrade(reused));
    const instanceColor = batch.unit.instanceColor;
    const existingOccurrence = existingLayer?.source.kind === 'animation' ? existingLayer.source.flaOccurrence : undefined;
    const restoreColor = instanceColor && existingOccurrence && !existingOccurrence.instanceColor ? instanceColor : undefined;
    const pendingFiles: PendingFrameFile[] = [];
    let projectSaved = false;
    let committedProject: Project | null = null;
    try {
      const definitionId = reused?.id ?? this.createId();
      const assets: ImageAsset[] = [];
      const bitmapAssetMap = new Map<string, string>();
      const isolatedAssetMap = new Map<string, string>();
      const newBitmapAssets: ImageAsset[] = [];
      const writtenFallbacks: Record<string, number> = {};
      const frameFallbacks: FrameFallbacks = {};
      let frameSvgBytes = 0;
      const occupiedNames = collectFlaAssetFileNameIndex(current.project);
      const sourceStem = stripFlaExtension(path.basename(batch.source.basename), 'fla-graphic');

      const resources = (existingLayer || explicitTarget && reused) && !upgradeStructure ? [] : [
        ...(batch.bitmaps ?? []).map((item) => ({
          ...item, key: item.libraryItemName, bytes: item.pngBytes,
          extension: '.png' as const, mimeType: 'image/png', map: bitmapAssetMap, label: 'bitmap',
        })),
        ...(batch.fallbacks ?? []).map((item) => ({
          ...item,
          key: item.sourceRef,
          bytes: Buffer.from(item.svg, 'utf8'),
          extension: '.svg' as const,
          mimeType: 'image/svg+xml',
          map: isolatedAssetMap,
          label: item.sourceRef.startsWith('subtree:text:')
            ? 'text'
            : item.sourceRef.startsWith('subtree:filter:')
              ? 'filter'
              : item.sourceRef.startsWith('subtree:symbol:')
                ? 'subtree'
                : 'shape',
        })),
      ];
      if (resources.length > 0) {
        for (const item of resources) {
          const existingAsset = current.project.assets.find(
            (candidate) => candidate.kind === 'image' && candidate.sha256 === item.sha256,
          );
          if (existingAsset) {
            item.map.set(item.key, existingAsset.id);
            continue;
          }
          const alreadyCreated = newBitmapAssets.find((candidate) => candidate.sha256 === item.sha256);
          if (alreadyCreated) {
            item.map.set(item.key, alreadyCreated.id);
            continue;
          }

          const preferred = sanitizeAssetFileName(
            `${sourceStem}-${item.label}-${path.basename(item.key).replace(/[^a-zA-Z0-9_-]/gu, '_')}`.slice(0, 120),
            item.extension,
          );
          const targetFileName = await allocateAssetTargetName(
            this.fileSystem,
            transaction.projectRoot,
            preferred,
            item.sha256,
            occupiedNames,
          );
          occupiedNames.add(targetFileName.toLowerCase());
          const temporaryFileName = `.fla-graphic-commit-bitmap.${this.createId()}.tmp`;
          const operation: PendingFrameFile = { temporaryFileName, targetFileName, targetCreated: false };
          pendingFiles.push(operation);
          await this.fileSystem.writeFlaCommitTemporary(transaction.projectRoot, item.bytes, temporaryFileName);
          await this.fileSystem.finalizeFlaCommitTemporary(
            transaction.projectRoot,
            temporaryFileName,
            targetFileName,
            () => {
              operation.targetCreated = true;
            },
          );
          const asset = ImageAssetSchema.parse({
            id: this.createId(),
            name: `${assetDisplayName(sourceStem)} ${path.basename(item.key)}`.slice(0, 100),
            relativePath: `assets/${targetFileName}`,
            mimeType: item.mimeType,
            sha256: item.sha256,
            kind: 'image',
            width: item.width,
            height: item.height,
            usage: 'uncategorized',
            keywords: [],
          });
          if (item.extension === '.svg') writtenFallbacks[item.label] = (writtenFallbacks[item.label] ?? 0) + 1;
          newBitmapAssets.push(asset);
          item.map.set(item.key, asset.id);
        }
      }
      assets.push(...newBitmapAssets);

      const frameIds: (string | undefined)[] = [];
      const modes = draft && batch.structure && !reused
        ? actorDrawModes(batch.structure, new Set(batch.fallbacks?.filter(item => item.vector).map(item => item.sourceRef)),
            isolatedAssetMap, bitmapAssetMap) : undefined;
      if (!reused) {
        for (const frame of batch.frames) {
          const mode = modes?.get(frame.ordinal) ?? 'missing-structure';
          if (mode === 'structure' || mode === 'local-fallback') continue;
          frameSvgBytes += frame.byteLength;
          const preferred = sanitizeAssetFileName(
            `${sourceStem}-${batch.target.renderTargetId.slice(-12)}-frame${String(frame.ordinal).padStart(4, '0')}`.slice(0, 120),
            '.svg',
          );
          const targetFileName = await allocateAssetTargetName(
            this.fileSystem,
            transaction.projectRoot,
            preferred,
            frame.sha256,
            occupiedNames,
          );
          occupiedNames.add(targetFileName.toLowerCase());
          const temporaryFileName = `.fla-graphic-commit.${this.createId()}.tmp`;
          const operation: PendingFrameFile = { temporaryFileName, targetFileName, targetCreated: false };
          pendingFiles.push(operation);
          const bytes = Buffer.from(frame.svg, 'utf8');
          await this.fileSystem.writeFlaCommitTemporary(transaction.projectRoot, bytes, temporaryFileName);
          await this.fileSystem.finalizeFlaCommitTemporary(
            transaction.projectRoot,
            temporaryFileName,
            targetFileName,
            () => {
              operation.targetCreated = true;
            },
          );
          const asset = ImageAssetSchema.parse({
            id: this.createId(),
            name: `${assetDisplayName(sourceStem)} ${batch.target.name} ${String(frame.ordinal + 1).padStart(3, '0')}`.slice(0, 100),
            relativePath: `assets/${targetFileName}`,
            mimeType: 'image/svg+xml',
            sha256: frame.sha256,
            kind: 'image',
            width: frame.width,
            height: frame.height,
            usage: 'uncategorized',
            keywords: [],
            flaGraphicFrame: { definitionId, ordinal: frame.ordinal },
          });
          assets.push(asset);
          frameIds[frame.ordinal] = asset.id;
          if (draft) {
            const entry = frameFallbacks[mode] ??= { frames: 0, bytes: 0 };
            entry.frames++;
            entry.bytes += bytes.byteLength;
          }
        }
      }
      let definition = reused ?? buildGraphicDefinition(
        batch,
        frameIds,
        definitionId,
        allocateUniqueAnimationName(
          current.project,
          `${stripFlaExtension(path.basename(batch.source.basename), '')} ${batch.target.name}`,
          { fallback: 'FLA Graphic', maxLength: 100, baseSliceLength: 92, throwOnExhausted: true },
        ),
        bitmapAssetMap,
        isolatedAssetMap,
        modes,
      );
      if (reused && upgradeStructure && batch.structure) {
        const frameAssetIds = reused.frames.map(frame => frame.assetId);
        let boundStructure = bindFallbackAssetToStructure(reused.structure ?? batch.structure, frameAssetIds, isolatedAssetMap);
        if (bitmapAssetMap.size > 0) {
          boundStructure = bindBitmapAssetsToStructure(boundStructure, bitmapAssetMap, batch.source.basename);
        }
        definition = { ...reused, structure: boundStructure };
      }
      if (upgradeSourceEvidence) definition = { ...definition, sourceLayerEvidence: batch.sourceLayerEvidence };
      const upgradedStructure =
        upgradeStructure &&
        'kind' in definition &&
        definition.kind === 'fla-graphic'
          ? definition.structure
          : undefined;
      const shots = upgradedStructure
        ? current.project.shots.map((shot) => {
              let changed = false;
              const layers = shot.layers.map((layer) => {
                if (
                  layer.source.kind !== 'animation' ||
                  layer.source.animationId !== definition.id ||
                  !layer.flaGraphicInstanceTransformOverrides
                ) {
                  return layer;
                }
                const overrides = pruneFlaGraphicInstanceTransformOverrides(
                  layer.flaGraphicInstanceTransformOverrides,
                  upgradedStructure,
                  {
                    instanceShapeOverrides: resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides),
                    sharedShapeOverrides: definition.flaGraphicSharedShapeOverrides,
                  },
                );
                if (overrides === layer.flaGraphicInstanceTransformOverrides) {
                  return layer;
                }
                changed = true;
                const layerWithoutOverrides = { ...layer };
                delete layerWithoutOverrides.flaGraphicInstanceTransformOverrides;
                return overrides
                  ? { ...layerWithoutOverrides, flaGraphicInstanceTransformOverrides: overrides }
                  : layerWithoutOverrides;
              });
              return changed ? { ...shot, layers } : shot;
          })
        : current.project.shots;
      const updated: Project = {
        ...current.project,
        assets: [...current.project.assets, ...assets],
        animations: reused
          ? upgradeStructure || upgradeSourceEvidence
            ? current.project.animations.map((animation) => animation.id === definition.id ? definition : animation)
            : current.project.animations
          : [...current.project.animations, definition],
        shots,
        updatedAt: this.now().toISOString(),
      };
      if (draft) {
        this.assertCurrentPlan(request);
        return { staged: true, project: updated, animationId: definition.id, frameSvgBytes, writtenFallbacks, frameFallbacks };
      }
      const baseProject = ProjectSchema.parse(updated);
      const playback = instancePlayback(batch);
      const transform = placementTransform(batch, definition, existingLayer ? undefined : request.placement);
      if (request.shotId && !request.partReplacement && (!playback || !transform)) {
        const residualPaths = await this.cleanupFiles(transaction.projectRoot, pendingFiles);
        return residualPaths.length
          ? this.failure('ROLLBACK_FAILED', transaction.projectRoot, 'The Graphic instance was rejected and staged files need recovery.', request)
          : this.failure('TRANSFORM_UNSUPPORTED', transaction.projectRoot, 'The Graphic instance transform or playback mode is outside the supported range.', request);
      }
      // Reimport can recover color on a legacy occurrence while preserving edits and placement.
      const replacement = request.partReplacement;
      const replacementInput = replacement && request.shotId ? {
        shotId: request.shotId, layerId: replacement.layerId, partId: replacement.partId,
        source: { kind: 'fla-graphic' as const, animationId: definition.id },
      } : undefined;
      const created = replacement && replacementInput ? {
        project: replacement.autoKey
          ? new CharacterPartAttachmentEventService({ createId: this.createId }).setSource(baseProject, { ...replacementInput, timeMs: request.startTimeMs })
          : new CharacterPartInstanceService().replace(baseProject, replacementInput),
        layer: previousShot?.layers.find(row => row.id === replacement.layerId) ?? null,
      } : existingLayer || !request.shotId
        ? {
            project: restoreColor && existingLayer && request.shotId
              ? this.layerService.restoreFlaOccurrenceColor(baseProject, request.shotId, existingLayer.id, restoreColor)
              : baseProject,
            layer: existingLayer ?? null,
          }
        : this.layerService.createFromAnimation(baseProject, request.shotId, {
        animationId: definition.id,
        requestedLayerId: reserved,
        position: transform!.position,
        startTimeMs: request.startTimeMs,
        firstFrameIndex: playback!.firstFrameIndex,
        playback: playback!.playback,
        transform: transform!.transform,
        flaOccurrence: batch.unit.occurrenceId === null ? undefined : {
          occurrenceId: batch.unit.occurrenceId,
          sourceAddress: batch.unit.sourceAddress!,
          adapterIdentity: batch.unit.adapterIdentity!,
          drawOrder: batch.unit.drawOrder,
          ...(instanceColor ? { instanceColor } : {}),
        },
      });
      if ((existingLayer || (!request.shotId && reused) || (replacement && reused && created.project === baseProject)) && !upgradeStructure && !upgradeSourceEvidence && !restoreColor) {
        const residualPaths = await this.cleanupFiles(transaction.projectRoot, pendingFiles);
        if (residualPaths.length) {
          return this.failure('ROLLBACK_FAILED', transaction.projectRoot, 'The Graphic instance already exists, but staged files need recovery.', request);
        }
        // A reused Definition/occurrence still commits any unsaved editor work.
        if (JSON.stringify(transaction.existingDocument.project) !== JSON.stringify(current.project)) {
          await transaction.save(current.project, current.revision, () => {
            const latest = this.assertCurrentSnapshot(request);
            if (!latest || JSON.stringify(latest.project) !== JSON.stringify(current.project)) {
              throw new ProjectServiceError('PROJECT_SAVE_STALE_REVISION', transaction.projectRoot, 'The Project changed while the reused Graphic was being saved.');
            }
            this.assertCurrentPlan(request);
          });
        }
        return this.success(
          request,
          current.project,
          current.revision,
          current.revision,
          false,
          existingLayer?.source.kind === 'animation' ? existingLayer.source.animationId : definition.id,
          created.layer?.id ?? null,
          batch.groupEditPreview,
          batch.authorPoseReferences,
        );
      }
      let nextProject = ProjectSchema.parse({
        ...created.project,
        updatedAt: this.now().toISOString(),
      });
      if (explicitTarget) nextProject = reconcileExplicitFlaShotEdit(current.project, nextProject);
      const savedDocument = await transaction.save(nextProject, current.revision + 1, () => {
        const latest = this.assertCurrentSnapshot(request);
        if (!latest || JSON.stringify(latest.project) !== JSON.stringify(current.project)) {
          throw new ProjectServiceError('PROJECT_SAVE_STALE_REVISION', transaction.projectRoot, 'The Project changed while the Graphic instance was being saved.');
        }
        this.assertCurrentPlan(request);
      });
      projectSaved = true;
      committedProject = savedDocument.project;
      for (const asset of assets) {
        const assetSha256 = asset.sha256;
        if (!assetSha256) {
          throw new Error('The saved Project does not reference every FLA Graphic frame asset.');
        }
        const check = await checkSavedFlaImageAsset(
          transaction.projectRoot,
          savedDocument.project,
          { assetId: asset.id, sha256: assetSha256 },
          { fileSystem: this.fileSystem, hashService: this.hashService },
        );
        if (check === 'missing') {
          throw new Error('The saved Project does not reference every FLA Graphic frame asset.');
        }
        if (check === 'hash-mismatch') {
          throw new Error('An FLA Graphic frame failed post-save hash verification.');
        }
      }
      return this.success(
        request,
        savedDocument.project,
        current.revision,
        current.revision + 1,
        true,
        definition.id,
        created.layer?.id ?? null,
        batch.groupEditPreview,
        batch.authorPoseReferences,
      );
    } catch (error) {
      if (projectSaved) {
        try {
          await transaction.save(transaction.existingDocument.project, current.revision);
          this.onProjectRollback?.(transaction.projectRoot, {
            ...current,
            dirty: current.dirty ?? JSON.stringify(current.project) !== JSON.stringify(transaction.existingDocument.project),
          }, committedProject!);
        } catch {
          return this.failure('ROLLBACK_FAILED', transaction.projectRoot, 'The FLA Graphic import failed and the Project could not be rolled back safely.', request, {
            currentProject: this.currentSnapshot(transaction.projectRoot)?.project,
            currentRevision: this.currentSnapshot(transaction.projectRoot)?.revision,
          });
        }
      }
      const residualPaths = await this.rollbackFiles(transaction.projectRoot, pendingFiles);
      const cause = error instanceof AtomicWriteCommitRejectedError ? error.cause : error;
      return this.failure(
        residualPaths.length ? 'ROLLBACK_FAILED' : cause instanceof FlaGraphicInstanceCommitError
          ? cause.code : isStaleProjectRevisionError(error)
            ? 'STALE_PROJECT_REVISION' : 'ASSET_COMMIT_FAILED',
        transaction.projectRoot,
        residualPaths.length
          ? 'The FLA Graphic import failed and left files that need recovery.'
          : error instanceof Error ? error.message.slice(0, 1_000) : 'The FLA Graphic import failed.',
        request,
      );
    }
  }

  private assertCurrentPlan(request: FlaGraphicInstanceCommitRequest): void {
    const plan = this.partPreviewService.getPlan(
      request.plan.planId, request.plan.sessionId, request.plan.generation,
    );
    if (!plan || plan.poseIdentity !== request.plan.poseIdentity ||
        (request.plan.unitId === FLA_DEFINITION_UNIT_ID ? plan.target.kind !== 'graphic-symbol'
          : plan.capability !== 'GRAPHIC_INSTANCES_READY' && plan.capability !== 'EDITABLE_PARTS_READY')) {
      throw new FlaGraphicInstanceCommitError(
        'STALE_PLAN', request.projectRoot, 'The FLA source or preview plan changed. Reset the preview and retry.',
      );
    }
  }

  private assertCurrentSnapshot(request: FlaGraphicInstanceCommitRequest): FlaGraphicInstanceProjectSnapshot | null {
    const current = this.currentSnapshot(request.projectRoot);
    if (!current) return null;
    if (
      current.project.id !== request.projectId ||
      current.revision !== request.baseRevision ||
      current.openInstanceId !== request.openInstanceId
    ) {
      throw new FlaGraphicInstanceCommitError(
        'STALE_PROJECT_REVISION',
        request.projectRoot,
        'The Project identity or revision changed before the FLA instance could be saved.',
        { currentProject: current.project, currentRevision: current.revision, openInstanceId: current.openInstanceId ?? undefined },
      );
    }
    return { ...current, project: ProjectSchema.parse(current.project) };
  }

  private currentSnapshot(projectRoot: string): FlaGraphicInstanceProjectSnapshot | null {
    const snapshot = this.getCurrentProjectSnapshot(projectRoot);
    return snapshot ? {
      project: ProjectSchema.parse(snapshot.project),
      revision: snapshot.revision,
      openInstanceId: snapshot.openInstanceId ?? null,
      ...(snapshot.dirty === undefined ? {} : { dirty: snapshot.dirty }),
    } : null;
  }

  private success(
    request: FlaGraphicInstanceCommitRequest,
    project: Project,
    baseRevision: number,
    savedRevision: number,
    projectChanged: boolean,
    animationId: string,
    layerId: string | null,
    groupEditPreview?: FlaGraphicGroupEditPreview,
    authorPoseReferences?: readonly FlaGraphicAuthorPoseReference[],
  ): FlaGraphicInstanceCommitResponse {
    return FlaGraphicInstanceCommitResponseSchema.parse({
      ok: true,
      status: 'completed',
      requestId: request.requestId,
      project,
      projectRoot: request.projectRoot,
      projectId: request.projectId,
      openInstanceId: request.openInstanceId,
      baseRevision,
      savedRevision,
      projectChanged,
      animationId,
      layerId,
      ...(groupEditPreview ? { groupEditPreview } : {}),
      ...(authorPoseReferences?.length ? { authorPoseReferences } : {}),
    });
  }

  private failure(
    code: FlaGraphicInstanceCommitErrorCode,
    projectRoot: string,
    message: string,
    request?: FlaGraphicInstanceCommitRequest,
    extra: {
      currentProject?: Project;
      currentRevision?: number;
      openInstanceId?: number;
    } = {},
  ): FlaGraphicInstanceCommitResponse {
    if (code === 'ROLLBACK_FAILED' && request && !this.recoverySessions.has(request.plan.sessionId)) {
      this.recoverySessions.add(request.plan.sessionId);
      this.onRecoveryRequired?.(request.plan.sessionId);
    }
    return FlaGraphicInstanceCommitResponseSchema.parse({
      ok: false,
      error: {
        code,
        message: message.trim().slice(0, 1_000) || 'The FLA Graphic instance could not be committed.',
        ...(request ? { requestId: request.requestId } : {}),
        projectRoot,
        ...(extra.currentProject ? { currentProject: extra.currentProject } : {}),
        ...(extra.currentRevision !== undefined ? { currentRevision: extra.currentRevision } : {}),
        ...(extra.openInstanceId !== undefined ? { openInstanceId: extra.openInstanceId } : {}),
      },
    });
  }

  private async cleanupFiles(projectRoot: string, files: readonly PendingFrameFile[]): Promise<string[]> {
    return this.rollbackFiles(projectRoot, files);
  }

  private async rollbackFiles(projectRoot: string, files: readonly PendingFrameFile[]): Promise<string[]> {
    return cleanupFlaCommitFiles(this.fileSystem, projectRoot, [...files].reverse());
  }
}

interface FlaGraphicInstanceCommitErrorOptions {
  readonly currentProject?: Project;
  readonly currentRevision?: number;
  readonly openInstanceId?: number;
}

class FlaGraphicInstanceCommitError extends Error {
  readonly currentProject?: Project;
  readonly currentRevision?: number;
  readonly openInstanceId?: number;

  constructor(
    readonly code: FlaGraphicInstanceCommitErrorCode,
    readonly projectRoot: string,
    message: string,
    details: FlaGraphicInstanceCommitErrorOptions = {},
  ) {
    super(message);
    this.name = 'FlaGraphicInstanceCommitError';
    this.currentProject = details.currentProject;
    this.currentRevision = details.currentRevision;
    this.openInstanceId = details.openInstanceId;
  }
}
