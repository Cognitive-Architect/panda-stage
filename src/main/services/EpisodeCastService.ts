import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CharacterService, ProjectSchema, classifyActorPoseBuckets, evaluateFlaGraphicVisual, isFlaGraphicDefinition,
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
import type { FlaPartPreviewService } from './FlaPartPreviewService';
import { FlaGraphicInstanceCommitService } from './FlaGraphicInstanceCommitService';
import { ProjectService } from './ProjectService';
import { prepareEpisodeActorParts } from './episode-actor-parts';
import type { FlaStaticSnapshotRasterizer } from './fla-static-snapshot-render-session';
import { stableRenderTargetId } from './fla-static-snapshot-svg-builder';
import { FLA_PART_PREVIEW_LIMITS } from '../../shared/fla-part-preview-api';
import {
  sharedExpressionLibraryCache,
  type SharedExpressionLibraryCache,
} from './shared-expression-library';

export interface EpisodeCastInput {
  projectRoot: string;
  name: string;
  sourcePath: string;
  faceLibraryPath: string;
  extraFaceLibraryPath?: string;
  expressionNames?: readonly string[];
  poses: Record<string, string>;
  calibrationProfile?: ActorFaceCalibrationProfile;
  productionCache?: import('./ProductionCacheManager').ProductionCacheManager;
  cacheOwner?: string;
  expressionLibraryCache?: SharedExpressionLibraryCache;
  flaImportService: FlaImportService;
  partPreviewService: FlaPartPreviewService;
  rasterizer: FlaStaticSnapshotRasterizer;
  assertSourceAccess?: (source: string, lexicalOnly: boolean) => void;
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
    { singlePassStructure: true, actorSymbols: Object.values(input.poses), onSample: sample },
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
async function importPoses(input: EpisodeCastInput, projectService: ProjectService, sample: StageSample) {
  const { projectRoot, flaImportService, partPreviewService } = input;
  const { sessionId, inspectionInfo, sourceSha256 } = await inspectActorSourceSinglePass(input, sample);
  const sampled: string[] = [];
  const drawing = { vectors: 0, svgFallbacks: 0, reused: 0, editableParts: 0, rasterizedFrames: 0 };
  const baseRegions = new Map<string, FlaEditableShapeRegion>();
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
    const original = await projectService.create(projectRoot, { name: input.name });
    let project = original.project;
    let revision = 0;
    const commit = new FlaGraphicInstanceCommitService({
      projectService, partPreviewService, getCurrentProjectSnapshot: root => root === original.projectRoot
        ? { project, revision, openInstanceId: 1 } : null,
    });
    const graphicActions: { name: string; animationId: string }[] = [];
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
      const response = await commit.commit(
        {
          format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(), projectRoot: original.projectRoot,
          projectId: project.id, baseRevision: revision, openInstanceId: 1, startTimeMs: 0,
          plan: { sessionId, planId: plan.planId, generation: plan.generation, poseIdentity: plan.poseIdentity, unitId: unit.unitId },
        },
        { sampleSingleHeldFrameZero: true, onActorDrawing: result => {
          if (result.sampled) sampled.push(symbol);
          drawing.vectors += result.vectors;
          drawing.svgFallbacks += result.svgFallbacks;
          drawing.rasterizedFrames += result.rasterizedFrames;
          drawing.reused += result.reused;
          // The base actor is split from pose zero only. Preserve complete
          // multi-paint shapes as artwork rather than extracting a single fill.
          if (!graphicActions.length) for (const art of result.isolated) {
            if (art.vector?.regions.length !== 1) continue;
            const region = art.vector.regions[0]!;
            if (region.fill.kind !== 'solid' || region.fill.opacity !== 1 || region.strokes.length ||
                !region.contours.length || !region.contours.every(c => c.closed)) continue;
            const [editable] = flaShapeIrToEditableRegions(art.vector);
            const parsed = FlaEditableShapeRegionSchema.safeParse({ ...editable, sourceShapeRef: art.sourceRef });
            if (parsed.success) baseRegions.set(art.sourceRef, parsed.data);
          }
        } },
      );
      if (!response.ok) throw Error(symbol + '：' + response.error.code + ' ' + response.error.message);
      sample('pose');
      project = response.project;
      revision = response.savedRevision;
      graphicActions.push({ name: alias, animationId: response.animationId });
    }
    const base = project.animations.find(item => item.id === graphicActions[0]?.animationId);
    if (!base || !isFlaGraphicDefinition(base) || !base.structure) throw Error('没有可拆的底稿');
    const parts = await prepareEpisodeActorParts({
      project, definition: base, name: input.name, poses: input.poses, sourceSha256, baseRegions,
      owner: input.cacheOwner ?? project.id, productionCache: input.productionCache,
    });
    project = new CharacterService().createAdaptiveParts(project, { ...parts, graphicActions });
    const first = project.characters[0];
    if (first?.mode === 'adaptive-parts') drawing.editableParts = first.parts.filter(part =>
      part.visualSource?.kind === 'fla-graphic' && part.visualSource.regionVector).length;
    return { project, revision, sourceSha256, sampled, inspectionInfo, drawing };
  } finally {
    partPreviewService.invalidateSession(sessionId);
    flaImportService.releaseSession(sessionId);
  }
}

