import { readGeneratedCatchMember, readGeneratedListenerExpressionMembers, readManualCameraGroup } from '../../domain/services/NativeGroupRetimeService';
import { selectMuseSourceForNewScript } from '../../domain/scene/museAdaptation';
import { previewMuseRuleUpgrade, readMuseAdaptation } from '../../domain/scene/museAdaptation';
import { gaitRhythmOptions } from '../../domain/services/CharacterGaitRhythm';
import { previewCharacterDefinitionReplacement, previewCharacterReplacementMotion } from '../../domain/services/CharacterSkinAndMigrationService';
import { shotApproval } from '../../domain/services/ShotFinalService';
import { arsenalShotHandoff } from '../../domain/services/ArsenalHandoff';
import { listShotTakes } from '../../domain/services/ShotTakeService';
import { DialogueService } from '../../domain/services/DialogueService';
import { projectShotAssetClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { exportFrameIndexAtOrAfter, frameIndexForTimeMs } from '../../domain/timeline/frame-grid';
import { reviewPosition, intentionalOcclusionStatus, locateReviewMarkPicture } from '../../domain/services/ReviewMarkService';
import { buildStagePickToken, describeStageLayerTarget, resolveStagePickOccurrence, resolveStagePickStack, stagePickSelectionLocation, stagePickEditingScope, stagePickGroupCandidates } from '../../domain/services/StagePickService';
import { inspectSharedSceneViews, previewSharedDoorContinuation, previewSharedScenePush, sharedSceneChangedShots } from '../../domain/services/SharedSceneContinuityService';
import { updateSharedSceneDefaultCamera, updateSharedSceneMember } from '../../domain/services/SharedSceneService';
import { inspectProductionCheck } from '../../domain/scene/productionCheck';
import { readDesktopActionRecipe } from './desktopAutomationReusableResource';
import { dialogueAnchorTargetTimes } from '../../domain/models/dialogueAnchor';
import { readNodeMotion, readPartMotion } from './desktopAutomationPartMotion';
import { readDesktopActionSource } from './desktopAutomationActionSource';
import { readDesktopGraphicShape } from './desktopAutomationGraphicShape';
import { readDesktopGraphicNodeState } from './desktopAutomationGraphicNodeAuthoring';
import { summarizeDesktopLayerVisual } from './desktopAutomationLayerVisual';
import { inspectInstanceCapabilities } from '../../domain/services/ActorPerformanceService';
import { inspectDesktopActorPerformance } from './desktopAutomationActorPerformance';
import { listDesktopGraphics, queryDesktopGraphicNodes } from './desktopAutomationGraphic';
import { CharacterEndEffectorLockService } from '../../domain/services/CharacterEndEffectorLockService';
import { CharacterVectorSkinService } from '../../domain/services/CharacterVectorSkinService';
import { evaluatePreparedShotObjectAtTime } from '../../domain/evaluate-shot-at-time';
import { prepareShotCached } from '../../domain/prepared-shot';
import { listAllUniversalMotions } from '../../domain/universal-motion-library';
import { resolveLayerVisualParts } from '../../domain/selectors/visualParts';
import { resolveCharacterArmChains, resolveCharacterPartVisualSource, resolveExpressionVisualSource, type Character } from '../../domain/models/character';
import type { Asset } from '../../domain/models/asset';
import { indexProjectAssetReferences, scanAssetReferences, scanCharacterReferences } from '../../domain/validators/referenceScanner';
import { sameAnimationTarget } from '../../domain/models/animationCore';
import { DEFAULT_EXPORT_PREFERENCES } from '../../domain/models/exportPreferences';
import { createProductionCastingSearch } from '../../domain/scene/productionCastingCandidates';
import { inspectProductionSceneNeeds } from '../../domain/scene/productionSceneNeeds';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { isDesktopAutomationPaused } from './desktopAutomationPause';
import { shotStore } from '../stores/shotStore';

type QueryCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'query' }>;
type QueryTarget = QueryCommand['target'];

// Holds exact encodings of returned pages only, never a Project or History.
const productionContextPages = new Map<string, {
  scope: string; revision: number; at: number; sections: Record<string, string>;
}>();
const CONTEXT_PAGE_TTL_MS = 10 * 60_000;
const MAX_CONTEXT_PAGES = 8;
const MAX_CONTEXT_PAGE_CHARS = 64 * 1024;

function incrementalProductionContext(input: {
  scope: string; revision: number; since?: string; sections: Record<string, unknown>;
}) {
  const now = Date.now();
  const previous = input.since ? productionContextPages.get(input.since) : undefined;
  const base = previous?.scope === input.scope && previous.revision <= input.revision
    && now - previous.at < CONTEXT_PAGE_TTL_MS ? previous : undefined;
  const encoded = Object.fromEntries(Object.entries(input.sections).map(([key, page]) => [key, JSON.stringify(page)]));
  // Re-reading the exact same bounded page must not spend another cache slot.
  // This lets a live sparse subscriber keep an acknowledged base during idle polls.
  if (base?.revision === input.revision && Object.keys(encoded).length === Object.keys(base.sections).length &&
      Object.keys(encoded).every(key => encoded[key] === base.sections[key])) {
    return { contextMode: 'delta', contextToken: input.since, baseRevision: base.revision,
      baseContextToken: input.since, sections: {} };
  }
  let contextToken: string | null = null;
  if (input.scope.length + Object.values(encoded).reduce((sum, page) => sum + page.length, 0) <= MAX_CONTEXT_PAGE_CHARS) {
    for (const [id, page] of productionContextPages) {
      if (now - page.at >= CONTEXT_PAGE_TTL_MS) productionContextPages.delete(id);
    }
    if (productionContextPages.size >= MAX_CONTEXT_PAGES) {
      const oldest = productionContextPages.keys().next().value;
      if (oldest) productionContextPages.delete(oldest);
    }
    contextToken = crypto.randomUUID();
    productionContextPages.set(contextToken, { scope: input.scope, revision: input.revision, at: now, sections: encoded });
  }
  if (!base) return { contextMode: 'snapshot', contextToken, sections: input.sections };
  return {
    contextMode: 'delta', contextToken, baseRevision: base.revision, baseContextToken: input.since,
    sections: Object.fromEntries(Object.entries(input.sections).filter(([key]) => encoded[key] !== base.sections[key])),
  };
}

type QueryPage = { offset?: number; limit?: number; search?: string };

function projectPage<T, U>(items: readonly T[], input: QueryPage, searchable: (item: T) => string, summarize: (item: T) => U) {
  const { offset = 0, limit = 25, search } = input;
  const term = search?.toLowerCase();
  const matches = term ? items.filter(item => searchable(item).toLowerCase().includes(term)) : items;
  return { items: matches.slice(offset, offset + limit).map(summarize), offset, total: matches.length,
    nextOffset: offset + limit < matches.length ? offset + limit : null };
}

function page<T extends { name: string }>(items: readonly T[], input: QueryPage) {
  return projectPage(items, input, item => item.name, item => item);
}

function intersects(item: { startMs: number; endMs: number }, query: { fromMs?: number; toMs?: number }): boolean {
  const { fromMs = 0, toMs = Infinity } = query;
  // Point events belong to their exact frame; half-open ranges avoid returning
  // the same boundary event from two adjacent queries.
  return item.startMs < toMs && (item.startMs === item.endMs ? item.startMs >= fromMs : item.endMs > fromMs);
}

