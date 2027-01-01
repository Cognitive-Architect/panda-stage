import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CharacterService, ProjectSchema, classifyActorPoseBuckets, evaluateFlaGraphicVisual, isFlaGraphicDefinition,
  type AdaptivePartsCharacter, type Project,
} from '../../domain';
import { measureFlaGraphicSubtreeBounds } from '../../domain/fla-graphic-subtree';
import { characterPartSourceBounds } from '../../domain/geometry/characterPartLayout';
import { nativeActionFaceFromVisual } from '../../domain/selectors/nativeActionFace';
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
async function inspectActorSourceSinglePass(input: EpisodeCastInput) {
  const { flaImportService, sourcePath } = input;
  const inspection = await flaImportService.inspectSource(
    sourcePath,
    randomUUID(),
    undefined,
    undefined,
    input.assertSourceAccess,
    { singlePassStructure: true },
  );
  if (!inspection.ok) throw Error(inspection.error.message);
  const session = flaImportService.getSession(inspection.sessionId);
  if (!session?.sourceBytes) {
    flaImportService.releaseSession(inspection.sessionId);
    throw Error('原件会话已失效');
  }
  const sourceSha256 = session.originalSourceSha256 ?? session.ir.source.sha256;
  const sampled: string[] = [];
  const symbolTimelines = session.ir.symbolTimelines ?? [];
  for (const symbol of Object.values(input.poses)) {
    const timeline = symbolTimelines.find((item) => item.name === symbol);
    if (
      timeline &&
      timeline.totalFrames === 60 &&
      timeline.layers.length > 0 &&
      timeline.layers.every((layer) => layer.frames.length > 0 && layer.frames.every((f) => f.startFrame === 0 && f.duration === 60))
    ) {
      sampled.push(symbol);
    }
  }
  return { sessionId: inspection.sessionId, sourceSha256, sampled };
}
async function importPoses(input: EpisodeCastInput, projectService: ProjectService) {
  const { projectRoot, flaImportService, partPreviewService } = input;
  const { sessionId, sampled, sourceSha256 } = await inspectActorSourceSinglePass(input);
  try {
    const session = flaImportService.getSession(sessionId);
    if (!session?.sourceBytes) throw Error('原件会话已失效');
    const renderTargetId = stableRenderTargetId(session.sourceBytes, 'scene\u0000timeline\u00000');
    const preview = await partPreviewService.preview({
      format: 'fla-part-preview', version: 1, requestId: randomUUID(), sessionId, generation: 1,
      purpose: 'graphic-instance', target: { renderTargetId, selectedFrameIndex: 0 },
    });
    if (!preview.ok) throw Error(preview.error.message);
    if (preview.capability !== 'GRAPHIC_INSTANCES_READY') throw Error('原件未提供可拆的元件实例');
    const plan = partPreviewService.getPlan(preview.planId, sessionId, 1);
    if (!plan) throw Error('导入计划已失效');
    const original = await projectService.create(projectRoot, { name: input.name });
    let project = original.project;
    let revision = 0;
    const commit = new FlaGraphicInstanceCommitService({
      projectService, partPreviewService, getCurrentProjectSnapshot: root => root === original.projectRoot
        ? { project, revision, openInstanceId: 1 } : null,
    });
    const graphicActions: { name: string; animationId: string }[] = [];
    for (const [alias, symbol] of Object.entries(input.poses)) {
      const unit = plan.units.find(row => row.sourceSymbolId === symbol);
      if (!unit) throw Error('缺少姿势：' + symbol);
      const response = await commit.commit(
        {
          format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(), projectRoot: original.projectRoot,
          projectId: project.id, baseRevision: revision, openInstanceId: 1, startTimeMs: 0,
          plan: { sessionId, planId: preview.planId, generation: 1, poseIdentity: preview.poseIdentity, unitId: unit.unitId },
        },
        { sampleSingleHeldFrameZero: true },
      );
      if (!response.ok) throw Error(symbol + '：' + response.error.code + ' ' + response.error.message);
      project = response.project;
      revision = response.savedRevision;
      graphicActions.push({ name: alias, animationId: response.animationId });
    }
    const base = project.animations.find(item => item.id === graphicActions[0]?.animationId);
    if (!base || !isFlaGraphicDefinition(base) || !base.structure) throw Error('没有可拆的底稿');
    const parts = await prepareEpisodeActorParts({
      project, definition: base, name: input.name, poses: input.poses, sourceSha256,
      owner: input.cacheOwner ?? project.id, productionCache: input.productionCache,
    });
    project = new CharacterService().createAdaptiveParts(project, { ...parts, graphicActions });
    return { project, revision, sourceSha256, sampled };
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
  readonly poseBuckets?: {
    readonly backStaticCount: number;
    readonly dynamicCount: number;
    readonly frontOccluderCount: number;
  };
  readonly timings?: {
    readonly inspectAndPosesMs: number;
    readonly faceInstallMs: number;
    readonly saveMs: number;
    readonly totalMs: number;
  };
  readonly peakRssBytes?: number;
}

export async function assembleT01Actor(input: EpisodeCastInput) {
  const start = performance.now();
  const service = new ProjectService();
  const { project, revision, sourceSha256, sampled } = await importPoses(input, service);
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
  const { mouthPartId, expressionIds, needsFaceCalibration } = await installFace(input, project, actor);
  const faceDone = performance.now();
  const poseBuckets = classifyActorPoseBuckets(actor.parts, {
    dynamicPartIds: new Set(mouthPartId ? [mouthPartId] : []),
  });
  const saveStart = performance.now();
  const saved = await service.save(input.projectRoot, ProjectSchema.parse(project), revision + 1);
  const saveDone = performance.now();
  const { assets, animations, characters, voiceProfiles } = saved.project;
  const receipt: EpisodeCastReceipt = {
    name: input.name,
    sourceSha256,
    sampledFirstFrame: sampled,
    ...(needsFaceCalibration && { needsFaceCalibration }),
    partCount: actor.parts.length,
    poseBuckets: {
      backStaticCount: poseBuckets.backStatic.length,
      dynamicCount: poseBuckets.dynamic.length,
      frontOccluderCount: poseBuckets.frontOccluders.length,
    },
    timings: {
      inspectAndPosesMs: Math.round(posesDone - start),
      faceInstallMs: Math.round(faceDone - faceStart),
      saveMs: Math.round(saveDone - saveStart),
      totalMs: Math.round(saveDone - start),
    },
    peakRssBytes: process.memoryUsage().rss,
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
  if (!face) throw Error('请校准脸底：' + input.name);

  const exprCache = input.expressionLibraryCache ?? sharedExpressionLibraryCache;
  const images: Record<string, string> = {};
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
    images[entry.key] = id;
  }

  const coreExpressions = await exprCache.loadCoreExpressions({
    faceLibraryPath: input.faceLibraryPath,
    rasterizer: input.rasterizer,
    productionCache: input.productionCache,
    cacheOwner: input.cacheOwner ?? project.id,
    assertSourceAccess: input.assertSourceAccess,
  });
  for (const entry of Object.values(coreExpressions.images)) {
    await attachImage(entry);
  }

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
  const mouthPartId = randomUUID();
  const width = 144, height = 76;
  actor.parts.splice(actor.parts.indexOf(face) + 1, 0, {
    partId: mouthPartId, displayName: '嘴', drawOrder: 0, source: { kind: 'manual', sourceId: images['闭口']! },
    assetId: images['闭口']!, imageMapping: { sourceWidth: width, sourceHeight: height, crop: { x: 0, y: 0, width, height }, exportScale: 1 },
    restTransform, sourceRestTransform: { ...restTransform }, visible: true,
  });
  actor.parts.forEach((part, i) => { part.drawOrder = i; });
  const anchorRect = { x: x0 - 5 * scale, y: y0 - 5 * scale, width: 132 * scale, height: 82 * scale };
  actor.faceBinding = { targetPartId: face.partId, replacePartIds: [], keepBase: true, anchorRect,
    placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false } };
  if (input.calibrationProfile) {
    actor.faceCalibration = { ...input.calibrationProfile,
      ...(calibrated && { installedPose: firstPoseKey }) };
  }
  const rest = randomUUID(), open = randomUUID(), target = { kind: 'mouth' as const, partId: mouthPartId };
  actor.mouthPoseSet = {
    poses: [
      { id: rest, name: '闭口', target, source: { kind: 'image', assetId: images['闭口']! } },
      { id: open, name: '张口', target, source: { kind: 'image', assetId: images['张口']! } },
    ],
    driveMode: 'mouth-poses', restPoseId: rest, analyzerMapping: { rest, open, closed: rest, wide: open, round: open },
  };
  const expressions = ['开心', '狡猾'];
  if (input.extraFaceLibraryPath) {
    const prefix = 'sis_stand' in input.poses ? 'f_' : 'm_';
    const extraExpressions = await exprCache.loadExtraExpressions({
      extraFaceLibraryPath: input.extraFaceLibraryPath,
      prefix,
      crops: eyeCrops.map(([alias, symbol, first, after, box]) => ({ alias, symbol, first, after, box })),
      rasterizer: input.rasterizer,
      productionCache: input.productionCache,
      cacheOwner: input.cacheOwner ?? project.id,
      assertSourceAccess: input.assertSourceAccess,
    });
    for (const [alias, entry] of Object.entries(extraExpressions.images)) {
      await attachImage(entry);
      expressions.push(alias);
    }
  }
  actor.expressions = expressions.map(name => ({ id: randomUUID(), name, assetId: images[name]! }));
  actor.defaultExpressionId = actor.expressions[0]!.id;
  const expressionIds: Record<string, string> = Object.fromEntries(actor.expressions.map(row => [row.name, row.id]));
  return { mouthPartId, expressionIds, needsFaceCalibration: !calibrated };
}

