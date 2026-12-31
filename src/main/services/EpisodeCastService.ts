import { createHash, randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import path from 'node:path';
import {
  CharacterService, ProjectSchema, buildAdaptivePartsFromFlaGraphicSubtrees,
  collectFlaGraphicSubtreeSelections, evaluateFlaGraphicVisual, isFlaGraphicDefinition,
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
import { createResvgFlaRasterizer } from './fla-resvg-rasterizer';
import type { FlaStaticSnapshotRasterizer } from './fla-static-snapshot-render-session';
import { buildSvgForRenderTarget, prepareFlaStaticSnapshotDisplaySource, stableRenderTargetId } from './fla-static-snapshot-svg-builder';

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
  flaImportService: FlaImportService;
  partPreviewService: FlaPartPreviewService;
  rasterizer: FlaStaticSnapshotRasterizer;
  assertSourceAccess?: (source: string, lexicalOnly: boolean) => void;
}
type Bounds = { x: number; y: number; width: number; height: number };
type Pose = { animationId: string; actionId: string; width: number; height: number; bounds: Bounds;
  placement: { offsetX: number; offsetY: number; scale: number } };

// A pose request samples frame zero. Only shorten the selected root symbols
// with a single held key. Nested tween data and the user's archive stay intact.
async function samplePoseSource(input: EpisodeCastInput) {
  const { flaImportService, sourcePath } = input;
  const inspection = await flaImportService.inspectSource(sourcePath, randomUUID(), undefined, undefined, input.assertSourceAccess);
  if (!inspection.ok) throw Error(inspection.error.message);
  const session = flaImportService.getSession(inspection.sessionId);
  try {
    if (!session?.sourceBytes) throw Error('原件会话已失效');
    const sourceSha256 = session.originalSourceSha256 ?? session.ir.source.sha256;
    const zip = await JSZip.loadAsync(session.sourceBytes);
    const sampled: string[] = [];
    for (const symbol of Object.values(input.poses)) {
      const file = zip.file('LIBRARY/' + symbol + '.xml');
      if (!file) continue;
      const xml = await file.async('string');
      const keys = xml.match(/<DOMFrame\b[^>]*>/g) ?? [];
      if (!keys.length || !keys.every(key => key.includes('index="0"') && key.includes('duration="60"'))) continue;
      zip.file(file.name, xml.replace(/<DOMFrame\b[^>]*>/g, key => key.replace('duration="60"', 'duration="1"')));
      sampled.push(symbol);
    }
    if (!sampled.length) return { sessionId: inspection.sessionId, sourceSha256, sampled };
    const temp = path.join(path.dirname(input.projectRoot), randomUUID() + '.fla');
    await writeFile(temp, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), { flag: 'wx' });
    try {
      const poseInspection = await flaImportService.inspectSource(temp, randomUUID(), undefined, undefined, input.assertSourceAccess);
      if (!poseInspection.ok) throw Error(poseInspection.error.message);
      flaImportService.releaseSession(inspection.sessionId);
      return { sessionId: poseInspection.sessionId, sourceSha256, sampled };
    } finally {
      await unlink(temp);
    }
  } catch (err) {
    flaImportService.releaseSession(inspection.sessionId);
    throw err;
  }
}
async function importPoses(input: EpisodeCastInput, projectService: ProjectService) {
  const { projectRoot, flaImportService, partPreviewService } = input;
  const { sessionId, sampled, sourceSha256 } = await samplePoseSource(input);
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
      const response = await commit.commit({
        format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(), projectRoot: original.projectRoot,
        projectId: project.id, baseRevision: revision, openInstanceId: 1, startTimeMs: 0,
        plan: { sessionId, planId: preview.planId, generation: 1, poseIdentity: preview.poseIdentity, unitId: unit.unitId },
      });
      if (!response.ok) throw Error(symbol + '：' + response.error.code + ' ' + response.error.message);
      project = response.project;
      revision = response.savedRevision;
      graphicActions.push({ name: alias, animationId: response.animationId });
    }
    const base = project.animations.find(item => item.id === graphicActions[0]?.animationId);
    if (!base || !isFlaGraphicDefinition(base) || !base.structure) throw Error('没有可拆的底稿');
    const { selections } = collectFlaGraphicSubtreeSelections({ definition: base, frameOrdinal: 0, assets: project.assets });
    if (selections.length < 2) throw Error('底稿只有一个可编辑部件');
    const parts = buildAdaptivePartsFromFlaGraphicSubtrees({
      project, definition: base, frameOrdinal: 0, selections, characterName: input.name,
    });
    project = new CharacterService().createAdaptiveParts(project, { ...parts, graphicActions });
    return { project, revision, sourceSha256, sampled };
  } finally {
    partPreviewService.invalidateSession(sessionId);
    flaImportService.releaseSession(sessionId);
  }
}

