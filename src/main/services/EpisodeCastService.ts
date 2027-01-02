import type { EpisodeSheet } from '../../shared/episode-production';
import { nativeFaceRegion } from '../../domain/selectors/nativeFaceRegion';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CharacterService, classifyActorPoseBuckets, evaluateFlaGraphicVisual, isFlaGraphicDefinition,
  type AdaptivePartsCharacter, type Project,
} from '../../domain';
import { flaShapeIrToEditableRegions } from '../../domain/fla-shape-ir';
import { FlaEditableShapeRegionSchema, type FlaEditableShapeRegion } from '../../domain/fla-shape-vector';
import { measureFlaGraphicSubtreeBounds } from '../../domain/fla-graphic-subtree';
import { characterPartSourceBounds } from '../../domain/geometry/characterPartLayout';
import { nativeActionFaceFromVisual } from '../../domain/selectors/nativeActionFace';
import { prepareNativeActionLayers } from '../../domain/selectors/nativeActionLayers';
import {
  fitActorFaceCalibration,
  mergeActorFaceCalibration,
  type ActorFaceCalibrationProfile,
} from '../../domain/services/actorFaceCalibration';

import type { FlaImportService } from './FlaImportService';
import type { FlaGraphicBatchFallback, FlaPartPreviewService } from './FlaPartPreviewService';
import { ActorPosePreviewRequired, FlaGraphicInstanceCommitService, type FrameFallbacks } from './FlaGraphicInstanceCommitService';
import { ProjectService } from './ProjectService';
import { pinSavedFlaImageAsset, savedFlaImagePinsAreLocal, savedFlaImagePinsStillCurrent, type FlaSavedImagePin } from './fla-commit-primitives';
import { HashService } from './HashService';
import { prepareEpisodeActorParts, UnsplittableActorPose } from './episode-actor-parts';
import type { FlaStaticSnapshotRasterizer } from './fla-static-snapshot-render-session';
import { stableRenderTargetId } from './fla-static-snapshot-svg-builder';
import { FLA_PART_PREVIEW_LIMITS } from '../../shared/fla-part-preview-api';
import {
  sharedExpressionLibraryCache,
  type SharedExpressionLibraryCache,
} from './shared-expression-library';

export interface EpisodeCastInput {
  projectRoot: string;
  /** Final assembly is published by the enclosing Main actor-draft owner. */
  deferPublication?: boolean;
  name: string;
  sourcePath: string;
  faceLibraryPath: string;
  extraFaceLibraryPath?: string;
  expressionNames?: readonly string[];
  poses: Record<string, string>;
  /** Only episode-owned transient staging can retry with an extra foundation. */
  basisCandidates?: [string, string][];
  optionalBasisOnly?: boolean;
  referencePose?: string;
  poseViews?: EpisodeSheet['cast'][number]['poseViews'];
  calibrationProfile?: ActorFaceCalibrationProfile;
  productionCache?: import('./ProductionCacheManager').ProductionCacheManager;
  cacheOwner?: string;
  expressionLibraryCache?: SharedExpressionLibraryCache;
  flaImportService: FlaImportService;
  partPreviewService: FlaPartPreviewService;
  rasterizer: FlaStaticSnapshotRasterizer;
  assertSourceAccess?: (source: string, lexicalOnly: boolean) => void;
}
/** Keep the authored ordering of the used poses, including explicit
 * calibration references. A voice-only role still needs an assembly basis. */
export function episodePosePlan(sheet: Pick<EpisodeSheet, 'shots'>, row: EpisodeSheet['cast'][number]) {
  const used = new Set<string>();
  const placeholders = new Set<string>();
  for (const shot of sheet.shots) for (const actor of shot.actors) {
    if (actor.role === row.role) (actor.overlay ? placeholders : used).add(actor.pose);
  }
  if (row.referencePose) used.add(row.referencePose);
  for (const alias of used) if (!Object.hasOwn(row.poses, alias)) throw Error('缺少姿势：' + alias);
  const entries = Object.entries(row.poses);
  const preferred = (alias: string) => row.poseViews?.[alias] === 'front' ||
    Object.hasOwn(row.calibrationProfile?.poseOverrides ?? {}, alias);
  if (!used.size) {
    if (!placeholders.size) return { poses: row.poses };
    // No authored action is required. Find an actual assembly basis among
    // the alternatives; a missing alias must not veto another valid basis.
    const candidates = entries.sort(([a], [b]) => Number(preferred(b)) - Number(preferred(a)) ||
      Number(placeholders.has(a)) - Number(placeholders.has(b)));
    return { poses: Object.fromEntries(candidates), optionalBasisOnly: true };
  }
  return {
    poses: Object.fromEntries(entries.filter(([alias]) => used.has(alias))),
    basisCandidates: entries.filter(([alias]) => !used.has(alias))
      .sort(([a], [b]) => Number(preferred(b)) - Number(preferred(a))).slice(0, 4),
  };
}