export interface EpisodeCastReceipt {
  readonly name: string;
  readonly sourceSha256: string;
  readonly sampledFirstFrame: string[];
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
  readonly drawing?: { vectors: number; svgFallbacks: number; reused: number; editableParts: number; rasterizedFrames?: number };
  readonly missingFaceParts?: readonly string[];
  readonly endRssBytes?: number;
  readonly sampledPeakRssBytes?: number;
  readonly rssScope?: 'process-at-assembly-stages';
}

export async function assembleT01Actor(input: EpisodeCastInput) {
  const start = performance.now();
  const service = new ProjectService();
  let sampledPeakRssBytes = process.memoryUsage.rss();
  const stages: Record<string, number> = {};
  const sample: StageSample = (stage, rssBytes = process.memoryUsage.rss()) => {
    sampledPeakRssBytes = Math.max(sampledPeakRssBytes, rssBytes);
    stages[stage] = performance.now();
  };
  const { project, revision, sourceSha256, sampled, inspectionInfo, drawing } = await importPoses(input, service, sample);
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
  const { mouthPartId, expressionIds, needsFaceCalibration, missing } = await installFace(input, project, actor);
  sample('face');
  const faceDone = performance.now();
  const poseBuckets = classifyActorPoseBuckets(actor.parts, {
    facePartId: actor.faceBinding?.targetPartId, mouthPartId,
  });
  const poseLayers: NonNullable<EpisodeCastReceipt['poseLayers']> = {};
  const face = actor.parts.find(p => p.partId === actor.faceBinding?.targetPartId)?.visualSource;
  let reference: ReturnType<typeof nativeActionFaceFromVisual>;
  for (const [name, pose] of Object.entries(poses)) {
    const definition = project.animations.find(item => item.id === pose.animationId);
    if (!definition || !isFlaGraphicDefinition(definition)) continue;
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' });
    const boundPath = face?.kind === 'fla-graphic' && face.animationId === pose.animationId ? face.nodePath : undefined;
    const located = visual && nativeActionFaceFromVisual(visual, project.assets, reference, boundPath);
    if (located && boundPath) reference = located;
    const prepared = visual && located && prepareNativeActionLayers(visual, located.path, !actor.faceBinding?.keepBase);
    poseLayers[name] = prepared ? { ...prepared.counts, dynamicCount: prepared.counts.dynamicCount + Number(!!mouthPartId) } : 'original';
  }
  const saveStart = performance.now();
  const saved = await service.save(input.projectRoot, ProjectSchema.parse(project), revision + 1);
  const saveDone = performance.now();
  const endRssBytes = process.memoryUsage.rss();
  sample('save', endRssBytes);
  const { assets, animations, characters, voiceProfiles } = saved.project;
  const receipt: EpisodeCastReceipt = {
    name: input.name,
    sourceSha256,
    sampledFirstFrame: sampled,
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
    drawing,
    ...(missing.length ? { missingFaceParts: missing } : {}),
    endRssBytes,
    sampledPeakRssBytes,
    rssScope: 'process-at-assembly-stages',
    elapsedMs: Math.round(saveDone - start),
  };
  return { project: saved.project, projectRoot: saved.projectRoot, revision: revision + 1, characterId: actor.id,
    actionIds, expressionIds, mouthPartId, poses, delta: { assets, animations, characters, voiceProfiles }, receipt };
}

async function installFace(input: EpisodeCastInput, project: Project, actor: AdaptivePartsCharacter) {
  const definition = project.animations[0];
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
    const id = randomUUID();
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
  for (const entry of Object.values(coreExpressions.images)) {
    images[entry.key] = await attachImage(entry);
  }
  const { 闭口: closed, 张口: opened } = coreExpressions.mouthPoses;
  const mouth = closed && opened ? { closed: await attachImage(closed), open: await attachImage(opened) } : undefined;

  // A pose name is an alias chosen by the sheet author, not an actor identity.
  const firstPoseKey = Object.keys(input.poses)[0];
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
    const rest = randomUUID(), open = randomUUID(), target = { kind: 'mouth' as const, partId: mouthPartId };
    actor.mouthPoseSet = {
      poses: [
        { id: rest, name: '闭口', target, source: { kind: 'image', assetId: mouth.closed } },
        { id: open, name: '张口', target, source: { kind: 'image', assetId: mouth.open } },
      ],
      driveMode: 'mouth-poses', restPoseId: rest, analyzerMapping: { rest, open, closed: rest, wide: open, round: open },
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