export async function assembleT01Actor(input: EpisodeCastInput) {
  const start = performance.now();
  const service = new ProjectService();
  const { project, revision, sourceSha256, sampled } = await importPoses(input, service);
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
  const { mouthPartId, expressionIds, needsFaceCalibration } = await installFace(input, project, actor);
  const saved = await service.save(input.projectRoot, ProjectSchema.parse(project), revision + 1);
  const { assets, animations, characters, voiceProfiles } = saved.project;
  const receipt = { name: input.name, sourceSha256, sampledFirstFrame: sampled, ...(needsFaceCalibration && { needsFaceCalibration }), partCount: actor.parts.length, elapsedMs: Math.round(performance.now() - start) };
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

  const { flaImportService } = input;
  const rasterizer = createResvgFlaRasterizer({ fallback: input.rasterizer });
  const inspection = await flaImportService.inspectSource(input.faceLibraryPath, randomUUID(), undefined, undefined, input.assertSourceAccess);
  if (!inspection.ok) throw Error(inspection.error.message);
  const { sessionId } = inspection;
  const images: Record<string, string> = {};
  async function draw(key: string, width: number, height: number, box: string, nodes: string) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" overflow="hidden" viewBox="' + box + '" width="' + width +
      '" height="' + height + '">' + nodes + '</svg>';
    const hash = createHash('sha256').update(svg).digest('hex');
    const descriptor = { key: 'face:' + hash, category: 'fla-raster' as const, projectId: input.cacheOwner ?? project.id,
      authorizationScope: 'authorized-local-svg', deliverySpecHash: width + 'x' + height,
      dependencyHash: hash, pipelineVersion: 'expression-png-1', extension: 'png' };
    const hit = await input.productionCache?.get(descriptor).catch(() => undefined);
    const pngBytes = hit?.hit ? hit.bytes :
      (await rasterizer.rasterize({ requestId: randomUUID(), svg, width, height, pixelCount: width * height })).pngBytes;
    if (!hit?.hit) await input.productionCache?.put(descriptor, pngBytes).catch(() => undefined);
    const id = randomUUID();
    const relativePath = 'assets/' + id + '.png';
    await writeFile(path.join(input.projectRoot, relativePath), pngBytes, { flag: 'wx' });
    project.assets.push({ id, name: input.name + ' ' + key, relativePath, kind: 'image', mimeType: 'image/png',
      width, height, usage: 'uncategorized', keywords: [], sha256: createHash('sha256').update(pngBytes).digest('hex') });
    images[key] = id;
  }
  try {
    const bytes = flaImportService.getSession(sessionId)?.sourceBytes;
    if (!bytes) throw Error('表情库会话已失效');
    const prepared = await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview');
    if (!prepared.ok) throw Error(prepared.message);
    // Path ranges in 01【男生表情】are the mouth drawings. Keep the eyes
    // and brows separate, without baking either into the actor's face.
    for (const [name, frame, first, after] of [['开心', 0, 3, 8], ['开心', 3, 3, 5], ['狡猾', 3, 0, 2]] as const) {
      const item = await buildSvgForRenderTarget(bytes, {
        kind: 'graphic-symbol', sourceLibraryItemName: name, userLabel: name,
        renderTargetId: stableRenderTargetId(bytes, 'graphic-symbol\0' + name + '\0' + name),
        selectedFrameIndex: frame, frameCount: 6, compatibility: ['degraded'],
      }, undefined, prepared.source);
      if (!item.ok) throw Error(item.message);
      const paths = [...item.svg.matchAll(/<path\b[^>]+>/g)].map(match => match[0]);
      for (const mouth of [true, false]) {
        if (mouth ? name !== '开心' : frame !== 3) continue;
        const key = mouth ? (frame === 3 ? '闭口' : '张口') : name;
        const [width, height, box] = mouth ? [144, 76, '32 74 72 38'] as const : [264, 164, '-5 -5 132 82'] as const;
        const nodes = paths.filter((_, index) => (index >= first && index < after) === mouth).join('');
        if (!nodes || paths.length < after) throw Error('表情库版本不符：' + key);
        await draw(key, width, height, box, nodes);
      }
    }
  } finally {
    flaImportService.releaseSession(sessionId);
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
    const extra = await flaImportService.inspectSource(input.extraFaceLibraryPath, randomUUID(), undefined, undefined, input.assertSourceAccess);
    if (!extra.ok) throw Error(extra.error.message);
    try {
      const bytes = flaImportService.getSession(extra.sessionId)?.sourceBytes;
      if (!bytes) throw Error('附加表情库会话已失效');
      const prepared = await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview');
      if (!prepared.ok) throw Error(prepared.message);
      const prefix = 'sis_stand' in input.poses ? 'f_' : 'm_';
      for (const [alias, symbol, first, after, box] of eyeCrops) {
        if (!alias.startsWith(prefix)) continue;
        const item = await buildSvgForRenderTarget(bytes, {
          kind: 'graphic-symbol', sourceLibraryItemName: symbol, userLabel: symbol,
          renderTargetId: stableRenderTargetId(bytes, 'graphic-symbol\0' + symbol + '\0' + symbol),
          selectedFrameIndex: 3, frameCount: alias === 'm_panic' ? 7 : 6, compatibility: ['degraded'],
        }, undefined, prepared.source);
        if (!item.ok) throw Error(item.message);
        const paths = [...item.svg.matchAll(/<path\b[^>]+>/g)].map(match => match[0]);
        if (paths.length < after) throw Error('表情库版本不符：' + alias);
        const [, , w, h] = box.split(' ').map(Number);
        await draw(alias, w! * 2, h! * 2, box, paths.slice(first, after).join(''));
        expressions.push(alias);
      }
    } finally {
      flaImportService.releaseSession(extra.sessionId);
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