// Derived PNGs have stable content identities even when parallel assembly
// finishes in a different order after a restart. Binding IDs remain private.
export function expressionImageId(hash: string) {
  return [hash.slice(0, 8), hash.slice(8, 12), '8' + hash.slice(13, 16),
    'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

type Bounds = { x: number; y: number; width: number; height: number };
type Pose = { animationId: string; actionId: string; width: number; height: number; bounds: Bounds;
  placement: { offsetX: number; offsetY: number; scale: number } };

// Single-pass inspection without JSZip temp archive recompression (#2728).
// Single-key 60-frame held root poses are shortened in-memory during frame batch build.
type StageSample = (stage: string, rssBytes?: number) => void;
async function inspectActorSourceSinglePass(input: EpisodeCastInput, sample: StageSample) {
  const { flaImportService, sourcePath } = input;
  const inspection = await flaImportService.inspectSource(
    sourcePath,
    randomUUID(),
    undefined,
    undefined,
    input.assertSourceAccess,
    { singlePassStructure: true, actorSymbols: Object.values(input.poses), optionalBasisOnly: input.optionalBasisOnly, onSample: sample },
  );
  if (!inspection.ok) throw Error(inspection.error.message);
  const session = flaImportService.getSession(inspection.sessionId);
  if (!session?.sourceBytes) {
    flaImportService.releaseSession(inspection.sessionId);
    throw Error('原件会话已失效');
  }
  const sourceSha256 = session.originalSourceSha256 ?? session.ir.source.sha256;
  const inspectionInfo = {
    parser: session.ir.source.parser.package,
    symbolCount: session.ir.symbolTimelines?.length ?? 0,
    recovered: inspection.trace?.recoveryApplied ?? false,
    fallback: !session.actorSource,
  };
  return { sessionId: inspection.sessionId, sourceSha256, inspectionInfo };
}
class UnsplittableEpisodeBasis extends ActorPosePreviewRequired {
  remaining?: Record<string, string>;
}

async function importPoses(input: EpisodeCastInput, projectService: ProjectService, sample: StageSample) {
  const { projectRoot, flaImportService, partPreviewService } = input;
  const { sessionId, inspectionInfo, sourceSha256 } = await inspectActorSourceSinglePass(input, sample);
  const sampled: string[] = [];
  const drawing = { vectors: 0, svgFallbacks: 0, reused: 0, editableParts: 0, rasterizedFrames: 0,
    frameSvgBytes: 0, frames: { structure: 0, 'local-fallback': 0, cropped: 0 },
    writtenFallbacks: {} as Record<string, number>, frameFallbacks: {} as FrameFallbacks };
  const candidates: { alias: string; animationId: string; rank: number; artwork: Pick<FlaGraphicBatchFallback, 'sourceRef' | 'vector'>[] }[] = [];
  const originalFaces = new Set<string>();
  try {
    const session = flaImportService.getSession(sessionId);
    if (!session?.sourceBytes) throw Error('原件会话已失效');
    const renderTargetId = stableRenderTargetId(session.sourceBytes, 'scene\u0000timeline\u00000');
    const previewPlan = async (generation: number) => {
      const preview = await partPreviewService.preview({
        format: 'fla-part-preview', version: 1, requestId: randomUUID(), sessionId, generation,
        purpose: 'graphic-instance', target: { renderTargetId, selectedFrameIndex: 0 },
      });
      if (!preview.ok) throw Error(preview.error.message);
      if (preview.capability !== 'GRAPHIC_INSTANCES_READY') throw Error('原件未提供可拆的元件实例');
      const current = partPreviewService.getPlan(preview.planId, sessionId, generation);
      if (!current) throw Error('导入计划已失效');
      return current;
    };
    let plan = await previewPlan(1);
    let remaining: Record<string, string> | undefined;
    if (input.optionalBasisOnly) {
      const available = new Set(plan.units.map(unit => unit.sourceSymbolId));
      const entries = Object.entries(input.poses);
      const selected = entries.filter(([, symbol]) => available.has(symbol)).slice(0, 4);
      const tail = entries.slice(entries.indexOf(selected.at(-1)!) + 1);
      if (selected.length && tail.length) remaining = Object.fromEntries(tail);
      input = { ...input, poses: Object.fromEntries(selected) };
    }
    const original = await projectService.create(projectRoot, { name: input.name });
    let project = original.project;
    const commit = new FlaGraphicInstanceCommitService({
      projectService, partPreviewService, getCurrentProjectSnapshot: () => null,
    });
    const graphicActions: { name: string; animationId: string }[] = [];
    await projectService.transact(original.projectRoot, async transaction => {
      for (const [alias, symbol] of Object.entries(input.poses)) {
        // Slow poses can outlive one preview. Re-plan on the same inspected
        // session between poses, without reviving a cancelled or replaced plan.
        // Committing the generated assets checks the plan again after drawing.
        // Reserve a batch for drawing and another for validating and saving.
        if (graphicActions.length && Date.parse(plan.expiresAt) - Date.now() <= 2 * FLA_PART_PREVIEW_LIMITS.maxBatchWallTimeMs) {
          if (!partPreviewService.getPlan(plan.planId, sessionId, plan.generation)) throw Error('导入计划已失效');
          plan = await previewPlan(plan.generation + 1);
        }
        const unit = plan.units.find(row => row.sourceSymbolId === symbol);
        if (!unit) throw Error('缺少姿势：' + symbol);
        const artwork: typeof candidates[number]['artwork'] = [];
        const response = await commit.stageActorPose(transaction, project,
          { sessionId, planId: plan.planId, generation: plan.generation, poseIdentity: plan.poseIdentity, unitId: unit.unitId },
          { sampleSingleHeldFrameZero: true, onActorDrawing: result => {
            if (result.sampled) sampled.push(symbol);
            drawing.vectors += result.vectors;
            drawing.svgFallbacks += result.svgFallbacks;
            drawing.rasterizedFrames += result.rasterizedFrames;
            drawing.reused += result.reused;
            for (const { sourceRef, vector } of result.isolated) if (vector) artwork.push({ sourceRef, vector });
          } },
        );
        drawing.frameSvgBytes += response.frameSvgBytes;
        for (const [reason, count] of Object.entries(response.writtenFallbacks))
          drawing.writtenFallbacks[reason] = (drawing.writtenFallbacks[reason] ?? 0) + count;
        for (const [reason, entry] of Object.entries(response.frameFallbacks)) {
          const total = drawing.frameFallbacks[reason] ??= { frames: 0, bytes: 0 };
          total.frames += entry.frames;
          total.bytes += entry.bytes;
        }
        sample('pose');
        project = response.project;
        graphicActions.push({ name: alias, animationId: response.animationId });
        const definition = project.animations.find(item => item.id === response.animationId);
        if (!definition || !isFlaGraphicDefinition(definition) || !definition.structure) continue;
        for (const frame of definition.frames) drawing.frames[frame.drawMode ?? 'cropped']++;
        const view = input.poseViews?.[alias] ?? (/背影|背对|背面|^back$/iu.test(symbol) ? 'back'
          : /侧脸|侧面|profile/iu.test(symbol) ? 'profile' : undefined);
        if (view === 'back' || view === 'covered') originalFaces.add(alias);
        const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' });
        const located = visual && !originalFaces.has(alias) && nativeActionFaceFromVisual(visual, project.assets);
        let rank = 0;
        if (located && visual && prepareNativeActionLayers(visual, located.path)) {
          const visibility = nativeFaceRegion(visual, located, definition.structure)?.a ?? 0;
          rank = (input.referencePose === alias ? 10 : Object.hasOwn(input.calibrationProfile?.poseOverrides ?? {}, alias) ? 8 :
            view === 'mouth-covered' ? 1 : view === 'profile' ? 2 : view === 'front' ? 6 : 4) + visibility;
        }
        candidates.push({ alias, animationId: definition.id, rank, artwork });
      }
    });
    // Choose the assembly basis independently of the sheet order, including
    // when an otherwise good reference has only one unsplittable drawing.
    let basis: typeof candidates[number] | undefined;
    for (const candidate of candidates.sort((a, b) => b.rank - a.rank)) {
      const definition = project.animations.find(item => item.id === candidate.animationId);
      if (!definition || !isFlaGraphicDefinition(definition)) continue;
      // Extract editable contours only for the chosen assembly basis.
      const regions = new Map<string, FlaEditableShapeRegion>();
      for (const art of candidate.artwork) {
        if (art.vector?.regions.length !== 1) continue;
        const region = art.vector.regions[0]!;
        if (region.fill.kind !== 'solid' || region.fill.opacity !== 1 || region.strokes.length ||
            !region.contours.length || !region.contours.every(c => c.closed)) continue;
        const [editable] = flaShapeIrToEditableRegions(art.vector);
        const parsed = FlaEditableShapeRegionSchema.safeParse({ ...editable, sourceShapeRef: art.sourceRef });
        if (parsed.success) regions.set(art.sourceRef, parsed.data);
      }
      const parts = await prepareEpisodeActorParts({
        project, definition, name: input.name, poses: input.poses, sourceSha256, baseRegions: regions,
        referenceSymbol: input.poses[candidate.alias]!,
        owner: input.cacheOwner ?? project.id, productionCache: input.productionCache,
      }).catch(error => {
        if (error instanceof UnsplittableActorPose) return undefined;
        throw error;
      });
      if (!parts) continue;
      project = new CharacterService().createAdaptiveParts(project, { ...parts, graphicActions });
      basis = candidate;
      break;
    }
    if (!basis) {
      const preferred = candidates[0];
      const definition = preferred && project.animations.find(item => item.id === preferred.animationId);
      if (definition && isFlaGraphicDefinition(definition) && definition.source.renderTargetId &&
          definition.source.sha256 === sourceSha256 && definition.source.sourceLibraryItemName) {
        const failure = new UnsplittableEpisodeBasis({ kind: 'fla.inspect.preview', sourceSha256,
          candidateId: definition.source.renderTargetId, symbol: definition.source.sourceLibraryItemName,
          frameIndex: definition.frames[0]!.sourceFrameIndex, frameCount: definition.frames.length });
        failure.remaining = remaining;
        throw failure;
      }
      throw Error('没有可拆的底稿');
    }
    const first = project.characters[0];
    if (first?.mode === 'adaptive-parts') for (const action of first.actions ?? []) {
      if (!('kind' in action) && originalFaces.has(action.name)) action.preserveOriginalFace = true;
    }
    if (first?.mode === 'adaptive-parts') drawing.editableParts = first.parts.filter(part =>
      part.visualSource?.kind === 'fla-graphic' && part.visualSource.regionVector).length;
    return { project, sourceSha256, sampled, inspectionInfo, drawing, basis: { alias: basis.alias, animationId: basis.animationId }, originalFaces };
  } finally {
    partPreviewService.invalidateSession(sessionId);
    flaImportService.releaseSession(sessionId);
  }
}

export interface EpisodeCastReceipt {
  readonly name: string;
  readonly sourceSha256: string;
  readonly sampledFirstFrame: string[];
  readonly referencePose?: string;
  readonly faceSourceHashes?: readonly string[];
  readonly needsFaceCalibration?: boolean;
  readonly partCount: number;
  readonly elapsedMs: number;
  readonly poseLayers?: Record<string, NonNullable<EpisodeCastReceipt['poseBuckets']> | 'original'>;
  readonly poseBuckets?: {
    readonly backStaticCount: number;
    readonly dynamicCount: number;
    readonly frontOccluderCount: number;
  };
  readonly timings?: {
    readonly sourceReadMs?: number;
    readonly preflightMs?: number;
    readonly parseMs?: number;
    readonly inspectAndPosesMs: number;
    readonly faceInstallMs: number;
    readonly saveMs: number;
    readonly totalMs: number;
  };
  readonly inspection?: { parser: string; symbolCount: number; recovered: boolean; fallback: boolean };
  readonly windowsCreated?: { parser: number; snapshot?: number };
  readonly windowRequests?: { parser: number; snapshot?: number };
  readonly drawing?: { frames?: Record<'structure' | 'local-fallback' | 'cropped', number>;
    frameFallbacks?: FrameFallbacks; writtenFallbacks?: Record<string, number>; frameSvgBytes?: number; vectors: number; svgFallbacks: number; reused: number; editableParts: number; rasterizedFrames?: number };
  readonly missingFaceParts?: readonly string[];
  readonly endRssBytes?: number;
  readonly sampledPeakRssBytes?: number;
  readonly rssScope?: 'process-at-assembly-stages';
}

export async function assembleT01Actor(input: EpisodeCastInput) {
  const start = performance.now();
  const createdParserStart = input.flaImportService.parserWindowsCreated;
  const createdSnapshotStart = input.rasterizer.snapshotWindowsCreated;
  const parserStart = input.flaImportService.parserWindowRequests;
  const snapshotStart = input.rasterizer.snapshotWindowRequests;
  const service = new ProjectService();
  let sampledPeakRssBytes = process.memoryUsage.rss();
  const stages: Record<string, number> = {};
  const sample: StageSample = (stage, rssBytes = process.memoryUsage.rss()) => {
    sampledPeakRssBytes = Math.max(sampledPeakRssBytes, rssBytes);
    stages[stage] = performance.now();
  };
  // A shot may only use an unsplittable silhouette. Retry only when that
  // selection cannot provide a basis, never in response to authorization or
  // drawing failures. Each try is private to the existing staging owner.
  const assembled = await importPoses(input, service, sample).catch(async error => {
    if (!(error instanceof UnsplittableEpisodeBasis)) throw error;
    // For stills the first four poses are alternatives, not required actions.
    // Advance to a fresh batch only when all selected poses proved unsplittable.
    let remaining = error.remaining;
    while (remaining) {
      const attempt = { ...input, poses: remaining,
        projectRoot: path.join(path.dirname(input.projectRoot), randomUUID() + '.pandastage') };
      try {
        const result = await importPoses(attempt, service, sample);
        if (result.sourceSha256 !== error.preview.sourceSha256) throw Error('装配原件已变化');
        input = attempt;
        return result;
      } catch (failure) {
        if (failure instanceof Error && failure.message === '没有可用的装配姿势。') break;
        if (!(failure instanceof UnsplittableEpisodeBasis)) throw failure;
        if (failure.preview.sourceSha256 !== error.preview.sourceSha256) throw Error('装配原件已变化');
        remaining = failure.remaining;
      }
    }
    for (const [alias, symbol] of input.basisCandidates ?? []) {
      const attempt = { ...input, poses: { ...input.poses, [alias]: symbol },
        projectRoot: path.join(path.dirname(input.projectRoot), randomUUID() + '.pandastage') };
      try {
        const result = await importPoses(attempt, service, sample);
        if (result.sourceSha256 !== error.preview.sourceSha256) throw Error('装配原件已变化');
        input = attempt;
        return result;
      } catch (failure) {
        if (!(failure instanceof UnsplittableEpisodeBasis) &&
            !(failure instanceof Error && failure.message === '缺少姿势：' + symbol)) throw failure;
      }
    }
    throw error;
  });
  const { project, sourceSha256, sampled, inspectionInfo, drawing, basis, originalFaces } = assembled;
  sample('assembled');
  const posesDone = performance.now();
  const actor = project.characters[0];
  if (actor?.mode !== 'adaptive-parts') throw Error('原件未装配为分层演员');
  const poses: Record<string, Pose> = {};
  for (const action of actor.actions ?? []) {
    if ('kind' in action) continue;
    const definition = project.animations.find(row => row.id === action.animationId);
    if (!definition || !isFlaGraphicDefinition(definition)) throw Error('动作元件缺失');
    const { width, height } = definition.source.canvas;
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' });
    const bounds = (visual && measureFlaGraphicSubtreeBounds(visual, project.assets)) ?? { x: 0, y: 0, width, height };
    poses[action.name] = { actionId: action.id, animationId: definition.id, width, height, bounds, placement: action.placement };
  }
  const actionIds = Object.fromEntries(Object.entries(poses).map(([name, pose]) => [name, pose.actionId]));
  if (input.calibrationProfile?.sourceFingerprint && input.calibrationProfile.sourceFingerprint !== sourceSha256) {
    throw Error('校准对应的演员原件已改变，请重新确认：' + input.name);
  }
  const faceStart = performance.now();
  const faceSourceHashes: string[] = [];
  const { mouthPartId, expressionIds, needsFaceCalibration, missing } = originalFaces.has(basis.alias)
    ? { mouthPartId: undefined, expressionIds: {}, needsFaceCalibration: true, missing: ['脸底'] }
    : await installFace(input, project, actor, basis.alias, basis.animationId, faceSourceHashes);
  sample('face');
  const faceDone = performance.now();
  const poseBuckets = classifyActorPoseBuckets(actor.parts, {
    facePartId: actor.faceBinding?.targetPartId, mouthPartId,
  });
  const poseLayers: NonNullable<EpisodeCastReceipt['poseLayers']> = {};
  const face = actor.parts.find(p => p.partId === actor.faceBinding?.targetPartId)?.visualSource;
  const faceDefinition = project.animations.find(item => item.id === basis.animationId);
  const faceVisual = faceDefinition && isFlaGraphicDefinition(faceDefinition) &&
    evaluateFlaGraphicVisual({ definition: faceDefinition, frameOrdinal: 0, mode: 'instance' });
  const reference = faceVisual && face?.kind === 'fla-graphic'
    ? nativeActionFaceFromVisual(faceVisual, project.assets, undefined, face.nodePath) : undefined;
  for (const [name, pose] of Object.entries(poses)) {
    if (originalFaces.has(name)) { poseLayers[name] = 'original'; continue; }
    const definition = project.animations.find(item => item.id === pose.animationId);
    if (!definition || !isFlaGraphicDefinition(definition)) continue;
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' });
    const boundPath = face?.kind === 'fla-graphic' && face.animationId === pose.animationId ? face.nodePath : undefined;
    const located = visual && nativeActionFaceFromVisual(visual, project.assets, reference, boundPath);
    const prepared = visual && located && prepareNativeActionLayers(visual, located.path, !actor.faceBinding?.keepBase);
    poseLayers[name] = prepared ? { ...prepared.counts, dynamicCount: prepared.counts.dynamicCount + Number(!!mouthPartId) } : 'original';
  }
  const saveStart = performance.now();
  const hashes = new HashService();
  const pins: FlaSavedImagePin[] = [];
  for (const asset of project.assets) {
    const pin = asset.kind === 'image' && asset.sha256 &&
      await pinSavedFlaImageAsset(input.projectRoot, project, { assetId: asset.id, sha256: asset.sha256 }, hashes);
    if (!pin) throw Error('装配素材已变化，未提交演员');
    pins.push(pin);
  }
  if (!await savedFlaImagePinsAreLocal(pins)) throw Error('装配素材不在本机');
  const assertPrepared = () => {
    if (!savedFlaImagePinsStillCurrent(pins)) throw Error('装配素材已变化，未提交演员');
    input.assertSourceAccess?.(input.sourcePath, false);
  };
  assertPrepared();
  const saved = input.deferPublication ? { project, projectRoot: input.projectRoot }
    : await service.transact(input.projectRoot, transaction => transaction.save(project, 1, assertPrepared));
  const saveDone = performance.now();
  const endRssBytes = process.memoryUsage.rss();
  sample('save', endRssBytes);
  const { assets, animations, characters, voiceProfiles } = saved.project;
  const receipt: EpisodeCastReceipt = {
    name: input.name,
    sourceSha256,
    sampledFirstFrame: sampled, faceSourceHashes,
    ...(actor.faceBinding && { referencePose: basis.alias }),
    ...(needsFaceCalibration && { needsFaceCalibration }),
    partCount: actor.parts.length,
    poseLayers,
    poseBuckets: {
      backStaticCount: poseBuckets.backStatic.length,
      dynamicCount: poseBuckets.dynamic.length,
      frontOccluderCount: poseBuckets.frontOccluders.length,
    },
    timings: {
      ...(stages.read && stages.preflight && stages.parse ? {
        sourceReadMs: Math.round(stages.read - start),
        preflightMs: Math.round(stages.preflight - stages.read),
        parseMs: Math.round(stages.parse - stages.preflight),
      } : {}),
      inspectAndPosesMs: Math.round(posesDone - start),
      faceInstallMs: Math.round(faceDone - faceStart),
      saveMs: Math.round(saveDone - saveStart),
      totalMs: Math.round(saveDone - start),
    },
    inspection: inspectionInfo,
    windowsCreated: { parser: input.flaImportService.parserWindowsCreated - createdParserStart,
      ...(createdSnapshotStart !== undefined && { snapshot: input.rasterizer.snapshotWindowsCreated! - createdSnapshotStart }) },
    windowRequests: { parser: input.flaImportService.parserWindowRequests - parserStart,
      ...(snapshotStart !== undefined && { snapshot: input.rasterizer.snapshotWindowRequests! - snapshotStart }) },
    drawing,
    ...(missing.length ? { missingFaceParts: missing } : {}),
    endRssBytes,
    sampledPeakRssBytes,
    rssScope: 'process-at-assembly-stages',
    elapsedMs: Math.round(saveDone - start),
  };
  return { project: saved.project, projectRoot: saved.projectRoot, revision: 1, ...(input.deferPublication && { assertPrepared }), characterId: actor.id,
    actionIds, expressionIds, mouthPartId, poses, delta: { assets, animations, characters, voiceProfiles }, receipt };
}

async function installFace(input: EpisodeCastInput, project: Project, actor: AdaptivePartsCharacter, firstPoseKey: string, animationId: string, faceSourceHashes: string[]) {
  const definition = project.animations.find(item => item.id === animationId);
  if (!definition || !isFlaGraphicDefinition(definition)) throw Error('缺少脸底所在动作');
  const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' });
  const native = visual && nativeActionFaceFromVisual(visual, project.assets);
  const face = actor.parts.find(part => {
    const source = part.visualSource;
    return native && source?.kind === 'fla-graphic' && source.nodePath?.length &&
      source.nodePath.every((id, i) => native.path[i] === id);
  }) ?? actor.parts.find(part => /^(脸|头)$/.test(part.displayName ?? ''));
  if (!face) {
    return { expressionIds: {}, mouthPartId: undefined, needsFaceCalibration: true, missing: ['脸底'] };
  }

  const exprCache = input.expressionLibraryCache ?? sharedExpressionLibraryCache;
  const images: Record<string, string> = Object.create(null);
  async function attachImage(entry: { key: string; width: number; height: number; pngBytes: Uint8Array; sha256: string }) {
    const id = expressionImageId(entry.sha256);
    const existing = project.assets.find(asset => asset.id === id);
    if (existing) {
      if (existing.kind !== 'image' || existing.sha256 !== entry.sha256 ||
          existing.width !== entry.width || existing.height !== entry.height) throw Error('表情素材身份冲突');
      return id;
    }
    const relativePath = 'assets/' + id + '.png';
    await writeFile(path.join(input.projectRoot, relativePath), entry.pngBytes, { flag: 'wx' });
    project.assets.push({
      id,
      name: input.name + ' ' + entry.key,
      relativePath,
      kind: 'image',
      mimeType: 'image/png',
      width: entry.width,
      height: entry.height,
      usage: 'uncategorized',
      keywords: [],
      sha256: entry.sha256,
    });
    return id;
  }

  const coreExpressions = await exprCache.loadCoreExpressions({
    faceLibraryPath: input.faceLibraryPath,
    names: input.expressionNames,
    rasterizer: input.rasterizer,
    productionCache: input.productionCache,
    cacheOwner: input.cacheOwner ?? project.id,
    assertSourceAccess: input.assertSourceAccess,
  });
  faceSourceHashes.push(coreExpressions.sourceSha256);
  for (const entry of Object.values(coreExpressions.images)) {
    images[entry.key] = await attachImage(entry);
  }
  const { 闭口: closed, 张口: opened, 大张口: wide } = coreExpressions.mouthPoses;
  const mouth = closed ? { closed: await attachImage(closed), open: opened && await attachImage(opened),
    wide: wide && await attachImage(wide) } : undefined;

  // A pose name is an alias chosen by the sheet author, not an actor identity.
  const autoFitted = visual
    ? fitActorFaceCalibration({ visual, assets: project.assets, poseKey: firstPoseKey })
    : undefined;
  const calibrated = autoFitted && input.calibrationProfile
    ? mergeActorFaceCalibration(autoFitted, input.calibrationProfile, firstPoseKey)
    : autoFitted;
  // The importer already measured this actor's own part. For an unlabelled
  // face keep an editable placement and flag only that actor for adjustment.
  const bounds = !calibrated && characterPartSourceBounds(face, project.animations, project.assets);
  const crop = bounds || face.imageMapping?.crop;
  const origin = face.restTransform;
  const x = calibrated?.centerX ?? (crop ? crop.x + crop.width / 2 : origin.tx);
  const y = calibrated?.centerY ?? (crop ? crop.y + crop.height / 2 : origin.ty);
  const fittedScale = crop ? Math.min(crop.width / 156, crop.height / 142) : Math.hypot(origin.a, origin.b);
  const scale = calibrated?.scale ?? Math.max(0.15, Math.min(4, fittedScale));
  const x0 = x - 61 * scale, y0 = y - 54 * scale;
  const restTransform = { a: scale / 2, b: 0, c: 0, d: scale / 2, tx: x0 + 32 * scale, ty: y0 + 74 * scale };
  const mouthPartId = mouth ? randomUUID() : undefined;
  if (mouthPartId && mouth) {
    const width = 144, height = 76;
    actor.parts.splice(actor.parts.indexOf(face) + 1, 0, {
      partId: mouthPartId, displayName: '嘴', drawOrder: 0, source: { kind: 'manual', sourceId: mouth.closed },
      assetId: mouth.closed, imageMapping: { sourceWidth: width, sourceHeight: height, crop: { x: 0, y: 0, width, height }, exportScale: 1 },
      restTransform, sourceRestTransform: { ...restTransform }, visible: true,
    });
    actor.parts.forEach((part, i) => { part.drawOrder = i; });
    const rest = randomUUID(), open = mouth.open ? randomUUID() : rest, largest = mouth.wide ? randomUUID() : open, target = { kind: 'mouth' as const, partId: mouthPartId };
    actor.mouthPoseSet = {
      poses: [
        { id: rest, name: '闭口', target, source: { kind: 'image', assetId: mouth.closed } },
        ...(mouth.open ? [{ id: open, name: '张口', target, source: { kind: 'image' as const, assetId: mouth.open } }] : []),
        ...(mouth.wide ? [{ id: largest, name: '大张口', target, source: { kind: 'image' as const, assetId: mouth.wide } }] : []),
      ],
      driveMode: 'mouth-poses', restPoseId: rest, analyzerMapping: { rest, open, closed: rest, wide: largest, round: open },
    };
  }
  const anchorRect = { x: x0 - 5 * scale, y: y0 - 5 * scale, width: 132 * scale, height: 82 * scale };
  actor.faceBinding = { targetPartId: face.partId, replacePartIds: [], keepBase: true, anchorRect,
    placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false } };
  if (input.calibrationProfile) {
    actor.faceCalibration = { ...input.calibrationProfile,
      ...(calibrated && { installedPose: firstPoseKey }) };
  }
  const missing = [...coreExpressions.missing];
  if (input.extraFaceLibraryPath) {
    const extraExpressions = await exprCache.loadExtraExpressions({
      extraFaceLibraryPath: input.extraFaceLibraryPath,
      names: input.expressionNames?.filter(name => !images[name]),
      rasterizer: input.rasterizer,
      productionCache: input.productionCache,
      cacheOwner: input.cacheOwner ?? project.id,
      assertSourceAccess: input.assertSourceAccess,
    });
    faceSourceHashes.push(extraExpressions.sourceSha256);
    missing.push(...extraExpressions.missing);
    for (const entry of Object.values(extraExpressions.images)) images[entry.key] = await attachImage(entry);
  }
  const expressions = Object.keys(images);
  if (!expressions.length) missing.push('表情');
  for (const name of input.expressionNames ?? []) if (!images[name] && !missing.includes(name)) missing.push(name);
  actor.expressions = expressions.map(name => ({ id: randomUUID(), name, assetId: images[name]! }));
  if (actor.expressions.length) actor.defaultExpressionId = actor.expressions[0]!.id;
  const expressionIds: Record<string, string> = Object.fromEntries(actor.expressions.map(row => [row.name, row.id]));
  return { mouthPartId, expressionIds, needsFaceCalibration: !calibrated, missing };
}