const DIALOGUE_PREVIEW_MAX = 200;
function dialoguePreview(text: string) {
  const textPreview = text.slice(0, DIALOGUE_PREVIEW_MAX).replace(/[\uD800-\uDBFF]$/u, '');
  return { textPreview, textTruncated: textPreview.length < text.length };
}

function summarizeAsset(asset: Asset) {
  const { id, kind, name, mimeType, metadata } = asset;
  return {
    id, kind, name, mimeType,
    metadataStatus: metadata?.status ?? 'unknown',
    ...(metadata?.status === 'error' ? { metadataCode: metadata.code } : {}),
    ...(metadata?.status === 'ready' ? { warningCodes: metadata.warnings.map(({ code }) => code) } : {}),
    ...(kind === 'image' || kind === 'audio' ? { usage: asset.usage ?? null, keywords: asset.keywords ?? [] } : {}),
    ...(kind === 'image' || kind === 'video' ? { width: asset.width, height: asset.height } : {}),
    ...(kind === 'audio' || kind === 'video' ? { durationMs: asset.durationMs ?? null } : {}),
    ...(kind === 'image' && asset.flaGraphicFrame ? { graphicFrame: asset.flaGraphicFrame } : {}),
    ...(kind === 'video' ? { codec: asset.videoTiming.codec, hasAudio: asset.videoTiming.hasAudio } : {}),
  };
}

function queryCharacter(character: Character, input: Extract<QueryTarget, { kind: 'character' }>, project: EditorProjectSnapshot['project']) {
  const { id, name, mode, appearanceStatus, defaultExpressionId } = character;
  const parts = mode === 'adaptive-parts' ? character.parts : [];
  const bones = mode === 'adaptive-parts' ? character.bones ?? [] : [];
  const expressions = character.expressions ?? [];
  const actions = character.actions ?? [];
  const summary = {
    id, name, mode, placeholder: appearanceStatus === 'placeholder', defaultExpressionId: defaultExpressionId ?? null,
    ...(mode !== 'adaptive-parts' ? { baseAssetId: character.baseAssetId ?? null } : {}),
    ...(mode === 'composite' ? { bodyAssetId: character.bodyAssetId } : {}),
    partCount: parts.length, boneCount: bones.length, expressionCount: expressions.length, actionCount: actions.length,
    subtitleStylePreference: character.subtitleStylePreference ?? null,
  };
  if (input.section === 'voices') {
    return { character: summary, section: 'voices', defaultVoiceProfileId: character.defaultVoiceProfileId,
      ...projectPage(project.voiceProfiles.filter(row => row.characterId === character.id), input, row => row.name, row => row) };
  }
  if (input.section === 'mouth') {
    const poses = character.mouthPoseSet;
    return { character: summary, section: 'mouth', driveMode: poses?.driveMode ?? null,
      restPoseId: poses?.restPoseId ?? null, analyzerMapping: poses?.analyzerMapping ?? null,
      talkingAnimationId: character.talkingAnimationId ?? null, talkingAnimationPlayback: character.talkingAnimationPlayback ?? null,
      expressionTalkingSources: character.expressionTalkingSources ?? {},
      mouthOpenAssetId: character.mouthOpenAssetId ?? null, mouthOpenVisualSource: character.mouthOpenVisualSource ?? null,
      ...projectPage(poses?.poses ?? [], input, pose => pose.name, pose => pose) };
  }
  let detail;
  switch (input.section) {
    case 'vector-skins':
      detail = projectPage(mode === 'adaptive-parts' ? character.vectorSkins ?? [] : [], input,
        skin => skin.partId, skin => skin);
      break;
    case 'bitmap-skins':
      detail = projectPage(mode === 'adaptive-parts' ? character.bitmapSkins ?? [] : [], input,
        skin => skin.partId, skin => ({
          id: skin.id, partId: skin.partId, mode: skin.mode,
          vertexCount: skin.vertices.length, triangleCount: skin.triangles.length,
          bindBoneCount: skin.bindBones.length, manualVertexCount: skin.manualVertexIndices?.length ?? 0,
        }));
      break;
    case 'assembly':
      detail = projectPage(parts, input, part => part.displayName ?? part.partId, part => ({
        id: part.partId, restTransform: part.restTransform, sourceRestTransform: part.sourceRestTransform,
        staticAdjustment: part.staticAdjustment, source: resolveCharacterPartVisualSource(part),
      }));
      break;
    case 'parts':
      detail = projectPage(parts, input, part => part.displayName ?? part.partId, part => {
        const { partId, displayName, drawOrder, visible } = part;
        const source = resolveCharacterPartVisualSource(part);
        return { id: partId, name: displayName ?? null, drawOrder, visible,
          source: source.kind === 'image' ? { kind: source.kind, assetId: source.assetId }
            : { kind: source.kind, animationId: source.animationId, poseFrameOrdinal: source.poseFrameOrdinal ?? null } };
      });
      break;
    case 'bones':
      detail = projectPage(bones, input, bone => bone.name ?? bone.id, bone => {
        const { id: boneId, name: boneName, parentBoneId, partId, restLocal, length, minDeg, maxDeg, inheritRotation } = bone;
        return { id: boneId, name: boneName ?? null, parentBoneId, partId: partId ?? null,
          restLocal, length, minDeg, maxDeg, inheritRotation: inheritRotation ?? true };
      });
      break;
    case 'expressions':
      detail = projectPage(expressions, input, expression => expression.name, expression => {
        const { id: expressionId, name: expressionName } = expression;
        const source = resolveExpressionVisualSource(expression);
        return { id: expressionId, name: expressionName, source, flipX: Boolean(expression.flipX) };
      });
      break;
    case 'arm-chains':
      detail = projectPage(mode === 'adaptive-parts' ? resolveCharacterArmChains(character) : [], input,
        chain => chain.name, chain => chain);
      break;
    case 'body-poses':
      detail = projectPage(mode === 'adaptive-parts' ? character.bodyPoses ?? [] : [], input, pose => pose.name,
        pose => ({ id: pose.id, name: pose.name, partIds: pose.parts.map(part => part.partId), boneIds: (pose.bones ?? []).map(bone => bone.boneId) }));
      break;
    case 'actions':
      detail = projectPage(actions, input, action => action.name, action =>
        ({ ...action, kind: 'kind' in action ? action.kind : 'baked' }));
      break;
  }
  return { character: summary, ...(detail ? { section: input.section, ...detail } : {}),
    ...(input.section === 'assembly' ? {
      defaultScale: character.defaultScale, defaultFlipX: character.defaultFlipX,
      ...('talkingHeadMotionIntensityPercent' in character ? { talkingHeadMotionIntensityPercent: character.talkingHeadMotionIntensityPercent } : {}),
      ...(character.mode === 'composite' ? { bodyPlacement: character.bodyPlacement, facePlacement: character.facePlacement,
        head: character.head ?? null } : {}),
    } : {}),
    ...(input.section === 'assembly' && character.mode === 'adaptive-parts' ? {
      sourceRootTransform: character.sourceRootTransform, faceBinding: character.faceBinding ?? null,
      headMotionBinding: character.headMotionBinding ?? null,
      motionMappings: character.motionMappings ?? [],
    } : {}) };
}