// 02 (male), 05 (female), zero-based frame 3. Some strokes share the
// mouth path, so both path selection and an explicit viewport are needed.
const eyeCrops = [
  ['m_smile', '尴尬', 0, 16, '-4 -4 217 100'],
  ['m_smug', '1微笑', 0, 7, '12 -4 192 106'],
  ['m_shock', '女恐惧', 0, 49, '-4 -4 194 146'],
  ['m_panic', '惊恐', 3, 19, '-4 -4 189 114'],
  ['m_evil', '狡诈', 0, 35, '-8 -4 173 84'],
  ['m_furious', '1愤怒', 0, 8, '-4 -4 204 122'],
  ['m_chad', '重复项目文件夹/无语', 0, 15, '-5 -4 134 56'],
  ['m_cry', '哭泣', 0, 16, '-5 -4 177 139'],
  ['m_serious', '1自信', 0, 3, '1 -4 196 115'],
  ['m_pop_eyes', '大惊', 0, 31, '-5 -4 61 47'],
  ['m_sweat', '流汗', 0, 2, '-4 17 146 59'],
  ['m_deadpan', '撇嘴', 0, 25, '-4 -4 83 32'],
  ['m_happy', '大乐', 0, 34, '-4 -4 68 34'],
  ['f_laugh', '表情 大 乐了', 0, 4, '5 -17 102 61'],
  ['f_smug', '不屑', 0, 61, '-11 -4 118 42'],
  ['f_deadpan', '无语', 0, 57, '-11 -4 118 42'],
] as const;