/** Read the live formal snapshot; a requested target never changes editor navigation. */
export function queryDesktopProject(sessionId: string, target: QueryTarget, guard?: QueryCommand['snapshot']): DesktopAutomationResult {
  const snapshot = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (guard) {
    if (guard.sessionId !== sessionId || !snapshot || guard.projectId !== snapshot.project.id || guard.instanceId !== instanceId) {
      return { ok: false, code: 'STALE_SESSION', message: 'The selected Project instance is no longer active.' };
    }
    if (guard.revision !== undefined && guard.revision !== snapshot.revision) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'The selected Project snapshot has changed.' };
    }
  }
  if (target.kind === 'script-source-selection' && guard?.revision === undefined || target.kind === 'script-source' && (!guard || (target.causalReview || target.propRevisionReview) && guard.revision === undefined)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Choose the active Project snapshot explicitly before reading source excerpts.' };
  }
  if (!snapshot || instanceId === null) {
    return target.kind === 'project' ? { ok: true, data: { sessionId, project: null, paused: isDesktopAutomationPaused() } }
      : { ok: false, code: 'NO_PROJECT', message: 'Open a Project before querying its contents.' };
  }
  return readSnapshot(sessionId, snapshot, instanceId, target);
}

function readSnapshot(sessionId: string, snapshot: EditorProjectSnapshot, instanceId: number, target: QueryTarget): DesktopAutomationResult {
  const { project, revision, dirty } = snapshot;
  const identity = { session: { sessionId, projectId: project.id, instanceId }, revision, dirty };
  const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data: { ...identity, ...data } });
  switch (target.kind) {
    case 'script-source-selection': {
      try { return ok({ adaptation: selectMuseSourceForNewScript(project, target), changed: false }); }
      catch (error) { return { ok: false, code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : '无法选择原著依据。' }; }
    }
    case 'script-source': {
      try {
        if (target.ruleUpgrade) {
          const preview = previewMuseRuleUpgrade(project, target.sourceId, target.ruleUpgrade);
          return preview ? ok({ ruleUpgrade: preview }) : { ok: false, code: 'NOT_FOUND', message: 'No retained Script source.' };
        }
        const source = readMuseAdaptation(project, target);
        return source ? ok(source) : { ok: false, code: 'NOT_FOUND', message: 'No retained adaptation evidence for that Script.' };
      } catch (error) {
        return { ok: false, code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : 'Could not compare source evidence.' };
      }
    }
    case 'production-check': {
      const shot = target.shotId ? project.shots.find(item => item.id === target.shotId) : undefined;
      if (target.shotId && !shot) return { ok: false, code: 'NOT_FOUND', message: 'Shot not found.' };
      if (target.expectedVisible && (!shot || target.expectedVisible.timeMs >= shot.durationMs)) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'Expected visibility must use a time inside the Shot.' };
      }
      const { findings, stateChecksCompleted } = inspectProductionCheck(project, target.shotId, target);
      const counts = { error: 0, review: 0, pending: 0 };
      for (const finding of findings) counts[finding.severity]++;
      return ok({ shotId: target.shotId ?? null, counts, mode: 'structure-and-authored-state',
        stateChecksCompleted, exportSupportChecked: stateChecksCompleted && Boolean(target.exportSupport),
        mediaFilesChecked: false, visualFramesChecked: false,
        ...projectPage(findings.filter(item => !target.severity || item.severity === target.severity), target,
          item => `${item.code} ${item.message} ${item.shotId ?? ''} ${item.targetId ?? ''}`, item => item) });
    }
    case 'production-repair': {
      const shot = project.shots.find(item => item.id === target.shotId);
      const line = shot?.dialogues.find(item => item.id === target.dialogueId);
      const clip = shot?.audioClips.find(item => item.id === line?.audioClipId);
      if (!shot || !line || !clip) return { ok: false, code: 'NOT_FOUND',
        message: 'Choose an explicit dialogue line with a bound recording in this Shot.' };
      try {
        const candidate = new DialogueService().fitDialogueToVoice(project, shot.id, line.id);
        const afterShot = candidate.shots.find(item => item.id === shot.id)!;
        const after = afterShot.dialogues.find(item => item.id === line.id)!;
        const beforeAnchors = (shot.dialogueAnchors ?? []).filter(anchor => anchor.dialogueId === line.id);
        const afterAnchors = new Map(afterShot.dialogueAnchors?.map(anchor => [anchor.id, anchor]));
        const changedAnchors = beforeAnchors.flatMap(anchor => {
          const replacement = afterAnchors.get(anchor.id);
          const from = dialogueAnchorTargetTimes(shot, anchor), to = replacement ? dialogueAnchorTargetTimes(afterShot, replacement) : [];
          return JSON.stringify(from) === JSON.stringify(to) ? [] : [{
            id: anchor.id, kind: anchor.target.kind, fromCount: from.length, toCount: to.length,
            fromFirst: from[0] ?? null, toFirst: to[0] ?? null,
          }];
        });
        const endFrame = Math.max(0, exportFrameIndexAtOrAfter(shot.durationMs, project.fps) - 1);
        const values = [line.startMs, Math.max(0, line.endMs - 1), after.startMs, Math.max(0, after.endMs - 1),
          ...changedAnchors.flatMap(anchor => [anchor.fromFirst, anchor.toFirst])];
        const changed = candidate !== project;
        const frameIndexes = changed ? [...new Set(values
          .flatMap(value => value === null ? [] : [Math.min(endFrame, exportFrameIndexAtOrAfter(value, project.fps))]))]
          .slice(0, 8).sort((a, b) => a - b) : [];
        return ok({ repair: target.repair, previewOnly: true, changed, shotId: shot.id, dialogueId: line.id,
          before: { startMs: line.startMs, endMs: line.endMs, audioDurationMode: line.audioDurationMode ?? null },
          after: { startMs: after.startMs, endMs: after.endMs, audioDurationMode: after.audioDurationMode ?? null },
          audioClip: { id: clip.id, startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs },
          changedAnchorCount: changedAnchors.length, anchors: changedAnchors.slice(0, 24), frameIndexes,
          mediaFilesChecked: false, visualFramesChecked: false,
          apply: changed ? { name: 'dialogue.edit', session: identity.session, expectedRevision: revision, shotId: shot.id,
            dialogueId: line.id, edit: { kind: 'voice.fit' } } : null });
      } catch (error) {
        return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Could not preview dialogue fit.' };
      }
    }
    case 'production-impact': {
      const { operation, frameBudget = 8 } = target;
      try {
        if (operation.kind === 'compare-views') {
          return ok({ previewOnly: true, visualFramesChecked: false, operation, rows: inspectSharedSceneViews(project, operation) });
        }
        if (operation.kind === 'carry-door') {
          const { before, after } = previewSharedDoorContinuation(project, operation, operation.hingeMarkId);
          return ok({ previewOnly: true, visualFramesChecked: false, operation, before, after,
            apply: { name: 'c02.shared-scene', session: identity.session, expectedRevision: revision, operation } });
        }
        const push = operation.kind === 'push' ? previewSharedScenePush(project, operation.shotId, operation.memberId, operation.groups) : null;
        if (operation.kind !== 'push' && !project.sharedScenes?.some(scene => scene.id === operation.sharedSceneId &&
          (operation.kind === 'update-camera' || scene.members.some(item => item.memberId === operation.memberId)))) {
          return { ok: false, code: 'NOT_FOUND', message: 'The shared scene or member no longer exists.' };
        }
        const candidate = operation.kind === 'push' ? push!.project : operation.kind === 'update-camera'
          ? updateSharedSceneDefaultCamera(project, operation.sharedSceneId, operation.defaultCamera).project
          : updateSharedSceneMember(project, operation.sharedSceneId, operation.memberId, operation.patch).project;
        const affected = sharedSceneChangedShots(project, candidate);
        const sampled = new Set(affected.slice(0, frameBudget).map(shot => shot.shotId));
        return ok({ previewOnly: true, visualFramesChecked: false, operation, frameBudget,
          unplannedCount: Math.max(0, affected.length - frameBudget),
          ...(push ? { linked: push.linked, apply: { name: 'c02.shared-scene', session: identity.session, expectedRevision: revision, operation } } : {}),
          ...projectPage(affected, target, shot => shot.name, shot => ({
            ...shot, ...(sampled.has(shot.shotId) ? { frameIndexes: [0] } : {}),
          })),
        });
      } catch (error) {
        return { ok: false, code: 'COMMAND_FAILED',
          message: error instanceof Error ? error.message : 'Could not preview shared scene propagation.' };
      }
    }
    case 'production-needs': {
      try {
        const { needs, parseIssues, unresolvedTemplates, shootOrder } = inspectProductionSceneNeeds(project, target.script, target.scene,
          target.includeDialogueAudio || target.audioByOrdinal ? target.audioByOrdinal ?? {} : undefined, target.shootOrder, target.declaredMaterialNeeds);
        const casting = target.includeCastingCandidates ? createProductionCastingSearch(project) : null;
        return ok({ parseIssues, unresolvedTemplates, ...(shootOrder && { shootOrder }),
          ...projectPage(needs, target, need => need.name ?? '', need => casting && !('mediaFilesChecked' in need)
            ? { ...need, casting: casting(need) } : need) });
      } catch (error) {
        return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Production needs could not be inspected.' };
      }
    }
    case 'production-context': {
      const { shots, characters, assets, assetReferences, layers, dialogues, events, shotPages } = target.sections ?? { shots: {} };
      const reads = [
        ...(shots ? [{ key: 'shots', target: { limit: 10, ...shots, kind: 'shots' as const } }] : []),
        ...(characters ? [{ key: 'characters', target: { limit: 10, ...characters, kind: 'characters' as const } }] : []),
        ...(assets ? [{ key: 'assets', target: { limit: 10, ...assets, kind: 'assets' as const } }] : []),
        ...(layers ? [{ key: 'layers', target: { limit: 10, ...layers, kind: 'layers' as const } }] : []),
        ...(dialogues ? [{ key: 'dialogues', target: { limit: 10, ...dialogues, kind: 'dialogues' as const } }] : []),
        ...(events ? [{ key: 'events', target: { limit: 10, ...events, kind: 'timeline-events' as const } }] : []),
        ...(shotPages ?? []).map(page => ({
          key: 'shot-page:' + page.kind + ':' + page.shotId, target: { limit: 10, ...page },
        })),
      ];
      const sections: Record<string, unknown> = Object.fromEntries(reads.map(({ key, target: part }) => {
        const result = readSnapshot(sessionId, snapshot, instanceId, part);
        if (!result.ok) return [key, result];
        const { items, offset, total, nextOffset, shotId, timeDomain } = result.data;
        return [key, { ok: true, items, offset, total, nextOffset,
          ...(shotId === undefined ? {} : { shotId }), ...(timeDomain === undefined ? {} : { timeDomain }),
        }];
      }));
      if (assetReferences) {
        const assetIds = new Set(project.assets.map(({ id }) => id));
        const requested = assetReferences.assetIds;
        const indexed = requested.filter(id => assetIds.has(id)).length > 1
          ? indexProjectAssetReferences(project) : undefined;
        sections.assetReferences = {
          ok: true,
          ...(assetReferences.impactShotIds ? {
            impactScope: 'whole-shot-resource-closure',
            mediaFilesChecked: false,
            visualFramesChecked: false,
            impacts: assetReferences.impactShotIds.map(shotId => {
              const closure = projectShotAssetClosure(project, shotId);
              if (!closure) return { ok: false, code: 'NOT_FOUND', shotId };
              return { ok: true, shotId, assetIds: requested.filter(assetId => closure.assetIds.has(assetId)),
                complete: closure.issueCount === 0, issueCount: closure.issueCount };
            }),
          } : {}),
          items: requested.map(assetId => {
            if (!assetIds.has(assetId)) {
              return { ok: false, assetId, code: 'NOT_FOUND', message: 'Asset not found in this Project.' };
            }
            const references = indexed ? indexed.get(assetId) ?? [] : scanAssetReferences(project, assetId);
            return { ok: true, assetId, referenced: references.length > 0, referenceCount: references.length,
              ...projectPage(references, { limit: 5, ...assetReferences },
                ref => `${ref.kind} ${ref.label} ${ref.path}`, ref => ref),
            };
          }),
        };
      }
      return ok({ project: { id: project.id, name: project.name, fps: project.fps, width: project.width, height: project.height,
        shotCount: project.shots.length, assetCount: project.assets.length, characterCount: project.characters.length },
      ...(target.incremental ? incrementalProductionContext({
        scope: JSON.stringify({ ...identity.session, reads, assetReferences }), revision, since: target.incremental.since, sections,
      }) : { contextMode: 'snapshot', sections }) });
    }
    case 'subtitle-styles': return ok(projectPage(project.subtitleStyles, target, style => style.name, style => style));
    case 'vector-skin-anchors':
      try {
        const source = new CharacterVectorSkinService().brushSource(project, target.characterId, target.skinId);
        return ok({ boneIds: source.skin.boneIds, ...projectPage(source.anchors, target, anchor => anchor.key, anchor => ({
          ...anchor, influences: source.overrides.get(anchor.key) ?? source.overrides.get(anchor.legacyKey) ?? source.automatic(anchor.point),
        })) });
      } catch (error) {
        return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Skin anchors unavailable.' };
      }
    case 'vector-skin-status':
      try {
        const rows = new CharacterVectorSkinService().describe(project, target);
        return ok(projectPage(rows, target, row => row.partName, ({ skin, ...detail }) => ({
          ...detail, skinId: skin.id, boneIds: skin.boneIds,
        })));
      } catch (error) {
        return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Skin unavailable.' };
      }
    case 'face-motion':
    case 'bone-motion':
      try { return ok(readNodeMotion(project, target)); }
      catch (error) { return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Node unavailable.' }; }
    case 'stage-pick': {
      try {
        const throughCamera = target.throughCamera ?? true;
        const result = resolveStagePickStack({
          project,
          shotId: target.shotId,
          timeMs: target.timeMs,
          point: target.point,
          throughCamera,
          location: { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId },
          includeBackground: target.includeBackground,
        });
        const instanceId = editorProjectStore.getProjectInstanceId() ?? 0;
        const items = result.items.map(item => ({
          ...item,
          pickToken: buildStagePickToken({
            project,
            instanceId,
            shotId: result.shotId,
            layerId: item.layerId,
            timeMs: result.timeMs,
            throughCamera,
            occurrence: item.occurrence,
          }),
        }));
        return ok({ ...result, items });
      } catch (error) {
        return { ok: false, code: 'NOT_FOUND', message: error instanceof Error ? error.message : '无法定位舞台点选对象。' };
      }
    }
    case 'review-marks': {
      const shot = project.shots.find(row => row.id === target.shotId);
      if (!shot) return { ok: false, code: 'NOT_FOUND', message: '找不到批注所属镜头。' };
      const marks = (shot.reviewMarks ?? []).filter(mark => (!target.layerId || mark.target?.layerId === target.layerId) &&
        intersects(mark.range ?? { startMs: mark.timeMs, endMs: mark.timeMs }, target));
      return ok({ shotId: shot.id, ...projectPage(marks, target, mark => [mark.target?.name, mark.text].join(' '),
        mark => ({ ...mark, frame: frameIndexForTimeMs(mark.timeMs), ...reviewPosition(project, shot, mark), occlusionIntentStatus: intentionalOcclusionStatus(project, shot, mark), pictureLocation: locateReviewMarkPicture(project, shot, mark) })) });
    }
    case 'part-motion':
      try { return ok(readPartMotion(project, target)); }
      catch (error) { return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'Part unavailable.' }; }
    case 'project':
      return ok({ project: { id: project.id, root: snapshot.projectRoot, name: project.name, schemaVersion: project.schemaVersion,
        fps: project.fps, width: project.width, height: project.height,
        shotCount: project.shots.length, assetCount: project.assets.length, characterCount: project.characters.length,
        currentShotId: shotStore.getCurrentShotId() }, paused: isDesktopAutomationPaused() });
    case 'settings':
      return ok({ settings: { projectId: project.id, title: project.name,
        stage: { width: project.width, height: project.height, fps: project.fps, editable: false },
        exportPreferences: project.exportPreferences ?? null,
        defaultExportPreferences: DEFAULT_EXPORT_PREFERENCES,
      } });
    case 'action-recipes': {
      const address = target.target;
      if (address && !project.shots.some(shot => shot.id === address.shotId && shot.layers.some(layer => layer.id === address.layerId))) {
        return { ok: false, code: 'NOT_FOUND', message: 'The selected recipe target is not in this Shot.' };
      }
      const result = projectPage(project.actionRecipes ?? [], target, item => item.name, item => {
        const summary = { id: item.id, name: item.name, stepCount: item.ensemble?.steps.length ?? item.steps.length,
          ...(item.ensemble ? { roles: item.ensemble.roles } : {}) };
        if (item.ensemble) return { ...summary, ...(address ? { candidate: { status: 'ensemble-slots-required' } } : {}) };
        if (!address) return summary;
        const info = readDesktopActionRecipe(project, { kind: 'action-recipe', recipeId: item.id, target: address });
        const missingMotion = info.motionDependencies.filter(entry => entry.name === null).map(entry => entry.id);
        const missingBindings = info.bindings.filter(step => !step.options?.length).map(step => step.stepId);
        const status = !info.target?.editable ? 'not-editable'
          : missingMotion.length ? 'missing-motion'
          : missingBindings.length ? 'missing-binding'
          : info.bindings.length ? 'binding-choice' : 'preview-required';
        return { ...summary, candidate: { status, missingMotion, missingBindings, verifiedOnTimeline: false } };
      });
      return ok({ ...result, ...(address ? { target: address } : {}) });
    }
    case 'action-recipe':
      try { return ok(readDesktopActionRecipe(project, target)); }
      catch (error) { return { ok: false, code: 'NOT_FOUND', message: error instanceof Error ? error.message : 'Recipe not found.' }; }
    case 'gait-rhythms':
      return ok(page(gaitRhythmOptions(project, target.steps), target));
    case 'animation-segments':
      return ok(projectPage(project.animationSegments ?? [], target, item => item.name, item => item));
    case 'shot-templates':
      return ok(projectPage(project.shotTemplates ?? [], target, item => item.name,
        ({ id, name, includeNonDialogueAudio, snapshot }) => ({ id, name, includeNonDialogueAudio,
          durationMs: snapshot.durationMs, layerCount: snapshot.layers.length, audioClipCount: snapshot.audioClips.length })));
    case 'shots':
      return ok(page(project.shots.map(({ id, name, durationMs }, index) => ({
        id, name, durationMs, index,
        ...(project.shotTakes && { takes: listShotTakes(project, id) }),
        ...(project.shotFinals && { approval: shotApproval(project, id) }),
      })), target));
    case 'assets': {
      const assets = project.assets.filter(asset =>
        (target.assetKind === undefined || asset.kind === target.assetKind) &&
        (target.usage === undefined ||
          ((asset.kind === 'image' || asset.kind === 'audio') && (asset.usage ?? 'uncategorized') === target.usage)),
      );
      return ok(projectPage(assets, target, asset => asset.kind === 'image' || asset.kind === 'audio'
        ? [asset.name, ...(asset.keywords ?? [])].join(' ') : asset.name,
      ({ id, kind, name }) => ({ id, kind, name })));
    }
    case 'characters':
      return ok(page(project.characters.map(({ id, mode, name }) => ({ id, mode, name })), target));
    case 'universal-motions':
      return ok(projectPage(listAllUniversalMotions(project.universalMotions), target, m => m.name, m => ({
        id: m.id, name: m.name, category: m.category, durationMs: m.durationMs,
        builtIn: Boolean(m.builtInKey), builtInKey: m.builtInKey ?? null,
        channelCount: m.channels.length, rootMotion: m.rootMotion,
      })));
    case 'bitmap-skin-status': {
      const targetShot = project.shots.find(s => s.id === target.shotId);
      const targetLayer = targetShot?.layers.find(l => l.id === target.layerId);
      if (!targetShot || !targetLayer) return { ok: false, code: 'NOT_FOUND', message: 'Shot or Layer not found.' };
      const evalLayer = evaluatePreparedShotObjectAtTime(
        prepareShotCached(project, targetShot), targetLayer.id, target.timeMs,
      )?.layer;
      if (!evalLayer) return { ok: false, code: 'NOT_FOUND', message: 'Evaluated Layer not found.' };
      const visual = resolveLayerVisualParts(project, targetShot, evalLayer, target.timeMs);
      return ok({
        shotId: targetShot.id,
        layerId: targetLayer.id,
        timeMs: target.timeMs,
        parts: visual.parts.flatMap(p => p.bitmapSkinStatus ? [{ partId: p.partId, ...p.bitmapSkinStatus }] : []),
      });
    }
    case 'graphics':
      return ok(listDesktopGraphics(project, target));
    case 'action-source':
      try {
        const { shotId, layerId, eventId } = target;
        return ok(readDesktopActionSource(project, { shotId, layerId, eventId }));
      } catch (error) {
        return { ok: false, code: 'NOT_FOUND', message: error instanceof Error ? error.message : 'Action source not found.' };
      }
    case 'graphic-shape-state':
      try { return ok(readDesktopGraphicShape(project, target)); }
      catch (error) { return { ok: false, code: 'NOT_FOUND', message: error instanceof Error ? error.message : 'Graphic shape not found.' }; }
    case 'graphic-node-state':
      try { return ok(readDesktopGraphicNodeState(project, target)); }
      catch (error) { return { ok: false, code: 'NOT_FOUND', message: error instanceof Error ? error.message : 'Graphic node not found.' }; }
    case 'graphic-nodes': {
      try {
        const result = queryDesktopGraphicNodes(project, target);
        return result.ok ? ok(result.data) : result;
      } catch {
        return { ok: false, code: 'COMMAND_FAILED', message: 'Could not evaluate the requested Graphic frame.' };
      }
    }
    case 'asset': {
      const asset = project.assets.find(({ id }) => id === target.assetId);
      return asset ? ok({ asset: summarizeAsset(asset) }) : { ok: false, code: 'NOT_FOUND', message: 'Asset not found in this Project.' };
    }
    case 'asset-references': {
      if (!project.assets.some(({ id }) => id === target.assetId)) {
        return { ok: false, code: 'NOT_FOUND', message: 'Asset not found in this Project.' };
      }
      const references = scanAssetReferences(project, target.assetId);
      return ok({ assetId: target.assetId, referenced: references.length > 0, referenceCount: references.length,
        ...projectPage(references, target, ref => `${ref.kind} ${ref.label} ${ref.path}`, ref => ref) });
    }
    case 'character-swap': {
      const shot = project.shots.find(row => row.id === target.shotId);
      const layer = shot?.layers.find(row => row.id === target.layerId);
      const sourceId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
      const source = project.characters.find(row => row.id === sourceId);
      const next = project.characters.find(row => row.id === target.targetCharacterId);
      if (!shot || !layer || !source || !next) {
        return { ok: false, code: 'NOT_FOUND', message: 'Choose a Character Layer and a replacement Character.' };
      }
      try {
        return ok({ ...previewCharacterDefinitionReplacement(source, next, target.targetOverrides),
          dialogueIds: shot.dialogues.filter(line => line.speakerLayerId === layer.id).map(line => line.id),
          mixedAxisSegments: layer.locked ? [] : previewCharacterReplacementMotion(project, {
            shotId: target.shotId, layerId: target.layerId, targetCharacterId: target.targetCharacterId,
            targetOverrides: target.targetOverrides,
          }) });
      } catch (error) {
        return { ok: false, code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : '无法试算这次换角。' };
      }
    }
    case 'character-references': {
      if (!project.characters.some(({ id }) => id === target.characterId)) {
        return { ok: false, code: 'NOT_FOUND', message: 'Character not found in this Project.' };
      }
      const references = scanCharacterReferences(project, target.characterId);
      return ok({ characterId: target.characterId, referenceCount: references.length,
        ...projectPage(references, target, ref => `${ref.kind} ${ref.label} ${ref.path}`, ref => ref) });
    }
    case 'character': {
      const character = project.characters.find(({ id }) => id === target.characterId);
      return character ? ok(queryCharacter(character, target, project)) : { ok: false, code: 'NOT_FOUND', message: 'Character not found in this Project.' };
    }
  }
  if (!('shotId' in target)) return { ok: false, code: 'NOT_FOUND', message: 'Query target not found.' };
  const shot = project.shots.find(({ id }) => id === target.shotId);
  if (!shot) return { ok: false, code: 'NOT_FOUND', message: 'Shot not found in this Project.' };
  if (target.kind === 'instance-capabilities') {
    if (target.timeMs >= shot.durationMs) return { ok: false, code: 'INVALID_REQUEST', message: 'Choose a playable Shot time.' };
    const capability = inspectInstanceCapabilities(project, shot, target.timeMs, target.subject);
    return capability ? ok(capability) : { ok: false, code: 'NOT_FOUND', message: 'Exact instance not found in the specified Shot.' };
  }
  if (target.kind === 'arsenal-handoff') {
    const timeMs = target.timeMs ?? 0;
    if (timeMs >= shot.durationMs) return { ok: false, code: 'INVALID_REQUEST', message: '请选择镜头内的时间。' };
    const { rows, ...summary } = arsenalShotHandoff(project, shot, timeMs);
    return ok({ ...summary, ...projectPage(rows, target, item => item.kind === 'note' ? [item.text, ...(item.repairHistory ?? []).flatMap(row => [row.problem, row.solution, row.outcome])].join(' ') :
      [item.name, item.kind === 'review' ? item.text : item.kind === 'layer' ? item.actor :
        item.resourceKind].join(' '), item => item) });
  }
  if (target.kind === 'manual-camera-group') {
    const group = readManualCameraGroup(project, shot.id, target.keyTimes, target);
    return group ? ok(group) : { ok: false, code: 'INVALID_REQUEST', message: 'Choose exact contiguous authored manual camera keys in the selected occurrence.' };
  }
  if (target.kind === 'shot') {
    return ok({ shot: { id: shot.id, name: shot.name, durationMs: shot.durationMs,
      ...(project.shotTakes && { takes: listShotTakes(project, shot.id) }),
      ...(project.shotFinals && { approval: shotApproval(project, shot.id) }),
      backgroundLayerId: shot.backgroundLayerId, layerCount: shot.layers.length,
      dialogueCount: shot.dialogues.length, timelineEventCount: shot.timelineEvents.length,
      audioClipCount: shot.audioClips.length, cameraMode: shot.camera?.mode ?? 'static',
      placeholderLayerCount: shot.layers.filter(layer => layer.visualPlaceholder === true).length,
      placeholderCharacterInstanceCount: shot.layers.filter(({ source }) => {
        if (source.kind !== 'character') return false;
        return project.characters.some(character => character.id === source.characterId && character.appearanceStatus === 'placeholder');
      }).length,
      pendingArrangementCount: shot.creativeIntents?.length ?? 0,
    } });
  }
  if (target.kind === 'layers') {
    const time = target.timeMs;
    if (time !== undefined && time >= shot.durationMs)
      return { ok: false, code: 'INVALID_REQUEST', message: 'The queried frame is not in the Shot.' };
    const location = time === undefined ? undefined : stagePickSelectionLocation(project, shot.id, time);
    const scope = location ?? (target.takeId !== undefined ? stagePickEditingScope(project, shot.id) : undefined);
    if (target.takeId !== undefined && target.takeId !== scope?.takeId)
      return { ok: false, code: 'INVALID_REQUEST', message: 'The requested Take is not the active editing Take.' };
    if (target.occurrenceId !== undefined && (location?.represented?.occurrenceId !== target.occurrenceId ||
        location?.represented?.sequenceId !== target.sequenceId))
      return { ok: false, code: 'INVALID_REQUEST', message: 'The queried frame does not represent the requested occurrence.' };
    const evaluated = time !== undefined ? new Map(stagePickGroupCandidates(project, shot, time).map(row => [row.id, row])) : undefined;
    const layers = shot.layers.filter(row => (!target.layerIds || target.layerIds.includes(row.id)) && (!evaluated || evaluated.has(row.id)));
    return ok({ shotId: shot.id, ...(time !== undefined && { timeMs: time, timeDomain: 'shot-local', takeId: location?.takeId,
      occurrenceStatus: location?.occurrenceStatus, ...(location?.represented && { sequenceId: location.represented.sequenceId,
        occurrenceId: location.represented.occurrenceId }) }),
      ...page(layers.map(({ id, name, zIndex, source, locked, visible }) => {
        const atTime = evaluated?.get(id);
        return { id, name, zIndex, source, locked, visible: atTime?.visible ?? visible,
          ...(atTime && { authoredVisible: visible, opacity: atTime.opacity }) };
      }), target) });
  }
  if (target.kind === 'dialogues' || target.kind === 'timeline-events' || target.kind === 'audio-clips' || target.kind === 'dialogue-anchors') {
    const { fromMs, toMs } = target;
    if (toMs !== undefined && toMs <= (fromMs ?? 0)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'toMs must be greater than fromMs.' };
    }
    const scope = { shotId: shot.id, timeDomain: 'shot-local' };
    if (target.kind === 'dialogue-anchors') {
      const links = (shot.dialogueAnchors ?? []).filter(link => !target.dialogueId || target.dialogueId === link.dialogueId)
        .map(link => ({ ...link, timesMs: dialogueAnchorTargetTimes(shot, link) }))
        .filter(link => (fromMs === undefined && toMs === undefined) ||
          link.timesMs.some(time => intersects({ startMs: time, endMs: time }, target)));
      return ok({ ...scope, ...projectPage(links, target, link => link.target.kind, link => link) });
    }
    if (target.kind === 'dialogues') {
      return ok({ ...scope, ...projectPage(shot.dialogues.filter(dialogue => intersects(dialogue, target)), target,
        dialogue => dialogue.text, ({ id, startMs, endMs, text, speakerType, characterId, speakerLayerId, audioClipId, preparedAudio, voiceSplice,
          subtitleStyleId, subtitleStyleInherits, subtitleHidden, subtitleAnchorY, subtitleLocalStyle, subtitleWindow, subtitleRevealMs }) =>
          ({ id, startMs, endMs, ...dialoguePreview(text), speakerType: speakerType ?? 'character',
            subtitleStyleId, subtitleStyleInherits, subtitleHidden, subtitleAnchorY, subtitleLocalStyle, subtitleWindow, subtitleRevealMs,
            anchorIds: shot.dialogueAnchors?.filter(link => link.dialogueId === id).map(link => link.id) ?? [],
            characterId: characterId ?? null, ...(speakerLayerId !== undefined ? { speakerLayerId } : {}),
            audioClipId: audioClipId ?? null, audioState: audioClipId ? 'attached' : preparedAudio ? 'prepared' : 'unbound',
            ...(voiceSplice ? { voiceSplice: { mode: voiceSplice.mode, label: voiceSplice.label,
              originalAssetId: voiceSplice.original.assetId, originalSha256: voiceSplice.sourceHash,
              originalStartMs: voiceSplice.original.startMs, originalEndMs: voiceSplice.original.endMs,
              changedStartMs: voiceSplice.changedStartMs, changedEndMs: voiceSplice.changedEndMs,
              replacementClipId: voiceSplice.replacementClipId, replacementSha256: voiceSplice.replacementHash,
              clipIds: voiceSplice.clips.map(clip => clip.id) } } : {}) })) });
    }
    if (target.kind === 'audio-clips') {
      return ok({ ...scope, ...projectPage(shot.audioClips.filter(clip => intersects(clip, target)), target,
        clip => `${clip.name} ${clip.role}`, ({ id, name, assetId, role, startMs, endMs, offsetMs, volume }) =>
          ({ id, name, assetId, role, startMs, endMs, offsetMs, volume,
            dialogueIds: shot.dialogues.filter(line => line.audioClipId === id || line.voiceSplice?.clips.some(part => part.id === id)).map(line => line.id) })) });
    }
    const layerId = target.layerId;
    if (layerId !== undefined && !shot.layers.some(layer => layer.id === layerId)) {
      return { ok: false, code: 'NOT_FOUND', message: 'Object not found in the specified Shot.' };
    }
    return ok({ ...scope, ...projectPage(
      shot.timelineEvents.filter(event => (!layerId || event.layerId === layerId) && intersects(event, target)), target,
      event => event.type, event => {
        const { id, layerId, startMs, endMs, type } = event;
        const summary = { id, layerId, startMs, endMs, type,
          anchorIds: shot.dialogueAnchors?.filter(link => link.target.kind === 'event' && link.target.eventId === id).map(link => link.id) ?? [] };
        if (event.type === 'character-action') return { ...summary, actionId: event.actionId,
          sourceStartMs: event.sourceStartMs, sourceEndMs: event.sourceEndMs, playbackRate: event.playbackRate, loop: event.loop };
        if (event.type === 'expression') return { ...summary, expressionId: event.expressionId };
        if (event.type === 'graphic-frame') return { ...summary, animationId: event.animationId, sourceFrameIndex: event.sourceFrameIndex };
        if (event.type === 'graphic-playback') return { ...summary, animationId: event.animationId,
          firstFrame: event.firstFrame, range: event.range, playback: event.playback, playbackStartMs: event.playbackStartMs };
        return summary;
      }) });
  }
  const layer = shot.layers.find(({ id }) => id === target.layerId);
  if (!layer) return { ok: false, code: 'NOT_FOUND', message: 'Object not found in the specified Shot.' };
  if (target.kind === 'actor-performance') {
    if (target.timeMs >= shot.durationMs) return { ok: false, code: 'INVALID_REQUEST', message: 'Choose a playable Shot time.' };
    const fit = inspectDesktopActorPerformance(project, shot, layer, target);
    return fit ? ok(fit) : { ok: false, code: 'UNAVAILABLE', message: 'Choose a Character Layer in this Shot.' };
  }
  if (target.kind === 'layer-visual') {
    if (target.timeMs !== undefined && target.timeMs > shot.durationMs) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'The visual observation time is outside the Shot.' };
    }
    try {
      return ok(summarizeDesktopLayerVisual(project, shot, layer, target.timeMs));
    } catch {
      return { ok: false, code: 'COMMAND_FAILED', message: 'Could not evaluate the requested layer appearance.' };
    }
  }
  if (target.kind === 'character-locks') {
    const source = layer.source;
    if (source.kind !== 'character' || !project.characters.some(character =>
      character.id === source.characterId && character.mode === 'adaptive-parts')) {
      return { ok: false, code: 'UNAVAILABLE', message: 'End-effector locks require an Adaptive Parts Character.' };
    }
    if (target.timeMs > shot.durationMs) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'The observation time is outside this Shot.' };
    }
    return ok({ shotId: shot.id, layerId: layer.id, timeMs: target.timeMs, timeDomain: 'shot-local',
      locks: new CharacterEndEffectorLockService().describeLocks(project, target) });
  }
  if (target.kind === 'parent-keys') {
    return ok({ shotId: shot.id, layerId: layer.id, timeDomain: 'shot-local',
      baseParentLayerId: layer.parentLayerId ?? null, baseAttachment: layer.parentAttachment?.target ?? null,
      ...projectPage(layer.parentKeys ?? [], target, key => String(key.timeMs), key => ({
        timeMs: key.timeMs, parentLayerId: key.parentLayerId, target: key.parentAttachment?.target ?? null,
        depthMode: key.depthMode ?? null,
      })) });
  }
  if (target.kind === 'layer-tracks') {
    return ok({ shotId: shot.id, layerId: layer.id, timeDomain: 'shot-local',
      ...projectPage(layer.shotMotion?.tracks ?? [], target, track => track.property,
        ({ target: trackTarget, property, keys }) => ({ target: trackTarget, property, keyCount: keys.length,
          firstTimeMs: keys[0]?.timeMs ?? null, lastTimeMs: keys.at(-1)?.timeMs ?? null })) });
  }
  if (target.kind === 'track-keys') {
    const { trackTarget, property, fromMs = 0, toMs = Infinity } = target;
    if (toMs <= fromMs) return { ok: false, code: 'INVALID_REQUEST', message: 'toMs must be greater than fromMs.' };
    const track = layer.shotMotion?.tracks.find(entry => entry.property === property && sameAnimationTarget(entry.target, trackTarget));
    if (!track) return { ok: false, code: 'NOT_FOUND', message: 'Track not found on the specified Layer.' };
    const keys = track.keys.filter(key => key.timeMs >= fromMs && key.timeMs < toMs);
    return ok({ shotId: shot.id, layerId: layer.id, timeDomain: 'shot-local', trackTarget: track.target, property,
      ...projectPage(keys, target, key => String(key.timeMs), key => key) });
  }
  const catchFields = (id: string) => {
    const generatedCatch = readGeneratedCatchMember(project, shot.id, id);
    const generatedListenerExpressions = readGeneratedListenerExpressionMembers(project, shot.id, id,
      { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId });
    return { ...(generatedCatch && { generatedCatch }), ...(generatedListenerExpressions.length && { generatedListenerExpressions }) };
  };
  const staticObjectFields = (entry: typeof layer) => {
    const { id: entryId, name, source, parentLayerId, visualPlaceholder, x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible, locked } = entry;
    return {
      id: entryId, name, source, parentLayerId: parentLayerId ?? null, placeholder: visualPlaceholder === true, locked,
      authored: { x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible },
      motionTrackCount: entry.shotMotion?.tracks.length ?? 0,
      ...catchFields(entryId),
      ...(entry === layer && entry.ordinaryPopShakes && { ordinaryPopShakes: entry.ordinaryPopShakes.filter(row =>
        row.receipt.projectId === project.id && row.receipt.shotId === shot.id && row.receipt.layerId === entry.id) }),
      ...(source.kind === 'animation' ? {
        animationPlayback: entry.animationPlayback, startTimeMs: entry.startTimeMs,
        animationFirstFrame: entry.animationFirstFrame, animationSourceRange: entry.animationSourceRange,
      } : {}),
    };
  };
  const { id } = layer;
  if (target.timeMs === undefined) {
    if (target.sequenceId || target.occurrenceId) {
      try {
        const { shot: resolvedShot, occurrence } = resolveStagePickOccurrence(project, shot.id, {
          sequenceId: target.sequenceId,
          occurrenceId: target.occurrenceId,
        });
        const resolvedLayer = resolvedShot.layers.find(row => row.id === id);
        if (!resolvedLayer) {
          return { ok: false, code: 'NOT_FOUND', message: '指定出镜的演法中找不到该图层。' };
        }
        return ok({
          shotId: shot.id,
          object: {
            ...staticObjectFields(resolvedLayer),
            ...(occurrence ? { occurrence } : {}),
            missingTimeMs: true,
            note: '未提供 timeMs，仅返回该出场的静态图层信息；如需评估落点、矩阵与可编辑性请传 timeMs。',
          },
        });
      } catch (error) {
        return { ok: false, code: 'NOT_FOUND', message: error instanceof Error ? error.message : '无法定位指定出场。' };
      }
    }
    return ok({ shotId: shot.id, object: staticObjectFields(layer) });
  }
  try {
    const throughCamera = target.throughCamera ?? true;
    const { layer: resolvedLayer, evaluated, camera, description: pickInfo } = describeStageLayerTarget({
      project,
      shotId: shot.id,
      layerId: id,
      timeMs: target.timeMs,
      throughCamera,
      location: { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId },
    });
    const instanceId = editorProjectStore.getProjectInstanceId() ?? 0;
    const pickToken = buildStagePickToken({
      project,
      instanceId,
      shotId: shot.id,
      layerId: resolvedLayer.id,
      timeMs: target.timeMs,
      throughCamera,
      occurrence: pickInfo.occurrence,
    });
    const { x: ex, y: ey, scaleX: esx, scaleY: esy, rotationDeg: erot, flipX: eflip, opacity: eop, visible: evis,
      currentExpressionId, characterBonePose, effectiveCameraSpace, assetId } = evaluated;
    const resolvedSource = resolvedLayer.source;
    return ok({ shotId: shot.id, object: {
      id: resolvedLayer.id,
      name: resolvedLayer.name,
      source: resolvedSource,
      parentLayerId: resolvedLayer.parentLayerId ?? null,
      placeholder: resolvedLayer.visualPlaceholder === true,
      locked: resolvedLayer.locked,
      motionTrackCount: resolvedLayer.shotMotion?.tracks.length ?? 0,
      ...catchFields(resolvedLayer.id),
      ...(resolvedSource.kind === 'animation' ? {
        animationPlayback: resolvedLayer.animationPlayback,
        startTimeMs: resolvedLayer.startTimeMs,
        animationFirstFrame: resolvedLayer.animationFirstFrame,
        animationSourceRange: resolvedLayer.animationSourceRange,
      } : {}),
      authored: {
        x: resolvedLayer.x, y: resolvedLayer.y, scaleX: resolvedLayer.scaleX, scaleY: resolvedLayer.scaleY,
        rotationDeg: resolvedLayer.rotationDeg, flipX: resolvedLayer.flipX, opacity: resolvedLayer.opacity, visible: resolvedLayer.visible,
      },
      timeDomain: 'shot-local', timeMs: target.timeMs,
      evaluated: { x: ex, y: ey, scaleX: esx, scaleY: esy, rotationDeg: erot, flipX: eflip, opacity: eop, visible: evis,
        currentExpressionId, assetId, ...(characterBonePose ? { characterBonePose } : {}),
        cameraSpace: effectiveCameraSpace ?? 'world' },
      pick: {
        frame: pickInfo.frame,
        duplicateNameCount: pickInfo.duplicateNameCount,
        ...(pickInfo.occurrence ? { occurrence: pickInfo.occurrence } : {}),
        parentSpaceUnavailable: pickInfo.parentSpaceUnavailable,
        worldMatrix: pickInfo.worldMatrix,
        parentSpace: pickInfo.parentSpace,
        editablePivot: pickInfo.editablePivot,
        editable: pickInfo.editable,
        blockedReasons: pickInfo.blockedReasons,
        missingAssetIds: pickInfo.missingAssetIds,
        availableEdits: pickInfo.availableEdits,
        editableAlternatives: pickInfo.editableAlternatives,
        pickToken,
      } },
    camera: camera ?? null });
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED',
      message: error instanceof Error ? error.message : 'Could not evaluate the requested Shot and time.' };
  }
}
